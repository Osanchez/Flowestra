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

// Local alias: the shared DeliveryMode lives in types/index.d.ts (added by another unit); only the shape matters here.
type DeliveryMode = 'experimental' | 'standard' | 'production'

export type CmdClass = 'invalidate' | 'build' | 'suite' | 'launch' | 'profile' | 'inventory'

/** The delivery task a call belongs to (0.19.0); absent or null: no delivery task. */
export type CallTask = {
  id: string
  mode: DeliveryMode
  implemented: boolean
  expensive: { used: number; limit: number }
  blocking: { used: number; limit: number }
}

export type CallInfo = {
  agent: string // 'main' or the agentId
  tool: string
  input: unknown
  start?: number // epoch ms the call started (afterCall; P2 and P3 need it)
  description?: string // Bash description; falls back to input.description
  background?: boolean // Bash run_in_background; falls back to input.run_in_background
  readyAtStart?: string[] // main loop only: readyUnits when the call started (P3)
  budget?: BudgetView | null // subagent only: the root unit's budget state (B1)
  cwd?: string // spawn cwd of the agent; the session cwd for main (X2)
  task?: CallTask | null // the delivery task; absent or null skips X1, X4, X5, AS1b
  tree?: string // git tree fingerprint (treeFingerprint); beforeCall: before the run, afterCall: after it
  extra?: ExtraPatterns // the repository's own command patterns (parsePatterns)
}

export type CallResult = {
  isError: boolean
  text: string
  isReadOnly: boolean | undefined
  denied?: boolean // a deny from beneath: classified as permission
  attempts?: number // M2 retries already made for this call (0 or absent on the first run)
  readyAtEnd?: string[] // main loop only: readyUnits when the call ended (P3)
}

export type DenyKind = 'budget' | 'poll' | 'rerun' | 'mcp' | 'expensive' | 'invalidate' | 'async'

export type CallLedger = {
  entries: Map<string, unknown> // every keyed record, LRU-capped at LEDGER_CAP in all
  writes: number // session-wide write counter (P2)
  sourceWrites: number // source-write counter (X2): writes that are not docs or build/suite/launch/profile Bash
  seq: number // ordering clock for "since" tests
  auditCount: number // mcp and discipline lines written
  auditCapped: boolean // the one cap line has been issued
}

/** Persisted form of a CallLedger (entries in LRU order). Declared here; types/index.d.ts may also export it. */
export type SavedLedger = { entries: [string, unknown][]; writes: number; sourceWrites: number; seq: number; auditCount: number; auditCapped: boolean }

export const LEDGER_CAP = 500
export const AUDIT_CAP = 200
const EXCERPT_CHARS = 160
const POLL_WINDOW_MS = 120_000
export const RERUN_MIN_MS = 60_000
const RERUN_WINDOW_MS = 60 * 60_000
const HOLD_MS = 120_000
const M3_HOLD_MS = 10 * 60_000
const TIMEOUT_WINDOW_MS = 10 * 60_000
const X2_WINDOW_MS = 4 * 60 * 60_000
const LONG_REPORT = 3000

export const newLedger = (): CallLedger => ({ entries: new Map(), writes: 0, sourceWrites: 0, seq: 0, auditCount: 0, auditCapped: false })

// ---------------------------------------------------------------- C1 tree fingerprint, C3 save/load

// head, diff, untracked: the stdout of git rev-parse HEAD, git diff HEAD and git ls-files -o --exclude-standard.
export const treeFingerprint = (head: string, diff: string, untracked: string): string => stableHash(`${head}\0${diff}\0${untracked}`)

// l: a ledger. Returns its plain, JSON-safe copy with entries in LRU order.
export const saveLedger = (l: CallLedger): SavedLedger => ({
  entries: [...l.entries.entries()],
  writes: l.writes,
  sourceWrites: l.sourceWrites,
  seq: l.seq,
  auditCount: l.auditCount,
  auditCapped: l.auditCapped,
})

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// v: anything read back from session state. Returns the ledger it describes, or a fresh one when malformed.
export const loadLedger = (v: unknown): CallLedger => {
  if (!v || typeof v !== 'object') return newLedger()
  const o = v as Record<string, unknown>
  if (!Array.isArray(o.entries) || !count(o.writes) || !count(o.sourceWrites) || !count(o.seq) || !count(o.auditCount) || typeof o.auditCapped !== 'boolean') return newLedger()
  const entries = new Map<string, unknown>()
  for (const e of o.entries) {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string') return newLedger()
    entries.set(e[0], e[1])
  }
  while (entries.size > LEDGER_CAP) entries.delete(entries.keys().next().value as string)
  return { entries, writes: o.writes, sourceWrites: o.sourceWrites, seq: o.seq, auditCount: o.auditCount, auditCapped: o.auditCapped }
}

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
// The raw command for classification (G1 needs newlines and quoting intact).
const rawCommand = (call: CallInfo): string => {
  const c = (call.input as { command?: unknown } | null | undefined)?.command
  return typeof c === 'string' ? c : ''
}
const descriptionOf = (call: CallInfo): string => {
  const d = call.description ?? (call.input as { description?: unknown } | null | undefined)?.description
  return typeof d === 'string' ? d : ''
}
const isBackground = (call: CallInfo): boolean =>
  call.background ?? (call.input as { run_in_background?: unknown } | null | undefined)?.run_in_background === true

