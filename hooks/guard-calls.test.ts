import { describe, expect, test } from 'claude-code/testing'

import {
  AUDIT_CAP,
  C3_CONTEXT,
  LEDGER_CAP,
  afterCall,
  beforeCall,
  checkReport,
  classifyMcp,
  commandClass,
  errorKey,
  newLedger,
  loadLedger,
  overlap,
  parsePatterns,
  runnableSegments,
  saveLedger,
  stableHash,
  treeFingerprint,
  verifiedRun,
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

describe('commandClass (X0)', () => {
  const samples: [string, ReturnType<typeof commandClass>][] = [
    ['make clean', 'invalidate'],
    ['cargo   clean', 'invalidate'],
    ['git clean -fdx', 'invalidate'],
    ['docker build --no-cache .', 'invalidate'],
    ['pip install --no-cache-dir x', null],
    ['rm -rf node_modules', 'invalidate'],
    ['rm -rf src/build/', 'invalidate'],
    ['rm -rf mybuild', null],
    ['make -j8', 'build'],
    ['MAKE', 'build'],
    ['make test', null],
    ['npm run build', 'build'],
    ['cargo build --release', 'build'],
    ['docker compose build', 'build'],
    ['pytest', 'suite'],
    ['pytest -q tests', 'suite'],
    ['pytest tests/test_a.py', null],
    ['pytest tests/test_a.py::t', null],
    ['pytest -k foo', null],
    ['cargo test', 'suite'],
    ['cargo test parser', null],
    ['npm test', 'suite'],
    ['npm test -- foo', null],
    ['bun test', 'suite'],
    ['bun test hooks/x.test.ts', null],
    ['claude plugin test .', 'suite'],
    ['go test ./...', 'suite'],
    ['npm run dev', 'launch'],
    ['uvicorn app:app', 'launch'],
    ['docker compose up', 'launch'],
    ['docker run img', 'launch'],
    ['docker compose up -d', null],
    ['docker compose up --detach', null],
    ['docker run -d img', null],
    ['docker run -itd img', null],
    ['open -a Safari', null],
    ['perf record ./a', 'profile'],
    ['hyperfine "x"', 'profile'],
    ['python -m cProfile a.py', 'profile'],
    ['du /', 'inventory'],
    ['find / -name x', 'inventory'],
    ['find . -name x', null],
    ['grep -rn foo /', 'inventory'],
    ['ls', null],
  ]
  for (const [cmd, cls] of samples) test(`${cmd} is ${cls ?? 'no class'}`, () => expect(commandClass(cmd)).toBe(cls))
})

describe('delivery rules (X1-X5, AS1)', () => {
  const task = (over: Partial<NonNullable<CallInfo['task']>> = {}): NonNullable<CallInfo['task']> => ({
    id: 'T1',
    mode: 'standard',
    implemented: false,
    expensive: { used: 0, limit: 2 },
    blocking: { used: 0, limit: 1 },
    ...over,
  })
  const at = T0 + 5 * S
  test('X3 needs Invalidate:; text and kind exact', () => {
    const l = newLedger()
    const d = beforeCall(l, bash('make clean'), at)
    expect(d?.kind).toBe('invalidate')
    expect(d?.deny).toBe(
      'Flowestra: this command clears reusable build output. Run the targeted or incremental build instead; if the cache really is invalid, give the call a description starting "Invalidate:" and why.',
    )
    expect(beforeCall(l, bash('make clean', { description: 'Invalidate: stale objects' }), at)).toBeNull()
    expect(beforeCall(l, bash('make clean', { agent: 'a1' }), at)?.kind).toBe('invalidate')
    expect(beforeCall(l, bash('pip install --no-cache-dir x'), at)).toBeNull()
  })
  test('X5 holds profiling until implemented; skipped without a task or in production', () => {
    const l = newLedger()
    const c = (extra: Partial<CallInfo>) => bash('hyperfine x', { background: true, agent: 'a1', ...extra })
    expect(beforeCall(l, c({ task: task() }), at)?.deny).toBe(
      'Flowestra: benchmarking waits until task "T1" is implemented (standard mode). Record it as a deferred finding, or give the call a description starting "Profile:" and why it is part of the implementation.',
    )
    expect(beforeCall(l, c({ task: task(), description: 'Profile: the change is a speedup' }), at)).toBeNull()
    expect(beforeCall(l, c({ task: task({ mode: 'production' }) }), at)).toBeNull()
    expect(beforeCall(l, c({ task: task({ implemented: true }) }), at)).toBeNull()
    expect(beforeCall(l, c({}), at)).toBeNull()
    expect(beforeCall(l, c({ task: null }), at)).toBeNull()
  })
  test('X1 wants an expected result in the main loop; text exact', () => {
    const l = newLedger()
    const t = task()
    expect(beforeCall(l, bash('npm test', { task: t }), at)?.deny).toBe(
      'Flowestra: an expensive suite run states its expected result in its description (for example "Full suite, expect all pass"). Say what it should show, then run it.',
    )
    expect(beforeCall(l, bash('npm test', { task: t, description: 'Full suite, expect all pass' }), at)).toBeNull()
    expect(beforeCall(l, bash('npm test', { task: t, description: 'Rerun: edited' }), at)).toBeNull()
    expect(beforeCall(l, bash('npm test', { task: t, agent: 'a1' }), at)).toBeNull()
    expect(beforeCall(l, bash('npm test'), at)).toBeNull()
  })
  test('G5: launch and profile runs no longer need a stopping condition', () => {
    const l = newLedger()
    expect(beforeCall(l, bash('npm run dev', { agent: 'a1' }), at)).toBeNull()
    expect(beforeCall(l, bash('docker compose up -d', { agent: 'a1' }), at)).toBeNull()
    expect(beforeCall(l, bash('hyperfine x', { agent: 'a1' }), at)).toBeNull()
  })
  test('X4 holds past the expensive budget; text exact', () => {
    const l = newLedger()
    const t = task({ expensive: { used: 2, limit: 2 } })
    const d = beforeCall(l, bash('make', { agent: 'a1', task: t }), at)
    expect(d?.kind).toBe('expensive')
    expect(d?.deny).toBe(
      'Flowestra: task "T1" has used its 2 expensive run(s) (standard budget). Decide: deliver with what is validated, defer, isolate or escalate; to go on, send delivery renew expensive.',
    )
    expect(beforeCall(l, bash('make', { agent: 'a1', task: task() }), at)).toBeNull()
    expect(beforeCall(l, bash('make', { agent: 'a1' }), at)).toBeNull()
    expect(beforeCall(l, bash('ls', { agent: 'a1', task: t }), at)).toBeNull()
  })
  test('AS1 holds a foreground suite in the main loop while units are ready; text exact', () => {
    const l = newLedger()
    const c = (extra: Partial<CallInfo>) => bash('npm test', { readyAtStart: ['U1', 'U2'], ...extra })
    const d = beforeCall(l, c({}), at)
    expect(d?.kind).toBe('async')
    expect(d?.deny).toBe(
      'Flowestra: units U1, U2 are ready and this suite run would hold you for its whole length. Start them first and run this with run_in_background (you are told when it ends), or give it a description starting "Blocking:" and what waits on its result.',
    )
    expect(beforeCall(l, c({ background: true }), at)).toBeNull()
    expect(beforeCall(l, c({ description: 'Blocking: the merge waits on it' }), at)).toBeNull()
    expect(beforeCall(l, c({ agent: 'a1' }), at)).toBeNull()
    expect(beforeCall(l, bash('npm test', { readyAtStart: [] }), at)).toBeNull()
  })
  test('AS1b holds Blocking: past the blocking budget; text exact', () => {
    const l = newLedger()
    const c = (used: number, extra: Partial<CallInfo> = {}) =>
      bash('npm test', { readyAtStart: ['U1'], description: 'Blocking: expect pass', task: task({ blocking: { used, limit: 1 } }), ...extra })
    expect(beforeCall(l, c(1), at)?.deny).toBe('Flowestra: task "T1" has used its 1 blocking run(s) (standard budget): run this in the background, or escalate.')
    expect(beforeCall(l, c(0), at)?.kind ?? null).not.toBe('async')
    expect(beforeCall(l, c(1, { task: null }), at)).toBeNull()
  })
  test('rules run in the order X3, X5, X1, X4, AS1, X2, before P2', () => {
    const l = newLedger()
    expect(beforeCall(l, bash('make clean', { task: task() }), at)?.kind).toBe('invalidate')
    const t = task({ expensive: { used: 5, limit: 2 } })
    expect(beforeCall(l, bash('hyperfine x', { task: t }), at)?.deny).toContain('benchmarking waits')
    expect(beforeCall(l, bash('hyperfine x', { task: task({ implemented: true, expensive: t.expensive }) }), at)?.deny).toContain('an expensive profile run states')
    expect(beforeCall(l, bash('hyperfine x', { task: t, description: 'Profile: expect fast' }), at)?.deny).toContain('has used its 2 expensive')
    expect(beforeCall(l, bash('make', { task: t, description: 'expect ok', readyAtStart: ['U1'] }), at)?.deny).toContain('has used its 2 expensive')
    expect(beforeCall(l, bash('make', { readyAtStart: ['U1'] }), at)?.kind).toBe('async')
    afterCall(l, bash('make', { start: T0, cwd: '/r', agent: 'a1' }), ok('o', 'unset'), T0 + 90 * S)
    expect(beforeCall(l, bash('make', { agent: 'a1', cwd: '/r' }), T0 + 95 * S)?.kind).toBe('rerun')
  })
})

describe('X2 and source writes', () => {
  const run = (l: ReturnType<typeof newLedger>, cmd: string, dur: number, extra: Partial<CallInfo> = {}, r: CallResult = ok('out', 'unset')) =>
    afterCall(l, bash(cmd, { start: T0, cwd: '/repo', ...extra }), r, T0 + dur)
  const edit = (l: ReturnType<typeof newLedger>, tool: string, input: unknown, r: CallResult = ok('done', 'unset')) =>
    afterCall(l, { agent: 'main', tool, input }, r, T0 + 5 * S)
  test('X2 holds a passed build rerun by another agent in the same folder with no source write; text exact', () => {
    const l = newLedger()
    run(l, 'make', 12 * S, { agent: 'a1234567890' })
    const d = beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo' }), T0 + 72 * S)
    expect(d?.kind).toBe('rerun')
    expect(d?.deny).toBe(
      'Flowestra: this command ran 1 min ago in this folder (agent a1234567, 12 s, passed) and no source file has changed since. Its result stands: use that result instead of running it again. To run it anyway, give the call a description starting "Rerun:" and the reason.',
    )
    expect(beforeCall(l, bash('make', { agent: 'a1234567890', cwd: '/repo' }), T0 + 72 * S)?.deny).toContain('(you, 12 s, passed)')
    expect(beforeCall(l, bash('make', { agent: 'a1234567890', cwd: '/repo' }), T0 + 72 * S)?.deny).toContain('use your earlier result')
    const m = newLedger()
    run(m, 'npm test', 30 * S, { agent: 'main' }, bad('boom'))
    expect(beforeCall(m, bash('npm test', { agent: 'a2', cwd: '/repo' }), T0 + 40 * S)?.deny).toContain('(the orchestrator, 30 s, failed)')
  })
  test('X2 does not hold a different or unknown folder, background, or after 4 h', () => {
    const l = newLedger()
    run(l, 'make', 12 * S, { agent: 'a1' })
    expect(beforeCall(l, bash('make', { agent: 'a2', cwd: '/other' }), T0 + 20 * S)).toBeNull()
    expect(beforeCall(l, bash('make', { agent: 'a2' }), T0 + 20 * S)).toBeNull()
    expect(beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo', background: true }), T0 + 20 * S)).toBeNull()
    expect(beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo' }), T0 + 4 * 3600 * S + 20 * S)).toBeNull()
    const u = newLedger()
    run(u, 'make', 12 * S, { agent: 'a1', cwd: undefined })
    expect(beforeCall(u, bash('make', { agent: 'a2' }), T0 + 20 * S)).toBeNull()
  })
  test('X2 allows it after a source write or with Rerun:', () => {
    const l = newLedger()
    run(l, 'make', 12 * S, { agent: 'a1' })
    expect(beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo', description: 'Rerun: tests edited' }), T0 + 20 * S)).toBeNull()
    expect(edit(l, 'Edit', { file_path: '/repo/a.ts' }).sourceWrite).toBe(true)
    expect(beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo' }), T0 + 20 * S)).toBeNull()
  })
  test('X2 holds a measured (60 s) command that is not a build or suite', () => {
    const l = newLedger()
    run(l, 'node slow.js', 70 * S, { agent: 'a1' })
    expect(beforeCall(l, bash('node slow.js', { agent: 'a2', cwd: '/repo' }), T0 + 80 * S)?.kind).toBe('rerun')
    const s = newLedger()
    run(s, 'node fast.js', 20 * S, { agent: 'a1' })
    expect(beforeCall(s, bash('node fast.js', { agent: 'a2', cwd: '/repo' }), T0 + 30 * S)).toBeNull()
  })
  test('source writes skip docs paths and failed edits', () => {
    const l = newLedger()
    for (const p of ['/r/a.md', '/r/a.MDX', '/r/a.rst', '/r/notes.txt']) expect(edit(l, 'Write', { file_path: p }).sourceWrite).toBe(false)
    expect(edit(l, 'Write', { file_path: '/r/a.ts' }, bad('no')).sourceWrite).toBe(false)
    expect(edit(l, 'Edit', {}).sourceWrite).toBe(false)
    expect(l.sourceWrites).toBe(0)
    expect(edit(l, 'NotebookEdit', { notebook_path: '/r/n.ipynb' }).sourceWrite).toBe(true)
    expect(l.sourceWrites).toBe(1)
    expect(l.writes).toBe(6) // docs (4) and the pathless edit still count for P2; failed ones do not
  })
  test('source writes skip build, suite, launch and profile Bash and read-only Bash', () => {
    const l = newLedger()
    for (const c of ['make', 'npm test', 'npm run dev', 'hyperfine x']) expect(run(l, c, S, {}, ok('x', 'unset')).sourceWrite).toBe(false)
    expect(run(l, 'ls', S, {}, ok('x', true)).sourceWrite).toBe(false)
    expect(run(l, 'touch a', S, {}, ok('', 'unset')).sourceWrite).toBe(true)
    expect(run(l, 'touch b', S, {}, { isError: false, text: 'denied', isReadOnly: undefined, denied: true }).sourceWrite).toBe(false)
    expect(l.sourceWrites).toBe(1)
  })
  test('a denied Edit, Write or NotebookEdit counts as no write', () => {
    const l = newLedger()
    const denied = { isError: false, text: 'denied', isReadOnly: undefined, denied: true }
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
      const r = afterCall(l, { agent: 'main', tool, input: { file_path: '/a/b.ts' }, start: T0 }, denied, T0 + S)
      expect(r.sourceWrite).toBe(false)
    }
    expect(l.writes).toBe(0)
    expect(l.sourceWrites).toBe(0)
    const ok = afterCall(l, { agent: 'main', tool: 'Edit', input: { file_path: '/a/b.ts' }, start: T0 }, { isError: false, text: 'x', isReadOnly: undefined }, T0 + S)
    expect(ok.sourceWrite).toBe(true)
    expect(l.writes).toBe(1)
  })
})

describe('started', () => {
  const rdy = ['U1']
  test('an allowed expensive start is expensive; a Blocking: pass is blocking; others null', () => {
    const l = newLedger()
    expect(afterCall(l, bash('npm test', { start: T0 }), ok('x', 'unset'), T0 + S).started).toBe('expensive')
    expect(afterCall(l, bash('npm test', { start: T0, background: true }), ok('x', 'unset'), T0 + S).started).toBe('expensive')
    expect(afterCall(l, bash('npm test', { start: T0, readyAtStart: rdy, description: 'Blocking: x' }), ok('x', 'unset'), T0 + 2 * S).started).toBe('blocking')
    expect(afterCall(l, bash('ls', { start: T0 }), ok('x', true), T0 + S).started).toBeNull()
    expect(afterCall(l, bash('npm test', { start: T0 }), { isError: false, text: 'd', isReadOnly: undefined, denied: true }, T0 + S).started).toBeUndefined()
    expect(afterCall(l, { agent: 'main', tool: 'Edit', input: {} }, ok('x', 'unset'), T0).started).toBeUndefined()
  })
  test('a command measured at 60 s is expensive the next time', () => {
    const l = newLedger()
    expect(afterCall(l, bash('node slow.js', { start: T0 }), ok('x', 'unset'), T0 + 70 * S).started).toBeNull()
    expect(afterCall(l, bash('node slow.js', { start: T0 + 100 * S }), ok('x', 'unset'), T0 + 101 * S).started).toBe('expensive')
  })
})

describe('0.19.1 C1 tree fingerprint', () => {
  const run = (l: ReturnType<typeof newLedger>, cmd: string, extra: Partial<CallInfo> = {}) =>
    afterCall(l, bash(cmd, { start: T0, cwd: '/repo', agent: 'a1', ...extra }), ok('out', 'unset'), T0 + 12 * S)
  const held = (l: ReturnType<typeof newLedger>, extra: Partial<CallInfo> = {}) => beforeCall(l, bash('make', { agent: 'a2', cwd: '/repo', ...extra }), T0 + 40 * S)?.kind ?? null
  test('treeFingerprint is 8 hex chars and changes with any part', () => {
    const f = treeFingerprint('h', 'd', 'u')
    expect(f).toMatch(/^[0-9a-f]{8}$/)
    expect(f).toBe(treeFingerprint('h', 'd', 'u'))
    expect(treeFingerprint('h2', 'd', 'u')).not.toBe(f)
    expect(treeFingerprint('h', 'd2', 'u')).not.toBe(f)
    expect(treeFingerprint('h', 'd', 'u2')).not.toBe(f)
    expect(treeFingerprint('hd', '', 'u')).not.toBe(treeFingerprint('h', 'd', 'u'))
  })
  test('X2 holds when sourceWrites and tree are both unchanged', () => {
    const l = newLedger()
    run(l, 'make', { tree: 'aaaaaaaa' })
    expect(held(l, { tree: 'aaaaaaaa' })).toBe('rerun')
  })
  test('X2 releases when the tree differs although sourceWrites did not move', () => {
    const l = newLedger()
    run(l, 'make', { tree: 'aaaaaaaa' })
    expect(held(l, { tree: 'bbbbbbbb' })).toBeNull()
  })
  test('X2 falls back to 0.19.0 when either tree is absent', () => {
    const a = newLedger()
    run(a, 'make')
    expect(held(a, { tree: 'bbbbbbbb' })).toBe('rerun')
    const b = newLedger()
    run(b, 'make', { tree: 'aaaaaaaa' })
    expect(held(b)).toBe('rerun')
  })
  test('X2 still releases on a source write even when the tree is equal', () => {
    const l = newLedger()
    run(l, 'make', { tree: 'aaaaaaaa' })
    afterCall(l, { agent: 'main', tool: 'Edit', input: { file_path: '/repo/a.ts' } }, ok('done', 'unset'), T0 + 20 * S)
    expect(held(l, { tree: 'aaaaaaaa' })).toBeNull()
  })
})

describe('0.19.1 C2 verifiedRun', () => {
  const ran = (l: ReturnType<typeof newLedger>, cmd: string, r: CallResult = ok('out', 'unset')) => afterCall(l, bash(cmd, { start: T0 }), r, T0 + 5 * S)
  test('true for a passed run by that agent, with trimmed matching', () => {
    const l = newLedger()
    ran(l, 'npm test')
    expect(verifiedRun(l, 'main', 'npm test')).toBe(true)
    expect(verifiedRun(l, 'main', '  npm test  ')).toBe(true)
    expect(verifiedRun(l, 'a1', 'npm test')).toBe(false)
    expect(verifiedRun(l, 'main', 'npm tests')).toBe(false)
    expect(verifiedRun(l, 'main', '   ')).toBe(false)
  })
  test('false after a source write', () => {
    const l = newLedger()
    ran(l, 'npm test')
    afterCall(l, { agent: 'main', tool: 'Write', input: { file_path: '/repo/a.ts' } }, ok('done', 'unset'), T0 + 6 * S)
    expect(verifiedRun(l, 'main', 'npm test')).toBe(false)
    ran(l, 'npm test')
    expect(verifiedRun(l, 'main', 'npm test')).toBe(true)
  })
  test('a docs write does not break it; a failed run is never verified', () => {
    const l = newLedger()
    ran(l, 'npm test')
    afterCall(l, { agent: 'main', tool: 'Write', input: { file_path: '/repo/a.md' } }, ok('done', 'unset'), T0 + 6 * S)
    expect(verifiedRun(l, 'main', 'npm test')).toBe(true)
    const f = newLedger()
    ran(f, 'npm test', bad('boom'))
    expect(verifiedRun(f, 'main', 'npm test')).toBe(false)
  })
})

describe('0.19.1 C3 saveLedger and loadLedger', () => {
  test('round-trips through JSON, keeping counters and LRU order', () => {
    const l = newLedger()
    afterCall(l, bash('npm test', { start: T0 }), ok('out', 'unset'), T0 + 5 * S)
    afterCall(l, mcp('mcp__srv__a'), bad('Method not found'), T0 + 6 * S)
    const back = loadLedger(JSON.parse(JSON.stringify(saveLedger(l))))
    expect([...back.entries.keys()]).toEqual([...l.entries.keys()])
    expect(back.entries.size).toBe(l.entries.size)
    expect({ ...back, entries: 0 }).toEqual({ ...l, entries: 0 })
    expect(verifiedRun(back, 'main', 'npm test')).toBe(true)
  })
  test('a malformed value gives a fresh ledger', () => {
    const fresh = newLedger()
    const good = saveLedger(newLedger())
    for (const v of [undefined, null, 5, 'x', [], {}, { ...good, entries: 'no' }, { ...good, writes: 'a' }, { ...good, seq: NaN }, { ...good, auditCapped: 1 }, { ...good, entries: [['k']] }, { ...good, entries: [[1, 2]] }]) {
      expect(loadLedger(v)).toEqual(fresh)
    }
  })
  test('loading keeps the LRU cap, dropping the oldest', () => {
    const entries: [string, unknown][] = Array.from({ length: LEDGER_CAP + 20 }, (_, i) => [`k${i}`, i])
    const back = loadLedger({ ...saveLedger(newLedger()), entries })
    expect(back.entries.size).toBe(LEDGER_CAP)
    expect(back.entries.has('k0')).toBe(false)
    expect(back.entries.has(`k${LEDGER_CAP + 19}`)).toBe(true)
  })
})

describe('0.19.1 C4 repository patterns', () => {
  test('parsePatterns reads valid classes case-insensitively', () => {
    const p = parsePatterns(JSON.stringify({ build: ['^just build'], suite: ['^just test'] }))
    expect(p.build?.[0]?.test('JUST BUILD all')).toBe(true)
    expect(p.suite?.length).toBe(1)
  })
  test('ignores bad JSON, non-objects, unknown keys and non-strings', () => {
    expect(parsePatterns('{nope')).toEqual({})
    expect(parsePatterns('[]')).toEqual({})
    expect(parsePatterns('null')).toEqual({})
    expect(parsePatterns(JSON.stringify({ deploy: ['x'], build: 'x' }))).toEqual({})
    expect(parsePatterns(JSON.stringify({ build: [1, null, {}, 'ok'] })).build?.length).toBe(1)
  })
  test('ignores sources over 200 characters and regexes that do not compile', () => {
    const p = parsePatterns(JSON.stringify({ build: ['a'.repeat(201), 'a'.repeat(200), '(unclosed', '['] }))
    expect(p.build?.length).toBe(1)
  })
  test('keeps at most 50 patterns in all', () => {
    const many = (n: string) => Array.from({ length: 40 }, (_, i) => `${n}${i}`)
    const p = parsePatterns(JSON.stringify({ build: many('b'), suite: many('s') }))
    expect((p.build?.length ?? 0) + (p.suite?.length ?? 0)).toBe(50)
    expect(p.build?.length).toBe(40)
    expect(p.suite?.length).toBe(10)
  })
  test('commandClass: built-ins win over extras; extras apply in class order; none leaves null', () => {
    const extra = parsePatterns(JSON.stringify({ suite: ['^just'], build: ['^just'], inventory: ['^tally'], launch: ['^make'] }))
    expect(commandClass('just go')).toBeNull()
    expect(commandClass('just go', extra)).toBe('build')
    expect(commandClass('tally all', extra)).toBe('inventory')
    expect(commandClass('make', extra)).toBe('build')
    expect(commandClass('echo hi', extra)).toBeNull()
  })
  test('CallInfo.extra reaches the rules and the X2 record', () => {
    const extra = parsePatterns(JSON.stringify({ build: ['^just build'], invalidate: ['^just wipe'] }))
    expect(beforeCall(newLedger(), bash('just wipe', { extra }), T0)?.kind).toBe('invalidate')
    expect(beforeCall(newLedger(), bash('just wipe'), T0)).toBeNull()
    const l = newLedger()
    const call = (agent: string) => bash('just build', { agent, cwd: '/repo', extra, start: T0 })
    expect(afterCall(l, call('a1'), ok('out', 'unset'), T0 + 5 * S).started).toBe('expensive')
    expect(afterCall(l, call('a1'), ok('out', 'unset'), T0 + 6 * S).sourceWrite).toBe(false)
    expect(beforeCall(l, call('a2'), T0 + 10 * S)?.kind).toBe('rerun')
    const plain = newLedger()
    afterCall(plain, bash('just build', { agent: 'a1', cwd: '/repo', start: T0 }), ok('out', 'unset'), T0 + 5 * S)
    expect(beforeCall(plain, bash('just build', { agent: 'a2', cwd: '/repo' }), T0 + 10 * S)).toBeNull()
  })
})

describe('0.20.0 G1-G4 command guard', () => {
  const nulls = [
    "python3 - <<'EOF'\nprint(box(bench))\nos.system('make clean')\nrun('uvicorn app')\n# cargo test\nEOF",
    'git show HEAD -- scripts/bench.ps1',
    'cp a/bench.jpg b/',
    'git commit -m "Run cargo build and npm test"',
    'grep -rn "uvicorn\\|StreamHandler" api/app',
    "cat > run.sh <<'EOF'\nmake clean\nEOF",
    'aws --profile prod s3 ls',
    'python3 -c "print(\'make clean\')"',
    'pytest "tests/a.py"',
    'docker compose up -d',
    'echo "make clean" # cargo build',
    "cat <<<'make clean'",
    'make test > log.txt 2>&1',
  ]
  for (const cmd of nulls) test(`${JSON.stringify(cmd)} is no class`, () => expect(commandClass(cmd)).toBeNull())
  const hits: [string, ReturnType<typeof commandClass>][] = [
    ['cd x && make clean', 'invalidate'],
    ['FOO=1 timeout 60 cargo build', 'build'],
    ["ssh host 'cargo build --release'", 'build'],
    ['ssh -p 22 host cargo build', 'build'],
    ['bash -lc "npm test"', 'suite'],
    ["bash <<'EOF'\necho hi\ncargo build\nEOF", 'build'],
    ['python3 -m pytest', 'suite'],
    ['cargo bench', 'profile'],
    ['python3 scripts/bench.py', 'profile'],
    ['rm -rf "build"', 'invalidate'],
    ['git clean -fdx', 'invalidate'],
    ['docker compose up', 'launch'],
    ['x=$(make clean)', 'invalidate'],
    ['git status && npm test 2>&1 | tail -5', 'suite'],
    ['sudo -u me nice -n 5 make', 'build'],
    ['if true; then make clean; fi', 'invalidate'],
    ['(cd x; make)', 'build'],
    ['{ npm test; }', 'suite'],
    ['eval "cargo build"', 'build'],
    ['echo "$(make clean)"', 'invalidate'],
    ['npx jest', 'suite'],
    ['uv run pytest', 'suite'],
    ['docker compose exec api pytest', 'suite'],
    ['node --profile x.js', 'profile'],
    ['npm run bench', 'profile'],
    ['./bench.sh', 'profile'],
    ['rm -rf ~/Library/shader_cache', 'invalidate'],
    ['ls && docker compose up -d && docker compose up', 'launch'],
    ['docker run --rm --network none -v $PWD:/w img python -c "print(1)"', null],
    ['docker run --rm -v $PWD:/w -w /w img python -m pytest -q', 'suite'],
    ['docker run --rm -v $PWD:/w -w /w img python -m pytest -q tests/test_a.py', null],
    ['docker run --rm -v $PWD:/w img sh -c "npm ci && npm run build"', 'build'],
    ['docker run --rm img', 'launch'],
    ['docker run -d img', null],
    ['docker run -d img make', null],
    ["docker run --rm --entrypoint '' img python -", null],
    ['docker run --rm --entrypoint=cargo img build', 'build'],
    ['docker compose -f a.yml run --rm api pytest', 'suite'],
    ['docker compose up', 'launch'],
    ['python3 -m pytest --version', null],
    ['docker exec box ls', null],
  ]
  for (const [cmd, cls] of hits) test(`${JSON.stringify(cmd)} is ${cls}`, () => expect(commandClass(cmd)).toBe(cls))
  test('runnableSegments: heads first, quoted text with whitespace neutral, never throws', () => {
    expect(runnableSegments('A=1 sudo time make -j4 && echo "a b" | wc -l')).toEqual(['make -j4', 'echo _quoted_', 'wc -l'])
    expect(runnableSegments('ls 2>&1; foo &> out & bar')).toEqual(['ls', 'foo', 'bar'])
    for (const bad of ['echo "unterminated', "cat <<'EOF'\nno end", 'x=$(make', 'echo `make', "bash -c 'a", '', '\\', '<<', '$(((((']) {
      expect(() => runnableSegments(bad)).not.toThrow()
      expect(() => commandClass(bad)).not.toThrow()
    }
    expect(commandClass("cat <<'EOF'\nmake clean")).toBeNull()
  })
  test('linear-ish on long input', () => {
    const big = 'echo "a b" && '.repeat(20000) + 'make clean'
    const t = Date.now()
    expect(commandClass(big)).toBe('invalidate')
    expect(Date.now() - t).toBeLessThan(2000)
  })
  test('repository patterns apply to non-inert segments only', () => {
    const extra = parsePatterns(JSON.stringify({ build: ['^just go'], suite: ['tally'] }))
    expect(commandClass('cd x && just go', extra)).toBe('build')
    expect(commandClass('echo tally', extra)).toBeNull()
    expect(commandClass('python3 tally.py', extra)).toBe('suite')
  })
  test('beforeCall classifies the raw command (newlines intact)', () => {
    const l = newLedger()
    expect(beforeCall(l, bash("cat > a.sh <<'EOF'\nmake clean\nEOF"), T0)).toBeNull()
    expect(beforeCall(l, bash('cd x\nmake clean'), T0)?.kind).toBe('invalidate')
  })
})

describe('0.20.0 G6 polling skips Read, denied and empty results', () => {
  test('none of them records or refuses', () => {
    const l = newLedger()
    const read: CallInfo = { agent: 'main', tool: 'Read', input: { file_path: '/a' } }
    for (let i = 1; i <= 3; i++) afterCall(l, read, ok('same'), T0 + i * S)
    expect(beforeCall(l, read, T0 + 4 * S)).toBeNull()
    const peek = mcp('mcp__s__peek', { a: 1 })
    afterCall(l, peek, ok(''), T0 + S)
    afterCall(l, peek, ok('  '), T0 + 2 * S)
    expect(beforeCall(l, peek, T0 + 3 * S)).toBeNull()
    const d = newLedger()
    afterCall(d, peek, { ...ok('same'), denied: true }, T0 + S)
    afterCall(d, peek, { ...ok('same'), denied: true }, T0 + 2 * S)
    expect(beforeCall(d, peek, T0 + 3 * S)).toBeNull()
  })
})
