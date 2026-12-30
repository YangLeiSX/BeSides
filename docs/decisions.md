# BeSides 关键决策记录

本文件按 grilling 风格记录：问题 → 推荐答案 → 决定 → 理由。`/grill-my-with-docs` 未安装，改用 `grilling` 技能格式整理已完成的问答。

## D1 — 桌面壳选什么？

- 问：Electron / Flutter / 原生 WebView？
- 推荐：Tauri v2 + React + TypeScript。
- 决定：**Tauri v2**。
- 理由：Electron 包体和内存过大；Flutter 桌面端页面优化差、且是移动优先。Tauri 用系统 WebView（Windows WebView2 / macOS WKWebView），包体小、冷启动快，前端仍是 TS。
- 参考：`refs/pake` 的 `src-tauri/tauri.{macos,windows,linux}.conf.json` 分平台配置、`src-tauri/src/app/local_site.rs` 本地资源装载。不复用其 `src/inject/*`（那是给第三方网页注入的）。

## D2 — 是否 fork 现有项目？

- 问：fork Kelivo/Chatbox，还是重写？
- 推荐：选 Tauri 就必须重写。
- 决定：**重写**。Kelivo/Chatbox 作为行为规格和算法参考，不作为代码库继承。
- 理由：Flutter/Electron 代码无法直接搬进 Tauri；强行 fork 等于同时维护两个栈。

## D3 — 模型协议范围？

- 问：支持哪些供应商协议？
- 决定：**OpenAI Chat Completions、OpenAI Responses、Anthropic Messages**，外加 OpenAI 兼容端点（`.env` 中的 Qwen3.8-Flash-Next）。
- 理由：覆盖实际使用面；Gemini 等不做。三种协议必须先收进统一内部消息模型，否则 MCP/记忆/知识库工具要在三处重复接。

## D4 — 知识库形态？

- 问：一会话一库 / 全局多库 / 会话附件？
- 决定：**全局多库**，会话可选择绑定。
- 理由：跨会话复用同一份资料，符合个人知识库使用习惯。

## D5 — 嵌入来源？

- 问：Anthropic 没有 embeddings API，向量从哪来？
- 决定：**远程服务器自托管 bge-m3**（1024 维），走 OpenAI 兼容 `/embeddings`。
- 理由：`.env` 已提供 `EMBED_BASE_URL` / `EMBED_MODEL_ID=bge-m3`；数据不出内网。换嵌入模型需重建索引。

## D6 — MinerU 怎么接？

- 问：自写 Gradio HTTP 适配器，还是用官方 MCP？
- 决定：**用官方 MCP**：`gradio`（Streamable HTTP，工具 `convert_handler`）+ `upload_file_to_gradio`（STDIO，`uvx --from gradio[mcp] gradio upload-mcp <url> <dir>`）。
- 理由：实测自托管 MinerU 的 Gradio MCP 握手成功（Gradio 1.30.0，协议 2025-06-18），工具描述明确要求先上传再转换。省掉自写适配器。
- 风险：`convert_handler` 返回格式需用真 PDF 实测；解析器放在接口后面以便切换。
- 2026-11-28 实测：STDIO 上传工具名为 `upload_file_to_gradio`，参数是 `file`（绝对本地路径），返回 `content[0].text` 为 Gradio 文件 URL；应用侧已按此修正。HTTP 端 `convert_handler` 在该部署上对任何输入（PDF/PNG、tier 0–2、带/不带 page_range）都返回 `isError: true` + `pop index out of range`；同一文件的 Gradio 原生 `/gradio_api/call/convert_handler` 能正常完成转换。判断为 Gradio 1.30.0 MCP 多输出映射的服务端缺陷，客户端无法修复，等待服务器升级。详见 `progress.md`。

## D7 — MCP 范围？

- 问：预置哪些 MCP server？
- 决定：**只留通用接入能力**，不预置。MinerU 的两个 server 作为知识库依赖由应用自己注册。
- 理由：用户自定义优先；`.env` 中的 Bailian 网关用于连通性测试。

## D8 — 记忆系统？

- 问：Kelivo 的四阶段记忆管线要不要第一版上？
- 决定：**要**。Gatekeeper → Extract → Smart Add → Distiller，外加 inline 工具；四类记忆 identity/workflow/voice/instruction。
- 理由：这是用户明确喜欢、Chatbox 没有对等实现的能力。

## D9 — 联网搜索 / 技能 / 工作目录？

- 决定：不做独立 web search 模块，改用供应商原生服务端工具（DeepSeek `deepseek_web_search` / `deepseek_read_url`，必须官方 endpoint）；技能系统后置；Agent 不绑定工作目录。
- 理由：用户明确要求。

