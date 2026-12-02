import { describe, expect, test } from 'claude-code/testing'

import {
  AUDIT_CAP,
  C3_CONTEXT,
  LEDGER_CAP,
  afterCall,
  beforeCall,
  checkReport,
  classifyMcp,
  errorKey,
  newLedger,
  overlap,
  stableHash,
  type CallInfo,
  type CallResult,
  type McpCategory,
} from './guard-calls'

const T0 = Date.parse('2026-12-01T10:00:00Z')
const S = 1000
// ro 'unset' leaves isReadOnly undefined (a result with no read-only declaration).
const ok = (text = 'fine', ro: boolean | 'unset' = true): CallResult => ({ isError: false, text, isReadOnly: ro === 'unset' ? undefined : ro })
const bad = (text: string, ro: boolean | undefined = undefined): CallResult => ({ isError: true, text, isReadOnly: ro })
const mcp = (tool: string, input: unknown = {}, agent = 'main'): CallInfo => ({ agent, tool, input })
const bash = (command: string, extra: Partial<CallInfo> = {}): CallInfo => ({ agent: 'main', tool: 'Bash', input: { command }, ...extra })

describe('stableHash', () => {
  test('is 8 hex chars and ignores key order', () => {
    expect(stableHash({ a: 1, b: [1, 2] })).toMatch(/^[0-9a-f]{8}$/)
    expect(stableHash({ a: 1, b: { c: 2, d: 3 } })).toBe(stableHash({ b: { d: 3, c: 2 }, a: 1 }))
    expect(stableHash({ a: 1 })).not.toBe(stableHash({ a: 2 }))
    expect(stableHash(undefined)).toBe(stableHash(null))
  })
})

describe('classifyMcp', () => {
  const samples: [McpCategory, string][] = [
    ['unsupported-tool', 'Method not found'],
    ['transport', 'connect ECONNREFUSED 127.0.0.1:9'],
    ['timeout', 'Request timeout'],
    ['permission', 'Permission denied for this path'],
    ['missing-param', 'Missing required parameter: name'],
    ['invalid-args', 'invalid_type: expected string'],
    ['conflict', 'The studio is busy'],
    ['lifecycle', 'Edit datamodel is not available in Play mode'],
    ['tool-error', 'attempt to index nil with Foo'],
  ]
  for (const [cat, text] of samples) test(`${cat}`, () => expect(classifyMcp(text)).toBe(cat))

  test('the three inventory examples', () => {
    expect(classifyMcp('Edit datamodel is not available in Play mode')).toBe('lifecycle')
    expect(
      classifyMcp('<tool_use_error>unit "victory-study" (units[0]): field "audit" is 401 characters after trimming; at most 400 are allowed</tool_use_error>'),
    ).toBe('tool-error')
    expect(
      classifyMcp(
        "<tool_use_error>Error: No such tool available: mcp__Roblox_Studio__list_roblox_studios. Its MCP server 'Roblox_Studio' has disconnected. Continue without this tool; it becomes callable again only if the server reconnects.</tool_use_error>",
      ),
    ).toBe('unsupported-tool')
  })

  test('pattern order and status codes', () => {
    expect(classifyMcp('server has disconnected, request timed out')).toBe('transport')
    expect(classifyMcp('HTTP 403')).toBe('permission')
    expect(classifyMcp('HTTP 429')).toBe('conflict')
    expect(classifyMcp('502 bad gateway')).toBe('transport')
  })
})

describe('errorKey', () => {
  test('normalizes digits, hex runs and whitespace, 120 chars', () => {
    expect(errorKey('lifecycle', 'Step  12 failed at deadbeef01')).toBe('lifecycle:step # failed at *')
    expect(errorKey('tool-error', 'x'.repeat(300)).length).toBe(120)
  })
})

describe('overlap', () => {
  const words = (n: number, p = 'w'): string => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ')
  test('0 under 40 words; 1 for a copy; partial otherwise', () => {
    expect(overlap(words(39), words(39))).toBe(0)
    expect(overlap(words(40), words(40))).toBe(1)
    expect(overlap(words(40), words(40, 'z'))).toBe(0)
    const half = `${words(20)} ${words(20, 'q')}`
    const o = overlap(half, words(20))
    expect(o).toBeGreaterThan(0.3)
    expect(o).toBeLessThan(0.5)
  })
})

