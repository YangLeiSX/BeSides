//! Offline recall-quality baseline.
//!
//! A curated corpus of memories and queries that pins down what `recall` is
//! expected to return today: scope filtering, lifecycle hiding, time-based
//! validity, candidate/uncertain conflict surfacing, short-query fallback and
//! ranking preferences. Adding cases here before changing scoring or matching
//! makes regressions visible as a single failing query name.
//!
//! Run with:
//!   cargo test -p memory-ledger --test recall_eval -- --nocapture

use std::collections::HashSet;

use chrono::{DateTime, Duration, TimeZone, Utc};
use memory_ledger::*;

fn t0() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap()
}

fn remember(ledger: &mut Ledger, content: &str, scope: Option<Scope>, evidence_id: &str) -> String {
    ledger
        .submit_feedback(FeedbackInput::Remember {
            content: Some(content.to_string()),
            candidate_id: None,
            scope,
            valid_from: None,
            valid_to: None,
            evidence_ids: vec![evidence_id.to_string()],
        })
        .unwrap()
        .memory_id
}

fn propose(
    ledger: &mut Ledger,
    content: &str,
    evidence_id: &str,
    relations: Vec<RelationHint>,
) -> String {
    match ledger
        .propose_memory(CandidateInput {
            content: content.to_string(),
            scope: None,
            valid_from: None,
            valid_to: None,
            confidence: None,
            evidence_ids: vec![evidence_id.to_string()],
            relations,

            kind: Default::default(),
            thread_state: None,
            open_question: None,
            topic: None,
        })
        .unwrap()
    {
        ProposeOutcome::Created { memory_id } => memory_id,
        other => panic!("expected Created proposal, got {other:?}"),
    }
}

/// Memory ids produced by the seeded corpus, addressable by label in cases.
struct CorpusIds {
    rust_pref: String,
    oolong: String,
    alpha_pg: String,
    beta_mysql: String,
    travel: String,
    session: String,
    editor_vim: String,
    emacs_candidate: String,
    japanese: String,
    meeting_mon: String,
    meeting_tue: String,
}

impl CorpusIds {
    fn id(&self, label: &str) -> &str {
        match label {
            "rust_pref" => &self.rust_pref,
            "oolong" => &self.oolong,
            "alpha_pg" => &self.alpha_pg,
            "beta_mysql" => &self.beta_mysql,
            "travel" => &self.travel,
            "session" => &self.session,
            "editor_vim" => &self.editor_vim,
            "emacs_candidate" => &self.emacs_candidate,
            "japanese" => &self.japanese,
            "meeting_mon" => &self.meeting_mon,
            "meeting_tue" => &self.meeting_tue,
            other => panic!("unknown corpus label {other}"),
        }
    }
}

struct Seeded {
    ledger: Ledger,
    ids: CorpusIds,
}

