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
                        ChatMap, MessageRow (memoized), MCP forms, BaseRow, format helpers
  pages/                one component per nav page (chat/settings/history/mcp/kb/memory);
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
    kb.ts               chunking, embeddings, cosine search helpers
    chat-map.ts         minimap/outline model (user/assistant/tool rows)
    images.ts           image downscale/re-encode, data-URL helpers, trimHistoryImages
    memory.ts           ledger XML builders, extraction/smart-add prompts, MEMORY_RULES_ZH
    memory-pipeline.ts  Gatekeeper -> Extract -> Smart Add -> propose_memory (serialized queue)
    memory-tools.ts     model-facing memory_save / expire / forget / archive / restore tools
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
  src/mineru.rs         native Gradio upload + convert, document -> Markdown
  src/store.rs          SQLite: schema migrations (PRAGMA user_version), conversations
                        (states), FTS5 search index, vectors, servers, KB, legacy memories
  src/memory.rs         embedded memory-ledger bridge: Tauri commands, content validation,
                        legacy import, conversation evidence ingest/purge
  crates/memory-ledger/ vendored memory ledger crate (own memory-ledger.db, events,
                        versions, provenance, evidence, conflicts, recall)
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

1. **Never add a provider-specific branch outside `src/core/providers/`.** The unified `Message` / `ToolSchema` / `StreamEvent` model in `src/core/types.ts` is the only contract. Tool execution, memory, and KB must not know which protocol is in use.
2. **`.env` is gitignored.** Never commit keys. Never print key values in logs, tests, or agent replies. The product UI has no `.env` import: providers are configured manually. `.env` is only used by live tests and the dev-only app self-test. **API keys live in the OS credential store** (`secret_put`/`secret_get`/`secret_delete`, Windows Credential Manager / macOS Keychain); localStorage settings only ever hold `KEYCHAIN_SENTINEL`. New request paths must hydrate via `src/core/secrets.ts` (`hydrateProvider` / `hydrateEmbedding`) — never send the sentinel to an endpoint, and never write a key into settings. **A successful `secret_put` must also mark the settings row with `KEYCHAIN_SENTINEL`**: hydration and the boot cache only follow marked rows, so storing the value alone makes it invisible and yields 401s. Installs whose rows were left empty are repaired at boot by `adoptStoredKeys`.
3. **MCP tool names are namespaced** as `<serverId>__<toolName>`. Routing uses the structured `serverId` / `remoteName` fields on `McpToolInfo` (not string splitting). Never expose raw MCP tool names to the model.
4. **KB chunking parameters are fixed** at 1200 chars / 150 overlap for a given embedding model. Changing the embedding model requires rebuilding that library's index.
5. **MinerU parsing goes through the native Gradio API** (`/gradio_api/upload` + `/call/convert_handler`) in `src-tauri/src/mineru.rs`. The official Gradio MCP `convert_handler` returns `pop index out of range` on the current deployment, so KB import no longer depends on MCP. Keep it behind this one Rust command so it can be swapped.
6. **Skills, workspace binding, and standalone web search are out of scope** for this version.
7. **Every change to Rust must pass `cargo test` (plus `cargo fmt` and `cargo clippy`); every change to TS must pass `npm test` and `npm run lint`.** Update `progress.md` after verification.

## Commands

| Command | Purpose |
|---|---|
| `npm install` | install JS deps |
| `npm test` | vitest unit tests |
| `npm run lint` | ESLint (typescript-eslint + react-hooks) |
| `npm run build` | typecheck + vite bundle |
| `npm run tauri dev` | desktop dev mode |
| `cd src-tauri && cargo test` | Rust unit tests |
| `cd src-tauri && cargo test -- --ignored` | live MCP tests (needs MinerU + uvx) |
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

It drives the real send path, KB add/search (real embeddings), and MCP registration/upload, then writes
`%APPDATA%\com.local.besides\selftest*.log`. The probes live in `src/dev/selftest.ts` behind a dynamic
import inside the flag, so a normal build never even bundles them. Omit the variable for normal runs.

## Verification surface

