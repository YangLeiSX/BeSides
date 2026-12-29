use chrono::{DateTime, TimeZone, Utc};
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

    fn active_memory(&mut self, content: &str, evidence: &[&str], confidence: f64) -> String {
        match self
            .ledger
            .propose_memory_linked(
                CandidateInput {
                    content: content.to_string(),
                    scope: None,
                    valid_from: None,
                    valid_to: None,
                    confidence: Some(confidence),
                    evidence_ids: evidence.iter().map(|s| s.to_string()).collect(),
                    relations: Vec::new(),
                    kind: MemoryKind::Viewpoint,
                    thread_state: None,
                    open_question: None,
                    topic: None,
                },
                Vec::new(),
                true,
            )
            .unwrap()
        {
            ProposeOutcome::Created { memory_id } => memory_id,
            other => panic!("expected created, got {other:?}"),
        }
    }

    fn drive(&mut self, conversation_id: &str, replies: &[&str]) -> EngineStep {
        let mut step = self
            .ledger
            .begin_engine_turn(conversation_id, true)
            .unwrap();
        let mut i = 0;
        while !step.done {
            let reply = replies.get(i).copied().unwrap_or("{\"threads\":[]}");
            i += 1;
            let run_id = step.run_id.clone().expect("run id");
            step = self.ledger.advance_engine_turn(&run_id, reply).unwrap();
        }
        step
    }
}

fn q(query: &str) -> RecallQuery {
    RecallQuery {
        query: query.to_string(),
        context: None,
        as_of: None,
        limit: None,
        include_core: None,
    }
}

#[test]
fn engine_runs_gatekeeper_event_extract_smart_add_and_thread_digest() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我决定以后都用 Cursor 写代码了"),
            ("a1", "assistant", "听起来不错"),
        ],
    );
    let mut step = env.ledger.begin_engine_turn("c1", true).unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert_eq!(job.label, "memory-gatekeeper");
    assert!(job.reasoning_off);
    assert!(job.prompt.contains("我决定以后都用 Cursor"));
    let run_id = step.run_id.clone().unwrap();

    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>true</user_memory></gate>")
        .unwrap();
    assert_eq!(step.job.as_ref().unwrap().label, "memory-extract");
    assert!(step.job.as_ref().unwrap().prompt.contains("[u1]"));

    step = env
        .ledger
        .advance_engine_turn(
            &run_id,
            r#"{"events":[{"content":"用户决定改用 Cursor 写代码","evidence":["u1","not-this-turn"]}]}"#,
        )
        .unwrap();
    assert_eq!(step.job.as_ref().unwrap().label, "memory-smart-add");
    assert!(step
        .job
        .as_ref()
        .unwrap()
        .prompt
        .contains("用户决定改用 Cursor"));

    step = env
        .ledger
        .advance_engine_turn(
            &run_id,
            r#"[{"index":0,"action":"NEW","content":"用户使用 Cursor 写代码"}]"#,
        )
        .unwrap();
    assert_eq!(step.job.as_ref().unwrap().label, "memory-thread");
    assert_eq!(step.saved, 1);

    step = env
        .ledger
        .advance_engine_turn(
            &run_id,
            r#"{"threads":[{"action":"NEW","content":"正在评估 Cursor 是否够用","topic":"开发工具迁移","open_question":"团队协作是否方便","state":"open","confidence":0.8,"evidence":["u1"]}]}"#,
        )
        .unwrap();
    assert!(step.done);
    assert_eq!(step.saved, 2);

    let memories = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(20),
            ..Default::default()
        })
        .unwrap();
    let viewpoint = memories
        .iter()
        .find(|m| m.kind == MemoryKind::Viewpoint)
        .expect("viewpoint persisted");
    assert_eq!(viewpoint.content, "用户使用 Cursor 写代码");
    assert_eq!(viewpoint.status, MemoryStatus::Active);
    assert_eq!(viewpoint.evidence_ids, vec!["u1".to_string()]);
    let thread = memories
        .iter()
        .find(|m| m.kind == MemoryKind::Thread)
        .expect("thread persisted");
    assert_eq!(thread.open_question.as_deref(), Some("团队协作是否方便"));
    assert_eq!(thread.topic.as_deref(), Some("开发工具迁移"));
    assert_eq!(thread.thread_state, Some(ThreadState::Open));

    // The event layer was persisted too.
    let events = env.ledger.list_event_nodes(Some(10)).unwrap();
    assert_eq!(events.len(), 1);
    assert!(events[0].evidence_ids.contains(&"u1".to_string()));
}