// ---------------------------------------------------------------- X0 classifier

// G1: the command line is split into the simple commands it runs (runnableSegments); each segment starts with its
// real head (env assignments, keywords and wrappers stripped). Classes then look only at the head and its arguments.

type Tok = { v: string; q: boolean; ws: boolean } // value; had quoted parts; quoted text held whitespace
const MAX_DEPTH = 4
const PLACEHOLDER = '_quoted_'
const SUB = '_sub_'
const SHELLS = new Set(['bash', 'sh', 'zsh'])
const KEYWORDS = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!'])
// wrapper -> its options that take a separate argument
const WRAPPERS: Record<string, readonly string[]> = {
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '-R'],
  env: ['-u', '-C', '-S', '-P'],
  time: [],
  nohup: [],
  exec: ['-a'],
  command: [],
  nice: ['-n'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  caffeinate: ['-t', '-w'],
  xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '-J', '-R', '-S'],
}
const SSH_ARG = 'BbcDEeFIiJLlmOoPpQRSWw'
const basename = (v: string): string => (v.split('/').pop() ?? v).toLowerCase()

// Index just past a $( ... ) group opened before `start`; quotes and escapes respected; the end when unbalanced.
const matchParen = (src: string, start: number): number => {
  let depth = 1
  for (let j = start; j < src.length; j++) {
    const c = src[j]
    if (c === '\\') j++
    else if (c === "'") {
      const k = src.indexOf("'", j + 1)
      j = k < 0 ? src.length : k
    } else if (c === '"') {
      let k = j + 1
      while (k < src.length && src[k] !== '"') k += src[k] === '\\' ? 2 : 1
      j = k
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return j
  }
  return src.length
}

// Leading env assignments, keywords and wrappers (with their options) removed.
const stripPrefix = (t: Tok[]): Tok[] => {
  let i = 0
  while (i < t.length) {
    const tok = t[i] as Tok
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tok.v)) {
      i++
      continue
    }
    if (!tok.q && KEYWORDS.has(tok.v)) {
      i++
      continue
    }
    const b = basename(tok.v)
    const w = tok.q ? undefined : WRAPPERS[b]
    if (!w) break
    i++
    while (i < t.length && (t[i] as Tok).v.startsWith('-') && (t[i] as Tok).v.length > 1) {
      const o = (t[i] as Tok).v
      i++
      if (o === '--') break
      if (w.includes(o)) i++
    }
    if (b === 'timeout' && i < t.length && /^\d/.test((t[i] as Tok).v)) i++
  }
  return t.slice(i)
}

const shellHead = (t: Tok[]): string => {
  const s = stripPrefix(t)
  return s.length ? basename((s[0] as Tok).v) : ''
}

const DOCKER_VAL = new Set(['-e', '--env', '--env-file', '-v', '--volume', '--mount', '-w', '--workdir', '-u', '--user', '-p', '--publish', '--name', '--network', '--net', '--entrypoint', '-l', '--label', '--add-host', '--platform', '-m', '--memory', '--cpus', '--shm-size', '--gpus', '--tmpfs', '--ulimit', '--cap-add', '--cap-drop', '--security-opt', '--pull', '--restart', '-h', '--hostname'])
const COMPOSE_VAL = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory'])

