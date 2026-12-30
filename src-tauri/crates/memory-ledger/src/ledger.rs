use std::collections::HashMap;
use std::path::Path;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use uuid::Uuid;

use crate::clock::{Clock, SystemClock};
use crate::domain::{
    normalize_content, Actor, CandidateInput, ContextView, EmbeddingOwnerKind, EmbeddingStats,
    EmbeddingTarget, EventAction, EventInput, EventLink, EventNode, EventPayload, EventRecord,
    EvidenceRef, FeedbackInput, FeedbackResult, IngestResult, IngestTurnInput, LegacyMemoryInput,
    ListMemoriesQuery, MemoryDetail, MemoryKind, MemoryRelation, MemoryStatus, MemorySummary,
    MemoryVersion, ProposeEventOutcome, ProposeOutcome, RecallQuery, RelationKind, Scope,
    SemanticQuery, ThreadState, ThreadUpdateInput,
};
use crate::engine::{EngineRow, TurnRun};
use crate::error::LedgerError;
use crate::extract::{ConversationSnapshot, EvidenceMessage};
use crate::recall;
use crate::store;

struct EventDraft {
    memory_id: String,
    action: EventAction,
    actor: Actor,
    source_ids: Vec<String>,
    reason: Option<String>,
    payload: EventPayload,
}

pub struct Ledger {
    conn: Connection,
    clock: Box<dyn Clock>,
    /// In-flight host-driven engine runs (ephemeral; committed stages persist
    /// in the ledger events, an aborted run simply stops advancing).
    pub(crate) engine_runs: HashMap<String, TurnRun>,
}

impl Ledger {
    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self, LedgerError> {
        Self::open_with_clock(path, Box::new(SystemClock))
    }

    pub fn open_in_memory() -> Result<Self, LedgerError> {
        Self::open_in_memory_with_clock(Box::new(SystemClock))
    }

    pub fn open_with_clock<P: AsRef<Path>>(
        path: P,
        clock: Box<dyn Clock>,
    ) -> Result<Self, LedgerError> {
        let conn = Connection::open(path)?;
        Self::from_connection(conn, clock)
    }

    pub fn open_in_memory_with_clock(clock: Box<dyn Clock>) -> Result<Self, LedgerError> {
        let conn = Connection::open_in_memory()?;
        Self::from_connection(conn, clock)
    }

    fn from_connection(conn: Connection, clock: Box<dyn Clock>) -> Result<Self, LedgerError> {
        store::init_schema(&conn)?;
        Ok(Ledger {
            conn,
            clock,
            engine_runs: HashMap::new(),
        })
    }

    // ------------------------------------------------------------------
    // Evidence layer
    // ------------------------------------------------------------------

