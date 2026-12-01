/**
 * Streaming render probe for the Web UI.
 *
 *   node scripts/stream-perf.mjs [--label name]
 *
 * Starts a fake OpenAI-compatible SSE provider on 127.0.0.1:8907, reuses (or
 * starts) the Vite dev server on 5173, opens a seeded 30-message transcript
 * and streams ~850 deltas into it while counting rAF frame gaps. Reports the
 * long-frame (>50ms) count over the streaming window; run it before and after
 * a render-path change to compare. Requires a local Edge/Chrome install.
 */
import { chromium } from 'playwright-core'
import { spawn, execSync } from 'node:child_process'
import http from 'node:http'

const label = (() => {
  const i = process.argv.indexOf('--label')
  return i >= 0 ? process.argv[i + 1] : 'run'
})()

const PORT = 8907
const APP = 'http://localhost:5173'

// --- fake provider -----------------------------------------------------------

let requests = 0

/** Markdown-ish payload: code fences, tables and inline math are the expensive rows. */
const block = (n) =>
  `第 ${n} 段。先给结论，再列要点：\n\n` +
  '- 侧边栏保持 268px，移动端折叠\n- 输入框聚焦补一圈光晕\n\n' +
  '| 模块 | 状态 | 负责人 |\n| --- | --- | --- |\n| 导航 | 通过 | 李遥 |\n| 输入区 | 调整中 | 王珂 |\n\n' +
  '行内公式 $a^2 + b^2 = c^2$，块级公式：\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\n' +
  '```ts\nconst layout = { sidebar: 268, thread: 800 }\nconst gutter = layout.sidebar > 240 ? 24 : 14\nconsole.log(`gutter: ${gutter}px`)\n```\n'

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const delta = (d) => sse({ choices: [{ delta: d }] })

const server = http.createServer((req, res) => {
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization',
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    res.end()
    return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    requests += 1
    const wantsStream = body.includes('"stream":true') || body.includes('"stream": true')
    if (!wantsStream) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
      return
    }
    res.writeHead(200, {
      ...cors,
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    })
    // Send headers right away; the body then ticks out. Note: cleanup must hook
    // `res` close — `req` 'close' fires as soon as the request body is consumed,
    // which would cancel the timer before the first write.
    res.flushHeaders()
    const big = requests === 1
    const reasoningTurns = big ? 40 : 1
    const contentTurns = big ? 190 : 1
    let phase = 'reason'
    let i = 0
    const timer = setInterval(() => {
      for (let k = 0; k < 2; k += 1) {
        if (phase === 'reason') {
          if (i >= reasoningTurns) {
            phase = 'content'
            i = 0
            continue
          }
          i += 1
          res.write(delta({ reasoning_content: `思考片段 ${i}：先核对参数，再决定输出顺序。` }))
        } else {
          if (i >= contentTurns) {
            clearInterval(timer)
            res.write(delta({ content: big ? 'PROBE-STREAM-DONE' : 'ok' }))
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          i += 1
          res.write(delta({ content: block(i).slice(0, 12) }))
        }
      }
    }, big ? 8 : 4)
    res.on('close', () => clearInterval(timer))
  })
})

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

// --- dev server ---------------------------------------------------------------

async function reachable(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) })
    return true
  } catch {
    return false
  }
}

let dev = null
if (!(await reachable(APP))) {
  dev = spawn('npm', ['run', 'dev'], { shell: true, stdio: 'ignore' })
  for (let i = 0; i < 100; i += 1) {
    if (await reachable(APP)) break
    await new Promise((r) => setTimeout(r, 300))
  }
  if (!(await reachable(APP)) && dev.pid) {
    execSync(`taskkill /PID ${dev.pid} /T /F`)
    console.error('vite dev server did not come up on 5173')
    process.exit(1)
  }
}

// --- browser ------------------------------------------------------------------

const browser = await chromium.launch({
  channel: process.env.BESIDES_BROWSER ?? 'msedge',
  headless: true,
})
const context = await browser.newContext({ viewport: { width: 1280, height: 820 } })