#[test]
fn engine_runs_thread_digest_when_gatekeeper_says_no_profile_facts() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[("u1", "user", "我还在纠结要不要把 Electron 换成 Tauri")],
    );
    let step = env.drive(
        "c1",
        &[
            "<gate><user_memory>false</user_memory></gate>",
            r#"{"threads":[{"action":"NEW","content":"在权衡 Electron 换 Tauri 的迁移成本","topic":"桌面框架选型","open_question":"自动更新签名怎么办","state":"open","evidence":["u1"]}]}"#,
        ],
    );
    assert!(step.done);
    assert_eq!(step.saved, 1);
    let memories = env
        .ledger
        .list_memories(ListMemoriesQuery {
            limit: Some(20),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(memories.len(), 1);
    assert_eq!(memories[0].kind, MemoryKind::Thread);
    assert_eq!(memories[0].scope, Scope::Global);
}

#[test]
fn engine_skips_trivial_acknowledgements_and_filters_unsafe_events() {
    assert!(!should_run_pipeline_text("好的"));
    assert!(!should_run_pipeline_text("谢谢！"));
    assert!(!should_run_pipeline_text("ok"));
    assert!(should_run_pipeline_text("我决定以后都用 Cursor 写代码了"));
    assert!(is_memory_content_allowed("用户喜欢简洁回答"));
    assert!(!is_memory_content_allowed("用户的密码是 hunter2"));
    assert!(!is_memory_content_allowed("下一步计划还没有确定"));
    assert!(is_thread_content_allowed("下一步计划还没有确定"));

    let mut env = Env::new();
    env.ingest("t1", &[("u1", "user", "好的")]);
    let step = env.ledger.begin_engine_turn("c1", true).unwrap();
    assert!(step.done);
    assert_eq!(step.saved, 0);
}

#[test]
fn engine_auto_resolves_contradiction_and_keeps_old_statement_recallable() {
    let mut env = Env::new();
    env.ingest("t1", &[("u1", "user", "我现在用 VS Code 写代码")]);
    let old_id = env.active_memory("用户使用 VS Code", &["u1"], 0.8);
    // Add a later turn where the user states the new preference directly.
    env.ingest(
        "t2",
        &[
            ("u2", "user", "其实我现在改用 Cursor 了，不用 VS Code 了"),
            ("a2", "assistant", "好的"),
        ],
    );
    env.clock.advance(chrono::Duration::days(1));
    let step = env.drive(
        "c1",
        &[
            "<gate><user_memory>true</user_memory></gate>",
            r#"{"events":[{"content":"用户改用 Cursor 写代码","evidence":["u2"]}]}"#,
            r#"[{"index":0,"action":"CONTRADICT","target":0,"content":"用户使用 Cursor"}]"#,
            r#"{"threads":[]}"#,
        ],
    );
    assert!(step.done);
    assert_eq!(step.saved, 1);

    let old = env.ledger.memory_detail(&old_id).unwrap();
    assert_eq!(old.memory.status, MemoryStatus::Superseded);
    assert!(old.memory.confidence < 0.5);
    assert!(old.memory.valid_to.is_some());
    let active = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Active),
            limit: Some(20),
            ..Default::default()
        })
        .unwrap();
    let new = active
        .iter()
        .find(|m| m.content == "用户使用 Cursor")
        .expect("new statement active");
    assert_eq!(new.status, MemoryStatus::Active);
    // A direct user statement that wins a contradiction keeps user-confirmed
    // provenance so later inference-only contradictions cannot overwrite it.
    assert!(new.user_explicit);
    assert_eq!(
        old.relations
            .iter()
            .find(|r| r.kind == RelationKind::Supersedes)
            .map(|r| r.from_memory_id.clone()),
        Some(new.memory_id.clone())
    );

    let view = env.ledger.recall(q("Cursor VS Code")).unwrap();
    let old_item = view
        .items
        .iter()
        .find(|i| i.memory_id == old_id)
        .expect("superseded old statement still recalled");
    assert_eq!(old_item.status, MemoryStatus::Superseded);
    assert_eq!(
        old_item.superseded_by.as_deref(),
        Some(new.memory_id.as_str())
    );
    assert!(old_item.valid_to.is_some());
    let new_item = view
        .items
        .iter()
        .find(|i| i.memory_id == new.memory_id)
        .unwrap();
    assert!(old_item.score < new_item.score);

    // The rendered prompt context keeps current and former beliefs in
    // separate blocks with an explicit low-confidence/superseded tag and dates.
    let xml = &view.context_xml;
    let active_block = xml
        .split("<former_memories")
        .next()
        .expect("active block exists");
    assert!(active_block.contains("用户使用 Cursor"));
    let former_block = xml
        .split("<former_memories")
        .nth(1)
        .expect("former block exists");
    assert!(former_block.contains("status=\"superseded\""));
    assert!(former_block.contains("superseded_at=\""));
    assert!(former_block.contains(&format!("superseded_by=\"{}\"", new.memory_id)));
    assert!(former_block.contains("用户使用 VS Code"));
    assert!(former_block.contains(&format!("confidence=\"{}\"", old_item.confidence)));
    assert!(!active_block.contains("用户使用 VS Code"));
    assert!(view.rules.contains("<former_memories>"));
}