    pub fn ingest_turn(&mut self, input: IngestTurnInput) -> Result<IngestResult, LedgerError> {
        if input.conversation_id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "conversation_id must not be empty".into(),
            ));
        }
        if input.turn_id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "turn_id must not be empty".into(),
            ));
        }
        if input.messages.is_empty() {
            return Err(LedgerError::InvalidInput(
                "a turn must contain at least one message".into(),
            ));
        }
        for m in &input.messages {
            if m.message_id.trim().is_empty() {
                return Err(LedgerError::InvalidInput(
                    "message_id must not be empty".into(),
                ));
            }
            if !matches!(m.role.as_str(), "user" | "assistant" | "tool" | "system") {
                return Err(LedgerError::InvalidInput(format!(
                    "invalid message role {:?}; expected user/assistant/tool/system",
                    m.role
                )));
            }
        }

        let now = self.clock.now();
        let tx = self.conn.transaction()?;

        let conv_exists: Option<String> = tx
            .query_row(
                "SELECT conversation_id FROM conversations WHERE conversation_id = ?1",
                [&input.conversation_id],
                |r| r.get(0),
            )
            .optional()?;
        if conv_exists.is_none() {
            tx.execute(
                "INSERT INTO conversations (conversation_id, created_at) VALUES (?1, ?2)",
                params![input.conversation_id, store::format_ts(now)],
            )?;
        }

        let existing_turn: Option<String> = tx
            .query_row(
                "SELECT conversation_id FROM turns WHERE turn_id = ?1",
                [&input.turn_id],
                |r| r.get(0),
            )
            .optional()?;
        match existing_turn {
            Some(cid) if cid != input.conversation_id => {
                return Err(LedgerError::Conflict(format!(
                    "turn {} already belongs to conversation {}",
                    input.turn_id, cid
                )));
            }
            Some(_) => {}
            None => {
                tx.execute(
                    "INSERT INTO turns (turn_id, conversation_id, started_at, created_at)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![
                        input.turn_id,
                        input.conversation_id,
                        input.started_at.map(store::format_ts),
                        store::format_ts(now),
                    ],
                )?;
            }
        }

        let mut inserted_messages = 0usize;
        let mut existing_messages = 0usize;
        for m in &input.messages {
            let tool_calls = m.tool_calls.as_ref().map(Value::to_string);
            let tool_results = m.tool_results.as_ref().map(Value::to_string);
            type StoredMessage = (
                String,
                String,
                String,
                String,
                Option<String>,
                Option<String>,
            );
            let existing: Option<StoredMessage> = tx
                .query_row(
                    "SELECT conversation_id, turn_id, role, content, tool_calls, tool_results
                     FROM messages WHERE message_id = ?1",
                    [&m.message_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, Option<String>>(5)?,
                        ))
                    },
                )
                .optional()?;
            match existing {
                Some((cid, tid, role, content, tc, tr)) => {
                    if cid != input.conversation_id
                        || tid != input.turn_id
                        || role != m.role
                        || content != m.content
                        || tc != tool_calls
                        || tr != tool_results
                    {
                        return Err(LedgerError::Conflict(format!(
                            "message {} already exists with different content",
                            m.message_id
                        )));
                    }
                    existing_messages += 1;
                }
                None => {
                    let created_at = m.created_at.unwrap_or(now);
                    tx.execute(
                        "INSERT INTO messages (message_id, conversation_id, turn_id, role, content,
                            tool_calls, tool_results, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                        params![
                            m.message_id,
                            input.conversation_id,
                            input.turn_id,
                            m.role,
                            m.content,
                            tool_calls,
                            tool_results,
                            store::format_ts(created_at),
                        ],
                    )?;
                    inserted_messages += 1;
                }
            }
        }
        tx.commit()?;

        Ok(IngestResult {
            conversation_id: input.conversation_id,
            turn_id: input.turn_id,
            inserted_messages,
            existing_messages,
        })
    }

    /// Read-only snapshot of a conversation's immutable evidence for a host-side
    /// [`crate::Extractor`]. Messages are ordered by creation time and ingestion
    /// order.
    pub fn conversation_evidence(
        &self,
        conversation_id: &str,
    ) -> Result<ConversationSnapshot, LedgerError> {
        if conversation_id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "conversation_id must not be empty".into(),
            ));
        }
        let exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM conversations WHERE conversation_id = ?1",
                [conversation_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(LedgerError::NotFound(format!(
                "conversation {conversation_id}"
            )));
        }

        let mut stmt = self.conn.prepare(
            "SELECT message_id, conversation_id, turn_id, role, content, tool_calls,
                    tool_results, created_at
             FROM messages WHERE conversation_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([conversation_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
            ))
        })?;
        let mut messages = Vec::new();
        for row in rows {
            let (
                message_id,
                conversation_id,
                turn_id,
                role,
                content,
                tool_calls,
                tool_results,
                created_at,
            ) = row?;
            messages.push(EvidenceMessage {
                message_id,
                conversation_id,
                turn_id,
                role,
                content,
                tool_calls: match tool_calls {
                    Some(v) => Some(serde_json::from_str(&v)?),
                    None => None,
                },
                tool_results: match tool_results {
                    Some(v) => Some(serde_json::from_str(&v)?),
                    None => None,
                },
                created_at: store::parse_ts(&created_at)?,
            });
        }
        Ok(ConversationSnapshot {
            conversation_id: conversation_id.to_string(),
            messages,
        })
    }

    /// Ids of every message already ingested for this conversation. Hosts use
    /// it to skip unchanged messages instead of re-ingesting the whole
    /// transcript on every save (immutable evidence never needs updates).
    pub fn existing_message_ids(
        &self,
        conversation_id: &str,
    ) -> Result<std::collections::HashSet<String>, LedgerError> {
        let mut stmt = self
            .conn
            .prepare("SELECT message_id FROM messages WHERE conversation_id = ?1")?;
        let rows = stmt.query_map([conversation_id], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<std::result::Result<std::collections::HashSet<_>, _>>()?)
    }

    // ------------------------------------------------------------------
    // Event plumbing
    // ------------------------------------------------------------------

    fn commit_drafts(&mut self, drafts: Vec<EventDraft>) -> Result<Vec<i64>, LedgerError> {
        let now = self.clock.now();
        self.commit_timed_drafts(drafts.into_iter().map(|draft| (draft, now)).collect())
    }

    fn commit_timed_drafts(
        &mut self,
        drafts: Vec<(EventDraft, DateTime<Utc>)>,
    ) -> Result<Vec<i64>, LedgerError> {
        if drafts.is_empty() {
            return Ok(Vec::new());
        }
        let tx = self.conn.transaction()?;
        let mut seqs = Vec::with_capacity(drafts.len());
        for (draft, now) in drafts {
            let payload_value = serde_json::to_value(&draft.payload)?;
            let payload_text = serde_json::to_string(&payload_value)?;
            let source_json = serde_json::to_string(&draft.source_ids)?;
            tx.execute(
                "INSERT INTO memory_events (memory_id, action, actor, source_ids, reason, payload, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    draft.memory_id,
                    draft.action.as_str(),
                    draft.actor.as_str(),
                    source_json,
                    draft.reason,
                    payload_text,
                    store::format_ts(now),
                ],
            )?;
            let seq = tx.last_insert_rowid();
            let event = EventRecord {
                seq,
                memory_id: draft.memory_id,
                action: draft.action,
                actor: draft.actor,
                source_ids: draft.source_ids,
                reason: draft.reason,
                payload: payload_value,
                created_at: now,
            };
            store::apply_event(&tx, &event)?;
            seqs.push(seq);
        }
        tx.commit()?;
        Ok(seqs)
    }

    // ------------------------------------------------------------------
    // Layer 1b: event nodes (factual, extracted, no judgements)
    // ------------------------------------------------------------------

    /// Record a factual event extracted from conversation evidence. Events
    /// never carry judgements; the same normalized content + scope within a
    /// 7-day window is treated as the same event.
    pub fn propose_event(&mut self, input: EventInput) -> Result<ProposeEventOutcome, LedgerError> {
        let content = input.content.trim().to_string();
        if content.chars().count() < 2 || content.chars().count() > 1000 {
            return Err(LedgerError::InvalidInput(
                "event content must be between 2 and 1000 characters".into(),
            ));
        }
        if input.evidence_ids.is_empty() {
            return Err(LedgerError::InvalidInput(
                "propose_event requires at least one evidence_id".into(),
            ));
        }
        ensure_messages_exist(&self.conn, &input.evidence_ids)?;
        let scope = input.scope.unwrap_or_default();
        validate_scope(&scope)?;
        let now = self.clock.now();
        let normalized = normalize_content(&content);
        let window_start = now - chrono::Duration::days(7);
        let existing: Option<String> = self
            .conn
            .query_row(
                "SELECT event_id FROM event_nodes
                 WHERE normalized_content = ?1 AND scope_kind = ?2
                   AND ((scope_key IS NULL AND ?3 IS NULL) OR scope_key = ?3)
                   AND created_at >= ?4
                 ORDER BY created_at ASC, event_id ASC LIMIT 1",
                params![
                    normalized,
                    scope.kind(),
                    scope.key(),
                    store::format_ts(window_start)
                ],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(existing_event_id) = existing {
            // Deduplication must not drop this occurrence's evidence: the event
            // survives only while at least one quoted message survives, so a
            // repeated statement in another conversation has to stay linked.
            let now_str = store::format_ts(now);
            let tx = self.conn.transaction()?;
            for message_id in &input.evidence_ids {
                tx.execute(
                    "INSERT OR IGNORE INTO event_evidence (event_id, message_id) VALUES (?1, ?2)",
                    params![existing_event_id, message_id],
                )?;
            }
            tx.execute(
                "UPDATE event_nodes SET updated_at = ?1 WHERE event_id = ?2",
                params![now_str, existing_event_id],
            )?;
            tx.commit()?;
            return Ok(ProposeEventOutcome::Duplicate { existing_event_id });
        }
        let event_id = Uuid::now_v7().to_string();
        let now_str = store::format_ts(now);
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO event_nodes (event_id, content, normalized_content, scope_kind,
                scope_key, occurred_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                event_id,
                content,
                normalized,
                scope.kind(),
                scope.key(),
                input.occurred_at.map(store::format_ts),
                now_str,
            ],
        )?;
        for message_id in &input.evidence_ids {
            tx.execute(
                "INSERT OR IGNORE INTO event_evidence (event_id, message_id) VALUES (?1, ?2)",
                params![event_id, message_id],
            )?;
        }
        tx.commit()?;
        Ok(ProposeEventOutcome::Created { event_id })
    }

    pub fn list_event_nodes(&self, limit: Option<usize>) -> Result<Vec<EventNode>, LedgerError> {
        let limit = limit.unwrap_or(50).clamp(1, 200) as i64;
        let mut stmt = self.conn.prepare(
            "SELECT event_id FROM event_nodes ORDER BY created_at DESC, event_id ASC LIMIT ?1",
        )?;
        let ids: Vec<String> = stmt
            .query_map([limit], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::new();
        for id in ids {
            if let Some(node) = store::load_event_node(&self.conn, &id)? {
                out.push(node);
            }
        }
        Ok(out)
    }

    // ------------------------------------------------------------------
    // Extraction candidates
    // ------------------------------------------------------------------

    pub fn propose_memory(&mut self, input: CandidateInput) -> Result<ProposeOutcome, LedgerError> {
        self.propose_memory_linked(input, Vec::new(), false)
    }

    /// Propose an extracted viewpoint. `event_ids` attach the layer-1b events
    /// this viewpoint was derived from (their quoted evidence also becomes the
    /// candidate's evidence). `auto_activate` confirms a non-contradicting
    /// candidate immediately as an `extracted` viewpoint (Phase 0).
    pub fn propose_memory_linked(
        &mut self,
        input: CandidateInput,
        event_ids: Vec<String>,
        auto_activate: bool,
    ) -> Result<ProposeOutcome, LedgerError> {
        let mut input = input;
        let content = input.content.trim().to_string();
        if content.is_empty() {
            return Err(LedgerError::InvalidInput(
                "content must not be empty".into(),
            ));
        }
        for event_id in &event_ids {
            if store::load_event_node(&self.conn, event_id)?.is_none() {
                return Err(LedgerError::NotFound(format!("event {event_id}")));
            }
            for message_id in store::event_evidence_ids(&self.conn, event_id)? {
                if !input.evidence_ids.contains(&message_id) {
                    input.evidence_ids.push(message_id);
                }
            }
        }
        if input.evidence_ids.is_empty() {
            return Err(LedgerError::InvalidInput(
                "propose_memory requires at least one evidence_id".into(),
            ));
        }
        ensure_messages_exist(&self.conn, &input.evidence_ids)?;
        validate_validity(input.valid_from, input.valid_to)?;
        let kind = input.kind;
        let (thread_state, open_question, topic) = if kind == MemoryKind::Thread {
            (
                Some(input.thread_state.unwrap_or(ThreadState::Open)),
                input.open_question,
                input.topic,
            )
        } else {
            (None, None, None)
        };

        let mut supports = Vec::new();
        let mut others = Vec::new();
        for hint in input.relations {
            if hint.kind == RelationKind::Supersedes {
                return Err(LedgerError::InvalidInput(
                    "supersedes is generated by revise and cannot be proposed directly".into(),
                ));
            }
            if hint.target_memory_id.is_empty() {
                return Err(LedgerError::InvalidInput(
                    "relation target_memory_id must not be empty".into(),
                ));
            }
            let target = store::require_memory(&self.conn, &hint.target_memory_id)?;
            if target.status == MemoryStatus::Forgotten {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot link a candidate to forgotten memory {}",
                    hint.target_memory_id
                )));
            }
            if hint.kind == RelationKind::Supports {
                supports.push(hint);
            } else {
                others.push(hint);
            }
        }
        if !supports.is_empty() && !others.is_empty() {
            return Err(LedgerError::InvalidInput(
                "supports hints cannot be mixed with contradicts/related_to hints".into(),
            ));
        }

        if !supports.is_empty() {
            let mut target_ids: Vec<String> = Vec::new();
            for hint in &supports {
                if !target_ids.contains(&hint.target_memory_id) {
                    target_ids.push(hint.target_memory_id.clone());
                }
            }
            let mut drafts = Vec::new();
            for target in &target_ids {
                let m = store::require_memory(&self.conn, target)?;
                match m.status {
                    MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
                    other => {
                        return Err(LedgerError::InvalidTransition(format!(
                            "cannot reinforce memory {target} in status {}",
                            other.as_str()
                        )))
                    }
                }
                drafts.push(EventDraft {
                    memory_id: target.clone(),
                    action: EventAction::Reinforce,
                    actor: Actor::Extracted,
                    source_ids: input.evidence_ids.clone(),
                    reason: Some("directed support from extracted proposal".into()),
                    payload: EventPayload::Reinforce {
                        confidence_delta: 0.05,
                        events: event_ids
                            .iter()
                            .map(|event_id| EventLink {
                                event_id: event_id.clone(),
                                kind: RelationKind::Supports,
                            })
                            .collect(),
                    },
                });
            }
            self.commit_drafts(drafts)?;
            return Ok(ProposeOutcome::Reinforced {
                memory_ids: target_ids,
            });
        }

        let normalized = normalize_content(&content);
        if let Some(existing) = find_duplicate(&self.conn, &normalized)? {
            return Ok(ProposeOutcome::Duplicate {
                existing_memory_id: existing,
            });
        }
        // Forgotten barrier: background extraction must not silently re-learn
        // content the user asked to forget. Explicit user Remember is still
        // allowed to recreate it.
        if let Some(forgotten) = find_forgotten(&self.conn, &normalized)? {
            return Ok(ProposeOutcome::Forgotten {
                memory_id: forgotten,
            });
        }

        let scope = input.scope.unwrap_or_default();
        validate_scope(&scope)?;
        let confidence = match input.confidence {
            Some(c) if !c.is_finite() || !(0.0..=1.0).contains(&c) => {
                return Err(LedgerError::InvalidInput(format!(
                    "confidence must be between 0 and 1, got {c}"
                )))
            }
            Some(c) => c,
            None => 0.5,
        };
        let memory_id = Uuid::now_v7().to_string();
        let has_contradiction = others.iter().any(|h| h.kind == RelationKind::Contradicts);
        let relations = others
            .into_iter()
            .map(|h| crate::domain::RelationLink {
                target_memory_id: h.target_memory_id,
                kind: h.kind,
            })
            .collect();
        let event_links: Vec<EventLink> = event_ids
            .iter()
            .map(|event_id| EventLink {
                event_id: event_id.clone(),
                kind: RelationKind::Supports,
            })
            .collect();
        let mut drafts = vec![EventDraft {
            memory_id: memory_id.clone(),
            action: EventAction::Propose,
            actor: Actor::Extracted,
            source_ids: input.evidence_ids,
            reason: None,
            payload: EventPayload::Propose {
                content,
                scope,
                valid_from: input.valid_from,
                valid_to: input.valid_to,
                confidence,
                user_explicit: false,
                relations,
                events: event_links,
                kind,
                thread_state,
                open_question,
                topic,
            },
        }];
        // Phase 0: NEW extracted viewpoints without a contradiction are confirmed
        // immediately (still `extracted` provenance, never `user_explicit`).
        // Contradicting candidates always wait for the user.
        if auto_activate && !has_contradiction {
            drafts.push(EventDraft {
                memory_id: memory_id.clone(),
                action: EventAction::Activate,
                actor: Actor::Extracted,
                source_ids: Vec::new(),
                reason: Some("auto-confirmed extracted viewpoint".into()),
                payload: EventPayload::Activate,
            });
        }
        self.commit_drafts(drafts)?;
        Ok(ProposeOutcome::Created { memory_id })
    }

    // ------------------------------------------------------------------
    // Explicit user feedback
    // ------------------------------------------------------------------

    fn check_expected_version(
        &self,
        memory_id: &str,
        expected_version: Option<i64>,
    ) -> Result<(), LedgerError> {
        let Some(expected) = expected_version else {
            return Ok(());
        };
        let m = store::require_memory(&self.conn, memory_id)?;
        if m.current_version != expected {
            return Err(LedgerError::Conflict(format!(
                "memory {memory_id} version mismatch: expected {expected}, current {}",
                m.current_version
            )));
        }
        Ok(())
    }

    pub fn submit_feedback(&mut self, input: FeedbackInput) -> Result<FeedbackResult, LedgerError> {
        self.submit_feedback_as(input, Actor::User, None)
    }

    /// Submit explicit feedback on behalf of a host-controlled actor. Agent
    /// tools use `Actor::AgentTool` so provenance and priority remain distinct
    /// from direct UI/user feedback. `expected_version` is an optional
    /// optimistic-concurrency guard for operations targeting an existing row.
    pub fn submit_feedback_as(
        &mut self,
        input: FeedbackInput,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        if let Some(target) = feedback_target(&input) {
            self.check_expected_version(target, expected_version)?;
        }
        let explicit_user = actor == Actor::User;
        match input {
            FeedbackInput::Remember {
                content,
                candidate_id,
                scope,
                valid_from,
                valid_to,
                evidence_ids,
            } => {
                if content.is_some() == candidate_id.is_some() {
                    return Err(LedgerError::InvalidInput(
                        "remember requires exactly one of content or candidate_id".into(),
                    ));
                }
                if let Some(candidate_id) = candidate_id {
                    let candidate = store::require_memory(&self.conn, &candidate_id)?;
                    if candidate.status != MemoryStatus::Candidate {
                        return Err(LedgerError::InvalidTransition(format!(
                            "only candidate memories can be activated (current status {})",
                            candidate.status.as_str()
                        )));
                    }
                    if count_active_contradictions(&self.conn, &candidate_id)? > 0 {
                        return Err(LedgerError::Conflict(
                            "candidate conflicts with an active memory; confirm it with an explicit correction instead".into(),
                        ));
                    }
                    self.commit_drafts(vec![EventDraft {
                        memory_id: candidate_id.clone(),
                        action: EventAction::Activate,
                        actor,
                        source_ids: Vec::new(),
                        reason: None,
                        payload: EventPayload::Activate,
                    }])?;
                    return self.feedback_result(&candidate_id, "remember", None);
                }

                let content = content.unwrap_or_default().trim().to_string();
                if content.is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "remember requires non-empty content".into(),
                    ));
                }
                ensure_messages_exist(&self.conn, &evidence_ids)?;
                validate_validity(valid_from, valid_to)?;
                let scope = scope.unwrap_or_default();
                validate_scope(&scope)?;
                let normalized = normalize_content(&content);
                if let Some(existing) = find_duplicate(&self.conn, &normalized)? {
                    return Err(LedgerError::Duplicate(existing));
                }
                let memory_id = Uuid::now_v7().to_string();
                self.commit_drafts(vec![
                    EventDraft {
                        memory_id: memory_id.clone(),
                        action: EventAction::Propose,
                        actor,
                        source_ids: evidence_ids,
                        reason: Some("explicit user remember".into()),
                        payload: EventPayload::Propose {
                            content,
                            scope,
                            valid_from,
                            valid_to,
                            confidence: if explicit_user { 1.0 } else { 0.9 },
                            user_explicit: explicit_user,
                            relations: Vec::new(),
                            events: Vec::new(),
                            kind: MemoryKind::Viewpoint,
                            thread_state: None,
                            open_question: None,
                            topic: None,
                        },
                    },
                    EventDraft {
                        memory_id: memory_id.clone(),
                        action: EventAction::Activate,
                        actor,
                        source_ids: Vec::new(),
                        reason: Some("explicit user remember".into()),
                        payload: EventPayload::Activate,
                    },
                ])?;
                self.feedback_result(&memory_id, "remember", None)
            }
            FeedbackInput::Correct {
                target_memory_id,
                content,
                from_candidate_id,
                scope,
                valid_from,
                valid_to,
            } => {
                if content.is_some() == from_candidate_id.is_some() {
                    return Err(LedgerError::InvalidInput(
                        "correct requires exactly one of content or from_candidate_id".into(),
                    ));
                }
                if from_candidate_id.as_deref() == Some(target_memory_id.as_str()) {
                    return Err(LedgerError::InvalidInput(
                        "target_memory_id must differ from from_candidate_id".into(),
                    ));
                }
                let target = store::require_memory(&self.conn, &target_memory_id)?;
                match target.status {
                    MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
                    other => {
                        return Err(LedgerError::InvalidTransition(format!(
                            "cannot correct memory {target_memory_id} in status {}",
                            other.as_str()
                        )))
                    }
                }
                validate_validity(valid_from, valid_to)?;
                let (new_content, archived_candidate, inherited_evidence) = if let Some(cid) =
                    from_candidate_id
                {
                    let candidate = store::require_memory(&self.conn, &cid)?;
                    if candidate.status != MemoryStatus::Candidate {
                        return Err(LedgerError::InvalidTransition(format!(
                                "from_candidate_id must reference a candidate memory (current status {})",
                                candidate.status.as_str()
                            )));
                    }
                    let evidence = store::evidence_ids(&self.conn, &cid)?;
                    (
                        store::current_content(&self.conn, &cid)?,
                        Some(cid),
                        evidence,
                    )
                } else {
                    (
                        content.unwrap_or_default().trim().to_string(),
                        None,
                        Vec::new(),
                    )
                };
                if new_content.is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "corrected content must not be empty".into(),
                    ));
                }
                if let Some(scope) = &scope {
                    validate_scope(scope)?;
                }
                // A user correction makes the target active. Refuse if that
                // would leave two opposing active memories, either because the
                // target itself already contradicts an active memory or because
                // the adopted candidate contradicts an active memory other than
                // the target being revised.
                if count_active_contradictions(&self.conn, &target_memory_id)? > 0 {
                    return Err(LedgerError::Conflict(format!(
                        "correcting memory {target_memory_id} would leave it active alongside a contradicting active memory"
                    )));
                }
                if let Some(cid) = &archived_candidate {
                    if count_active_contradictions_excluding(
                        &self.conn,
                        cid,
                        Some(&target_memory_id),
                    )? > 0
                    {
                        return Err(LedgerError::Conflict(format!(
                            "candidate {cid} contradicts another active memory; resolve that conflict first"
                        )));
                    }
                }
                let mut drafts = vec![EventDraft {
                    memory_id: target_memory_id.clone(),
                    action: EventAction::Revise,
                    actor,
                    source_ids: inherited_evidence,
                    reason: Some("explicit user correction".into()),
                    payload: EventPayload::Revise {
                        content: Some(new_content),
                        scope,
                        valid_from,
                        valid_to,
                        confidence: None,
                        from_candidate_id: archived_candidate.clone(),
                        thread_state: None,
                        open_question: None,
                        topic: None,
                        occurrence_delta: 0,
                        events: Vec::new(),
                    },
                }];
                if let Some(cid) = &archived_candidate {
                    drafts.push(EventDraft {
                        memory_id: cid.clone(),
                        action: EventAction::Archive,
                        actor,
                        source_ids: Vec::new(),
                        reason: Some("resolved_conflict".into()),
                        payload: EventPayload::Archive,
                    });
                }
                self.commit_drafts(drafts)?;
                self.feedback_result(&target_memory_id, "correct", archived_candidate)
            }
            FeedbackInput::Expire { target_memory_id } => {
                let target = store::require_memory(&self.conn, &target_memory_id)?;
                match target.status {
                    MemoryStatus::Active | MemoryStatus::Uncertain => {}
                    other => {
                        return Err(LedgerError::InvalidTransition(format!(
                            "cannot expire memory {target_memory_id} in status {}; expire requires an active or uncertain memory",
                            other.as_str()
                        )))
                    }
                }
                let now = self.clock.now();
                // Repeated expiry must never move valid_to forward: keep the
                // earliest known end of validity.
                let effective_valid_to = target.valid_to.map_or(now, |existing| existing.min(now));
                self.commit_drafts(vec![EventDraft {
                    memory_id: target_memory_id.clone(),
                    action: EventAction::Revise,
                    actor,
                    source_ids: Vec::new(),
                    reason: Some("user reported the fact is no longer true".into()),
                    payload: EventPayload::Revise {
                        content: None,
                        scope: None,
                        valid_from: None,
                        valid_to: Some(effective_valid_to),
                        confidence: None,
                        from_candidate_id: None,
                        thread_state: None,
                        open_question: None,
                        topic: None,
                        occurrence_delta: 0,
                        events: Vec::new(),
                    },
                }])?;
                self.feedback_result(&target_memory_id, "expire", None)
            }
            FeedbackInput::Once {
                target_memory_id,
                content,
                conversation_id,
                evidence_ids,
            } => {
                if let Some(target) = target_memory_id {
                    let mut res =
                        self.archive_as(&target, Some("not_long_term"), actor, expected_version)?;
                    res.action = "once".to_string();
                    return Ok(res);
                }
                let content = content.unwrap_or_default().trim().to_string();
                if content.is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "once without target_memory_id requires content".into(),
                    ));
                }
                let conversation_id = conversation_id.unwrap_or_default().trim().to_string();
                if conversation_id.is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "once without target_memory_id requires conversation_id".into(),
                    ));
                }
                ensure_messages_exist(&self.conn, &evidence_ids)?;
                let normalized = normalize_content(&content);
                if let Some(existing) = find_duplicate(&self.conn, &normalized)? {
                    return Err(LedgerError::Duplicate(existing));
                }
                let memory_id = Uuid::now_v7().to_string();
                let scope = Scope::Conversation(conversation_id);
                self.commit_drafts(vec![
                    EventDraft {
                        memory_id: memory_id.clone(),
                        action: EventAction::Propose,
                        actor,
                        source_ids: evidence_ids,
                        reason: Some("explicit user once-only context".into()),
                        payload: EventPayload::Propose {
                            content,
                            scope,
                            valid_from: None,
                            valid_to: None,
                            confidence: if explicit_user { 1.0 } else { 0.9 },
                            user_explicit: explicit_user,
                            relations: Vec::new(),
                            events: Vec::new(),
                            kind: MemoryKind::Viewpoint,
                            thread_state: None,
                            open_question: None,
                            topic: None,
                        },
                    },
                    EventDraft {
                        memory_id: memory_id.clone(),
                        action: EventAction::Activate,
                        actor,
                        source_ids: Vec::new(),
                        reason: Some("explicit user once-only context".into()),
                        payload: EventPayload::Activate,
                    },
                ])?;
                self.feedback_result(&memory_id, "once", None)
            }
            FeedbackInput::Forget { target_memory_id } => {
                self.forget_as(&target_memory_id, actor, expected_version)
            }
        }
    }

    /// Import one memory from a host's pre-ledger store, preserving its
    /// provenance (`actor`), explicitness, confidence, lifecycle status and
    /// timestamps. The resulting entry is a normal active/archived/forgotten
    /// memory whose restore origin is `active`. Existing content (including
    /// forgotten rows) is reported as `Duplicate(existing_id)` so a rerun of a
    /// host migration is idempotent.
    pub fn import_legacy_memory(
        &mut self,
        input: LegacyMemoryInput,
    ) -> Result<FeedbackResult, LedgerError> {
        let content = input.content.trim().to_string();
        if content.is_empty() {
            return Err(LedgerError::InvalidInput(
                "content must not be empty".into(),
            ));
        }
        if !(0.0..=1.0).contains(&input.confidence) || !input.confidence.is_finite() {
            return Err(LedgerError::InvalidInput(format!(
                "confidence must be between 0 and 1, got {}",
                input.confidence
            )));
        }
        let updated_at = input.updated_at.max(input.created_at);
        let normalized = normalize_content(&content);
        if let Some(existing) = find_any_duplicate(&self.conn, &normalized)? {
            return Err(LedgerError::Duplicate(existing));
        }
        let memory_id = Uuid::now_v7().to_string();
        let mut timed = vec![(
            EventDraft {
                memory_id: memory_id.clone(),
                action: EventAction::Propose,
                actor: input.actor,
                source_ids: Vec::new(),
                reason: Some("legacy migration".into()),
                payload: EventPayload::Propose {
                    content,
                    scope: Scope::Global,
                    valid_from: None,
                    valid_to: None,
                    confidence: input.confidence,
                    user_explicit: input.user_explicit,
                    relations: Vec::new(),
                    events: Vec::new(),
                    kind: MemoryKind::Viewpoint,
                    thread_state: None,
                    open_question: None,
                    topic: None,
                },
            },
            input.created_at,
        )];
        let lifecycle_at = match input.status {
            MemoryStatus::Active => {
                timed.push((
                    EventDraft {
                        memory_id: memory_id.clone(),
                        action: EventAction::Activate,
                        actor: input.actor,
                        source_ids: Vec::new(),
                        reason: Some("legacy migration".into()),
                        payload: EventPayload::Activate,
                    },
                    updated_at,
                ));
                None
            }
            MemoryStatus::Archived => Some(EventAction::Archive),
            MemoryStatus::Forgotten => Some(EventAction::Forget),
            other => {
                return Err(LedgerError::InvalidInput(format!(
                    "legacy import supports active/archived/forgotten, got {}",
                    other.as_str()
                )))
            }
        };
        if let Some(action) = lifecycle_at {
            timed.push((
                EventDraft {
                    memory_id: memory_id.clone(),
                    action: EventAction::Activate,
                    actor: input.actor,
                    source_ids: Vec::new(),
                    reason: Some("legacy migration".into()),
                    payload: EventPayload::Activate,
                },
                updated_at,
            ));
            timed.push((
                EventDraft {
                    memory_id: memory_id.clone(),
                    action,
                    actor: input.actor,
                    source_ids: Vec::new(),
                    reason: Some("legacy migration".into()),
                    payload: match action {
                        EventAction::Archive => EventPayload::Archive,
                        _ => EventPayload::Forget,
                    },
                },
                updated_at,
            ));
        }
        self.commit_timed_drafts(timed)?;
        self.feedback_result(&memory_id, "import", None)
    }

    /// Update an open/paused thought thread: content summary, state, open
    /// question or topic. Every change is a `Revise` event, so old versions and
    /// the timeline remain intact. No-op metadata updates still bump
    /// `last_active_at` and occurrence count for fresh threads.
    pub fn update_thread(
        &mut self,
        memory_id: &str,
        input: ThreadUpdateInput,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.check_expected_version(memory_id, expected_version)?;
        let m = store::require_memory(&self.conn, memory_id)?;
        if m.kind != MemoryKind::Thread {
            return Err(LedgerError::InvalidInput(format!(
                "memory {memory_id} is not a thought thread"
            )));
        }
        match m.status {
            MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
            other => {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot update thread {memory_id} in status {}",
                    other.as_str()
                )))
            }
        }
        if !input.evidence_ids.is_empty() {
            ensure_messages_exist(&self.conn, &input.evidence_ids)?;
        }
        let content = match input.content {
            Some(raw) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() {
                    return Err(LedgerError::InvalidInput(
                        "thread content must not be empty".into(),
                    ));
                }
                Some(trimmed)
            }
            None => None,
        };
        self.commit_drafts(vec![EventDraft {
            memory_id: memory_id.to_string(),
            action: EventAction::Revise,
            actor,
            source_ids: input.evidence_ids,
            reason: Some("thread update".into()),
            payload: EventPayload::Revise {
                content,
                scope: None,
                valid_from: None,
                valid_to: None,
                confidence: None,
                from_candidate_id: None,
                thread_state: input.thread_state,
                open_question: input.open_question,
                topic: input.topic,
                occurrence_delta: input.occurrence_delta,
                events: Vec::new(),
            },
        }])?;
        self.feedback_result(memory_id, "update_thread", None)
    }

    /// Automatic contradiction resolution. The new statement becomes the
    /// current active viewpoint; the old statement is **not deleted**: it
    /// moves to `superseded`, keeps its content/evidence/events, gets a decayed
    /// confidence and remains recallable as a low-confidence historical item.
    ///
    /// If the "new" statement matches an existing memory (typically a
    /// previously superseded belief being re-asserted), that memory is revived
    /// instead of creating a duplicate, and the current opposing viewpoint is
    /// superseded in turn.
    ///
    /// Automatic (extracted) contradictions may not overwrite a user-confirmed
    /// memory; only an explicit user action (`Actor::User`) can. Merely citing
    /// a user message as evidence is not proof that the user stated the
    /// contradicting claim, so it no longer bypasses the guard or marks the new
    /// viewpoint `user_explicit`.
    pub fn resolve_contradiction(
        &mut self,
        target_memory_id: &str,
        content: &str,
        mut evidence_ids: Vec<String>,
        event_ids: Vec<String>,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.check_expected_version(target_memory_id, expected_version)?;
        let target = store::require_memory(&self.conn, target_memory_id)?;
        if target.kind != MemoryKind::Viewpoint {
            return Err(LedgerError::InvalidInput(format!(
                "memory {target_memory_id} is not a viewpoint"
            )));
        }
        if !matches!(
            target.status,
            MemoryStatus::Active | MemoryStatus::Uncertain
        ) {
            return Err(LedgerError::InvalidTransition(format!(
                "cannot supersede memory {target_memory_id} in status {}",
                target.status.as_str()
            )));
        }
        let content = content.trim().to_string();
        if content.is_empty() {
            return Err(LedgerError::InvalidInput(
                "superseding content must not be empty".into(),
            ));
        }
        if evidence_ids.is_empty() {
            return Err(LedgerError::InvalidInput(
                "supersede requires at least one evidence_id".into(),
            ));
        }
        let mut links = Vec::new();
        for event_id in &event_ids {
            if store::load_event_node(&self.conn, event_id)?.is_none() {
                return Err(LedgerError::NotFound(format!("event {event_id}")));
            }
            for message_id in store::event_evidence_ids(&self.conn, event_id)? {
                if !evidence_ids.contains(&message_id) {
                    evidence_ids.push(message_id);
                }
            }
            links.push(EventLink {
                event_id: event_id.clone(),
                kind: RelationKind::Supports,
            });
        }
        ensure_messages_exist(&self.conn, &evidence_ids)?;
        if (target.user_explicit || target.established_actor == Actor::User) && actor != Actor::User
        {
            return Err(LedgerError::Conflict(format!(
                "memory {target_memory_id} was confirmed by the user and requires an explicit user action to supersede"
            )));
        }
        let normalized = normalize_content(&content);
        let target_content = store::current_content(&self.conn, target_memory_id)?;
        if normalized == normalize_content(&target_content) {
            return Err(LedgerError::InvalidInput(
                "contradicting statement matches the target memory".into(),
            ));
        }
        if let Some(forgotten) =
            find_forgotten_excluding(&self.conn, &normalized, target_memory_id)?
        {
            return Err(LedgerError::Conflict(format!(
                "content matches forgotten memory {forgotten}; explicit user remember is required"
            )));
        }
        let user_origin = actor == Actor::User;
        let effective_confidence = if actor == Actor::User { 1.0 } else { 0.6 };
        let decayed_confidence = (target.confidence * 0.25).clamp(0.05, 1.0);

        // Reuse an existing current-version memory with the same normalized
        // content instead of creating a duplicate (re-assertion path).
        if let Some(existing_id) =
            find_duplicate_excluding(&self.conn, &normalized, target_memory_id)?
        {
            let existing = store::require_memory(&self.conn, &existing_id)?;
            if existing.status == MemoryStatus::Superseded {
                let mut drafts = vec![
                    EventDraft {
                        memory_id: existing_id.clone(),
                        action: EventAction::Revive,
                        actor,
                        source_ids: evidence_ids.clone(),
                        reason: Some("older statement re-asserted".into()),
                        payload: EventPayload::Revive {
                            confidence: effective_confidence,
                            user_explicit: user_origin,
                        },
                    },
                    EventDraft {
                        memory_id: target_memory_id.to_string(),
                        action: EventAction::Supersede,
                        actor,
                        source_ids: Vec::new(),
                        reason: Some("superseded by newer statement".into()),
                        payload: EventPayload::Supersede {
                            superseded_by: existing_id.clone(),
                            confidence: decayed_confidence,
                        },
                    },
                ];
                // A superseded memory may have lost its valid_to when revived;
                // keep the lineage but ensure the revived statement has events.
                if !links.is_empty() {
                    drafts.push(EventDraft {
                        memory_id: existing_id.clone(),
                        action: EventAction::Reinforce,
                        actor,
                        source_ids: evidence_ids,
                        reason: Some("re-asserted by newer statement".into()),
                        payload: EventPayload::Reinforce {
                            confidence_delta: 0.0,
                            events: links,
                        },
                    });
                }
                self.commit_drafts(drafts)?;
                let mut result = self.feedback_result(&existing_id, "supersede", None)?;
                result.superseded_memory_id = Some(target_memory_id.to_string());
                return Ok(result);
            }
            if existing.status == MemoryStatus::Active || existing.status == MemoryStatus::Uncertain
            {
                let mut drafts = Vec::new();
                if existing.status == MemoryStatus::Uncertain {
                    drafts.push(EventDraft {
                        memory_id: existing_id.clone(),
                        action: EventAction::Activate,
                        actor: if user_origin { Actor::User } else { actor },
                        source_ids: Vec::new(),
                        reason: Some("new statement resolves an uncertain viewpoint".into()),
                        payload: EventPayload::Activate,
                    });
                }
                drafts.push(EventDraft {
                    memory_id: existing_id.clone(),
                    action: EventAction::Reinforce,
                    actor,
                    source_ids: evidence_ids.clone(),
                    reason: Some("re-asserted by newer statement".into()),
                    payload: EventPayload::Reinforce {
                        confidence_delta: 0.0,
                        events: links,
                    },
                });
                drafts.push(EventDraft {
                    memory_id: target_memory_id.to_string(),
                    action: EventAction::Supersede,
                    actor,
                    source_ids: evidence_ids,
                    reason: Some("superseded by newer statement".into()),
                    payload: EventPayload::Supersede {
                        superseded_by: existing_id.clone(),
                        confidence: decayed_confidence,
                    },
                });
                self.commit_drafts(drafts)?;
                let mut result = self.feedback_result(&existing_id, "supersede", None)?;
                result.superseded_memory_id = Some(target_memory_id.to_string());
                return Ok(result);
            }
            return Err(LedgerError::Duplicate(existing_id));
        }

        let memory_id = Uuid::now_v7().to_string();
        let scope = target.scope.clone();
        let drafts = vec![
            EventDraft {
                memory_id: memory_id.clone(),
                action: EventAction::Propose,
                actor,
                source_ids: evidence_ids.clone(),
                reason: Some("contradicting newer statement".into()),
                payload: EventPayload::Propose {
                    content,
                    scope,
                    valid_from: None,
                    valid_to: None,
                    confidence: effective_confidence,
                    user_explicit: user_origin,
                    relations: Vec::new(),
                    events: links,
                    kind: MemoryKind::Viewpoint,
                    thread_state: None,
                    open_question: None,
                    topic: None,
                },
            },
            EventDraft {
                memory_id: memory_id.clone(),
                action: EventAction::Activate,
                actor,
                source_ids: Vec::new(),
                reason: Some("new statement replaces older conflicting viewpoint".into()),
                payload: EventPayload::Activate,
            },
            EventDraft {
                memory_id: target_memory_id.to_string(),
                action: EventAction::Supersede,
                actor,
                source_ids: evidence_ids,
                reason: Some("superseded by newer statement".into()),
                payload: EventPayload::Supersede {
                    superseded_by: memory_id.clone(),
                    confidence: decayed_confidence,
                },
            },
        ];
        self.commit_drafts(drafts)?;
        let mut result = self.feedback_result(&memory_id, "supersede", None)?;
        result.superseded_memory_id = Some(target_memory_id.to_string());
        Ok(result)
    }

    // ------------------------------------------------------------------
    // Lifecycle operations
    // ------------------------------------------------------------------

    pub fn archive(
        &mut self,
        memory_id: &str,
        reason: Option<&str>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.archive_as(memory_id, reason, Actor::User, None)
    }

    pub fn archive_as(
        &mut self,
        memory_id: &str,
        reason: Option<&str>,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.check_expected_version(memory_id, expected_version)?;
        let m = store::require_memory(&self.conn, memory_id)?;
        match m.status {
            MemoryStatus::Archived => return self.feedback_result(memory_id, "archive", None),
            MemoryStatus::Candidate
            | MemoryStatus::Active
            | MemoryStatus::Uncertain
            | MemoryStatus::Superseded => {}
            other => {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot archive memory {memory_id} in status {}",
                    other.as_str()
                )))
            }
        }
        self.commit_drafts(vec![EventDraft {
            memory_id: memory_id.to_string(),
            action: EventAction::Archive,
            actor,
            source_ids: Vec::new(),
            reason: reason.map(str::to_string),
            payload: EventPayload::Archive,
        }])?;
        self.feedback_result(memory_id, "archive", None)
    }

    pub fn restore(&mut self, memory_id: &str) -> Result<FeedbackResult, LedgerError> {
        self.restore_as(memory_id, Actor::User, None)
    }

    pub fn restore_as(
        &mut self,
        memory_id: &str,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.check_expected_version(memory_id, expected_version)?;
        let m = store::require_memory(&self.conn, memory_id)?;
        match m.status {
            MemoryStatus::Archived | MemoryStatus::Forgotten => {}
            MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {
                return self.feedback_result(memory_id, "restore", None)
            }
            other => {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot restore memory {memory_id} in status {}",
                    other.as_str()
                )))
            }
        }
        // Refuse to restore a memory back to active when it contradicts another
        // active memory; otherwise two opposing active facts would be recalled
        // without being surfaced through `conflicts`.
        let target_status = match m.status {
            MemoryStatus::Forgotten => m
                .forgotten_previous_status
                .or(m.previous_status)
                .unwrap_or(MemoryStatus::Active),
            _ => m.previous_status.unwrap_or(MemoryStatus::Active),
        };
        if target_status == MemoryStatus::Active
            && count_active_contradictions(&self.conn, memory_id)? > 0
        {
            return Err(LedgerError::Conflict(format!(
                "cannot restore memory {memory_id}: it contradicts an active memory"
            )));
        }
        if target_status == MemoryStatus::Active {
            let content = store::current_content(&self.conn, memory_id)?;
            let normalized = normalize_content(&content);
            if let Some(existing) =
                find_active_duplicate_excluding(&self.conn, &normalized, memory_id)?
            {
                return Err(LedgerError::Duplicate(existing));
            }
        }
        self.commit_drafts(vec![EventDraft {
            memory_id: memory_id.to_string(),
            action: EventAction::Restore,
            actor,
            source_ids: Vec::new(),
            reason: Some("explicit user restore".into()),
            payload: EventPayload::Restore,
        }])?;
        self.feedback_result(memory_id, "restore", None)
    }

    pub fn forget(&mut self, memory_id: &str) -> Result<FeedbackResult, LedgerError> {
        self.forget_as(memory_id, Actor::User, None)
    }

    pub fn forget_as(
        &mut self,
        memory_id: &str,
        actor: Actor,
        expected_version: Option<i64>,
    ) -> Result<FeedbackResult, LedgerError> {
        self.check_expected_version(memory_id, expected_version)?;
        let m = store::require_memory(&self.conn, memory_id)?;
        match m.status {
            MemoryStatus::Forgotten => return self.feedback_result(memory_id, "forget", None),
            MemoryStatus::Candidate
            | MemoryStatus::Active
            | MemoryStatus::Uncertain
            | MemoryStatus::Archived
            | MemoryStatus::Superseded => {}
        }
        self.commit_drafts(vec![EventDraft {
            memory_id: memory_id.to_string(),
            action: EventAction::Forget,
            actor,
            source_ids: Vec::new(),
            reason: Some("explicit user forget".into()),
            payload: EventPayload::Forget,
        }])?;
        self.feedback_result(memory_id, "forget", None)
    }

    /// Record a contradiction against `target_memory_id` (core-only, never an
    /// MCP tool). A `contradict` event only moves an active memory to
    /// `uncertain` when `actor` ranks at least as high as the actor that
    /// established the target; lower-priority contradictions are recorded as
    /// an event (and as a relation when `contradicting_memory_id` is supplied)
    /// without downgrading the target.
    ///
    /// The contradicting memory must currently be candidate/active/uncertain
    /// (archived and forgotten memories cannot be used). Recording an active
    /// memory against another active memory without enough authority to
    /// downgrade the target is rejected so two opposing active facts never
    /// coexist silently.
    pub fn contradict(
        &mut self,
        target_memory_id: &str,
        contradicting_memory_id: Option<&str>,
        actor: Actor,
    ) -> Result<FeedbackResult, LedgerError> {
        let target = store::require_memory(&self.conn, target_memory_id)?;
        match target.status {
            MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
            other => {
                return Err(LedgerError::InvalidTransition(format!(
                    "cannot contradict memory {target_memory_id} in status {}",
                    other.as_str()
                )))
            }
        }
        if let Some(cid) = contradicting_memory_id {
            if cid == target_memory_id {
                return Err(LedgerError::InvalidInput(
                    "contradicting_memory_id must differ from target_memory_id".into(),
                ));
            }
            let other = store::require_memory(&self.conn, cid)?;
            match other.status {
                MemoryStatus::Candidate | MemoryStatus::Active | MemoryStatus::Uncertain => {}
                other_status => {
                    return Err(LedgerError::InvalidTransition(format!(
                        "cannot use memory {cid} in status {} as contradicting memory",
                        other_status.as_str()
                    )))
                }
            }
            if target.status == MemoryStatus::Active
                && other.status == MemoryStatus::Active
                && actor.rank() < target.established_actor.rank()
            {
                return Err(LedgerError::Conflict(format!(
                    "cannot record a contradiction between active memory {target_memory_id} and active memory {cid}: the actor lacks authority to downgrade {target_memory_id}"
                )));
            }
        }
        self.commit_drafts(vec![EventDraft {
            memory_id: target_memory_id.to_string(),
            action: EventAction::Contradict,
            actor,
            source_ids: Vec::new(),
            reason: Some("contradiction recorded".into()),
            payload: EventPayload::Contradict {
                contradicting_memory_id: contradicting_memory_id.map(str::to_string),
            },
        }])?;
        self.feedback_result(target_memory_id, "contradict", None)
    }

    /// Remove all evidence for a conversation when the host permanently deletes
    /// it. Memories stay, but their links to the deleted messages are dropped so
    /// recall/detail can no longer surface the purged text. Returns the number
    /// of deleted messages.
    pub fn purge_conversation(&mut self, conversation_id: &str) -> Result<usize, LedgerError> {
        if conversation_id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "conversation_id must not be empty".into(),
            ));
        }
        let tx = self.conn.transaction()?;
        let message_ids: Vec<String> = {
            let mut stmt =
                tx.prepare("SELECT message_id FROM messages WHERE conversation_id = ?1")?;
            let rows = stmt.query_map([conversation_id], |r| r.get::<_, String>(0))?;
            let mut ids = Vec::new();
            for row in rows {
                ids.push(row?);
            }
            ids
        };
        for message_id in &message_ids {
            tx.execute(
                "DELETE FROM memory_evidence WHERE message_id = ?1",
                [message_id],
            )?;
            tx.execute(
                "DELETE FROM event_evidence WHERE message_id = ?1",
                [message_id],
            )?;
        }
        // Events that lost every quoted message are removed, together with the
        // viewpoint edges that referenced them.
        tx.execute(
            "DELETE FROM memory_event_edges WHERE event_id NOT IN
                (SELECT DISTINCT event_id FROM event_evidence)",
            [],
        )?;
        tx.execute(
            "DELETE FROM event_nodes WHERE event_id NOT IN
                (SELECT DISTINCT event_id FROM event_evidence)",
            [],
        )?;
        tx.execute(
            "DELETE FROM embeddings WHERE owner_kind = 'event' AND owner_id NOT IN
                (SELECT event_id FROM event_nodes)",
            [],
        )?;
        let deleted = tx.execute(
            "DELETE FROM messages WHERE conversation_id = ?1",
            [conversation_id],
        )?;
        tx.execute(
            "DELETE FROM turns WHERE conversation_id = ?1",
            [conversation_id],
        )?;
        tx.execute(
            "DELETE FROM conversations WHERE conversation_id = ?1",
            [conversation_id],
        )?;
        tx.commit()?;
        Ok(deleted)
    }

    /// Privacy operation available only through the core API (never an MCP tool).
    /// Removes the memory's content, versions, relations, evidence links, FTS rows
    /// and prior ledger payloads, leaving only a contentless tombstone event.
    /// Conversation-layer messages are untouched; the returned ids are the
    /// source messages that remain in the conversation layer.
    pub fn purge(
        &mut self,
        memory_id: &str,
        reason: Option<&str>,
    ) -> Result<Vec<String>, LedgerError> {
        store::require_memory(&self.conn, memory_id)?;
        let remaining_sources = store::evidence_ids(&self.conn, memory_id)?;
        let now = self.clock.now();
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM memory_events WHERE memory_id = ?1",
            [memory_id],
        )?;
        tx.execute(
            "INSERT INTO memory_events (memory_id, action, actor, source_ids, reason, payload, created_at)
             VALUES (?1, 'purge', 'user', '[]', ?2, NULL, ?3)",
            params![memory_id, reason, store::format_ts(now)],
        )?;
        let seq = tx.last_insert_rowid();
        let event = EventRecord {
            seq,
            memory_id: memory_id.to_string(),
            action: EventAction::Purge,
            actor: Actor::User,
            source_ids: Vec::new(),
            reason: reason.map(str::to_string),
            payload: Value::Null,
            created_at: now,
        };
        store::apply_event(&tx, &event)?;
        tx.commit()?;
        Ok(remaining_sources)
    }

    // ------------------------------------------------------------------
    // Semantic index (host-supplied embeddings, ledger-owned storage)
    // ------------------------------------------------------------------

    /// List memories/events that need a vector for `model`: never embedded,
    /// embedded with an older content hash, or embedded by another model.
    pub fn pending_embeddings(
        &self,
        model: &str,
        limit: Option<usize>,
    ) -> Result<Vec<EmbeddingTarget>, LedgerError> {
        let model = model.trim();
        if model.is_empty() {
            return Err(LedgerError::InvalidInput(
                "embedding model must not be empty".into(),
            ));
        }
        let limit = limit.unwrap_or(100).clamp(1, 500);
        let mut out = Vec::new();
        let mut stmt = self.conn.prepare(
            "SELECT m.memory_id, v.content FROM memories m
             JOIN memory_versions v ON v.memory_id = m.memory_id AND v.version = m.current_version
             WHERE m.status IN ('active', 'superseded', 'uncertain')
             ORDER BY m.updated_at DESC, m.memory_id ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (memory_id, content) = row?;
            let hash = store::content_hash(&content);
            if store::load_embedding(&self.conn, "memory", &memory_id, model, &hash)?.is_none() {
                out.push(EmbeddingTarget {
                    owner_kind: EmbeddingOwnerKind::Memory,
                    owner_id: memory_id,
                    content,
                    content_hash: hash,
                    model: model.to_string(),
                });
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
        let mut stmt = self.conn.prepare(
            "SELECT event_id, content FROM event_nodes ORDER BY created_at DESC, event_id ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (event_id, content) = row?;
            let hash = store::content_hash(&content);
            if store::load_embedding(&self.conn, "event", &event_id, model, &hash)?.is_none() {
                out.push(EmbeddingTarget {
                    owner_kind: EmbeddingOwnerKind::Event,
                    owner_id: event_id,
                    content,
                    content_hash: hash,
                    model: model.to_string(),
                });
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
        Ok(out)
    }

    /// Store a host-computed vector for a memory or event. `expected_hash` is
    /// the `content_hash` of the text that was actually embedded (taken from
    /// `pending_embeddings`). If the content changed while the embedding call
    /// was in flight the write is rejected and `Ok(false)` is returned, so a
    /// stale vector is never stamped with the newer content's hash.
    pub fn put_embedding(
        &mut self,
        owner_kind: EmbeddingOwnerKind,
        owner_id: &str,
        model: &str,
        vector: Vec<f32>,
        expected_hash: &str,
    ) -> Result<bool, LedgerError> {
        let model = model.trim();
        if model.is_empty() {
            return Err(LedgerError::InvalidInput(
                "embedding model must not be empty".into(),
            ));
        }
        if expected_hash.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "expected content hash must not be empty".into(),
            ));
        }
        if vector.is_empty() {
            return Err(LedgerError::InvalidInput(
                "embedding vector must not be empty".into(),
            ));
        }
        if vector.iter().any(|v| !v.is_finite()) {
            return Err(LedgerError::InvalidInput(
                "embedding vector contains non-finite values".into(),
            ));
        }
        let content = match owner_kind {
            EmbeddingOwnerKind::Memory => match store::current_content_opt(&self.conn, owner_id)? {
                Some(content) => content,
                None => return Ok(false),
            },
            EmbeddingOwnerKind::Event => match store::load_event_node(&self.conn, owner_id)? {
                Some(node) => node.content,
                None => return Ok(false),
            },
        };
        let hash = store::content_hash(&content);
        if hash != expected_hash {
            return Ok(false);
        }
        let now = store::format_ts(self.clock.now());
        store::store_embedding(
            &self.conn,
            owner_kind.as_str(),
            owner_id,
            model,
            &hash,
            &vector,
            &now,
        )?;
        Ok(true)
    }

    // ------------------------------------------------------------------
    // Host-driven engine cursor helpers
    // ------------------------------------------------------------------

    pub(crate) fn engine_cursor_rowid(&self, conversation_id: &str) -> Result<i64, LedgerError> {
        let rowid: Option<i64> = self
            .conn
            .query_row(
                "SELECT last_rowid FROM engine_cursors WHERE conversation_id = ?1",
                [conversation_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(rowid.unwrap_or(0))
    }

    pub(crate) fn engine_rows_after(
        &self,
        conversation_id: &str,
        after_rowid: i64,
    ) -> Result<Vec<EngineRow>, LedgerError> {
        let mut stmt = self.conn.prepare(
            "SELECT rowid, message_id, role, content FROM messages
             WHERE conversation_id = ?1 AND rowid > ?2
             ORDER BY rowid ASC",
        )?;
        let rows = stmt.query_map(params![conversation_id, after_rowid], |r| {
            Ok(EngineRow {
                rowid: r.get(0)?,
                message_id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Latest non-empty user row at or before `rowid` (optionally restricted to
    /// `valid_ids`), used to pair a regenerated assistant reply that arrived
    /// after the engine cursor with the user turn already behind it.
    pub(crate) fn engine_last_user_row_at_or_before(
        &self,
        conversation_id: &str,
        rowid: i64,
        valid_ids: Option<&std::collections::HashSet<String>>,
    ) -> Result<Option<EngineRow>, LedgerError> {
        let mut stmt = self.conn.prepare(
            "SELECT rowid, message_id, role, content FROM messages
             WHERE conversation_id = ?1 AND rowid <= ?2 AND role = 'user'
             ORDER BY rowid DESC",
        )?;
        let rows = stmt.query_map(params![conversation_id, rowid], |r| {
            Ok(EngineRow {
                rowid: r.get(0)?,
                message_id: r.get(1)?,
                role: r.get(2)?,
                content: r.get(3)?,
            })
        })?;
        for row in rows {
            let row = row?;
            if row.message_id == "streaming" || row.content.trim().is_empty() {
                continue;
            }
            if let Some(valid) = valid_ids {
                if !valid.contains(&row.message_id) {
                    continue;
                }
            }
            return Ok(Some(row));
        }
        Ok(None)
    }

    pub(crate) fn advance_engine_cursor(
        &self,
        conversation_id: &str,
        rowid: i64,
    ) -> Result<(), LedgerError> {
        let now = store::format_ts(self.clock.now());
        self.conn.execute(
            "INSERT INTO engine_cursors (conversation_id, last_rowid, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(conversation_id) DO UPDATE SET
                last_rowid = MAX(last_rowid, excluded.last_rowid),
                updated_at = excluded.updated_at",
            params![conversation_id, rowid, now],
        )?;
        Ok(())
    }

    pub fn embedding_stats(&self, model: &str) -> Result<EmbeddingStats, LedgerError> {
        let model = model.trim();
        let (mut mem_total, mut mem_embedded) = (0usize, 0usize);
        {
            let mut stmt = self.conn.prepare(
                "SELECT m.memory_id, v.content FROM memories m
                 JOIN memory_versions v ON v.memory_id = m.memory_id AND v.version = m.current_version
                 WHERE m.status IN ('active', 'superseded', 'uncertain')",
            )?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, content) = row?;
                mem_total += 1;
                let hash = store::content_hash(&content);
                if !model.is_empty()
                    && store::load_embedding(&self.conn, "memory", &id, model, &hash)?.is_some()
                {
                    mem_embedded += 1;
                }
            }
        }
        let (mut ev_total, mut ev_embedded) = (0usize, 0usize);
        {
            let mut stmt = self
                .conn
                .prepare("SELECT event_id, content FROM event_nodes")?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, content) = row?;
                ev_total += 1;
                let hash = store::content_hash(&content);
                if !model.is_empty()
                    && store::load_embedding(&self.conn, "event", &id, model, &hash)?.is_some()
                {
                    ev_embedded += 1;
                }
            }
        }
        Ok(EmbeddingStats {
            model: model.to_string(),
            memory_total: mem_total,
            memory_embedded: mem_embedded,
            event_total: ev_total,
            event_embedded: ev_embedded,
        })
    }

    // ------------------------------------------------------------------
    // Recall / audit / rebuild
    // ------------------------------------------------------------------

    pub fn recall(&self, query: RecallQuery) -> Result<ContextView, LedgerError> {
        recall::recall(&self.conn, self.clock.as_ref(), query, false, true, None)
    }

    /// Recall with one-hop relation expansion from matched viewpoints (active
    /// neighbours connected by supersedes/contradicts/supports/related_to).
    pub fn recall_expanded(&self, query: RecallQuery) -> Result<ContextView, LedgerError> {
        recall::recall(&self.conn, self.clock.as_ref(), query, true, true, None)
    }

    /// Recall with explicit payload options. The chat loop uses
    /// `include_events=false` because it only consumes viewpoints/conflicts.
    pub fn recall_with_options(
        &self,
        query: RecallQuery,
        expand_relations: bool,
        include_events: bool,
    ) -> Result<ContextView, LedgerError> {
        recall::recall(
            &self.conn,
            self.clock.as_ref(),
            query,
            expand_relations,
            include_events,
            None,
        )
    }

    /// Hybrid lexical + semantic recall. The host embeds the query text with
    /// `semantic.model` and passes the vector; the ledger combines it with its
    /// own lexical index, stored vectors, event graph and time signals.
    pub fn recall_with_semantic(
        &self,
        query: RecallQuery,
        semantic: SemanticQuery<'_>,
        expand_relations: bool,
        include_events: bool,
    ) -> Result<ContextView, LedgerError> {
        recall::recall(
            &self.conn,
            self.clock.as_ref(),
            query,
            expand_relations,
            include_events,
            Some(semantic),
        )
    }

    pub fn list_events(&self, memory_id: Option<&str>) -> Result<Vec<EventRecord>, LedgerError> {
        store::read_events(&self.conn, memory_id)
    }

    /// Host/audit listing across every lifecycle status (unlike `recall`,
    /// which only returns active items and conflicts). Ordered by `updated_at`
    /// descending, then `memory_id` ascending.
    pub fn list_memories(
        &self,
        query: ListMemoriesQuery,
    ) -> Result<Vec<MemorySummary>, LedgerError> {
        let limit = match query.limit {
            Some(l) if (1..=200).contains(&l) => l,
            Some(l) => {
                return Err(LedgerError::InvalidInput(format!(
                    "limit must be between 1 and 200, got {l}"
                )))
            }
            None => 50,
        };
        let offset = i64::try_from(query.offset.unwrap_or(0)).unwrap_or(i64::MAX);

        let status_filter = query.status.map(|s| s.as_str());
        let kind_filter = query.kind.map(|k| k.as_str());
        let (scope_kind, scope_key) = match &query.scope {
            Some(scope) => (Some(scope.kind()), scope.key()),
            None => (None, None),
        };

        let mut stmt = self.conn.prepare(
            "SELECT m.memory_id, m.status, m.scope_kind, m.scope_key, m.valid_from, m.valid_to,
                    m.confidence, m.user_explicit, m.established_actor, m.current_version,
                    m.created_at, m.updated_at, v.content, m.kind, m.thread_state,
                    m.open_question, m.topic, m.occurrence_count, m.last_active_at
             FROM memories m
             JOIN memory_versions v ON v.memory_id = m.memory_id AND v.version = m.current_version
             WHERE (?1 IS NULL OR m.status = ?1)
               AND (?2 IS NULL OR (m.scope_kind = ?2 AND m.scope_key IS ?3))
               AND (?6 IS NULL OR m.kind = ?6)
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT ?4 OFFSET ?5",
        )?;
        let rows = stmt.query_map(
            params![
                status_filter,
                scope_kind,
                scope_key,
                limit as i64,
                offset,
                kind_filter
            ],
            |r| {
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
                    r.get::<_, String>(13)?,
                    r.get::<_, Option<String>>(14)?,
                    r.get::<_, Option<String>>(15)?,
                    r.get::<_, Option<String>>(16)?,
                    r.get::<_, i64>(17)?,
                    r.get::<_, Option<String>>(18)?,
                ))
            },
        )?;

        let mut summaries = Vec::new();
        for row in rows {
            let (
                memory_id,
                status,
                scope_kind,
                scope_key,
                valid_from,
                valid_to,
                confidence,
                user_explicit,
                established_actor,
                version,
                created_at,
                updated_at,
                content,
                kind,
                thread_state,
                open_question,
                topic,
                occurrence_count,
                last_active_at,
            ) = row?;
            summaries.push(MemorySummary {
                evidence_ids: store::evidence_ids(&self.conn, &memory_id)?,
                memory_id,
                content,
                status: MemoryStatus::parse(&status)?,
                scope: Scope::from_parts(&scope_kind, scope_key.as_deref())?,
                valid_from: match valid_from {
                    Some(v) => Some(store::parse_ts(&v)?),
                    None => None,
                },
                valid_to: match valid_to {
                    Some(v) => Some(store::parse_ts(&v)?),
                    None => None,
                },
                confidence,
                user_explicit: user_explicit != 0,
                established_actor: Actor::parse(&established_actor)?,
                version,
                created_at: store::parse_ts(&created_at)?,
                updated_at: store::parse_ts(&updated_at)?,
                kind: MemoryKind::parse(&kind)?,
                thread_state: match thread_state {
                    Some(s) => Some(ThreadState::parse(&s)?),
                    None => None,
                },
                open_question,
                topic,
                occurrence_count,
                last_active_at: match last_active_at {
                    Some(v) => Some(store::parse_ts(&v)?),
                    None => None,
                },
            });
        }

        Ok(summaries)
    }

    /// Full trace of one memory: current summary, every version, evidence
    /// snapshots, relation edges (both directions) and its ledger events.
    pub fn memory_detail(&self, memory_id: &str) -> Result<MemoryDetail, LedgerError> {
        let memory = self.memory_summary(memory_id)?;
        let versions = self.versions(memory_id)?;
        let evidence = self.load_evidence_refs(&memory.evidence_ids)?;

        let mut stmt = self.conn.prepare(
            "SELECT from_memory_id, to_memory_id, kind, created_at
             FROM memory_relations
             WHERE from_memory_id = ?1 OR to_memory_id = ?1
             ORDER BY created_at ASC, from_memory_id ASC, to_memory_id ASC, kind ASC",
        )?;
        let rows = stmt.query_map([memory_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        let mut relations = Vec::new();
        for row in rows {
            let (from_memory_id, to_memory_id, kind, created_at) = row?;
            relations.push(MemoryRelation {
                from_memory_id,
                to_memory_id,
                kind: RelationKind::parse(&kind)?,
                created_at: store::parse_ts(&created_at)?,
            });
        }
        let events = store::read_events(&self.conn, Some(memory_id))?;
        let event_links = store::memory_event_links(&self.conn, memory_id)?;
        let event_nodes = store::event_nodes_for_memory(&self.conn, memory_id)?;

        Ok(MemoryDetail {
            memory,
            versions,
            evidence,
            relations,
            events,
            event_links,
            event_nodes,
        })
    }

    fn memory_summary(&self, memory_id: &str) -> Result<MemorySummary, LedgerError> {
        let m = store::require_memory(&self.conn, memory_id)?;
        let content = store::current_content(&self.conn, memory_id)?;
        let evidence_ids = store::evidence_ids(&self.conn, memory_id)?;
        Ok(MemorySummary {
            memory_id: m.memory_id,
            content,
            status: m.status,
            scope: m.scope,
            valid_from: m.valid_from,
            valid_to: m.valid_to,
            confidence: m.confidence,
            user_explicit: m.user_explicit,
            established_actor: m.established_actor,
            version: m.current_version,
            created_at: m.created_at,
            updated_at: m.updated_at,
            evidence_ids,
            kind: m.kind,
            thread_state: m.thread_state,
            open_question: m.open_question,
            topic: m.topic,
            occurrence_count: m.occurrence_count,
            last_active_at: m.last_active_at,
        })
    }

    fn load_evidence_refs(&self, message_ids: &[String]) -> Result<Vec<EvidenceRef>, LedgerError> {
        let mut evidence = Vec::new();
        for message_id in message_ids {
            let row: Option<(String, String, String, String, String)> = self
                .conn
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
                    created_at: store::parse_ts(&created_at)?,
                });
            }
        }
        evidence.sort_by(|a, b| a.message_id.cmp(&b.message_id));
        Ok(evidence)
    }

    /// All versions of a memory, oldest first; superseded versions remain for
    /// historical explanation.
    pub fn versions(&self, memory_id: &str) -> Result<Vec<MemoryVersion>, LedgerError> {
        store::require_memory(&self.conn, memory_id)?;
        let mut stmt = self.conn.prepare(
            "SELECT memory_id, version, content, superseded, created_at, created_event_seq
             FROM memory_versions WHERE memory_id = ?1 ORDER BY version",
        )?;
        let rows = stmt.query_map([memory_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (memory_id, version, content, superseded, created_at, created_event_seq) = row?;
            out.push(MemoryVersion {
                memory_id,
                version,
                content,
                superseded: superseded != 0,
                created_at: store::parse_ts(&created_at)?,
                created_event_seq,
            });
        }
        Ok(out)
    }

    pub fn rebuild_projection(&mut self) -> Result<usize, LedgerError> {
        let tx = self.conn.transaction()?;
        tx.execute_batch(
            "DELETE FROM memories;
             DELETE FROM memory_versions;
             DELETE FROM memory_evidence;
             DELETE FROM memory_relations;
             DELETE FROM memory_event_edges;
             DELETE FROM memories_fts;",
        )?;
        let events = store::read_events(&tx, None)?;
        for event in &events {
            store::apply_event(&tx, event)?;
        }
        let count = events.len();
        tx.commit()?;
        Ok(count)
    }

    fn feedback_result(
        &self,
        memory_id: &str,
        action: &str,
        archived_candidate_id: Option<String>,
    ) -> Result<FeedbackResult, LedgerError> {
        let m = store::require_memory(&self.conn, memory_id)?;
        Ok(FeedbackResult {
            memory_id: m.memory_id,
            action: action.to_string(),
            status: m.status,
            version: m.current_version,
            archived_candidate_id,
            source_ids_remaining: Vec::new(),
            superseded_memory_id: None,
        })
    }
}

fn feedback_target(input: &FeedbackInput) -> Option<&str> {
    match input {
        FeedbackInput::Remember {
            candidate_id: Some(id),
            ..
        } => Some(id),
        FeedbackInput::Correct {
            target_memory_id, ..
        }
        | FeedbackInput::Expire { target_memory_id }
        | FeedbackInput::Forget { target_memory_id } => Some(target_memory_id),
        FeedbackInput::Once {
            target_memory_id: Some(id),
            ..
        } => Some(id),
        _ => None,
    }
}

fn validate_scope(scope: &Scope) -> Result<(), LedgerError> {
    match scope {
        Scope::Global => Ok(()),
        Scope::Project(k) | Scope::Conversation(k) | Scope::Topic(k) => {
            if k.trim().is_empty() {
                Err(LedgerError::InvalidInput(format!(
                    "{} scope key must not be empty",
                    scope.kind()
                )))
            } else {
                Ok(())
            }
        }
    }
}

fn validate_validity(
    valid_from: Option<DateTime<Utc>>,
    valid_to: Option<DateTime<Utc>>,
) -> Result<(), LedgerError> {
    if let (Some(from), Some(to)) = (valid_from, valid_to) {
        if to <= from {
            return Err(LedgerError::InvalidInput(
                "valid_to must be after valid_from".into(),
            ));
        }
    }
    Ok(())
}

fn ensure_messages_exist(conn: &Connection, ids: &[String]) -> Result<(), LedgerError> {
    for id in ids {
        if id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "evidence message id must not be empty".into(),
            ));
        }
        let exists: Option<i64> = conn
            .query_row("SELECT 1 FROM messages WHERE message_id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Err(LedgerError::NotFound(format!("message {id}")));
        }
    }
    Ok(())
}

