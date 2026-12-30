/**
 * Deterministic visual check for the Web UI.
 *
 *   npm run dev            (in another terminal)
 *   npm run ui:check
 *
 * Seeds a demo conversation, servers and memories into localStorage, then
 * screenshots the main pages in dark, light and narrow layouts. Requires a local
 * Edge/Chrome install; override with BESIDES_BROWSER=chrome. Screenshots go to
 * %TEMP%/besides-ui-shots (override with BESIDES_SHOTS_DIR).
 */
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const out = process.env.BESIDES_SHOTS_DIR ?? join(tmpdir(), 'besides-ui-shots')
mkdirSync(out, { recursive: true })

const attachSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200"><rect width="360" height="200" rx="16" fill="#22242c"/><rect x="24" y="24" width="140" height="152" rx="10" fill="#5468d4"/><rect x="184" y="24" width="152" height="70" rx="10" fill="#aab8ff"/><rect x="184" y="106" width="152" height="70" rx="10" fill="#2a2d37"/><text x="32" y="120" fill="#ffffff" font-family="sans-serif" font-size="22">BeSides</text></svg>`

const browser = await chromium.launch({ channel: process.env.BESIDES_BROWSER ?? 'msedge', headless: true })
const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'dark' })

await context.addInitScript(() => {
  const now = Date.now()
  const designSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200"><rect width="360" height="200" rx="16" fill="#22242c"/><rect x="24" y="24" width="140" height="152" rx="10" fill="#5468d4"/><rect x="184" y="24" width="152" height="70" rx="10" fill="#aab8ff"/><rect x="184" y="106" width="152" height="70" rx="10" fill="#2a2d37"/><text x="32" y="120" fill="#ffffff" font-family="sans-serif" font-size="22">BeSides</text></svg>`
  const designUrl = `data:image/svg+xml,${encodeURIComponent(designSvg)}`
  const messages = [
    {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: '帮我总结今天的设计评审，并列出待办。' }],
      createdAt: now - 600000,
    },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'reasoning',
          text:
            '用户要的是评审总结。先把结论放前面，再列三条可执行的待办；代码示例只保留和布局相关的常量，避免太长。',
        },
        {
          type: 'text',
          text:
            '**结论**：新的导航结构通过评审，侧边栏保留 268px，移动端折叠为图标栏。\n\n' +
            '需要跟进的三件事：\n\n' +
            '- 统一页面标题的字号与间距\n' +
            '- 输入框聚焦时补一圈柔和的光晕\n' +
            '- 把历史检索入口放进对话头部\n\n' +
            '| 模块 | 状态 | 负责人 |\n| --- | --- | --- |\n| 导航 | 通过 | 李遥 |\n| 输入区 | 调整中 | 王珂 |\n| 历史检索 | 待验收 | 陈默 |\n\n' +
            '行内公式：$a^2 + b^2 = c^2$。\n\n' +
            '$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\n' +
            '```ts\nconst layout = { sidebar: 268, thread: 800 }\nconst gutter = layout.sidebar > 240 ? 24 : 14\nconsole.log(`gutter: ${gutter}px`)\n```',
        },
      ],
      whispers: [
        {
          text: '他要的是评审总结，不是设计原理论述；先把结论放前面，别铺开讲历史。',
          evidence: [{ kind: 'user', id: 'u1', label: '帮我总结今天的设计评审' }],
        },
        {
          text: '表格和代码只保留和布局相关的常量，避免把主声部挤满。',
          evidence: [{ kind: 'tool', id: 'call_1', label: 'search_conversations' }],
        },
      ],
      memoryRefs: [
        {
          memoryId: 'demo-mem-1',
          content: '用户是前端工程师，偏好中文回答',
          version: 2,
          date: '2026-12-23',
          validFrom: '2026-12-20',
          validTo: null,
        },
      ],
      sources: [
        { kind: 'verified', note: '工具 search_conversations 返回支撑' },
        { kind: 'inferred', note: '未在本轮工具或记忆中核实的判断' },
      ],
      createdAt: now - 590000,
    },
    {
      id: 'a2',
      role: 'assistant',
      memoryRefs: [
        {
          memoryId: 'demo-mem-old',
          content: '用户只用 VS Code 写前端',
          version: 1,
          date: '2026-12-01',
          validFrom: '2026-12-01',
          validTo: '2026-12-20',
          expired: true,
        },
      ],
      parts: [
        { type: 'text', text: '' },
        { type: 'tool_call', id: 'call_1', name: 'search_conversations', args: { query: '导航规范' } },
      ],
      createdAt: now - 580000,
    },
    {
      id: 't1',
      role: 'tool',
      parts: [
        {
          type: 'tool_result',
          id: 'call_1',
          name: 'search_conversations',
          content: '{"count":1,"results":[{"title":"设计评审记录","score":0.82}]}',
          isError: false,
        },
      ],
      createdAt: now - 575000,
    },
    {
      id: 'u2',
      role: 'user',
      parts: [
        { type: 'text', text: '看一下这个设计稿，配色可以吗？' },
        { type: 'image', dataUrl: designUrl, mimeType: 'image/svg+xml', name: 'design.svg' },
      ],
      createdAt: now - 500000,
    },
  ]
  const db = {
    conversations: [
      { id: 'demo', title: '设计评审记录', createdAt: now - 600000, updatedAt: now - 500000 },
      {
        id: 'arch-1',
        title: '上线前的部署清单',
        createdAt: now - 86_400_000 * 4,
        updatedAt: now - 86_400_000 * 3,
        archivedAt: now - 86_400_000 * 2,
      },
      {
        id: 'arch-2',
        title: '数据库迁移复盘',
        createdAt: now - 86_400_000 * 6,
        updatedAt: now - 86_400_000 * 5,
        archivedAt: now - 86_400_000 * 4,
      },
      {
        id: 'trash-1',
        title: '临时调试对话',
        createdAt: now - 86_400_000 * 2,
        updatedAt: now - 86_400_000,
        deletedAt: now - 86_400_000,
      },
    ],
    conversationJson: {
      demo: JSON.stringify(messages),
      'arch-1': JSON.stringify([
        {
          id: 'd1',
          role: 'user',
          parts: [{ type: 'text', text: '部署前要检查哪些环境变量？' }],
          createdAt: now - 86_400_000 * 4,
        },
        {
          id: 'd2',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text:
                '先确认 `.env` 里的网关地址和密钥，再检查模型 ID 与上下文窗口。\n\n' +
                '1. 部署脚本使用 release 构建\n2. 历史索引嵌入模型保持一致\n3. 回收站保留 30 天',
            },
          ],
          createdAt: now - 86_400_000 * 3,
        },
      ]),
      'arch-2': JSON.stringify([
        {
          id: 'm1',
          role: 'user',
          parts: [{ type: 'text', text: '迁移后向量索引需要重建吗？' }],
          createdAt: now - 86_400_000 * 6,
        },
      ]),
      'trash-1': JSON.stringify([
        {
          id: 'x1',
          role: 'user',
          parts: [{ type: 'text', text: '这条对话准备删掉了' }],
          createdAt: now - 86_400_000 * 2,
        },
      ]),
    },
    servers: [
      {
        id: 'demo-http',
        name: 'Demo HTTP',
        enabled: true,
        transport: { type: 'http', url: 'http://127.0.0.1:9/mcp/', headers: { Authorization: 'Bearer demo' } },
      },
      {
        id: 'demo-stdio',
        name: 'Demo STDIO',
        enabled: true,
        transport: {
          type: 'stdio',
          command: 'uvx',
          args: ['--from', 'demo-mcp', 'demo-mcp', 'serve', 'C:\\uploads'],
          env: { API_KEY: 'demo-env-secret', DEMO_ENDPOINT: 'https://demo.test' },
        },
      },
    ],
    memories: [
      {
        id: 'm1',
        type: 'identity',
        content: '用户是前端工程师，偏好中文回答',
        source: 'manual',
        scope: 'global',
        status: 'active',
        createdAt: now,
      },
      {
        id: 'm2',
        type: 'workflow',
        content: '评审结论先给结论，再列风险与待办',
        source: 'extracted',
        scope: 'global',
        status: 'active',
        createdAt: now - 1000,
      },
      {
        id: 'm3',
        type: 'workflow',
        content: '旧习惯：只用 VS Code 写前端',
        source: 'extracted',
        scope: 'global',
        status: 'archived',
        createdAt: now - 3000,
        updatedAt: now - 2000,
      },
      {
        id: 'm4',
        type: 'voice',
        content: '回答保持简短，先给结论',
        source: 'tool',
        scope: 'global',
        status: 'active',
        createdAt: now - 4000,
        updatedAt: now - 3500,
      },
    ],
  }
  localStorage.setItem('besides.browserdb.v1', JSON.stringify(db))
  if (!localStorage.getItem('besides.theme.v1')) localStorage.setItem('besides.theme.v1', 'dark')
  localStorage.setItem(
    'besides.settings.v1',
    JSON.stringify({
      providers: [
        {
          id: 'demo',
          name: 'Qwen · 测试',
          protocol: 'openai-chat',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'demo',
          models: [
            {
              id: 'm1',
              model: 'Qwen3.8-Flash-Next',
              contextWindow: 131072,
              maxOutputTokens: 32768,
              supportsReasoning: true,
              reasoningEffort: 'default',
            },
            {
              id: 'm2',
              model: 'qwen-turbo',
              contextWindow: 131072,
              maxOutputTokens: 8192,
              supportsReasoning: false,
              reasoningEffort: 'default',
            },
          ],
        },
      ],
      activeModelId: 'm1',
      utilityModelId: 'm2',
      systemPrompt: '',
      embedding: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'demo', model: 'bge-m3' },
      providerTools: [],
      enableMemory: true,
    }),
  )
})

