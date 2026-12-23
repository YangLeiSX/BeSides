use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension};

use crate::clock::Clock;
use crate::domain::{
    Actor, ConflictItem, ContextItem, ContextView, EvidenceRef, MemoryStatus, RecallContext,
    RecallQuery, Scope,
};
use crate::error::LedgerError;
use crate::store::{evidence_ids, parse_ts};

struct LoadedMemory {
    memory_id: String,
    status: MemoryStatus,
    scope: Scope,
    valid_from: Option<chrono::DateTime<chrono::Utc>>,
    valid_to: Option<chrono::DateTime<chrono::Utc>>,
    confidence: f64,
    user_explicit: bool,
    established_actor: Actor,
    current_version: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    content: String,
}

fn load_current(conn: &Connection) -> Result<Vec<LoadedMemory>, LedgerError> {
    let mut stmt = conn.prepare(
        "SELECT m.memory_id, m.status, m.scope_kind, m.scope_key, m.valid_from, m.valid_to,
                m.confidence, m.user_explicit, m.established_actor, m.current_version,
                m.updated_at, v.content
         FROM memories m
         JOIN memory_versions v ON v.memory_id = m.memory_id AND v.version = m.current_version",
    )?;
    let mut raw = Vec::new();
    {
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, f64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, i64>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, String>(11)?,
            ))
        })?;
        for row in rows {
            raw.push(row?);
        }
    }

    let mut out = Vec::with_capacity(raw.len());
    for (
        memory_id,
        status,
        scope_kind,
        scope_key,
        valid_from,
        valid_to,
        confidence,
        user_explicit,
        established_actor,
        current_version,
        updated_at,
        content,
    ) in raw
    {
        out.push(LoadedMemory {
            memory_id,
            status: MemoryStatus::parse(&status)?,
            scope: Scope::from_parts(&scope_kind, scope_key.as_deref())?,
            valid_from: match valid_from {
                Some(v) => Some(parse_ts(&v)?),
                None => None,
            },
            valid_to: match valid_to {
                Some(v) => Some(parse_ts(&v)?),
                None => None,
            },
            confidence,
            user_explicit: user_explicit != 0,
            established_actor: Actor::parse(&established_actor)?,
            current_version,
            updated_at: parse_ts(&updated_at)?,
            content,
        });
    }
    Ok(out)
}

fn fts_match_ids(conn: &Connection, query: &str) -> Result<HashSet<String>, LedgerError> {
    let escaped = query.replace('"', "\"\"");
    let fts_query = format!("\"{escaped}\"");
    let mut stmt = conn.prepare(
        "SELECT memory_id FROM memories_fts WHERE memories_fts MATCH ?1 ORDER BY bm25(memories_fts)",
    )?;
    let rows = stmt.query_map([&fts_query], |r| r.get::<_, String>(0))?;
    let mut out = HashSet::new();
    for row in rows {
        out.insert(row?);
    }
    Ok(out)
}

fn cached_evidence(
    conn: &Connection,
    cache: &mut HashMap<String, Vec<String>>,
    memory_id: &str,
) -> Result<Vec<String>, LedgerError> {
    if let Some(v) = cache.get(memory_id) {
        return Ok(v.clone());
    }
    let v = evidence_ids(conn, memory_id)?;
    cache.insert(memory_id.to_string(), v.clone());
    Ok(v)
}

fn scope_allowed(scope: &Scope, ctx: &RecallContext) -> bool {
    match scope {
        Scope::Global => true,
        Scope::Project(id) => ctx.project_id.as_deref() == Some(id.as_str()),
        Scope::Conversation(id) => ctx.conversation_id.as_deref() == Some(id.as_str()),
        Scope::Topic(name) => ctx.topics.iter().any(|t| t == name),
    }
}

fn valid_at(m: &LoadedMemory, as_of: chrono::DateTime<chrono::Utc>) -> bool {
    let after_start = m.valid_from.is_none_or(|from| from <= as_of);
    let before_end = m.valid_to.is_none_or(|to| as_of < to);
    after_start && before_end
}

fn freshness(
    updated_at: chrono::DateTime<chrono::Utc>,
    as_of: chrono::DateTime<chrono::Utc>,
) -> f64 {
    let age_days = ((as_of - updated_at).num_seconds() as f64 / 86_400.0).max(0.0);
    1.0 / (1.0 + age_days / 30.0)
}

struct Matcher {
    query_empty: bool,
    fts_ids: HashSet<String>,
    short_lower: Option<String>,
}