## D10 — 向量检索实现？

- 决定：**SQLite BLOB 存向量 + Rust 内余弦计算**，不引入向量数据库。
- 理由：个人规模（万级 chunk）足够；避免 sqlite-vec/LanceDB 的跨平台依赖风险。

## 未决问题（进入 progress.md 跟踪）

- DeepSeek 服务端工具在统一工具模型中的表示形式（已透传 `{type}`，真实返回未验证）。
- macOS 构建机器（本地 Mac 或 CI）。
- MinerU `convert_handler` 的 Gradio MCP 多输出缺陷，需服务器端升级（见 D6 实测记录）。

## D11 — 记忆与标题用独立模型？

- 决定：增加可选「后台模型」（供应商 + 模型 ID），记忆整理与对话标题共用；留空则跟随当前聊天供应商。
- 理由：聊天用大模型，摘要/标题用小模型，成本和延迟都更合理；两件事都是后台短任务，不需要聊天模型的能力。
- 实现注意：标题只更新 `title`（`rename_conversation`），不能覆盖消息 JSON，否则慢任务会覆盖新消息。

## D12 — 模型参数与 .env 导入？

- 决定：供应商配置增加上下文窗口、最大输出、思考强度；优先读取供应商 `/models` 元数据，没有则用本地模型表推断。产品内移除 `.env` 导入，只保留给 live 测试和自测脚本。
- 理由：多数 OpenAI 兼容 `/models`（包括当前的 Qwen 网关）不返回上下文信息，纯自动检测不可靠；本地模型表兜底更实用。用户明确要求手填配置，`.env` 只用于测试。
- 注意：思考强度默认「不干预」，避免给不支持的供应商发送额外字段；只有用户选择非默认值时才映射到 `reasoning_effort` / Anthropic thinking / Responses reasoning / Qwen `enable_thinking`。

## D13 — 一个供应商多个模型？

- 决定：**供应商 = 一个端点（Base URL/Key/协议）+ 多个模型**。每个模型独立保存上下文窗口、最大输出和思考强度；聊天与后台模型按模型条目选择。
- 理由：同一网关通常提供多个模型，重复填写 Base URL 和 Key 既啰嗦又容易写错；模型参数本来就是按模型而不是按端点变化。
- 迁移：旧的单模型配置自动迁移为一条模型记录，旧的后台供应商/模型字段映射到对应模型条目。

## D14 — MinerU 继续走 MCP 吗？

- 决定：知识库导入改走**原生 Gradio API**：`/gradio_api/upload` 上传，`/gradio_api/call/convert_handler` 触发解析，读取 SSE 最终事件里的结构化 JSON 并转成 Markdown。
- 理由：官方 Gradio MCP 的 `convert_handler` 在该部署上对任何输入都返回 `isError: true` + `pop index out of range`，是 Gradio 1.30 多输出映射的服务端缺陷，客户端无法修复；原生 API 已实测可用。
- 后果：MCP 注册保留给其他工具场景，但知识库不再依赖 MinerU MCP；解析逻辑集中在 `src-tauri/src/mineru.rs`，后续仍可替换。

## D15 — 推理内容要不要回传？

- 问：Anthropic thinking block / OpenAI Responses reasoning item 需要在工具轮次之间回传吗？
- 决定：**不回传**。推理内容只用于展示，适配器转换消息时丢弃 `reasoning` part。
- 理由：回传签名后的 thinking / encrypted reasoning 需要原样保存并续传供应商私有载荷，会打破统一消息模型；本产品的个人助手 + 工具调用场景即使丢失这部分上下文也够用。
- 后果：多轮工具调用时个别模型可能重复思考或损失少量上下文，这是接受的取舍。

## D16 — 对话归档、回收站与历史搜索？

