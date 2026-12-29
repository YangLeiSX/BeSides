# BeSides — Agent Guide

This is the single source of truth for agents working in this repo. Read `docs/decisions.md` for why decisions were made, and `progress.md` for cross-session state.

## Project

BeSides is a personal desktop AI assistant built with **Tauri v2 + React + TypeScript + Rust**. It uses the OS native WebView (WebView2 on Windows, WKWebView on macOS). No Electron, no Flutter, no bundled Chromium.

## Layout

```
src/                    React UI + TypeScript core
  App.tsx               app shell: routing, theme, shared state and the chat loop (runChat)
  styles.css            design tokens + components (dark default, warm light theme)
  ui/                   leaf presentational components: Icon, RichText (markdown/KaTeX),
                        ChatMap, MessageRow (memoized), MCP forms, format helpers
  pages/                one component per nav page (chat/history/settings/mcp/memory);
                        state lives in App, pages receive it as props
  core/
    types.ts            unified message/tool model (the contract between all providers and tools)
    settings.ts         Settings model + localStorage load/migrate/findModelSelection
    outbox.ts           per-conversation composer queue
    messages.ts         request-side transcript normalization
    run-lifecycle.ts   run cancellation, persistence barrier and destructive-action semantics
    nav.ts              Page / HistoryTab route types shared by App and pages
    env.ts              IN_TAURI webview detection
    secrets.ts           OS-credential-store API keys: sentinel, cache, migration, hydration
    http.ts             Tauri plugin-http fetch wrapper (CORS bypass)
    sse.ts              SSE frame parsing
    providers/          openai-chat / openai-responses / anthropic adapters
    kb.ts               text chunking, serialized embedding queue, embedding health/probe helpers
    chat-map.ts         minimap/outline model (user/assistant/tool rows)
    images.ts           image downscale/re-encode, data-URL helpers, trimHistoryImages
    memory.ts           latest-user recall query builder (rules/prompts live in ledger)
    memory-pipeline.ts  host adapter: executes ledger EngineJobs via complete(), serialized queue
    memory-recall.ts    hybrid recall helper + best-effort ledger embedding backfill
    memory-narrative.ts timeline view builder + narrative adapter (prompt from ledger)
    model-meta.ts       local model catalog + /models metadata detection
    title.ts            background conversation title generation
    heartspeech.ts      chat voice-layer flags (localStorage + html data attrs)
    heartspeech-annotations.ts  evidence-annotation prompt, validation and utility job
    history.ts          hybrid conversation search: RRF merge + embedding backfill
    history-tools.ts    model-facing search_conversations / read_conversation tools
    time-context.ts     stable message time labels, gap/coverage formatting, rough time-zone city
    providers/complete.ts  non-streaming completion for background jobs
    ipc.ts              typed wrappers over Tauri invoke + resultText
                        (browser shim is preview-only: reads plus conversation lifecycle,
                        everything that would mimic backend semantics throws)
  dev/selftest.ts       VITE_BESIDES_SELFTEST probes behind a dynamic import
src-tauri/
  src/mcp.rs            MCP client: Streamable HTTP + STDIO, JSON-RPC, tool registry
  src/store.rs          SQLite: schema migrations (PRAGMA user_version), conversations
                        (states), FTS5 search index, vectors, servers, legacy memories
                        (kb_bases/kb_chunks DDL kept dormant for old data)
  src/memory.rs         embedded memory-ledger bridge: Tauri commands, content validation,
                        legacy import, conversation evidence ingest/purge
  crates/memory-ledger/ vendored memory ledger crate v0.2.0 (own memory-ledger.db,
                        events, versions, provenance, evidence, conflicts, recall,
                        automatic engine, embeddings index, prompt rendering; CHANGELOG.md)
  src/lib.rs            command handlers + app bootstrap (Store is Arc-managed; heavy
                        commands run in spawn_blocking)
  capabilities/         Tauri ACL (http scope is required or every fetch is denied)
tests/                  vitest unit tests; live-*.test.ts are gated by BESIDES_LIVE=1
scripts/ui-check.mjs    deterministic Playwright screenshots of the Web UI
scripts/stream-perf.mjs streaming-render probe (long-frame counts before/after)
docs/decisions.md       key decisions in grilling Q&A format
progress.md             (local-only, gitignored) cross-session handoff ledger
refs/                   cloned reference repos (not part of this project's build)
```