impl Matcher {
    fn new(conn: &Connection, query: &str) -> Result<Self, LedgerError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Matcher {
                query_empty: true,
                fts_ids: HashSet::new(),
                short_lower: None,
            });
        }
        let char_count = trimmed.chars().count();
        if char_count >= 3 {
            Ok(Matcher {
                query_empty: false,
                fts_ids: fts_match_ids(conn, trimmed)?,
                short_lower: None,
            })
        } else {
            Ok(Matcher {
                query_empty: false,
                fts_ids: HashSet::new(),
                short_lower: Some(trimmed.to_lowercase()),
            })
        }
    }

    fn matches(&self, memory_id: &str, content: &str) -> bool {
        if self.query_empty {
            return true;
        }
        if let Some(short) = &self.short_lower {
            return content.to_lowercase().contains(short);
        }
        self.fts_ids.contains(memory_id)
    }
}

pub(crate) fn recall(
    conn: &Connection,
    clock: &dyn Clock,
    query: RecallQuery,
) -> Result<ContextView, LedgerError> {
    let as_of = query.as_of.unwrap_or_else(|| clock.now());
    let limit = match query.limit {
        Some(l) if (1..=100).contains(&l) => l,
        Some(l) => {
            return Err(LedgerError::InvalidInput(format!(
                "limit must be between 1 and 100, got {l}"
            )))
        }
        None => 20,
    };
    let ctx = query.context.unwrap_or_default();
    let matcher = Matcher::new(conn, &query.query)?;

    let memories = load_current(conn)?;
    let by_id: HashMap<&str, &LoadedMemory> =
        memories.iter().map(|m| (m.memory_id.as_str(), m)).collect();

    // Evidence ids cache per memory.
    let mut evidence_cache: HashMap<String, Vec<String>> = HashMap::new();

    // ---- items -----------------------------------------------------------
    let mut items: Vec<ContextItem> = Vec::new();
    for m in &memories {
        if m.status != MemoryStatus::Active {
            continue;
        }
        if !scope_allowed(&m.scope, &ctx) || !valid_at(m, as_of) {
            continue;
        }
        if !matcher.matches(&m.memory_id, &m.content) {
            continue;
        }
        let scope_weight = if matches!(m.scope, Scope::Global) {
            0.8
        } else {
            1.0
        };
        let trust = if m.user_explicit || m.established_actor == Actor::User {
            1.0
        } else {
            0.6
        };
        let score = scope_weight * trust * freshness(m.updated_at, as_of) * m.confidence;
        items.push(ContextItem {
            memory_id: m.memory_id.clone(),
            content: m.content.clone(),
            scope: m.scope.clone(),
            valid_from: m.valid_from,
            valid_to: m.valid_to,
            confidence: m.confidence,
            user_explicit: m.user_explicit,
            evidence_ids: cached_evidence(conn, &mut evidence_cache, &m.memory_id)?,
            version: m.current_version,
            updated_at: m.updated_at,
            score,
        });
    }
    items.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.memory_id.cmp(&b.memory_id))
    });
    items.truncate(limit);

    // ---- conflicts -------------------------------------------------------
    let mut conflicts: Vec<ConflictItem> = Vec::new();
    let mut seen_conflict_keys: HashSet<(String, Option<String>)> = HashSet::new();

    // (a) uncertain memories
    for m in &memories {
        if m.status != MemoryStatus::Uncertain {
            continue;
        }
        if !scope_allowed(&m.scope, &ctx) || !valid_at(m, as_of) {
            continue;
        }
        if !matcher.matches(&m.memory_id, &m.content) {
            continue;
        }
        let opposing_list: Vec<(String, String, MemoryStatus)> = {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT om.memory_id, v.content, om.status
                 FROM memory_relations r
                 JOIN memories om ON om.memory_id =
                    CASE WHEN r.from_memory_id = ?1 THEN r.to_memory_id ELSE r.from_memory_id END
                 JOIN memory_versions v ON v.memory_id = om.memory_id AND v.version = om.current_version
                 WHERE r.kind = 'contradicts'
                   AND (r.from_memory_id = ?1 OR r.to_memory_id = ?1)
                   AND om.memory_id <> ?1
                   AND om.status IN ('active', 'candidate', 'uncertain')
                 ORDER BY r.created_at ASC, om.memory_id ASC",
            )?;
            let rows = stmt.query_map([&m.memory_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (id, content, status) = row?;
                if let Ok(parsed) = MemoryStatus::parse(&status) {
                    out.push((id, content, parsed));
                }
            }
            out
        };
        if opposing_list.is_empty() {
            let key = (m.memory_id.clone(), None);
            if seen_conflict_keys.insert(key) {
                conflicts.push(ConflictItem {
                    memory_id: m.memory_id.clone(),
                    content: m.content.clone(),
                    status: m.status,
                    opposing_memory_id: None,
                    opposing_content: None,
                    opposing_status: None,
                    evidence_ids: cached_evidence(conn, &mut evidence_cache, &m.memory_id)?,
                    opposing_evidence_ids: Vec::new(),
                });
            }
        } else {
            for (opposing_id, opposing_content, opposing_status) in opposing_list {
                let key = (m.memory_id.clone(), Some(opposing_id.clone()));
                if seen_conflict_keys.insert(key) {
                    let opposing_evidence =
                        cached_evidence(conn, &mut evidence_cache, &opposing_id)?;
                    conflicts.push(ConflictItem {
                        memory_id: m.memory_id.clone(),
                        content: m.content.clone(),
                        status: m.status,
                        opposing_memory_id: Some(opposing_id),
                        opposing_content: Some(opposing_content),
                        opposing_status: Some(opposing_status),
                        evidence_ids: cached_evidence(conn, &mut evidence_cache, &m.memory_id)?,
                        opposing_evidence_ids: opposing_evidence,
                    });
                }
            }
        }
    }

    // (b) active memories with a pending contradicting candidate
    for m in &memories {
        if m.status != MemoryStatus::Active {
            continue;
        }
        if !scope_allowed(&m.scope, &ctx) || !valid_at(m, as_of) {
            continue;
        }
        let candidate_ids: Vec<String> = {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT c.memory_id
                 FROM memory_relations r
                 JOIN memories c ON c.memory_id =
                    CASE WHEN r.from_memory_id = ?1 THEN r.to_memory_id ELSE r.from_memory_id END
                 WHERE r.kind = 'contradicts'
                   AND (r.from_memory_id = ?1 OR r.to_memory_id = ?1)
                   AND c.memory_id <> ?1
                   AND c.status = 'candidate'
                 ORDER BY r.created_at ASC, c.memory_id ASC",
            )?;
            let rows = stmt.query_map([&m.memory_id], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let active_matches = matcher.matches(&m.memory_id, &m.content);
        for candidate_id in candidate_ids {
            let Some(candidate) = by_id.get(candidate_id.as_str()) else {
                continue;
            };
            let candidate_matches = matcher.matches(&candidate.memory_id, &candidate.content);
            if !active_matches && !candidate_matches {
                continue;
            }
            let key = (m.memory_id.clone(), Some(candidate.memory_id.clone()));
            if seen_conflict_keys.insert(key) {
                conflicts.push(ConflictItem {
                    memory_id: m.memory_id.clone(),
                    content: m.content.clone(),
                    status: m.status,
                    opposing_memory_id: Some(candidate.memory_id.clone()),
                    opposing_content: Some(candidate.content.clone()),
                    opposing_status: Some(candidate.status),
                    evidence_ids: cached_evidence(conn, &mut evidence_cache, &m.memory_id)?,
                    opposing_evidence_ids: cached_evidence(
                        conn,
                        &mut evidence_cache,
                        &candidate.memory_id,
                    )?,
                });
            }
        }
    }
    conflicts.sort_by(|a, b| {
        a.memory_id
            .cmp(&b.memory_id)
            .then_with(|| a.opposing_memory_id.cmp(&b.opposing_memory_id))
    });

    // ---- evidence --------------------------------------------------------
    let mut evidence_needed: Vec<String> = Vec::new();
    for item in &items {
        evidence_needed.extend(item.evidence_ids.iter().cloned());
    }
    for conflict in &conflicts {
        evidence_needed.extend(conflict.evidence_ids.iter().cloned());
        evidence_needed.extend(conflict.opposing_evidence_ids.iter().cloned());
    }
    let mut unique = HashSet::new();
    let mut evidence = Vec::new();
    for message_id in evidence_needed {
        if !unique.insert(message_id.clone()) {
            continue;
        }
        let row: Option<(String, String, String, String, String)> = conn
            .query_row(
                "SELECT conversation_id, turn_id, role, content, created_at
                 FROM messages WHERE message_id = ?1",
                [&message_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()?;
        if let Some((conversation_id, turn_id, role, content, created_at)) = row {
            evidence.push(EvidenceRef {
                message_id,
                conversation_id,
                turn_id,
                role,
                content,
                created_at: parse_ts(&created_at)?,
            });
        }
    }
    evidence.sort_by(|a, b| a.message_id.cmp(&b.message_id));

    Ok(ContextView {
        as_of,
        items,
        conflicts,
        evidence,
    })
}
