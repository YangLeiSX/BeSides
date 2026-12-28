use std::collections::HashSet;

use chrono::{DateTime, Duration, TimeZone, Utc};
use memory_ledger::*;
use tempfile::TempDir;

fn start_time() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap()
}

fn msg(id: &str, role: &str, content: &str) -> MessageInput {
    MessageInput {
        message_id: id.to_string(),
        role: role.to_string(),
        content: content.to_string(),
        tool_calls: None,
        tool_results: None,
        created_at: None,
    }
}

struct Env {
    ledger: Ledger,
    clock: FixedClock,
}

impl Env {
    fn new() -> Self {
        let clock = FixedClock::new(start_time());
        let ledger = Ledger::open_in_memory_with_clock(Box::new(clock.clone())).unwrap();
        Env { ledger, clock }
    }

    fn ingest(&mut self, conversation_id: &str, turn_id: &str, messages: &[(&str, &str, &str)]) {
        let messages = messages
            .iter()
            .map(|(id, role, content)| msg(id, role, content))
            .collect();
        self.ledger
            .ingest_turn(IngestTurnInput {
                conversation_id: conversation_id.to_string(),
                turn_id: turn_id.to_string(),
                messages,
                started_at: None,
            })
            .unwrap();
    }

    fn remember(
        &mut self,
        content: &str,
        scope: Option<Scope>,
        evidence_ids: Vec<&str>,
    ) -> FeedbackResult {
        self.ledger
            .submit_feedback(FeedbackInput::Remember {
                content: Some(content.to_string()),
                candidate_id: None,
                scope,
                valid_from: None,
                valid_to: None,
                evidence_ids: evidence_ids.into_iter().map(str::to_string).collect(),
            })
            .unwrap()
    }

    fn propose(
        &mut self,
        content: &str,
        evidence_ids: Vec<&str>,
        relations: Vec<RelationHint>,
    ) -> ProposeOutcome {
        self.ledger
            .propose_memory(CandidateInput {
                content: content.to_string(),
                scope: None,
                valid_from: None,
                valid_to: None,
                confidence: None,
                evidence_ids: evidence_ids.into_iter().map(str::to_string).collect(),
                relations,

                kind: Default::default(),
                thread_state: None,
                open_question: None,
                topic: None,
            })
            .unwrap()
    }

    fn recall(&self, query: &str, context: Option<RecallContext>) -> ContextView {
        self.ledger
            .recall(RecallQuery {
                query: query.to_string(),
                context,
                as_of: None,
                limit: None,

                include_core: None,
            })
            .unwrap()
    }
}

fn created_id(outcome: ProposeOutcome) -> String {
    match outcome {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("expected Created, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Invariant 1: raw conversation evidence is append-only and immutable.
// ---------------------------------------------------------------------------

#[test]
fn ingest_turn_is_idempotent_and_immutable() {
    let mut env = Env::new();
    let first = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c1".into(),
            turn_id: "t1".into(),
            messages: vec![msg("m1", "user", "hello"), msg("m2", "assistant", "hi")],
            started_at: None,
        })
        .unwrap();
    assert_eq!(first.inserted_messages, 2);
    assert_eq!(first.existing_messages, 0);

    let again = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c1".into(),
            turn_id: "t1".into(),
            messages: vec![msg("m1", "user", "hello"), msg("m2", "assistant", "hi")],
            started_at: None,
        })
        .unwrap();
    assert_eq!(again.inserted_messages, 0);
    assert_eq!(again.existing_messages, 2);

    // Same message id with different content is rejected.
    let err = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c1".into(),
            turn_id: "t1".into(),
            messages: vec![msg("m1", "user", "changed")],
            started_at: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");

    // Same message id moved to another conversation is rejected.
    let err = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c2".into(),
            turn_id: "t1".into(),
            messages: vec![msg("m1", "user", "hello")],
            started_at: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");

    // Tool payloads are part of the evidence snapshot.
    let mut with_tool = msg("m3", "assistant", "");
    with_tool.tool_calls = Some(serde_json::json!([{"name": "search", "args": {"q": "x"}}]));
    let r = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c1".into(),
            turn_id: "t1".into(),
            messages: vec![with_tool],
            started_at: None,
        })
        .unwrap();
    assert_eq!(r.inserted_messages, 1);
}

// ---------------------------------------------------------------------------
// Invariants 2 & 6: candidates need explicit confirmation; active memories
// carry evidence and can be recalled; Chinese substring recall works both via
// FTS5 trigram and the short-query fallback.
// ---------------------------------------------------------------------------

#[test]
fn candidate_is_not_recalled_until_user_activates_it() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我最近喜欢用 Rust 写工具")]);

    let memory_id = created_id(env.propose("用户喜欢用 Rust 写工具", vec!["m1"], vec![]));

    // Extracted candidate never enters default recall.
    let view = env.recall("Rust", None);
    assert!(view.items.is_empty());
    let view = env.recall("", None);
    assert!(view.items.is_empty());

    let activated = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(memory_id.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(activated.memory_id, memory_id);
    assert_eq!(activated.status, MemoryStatus::Active);
    assert_eq!(activated.version, 1);

    let view = env.recall("Rust", None);
    assert_eq!(view.items.len(), 1);
    let item = &view.items[0];
    assert_eq!(item.memory_id, memory_id);
    assert_eq!(item.content, "用户喜欢用 Rust 写工具");
    assert!(item.user_explicit);
    assert_eq!(item.confidence, 1.0);
    assert_eq!(item.evidence_ids, vec!["m1".to_string()]);
    assert_eq!(item.version, 1);
    assert_eq!(view.evidence.len(), 1);
    assert_eq!(view.evidence[0].message_id, "m1");
    assert_eq!(view.evidence[0].content, "我最近喜欢用 Rust 写工具");
    assert_eq!(view.evidence[0].conversation_id, "c1");
    assert_eq!(view.evidence[0].turn_id, "t1");

    // Two-character query goes through the LIKE fallback (trigram needs >= 3).
    assert_eq!(env.recall("喜欢", None).items.len(), 1);

    // Actor is fixed by tool semantics, never self-reported.
    let events = env.ledger.list_events(Some(&memory_id)).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].action, EventAction::Propose);
    assert_eq!(events[0].actor, Actor::Extracted);
    assert_eq!(events[1].action, EventAction::Activate);
    assert_eq!(events[1].actor, Actor::User);
}

// ---------------------------------------------------------------------------
// Supports -> reinforce; duplicate detection.
// ---------------------------------------------------------------------------