// docker run|exec, docker compose run|exec, docker-compose run|exec: the command run in the container (entrypoint first).
const dockerCommand = (t: Tok[], base: string): { cmd: Tok[]; run: boolean; detached: boolean } | null => {
  const at = (k: number): string => t[k]?.v ?? ''
  let k = 1
  const compose = base === 'docker-compose' || at(1) === 'compose'
  if (base === 'docker' && compose) k = 2
  if (compose) while (k < t.length && at(k).startsWith('-')) k += COMPOSE_VAL.has(at(k)) ? 2 : 1
  const sub = at(k)
  if (sub !== 'run' && sub !== 'exec') return null
  k++
  let detached = false
  let entry: string | null = null
  while (k < t.length && at(k).startsWith('-') && at(k).length > 1) {
    const o = at(k)
    if (o === '--') {
      k++
      break
    }
    if (o === '--detach' || /^-[a-z]*d[a-z]*$/i.test(o) && !DOCKER_VAL.has(o)) detached = true
    if (o.startsWith('--entrypoint=')) entry = o.slice(13)
    if (DOCKER_VAL.has(o)) {
      if (o === '--entrypoint') entry = at(k + 1)
      k += 2
    } else k++
  }
  const cmd = t.slice(k + 1)
  if (entry) cmd.unshift({ v: entry, q: false, ws: false })
  return { cmd, run: sub === 'run', detached }
}

// One segment's tokens to the commands it runs (recursing into sh -c, eval and ssh).
const expand = (toks: Tok[], depth: number): string[] => {
  const t = stripPrefix(toks)
  if (!t.length) return []
  const base = basename((t[0] as Tok).v)
  if (SHELLS.has(base)) {
    for (let k = 1; k < t.length && (t[k] as Tok).v.startsWith('-'); k++) {
      if (/^-[a-z]*c[a-z]*$/i.test((t[k] as Tok).v)) {
        const body = t[k + 1]
        return body ? parse(body.v, depth + 1) : []
      }
    }
  }
  if (base === 'docker' || base === 'docker-compose') {
    const d = dockerCommand(t, base)
    if (d) return d.detached ? [] : d.cmd.length ? expand(d.cmd, depth + 1) : d.run ? ['docker run'] : []
  }
  if (base === 'eval') return parse(t.slice(1).map((x) => x.v).join(' '), depth + 1)
  if (base === 'ssh') {
    let k = 1
    while (k < t.length && (t[k] as Tok).v.startsWith('-')) {
      const o = (t[k] as Tok).v
      k += /^-[A-Za-z]$/.test(o) && SSH_ARG.includes(o.slice(1)) ? 2 : 1
    }
    const rest = t.slice(k + 1)
    return rest.length ? parse(rest.map((x) => x.v).join(' '), depth + 1) : []
  }
  const words = t.map((x) => (x.ws || /\s/.test(x.v) ? PLACEHOLDER : x.v || (x.q ? '_' : ''))).filter(Boolean)
  return words.length ? [words.join(' ')] : []
}

