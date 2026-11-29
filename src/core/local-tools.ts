import type { ToolSchema } from './types'

/** Safe arithmetic parser: + - * / % ** parentheses, unary signs. No eval. */
export function evaluateExpression(input: string): number {
  const s = input.replace(/,/g, '').replace(/\s+/g, '')
  if (!s) throw new Error('表达式为空')
  let i = 0
  const peek = () => s[i]

  const parsePrimary = (): number => {
    if (peek() === '(') {
      i += 1
      const value = parseExpression()
      if (peek() !== ')') throw new Error('括号不匹配')
      i += 1
      return value
    }
    const start = i
    while (i < s.length && /[0-9.]/.test(s[i])) i += 1
    if (i === start) throw new Error(`无法解析：${s.slice(start) || '结尾'}`)
    const value = Number(s.slice(start, i))
    if (!Number.isFinite(value)) throw new Error('数字无效')
    return value
  }

  // Power binds tighter than unary signs, so `-2**2` is `-(2**2)` and
  // `(2+3)**2` / `(-2)**2` parse as expected. Exponents are right-associative.
  const parsePower = (): number => {
    const base = parsePrimary()
    if (s.slice(i, i + 2) === '**') {
      i += 2
      return base ** parseUnary()
    }
    return base
  }

  const parseUnary = (): number => {
    if (peek() === '+') {
      i += 1
      return parseUnary()
    }
    if (peek() === '-') {
      i += 1
      return -parseUnary()
    }
    return parsePower()
  }

  const parseTerm = (): number => {
    let value = parseUnary()
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = s[i]
      i += 1
      const right = parseUnary()
      if (op === '*') value *= right
      else if (op === '/') {
        if (right === 0) throw new Error('除数为 0')
        value /= right
      } else {
        if (right === 0) throw new Error('除数为 0')
        value %= right
      }
    }
    return value
  }

  function parseExpression(): number {
    let value = parseTerm()
    while (peek() === '+' || peek() === '-') {
      const op = s[i]
      i += 1
      const right = parseTerm()
      value = op === '+' ? value + right : value - right
    }
    return value
  }

  const result = parseExpression()
  if (i !== s.length) throw new Error(`多余字符：${s.slice(i)}`)
  if (!Number.isFinite(result)) throw new Error('结果超出范围')
  return result
}

export interface LocalTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (args: Record<string, unknown>) => Promise<string> | string
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

/** Built-in tools that run locally, available on every model. */
export const LOCAL_TOOLS: LocalTool[] = [
  {
    name: 'get_time_info',
    description:
      '获取当前日期、时间、时区和星期。用户问现在几点、今天几号、某个时区的当前时间时使用。',
    parameters: {
      type: 'object',
      properties: {
        timezone: {
          type: 'string',
          description: 'IANA 时区，例如 Asia/Shanghai。省略则使用本机时区。',
        },
      },
    },
    run: (args) => {
      const now = new Date()
      const timezone =
        typeof args.timezone === 'string' && args.timezone.trim()
          ? args.timezone.trim()
          : Intl.DateTimeFormat().resolvedOptions().timeZone
      try {
        const local = new Intl.DateTimeFormat('zh-CN', {
          timeZone: timezone,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format(now)
        return json({
          iso: now.toISOString(),
          timezone,
          local,
          weekday: new Intl.DateTimeFormat('zh-CN', { timeZone: timezone, weekday: 'long' }).format(now),
          unix: Math.floor(now.getTime() / 1000),
        })
      } catch {
        return json({ error: `无效的时区：${timezone}` })
      }
    },
  },
  {
    name: 'calculate',
    description:
      '计算数学表达式，支持 + - * / % ** 和括号。需要精确算术时使用，不要心算。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '例如 (1200 * 0.85) + 36 / 3' },
      },
      required: ['expression'],
    },
    run: (args) => {
      const expression = String(args.expression ?? '').trim()
      try {
        return json({ expression, result: evaluateExpression(expression) })
      } catch (e) {
        return json({ error: String(e) })
      }
    },
  },
  {
    name: 'get_system_info',
    description: '获取当前设备与界面信息：平台、语言、时区、屏幕与视口尺寸。',
    parameters: { type: 'object', properties: {} },
    run: () => {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
      return json({
        platform: navigator.platform || 'unknown',
        userAgent: navigator.userAgent,
        language: navigator.language,
        timezone: tz,
        screen: typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : 'unknown',
        viewport:
          typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown',
      })
    },
  },
]

export function localToolSchemas(): ToolSchema[] {
  return LOCAL_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
}

export function findLocalTool(name: string): LocalTool | undefined {
  return LOCAL_TOOLS.find((tool) => tool.name === name)
}