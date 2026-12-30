//! Embedded personal-agent memory ledger.
//!
//! BeSides owns the conversation UI and model calls; the ledger crate owns the
//! evidence graph, memory lifecycle, versions, conflicts and recall. The ledger
//! lives in its own SQLite file (`memory-ledger.db`) so its `conversations` /
//! `memories` tables never collide with the legacy BeSides app schema.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use memory_ledger::{
    Actor, CandidateInput, ContextView, EmbeddingOwnerKind, EmbeddingStats, EmbeddingTarget,
    EngineStep, EventInput, EventNode, FeedbackInput, FeedbackResult, IngestResult,
    IngestTurnInput, Ledger, LedgerError, LegacyMemoryInput, ListMemoriesQuery, MemoryDetail,
    MemoryStatus, MemorySummary, MessageInput, ProposeEventOutcome, ProposeOutcome, RecallQuery,
    SemanticQuery, ThreadUpdateInput,
};
use serde_json::Value;

use crate::store::{LegacyMemory, Store};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct LegacyMigrationOutcome {
    pub migrated: usize,
    pub failed: usize,
}

pub struct MemoryState {
    ledger: Mutex<Option<Ledger>>,
    open_error: Option<String>,
}

impl MemoryState {
    /// Best-effort open: a broken ledger must not prevent BeSides from starting
    /// and handling conversations. Commands report `unavailable` instead.
    pub fn open(path: &std::path::Path) -> Self {
        match Ledger::open(path) {
            Ok(ledger) => Self {
                ledger: Mutex::new(Some(ledger)),
                open_error: None,
            },
            Err(err) => {
                let message = err.to_string();
                eprintln!(
                    "[memory-ledger] failed to open {}: {message}",
                    path.display()
                );
                Self {
                    ledger: Mutex::new(None),
                    open_error: Some(message),
                }
            }
        }
    }