#[test]
fn engine_keeps_inference_only_contradiction_against_user_confirmed_memory_as_candidate() {
    let mut env = Env::new();
    env.ingest("t1", &[("u1", "user", "我喜欢猫")]);
    env.ingest(
        "t2",
        &[
            ("u2", "user", "最近看到很多狗的帖子"),
            ("a2", "assistant", "你看起来可能更喜欢狗"),
        ],
    );
    let user_memory = env
        .ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some("用户喜欢猫".into()),
            candidate_id: None,
            scope: None,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec!["u1".into()],
        })
        .unwrap();
    // The event cites only the assistant message: an inference, not a direct
    // current-user statement, so the confirmed memory stays active.
    let step = env.drive(
        "c1",
        &[
            "<gate><user_memory>true</user_memory></gate>",
            r#"{"events":[{"content":"助手认为用户可能更喜欢狗","evidence":["a2"]}]}"#,
            r#"[{"index":0,"action":"CONTRADICT","target":0,"content":"用户喜欢狗"}]"#,
            r#"{"threads":[]}"#,
        ],
    );
    assert!(step.done);
    let detail = env.ledger.memory_detail(&user_memory.memory_id).unwrap();
    assert_eq!(detail.memory.status, MemoryStatus::Active);
    let candidates = env
        .ledger
        .list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Candidate),
            limit: Some(20),
            ..Default::default()
        })
        .unwrap();
    assert!(candidates.iter().any(|m| m.content == "用户喜欢狗"));
}

