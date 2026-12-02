// Tool-call guard, MCP failure classifier and report detectors (0.18.0, decisions.md
// "Execution discipline", section 3.7, as amended by A1 and A2).
// Pure: no `$`, no imports from state.ts or board.ts. The caller keeps one CallLedger in module
// memory and passes plain inputs, including `now` (epoch ms). Audit lines are returned unmasked:
// the caller's appendAudit masks the whole line.

export type McpCategory =
  | 'unsupported-tool'
  | 'transport'
  | 'timeout'
  | 'permission'
  | 'missing-param'
  | 'invalid-args'
  | 'conflict'
  | 'lifecycle'
  | 'tool-error'

/** The root unit's budget state for B1 (plain copy of unitBudgetState's answer). */
export type BudgetView = { over: 'minutes' | 'tokens' | null; unitId: string; limit: number }

export type CallInfo = {
  agent: string // 'main' or the agentId
  tool: string
  input: unknown
  start?: number // epoch ms the call started (afterCall; P2 and P3 need it)
  description?: string // Bash description; falls back to input.description
  background?: boolean // Bash run_in_background; falls back to input.run_in_background
  readyAtStart?: string[] // main loop only: readyUnits when the call started (P3)
  budget?: BudgetView | null // subagent only: the root unit's budget state (B1)
}

export type CallResult = {
  isError: boolean
  text: string
  isReadOnly: boolean | undefined
  denied?: boolean // a deny from beneath: classified as permission
  attempts?: number // M2 retries already made for this call (0 or absent on the first run)
  readyAtEnd?: string[] // main loop only: readyUnits when the call ended (P3)
}

export type DenyKind = 'budget' | 'poll' | 'rerun' | 'mcp'

export type CallLedger = {
  entries: Map<string, unknown> // every keyed record, LRU-capped at LEDGER_CAP in all
  writes: number // session-wide write counter (P2)
  seq: number // ordering clock for "since" tests
  auditCount: number // mcp and discipline lines written
  auditCapped: boolean // the one cap line has been issued
}

export const LEDGER_CAP = 500
export const AUDIT_CAP = 200
const EXCERPT_CHARS = 160
const POLL_WINDOW_MS = 120_000
const RERUN_MIN_MS = 60_000
const RERUN_WINDOW_MS = 60 * 60_000
const HOLD_MS = 120_000
const M3_HOLD_MS = 10 * 60_000
const TIMEOUT_WINDOW_MS = 10 * 60_000
const LONG_REPORT = 3000

export const newLedger = (): CallLedger => ({ entries: new Map(), writes: 0, seq: 0, auditCount: 0, auditCapped: false })

// ---------------------------------------------------------------- helpers

// Sorted-key JSON (undefined and functions dropped like JSON does).
const canonical = (v: unknown): string => {
  if (v === undefined) return 'null'
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  const o = v as Record<string, unknown>
  const parts: string[] = []
  for (const k of Object.keys(o).sort()) {
    if (o[k] === undefined || typeof o[k] === 'function') continue
    parts.push(`${JSON.stringify(k)}:${canonical(o[k])}`)
  }
  return `{${parts.join(',')}}`
}

