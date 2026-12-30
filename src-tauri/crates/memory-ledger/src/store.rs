use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::domain::{
    normalize_content, Actor, EventAction, EventLink, EventNode, EventPayload, EventRecord,
    MemoryEventLink, MemoryKind, MemoryStatus, RelationKind, Scope, ThreadState,
};
use crate::error::LedgerError;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS conversations (
    conversation_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
    turn_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    started_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    tool_calls TEXT,
    tool_results TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    source_ids TEXT NOT NULL DEFAULT '[]',
    reason TEXT,
    payload TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
    memory_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    previous_status TEXT,
    forgotten_previous_status TEXT,
    current_version INTEGER NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_key TEXT,
    valid_from TEXT,
    valid_to TEXT,
    confidence REAL NOT NULL,
    user_explicit INTEGER NOT NULL DEFAULT 0,
    established_actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'viewpoint',
    thread_state TEXT,
    open_question TEXT,
    topic TEXT,
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    last_active_at TEXT
);

CREATE TABLE IF NOT EXISTS memory_versions (
    memory_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    normalized_content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_event_seq INTEGER NOT NULL,
    superseded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (memory_id, version)
);

CREATE TABLE IF NOT EXISTS memory_evidence (
    memory_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (memory_id, message_id)
);

CREATE TABLE IF NOT EXISTS memory_relations (
    from_memory_id TEXT NOT NULL,
    to_memory_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_memory_id, to_memory_id, kind)
);