describe('M2 retry plan', () => {
  test('only read-only, with the counts and delays', () => {
    const l = newLedger()
    expect(afterCall(l, mcp('mcp__s__t'), bad('fetch failed', true), T0).retry).toEqual([500, 2000])
    expect(afterCall(l, mcp('mcp__s__t'), { ...bad('fetch failed', true), attempts: 1 }, T0).retry).toEqual([2000])
    expect(afterCall(l, mcp('mcp__s__t'), { ...bad('fetch failed', true), attempts: 2 }, T0).retry).toBeNull()
    expect(afterCall(l, mcp('mcp__s__t'), bad('Request timeout', true), T0).retry).toEqual([1000])
    expect(afterCall(l, mcp('mcp__s__t'), bad('server busy', true), T0).retry).toEqual([2000])
    expect(afterCall(l, mcp('mcp__s__t'), bad('fetch failed', false), T0).retry).toBeNull()
    expect(afterCall(l, mcp('mcp__s__t'), bad('fetch failed'), T0).retry).toBeNull()
  })
  test('none for permanent categories', () => {
    const l = newLedger()
    for (const t of ['Method not found', 'forbidden', 'Missing required parameter: x', 'invalid_type', 'not available in Play mode', 'oops'])
      expect(afterCall(l, mcp('mcp__s__t'), bad(t, true), T0).retry).toBeNull()
  })
  test('a pending retry records nothing; recovery is audited', () => {
    const l = newLedger()
    const r = afterCall(l, mcp('mcp__s__t'), bad('fetch failed', true), T0)
    expect(r.audit).toBeNull()
    expect(r.context).toBeNull()
    const rec = afterCall(l, mcp('mcp__s__t'), { ...ok(), attempts: 1 }, T0 + S)
    expect(rec.audit).toContain('| mcp | main | mcp__s__t | transport | recovered | attempts 2 |')
  })
})

describe('M3 permanent repeat', () => {
  test('same arguments denied, different arguments allowed, a success clears', () => {
    const l = newLedger()
    afterCall(l, mcp('mcp__s__t', { a: 1 }), bad('Missing required parameter: name'), T0)
    const d = beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + 5 * S)
    expect(d?.deny).toBe('Flowestra: mcp__s__t failed 5 s ago with these exact arguments (missing-param); unchanged, it will fail again. Correct the arguments first.')
    expect(d?.audit).toContain('| mcp | main | mcp__s__t | missing-param | denied | attempts 0 |')
    expect(beforeCall(l, mcp('mcp__s__t', { a: 2 }), T0 + 5 * S)).toBeNull()
    afterCall(l, mcp('mcp__s__t', { a: 2 }), ok(), T0 + 6 * S)
    expect(beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + 7 * S)).toBeNull()
  })
  test('permission and unsupported-tool failures are not held by M3 (A7)', () => {
    for (const text of ['forbidden', 'Method not found']) {
      const l = newLedger()
      afterCall(l, mcp('mcp__s__t', { a: 1 }), bad(text), T0)
      expect(beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + S)).toBeNull()
    }
  })
  test('invalid-args hold lapses after 10 minutes or on a success on the same server (A7)', () => {
    const l = newLedger()
    afterCall(l, mcp('mcp__s__t', { a: 1 }), bad('invalid_type'), T0)
    expect(beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + S)?.deny.endsWith('Correct the arguments first.')).toBe(true)
    expect(beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + 10 * 60 * S - 1)).not.toBeNull()
    expect(beforeCall(l, mcp('mcp__s__t', { a: 1 }), T0 + 10 * 60 * S)).toBeNull()
    afterCall(l, mcp('mcp__s__t', { a: 2 }), bad('invalid_type'), T0 + 11 * 60 * S)
    afterCall(l, mcp('mcp__s__other'), ok(), T0 + 11 * 60 * S + S)
    expect(beforeCall(l, mcp('mcp__s__t', { a: 2 }), T0 + 11 * 60 * S + 2 * S)).toBeNull()
  })
  test('a deny from beneath counts as permission (audited, not held by M3)', () => {
    const l = newLedger()
    const r = afterCall(l, mcp('mcp__s__t'), { isError: false, text: 'x', isReadOnly: undefined, denied: true }, T0)
    expect(r.audit).toContain('| permission | failed |')
    expect(beforeCall(l, mcp('mcp__s__t'), T0 + S)).toBeNull()
  })
})