- 问：批量归档/回收站怎么做？历史搜索是塞进隐藏知识库，还是另有实现？
- 决定：归档和删除都是**软状态**（`archived_at` / `deleted_at`），回收站保留 30 天后自动清理；批量操作走 `conversations_set_state` / `conversations_purge` 两条命令。历史搜索采用**关键词 + 语义混合**：关键词走 SQLite FTS5（trigram 分词，中文可子串匹配），语义走独立的 `conv_chunks` 向量表，两路结果用 RRF 融合。
- 理由：把历史塞进 `kb_bases` 会污染知识库列表和聊天绑定下拉框，还要和 KB 的嵌入模型切换逻辑纠缠；独立表可以按消息 ID 增量索引。纯向量搜索在嵌入服务不可用时完全失效，纯关键词又找不到换词后的旧对话，混合能兼顾。
- 索引一致性：消息按稳定 `id` 建 FTS 行，文本哈希存进索引；编辑/重新生成后哈希变化，后台只补嵌入变化的消息，旧向量不会命中已删除内容。回收站中的对话保留索引但被 `deleted_at` 过滤，恢复后立即可搜；彻底删除时同时清理 FTS 和向量。
- 后果：聊天服务端每秒保存一次 → 每轮只重建该会话的 FTS 行，成本与消息长度线性相关；语义索引是后台重建，首次升级会分批补全，期间关键词搜索照常可用。
- 工具化：历史检索同时以**内置工具**提供，而不是注册成 MCP 服务。模型可用 `search_conversations(query)` 拿到对话 ID、标题、日期和片段，再用 `read_conversation(conversationId, aroundMessageId?)` 读取正文。默认开启，可在设置「对话」里关闭；搜索排除当前正在聊的会话，避免模型检索自己；`read_conversation` 只返回用户/助手的文字，并限制在约 6000 字符、单条 800 字符。
- 理由：历史是应用自己的 SQLite 数据，内置工具直接调用混合检索，不需要额外进程、端口和 MCP 生命周期；输出截断必须由客户端把控，否则整段旧对话会挤爆上下文。

## D17 — 记忆的写入、并发与助手权限？

- 问：后台记忆管道和用户下一轮对话并发时会不会互相破坏？助手能不能改/删记忆？冲突了谁优先？
- 决定（已更新为嵌入式账本）：记忆写入收敛到 `memory-ledger` crate 的公开 API，再由 `src-tauri/src/memory.rs` 的 Tauri 命令桥接给 UI、助手工具与后台管道。来源优先级为 **user > agent_tool > extracted > system**；记忆带版本号与追加式事件账本，投影可重放，全部存于独立 `memory-ledger.db`。
- 助手权限：工具提供 `memory_save`（新增或带 id 更正）、`memory_expire`、`memory_forget`、`memory_archive`、`memory_restore`；物理隐私清除 `purge` 只留给宿主。注入的 `<user_memory>` 每条带 `id` 和 `v`，工具只能使用这些 id，并须带 `expectedVersion`（来自 `v`）做乐观并发检查，过期返回 `conflict` 且不重试；助手工具写入记录 `actor=agent_tool` 而不是冒充用户。`memory_restore` 只在当前对话已给出隐藏条目 id/版本时可用，否则引导用户到「历史与归档 → 记忆归档」恢复。自动抽取的候选不能自动 active，必须由用户确认或更正。
- 后台管道：模块级 promise 队列串行化，仅处理最新一轮对话；Gatekeeper → Extract → Smart Add 的输出只通过 `propose_memory` 落为 `candidate`，支持 `supports`/`contradicts` 关系，不接受 Archive/Delete 等破坏性动作；Smart Add 的 `index`/`target` 明确为 0-based。本轮助手用过记忆工具时跳过后台抽取。
- 冲突与遗忘：`recall` 只返回 active 条目，未确认候选与冲突进入 `conflicts` 单独展示；只要开启记忆就注入画像/冲突理解规则，工具调用规则只在开启记忆工具时追加（`buildMemoryRules`）。`forget` 是软遗忘且建立抽取屏障（`propose_memory` 返回 `outcome=forgotten`），显式用户反馈可重新记住。永久删除对话会同步清理账本中的消息证据。
- 写入校验与提示词安全：共享边界 `validate_memory_content` 限制长度并拒绝控制字符/不可见字符/`<`/`>`/反引号；XML 构建时转义全部记忆内容。旧 `memories` 表在启动时一次性迁移进账本（保留来源与旧秒/毫秒时间戳，完成后清除旧表；无效内容/未知状态计为失败并保留旧表，下次启动重试）。
- 性能：记忆、标题等后台 `complete` 一律 `reasoning: 'off'`（Qwen 发 `enable_thinking: false`，OpenAI reasoning 模型降到 minimal/low）；账本 Tauri 命令通过 `spawn_blocking` 执行，打开账本失败不阻断应用启动。

## D18 — 图片输入怎么存、怎么发？