// value: any JSON-like value. Returns FNV-1a 32-bit over its sorted-key JSON, 8 hex chars.
export const stableHash = (value: unknown): string => {
  const s = canonical(value)
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// A status code like 401 is not one when it counts something ("is 401 characters after trimming").
const code = (n: string): string => `\\b${n}\\b(?!\\s*(?:characters?|chars?|bytes?|words?|lines?|items?|entries|units?|ms|seconds?|minutes?)\\b)`

// In this order: the first match wins; tool-error is the fall-through.
const PATTERNS: readonly (readonly [McpCategory, RegExp])[] = [
  ['unsupported-tool', /no such tool available|unknown tool|tool not found|method not found|-32601/i],
  [
    'transport',
    new RegExp(
      `has disconnected|not connected|disconnected|econnrefused|econnreset|epipe|socket hang up|fetch failed|network error|bad gateway|service unavailable|${code('50[234]')}`,
      'i',
    ),
  ],
  ['timeout', /timed? ?out|timeout|etimedout|deadline exceeded|-32001/i],
  [
    'permission',
    new RegExp(
      `permission|not permitted|not allowed|denied|unauthori[sz]ed|forbidden|${code('40[13]')}|not approved|approved for upload|doesn't want to take this action|requires approval`,
      'i',
    ),
  ],
  ['missing-param', /(missing|required)[^.]{0,40}(param|argument|field|property)|is required|required property|must have required/i],
  [
    'invalid-args',
    /inputvalidationerror|invalid (argument|param|input|value|type)|invalid_type|-32602|must be (a|an|one of)|expected .{1,40}, (got|received)|unknown (field|argument|property)|additional propert/i,
  ],
  [
    'conflict',
    new RegExp(`busy|locked|in use|already (running|in progress)|conflict|${code('409')}|${code('429')}|rate limit|too many requests|try again later`, 'i'),
  ],
  [
    'lifecycle',
    /not available in \w+ mode|target is closed|not running|not started|already (started|stopped|closed|finished)|invalid state|wrong state|no active|has ended|is closed|not open/i,
  ],
]

// text: the failed result's model-facing text. Returns the first matching category (M1).
export const classifyMcp = (text: string): McpCategory => {
  for (const [cat, re] of PATTERNS) if (re.test(text)) return cat
  return 'tool-error'
}

// category, text: the classified failure. Returns the repeat key: category + ":" + normalized text.
export const errorKey = (category: McpCategory, text: string): string =>
  `${category}:${text
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, '*')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()}`.slice(0, 120)

// a, b: texts. Returns the share (0..1) of a's 8-word shingles found in b; 0 when a has under 40 words.
export const overlap = (a: string, b: string): number => {
  const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const wa = words(a)
  if (wa.length < 40) return 0
  const wb = words(b)
  const bs = new Set<string>()
  for (let i = 0; i + 8 <= wb.length; i++) bs.add(wb.slice(i, i + 8).join(' '))
  let hit = 0
  const total = wa.length - 7
  for (let i = 0; i < total; i++) if (bs.has(wa.slice(i, i + 8).join(' '))) hit++
  return hit / total
}

const span = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
}
const excerpt = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_CHARS)
const iso = (now: number): string => new Date(now).toISOString()
const isMcp = (tool: string): boolean => tool.startsWith('mcp__') && !tool.startsWith('mcp__flowestra__')
const serverOf = (tool: string): string => tool.split('__')[1] ?? tool

// LRU store over ledger.entries: a read or write makes the key the newest.
const get = <T>(l: CallLedger, key: string): T | undefined => {
  const v = l.entries.get(key)
  if (v === undefined) return undefined
  l.entries.delete(key)
  l.entries.set(key, v)
  return v as T
}
const put = (l: CallLedger, key: string, v: unknown): void => {
  l.entries.delete(key)
  l.entries.set(key, v)
  while (l.entries.size > LEDGER_CAP) l.entries.delete(l.entries.keys().next().value as string)
}

// Shared cap for mcp and discipline lines: the line, then once the cap line, then null.
const takeAudit = (l: CallLedger, at: number, line: string): string | null => {
  if (l.auditCount < AUDIT_CAP) {
    l.auditCount++
    return line
  }
  if (!l.auditCapped) {
    l.auditCapped = true
    return `${iso(at)} | discipline | - | audit cap | further lines counted only`
  }
  return null
}

const command = (call: CallInfo): string => {
  const c = (call.input as { command?: unknown } | null | undefined)?.command
  return typeof c === 'string' ? c.trim().replace(/\s+/g, ' ') : ''
}
const descriptionOf = (call: CallInfo): string => {
  const d = call.description ?? (call.input as { description?: unknown } | null | undefined)?.description
  return typeof d === 'string' ? d : ''
}
const isBackground = (call: CallInfo): boolean =>
  call.background ?? (call.input as { run_in_background?: unknown } | null | undefined)?.run_in_background === true

// ---------------------------------------------------------------- records