describe('M4 repeat hold', () => {
  const fail = (l: ReturnType<typeof newLedger>, i: number, args: unknown = { i }) =>
    afterCall(l, mcp('mcp__s__run', args), bad(`Edit datamodel is not available in Play mode (${i})`), T0 + i * S)
  test('third failure holds any arguments; 120 s lifts', () => {
    const l = newLedger()
    fail(l, 1)
    fail(l, 2)
    expect(beforeCall(l, mcp('mcp__s__run', { z: 1 }), T0 + 3 * S)).toBeNull()
    fail(l, 3)
    const d = beforeCall(l, mcp('mcp__s__run', { z: 1 }), T0 + 63 * S)
    expect(d?.deny).toBe(
      'Flowestra: mcp__s__run failed 3 times in a row with the same error (lifecycle: "Edit datamodel is not available in Play mode (3)"). Change what it depends on first (another s tool that sets the state it needs) or report the blocker; it is held for 60 s or until a s call succeeds.',
    )
    expect(d?.kind).toBe('mcp')
    expect(beforeCall(l, mcp('mcp__s__run', { z: 1 }), T0 + 124 * S)).toBeNull()
  })
  test('a success on the same server lifts it', () => {
    const l = newLedger()
    fail(l, 1)
    fail(l, 2)
    fail(l, 3)
    expect(beforeCall(l, mcp('mcp__s__run', { z: 1 }), T0 + 4 * S)).not.toBeNull()
    afterCall(l, mcp('mcp__s__other'), ok(), T0 + 5 * S)
    expect(beforeCall(l, mcp('mcp__s__run', { z: 1 }), T0 + 6 * S)).toBeNull()
    expect(beforeCall(l, mcp('mcp__s__run', { z: 1 }, 'a1'), T0 + 6 * S)).toBeNull()
  })
  test('a different error or an intervening server success restarts the count', () => {
    const l = newLedger()
    fail(l, 1)
    fail(l, 2)
    afterCall(l, mcp('mcp__s__other'), ok(), T0 + 3 * S)
    fail(l, 4)
    expect(beforeCall(l, mcp('mcp__s__run'), T0 + 5 * S)).toBeNull()
    afterCall(l, mcp('mcp__s__run'), bad('totally different'), T0 + 6 * S)
    afterCall(l, mcp('mcp__s__run'), bad('totally different'), T0 + 7 * S)
    expect(beforeCall(l, mcp('mcp__s__run'), T0 + 8 * S)).toBeNull()
  })
  test('is per agent', () => {
    const l = newLedger()
    for (let i = 1; i <= 3; i++) afterCall(l, mcp('mcp__s__run', {}, 'a1'), bad('lifecycle: not running'), T0 + i * S)
    expect(beforeCall(l, mcp('mcp__s__run', {}, 'a1'), T0 + 4 * S)).not.toBeNull()
    expect(beforeCall(l, mcp('mcp__s__run', {}, 'a2'), T0 + 4 * S)).toBeNull()
  })
})

