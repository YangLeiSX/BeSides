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
    // Automatic extraction is inference-only: even when the event quotes a
    // user message, it never stamps the new viewpoint as user-confirmed.
    assert!(!new.user_explicit);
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
    // The event is an inference and cites u2 (the user's question) plus a2 (the
    // assistant's speculation). Merely citing a user message id is not proof
    // that the user directly stated "用户喜欢狗", so the confirmed memory stays
    // active and the contradiction remains a pending candidate.
    let step = env.drive(
        "c1",
        &[
            "<gate><user_memory>true</user_memory></gate>",
            r#"{"events":[{"content":"助手认为用户可能更喜欢狗","evidence":["a2","u2"]}]}"#,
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
    assert!(env
        .ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &code_id,
            model,
            vec![1.0, 0.0, 0.0],
            &content_hash("用户使用 VS Code 编辑器"),
        )
        .unwrap());
    assert!(env
        .ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &coffee_id,
            model,
            vec![0.0, 1.0, 0.0],
            &content_hash("用户喜欢喝咖啡"),
        )
        .unwrap());
    // A vector computed for an older revision is rejected instead of being
    // stamped with the current content's hash.
    assert!(!env
        .ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &coffee_id,
            model,
            vec![0.0, 1.0, 0.0],
            &content_hash("旧的内容"),
        )
        .unwrap());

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
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &old_id,
            model,
            vec![1.0, 0.0],
            &content_hash("用户使用 VS Code 编辑器"),
        )
        .unwrap();
    env.ledger
        .put_embedding(
            EmbeddingOwnerKind::Memory,
            &resolved.memory_id,
            model,
            vec![0.2, 1.0],
            &content_hash("用户使用 Cursor"),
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
    assert!(!revived_detail.memory.user_explicit);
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
fn only_explicit_user_actions_can_supersede_confirmed_memories() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我喜欢猫"),
            ("u2", "user", "我现在更喜欢狗了"),
            ("a2", "assistant", "狗很可爱"),
        ],
    );
    let confirmed = env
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
    // An inferred contradiction citing a user message id still cannot
    // overwrite a user-confirmed memory.
    let err = env
        .ledger
        .resolve_contradiction(
            &confirmed.memory_id,
            "用户喜欢狗",
            vec!["u2".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap_err();
    assert!(matches!(err, LedgerError::Conflict(_)));
    assert_eq!(
        env.ledger
            .memory_detail(&confirmed.memory_id)
            .unwrap()
            .memory
            .status,
        MemoryStatus::Active
    );

    // An explicit user correction resolves it and keeps user-confirmed
    // provenance on the new statement.
    let resolved = env
        .ledger
        .resolve_contradiction(
            &confirmed.memory_id,
            "用户喜欢狗",
            vec!["u2".into()],
            vec![],
            Actor::User,
            Some(1),
        )
        .unwrap();
    assert_eq!(resolved.status, MemoryStatus::Active);
    let new_detail = env.ledger.memory_detail(&resolved.memory_id).unwrap();
    assert!(new_detail.memory.user_explicit);
    assert_eq!(new_detail.memory.confidence, 1.0);
}

#[test]
fn automatic_contradiction_resolution_never_marks_new_statement_user_explicit() {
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
    assert_eq!(resolved.status, MemoryStatus::Active);
    let detail = env.ledger.memory_detail(&resolved.memory_id).unwrap();
    assert!(!detail.memory.user_explicit);
    assert_eq!(detail.memory.confidence, 0.6);
}

#[test]
fn engine_tracks_cursor_across_turns_and_ignores_incomplete_or_discarded_messages() {
    let mut env = Env::new();
    // Turn 1 is a long-lived fact; turn 2 is a trivial ack stored before the
    // first pass runs. Both must be processed together: the ack alone would be
    // skipped and the fact in turn 1 would otherwise be lost forever.
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我对青霉素过敏，还有过敏性鼻炎"),
            ("a1", "assistant", "记住了"),
        ],
    );
    env.ingest("t2", &[("u2", "user", "好的"), ("a2", "assistant", "嗯")]);
    // A trailing user message whose assistant reply has not been ingested yet
    // (next turn saved mid-stream while this pass was queued) must be left for
    // a later pass rather than processed as a half turn.
    env.ingest("t3", &[("u3", "user", "那平时该注意什么？")]);

    let mut step = env.ledger.begin_engine_turn("c1", true).unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert_eq!(job.label, "memory-gatekeeper");
    assert!(job.prompt.contains("青霉素过敏"));
    assert!(job.prompt.contains("好的"));
    assert!(!job.prompt.contains("平时该注意什么"));
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    assert_eq!(step.job.as_ref().unwrap().label, "memory-thread");
    step = env
        .ledger
        .advance_engine_turn(
            &run_id,
            r#"{"threads":[{"action":"NEW","content":"在了解过敏注意事项","topic":"健康","open_question":"日常注意什么","state":"open","confidence":0.7,"evidence":["u1"]}]}"#,
        )
        .unwrap();
    assert!(step.done);

    // The completed pass advanced the cursor; a2 completes turn 3 and a new
    // pass only sees turn 3, never re-processing turns 1-2.
    env.ingest("t3", &[("a3", "assistant", "注意避免过敏原")]);
    let mut step = env.ledger.begin_engine_turn("c1", true).unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert!(!job.prompt.contains("青霉素过敏"));
    assert!(job.prompt.contains("平时该注意什么"));
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();

    // Editing turn 1 truncates the old tail from the saved transcript. Only
    // valid transcript ids are eligible, so the discarded old u3/a3 branch can
    // never be extracted.
    env.ingest(
        "t4",
        &[
            ("u1-edit", "user", "我对青霉素和头孢都过敏"),
            ("a1-edit", "assistant", "已更新过敏史"),
        ],
    );
    let valid: std::collections::HashSet<String> = ["u1-edit", "a1-edit"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let mut step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert!(job.prompt.contains("头孢"));
    assert!(!job.prompt.contains("平时该注意什么"));
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();
    // Nothing new left for this conversation.
    let step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(step.done);
}