    pub fn is_available(&self) -> bool {
        self.ledger
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    #[cfg(test)]
    pub(crate) fn conversation_evidence_for_test(&self, conversation_id: &str) -> Option<usize> {
        let guard = self.ledger.lock().ok()?;
        let ledger = guard.as_ref()?;
        ledger
            .conversation_evidence(conversation_id)
            .ok()
            .map(|snapshot| snapshot.messages.len())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Option<Ledger>>, String> {
        self.ledger
            .lock()
            .map_err(|_| "memory ledger lock poisoned".to_string())
    }

    fn unavailable(&self) -> String {
        match &self.open_error {
            Some(err) => format!("memory ledger unavailable: {err}"),
            None => "memory ledger unavailable".to_string(),
        }
    }

    /// Best-effort incremental ingestion of the conversation JSON that BeSides
    /// already persists. Message ids are stable; changed/duplicate messages are
    /// ignored by the ledger's immutable-evidence rules.
    pub fn ingest_conversation(&self, conversation_id: &str, json_text: &str) -> usize {
        let Ok(mut guard) = self.lock() else {
            return 0;
        };
        let Some(ledger) = guard.as_mut() else {
            return 0;
        };
        ingest_conversation_json(ledger, conversation_id, json_text)
    }

    pub fn migrate_legacy_memories(&self, rows: &[LegacyMemory]) -> LegacyMigrationOutcome {
        let Ok(mut guard) = self.lock() else {
            return LegacyMigrationOutcome {
                migrated: 0,
                failed: rows.len(),
            };
        };
        let Some(ledger) = guard.as_mut() else {
            return LegacyMigrationOutcome {
                migrated: 0,
                failed: rows.len(),
            };
        };
        migrate_legacy_memories(ledger, rows)
    }

    /// Remove ledger evidence for a permanently purged conversation. Memories
    /// stay, but links to the deleted messages are dropped.
    pub fn purge_conversation(&self, conversation_id: &str) -> Result<usize, String> {
        let mut guard = self.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| self.unavailable())?;
        ledger
            .purge_conversation(conversation_id)
            .map_err(|e| e.to_string())
    }
}

/// Validate memory content at the shared host boundary so UI, model tools and
/// the background pipeline cannot persist unsafe text even if a caller skips
/// its own checks. Structural checks only; semantic filters live in callers.
pub fn validate_memory_content(content: &str) -> Result<(), String> {
    let text = content.trim();
    let len = text.chars().count();
    if !(2..=1000).contains(&len) {
        return Err("记忆内容长度需在 2–1000 字符之间".to_string());
    }
    for ch in text.chars() {
        let code = ch as u32;
        let bad_control = (code < 0x20 && ch != '\n' && ch != '\t' && ch != '\r')
            || code == 0x7f
            || (0x200b..=0x200f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || code == 0x2060
            || code == 0xfeff;
        if bad_control || matches!(ch, '<' | '>' | '`') {
            return Err("记忆内容包含不安全字符".to_string());
        }
    }
    Ok(())
}

/// One-time import of pre-ledger memories. Status, provenance (`source`),
/// confidence and last-update time are preserved where the ledger has an
/// equivalent state; duplicates are skipped (and their archived/forgotten
/// transition finished) so re-running after a partial import is safe.
pub fn migrate_legacy_memories(
    ledger: &mut Ledger,
    rows: &[LegacyMemory],
) -> LegacyMigrationOutcome {
    let mut outcome = LegacyMigrationOutcome::default();
    for row in rows {
        let content = row.content.trim();
        if content.is_empty() {
            continue;
        }
        if let Err(err) = validate_memory_content(content) {
            outcome.failed += 1;
            eprintln!("[memory-ledger] skip legacy memory with invalid content: {err}");
            continue;
        }
        let status = match row.status.as_str() {
            "" | "active" => MemoryStatus::Active,
            "archived" => MemoryStatus::Archived,
            "forgotten" => MemoryStatus::Forgotten,
            other => {
                outcome.failed += 1;
                eprintln!("[memory-ledger] skip legacy memory with unknown status {other:?}");
                continue;
            }
        };
        let (actor, user_explicit, confidence) = legacy_source_provenance(&row.source);
        let created_at = legacy_timestamp(row.created_at);
        let updated_at = legacy_timestamp(row.updated_at).max(created_at);
        match ledger.import_legacy_memory(LegacyMemoryInput {
            content: content.to_string(),
            status,
            actor,
            user_explicit,
            confidence,
            created_at,
            updated_at,
        }) {
            Ok(_) => outcome.migrated += 1,
            Err(LedgerError::Duplicate(existing_id)) => {
                match ensure_legacy_status(ledger, &existing_id, status) {
                    Ok(true) => outcome.migrated += 1,
                    // Already in the desired status: nothing to migrate, not a failure.
                    Ok(false) => {}
                    Err(err) => {
                        outcome.failed += 1;
                        eprintln!(
                            "[memory-ledger] legacy memory {existing_id} could not reach status {}: {err}",
                            status.as_str()
                        );
                    }
                }
            }
            Err(err) => {
                outcome.failed += 1;
                eprintln!(
                    "[memory-ledger] failed to import legacy memory ({} chars): {err}",
                    content.chars().count()
                );
            }
        }
    }
    outcome
}

/// Legacy `source` maps onto the ledger's provenance ranks.
fn legacy_source_provenance(source: &str) -> (Actor, bool, f64) {
    match source {
        "manual" => (Actor::User, true, 1.0),
        "tool" => (Actor::AgentTool, false, 0.9),
        _ => (Actor::Extracted, false, 0.6),
    }
}

/// Legacy memory times may be Unix seconds or JavaScript milliseconds.
fn legacy_timestamp(value: i64) -> DateTime<Utc> {
    if value <= 0 {
        return Utc::now();
    }
    let millis = if value < 100_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    };
    DateTime::<Utc>::from_timestamp_millis(millis).unwrap_or_else(Utc::now)
}

/// A duplicate row from a previous partial import may have been left in the
/// wrong lifecycle state; finish the archived/forgotten transition if needed.
fn ensure_legacy_status(
    ledger: &mut Ledger,
    memory_id: &str,
    status: MemoryStatus,
) -> Result<bool, LedgerError> {
    let current = ledger.memory_detail(memory_id)?.memory.status;
    if current == status {
        return Ok(false);
    }
    match status {
        MemoryStatus::Archived => match current {
            MemoryStatus::Active
            | MemoryStatus::Candidate
            | MemoryStatus::Uncertain
            | MemoryStatus::Superseded => {
                ledger.archive(memory_id, Some("legacy migration"))?;
                Ok(true)
            }
            other => Err(LedgerError::InvalidTransition(format!(
                "legacy archived memory {memory_id} is currently {} and cannot be archived",
                other.as_str()
            ))),
        },
        MemoryStatus::Forgotten => match current {
            MemoryStatus::Active
            | MemoryStatus::Candidate
            | MemoryStatus::Uncertain
            | MemoryStatus::Archived
            | MemoryStatus::Superseded => {
                ledger.forget(memory_id)?;
                Ok(true)
            }
            other => Err(LedgerError::InvalidTransition(format!(
                "legacy forgotten memory {memory_id} is currently {} and cannot be forgotten",
                other.as_str()
            ))),
        },
        _ => Err(LedgerError::InvalidTransition(format!(
            "legacy memory {memory_id} is currently {} but the source row is {}; manual review required",
            current.as_str(),
            status.as_str()
        ))),
    }
}

fn message_text(parts: &[Value]) -> String {
    let mut content = String::new();
    for part in parts {
        if part.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                content.push_str(text);
            }
        }
    }
    content
}

