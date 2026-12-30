use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};

use crate::clock::Clock;
use crate::domain::{
    Actor, ConflictItem, ContextEvent, ContextItem, ContextView, EventPayload, EventRecord,
    EvidenceRef, MemoryKind, MemoryStatus, RecallContext, RecallQuery, Scope, SemanticQuery,
    ThreadState, ViewpointChange,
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
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
    content: String,
    kind: MemoryKind,
    thread_state: Option<ThreadState>,
    open_question: Option<String>,
    topic: Option<String>,
    occurrence_count: i64,
    last_active_at: Option<chrono::DateTime<chrono::Utc>>,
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
                m.updated_at, v.content, m.kind, m.thread_state, m.open_question, m.topic,
                m.occurrence_count, m.last_active_at, m.created_at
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
                r.get::<_, String>(12)?,
                r.get::<_, Option<String>>(13)?,
                r.get::<_, Option<String>>(14)?,
                r.get::<_, Option<String>>(15)?,
                r.get::<_, i64>(16)?,
                r.get::<_, Option<String>>(17)?,
                r.get::<_, String>(18)?,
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
        kind,
        thread_state,
        open_question,
        topic,
        occurrence_count,
        last_active_at,
        created_at,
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
            created_at: parse_ts(&created_at)?,
            updated_at: parse_ts(&updated_at)?,
            content,
            kind: MemoryKind::parse(&kind)?,
            thread_state: match thread_state {
                Some(s) => Some(ThreadState::parse(&s)?),
                None => None,
            },
            open_question,
            topic,
            occurrence_count,
            last_active_at: match last_active_at {
                Some(v) => Some(parse_ts(&v)?),
                None => None,
            },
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
            crate::domain::EventAction::Supersede => {
                let mut next = current;
                if matches!(next.status, MemoryStatus::Active | MemoryStatus::Uncertain) {
                    next.status = MemoryStatus::Superseded;
                }
                next
            }
            crate::domain::EventAction::Revive => {
                let mut next = current;
                if next.status == MemoryStatus::Superseded {
                    next.status = MemoryStatus::Active;
                }
                next
            }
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
                    MemoryStatus::Candidate
                    | MemoryStatus::Active
                    | MemoryStatus::Uncertain
                    | MemoryStatus::Superseded => {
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
                    MemoryStatus::Candidate
                    | MemoryStatus::Active
                    | MemoryStatus::Uncertain
                    | MemoryStatus::Superseded => {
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

const RECALL_STOP_TERMS: [&str; 18] = [
    "用户",
    "我的",
    "我们",
    "什么",
    "怎么",
    "这个",
    "那个",
    "之前",
    "现在",
    "一下",
    "可以",
    "是否",
    "为什么",
    "如何",
    "继续",
    "上次",
    "那个",
    "自己",
];

/// Lightweight language-neutral query terms: Latin words plus CJK bigrams.
/// The ledger FTS trigram index only handles exact phrases, so recall needs
/// these terms for partial/relevant matching in normal Chinese questions.
fn query_terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut cjk_run = String::new();
    let flush_cjk = |run: &mut String, out: &mut Vec<String>| {
        let chars: Vec<char> = run.chars().collect();
        if chars.len() <= 2 {
            if !chars.is_empty() {
                out.push(run.clone());
            }
        } else {
            for tri in chars.windows(3) {
                out.push(tri.iter().collect());
            }
        }
        run.clear();
    };
    let mut latin = String::new();
    let flush_latin = |word: &mut String, out: &mut Vec<String>| {
        if word.chars().count() >= 2 {
            out.push(word.clone());
        }
        word.clear();
    };
    for ch in query.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut terms);
            latin.push(ch.to_ascii_lowercase());
        } else if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            flush_latin(&mut latin, &mut terms);
            cjk_run.push(ch);
        } else {
            flush_latin(&mut latin, &mut terms);
            flush_cjk(&mut cjk_run, &mut terms);
        }
    }
    flush_latin(&mut latin, &mut terms);
    flush_cjk(&mut cjk_run, &mut terms);
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for term in terms {
        if RECALL_STOP_TERMS.contains(&term.as_str()) || !seen.insert(term.clone()) {
            continue;
        }
        unique.push(term);
        if unique.len() >= 96 {
            break;
        }
    }
    unique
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
    terms: Vec<String>,
}

