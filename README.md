# BeSides

![BeSides — 本地优先的个人桌面 AI 助手](design/banner.svg)

本地优先的个人 AI 助手。Tauri v2 + React 19 + TypeScript + Rust，使用系统 WebView（Windows WebView2 / macOS WKWebView / Android WebView），无 Electron、无内置 Chromium。

## 功能

- 多供应商 / 多模型对话：OpenAI Chat Completions、OpenAI Responses、Anthropic，外加任意 OpenAI 兼容网关；流式输出与推理过程展示（推理内容只显示、永不回传）。
- 图片输入：粘贴 / 拖拽 / 选择，自动降采样为 WebP；历史图片按轮数预算随请求携带，本地转录永远保留全图。
- MCP 工具：Streamable HTTP 与 STDIO，工具名按服务命名空间隔离。
- 长期记忆：内置 ledger 引擎在后台自动整理事件、观点与思考线索，支持语义召回、自动消解矛盾（旧说法降权留在回忆池）与回顾时间线。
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

## Android（个人真机使用）

Android 版本面向自用（Android 8.0+，arm64）：GitHub Releases 会附带 CI 构建的 arm64 自签名 Release APK（`BeSides_*_android-arm64.apk`），直接下载安装即可（需允许安装未知来源应用）。调试包与 Release 包使用不同的 `applicationId`（调试包为 `com.local.besides.debug`），可以同时安装、互不覆盖；卸载任一包都会清空该包自己的本地对话与 Keystore 凭据。

本地构建需要 Android Studio 的 SDK / NDK / JDK，并设置 `ANDROID_HOME`、`NDK_HOME`、`JAVA_HOME`（或写 `src-tauri/gen/android/local.properties`）：

```powershell
npx tauri android build --debug --apk -t aarch64   # 真机调试包（模拟器用 x86_64）
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

Release 签名通过环境变量 `ANDROID_KEYSTORE_PATH`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`（或 `src-tauri/gen/android/keystore.properties`，该文件已被 gitignore）提供。本地工作区的正式 `keystore.properties` 与 `besides-release.jks` 位于仓库外上级目录的 `../signing/`，需要签名构建时把 `keystore.properties` 复制到 `src-tauri/gen/android/` 或在当前终端设置上述环境变量；缺少签名配置时 release 构建会直接报错退出，不再静默产出 `*-unsigned.apk`。CI 使用仓库 Secrets 中的同名凭据，keystore 文件不入库。

首次使用在设置页手动填写供应商，API Key 存入 Android Keystore。手机端左上角「☰」打开抽屉：最近对话、新对话、历史与归档、设置、MCP 都在里面；输入框下方一排快捷按钮是刷新工具、心流、大纲、压缩与工具入口。Android 上 MCP 仅支持 Streamable HTTP（不能启动本地 STDIO 进程）；系统返回键会依次关闭图片预览/底部菜单/抽屉、从其他页面回到聊天页，再退到后台；软键盘弹出时输入框保持在键盘上方。`src-tauri/gen/android` 主体已入库；其中 Tauri 生成的 Gradle glue 文件（`tauri.settings.gradle`、`app/tauri.build.gradle.kts`、`generated/` 等）被 gitignore 且不入库，fresh clone 后请先在仓库根运行一次 `npx tauri android build --debug --apk -t aarch64` 生成它们并配置 SDK 路径，再用 Android Studio 打开。详细设计与已知限制见 `docs/decisions.md` D25。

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
- `src/core/` — 协议无关的核心（统一消息模型、提供方适配器、嵌入 / 记忆 / 历史）。
- `src/pages/` + `src/ui/` — 页面与叶子组件；状态集中在 `App.tsx`。
- `src-tauri/src/` — SQLite 存储（版本化迁移）、MCP 客户端、记忆账本桥接。

状态：Windows 端已打包验证（MSI + NSIS）；macOS Universal DMG 已由 CI 构建并随 Release 发布（尚未在 Mac 真机安装验证）；Android 已在模拟器和真机验证（安装、Keystore、流式对话、持久化、软键盘、返回键、剪贴板与手机布局），CI 构建的 arm64 签名 Release APK 已随 v0.1.27 发布。CI 同时会在每次 main 推送 / PR 时构建 Android 调试 APK，Android 构建问题不再拖到发版才暴露。