type Recent = { textHash: string; end: number; ro: boolean }
type Run = { end: number; dur: number; failed: boolean; writes: number }
type Failure = { n: number; key: string; category: McpCategory; argsHash: string; seq: number; end: number; text: string; holdUntil: number }
type Timeout = { end: number; seq: number; text: string }

const argsKey = (call: CallInfo): string => `${call.agent}|${call.tool}|${stableHash(call.input)}`

const FIX: Partial<Record<McpCategory, string>> = {
  'invalid-args': 'Correct the arguments first.',
  'missing-param': 'Correct the arguments first.',
}
const GUIDANCE: Partial<Record<McpCategory, string>> = {
  'invalid-args': 'Correct the arguments; an unchanged retry is refused.',
  'missing-param': 'Correct the arguments; an unchanged retry is refused.',
  'unsupported-tool': 'It is not available now; continue without it or ask the user.',
  permission: 'It needs a permission change: ask the user.',
  transport: 'The connection failed; retry once later, then report it.',
  timeout: 'If it changes anything, check whether it took effect before calling it again.',
  conflict: 'The resource is busy: do independent work first, then retry once.',
  lifecycle: 'The target is in the wrong state for this call: change its state first.',
}
const RETRY_PLAN: Partial<Record<McpCategory, number[]>> = { transport: [500, 2000], timeout: [1000], conflict: [2000] }

const mcpAudit = (l: CallLedger, now: number, call: CallInfo, cat: McpCategory, outcome: string, attempts: number, text: string): string | null =>
  takeAudit(l, now, `${iso(now)} | mcp | ${call.agent} | ${call.tool} | ${cat} | ${outcome} | attempts ${attempts} | ${excerpt(text)}`)

// ---------------------------------------------------------------- before

export type BeforeResult = { deny: string; kind: DenyKind; audit: string | null }

// ledger: the session's CallLedger; call: agent, tool, input, description, background, budget; now: epoch ms.
// Returns a deny (B1, M3, M4, M5, P2, P1 in that order) with its counter kind and audit line, or null.
export const beforeCall = (ledger: CallLedger, call: CallInfo, now: number): BeforeResult | null => {
  const b = call.budget
  const exempt = call.tool === 'SubagentHandback' || call.tool === 'SendMessage' || call.tool.startsWith('mcp__flowestra__')
  if (call.agent !== 'main' && b && b.over && !exempt) {
    return {
      kind: 'budget',
      audit: null,
      deny: `Flowestra: unit "${b.unitId}" is past its ${b.limit}-${b.over === 'minutes' ? 'minute' : 'token'} budget. Stop now and return your report with STATUS: PARTIAL: what you established and what is unresolved.`,
    }
  }
  const mcp = isMcp(call.tool)
  if (mcp) {
    const server = serverOf(call.tool)
    const serverOk = get<{ seq: number }>(ledger, `s|${server}`)?.seq ?? -1
    const f = get<Failure>(ledger, `f|${call.agent}|${call.tool}`)
    if (f && (f.category === 'invalid-args' || f.category === 'missing-param') && f.argsHash === stableHash(call.input) && now - f.end < M3_HOLD_MS && serverOk < f.seq) {
      const deny = `Flowestra: ${call.tool} failed ${span(now - f.end)} ago with these exact arguments (${f.category}); unchanged, it will fail again. ${FIX[f.category]}`
      return { deny, kind: 'mcp', audit: mcpAudit(ledger, now, call, f.category, 'denied', 0, f.text) }
    }
    if (f && f.n >= 3 && f.holdUntil > now && serverOk < f.seq) {
      const deny = `Flowestra: ${call.tool} failed ${f.n} times in a row with the same error (${f.category}: "${excerpt(f.text)}"). Change what it depends on first (another ${server} tool that sets the state it needs) or report the blocker; it is held for ${Math.ceil((f.holdUntil - now) / 1000)} s or until a ${server} call succeeds.`
      return { deny, kind: 'mcp', audit: mcpAudit(ledger, now, call, f.category, 'denied', 0, f.text) }
    }
    const tk = `t|${argsKey(call)}`
    const t = get<Timeout>(ledger, tk)
    if (t) {
      if (now - t.end < TIMEOUT_WINDOW_MS && serverOk < t.seq) {
        ledger.entries.delete(tk) // denied once
        const deny = `Flowestra: the identical call to ${call.tool} timed out ${span(now - t.end)} ago and may have taken effect. Check its state with a read from ${server} first; after any successful ${server} call it may run again.`
        return { deny, kind: 'mcp', audit: mcpAudit(ledger, now, call, 'timeout', 'denied', 0, t.text) }
      }
      ledger.entries.delete(tk)
    }
  }
  if (call.tool === 'Bash' && !isBackground(call)) {
    const cmd = command(call)
    const run = cmd ? get<Run>(ledger, `r|${call.agent}|${cmd}`) : undefined
    if (run && run.dur >= RERUN_MIN_MS && now - run.end < RERUN_WINDOW_MS && ledger.writes === run.writes && !/^\s*rerun:/i.test(descriptionOf(call))) {
      return {
        kind: 'rerun',
        audit: null,
        deny: `Flowestra: this exact command ran ${span(now - run.end)} ago (${span(run.dur)}, ${run.failed ? 'failed' : 'passed'}) and no file has changed through Edit, Write or a writing shell command since. Its result stands. To run it anyway, give the call a description starting "Rerun:" and the reason.`,
      }
    }
  }
  if (!call.tool.startsWith('mcp__flowestra__')) {
    const r = get<Recent[]>(ledger, `c|${argsKey(call)}`)
    if (r && r.length >= 2) {
      const a = r[r.length - 2]
      const c = r[r.length - 1]
      const left = c ? POLL_WINDOW_MS - (now - c.end) : 0
      if (a && c && a.textHash === c.textHash && a.ro && c.ro && left > 0) {
        return {
          kind: 'poll',
          audit: null,
          deny: `Flowestra: this call returned the same result the last two times: it is polling. Do independent work or wait for the completion notice, and call it again after ${Math.ceil(left / 1000)} s.`,
        }
      }
    }
  }
  return null
}

