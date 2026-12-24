use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};

use crate::clock::Clock;
use crate::domain::{
    Actor, ConflictItem, ContextEvent, ContextItem, ContextView, EventPayload, EventRecord,
    EvidenceRef, MemoryStatus, RecallContext, RecallQuery, Scope, ViewpointChange,
};
use crate::error::LedgerError;
use crate::store::{self, evidence_ids, format_ts, parse_ts};

struct LoadedMemory {
    memory_id: String,
    status: MemoryStatus,
    scope: Scope,
    valid_from: Option<chrono::DateTime<chrono::Utc>>,
    valid_to: Option<chrono::DateTime<chrono::Utc>>,
    confidence: f64,
    user_explicit: bool,
    established_actor: Actor,
    /// Version that was current at the requested `as_of` time.
    version_at: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    content: String,
}

/// Load the projection plus the content version that was current at `as_of`.
/// A memory created after `as_of` has no such version and is omitted.
fn load_current(
    conn: &Connection,
    as_of: chrono::DateTime<chrono::Utc>,
) -> Result<Vec<LoadedMemory>, LedgerError> {
    let mut stmt = conn.prepare(
        "SELECT m.memory_id, m.status, m.scope_kind, m.scope_key, m.valid_from, m.valid_to,
                m.confidence, m.user_explicit, m.established_actor, v.version,
                m.updated_at, v.content
         FROM memories m
         JOIN memory_versions v ON v.memory_id = m.memory_id
          AND v.version = (
            SELECT MAX(v2.version) FROM memory_versions v2
            WHERE v2.memory_id = m.memory_id AND v2.created_at <= ?1
          )",
    )?;
    let mut raw = Vec::new();
    {
        let rows = stmt.query_map([format_ts(as_of)], |r| {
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
        version_at,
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
            version_at,
            updated_at: parse_ts(&updated_at)?,
            content,
        });
    }
    Ok(out)
}

#[derive(Clone, Copy)]
struct HistoricStatus {
    status: MemoryStatus,
    previous_status: Option<MemoryStatus>,
    forgotten_previous_status: Option<MemoryStatus>,
    established_actor: Actor,
}

/// Replay a memory's ledger events up to `as_of` to recover the status the
/// projection had at that time. `None` means the memory did not exist yet (or
/// had been purged) at `as_of`.
fn replay_status_at(
    events: &[EventRecord],
    as_of: chrono::DateTime<chrono::Utc>,
) -> Result<Option<HistoricStatus>, LedgerError> {
    let mut state: Option<HistoricStatus> = None;
    for event in events.iter().filter(|event| event.created_at <= as_of) {
        let current = match state {
            Some(value) => value,
            None => match event.action {
                crate::domain::EventAction::Propose => HistoricStatus {
                    status: MemoryStatus::Candidate,
                    previous_status: None,
                    forgotten_previous_status: None,
                    established_actor: event.actor,
                },
                _ => continue,
            },
        };
        state = Some(match event.action {
            crate::domain::EventAction::Propose => HistoricStatus {
                status: MemoryStatus::Candidate,
                previous_status: None,
                forgotten_previous_status: None,
                established_actor: event.actor,
            },
            crate::domain::EventAction::Activate => {
                let mut next = current;
                next.status = MemoryStatus::Active;
                if event.actor == Actor::User {
                    next.established_actor = Actor::User;
                }
                next
            }
            crate::domain::EventAction::Revise => {
                let payload: EventPayload = serde_json::from_value(event.payload.clone())?;
                let mut next = current;
                if payload_is_content_revision(&payload)
                    && matches!(event.actor, Actor::User | Actor::AgentTool)
                {
                    next.status = MemoryStatus::Active;
                    next.established_actor = event.actor;
                }
                next
            }
            crate::domain::EventAction::Reinforce => current,
            crate::domain::EventAction::Contradict => {
                let mut next = current;
                if next.status == MemoryStatus::Active
                    && event.actor.rank() >= next.established_actor.rank()
                {
                    next.status = MemoryStatus::Uncertain;
                }
                next
            }
            crate::domain::EventAction::Archive => {
                let mut next = current;
                match next.status {
                    MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {
                        next.previous_status = Some(next.status);
                        next.status = MemoryStatus::Archived;
                    }
                    _ => {}
                }
                next
            }
            crate::domain::EventAction::Restore => {
                let mut next = current;
                match next.status {
                    MemoryStatus::Archived => {
                        next.status = next.previous_status.unwrap_or(MemoryStatus::Active);
                        next.previous_status = None;
                    }
                    MemoryStatus::Forgotten => {
                        next.status = next
                            .forgotten_previous_status
                            .or(next.previous_status)
                            .unwrap_or(MemoryStatus::Active);
                        next.forgotten_previous_status = None;
                    }
                    _ => {}
                }
                next
            }
            crate::domain::EventAction::Forget => {
                let mut next = current;
                match next.status {
                    MemoryStatus::Archived => {
                        next.forgotten_previous_status = Some(MemoryStatus::Archived);
                        next.status = MemoryStatus::Forgotten;
                    }
                    MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {
                        next.forgotten_previous_status = Some(next.status);
                        next.previous_status = None;
                        next.status = MemoryStatus::Forgotten;
                    }
                    _ => {}
                }
                next
            }
            crate::domain::EventAction::Purge => return Ok(None),
        });
    }
    Ok(state)
}