## Hard rules

1. **Never add a provider-specific branch outside `src/core/providers/`.** The unified `Message` / `ToolSchema` / `StreamEvent` model in `src/core/types.ts` is the only contract. Tool execution and memory must not know which protocol is in use.
2. **`.env` is gitignored.** Never commit keys. Never print key values in logs, tests, or agent replies. The product UI has no `.env` import: providers are configured manually. `.env` is only used by live tests and the dev-only app self-test. **API keys live in the OS credential store** (`secret_put`/`secret_get`/`secret_delete`, Windows Credential Manager / macOS Keychain); localStorage settings only ever hold `KEYCHAIN_SENTINEL`. New request paths must hydrate via `src/core/secrets.ts` (`hydrateProvider` / `hydrateEmbedding`) — never send the sentinel to an endpoint, and never write a key into settings. **A successful `secret_put` must also mark the settings row with `KEYCHAIN_SENTINEL`**: hydration and the boot cache only follow marked rows, so storing the value alone makes it invisible and yields 401s. Installs whose rows were left empty are repaired at boot by `adoptStoredKeys`.
3. **MCP tool names are namespaced** as `<serverId>__<toolName>`. Routing uses the structured `serverId` / `remoteName` fields on `McpToolInfo` (not string splitting). Never expose raw MCP tool names to the model.
4. **History chunks use fixed chunking parameters** (`chunkText`, 1200 chars / 150 overlap). Changing them requires rebuilding `conv_chunks`; the embedding model is stored per vector row and changed vectors are recomputed in the background.
5. **Skills, workspace binding, and standalone web search are out of scope** for this version.
6. **Every change to Rust must pass `cargo test` (plus `cargo fmt` and `cargo clippy`); every change to TS must pass `npm test` and `npm run lint`.** Update `progress.md` after verification.

## Commands

| Command | Purpose |
|---|---|
| `npm install` | install JS deps |
| `npm test` | vitest unit tests |
| `npm run lint` | ESLint (typescript-eslint + react-hooks) |
| `npm run build` | typecheck + vite bundle |
| `npm run tauri dev` | desktop dev mode |
| `cd src-tauri && cargo test` | Rust unit tests |
| `cd src-tauri && cargo test -- --ignored` | live MCP tests (needs uvx + a reachable MCP endpoint) |
| `BESIDES_LIVE=1 npx vitest run tests/live` | live chat / tools / embeddings / memory against `.env` (`BESIDES_ENV_PATH` when it lives outside the repo) |
| `npm run ui:check` | screenshot the Web UI (needs `npm run dev` + Edge/Chrome) |
| `npm run perf:stream` | streaming-render probe (starts its own dev server + fake SSE provider; needs Edge/Chrome) |
| `npm run tauri:build` | release bundles |

On Windows PowerShell use `$env:BESIDES_LIVE='1'; npx vitest run tests/live`. Both the live suite and the
self-test read `BESIDES_ENV_PATH` (tests) / `VITE_BESIDES_ENV_PATH` (app) and otherwise fall back to `.env`
at the repo root; point the variable at an external `.env` instead of editing paths in code.

### End-to-end self-test inside the real app

```powershell
$env:VITE_BESIDES_SELFTEST='1'; npm run tauri dev
# .env outside the repo? add: $env:VITE_BESIDES_ENV_PATH='D:\path\to\.env'
```

It drives the real send path, history search/archive/trash/restore/purge and memory ledger write paths
(real embeddings), then writes `%APPDATA%\com.local.besides\selftest*.log`. The probes live in `src/dev/selftest.ts` behind a dynamic
import inside the flag, so a normal build never even bundles them. Omit the variable for normal runs.

## Verification surface