fn seed_corpus() -> Seeded {
    let clock = FixedClock::new(t0());
    let mut ledger = Ledger::open_in_memory_with_clock(Box::new(clock.clone())).unwrap();

    ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "conv-eval".into(),
            turn_id: "turn-eval-1".into(),
            messages: vec![
                MessageInput {
                    message_id: "ev-1".into(),
                    role: "user".into(),
                    content: "remember: I prefer Rust for systems work".into(),
                    tool_calls: None,
                    tool_results: None,
                    created_at: None,
                },
                MessageInput {
                    message_id: "ev-2".into(),
                    role: "user".into(),
                    content: "remember: my favorite editor is Emacs".into(),
                    tool_calls: None,
                    tool_results: None,
                    created_at: None,
                },
            ],
            started_at: None,
        })
        .unwrap();

    // Global, active, user-confirmed memories.
    let rust_pref = remember(&mut ledger, "I prefer Rust for systems work", None, "ev-1");
    let _concise = remember(&mut ledger, "I prefer concise answers", None, "ev-1");
    let _coffee = remember(
        &mut ledger,
        "I drink black coffee every morning",
        None,
        "ev-1",
    );
    let oolong = remember(&mut ledger, "我喜欢喝乌龙茶", None, "ev-1");

    // Scoped active memories.
    let alpha_pg = remember(
        &mut ledger,
        "The alpha project uses PostgreSQL",
        Some(Scope::Project("alpha".into())),
        "ev-1",
    );
    let beta_mysql = remember(
        &mut ledger,
        "The beta project uses MySQL",
        Some(Scope::Project("beta".into())),
        "ev-1",
    );
    let travel = remember(
        &mut ledger,
        "I usually book aisle seats",
        Some(Scope::Topic("travel".into())),
        "ev-1",
    );
    let session = ledger
        .submit_feedback(FeedbackInput::Once {
            target_memory_id: None,
            content: Some("This session is about release planning".into()),
            conversation_id: Some("conv-eval".into()),
            evidence_ids: vec!["ev-1".into()],
        })
        .unwrap()
        .memory_id;

    // Active vs candidate conflict (candidate never recalled as an item).
    let editor_vim = remember(&mut ledger, "My favorite editor is Vim", None, "ev-1");
    let emacs_candidate = propose(
        &mut ledger,
        "My favorite editor is Emacs",
        "ev-2",
        vec![RelationHint {
            target_memory_id: editor_vim.clone(),
            kind: RelationKind::Contradicts,
        }],
    );

    // Candidate without conflict: must stay hidden from recall.
    let _deployment = propose(
        &mut ledger,
        "The deployment window is Sunday night",
        "ev-2",
        Vec::new(),
    );

    // Archived and forgotten memories: both hidden from default recall.
    let berlin = remember(&mut ledger, "I used to live in Berlin", None, "ev-1");
    ledger.archive(&berlin, Some("outdated")).unwrap();
    let phone = remember(&mut ledger, "My old phone number is 555-0100", None, "ev-1");
    ledger
        .submit_feedback(FeedbackInput::Forget {
            target_memory_id: phone,
        })
        .unwrap();

    // Expired memory: visible for historical as_of, hidden afterwards.
    let japanese = remember(&mut ledger, "I am learning Japanese", None, "ev-1");
    clock.advance(Duration::days(1));
    ledger
        .submit_feedback(FeedbackInput::Expire {
            target_memory_id: japanese.clone(),
        })
        .unwrap();

    // Uncertain memory (downgraded by an equal-authority contradiction).
    let meeting_mon = remember(&mut ledger, "The meeting is on Monday", None, "ev-1");
    let meeting_tue = remember(&mut ledger, "The meeting is on Tuesday", None, "ev-1");
    ledger
        .contradict(&meeting_mon, Some(&meeting_tue), Actor::User)
        .unwrap();

    Seeded {
        ledger,
        ids: CorpusIds {
            rust_pref,
            oolong,
            alpha_pg,
            beta_mysql,
            travel,
            session,
            editor_vim,
            emacs_candidate,
            japanese,
            meeting_mon,
            meeting_tue,
        },
    }
}

struct Case {
    name: &'static str,
    query: &'static str,
    context: Option<RecallContext>,
    as_of: Option<DateTime<Utc>>,
    expect_items: &'static [&'static str],
    expect_conflicts: &'static [(&'static str, &'static str)],
}

fn project(id: &str) -> Option<RecallContext> {
    Some(RecallContext {
        project_id: Some(id.to_string()),
        ..Default::default()
    })
}

fn conversation(id: &str) -> Option<RecallContext> {
    Some(RecallContext {
        conversation_id: Some(id.to_string()),
        ..Default::default()
    })
}

fn topics(list: &[&str]) -> Option<RecallContext> {
    Some(RecallContext {
        topics: list.iter().map(|t| t.to_string()).collect(),
        ..Default::default()
    })
}