- 问：多模态模型需要读图，图片是存本地路径还是内联？三家协议怎么映射？
- 决定：新增 `ImagePart`，内容是**压缩后的 data URL**（长边 1568px、优先 WebP、单条消息最多 6 张、总大小 6MB）。选择、粘贴、拖拽都走 `src/core/images.ts`，用 canvas 缩放并去掉 EXIF，再存进会话 JSON。
- 映射：OpenAI Chat 用 `image_url`；Responses 用 `input_image`；Anthropic 用 `source.type=base64` 的 `image` block（需要从 data URL 拆出 media type 和 base64）。图片只出现在 user 消息上。
- 理由：本地路径在文件移动或权限变化后会失效，data URL 让历史记录自包含；但原图会撑爆 IPC 和 SQLite，所以必须先在 WebView 里压缩。视觉 token 也随分辨率增长，1568px 是常见上限内较安全的折中。
- 排除：历史搜索、记忆抽取、标题、复制都只看文本 part，不会把 base64 塞进提示词或索引。图片单独渲染，点击打开灯箱。
- 显示：图片渲染晚于首次布局，消息区在消息变化后的 120ms/500ms 再滚一次，并监听图片 `load` 事件，避免停在图片上沿。

## D19 — Minimap 里的工具调用怎么显示？

- 问：工具调用在聊天区占真实高度，但 minimap 只显示有文本的消息，于是工具所在位置出现一段空白。要不要把工具也画出来？怎么和消息区分？
- 决定：minimap 模型增加第三种 `tool` kind，覆盖「只有 tool_call 的 assistant 消息」和 `tool` 结果消息。工具块用独立的琥珀色 `--tool`，比消息块窄（5px）、最小高度更低（2px）；错误转红，执行中脉冲，激活时停止脉冲。
- 理由：空白不是 bug，而是数据源过滤掉了工具；工具是对话结构的一部分，应该可见。琥珀色与用户的 periwinkle、AI 的灰色形成三类，且不复用 `--warn`，避免「工具」和「警告」混淆。
- 面板：工具行显示「工具」标签和 `工具名 · 结果首行`，错误加「错误」标记；摘要先截 240 字符再压缩到 60，避免大 JSON 反复进入渲染。
- 可访问性：不能只靠颜色，面板保留文字标签和工具名，轨道块保留 `title` / `aria-label`。
- 取舍：只做到消息级，不拆分一条 assistant 消息里的多个并行 tool_call；密集工具调用时用更小高度减少重叠。纯 reasoning 消息仍可能留空，暂不单独着色。

## D20 — 模型对时间感知弱怎么办？

- 问：同一会话里刚说过的事，模型会说成“你上次提到的”；具体几号、周几、上次聊天是什么时候也说不清。要不要参考 DeepSeek 的 `latest_reminder` 角色，或者把时间拼进系统提示？
- 决定：**请求侧、供应商无关的稳定时间标签**。`src/core/time-context.ts` 的 `labelUserMessages` 在请求副本里给每条用户消息加 `[2026-12-10 周四 21:30]`，与上一条间隔 ≥ 30 分钟时追加“距上一条消息约 N 小时/天”。标签只由已存的 `createdAt` 推导，历史标签不会因后续轮次改变，因此前缀缓存保持稳定；存储的 transcript 不变。不发送任何 `latest_reminder` 这类供应商专用角色，也不假设具体网关支持它。
- 理由：大多数后端按对话前缀命中缓存；把动态的“现在”放系统提示会让前缀每轮失效，放尾部又会破坏上一轮消息、让上一轮输出重算。每条消息自带时间既稳定又能表达“刚才”和“上次”的差别。身份提示只需要说明标签含义和判断规则。
- 配套：`get_time_info` 保留用于其他时区的精确时间；压缩摘要的日期范围由 harness 按被覆盖消息的时间戳生成，正文仍由模型写；`read_conversation` 返回每条消息的 `at` 与会话 `startedAt` / `lastAt`；`search_conversations` 的 `query` 留空时返回最近 3 个对话（排除当前会话，合并 active 与 archived，回收站除外）。
- 记忆：`<item>` 增加 `date`（由 `updatedAt`/`createdAt` 推导，兼容旧数据的秒级时间戳）；规则要求时间敏感内容以当前时间为准。记忆仍留在系统提示中，只有记忆实际变化时才让缓存失效。
- 所在地：不依赖操作系统精确定位，只把系统 IANA 时区映射到粗略城市（如 `Asia/Shanghai → 上海`）；设置项 `autoLocation` 默认关闭，开启后以静态系统行发送给所有供应商，表里没有的时区不输出。这样普通聊天场景够用，也避免把精确位置发给模型。
- 取舍：没有做 API 级缓存命中实测（Qwen / 豆包 / Strata 等）；DeepSeek 的 `latest_reminder` 格式未采用。

## D21 — 心声流的低语、记忆插话与来源徽标从哪来？

