//! Host-facing rendering of recalled memory context.
//!
//! The ledger owns both the structured [`ContextView`] and the prompt-ready
//! XML/rules, so hosts (and future projects) do not re-implement memory prompt
//! formatting. The model-facing text hard-caps quotes and keeps current facts
//! separate from low-confidence historical beliefs.

use crate::domain::{ContextItem, ContextView, MemoryKind, MemoryStatus, ThreadState};

/// Always-on memory comprehension rules (sent whenever memory is enabled).
pub const MEMORY_CONTEXT_RULES_ZH: &str = "你会收到 <user_profile> 中的 <user_memory> 条目，每条带 id、v（版本号）、date（最后更新日期）和 confidence（置信度）。
- 若收到 <open_threads>，其中是用户仍在延续的思考线索与未完成问题，带 state、topic、last_active 和 open_question。用户说“继续上次那个 / 接着聊 / 还没聊完”时优先从这些线索接上话题，再按需用历史对话工具补上下文；不要把它们当成已确认事实或长期偏好。
- 若收到 <former_memories>，里面是已被新说法取代的旧说法，明确标有 status=\"superseded\"、较低的 confidence、superseded_at（失效日期）和 superseded_by。它们留在回忆池里只用于理解变化、回答过去的问题（例如“我以前怎么想/为什么改主意”）或对比例子，绝不代表当前事实。回答当前状态时以 <user_memory> 为准，不要把旧说法当成现在仍然成立，也不要在无关回答里主动复述旧说法。
- 时间敏感的内容以当前时间为准；不要把较早 date 的记忆当成现在的状态，必要时说明它记于哪天。
- 每次回答前先阅读这份用户画像：与当前问题相关的条目要主动应用，尤其是用户偏好、常用术语、语气和长期约束。
- 不要让用户重复已经告诉过你的信息；记忆里没有的当前状态、时间敏感事实仍然要询问或说明不确定，不要从旧记忆推断。
- 不要在无关回答中主动宣称“我记得”或原样复述记忆；自然地按相关记忆执行即可。用户主动询问记忆时，可以基于画像如实概括相关内容。若用户明确否认或更新了某条记忆，以用户当前说法为准。
- 若上下文出现 <memory_conflicts>，其中列出的未确认候选或冲突条目尚未确认，不要当作事实；应说明存在不确定或冲突，并向用户确认。
- 未确认候选不会作为已确认事实自动注入；若出现在 <memory_conflicts> 中，只能视为待确认说法，不要替用户假装已经记住。";

pub fn memory_context_rules() -> &'static str {
    MEMORY_CONTEXT_RULES_ZH
}

pub fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn day(dt: chrono::DateTime<chrono::Utc>) -> String {
    dt.format("%Y-%m-%d").to_string()
}

fn render_active_item(item: &ContextItem) -> String {
    let date = format!(" date=\"{}\"", day(item.updated_at));
    format!(
        "<item id=\"{}\" v=\"{}\"{} confidence=\"{}\">{}</item>",
        escape_xml(&item.memory_id),
        item.version,
        date,
        item.confidence,
        escape_xml(&item.content)
    )
}

fn render_thread(item: &ContextItem) -> String {
    let last_active = item.last_active_at.unwrap_or(item.updated_at);
    let mut attrs = vec![
        format!("id=\"{}\"", escape_xml(&item.memory_id)),
        format!("v=\"{}\"", item.version),
        format!(
            "state=\"{}\"",
            escape_xml(item.thread_state.unwrap_or(ThreadState::Open).as_str())
        ),
    ];
    if let Some(topic) = &item.topic {
        attrs.push(format!("topic=\"{}\"", escape_xml(topic)));
    }
    attrs.push(format!("last_active=\"{}\"", day(last_active)));
    attrs.push(format!("confidence=\"{}\"", item.confidence));
    let question = item
        .open_question
        .as_ref()
        .map(|q| format!("\n<open_question>{}</open_question>", escape_xml(q)))
        .unwrap_or_default();
    format!(
        "<thread {}>{}{}</thread>",
        attrs.join(" "),
        escape_xml(&item.content),
        question
    )
}

fn render_former_item(item: &ContextItem) -> String {
    let mut attrs = vec![
        format!("id=\"{}\"", escape_xml(&item.memory_id)),
        format!("v=\"{}\"", item.version),
        "status=\"superseded\"".to_string(),
        format!(
            "date=\"{}\"",
            day(item.created_at.unwrap_or(item.updated_at))
        ),
        format!("confidence=\"{}\"", item.confidence),
    ];
    if let Some(valid_to) = item.valid_to {
        attrs.push(format!("superseded_at=\"{}\"", day(valid_to)));
    }
    if let Some(by) = &item.superseded_by {
        attrs.push(format!("superseded_by=\"{}\"", escape_xml(by)));
    }
    format!(
        "<item {}>{}</item>",
        attrs.join(" "),
        escape_xml(&item.content)
    )
}