#[test]
fn supports_reinforces_and_duplicate_is_rejected() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我偏好深色主题"),
            ("m2", "user", "深色主题看着舒服"),
            ("m3", "user", "另外工具都用键盘"),
        ],
    );

    let candidate = created_id(env.propose("用户偏好深色主题", vec!["m1"], vec![]));
    let duplicate = env.propose("  用户偏好深色主题  ", vec!["m2"], vec![]);
    match duplicate {
        ProposeOutcome::Duplicate { existing_memory_id } => {
            assert_eq!(existing_memory_id, candidate)
        }
        other => panic!("expected duplicate, got {other:?}"),
    }

    let reinforced = env.propose(
        "用户偏好深色主题界面",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: candidate.clone(),
            kind: RelationKind::Supports,
        }],
    );
    match reinforced {
        ProposeOutcome::Reinforced { memory_ids } => {
            assert_eq!(memory_ids, vec![candidate.clone()])
        }
        other => panic!("expected reinforced, got {other:?}"),
    }

    let events = env.ledger.list_events(Some(&candidate)).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].action, EventAction::Reinforce);
    assert_eq!(events[1].actor, Actor::Extracted);
    assert_eq!(events[1].source_ids, vec!["m2".to_string()]);

    // Reinforce on a candidate actually raises confidence by 0.05 (0.5 -> 0.55).
    let detail = env.ledger.memory_detail(&candidate).unwrap();
    assert!(
        (detail.memory.confidence - 0.55).abs() < 1e-9,
        "expected confidence 0.55, got {}",
        detail.memory.confidence
    );

    let activated = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(activated.status, MemoryStatus::Active);

    let view = env.recall("深色", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(
        view.items[0].evidence_ids,
        vec!["m1".to_string(), "m2".to_string()]
    );
    assert_eq!(view.evidence.len(), 2);

    // Supporting an active memory adds evidence without changing state.
    env.propose(
        "深色主题确实更舒服",
        vec!["m3"],
        vec![RelationHint {
            target_memory_id: candidate.clone(),
            kind: RelationKind::Supports,
        }],
    );
    let view = env.recall("深色", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(
        view.items[0].evidence_ids,
        vec!["m1".to_string(), "m2".to_string(), "m3".to_string()]
    );

    // supports cannot be mixed with other relation kinds.
    let err = env
        .ledger
        .propose_memory(CandidateInput {
            content: "混合关系".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec!["m1".into()],
            relations: vec![
                RelationHint {
                    target_memory_id: candidate.clone(),
                    kind: RelationKind::Supports,
                },
                RelationHint {
                    target_memory_id: candidate.clone(),
                    kind: RelationKind::Contradicts,
                },
            ],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
}

// ---------------------------------------------------------------------------
// Invariants 3 & 4: extracted contradictions never override explicit user
// memories; correction creates a new version and closes the conflict.
// ---------------------------------------------------------------------------

#[test]
fn extracted_conflict_only_creates_candidate_and_user_correction_revises() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[("m1", "user", "我倾向于把大型项目拆成多个独立模块")],
    );
    let old = env
        .remember("用户倾向于把大型项目拆成多个独立模块", None, vec!["m1"])
        .memory_id;

    env.ingest(
        "c1",
        "t2",
        &[("m2", "user", "这个项目先保持单体，不急着拆分")],
    );
    let candidate = created_id(env.propose(
        "用户当前项目先保持单体，不急于拆分",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: old.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));

    // Old user memory stays active; conflict is surfaced in conflicts only.
    let view = env.recall("项目", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, old);
    assert_eq!(view.items[0].version, 1);
    assert_eq!(view.conflicts.len(), 1);
    let conflict = &view.conflicts[0];
    assert_eq!(conflict.memory_id, old);
    assert_eq!(conflict.status, MemoryStatus::Active);
    assert_eq!(
        conflict.opposing_memory_id.as_deref(),
        Some(candidate.as_str())
    );
    assert_eq!(conflict.opposing_status, Some(MemoryStatus::Candidate));
    assert_eq!(conflict.evidence_ids, vec!["m1".to_string()]);
    assert_eq!(conflict.opposing_evidence_ids, vec!["m2".to_string()]);

    // Activating a conflicting candidate directly is refused.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");

    // User confirms the candidate via explicit correction.
    let corrected = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: old.clone(),
            content: None,
            from_candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();
    assert_eq!(corrected.memory_id, old);
    assert_eq!(corrected.status, MemoryStatus::Active);
    assert_eq!(corrected.version, 2);
    assert_eq!(
        corrected.archived_candidate_id.as_deref(),
        Some(candidate.as_str())
    );

    let view = env.recall("项目", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, old);
    assert_eq!(view.items[0].version, 2);
    assert_eq!(view.items[0].content, "用户当前项目先保持单体，不急于拆分");
    assert_eq!(
        view.items[0].evidence_ids,
        vec!["m1".to_string(), "m2".to_string()]
    );
    assert!(view.conflicts.is_empty());

    let versions = env.ledger.versions(&old).unwrap();
    assert_eq!(versions.len(), 2);
    assert_eq!(versions[0].version, 1);
    assert!(versions[0].superseded);
    assert_eq!(versions[0].content, "用户倾向于把大型项目拆成多个独立模块");
    assert_eq!(versions[1].version, 2);
    assert!(!versions[1].superseded);
    assert_eq!(versions[1].content, "用户当前项目先保持单体，不急于拆分");

    let old_events = env.ledger.list_events(Some(&old)).unwrap();
    let actions: Vec<EventAction> = old_events.iter().map(|e| e.action).collect();
    assert_eq!(
        actions,
        vec![
            EventAction::Propose,
            EventAction::Activate,
            EventAction::Revise
        ]
    );
    assert_eq!(old_events[2].source_ids, vec!["m2".to_string()]);

    let candidate_events = env.ledger.list_events(Some(&candidate)).unwrap();
    assert_eq!(
        candidate_events.last().unwrap().action,
        EventAction::Archive
    );
    assert_eq!(
        candidate_events.last().unwrap().reason.as_deref(),
        Some("resolved_conflict")
    );
}

// ---------------------------------------------------------------------------
// Invariants 5 & 7: lifecycle status is separate from real-world validity;
// scope filtering and as_of recall.
// ---------------------------------------------------------------------------

#[test]
fn expire_keeps_status_but_limits_validity_and_scopes_filter_recall() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我目前使用 Vim")]);
    let vim = env.remember("用户当前使用 Vim", None, vec!["m1"]).memory_id;

    assert_eq!(env.recall("Vim", None).items.len(), 1);

    env.clock.advance(Duration::days(10));
    let expired_at = env.clock.now();
    let result = env
        .ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: vim.clone(),
        })
        .unwrap();
    assert_eq!(result.status, MemoryStatus::Active);
    assert_eq!(result.version, 1);

    // Not recalled at "now" because valid_to is in the past relative to now.
    assert!(env.recall("Vim", None).items.is_empty());
    assert!(env.recall("Vim", None).conflicts.is_empty());

    // Still recallable for a historical as_of inside its validity window.
    let historical = env
        .ledger
        .recall(RecallQuery {
            query: "Vim".into(),
            context: None,
            as_of: Some(start_time() + Duration::days(5)),
            limit: None,

            include_core: None,
        })
        .unwrap();
    assert_eq!(historical.items.len(), 1);

    // valid_to is exclusive.
    let at_end = env
        .ledger
        .recall(RecallQuery {
            query: "Vim".into(),
            context: None,
            as_of: Some(expired_at),
            limit: None,

            include_core: None,
        })
        .unwrap();
    assert!(at_end.items.is_empty());

    // Project scope.
    let _project_memory = env.remember(
        "项目 A 使用 SQLite 存储",
        Some(Scope::Project("proj-a".into())),
        vec![],
    );
    assert!(env.recall("SQLite", None).items.is_empty());
    let view = env.recall(
        "SQLite",
        Some(RecallContext {
            project_id: Some("proj-a".into()),
            ..Default::default()
        }),
    );
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].scope, Scope::Project("proj-a".into()));

    // Topic scope.
    let _topic_memory = env.remember(
        "主题记忆：所有权与借用",
        Some(Scope::Topic("rust".into())),
        vec![],
    );
    let view = env.recall(
        "所有权",
        Some(RecallContext {
            topics: vec!["rust".into()],
            ..Default::default()
        }),
    );
    assert_eq!(view.items.len(), 1);
    let view = env.recall(
        "所有权",
        Some(RecallContext {
            topics: vec!["other".into()],
            ..Default::default()
        }),
    );
    assert!(view.items.is_empty());

    // "once" without target is active only inside the given conversation.
    let once = env
        .ledger
        .submit_feedback(FeedbackInput::Once {
            target_memory_id: None,
            content: Some("本次对话用表格回答".into()),
            conversation_id: Some("conv-1".into()),
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(once.status, MemoryStatus::Active);
    let inside = env.recall(
        "表格",
        Some(RecallContext {
            conversation_id: Some("conv-1".into()),
            ..Default::default()
        }),
    );
    assert_eq!(inside.items.len(), 1);
    assert_eq!(inside.items[0].scope, Scope::Conversation("conv-1".into()));
    assert!(env.recall("表格", None).items.is_empty());
    let other_conv = env.recall(
        "表格",
        Some(RecallContext {
            conversation_id: Some("conv-2".into()),
            ..Default::default()
        }),
    );
    assert!(other_conv.items.is_empty());
}

// ---------------------------------------------------------------------------
// Invariant 5: archive != delete, forget != purge.
// ---------------------------------------------------------------------------

#[test]
fn archive_restore_forget_and_purge_semantics() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "记忆一的内容"),
            ("m2", "user", "记忆二的内容"),
        ],
    );
    let a = env.remember("记忆一的内容", None, vec!["m1"]).memory_id;
    let b = env.remember("记忆二的内容", None, vec!["m2"]).memory_id;

    // Archive is soft and idempotent.
    let archived = env.ledger.archive(&a, Some("暂时不用")).unwrap();
    assert_eq!(archived.status, MemoryStatus::Archived);
    assert_eq!(env.ledger.list_events(Some(&a)).unwrap().len(), 3);
    env.ledger.archive(&a, None).unwrap();
    assert_eq!(env.ledger.list_events(Some(&a)).unwrap().len(), 3);
    let view = env.recall("", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, b);

    let restored = env.ledger.restore(&a).unwrap();
    assert_eq!(restored.status, MemoryStatus::Active);
    assert_eq!(env.recall("", None).items.len(), 2);

    // Forget is a user-requested soft state that can be restored explicitly.
    let forgotten = env
        .ledger
        .submit_feedback(FeedbackInput::Forget {
            target_memory_id: a.clone(),
        })
        .unwrap();
    assert_eq!(forgotten.status, MemoryStatus::Forgotten);
    let view = env.recall("记忆一", None);
    assert!(view.items.is_empty());
    assert!(view.conflicts.is_empty());
    assert!(matches!(
        env.ledger.archive(&a, None).unwrap_err(),
        LedgerError::InvalidTransition(_)
    ));
    let forgotten_again = env
        .ledger
        .submit_feedback(FeedbackInput::Forget {
            target_memory_id: a.clone(),
        })
        .unwrap();
    assert_eq!(forgotten_again.status, MemoryStatus::Forgotten);
    let restored = env.ledger.restore(&a).unwrap();
    assert_eq!(restored.status, MemoryStatus::Active);

    // "once" with a target archives that memory with reason not_long_term.
    let once = env
        .ledger
        .submit_feedback(FeedbackInput::Once {
            target_memory_id: Some(a.clone()),
            content: None,
            conversation_id: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(once.action, "once");
    assert_eq!(once.status, MemoryStatus::Archived);
    env.ledger.restore(&a).unwrap();

    // Purge is a privacy operation: content, versions, relations and prior
    // event payloads disappear; a contentless tombstone remains; evidence
    // messages stay in the conversation layer.
    let remaining_sources = env.ledger.purge(&a, Some("privacy request")).unwrap();
    assert_eq!(remaining_sources, vec!["m1".to_string()]);
    let events_a = env.ledger.list_events(Some(&a)).unwrap();
    assert_eq!(events_a.len(), 1);
    assert_eq!(events_a[0].action, EventAction::Purge);
    assert!(events_a[0].payload.is_null());
    assert_eq!(events_a[0].reason.as_deref(), Some("privacy request"));
    assert!(!serde_json::to_string(&events_a[0])
        .unwrap()
        .contains("记忆一"));
    assert!(matches!(
        env.ledger.purge(&a, None).unwrap_err(),
        LedgerError::NotFound(_)
    ));

    let view = env.recall("记忆一", None);
    assert!(view.items.is_empty());
    assert!(view.evidence.is_empty());
    assert_eq!(env.recall("", None).items.len(), 1);

    // Conversation-layer source snapshot still exists after memory purge.
    let outcome = env.propose("引用旧证据的新候选", vec!["m1"], vec![]);
    assert!(matches!(outcome, ProposeOutcome::Created { .. }));

    // Inspection of a purged memory reports not_found.
    let err = env.ledger.memory_detail(&a).unwrap_err();
    assert!(matches!(err, LedgerError::NotFound(_)), "got {err:?}");
}

#[test]
fn forgotten_memory_blocks_reextraction_until_user_remembers_again() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我住在柏林")]);
    let original = env.remember("I live in Berlin", None, vec!["m1"]).memory_id;
    env.ledger
        .submit_feedback(FeedbackInput::Forget {
            target_memory_id: original.clone(),
        })
        .unwrap();

    // Extracted proposals matching a forgotten memory (after normalization)
    // are suppressed instead of creating a fresh candidate.
    let outcome = env.propose("  i LIVE in   berlin ", vec!["m1"], vec![]);
    match outcome {
        ProposeOutcome::Forgotten { memory_id } => assert_eq!(memory_id, original),
        other => panic!("expected Forgotten, got {other:?}"),
    }
    let candidates = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Candidate),
            ..Default::default()
        })
        .unwrap();
    assert!(candidates.is_empty());
    assert!(env.recall("Berlin", None).items.is_empty());

    // An explicit user "remember" is still allowed to bring the fact back.
    let re_remembered = env.remember("I live in Berlin", None, vec!["m1"]);
    assert_ne!(re_remembered.memory_id, original);
    let view = env.recall("Berlin", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, re_remembered.memory_id);

    // Once an active copy exists, duplicate detection wins over the barrier.
    let outcome = env.propose("I live in Berlin", vec!["m1"], vec![]);
    match outcome {
        ProposeOutcome::Duplicate { existing_memory_id } => {
            assert_eq!(existing_memory_id, re_remembered.memory_id)
        }
        other => panic!("expected Duplicate, got {other:?}"),
    }

    // Restoring the old forgotten copy would duplicate the active one.
    let err = env.ledger.restore(&original).unwrap_err();
    assert!(
        matches!(err, LedgerError::Duplicate(ref id) if *id == re_remembered.memory_id),
        "got {err:?}"
    );
    assert_eq!(
        env.ledger.memory_detail(&original).unwrap().memory.status,
        MemoryStatus::Forgotten
    );
}