- 问：reasoning 不是低语；预览里的低语/记忆插话/来源徽标如果只是假数据，怎么在真实对话里成立？
- 决定：新增后台**证据注释任务**（`src/core/heartspeech-annotations.ts`）。每一轮成功回复后，用 utility model（`reasoning: 'off'`，label `heartspeech`，512 tokens）读取证据包：本轮用户原话、可见回复、工具调用/结果、本轮召回的记忆快照、以及此前最多 6 条用户/助手对话上下文（每条截断 500 字，不含 reasoning）（不传 reasoning）。模型只输出结构化 JSON：低语（每条必须带 user/context/tool/memory 证据 id）、记忆引用 id、来源徽标类型；输出逐条校验，无证据/填充句/未知 id 全部丢弃，记忆文本只从快照解析，不采用模型生成的记忆内容。
- 修订：最初证据包只有本轮用户原话，承接前文的回复会被误标为“未核实”。现在把最近 6 条前文作为可引用上下文（`kind=context`，UI 标注“上下文 · 用户/助手”）纳入证据包，`verified` 也可以由上下文证据支撑。
- 存储：结果写入该助手消息的 display-only `whispers` / `memoryRefs` / `sources` 字段（`annotate_message` Tauri 命令，不更新标题/时间戳/搜索索引，不进 provider 请求、标题、记忆抽取或历史搜索）。`save_conversation` 合并旧行已有的这些字段，避免下一轮由旧前端快照保存时把刚完成的注释覆盖掉。
- 语义：低语是可选证据注释层，与模型自己生成的 reasoning 保持分离；记忆插话按 ledger id/version/日期渲染，过期/失效条目显示已失效而不是现行事实；来源徽标以文字+下划线/斜体双编码，不靠颜色单独传义。注释在回复完成后才生成，因此统一渲染在正文/工具行之后、来源徽标之前，不插在思考过程与回复之间，避免迟到的注释打乱阅读顺序。
- 理由：注入 reasoning 会把模型内部草稿伪装成可追溯证据，且内容无法校验；独立 utility 任务可以稳定约束引用范围、失败静默降级、不拖慢主回复，也不会把注释混进上下文缓存。
- 验收：`parseMessageAnnotations` 丢弃无引用、填充、伪造来源；`buildAnnotationInput` 收集本轮证据与最近 6 条前文上下文（不含 reasoning），`buildAnnotationPrompt` 列出上下文 id；`annotate_message` 与 `save_conversation` 的合并测试保护并发保存；`ui:check` 以 fixture 验证低语/记忆/来源渲染、回退，以及注释位于回复之后、来源徽标之前的顺序。

## D22 — 分层记忆图：原文 → 事件 → 观点 → 回顾叙述？