- TS unit: SSE parsing, three provider adapters, reasoning deltas, chunking/cosine/search, memory XML, embedding batch, memory pipeline repair, MCP header parsing, stable user-message time labels and gap formatting, legacy second/millisecond memory dates, archived recent-conversation lookup, and the rough-location prompt.
- TS live (`BESIDES_LIVE=1`): real streaming chat, real function-call round trip, real bge-m3 1024-dim embeddings, real memory extraction, real model selection of `search_conversations`, and a real multimodal call that reads an inline PNG.
- Rust unit: SSE/JSON-RPC parsing, SQLite round-trip, KB cosine search.
- Rust live (`--ignored`): Gradio HTTP `tools/list` and uvx STDIO `tools/list` (proves no notification deadlock).
- App self-test: send + SQLite save, KB create/embed/add/search/delete, MCP register/list/upload, history save → keyword + semantic search → archive/trash/restore/purge → the same `search_conversations` / `read_conversation` code path the model uses.
- Visual: `npm run ui:check` seeds a demo transcript and screenshots chat/history/settings/MCP/KB/memory in dark, light, 760px and 420px. It also asserts that the rough-location switch defaults off and toggles/persists correctly. Screenshots land in `%TEMP%\besides-ui-shots`.
- Streaming perf: `npm run perf:stream` streams a fake provider into a seeded 30-message transcript and reports long frames (>50ms) over the streaming window. Run it before and after any change to the render path; the numbers only compare within one machine.
- Known server-side blocker: MinerU `convert_handler` over Gradio MCP returns `pop index out of range` on this deployment; the native Gradio call works. See `progress.md`.

## UI direction