const parse = (src: string, depth: number): string[] => {
  if (depth > MAX_DEPTH || !src) return []
  const out: string[] = []
  const segs: Tok[][] = []
  let seg: Tok[] = []
  let word: Tok | null = null
  let dropNext = false
  let heredocs: { delim: string; strip: boolean; seg: Tok[] }[] = []
  const n = src.length
  const ensure = (): Tok => (word ??= { v: '', q: false, ws: false })
  const endWord = (): void => {
    if (!word) return
    if (dropNext) dropNext = false
    else seg.push(word)
    word = null
  }
  const endSeg = (): void => {
    endWord()
    dropNext = false
    if (seg.length) segs.push(seg)
    seg = []
  }
  const sub = (text: string): void => {
    out.push(...parse(text, depth + 1))
    ensure().v += SUB
  }
  for (let i = 0; i < n; i++) {
    const c = src[i] as string
    if (c === '#' && !word) {
      const k = src.indexOf('\n', i)
      i = (k < 0 ? n : k) - 1
    } else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '\n') {
      endSeg()
      let start = i + 1
      for (const h of heredocs) {
        const body: string[] = []
        while (start < n) {
          const k = src.indexOf('\n', start)
          const end = k < 0 ? n : k
          const line = src.slice(start, end)
          start = end + 1
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break
          body.push(line)
        }
        const head = shellHead(h.seg)
        if (SHELLS.has(head) || head === 'ssh') out.push(...parse(body.join('\n'), depth + 1))
      }
      if (heredocs.length) i = Math.min(start, n) - 1
      heredocs = []
    } else if (c === ';' || c === ')') endSeg()
    else if (c === '|') {
      if (src[i + 1] === '|' || src[i + 1] === '&') i++
      endSeg()
    } else if (c === '&') {
      if (src[i + 1] === '>') {
        endWord()
        i++
        if (src[i + 1] === '>') i++
        dropNext = true
      } else {
        if (src[i + 1] === '&') i++
        endSeg()
      }
    } else if (c === '(' && !word) endSeg()
    else if ((c === '{' || c === '}') && !word && /^[\s;]?$/.test(src[i + 1] ?? '')) endSeg()
    else if (c === '<' || c === '>') {
      if (word && /^\d+$/.test(word.v) && !word.q) word = null
      else endWord()
      if (c === '<' && src.startsWith('<<<', i)) {
        i += 2
        dropNext = true
      } else if (c === '<' && src[i + 1] === '<') {
        i += 2
        const strip = src[i] === '-'
        if (strip) i++
        while (src[i] === ' ' || src[i] === '\t') i++
        let delim = ''
        while (i < n && !/[\s;&|<>()]/.test(src[i] as string)) {
          const d = src[i] as string
          if (d === "'" || d === '"') {
            const k = src.indexOf(d, i + 1)
            const e = k < 0 ? n : k
            delim += src.slice(i + 1, e)
            i = e + 1
          } else if (d === '\\') {
            delim += src[i + 1] ?? ''
            i += 2
          } else {
            delim += d
            i++
          }
        }
        i--
        heredocs.push({ delim, strip, seg })
      } else {
        while (src[i + 1] === '>' || src[i + 1] === '|' || (c === '<' && src[i + 1] === '>')) i++
        if (src[i + 1] === '&') {
          i++
          while (/[\d-]/.test(src[i + 1] ?? '')) i++
        } else dropNext = true
      }
    } else if (c === '\\') {
      if (src[i + 1] !== '\n' && i + 1 < n) ensure().v += src[i + 1]
      i++
    } else if (c === "'") {
      const k = src.indexOf("'", i + 1)
      const e = k < 0 ? n : k
      const text = src.slice(i + 1, e)
      const w = ensure()
      w.v += text
      w.q = true
      if (/\s/.test(text)) w.ws = true
      i = e
    } else if (c === '"') {
      const w = ensure()
      w.q = true
      let j = i + 1
      let text = ''
      while (j < n && src[j] !== '"') {
        const d = src[j] as string
        if (d === '\\' && j + 1 < n) {
          const e = src[j + 1] as string
          text += '"$`\\\n'.includes(e) ? (e === '\n' ? '' : e) : d + e
          j += 2
        } else if (d === '$' && src[j + 1] === '(') {
          const e = matchParen(src, j + 2)
          out.push(...parse(src.slice(j + 2, e), depth + 1))
          text += SUB
          j = e + 1
        } else if (d === '`') {
          const k = src.indexOf('`', j + 1)
          const e = k < 0 ? n : k
          out.push(...parse(src.slice(j + 1, e), depth + 1))
          text += SUB
          j = e + 1
        } else {
          text += d
          j++
        }
      }
      w.v += text
      if (/\s/.test(text)) w.ws = true
      i = Math.min(j, n)
    } else if (c === '$' && src[i + 1] === '(') {
      const e = matchParen(src, i + 2)
      sub(src.slice(i + 2, e))
      i = e
    } else if (c === '$' && src[i + 1] === '{') {
      const k = src.indexOf('}', i + 2)
      const e = k < 0 ? n - 1 : k
      ensure().v += src.slice(i, e + 1)
      i = e
    } else if (c === '`') {
      const k = src.indexOf('`', i + 1)
      const e = k < 0 ? n : k
      sub(src.slice(i + 1, e))
      i = e
    } else ensure().v += c
  }
  endSeg()
  for (const s of segs) out.push(...expand(s, depth))
  return out
}

// command: a raw Bash command line (newlines intact). Returns the simple commands it runs, each head first; never throws.
export const runnableSegments = (command: string): string[] => {
  try {
    return parse(typeof command === 'string' ? command : '', 0)
  } catch {
    return []
  }
}