- TS unit: SSE parsing, three provider adapters, reasoning deltas, text chunking, embedding batch/timeout/health/probe, memory narrative/timeline, history hybrid search/RRF, MCP header/env parsing, stable user-message time labels and gap formatting, archived recent-conversation lookup, and the rough-location prompt.
- TS live (`BESIDES_LIVE=1`): real streaming chat, real function-call round trip, real bge-m3 1024-dim embeddings, real model selection of `search_conversations`, and a real multimodal call that reads an inline PNG.
- Rust unit: SSE/JSON-RPC parsing, SQLite round-trip, history vector retrieval, memory-ledger engine/auto-resolution/semantic recall.
- Rust live (`--ignored`): MCP HTTP `tools/list` and uvx STDIO `tools/list` (proves no notification deadlock).
- App self-test: send + SQLite save, history save → keyword + semantic search → archive/trash/restore/purge → the same `search_conversations` / `read_conversation` code path the model uses; memory ledger remember/duplicate/archive/purge.
- Visual: `npm run ui:check` seeds a demo transcript and screenshots chat/history/settings/MCP/memory in dark, light, 760px and 420px. It also asserts that the rough-location switch defaults off and toggles/persists correctly. Screenshots land in `%TEMP%\besides-ui-shots`.
- Streaming perf: `npm run perf:stream` streams a fake provider into a seeded 30-message transcript and reports long frames (>50ms) over the streaming window. Run it before and after any change to the render path; the numbers only compare within one machine.

## UI direction

