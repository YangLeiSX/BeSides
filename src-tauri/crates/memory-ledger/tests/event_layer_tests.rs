use chrono::{DateTime, Duration, TimeZone, Utc};
use memory_ledger::*;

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

    fn ingest(&mut self, turn_id: &str, messages: &[(&str, &str, &str)]) {
        self.ledger
            .ingest_turn(IngestTurnInput {
                conversation_id: "c1".to_string(),
                turn_id: turn_id.to_string(),
                messages: messages
                    .iter()
                    .map(|(id, role, content)| msg(id, role, content))
                    .collect(),
                started_at: None,
            })
            .unwrap();
    }

    fn event(&mut self, content: &str, evidence: &[&str]) -> ProposeEventOutcome {
        self.ledger
            .propose_event(EventInput {
                content: content.to_string(),
                scope: None,
                occurred_at: None,
                evidence_ids: evidence.iter().map(|id| id.to_string()).collect(),
            })
            .unwrap()
    }

    fn propose(
        &mut self,
        content: &str,
        evidence: &[&str],
        events: &[&str],
        relations: Vec<RelationHint>,
        auto_activate: bool,
    ) -> ProposeOutcome {
        self.ledger
            .propose_memory_linked(
                CandidateInput {
                    content: content.to_string(),
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    confidence: None,
                    evidence_ids: evidence.iter().map(|id| id.to_string()).collect(),
                    relations,
                },
                events.iter().map(|id| id.to_string()).collect(),
                auto_activate,
            )
            .unwrap()
    }
}

#[test]
fn events_require_evidence_and_dedupe_within_seven_days() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "我昨天换了工作")]);
    let missing = env.ledger.propose_event(EventInput {
        content: "用户换了工作".into(),
        scope: None,
        occurred_at: None,
        evidence_ids: vec![],
    });
    assert!(missing.is_err());

    let first = env.event("用户昨天换了工作", &["m1"]);
    let first_id = match first {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("expected created, got {other:?}"),
    };
    // Same normalized content inside 7 days collapses onto the existing node.
    env.clock.advance(Duration::days(2));
    assert_eq!(
        env.event("  用户昨天换了工作 ", &["m1"]),
        ProposeEventOutcome::Duplicate {
            existing_event_id: first_id
        }
    );
    // After the window a new occurrence becomes its own event.
    env.clock.advance(Duration::days(6));
    let later = env.event("用户昨天换了工作", &["m1"]);
    assert!(matches!(later, ProposeEventOutcome::Created { .. }));
}

