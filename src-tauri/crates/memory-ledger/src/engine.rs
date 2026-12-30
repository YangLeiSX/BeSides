//! Host-driven memory engine.
//!
//! All memory *policy* lives here: prompts, output validation, gatekeeping,
//! event/viewpoint/thread decisions and automatic contradiction resolution.
//! The host only performs completions: it receives an [`EngineJob`], calls its
//! model and feeds the raw text back through [`Ledger::advance_engine_turn`].
//! No network or provider dependency is pulled into the ledger crate.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::domain::{
    Actor, CandidateInput, ListMemoriesQuery, MemoryKind, MemoryStatus, RelationKind, ThreadState,
    ThreadUpdateInput,
};
use crate::error::LedgerError;
use crate::ledger::Ledger;

const GATEKEEPER_PROMPT: &str = "你是记忆分类器。判断下面的对话是否包含值得长期记住的用户信息（身份、工作习惯、表达风格、明确指令、稳定偏好）。
只输出严格 XML：<gate><user_memory>true|false</user_memory></gate>。纯技术问答且没有用户个人信息时输出 false。

对话：
{{conversation}}";

const EVENT_EXTRACT_PROMPT: &str = "你是对话事件抽取器。只记录本轮对话里发生的事实性事件：
- 只写中性的第三人称事件描述，例如“用户提到 12 月 20 日更换了工作”“用户说昨晚只睡了 4 小时”。
- 不要写判断、评价、偏好结论、建议或推测；不要复述助手的回答内容。
- 每条事件必须引用来源消息 id（方括号里的 id，只能取对话中出现过的）。
- 同一件事只写一条；一次性寒暄、纯技术问答、助手自我介绍不是事件。
- 最多 8 条；没有事件就返回 {\"events\":[]}。
- 不要记录密码、密钥、令牌、证件、银行卡、文件路径、邮箱。

只输出严格 JSON：
{\"events\":[{\"content\":\"事件描述\",\"evidence\":[\"消息id\"]}]}

本轮对话（每行开头的 [id] 是证据 id）：
{{conversation}}";

const THREAD_DIGEST_PROMPT: &str = "你在维护用户的思考线索（不是用户画像，也不是事实清单）。
从本轮对话中识别：
- 用户当前正在思考的主题
- 卡住或还没解决的问题
- 反复出现但尚无结论的念头
- 上次聊完留下的未完结线索
只记录用户的思考轨迹，不写评价、建议或对用户的推测；不要记录一次性寒暄、纯技术问答结论或已经结束的事项。
每条线索必须引用本轮对话中出现过的消息 id。

已有线索（target 填这里的 i）：
{{threadsText}}

本轮对话（每行开头的 [id] 是证据 id）：
{{conversation}}

只输出严格 JSON：
{\"threads\":[{\"action\":\"NEW|UPDATE|RESOLVE|SKIP\",\"target\":0,\"content\":\"当前思路/问题的简洁描述\",\"topic\":\"主题\",\"open_question\":\"卡在哪/还没解决什么\",\"state\":\"open|paused|resolved\",\"confidence\":0.7,\"evidence\":[\"消息id\"]}]}
规则：
- NEW：新出现且值得下次接上的思路；content、topic、open_question 必填。
- UPDATE：与已有某条线索是同一主题，补充进展或改写描述；必须给 target。
- RESOLVE：用户明确说已经解决/不再想这条线索；必须给 target，state 填 resolved。
- SKIP：不产生可延续的思考线索。
- index 与 target 都从 0 开始；找不到对应已有线索就 NEW 或 SKIP，不要猜 target。
- 最多 3 条；没有线索返回 {\"threads\":[]}。
- 不要记录密码、密钥、令牌、证件、银行卡、文件路径、邮箱。";

const SMART_ADD_PROMPT: &str = "你在维护用户的长期观点画像（观点是会影响未来行动的判断、偏好或约束，从事件中提炼，不是事件复述）。
对每条新事件判断相对已有观点的动作：
- NEW：事件里有一个会影响后续行动的新观点/偏好/长期约束，且已有观点里没有
- SUPPORT：事件与某条已有观点是同一取向，提供新证据 / 补充细节（会强化已有观点的证据，不改写用户确认的内容）
- CONTRADICT：事件显示某条已有观点已经改变或与旧观点矛盾（换工具、改名、纠正错误等；新说法会取代旧说法，旧说法降权保留在回忆池）
- SKIP：事件本身不产生会影响未来行动的观点（一次性经历、情绪波动、技术问答事实、临时任务状态）
只从事件中提炼观点；不要从已有观点或推测里补全事件没说的内容。content 写成第三人称完整中文句子。

已有观点（target 填这里的 i）：
{{entriesText}}

新事件（index 填这里的 i）：
{{itemsText}}

只输出 JSON 数组，每项 {\"index\": 事件序号, \"action\": \"...\", \"target\": 已有观点的 i, \"content\": \"...\"}。
index 和 target 都是从 0 开始的整数下标（已给出 JSON 数组的 i，不是 1-based）。
SUPPORT / CONTRADICT 必须给 target；找不到对应条目就用 SKIP，绝对不要猜。
SKIP 可以不写 content。";

/// A model request produced by the ledger engine. The host executes it with
/// its own provider layer (reasoning off) and sends the raw text back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineJob {
    /// Stable utility-model job label: memory-gatekeeper / memory-extract /
    /// memory-smart-add / memory-thread.
    pub label: String,
    pub prompt: String,
    pub max_tokens: u32,
    pub reasoning_off: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineStep {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job: Option<EngineJob>,
    pub saved: usize,
    pub done: bool,
}

#[derive(Debug, Clone)]
struct TurnMessage {
    id: String,
    role: String,
    text: String,
}

/// One evidence row as seen by the engine's conversation cursor.
#[derive(Debug, Clone)]
pub(crate) struct EngineRow {
    pub(crate) rowid: i64,
    pub(crate) message_id: String,
    pub(crate) role: String,
    pub(crate) content: String,
}

#[derive(Debug, Clone)]
struct ExistingViewpoint {
    id: String,
    content: String,
    version: i64,
    user_explicit: bool,
    actor: Actor,
}

#[derive(Debug, Clone)]
struct ExistingThread {
    id: String,
    version: i64,
    content: String,
    topic: Option<String>,
    open_question: Option<String>,
    thread_state: Option<ThreadState>,
}

#[derive(Debug, Clone)]
struct ExtractedEvent {
    content: String,
    evidence: Vec<String>,
    event_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Gatekeeper,
    EventExtract,
    SmartAdd,
    ThreadDigest,
}

#[derive(Debug, Clone)]
pub(crate) struct TurnRun {
    conversation_id: String,
    /// Rowid of the last message row covered by this pass. The cursor only
    /// advances when the pass completes (or is skipped as trivial), so a
    /// cancelled/failed run is retried and quick follow-up turns are never lost.
    cursor_target: i64,
    turn: Vec<TurnMessage>,
    allowed_ids: HashSet<String>,
    user_ids: HashSet<String>,
    auto_confirm: bool,
    stage: Stage,
    saved: usize,
    events: Vec<ExtractedEvent>,
    existing: Vec<ExistingViewpoint>,
    threads: Vec<ExistingThread>,
}

impl Ledger {
    /// Start an automatic memory pass for all unprocessed complete turns of
    /// `conversation_id` (compatibility wrapper: every ingested message counts
    /// as part of the current transcript).
    pub fn begin_engine_turn(
        &mut self,
        conversation_id: &str,
        auto_confirm: bool,
    ) -> Result<EngineStep, LedgerError> {
        self.begin_engine_turn_with_transcript(conversation_id, auto_confirm, None)
    }

    /// Start a pass over the messages after the conversation's engine cursor,
    /// restricted to `valid_ids` — the message ids of the conversation's
    /// currently saved transcript. Messages that were edited away or replaced
    /// by regeneration stay in the immutable evidence table, but are ignored
    /// here so the engine never extracts from discarded branches.
    pub fn begin_engine_turn_for_transcript(
        &mut self,
        conversation_id: &str,
        auto_confirm: bool,
        valid_ids: &HashSet<String>,
    ) -> Result<EngineStep, LedgerError> {
        self.begin_engine_turn_with_transcript(conversation_id, auto_confirm, Some(valid_ids))
    }

    fn begin_engine_turn_with_transcript(
        &mut self,
        conversation_id: &str,
        auto_confirm: bool,
        valid_ids: Option<&HashSet<String>>,
    ) -> Result<EngineStep, LedgerError> {
        if conversation_id.trim().is_empty() {
            return Err(LedgerError::InvalidInput(
                "conversation_id must not be empty".into(),
            ));
        }
        // Ensure the conversation exists so a typo/purged id is still NotFound.
        let snapshot = self.conversation_evidence(conversation_id)?;
        let _ = snapshot;
        let cursor = self.engine_cursor_rowid(conversation_id)?;
        let mut rows = self.engine_rows_after(conversation_id, cursor)?;
        if let Some(valid) = valid_ids {
            rows.retain(|m| valid.contains(&m.message_id));
        }
        if rows.is_empty() {
            return Ok(done_step(0));
        }
        // Only complete turns are processed. On the host path (`valid_ids` is
        // given), a pending slice without any assistant — a trailing user
        // message whose reply has not been ingested yet (e.g. the next turn was
        // saved mid-stream while this pass was queued) — waits for a later pass
        // without advancing the cursor. Raw user-evidence callers keep the
        // legacy fallback and process the last pending row.
        let end_idx = match rows.iter().rposition(|m| m.role == "assistant") {
            Some(idx) => idx,
            None if valid_ids.is_some() => return Ok(done_step(0)),
            None => rows.len() - 1,
        };
        let boundary_rowid = rows[end_idx].rowid;
        // Regeneration keeps the user message id (behind the cursor) and
        // appends a new assistant reply after it; pair that reply with the
        // latest valid user turn so it is not skipped as an assistant-only
        // slice.
        let mut turn_rows: Vec<EngineRow> = rows[..=end_idx].to_vec();
        if valid_ids.is_some() && !turn_rows.iter().any(|m| m.role == "user") {
            if let Some(user_row) =
                self.engine_last_user_row_at_or_before(conversation_id, cursor, valid_ids)?
            {
                turn_rows.insert(0, user_row);
            }
        }
        let turn: Vec<TurnMessage> = turn_rows
            .iter()
            .filter(|m| {
                (m.role == "user" || m.role == "assistant")
                    && !m.message_id.is_empty()
                    && m.message_id != "streaming"
                    && !m.content.trim().is_empty()
            })
            .map(|m| TurnMessage {
                id: m.message_id.clone(),
                role: m.role.clone(),
                text: m.content.clone(),
            })
            .collect();
        if turn.is_empty() {
            self.advance_engine_cursor(conversation_id, boundary_rowid)?;
            return Ok(done_step(0));
        }
        let user_text = turn
            .iter()
            .filter(|m| m.role == "user")
            .map(|m| m.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !should_run_pipeline_text(&user_text) {
            self.advance_engine_cursor(conversation_id, boundary_rowid)?;
            return Ok(done_step(0));
        }
        let allowed_ids: HashSet<String> = turn.iter().map(|m| m.id.clone()).collect();
        let user_ids: HashSet<String> = turn
            .iter()
            .filter(|m| m.role == "user")
            .map(|m| m.id.clone())
            .collect();
        let run = TurnRun {
            conversation_id: conversation_id.to_string(),
            cursor_target: boundary_rowid,
            turn,
            allowed_ids,
            user_ids,
            auto_confirm,
            stage: Stage::Gatekeeper,
            saved: 0,
            events: Vec::new(),
            existing: Vec::new(),
            threads: Vec::new(),
        };
        let job = gatekeeper_job(&run);
        let run_id = Uuid::now_v7().to_string();
        self.engine_runs.insert(run_id.clone(), run);
        Ok(EngineStep {
            run_id: Some(run_id),
            job: Some(job),
            saved: 0,
            done: false,
        })
    }

    fn complete_engine_run(&self, run: &TurnRun) -> Result<(), LedgerError> {
        if run.cursor_target > 0 {
            self.advance_engine_cursor(&run.conversation_id, run.cursor_target)?;
        }
        Ok(())
    }

    /// Feed the raw text produced for the current job. Returns either the next
    /// job in the same run or a done step. Validation and persistence happen
    /// inside the ledger; malformed model output fails closed and never blocks
    /// later stages.
    pub fn advance_engine_turn(
        &mut self,
        run_id: &str,
        output: &str,
    ) -> Result<EngineStep, LedgerError> {
        let mut run = self
            .engine_runs
            .remove(run_id)
            .ok_or_else(|| LedgerError::NotFound(format!("engine run {run_id}")))?;
        match run.stage {
            Stage::Gatekeeper => {
                if parse_gatekeeper(output) {
                    run.stage = Stage::EventExtract;
                    let job = event_extract_job(&run);
                    let saved = run.saved;
                    self.engine_runs.insert(run_id.to_string(), run);
                    return Ok(job_step(run_id, job, saved));
                }
                run.stage = Stage::ThreadDigest;
                if let Some(job) = self.prepare_thread_digest(&mut run)? {
                    let saved = run.saved;
                    self.engine_runs.insert(run_id.to_string(), run);
                    return Ok(job_step(run_id, job, saved));
                }
                self.complete_engine_run(&run)?;
                Ok(done_step(run.saved))
            }
            Stage::EventExtract => {
                let mut parsed: Vec<ExtractedEvent> = parse_event_items(output, &run.allowed_ids)
                    .into_iter()
                    .filter(|item| is_memory_content_allowed(&item.content))
                    .map(|item| ExtractedEvent {
                        content: item.content,
                        evidence: item.evidence,
                        event_id: None,
                    })
                    .collect();
                for event in &mut parsed {
                    match self.propose_event(crate::domain::EventInput {
                        content: event.content.clone(),
                        scope: None,
                        occurred_at: None,
                        evidence_ids: event.evidence.clone(),
                    }) {
                        Ok(crate::domain::ProposeEventOutcome::Created { event_id }) => {
                            event.event_id = Some(event_id);
                        }
                        Ok(crate::domain::ProposeEventOutcome::Duplicate { existing_event_id }) => {
                            event.event_id = Some(existing_event_id);
                        }
                        Err(_) => event.event_id = None,
                    }
                }
                run.events = parsed
                    .into_iter()
                    .filter(|event| event.event_id.is_some())
                    .collect();
                if run.events.is_empty() {
                    run.stage = Stage::ThreadDigest;
                    if let Some(job) = self.prepare_thread_digest(&mut run)? {
                        let saved = run.saved;
                        self.engine_runs.insert(run_id.to_string(), run);
                        return Ok(job_step(run_id, job, saved));
                    }
                    self.complete_engine_run(&run)?;
                    return Ok(done_step(run.saved));
                }
                run.existing = self.active_viewpoints()?;
                run.stage = Stage::SmartAdd;
                let job = smart_add_job(&run);
                let saved = run.saved;
                self.engine_runs.insert(run_id.to_string(), run);
                Ok(job_step(run_id, job, saved))
            }
            Stage::SmartAdd => {
                let actions =
                    normalize_actions(parse_actions(output), run.events.len(), run.existing.len());
                if !actions.is_empty() {
                    self.apply_smart_add(&mut run, &actions)?;
                }
                run.stage = Stage::ThreadDigest;
                if let Some(job) = self.prepare_thread_digest(&mut run)? {
                    let saved = run.saved;
                    self.engine_runs.insert(run_id.to_string(), run);
                    return Ok(job_step(run_id, job, saved));
                }
                self.complete_engine_run(&run)?;
                Ok(done_step(run.saved))
            }
            Stage::ThreadDigest => {
                let decisions = parse_thread_decisions(output, &run.allowed_ids, run.threads.len());
                self.apply_thread_decisions(&mut run, &decisions);
                self.complete_engine_run(&run)?;
                Ok(done_step(run.saved))
            }
        }
    }

    /// Drop an in-flight run (host abort / timeout). Committed stages remain.
    pub fn cancel_engine_turn(&mut self, run_id: &str) -> bool {
        self.engine_runs.remove(run_id).is_some()
    }

    fn active_viewpoints(&self) -> Result<Vec<ExistingViewpoint>, LedgerError> {
        let list = self.list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Active),
            kind: Some(MemoryKind::Viewpoint),
            limit: Some(200),
            ..Default::default()
        })?;
        Ok(list
            .into_iter()
            .map(|m| ExistingViewpoint {
                id: m.memory_id,
                content: m.content,
                version: m.version,
                user_explicit: m.user_explicit,
                actor: m.established_actor,
            })
            .collect())
    }

    fn prepare_thread_digest(&self, run: &mut TurnRun) -> Result<Option<EngineJob>, LedgerError> {
        let list = self.list_memories(ListMemoriesQuery {
            status: Some(MemoryStatus::Active),
            kind: Some(MemoryKind::Thread),
            limit: Some(200),
            ..Default::default()
        })?;
        run.threads = list
            .into_iter()
            .filter(|m| m.thread_state != Some(ThreadState::Resolved))
            .map(|m| ExistingThread {
                id: m.memory_id,
                version: m.version,
                content: m.content,
                topic: m.topic,
                open_question: m.open_question,
                thread_state: m.thread_state,
            })
            .collect();
        Ok(Some(thread_digest_job(run)))
    }

    fn apply_smart_add(
        &mut self,
        run: &mut TurnRun,
        actions: &[NormalizedAction],
    ) -> Result<(), LedgerError> {
        for action in actions {
            let Some(event) = run.events.get(action.index).cloned() else {
                continue;
            };
            let event_id = event.event_id.clone();
            let event_ids: Vec<String> = event_id.into_iter().collect();
            let raw_content = action.content.clone().unwrap_or_default();
            let content = if raw_content.trim().is_empty() {
                event.content.clone()
            } else {
                raw_content.trim().to_string()
            };
            if action.action == "SKIP" {
                continue;
            }
            let target = action.target.and_then(|idx| run.existing.get(idx).cloned());
            let evidence = if event.evidence.is_empty() {
                run.user_ids.iter().cloned().collect::<Vec<_>>()
            } else {
                event.evidence.clone()
            };
            if !is_memory_content_allowed(&content) {
                continue;
            }
            match action.action.as_str() {
                "NEW" => {
                    let outcome = self.propose_memory_linked(
                        CandidateInput {
                            content,
                            scope: None,
                            valid_from: None,
                            valid_to: None,
                            confidence: Some(0.5),
                            evidence_ids: evidence,
                            relations: Vec::new(),
                            kind: MemoryKind::Viewpoint,
                            thread_state: None,
                            open_question: None,
                            topic: None,
                        },
                        event_ids,
                        run.auto_confirm,
                    );
                    if let Ok(crate::domain::ProposeOutcome::Created { .. }) = outcome {
                        run.saved += 1;
                    }
                }
                "SUPPORT" => {
                    let Some(target) = target else { continue };
                    let outcome = self.propose_memory_linked(
                        CandidateInput {
                            content,
                            scope: None,
                            valid_from: None,
                            valid_to: None,
                            confidence: None,
                            evidence_ids: evidence,
                            relations: vec![crate::domain::RelationHint {
                                target_memory_id: target.id,
                                kind: RelationKind::Supports,
                            }],
                            kind: MemoryKind::Viewpoint,
                            thread_state: None,
                            open_question: None,
                            topic: None,
                        },
                        event_ids,
                        false,
                    );
                    if let Ok(crate::domain::ProposeOutcome::Reinforced { .. }) = outcome {
                        run.saved += 1;
                    }
                }
                "CONTRADICT" => {
                    let Some(target) = target else { continue };
                    let target_confirmed = target.user_explicit || target.actor == Actor::User;
                    if !target_confirmed {
                        // Automatic extraction is inference-only: it may
                        // replace another inferred viewpoint, but never a
                        // statement the user explicitly confirmed. Citing a
                        // user message in `evidence` is not proof the user
                        // stated this contradicting claim.
                        let resolved = self.resolve_contradiction(
                            &target.id,
                            &content,
                            evidence,
                            event_ids,
                            Actor::Extracted,
                            Some(target.version),
                        );
                        if resolved.is_ok() {
                            run.saved += 1;
                        }
                    } else {
                        // Keep it as a pending conflict candidate instead of
                        // auto-resolving; the user resolves it explicitly.
                        let outcome = self.propose_memory_linked(
                            CandidateInput {
                                content,
                                scope: None,
                                valid_from: None,
                                valid_to: None,
                                confidence: None,
                                evidence_ids: evidence,
                                relations: vec![crate::domain::RelationHint {
                                    target_memory_id: target.id,
                                    kind: crate::domain::RelationKind::Contradicts,
                                }],
                                kind: MemoryKind::Viewpoint,
                                thread_state: None,
                                open_question: None,
                                topic: None,
                            },
                            event_ids,
                            false,
                        );
                        if let Ok(crate::domain::ProposeOutcome::Created { .. }) = outcome {
                            run.saved += 1;
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn apply_thread_decisions(&mut self, run: &mut TurnRun, decisions: &[ThreadDecision]) {
        for decision in decisions {
            if decision.action == "SKIP" {
                continue;
            }
            let evidence = decision.evidence.clone();
            match decision.action.as_str() {
                "NEW" => {
                    let content = decision.content.clone().unwrap_or_default();
                    let topic = decision.topic.clone().unwrap_or_default();
                    let open_question = decision.open_question.clone().unwrap_or_default();
                    let confidence = decision.confidence.unwrap_or(0.7).clamp(0.4, 1.0);
                    let state = match decision.state {
                        Some(ThreadState::Paused) => ThreadState::Paused,
                        _ => ThreadState::Open,
                    };
                    if let Ok(crate::domain::ProposeOutcome::Created { .. }) = self
                        .propose_memory_linked(
                            CandidateInput {
                                content,
                                scope: None,
                                valid_from: None,
                                valid_to: None,
                                confidence: Some(confidence),
                                evidence_ids: evidence,
                                relations: Vec::new(),
                                kind: MemoryKind::Thread,
                                thread_state: Some(state),
                                open_question: Some(open_question),
                                topic: Some(topic),
                            },
                            Vec::new(),
                            true,
                        )
                    {
                        run.saved += 1;
                    }
                }
                "RESOLVE" | "UPDATE" => {
                    let Some(idx) = decision.target else { continue };
                    let Some(thread) = run.threads.get(idx).cloned() else {
                        continue;
                    };
                    if decision.action == "RESOLVE" {
                        if self
                            .update_thread(
                                &thread.id,
                                ThreadUpdateInput {
                                    content: None,
                                    thread_state: Some(ThreadState::Resolved),
                                    open_question: None,
                                    topic: None,
                                    occurrence_delta: 0,
                                    evidence_ids: evidence,
                                },
                                Actor::Extracted,
                                Some(thread.version),
                            )
                            .is_ok()
                        {
                            run.saved += 1;
                        }
                        continue;
                    }
                    let state = match decision.state {
                        Some(ThreadState::Resolved) => ThreadState::Resolved,
                        Some(ThreadState::Paused) => ThreadState::Paused,
                        _ => ThreadState::Open,
                    };
                    if self
                        .update_thread(
                            &thread.id,
                            ThreadUpdateInput {
                                content: decision.content.clone(),
                                thread_state: Some(state),
                                open_question: decision.open_question.clone(),
                                topic: decision.topic.clone(),
                                occurrence_delta: 1,
                                evidence_ids: evidence,
                            },
                            Actor::Extracted,
                            Some(thread.version),
                        )
                        .is_ok()
                    {
                        run.saved += 1;
                    }
                }
                _ => {}
            }
        }
    }
}

fn done_step(saved: usize) -> EngineStep {
    EngineStep {
        run_id: None,
        job: None,
        saved,
        done: true,
    }
}

fn job_step(run_id: &str, job: EngineJob, saved: usize) -> EngineStep {
    EngineStep {
        run_id: Some(run_id.to_string()),
        job: Some(job),
        saved,
        done: false,
    }
}

fn fill_prompt(template: &str, vars: &[(&str, &str)]) -> String {
    let mut out = template.to_string();
    for (key, value) in vars {
        out = out.replace(&format!("{{{{{key}}}}}"), value);
    }
    out
}

fn truncate_tail(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    chars[chars.len() - max_chars..].iter().collect()
}

fn plain_conversation(turn: &[TurnMessage]) -> String {
    let text = turn
        .iter()
        .map(|m| format!("{}: {}", m.role, m.text))
        .collect::<Vec<_>>()
        .join("\n");
    truncate_tail(&text, 12000)
}

fn labelled_conversation(turn: &[TurnMessage]) -> String {
    let text = turn
        .iter()
        .map(|m| format!("[{}] {}: {}", m.id, m.role, m.text))
        .collect::<Vec<_>>()
        .join("\n");
    truncate_tail(&text, 12000)
}

fn gatekeeper_job(run: &TurnRun) -> EngineJob {
    EngineJob {
        label: "memory-gatekeeper".into(),
        prompt: fill_prompt(
            GATEKEEPER_PROMPT,
            &[("conversation", &plain_conversation(&run.turn))],
        ),
        max_tokens: 256,
        reasoning_off: true,
    }
}

fn event_extract_job(run: &TurnRun) -> EngineJob {
    EngineJob {
        label: "memory-extract".into(),
        prompt: fill_prompt(
            EVENT_EXTRACT_PROMPT,
            &[("conversation", &labelled_conversation(&run.turn))],
        ),
        max_tokens: 1024,
        reasoning_off: true,
    }
}

fn smart_add_job(run: &TurnRun) -> EngineJob {
    let entries = run
        .existing
        .iter()
        .enumerate()
        .map(|(i, m)| serde_json::json!({"i": i, "content": m.content}))
        .collect::<Vec<_>>();
    let items = run
        .events
        .iter()
        .enumerate()
        .map(|(i, e)| serde_json::json!({"index": i, "content": e.content}))
        .collect::<Vec<_>>();
    let entries_text = Value::Array(entries).to_string();
    let items_text = Value::Array(items).to_string();
    EngineJob {
        label: "memory-smart-add".into(),
        prompt: fill_prompt(
            SMART_ADD_PROMPT,
            &[("entriesText", &entries_text), ("itemsText", &items_text)],
        ),
        max_tokens: 1024,
        reasoning_off: true,
    }
}

fn thread_digest_job(run: &TurnRun) -> EngineJob {
    let threads = run
        .threads
        .iter()
        .enumerate()
        .map(|(i, t)| {
            serde_json::json!({
                "i": i,
                "id": t.id,
                "version": t.version,
                "content": t.content,
                "topic": t.topic.clone().unwrap_or_default(),
                "open_question": t.open_question.clone().unwrap_or_default(),
                "thread_state": t.thread_state.unwrap_or(ThreadState::Open).as_str(),
            })
        })
        .collect::<Vec<_>>();
    let threads_text = Value::Array(threads).to_string();
    EngineJob {
        label: "memory-thread".into(),
        prompt: fill_prompt(
            THREAD_DIGEST_PROMPT,
            &[
                ("threadsText", &threads_text),
                ("conversation", &labelled_conversation(&run.turn)),
            ],
        ),
        max_tokens: 1024,
        reasoning_off: true,
    }
}

// ---------------------------------------------------------------------------
// Policy guards (moved from the TypeScript host)
// ---------------------------------------------------------------------------

pub fn should_run_pipeline_text(user_text: &str) -> bool {
    let trimmed = user_text.trim();
    if trimmed.chars().count() < 4 {
        return false;
    }
    let lower = trimmed
        .trim_end_matches(|c: char| {
            c.is_whitespace() || matches!(c, '。' | '.' | '!' | '！' | '?' | '？' | '~' | '～')
        })
        .to_lowercase();
    const ACKS: [&str; 18] = [
        "嗯",
        "嗯嗯",
        "哦",
        "好",
        "好的",
        "好滴",
        "行",
        "谢谢",
        "收到",
        "继续",
        "可以",
        "是",
        "是的",
        "ok",
        "okay",
        "thanks",
        "thank you",
        "好的谢谢",
    ];
    if ACKS.contains(&lower.as_str()) {
        return false;
    }
    let ha_count = lower.chars().filter(|c| *c == '哈').count();
    !(ha_count >= 2 && ha_count == lower.chars().count())
}

fn has_control_chars(text: &str) -> bool {
    text.chars().any(|ch| {
        let code = ch as u32;
        (code < 0x20 && ch != '\t' && ch != '\n' && ch != '\r') || code == 0x7f
    })
}

fn has_unsafe_memory_text(text: &str) -> bool {
    if text.chars().any(|c| matches!(c, '<' | '>' | '`')) {
        return true;
    }
    if text.chars().any(|c| {
        let code = c as u32;
        (0x200b..=0x200f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || code == 0x2060
            || code == 0xfeff
    }) {
        return true;
    }
    let lower = text.to_lowercase();
    if lower.contains("://")
        || lower.contains("/users/")
        || lower.contains("/home/")
        || lower.contains("c:\\")
    {
        return true;
    }
    // Windows drive paths like d:\...
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(2) {
        if bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/')
        {
            return true;
        }
    }
    // email-like tokens
    for token in lower.split_whitespace() {
        if let Some(at) = token.find('@') {
            if at > 0 && token[at + 1..].contains('.') {
                return true;
            }
        }
    }
    // sk-... API keys
    if let Some(pos) = lower.find("sk-") {
        let tail = &lower[pos + 3..];
        if tail
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .count()
            >= 4
        {
            return true;
        }
    }
    const SECRET_EN: [&str; 9] = [
        "password",
        "passwd",
        "api_key",
        "api key",
        "api-key",
        "access_key",
        "access key",
        "private key",
        "authorization",
    ];
    for key in SECRET_EN {
        if let Some(pos) = lower.find(key) {
            let tail = lower[pos + key.len()..].trim_start();
            if tail.starts_with(':')
                || tail.starts_with('=')
                || tail.starts_with("is ")
                || tail.starts_with("是")
                || tail.starts_with("为")
            {
                return true;
            }
        }
    }
    for key in ["bearer ", "secret", "cookie", "token"] {
        if let Some(pos) = lower.find(key) {
            let tail = lower[pos + key.len()..].trim_start();
            if tail.starts_with(':')
                || tail.starts_with('：')
                || tail.starts_with('=')
                || tail.starts_with("is ")
                || tail.starts_with("是")
                || tail.starts_with("为")
                || (key == "bearer " && !tail.is_empty())
            {
                return true;
            }
        }
    }
    const SECRET_ZH: [&str; 7] = [
        "密码",
        "口令",
        "密钥",
        "私钥",
        "访问凭据",
        "身份证",
        "银行卡",
    ];
    for key in SECRET_ZH {
        if let Some(pos) = text.find(key) {
            let tail = text[pos + key.len()..].trim_start();
            if tail.starts_with('是')
                || tail.starts_with('为')
                || tail.starts_with(':')
                || tail.starts_with('：')
            {
                // "密码学" is a benign academic term, mirroring the TS guard.
                if key == "密码" && tail.starts_with('学') {
                    continue;
                }
                return true;
            }
        }
    }
    if let Some(pos) = text.find("令牌") {
        let tail = text[pos + "令牌".len()..].trim_start();
        if tail.starts_with('是')
            || tail.starts_with('为')
            || tail.starts_with(':')
            || tail.starts_with('：')
        {
            return true;
        }
    }
    false
}

const TRANSIENT_TASK_TERMS: [&str; 13] = [
    "待办事项",
    "待办清单",
    "任务进度",
    "执行进度",
    "执行状态",
    "下一步计划",
    "尚未完成",
    "未完成的任务",
    "remaining task",
    "remaining item",
    "task progress",
    "task status",
    "in-progress",
];

/// Conservative post-extraction guard for viewpoints/events.
pub fn is_memory_content_allowed(content: &str) -> bool {
    let text = content.trim();
    let len = text.chars().count();
    if !(2..=1000).contains(&len) {
        return false;
    }
    if has_control_chars(text) || has_unsafe_memory_text(text) {
        return false;
    }
    let lower = text.to_lowercase();
    !(lower.contains("in progress") || TRANSIENT_TASK_TERMS.iter().any(|term| lower.contains(term)))
}

/// Threads may describe unfinished work; only unsafe content is blocked.
pub fn is_thread_content_allowed(content: &str) -> bool {
    let text = content.trim();
    let len = text.chars().count();
    if !(2..=1000).contains(&len) {
        return false;
    }
    !has_control_chars(text) && !has_unsafe_memory_text(text)
}

// ---------------------------------------------------------------------------
// Parsing (moved from the TypeScript host)
// ---------------------------------------------------------------------------

pub fn parse_gatekeeper(text: &str) -> bool {
    let lower = text.to_lowercase();
    let Some(start) = lower.find("<user_memory>") else {
        return false;
    };
    let rest = &lower[start + "<user_memory>".len()..];
    let value = rest.split("</user_memory>").next().unwrap_or("").trim();
    value == "true"
}

#[derive(Debug, Clone)]
struct ParsedEvent {
    content: String,
    evidence: Vec<String>,
}

fn parse_event_items(text: &str, allowed_ids: &HashSet<String>) -> Vec<ParsedEvent> {
    let Some(first) = text.find('{') else {
        return Vec::new();
    };
    let Some(last) = text.rfind('}') else {
        return Vec::new();
    };
    if last <= first {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&text[first..=last]) else {
        return Vec::new();
    };
    let Some(raw) = parsed.get("events").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out: Vec<ParsedEvent> = Vec::new();
    for item in raw {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let content = obj
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if content.chars().count() < 2 {
            continue;
        }
        let evidence: Vec<String> = obj
            .get("evidence")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty() && allowed_ids.contains(*id))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if evidence.is_empty() {
            continue;
        }
        if out.iter().any(|existing| existing.content == content) {
            continue;
        }
        out.push(ParsedEvent {
            content: content.to_string(),
            evidence,
        });
        if out.len() >= 8 {
            break;
        }
    }
    out
}

#[derive(Debug, Clone)]
struct RawAction {
    index: Option<i64>,
    action: String,
    target: Option<i64>,
    content: Option<String>,
}

fn parse_actions(text: &str) -> Vec<RawAction> {
    let Some(first) = text.find('[') else {
        return Vec::new();
    };
    let Some(last) = text.rfind(']') else {
        return Vec::new();
    };
    if last <= first {
        return Vec::new();
    }
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text[first..=last]) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let index = obj.get("index").and_then(Value::as_i64);
        let action = obj
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_uppercase();
        let target = obj.get("target").and_then(Value::as_i64);
        let content = obj
            .get("content")
            .and_then(Value::as_str)
            .map(str::to_string);
        out.push(RawAction {
            index,
            action,
            target,
            content,
        });
    }
    out
}

#[derive(Debug, Clone)]
struct NormalizedAction {
    index: usize,
    action: String,
    target: Option<usize>,
    content: Option<String>,
}

fn normalize_actions(
    decisions: Vec<RawAction>,
    item_count: usize,
    entry_count: usize,
) -> Vec<NormalizedAction> {
    if item_count == 0 {
        return Vec::new();
    }
    let candidates: Vec<RawAction> = decisions
        .into_iter()
        .filter(|d| d.index.is_some())
        .collect();
    // Detect a complete exact 1..=item_count permutation separately; a sparse
    // or ambiguous reply is left as-is instead of shifting the wrong item.
    let looks_one_based = item_count > 1
        && candidates.len() == item_count
        && candidates
            .iter()
            .all(|d| d.index.is_some_and(|i| i >= 1 && i <= item_count as i64))
        && {
            let mut seen = HashSet::new();
            candidates.iter().all(|d| seen.insert(d.index.unwrap_or(0)))
        };
    if looks_one_based {
        return candidates
            .into_iter()
            .filter_map(|d| {
                let index = d.index?;
                if index < 1 || index > item_count as i64 {
                    return None;
                }
                let target = d.target.and_then(|t| {
                    if t >= 1 && t <= entry_count as i64 {
                        Some((t - 1) as usize)
                    } else {
                        None
                    }
                });
                Some(NormalizedAction {
                    index: (index - 1) as usize,
                    action: d.action,
                    target,
                    content: d.content,
                })
            })
            .collect();
    }
    candidates
        .into_iter()
        .filter_map(|d| {
            let index = d.index?;
            if index < 0 || index >= item_count as i64 {
                return None;
            }
            let target = d.target.and_then(|t| {
                if t >= 0 && t < entry_count as i64 {
                    Some(t as usize)
                } else {
                    None
                }
            });
            Some(NormalizedAction {
                index: index as usize,
                action: d.action,
                target,
                content: d.content,
            })
        })
        .collect()
}

#[derive(Debug, Clone)]
struct ThreadDecision {
    action: String,
    target: Option<usize>,
    content: Option<String>,
    topic: Option<String>,
    open_question: Option<String>,
    state: Option<ThreadState>,
    confidence: Option<f64>,
    evidence: Vec<String>,
}

fn parse_thread_decisions(
    text: &str,
    allowed_ids: &HashSet<String>,
    thread_count: usize,
) -> Vec<ThreadDecision> {
    let Some(first) = text.find('{') else {
        return Vec::new();
    };
    let Some(last) = text.rfind('}') else {
        return Vec::new();
    };
    if last <= first {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&text[first..=last]) else {
        return Vec::new();
    };
    let Some(raw) = parsed.get("threads").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in raw {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let action = obj
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_uppercase();
        if !["NEW", "UPDATE", "RESOLVE", "SKIP"].contains(&action.as_str()) {
            continue;
        }
        let evidence: Vec<String> = obj
            .get("evidence")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty() && allowed_ids.contains(*id))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if action != "SKIP" && action != "RESOLVE" && evidence.is_empty() {
            continue;
        }
        let content = obj
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let topic = obj
            .get("topic")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let open_question = obj
            .get("open_question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let state = obj
            .get("state")
            .and_then(Value::as_str)
            .map(str::trim)
            .and_then(|s| match s.to_lowercase().as_str() {
                "open" => Some(ThreadState::Open),
                "paused" => Some(ThreadState::Paused),
                "resolved" => Some(ThreadState::Resolved),
                _ => None,
            });
        let target = match obj.get("target").and_then(Value::as_i64) {
            Some(t) if t >= 0 && (t as usize) < thread_count => Some(t as usize),
            _ => None,
        };
        if (action == "NEW" || action == "UPDATE")
            && (content.is_none() || topic.is_none() || open_question.is_none())
        {
            continue;
        }
        if (action == "RESOLVE" || action == "UPDATE") && target.is_none() {
            continue;
        }
        if content
            .as_deref()
            .is_some_and(|c| !is_thread_content_allowed(c))
        {
            continue;
        }
        if topic
            .as_deref()
            .is_some_and(|c| !is_thread_content_allowed(c))
        {
            continue;
        }
        if open_question
            .as_deref()
            .is_some_and(|c| !is_thread_content_allowed(c))
        {
            continue;
        }
        let confidence = obj
            .get("confidence")
            .and_then(Value::as_f64)
            .filter(|c| c.is_finite());
        out.push(ThreadDecision {
            action,
            target,
            content,
            topic,
            open_question,
            state,
            confidence,
            evidence,
        });
        if out.len() >= 3 {
            break;
        }
    }
    out
}