describe('M5 ambiguous timeout', () => {
  test('a non-read-only timeout holds the identical call once', () => {
    const l = newLedger()
    afterCall(l, mcp('mcp__s__click', { x: 1 }), bad('Request timeout', undefined), T0)
    expect(beforeCall(l, mcp('mcp__s__click', { x: 2 }), T0 + S)).toBeNull()
    const d = beforeCall(l, mcp('mcp__s__click', { x: 1 }), T0 + 30 * S)
    expect(d?.deny).toBe(
      'Flowestra: the identical call to mcp__s__click timed out 30 s ago and may have taken effect. Check its state with a read from s first; after any successful s call it may run again.',
    )
    expect(beforeCall(l, mcp('mcp__s__click', { x: 1 }), T0 + 31 * S)).toBeNull() // once
  })
  test('a success on the server since lifts; read-only timeouts and 10 min do not hold', () => {
    const l = newLedger()
    afterCall(l, mcp('mcp__s__click', { x: 1 }), bad('Request timeout', false), T0)
    afterCall(l, mcp('mcp__s__look'), ok(), T0 + S)
    expect(beforeCall(l, mcp('mcp__s__click', { x: 1 }), T0 + 2 * S)).toBeNull()
    afterCall(l, mcp('mcp__s__click', { x: 3 }), bad('Request timeout', true), T0 + 3 * S)
    expect(beforeCall(l, mcp('mcp__s__click', { x: 3 }), T0 + 4 * S)).toBeNull()
    afterCall(l, mcp('mcp__s__click', { x: 4 }), bad('Request timeout', false), T0 + 5 * S)
    expect(beforeCall(l, mcp('mcp__s__click', { x: 4 }), T0 + 11 * 60 * S)).toBeNull()
  })
})

describe('M6 report', () => {
  test('once per errorKey per agent, exact text, none for tool-error', () => {
    const l = newLedger()
    const r1 = afterCall(l, mcp('mcp__s__t'), bad('Edit datamodel is not available in Play mode'), T0)
    expect(r1.context).toBe('Flowestra: mcp__s__t failed (lifecycle). The target is in the wrong state for this call: change its state first.')
    expect(afterCall(l, mcp('mcp__s__t'), bad('Edit datamodel is not available in Play mode'), T0 + S).context).toBeNull()
    expect(afterCall(l, mcp('mcp__s__t', {}, 'a1'), bad('Edit datamodel is not available in Play mode'), T0 + 2 * S).context).not.toBeNull()
    expect(afterCall(l, mcp('mcp__s__t'), bad('script blew up'), T0 + 3 * S).context).toBeNull()
  })
  test('guidance per category', () => {
    const g: [string, string][] = [
      ['invalid_type', 'Correct the arguments; an unchanged retry is refused.'],
      ['Method not found', 'It is not available now; continue without it or ask the user.'],
      ['forbidden', 'It needs a permission change: ask the user.'],
      ['fetch failed', 'The connection failed; retry once later, then report it.'],
      ['Request timeout', 'If it changes anything, check whether it took effect before calling it again.'],
      ['server busy', 'The resource is busy: do independent work first, then retry once.'],
    ]
    for (const [t, line] of g) {
      const r = afterCall(newLedger(), mcp('mcp__s__t'), bad(t), T0)
      expect(r.context?.endsWith(line)).toBe(true)
    }
  })
  test('audit line format; flowestra tools are not classified', () => {
    const l = newLedger()
    const r = afterCall(l, mcp('mcp__s__t'), bad(`line one\n${'x'.repeat(300)}`), T0)
    expect(r.audit?.startsWith('2026-12-01T10:00:00.000Z | mcp | main | mcp__s__t | tool-error | failed | attempts 1 | line one xxx')).toBe(true)
    expect(r.audit?.split(' | ')[7]?.length).toBe(160)
    expect(afterCall(l, mcp('mcp__flowestra__AgentBoard'), bad('field is required'), T0)).toEqual({ context: null, audit: null, retry: null })
    expect(afterCall(l, { agent: 'main', tool: 'Read', input: {} }, bad('nope'), T0).audit).toBeNull()
  })
})