-- Layer 1b: factual events extracted from conversation evidence (no judgements).
CREATE TABLE IF NOT EXISTS event_nodes (
    event_id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    normalized_content TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_key TEXT,
    occurred_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_evidence (
    event_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (event_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_event_nodes_norm ON event_nodes(normalized_content, scope_kind);

-- Edges from layer-2 viewpoints (memories) to layer-1b events.
CREATE TABLE IF NOT EXISTS memory_event_edges (
    memory_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT,
    source_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    PRIMARY KEY (memory_id, event_id, kind)
);

-- Semantic index owned by the ledger. Vectors are supplied by a host-side
-- embedder; the ledger stores them keyed by content hash so stale vectors are
-- ignored after a revision or model change.
CREATE TABLE IF NOT EXISTS embeddings (
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    model TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_kind, owner_id, model)
);

-- Per-conversation progress cursor for the host-driven engine. It points at the
-- last message rowid (ingestion order) already processed by a completed pass.
CREATE TABLE IF NOT EXISTS engine_cursors (
    conversation_id TEXT PRIMARY KEY,
    last_rowid INTEGER NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    memory_id UNINDEXED,
    content,
    tokenize='trigram'
);

CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_turns_conv ON turns(conversation_id);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_msg ON memory_evidence(message_id);
CREATE INDEX IF NOT EXISTS idx_event_evidence_msg ON event_evidence(message_id);
CREATE INDEX IF NOT EXISTS idx_mem_event_edges_event ON memory_event_edges(event_id);
"#;

fn ensure_column(conn: &Connection, table: &str, name: &str, ddl: &str) -> Result<(), LedgerError> {
    let count: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1"),
        [name],
        |r| r.get(0),
    )?;
    if count == 0 {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {ddl}"), [])?;
    }
    Ok(())
}

pub(crate) fn init_schema(conn: &Connection) -> Result<(), LedgerError> {
    // Schema creation, index creation and column migrations run in one
    // transaction so two processes opening a fresh database cannot race the
    // check-then-ALTER migration and leave one of them with a broken ledger.
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    // Lightweight migrations for databases created before newer columns existed.
    ensure_column(
        &tx,
        "memories",
        "forgotten_previous_status",
        "forgotten_previous_status TEXT",
    )?;
    ensure_column(
        &tx,
        "memories",
        "kind",
        "kind TEXT NOT NULL DEFAULT 'viewpoint'",
    )?;
    ensure_column(&tx, "memories", "thread_state", "thread_state TEXT")?;
    ensure_column(&tx, "memories", "open_question", "open_question TEXT")?;
    ensure_column(&tx, "memories", "topic", "topic TEXT")?;
    ensure_column(
        &tx,
        "memories",
        "occurrence_count",
        "occurrence_count INTEGER NOT NULL DEFAULT 1",
    )?;
    ensure_column(&tx, "memories", "last_active_at", "last_active_at TEXT")?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn format_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn parse_ts(s: &str) -> Result<DateTime<Utc>, LedgerError> {
    DateTime::parse_from_rfc3339(s)
        .map(|d| d.with_timezone(&Utc))
        .map_err(|e| LedgerError::Storage(format!("invalid timestamp {s:?}: {e}")))
}

fn parse_opt_ts(s: Option<String>) -> Result<Option<DateTime<Utc>>, LedgerError> {
    match s {
        Some(v) => Ok(Some(parse_ts(&v)?)),
        None => Ok(None),
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct MemoryRow {
    pub memory_id: String,
    pub status: MemoryStatus,
    pub previous_status: Option<MemoryStatus>,
    pub forgotten_previous_status: Option<MemoryStatus>,
    pub current_version: i64,
    pub scope: Scope,
    pub valid_from: Option<DateTime<Utc>>,
    pub valid_to: Option<DateTime<Utc>>,
    pub confidence: f64,
    pub user_explicit: bool,
    pub established_actor: Actor,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub kind: MemoryKind,
    pub thread_state: Option<ThreadState>,
    pub open_question: Option<String>,
    pub topic: Option<String>,
    pub occurrence_count: i64,
    pub last_active_at: Option<DateTime<Utc>>,
}

pub(crate) fn load_memory(
    conn: &Connection,
    memory_id: &str,
) -> Result<Option<MemoryRow>, LedgerError> {
    let raw = conn
        .query_row(
            "SELECT memory_id, status, previous_status, forgotten_previous_status,
                    current_version, scope_kind, scope_key,
                    valid_from, valid_to, confidence, user_explicit, established_actor,
                    created_at, updated_at, kind, thread_state, open_question, topic,
                    occurrence_count, last_active_at
             FROM memories WHERE memory_id = ?1",
            [memory_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, f64>(9)?,
                    r.get::<_, i64>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, String>(14)?,
                    r.get::<_, Option<String>>(15)?,
                    r.get::<_, Option<String>>(16)?,
                    r.get::<_, Option<String>>(17)?,
                    r.get::<_, i64>(18)?,
                    r.get::<_, Option<String>>(19)?,
                ))
            },
        )
        .optional()?;

    let Some((
        memory_id,
        status,
        previous_status,
        forgotten_previous_status,
        current_version,
        scope_kind,
        scope_key,
        valid_from,
        valid_to,
        confidence,
        user_explicit,
        established_actor,
        created_at,
        updated_at,
        kind,
        thread_state,
        open_question,
        topic,
        occurrence_count,
        last_active_at,
    )) = raw
    else {
        return Ok(None);
    };

    Ok(Some(MemoryRow {
        memory_id,
        status: MemoryStatus::parse(&status)?,
        previous_status: match previous_status {
            Some(s) => Some(MemoryStatus::parse(&s)?),
            None => None,
        },
        forgotten_previous_status: match forgotten_previous_status {
            Some(s) => Some(MemoryStatus::parse(&s)?),
            None => None,
        },
        current_version,
        scope: Scope::from_parts(&scope_kind, scope_key.as_deref())?,
        valid_from: parse_opt_ts(valid_from)?,
        valid_to: parse_opt_ts(valid_to)?,
        confidence,
        user_explicit: user_explicit != 0,
        established_actor: Actor::parse(&established_actor)?,
        created_at: parse_ts(&created_at)?,
        updated_at: parse_ts(&updated_at)?,
        kind: MemoryKind::parse(&kind)?,
        thread_state: match thread_state {
            Some(s) => Some(ThreadState::parse(&s)?),
            None => None,
        },
        open_question,
        topic,
        occurrence_count,
        last_active_at: parse_opt_ts(last_active_at)?,
    }))
}

pub(crate) fn require_memory(conn: &Connection, memory_id: &str) -> Result<MemoryRow, LedgerError> {
    load_memory(conn, memory_id)?
        .ok_or_else(|| LedgerError::NotFound(format!("memory {memory_id}")))
}

pub(crate) fn current_content(conn: &Connection, memory_id: &str) -> Result<String, LedgerError> {
    current_content_opt(conn, memory_id)?
        .ok_or_else(|| LedgerError::NotFound(format!("memory {memory_id}")))
}

pub(crate) fn current_content_opt(
    conn: &Connection,
    memory_id: &str,
) -> Result<Option<String>, LedgerError> {
    let content: Option<String> = conn
        .query_row(
            "SELECT v.content FROM memories m
             JOIN memory_versions v ON v.memory_id = m.memory_id AND v.version = m.current_version
             WHERE m.memory_id = ?1",
            [memory_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(content)
}

pub(crate) fn evidence_ids(conn: &Connection, memory_id: &str) -> Result<Vec<String>, LedgerError> {
    let mut stmt = conn.prepare(
        "SELECT message_id FROM memory_evidence WHERE memory_id = ?1 ORDER BY message_id",
    )?;
    let rows = stmt.query_map([memory_id], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub(crate) fn refresh_fts(
    conn: &Connection,
    memory_id: &str,
    content: &str,
) -> Result<(), LedgerError> {
    conn.execute("DELETE FROM memories_fts WHERE memory_id = ?1", [memory_id])?;
    conn.execute(
        "INSERT INTO memories_fts (memory_id, content) VALUES (?1, ?2)",
        params![memory_id, content],
    )?;
    Ok(())
}

fn payload_of(ev: &EventRecord) -> Result<EventPayload, LedgerError> {
    serde_json::from_value(ev.payload.clone())
        .map_err(|e| LedgerError::Storage(format!("invalid event payload: {e}")))
}

/// Apply one ledger event to the projection tables. Used both when appending
/// new events and when replaying the ledger from scratch.
pub(crate) fn apply_event(conn: &Connection, ev: &EventRecord) -> Result<(), LedgerError> {
    let now_str = format_ts(ev.created_at);
    match ev.action {
        EventAction::Propose => {
            let EventPayload::Propose {
                content,
                scope,
                valid_from,
                valid_to,
                confidence,
                user_explicit,
                relations,
                events,
                kind,
                thread_state,
                open_question,
                topic,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage("payload mismatch for propose".into()));
            };
            if load_memory(conn, &ev.memory_id)?.is_some() {
                return Err(LedgerError::Conflict(format!(
                    "memory {} already exists",
                    ev.memory_id
                )));
            }
            let last_active_at = if kind == MemoryKind::Thread {
                Some(now_str.clone())
            } else {
                None
            };
            conn.execute(
                "INSERT INTO memories (memory_id, status, previous_status, current_version,
                    scope_kind, scope_key, valid_from, valid_to, confidence, user_explicit,
                    established_actor, created_at, updated_at, kind, thread_state,
                    open_question, topic, occurrence_count, last_active_at)
                 VALUES (?1, 'candidate', NULL, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9,
                    ?10, ?11, ?12, ?13, 1, ?14)",
                params![
                    ev.memory_id,
                    scope.kind(),
                    scope.key(),
                    valid_from.map(format_ts),
                    valid_to.map(format_ts),
                    confidence,
                    if user_explicit { 1 } else { 0 },
                    ev.actor.as_str(),
                    now_str,
                    kind.as_str(),
                    thread_state.map(ThreadState::as_str),
                    open_question,
                    topic,
                    last_active_at,
                ],
            )?;
            conn.execute(
                "INSERT INTO memory_versions (memory_id, version, content, normalized_content,
                    created_at, created_event_seq, superseded)
                 VALUES (?1, 1, ?2, ?3, ?4, ?5, 0)",
                params![
                    ev.memory_id,
                    content,
                    normalize_content(&content),
                    now_str,
                    ev.seq,
                ],
            )?;
            for sid in &ev.source_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_evidence (memory_id, message_id)
                     SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?2)",
                    params![ev.memory_id, sid],
                )?;
            }
            for rel in &relations {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_relations (from_memory_id, to_memory_id, kind, created_at)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![ev.memory_id, rel.target_memory_id, rel.kind.as_str(), now_str],
                )?;
            }
            for link in &events {
                link_memory_events(
                    conn,
                    &ev.memory_id,
                    std::slice::from_ref(link),
                    None,
                    &now_str,
                )?;
            }
            refresh_fts(conn, &ev.memory_id, &content)?;
        }
        EventAction::Activate => {
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Candidate | MemoryStatus::Uncertain => {}
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot activate memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
            let user_activated = ev.actor == Actor::User;
            let new_confidence = if user_activated { 1.0 } else { m.confidence };
            conn.execute(
                "UPDATE memories SET status = 'active',
                    user_explicit = ?1,
                    established_actor = ?2,
                    confidence = ?3,
                    updated_at = ?4
                 WHERE memory_id = ?5",
                params![
                    if m.user_explicit || user_activated {
                        1
                    } else {
                        0
                    },
                    if user_activated {
                        Actor::User.as_str()
                    } else {
                        m.established_actor.as_str()
                    },
                    new_confidence,
                    now_str,
                    ev.memory_id,
                ],
            )?;
        }
        EventAction::Revise => {
            let EventPayload::Revise {
                content,
                scope,
                valid_from,
                valid_to,
                confidence,
                from_candidate_id,
                thread_state,
                open_question,
                topic,
                occurrence_delta,
                events: revised_events,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage("payload mismatch for revise".into()));
            };
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot revise memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
            let has_content = content.is_some();
            let mut new_version = m.current_version;
            if let Some(new_content) = content {
                if new_content.trim().is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "revised content must not be empty".into(),
                    ));
                }
                conn.execute(
                    "UPDATE memory_versions SET superseded = 1 WHERE memory_id = ?1 AND version = ?2",
                    params![ev.memory_id, m.current_version],
                )?;
                new_version = m.current_version + 1;
                conn.execute(
                    "INSERT INTO memory_versions (memory_id, version, content, normalized_content,
                        created_at, created_event_seq, superseded)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
                    params![
                        ev.memory_id,
                        new_version,
                        new_content,
                        normalize_content(&new_content),
                        now_str,
                        ev.seq,
                    ],
                )?;
                refresh_fts(conn, &ev.memory_id, &new_content)?;
            }
            for sid in &ev.source_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_evidence (memory_id, message_id)
                     SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?2)",
                    params![ev.memory_id, sid],
                )?;
            }
            let new_scope = scope.unwrap_or(m.scope);
            let new_valid_from = valid_from.or(m.valid_from);
            let new_valid_to = valid_to.or(m.valid_to);
            // A content correction by the user or an agent tool acting on the
            // user's explicit instruction confirms the memory (active). Direct
            // user corrections carry full confidence/provenance; agent-tool
            // corrections keep `agent_tool` provenance and the lower priority.
            // A validity-only revision such as `expire` does not change status.
            let revising_actor = matches!(ev.actor, Actor::User | Actor::AgentTool);
            let user_content_revision = ev.actor == Actor::User && has_content;
            let content_revision = revising_actor && has_content;
            let new_confidence = if user_content_revision {
                1.0
            } else if content_revision && ev.actor == Actor::AgentTool {
                0.9
            } else {
                confidence.unwrap_or(m.confidence).clamp(0.0, 1.0)
            };
            let new_status = if content_revision {
                MemoryStatus::Active
            } else {
                m.status
            };
            let next_thread_state = thread_state.or(m.thread_state);
            let next_open_question = open_question.or(m.open_question);
            let next_topic = topic.or(m.topic);
            let next_occurrence = (m.occurrence_count + occurrence_delta).max(1);
            let next_last_active = if m.kind == MemoryKind::Thread {
                Some(now_str.clone())
            } else {
                m.last_active_at.map(format_ts)
            };
            conn.execute(
                "UPDATE memories SET status = ?1, current_version = ?2, scope_kind = ?3,
                    scope_key = ?4, valid_from = ?5, valid_to = ?6, confidence = ?7,
                    user_explicit = ?8, established_actor = ?9, updated_at = ?10,
                    thread_state = ?11, open_question = ?12, topic = ?13,
                    occurrence_count = ?14, last_active_at = ?15
                 WHERE memory_id = ?16",
                params![
                    new_status.as_str(),
                    new_version,
                    new_scope.kind(),
                    new_scope.key(),
                    new_valid_from.map(format_ts),
                    new_valid_to.map(format_ts),
                    new_confidence,
                    if m.user_explicit || user_content_revision {
                        1
                    } else {
                        0
                    },
                    if content_revision {
                        ev.actor.as_str()
                    } else {
                        m.established_actor.as_str()
                    },
                    now_str,
                    next_thread_state.map(ThreadState::as_str),
                    next_open_question,
                    next_topic,
                    next_occurrence,
                    next_last_active,
                    ev.memory_id,
                ],
            )?;
            if !revised_events.is_empty() {
                link_memory_events(
                    conn,
                    &ev.memory_id,
                    &revised_events,
                    Some("linked by revision"),
                    &now_str,
                )?;
            }
            if let Some(candidate_id) = from_candidate_id {
                // Adopting a contradicting candidate: the candidate becomes the
                // superseded predecessor of the revised viewpoint, and the new
                // viewpoint inherits the candidate's event-layer links.
                conn.execute(
                    "INSERT OR IGNORE INTO memory_relations (from_memory_id, to_memory_id, kind, created_at)
                     VALUES (?1, ?2, 'supersedes', ?3)",
                    params![candidate_id, ev.memory_id, now_str],
                )?;
                conn.execute(
                    "INSERT OR IGNORE INTO memory_event_edges
                        (memory_id, event_id, kind, reason, source_ids, created_at)
                     SELECT ?1, e.event_id, e.kind, e.reason, e.source_ids, ?2
                     FROM memory_event_edges e
                     JOIN event_nodes n ON n.event_id = e.event_id
                     WHERE e.memory_id = ?3",
                    params![ev.memory_id, now_str, candidate_id],
                )?;
            }
        }
        EventAction::Reinforce => {
            let EventPayload::Reinforce {
                confidence_delta,
                events,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage(
                    "payload mismatch for reinforce".into(),
                ));
            };
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot reinforce memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
            for sid in &ev.source_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_evidence (memory_id, message_id)
                     SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?2)",
                    params![ev.memory_id, sid],
                )?;
            }
            link_memory_events(
                conn,
                &ev.memory_id,
                &events,
                Some("corroborated by extracted event"),
                &now_str,
            )?;
            let new_confidence = (m.confidence + confidence_delta).clamp(0.0, 1.0);
            conn.execute(
                "UPDATE memories SET confidence = ?1, updated_at = ?2 WHERE memory_id = ?3",
                params![new_confidence, now_str, ev.memory_id],
            )?;
        }
        EventAction::Contradict => {
            let EventPayload::Contradict {
                contradicting_memory_id,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage(
                    "payload mismatch for contradict".into(),
                ));
            };
            let m = require_memory(conn, &ev.memory_id)?;
            if let Some(cid) = contradicting_memory_id {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_relations (from_memory_id, to_memory_id, kind, created_at)
                     VALUES (?1, ?2, 'contradicts', ?3)",
                    params![cid, ev.memory_id, now_str],
                )?;
            }
            // Precedence rule: a contradiction only moves an active memory to
            // uncertain when its actor ranks at least as high as the actor that
            // established the memory.
            if m.status == MemoryStatus::Active && ev.actor.rank() >= m.established_actor.rank() {
                conn.execute(
                    "UPDATE memories SET status = 'uncertain', updated_at = ?1 WHERE memory_id = ?2",
                    params![now_str, ev.memory_id],
                )?;
            }
        }
        EventAction::Supersede => {
            let EventPayload::Supersede {
                superseded_by,
                confidence,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage(
                    "payload mismatch for supersede".into(),
                ));
            };
            let m = require_memory(conn, &ev.memory_id)?;
            if !matches!(m.status, MemoryStatus::Active | MemoryStatus::Uncertain) {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot supersede memory {} in status {}",
                    m.memory_id,
                    m.status.as_str()
                )));
            }
            if superseded_by == ev.memory_id {
                return Err(LedgerError::InvalidInput(
                    "a memory cannot supersede itself".into(),
                ));
            }
            let effective_valid_to = m
                .valid_to
                .map_or(ev.created_at, |existing| existing.min(ev.created_at));
            conn.execute(
                "UPDATE memories SET status = 'superseded', confidence = ?1,
                    valid_to = ?2, updated_at = ?3
                 WHERE memory_id = ?4",
                params![
                    confidence.clamp(0.0, 1.0),
                    format_ts(effective_valid_to),
                    now_str,
                    ev.memory_id,
                ],
            )?;
            // A purged replacement memory no longer exists; replay must not
            // resurrect a dangling `supersedes` relation pointing at it.
            let replacement_exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM memories WHERE memory_id = ?1",
                    [&superseded_by],
                    |r| r.get(0),
                )
                .optional()?;
            if replacement_exists.is_some() {
                // A memory can supersede the same predecessor again after
                // A -> B -> A oscillations. Refresh `created_at` so readers that
                // pick the newest incoming `supersedes` edge (`superseded_by`)
                // keep pointing at the actually active successor.
                conn.execute(
                    "INSERT INTO memory_relations
                        (from_memory_id, to_memory_id, kind, created_at)
                     VALUES (?1, ?2, 'supersedes', ?3)
                     ON CONFLICT(from_memory_id, to_memory_id, kind)
                     DO UPDATE SET created_at = excluded.created_at",
                    params![superseded_by, ev.memory_id, now_str],
                )?;
            }
        }
        EventAction::Revive => {
            let EventPayload::Revive {
                confidence,
                user_explicit,
            } = payload_of(ev)?
            else {
                return Err(LedgerError::Storage("payload mismatch for revive".into()));
            };
            let m = require_memory(conn, &ev.memory_id)?;
            if m.status != MemoryStatus::Superseded {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot revive memory {} in status {}",
                    m.memory_id,
                    m.status.as_str()
                )));
            }
            conn.execute(
                "UPDATE memories SET status = 'active', confidence = ?1,
                    valid_to = NULL, updated_at = ?2,
                    user_explicit = CASE WHEN user_explicit = 1 OR ?3 = 1 THEN 1 ELSE 0 END
                 WHERE memory_id = ?4",
                params![
                    confidence.clamp(0.0, 1.0),
                    now_str,
                    if user_explicit || ev.actor == Actor::User {
                        1
                    } else {
                        0
                    },
                    ev.memory_id,
                ],
            )?;
            // A revived memory is active again; no other memory supersedes it.
            conn.execute(
                "DELETE FROM memory_relations WHERE to_memory_id = ?1 AND kind = 'supersedes'",
                params![ev.memory_id],
            )?;
            for sid in &ev.source_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO memory_evidence (memory_id, message_id)
                     SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?2)",
                    params![ev.memory_id, sid],
                )?;
            }
        }
        EventAction::Archive => {
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Candidate
                | MemoryStatus::Active
                | MemoryStatus::Uncertain
                | MemoryStatus::Superseded => {
                    conn.execute(
                        "UPDATE memories SET status = 'archived', previous_status = ?1,
                            forgotten_previous_status = NULL, updated_at = ?2
                         WHERE memory_id = ?3",
                        params![m.status.as_str(), now_str, ev.memory_id],
                    )?;
                }
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot archive memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
        }
        EventAction::Restore => {
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Archived => {
                    let target = m.previous_status.unwrap_or(MemoryStatus::Active);
                    conn.execute(
                        "UPDATE memories SET status = ?1, previous_status = NULL,
                            forgotten_previous_status = NULL, updated_at = ?2
                         WHERE memory_id = ?3",
                        params![target.as_str(), now_str, ev.memory_id],
                    )?;
                }
                MemoryStatus::Forgotten => {
                    let target = m
                        .forgotten_previous_status
                        .or(m.previous_status)
                        .unwrap_or(MemoryStatus::Active);
                    // Restoring a memory that was forgotten while archived must
                    // return to archived first, keeping its archive origin for
                    // the next restore. Otherwise both hidden-state origins are
                    // cleared. (Legacy rows may carry an ambiguous archived
                    // origin; fall back to active afterwards.)
                    let keep_previous = if target == MemoryStatus::Archived {
                        match m.previous_status {
                            Some(MemoryStatus::Archived) | None => None,
                            other => other,
                        }
                    } else {
                        None
                    };
                    conn.execute(
                        "UPDATE memories SET status = ?1, previous_status = ?2,
                            forgotten_previous_status = NULL, updated_at = ?3
                         WHERE memory_id = ?4",
                        params![
                            target.as_str(),
                            keep_previous.map(|s| s.as_str()),
                            now_str,
                            ev.memory_id,
                        ],
                    )?;
                }
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot restore memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
        }
        EventAction::Forget => {
            let m = require_memory(conn, &ev.memory_id)?;
            match m.status {
                MemoryStatus::Archived => {
                    conn.execute(
                        "UPDATE memories SET status = 'forgotten',
                            forgotten_previous_status = 'archived', updated_at = ?1
                         WHERE memory_id = ?2",
                        params![now_str, ev.memory_id],
                    )?;
                }
                MemoryStatus::Candidate
                | MemoryStatus::Active
                | MemoryStatus::Uncertain
                | MemoryStatus::Superseded => {
                    conn.execute(
                        "UPDATE memories SET status = 'forgotten', previous_status = NULL,
                            forgotten_previous_status = ?1, updated_at = ?2
                         WHERE memory_id = ?3",
                        params![m.status.as_str(), now_str, ev.memory_id],
                    )?;
                }
                other => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot forget memory {} in status {}",
                        m.memory_id,
                        other.as_str()
                    )))
                }
            }
        }
        EventAction::Purge => {
            conn.execute("DELETE FROM memories WHERE memory_id = ?1", [&ev.memory_id])?;
            conn.execute(
                "DELETE FROM memory_versions WHERE memory_id = ?1",
                [&ev.memory_id],
            )?;
            conn.execute(
                "DELETE FROM memory_evidence WHERE memory_id = ?1",
                [&ev.memory_id],
            )?;
            conn.execute(
                "DELETE FROM memory_relations WHERE from_memory_id = ?1 OR to_memory_id = ?1",
                [&ev.memory_id],
            )?;
            conn.execute(
                "DELETE FROM memory_event_edges WHERE memory_id = ?1",
                [&ev.memory_id],
            )?;
            conn.execute(
                "DELETE FROM memories_fts WHERE memory_id = ?1",
                [&ev.memory_id],
            )?;
            conn.execute(
                "DELETE FROM embeddings WHERE owner_kind = 'memory' AND owner_id = ?1",
                [&ev.memory_id],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn read_events(
    conn: &Connection,
    memory_id: Option<&str>,
) -> Result<Vec<EventRecord>, LedgerError> {
    let sql = match memory_id {
        Some(_) => {
            "SELECT seq, memory_id, action, actor, source_ids, reason, payload, created_at
             FROM memory_events WHERE memory_id = ?1 ORDER BY seq"
        }
        None => {
            "SELECT seq, memory_id, action, actor, source_ids, reason, payload, created_at
             FROM memory_events ORDER BY seq"
        }
    };
    let mut stmt = conn.prepare(sql)?;
    let map_row = |r: &rusqlite::Row<'_>| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, Option<String>>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, String>(7)?,
        ))
    };
    let raw_rows: Vec<_> = match memory_id {
        Some(id) => stmt
            .query_map([id], map_row)?
            .collect::<Result<Vec<_>, _>>()?,
        None => stmt
            .query_map([], map_row)?
            .collect::<Result<Vec<_>, _>>()?,
    };
    let mut out = Vec::with_capacity(raw_rows.len());
    for (seq, memory_id, action, actor, source_ids, reason, payload, created_at) in raw_rows {
        let payload: Value = match payload {
            Some(p) if !p.is_empty() => serde_json::from_str(&p)?,
            _ => Value::Null,
        };
        let source_ids: Vec<String> = serde_json::from_str(&source_ids)?;
        out.push(EventRecord {
            seq,
            memory_id,
            action: EventAction::parse(&action)?,
            actor: Actor::parse(&actor)?,
            source_ids,
            reason,
            payload,
            created_at: parse_ts(&created_at)?,
        });
    }
    Ok(out)
}