#[test]
fn forgotten_barrier_covers_superseded_versions_and_rejects_relation_targets() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我住在柏林")]);
    let memory = env.remember("I live in Berlin", None, vec!["m1"]).memory_id;
    env.ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: memory.clone(),
            content: Some("I live in Munich".into()),
            from_candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();
    env.ledger
        .submit_feedback(FeedbackInput::Forget {
            target_memory_id: memory.clone(),
        })
        .unwrap();

    // Both the current and the superseded version are blocked for extraction.
    for content in ["I live in Munich", "I live in Berlin"] {
        match env.propose(content, vec!["m1"], vec![]) {
            ProposeOutcome::Forgotten { memory_id } => assert_eq!(memory_id, memory),
            other => panic!("expected Forgotten for {content:?}, got {other:?}"),
        }
    }

    // Relation hints cannot attach a candidate to a forgotten memory.
    let err = env
        .ledger
        .propose_memory(CandidateInput {
            content: "用户住在巴黎".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec!["m1".into()],
            relations: vec![RelationHint {
                target_memory_id: memory.clone(),
                kind: RelationKind::Contradicts,
            }],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap_err();
    assert!(
        matches!(err, LedgerError::InvalidTransition(_)),
        "got {err:?}"
    );
}

#[test]
fn purge_conversation_removes_messages_and_evidence_links_but_keeps_memories() {
    let mut env = Env::new();
    env.ingest(
        "c-purge",
        "t1",
        &[
            ("m1", "user", "private conversation detail"),
            ("m2", "assistant", "tool output text"),
        ],
    );
    env.ingest("c-keep", "t2", &[("m3", "user", "other conversation")]);
    let memory = env
        .remember("用户偏好深色主题", None, vec!["m1", "m3"])
        .memory_id;

    let view = env.recall("深色主题", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].evidence_ids, vec!["m1", "m3"]);

    assert_eq!(env.ledger.purge_conversation("c-purge").unwrap(), 2);
    assert!(matches!(
        env.ledger.conversation_evidence("c-purge").unwrap_err(),
        LedgerError::NotFound(_)
    ));
    // The kept conversation's message is untouched.
    let snapshot = env.ledger.conversation_evidence("c-keep").unwrap();
    assert_eq!(snapshot.messages.len(), 1);

    // Memory survives, but references to the purged message disappear.
    let view = env.recall("深色主题", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].evidence_ids, vec!["m3"]);
    assert!(view
        .evidence
        .iter()
        .all(|e| e.content != "private conversation detail"));
    let detail = env.ledger.memory_detail(&memory).unwrap();
    assert_eq!(detail.evidence.len(), 1);
    assert_eq!(detail.evidence[0].message_id, "m3");

    // Purge is idempotent and validates input.
    assert_eq!(env.ledger.purge_conversation("c-purge").unwrap(), 0);
    assert!(matches!(
        env.ledger.purge_conversation(" ").unwrap_err(),
        LedgerError::InvalidInput(_)
    ));
}