fn count_active_contradictions(conn: &Connection, memory_id: &str) -> Result<i64, LedgerError> {
    count_active_contradictions_excluding(conn, memory_id, None)
}

fn count_active_contradictions_excluding(
    conn: &Connection,
    memory_id: &str,
    exclude_memory_id: Option<&str>,
) -> Result<i64, LedgerError> {
    let excluded = exclude_memory_id.unwrap_or("");
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM memory_relations r
         JOIN memories other ON other.memory_id =
            CASE WHEN r.from_memory_id = ?1 THEN r.to_memory_id ELSE r.from_memory_id END
         WHERE r.kind = 'contradicts'
           AND (r.from_memory_id = ?1 OR r.to_memory_id = ?1)
           AND other.memory_id <> ?1
           AND other.memory_id <> ?2
           AND other.status = 'active'",
        params![memory_id, excluded],
        |r| r.get(0),
    )?;
    Ok(count)
}

fn find_duplicate_excluding(
    conn: &Connection,
    normalized: &str,
    exclude_memory_id: &str,
) -> Result<Option<String>, LedgerError> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id AND m.current_version = v.version
             WHERE v.normalized_content = ?1
               AND m.memory_id <> ?2
               AND m.status <> 'forgotten'
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            params![normalized, exclude_memory_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(existing)
}

