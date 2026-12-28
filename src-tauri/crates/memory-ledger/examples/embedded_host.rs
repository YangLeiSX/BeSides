//! Embedded host walkthrough for BeSides-style integration.
//!
//! The host owns a single `Ledger` connection and calls it in one sequential
//! stream. Per turn the host:
//!
//!   1. `ingest_turn`      persist the raw turn as immutable evidence
//!   2. `conversation_evidence` + host `Extractor` + `propose_memory`
//!   3. `recall`           read active items and unresolved conflicts
//!   4. `submit_feedback`  translate explicit user intent into one of five kinds
//!
//! Run with `cargo run -p memory-ledger --example embedded_host` (in-memory)
//! or pass a fresh SQLite path as the first argument.

use std::error::Error;

use chrono::{DateTime, Duration, Utc};
use memory_ledger::{
    CandidateInput, ContextView, ConversationSnapshot, Extractor, ExtractorError, FeedbackInput,
    IngestTurnInput, Ledger, LedgerError, MemoryStatus, MessageInput, ProposeOutcome,
    RecallContext, RecallQuery, RelationHint, RelationKind, Scope,
};
use uuid::Uuid;

fn recall(
    ledger: &Ledger,
    query: &str,
    context: Option<RecallContext>,
    as_of: Option<DateTime<Utc>>,
) -> Result<ContextView, LedgerError> {
    ledger.recall(RecallQuery {
        query: query.to_string(),
        context,
        as_of,
        limit: None,

        include_core: None,
    })
}

/// Deterministic stand-in for the host's extraction model.
///
/// BeSides would call its LLM here and parse the structured output into
/// `CandidateInput`s. The ledger never calls a model itself.
struct RuleExtractor;

impl Extractor for RuleExtractor {
    fn extract(
        &self,
        conversation: &ConversationSnapshot,
    ) -> Result<Vec<CandidateInput>, ExtractorError> {
        // A host only extracts the turn it just ingested, not the whole history.
        let Some(latest) = conversation.messages.last() else {
            return Ok(Vec::new());
        };
        let latest_turn_id = &latest.turn_id;
        let mut candidates = Vec::new();
        for message in &conversation.messages {
            if message.turn_id != *latest_turn_id || message.role != "user" {
                continue;
            }
            let fact = message
                .content
                .strip_prefix("remember:")
                .or_else(|| message.content.strip_prefix("update:"));
            let Some(fact) = fact else { continue };
            candidates.push(CandidateInput {
                content: fact.trim().to_string(),
                scope: Some(Scope::Global),
                valid_from: None,
                valid_to: None,
                confidence: Some(0.7),
                evidence_ids: vec![message.message_id.clone()],
                relations: Vec::new(),

                kind: Default::default(),
                thread_state: None,
                open_question: None,
                topic: None,
            });
        }
        Ok(candidates)
    }
}