impl Matcher {
    fn new(conn: &Connection, query: &str) -> Result<Self, LedgerError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Matcher {
                query_empty: true,
                fts_ids: HashSet::new(),
                short_lower: None,
                terms: Vec::new(),
            });
        }
        let char_count = trimmed.chars().count();
        let terms = query_terms(trimmed);
        if char_count >= 3 {
            let fts_ids = fts_match_ids(conn, trimmed).unwrap_or_default();
            Ok(Matcher {
                query_empty: false,
                fts_ids,
                short_lower: None,
                terms,
            })
        } else {
            Ok(Matcher {
                query_empty: false,
                fts_ids: HashSet::new(),
                short_lower: Some(trimmed.to_lowercase()),
                terms,
            })
        }
    }

    /// 0..=1 lexical relevance for ranking; exact phrase gets the top band.
    fn relevance(&self, memory_id: &str, content: &str) -> f64 {
        if self.query_empty {
            return 1.0;
        }
        if let Some(short) = &self.short_lower {
            return if content.to_lowercase().contains(short) {
                1.0
            } else {
                0.0
            };
        }
        let lower = content.to_lowercase();
        let mut hits = 0usize;
        for term in &self.terms {
            if lower.contains(term) {
                hits += 1;
            }
        }
        let term_score = if self.terms.is_empty() {
            0.0
        } else {
            hits as f64 / self.terms.len() as f64
        };
        if self.fts_ids.contains(memory_id) {
            1.0_f64.max(term_score) + 0.25
        } else if hits > 0 {
            0.25 + term_score
        } else {
            0.0
        }
    }

    fn matches(&self, memory_id: &str, content: &str) -> bool {
        self.relevance(memory_id, content) > 0.0
    }
}

fn is_continuation_query(query: &str) -> bool {
    const MARKERS: [&str; 10] = [
        "继续上次",
        "上次那个",
        "上次聊",
        "接着上次",
        "接着聊",
        "之前那个",
        "没聊完",
        "未完成",
        "继续聊",
        "回到上次",
    ];
    MARKERS.iter().any(|marker| query.contains(marker))
}

/// Queries that explicitly ask about past beliefs or change. Superseded
/// historical statements get a boost instead of the usual heavy penalty.
fn is_retrospective_query(query: &str) -> bool {
    const MARKERS: [&str; 12] = [
        "以前",
        "之前",
        "原来",
        "曾经",
        "过去",
        "当时",
        "为什么改",
        "怎么变",
        "改主意",
        "改变看法",
        "旧说法",
        "以前的",
    ];
    MARKERS.iter().any(|marker| query.contains(marker))
}

fn semantic_score(
    conn: &Connection,
    model: &str,
    query_embedding: &[f32],
    owner_kind: &str,
    owner_id: &str,
    content: &str,
) -> Result<f64, LedgerError> {
    let hash = store::content_hash(content);
    let Some(vector) = store::load_embedding(conn, owner_kind, owner_id, model, &hash)? else {
        return Ok(0.0);
    };
    Ok(cosine(query_embedding, &vector).max(0.0))
}

fn cosine(a: &[f32], b: &[f32]) -> f64 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let (mut dot, mut na, mut nb) = (0.0f64, 0.0f64, 0.0f64);
    for (x, y) in a.iter().zip(b.iter()) {
        let x = f64::from(*x);
        let y = f64::from(*y);
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na <= 0.0 || nb <= 0.0 {
        return 0.0;
    }
    dot / (na.sqrt() * nb.sqrt())
}