// ---------------------------------------------------------------------------
// Invariant 8: ledger replay rebuilds the identical projection, including
// after reopen from disk.
// ---------------------------------------------------------------------------

#[test]
fn rebuild_projection_replays_identically() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("ledger.db");
    let clock = FixedClock::new(start_time());

    let before;
    let versions_before;
    let events_len;
    let a_id;
    let mut ledger = Ledger::open_with_clock(&path, Box::new(clock.clone())).unwrap();
    {
        ledger
            .ingest_turn(IngestTurnInput {
                conversation_id: "c1".into(),
                turn_id: "t1".into(),
                messages: vec![
                    msg("m1", "user", "我倾向于把大型项目拆成多个独立模块"),
                    msg("m2", "user", "这个项目先保持单体"),
                    msg("m3", "user", "我平时用 Neovim"),
                ],
                started_at: None,
            })
            .unwrap();
        let a = ledger
            .submit_feedback(FeedbackInput::Remember {
                content: Some("用户倾向于把大型项目拆成多个独立模块".into()),
                candidate_id: None,
                scope: None,
                valid_from: None,
                valid_to: None,
                evidence_ids: vec!["m1".into()],
            })
            .unwrap()
            .memory_id;
        a_id = a.clone();
        let candidate = created_id(
            ledger
                .propose_memory(CandidateInput {
                    content: "用户当前项目先保持单体".into(),
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    confidence: Some(0.7),
                    evidence_ids: vec!["m2".into()],
                    relations: vec![RelationHint {
                        target_memory_id: a.clone(),
                        kind: RelationKind::Contradicts,
                    }],

                    kind: Default::default(),
                    thread_state: None,
                    open_question: None,
                    topic: None,
                })
                .unwrap(),
        );
        let _support = ledger
            .propose_memory(CandidateInput {
                content: "补充：单体更适合当前项目".into(),
                scope: None,
                valid_from: None,
                valid_to: None,
                confidence: Some(0.6),
                evidence_ids: vec!["m3".into()],
                relations: vec![RelationHint {
                    target_memory_id: candidate.clone(),
                    kind: RelationKind::Supports,
                }],

                kind: Default::default(),
                thread_state: None,
                open_question: None,
                topic: None,
            })
            .unwrap();
        ledger
            .submit_feedback(FeedbackInput::Correct {
                target_memory_id: a.clone(),
                content: None,
                from_candidate_id: Some(candidate.clone()),
                scope: None,
                valid_from: None,
                valid_to: None,
            })
            .unwrap();
        let b = ledger
            .submit_feedback(FeedbackInput::Remember {
                content: Some("用户使用 Neovim 编辑器".into()),
                candidate_id: None,
                scope: Some(Scope::Project("proj-a".into())),
                valid_from: None,
                valid_to: None,
                evidence_ids: vec!["m3".into()],
            })
            .unwrap()
            .memory_id;
        ledger.archive(&b, Some("temporary")).unwrap();
        ledger.restore(&b).unwrap();
        ledger
            .submit_feedback(FeedbackInput::Forget {
                target_memory_id: b.clone(),
            })
            .unwrap();
        ledger.restore(&b).unwrap();
        let _c = created_id(
            ledger
                .propose_memory(CandidateInput {
                    content: "候选：用户喜欢简洁界面".into(),
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    confidence: None,
                    evidence_ids: vec!["m3".into()],
                    relations: vec![],

                    kind: Default::default(),
                    thread_state: None,
                    open_question: None,
                    topic: None,
                })
                .unwrap(),
        );

        let q = |query: &str, context: Option<RecallContext>| RecallQuery {
            query: query.to_string(),
            context,
            as_of: None,
            limit: None,

            include_core: None,
        };
        before = serde_json::json!({
            "all": ledger.recall(q("", None)).unwrap(),
            "project": ledger.recall(q("项目", Some(RecallContext { project_id: Some("proj-a".into()), ..Default::default() }))).unwrap(),
            "candidate_query": ledger.recall(q("Neovim", None)).unwrap(),
        });
        versions_before = ledger.versions(&a_id).unwrap();
        events_len = ledger.list_events(None).unwrap().len();

        let rebuilt = ledger.rebuild_projection().unwrap();
        assert_eq!(rebuilt, events_len);
        let after = serde_json::json!({
            "all": ledger.recall(q("", None)).unwrap(),
            "project": ledger.recall(q("项目", Some(RecallContext { project_id: Some("proj-a".into()), ..Default::default() }))).unwrap(),
            "candidate_query": ledger.recall(q("Neovim", None)).unwrap(),
        });
        assert_eq!(before, after);
        assert_eq!(versions_before, ledger.versions(&a_id).unwrap());
    }

    drop(ledger);

    // Reopen from disk: persisted projection matches replay.
    let mut reopened = Ledger::open_with_clock(&path, Box::new(clock)).unwrap();
    let q = |query: &str, context: Option<RecallContext>| RecallQuery {
        query: query.to_string(),
        context,
        as_of: None,
        limit: None,

        include_core: None,
    };
    let reopened_before = serde_json::json!({
        "all": reopened.recall(q("", None)).unwrap(),
        "project": reopened.recall(q("项目", Some(RecallContext { project_id: Some("proj-a".into()), ..Default::default() }))).unwrap(),
        "candidate_query": reopened.recall(q("Neovim", None)).unwrap(),
    });
    assert_eq!(before, reopened_before);
    reopened.rebuild_projection().unwrap();
    let reopened_after = serde_json::json!({
        "all": reopened.recall(q("", None)).unwrap(),
        "project": reopened.recall(q("项目", Some(RecallContext { project_id: Some("proj-a".into()), ..Default::default() }))).unwrap(),
        "candidate_query": reopened.recall(q("Neovim", None)).unwrap(),
    });
    assert_eq!(before, reopened_after);
    assert_eq!(versions_before, reopened.versions(&a_id).unwrap());
}

