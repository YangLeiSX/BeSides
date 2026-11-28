# BeSides — Agent Guide

This is the single source of truth for agents working in this repo. Read `docs/decisions.md` for why decisions were made, and `progress.md` for cross-session state.

## Project

BeSides is a personal desktop AI assistant built with **Tauri v2 + React + TypeScript + Rust**. It uses the OS native WebView (WebView2 on Windows, WKWebView on macOS). No Electron, no Flutter, no bundled Chromium.

## Layout

```
src/                    React UI + TypeScript core
  core/
    types.ts            unified message/tool model (the contract between all providers and tools)
    http.ts             Tauri plugin-http fetch wrapper (CORS bypass)
    sse.ts              SSE frame parsing
    providers/          openai-chat / openai-responses / anthropic adapters
    kb.ts               chunking, embeddings, cosine search helpers
    memory.ts           memory types, XML injection, pipeline prompts
    ipc.ts              typed wrappers over Tauri invoke
src-tauri/
  src/mcp.rs            MCP client: Streamable HTTP + STDIO, JSON-RPC, tool registry
  src/store.rs          SQLite: conversations, servers, KB, memories
  src/lib.rs            command handlers + app bootstrap
tests/                  vitest unit tests for TS core
docs/decisions.md       key decisions in grilling Q&A format
progress.md             cross-session handoff ledger (always update before ending a session)
refs/                   cloned reference repos (not part of this project's build)
```

## Hard rules

1. **Never add a provider-specific branch outside `src/core/providers/`.** The unified `Message` / `ToolSchema` / `StreamEvent` model in `src/core/types.ts` is the only contract. Tool execution, memory, and KB must not know which protocol is in use.
2. **`.env` is gitignored.** Never commit keys. Never print key values in logs, tests, or agent replies.
3. **MCP tool names are namespaced** as `<serverId>__<toolName>`. Routing uses the structured `serverId` / `remoteName` fields on `McpToolInfo` (not string splitting). Never expose raw MCP tool names to the model.
4. **KB chunking parameters are fixed** at 1200 chars / 150 overlap for a given embedding model. Changing the embedding model requires rebuilding that library's index.
5. **MinerU parsing goes through MCP**, not a hand-written HTTP adapter. The parser is behind an interface so the upload/convert path can be swapped.
6. **Skills, workspace binding, and standalone web search are out of scope** for this version.
7. **Every change to Rust must pass `cargo test`; every change to TS must pass `npm test`.** Update `progress.md` after verification.

## Commands

| Command | Purpose |
|---|---|
| `npm install` | install JS deps |
| `npm test` | vitest unit tests |
| `npm run build` | typecheck + vite bundle |
| `npm run tauri dev` | desktop dev mode |
| `cd src-tauri && cargo test` | Rust unit tests |
| `npm run tauri:build` | release bundles |

## Verification surface

- TS: SSE parsing, three provider adapters, chunking/cosine/search, memory XML.
- Rust: SSE JSON-RPC parsing, SQLite round-trip, KB cosine search.
- Manual: real endpoint from `.env`, MCP handshake with MinerU Gradio server, one PDF through KB.

## Notes

- Reference repos in `refs/` have their own `AGENTS.md`; read them before borrowing code. Do not copy their commands, paths, or release rules into BeSides.
- This repo's git history starts at `chore: scaffold Tauri v2 project`; keep commits phased and independently usable.