const page = await context.newPage()
// The demo provider points at an unreachable port on purpose; answer embedding
// calls locally so the visual check stays free of console noise.
await page.route('**/embeddings', async (route) => {
  const payload = route.request().postDataJSON() ?? {}
  const input = Array.isArray(payload.input) ? payload.input : [String(payload.input ?? '')]
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })),
    }),
  })
})
const errors = []
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text())
})
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message))

const shot = async (name) => {
  await page.screenshot({ path: join(out, `${name}.png`) })
}

/** Regression guard: the new-chat button used to be 40px next to 36px nav rows. */
const checkSidebarRowHeights = async (label) => {
  const { button, nav } = await page.evaluate(() => ({
    button: document.querySelector('.new-chat')?.getBoundingClientRect().height,
    nav: document.querySelector('.nav-item')?.getBoundingClientRect().height,
  }))
  if (button !== nav) {
    errors.push(`LAYOUT ${label}: new-chat=${button}px nav-item=${nav}px`)
  }
}

/** Regression guard: sidebar actions float on hover instead of reserving a gutter. */
const checkSidebarOverlay = async (label) => {
  const m = await page.evaluate(() => {
    const item = document.querySelector('.conv-item')
    const title = item?.querySelector('.editable-title.conv-title')
    const actions = item?.querySelector('.editable-title-actions')
    if (!item || !title || !actions) return null
    const style = getComputedStyle(actions)
    const itemStyle = getComputedStyle(item)
    const running = item.querySelector('.conv-running')
    // A live run puts its dot plus the row gap before the title; derive the
    // expected title width from padding and that leading indicator instead of
    // hard-coding a gutter.
    const leading = running
      ? running.getBoundingClientRect().width + (parseFloat(itemStyle.columnGap) || 0)
      : 0
    const expectedTitle =
      item.getBoundingClientRect().width -
      parseFloat(itemStyle.paddingLeft) -
      parseFloat(itemStyle.paddingRight) -
      leading
    return {
      expectedTitle,
      titleWidth: title.getBoundingClientRect().width,
      position: style.position,
      opacity: Number(style.opacity),
      pointerEvents: style.pointerEvents,
    }
  })
  if (!m) {
    errors.push(`LAYOUT ${label}: sidebar title or actions missing`)
    return
  }
  if (m.position !== 'absolute') {
    errors.push(`LAYOUT ${label}: sidebar actions position=${m.position}`)
  }
  if (m.titleWidth < m.expectedTitle - 1.5) {
    errors.push(
      `LAYOUT ${label}: sidebar title ${m.titleWidth.toFixed(1)}/${m.expectedTitle.toFixed(1)}px`,
    )
  }
  if (m.opacity !== 0 || m.pointerEvents !== 'none') {
    errors.push(
      `LAYOUT ${label}: idle sidebar actions opacity=${m.opacity} pointer-events=${m.pointerEvents}`,
    )
  }
}

