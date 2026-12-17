# BeSides

![BeSides — 本地优先的个人桌面 AI 助手](design/banner.svg)

本地优先的个人桌面 AI 助手。Tauri v2 + React 19 + TypeScript + Rust，使用系统 WebView（Windows WebView2 / macOS WKWebView），无 Electron、无内置 Chromium。

## 功能

- 多供应商 / 多模型对话：OpenAI Chat Completions、OpenAI Responses、Anthropic，外加任意 OpenAI 兼容网关；流式输出与推理过程展示（推理内容只显示、永不回传）。
- 图片输入：粘贴 / 拖拽 / 选择，自动降采样为 WebP；历史图片按轮数预算随请求携带，本地转录永远保留全图。
- MCP 工具：Streamable HTTP 与 STDIO，工具名按服务命名空间隔离。
- 知识库：全局多库，MinerU 原生解析 PDF / 扫描件，bge-m3 嵌入 + 余弦检索。
- 长期记忆：版本化写入（manual > tool > extracted 优先级），后台 Gatekeeper → Extract → Smart Add。
- 历史会话：FTS5 关键词 + 语义向量混合检索（RRF 融合），归档 / 回收站 / 30 天保留期；内置工具可读带时间的历史消息，空检索词返回最近 3 个对话（含归档）。
- 时间感知：每条用户消息按发送时间标记，长间隔自动注明“距上一条消息多久”，压缩摘要和记忆也携带时间；可在设置中可选开启按系统时区推断的大致所在地（默认关闭）。
- 明暗主题、聊天地图大纲、KaTeX 公式、GFM 表格。

## 快速开始

```powershell
npm install
npm run tauri dev        # 桌面开发模式
```

在设置页手动填写供应商（Base URL / API Key / 模型）即可开始使用。

## 下载

预编译安装包见 [Releases](https://github.com/YangLeiSX/BeSides/releases)：Windows 提供 NSIS（推荐）与 MSI，macOS 提供 Universal DMG（Apple Silicon 与 Intel 通用）。安装包未签名，首次运行的放行步骤见 Release 说明。

## 许可

[MIT](LICENSE)

## 验证命令

| 命令 | 用途 |
|---|---|
| `npm test` | vitest 单测 |
| `npm run lint` | ESLint（typescript-eslint + react-hooks） |
| `npm run build` | 类型检查 + 打包前端 |
| `cd src-tauri && cargo test` | Rust 单测 |
| `npm run ui:check` | Playwright 全页面截图检查（需 dev server） |
| `npm run perf:stream` | 流式渲染长帧探针 |
| `BESIDES_LIVE=1 npx vitest run tests/live` | 真实端点联测（需 `.env`） |
| `$env:VITE_BESIDES_SELFTEST='1'; npm run tauri dev` | 应用内端到端自测，日志写入 `%APPDATA%\com.local.besides` |

## 仓库导览

- `AGENTS.md` — 仓库唯一事实源：布局、硬性规则、不变量，改代码前先读。
- `docs/decisions.md` — 关键技术决策（grilling 问答格式）。
- `progress.md` — 跨会话交接台账（仅本地保留，已加入 `.gitignore`，不随仓库发布）。
- `src/core/` — 协议无关的核心（统一消息模型、提供方适配器、KB / 记忆 / 历史）。
- `src/pages/` + `src/ui/` — 页面与叶子组件；状态集中在 `App.tsx`。
- `src-tauri/src/` — SQLite 存储（版本化迁移）、MCP 客户端、原生 MinerU。

状态：Windows 端已打包验证（MSI + NSIS）；macOS 已配置未构建。