fn find_forgotten_excluding(
    conn: &Connection,
    normalized: &str,
    exclude_memory_id: &str,
) -> Result<Option<String>, LedgerError> {
    let forgotten: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id
             WHERE v.normalized_content = ?1 AND m.status = 'forgotten'
               AND m.memory_id <> ?2
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            params![normalized, exclude_memory_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(forgotten)
}

fn find_forgotten(conn: &Connection, normalized: &str) -> Result<Option<String>, LedgerError> {
    let forgotten: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id
             WHERE v.normalized_content = ?1 AND m.status = 'forgotten'
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            [normalized],
            |r| r.get(0),
        )
        .optional()?;
    Ok(forgotten)
}

fn find_any_duplicate(conn: &Connection, normalized: &str) -> Result<Option<String>, LedgerError> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id AND m.current_version = v.version
             WHERE v.normalized_content = ?1
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            [normalized],
            |r| r.get(0),
        )
        .optional()?;
    Ok(existing)
}

fn find_duplicate(conn: &Connection, normalized: &str) -> Result<Option<String>, LedgerError> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id AND m.current_version = v.version
             WHERE v.normalized_content = ?1 AND m.status != 'forgotten'
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            [normalized],
            |r| r.get(0),
        )
        .optional()?;
    Ok(existing)
}

fn find_active_duplicate_excluding(
    conn: &Connection,
    normalized: &str,
    exclude_memory_id: &str,
) -> Result<Option<String>, LedgerError> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT v.memory_id FROM memory_versions v
             JOIN memories m ON m.memory_id = v.memory_id AND m.current_version = v.version
             WHERE v.normalized_content = ?1
               AND m.status = 'active'
               AND m.memory_id <> ?2
             ORDER BY m.updated_at DESC, m.memory_id ASC
             LIMIT 1",
            params![normalized, exclude_memory_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(existing)
}