/** Hovering a conversation row must reveal edit + archive + trash over the title. */
const checkSidebarHover = async (label) => {
  await page.locator('.conv-item').first().hover()
  await page.waitForTimeout(250)
  const m = await page.evaluate(() => {
    const actions = document.querySelector('.conv-item .editable-title-actions')
    if (!actions) return null
    const style = getComputedStyle(actions)
    return {
      opacity: Number(style.opacity),
      pointerEvents: style.pointerEvents,
      buttons: actions.querySelectorAll('button').length,
    }
  })
  if (!m) {
    errors.push(`LAYOUT ${label}: sidebar actions missing on hover`)
    return
  }
  if (m.opacity < 0.99 || m.pointerEvents !== 'auto' || m.buttons !== 3) {
    errors.push(
      `LAYOUT ${label}: hover sidebar actions opacity=${m.opacity} pointer-events=${m.pointerEvents} buttons=${m.buttons}`,
    )
  }
}

/** Chat header controls must wrap below the heading instead of covering it. */
const checkChatHeader = async (label) => {
  const m = await page.evaluate(() => {
    const box = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const headerEl = document.querySelector('.chat-header')
    const headingEl = document.querySelector('.chat-heading')
    const controlsEl = document.querySelector('.chat-controls')
    if (!headerEl || !headingEl || !controlsEl) return null
    return {
      header: box(headerEl),
      heading: box(headingEl),
      controls: box(controlsEl),
      title: box(headingEl.querySelector('.chat-title')),
      sub: box(headingEl.querySelector('.chat-sub')),
      padRight: parseFloat(getComputedStyle(headerEl).paddingRight),
      controlsOverflow: controlsEl.scrollWidth - controlsEl.clientWidth,
    }
  })
  if (!m) {
    errors.push(`LAYOUT ${label}: chat header missing`)
    return
  }
  const { header, heading, controls, title, sub } = m
  const overlap =
    heading.left < controls.right - 1 &&
    controls.left < heading.right - 1 &&
    heading.top < controls.bottom - 1 &&
    controls.top < heading.bottom - 1
  if (overlap) {
    errors.push(
      `LAYOUT ${label}: chat controls overlap heading (heading ${heading.left.toFixed(0)},${heading.top.toFixed(0)}-${heading.right.toFixed(0)},${heading.bottom.toFixed(0)} controls ${controls.left.toFixed(0)},${controls.top.toFixed(0)}-${controls.right.toFixed(0)},${controls.bottom.toFixed(0)})`,
    )
  }
  const limit = header.right - m.padRight + 1
  if (controls.right > limit || controls.left < header.left - 1) {
    errors.push(
      `LAYOUT ${label}: chat controls spill out of header (${controls.left.toFixed(1)}..${controls.right.toFixed(1)} vs ${header.left.toFixed(1)}..${limit.toFixed(1)})`,
    )
  }
  if (controls.top < header.top - 1 || controls.bottom > header.bottom + 1) {
    errors.push(`LAYOUT ${label}: chat controls exceed header height`)
  }
  if (heading.width < 180) {
    errors.push(`LAYOUT ${label}: chat heading too narrow ${heading.width.toFixed(1)}px`)
  }
  // Do not tie this to the seeded title's text width: an editable title is
  // inline-flex (shrink-to-fit), so only require it to be rendered and inside
  // the heading box.
  if (!title || title.width <= 0 || title.height <= 0) {
    errors.push(`LAYOUT ${label}: chat title collapsed`)
  } else if (title.left < heading.left - 1 || title.right > heading.right + 1) {
    errors.push(`LAYOUT ${label}: chat title exceeds heading`)
  }
  if (!sub || sub.width < Math.min(120, heading.width) || sub.height <= 0) {
    errors.push(`LAYOUT ${label}: chat stats hidden or collapsed`)
  }
  if (m.controlsOverflow > 1) {
    errors.push(`LAYOUT ${label}: chat controls overflow by ${m.controlsOverflow}px`)
  }
}