describe('P1 polling', () => {
  const run = (l: ReturnType<typeof newLedger>, i: number, r: CallResult = ok('same')) => afterCall(l, mcp('mcp__s__peek', { a: 1 }), r, T0 + i * S)
  test('third identical call after two identical read-only results is denied until 120 s pass', () => {
    const l = newLedger()
    run(l, 1)
    expect(beforeCall(l, mcp('mcp__s__peek', { a: 1 }), T0 + 2 * S)).toBeNull()
    run(l, 3)
    const d = beforeCall(l, mcp('mcp__s__peek', { a: 1 }), T0 + 23 * S)
    expect(d?.deny).toBe(
      'Flowestra: this call returned the same result the last two times: it is polling. Do independent work or wait for the completion notice, and call it again after 100 s.',
    )
    expect(d?.kind).toBe('poll')
    expect(beforeCall(l, mcp('mcp__s__peek', { a: 2 }), T0 + 23 * S)).toBeNull()
    expect(beforeCall(l, mcp('mcp__s__peek', { a: 1 }), T0 + 123 * S)).toBeNull()
    expect(beforeCall(l, mcp('mcp__s__peek', { a: 1 }, 'a1'), T0 + 23 * S)).toBeNull()
  })
  test('different results, or a non-read-only result (A1), never hold', () => {
    const l = newLedger()
    run(l, 1, ok('one'))
    run(l, 2, ok('two'))
    expect(beforeCall(l, mcp('mcp__s__peek', { a: 1 }), T0 + 3 * S)).toBeNull()
    const w = newLedger()
    run(w, 1, ok('same', false))
    run(w, 2, ok('same', false))
    expect(beforeCall(w, mcp('mcp__s__peek', { a: 1 }), T0 + 3 * S)).toBeNull()
    const m = newLedger()
    run(m, 1, ok('same', true))
    run(m, 2, ok('same', 'unset'))
    expect(beforeCall(m, mcp('mcp__s__peek', { a: 1 }), T0 + 3 * S)).toBeNull()
  })
  test('never for the board tool', () => {
    const l = newLedger()
    for (let i = 1; i <= 3; i++) afterCall(l, mcp('mcp__flowestra__AgentBoard', { a: 1 }), ok('same'), T0 + i * S)
    expect(beforeCall(l, mcp('mcp__flowestra__AgentBoard', { a: 1 }), T0 + 4 * S)).toBeNull()
  })
})

describe('P2 unchanged long rerun', () => {
  const done = (l: ReturnType<typeof newLedger>, cmd: string, dur: number, r: CallResult = ok('out', 'unset'), extra: Partial<CallInfo> = {}) =>
    afterCall(l, bash(cmd, { start: T0, ...extra }), r, T0 + dur)
  test('denied after a 60 s run with no write since; text exact', () => {
    const l = newLedger()
    done(l, 'npm   test ', 90 * S)
    const d = beforeCall(l, bash('npm test'), T0 + 90 * S + 120 * S)
    expect(d?.deny).toBe(
      'Flowestra: this exact command ran 2 min ago (1 min 30 s, passed) and no file has changed through Edit, Write or a writing shell command since. Its result stands. To run it anyway, give the call a description starting "Rerun:" and the reason.',
    )
    expect(d?.kind).toBe('rerun')
  })
  test('the run itself is not a change (A2); failed is reported', () => {
    const l = newLedger()
    done(l, 'make', 60 * S, bad('boom'))
    expect(beforeCall(l, bash('make'), T0 + 61 * S)?.deny).toContain('(1 min, failed)')
  })
  test('a write, "Rerun:", a short run, 60 min, or background does not deny', () => {
    const l = newLedger()
    done(l, 'make', 70 * S)
    expect(beforeCall(l, bash('make', { description: 'rerun: tests changed elsewhere' }), T0 + 80 * S)).toBeNull()
    afterCall(l, { agent: 'main', tool: 'Edit', input: {} }, ok('done', 'unset'), T0 + 75 * S)
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).toBeNull()
    const w = newLedger()
    afterCall(w, { agent: 'main', tool: 'Edit', input: {} }, bad('no match'), T0)
    done(w, 'make', 70 * S)
    afterCall(w, { agent: 'main', tool: 'Write', input: {} }, bad('failed'), T0 + 71 * S) // an errored write is not a write
    expect(beforeCall(w, bash('make'), T0 + 80 * S)).not.toBeNull()
    const s = newLedger()
    done(s, 'ls', 59 * S)
    expect(beforeCall(s, bash('ls'), T0 + 60 * S)).toBeNull()
    const h = newLedger()
    done(h, 'make', 70 * S)
    expect(beforeCall(h, bash('make'), T0 + 70 * S + 60 * 60 * S)).toBeNull()
    const b = newLedger()
    done(b, 'make', 70 * S, ok('started', 'unset'), { background: true })
    expect(beforeCall(b, bash('make'), T0 + 80 * S)).toBeNull()
  })
  test('a writing Bash call moves the counter; a read-only one does not', () => {
    const l = newLedger()
    done(l, 'make', 70 * S)
    afterCall(l, bash('ls', { start: T0 + 71 * S }), ok('x', true), T0 + 72 * S)
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).not.toBeNull()
    afterCall(l, bash('touch a', { start: T0 + 73 * S }), ok('', 'unset'), T0 + 74 * S)
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).toBeNull()
  })
  test('a denied run is never recorded (A9)', () => {
    const l = newLedger()
    done(l, 'make', 70 * S, { isError: false, text: 'denied', isReadOnly: undefined, denied: true })
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).toBeNull()
  })
  test('the same command from two agents is tracked separately (A9)', () => {
    const l = newLedger()
    done(l, 'make', 70 * S, ok('out', 'unset'), { agent: 'a1' })
    expect(beforeCall(l, bash('make', { agent: 'a1' }), T0 + 80 * S)).not.toBeNull()
    expect(beforeCall(l, bash('make', { agent: 'a2' }), T0 + 80 * S)).toBeNull()
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).toBeNull()
  })
  test('description and background fall back to the input', () => {
    const l = newLedger()
    afterCall(l, { agent: 'main', tool: 'Bash', input: { command: 'make', run_in_background: true }, start: T0 }, ok('s', 'unset'), T0 + 70 * S)
    expect(beforeCall(l, bash('make'), T0 + 80 * S)).toBeNull()
    afterCall(l, bash('x', { start: T0 }), ok('s', 'unset'), T0 + 70 * S)
    expect(beforeCall(l, { agent: 'main', tool: 'Bash', input: { command: 'x', description: 'Rerun: y' } }, T0 + 80 * S)).toBeNull()
  })
})