/// Run extraction for a conversation and hand every candidate to the ledger.
///
/// In a real host the model receives recalled memories as context and emits
/// relation hints itself. Here an explicit `(target_memory_id, evidence_id)`
/// pair links only the candidate extracted from that evidence message as a
/// contradiction, so unrelated candidates are never tagged by accident.
fn extract_and_propose(
    ledger: &mut Ledger,
    extractor: &dyn Extractor,
    conversation_id: &str,
    contradicts: Option<(&str, &str)>,
) -> Result<Vec<ProposeOutcome>, Box<dyn Error>> {
    let snapshot = ledger.conversation_evidence(conversation_id)?;
    let mut candidates = extractor.extract(&snapshot)?;
    if let Some((target, evidence_id)) = contradicts {
        for candidate in &mut candidates {
            if candidate.evidence_ids.iter().any(|id| id == evidence_id) {
                candidate.relations.push(RelationHint {
                    target_memory_id: target.to_string(),
                    kind: RelationKind::Contradicts,
                });
            }
        }
    }
    let mut outcomes = Vec::new();
    for candidate in candidates {
        outcomes.push(ledger.propose_memory(candidate)?);
    }
    Ok(outcomes)
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut ledger = match std::env::args().nth(1) {
        Some(path) => Ledger::open(path)?,
        None => Ledger::open_in_memory()?,
    };
    let extractor = RuleExtractor;

    // Fresh ids keep repeated runs in different databases independent. Content
    // deduplication is global per database, so use a fresh file database if
    // you pass a path instead of the default in-memory one.
    let run = Uuid::now_v7().simple().to_string();
    let conversation_id = format!("conv-{run}");
    let first_message_id = format!("msg-{run}-1");

    // ------------------------------------------------------------------
    // 1. Persist the user's turn as immutable evidence.
    // ------------------------------------------------------------------
    println!("== 1. ingest_turn");
    let ingested = ledger.ingest_turn(IngestTurnInput {
        conversation_id: conversation_id.clone(),
        turn_id: format!("turn-{run}-1"),
        messages: vec![MessageInput {
            message_id: first_message_id.clone(),
            role: "user".into(),
            content: "remember: I prefer Rust for systems work".into(),
            tool_calls: None,
            tool_results: None,
            created_at: None,
        }],
        started_at: None,
    })?;
    println!(
        "evidence stored: inserted={} existing={} (ingest is idempotent)",
        ingested.inserted_messages, ingested.existing_messages
    );

    // ------------------------------------------------------------------
    // 2. Extract candidates in the host and propose them (always candidate).
    // ------------------------------------------------------------------
    println!("\n== 2. extractor -> propose_memory");
    let outcomes = extract_and_propose(&mut ledger, &extractor, &conversation_id, None)?;
    let memory_id = match outcomes.as_slice() {
        [ProposeOutcome::Created { memory_id }] => memory_id.clone(),
        [ProposeOutcome::Duplicate { existing_memory_id }] => {
            return Err(format!(
                "database already contains this walkthrough content (memory {existing_memory_id}); pass a fresh database path"
            )
            .into())
        }
        other => return Err(format!("unexpected propose outcomes: {other:?}").into()),
    };
    println!("candidate created: {memory_id}");

    let view = recall(&ledger, "Rust", None, None)?;
    assert!(
        view.items.is_empty(),
        "candidates are not recalled by default"
    );
    println!(
        "recall before user confirmation: items={} conflicts={} (candidate stays out of context)",
        view.items.len(),
        view.conflicts.len()
    );

    // ------------------------------------------------------------------
    // 3. User says "yes, remember that" -> activate the candidate.
    // ------------------------------------------------------------------
    println!("\n== 3. submit_feedback(kind=remember) confirms the candidate");
    let confirmed = ledger.submit_feedback(FeedbackInput::Remember {
        content: None,
        candidate_id: Some(memory_id.clone()),
        scope: None,
        valid_from: None,
        valid_to: None,
        evidence_ids: Vec::new(),
    })?;
    println!(
        "status={} version={}",
        confirmed.status.as_str(),
        confirmed.version
    );

    let view = recall(&ledger, "Rust", None, None)?;
    println!(
        "recall after confirmation: {} item(s), evidence={:?}",
        view.items.len(),
        view.items[0].evidence_ids
    );
    println!("  content: {}", view.items[0].content);

    // ------------------------------------------------------------------
    // 4. Later turn contradicts the active memory. The ledger keeps the
    //    active memory untouched and surfaces the pair in recall.conflicts
    //    until the user resolves it.
    // ------------------------------------------------------------------
    println!("\n== 4. contradicting candidate -> conflict, then explicit correction");
    let second_message_id = format!("msg-{run}-2");
    ledger.ingest_turn(IngestTurnInput {
        conversation_id: conversation_id.clone(),
        turn_id: format!("turn-{run}-2"),
        messages: vec![MessageInput {
            message_id: second_message_id.clone(),
            role: "user".into(),
            content: "update: I prefer Go for systems work".into(),
            tool_calls: None,
            tool_results: None,
            created_at: None,
        }],
        started_at: None,
    })?;
    let outcomes = extract_and_propose(
        &mut ledger,
        &extractor,
        &conversation_id,
        Some((&memory_id, &second_message_id)),
    )?;
    let conflicting_candidate_id = outcomes
        .iter()
        .find_map(|outcome| match outcome {
            ProposeOutcome::Created { memory_id } => Some(memory_id.clone()),
            _ => None,
        })
        .ok_or("expected a new contradicting candidate")?;
    println!("new candidate: {conflicting_candidate_id}");

    let view = recall(&ledger, "systems", None, None)?;
    println!(
        "recall during conflict: items={} conflicts={}",
        view.items.len(),
        view.conflicts.len()
    );
    let conflict = &view.conflicts[0];
    println!(
        "  active \"{}\" vs candidate \"{}\" (status={})",
        conflict.content,
        conflict.opposing_content.as_deref().unwrap_or("?"),
        conflict
            .opposing_status
            .map(MemoryStatus::as_str)
            .unwrap_or("?")
    );

    // User says "no, it's Go now" -> correct the active memory from the
    // candidate. A new version is written, the old version is superseded and
    // the candidate is archived to close the conflict.
    let corrected = ledger.submit_feedback(FeedbackInput::Correct {
        target_memory_id: memory_id.clone(),
        content: None,
        from_candidate_id: Some(conflicting_candidate_id.clone()),
        scope: None,
        valid_from: None,
        valid_to: None,
    })?;
    println!(
        "after correct: status={} version={} archived_candidate={:?}",
        corrected.status.as_str(),
        corrected.version,
        corrected.archived_candidate_id
    );
    let versions = ledger.versions(&memory_id)?;
    for version in &versions {
        println!(
            "  v{} superseded={} content={}",
            version.version, version.superseded, version.content
        );
    }
    let view = recall(&ledger, "Go", None, None)?;
    println!(
        "recall after correction: items={} conflicts={} first=\"{}\"",
        view.items.len(),
        view.conflicts.len(),
        view.items.first().map(|i| i.content.as_str()).unwrap_or("")
    );

    // ------------------------------------------------------------------
    // 5. The remaining explicit feedback kinds.
    // ------------------------------------------------------------------
    println!("\n== 5. feedback kinds: remember / expire / once / forget");

    // remember with content creates an active user-authored memory directly.
    let concise = ledger.submit_feedback(FeedbackInput::Remember {
        content: Some("I prefer concise answers".into()),
        candidate_id: None,
        scope: None,
        valid_from: None,
        valid_to: None,
        evidence_ids: vec![first_message_id.clone()],
    })?;
    println!(
        "remember(content): {} {}",
        concise.memory_id,
        concise.status.as_str()
    );

    // expire: "I don't do that any more" keeps content but ends validity now.
    let expired = ledger.submit_feedback(FeedbackInput::Expire {
        target_memory_id: concise.memory_id.clone(),
    })?;
    println!("expire: status={}", expired.status.as_str());
    let later = Utc::now() + Duration::seconds(1);
    let view = recall(&ledger, "concise", None, Some(later))?;
    println!(
        "recall after expiry (as_of +1s): items={}",
        view.items.len()
    );

    // once without target: active only inside the current conversation scope.
    let once = ledger.submit_feedback(FeedbackInput::Once {
        target_memory_id: None,
        content: Some("This session is about release planning".into()),
        conversation_id: Some(conversation_id.clone()),
        evidence_ids: vec![first_message_id.clone()],
    })?;
    let without_ctx = recall(&ledger, "release", None, None)?;
    let with_ctx = recall(
        &ledger,
        "release",
        Some(RecallContext {
            conversation_id: Some(conversation_id.clone()),
            ..Default::default()
        }),
        None,
    )?;
    println!(
        "once: status={} recall_without_ctx={} recall_with_ctx={}",
        once.status.as_str(),
        without_ctx.items.len(),
        with_ctx.items.len()
    );

    // forget: soft forget keeps content, hides it from recall, can be restored.
    let forgotten = ledger.submit_feedback(FeedbackInput::Forget {
        target_memory_id: concise.memory_id.clone(),
    })?;
    println!("forget: status={}", forgotten.status.as_str());
    let restored = ledger.restore(&concise.memory_id)?;
    println!("restore: status={}", restored.status.as_str());

    // ------------------------------------------------------------------
    // 6. Host-only operations: archive, listing, audit and privacy purge.
    // ------------------------------------------------------------------
    println!("\n== 6. host-only operations");
    let archived = ledger.archive(&once.memory_id, Some("cleanup"))?;
    println!("archive: status={}", archived.status.as_str());

    let all = ledger.list_memories(Default::default())?;
    println!("list_memories: {} total in this database", all.len());
    let archived_list = ledger.list_memories(memory_ledger::ListMemoriesQuery {
        status: Some(MemoryStatus::Archived),
        ..Default::default()
    })?;
    println!("archived memories: {}", archived_list.len());

    let events = ledger.list_events(Some(&memory_id))?;
    println!(
        "audit trail for {memory_id}: {} event(s), actions={:?}",
        events.len(),
        events.iter().map(|e| e.action.as_str()).collect::<Vec<_>>()
    );

    // purge is host-only (never an MCP tool): it erases memory content,
    // versions, relations and indexes but leaves the conversation evidence
    // untouched and returns the source ids that remain.
    let remaining_sources = ledger.purge(&concise.memory_id, Some("user privacy request"))?;
    println!(
        "purge: remaining source ids in conversation layer = {:?}",
        remaining_sources
    );

    println!("\nembedded host walkthrough complete.");
    Ok(())
}