/** Phone shell (<= 640px): compact mobile header replaces the desktop toolbar. */
const checkMobileChatHeader = async (label) => {
  const m = await page.evaluate(() => {
    const box = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const header = document.querySelector('.chat-mobile-header')
    const desktop = document.querySelector('.chat-header')
    const models = document.querySelector('.chat-mobile-models label.control')
    const tools = document.querySelector('.chat-mobile-models button.control')
    return {
      header: box(header),
      headerDisplay: header ? getComputedStyle(header).display : 'none',
      desktopDisplay: desktop ? getComputedStyle(desktop).display : '',
      rows: [...document.querySelectorAll('.chat-mobile-row')].map(box),
      models: box(models),
      tools: box(tools),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })
  if (!m.header || m.headerDisplay === 'none') {
    errors.push(`LAYOUT ${label}: mobile chat header missing`)
    return
  }
  if (m.desktopDisplay !== 'none') errors.push(`LAYOUT ${label}: desktop chat toolbar still visible`)
  if (m.docOverflow > 0) errors.push(`LAYOUT ${label}: page overflows horizontally by ${m.docOverflow}px`)
  if (m.header.height > 110) {
    errors.push(`LAYOUT ${label}: mobile chat header too tall (${m.header.height.toFixed(1)}px)`)
  }
  for (const row of m.rows) {
    if (!row || row.width <= 0 || row.height <= 0) {
      errors.push(`LAYOUT ${label}: mobile header row collapsed`)
    } else if (row.left < m.header.left - 1 || row.right > m.header.right + 1) {
      errors.push(`LAYOUT ${label}: mobile header row spills outside header`)
    }
  }
  if (m.models && m.tools && m.tools.right > m.header.right + 1) {
    errors.push(`LAYOUT ${label}: mobile model/tool controls overflow header`)
  }
}

await page.goto('http://localhost:5173', { waitUntil: 'networkidle' })
await page.waitForSelector('.chat')
await page.waitForTimeout(700)
await checkSidebarRowHeights('full')
await page.locator('.conv-item').first().click()
await page.waitForTimeout(500)
await shot('01-chat-dark')
await page.mouse.move(2, 2)
await page.waitForTimeout(250)
await checkSidebarOverlay('sidebar-rest-full')
await checkSidebarHover('sidebar-hover-full')
await shot('01h-sidebar-hover-dark')
await page.mouse.move(2, 2)
await page.waitForTimeout(250)
for (const width of [1280, 1100, 1000, 900, 861, 860, 760, 601, 600, 480, 420]) {
  await page.setViewportSize({ width, height: 820 })
  await page.waitForTimeout(180)
  if (width <= 640) await checkMobileChatHeader(`mobile-header-${width}`)
  else await checkChatHeader(`header-${width}`)
  if (width === 1000) await shot('01i-header-1000-dark')
}
await page.setViewportSize({ width: 1280, height: 820 })
await page.waitForTimeout(300)
const mapBlocks = await page.locator('.map-block').count()
if (mapBlocks < 2) errors.push(`PAGEERROR chat map has ${mapBlocks} blocks`)
const toolBlocks = await page.locator('.map-block.tool').count()
if (toolBlocks < 2) errors.push(`PAGEERROR chat map has ${toolBlocks} tool blocks`)
await page.locator('.chat-map').screenshot({ path: join(out, '01a-map-rail-dark.png') })
const reasoning = page.locator('.reasoning-head').first()
await reasoning.click()
await page.waitForTimeout(250)
await shot('01b-reasoning-open-dark')
await reasoning.click()
await page.waitForTimeout(150)
await page.locator('.msg.user').first().hover()
await page.waitForTimeout(200)
await shot('01c-user-actions-dark')
await page.locator('.msg.assistant').last().hover()
await page.waitForTimeout(200)
await shot('01d-assistant-actions-dark')
await page.locator('input[type="file"]').setInputFiles({
  name: 'concept.svg',
  mimeType: 'image/svg+xml',
  buffer: Buffer.from(attachSvg),
})
await page.waitForTimeout(900)
await shot('01g-attach-dark')
await page.locator('.attach-remove').first().click()
await page.waitForTimeout(200)
await page.locator('.chat-controls [title="对话大纲"]').click()
await page.waitForTimeout(300)
const toolRows = await page.locator('.map-row.tool').count()
if (toolRows < 2) errors.push(`PAGEERROR chat map has ${toolRows} tool rows`)
await shot('01e-outline-dark')
await page.locator('.chat-controls [title="对话大纲"]').click()
await page.waitForTimeout(200)
await page.locator('.nav-item').nth(2).click()
await page.waitForTimeout(250)
await page.locator('.nav-item').nth(0).click()
await page.waitForTimeout(400)
const atBottom = await page.locator('.messages').evaluate(
  (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4,
)
if (!atBottom) errors.push('PAGEERROR chat did not return to the bottom')
await shot('01f-chat-return-dark')

const nav = page.locator('.nav-item')
await nav.nth(2).click()
await page.waitForTimeout(300)
await shot('02-settings-dark')
const locationRow = page.locator('.switch-row').filter({ hasText: '告知模型大致所在地' })
const locationSwitch = locationRow.locator('button.switch')
if ((await locationSwitch.getAttribute('aria-checked')) !== 'false') {
  errors.push('SETTINGS location sharing should default to off')
}
await locationSwitch.click()
await page.waitForFunction(
  () => JSON.parse(localStorage.getItem('besides.settings.v1') ?? '{}').autoLocation === true,
)
if ((await locationSwitch.getAttribute('aria-checked')) !== 'true') {
  errors.push('SETTINGS location sharing switch did not turn on')
}
await locationSwitch.click()
await page.waitForFunction(
  () => JSON.parse(localStorage.getItem('besides.settings.v1') ?? '{}').autoLocation === false,
)
if ((await locationSwitch.getAttribute('aria-checked')) !== 'false') {
  errors.push('SETTINGS location sharing switch did not turn off')
}
await page.setViewportSize({ width: 1280, height: 1400 })
await page.waitForTimeout(300)
await shot('02b-settings-tall-dark')
await page.setViewportSize({ width: 1280, height: 820 })
await page.waitForTimeout(200)
await nav.nth(3).click()
await page.waitForTimeout(300)
await shot('03-mcp-dark')
await page.locator('.server-details summary').first().click()
await page.waitForTimeout(300)
await shot('03b-mcp-headers-dark')
await page.locator('.server-details summary').nth(1).click()
await page.waitForTimeout(300)
const stdioPreview = await page.locator('.server-details').nth(1).locator('pre').textContent()
const stdioEnvEditor = page.locator('.server-details').nth(1).locator('.header-editor textarea')
const stdioEnvText = await stdioEnvEditor.inputValue()
if (!stdioPreview || stdioPreview.includes('demo-env-secret') || !stdioPreview.includes('"API_KEY": "***"')) {
  errors.push(`MCP stdio env preview not masked: ${JSON.stringify(stdioPreview)}`)
}
if (!stdioEnvText.includes('API_KEY=demo-env-secret') || !stdioEnvText.includes('DEMO_ENDPOINT=')) {
  errors.push(`MCP stdio env editor missing values: ${JSON.stringify(stdioEnvText)}`)
}
await shot('03c-mcp-stdio-env-dark')
await page.locator('.server-details summary').nth(1).click()
await page.waitForTimeout(200)
// The add form exposes STDIO env; filling it must not throw.
await page.locator('.mcp-form select').selectOption('stdio')
await page.waitForTimeout(200)
const addEnvTextarea = page.locator('.mcp-form textarea')
if ((await addEnvTextarea.count()) !== 1) {
  errors.push('MCP add form missing STDIO env textarea')
} else {
  await addEnvTextarea.fill('API_KEY=add-key\nDEMO_ENDPOINT=https://demo.test')
  await shot('03d-mcp-add-stdio-env-dark')
}
await nav.nth(4).click()
await page.waitForTimeout(300)
await shot('05-memory-dark')

// Regression: sidebar groups conversation destinations vs configuration, and
// clicking a recent conversation from a non-chat page returns to chat.
const navState = await page.evaluate(() => ({
  labels: [...document.querySelectorAll('.nav-item')].map((el) => el.textContent?.trim() ?? ''),
  group: document.querySelector('.nav-group-label')?.textContent?.trim() ?? '',
  separator: Boolean(document.querySelector('.nav-sep')),
  current: document.querySelector('.nav-item[aria-current="page"]')?.textContent?.trim() ?? '',
}))
if (!navState.separator || navState.group !== '配置') {
  errors.push(`LAYOUT sidebar group missing: ${JSON.stringify(navState)}`)
}
if (
  !navState.labels.some((label) => label.includes('聊天')) ||
  !navState.labels.some((label) => label.includes('历史与归档')) ||
  !navState.labels.some((label) => label.includes('设置')) ||
  !navState.labels.some((label) => label.includes('MCP')) ||
  !navState.current.includes('长期记忆')
) {
  errors.push(`LAYOUT sidebar nav labels/current mismatch: ${JSON.stringify(navState)}`)
}
await page.locator('.conv-item').first().click()
await page.waitForTimeout(450)
const sidebarChat = await page.evaluate(() => ({
  hasMessages: Boolean(document.querySelector('.messages')),
  current: document.querySelector('.nav-item[aria-current="page"]')?.textContent?.trim() ?? '',
}))
if (!sidebarChat.hasMessages || sidebarChat.current !== '聊天') {
  errors.push(`LAYOUT recent conversation did not return to chat: ${JSON.stringify(sidebarChat)}`)
}

await nav.nth(1).click()
await page.waitForTimeout(350)
await page.locator('.history-search input').fill('部署')
await page.waitForTimeout(600)
await shot('05b-history-search-dark')
await page.locator('.tab').nth(1).click()
await page.waitForTimeout(300)
await page.locator('.manage-row input').first().check()
await page.waitForTimeout(200)
await shot('05c-archive-dark')
await page.locator('.tab').nth(2).click()
await page.waitForTimeout(300)
await shot('05d-trash-dark')
await page.locator('.tab').nth(3).click()
await page.waitForTimeout(300)
await shot('05e-memory-archive-dark')

await page.evaluate(() => localStorage.setItem('besides.theme.v1', 'light'))
await page.reload({ waitUntil: 'networkidle' })
await page.waitForTimeout(700)
await page.locator('.conv-item').first().click()
await page.waitForTimeout(500)
await shot('06-chat-light')
await page.locator('.nav-item').nth(2).click()
await page.waitForTimeout(300)
await shot('07-settings-light')
await page.locator('.nav-item').nth(1).click()
await page.waitForTimeout(300)
await page.locator('.history-search input').fill('部署')
await page.waitForTimeout(600)
await shot('07b-history-light')

await page.locator('.nav-item').nth(0).click()
await page.setViewportSize({ width: 760, height: 800 })
await page.waitForTimeout(400)
await checkSidebarRowHeights('narrow')
await checkChatHeader('header-760-light')
await shot('08-narrow-light')
await page.setViewportSize({ width: 420, height: 800 })
await page.waitForTimeout(400)
await checkMobileChatHeader('mobile-header-420-light')
await shot('09-phone-light')
const quickInfo = await page.evaluate(() => {
  const bar = document.querySelector('.mobile-quickbar')
  const composer = document.querySelector('.composer')
  if (!bar || !composer) return null
  const r = bar.getBoundingClientRect()
  const c = composer.getBoundingClientRect()
  return {
    display: getComputedStyle(bar).display,
    visible: r.width > 0 && r.height > 0,
    labels: [...bar.querySelectorAll('button')].map((b) => b.textContent.trim()),
    overflowY: bar.scrollHeight - bar.clientHeight,
    belowComposer: r.top >= c.bottom - 1,
    insideViewport: r.left >= -1 && r.right <= window.innerWidth + 1,
  }
})
if (!quickInfo || quickInfo.display === 'none' || !quickInfo.visible) {
  errors.push(`LAYOUT mobile-quickbar: missing ${JSON.stringify(quickInfo)}`)
} else if (
  quickInfo.labels.length < 5 ||
  quickInfo.labels.some((label) => !label) ||
  quickInfo.overflowY > 1 ||
  !quickInfo.belowComposer ||
  !quickInfo.insideViewport
) {
  errors.push(`LAYOUT mobile-quickbar: ${JSON.stringify(quickInfo)}`)
}
await shot('09a-phone-quickbar-light')
await page.locator('.chat-mobile-header .mobile-menu-btn').click()
await page.waitForTimeout(350)
const drawerInfo = await page.evaluate(() => {
  const sidebar = document.querySelector('.sidebar')
  const conv = document.querySelector('.conv-section')
  const item = document.querySelector('.conv-item')
  const visible = (el) => {
    if (!el) return false
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility === 'visible' && r.left >= -1
  }
  return {
    drawer: visible(sidebar),
    conversations: visible(conv),
    items: document.querySelectorAll('.conv-item').length,
    firstItem: visible(item),
  }
})
if (!drawerInfo.drawer || !drawerInfo.conversations || drawerInfo.items < 1 || !drawerInfo.firstItem) {
  errors.push(`LAYOUT mobile-drawer: ${JSON.stringify(drawerInfo)}`)
}
await shot('09b-phone-drawer-light')
await page.locator('.sidebar .nav-item').nth(1).click()
await page.waitForTimeout(300)
await page.locator('.history-search input').fill('部署')
await page.waitForTimeout(600)
await shot('10-phone-history-light')

// ---- Heartspeech voice-layer checks ----
await page.setViewportSize({ width: 1280, height: 980 })
await page.locator('.nav-item').nth(0).click()
await page.waitForTimeout(300)
await page.locator('.conv-item').first().click()
await page.waitForTimeout(450)
await shot('11-heartspeech-chat-light')

const hs = await page.evaluate(() => {
  const shell = document.querySelector('.thread-shell')
  const msgs = document.querySelector('.messages')
  const composer = document.querySelector('.composer')
  const main = document.querySelector('.main')
  const whisper = document.querySelector('details.whisper')
  const whisperGroup = whisper?.closest('.whisper-group')
  const memory = document.querySelector('.memory-voice')
  const expired = document.querySelector('.memory-voice.is-expired')
  const verified = document.querySelector('.source.verified')
  const inferred = document.querySelector('.source.inferred')
  const styleOf = (el) => (el ? getComputedStyle(el) : null)
  const verifyRect = verifyRectIn(shell, msgs, composer, main)
  const whisperBody = whisperGroup?.closest('.msg-body')
  let annotationOrder = null
  if (whisperBody && whisperGroup) {
    const box = (el) => el.getBoundingClientRect()
    const children = Array.from(whisperBody.children)
    const reasoning = whisperBody.querySelector(':scope > .reasoning')
    // Only actual reply/tool content counts as the reply here; annotation
    // blocks are excluded by positive selection rather than a blocklist.
    const replyNodes = children.filter((el) =>
      el.matches('.markdown, .msg-image, .summary-block, .tool-block, .tool-running'),
    )
    const lastReply = replyNodes[replyNodes.length - 1] ?? null
    const firstMemory = whisperBody.querySelector(':scope > .memory-voice')
    const sourceRow = whisperBody.querySelector(':scope > .source-row')
    annotationOrder = {
      hasReply: Boolean(lastReply),
      replyBeforeWhispers: Boolean(lastReply && box(lastReply).bottom <= box(whisperGroup).top + 1),
      reasoningBeforeReply: Boolean(
        !reasoning || !lastReply || box(reasoning).bottom <= box(lastReply).top + 1,
      ),
      whispersBeforeMemory: Boolean(
        !firstMemory || box(whisperGroup).bottom <= box(firstMemory).top + 1,
      ),
      memoryBeforeSources: Boolean(
        !firstMemory || !sourceRow || box(firstMemory).bottom <= box(sourceRow).top + 1,
      ),
      whispersBeforeSources: Boolean(!sourceRow || box(whisperGroup).bottom <= box(sourceRow).top + 1),
      whisperPreviousIsReasoning: Boolean(
        reasoning && whisperGroup.previousElementSibling === reasoning,
      ),
    }
  }
  return {
    annotationOrder,
    flags: {
      layer: document.documentElement.dataset.hsLayer,
      whisper: document.documentElement.dataset.hsWhisper,
      memory: document.documentElement.dataset.hsMemory,
    },
    layout: verifyRect,
    whisper: whisper && whisperGroup
      ? {
          open: whisper.open,
          summary: whisper.querySelector('summary')?.textContent ?? '',
          items: whisper.querySelectorAll('.whisper-item').length,
          evidence: Array.from(whisper.querySelectorAll('.whisper-evidence'))
            .map((node) => node.textContent ?? '')
            .join(' | '),
          display: getComputedStyle(whisperGroup).display,
        }
      : null,
    memory: memory
      ? {
          badge: memory.querySelector('.memory-badge')?.textContent ?? '',
          tipVisibility: styleOf(memory.querySelector('.mem-tip'))?.visibility,
        }
      : null,
    expiredText: expired?.textContent ?? '',
    sources: {
      verified: verified
        ? {
            text: verified.textContent ?? '',
            fontStyle: styleOf(verified)?.fontStyle,
            borderBottom: styleOf(verified)?.borderBottomWidth,
          }
        : null,
      inferred: inferred
        ? {
            text: inferred.textContent ?? '',
            fontStyle: styleOf(inferred)?.fontStyle,
            borderBottom: styleOf(inferred)?.borderBottomWidth,
          }
        : null,
    },
  }
  function verifyRectIn(threadShell, messagesEl, composerEl, mainEl) {
    if (!threadShell || !messagesEl || !composerEl || !mainEl) return null
    const round = (value) => Math.round(value * 10) / 10
    const center = (rect) => (rect.left + rect.right) / 2
    const shellRect = threadShell.getBoundingClientRect()
    const composerRect = composerEl.getBoundingClientRect()
    const mainRect = mainEl.getBoundingClientRect()
    return {
      maxWidth: getComputedStyle(threadShell).maxWidth,
      composerMaxWidth: getComputedStyle(composerEl).maxWidth,
      alignLeft: round(shellRect.left - composerRect.left),
      alignRight: round(shellRect.right - composerRect.right),
      shellCenterDelta: round(center(shellRect) - center(mainRect)),
      composerCenterDelta: round(center(composerRect) - center(mainRect)),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  }
})
if (hs.flags.layer !== 'on' || hs.flags.whisper !== 'on' || hs.flags.memory !== 'on') {
  errors.push(`HEARTSPEECH unexpected default flags ${JSON.stringify(hs.flags)}`)
}
if (
  !hs.layout ||
  hs.layout.maxWidth !== '780px' ||
  hs.layout.composerMaxWidth !== '780px' ||
  Math.abs(hs.layout.alignLeft) > 1 ||
  Math.abs(hs.layout.alignRight) > 1 ||
  Math.abs(hs.layout.shellCenterDelta) > 1 ||
  Math.abs(hs.layout.composerCenterDelta) > 1 ||
  hs.layout.docOverflow > 0
) {
  errors.push(`HEARTSPEECH reading column geometry ${JSON.stringify(hs.layout)}`)
}
if (
  !hs.whisper ||
  hs.whisper.open !== false ||
  !hs.whisper.summary.includes('低语 · 2 条') ||
  hs.whisper.items !== 2 ||
  !hs.whisper.evidence.includes('用户原话') ||
  hs.whisper.evidence.includes('工具') === false
) {
  errors.push(`HEARTSPEECH whisper summary ${JSON.stringify(hs.whisper)}`)
}
if (!hs.memory || !/ledger.*v2/.test(hs.memory.badge) || !hs.memory.badge.includes('2026-12-23')) {
  errors.push(`HEARTSPEECH memory badge ${JSON.stringify(hs.memory)}`)
}
if (!hs.expiredText.includes('已失效')) {
  errors.push(`HEARTSPEECH expired memory missing 已失效: ${JSON.stringify(hs.expiredText)}`)
}
if (
  !hs.sources.verified ||
  !hs.sources.inferred ||
  !hs.sources.verified.text.includes('有出处') ||
  !hs.sources.inferred.text.includes('未核实') ||
  (hs.sources.verified.fontStyle === hs.sources.inferred.fontStyle &&
    hs.sources.verified.borderBottom === hs.sources.inferred.borderBottom)
) {
  errors.push(`HEARTSPEECH source badges not distinguishable ${JSON.stringify(hs.sources)}`)
}
// Background annotations must follow the reply in reading order, never sit
// between reasoning and the reply.
if (
  !hs.annotationOrder ||
  !hs.annotationOrder.hasReply ||
  !hs.annotationOrder.replyBeforeWhispers ||
  !hs.annotationOrder.reasoningBeforeReply ||
  !hs.annotationOrder.whispersBeforeMemory ||
  !hs.annotationOrder.memoryBeforeSources ||
  !hs.annotationOrder.whispersBeforeSources ||
  hs.annotationOrder.whisperPreviousIsReasoning
) {
  errors.push(`HEARTSPEECH annotation order ${JSON.stringify(hs.annotationOrder)}`)
}

// Expand whisper: collapsed -> open; focus memory interjection: tooltip appears.
await page.locator('details.whisper summary').first().click()
await page.waitForTimeout(250)
const whisperOpened = await page.locator('details.whisper').first().evaluate((el) => el.open)
if (!whisperOpened) errors.push('HEARTSPEECH whisper did not open on click')
await page.locator('.memory-voice').first().focus()
await page.waitForTimeout(200)
const tipVisible = await page
  .locator('.memory-voice .mem-tip')
  .first()
  .evaluate((el) => getComputedStyle(el).visibility === 'visible' && Number(getComputedStyle(el).opacity) > 0.9)
if (!tipVisible) errors.push('HEARTSPEECH memory tooltip did not show on focus')
await shot('12-heartspeech-whisper-open-light')

// Mute is display-only: main-text set is unchanged and the flag persists.
const mainBefore = await page.evaluate(() =>
  Array.from(document.querySelectorAll('.msg.assistant .msg-body > .markdown')).map(
    (node) => node.textContent,
  ),
)
const muteKey = process.platform === 'darwin' ? 'Meta+Shift+L' : 'Control+Shift+L'
await page.keyboard.press(muteKey)
await page.waitForTimeout(200)
const muted = await page.evaluate(() => ({
  attr: document.documentElement.dataset.hsWhisper,
  stored: JSON.parse(localStorage.getItem('besides.heartspeech.v1') ?? '{}').whisper,
  display: getComputedStyle(document.querySelector('.whisper-group')).display,
}))
const mainAfter = await page.evaluate(() =>
  Array.from(document.querySelectorAll('.msg.assistant .msg-body > .markdown')).map(
    (node) => node.textContent,
  ),
)
if (muted.attr !== 'off' || muted.stored !== false || muted.display !== 'none') {
  errors.push(`HEARTSPEECH mute failed ${JSON.stringify(muted)}`)
}
if (JSON.stringify(mainBefore) !== JSON.stringify(mainAfter)) {
  errors.push('HEARTSPEECH muting changed main voice text')
}
await shot('13-heartspeech-whisper-muted-light')
await page.keyboard.press(muteKey)
await page.waitForTimeout(150)

// Layer off: original direct .messages > .thread DOM, optional layers hidden.
await page.locator('[aria-label="切换回旧版对话页"]').click()
await page.waitForTimeout(250)
const off = await page.evaluate(() => ({
  attr: document.documentElement.dataset.hsLayer,
  stored: JSON.parse(localStorage.getItem('besides.heartspeech.v1') ?? '{}').layer,
  wrapper: Boolean(document.querySelector('.thread-shell')),
  directThread: document
    .querySelector('.messages')
    ?.firstElementChild?.classList.contains('thread'),
  whisper: getComputedStyle(document.querySelector('.whisper-group')).display,
  memory: getComputedStyle(document.querySelector('.memory-voice')).display,
  sources: getComputedStyle(document.querySelector('.source-row')).display,
}))
if (
  off.attr !== 'off' ||
  off.stored !== false ||
  off.wrapper ||
  off.directThread !== true ||
  off.whisper !== 'none' ||
  off.memory !== 'none' ||
  off.sources !== 'none'
) {
  errors.push(`HEARTSPEECH layer-off fallback ${JSON.stringify(off)}`)
}
await shot('14-heartspeech-layer-off-light')

// Persistence across reload, then restore on for the remaining checks.
await page.reload({ waitUntil: 'networkidle' })
await page.waitForTimeout(500)
await page.locator('.conv-item').first().click()
await page.waitForTimeout(400)
const persistedOff = await page.evaluate(() => ({
  attr: document.documentElement.dataset.hsLayer,
  wrapper: Boolean(document.querySelector('.thread-shell')),
}))
if (persistedOff.attr !== 'off' || persistedOff.wrapper) {
  errors.push(`HEARTSPEECH layer-off did not persist ${JSON.stringify(persistedOff)}`)
}
await page.locator('[aria-label="启用心声流对话页"]').click()
await page.waitForTimeout(250)
const restored = await page.evaluate(() => ({
  attr: document.documentElement.dataset.hsLayer,
  wrapper: Boolean(document.querySelector('.thread-shell')),
  stored: JSON.parse(localStorage.getItem('besides.heartspeech.v1') ?? '{}').layer,
}))
if (restored.attr !== 'on' || !restored.wrapper || restored.stored !== true) {
  errors.push(`HEARTSPEECH layer restore failed ${JSON.stringify(restored)}`)
}

// Narrow layouts: centered reading column + composer stay aligned, no overflow.
for (const width of [760, 420]) {
  await page.setViewportSize({ width, height: 900 })
  await page.waitForTimeout(250)
  const narrow = await page.evaluate(() => {
    const shell = document.querySelector('.thread-shell')
    const msgs = document.querySelector('.messages')
    const composer = document.querySelector('.composer')
    const main = document.querySelector('.main')
    const round = (value) => Math.round(value * 10) / 10
    const center = (rect) => (rect.left + rect.right) / 2
    const shellRect = shell?.getBoundingClientRect()
    const msgRect = msgs?.getBoundingClientRect()
    const composerRect = composer?.getBoundingClientRect()
    const mainRect = main?.getBoundingClientRect()
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      shellOverflow: shell && msgs ? shell.scrollWidth - msgs.clientWidth : 0,
      rightOverflow: shellRect && msgRect ? Math.round(shellRect.right - msgRect.right) : 0,
      alignLeft: shellRect && composerRect ? round(shellRect.left - composerRect.left) : 99,
      alignRight: shellRect && composerRect ? round(shellRect.right - composerRect.right) : 99,
      centerDelta:
        shellRect && mainRect
          ? round(center(shellRect) - center(mainRect))
          : 99,
      composerCenterDelta:
        composerRect && mainRect
          ? round(center(composerRect) - center(mainRect))
          : 99,
      maxWidth: shell ? getComputedStyle(shell).maxWidth : '',
      composerMaxWidth: composer ? getComputedStyle(composer).maxWidth : '',
    }
  })
  if (
    narrow.docOverflow > 0 ||
    narrow.shellOverflow > 1 ||
    narrow.rightOverflow > 1 ||
    Math.abs(narrow.alignLeft) > 1 ||
    Math.abs(narrow.alignRight) > 1 ||
    Math.abs(narrow.centerDelta) > 1 ||
    Math.abs(narrow.composerCenterDelta) > 1 ||
    narrow.maxWidth !== '780px' ||
    narrow.composerMaxWidth !== '780px'
  ) {
    errors.push(`HEARTSPEECH responsive ${width}px ${JSON.stringify(narrow)}`)
  }
  await shot(`15-heartspeech-${width}-light.png`)
}
await page.emulateMedia({ reducedMotion: 'reduce' })
await page.waitForTimeout(100)
const reducedOk = await page.evaluate(() => {
  const el = document.querySelector('.whisper summary')
  const raw = el ? getComputedStyle(el, '::before').transitionDuration : ''
  if (!raw) return true
  const seconds = raw.split(',').map((part) => {
    const value = part.trim()
    return value.endsWith('ms') ? parseFloat(value) / 1000 : parseFloat(value)
  })
  return seconds.every((value) => Number.isFinite(value) && value <= 0.01)
})
if (!reducedOk) errors.push('HEARTSPEECH reduced-motion transition not suppressed')

console.log(`shots: ${out}`)
console.log('errors:', errors.length ? JSON.stringify(errors.slice(0, 10), null, 2) : 'none')
await browser.close()
if (
  errors.some(
    (e) =>
      e.startsWith('LAYOUT') ||
      e.startsWith('SETTINGS') ||
      e.startsWith('HEARTSPEECH') ||
      e.startsWith('PAGEERROR'),
  )
) {
  process.exitCode = 1
}