pub(crate) fn event_evidence_ids(
    conn: &Connection,
    event_id: &str,
) -> Result<Vec<String>, LedgerError> {
    let mut stmt = conn
        .prepare("SELECT message_id FROM event_evidence WHERE event_id = ?1 ORDER BY message_id")?;
    let rows = stmt.query_map([event_id], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

type EventRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
);

pub(crate) fn load_event_node(
    conn: &Connection,
    event_id: &str,
) -> Result<Option<EventNode>, LedgerError> {
    let raw: Option<EventRow> = conn
        .query_row(
            "SELECT event_id, content, scope_kind, scope_key, occurred_at, created_at, updated_at
             FROM event_nodes WHERE event_id = ?1",
            [event_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((event_id, content, scope_kind, scope_key, occurred_at, created_at, updated_at)) = raw
    else {
        return Ok(None);
    };
    Ok(Some(EventNode {
        evidence_ids: event_evidence_ids(conn, &event_id)?,
        event_id,
        content,
        scope: Scope::from_parts(&scope_kind, scope_key.as_deref())?,
        occurred_at: parse_opt_ts(occurred_at)?,
        created_at: parse_ts(&created_at)?,
        updated_at: parse_ts(&updated_at)?,
    }))
}

pub(crate) fn memory_event_links(
    conn: &Connection,
    memory_id: &str,
) -> Result<Vec<MemoryEventLink>, LedgerError> {
    let mut stmt = conn.prepare(
        "SELECT memory_id, event_id, kind, reason, source_ids, created_at
         FROM memory_event_edges WHERE memory_id = ?1
         ORDER BY created_at ASC, event_id ASC, kind ASC",
    )?;
    let rows = stmt.query_map([memory_id], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (memory_id, event_id, kind, reason, source_ids, created_at) = row?;
        let source_ids: Vec<String> = serde_json::from_str(&source_ids)?;
        out.push(MemoryEventLink {
            memory_id,
            event_id,
            kind: RelationKind::parse(&kind)?,
            reason,
            source_ids,
            created_at: parse_ts(&created_at)?,
        });
    }
    Ok(out)
}

pub(crate) fn event_nodes_for_memory(
    conn: &Connection,
    memory_id: &str,
) -> Result<Vec<EventNode>, LedgerError> {
    let event_ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT event_id FROM memory_event_edges
             WHERE memory_id = ?1 ORDER BY event_id",
        )?;
        let rows = stmt.query_map([memory_id], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut out = Vec::new();
    for event_id in event_ids {
        if let Some(node) = load_event_node(conn, &event_id)? {
            out.push(node);
        }
    }
    Ok(out)
}

/// Insert viewpoint→event edges from an event payload. Missing event nodes are
/// skipped so a replay after `purge_conversation` cannot resurrect dangling
/// edges from historical Propose/Reinforce events.
/// Stable FNV-1a 64-bit hash used as the embedding cache key. It is not a
/// cryptographic hash; it only has to detect content changes across runs.
pub(crate) fn content_hash(content: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in content.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}:{}", content.len())
}

pub(crate) fn encode_vector(vector: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vector.len() * 4);
    for value in vector {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

pub(crate) fn decode_vector(bytes: &[u8]) -> Vec<f32> {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|chunk| f32::from_le_bytes(*chunk))
        .collect()
}

pub(crate) fn load_embedding(
    conn: &Connection,
    owner_kind: &str,
    owner_id: &str,
    model: &str,
    expected_hash: &str,
) -> Result<Option<Vec<f32>>, LedgerError> {
    let raw: Option<(String, i64, Vec<u8>)> = conn
        .query_row(
            "SELECT content_hash, dim, vector FROM embeddings
             WHERE owner_kind = ?1 AND owner_id = ?2 AND model = ?3",
            params![owner_kind, owner_id, model],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((hash, dim, bytes)) = raw else {
        return Ok(None);
    };
    if hash != expected_hash || dim < 0 {
        return Ok(None);
    }
    let vector = decode_vector(&bytes);
    if vector.len() as i64 != dim {
        return Ok(None);
    }
    Ok(Some(vector))
}

pub(crate) fn store_embedding(
    conn: &Connection,
    owner_kind: &str,
    owner_id: &str,
    model: &str,
    hash: &str,
    vector: &[f32],
    now_str: &str,
) -> Result<(), LedgerError> {
    conn.execute(
        "INSERT INTO embeddings
            (owner_kind, owner_id, model, content_hash, dim, vector, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(owner_kind, owner_id, model) DO UPDATE SET
            content_hash = excluded.content_hash,
            dim = excluded.dim,
            vector = excluded.vector,
            created_at = excluded.created_at",
        params![
            owner_kind,
            owner_id,
            model,
            hash,
            vector.len() as i64,
            encode_vector(vector),
            now_str,
        ],
    )?;
    Ok(())
}

pub(crate) fn link_memory_events(
    conn: &Connection,
    memory_id: &str,
    events: &[EventLink],
    reason: Option<&str>,
    now_str: &str,
) -> Result<(), LedgerError> {
    for link in events {
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM event_nodes WHERE event_id = ?1",
                [&link.event_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            continue;
        }
        let edge_sources: Vec<String> = event_evidence_ids(conn, &link.event_id)?;
        conn.execute(
            "INSERT OR IGNORE INTO memory_event_edges
                (memory_id, event_id, kind, reason, source_ids, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                memory_id,
                link.event_id,
                link.kind.as_str(),
                reason,
                serde_json::to_string(&edge_sources)?,
                now_str,
            ],
        )?;
    }
    Ok(())
}