// ---------------------------------------------------------------------------
// Validation / error paths.
// ---------------------------------------------------------------------------

#[test]
fn validation_and_error_paths() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "hello")]);

    // propose requires evidence that exists.
    let err = env
        .ledger
        .propose_memory(CandidateInput {
            content: "x".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec![],
            relations: vec![],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    let err = env
        .propose_memory_raw("引用不存在的消息", vec!["missing"])
        .unwrap_err();
    assert!(matches!(err, LedgerError::NotFound(_)), "got {err:?}");

    // remember with neither content nor candidate_id.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // Empty scope keys are rejected.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("项目范围记忆".into()),
            candidate_id: None,
            scope: Some(Scope::Project("  ".into())),
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // Duplicate explicit remember is rejected.
    let first = env.remember("用户喜欢猫", None, vec!["m1"]);
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("  用户喜欢猫 ".into()),
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap_err();
    match err {
        LedgerError::Duplicate(existing) => assert_eq!(existing, first.memory_id),
        other => panic!("expected duplicate, got {other:?}"),
    }

    // remember on a non-candidate fails.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(first.memory_id.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap_err();
    assert!(
        matches!(err, LedgerError::InvalidTransition(_)),
        "got {err:?}"
    );

    // correct requires exactly one of content / from_candidate_id.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: first.memory_id.clone(),
            content: None,
            from_candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // Unknown memory ids yield not_found.
    assert!(matches!(
        env.ledger.restore("nope").unwrap_err(),
        LedgerError::NotFound(_)
    ));
    assert!(matches!(
        env.ledger
            .submit_feedback(FeedbackInput::Forget {
                target_memory_id: "nope".into()
            })
            .unwrap_err(),
        LedgerError::NotFound(_)
    ));

    // invalid validity window.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("时间窗口非法".into()),
            candidate_id: None,
            scope: None,
            valid_from: Some(start_time() + Duration::days(2)),
            valid_to: Some(start_time() + Duration::days(1)),
            evidence_ids: vec![],
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // schema-aligned validation: non-empty messages, known roles, confidence range.
    let err = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c2".into(),
            turn_id: "t2".into(),
            messages: vec![],
            started_at: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let err = env
        .ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c2".into(),
            turn_id: "t3".into(),
            messages: vec![msg("m9", "bogus", "x")],
            started_at: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let err = env
        .ledger
        .propose_memory(CandidateInput {
            content: "置信度越界".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: Some(1.5),
            evidence_ids: vec!["m1".into()],
            relations: vec![],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let err = env
        .ledger
        .propose_memory(CandidateInput {
            content: "置信度 NaN".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: Some(f64::NAN),
            evidence_ids: vec!["m1".into()],
            relations: vec![],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // recall limit must match its schema (1..=100).
    let err = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: None,
            limit: Some(0),

            include_core: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let err = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: None,
            limit: Some(101),

            include_core: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let ok = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: None,
            limit: Some(1),

            include_core: None,
        })
        .unwrap();
    assert!(ok.items.len() <= 1);
}

// ---------------------------------------------------------------------------
// Review regression tests: restore must not create opposing active memories,
// expire never promotes a candidate, self-correction is rejected, and explicit
// user revision sets confidence consistently with explicit activation.
// ---------------------------------------------------------------------------

#[test]
fn restore_blocks_creating_active_contradiction() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我原来喜欢旧方案")]);
    let old = env.remember("用户喜欢旧方案", None, vec!["m1"]).memory_id;

    env.ingest("c1", "t2", &[("m2", "user", "现在喜欢新方案")]);
    let candidate = created_id(env.propose(
        "用户喜欢新方案",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: old.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));

    env.ledger.archive(&old, Some("temporary")).unwrap();
    let activated = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(activated.status, MemoryStatus::Active);

    // Restoring the archived old memory would leave two opposing active facts.
    let err = env.ledger.restore(&old).unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");
    let view = env.recall("方案", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, candidate);

    // Once the opposing active memory is forgotten, restore succeeds.
    env.ledger.forget(&candidate).unwrap();
    let restored = env.ledger.restore(&old).unwrap();
    assert_eq!(restored.status, MemoryStatus::Active);
    let view = env.recall("方案", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, old);
}

#[test]
fn expire_rejects_candidate_and_correct_rejects_self_candidate() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我喜欢咖啡")]);
    let candidate = created_id(env.propose("用户喜欢咖啡", vec!["m1"], vec![]));

    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: candidate.clone(),
        })
        .unwrap_err();
    assert!(
        matches!(err, LedgerError::InvalidTransition(_)),
        "got {err:?}"
    );
    assert!(env.recall("咖啡", None).items.is_empty());
    assert_eq!(env.ledger.list_events(Some(&candidate)).unwrap().len(), 1);

    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: candidate.clone(),
            content: None,
            from_candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    let corrected = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: candidate.clone(),
            content: Some("用户每天早上喝咖啡".into()),
            from_candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();
    assert_eq!(corrected.status, MemoryStatus::Active);
    assert_eq!(corrected.version, 2);
    let view = env.recall("咖啡", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].confidence, 1.0);
    assert!(view.items[0].user_explicit);
    let versions = env.ledger.versions(&candidate).unwrap();
    assert_eq!(versions.len(), 2);
    assert!(versions[0].superseded);
}