describe('P3 long wait with ready units', () => {
  test('context once per distinct ready set', () => {
    const l = newLedger()
    const call: CallInfo = { agent: 'main', tool: 'Bash', input: { command: 'x' }, start: T0, readyAtStart: ['b', 'a'] }
    const r = afterCall(l, call, { ...ok('x', 'unset'), readyAtEnd: ['a', 'b', 'c'] }, T0 + 90 * S)
    expect(r.context).toBe('Flowestra: units a, b were ready to start during this 1 min 30 s run. Start independent units before a long run, and run long checks in the background.')
    expect(afterCall(l, call, { ...ok('x', 'unset'), readyAtEnd: ['a', 'b'] }, T0 + 90 * S).context).toBeNull()
    expect(afterCall(l, { ...call, readyAtStart: ['a'] }, { ...ok('x', 'unset'), readyAtEnd: ['a'] }, T0 + 90 * S).context).not.toBeNull()
  })
  test('not for a short call, a subagent, no ready units, or units started meanwhile', () => {
    const base: CallInfo = { agent: 'main', tool: 'Bash', input: { command: 'x' }, start: T0, readyAtStart: ['a'] }
    const res = { ...ok('x', 'unset'), readyAtEnd: ['a'] }
    expect(afterCall(newLedger(), base, res, T0 + 59 * S).context).toBeNull()
    expect(afterCall(newLedger(), { ...base, agent: 'a1' }, res, T0 + 90 * S).context).toBeNull()
    expect(afterCall(newLedger(), { ...base, readyAtStart: [] }, res, T0 + 90 * S).context).toBeNull()
    expect(afterCall(newLedger(), base, { ...res, readyAtEnd: [] }, T0 + 90 * S).context).toBeNull()
  })
})

describe('B1 budget stop', () => {
  test('denies a subagent past its budget with the exact text', () => {
    const l = newLedger()
    const c = (over: 'minutes' | 'tokens' | null, agent = 'a1'): CallInfo => ({ agent, tool: 'Read', input: {}, budget: { over, unitId: 'u1', limit: 20 } })
    expect(beforeCall(l, c('minutes'), T0)?.deny).toBe(
      'Flowestra: unit "u1" is past its 20-minute budget. Stop now and return your report with STATUS: PARTIAL: what you established and what is unresolved.',
    )
    expect(beforeCall(l, c('tokens'), T0)?.deny).toContain('20-token budget')
    expect(beforeCall(l, c('tokens'), T0)?.kind).toBe('budget')
    expect(beforeCall(l, c(null), T0)).toBeNull()
    expect(beforeCall(l, c('minutes', 'main'), T0)).toBeNull()
    for (const tool of ['SubagentHandback', 'SendMessage', 'mcp__flowestra__AgentBoard'])
      expect(beforeCall(l, { agent: 'a1', tool, input: {}, budget: { over: 'minutes', unitId: 'u1', limit: 20 } }, T0)).toBeNull()
    expect(beforeCall(l, { agent: 'a1', tool: 'Bash', input: {}, budget: { over: 'minutes', unitId: 'u1', limit: 20 } }, T0)?.kind).toBe('budget')
  })
})