#[test]
fn new_viewpoint_auto_activates_and_links_events_while_contradictions_wait() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "我改用 TypeScript 了")]);
    let event_id = match env.event("用户提到改用 TypeScript", &["m1"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    let created = env.propose("用户偏好 TypeScript", &[], &[&event_id], vec![], true);
    let memory_id = match created {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };
    let detail = env.ledger.memory_detail(&memory_id).unwrap();
    assert_eq!(detail.memory.status, MemoryStatus::Active);
    assert_eq!(detail.memory.established_actor, Actor::Extracted);
    assert!(!detail.memory.user_explicit);
    assert_eq!(detail.memory.evidence_ids, vec!["m1".to_string()]);
    assert_eq!(detail.event_links.len(), 1);
    assert_eq!(detail.event_links[0].event_id, event_id);
    assert_eq!(detail.event_nodes[0].content, "用户提到改用 TypeScript");

    // A contradicting candidate never auto-activates, even when asked to.
    let conflict = env.propose(
        "用户偏好 JavaScript",
        &["m1"],
        &[&event_id],
        vec![RelationHint {
            target_memory_id: memory_id.clone(),
            kind: RelationKind::Contradicts,
        }],
        true,
    );
    let candidate_id = match conflict {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };
    assert_eq!(
        env.ledger
            .memory_detail(&candidate_id)
            .unwrap()
            .memory
            .status,
        MemoryStatus::Candidate
    );
}

#[test]
fn recall_as_of_reconstructs_old_viewpoint_and_lists_changes_with_events() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "我一开始用 JavaScript")]);
    let remembered = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("用户偏好 JavaScript".into()),
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec!["m1".into()],
        })
        .unwrap();
    let t_before = env.clock.now();
    env.clock.advance(Duration::days(1));
    env.ingest("t2", &[("m2", "user", "不对，我现在改用 TypeScript 了")]);
    let event_id = match env.event("用户提到改用 TypeScript", &["m2"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    let candidate = env.propose("用户偏好 TypeScript", &["m2"], &[&event_id], vec![], false);
    let candidate_id = match candidate {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };
    env.ledger
        .submit_feedback(FeedbackInput::Correct {
            target_memory_id: remembered.memory_id.clone(),
            content: None,
            from_candidate_id: Some(candidate_id.clone()),
            scope: None,
            valid_from: None,
            valid_to: None,
        })
        .unwrap();

    // Current recall shows the revised viewpoint v2.
    let now = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: None,
            limit: None,
        })
        .unwrap();
    let current = now
        .items
        .iter()
        .find(|i| i.memory_id == remembered.memory_id)
        .unwrap();
    assert_eq!(current.version, 2);
    assert_eq!(current.content, "用户偏好 TypeScript");

    // As of before the change, recall reconstructs v1 and reports the change.
    let past = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: Some(t_before + Duration::minutes(1)),
            limit: None,
        })
        .unwrap();
    let old = past
        .items
        .iter()
        .find(|i| i.memory_id == remembered.memory_id)
        .unwrap();
    assert_eq!(old.version, 1);
    assert_eq!(old.content, "用户偏好 JavaScript");
    // Both the contradicting candidate's creation (v0 -> v1) and the user's
    // adoption of it (v1 -> v2) happened after `as_of`.
    assert_eq!(past.changes.len(), 2);
    let change = past
        .changes
        .iter()
        .find(|change| change.memory_id == remembered.memory_id && change.to_version == 2)
        .unwrap();
    assert_eq!(change.from_content, "用户偏好 JavaScript");
    assert_eq!(change.to_content, "用户偏好 TypeScript");
    assert_eq!(change.source_ids, vec!["m2".to_string()]);
    assert_eq!(change.event_ids, vec![event_id.clone()]);
    assert_eq!(past.events.len(), 1);
    assert_eq!(past.events[0].content, "用户提到改用 TypeScript");
    assert_eq!(
        past.events[0].evidence[0].content,
        "不对，我现在改用 TypeScript 了"
    );

    // Adopting the candidate leaves a supersedes edge and inherits event links.
    let detail = env.ledger.memory_detail(&remembered.memory_id).unwrap();
    assert!(detail
        .relations
        .iter()
        .any(|r| r.kind == RelationKind::Supersedes && r.from_memory_id == candidate_id));
    assert_eq!(detail.event_links.len(), 1);
    assert_eq!(detail.event_nodes[0].content, "用户提到改用 TypeScript");
}

#[test]
fn support_event_edges_are_event_sourced_and_survive_rebuild() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "我仍然用 Rust 写桌面应用")]);
    let event_id = match env.event("用户提到继续用 Rust 写桌面应用", &["m1"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    let target = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("用户偏好 Rust 桌面开发".into()),
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec!["m1".into()],
        })
        .unwrap();
    let reinforced = env.propose(
        "用户提到继续用 Rust 写桌面应用",
        &["m1"],
        &[&event_id],
        vec![RelationHint {
            target_memory_id: target.memory_id.clone(),
            kind: RelationKind::Supports,
        }],
        true,
    );
    assert_eq!(
        reinforced,
        ProposeOutcome::Reinforced {
            memory_ids: vec![target.memory_id.clone()]
        }
    );

    // Rebuilding the projection replays only `memory_events`; the SUPPORT edge
    // must therefore live in the Reinforce payload, not in a side-channel SQL write.
    env.ledger.rebuild_projection().unwrap();
    let detail = env.ledger.memory_detail(&target.memory_id).unwrap();
    assert_eq!(detail.event_links.len(), 1);
    assert_eq!(detail.event_links[0].event_id, event_id);
    assert_eq!(
        detail.event_nodes[0].content,
        "用户提到继续用 Rust 写桌面应用"
    );
}