- 问：记忆账本原来只有“记忆 + 证据消息 + 关系”的扁平结构，自动抽取每轮都弹确认、召回是打分制、没有“观点为什么改变”的回溯。怎么对齐“分层图数据库”的原始需求？
- 决定：把记忆拆成三层。**L1a 原文层**继续用不可变 `messages/turns/conversations`；**L1b 事件层**新增 `event_nodes` + `event_evidence(event_id → message_id)`，只存从对话里抽取的事实性事件描述，不含判断；规范化内容相同且范围相同、7 天窗口内视为同一事件。**L2 观点层**复用 `memories`，只放会影响后续行动的判断/偏好，通过 `memory_event_edges` 挂到事件上，观点之间继续用 `supports/contradicts/supersedes/related_to`。**L3 回顾叙述**不是权威数据：始终生成忠实于时间线的结构化视图，另可选 utility model 生成叙述，提示词硬约束只能使用时间线内的事实、日期与原文，未记录原因时写“记录中没有说明原因”。
- 写入管道：Gatekeeper → （事件抽取：JSON `events[{content, evidence[message_id]}]`，只能引用本轮消息 id）→ `propose_event` 落 L1b → Smart Add 以事件为输入产出 NEW/SUPPORT/CONTRADICT 观点提议 → `propose_memory_linked(input, event_ids, auto_activate)`；提议自动带上事件引用的证据消息并写 `memory_event_edges('supports')`。
- 减少确认摩擦：NEW 观点在无矛盾且 `settings.autoConfirmExtracted`（默认开）时由 `propose_memory_linked` 在同一次提交里追加 `Activate` 事件，仍是 `actor=extracted`、`confidence=0.5`、`user_explicit=false`；CONTRADICT 永远保留为 candidate 等待用户确认，SUPPORT 仍无感强化。
- 关系与因果：采纳矛盾候选（`correct` 带 `from_candidate_id`）时，`Revise` 事件记录 `from_candidate_id`，投影写入 `supersedes` 边并把候选的事件边复制到目标；`Revise` 的 `source_ids` 继承候选的证据 id，用于精确定位“改变观点的那条原话”。所有观点→事件边都由事件载荷生成（`Propose.events` / `Reinforce.events` / 候选采纳），不走事件账本之外的直接 SQL；`rebuild_projection` 清空并重放 `memory_event_edges`，重放时跳过已被会话清理删除的事件 id，避免悬挂边。消息被 `purge_conversation` 删除时，同时删除 `event_evidence`、失去全部证据的事件节点及其观点边。
- 召回：`recall(as_of=T)` 取 T 时刻仍在的版本（`memory_versions.created_at <= T` 的最大版本），并按事件账本重放 T 时刻的状态，因此今天已归档/遗忘的观点在历史视图中仍按当时状态出现；`changes` 直接查询 `memory_versions.created_at > T`，T 之后新建的观点以 v0→v1 出现在变化里，即使它不在历史 items 中。每次变化只携带与该次 `source_ids` 证据相交的事件 id，避免把无关支持事件当成原因。返回 `events`（关联事件 + 原文引用）；`recall_expanded` 额外做 1 跳关系扩展（仅 active、匹配范围与有效期，得分 ×0.5），普通 `recall` 保持原评估基线不变。聊天注入调用 `include_events=false` 的轻量召回（只消费观点/冲突），记忆页与 `memory_timeline` 请求事件图。
- UI：记忆页新增回顾与叙述（datetime-local 选时间点 → 结构化变化卡片 + 可选生成叙述）、事件层列表、每条记忆的“详情与时间线”（版本、相关事件、原文出处、关系、账本事件）；设置页新增“自动确认新抽取的观点”开关。事件层列表随 `refreshAll` 的 revision 信号刷新，详情每次展开重新拉取，避免后台只新增事件/确认候选时显示旧数据。
- 模型输入预算：`formatRecallTimeline` 与 `memory_timeline` 的模型面输出按仓库既有工具预算硬截断（总量 6000 字符、单条原文 240 字符、当前观点 120 字符），避免长对话原文挤爆上下文。
- 验收：`memory-ledger/tests/event_layer_tests.rs` 覆盖事件证据必填与 7 天去重、NEW 自动生效与 CONTRADICT 不自动生效、as_of 版本重建与变化列表（含事件/原文/原因）、supersedes 边与事件继承、关系扩展召回、会话清理级联；`tests/extra-memory-actions.test.ts` 覆盖新两阶段管道、事件 id 透传、自动确认开关与无效证据丢弃；`tests/memory-narrative.test.ts` 覆盖结构化时间线与叙述提示词；`ui:check` 重新生成记忆页与设置页截图。

## D23 — 记忆内收进 ledger、自动消解与语义混合召回？

- 问：透明审计页面和显式记忆工具只是当前 debug 版用于观察效果；终态想要所有记忆逻辑内收到可独立复用的 `memory-ledger` 模块，自动处理矛盾，并且同时具备语义、事件与回看能力。如何落地且不把账本做成重依赖？
- 决定：**升级 `memory-ledger` 到 0.2.0，并成为记忆策略的唯一所有者**。新增 `engine` 模块承载提示词、输出校验、内容守卫、Gatekeeper → 事件抽取 → Smart Add → 线索摘要的完整状态机；宿主只负责执行返回的 `EngineJob`（utility 模型、reasoning off）并把原始文本交回 `begin_engine_turn` / `advance_engine_turn`，不再由 TS 拼提示词或解析模型结果。`render` 模块拥有 `<user_profile>`、`<former_memories>`、规则文本和叙述提示词；`ContextView` 直接带回 `context_xml` 与 `rules`。
- 自动消解：`resolve_contradiction` 让新说法成为 active 观点；旧说法**不删除**，转为 `status='superseded'`、置信度衰减（`old × 0.25`，下限 0.05）、记录 `valid_to`、写入 `superseded_by` 的 `supersedes` 边与 `Supersede` 事件。旧说法继续留在召回池里，带明显 `status=superseded`、低置信度、失效日期和取代者；正常问题下权重 ×0.35，回看型问题（以前/之前/原来/为什么改…）×1.8；普通召回最多占 2 个槽位，回看型最多 3 个。用户再次主张旧说法时通过 `Revive` 事件复活并反过来取代当前说法。只有推论（非当前用户原话）不能自动覆盖用户确认过的记忆，仍作为冲突候选；任何直接用户原话优先。
- 语义：账本自持 `embeddings` 表（owner_kind/owner_id/model/content_hash/dim/vector），向量由宿主 embedding 调用生成后经 `put_embedding` 写入；`pending_embeddings` 找出缺失/过期/换模型的记忆与事件，支持后台回填与模型切换重建；内容哈希变化或模型不匹配的向量不会被使用。`recall_with_semantic` 融合词法（拉丁词+CJK 三元组+FTS 精确短语）、语义余弦、事件图一跳扩展与时间/信任先验；语义阈值默认 0.42，模型不可用时自动退回纯词法召回。宿主召回 embedding 超时 2.5 秒即降级，不阻塞发送。
- 退场：不再向聊天模型暴露任何记忆工具（删除 `memory-tools.ts`、MCP 页和设置页对应入口）；记忆页面在开发模式保留为调试驾驶舱，生产构建从导航隐藏；调度仍由宿主在每轮后空闲约 20 秒触发，但“是否值得整理/抽取什么/是否取代”全部由账本决定。
- 验收：`src-tauri/crates/memory-ledger/tests/engine_and_semantic_tests.rs` 覆盖引擎完整阶段、琐碎回复跳过、线索摘要独立运行、自动消解旧说法可召回并带标签/时间、推论不覆盖用户确认记忆、复活旧说法、语义无词法命中、换模型/内容变更失效、旧说法语义召回；Rust workspace 测试、`npm test`、`npm run lint`、`npm run build`、`cargo clippy --workspace --all-targets -- -D warnings` 通过。