#[test]
fn correct_rejects_promoting_candidate_that_would_contradict_active_memory() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我原来喜欢旧方案"),
            ("m2", "user", "现在喜欢新方案"),
        ],
    );
    let active_a = env.remember("用户喜欢旧方案 A", None, vec!["m1"]).memory_id;
    let candidate_b = created_id(env.propose(
        "用户喜欢新方案 B",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: active_a.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));

    // Correcting the candidate itself would activate B while A stays active.
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: candidate_b.clone(),
            content: Some("修订后的新方案".into()),
            from_candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");

    // State is unchanged: A is the only active item and the conflict is visible.
    let view = env.recall("方案", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, active_a);
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(
        view.conflicts[0].opposing_memory_id.as_deref(),
        Some(candidate_b.as_str())
    );

    // Adopting a candidate that contradicts an active memory other than the
    // correction target is rejected as well.
    let other = env.remember("用户使用 Vim", None, vec!["m1"]).memory_id;
    let candidate_c = created_id(env.propose(
        "用户喜欢全新方案 C",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: active_a.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));
    let err = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: other,
            content: None,
            from_candidate_id: Some(candidate_c.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");

    // The intended conflict-resolution flow (target is the contradicted active
    // memory) still works.
    let corrected = env
        .ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: active_a.clone(),
            content: None,
            from_candidate_id: Some(candidate_b.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();
    assert_eq!(corrected.memory_id, active_a);
    assert_eq!(corrected.status, MemoryStatus::Active);
    assert_eq!(corrected.version, 2);
    // Candidate B's conflict is closed; candidate C still contradicts A.
    let view = env.recall("方案", None);
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(
        view.conflicts[0].opposing_memory_id.as_deref(),
        Some(candidate_c.as_str())
    );
}

// ---------------------------------------------------------------------------
// Stage 2: host-side Extractor boundary and the core contradict -> uncertain
// path (including precedence and expire-on-uncertain semantics).
// ---------------------------------------------------------------------------

struct CoffeeExtractor;

impl Extractor for CoffeeExtractor {
    fn extract(
        &self,
        conversation: &ConversationSnapshot,
    ) -> Result<Vec<CandidateInput>, ExtractorError> {
        let mut out = Vec::new();
        for msg in &conversation.messages {
            if msg.role == "user" && msg.content.contains("咖啡") {
                out.push(CandidateInput {
                    content: "用户喜欢咖啡".into(),
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    confidence: Some(0.7),
                    evidence_ids: vec![msg.message_id.clone()],
                    relations: vec![],

                    kind: Default::default(),
                    thread_state: None,
                    open_question: None,
                    topic: None,
                });
            }
        }
        Ok(out)
    }
}

#[test]
fn extractor_boundary_reads_conversation_snapshot_and_proposes_candidates() {
    let mut env = Env::new();
    let mut assistant = msg("m2", "assistant", "记下了");
    assistant.tool_calls = Some(serde_json::json!([
        { "name": "note", "args": { "drink": "coffee" } }
    ]));
    env.ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c1".into(),
            turn_id: "t1".into(),
            messages: vec![msg("m1", "user", "我每天早上喝咖啡"), assistant],
            started_at: None,
        })
        .unwrap();

    let snapshot = env.ledger.conversation_evidence("c1").unwrap();
    assert_eq!(snapshot.conversation_id, "c1");
    assert_eq!(snapshot.messages.len(), 2);
    assert_eq!(snapshot.messages[0].message_id, "m1");
    assert_eq!(snapshot.messages[0].role, "user");
    assert_eq!(snapshot.messages[0].content, "我每天早上喝咖啡");
    assert_eq!(snapshot.messages[0].tool_calls, None);
    assert_eq!(snapshot.messages[1].message_id, "m2");
    assert_eq!(
        snapshot.messages[1].tool_calls,
        Some(serde_json::json!([
            { "name": "note", "args": { "drink": "coffee" } }
        ]))
    );

    let candidates = CoffeeExtractor.extract(&snapshot).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].content, "用户喜欢咖啡");
    assert_eq!(candidates[0].evidence_ids, vec!["m1".to_string()]);
    let memory_id = created_id(
        env.ledger
            .propose_memory(candidates.into_iter().next().unwrap())
            .unwrap(),
    );

    // Extracted candidates never enter recall until explicitly confirmed.
    assert!(env.recall("咖啡", None).items.is_empty());
    let activated = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(memory_id.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(activated.status, MemoryStatus::Active);
    let view = env.recall("咖啡", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].confidence, 1.0);
    assert_eq!(view.evidence.len(), 1);
    assert_eq!(view.evidence[0].content, "我每天早上喝咖啡");

    let err = env.ledger.conversation_evidence("missing").unwrap_err();
    assert!(matches!(err, LedgerError::NotFound(_)), "got {err:?}");
}

#[test]
fn contradict_precedence_uncertain_and_expire_on_uncertain() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我喜欢旧方案"),
            ("m2", "user", "我喜欢新方案"),
        ],
    );
    let old = env.remember("用户喜欢旧方案", None, vec!["m1"]).memory_id;
    let candidate = created_id(env.propose("用户喜欢新方案", vec!["m2"], vec![]));

    // Lower-priority contamination is recorded but never downgrades a user memory.
    let result = env
        .ledger
        .contradict(&old, Some(&candidate), Actor::Extracted)
        .unwrap();
    assert_eq!(result.status, MemoryStatus::Active);
    let view = env.recall("方案", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, old);
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(view.conflicts[0].memory_id, old);
    assert_eq!(view.conflicts[0].status, MemoryStatus::Active);
    assert_eq!(
        view.conflicts[0].opposing_memory_id.as_deref(),
        Some(candidate.as_str())
    );

    // Equal-or-higher priority moves the active memory to uncertain.
    let result = env.ledger.contradict(&old, None, Actor::User).unwrap();
    assert_eq!(result.status, MemoryStatus::Uncertain);
    let view = env.recall("方案", None);
    assert!(view.items.is_empty());
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(view.conflicts[0].memory_id, old);
    assert_eq!(view.conflicts[0].status, MemoryStatus::Uncertain);

    // Self-contradiction is rejected.
    let err = env
        .ledger
        .contradict(&old, Some(&old), Actor::User)
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");

    // Expiring an uncertain memory only sets valid_to; status, version and
    // confidence stay unchanged.
    let versions_before = env.ledger.versions(&old).unwrap();
    env.clock.advance(Duration::days(5));
    let expired = env
        .ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: old.clone(),
        })
        .unwrap();
    assert_eq!(expired.status, MemoryStatus::Uncertain);
    assert_eq!(expired.version, 1);
    assert_eq!(versions_before, env.ledger.versions(&old).unwrap());

    // Historical as_of still reports the uncertain conflict; at "now" it is
    // outside its validity window.
    let historical_query = || RecallQuery {
        query: "方案".into(),
        context: None,
        as_of: Some(start_time() + Duration::days(1)),
        limit: None,

        include_core: None,
    };
    let historical = env.ledger.recall(historical_query()).unwrap();
    assert!(historical.items.is_empty());
    assert_eq!(historical.conflicts.len(), 1);
    assert_eq!(historical.conflicts[0].status, MemoryStatus::Uncertain);
    let now_view = env.recall("方案", None);
    assert!(now_view.items.is_empty());
    assert!(now_view.conflicts.is_empty());

    // Replay reproduces the same projection, including the uncertain + expired state.
    let before = serde_json::json!({
        "historical": env.ledger.recall(historical_query()).unwrap(),
        "now": env.recall("方案", None),
        "versions": env.ledger.versions(&old).unwrap(),
    });
    env.ledger.rebuild_projection().unwrap();
    let after = serde_json::json!({
        "historical": env.ledger.recall(historical_query()).unwrap(),
        "now": env.recall("方案", None),
        "versions": env.ledger.versions(&old).unwrap(),
    });
    assert_eq!(before, after);
}

// ---------------------------------------------------------------------------
// Stage 2 review regressions + Stage 3 inspection APIs.
// ---------------------------------------------------------------------------

#[test]
fn contradict_prevents_silent_active_conflicts_and_hides_inactive_opponents() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[("m1", "user", "我喜欢咖啡"), ("m2", "user", "我不喜欢咖啡")],
    );
    let a = env.remember("用户喜欢咖啡", None, vec!["m1"]).memory_id;
    let b = env.remember("用户不喜欢咖啡", None, vec!["m2"]).memory_id;

    // A lower-priority actor cannot link two active memories without being
    // able to downgrade the target.
    let err = env
        .ledger
        .contradict(&a, Some(&b), Actor::Extracted)
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)), "got {err:?}");
    let view = env.recall("咖啡", None);
    assert_eq!(view.items.len(), 2);
    assert!(view.conflicts.is_empty());
    assert_eq!(env.ledger.list_events(Some(&a)).unwrap().len(), 2);

    // Equal authority downgrades a to uncertain and surfaces active b.
    let result = env.ledger.contradict(&a, Some(&b), Actor::User).unwrap();
    assert_eq!(result.status, MemoryStatus::Uncertain);
    let view = env.recall("咖啡", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, b);
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(view.conflicts[0].memory_id, a);
    assert_eq!(
        view.conflicts[0].opposing_memory_id.as_deref(),
        Some(b.as_str())
    );

    // An archived/forgotten opponent must not leak its content through
    // recall.conflicts.
    env.ledger.forget(&b).unwrap();
    let view = env.recall("咖啡", None);
    assert!(view.items.is_empty());
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(view.conflicts[0].memory_id, a);
    assert_eq!(view.conflicts[0].opposing_memory_id, None);
    assert_eq!(view.conflicts[0].opposing_content, None);
    assert_eq!(view.conflicts[0].opposing_status, None);
    assert!(view.conflicts[0].opposing_evidence_ids.is_empty());
    assert!(!serde_json::to_string(&view).unwrap().contains("不喜欢"));

    // Forgotten/archived memories cannot be used as contradicting memory.
    let err = env
        .ledger
        .contradict(&a, Some(&b), Actor::User)
        .unwrap_err();
    assert!(
        matches!(err, LedgerError::InvalidTransition(_)),
        "got {err:?}"
    );
}