#[test]
fn semantic_recall_matches_without_lexical_overlap_and_ignores_stale_vectors() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我用 VS Code"),
            ("u2", "user", "我喜欢喝咖啡"),
        ],
    );
    let code_id = env.active_memory("用户使用 VS Code 编辑器", &["u1"], 0.8);
    let coffee_id = env.active_memory("用户喜欢喝咖啡", &["u2"], 0.8);
    let model = "fake-embed";
    env.ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &code_id,
            model,
            vec![1.0, 0.0, 0.0],
        )
        .unwrap();
    env.ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &coffee_id,
            model,
            vec![0.0, 1.0, 0.0],
        )
        .unwrap();

    // No shared lexical terms: only the vector can surface the editor memory.
    let view = env
        .ledger
        .recall_with_semantic(
            q("平时写程序用的工具"),
            SemanticQuery {
                embedding: &[0.95, 0.05, 0.0],
                model,
                threshold: Some(0.6),
            },
            false,
            false,
        )
        .unwrap();
    assert!(view.items.iter().any(|i| i.memory_id == code_id));
    assert!(!view.items.iter().any(|i| i.memory_id == coffee_id));

    // A vector produced by another model is not trusted.
    let other_model = env
        .ledger
        .recall_with_semantic(
            q("平时写程序用的工具"),
            SemanticQuery {
                embedding: &[0.95, 0.05, 0.0],
                model: "another-model",
                threshold: Some(0.6),
            },
            false,
            false,
        )
        .unwrap();
    assert!(other_model.items.is_empty());

    // Changing content invalidates the stored vector hash.
    env.ledger
        .submit_feedback_as(
            FeedbackInput::Correct {
                target_memory_id: code_id.clone(),
                content: Some("用户现在只用纸和笔".into()),
                from_candidate_id: None,
                scope: None,
                valid_from: None,
                valid_to: None,
            },
            Actor::User,
            None,
        )
        .unwrap();
    let stale = env
        .ledger
        .recall_with_semantic(
            q("平时写程序用的工具"),
            SemanticQuery {
                embedding: &[0.95, 0.05, 0.0],
                model,
                threshold: Some(0.6),
            },
            false,
            false,
        )
        .unwrap();
    assert!(!stale.items.iter().any(|i| i.memory_id == code_id));
    let pending = env.ledger.pending_embeddings(model, Some(10)).unwrap();
    assert!(pending.iter().any(|t| t.owner_id == code_id));
    let stats = env.ledger.embedding_stats(model).unwrap();
    assert_eq!(stats.memory_total, 2);
    assert_eq!(stats.memory_embedded, 1);
}

#[test]
fn semantic_recall_keeps_superseded_statement_in_pool_with_low_confidence_tag() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我以前用 VS Code"),
            ("u2", "user", "现在改用 Cursor 了"),
        ],
    );
    let old_id = env.active_memory("用户使用 VS Code 编辑器", &["u1"], 0.8);
    let event_id = match env
        .ledger
        .propose_event(EventInput {
            content: "用户改用 Cursor".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["u2".into()],
        })
        .unwrap()
    {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("event not created: {other:?}"),
    };
    let resolved = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户使用 Cursor",
            vec!["u2".into()],
            vec![event_id],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    let model = "fake-embed";
    env.ledger
        .put_embedding(EmbeddingOwnerKind::Memory, &old_id, model, vec![1.0, 0.0])
        .unwrap();
    env.ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &resolved.memory_id,
            model,
            vec![0.2, 1.0],
        )
        .unwrap();

    // "代码编辑器" has no lexical overlap with the old item; semantic recall
    // still reaches the historical statement and tags it.
    let view = env
        .ledger
        .recall_with_semantic(
            q("代码编辑器"),
            SemanticQuery {
                embedding: &[0.9, 0.1],
                model,
                threshold: Some(0.6),
            },
            false,
            false,
        )
        .unwrap();
    let old_item = view
        .items
        .iter()
        .find(|i| i.memory_id == old_id)
        .expect("old statement recalled semantically");
    assert_eq!(old_item.status, MemoryStatus::Superseded);
    assert_eq!(
        old_item.superseded_by.as_deref(),
        Some(resolved.memory_id.as_str())
    );
    assert!(old_item.confidence < 0.5);
    assert!(old_item.valid_to.is_some());
}

#[test]
fn reviving_a_superseded_statement_demotes_the_current_one() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我用 VS Code"),
            ("u2", "user", "现在用 Cursor"),
            ("u3", "user", "还是用回 VS Code 吧"),
        ],
    );
    let old_id = env.active_memory("用户使用 VS Code", &["u1"], 0.8);
    let event = match env
        .ledger
        .propose_event(EventInput {
            content: "用户改用 Cursor".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["u2".into()],
        })
        .unwrap()
    {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("{other:?}"),
    };
    let current = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户使用 Cursor",
            vec!["u2".into()],
            vec![event],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    // Re-assert the old statement with a direct user message.
    let event2 = match env
        .ledger
        .propose_event(EventInput {
            content: "用户又改回 VS Code".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["u3".into()],
        })
        .unwrap()
    {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("{other:?}"),
    };
    let revived = env
        .ledger
        .resolve_contradiction(
            &current.memory_id,
            "用户使用 VS Code",
            vec!["u3".into()],
            vec![event2],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    assert_eq!(revived.memory_id, old_id);
    assert_eq!(
        revived.superseded_memory_id.as_deref(),
        Some(current.memory_id.as_str())
    );
    let revived_detail = env.ledger.memory_detail(&old_id).unwrap();
    assert_eq!(revived_detail.memory.status, MemoryStatus::Active);
    assert!(revived_detail.memory.user_explicit);
    assert_eq!(
        env.ledger
            .memory_detail(&current.memory_id)
            .unwrap()
            .memory
            .status,
        MemoryStatus::Superseded
    );
}