## D24 — 独立知识库功能是否保留？

- 问：知识库（多库、绑定对话、MinerU 文档解析、知识库检索）实测后用户从未使用，是继续维护还是退役？
- 决定：**退役独立知识库功能**。删除前端 `KbPage`、`BaseRow`、`query_knowledge_base` 工具、所有 `kb_*` / 上传 / `mineru_convert` IPC 与 Rust 命令、`src-tauri/src/mineru.rs`、MinerU 设置与 MCP 清理提示，以及 `tauri-plugin-dialog` / `base64` 依赖和 `dialog:default` 权限。保留共享嵌入基础设施（`src/core/kb.ts` 的 `chunkText`、`embedTexts`、健康检查/探测）继续服务历史语义索引与记忆语义召回；历史搜索、长期记忆、MCP 与设置页嵌入配置不变。
- 数据策略：**旧 SQLite 数据保持原样**。`store.rs` 迁移脚本中的 `kb_bases` / `kb_chunks` DDL 与索引保留，不执行 DROP 或迁移，已有知识库行继续留在 `besides.sqlite` 中休眠；旧的 `mineruBaseUrl` 等 localStorage 字段不再读取，会在下一次设置迁移/保存后自然消失（不影响旧库数据，也不影响首次启动）。这样升级不会破坏旧库，且未来若需要仍可读取历史数据。
- 理由：该功能占用大量界面、IPC、Rust 存储与依赖维护成本，却不在真实使用路径上；其嵌入队列与向量检索经验已被历史语义搜索和记忆账本复用，退役功能本身不会削弱这两条能力。
- 后果：设置页不再有 MinerU 地址，MCP 页不再出现 MinerU 遗留清理提示，聊天头部不再有知识库绑定下拉框，工具列表不再暴露 `query_knowledge_base`；`test` / 仓库不再覆盖知识库搜索。旧 `kb_*` 表不再有写入路径。

## D25 — 手机端迁移（Android）怎么做？