fn payload_is_content_revision(payload: &EventPayload) -> bool {
    matches!(
        payload,
        EventPayload::Revise {
            content: Some(_),
            ..
        }
    )
}

/// Replay every ledger event up to `as_of` and return the status each memory
/// had at that moment.
fn statuses_as_of(
    conn: &Connection,
    as_of: chrono::DateTime<chrono::Utc>,
) -> Result<HashMap<String, MemoryStatus>, LedgerError> {
    let mut by_memory: HashMap<String, Vec<EventRecord>> = HashMap::new();
    for event in store::read_events(conn, None)? {
        by_memory
            .entry(event.memory_id.clone())
            .or_default()
            .push(event);
    }
    let mut out = HashMap::new();
    for (memory_id, events) in by_memory {
        if let Some(state) = replay_status_at(&events, as_of)? {
            out.insert(memory_id, state.status);
        }
    }
    Ok(out)
}

fn load_evidence_refs(
    conn: &Connection,
    message_ids: &[String],
) -> Result<Vec<EvidenceRef>, LedgerError> {
    let mut unique = HashSet::new();
    let mut evidence = Vec::new();
    for message_id in message_ids {
        if !unique.insert(message_id.clone()) {
            continue;
        }
        let row: Option<(String, String, String, String, String)> = conn
            .query_row(
                "SELECT conversation_id, turn_id, role, content, created_at
                 FROM messages WHERE message_id = ?1",
                [message_id],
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
                message_id: message_id.clone(),
                conversation_id,
                turn_id,
                role,
                content,
                created_at: parse_ts(&created_at)?,
            });
        }
    }
    evidence.sort_by(|a, b| a.message_id.cmp(&b.message_id));
    Ok(evidence)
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
    expand_relations: bool,
    include_events: bool,
) -> Result<ContextView, LedgerError> {
    let requested_as_of = query.as_of;
    let as_of = requested_as_of.unwrap_or_else(|| clock.now());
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

    let mut memories = load_current(conn, as_of)?;
    if requested_as_of.is_some() {
        // The projection table stores the *current* status. For a historical
        // recall, replay the ledger up to `as_of` so an archived/forgotten
        // viewpoint can still appear as it was at that time.
        let historic = statuses_as_of(conn, as_of)?;
        for memory in &mut memories {
            if let Some(status) = historic.get(&memory.memory_id) {
                memory.status = *status;
            }
        }
    }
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
            version: m.version_at,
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

    // ---- one-hop graph expansion (supersedes/contradicts/supports/related_to) ----
    if expand_relations && !items.is_empty() && items.len() < limit {
        let present: HashSet<String> = items.iter().map(|i| i.memory_id.clone()).collect();
        let mut neighbours: Vec<(String, f64)> = Vec::new();
        for item in &items {
            let mut stmt = conn.prepare(
                "SELECT CASE WHEN from_memory_id = ?1 THEN to_memory_id ELSE from_memory_id END
                 FROM memory_relations
                 WHERE from_memory_id = ?1 OR to_memory_id = ?1
                 ORDER BY kind ASC, 1 ASC",
            )?;
            let rows = stmt.query_map([&item.memory_id], |r| r.get::<_, String>(0))?;
            for row in rows {
                let neighbour_id = row?;
                if present.contains(&neighbour_id)
                    || neighbours.iter().any(|(id, _)| id == &neighbour_id)
                {
                    continue;
                }
                neighbours.push((neighbour_id, item.score * 0.5));
            }
        }
        for (neighbour_id, score) in neighbours {
            if items.len() >= limit {
                break;
            }
            let Some(m) = by_id.get(neighbour_id.as_str()) else {
                continue;
            };
            if m.status != MemoryStatus::Active
                || !scope_allowed(&m.scope, &ctx)
                || !valid_at(m, as_of)
            {
                continue;
            }
            items.push(ContextItem {
                memory_id: m.memory_id.clone(),
                content: m.content.clone(),
                scope: m.scope.clone(),
                valid_from: m.valid_from,
                valid_to: m.valid_to,
                confidence: m.confidence,
                user_explicit: m.user_explicit,
                evidence_ids: cached_evidence(conn, &mut evidence_cache, &m.memory_id)?,
                version: m.version_at,
                updated_at: m.updated_at,
                score,
            });
        }
    }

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

    // ---- version changes since as_of -------------------------------------
    let event_ids_for = |memory_id: &str| -> Result<Vec<String>, LedgerError> {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT event_id FROM memory_event_edges
             WHERE memory_id = ?1 ORDER BY event_id",
        )?;
        let rows = stmt.query_map([memory_id], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    };

    // Historical changes are queried from `memory_versions` directly: a
    // viewpoint created after `as_of` never appears in `items`, but its
    // v0 -> v1 creation is still part of "what changed since then".
    let mut changes: Vec<ViewpointChange> = Vec::new();
    if requested_as_of.is_some() {
        struct ChangeRow {
            memory_id: String,
            scope_kind: String,
            scope_key: Option<String>,
            version: i64,
            content: String,
            created_at: String,
            event_seq: i64,
        }
        let mut stmt = conn.prepare(
            "SELECT m.memory_id, m.scope_kind, m.scope_key, v.version, v.content,
                    v.created_at, v.created_event_seq
             FROM memories m
             JOIN memory_versions v ON v.memory_id = m.memory_id
             WHERE v.created_at > ?1
             ORDER BY m.memory_id ASC, v.version ASC",
        )?;
        let rows = stmt.query_map([format_ts(as_of)], |r| {
            Ok(ChangeRow {
                memory_id: r.get(0)?,
                scope_kind: r.get(1)?,
                scope_key: r.get(2)?,
                version: r.get(3)?,
                content: r.get(4)?,
                created_at: r.get(5)?,
                event_seq: r.get(6)?,
            })
        })?;
        let raw: Vec<ChangeRow> = rows.collect::<Result<Vec<_>, _>>()?;

        // Group by memory while preserving version order.
        let mut grouped: Vec<(String, Scope, Vec<ChangeRow>)> = Vec::new();
        for row in raw {
            let scope = Scope::from_parts(&row.scope_kind, row.scope_key.as_deref())?;
            match grouped.last_mut() {
                Some((id, group_scope, rows)) if *id == row.memory_id && *group_scope == scope => {
                    rows.push(row)
                }
                _ => grouped.push((row.memory_id.clone(), scope.clone(), vec![row])),
            }
        }

        for (memory_id, scope, rows) in grouped {
            if !scope_allowed(&scope, &ctx) {
                continue;
            }
            let loaded = by_id.get(memory_id.as_str());
            let mut matches_query = matcher.query_empty
                || loaded.is_some_and(|m| matcher.matches(&m.memory_id, &m.content));
            if !matches_query {
                matches_query = rows
                    .iter()
                    .any(|row| matcher.matches(&row.memory_id, &row.content));
            }
            if !matches_query {
                continue;
            }
            let mut from_version = loaded.map(|m| m.version_at).unwrap_or(0);
            let mut from_content = loaded.map(|m| m.content.clone()).unwrap_or_default();
            let links = event_ids_for(&memory_id)?;
            for row in rows {
                let (reason, source_ids): (Option<String>, Vec<String>) = conn
                    .query_row(
                        "SELECT reason, source_ids FROM memory_events
                         WHERE memory_id = ?1 AND seq = ?2",
                        params![memory_id, row.event_seq],
                        |r| {
                            let sources: String = r.get(1)?;
                            Ok((
                                r.get::<_, Option<String>>(0)?,
                                serde_json::from_str::<Vec<String>>(&sources).unwrap_or_default(),
                            ))
                        },
                    )
                    .optional()?
                    .unwrap_or((None, Vec::new()));
                // Only events whose quoted evidence belongs to this transition
                // are causal; unrelated supporting events stay out of the
                // per-change timeline.
                let causal_events: Vec<String> = links
                    .iter()
                    .filter(|event_id| {
                        store::event_evidence_ids(conn, event_id)
                            .map(|evidence| {
                                evidence
                                    .iter()
                                    .any(|message_id| source_ids.contains(message_id))
                            })
                            .unwrap_or(false)
                    })
                    .cloned()
                    .collect();
                changes.push(ViewpointChange {
                    memory_id: memory_id.clone(),
                    from_version,
                    to_version: row.version,
                    from_content: from_content.clone(),
                    to_content: row.content.clone(),
                    effective_at: parse_ts(&row.created_at)?,
                    reason,
                    source_ids,
                    event_ids: causal_events,
                });
                from_version = row.version;
                from_content = row.content;
            }
        }
        changes.sort_by(|a, b| {
            a.effective_at
                .cmp(&b.effective_at)
                .then_with(|| a.memory_id.cmp(&b.memory_id))
                .then_with(|| a.to_version.cmp(&b.to_version))
        });
        changes.truncate(100);
    }

    // ---- event layer -----------------------------------------------------
    let mut viewpoint_ids: Vec<String> = Vec::new();
    for item in &items {
        if !viewpoint_ids.contains(&item.memory_id) {
            viewpoint_ids.push(item.memory_id.clone());
        }
    }
    for conflict in &conflicts {
        if !viewpoint_ids.contains(&conflict.memory_id) {
            viewpoint_ids.push(conflict.memory_id.clone());
        }
        if let Some(other) = &conflict.opposing_memory_id {
            if !viewpoint_ids.contains(other) {
                viewpoint_ids.push(other.clone());
            }
        }
    }
    for change in &changes {
        if !viewpoint_ids.contains(&change.memory_id) {
            viewpoint_ids.push(change.memory_id.clone());
        }
    }

    let mut events = Vec::new();
    let mut event_evidence_needed: Vec<String> = Vec::new();
    if include_events {
        let mut seen_events = HashSet::new();
        for memory_id in &viewpoint_ids {
            for event_id in event_ids_for(memory_id)? {
                if !seen_events.insert(event_id.clone()) {
                    continue;
                }
                let Some(node) = store::load_event_node(conn, &event_id)? else {
                    continue;
                };
                event_evidence_needed.extend(node.evidence_ids.iter().cloned());
                let event_evidence = load_evidence_refs(conn, &node.evidence_ids)?;
                events.push(ContextEvent {
                    event_id: node.event_id,
                    content: node.content,
                    scope: node.scope,
                    occurred_at: node.occurred_at,
                    created_at: node.created_at,
                    evidence_ids: node.evidence_ids,
                    evidence: event_evidence,
                });
            }
        }
        events.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.event_id.cmp(&b.event_id))
        });
    }

    // ---- evidence --------------------------------------------------------
    let mut evidence_needed: Vec<String> = Vec::new();
    for item in &items {
        evidence_needed.extend(item.evidence_ids.iter().cloned());
    }
    for conflict in &conflicts {
        evidence_needed.extend(conflict.evidence_ids.iter().cloned());
        evidence_needed.extend(conflict.opposing_evidence_ids.iter().cloned());
    }
    evidence_needed.extend(event_evidence_needed);
    let evidence = load_evidence_refs(conn, &evidence_needed)?;

    Ok(ContextView {
        as_of,
        items,
        conflicts,
        evidence,
        events,
        changes,
    })
}