const INERT = new Set(['cat', 'head', 'tail', 'less', 'sed', 'awk', 'perl', 'ls', 'cp', 'mv', 'scp', 'rsync', 'echo', 'printf', 'cd', 'diff', 'jq', 'mkdir', 'touch', 'stat', 'file', 'export', 'test', '[', 'chmod', 'gh', 'wc', 'sort', 'rg'])
const RM_TARGET = /^rm\s+-\w*r\w*\s+(\S*\/)?(\.?cache|build|dist|target|out|node_modules|DerivedData|\.next|\.turbo|__pycache__|\.gradle)(\/|\s|$)/i
const CLASSES: readonly (readonly [CmdClass, RegExp])[] = [
  [
    'invalidate',
    /^(make|ninja|cargo|go|gradlew?|mvn|bazel|dotnet|xcodebuild)\s+clean\b|^git\s+clean\s+-\w*[fdx]|(^|\s)--no-cache(?![\w-])|(^|\s)--clean-first\b|(^|\s)--rebuild\b|^rm\s.*shader[-_ ]?cache/i,
  ],
  ['invalidate', RM_TARGET],
  [
    'build',
    /^(make|ninja)(\s+(-j\s*\d+|all))*\s*$|^cargo\s+build\b|^(npm|yarn|pnpm)\s+(run\s+)?build\b|^gradlew?\s+(build|assemble)\b|^mvn\s+(package|install|verify)\b|^bazel\s+build\b|^dotnet\s+build\b|^xcodebuild\b|^cmake\s+--build\b|^docker(\s+compose|-compose)?\s+build\b|^go\s+build\s+\.\/\.\.\./i,
  ],
  [
    'suite',
    /^(pytest|py\.test)\b(?!.*(::|\s-k\s|\.py\b|\s--(version|help|collect-only|co)\b|\s-h\b))|^(npm|yarn|pnpm)\s+(run\s+)?test\b(?!\s+--\s+\S)|^cargo\s+test\b(?!\s+[^-\s])|^go\s+test\s+\.\/\.\.\.|^jest\b(?!\s+[^-\s])|^ctest\b|^claude\s+plugin\s+test\b|^mvn\s+test\b|^gradlew?\s+test\b|^dotnet\s+test\b|^bun\s+test\b(?!\s+[^-\s])/i,
  ],
  ['launch', /^(npm|yarn|pnpm)\s+(run\s+)?(start|dev|serve)\b|^flask\s+run\b|^uvicorn\b/i],
  ['profile', /^perf\s+record\b|^py-spy\b|^valgrind\b|^xctrace\b|^hyperfine\b|^cProfile\b/i],
]
const INVENTORY = /^(find|du)\s+(\/|~)(\s|$)|^grep\s+-\w*r\w*\s.*\s(\/|~)(\s|$)/i
// B3: docker up/run is a launch unless detached (-d, a short group containing d, or --detach); per segment (G4).
const DOCKER_LAUNCH = /^docker(\s+compose|-compose)?\s+(up|run)\b/i
const DOCKER_DETACHED = /(^|\s)(-\w*d\w*|--detach)(?=\s|$|=)/i
const BENCH = /(?<![a-z0-9])bench(mark)?(?![a-z0-9])/i
const PY = /^python(\d+(\.\d+)?)?$/
const SCRIPT_RUNNERS = new Set(['python', 'node', 'bash', 'sh', 'zsh', 'pwsh', 'powershell'])
const SUBCOMMAND_TOOLS = new Set(['cargo', 'npm', 'yarn', 'pnpm', 'bun', 'make', 'just', 'go'])
const ORDER: Record<CmdClass, number> = { invalidate: 0, build: 1, suite: 2, launch: 3, profile: 4, inventory: 5 }
const better = (a: CmdClass | null, b: CmdClass | null): CmdClass | null => (a === null ? b : b === null ? a : ORDER[a] <= ORDER[b] ? a : b)

const firstArg = (ts: string[], from: number): number => {
  let k = from
  while (k < ts.length && (ts[k] as string).startsWith('-')) k++
  return k
}

// The command run by npx, bunx, uv run, poetry run (docker run/exec are unwrapped in expand); null otherwise.
const runnerTarget = (ts: string[], base: string): string[] | null => {
  if (base === 'npx' || base === 'bunx') return ts.slice(firstArg(ts, 1))
  if ((base === 'uv' || base === 'poetry') && ts[1] === 'run') return ts.slice(firstArg(ts, 2))
  return null
}

// G3: a bench name in command position.
const benchByName = (ts: string[], base: string): boolean => {
  if (BENCH.test(base)) return true
  const runner = PY.test(base) ? 'python' : base
  if (SCRIPT_RUNNERS.has(runner)) {
    const f = ts.findIndex((x) => x.toLowerCase() === '-file')
    const k = (runner === 'pwsh' || runner === 'powershell') && f > 0 ? f + 1 : firstArg(ts, 1)
    const script = ts[k]
    return !!script && BENCH.test(basename(script))
  }
  if (SUBCOMMAND_TOOLS.has(base)) {
    let k = firstArg(ts, 1)
    if (ts[k] === 'run' && base !== 'make' && base !== 'just') k = firstArg(ts, k + 1)
    const sub = ts[k]
    return !!sub && BENCH.test(basename(sub))
  }
  return false
}

