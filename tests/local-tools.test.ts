import { describe, expect, it } from 'vitest'
import { LOCAL_TOOLS, evaluateExpression, findLocalTool, localToolSchemas } from '../src/core/local-tools'

describe('local tools', () => {
  it('evaluates arithmetic with precedence, parens and powers', () => {
    expect(evaluateExpression('1 + 2 * 3')).toBe(7)
    expect(evaluateExpression('(1 + 2) * 3')).toBe(9)
    expect(evaluateExpression('2 ** 3')).toBe(8)
    expect(evaluateExpression('(2 + 3) ** 2')).toBe(25)
    expect(evaluateExpression('(-2) ** 2')).toBe(4)
    expect(evaluateExpression('2 ** 3 ** 2')).toBe(512)
    expect(evaluateExpression('-2 ** 2')).toBe(-4)
    expect(evaluateExpression('-4 / 2')).toBe(-2)
    expect(evaluateExpression('1,200 + 36')).toBe(1236)
    expect(() => evaluateExpression('1 / 0')).toThrow(/除数为 0/)
    expect(() => evaluateExpression('2 +')).toThrow()
    expect(() => evaluateExpression('alert(1)')).toThrow()
  })

  it('returns structured results for time, calculate and system info', async () => {
    const time = JSON.parse((await findLocalTool('get_time_info')!.run({ timezone: 'UTC' })) as string)
    expect(time.timezone).toBe('UTC')
    expect(time.iso).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(typeof time.local).toBe('string')

    const calc = JSON.parse((await findLocalTool('calculate')!.run({ expression: '(1200*0.85)+12' })) as string)
    expect(calc.result).toBe(1032)

    const failed = JSON.parse((await findLocalTool('calculate')!.run({ expression: '1/0' })) as string)
    expect(failed.error).toMatch(/除数/)

    const system = JSON.parse((await findLocalTool('get_system_info')!.run({})) as string)
    expect(system.timezone).toBeTruthy()
    expect(system.language).toBeTruthy()
  })

  it('exposes every tool in the schema list', () => {
    expect(LOCAL_TOOLS).toHaveLength(3)
    expect(localToolSchemas().map((t) => t.name)).toEqual([
      'get_time_info',
      'calculate',
      'get_system_info',
    ])
  })
})