describe('reports C1-C3', () => {
  const words = (n: number, p = 'w'): string => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ')
  test('C1 long report', () => {
    const l = newLedger()
    const r = checkReport(l, { agent: 'a1', answer: 'x'.repeat(3001) }, T0)
    expect(r.long).toBe(true)
    expect(r.audit).toEqual(['2026-12-01T10:00:00.000Z | discipline | a1 | long report | 3001 characters'])
    expect(checkReport(l, { agent: 'a1', answer: 'x'.repeat(3000) }, T0).long).toBe(false)
  })
  test('C2 restates the brief', () => {
    const r = checkReport(newLedger(), { agent: 'a1', answer: words(60), brief: words(60) }, T0)
    expect(r.restates).toBe(true)
    expect(r.audit[0]).toBe('2026-12-01T10:00:00.000Z | discipline | a1 | report restates brief | 100%')
    expect(checkReport(newLedger(), { agent: 'a1', answer: words(60), brief: words(60, 'z') }, T0).restates).toBe(false)
  })
  test('C3 only for the main loop in concise mode', () => {
    expect(C3_CONTEXT).toBe('Flowestra: your last message repeated most of the one before it; report only what changed.')
    const a = words(60)
    expect(checkReport(newLedger(), { agent: 'main', answer: a, previousMain: a, concise: true }, T0).repeated).toBe(true)
    expect(checkReport(newLedger(), { agent: 'main', answer: a, previousMain: a, concise: false }, T0).repeated).toBe(false)
    expect(checkReport(newLedger(), { agent: 'a1', answer: a, previousMain: a, concise: true }, T0).repeated).toBe(false)
    expect(checkReport(newLedger(), { agent: 'main', answer: a, previousMain: a, concise: true }, T0).audit).toEqual([])
  })
})

describe('audit cap and ledger cap', () => {
  test('200 lines in all, then one cap line, then nothing', () => {
    const l = newLedger()
    const lines: (string | null)[] = []
    for (let i = 0; i < AUDIT_CAP + 5; i++) lines.push(afterCall(l, mcp('mcp__s__t', { i }), bad('oops'), T0 + i).audit)
    expect(lines.slice(0, AUDIT_CAP).every((x) => x?.includes('| mcp |'))).toBe(true)
    expect(lines[AUDIT_CAP]).toBe('2026-12-01T10:00:00.200Z | discipline | - | audit cap | further lines counted only')
    expect(lines.slice(AUDIT_CAP + 1)).toEqual([null, null, null, null])
  })
  test('mcp and discipline lines share the cap', () => {
    const l = newLedger()
    for (let i = 0; i < AUDIT_CAP; i++) checkReport(l, { agent: 'a1', answer: 'x'.repeat(3001) }, T0)
    expect(afterCall(l, mcp('mcp__s__t'), bad('oops'), T0).audit).toContain('audit cap')
    expect(checkReport(l, { agent: 'a1', answer: 'x'.repeat(3001) }, T0).audit).toEqual([])
  })
  test('the ledger never holds more than 500 entries', () => {
    const l = newLedger()
    for (let i = 0; i < LEDGER_CAP + 100; i++) afterCall(l, mcp('mcp__s__t', { i }), ok(`r${i}`), T0 + i)
    expect(l.entries.size).toBe(LEDGER_CAP)
    for (let i = 0; i < 700; i++) afterCall(l, { agent: 'a', tool: 'Read', input: { i } }, bad('e'), T0 + i)
    expect(l.entries.size).toBeLessThanOrEqual(LEDGER_CAP)
  })
})