#[test]
fn list_memories_and_memory_detail_expose_audit_trace() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我喜欢 Rust"),
            ("m2", "user", "我也喜欢深色主题"),
            ("m3", "user", "最近改用浅色主题"),
        ],
    );
    let a = env.remember("用户喜欢 Rust", None, vec!["m1"]).memory_id;
    env.clock.advance(Duration::seconds(60));
    let b = env.remember("用户偏好深色主题", None, vec!["m2"]).memory_id;
    env.clock.advance(Duration::seconds(60));
    let p = env
        .remember(
            "项目 P 使用 SQLite",
            Some(Scope::Project("p".into())),
            vec![],
        )
        .memory_id;

    let all = env
        .ledger
        .list_memories(ListMemoriesQuery::default())
        .unwrap();
    let ids: Vec<&str> = all.iter().map(|m| m.memory_id.as_str()).collect();
    assert_eq!(ids, vec![p.as_str(), b.as_str(), a.as_str()]);

    let project = env
        .ledger
        .list_memories(ListMemoriesQuery {
            scope: Some(Scope::Project("p".into())),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(project.len(), 1);
    assert_eq!(project[0].memory_id, p);

    let page = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(1),
            offset: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].memory_id, b);

    let candidates = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Candidate),
            ..Default::default()
        })
        .unwrap();
    assert!(candidates.is_empty());
    let superseded = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Superseded),
            ..Default::default()
        })
        .unwrap();
    assert!(superseded.is_empty());

    env.clock.advance(Duration::seconds(60));
    let c = created_id(env.propose(
        "用户偏好浅色主题",
        vec!["m3"],
        vec![RelationHint {
            target_memory_id: a.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));
    let candidate_list = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Candidate),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(candidate_list.len(), 1);
    assert_eq!(candidate_list[0].memory_id, c);
    assert_eq!(candidate_list[0].evidence_ids, vec!["m3".to_string()]);
    assert_eq!(candidate_list[0].scope, Scope::Global);
    assert_eq!(candidate_list[0].version, 1);
    assert!(!candidate_list[0].user_explicit);

    let detail_c = env.ledger.memory_detail(&c).unwrap();
    assert_eq!(detail_c.memory.memory_id, c);
    assert_eq!(detail_c.memory.status, MemoryStatus::Candidate);
    assert_eq!(detail_c.versions.len(), 1);
    assert_eq!(detail_c.evidence.len(), 1);
    assert_eq!(detail_c.evidence[0].message_id, "m3");
    assert_eq!(detail_c.relations.len(), 1);
    assert_eq!(detail_c.relations[0].from_memory_id, c);
    assert_eq!(detail_c.relations[0].to_memory_id, a);
    assert_eq!(detail_c.relations[0].kind, RelationKind::Contradicts);
    assert_eq!(detail_c.events.len(), 1);
    assert_eq!(detail_c.events[0].action, EventAction::Propose);

    let detail_a = env.ledger.memory_detail(&a).unwrap();
    assert_eq!(detail_a.relations.len(), 1);
    assert_eq!(detail_a.relations[0].from_memory_id, c);
    assert_eq!(detail_a.relations[0].to_memory_id, a);
    assert_eq!(detail_a.evidence.len(), 1);
    assert_eq!(detail_a.evidence[0].message_id, "m1");

    env.clock.advance(Duration::seconds(60));
    env.ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: a.clone(),
            content: None,
            from_candidate_id: Some(c.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();
    let detail_a = env.ledger.memory_detail(&a).unwrap();
    assert_eq!(detail_a.memory.version, 2);
    assert_eq!(detail_a.memory.content, "用户偏好浅色主题");
    assert_eq!(detail_a.versions.len(), 2);
    assert!(detail_a.versions[0].superseded);
    assert!(!detail_a.versions[1].superseded);
    assert_eq!(detail_a.evidence.len(), 2);
    let evidence_ids: Vec<&str> = detail_a
        .evidence
        .iter()
        .map(|e| e.message_id.as_str())
        .collect();
    assert_eq!(evidence_ids, vec!["m1", "m3"]);
    let actions: Vec<EventAction> = detail_a.events.iter().map(|e| e.action).collect();
    assert_eq!(
        actions,
        vec![
            EventAction::Propose,
            EventAction::Activate,
            EventAction::Revise
        ]
    );
    let detail_c = env.ledger.memory_detail(&c).unwrap();
    assert_eq!(detail_c.memory.status, MemoryStatus::Archived);
    assert_eq!(detail_c.events.last().unwrap().action, EventAction::Archive);

    let err = env.ledger.memory_detail("nope").unwrap_err();
    assert!(matches!(err, LedgerError::NotFound(_)), "got {err:?}");
    let archived = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Archived),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].memory_id, c);
}

#[test]
fn contradict_allows_non_active_targets_and_list_validates_limit() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我喜欢咖啡"),
            ("m2", "user", "我喜欢茶"),
            ("m3", "user", "我喜欢牛奶"),
        ],
    );
    let active = env.remember("用户喜欢咖啡", None, vec!["m1"]).memory_id;
    let candidate = created_id(env.propose("用户喜欢茶", vec!["m2"], vec![]));

    // Candidate target + active source is allowed and surfaced symmetrically.
    let result = env
        .ledger
        .contradict(&candidate, Some(&active), Actor::User)
        .unwrap();
    assert_eq!(result.status, MemoryStatus::Candidate);
    let view = env.recall("喜欢", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, active);
    assert_eq!(view.conflicts.len(), 1);
    assert_eq!(view.conflicts[0].memory_id, active);
    assert_eq!(
        view.conflicts[0].opposing_memory_id.as_deref(),
        Some(candidate.as_str())
    );

    // Uncertain target + active source is allowed as well.
    let active2 = env.remember("用户喜欢牛奶", None, vec!["m3"]).memory_id;
    let downgraded = env
        .ledger
        .contradict(&active, Some(&active2), Actor::User)
        .unwrap();
    assert_eq!(downgraded.status, MemoryStatus::Uncertain);
    let result = env
        .ledger
        .contradict(&active, Some(&active2), Actor::User)
        .unwrap();
    assert_eq!(result.status, MemoryStatus::Uncertain);

    // limit validation matches the MCP schema (1..=200).
    let err = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(0),
            ..Default::default()
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let err = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(201),
            ..Default::default()
        })
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)), "got {err:?}");
    let ok = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(200),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(ok.len(), 3);

    // Huge offsets must not overflow to a negative SQLite OFFSET (which would
    // wrap around to the first page).
    let beyond = env
        .ledger
        .list_memories(ListMemoriesQuery {
            offset: Some(usize::MAX),
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert!(beyond.is_empty());
}

// ---------------------------------------------------------------------------
// Independent walkthrough audit regressions.
// ---------------------------------------------------------------------------

#[test]
fn archive_forget_restore_preserves_original_status_chain() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我喜欢简洁界面")]);

    let candidate = created_id(env.propose("用户偏好简洁界面", vec!["m1"], vec![]));
    env.ledger.archive(&candidate, Some("暂时收起")).unwrap();
    env.ledger.forget(&candidate).unwrap();

    // First restore returns to archived; second restore returns to candidate,
    // never silently promoting an unconfirmed candidate to active.
    let restored = env.ledger.restore(&candidate).unwrap();
    assert_eq!(restored.status, MemoryStatus::Archived);
    let restored = env.ledger.restore(&candidate).unwrap();
    assert_eq!(restored.status, MemoryStatus::Candidate);

    let detail = env.ledger.memory_detail(&candidate).unwrap();
    assert_eq!(detail.memory.status, MemoryStatus::Candidate);
    assert!(!detail.memory.user_explicit);
    assert_eq!(detail.memory.established_actor, Actor::Extracted);
    assert_eq!(detail.memory.confidence, 0.5);
    assert!(env.recall("简洁", None).items.is_empty());

    // Replay reproduces the restored candidate state.
    env.ledger.rebuild_projection().unwrap();
    let detail = env.ledger.memory_detail(&candidate).unwrap();
    assert_eq!(detail.memory.status, MemoryStatus::Candidate);
    assert!(!detail.memory.user_explicit);
    assert_eq!(detail.memory.established_actor, Actor::Extracted);

    let activated = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: None,
            candidate_id: Some(candidate.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![],
        })
        .unwrap();
    assert_eq!(activated.status, MemoryStatus::Active);

    // Same chain for an active memory: archive -> forget -> restore -> restore.
    let active = env.remember("用户喜欢咖啡", None, vec!["m1"]).memory_id;
    env.ledger.archive(&active, Some("temporary")).unwrap();
    env.ledger.forget(&active).unwrap();
    assert_eq!(
        env.ledger.restore(&active).unwrap().status,
        MemoryStatus::Archived
    );
    assert_eq!(
        env.ledger.restore(&active).unwrap().status,
        MemoryStatus::Active
    );

    env.ledger.rebuild_projection().unwrap();
    assert_eq!(
        env.ledger.memory_detail(&active).unwrap().memory.status,
        MemoryStatus::Active
    );
}