#[test]
fn recall_eval_baseline() {
    let Seeded { ledger, ids } = seed_corpus();

    let cases = [
        Case {
            name: "global_keyword_hit",
            query: "Rust",
            context: None,
            as_of: None,
            expect_items: &["rust_pref"],
            expect_conflicts: &[],
        },
        Case {
            name: "fts_is_case_insensitive",
            query: "POSTGRESQL",
            context: project("alpha"),
            as_of: None,
            expect_items: &["alpha_pg"],
            expect_conflicts: &[],
        },
        Case {
            name: "project_scope_match",
            query: "MySQL",
            context: project("beta"),
            as_of: None,
            expect_items: &["beta_mysql"],
            expect_conflicts: &[],
        },
        Case {
            name: "project_scope_excludes_other_project",
            query: "MySQL",
            context: project("alpha"),
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "conversation_scope_hidden_without_context",
            query: "release planning",
            context: None,
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "conversation_scope_match_with_context",
            query: "release planning",
            context: conversation("conv-eval"),
            as_of: None,
            expect_items: &["session"],
            expect_conflicts: &[],
        },
        Case {
            name: "topic_scope_match",
            query: "aisle seats",
            context: topics(&["travel"]),
            as_of: None,
            expect_items: &["travel"],
            expect_conflicts: &[],
        },
        Case {
            name: "topic_scope_excludes_other_topic",
            query: "aisle seats",
            context: topics(&["work"]),
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "short_cjk_query_substring_fallback",
            query: "乌龙",
            context: None,
            as_of: None,
            expect_items: &["oolong"],
            expect_conflicts: &[],
        },
        Case {
            name: "unconfirmed_candidate_hidden",
            query: "deployment",
            context: None,
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "archived_memory_hidden",
            query: "Berlin",
            context: None,
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "forgotten_memory_hidden",
            query: "phone",
            context: None,
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "expired_memory_hidden_now",
            query: "Japanese",
            context: None,
            as_of: Some(t0() + Duration::days(2)),
            expect_items: &[],
            expect_conflicts: &[],
        },
        Case {
            name: "expired_memory_visible_for_past_as_of",
            query: "Japanese",
            context: None,
            as_of: Some(t0()),
            expect_items: &["japanese"],
            expect_conflicts: &[],
        },
        Case {
            name: "conflict_surfaced_when_active_side_matches",
            query: "editor",
            context: None,
            as_of: None,
            expect_items: &["editor_vim"],
            expect_conflicts: &[("editor_vim", "emacs_candidate")],
        },
        Case {
            name: "conflict_surfaced_when_candidate_side_matches",
            query: "Emacs",
            context: None,
            as_of: None,
            expect_items: &[],
            expect_conflicts: &[("editor_vim", "emacs_candidate")],
        },
        Case {
            name: "uncertain_memory_only_in_conflicts",
            query: "meeting",
            context: None,
            as_of: None,
            expect_items: &["meeting_tue"],
            expect_conflicts: &[("meeting_mon", "meeting_tue")],
        },
    ];

    let mut item_exact = 0usize;
    let mut conflict_exact = 0usize;
    let mut evidence_ok = 0usize;
    let mut evidence_total = 0usize;
    let mut reciprocal_rank_sum = 0.0f64;
    let mut single_item_cases = 0usize;
    let mut failures = Vec::new();

    for case in &cases {
        let view = ledger
            .recall(RecallQuery {
                query: case.query.to_string(),
                context: case.context.clone(),
                as_of: case.as_of,
                limit: Some(10),

                include_core: None,
            })
            .unwrap();

        let expected_items: HashSet<&str> = case.expect_items.iter().map(|l| ids.id(l)).collect();
        let actual_items: HashSet<&str> = view.items.iter().map(|i| i.memory_id.as_str()).collect();
        if actual_items == expected_items {
            item_exact += 1;
        } else {
            failures.push(format!(
                "{}: items expected {:?}, got {:?}",
                case.name, expected_items, actual_items
            ));
        }

        let canonical = |a: &str, b: &str| {
            if a <= b {
                (a.to_string(), b.to_string())
            } else {
                (b.to_string(), a.to_string())
            }
        };
        let expected_conflicts: HashSet<(String, String)> = case
            .expect_conflicts
            .iter()
            .map(|(a, b)| canonical(ids.id(a), ids.id(b)))
            .collect();
        let actual_conflicts: HashSet<(String, String)> = view
            .conflicts
            .iter()
            .filter_map(|c| {
                c.opposing_memory_id
                    .as_deref()
                    .map(|o| canonical(&c.memory_id, o))
            })
            .collect();
        if actual_conflicts == expected_conflicts {
            conflict_exact += 1;
        } else {
            failures.push(format!(
                "{}: conflicts expected {:?}, got {:?}",
                case.name, expected_conflicts, actual_conflicts
            ));
        }

        let evidence_ids: HashSet<&str> = view
            .evidence
            .iter()
            .map(|e| e.message_id.as_str())
            .collect();
        for item in &view.items {
            evidence_total += 1;
            if !item.evidence_ids.is_empty()
                && item
                    .evidence_ids
                    .iter()
                    .all(|id| evidence_ids.contains(id.as_str()))
            {
                evidence_ok += 1;
            } else {
                failures.push(format!(
                    "{}: item {} missing evidence refs",
                    case.name, item.memory_id
                ));
            }
        }

        if case.expect_items.len() == 1 {
            single_item_cases += 1;
            let expected = ids.id(case.expect_items[0]);
            let rank = view
                .items
                .iter()
                .position(|i| i.memory_id == expected)
                .map(|p| p + 1);
            reciprocal_rank_sum += rank.map(|r| 1.0 / r as f64).unwrap_or(0.0);
        }
    }

    let total = cases.len() as f64;
    let item_hit_rate = item_exact as f64 / total;
    let conflict_hit_rate = conflict_exact as f64 / total;
    let evidence_coverage = if evidence_total == 0 {
        1.0
    } else {
        evidence_ok as f64 / evidence_total as f64
    };
    let mrr = if single_item_cases == 0 {
        0.0
    } else {
        reciprocal_rank_sum / single_item_cases as f64
    };

    println!(
        "recall_eval: queries={} item_exact={:.3} conflict_exact={:.3} evidence_coverage={:.3} mrr={:.3}",
        cases.len(),
        item_hit_rate,
        conflict_hit_rate,
        evidence_coverage,
        mrr
    );

    assert!(
        failures.is_empty(),
        "recall baseline cases failed:\n{}",
        failures.join("\n")
    );
    assert_eq!(item_hit_rate, 1.0);
    assert_eq!(conflict_hit_rate, 1.0);
    assert_eq!(evidence_coverage, 1.0);
    assert_eq!(mrr, 1.0);
}

