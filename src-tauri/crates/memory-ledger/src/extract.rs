use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::domain::CandidateInput;

/// One immutable evidence message as read back from the conversation layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EvidenceMessage {
    pub message_id: String,
    pub conversation_id: String,
    pub turn_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub tool_calls: Option<Value>,
    #[serde(default)]
    pub tool_results: Option<Value>,
    pub created_at: DateTime<Utc>,
}

/// Read-only view of a conversation's evidence, handed to host-side extractors.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversationSnapshot {
    pub conversation_id: String,
    pub messages: Vec<EvidenceMessage>,
}

#[derive(Debug, Error)]
#[error("extractor error: {0}")]
pub struct ExtractorError(pub String);

impl ExtractorError {
    pub fn new(message: impl Into<String>) -> Self {
        ExtractorError(message.into())
    }
}

/// Host-supplied extraction boundary. The ledger never calls an LLM and ships
/// no default implementation; the host feeds the returned candidates to
/// [`crate::Ledger::propose_memory`], which always records them as candidates.
pub trait Extractor: Send + Sync {
    fn extract(
        &self,
        conversation: &ConversationSnapshot,
    ) -> Result<Vec<CandidateInput>, ExtractorError>;
}