type SegClass = { cls: CmdClass | null; inert: boolean }

// One segment (head first) to its built-in class; inert segments are never classified (G2).
const classifySeg = (ts: string[], depth: number): SegClass => {
  if (!ts.length || depth > 3) return { cls: null, inert: true }
  const base = basename(ts[0] as string)
  const s = [base, ...ts.slice(1)].join(' ')
  if (base === 'git') return { cls: ts[1] === 'clean' && /^git\s+clean\s+-\w*[fdx]/i.test(s) ? 'invalidate' : null, inert: true }
  if (base === 'grep' || base === 'find' || base === 'du') return { cls: INVENTORY.test(s) ? 'inventory' : null, inert: true }
  if (INERT.has(base)) return { cls: null, inert: true }
  if (PY.test(base) || base === 'node') {
    for (let k = 1; k < ts.length && (ts[k] as string).startsWith('-'); k++) {
      const o = ts[k] as string
      if (o === '-c' || o === '-' || o === '-e') return { cls: null, inert: true }
      if (o === '-m' && PY.test(base)) return { cls: classifySeg(ts.slice(k + 1), depth + 1).cls, inert: false }
    }
    if (ts.length > 1 && ts[1] === '-') return { cls: null, inert: true }
  }
  let cls: CmdClass | null = null
  for (const [c, re] of CLASSES) if (re.test(s)) cls = better(cls, c)
  if (DOCKER_LAUNCH.test(s) && !DOCKER_DETACHED.test(s)) cls = better(cls, 'launch')
  if ((base === 'node' || base === 'webpack' || base === 'vite') && /(^|\s)--profile\b/.test(s)) cls = better(cls, 'profile')
  if (benchByName(ts, base)) cls = better(cls, 'profile')
  const inner = runnerTarget(ts, base)
  if (inner) cls = better(cls, classifySeg(inner, depth + 1).cls)
  return { cls, inert: false }
}

// ---------------------------------------------------------------- C4 repository patterns

export type ExtraPatterns = Partial<Record<CmdClass, RegExp[]>>
const EXTRA_ORDER: readonly CmdClass[] = ['invalidate', 'build', 'suite', 'launch', 'profile', 'inventory']
const EXTRA_MAX_SOURCE = 200
const EXTRA_MAX_TOTAL = 50

// text: the contents of <cwd>/.flowestra/expensive.json. Returns its valid patterns (case-insensitive); never throws.
export const parsePatterns = (text: string): ExtraPatterns => {
  const out: ExtraPatterns = {}
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return out
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const o = raw as Record<string, unknown>
  let total = 0
  for (const cls of EXTRA_ORDER) {
    const list = o[cls]
    if (!Array.isArray(list)) continue
    for (const src of list) {
      if (total >= EXTRA_MAX_TOTAL) return out
      if (typeof src !== 'string' || src.length === 0 || src.length > EXTRA_MAX_SOURCE) continue
      let re: RegExp
      try {
        re = new RegExp(src, 'i')
      } catch {
        continue
      }
      ;(out[cls] ??= []).push(re)
      total++
    }
  }
  return out
}

// command: a Bash command line; extra: the repository's patterns. Returns its class (built-ins first, then extra in the order
// invalidate, build, suite, launch, profile, inventory; case-insensitive) or null. G1-G4: only the segments the line
// runs count (runnableSegments); give it the raw command, newlines intact.
export const commandClass = (command: string, extra?: ExtraPatterns): CmdClass | null => {
  const live: string[] = []
  let best: CmdClass | null = null
  for (const seg of runnableSegments(command)) {
    const r = classifySeg(seg.split(' '), 0)
    best = better(best, r.cls)
    if (!r.inert) live.push(seg)
  }
  if (best || !extra) return best
  for (const cls of EXTRA_ORDER) if (extra[cls]?.some((re) => live.some((s) => re.test(s)))) return cls
  return null
}

const isExpensiveClass = (cls: CmdClass | null): boolean => cls === 'build' || cls === 'suite' || cls === 'launch' || cls === 'profile' || cls === 'inventory'
const startsWith = (call: CallInfo, word: string): boolean => new RegExp(`^\\s*${word}:`, 'i').test(descriptionOf(call))
const DOC_PATH = /\.(md|mdx|rst|txt)$/i
const writePath = (call: CallInfo): string | null => {
  const i = call.input as { file_path?: unknown; notebook_path?: unknown } | null | undefined
  const p = call.tool === 'NotebookEdit' ? (i?.notebook_path ?? i?.file_path) : (i?.file_path ?? i?.notebook_path)
  return typeof p === 'string' && p ? p : null
}