#[test]
fn direct_user_resolution_protects_new_statement_from_inference_only_contradiction() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我喜欢猫"),
            ("u2", "user", "我现在更喜欢狗了"),
            ("a2", "assistant", "狗很可爱"),
        ],
    );
    let old_id = env.active_memory("用户喜欢猫", &["u1"], 0.8);
    let resolved = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户喜欢狗",
            vec!["u2".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    assert!(resolved.status == MemoryStatus::Active);
    let new_detail = env.ledger.memory_detail(&resolved.memory_id).unwrap();
    assert!(new_detail.memory.user_explicit);
    // An assistant-only inference may not auto-overwrite the direct user claim.
    let err = env
        .ledger
        .resolve_contradiction(
            &resolved.memory_id,
            "用户其实喜欢猫",
            vec!["a2".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)));
    assert_eq!(
        env.ledger
            .memory_detail(&resolved.memory_id)
            .unwrap()
            .memory
            .status,
        MemoryStatus::Active
    );
}

#[test]
fn resolve_contradiction_rejects_identical_content_and_activates_uncertain_duplicate() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我用 VS Code"),
            ("u2", "user", "我用 Cursor"),
            ("u3", "user", "现在又换编辑器了"),
        ],
    );
    let old_id = env.active_memory("用户使用 VS Code", &["u1"], 0.8);
    let err = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户使用 VS Code",
            vec!["u1".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap_err();
    assert!(matches!(err, LedgerError::InvalidInput(_)));
    assert_eq!(
        env.ledger.memory_detail(&old_id).unwrap().memory.status,
        MemoryStatus::Active
    );

    // An existing uncertain memory with the new content becomes active and the
    // old conflicting target is superseded in its favour.
    let duplicate_id = env.active_memory("用户使用 Cursor", &["u2"], 0.8);
    env.ledger
        .contradict(&duplicate_id, None, Actor::User)
        .unwrap();
    assert_eq!(
        env.ledger
            .memory_detail(&duplicate_id)
            .unwrap()
            .memory
            .status,
        MemoryStatus::Uncertain
    );
    let resolved = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户使用 Cursor",
            vec!["u3".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    assert_eq!(resolved.memory_id, duplicate_id);
    assert_eq!(resolved.status, MemoryStatus::Active);
    assert_eq!(
        resolved.superseded_memory_id.as_deref(),
        Some(old_id.as_str())
    );
    assert_eq!(
        env.ledger.memory_detail(&old_id).unwrap().memory.status,
        MemoryStatus::Superseded
    );
}

#[test]
fn rebuild_after_purging_replacement_does_not_resurrect_dangling_supersedes_relation() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我用 VS Code"),
            ("u2", "user", "现在改用 Cursor"),
        ],
    );
    let old_id = env.active_memory("用户使用 VS Code", &["u1"], 0.8);
    let event = match env
        .ledger
        .propose_event(EventInput {
            content: "用户改用 Cursor".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["u2".into()],
        })
        .unwrap()
    {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("{other:?}"),
    };
    let replacement = env
        .ledger
        .resolve_contradiction(
            &old_id,
            "用户使用 Cursor",
            vec!["u2".into()],
            vec![event],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    env.ledger
        .purge(&replacement.memory_id, Some("privacy"))
        .unwrap();
    env.ledger.rebuild_projection().unwrap();
    let detail = env.ledger.memory_detail(&old_id).unwrap();
    assert!(!detail
        .relations
        .iter()
        .any(|r| r.kind == RelationKind::Supersedes));
    let view = env.ledger.recall(q("VS Code")).unwrap();
    let old_item = view
        .items
        .iter()
        .find(|item| item.memory_id == old_id)
        .expect("old statement still recalled");
    assert!(old_item.superseded_by.is_none());
}