#[test]
fn transcript_engine_waits_for_reply_on_trailing_user_without_advancing_cursor() {
    use std::collections::HashSet;
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我对青霉素过敏"),
            ("a1", "assistant", "记住了"),
        ],
    );
    let valid: HashSet<String> = ["u1", "a1"].into_iter().map(str::to_string).collect();
    let mut step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();

    // Only the next user turn is saved; no assistant reply yet. The host path
    // must leave it pending without moving the cursor.
    env.ingest("t2", &[("u2", "user", "那平时该注意什么？")]);
    let valid: HashSet<String> = ["u1", "a1", "u2"].into_iter().map(str::to_string).collect();
    let step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(step.done);

    // The reply arrives: the complete pair is processed now, never the bare user.
    env.ingest("t2", &[("a2", "assistant", "避免接触过敏原")]);
    let valid: HashSet<String> = ["u1", "a1", "u2", "a2"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert!(job.prompt.contains("那平时该注意什么"));
    assert!(job.prompt.contains("避免接触过敏原"));
}

#[test]
fn excluded_summary_after_cursor_is_not_processed_as_a_turn() {
    use std::collections::HashSet;
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我喜欢深色主题"),
            ("a1", "assistant", "记住了"),
        ],
    );
    let valid: HashSet<String> = ["u1", "a1"].into_iter().map(str::to_string).collect();
    let mut step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();

    // Manual compaction appends a new harness summary (role assistant) after
    // the cursor. The host excludes it from valid_ids, so it must not be
    // paired with u1 and re-run the pipeline.
    env.ingest(
        "t2",
        &[("s1", "assistant", "以下为此前对话的摘要：用户喜欢深色主题")],
    );
    let step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(step.done);
}

#[test]
fn regenerated_assistant_is_paired_with_the_user_turn_before_the_cursor() {
    use std::collections::HashSet;
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我周末喜欢去爬山"),
            ("a1", "assistant", "挺好的"),
        ],
    );
    let valid: HashSet<String> = ["u1", "a1"].into_iter().map(str::to_string).collect();
    let mut step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();

    // Regenerate: the user message id is unchanged (already behind the
    // cursor); the old assistant is discarded and a new reply is appended.
    env.ingest(
        "t1",
        &[("a1-regen", "assistant", "爬山对身体很好，你一般去哪里")],
    );
    let valid: HashSet<String> = ["u1", "a1-regen"].into_iter().map(str::to_string).collect();
    let mut step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(!step.done);
    let job = step.job.clone().unwrap();
    assert!(job.prompt.contains("我周末喜欢去爬山"));
    assert!(job.prompt.contains("爬山对身体很好"));
    assert!(!job.prompt.contains("挺好的"));
    let run_id = step.run_id.clone().unwrap();
    step = env
        .ledger
        .advance_engine_turn(&run_id, "<gate><user_memory>false</user_memory></gate>")
        .unwrap();
    let run_id = step.run_id.clone().unwrap();
    let _ = env
        .ledger
        .advance_engine_turn(&run_id, r#"{"threads":[]}"#)
        .unwrap();
    let step = env
        .ledger
        .begin_engine_turn_for_transcript("c1", true, &valid)
        .unwrap();
    assert!(step.done);
}