// ---------------------------------------------------------------- records

type Recent = { textHash: string; end: number; ro: boolean }
type Run = { end: number; dur: number; failed: boolean; writes: number; sourceWrites: number }
type XRun = { end: number; dur: number; failed: boolean; sourceWrites: number; agent: string; tree?: string }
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

const measuredLong = (l: CallLedger, call: CallInfo, cmd: string): boolean => {
  const r = cmd ? get<Run>(l, `r|${call.agent}|${cmd}`) : undefined
  return !!r && r.dur >= RERUN_MIN_MS
}
const isExpensive = (l: CallLedger, call: CallInfo, cmd: string, cls: CmdClass | null): boolean => isExpensiveClass(cls) || measuredLong(l, call, cmd)
const xKey = (call: CallInfo, cmd: string): string => `x|${call.cwd}|${cmd}`

// The X2 record that would hold this call, or null.
const heldRun = (l: CallLedger, call: CallInfo, cmd: string, cls: CmdClass | null, now: number): XRun | null => {
  if (isBackground(call) || !call.cwd || !cmd || startsWith(call, 'Rerun')) return null
  const x = get<XRun>(l, xKey(call, cmd))
  if (!x || now - x.end >= X2_WINDOW_MS || x.sourceWrites !== l.sourceWrites) return null
  if (x.tree && call.tree && x.tree !== call.tree) return null
  return cls === 'build' || cls === 'suite' || x.dur >= RERUN_MIN_MS || measuredLong(l, call, cmd) ? x : null
}

// Where a Bash call's started count comes from (shared by beforeCall's AS1 and afterCall): 'blocking' when a
// main-loop foreground expensive run passed AS1 on "Blocking:", 'expensive' for any other expensive start.
const startedKind = (l: CallLedger, call: CallInfo): 'expensive' | 'blocking' | null => {
  const cmd = command(call)
  if (!isExpensive(l, call, cmd, commandClass(rawCommand(call), call.extra))) return null
  if (call.agent === 'main' && !isBackground(call) && call.readyAtStart?.length && startsWith(call, 'Blocking')) return 'blocking'
  return 'expensive'
}