// ---------------------------------------------------------------- after

export type AfterResult = {
  context: string | null // a line the model reads after the result (M6, P3)
  audit: string | null // one audit line (mcp failure or recovery), under the shared cap
  retry: number[] | null // M2: the remaining delays in ms; rerun after the first, then call afterCall again with attempts + 1
}

// ledger; call (with start, readyAtStart); result (isError, text, isReadOnly, denied, attempts, readyAtEnd); now = end time.
// Returns the context, audit line and M2 retry plan; with a retry pending nothing is recorded yet.
export const afterCall = (ledger: CallLedger, call: CallInfo, result: CallResult, now: number): AfterResult => {
  const out: AfterResult = { context: null, audit: null, retry: null }
  const mcp = isMcp(call.tool)
  const failed = result.isError || result.denied === true
  const attempts = result.attempts ?? 0
  const category: McpCategory | null = mcp && failed ? (result.denied ? 'permission' : classifyMcp(result.text)) : null

  if (category && result.isReadOnly === true && !result.denied) {
    const plan = (RETRY_PLAN[category] ?? []).slice(attempts)
    if (plan.length) {
      put(ledger, `y|${argsKey(call)}`, category) // remembered for the recovered line
      return { ...out, retry: plan }
    }
  }

  ledger.seq++
  const seq = ledger.seq

  // writes (P2): the counter moves before the run's own record is snapshotted (amendment A2)
  if (call.tool === 'Edit' || call.tool === 'Write' || call.tool === 'NotebookEdit') {
    if (!result.isError) ledger.writes++
  } else if (call.tool === 'Bash' && !result.isReadOnly && !result.denied) ledger.writes++
  if (call.tool === 'Bash' && !isBackground(call) && !result.denied) {
    const cmd = command(call)
    if (cmd) put(ledger, `r|${call.agent}|${cmd}`, { end: now, dur: Math.max(0, now - (call.start ?? now)), failed: result.isError, writes: ledger.writes } satisfies Run)
  }

  // polling history (P1)
  if (!call.tool.startsWith('mcp__flowestra__')) {
    const k = `c|${argsKey(call)}`
    const prev = get<Recent[]>(ledger, k) ?? []
    put(ledger, k, [...prev, { textHash: stableHash(result.text), end: now, ro: result.isReadOnly === true }].slice(-2))
  }

  // long wait with ready units (P3)
  if (call.agent === 'main' && call.start !== undefined && now - call.start >= RERUN_MIN_MS && call.readyAtStart?.length) {
    const end = new Set(result.readyAtEnd ?? [])
    const ids = call.readyAtStart.filter((id) => end.has(id)).sort()
    const key = `p|${ids.join(',')}`
    if (ids.length && get(ledger, key) === undefined) {
      put(ledger, key, true)
      out.context = `Flowestra: units ${ids.join(', ')} were ready to start during this ${span(now - call.start)} run. Start independent units before a long run, and run long checks in the background.`
    }
  }

  if (!mcp) return out
  const server = serverOf(call.tool)
  const fk = `f|${call.agent}|${call.tool}`
  if (!category) {
    ledger.entries.delete(fk)
    put(ledger, `s|${server}`, { seq })
    const was = get<McpCategory>(ledger, `y|${argsKey(call)}`)
    ledger.entries.delete(`y|${argsKey(call)}`)
    if (attempts > 0 && was) out.audit = mcpAudit(ledger, now, call, was, 'recovered', attempts + 1, 'recovered after retry')
    return out
  }
  ledger.entries.delete(`y|${argsKey(call)}`)
  const key = errorKey(category, result.text)
  const prev = get<Failure>(ledger, fk)
  const serverOk = get<{ seq: number }>(ledger, `s|${server}`)?.seq ?? -1
  const n = prev && prev.key === key && serverOk < prev.seq ? prev.n + 1 : 1
  put(ledger, fk, {
    n,
    key,
    category,
    argsHash: stableHash(call.input),
    seq,
    end: now,
    text: result.text,
    holdUntil: n >= 3 ? now + HOLD_MS : 0,
  } satisfies Failure)
  if (category === 'timeout' && result.isReadOnly !== true) put(ledger, `t|${argsKey(call)}`, { end: now, seq, text: result.text } satisfies Timeout)
  out.audit = mcpAudit(ledger, now, call, category, 'failed', attempts + 1, result.text)
  const seen = `e|${call.agent}|${key}`
  if (get(ledger, seen) === undefined) {
    put(ledger, seen, true)
    const g = GUIDANCE[category]
    if (g) out.context = `${out.context ? `${out.context}\n` : ''}Flowestra: ${call.tool} failed (${category}). ${g}`
  }
  return out
}