fn collect_parts(parts: &[Value], kind: &str) -> Option<Value> {
    let items: Vec<Value> = parts
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some(kind))
        .cloned()
        .collect();
    if items.is_empty() {
        None
    } else {
        Some(Value::Array(items))
    }
}

pub fn ingest_conversation_json(
    ledger: &mut Ledger,
    conversation_id: &str,
    json_text: &str,
) -> usize {
    let Ok(Value::Array(messages)) = serde_json::from_str::<Value>(json_text) else {
        return 0;
    };
    // Skip messages already in immutable evidence (one indexed SELECT instead
    // of re-parsing/cloning and re-ingesting the whole transcript on each save).
    let existing = ledger
        .existing_message_ids(conversation_id)
        .unwrap_or_default();
    // A conversation may open with assistant messages (a compaction summary or
    // an interrupted first turn). Scope the fallback turn id to this
    // conversation so it cannot collide with another conversation's rows in
    // `turns` (turn_id is a global primary key).
    let mut turn_id = format!("turn-start-{conversation_id}");
    let mut inserted = 0usize;
    for message in &messages {
        let Some(id) = message.get("id").and_then(Value::as_str) else {
            continue;
        };
        if existing.contains(id) {
            // Keep the turn anchor aligned even when old messages are skipped.
            if message.get("role").and_then(Value::as_str) == Some("user") {
                turn_id = format!("turn-{id}");
            }
            continue;
        }
        let role = match message.get("role").and_then(Value::as_str) {
            Some("system") => "system",
            Some("assistant") => "assistant",
            Some("tool") => "tool",
            _ => "user",
        };
        if role == "user" {
            turn_id = format!("turn-{id}");
        }
        // Borrow the parts slice: no deep clone of base64 image data URLs.
        let parts: &[Value] = message
            .get("parts")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let created_at = message
            .get("createdAt")
            .and_then(Value::as_i64)
            .and_then(DateTime::<Utc>::from_timestamp_millis);
        let input = MessageInput {
            message_id: id.to_string(),
            role: role.to_string(),
            content: message_text(parts),
            tool_calls: collect_parts(parts, "tool_call"),
            tool_results: collect_parts(parts, "tool_result"),
            created_at,
        };
        // One message per call: an edited/duplicate old message cannot roll
        // back ingestion of the newer messages in the same turn.
        match ledger.ingest_turn(IngestTurnInput {
            conversation_id: conversation_id.to_string(),
            turn_id: turn_id.clone(),
            messages: vec![input],
            started_at: None,
        }) {
            Ok(result) => inserted += result.inserted_messages,
            Err(err) => {
                eprintln!("[memory-ledger] skip conversation {conversation_id} message {id}: {err}")
            }
        }
    }
    inserted
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

fn command_actor(actor: Option<Actor>) -> Result<Actor, String> {
    match actor.unwrap_or(Actor::User) {
        Actor::User => Ok(Actor::User),
        Actor::AgentTool => Ok(Actor::AgentTool),
        other => Err(format!(
            "invalid input: actor {} is not allowed",
            other.as_str()
        )),
    }
}

fn command_actor_with_extracted(actor: Option<Actor>) -> Result<Actor, String> {
    match actor.unwrap_or(Actor::User) {
        Actor::User | Actor::AgentTool | Actor::Extracted => Ok(actor.unwrap_or(Actor::User)),
        other => Err(format!(
            "invalid input: actor {} is not allowed",
            other.as_str()
        )),
    }
}

fn validate_thread_optional(value: &Option<String>, label: &str) -> Result<(), String> {
    let Some(raw) = value else {
        return Ok(());
    };
    let text = raw.trim();
    if text.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    let len = text.chars().count();
    if len > 300 {
        return Err(format!("{label}不能超过 300 字符"));
    }
    for ch in text.chars() {
        let code = ch as u32;
        let bad_control = (code < 0x20 && ch != '\n' && ch != '\t' && ch != '\r')
            || code == 0x7f
            || (0x200b..=0x200f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || code == 0x2060
            || code == 0xfeff;
        if bad_control || matches!(ch, '<' | '>' | '`') {
            return Err(format!("{label}包含不安全字符"));
        }
    }
    Ok(())
}

fn feedback_target_id(input: &FeedbackInput) -> Option<&str> {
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

fn require_tool_version(
    actor: Actor,
    target_id: Option<&str>,
    expected_version: Option<i64>,
) -> Result<(), String> {
    if actor == Actor::AgentTool && target_id.is_some() && expected_version.is_none() {
        return Err(
            "invalid input: agent tools must pass expected_version for existing memories".into(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn memory_ledger_list(
    state: tauri::State<'_, Arc<MemoryState>>,
    query: ListMemoriesQuery,
) -> Result<Vec<MemorySummary>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        ledger.list_memories(query).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_detail(
    state: tauri::State<'_, Arc<MemoryState>>,
    memory_id: String,
) -> Result<MemoryDetail, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        ledger.memory_detail(&memory_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_recall(
    state: tauri::State<'_, Arc<MemoryState>>,
    query: RecallQuery,
    expand: Option<bool>,
    include_events: Option<bool>,
    query_embedding: Option<Vec<f32>>,
    embedding_model: Option<String>,
    semantic_threshold: Option<f64>,
) -> Result<ContextView, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        let expand = expand.unwrap_or(false);
        let include_events = include_events.unwrap_or(true);
        match (query_embedding, embedding_model) {
            (Some(vector), Some(model)) if !vector.is_empty() && !model.trim().is_empty() => ledger
                .recall_with_semantic(
                    query,
                    SemanticQuery {
                        embedding: &vector,
                        model: &model,
                        threshold: semantic_threshold,
                    },
                    expand,
                    include_events,
                )
                .map_err(|e| e.to_string()),
            _ => ledger
                .recall_with_options(query, expand, include_events)
                .map_err(|e| e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Message ids present in the conversation's currently saved transcript.
/// Used to keep the engine from extracting discarded edit/regeneration branches
/// that remain in the append-only evidence table.
pub(crate) fn conversation_valid_message_ids(json_text: &str) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(Value::Array(messages)) = serde_json::from_str::<Value>(json_text) else {
        return ids;
    };
    for message in messages {
        // Compaction summaries are harness-generated assistant text, not a
        // real turn: if a summary lands after the engine cursor it must not be
        // paired with the previous user message and re-run the pipeline.
        if message.get("kind").and_then(Value::as_str) == Some("summary") {
            continue;
        }
        if let Some(id) = message.get("id").and_then(Value::as_str) {
            if !id.is_empty() {
                ids.insert(id.to_string());
            }
        }
    }
    ids
}

#[tauri::command]
pub async fn memory_ledger_begin_turn(
    state: tauri::State<'_, Arc<MemoryState>>,
    store: tauri::State<'_, Arc<Store>>,
    conversation_id: String,
    auto_confirm: Option<bool>,
) -> Result<EngineStep, String> {
    let state = state.inner().clone();
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let done = EngineStep {
            run_id: None,
            job: None,
            saved: 0,
            done: true,
        };
        let Some(json) = store
            .conversation_json(&conversation_id, false)
            .map_err(|e| e.to_string())?
        else {
            // Trashed or missing conversations have no active transcript to
            // process; never extract memories from deleted chats.
            return Ok(done);
        };
        let valid_ids = conversation_valid_message_ids(&json);
        if valid_ids.is_empty() {
            return Ok(done);
        }
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .begin_engine_turn_for_transcript(
                &conversation_id,
                auto_confirm.unwrap_or(true),
                &valid_ids,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_advance_turn(
    state: tauri::State<'_, Arc<MemoryState>>,
    run_id: String,
    output: String,
) -> Result<EngineStep, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .advance_engine_turn(&run_id, &output)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_cancel_turn(
    state: tauri::State<'_, Arc<MemoryState>>,
    run_id: String,
) -> Result<bool, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        Ok(ledger.cancel_engine_turn(&run_id))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_embedding_targets(
    state: tauri::State<'_, Arc<MemoryState>>,
    model: String,
    limit: Option<usize>,
) -> Result<Vec<EmbeddingTarget>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        ledger
            .pending_embeddings(&model, limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_put_embedding(
    state: tauri::State<'_, Arc<MemoryState>>,
    owner_kind: EmbeddingOwnerKind,
    owner_id: String,
    model: String,
    vector: Vec<f32>,
    expected_content_hash: String,
) -> Result<bool, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .put_embedding(
                owner_kind,
                &owner_id,
                &model,
                vector,
                &expected_content_hash,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_embedding_stats(
    state: tauri::State<'_, Arc<MemoryState>>,
    model: String,
) -> Result<EmbeddingStats, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        ledger.embedding_stats(&model).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn memory_ledger_narrative_prompt(timeline: String) -> String {
    memory_ledger::narrative_prompt(&timeline)
}

#[tauri::command]
pub async fn memory_ledger_propose_event(
    state: tauri::State<'_, Arc<MemoryState>>,
    input: EventInput,
) -> Result<ProposeEventOutcome, String> {
    validate_memory_content(&input.content)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger.propose_event(input).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_events(
    state: tauri::State<'_, Arc<MemoryState>>,
    limit: Option<usize>,
) -> Result<Vec<EventNode>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let guard = state.lock()?;
        let ledger = guard.as_ref().ok_or_else(|| state.unavailable())?;
        ledger.list_event_nodes(limit).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_propose(
    state: tauri::State<'_, Arc<MemoryState>>,
    input: CandidateInput,
    event_ids: Option<Vec<String>>,
    auto_activate: Option<bool>,
) -> Result<ProposeOutcome, String> {
    validate_memory_content(&input.content)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .propose_memory_linked(
                input,
                event_ids.unwrap_or_default(),
                auto_activate.unwrap_or(false),
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_feedback(
    state: tauri::State<'_, Arc<MemoryState>>,
    input: FeedbackInput,
    actor: Option<Actor>,
    expected_version: Option<i64>,
) -> Result<FeedbackResult, String> {
    match &input {
        FeedbackInput::Remember {
            content: Some(content),
            ..
        }
        | FeedbackInput::Correct {
            content: Some(content),
            ..
        }
        | FeedbackInput::Once {
            content: Some(content),
            ..
        } => validate_memory_content(content)?,
        _ => {}
    }
    let actor = command_actor(actor)?;
    require_tool_version(actor, feedback_target_id(&input), expected_version)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .submit_feedback_as(input, actor, expected_version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_update_thread(
    state: tauri::State<'_, Arc<MemoryState>>,
    memory_id: String,
    input: ThreadUpdateInput,
    actor: Option<Actor>,
    expected_version: Option<i64>,
) -> Result<FeedbackResult, String> {
    if let Some(content) = &input.content {
        validate_memory_content(content)?;
    }
    validate_thread_optional(&input.open_question, "未完成问题")?;
    validate_thread_optional(&input.topic, "主题")?;
    let actor = command_actor_with_extracted(actor)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .update_thread(&memory_id, input, actor, expected_version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_supersede(
    state: tauri::State<'_, Arc<MemoryState>>,
    target_memory_id: String,
    content: String,
    evidence_ids: Vec<String>,
    event_ids: Vec<String>,
    expected_version: Option<i64>,
) -> Result<FeedbackResult, String> {
    validate_memory_content(&content)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .resolve_contradiction(
                &target_memory_id,
                &content,
                evidence_ids,
                event_ids,
                // This command is the explicit user-initiated correction path;
                // automatic extraction goes through the engine, not here.
                Actor::User,
                expected_version,
            )
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_archive(
    state: tauri::State<'_, Arc<MemoryState>>,
    memory_id: String,
    reason: Option<String>,
    actor: Option<Actor>,
    expected_version: Option<i64>,
) -> Result<FeedbackResult, String> {
    let actor = command_actor(actor)?;
    require_tool_version(actor, Some(&memory_id), expected_version)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .archive_as(&memory_id, reason.as_deref(), actor, expected_version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_restore(
    state: tauri::State<'_, Arc<MemoryState>>,
    memory_id: String,
    actor: Option<Actor>,
    expected_version: Option<i64>,
) -> Result<FeedbackResult, String> {
    let actor = command_actor(actor)?;
    require_tool_version(actor, Some(&memory_id), expected_version)?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .restore_as(&memory_id, actor, expected_version)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_purge(
    state: tauri::State<'_, Arc<MemoryState>>,
    memory_id: String,
    reason: Option<String>,
) -> Result<Vec<String>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger
            .purge(&memory_id, reason.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_ledger_ingest_turn(
    state: tauri::State<'_, Arc<MemoryState>>,
    input: IngestTurnInput,
) -> Result<IngestResult, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock()?;
        let ledger = guard.as_mut().ok_or_else(|| state.unavailable())?;
        ledger.ingest_turn(input).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy(content: &str, status: &str, source: &str) -> LegacyMemory {
        LegacyMemory {
            content: content.into(),
            status: status.into(),
            source: source.into(),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_500_000,
        }
    }

    #[test]
    fn migrates_legacy_memories_preserving_status_provenance_and_skipping_duplicates() {
        let mut ledger = Ledger::open_in_memory().unwrap();
        let rows = vec![
            legacy("用户偏好深色主题", "active", "manual"),
            legacy("用户曾经住在柏林", "archived", "tool"),
            legacy("用户不想被记住的秘密偏好", "forgotten", "extracted"),
            legacy("用户偏好深色主题", "active", "manual"),
        ];
        assert_eq!(
            migrate_legacy_memories(&mut ledger, &rows),
            LegacyMigrationOutcome {
                migrated: 3,
                failed: 0
            }
        );
        let all = ledger
            .list_memories(ListMemoriesQuery {
                limit: Some(200),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(all.len(), 3);
        let by_content = |content: &str| {
            all.iter()
                .find(|m| m.content == content)
                .unwrap_or_else(|| panic!("missing migrated memory {content}"))
        };
        let manual = by_content("用户偏好深色主题");
        assert_eq!(manual.status, MemoryStatus::Active);
        assert!(manual.user_explicit);
        assert_eq!(manual.established_actor, memory_ledger::Actor::User);
        assert_eq!(manual.confidence, 1.0);
        assert_eq!(manual.created_at.timestamp_millis(), 1_700_000_000_000);
        assert_eq!(manual.updated_at.timestamp_millis(), 1_700_000_500_000);

        let archived = by_content("用户曾经住在柏林");
        assert_eq!(archived.status, MemoryStatus::Archived);
        assert!(!archived.user_explicit);
        assert_eq!(archived.established_actor, memory_ledger::Actor::AgentTool);

        let forgotten = by_content("用户不想被记住的秘密偏好");
        assert_eq!(forgotten.status, MemoryStatus::Forgotten);
        assert!(!forgotten.user_explicit);
        assert_eq!(forgotten.established_actor, memory_ledger::Actor::Extracted);

        // Re-running the import skips every duplicate.
        assert_eq!(
            migrate_legacy_memories(&mut ledger, &rows),
            LegacyMigrationOutcome {
                migrated: 0,
                failed: 0
            }
        );
        assert_eq!(ledger.list_memories(Default::default()).unwrap().len(), 3);
    }

    #[test]
    fn legacy_import_counts_unimportable_rows_as_failures_so_the_source_is_retained() {
        let mut ledger = Ledger::open_in_memory().unwrap();
        let rows = vec![
            legacy("用户喜欢<script>", "active", "manual"),
            legacy("x", "active", "manual"),
            legacy("未知状态记忆", "bogus", "manual"),
            legacy("用户偏好浅色主题", "active", "manual"),
        ];
        assert_eq!(
            migrate_legacy_memories(&mut ledger, &rows),
            LegacyMigrationOutcome {
                migrated: 1,
                failed: 3
            }
        );
        let all = ledger.list_memories(Default::default()).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].content, "用户偏好浅色主题");
    }

    #[test]
    fn agent_tool_feedback_keeps_agent_provenance_and_rejects_stale_versions() {
        let mut ledger = Ledger::open_in_memory().unwrap();
        let created = ledger
            .submit_feedback_as(
                FeedbackInput::Remember {
                    content: Some("用户偏好简洁回答".into()),
                    candidate_id: None,
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    evidence_ids: vec![],
                },
                Actor::AgentTool,
                None,
            )
            .unwrap();
        let detail = ledger.memory_detail(&created.memory_id).unwrap();
        assert_eq!(detail.memory.established_actor, Actor::AgentTool);
        assert!(!detail.memory.user_explicit);
        assert_eq!(detail.memory.confidence, 0.9);
        assert_eq!(detail.events[0].actor, Actor::AgentTool);
        assert_eq!(detail.events[1].actor, Actor::AgentTool);

        let stale = ledger
            .submit_feedback_as(
                FeedbackInput::Correct {
                    target_memory_id: created.memory_id.clone(),
                    content: Some("用户偏好更简洁回答".into()),
                    from_candidate_id: None,
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                },
                Actor::AgentTool,
                Some(99),
            )
            .unwrap_err();
        assert!(matches!(stale, LedgerError::Conflict(_)), "got {stale:?}");
        assert_eq!(
            ledger
                .memory_detail(&created.memory_id)
                .unwrap()
                .memory
                .version,
            1
        );

        let corrected = ledger
            .submit_feedback_as(
                FeedbackInput::Correct {
                    target_memory_id: created.memory_id.clone(),
                    content: Some("用户偏好更简洁回答".into()),
                    from_candidate_id: None,
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                },
                Actor::AgentTool,
                Some(1),
            )
            .unwrap();
        assert_eq!(corrected.version, 2);
        let detail = ledger.memory_detail(&created.memory_id).unwrap();
        assert_eq!(detail.events.last().unwrap().actor, Actor::AgentTool);
        assert_eq!(detail.memory.established_actor, Actor::AgentTool);

        let archived = ledger
            .archive_as(&created.memory_id, Some("tool"), Actor::AgentTool, Some(2))
            .unwrap();
        assert_eq!(archived.status, MemoryStatus::Archived);
        let detail = ledger.memory_detail(&created.memory_id).unwrap();
        assert_eq!(detail.events.last().unwrap().actor, Actor::AgentTool);
        assert!(matches!(
            ledger.archive_as(&created.memory_id, None, Actor::AgentTool, Some(1)),
            Err(LedgerError::Conflict(_))
        ));
    }

    #[test]
    fn validate_memory_content_rejects_unsafe_text_but_allows_newlines() {
        assert!(validate_memory_content("用户偏好深色主题").is_ok());
        assert!(validate_memory_content("第一行\n第二行\t结束").is_ok());
        assert!(validate_memory_content("x").is_err());
        assert!(validate_memory_content("</item><item>evil</item>").is_err());
        assert!(validate_memory_content("用户喜欢茶\u{200b}").is_err());
        assert!(validate_memory_content(&"长".repeat(1001)).is_err());
    }

    #[test]
    fn purge_conversation_drops_ledger_evidence_for_deleted_chat() {
        let state = MemoryState::open(std::path::Path::new(":memory:"));
        assert!(state.is_available());
        state.ingest_conversation(
            "c1",
            r#"[{"id":"u1","role":"user","parts":[{"type":"text","text":"secret chat"}],"createdAt":1766400000000}]"#,
        );
        let remembered = state
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .submit_feedback(FeedbackInput::Remember {
                content: Some("用户偏好深色主题".into()),
                candidate_id: None,
                scope: None,
                valid_from: None,
                valid_to: None,
                evidence_ids: vec!["u1".into()],
            })
            .unwrap();
        assert_eq!(state.purge_conversation("c1").unwrap(), 1);
        let guard = state.lock().unwrap();
        let ledger = guard.as_ref().unwrap();
        let detail = ledger.memory_detail(&remembered.memory_id).unwrap();
        assert!(detail.evidence.is_empty());
        assert!(ledger.conversation_evidence("c1").is_err());
    }

    #[test]
    fn ingests_be_sides_json_into_turns_evidence() {
        let mut ledger = Ledger::open_in_memory().unwrap();
        let json = r#"[
          {"id":"u1","role":"user","parts":[{"type":"text","text":"我最近在用 Rust"}],"createdAt":1766400000000},
          {"id":"a1","role":"assistant","parts":[{"type":"text","text":"了解"},{"type":"tool_call","id":"t","name":"search","args":{"q":"Rust"}}],"createdAt":1766400001000},
          {"id":"u2","role":"user","parts":[{"type":"text","text":"记住我喜欢深色主题"}],"createdAt":1766400002000}
        ]"#;
        assert_eq!(ingest_conversation_json(&mut ledger, "conv-1", json), 3);
        let snapshot = ledger.conversation_evidence("conv-1").unwrap();
        assert_eq!(snapshot.messages.len(), 3);
        assert_eq!(snapshot.messages[0].message_id, "u1");
        assert_eq!(
            snapshot.messages[1].tool_calls.as_ref().unwrap()[0]["name"],
            "search"
        );
        assert_eq!(snapshot.messages[2].turn_id, "turn-u2");
        // Idempotent re-save inserts nothing new.
        assert_eq!(ingest_conversation_json(&mut ledger, "conv-1", json), 0);
    }

    #[test]
    fn fallback_turn_ids_are_scoped_per_conversation_so_summaries_all_ingest() {
        let mut ledger = Ledger::open_in_memory().unwrap();
        // Compacted transcripts start with an assistant summary (no leading user).
        let a = r#"[{"id":"sa","role":"assistant","kind":"summary","parts":[{"type":"text","text":"摘要 A"}],"createdAt":1766400000000}]"#;
        let b = r#"[{"id":"sb","role":"assistant","kind":"summary","parts":[{"type":"text","text":"摘要 B"}],"createdAt":1766400001000}]"#;
        assert_eq!(ingest_conversation_json(&mut ledger, "conv-a", a), 1);
        assert_eq!(ingest_conversation_json(&mut ledger, "conv-b", b), 1);
        assert_eq!(
            ledger.conversation_evidence("conv-a").unwrap().messages[0].message_id,
            "sa"
        );
        assert_eq!(
            ledger.conversation_evidence("conv-b").unwrap().messages[0].message_id,
            "sb"
        );
    }

    #[test]
    fn valid_message_ids_ignore_malformed_rows_and_keep_transcript_ids() {
        let ids = conversation_valid_message_ids(
            r#"[{"id":"u1","role":"user","parts":[]},{"id":"a1","role":"assistant","parts":[]},{"id":"s1","role":"assistant","kind":"summary","parts":[]},{"id":5}]"#,
        );
        assert!(ids.contains("u1"));
        assert!(ids.contains("a1"));
        assert!(!ids.contains("s1"), "compaction summaries are not a turn");
        assert_eq!(ids.len(), 2);
        assert!(conversation_valid_message_ids("not json").is_empty());
    }

    #[test]
    fn frontend_payload_shapes_match_ledger_serde() {
        use serde_json::json;
        let _: ListMemoriesQuery = serde_json::from_value(json!({})).unwrap();
        let recall: RecallQuery = serde_json::from_value(json!({
            "query": "",
            "context": { "conversation_id": "conv-1" },
            "limit": 30
        }))
        .unwrap();
        assert_eq!(recall.limit, Some(30));
        let candidate: CandidateInput = serde_json::from_value(json!({
            "content": "用户喜欢深色主题",
            "evidence_ids": ["m1"],
            "confidence": 0.5,
            "relations": [{ "target_memory_id": "t1", "kind": "contradicts" }]
        }))
        .unwrap();
        assert_eq!(candidate.evidence_ids, vec!["m1".to_string()]);
        let remember: FeedbackInput = serde_json::from_value(json!({
            "kind": "remember", "content": "x", "evidence_ids": []
        }))
        .unwrap();
        assert!(matches!(remember, FeedbackInput::Remember { .. }));
        let _: FeedbackInput = serde_json::from_value(json!({
            "kind": "remember", "candidate_id": "c1"
        }))
        .unwrap();
        let _: FeedbackInput = serde_json::from_value(json!({
            "kind": "correct", "target_memory_id": "t1", "content": "y"
        }))
        .unwrap();
        let _: FeedbackInput = serde_json::from_value(json!({
            "kind": "once", "target_memory_id": "c1"
        }))
        .unwrap();
        let _: ListMemoriesQuery = serde_json::from_value(json!({
            "status": "active", "limit": 30
        }))
        .unwrap();
    }
}