await context.addInitScript(() => {
  const fps = { long: 0, total: 0, worst: 0, since: { long: 0, total: 0, worst: 0 } }
  window.__fps = fps
  window.__fpsMark = () => {
    fps.since = { long: 0, total: 0, worst: 0 }
  }
  let last = performance.now()
  const tick = (t) => {
    const gap = t - last
    last = t
    fps.total += 1
    fps.since.total += 1
    if (gap > 50) {
      fps.long += 1
      fps.since.long += 1
    }
    if (gap > fps.worst) fps.worst = gap
    if (gap > fps.since.worst) fps.since.worst = gap
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})

const SEED_PORT = 8907
await context.addInitScript(
  ([port]) => {
    const now = Date.now()
    const oneBlock = (n) =>
      `第 ${n} 段。先给结论，再列要点：\n\n- 侧边栏保持 268px，移动端折叠\n- 输入框聚焦补一圈光晕\n\n` +
      '| 模块 | 状态 | 负责人 |\n| --- | --- | --- |\n| 导航 | 通过 | 李遥 |\n| 输入区 | 调整中 | 王珂 |\n\n' +
      '行内公式 $a^2 + b^2 = c^2$，块级公式：\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\n' +
      '```ts\nconst layout = { sidebar: 268, thread: 800 }\nconst gutter = layout.sidebar > 240 ? 24 : 14\nconsole.log(`gutter: ${gutter}px`)\n```\n'
    const messages = []
    for (let i = 1; i <= 15; i += 1) {
      messages.push({
        id: `u${i}`,
        role: 'user',
        parts: [{ type: 'text', text: `请继续分析第 ${i} 个模块，并给出结论。` }],
        createdAt: now - 600000 + i * 1000,
      })
      messages.push({
        id: `a${i}`,
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: `第 ${i} 轮思考：核对参数，确认输出顺序与结论一致。` },
          { type: 'text', text: oneBlock(i) },
        ],
        createdAt: now - 600000 + i * 1000 + 500,
      })
    }
    localStorage.setItem(
      'besides.browserdb.v1',
      JSON.stringify({
        conversations: [{ id: 'perf', title: '性能探针', createdAt: now - 600000, updatedAt: now }],
        conversationJson: { perf: JSON.stringify(messages) },
        servers: [],
        bases: [],
        chunks: [],
        memories: [],
      }),
    )
    localStorage.setItem('besides.theme.v1', 'dark')
    localStorage.setItem(
      'besides.settings.v1',
      JSON.stringify({
        providers: [
          {
            id: 'perf',
            name: 'Perf',
            protocol: 'openai-chat',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: 'x',
            models: [
              {
                id: 'pm1',
                model: 'perf-model',
                contextWindow: 131072,
                maxOutputTokens: 32768,
                supportsReasoning: true,
                reasoningEffort: 'default',
              },
            ],
          },
        ],
        activeModelId: 'pm1',
        utilityModelId: '',
        systemPrompt: '',
        embedding: { baseUrl: '', apiKey: '', model: 'bge-m3' },
        mineruBaseUrl: 'http://127.0.0.1:1/',
        providerTools: [],
        enableMemory: false,
        enableMemoryTools: false,
        enableHistoryTool: false,
      }),
    )
  },
  [SEED_PORT],
)

const page = await context.newPage()
const pageErrors = []
page.on('console', (m) => {
  if (m.type() === 'error') pageErrors.push(m.text())
})
page.on('pageerror', (e) => pageErrors.push(String(e)))
await page.goto(APP, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('.conv-item')
await page.click('.conv-item')
await page.waitForFunction(() => document.querySelectorAll('.thread .msg').length >= 30)
await page.evaluate(() => window.__fpsMark())

await page.fill('.composer-wrap textarea', '开始流式输出')
await page.press('.composer-wrap textarea', 'Enter')
await page.waitForFunction(
  () => document.body.innerText.includes('PROBE-STREAM-DONE'),
  null,
  { timeout: 60000 },
).catch(async (e) => {
  const snap = await page.evaluate(() => ({
    fps: window.__fps ?? null,
    msgs: document.querySelectorAll('.thread .msg').length,
    lastMsg: (document.querySelector('.thread .msg:last-child')?.innerText ?? '').slice(0, 200),
    bodyTail: document.body.innerText.slice(-300),
  }))
  console.error(
    JSON.stringify({
      label,
      failed: true,
      providerRequests: requests,
      pageErrors: pageErrors.slice(0, 5),
      ...snap,
    }),
  )
  await browser.close()
  server.close()
  if (dev?.pid) execSync(`taskkill /PID ${dev.pid} /T /F`)
  throw e
})
await page.waitForTimeout(400)
const since = await page.evaluate(() => window.__fps.since)

console.log(
  JSON.stringify({
    label,
    longFrames: since.long,
    totalFrames: since.total,
    worstMs: Math.round(since.worst),
    providerRequests: requests,
  }),
)

await browser.close()
server.close()
if (dev?.pid) execSync(`taskkill /PID ${dev.pid} /T /F`)
