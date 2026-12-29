use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::LedgerError;

/// Scope in which a memory applies.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum Scope {
    #[default]
    Global,
    Project(String),
    Conversation(String),
    Topic(String),
}

impl Scope {
    pub fn kind(&self) -> &'static str {
        match self {
            Scope::Global => "global",
            Scope::Project(_) => "project",
            Scope::Conversation(_) => "conversation",
            Scope::Topic(_) => "topic",
        }
    }

    pub fn key(&self) -> Option<&str> {
        match self {
            Scope::Global => None,
            Scope::Project(k) | Scope::Conversation(k) | Scope::Topic(k) => Some(k),
        }
    }

    pub fn from_parts(kind: &str, key: Option<&str>) -> Result<Self, LedgerError> {
        match (kind, key) {
            ("global", _) => Ok(Scope::Global),
            ("project", Some(k)) => Ok(Scope::Project(k.to_string())),
            ("conversation", Some(k)) => Ok(Scope::Conversation(k.to_string())),
            ("topic", Some(k)) => Ok(Scope::Topic(k.to_string())),
            _ => Err(LedgerError::Storage(format!(
                "invalid scope row: kind={kind} key={key:?}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Actor {
    User,
    AgentTool,
    Extracted,
    System,
}

impl Actor {
    pub fn rank(self) -> u8 {
        match self {
            Actor::User => 3,
            Actor::AgentTool => 2,
            Actor::Extracted => 1,
            Actor::System => 0,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Actor::User => "user",
            Actor::AgentTool => "agent_tool",
            Actor::Extracted => "extracted",
            Actor::System => "system",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "user" => Ok(Actor::User),
            "agent_tool" => Ok(Actor::AgentTool),
            "extracted" => Ok(Actor::Extracted),
            "system" => Ok(Actor::System),
            _ => Err(LedgerError::Storage(format!("invalid actor: {s}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryStatus {
    Candidate,
    Active,
    Uncertain,
    Superseded,
    Archived,
    Forgotten,
}

impl MemoryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryStatus::Candidate => "candidate",
            MemoryStatus::Active => "active",
            MemoryStatus::Uncertain => "uncertain",
            MemoryStatus::Superseded => "superseded",
            MemoryStatus::Archived => "archived",
            MemoryStatus::Forgotten => "forgotten",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "candidate" => Ok(MemoryStatus::Candidate),
            "active" => Ok(MemoryStatus::Active),
            "uncertain" => Ok(MemoryStatus::Uncertain),
            "superseded" => Ok(MemoryStatus::Superseded),
            "archived" => Ok(MemoryStatus::Archived),
            "forgotten" => Ok(MemoryStatus::Forgotten),
            _ => Err(LedgerError::Storage(format!("invalid memory status: {s}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemoryKind {
    #[default]
    Viewpoint,
    Thread,
}

impl MemoryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryKind::Viewpoint => "viewpoint",
            MemoryKind::Thread => "thread",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "viewpoint" => Ok(MemoryKind::Viewpoint),
            "thread" => Ok(MemoryKind::Thread),
            _ => Err(LedgerError::Storage(format!("invalid memory kind: {s}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadState {
    Open,
    Paused,
    Resolved,
}

impl ThreadState {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadState::Open => "open",
            ThreadState::Paused => "paused",
            ThreadState::Resolved => "resolved",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "open" => Ok(ThreadState::Open),
            "paused" => Ok(ThreadState::Paused),
            "resolved" => Ok(ThreadState::Resolved),
            _ => Err(LedgerError::Storage(format!("invalid thread state: {s}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventAction {
    Propose,
    Activate,
    Revise,
    Reinforce,
    Contradict,
    /// Retire a viewpoint in favour of a newer one while keeping it in the
    /// recall pool as a low-confidence historical belief.
    Supersede,
    /// Bring a previously superseded viewpoint back to active (re-assertion).
    Revive,
    Archive,
    Restore,
    Forget,
    Purge,
}

impl EventAction {
    pub fn as_str(self) -> &'static str {
        match self {
            EventAction::Propose => "propose",
            EventAction::Activate => "activate",
            EventAction::Revise => "revise",
            EventAction::Reinforce => "reinforce",
            EventAction::Contradict => "contradict",
            EventAction::Supersede => "supersede",
            EventAction::Revive => "revive",
            EventAction::Archive => "archive",
            EventAction::Restore => "restore",
            EventAction::Forget => "forget",
            EventAction::Purge => "purge",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "propose" => Ok(EventAction::Propose),
            "activate" => Ok(EventAction::Activate),
            "revise" => Ok(EventAction::Revise),
            "reinforce" => Ok(EventAction::Reinforce),
            "contradict" => Ok(EventAction::Contradict),
            "supersede" => Ok(EventAction::Supersede),
            "revive" => Ok(EventAction::Revive),
            "archive" => Ok(EventAction::Archive),
            "restore" => Ok(EventAction::Restore),
            "forget" => Ok(EventAction::Forget),
            "purge" => Ok(EventAction::Purge),
            _ => Err(LedgerError::Storage(format!("invalid event action: {s}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelationKind {
    Supports,
    Contradicts,
    RelatedTo,
    Supersedes,
}

impl RelationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RelationKind::Supports => "supports",
            RelationKind::Contradicts => "contradicts",
            RelationKind::RelatedTo => "related_to",
            RelationKind::Supersedes => "supersedes",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "supports" => Ok(RelationKind::Supports),
            "contradicts" => Ok(RelationKind::Contradicts),
            "related_to" => Ok(RelationKind::RelatedTo),
            "supersedes" => Ok(RelationKind::Supersedes),
            _ => Err(LedgerError::Storage(format!("invalid relation kind: {s}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelationLink {
    pub target_memory_id: String,
    pub kind: RelationKind,
}

/// Link from a viewpoint (memory) to an event-layer node it was derived from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventLink {
    pub event_id: String,
    #[serde(default = "default_relation_kind")]
    pub kind: RelationKind,
}

fn default_relation_kind() -> RelationKind {
    RelationKind::Supports
}

/// One factual event extracted from conversation evidence (no judgements).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventNode {
    pub event_id: String,
    pub content: String,
    pub scope: Scope,
    pub occurred_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventInput {
    pub content: String,
    #[serde(default)]
    pub scope: Option<Scope>,
    #[serde(default)]
    pub occurred_at: Option<DateTime<Utc>>,
    /// Message ids quoted by this event. Must not be empty.
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ProposeEventOutcome {
    Created { event_id: String },
    Duplicate { existing_event_id: String },
}

/// Edge between a viewpoint and an event-layer node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryEventLink {
    pub memory_id: String,
    pub event_id: String,
    pub kind: RelationKind,
    pub reason: Option<String>,
    pub source_ids: Vec<String>,
    pub created_at: DateTime<Utc>,
}

/// Typed payload stored on a MemoryEvent. Every field needed to replay the
/// projection is captured here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventPayload {
    Propose {
        content: String,
        scope: Scope,
        valid_from: Option<DateTime<Utc>>,
        valid_to: Option<DateTime<Utc>>,
        confidence: f64,
        user_explicit: bool,
        #[serde(default)]
        relations: Vec<RelationLink>,
        /// Event-layer nodes this viewpoint was derived from.
        #[serde(default)]
        events: Vec<EventLink>,
        #[serde(default)]
        kind: MemoryKind,
        #[serde(default)]
        thread_state: Option<ThreadState>,
        #[serde(default)]
        open_question: Option<String>,
        #[serde(default)]
        topic: Option<String>,
    },
    Activate,
    Revise {
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        scope: Option<Scope>,
        #[serde(default)]
        valid_from: Option<DateTime<Utc>>,
        #[serde(default)]
        valid_to: Option<DateTime<Utc>>,
        #[serde(default)]
        confidence: Option<f64>,
        /// When this revision adopts a contradicting candidate, the candidate
        /// becomes a `supersedes` predecessor of the target.
        #[serde(default)]
        from_candidate_id: Option<String>,
        #[serde(default)]
        thread_state: Option<ThreadState>,
        #[serde(default)]
        open_question: Option<String>,
        #[serde(default)]
        topic: Option<String>,
        #[serde(default)]
        occurrence_delta: i64,
        #[serde(default)]
        events: Vec<EventLink>,
    },
    Reinforce {
        confidence_delta: f64,
        /// Event-layer nodes that corroborate the reinforced viewpoint.
        #[serde(default)]
        events: Vec<EventLink>,
    },
    Contradict {
        #[serde(default)]
        contradicting_memory_id: Option<String>,
    },
    Supersede {
        /// The newer viewpoint that replaces this one.
        superseded_by: String,
        /// Decayed confidence retained for the historical statement.
        confidence: f64,
    },
    Revive {
        /// Confidence restored when the old statement is re-asserted.
        confidence: f64,
        /// The re-assertion came from the user's own current statement.
        #[serde(default)]
        user_explicit: bool,
    },
    Archive,
    Restore,
    Forget,
    Purge,
}

/// A full ledger event row as read back from storage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventRecord {
    pub seq: i64,
    pub memory_id: String,
    pub action: EventAction,
    pub actor: Actor,
    pub source_ids: Vec<String>,
    pub reason: Option<String>,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
}

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct MessageInput {
    pub message_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub tool_calls: Option<Value>,
    #[serde(default)]
    pub tool_results: Option<Value>,
    #[serde(default)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IngestTurnInput {
    pub conversation_id: String,
    pub turn_id: String,
    pub messages: Vec<MessageInput>,
    #[serde(default)]
    pub started_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestResult {
    pub conversation_id: String,
    pub turn_id: String,
    pub inserted_messages: usize,
    pub existing_messages: usize,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RelationHint {
    pub target_memory_id: String,
    pub kind: RelationKind,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CandidateInput {
    pub content: String,
    #[serde(default)]
    pub scope: Option<Scope>,
    #[serde(default)]
    pub valid_from: Option<DateTime<Utc>>,
    #[serde(default)]
    pub valid_to: Option<DateTime<Utc>>,
    #[serde(default)]
    pub confidence: Option<f64>,
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub relations: Vec<RelationHint>,
    #[serde(default)]
    pub kind: MemoryKind,
    #[serde(default)]
    pub thread_state: Option<ThreadState>,
    #[serde(default)]
    pub open_question: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ThreadUpdateInput {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub thread_state: Option<ThreadState>,
    #[serde(default)]
    pub open_question: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub occurrence_delta: i64,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ProposeOutcome {
    Created {
        memory_id: String,
    },
    Reinforced {
        memory_ids: Vec<String>,
    },
    Duplicate {
        existing_memory_id: String,
    },
    /// Matches content the user explicitly forgot; extracted proposals must not
    /// silently re-learn it. An explicit user `Remember` can still recreate it.
    Forgotten {
        memory_id: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FeedbackInput {
    Remember {
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        candidate_id: Option<String>,
        #[serde(default)]
        scope: Option<Scope>,
        #[serde(default)]
        valid_from: Option<DateTime<Utc>>,
        #[serde(default)]
        valid_to: Option<DateTime<Utc>>,
        #[serde(default)]
        evidence_ids: Vec<String>,
    },
    Correct {
        target_memory_id: String,
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        from_candidate_id: Option<String>,
        #[serde(default)]
        scope: Option<Scope>,
        #[serde(default)]
        valid_from: Option<DateTime<Utc>>,
        #[serde(default)]
        valid_to: Option<DateTime<Utc>>,
    },
    Expire {
        target_memory_id: String,
    },
    Once {
        #[serde(default)]
        target_memory_id: Option<String>,
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        conversation_id: Option<String>,
        #[serde(default)]
        evidence_ids: Vec<String>,
    },
    Forget {
        target_memory_id: String,
    },
}

#[derive(Debug, Clone)]
pub struct LegacyMemoryInput {
    pub content: String,
    pub status: MemoryStatus,
    pub actor: Actor,
    pub user_explicit: bool,
    pub confidence: f64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryVersion {
    pub memory_id: String,
    pub version: i64,
    pub content: String,
    pub superseded: bool,
    pub created_at: DateTime<Utc>,
    pub created_event_seq: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ListMemoriesQuery {
    #[serde(default)]
    pub status: Option<MemoryStatus>,
    #[serde(default)]
    pub scope: Option<Scope>,
    #[serde(default)]
    pub kind: Option<MemoryKind>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemorySummary {
    pub memory_id: String,
    pub content: String,
    pub status: MemoryStatus,
    pub scope: Scope,
    pub valid_from: Option<DateTime<Utc>>,
    pub valid_to: Option<DateTime<Utc>>,
    pub confidence: f64,
    pub user_explicit: bool,
    pub established_actor: Actor,
    pub version: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub evidence_ids: Vec<String>,
    #[serde(default)]
    pub kind: MemoryKind,
    #[serde(default)]
    pub thread_state: Option<ThreadState>,
    #[serde(default)]
    pub open_question: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub occurrence_count: i64,
    #[serde(default)]
    pub last_active_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRelation {
    pub from_memory_id: String,
    pub to_memory_id: String,
    pub kind: RelationKind,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryDetail {
    pub memory: MemorySummary,
    pub versions: Vec<MemoryVersion>,
    pub evidence: Vec<EvidenceRef>,
    pub relations: Vec<MemoryRelation>,
    pub events: Vec<EventRecord>,
    /// Edges from this viewpoint to event-layer nodes.
    #[serde(default)]
    pub event_links: Vec<MemoryEventLink>,
    /// Event-layer nodes linked to this viewpoint, with their quoted evidence.
    #[serde(default)]
    pub event_nodes: Vec<EventNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedbackResult {
    pub memory_id: String,
    pub action: String,
    pub status: MemoryStatus,
    pub version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_candidate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_ids_remaining: Vec<String>,
    /// Set when a contradiction resolution supersedes an older viewpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_memory_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RecallContext {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub topics: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecallQuery {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub context: Option<RecallContext>,
    #[serde(default)]
    pub as_of: Option<DateTime<Utc>>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Host chat recall can include up to 3 high-trust user-explicit core
    /// viewpoints even when they do not lexically match the current question.
    #[serde(default)]
    pub include_core: Option<bool>,
}

/// Host-supplied query vector for hybrid lexical + semantic recall.
#[derive(Debug, Clone)]
pub struct SemanticQuery<'a> {
    pub embedding: &'a [f32],
    pub model: &'a str,
    pub threshold: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextItem {
    pub memory_id: String,
    pub content: String,
    pub scope: Scope,
    pub valid_from: Option<DateTime<Utc>>,
    pub valid_to: Option<DateTime<Utc>>,
    pub confidence: f64,
    pub user_explicit: bool,
    pub evidence_ids: Vec<String>,
    pub version: i64,
    #[serde(default)]
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub score: f64,
    #[serde(default)]
    pub kind: MemoryKind,
    #[serde(default)]
    pub thread_state: Option<ThreadState>,
    #[serde(default)]
    pub open_question: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub occurrence_count: i64,
    #[serde(default)]
    pub last_active_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub core: bool,
    /// Lifecycle status of this recalled item. `superseded` items stay in the
    /// pool as low-confidence historical beliefs and carry `superseded_by`.
    #[serde(default = "default_context_status")]
    pub status: MemoryStatus,
    #[serde(default)]
    pub superseded_by: Option<String>,
}

fn default_context_status() -> MemoryStatus {
    MemoryStatus::Active
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConflictItem {
    pub memory_id: String,
    pub content: String,
    pub status: MemoryStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opposing_memory_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opposing_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opposing_status: Option<MemoryStatus>,
    pub evidence_ids: Vec<String>,
    pub opposing_evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvidenceRef {
    pub message_id: String,
    pub conversation_id: String,
    pub turn_id: String,
    pub role: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

/// Event-layer node surfaced with its quoted original messages.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextEvent {
    pub event_id: String,
    pub content: String,
    pub scope: Scope,
    pub occurred_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub evidence_ids: Vec<String>,
    pub evidence: Vec<EvidenceRef>,
}

/// One version transition of a viewpoint since the recall `as_of` time.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewpointChange {
    pub memory_id: String,
    pub from_version: i64,
    pub to_version: i64,
    pub from_content: String,
    pub to_content: String,
    pub effective_at: DateTime<Utc>,
    pub reason: Option<String>,
    pub source_ids: Vec<String>,
    pub event_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmbeddingOwnerKind {
    Memory,
    Event,
}

impl EmbeddingOwnerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EmbeddingOwnerKind::Memory => "memory",
            EmbeddingOwnerKind::Event => "event",
        }
    }

    pub fn parse(s: &str) -> Result<Self, LedgerError> {
        match s {
            "memory" => Ok(EmbeddingOwnerKind::Memory),
            "event" => Ok(EmbeddingOwnerKind::Event),
            _ => Err(LedgerError::Storage(format!(
                "invalid embedding owner kind: {s}"
            ))),
        }
    }
}

/// One memory/event that still needs a vector for the given embedding model
/// (missing, stale content hash or wrong dimensions).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbeddingTarget {
    pub owner_kind: EmbeddingOwnerKind,
    pub owner_id: String,
    pub content: String,
    pub content_hash: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbeddingStats {
    pub model: String,
    pub memory_total: usize,
    pub memory_embedded: usize,
    pub event_total: usize,
    pub event_embedded: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextView {
    pub as_of: DateTime<Utc>,
    pub items: Vec<ContextItem>,
    pub conflicts: Vec<ConflictItem>,
    pub evidence: Vec<EvidenceRef>,
    /// Event-layer nodes linked to the returned viewpoints.
    #[serde(default)]
    pub events: Vec<ContextEvent>,
    /// Version transitions that happened after `as_of` (only when `as_of` was supplied).
    #[serde(default)]
    pub changes: Vec<ViewpointChange>,
    /// Prompt-ready `<user_profile>` block rendered by the ledger from this view.
    #[serde(default)]
    pub context_xml: String,
    /// Memory comprehension rules that always accompany `context_xml`.
    #[serde(default)]
    pub rules: String,
}

pub fn normalize_content(content: &str) -> String {
    content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
