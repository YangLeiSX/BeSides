# memory-ledger changelog

## 0.2.0

- **Host-driven memory engine** (`engine` module): gatekeeper, event extraction,
  Smart Add, thread digest, content guards, index normalization and validation
  moved into the ledger. The host only executes the returned `EngineJob` prompts
  and feeds raw model output back through `begin_engine_turn` /
  `advance_engine_turn` / `cancel_engine_turn`.
- **Automatic contradiction resolution** (`resolve_contradiction`): the new
  statement becomes active; the old statement stays in the ledger and in the
  recall pool with `status = superseded`, decayed confidence, `valid_to` and a
  `supersedes` edge. Re-asserting an old statement revives it and supersedes
  the current one. Inference-only contradictions cannot overwrite a
  user-confirmed memory; direct user statements win.
- **Recall pool includes former beliefs**: `ContextItem` now carries `status`
  and `superseded_by`; superseded items are down-weighted, slot-capped and
  boosted for retrospective questions. Prompt context renders them in a
  separate `<former_memories>` block with `status`, `superseded_at`,
  `superseded_by` and low `confidence`.
- **Ledger-owned rendering and rules**: `render_recall_context`,
  `memory_context_rules` and `narrative_prompt` live in `render`; `ContextView`
  carries `context_xml` and `rules` so hosts do not re-implement memory prompts.
- **Semantic index**: ledger-owned `embeddings` table keyed by content hash and
  model; `pending_embeddings`, `put_embedding`, `embedding_stats` and
  `recall_with_semantic` provide hybrid lexical + vector + graph + time recall.
  Embedding calls remain host-supplied; no network dependency in the crate.
- Review fixes: a direct user statement that wins a contradiction (or revives an
  old one) keeps `user_explicit` provenance so later inference-only
  contradictions cannot overwrite it; `resolve_contradiction` rejects identical
  content and activates an existing `uncertain` duplicate instead of leaving no
  active claim; the revive path reports `superseded_memory_id`; replaying a
  `Supersede` event whose replacement memory was purged no longer recreates a
  dangling relation.