- Dark graphite workspace, warm paper light mode, one periwinkle ink accent, hairline dividers, serif wordmark and page titles.
- Tokens live at the top of `src/styles.css`; theme is `data-theme="dark|light"` on `<html>`, persisted in `besides.theme.v1`, default follows the system.
- No UI framework and no icon package: inline SVG icons in `App.tsx`.
- Message text renders through `react-markdown` with `remark-gfm` (tables, task lists, strikethrough) and `remark-math` + `rehype-katex` (inline `$...$`, block `$$...$$`). `katex/dist/katex.min.css` is imported in `main.tsx`; fonts are bundled and CSP allows `font-src 'self' data:`.
- Custom Markdown components keep the product's code block (language label + copy) and wrap tables in a horizontally scrollable container. Do not switch to `dangerouslySetInnerHTML`; `rehype-raw` must not be added.
- Tool execution is announced before it runs: `runChat` writes the assistant tool-call message, then a `tool_result` part with `status: 'running'` ("正在调用 …"), waits one paint frame, executes, then replaces it with the collapsed result. Keep this ordering when changing the loop.
- Reasoning (`reasoning_content` / Anthropic thinking / Responses reasoning) is stored as a `reasoning` part for display only. It is auto-collapsed after the answer starts and **must never be sent back to a provider**; the adapters ignore it when converting messages.
- Tool calls and results render as collapsed `<details>` blocks. Keep them folded by default so long JSON does not dominate the transcript.
- MCP HTTP headers are edited as `Key: Value` lines via `src/core/mcp-headers.ts`, and STDIO env vars as `KEY=VALUE` lines via `src/core/mcp-env.ts` (invalid names/empty values skipped, values keep later `=`); saving a server evicts the old session so new headers/env take effect immediately. The transport JSON preview masks both header and env values.
- `mcp_list_tools` returns tools plus per-server errors. Keep surfacing those errors in the UI instead of dropping them; the chat header count is the user's signal that tools are actually loaded.
- The chat system message is composed by `composeSystemPrompt` in `src/core/identity.ts`: built-in BeSides identity (`buildIdentityPrompt`, which injects the active provider name — or the protocol label when the provider is still named `供应商`/`新供应商` — plus the model ID at `runChat` time) → the user's system prompt → memory rules → memory XML. The identity is intentionally hidden from settings, must never include API keys or base URLs, and is never sent on background `complete` jobs. Keep the header context estimate on the same composition.
- Memory and conversation titles run on the optional **utility model** (`utilityProviderId` / `utilityModel`), falling back to the active chat provider only when unset. Never hardcode the chat model for background jobs. Background `complete` calls pass `{ reasoning: 'off' }` so a reasoning model does not spend seconds thinking.
- Title updates must use `rename_conversation`, never `save_conversation`, so a slow title job cannot overwrite newer messages.
- Memories live in the embedded `memory-ledger` crate (`src-tauri/crates/memory-ledger`, bridged by `src-tauri/src/memory.rs`, separate `memory-ledger.db`); all memory mutations go through its Tauri commands (`memory_ledger_feedback` / `archive` / `restore` / `purge` / `propose`). The ledger owns versions, provenance (`user > agent_tool > extracted > system`), evidence links, conflicts and the append-only event history — do not write memory rows directly into `besides.sqlite`.
- Explicit user intent maps to `memory_ledger_feedback` kinds: `remember` (add user fact or confirm a candidate), `correct` (new version of an existing memory), `expire` (valid_to = now), `once` (session-scoped memory or archive), `forget` (soft forget, restorable). Agent tools `memory_save` / `memory_expire` / `memory_forget` / `memory_archive` / `memory_restore` call the same commands with `actor='agent_tool'` so events and new memories keep `agent_tool` provenance; `purge` is host-only. Every tool operation on an existing memory requires `expectedVersion` from `<item v="...">` and fails with `conflict` when stale.
- The memory model is three layers: **L1a** raw conversation messages (immutable evidence), **L1b** `event_nodes` (factual events extracted from messages, no judgements; deduped by normalized content + scope within 7 days, linked to quoted messages via `event_evidence`), **L2** viewpoints (`memories`, only judgements/preferences that may affect future action) linked to events via `memory_event_edges` and to each other via `supports/contradicts/supersedes/related_to`. The background pipeline is serialized through `enqueueMemoryPipeline`; two quick turns must not run against the same snapshot. It extracts only the latest turn: event extraction (JSON `{"events":[{content,evidence}]}`) writes events through `memory_ledger_propose_event`, Smart Add then turns events into viewpoint proposals (`memory_ledger_propose` with `event_ids`). NEW viewpoints without contradictions auto-activate when `settings.autoConfirmExtracted` (default true) — still `extracted` provenance, never `user_explicit`; CONTRADICT candidates always wait for the user. If the agent used a memory tool in the turn, skip background extraction entirely. Every viewpoint→event edge is written through an event payload (`Propose.events` / `Reinforce.events` / candidate adoption), never a side-channel SQL write, so `rebuild_projection` restores the full graph; replay skips event ids whose nodes were purged.
- `buildLedgerRecallXml` / `buildLedgerMemoriesXml` emit `<item id="..." v="..." date="YYYY-MM-DD" confidence="...">` and a separate `<memory_conflicts>` block; escape all memory content before interpolation in prompt XML. Conflicts and candidates are never treated as facts until the user confirms. `MEMORY_CONTEXT_RULES_ZH` (always sent when memory is enabled) explains profile/conflict handling; `MEMORY_TOOL_RULES_ZH` is appended only when memory tools are enabled via `buildMemoryRules`. `memory_restore` only works when the current conversation supplies id + version; otherwise tell the user to restore in 历史与归档 → 记忆归档. `memory_timeline` is read-only: it calls `memory_ledger_recall` with `expand=true` and an `as_of` (default 7 days ago) and returns structured viewpoint changes/reasons/events/quotes. `recall(as_of=T)` reconstructs each viewpoint's version **and status** at T by replaying the ledger; `changes` is queried from `memory_versions.created_at > T` directly, so viewpoints created after T appear as v0→v1 even though they are absent from the historical items, and each change only carries event ids whose quoted evidence intersects that transition's `source_ids`. Review narrative (`src/core/memory-narrative.ts`) always offers the faithful structured timeline; the optional utility-model narrative (`label: 'memory-narrative'`) may only use facts from that timeline, and model-facing timeline text is hard-capped (6000 chars total, 240 per quote). The chat loop calls recall with `include_events=false` because it only consumes viewpoints/conflicts; the memory page and `memory_timeline` request the event graph.
- Memory content is validated at the shared Tauri write boundary (`validate_memory_content`): 2–1000 characters, no control/invisible characters, no `<`/`>`/backtick markup. Background extraction additionally filters secrets, paths, emails and transient task state via `isMemoryContentAllowed`; a forgotten memory blocks automatic re-extraction (`outcome=forgotten`) until the user explicitly remembers again.
- Legacy `memories` rows in `besides.sqlite` are imported once at startup (`legacy_memories_migrated` flag) preserving status, source provenance and legacy second/ms timestamps, then cleared from `besides.sqlite`; invalid/unknown-status rows count as failures, so row failures leave the source table and flag intact for the next start to retry. Permanent conversation purge also removes ledger evidence for those messages (skipped only while the ledger is unavailable so trash can still be emptied).
- Model limits come from `src/core/model-meta.ts`: local catalog first, provider `/models` metadata when it exposes limits. Most gateways do not, so the catalog is the primary source.
- A provider is one endpoint plus a `models` array. Never duplicate a provider just to add a model; model selection is by `activeModelId`, background work by `utilityModelId`.
- Model IDs can be pulled from the provider's `/models` into an editable datalist. Manual entry must keep working.
- KB import targets `selectedBase` on the KB page, which is independent of the chat binding (`activeBase`). Importing into an unbound library is valid.
- Large files are picked with the Tauri dialog and read natively (`read_text_file` / `mineru_convert`); do not push file bytes through base64 IPC when a local path exists.
- Never call blocking `reqwest` inside an `async` command directly: it creates and drops its own Tokio runtime and panics. Wrap the blocking body in `tauri::async_runtime::spawn_blocking`; managed state that must move into the closure is `Arc<...>`.
- Windows: `src-tauri/src/main.rs` must keep `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`, otherwise release builds open a console window behind the app. Debug builds intentionally keep the console for logs.
- Spawn STDIO MCP children with `CREATE_NO_WINDOW` (`cmd.creation_flags(0x0800_0000)` on Windows). Without it, every `uvx`/python server flashes a terminal window at startup. On macOS GUI apps launch with a minimal PATH, so `spawn_stdio` resolves the command against an augmented PATH (`~/.local/bin`, `~/.cargo/bin`, `~/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/local/bin`) and expands a leading `~/`; missing commands surface a clear 找不到 STDIO 命令 error. The MCP command/args inputs disable macOS autocorrect so `--from` is not rewritten to an em dash.
- A knowledge base's embedding model is fixed while its index is in use. Changing it re-embeds the stored `kb_chunks.text` with the new model (`kb_base_chunk_texts` → `embedTexts` in batches → `kb_reembed_base`) and swaps vectors plus model name in one transaction; chunks are kept, searches continue on the old vectors until commit, and a failed/cancelled rebuild leaves the old index intact. Cancellation is available through embedding; once the atomic DB commit starts, disable cancellation and label the commit phase. Never silently mix models or clear chunks on a model change.
- Conversations have three states: 最近 / 已归档 / 回收站, driven by `archived_at` and `deleted_at`. Sidebar delete is soft (`trash`), never a hard delete; only `conversations_purge` removes rows, and it must also remove `conv_search` and `conv_chunks`. Trash auto-purges after `TRASH_RETENTION_DAYS` (30) on startup and when the trash tab opens.
- History search is hybrid: FTS5 keyword index (`conv_search`, trigram tokenizer, rebuilt per conversation inside `save_conversation`) plus message-level vectors in `conv_chunks`. Do not put conversation history into `kb_bases`; it would pollute the KB UI and model-switch rules. Merge both result lists with the RRF helper in `src/core/history.ts`.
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
- KB import must stay cancellable and observable: keep the stage labels and the cancel flag. Never send file bytes as `number[]` over IPC; use `writeUploadFileBase64`.
- Chat abort is a first-class path: adapters must return silently on `signal.aborted`, and `runChat` finalizes the partial assistant message. Do not turn aborts into error banners.
- Switching conversations or starting a new one must NOT abort a run: generation is per conversation. `runsRef` keeps a live transcript per conversation id, `runningIds` drives the sidebar dot and the active view's stop button, and `runChat`'s `publish` only paints the visible chat. Only `stop()`, trash/archive/purge, and the run's own completion end it. `openConversation` shows a live run's messages instead of the stale SQLite copy.
- Composer queueing is per conversation (`src/core/outbox.ts`). Enter while generating appends to the conversation's outbox instead of being dropped; Ctrl/Cmd+Enter puts the typed message at the front and aborts the run; Stop only aborts and holds the queue. A natural finish (including an error) or an interrupt drains the next item. `runChat` takes `focus` so a background drain never steals the view, rechecks that focus is still current after keychain preflight, reserves the conversation in `startingRef` with its abort controller before its first await (two fast sends cannot both start; archive/trash/purge can abort a run still waiting for keychain hydration), paints the user turn right after registering the run, reuses the previous run's title for a drained turn, and returns a rejected `queueItem` to the front of the queue instead of losing it. `RunLifecycle` in `src/core/run-lifecycle.ts` tracks in-flight saves: destructive archive/trash/purge cancels the run, discards unsaved partial output, and applies the state change after any write has settled, so a late save cannot recreate a purged conversation. Manual compaction is separately cancellable and awaited before destructive state changes. Image attachment decoding must finish before Enter snapshots the composer. Queued rows keep two actions only: fetch back into the composer for editing, or delete. The outbox is memory-only and is dropped on archive/trash/purge.
- Adjacent user turns are folded for the request only (`normalizeUserTurns` in `src/core/messages.ts`): an interrupted run can leave the transcript ending in a user message, and strict providers reject two user turns in a row. Never mutate the stored transcript for this.
- Chat stats are estimates (`src/core/metrics.ts`): the header shows the approximate context size from characters (CJK-aware), reserves about 1k tokens per retained image and estimates tool-schema size from its serialized text; the composer shows the last step's TTFT/TPS. Never present them as billing-accurate token counts.
- Context compaction is available manually (chat header) and automatically after a successful turn when `settings.autoCompact` and the context ratio reaches `compactThreshold`. `src/core/compact.ts` summarizes the older prefix with the utility model via `complete` (`reasoning: 'off'`), keeps the recent tail verbatim, and returns an assistant message with `kind: 'summary'`; the Anthropic adapter maps this leading summary to a user-context block because Messages API requires the first turn to be user. Split points must never leave a `tool_result` without its assistant `tool_call`. Compaction estimates count text/tool schemas and conservatively reserve image tokens; these remain approximate, not billing-accurate. Summary failures are best-effort and never replace a good transcript. Manual compaction has a cancellable per-conversation task; archive/trash/purge abort and await it before changing state, and it holds the send/edit guard until the compacted transcript is saved. `compactMessages` aborts the summary after 90s. Short but large transcripts remain eligible for automatic compaction; tiny prefixes (<200 estimated tokens) are skipped. The serialized prefix carries the same message stamps, and the summary text begins with a harness-generated date range (`以下为 A 至 B 的对话摘要：`) computed from covered timestamps, never from model output; the summary's `createdAt` is the last covered timestamp.
- New-chat starter suggestions are generated in the background by `src/core/starters.ts` on the utility model (`reasoning: 'off'`, label `starters`) after about 60s of idle (no active runs/compaction/import). Context is bounded: active memories plus the last few messages of the 6 most recently updated active conversations; output is cleaned, deduped against consumed items/defaults and capped at 6. The queue plus fingerprint/TTL metadata lives in localStorage (`besides.starters.v1`) so cold start renders instantly; 3 are shown, padded with defaults, and clicking one fills the composer and consumes it. Regenerate only when the fingerprint changes or the 72h TTL expires; consuming the queue below 3 marks it for one replenishment, while a short batch returned by the model is accepted and not retried automatically (no 60s loop). Failures back off for 10 minutes. Settings switch `enableStarterSuggestions` defaults on.
- Enter-to-submit (chat composer, KB search) must ignore keystrokes while an IME is composing: check `isComposing`, legacy `keyCode === 229`, and a `compositionstart`/`compositionend` ref via `src/core/ime.ts`. Chinese IME users must be able to commit an English word with Enter without sending the message.
- The brand mark is the leaning lowercase b (`LogoMark` in `App.tsx`), using `--logo-ink` / `--logo-clay` so it switches between paper and ink automatically. App icons are generated from `design/app-icon.png` (1024px) with `npx tauri icon design/app-icon.png`; after changing icons, touch `src-tauri/build.rs` before `tauri build`, otherwise Tauri's cached Windows resource keeps the old exe icon even though `icons/icon.ico` is new. Windows NSIS installer/uninstaller icons are wired in `src-tauri/tauri.windows.conf.json` (`bundle.windows.nsis.installerIcon` / `uninstallerIcon` → `icons/icon.ico`); without them NSIS keeps its stock icon. WiX/Tauri exposes no MSI package-icon option — the generated `main.wxs` already sets `ARPPRODUCTICON`/ProductIcon for Add/Remove Programs and shortcuts, while Explorer shows the generic Windows Installer icon for `.msi` files.
- On Windows, `run()` also sets the main window icon from the embedded app icon resource. Without it the declarative window has no `WM_GETICON`, and Explorer can keep showing a cached old exe icon in the taskbar even after the binary is replaced. If the taskbar still shows the old mark after a rebuild, run `ie4uinit.exe -show` or restart Explorer.
- Chat page heartspeech layout (`src/core/heartspeech.ts`, `src/ui/useHeartspeech.ts`, `html[data-hs-layer="on"]` styles, `MessageRow` voice components): keep the conventional chat presentation for the message stream (user turns as right-aligned bubbles with avatar, assistant avatar/label, system sans body font matching the header) — the heartspeech additions are the centered 780px column, the distinct collapsible "思考过程" box, low whispers (`低语 · N 条`, default collapsed, Ctrl/Cmd+Shift+L mute, never the only carrier of information), memory interjections from ledger refs (expired `valid_to` entries are `已失效`) and source badges. Flags live in `besides.heartspeech.v1` and mirror to `data-hs-layer` / `data-hs-whisper` / `data-hs-memory`; `data-hs-layer="off"` must keep the original chat DOM path intact. Never add named sub-personas or "who said" labels for model voices; whisper/memory prose uses the same sans font as chat text so it does not feel like a separate serif document. Evidence annotations (whispers, memory interjections, source badges) are produced after the reply finishes, so they render after the reply/tool rows (before source badges), never between reasoning and the reply.
- Accent budget: `--accent-warm` is the single exception to the one-accent rule and may only mark memory interjection rules, source badges and pending actions — never selection, primary buttons or focus rings (those stay `--accent`). On the chat page, `--accent` + `--accent-warm` occurrences per screen are capped at 6; `--tool` amber rows keep their own semantic status and do not count.
- Evidence annotations (`src/core/heartspeech-annotations.ts`) run after a successful reply on the utility model (`complete`, `reasoning: 'off'`, label `heartspeech`, 512 tokens), separate from the main chat request and never fed model `reasoning` parts. Evidence is the latest user original, the visible reply, tool calls/results, the recalled ledger memory snapshot, plus prior conversation context (last 6 user/assistant messages before the latest user turn, 500 chars each, text only, no reasoning) so replies that build on earlier turns are not marked unverified. Output JSON is validated: whispers need at least one evidence id from that bundle (`user` / `context` / `tool` / `memory`; context refs are labeled 上下文), filler/untraceable items are dropped, memory refs are resolved from the snapshot (never model-written memory text), max 3 whispers / 2 memory refs / 2 sources. `verified` sources may rest on tool, memory or context evidence. The result is persisted only on that message through `annotate_message` (display-only `whispers`/`memoryRefs`/`sources`; never provider requests, titles, search or memory extraction). `save_conversation` merges these display fields forward from the prior row so a late annotation finishing after the next turn cannot be lost. Late annotation updates are display-only: the transcript scroll effect skips them via `isAnnotationOnlyUpdate` (`src/core/message-updates.ts`), so a reader parked at the bottom is not shifted when annotations arrive.

## Notes

- Reference repos in `refs/` have their own `AGENTS.md`; read them before borrowing code. Do not copy their commands, paths, or release rules into BeSides.
- This repo's git history starts at `chore: scaffold Tauri v2 project`; keep commits phased and independently usable.