#[test]
fn deduplicated_event_keeps_new_evidence_so_purging_one_conversation_keeps_the_event() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("c1u1", "user", "我最近每周健身三次"),
            ("c1a1", "assistant", "不错"),
        ],
    );
    env.ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "c2".into(),
            turn_id: "c2-t1".into(),
            messages: vec![msg("c2u1", "user", "我这周也去健身房三次了")],
            started_at: None,
        })
        .unwrap();
    let first = match env
        .ledger
        .propose_event(EventInput {
            content: "用户每周健身三次".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["c1u1".into()],
        })
        .unwrap()
    {
        ProposeEventOutcome::Created { event_id } => event_id,
        other => panic!("{other:?}"),
    };
    let second = env
        .ledger
        .propose_event(EventInput {
            content: "用户每周健身三次".into(),
            scope: None,
            occurred_at: None,
            evidence_ids: vec!["c2u1".into()],
        })
        .unwrap();
    assert!(matches!(
        second,
        ProposeEventOutcome::Duplicate { existing_event_id } if existing_event_id == first
    ));
    env.ledger.purge_conversation("c1").unwrap();
    let events = env.ledger.list_event_nodes(Some(10)).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].evidence_ids, vec!["c2u1".to_string()]);
}

#[test]
fn oscillation_keeps_superseded_by_pointing_at_the_active_successor_and_clears_old_edges() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[
            ("u1", "user", "我喜欢 A"),
            ("u2", "user", "还是改成 B 吧"),
            ("u3", "user", "再改回 A"),
            ("u4", "user", "最后又想要 B"),
        ],
    );
    let a = env.active_memory("用户喜欢 A", &["u1"], 0.8);
    let b = env
        .ledger
        .resolve_contradiction(
            &a,
            "用户喜欢 B",
            vec!["u2".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap()
        .memory_id;
    // B -> A
    let a_again = env
        .ledger
        .resolve_contradiction(
            &b,
            "用户喜欢 A",
            vec!["u3".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    assert_eq!(a_again.memory_id, a);
    // A -> B again: the old B -> A edge must not linger as a cycle, and the
    // revived A must not keep claiming it is superseded.
    let b_again = env
        .ledger
        .resolve_contradiction(
            &a,
            "用户喜欢 B",
            vec!["u4".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap();
    assert_eq!(b_again.memory_id, b);
    let detail_a = env.ledger.memory_detail(&a).unwrap();
    assert_eq!(detail_a.memory.status, MemoryStatus::Superseded);
    assert_eq!(
        detail_a
            .relations
            .iter()
            .filter(|r| r.kind == RelationKind::Supersedes)
            .count(),
        1,
        "only the live supersedes edge should remain: {:?}",
        detail_a.relations
    );
    assert_eq!(
        detail_a
            .relations
            .iter()
            .find(|r| r.kind == RelationKind::Supersedes)
            .map(|r| r.from_memory_id.clone()),
        Some(b.clone())
    );
    let detail_b = env.ledger.memory_detail(&b).unwrap();
    assert_eq!(detail_b.memory.status, MemoryStatus::Active);
    // B may still be the source of the live edge to A, but no edge may point
    // at the active B claiming something supersedes it.
    assert!(!detail_b
        .relations
        .iter()
        .any(|r| r.kind == RelationKind::Supersedes && r.to_memory_id == b));
    let view = env.ledger.recall(q("喜欢")).unwrap();
    let former = view
        .items
        .iter()
        .find(|item| item.memory_id == a)
        .expect("former belief recalled");
    assert_eq!(former.superseded_by.as_deref(), Some(b.as_str()));
}

#[test]
fn superseded_beliefs_can_be_archived_forgotten_and_restored() {
    let mut env = Env::new();
    env.ingest(
        "t1",
        &[("u1", "user", "我喜欢 A"), ("u2", "user", "现在喜欢 B")],
    );
    let a = env.active_memory("用户喜欢 A", &["u1"], 0.8);
    let b = env
        .ledger
        .resolve_contradiction(
            &a,
            "用户喜欢 B",
            vec!["u2".into()],
            vec![],
            Actor::Extracted,
            Some(1),
        )
        .unwrap()
        .memory_id;
    assert_eq!(
        env.ledger.archive(&a, Some("cleanup")).unwrap().status,
        MemoryStatus::Archived
    );
    // Restoring an archived former belief returns it to Superseded, not Active.
    assert_eq!(
        env.ledger.restore(&a).unwrap().status,
        MemoryStatus::Superseded
    );
    assert_eq!(
        env.ledger.forget(&a).unwrap().status,
        MemoryStatus::Forgotten
    );
    assert_eq!(
        env.ledger.restore(&a).unwrap().status,
        MemoryStatus::Superseded
    );
    // The active successor is untouched and still recalled.
    assert_eq!(
        env.ledger.memory_detail(&b).unwrap().memory.status,
        MemoryStatus::Active
    );
    let view = env.ledger.recall(q("喜欢")).unwrap();
    assert!(view.items.iter().any(|item| item.memory_id == b));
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