// ---------------------------------------------------------------- reports (C1-C3)

export type ReportCheck = {
  audit: string[] // discipline audit lines, under the shared cap
  long: boolean // C1
  restates: boolean // C2
  repeated: boolean // C3: the caller adds C3_CONTEXT to the lead's next tool result
}

export const C3_CONTEXT = 'Flowestra: your last message repeated most of the one before it; report only what changed.'

// agent ('main' or agentId); answer; brief (a worker's brief); previousMain (the main loop's previous answer); concise: the setting is concise; now.
// Returns the counter flags and audit lines for a finished turn. C1/C2 for workers, C3 for the main loop in concise mode.
export const checkReport = (
  ledger: CallLedger,
  r: { agent: string; answer: string; brief?: string; previousMain?: string; concise?: boolean },
  now: number,
): ReportCheck => {
  const res: ReportCheck = { audit: [], long: false, restates: false, repeated: false }
  const add = (line: string): void => {
    const l = takeAudit(ledger, now, line)
    if (l) res.audit.push(l)
  }
  if (r.agent !== 'main') {
    if (r.answer.length > LONG_REPORT) {
      res.long = true
      add(`${iso(now)} | discipline | ${r.agent} | long report | ${r.answer.length} characters`)
    }
    const o = r.brief ? overlap(r.answer, r.brief) : 0
    if (o >= 0.5) {
      res.restates = true
      add(`${iso(now)} | discipline | ${r.agent} | report restates brief | ${Math.round(o * 100)}%`)
    }
  } else if (r.concise && r.previousMain && overlap(r.answer, r.previousMain) >= 0.6) {
    res.repeated = true
  }
  return res
}