#[test]
fn recall_ranking_prefers_scoped_and_recent_memories() {
    let clock = FixedClock::new(t0());
    let mut ledger = Ledger::open_in_memory_with_clock(Box::new(clock.clone())).unwrap();

    ledger
        .ingest_turn(IngestTurnInput {
            conversation_id: "conv-rank".into(),
            turn_id: "turn-rank-1".into(),
            messages: vec![MessageInput {
                message_id: "ev-rank-1".into(),
                role: "user".into(),
                content: "remember: my Rust preferences".into(),
                tool_calls: None,
                tool_results: None,
                created_at: None,
            }],
            started_at: None,
        })
        .unwrap();

    let old_global = remember(
        &mut ledger,
        "I prefer Rust for systems work",
        None,
        "ev-rank-1",
    );
    clock.advance(Duration::days(1));
    let new_global = remember(&mut ledger, "I also prefer Rust tooling", None, "ev-rank-1");
    let project_rust = remember(
        &mut ledger,
        "Rust belongs in the alpha project",
        Some(Scope::Project("alpha".into())),
        "ev-rank-1",
    );

    let view = |context| {
        ledger
            .recall(RecallQuery {
                query: "Rust".into(),
                context,
                as_of: None,
                limit: Some(10),

                include_core: None,
            })
            .unwrap()
    };

    let with_project = view(project("alpha"));
    let order: Vec<&str> = with_project
        .items
        .iter()
        .map(|i| i.memory_id.as_str())
        .collect();
    assert_eq!(
        order,
        vec![
            project_rust.as_str(),
            new_global.as_str(),
            old_global.as_str()
        ],
        "project scope should outrank global, newer should outrank older"
    );
    assert!(with_project.items[0].score > with_project.items[1].score);
    assert!(with_project.items[1].score > with_project.items[2].score);

    let without_project = view(None);
    let global_order: Vec<&str> = without_project
        .items
        .iter()
        .map(|i| i.memory_id.as_str())
        .collect();
    assert_eq!(global_order, vec![new_global.as_str(), old_global.as_str()]);
}