- Dark graphite workspace, warm paper light mode, one periwinkle ink accent, hairline dividers, serif wordmark and page titles.
- Tokens live at the top of `src/styles.css`; theme is `data-theme="dark|light"` on `<html>`, persisted in `besides.theme.v1`, default follows the system.
- No UI framework and no icon package: inline SVG icons in `App.tsx`.
- Message text renders through `react-markdown` with `remark-gfm` (tables, task lists, strikethrough), `remark-math` + `rehype-katex` (inline `$...$`, block `$$...$$`), and the CJK-friendly emphasis/strikethrough parsing plugins (`remark-cjk-friendly/parseOnly` + `remark-cjk-friendly-gfm-strikethrough/parseOnly`, the strikethrough one with `singleTilde: false`) so bold such as `**"引用"**文字` parses when Chinese punctuation sits inside the closing `**`. Use the `/parseOnly` entrypoints so serialization-only mdast code stays out of the browser bundle. `katex/dist/katex.min.css` is imported in `main.tsx`; fonts are bundled and CSP allows `font-src 'self' data:`.
- Custom Markdown components keep the product's code block (language label + copy) and wrap tables in a horizontally scrollable container. Do not switch to `dangerouslySetInnerHTML`; `rehype-raw` must not be added.
- Tool execution is announced before it runs: `runChat` writes the assistant tool-call message, then a `tool_result` part with `status: 'running'` ("正在调用 …"), waits one paint frame, executes, then replaces it with the collapsed result. Keep this ordering when changing the loop.
- Reasoning (`reasoning_content` / Anthropic thinking / Responses reasoning) is stored as a `reasoning` part for display only. It is auto-collapsed after the answer starts and **must never be sent back to a provider**; the adapters ignore it when converting messages.
- Tool calls and results render as collapsed `<details>` blocks. Keep them folded by default so long JSON does not dominate the transcript.
- MCP HTTP headers are edited as `Key: Value` lines via `src/core/mcp-headers.ts`, and STDIO env vars as `KEY=VALUE` lines via `src/core/mcp-env.ts` (invalid names/empty values skipped, values keep later `=`); saving a server evicts the old session so new headers/env take effect immediately. The transport JSON preview masks both header and env values.
- `mcp_list_tools` returns tools plus per-server errors. Keep surfacing those errors in the UI instead of dropping them; the chat header count is the user's signal that tools are actually loaded.
- The chat system message is composed by `composeSystemPrompt` in `src/core/identity.ts`: built-in BeSides identity (`buildIdentityPrompt`, which injects the active provider name — or the protocol label when the provider is still named `供应商`/`新供应商` — plus the model ID at `runChat` time) → the user's system prompt → memory rules → memory XML. The identity is intentionally hidden from settings, must never include API keys or base URLs, and is never sent on background `complete` jobs. Keep the header context estimate on the same composition.
- Memory and conversation titles run on the optional **utility model** (`utilityProviderId` / `utilityModel`), falling back to the active chat provider only when unset. Never hardcode the chat model for background jobs. Background `complete` calls pass `{ reasoning: 'off' }` so a reasoning model does not spend seconds thinking.
- Title updates must use `rename_conversation`, never `save_conversation`, so a slow title job cannot overwrite newer messages.
- Memories live in the embedded `memory-ledger` crate (`src-tauri/crates/memory-ledger`, version **0.2.0**, bridged by `src-tauri/src/memory.rs`, separate `memory-ledger.db`). The crate is independently versioned and must not rely on BeSides-only logic: it owns the event/version graph, automatic engine (`engine` module: prompts, guards, parsing, gatekeeper → event extraction → Smart Add → thread digest, auto-resolution), semantic index (`embeddings` table + `pending_embeddings` / `put_embedding` / `recall_with_semantic`), and prompt rendering (`render`: `render_recall_context`, `memory_context_rules`, `narrative_prompt`). It has no network dependency; the host only executes the model/embedding calls returned by the ledger. All memory mutations go through its Tauri commands (`memory_ledger_begin_turn` / `advance_turn` / `cancel_turn`, `embedding_targets` / `put_embedding`, `recall`, plus debug/cockpit `feedback` / `archive` / `restore` / `purge` / `propose`). Never write memory rows directly into `besides.sqlite`.
- Explicit intent/feedback still maps to `memory_ledger_feedback` kinds (`remember`, `correct`, `expire`, `once`, `forget`) for debug/cockpit use, but **memory tools are no longer exposed to the chat model** (`memory-tools.ts` was removed; `enableMemoryTools` is a legacy settings field) and the memory page/nav is development-only (`import.meta.env.DEV`). The final product surface relies on the automatic engine, not user-driven memory operations.
- The memory model is layered: **L1a** raw conversation messages (immutable evidence), **L1b** `event_nodes` (factual events, deduped by normalized content + scope within 7 days, linked to messages via `event_evidence`), **L2** viewpoints (`memories`, linked to events via `memory_event_edges` and to each other via `supports/contradicts/supersedes/related_to`), **L2b thought threads** (`kind='thread'`, global scope, `thread_state` open/paused/resolved, `open_question`, `topic`, `occurrence_count`, `last_active_at`). **Auto-resolution**: contradictions never wait for manual confirmation in the normal path. `Ledger::resolve_contradiction` keeps the new statement active and moves the old one to `status='superseded'` with decayed confidence (`old * 0.25`, floor 0.05), `valid_to`, a `supersedes` relation and an append-only `Supersede` event — the old statement is never deleted and stays in the recall pool. Re-asserting an old statement revives it via `Revive` and supersedes the current one. Inference-only contradictions may not overwrite a user-confirmed memory (they remain a pending conflict candidate); any direct current-user statement wins. Every viewpoint→event edge is written through an event payload, never side-channel SQL, so `rebuild_projection` restores the full graph.
- The background pipeline is owned by the ledger engine and driven from the host: `begin_engine_turn(conversation_id, auto_confirm)` reads the latest turn from ingested evidence, skips trivial acknowledgements (`should_run_pipeline_text`) and returns the first `EngineJob`; `advance_engine_turn(run_id, raw_output)` validates/parses/applies and returns the next job (`memory-gatekeeper` → `memory-extract` → `memory-smart-add` → `memory-thread`); `cancel_engine_turn` drops an in-flight run. `src/core/memory-pipeline.ts` is only a serialized transport adapter around those commands (~20s idle scheduling in `App.tsx`). NEW viewpoints auto-activate when `settings.autoConfirmExtracted` (default true); the thread digest still runs when the gatekeeper says no profile facts.
- Recall is owned by the ledger and hybrid: `recall_with_semantic` combines lexical matching (Latin words + CJK trigrams + FTS phrase boost), cosine similarity against ledger-stored vectors (`embeddings` keyed by owner kind/id/model/content hash; stale or other-model vectors are ignored), one-hop graph expansion and recency/trust. Chat recall uses the latest user text (`buildRecallQuery`, limit 8, `include_core: true` keeps ≤3 core viewpoints). Current active items and `superseded` former beliefs share the pool; former beliefs are capped (2 normally, 3 for retrospective queries), down-weighted (×0.35, ×1.8 for “以前/之前/原来/为什么改…”), carry `status` + `superseded_by` + `valid_to`, and are rendered in a separate `<former_memories>` block with low `confidence`, `superseded_at` and `superseded_by`. `ContextView` carries `context_xml` and `rules` rendered by the ledger; the host injects those directly (`<user_memory>`, `<open_threads>`, `<former_memories>`, `<memory_conflicts>`, `<memory_changes>`). The memory page is a dev-only chronological review (`recall(as_of=T)` replays version + status, returns `changes` with causes/quotes; narrative prompt comes from `memory_ledger_narrative_prompt` and may only use timeline facts). The chat loop calls recall with `include_events=false`; review/debug calls request the event graph.
- Memory content is validated at the ledger engine and Tauri write boundary: 2–1000 characters, no control/invisible characters, no `<`/`>`/backtick markup; engine extraction additionally filters secrets, paths, emails and transient task state, while threads are allowed to describe unfinished work. A forgotten memory blocks automatic re-extraction (`outcome=forgotten`) until explicit feedback remembers it again.
- Legacy `memories` rows in `besides.sqlite` are imported once at startup (`legacy_memories_migrated` flag) preserving status, source provenance and legacy second/ms timestamps, then cleared from `besides.sqlite`; invalid/unknown-status rows count as failures, so row failures leave the source table and flag intact for the next start to retry. Permanent conversation purge also removes ledger evidence for those messages (skipped only while the ledger is unavailable so trash can still be emptied).
- Model limits come from `src/core/model-meta.ts`: local catalog first, provider `/models` metadata when it exposes limits. Most gateways do not, so the catalog is the primary source.
- A provider is one endpoint plus a `models` array. Never duplicate a provider just to add a model; model selection is by `activeModelId`, background work by `utilityModelId`.
- Model IDs can be pulled from the provider's `/models` into an editable datalist. Manual entry must keep working.
- Never call blocking `reqwest` inside an `async` command directly: it creates and drops its own Tokio runtime and panics. Wrap the blocking body in `tauri::async_runtime::spawn_blocking`; managed state that must move into the closure is `Arc<...>`.
- Windows: `src-tauri/src/main.rs` must keep `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`, otherwise release builds open a console window behind the app. Debug builds intentionally keep the console for logs.
- Spawn STDIO MCP children with `CREATE_NO_WINDOW` (`cmd.creation_flags(0x0800_0000)` on Windows). Without it, every `uvx`/python server flashes a terminal window at startup. On macOS GUI apps launch with a minimal PATH, so `spawn_stdio` resolves the command against an augmented PATH (`~/.local/bin`, `~/.cargo/bin`, `~/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`) and expands a leading `~/`; missing commands surface a clear 找不到 STDIO 命令 error. The MCP command/args inputs disable macOS autocorrect so `--from` is not rewritten to an em dash.
- Conversations have three states: 最近 / 已归档 / 回收站, driven by `archived_at` and `deleted_at`. Sidebar delete is soft (`trash`), never a hard delete; only `conversations_purge` removes rows, and it must also remove `conv_search` and `conv_chunks`. Trash auto-purges after `TRASH_RETENTION_DAYS` (30) on startup and when the trash tab opens.
- History search is hybrid: FTS5 keyword index (`conv_search`, trigram tokenizer, rebuilt per conversation inside `save_conversation`) plus message-level vectors in `conv_chunks`. Conversation history stays in its own tables, never in the dormant legacy `kb_*` tables. Merge both result lists with the RRF helper in `src/core/history.ts`.
- `conv_chunks` rows are keyed by `(conv_id, msg_id, chunk_index)` and store the text hash plus embedding model. `put_embeddings` must drop writes whose hash no longer matches, so an embedding that finishes after an edit cannot resurrect old text.
- The semantic index is best-effort background work: `indexHistory()` runs after each turn and at boot, and keyword search must keep working when the embedding endpoint is down or unconfigured.
- History results jump to the exact message: `MessageRow` carries `data-msg-id`, and `openConversation(id, msgId)` scrolls and highlights it. Keep that contract when changing message rendering.
- Images are `ImagePart` message parts holding a downscaled `data:image/...` URL (max edge 1568px, WebP preferred). `src/core/images.ts` does the resize; the composer supports picker, paste and drag-drop. Every provider adapter must convert image parts (`image_url` for Chat, `input_image` for Responses, base64 `image` blocks for Anthropic); never send images on assistant/tool messages. Requests only carry images from the last `settings.historyImageTurns` (1–5, default 2) image-bearing user messages via `trimHistoryImages` in `src/core/images.ts`; the transcript, display and search keep every image, and the trim only shapes the `ChatRequest`.
- Image text is intentionally invisible to `messageText`: history search, memory, titles and copy operate on text only. Render images separately (`MessageImage` with a click-to-zoom lightbox).
- The chat map rail (`ChatMap`) is built by `src/core/chat-map.ts` from user/assistant text plus tool call/result rows. Tool rows are a separate `tool` kind with an amber `--tool` token, error/running state and a bounded result snippet; without them the rail shows gaps where tools ran. Blocks are positioned proportionally from rendered rects and jump via `data-msg-id`. It lives beside `.messages` inside `.thread-wrap`; keep that wrapper when changing chat layout.
- Returning to the chat page must scroll to the bottom unless a history jump is pending (`focusMessageId`); the chat DOM unmounts on page switches, so a `[messages]`-only scroll effect is not enough.
- The model-facing history tools are built in, not MCP servers: `search_conversations` and `read_conversation` in `src/core/history-tools.ts`, gated by `settings.enableHistoryTool`. `search_conversations` excludes the active conversation (`excludeConvId`) and degrades to keyword-only when embeddings fail; an empty/omitted `query` returns the 3 most recently updated conversations across active and archived views (trash excluded, current conversation excluded) with `archived` set from `archivedAt`. `read_conversation` only returns user/assistant text, adds `startedAt`, `lastAt` and a per-message `at` stamp, and caps the window at 6000 chars / 800 chars per message. Keep both limits: the tool result goes straight into the model context.
- Time awareness is request-side and provider-neutral. `src/core/time-context.ts` (`labelUserMessages`) prefixes each user message with its local send time such as `[2026-12-10 周四 21:30]`, plus `距上一条消息约 N 小时/天` when the gap is at least 30 minutes. Labels derive only from stored `createdAt` values, so an existing label never changes when later turns are appended: this keeps the request prefix cache-stable. Apply it to request copies only (`runChat`, auto-compaction estimate, context estimate), never to the stored transcript, and never emit a provider-specific role such as `latest_reminder`. `buildIdentityPrompt` explains the labels and how to judge “刚才/前面” versus “上次/之前”; current time means the last user message's label, with `get_time_info` for other zones.
- Rough location is opt-in (`settings.autoLocation`, default `false`). When enabled, `buildLocationPrompt(approximateCity(systemTimeZone()))` adds one hedged static system line; unknown zones add nothing. It is sent to every provider only after the user turns it on. The switch lives beside 允许模型检索历史对话 in Settings.
- All embedding requests go through `embedTexts` in `src/core/kb.ts`: one serialized queue plus a single retry on connection errors/429/5xx. Never call `/embeddings` directly, and never parallelize embedding calls — the self-hosted bge-m3 deployment resets connections under concurrency.
- Semantic hits are cosine scores and every unrelated chunk gets a middling score. Always pass them through `filterSemanticHits` before RRF; otherwise one vague query floods the UI and the model with noise.
- Local tools live in `src/core/local-tools.ts`; they run in the webview and never need the network. Add new ones there, not in the chat loop.
- The standalone Knowledge Base feature is retired (D24): no KB nav/page, no `query_knowledge_base` tool, no MinerU conversion or upload IPC. The legacy `kb_bases` / `kb_chunks` DDL stays in `store.rs` and existing rows must remain untouched/dormant; `mineruBaseUrl` in old localStorage settings is simply ignored. Shared embedding infrastructure (`src/core/kb.ts`) stays for history indexing and memory semantic recall.
- Chat abort is a first-class path: adapters must return silently on `signal.aborted`, and `runChat` finalizes the partial assistant message. Do not turn aborts into error banners.
- Switching conversations or starting a new one must NOT abort a run: generation is per conversation. `runsRef` keeps a live transcript per conversation id, `runningIds` drives the sidebar dot and the active view's stop button, and `runChat`'s `publish` only paints the visible chat. Only `stop()`, trash/archive/purge, and the run's own completion end it. `openConversation` shows a live run's messages instead of the stale SQLite copy.
- Composer queueing is per conversation (`src/core/outbox.ts`). Enter while generating appends to the conversation's outbox instead of being dropped; Ctrl/Cmd+Enter puts the typed message at the front and aborts the run; Stop only aborts and holds the queue. A natural finish (including an error) or an interrupt drains the next item. `runChat` takes `focus` so a background drain never steals the view, rechecks that focus is still current after keychain preflight, reserves the conversation in `startingRef` with its abort controller before its first await (two fast sends cannot both start; archive/trash/purge can abort a run still waiting for keychain hydration), paints the user turn right after registering the run, reuses the previous run's title for a drained turn, and returns a rejected `queueItem` to the front of the queue instead of losing it. `RunLifecycle` in `src/core/run-lifecycle.ts` tracks in-flight saves: destructive archive/trash/purge cancels the run, discards unsaved partial output, and applies the state change after any write has settled, so a late save cannot recreate a purged conversation. Manual compaction is separately cancellable and awaited before destructive state changes. Image attachment decoding must finish before Enter snapshots the composer. Queued rows keep two actions only: fetch back into the composer for editing, or delete. The outbox is memory-only and is dropped on archive/trash/purge.
- Adjacent user turns are folded for the request only (`normalizeUserTurns` in `src/core/messages.ts`): an interrupted run can leave the transcript ending in a user message, and strict providers reject two user turns in a row. Never mutate the stored transcript for this.
- Chat stats are estimates (`src/core/metrics.ts`): the header shows the approximate context size from characters (CJK-aware), reserves about 1k tokens per retained image and estimates tool-schema size from its serialized text; the composer shows the last step's TTFT/TPS. Never present them as billing-accurate token counts.
- Context compaction is available manually (chat header) and automatically after a successful turn when `settings.autoCompact` and the context ratio reaches `compactThreshold`. `src/core/compact.ts` summarizes the older prefix with the utility model via `complete` (`reasoning: 'off'`), keeps the recent tail verbatim, and returns an assistant message with `kind: 'summary'`; the Anthropic adapter maps this leading summary to a user-context block because Messages API requires the first turn to be user. Split points must never leave a `tool_result` without its assistant `tool_call`. Compaction estimates count text/tool schemas and conservatively reserve image tokens; these remain approximate, not billing-accurate. Summary failures are best-effort and never replace a good transcript. Manual compaction has a cancellable per-conversation task; archive/trash/purge abort and await it before changing state, and it holds the send/edit guard until the compacted transcript is saved. `compactMessages` aborts the summary after 90s. Short but large transcripts remain eligible for automatic compaction; tiny prefixes (<200 estimated tokens) are skipped. The serialized prefix carries the same message stamps, and the summary text begins with a harness-generated date range (`以下为 A 至 B 的对话摘要：`) computed from covered timestamps, never from model output; the summary's `createdAt` is the last covered timestamp.
- New-chat starter suggestions are generated in the background by `src/core/starters.ts` on the utility model (`reasoning: 'off'`, label `starters`) after about 60s of idle (no active runs/compaction). Context is bounded: active memories plus the last few messages of the 6 most recently updated active conversations; output is cleaned, deduped against consumed items/defaults and capped at 6. The queue plus fingerprint/TTL metadata lives in localStorage (`besides.starters.v1`) so cold start renders instantly; 3 are shown, padded with defaults, and clicking one fills the composer and consumes it. Regenerate only when the fingerprint changes or the 72h TTL expires; consuming the queue below 3 marks it for one replenishment, while a short batch returned by the model is accepted and not retried automatically (no 60s loop). Failures back off for 10 minutes. Settings switch `enableStarterSuggestions` defaults on.
- Enter-to-submit (chat composer) must ignore keystrokes while an IME is composing: check `isComposing`, legacy `keyCode === 229`, and a `compositionstart`/`compositionend` ref via `src/core/ime.ts`. Chinese IME users must be able to commit an English word with Enter without sending the message.
- The brand mark is the leaning lowercase b (`LogoMark` in `App.tsx`), using `--logo-ink` / `--logo-clay` so it switches between paper and ink automatically. App icons are generated from `design/app-icon.png` (1024px) with `npx tauri icon design/app-icon.png`; after changing icons, touch `src-tauri/build.rs` before `tauri build`, otherwise Tauri's cached Windows resource keeps the old exe icon even though `icons/icon.ico` is new. Windows NSIS installer/uninstaller icons are wired in `src-tauri/tauri.windows.conf.json` (`bundle.windows.nsis.installerIcon` / `uninstallerIcon` → `icons/icon.ico`); without them NSIS keeps its stock icon. WiX/Tauri exposes no MSI package-icon option — the generated `main.wxs` already sets `ARPPRODUCTICON`/ProductIcon for Add/Remove Programs and shortcuts, while Explorer shows the generic Windows Installer icon for `.msi` files.
- On Windows, `run()` also sets the main window icon from the embedded app icon resource. Without it the declarative window has no `WM_GETICON`, and Explorer can keep showing a cached old exe icon in the taskbar even after the binary is replaced. If the taskbar still shows the old mark after a rebuild, run `ie4uinit.exe -show` or restart Explorer.
- Chat page heartspeech layout (`src/core/heartspeech.ts`, `src/ui/useHeartspeech.ts`, `html[data-hs-layer="on"]` styles, `MessageRow` voice components): keep the conventional chat presentation for the message stream (user turns as right-aligned bubbles with avatar, assistant avatar/label, system sans body font matching the header) — the heartspeech additions are the centered 780px column, the distinct collapsible "思考过程" box, low whispers (`低语 · N 条`, default collapsed, Ctrl/Cmd+Shift+L mute, never the only carrier of information), memory interjections from ledger refs (expired `valid_to` entries are `已失效`) and source badges. Flags live in `besides.heartspeech.v1` and mirror to `data-hs-layer` / `data-hs-whisper` / `data-hs-memory`; `data-hs-layer="off"` must keep the original chat DOM path intact. Never add named sub-personas or "who said" labels for model voices; whisper/memory prose uses the same sans font as chat text so it does not feel like a separate serif document. Evidence annotations (whispers, memory interjections, source badges) are produced after the reply finishes, so they render after the reply/tool rows (before source badges), never between reasoning and the reply.
- Accent budget: `--accent-warm` is the single exception to the one-accent rule and may only mark memory interjection rules, source badges and pending actions — never selection, primary buttons or focus rings (those stay `--accent`). On the chat page, `--accent` + `--accent-warm` occurrences per screen are capped at 6; `--tool` amber rows keep their own semantic status and do not count.
- Evidence annotations (`src/core/heartspeech-annotations.ts`) run after a successful reply on the utility model (`complete`, `reasoning: 'off'`, label `heartspeech`, 512 tokens), separate from the main chat request and never fed model `reasoning` parts. Evidence is the latest user original, the visible reply, tool calls/results, the recalled ledger memory snapshot, plus prior conversation context (last 6 user/assistant messages before the latest user turn, 500 chars each, text only, no reasoning) so replies that build on earlier turns are not marked unverified. Output JSON is validated: whispers need at least one evidence id from that bundle (`user` / `context` / `tool` / `memory`; context refs are labeled 上下文), filler/untraceable items are dropped, memory refs are resolved from the snapshot (never model-written memory text), max 3 whispers / 2 memory refs / 2 sources. `verified` sources may rest on tool, memory or context evidence. The result is persisted only on that message through `annotate_message` (display-only `whispers`/`memoryRefs`/`sources`; never provider requests, titles, search or memory extraction). `save_conversation` merges these display fields forward from the prior row so a late annotation finishing after the next turn cannot be lost. Late annotation updates are display-only: the transcript scroll effect skips them via `isAnnotationOnlyUpdate` (`src/core/message-updates.ts`), so a reader parked at the bottom is not shifted when annotations arrive.

## Notes

- Reference repos in `refs/` have their own `AGENTS.md`; read them before borrowing code. Do not copy their commands, paths, or release rules into BeSides.
- This repo's git history starts at `chore: scaffold Tauri v2 project`; keep commits phased and independently usable.
