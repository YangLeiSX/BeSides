pub mod clock;
pub mod domain;
pub mod engine;
pub mod error;
pub mod extract;
pub mod ledger;
mod recall;
pub mod render;
mod store;

pub use clock::{Clock, FixedClock, SystemClock};
pub use domain::*;
pub use engine::{
    is_memory_content_allowed, is_thread_content_allowed, parse_gatekeeper,
    should_run_pipeline_text, EngineJob, EngineStep,
};
pub use error::LedgerError;
pub use extract::{ConversationSnapshot, EvidenceMessage, Extractor, ExtractorError};
pub use ledger::Ledger;
pub use render::{memory_context_rules, narrative_prompt, render_recall_context};

/// Content hash used by the embedding index. Exposed so hosts/tests can pass
/// the matching `expected_hash` to [`Ledger::put_embedding`].
pub fn content_hash(content: &str) -> String {
    store::content_hash(content)
}