// X3, X5, X1, X4, AS1, AS1b, X2 in that order (X1b removed by G5) (Bash only); null when none applies.
const bashRules = (l: CallLedger, call: CallInfo, now: number): BeforeResult | null => {
  const cmd = command(call)
  const cls = commandClass(rawCommand(call), call.extra)
  const t = call.task ?? null
  const deny = (kind: DenyKind, text: string): BeforeResult => ({ kind, audit: null, deny: text })
  if (cls === 'invalidate' && !startsWith(call, 'Invalidate')) {
    return deny('invalidate', 'Flowestra: this command clears reusable build output. Run the targeted or incremental build instead; if the cache really is invalid, give the call a description starting "Invalidate:" and why.')
  }
  if (t && t.mode !== 'production' && !t.implemented && cls === 'profile' && !startsWith(call, 'Profile')) {
    return deny('expensive', `Flowestra: benchmarking waits until task "${t.id}" is implemented (${t.mode} mode). Record it as a deferred finding, or give the call a description starting "Profile:" and why it is part of the implementation.`)
  }
  // X1 needs a delivery task: without one the 0.18.0 behaviour stays (its tests run bare `make` from the main loop).
  if (t && call.agent === 'main' && (cls === 'build' || cls === 'suite' || cls === 'launch' || cls === 'profile') && !/\bexpect/i.test(descriptionOf(call)) && !startsWith(call, 'Rerun')) {
    return deny('expensive', `Flowestra: an expensive ${cls} run states its expected result in its description (for example "Full suite, expect all pass"). Say what it should show, then run it.`)
  }
  const expensive = isExpensive(l, call, cmd, cls)
  if (t && expensive && t.expensive.used >= t.expensive.limit && !heldRun(l, call, cmd, cls, now)) {
    return deny('expensive', `Flowestra: task "${t.id}" has used its ${t.expensive.limit} expensive run(s) (${t.mode} budget). Decide: deliver with what is validated, defer, isolate or escalate; to go on, send delivery renew expensive.`)
  }
  if (call.agent === 'main' && !isBackground(call) && call.readyAtStart?.length && expensive) {
    if (!startsWith(call, 'Blocking')) {
      return deny('async', `Flowestra: units ${call.readyAtStart.join(', ')} are ready and this ${cls ?? 'long'} run would hold you for its whole length. Start them first and run this with run_in_background (you are told when it ends), or give it a description starting "Blocking:" and what waits on its result.`)
    }
    if (t && t.blocking.used >= t.blocking.limit) {
      return deny('async', `Flowestra: task "${t.id}" has used its ${t.blocking.limit} blocking run(s) (${t.mode} budget): run this in the background, or escalate.`)
    }
  }
  const x = heldRun(l, call, cmd, cls, now)
  if (x) {
    const who = x.agent === call.agent ? 'you' : x.agent === 'main' ? 'the orchestrator' : `agent ${x.agent.slice(0, 8)}`
    return deny(
      'rerun',
      `Flowestra: this command ran ${span(now - x.end)} ago in this folder (${who}, ${span(x.dur)}, ${x.failed ? 'failed' : 'passed'}) and no source file has changed since. Its result stands: use ${who === 'you' ? 'your earlier' : 'that'} result instead of running it again. To run it anyway, give the call a description starting "Rerun:" and the reason.`,
    )
  }
  return null
}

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
  if (call.tool === 'Bash') {
    const hit = bashRules(ledger, call, now)
    if (hit) return hit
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
  if (!call.tool.startsWith('mcp__flowestra__') && call.tool !== 'Read') {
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
  sourceWrite?: boolean // set on Edit, Write, NotebookEdit and Bash results (absent on others, so 0.18.0 results compare equal): ledger.sourceWrites moved
  started?: 'expensive' | 'blocking' | null // set on Bash results (absent on others): an allowed expensive Bash start: the caller counts it against the task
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
  const isWriteTool = call.tool === 'Edit' || call.tool === 'Write' || call.tool === 'NotebookEdit'
  let sourceWrite = false
  const cmd0 = call.tool === 'Bash' ? command(call) : ''
  const cls0 = call.tool === 'Bash' ? commandClass(rawCommand(call), call.extra) : null
  const wasLong = call.tool === 'Bash' && measuredLong(ledger, call, cmd0) // before this run replaces its record
  if (call.tool === 'Edit' || call.tool === 'Write' || call.tool === 'NotebookEdit') {
    if (!result.isError && !result.denied) {
      ledger.writes++
      const p = writePath(call)
      if (p && !DOC_PATH.test(p)) sourceWrite = true
    }
  } else if (call.tool === 'Bash' && !result.isReadOnly && !result.denied) {
    ledger.writes++
    if (cls0 !== 'build' && cls0 !== 'suite' && cls0 !== 'launch' && cls0 !== 'profile') sourceWrite = true
  }
  if (isWriteTool || call.tool === 'Bash') out.sourceWrite = sourceWrite
  if (sourceWrite) ledger.sourceWrites++
  if (call.tool === 'Bash' && !result.denied) out.started = startedKind(ledger, call)
  if (call.tool === 'Bash' && !isBackground(call) && !result.denied) {
    const cmd = cmd0
    const dur = Math.max(0, now - (call.start ?? now))
    if (cmd && call.cwd && (cls0 === 'build' || cls0 === 'suite' || wasLong || dur >= RERUN_MIN_MS)) {
      put(ledger, xKey(call, cmd), { end: now, dur, failed: result.isError, sourceWrites: ledger.sourceWrites, agent: call.agent, ...(call.tree ? { tree: call.tree } : {}) } satisfies XRun)
    }
    if (cmd) put(ledger, `r|${call.agent}|${cmd}`, { end: now, dur: Math.max(0, now - (call.start ?? now)), failed: result.isError, writes: ledger.writes, sourceWrites: ledger.sourceWrites } satisfies Run)
  }

  // polling history (P1); G6: never Read, a denied result or one with empty text
  if (!call.tool.startsWith('mcp__flowestra__') && call.tool !== 'Read' && !result.denied && result.text.trim() !== '') {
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

// ---------------------------------------------------------------- C2 verified run

// ledger; agent; command: the exact command (trimmed on both sides). True when it last passed and no source write came since.
export const verifiedRun = (ledger: CallLedger, agent: string, command: string): boolean => {
  const cmd = command.trim()
  if (!cmd) return false
  // The record key collapses whitespace like command() does; match the same way.
  const r = get<Run>(ledger, `r|${agent}|${cmd.replace(/\s+/g, ' ')}`)
  return !!r && r.failed === false && r.sourceWrites === ledger.sourceWrites
}
