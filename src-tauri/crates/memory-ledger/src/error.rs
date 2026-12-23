use thiserror::Error;

#[derive(Debug, Error)]
pub enum LedgerError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("invalid transition: {0}")]
    InvalidTransition(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("duplicate memory content (existing {0})")]
    Duplicate(String),
    #[error("storage error: {0}")]
    Storage(String),
    #[error("serialization error: {0}")]
    Serialization(String),
}

impl LedgerError {
    /// Stable machine-readable error code exposed over MCP.
    pub fn code(&self) -> &'static str {
        match self {
            LedgerError::NotFound(_) => "not_found",
            LedgerError::InvalidInput(_) => "invalid_input",
            LedgerError::InvalidTransition(_) => "invalid_transition",
            LedgerError::Conflict(_) => "conflict",
            LedgerError::Duplicate(_) => "duplicate",
            LedgerError::Storage(_) => "storage_error",
            LedgerError::Serialization(_) => "serialization_error",
        }
    }
}

impl From<rusqlite::Error> for LedgerError {
    fn from(value: rusqlite::Error) -> Self {
        LedgerError::Storage(value.to_string())
    }
}

impl From<serde_json::Error> for LedgerError {
    fn from(value: serde_json::Error) -> Self {
        LedgerError::Serialization(value.to_string())
    }
}