/// Render a [`ContextView`] into the `<user_profile>` block injected into the
/// system prompt. Current facts, open threads, former beliefs and unresolved
/// conflicts are kept in separate blocks so the model can tell them apart.
pub fn render_recall_context(view: &ContextView) -> String {
    let mut blocks: Vec<String> = Vec::new();
    let is_thread = |item: &ContextItem| item.kind == MemoryKind::Thread;
    let is_former = |item: &ContextItem| item.status == MemoryStatus::Superseded;
    let viewpoints: Vec<&ContextItem> = view
        .items
        .iter()
        .filter(|item| !is_thread(item) && !is_former(item))
        .collect();
    let threads: Vec<&ContextItem> = view
        .items
        .iter()
        .filter(|item| is_thread(item) && !is_former(item))
        .collect();
    let former: Vec<&ContextItem> = view.items.iter().filter(|item| is_former(item)).collect();
    if !viewpoints.is_empty() {
        let items = viewpoints
            .iter()
            .map(|item| render_active_item(item))
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!(
            "<user_memory type=\"ledger\">\n{items}\n</user_memory>"
        ));
    }
    if !threads.is_empty() {
        let items = threads
            .iter()
            .map(|item| render_thread(item))
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!("<open_threads>\n{items}\n</open_threads>"));
    }
    if !former.is_empty() {
        let items = former
            .iter()
            .map(|item| render_former_item(item))
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!(
            "<former_memories note=\"已被取代的旧说法，仅用于理解变化或回答过去的问题，不代表当前事实\">\n{items}\n</former_memories>"
        ));
    }
    if !view.conflicts.is_empty() {
        let conflicts = view
            .conflicts
            .iter()
            .map(|conflict| {
                let opposing = conflict
                    .opposing_content
                    .as_ref()
                    .map(|content| format!("；对立说法：{}", escape_xml(content)))
                    .unwrap_or_default();
                format!(
                    "<conflict memory_id=\"{}\" status=\"{}\">{}{}</conflict>",
                    escape_xml(&conflict.memory_id),
                    conflict.status.as_str(),
                    escape_xml(&conflict.content),
                    opposing
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!(
            "<memory_conflicts>\n{conflicts}\n</memory_conflicts>"
        ));
    }
    if !view.changes.is_empty() {
        let changes = view
            .changes
            .iter()
            .map(|change| {
                let quotes = view
                    .evidence
                    .iter()
                    .filter(|r| change.source_ids.contains(&r.message_id))
                    .map(|r| {
                        let mut text: String = r.content.chars().take(120).collect();
                        if r.content.chars().count() > 120 {
                            text.push('…');
                        }
                        format!("{}: {}", r.role, text)
                    })
                    .collect::<Vec<_>>()
                    .join(" | ");
                let reason = change
                    .reason
                    .as_ref()
                    .map(|r| format!("；原因：{}", escape_xml(r)))
                    .unwrap_or_default();
                let quote_part = if quotes.is_empty() {
                    String::new()
                } else {
                    format!("；原文：{}", escape_xml(&quotes))
                };
                format!(
                    "<change memory_id=\"{}\" from_v=\"{}\" to_v=\"{}\" at=\"{}\">{} → {}{}{}</change>",
                    escape_xml(&change.memory_id),
                    change.from_version,
                    change.to_version,
                    escape_xml(&change.effective_at.to_rfc3339()),
                    escape_xml(&change.from_content),
                    escape_xml(&change.to_content),
                    reason,
                    quote_part
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        blocks.push(format!("<memory_changes>\n{changes}\n</memory_changes>"));
    }
    if blocks.is_empty() {
        String::new()
    } else {
        format!("<user_profile>\n{}\n</user_profile>", blocks.join("\n"))
    }
}

/// Build an engine-style model request for the optional L3 review narrative.
/// The prompt is hard-grounded in the structured timeline and its quotes.
pub fn narrative_prompt(timeline: &str) -> String {
    format!(
        "你是回忆叙述整理器。根据下面严格的时间线，用中文写一段克制的回顾叙述（200–400 字），说明：
1. 之前的观点是什么；2. 发生了什么事件或原话；3. 观点如何变成现在这样。
硬性规则：
- 只能使用时间线中明确给出的事实、日期、观点和原文；禁止补充时间线之外的原因、动机、评价或预测。
- 不要修改观点内容，不要编造没有出现过的日期或事件。
- 如果某个变化没有记录原因，就写“记录中没有说明原因”。
- 直接输出叙述正文，不要标题、不要 Markdown 列表、不要 JSON。

时间线：
{timeline}"
    )
}