fn superseded_by(conn: &Connection, memory_id: &str) -> Result<Option<String>, LedgerError> {
    let id: Option<String> = conn
        .query_row(
            "SELECT from_memory_id FROM memory_relations
             WHERE to_memory_id = ?1 AND kind = 'supersedes'
             ORDER BY created_at DESC, from_memory_id ASC LIMIT 1",
            [memory_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(id)
}

pub(crate) fn recall(
    conn: &Connection,
    clock: &dyn Clock,
    query: RecallQuery,
    expand_relations: bool,
    include_events: bool,
    semantic: Option<SemanticQuery<'_>>,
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
    let continuation_query = !matcher.query_empty && is_continuation_query(&query.query);
    let retrospective_query = !matcher.query_empty && is_retrospective_query(&query.query);
    let include_core = query.include_core.unwrap_or(false);
    let semantic_threshold = semantic
        .as_ref()
        .and_then(|s| s.threshold)
        .unwrap_or(0.42)
        .clamp(0.0, 1.0);
    let embedding_model = semantic
        .as_ref()
        .map(|s| s.model.trim())
        .filter(|m| !m.is_empty());
    let query_embedding = semantic.as_ref().map(|s| s.embedding);
    let semantic_active =
        query_embedding.is_some_and(|v| !v.is_empty()) && embedding_model.is_some();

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
        let is_historical = m.status == MemoryStatus::Superseded;
        if m.status != MemoryStatus::Active && !is_historical {
            continue;
        }
        if is_historical && m.kind != MemoryKind::Viewpoint {
            continue;
        }
        if !scope_allowed(&m.scope, &ctx) {
            continue;
        }
        // Superseded items stay in the pool after their validity ended; they
        // are historical beliefs by design, while active items still honour
        // valid_from/valid_to windows (e.g. user-expired facts stay hidden).
        let valid = if is_historical {
            m.valid_from.is_none_or(|from| from <= as_of)
        } else {
            valid_at(m, as_of)
        };
        if !valid {
            continue;
        }
        let is_thread = m.kind == MemoryKind::Thread;
        if is_thread
            && !matches!(
                m.thread_state.unwrap_or(ThreadState::Open),
                ThreadState::Open | ThreadState::Paused
            )
        {
            continue;
        }
        let core =
            !is_thread && !is_historical && (m.user_explicit || m.established_actor == Actor::User);
        let lexical = if is_thread && continuation_query {
            1.0
        } else {
            matcher.relevance(&m.memory_id, &m.content)
        };
        let semantic = if semantic_active && query_embedding.is_some() {
            semantic_score(
                conn,
                embedding_model.unwrap_or_default(),
                query_embedding.unwrap_or_default(),
                "memory",
                &m.memory_id,
                &m.content,
            )?
        } else {
            0.0
        };
        let semantic_hit = semantic_active && semantic >= semantic_threshold;
        let relevance = if lexical > 0.0 && semantic_hit {
            (lexical.max(semantic) + 0.15).min(1.5)
        } else {
            lexical.max(if semantic_hit { semantic } else { 0.0 })
        };
        // A non-empty query is selective: memories (and threads) must match
        // lexically/semantically or the explicit continuation intent. The host
        // chat recall can additionally keep up to 3 high-trust core viewpoints.
        // Historical (superseded) statements never get the core bypass.
        if relevance <= 0.0 && !(include_core && core && !matcher.query_empty) {
            continue;
        }
        let relevance = if relevance <= 0.0 { 0.3 } else { relevance };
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
        let recency = if is_thread {
            m.last_active_at.unwrap_or(m.updated_at)
        } else {
            m.updated_at
        };
        let mut score =
            scope_weight * trust * freshness(recency, as_of) * m.confidence * (0.4 + relevance);
        if is_thread && continuation_query {
            score *= 1.5;
        }
        if is_historical {
            // Old statements are visible in the recall pool but clearly
            // down-weighted as beliefs; retrospective questions boost them.
            score *= if retrospective_query { 1.8 } else { 0.35 };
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
            created_at: Some(m.created_at),
            updated_at: m.updated_at,
            score,
            kind: m.kind,
            thread_state: m.thread_state,
            open_question: m.open_question.clone(),
            topic: m.topic.clone(),
            occurrence_count: m.occurrence_count,
            last_active_at: m.last_active_at,
            core,
            status: m.status,
            superseded_by: if is_historical {
                superseded_by(conn, &m.memory_id)?
            } else {
                None
            },
        });
    }
    items.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.status.as_str().cmp(b.status.as_str()))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.memory_id.cmp(&b.memory_id))
    });
    // Slot budget: cap always-on core profile memories and cap historical
    // statements so low-confidence old beliefs add context without crowding
    // out current facts.
    let max_historical = if retrospective_query { 3 } else { 2 };
    let mut kept: Vec<ContextItem> = Vec::with_capacity(limit.min(items.len()));
    let mut core_kept = 0usize;
    let mut historical_kept = 0usize;
    for item in items {
        if item.status == MemoryStatus::Superseded {
            if historical_kept >= max_historical {
                continue;
            }
            historical_kept += 1;
        } else if item.core {
            if core_kept >= 3 {
                continue;
            }
            core_kept += 1;
        }
        kept.push(item);
        if kept.len() >= limit {
            break;
        }
    }
    items = kept;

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
        for (neighbour_id, base_score) in neighbours {
            if items.len() >= limit {
                break;
            }
            let Some(m) = by_id.get(neighbour_id.as_str()) else {
                continue;
            };
            let historical = m.status == MemoryStatus::Superseded;
            let valid = if historical {
                m.valid_from.is_none_or(|from| from <= as_of)
            } else {
                valid_at(m, as_of)
            };
            if (m.status != MemoryStatus::Active && !historical)
                || !scope_allowed(&m.scope, &ctx)
                || !valid
            {
                continue;
            }
            if historical {
                let current_historical = items
                    .iter()
                    .filter(|i| i.status == MemoryStatus::Superseded)
                    .count();
                if current_historical >= max_historical {
                    continue;
                }
            }
            let score = if historical {
                base_score * 0.35
            } else {
                base_score
            };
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
                created_at: Some(m.created_at),
                updated_at: m.updated_at,
                score,
                kind: m.kind,
                thread_state: m.thread_state,
                open_question: m.open_question.clone(),
                topic: m.topic.clone(),
                occurrence_count: m.occurrence_count,
                last_active_at: m.last_active_at,
                core: false,
                status: m.status,
                superseded_by: if historical {
                    superseded_by(conn, &m.memory_id)?
                } else {
                    None
                },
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

    let mut view = ContextView {
        as_of,
        items,
        conflicts,
        evidence,
        events,
        changes,
        context_xml: String::new(),
        rules: crate::render::memory_context_rules().to_string(),
    };
    view.context_xml = crate::render::render_recall_context(&view);
    Ok(view)
}