- 问：自己手机要用 BeSides，桌面端不回归。三处硬阻塞（缺 cdylib、window-state 插件在 Android 为空、keyring 退化成明文）和移动端输入/返回/备份体验怎么落地？
- 决定：Cargo.toml 增加 `[lib] crate-type = ["lib", "staticlib", "cdylib"]`；`tauri-plugin-window-state` 只在非 Android/iOS 依赖并 `#[cfg(desktop)]` 注册；凭据存储统一用 `keyring-core` + 各平台 native store（Windows `windows-native-keyring-store`、macOS `apple-native-keyring-store`、Android `android-native-keyring-store 2.x`，Windows target 名沿用 `{user}.{service}` 所以已有凭据可读）；`tauri-plugin-clipboard-manager` 负责复制；Android 上 UI 与后端都禁用 STDIO MCP，仅保留 Streamable HTTP。
- 移动端适配：`index.html` viewport 加 `viewport-fit=cover`，`.app` 用 `100dvh`；`@media (hover: none)` 让标题操作/复制按钮常显；`MainActivity` 用 `OnBackPressedCallback` 调 `window.__besidesHandleBack()`（先关灯箱/大纲，再非聊天页回聊天，未处理则 `moveTaskToBack`），并用 `ViewCompat.setOnApplyWindowInsetsListener` 给 WebView 的父容器（`ContentFrameLayout`）按 systemBars/cutout 与 `max(systemBars.bottom, IME bottom)` 加 padding——真机/模拟器实测 WebView 自身的 View padding 对网页内容无效、只给 WebView 加 padding 时 `env(safe-area-inset-*)` 为 0，而父容器 padding 后 `env()` 又变成 24px，所以 CSS 不再重复加 safe-area padding（否则双倍留白）；`enableEdgeToEdge()` 下 `adjustResize` 不生效，键盘靠 IME inset 处理；Manifest 设 `windowSoftInputMode="adjustResize"` 与 `allowBackup="false"`。`gen/android` 入库，keystore/local.properties 不入库。另：`tauri-plugin-opener 2.2.0` 的 Kotlin 包名是 `app.tauri.shell` 而 Rust 注册 `app.tauri.opener`，Android 启动即 `ClassNotFoundException`，已升级到 `2.7.3`；`reqwest` 关闭默认 `native-tls` 改走 `rustls-tls`（保留 charset/http2/system-proxy），否则 Android 交叉编译会卡在 openssl-sys。
- 真机二次修订（2026-12-30）：真机 370×822 CSS px 且系统字体放大时，原“76px 图标轨 + 多行桌面聊天头部”仍显拥挤，且 ≤860px 规则把 `.conv-section` 隐藏导致手机上看不到最近对话；`tauri android init` 还把启动图标换成了模板图标。修复：≤640px 启用独立手机壳——侧栏改为带完整文字与最近对话列表的抽屉（`.mobile-topbar` 汉堡打开，物理返回先关抽屉），聊天页用两行 `.chat-mobile-header`（菜单/可编辑标题 + 整行模型选择），并把刷新、心声流、大纲、压缩、MCP 放到输入框下方的 `.mobile-quickbar` 快捷条（可横向滑动），消息区全宽、操作按钮不换行、输入与按钮 16px/42–44px、设置/MCP/历史单列卡片；供应商卡片头用 grid（`dot name trash` / `select select fetch`）保证供应商名称输入框独占一行可见；`MainActivity` 设 `textZoom = 100` 抵消系统字体缩放；`gen/android` 启动图标与 `icons/android` 保持同步（与电脑端同一个 B 标志），Android 自适应前景 `ic_launcher_foreground.png` 统一缩到 75% 画布居中，让深色圆角方框周围留出足够空隙。`scripts/ui-check.mjs` 同步覆盖手机头部/快捷条/抽屉/心声流 420px 对齐。
- 发布：`.github/workflows/release.yml` 增加 `android` job（ubuntu-latest + JDK 21 + SDK Platform 37 + Build-Tools 36.0.0 + NDK 29.0.14206865）；release 包实测首启时 WebView 可能早于 Tauri `setup` 注册状态，导致 `list_conversations` 报 `state not managed for field store`，因此在 `setup` 末尾 manage `AppReady`、暴露 `app_ready`，`ipc.ts` 首次调用命令前轮询等待后端就绪；release 的 `usesCleartextTraffic=false` 会拦截 `http://tauri.localhost`，新增 `network_security_config.xml` 仅对该域名放行明文（debug 变体放行局域网 Vite dev server）。从仓库 Secrets `ANDROID_KEYSTORE_BASE64` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD` 恢复 release keystore，`npx tauri android build --apk -t aarch64` 产出 `BeSides_<version>_android-arm64.apk`（约 26 MB，R8/resource optimization，v2 签名），经 `apksigner verify` 后上传 artifact，由 publish job 并入 GitHub Release；`gen/android/app/build.gradle.kts` 支持从环境变量或 `gen/android/keystore.properties`（ignored）读取 release signingConfig。keystore 本地备份在工作区 `D:\Sides\signing\`，绝不入库。
- 已知限制：`.env` 读取仅开发构建的自测命令可用（release 构建已禁用该命令；产品 UI 本就不加载 .env）；“检查更新”打开 GitHub Release 页面，其中同时提供 Windows / macOS / Android 安装包；“彻底删除”的会话带 tombstone 不再允许被迟到保存重建；Android 上进程被杀时流式中的助手消息只在完成/停止后落盘；release 签名 keystore 位于仓库外 `../signing/`，丢失后无法覆盖升级已装客户端。