#[test]
fn recall_reports_all_pending_conflicts() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[
            ("m1", "user", "我喜欢咖啡"),
            ("m2", "user", "我喜欢茶"),
            ("m3", "user", "我喜欢牛奶"),
            ("m4", "user", "我喜欢跑步"),
            ("m5", "user", "我喜欢游泳"),
            ("m6", "user", "我喜欢骑行"),
        ],
    );

    // One active memory with two contradicting candidates.
    let active = env.remember("用户喜欢咖啡", None, vec!["m1"]).memory_id;
    let cand_b = created_id(env.propose(
        "用户喜欢茶",
        vec!["m2"],
        vec![RelationHint {
            target_memory_id: active.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));
    let cand_c = created_id(env.propose(
        "用户喜欢牛奶",
        vec!["m3"],
        vec![RelationHint {
            target_memory_id: active.clone(),
            kind: RelationKind::Contradicts,
        }],
    ));
    let view = env.recall("喜欢", None);
    assert_eq!(view.items.len(), 1);
    assert_eq!(view.items[0].memory_id, active);
    assert_eq!(
        view.conflicts.len(),
        2,
        "both pending candidates must be listed"
    );
    let pending: HashSet<String> = view
        .conflicts
        .iter()
        .filter_map(|c| c.opposing_memory_id.clone())
        .collect();
    assert_eq!(pending, HashSet::from([cand_b, cand_c]));
    assert!(view
        .conflicts
        .iter()
        .all(|c| c.memory_id == active && c.status == MemoryStatus::Active));

    // One uncertain memory with two active opponents.
    let uncertain = env.remember("用户喜欢跑步", None, vec!["m4"]).memory_id;
    let opp_e = env.remember("用户喜欢游泳", None, vec!["m5"]).memory_id;
    let opp_f = env.remember("用户喜欢骑行", None, vec!["m6"]).memory_id;
    env.ledger
        .contradict(&uncertain, Some(&opp_e), Actor::User)
        .unwrap();
    env.ledger
        .contradict(&uncertain, Some(&opp_f), Actor::User)
        .unwrap();
    let view = env.recall("跑步", None);
    assert!(view.items.is_empty());
    assert_eq!(
        view.conflicts.len(),
        2,
        "both uncertain opponents must be listed"
    );
    let opponents: HashSet<String> = view
        .conflicts
        .iter()
        .filter_map(|c| c.opposing_memory_id.clone())
        .collect();
    assert_eq!(opponents, HashSet::from([opp_e, opp_f]));
    assert!(view
        .conflicts
        .iter()
        .all(|c| c.memory_id == uncertain && c.status == MemoryStatus::Uncertain));
}

#[test]
fn repeated_expire_keeps_earliest_valid_to() {
    let mut env = Env::new();
    env.ingest("c1", "t1", &[("m1", "user", "我使用 Vim")]);
    let memory = env.remember("用户使用 Vim", None, vec!["m1"]).memory_id;

    env.clock.advance(Duration::days(5));
    let first_expire_at = start_time() + Duration::days(5);
    env.ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: memory.clone(),
        })
        .unwrap();

    env.clock.advance(Duration::days(5));
    env.ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: memory.clone(),
        })
        .unwrap();

    let detail = env.ledger.memory_detail(&memory).unwrap();
    assert_eq!(detail.memory.valid_to, Some(first_expire_at));

    // Between the first and the second expire call the fact must stay expired.
    let between = env
        .ledger
        .recall(RecallQuery {
            query: "Vim".into(),
            context: None,
            as_of: Some(start_time() + Duration::days(8)),
            limit: None,

            include_core: None,
        })
        .unwrap();
    assert!(between.items.is_empty());
}

#[test]
fn reinforce_confidence_increment_and_cap() {
    let mut env = Env::new();
    env.ingest(
        "c1",
        "t1",
        &[("m1", "user", "候选证据"), ("m2", "user", "支持证据")],
    );

    let candidate = created_id(env.propose_with_confidence("候选一", vec!["m1"], 0.5));
    env.ledger
        .propose_memory(CandidateInput {
            content: "支持候选一".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec!["m2".into()],
            relations: vec![RelationHint {
                target_memory_id: candidate.clone(),
                kind: RelationKind::Supports,
            }],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap();
    let detail = env.ledger.memory_detail(&candidate).unwrap();
    assert!((detail.memory.confidence - 0.55).abs() < 1e-9);

    let near_cap = created_id(env.propose_with_confidence("候选二", vec!["m1"], 0.98));
    env.ledger
        .propose_memory(CandidateInput {
            content: "支持候选二".into(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec!["m2".into()],
            relations: vec![RelationHint {
                target_memory_id: near_cap.clone(),
                kind: RelationKind::Supports,
            }],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap();
    let detail = env.ledger.memory_detail(&near_cap).unwrap();
    assert_eq!(detail.memory.confidence, 1.0);
}

impl Env {
    fn propose_with_confidence(
        &mut self,
        content: &str,
        evidence_ids: Vec<&str>,
        confidence: f64,
    ) -> ProposeOutcome {
        self.ledger
            .propose_memory(CandidateInput {
                content: content.to_string(),
                scope: None,
                valid_from: None,
                valid_to: None,
                confidence: Some(confidence),
                evidence_ids: evidence_ids.into_iter().map(str::to_string).collect(),
                relations: vec![],

                kind: Default::default(),
                thread_state: None,
                open_question: None,
                topic: None,
            })
            .unwrap()
    }

    fn propose_memory_raw(
        &mut self,
        content: &str,
        evidence_ids: Vec<&str>,
    ) -> Result<ProposeOutcome, LedgerError> {
        self.ledger.propose_memory(CandidateInput {
            content: content.to_string(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: evidence_ids.into_iter().map(str::to_string).collect(),
            relations: vec![],

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
    }
}