#[test]
fn as_of_recall_includes_later_viewpoints_in_changes_and_restores_old_status() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "我用 JavaScript")]);
    let first = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("用户偏好 JavaScript".into()),
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec!["m1".into()],
        })
        .unwrap();
    let as_of = env.clock.now();

    env.clock.advance(Duration::days(1));
    env.ingest("t2", &[("m2", "user", "我开始用 TypeScript 了")]);
    let event_id = match env.event("用户提到开始使用 TypeScript", &["m2"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    let created = env.propose("用户偏好 TypeScript", &["m2"], &[&event_id], vec![], true);
    let later_id = match created {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };

    // The first viewpoint is archived today, but at `as_of` it was active.
    env.ledger
        .archive(&first.memory_id, Some("cleanup"))
        .unwrap();

    let past = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: Some(as_of),
            limit: None,
        })
        .unwrap();
    assert!(past
        .items
        .iter()
        .any(|item| item.memory_id == first.memory_id && item.content == "用户偏好 JavaScript"));
    // A viewpoint created after `as_of` is absent from the historical items but
    // its v0 -> v1 creation is still reported as a change since that moment.
    assert!(past.items.iter().all(|item| item.memory_id != later_id));
    let creation = past
        .changes
        .iter()
        .find(|change| change.memory_id == later_id)
        .expect("later viewpoint creation missing from changes");
    assert_eq!(creation.from_version, 0);
    assert_eq!(creation.from_content, "");
    assert_eq!(creation.to_version, 1);
    assert_eq!(creation.to_content, "用户偏好 TypeScript");
    assert_eq!(creation.event_ids, vec![event_id.clone()]);

    let current = env
        .ledger
        .recall(RecallQuery {
            query: String::new(),
            context: None,
            as_of: None,
            limit: None,
        })
        .unwrap();
    assert!(current
        .items
        .iter()
        .all(|item| item.memory_id != first.memory_id));
    assert!(current
        .items
        .iter()
        .any(|item| item.memory_id == later_id && item.content == "用户偏好 TypeScript"));
}

#[test]
fn rebuild_after_purge_does_not_resurrect_dangling_event_edges() {
    let mut env = Env::new();
    env.ingest("t1", &[("m1", "user", "一次性事件：参加了一场聚会")]);
    let event_id = match env.event("用户参加了一场聚会", &["m1"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    let created = env.propose("用户最近参加聚会", &["m1"], &[&event_id], vec![], true);
    let memory_id = match created {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };

    env.ledger.purge_conversation("c1").unwrap();
    env.ledger.rebuild_projection().unwrap();
    let detail = env.ledger.memory_detail(&memory_id).unwrap();
    assert!(detail.event_links.is_empty());
    assert!(detail.event_nodes.is_empty());
}

#[test]
fn expanded_recall_adds_related_viewpoints_and_purge_cleans_event_graph() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("m1", "user", "我喜欢 Rust"),
            ("m2", "user", "我也在写 Tauri"),
        ],
    );
    let a = match env.propose("用户喜欢 Rust", &["m1"], &[], vec![], true) {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };
    let b = match env.propose(
        "用户在使用 Tauri",
        &["m2"],
        &[],
        vec![RelationHint {
            target_memory_id: a.clone(),
            kind: RelationKind::RelatedTo,
        }],
        true,
    ) {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };
    let event = match env.event("用户提到在写 Tauri", &["m2"]) {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("unexpected {other:?}"),
    };
    // Attach the event to a third viewpoint so purge cascades can be observed.
    let c = match env.propose("用户关注桌面应用", &["m2"], &[&event], vec![], true) {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("unexpected {other:?}"),
    };

    let plain = env
        .ledger
        .recall(RecallQuery {
            query: "Rust".into(),
            context: None,
            as_of: None,
            limit: Some(10),
        })
        .unwrap();
    assert!(plain.items.iter().all(|i| i.memory_id != b));
    let expanded = env
        .ledger
        .recall_expanded(RecallQuery {
            query: "Rust".into(),
            context: None,
            as_of: None,
            limit: Some(10),
        })
        .unwrap();
    assert!(expanded.items.iter().any(|i| i.memory_id == b));
    assert!(expanded.items.iter().any(|i| i.memory_id == a));

    env.ledger.purge_conversation("c1").unwrap();
    assert!(env.ledger.list_event_nodes(None).unwrap().is_empty());
    let detail = env.ledger.memory_detail(&c).unwrap();
    assert!(detail.event_links.is_empty());
    assert!(detail.event_nodes.is_empty());
}
