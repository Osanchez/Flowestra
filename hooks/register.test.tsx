import { expect, mock, test } from 'claude-code/testing'

import type { AgentBox, Board, Detail, FlowProps, GateHealth, Live, Log, RowCard, Tier, Ui } from '../types'
import { gateAnswerLine, gateNotice, strictRefusal } from './gate'
import { BOARD_COMMAND_DESCRIPTION, BOARD_COMMAND_HINT, BOARD_PROMPT_SECTION, BOARD_TOOL_FULL_NAME, BOARD_USAGE_TEXT, POLICY_SECTION_ID, TOKENS_SHOWN_TEXT, TOKENS_WAITING_TEXT } from './board'
import { WORKFLOW_SECTION_ID, workflowText } from './workflow'
import { modelsFromOptions, modelsNote } from './models'
import {
  REFUSED_BUILTINS,
  denyBarred,
  denyContext,
  denyFork,
  denyBuiltin,
  denyBuiltinNested,
  denyModelOverride,
  denyNested,
  denyResumeRejected,
  denyNoModel,
  denyOpusWriter,
  denyRejected,
  denyRetry,
  denySpec,
  denyUnavailable,
  denyUndeclared,
  denyWrongWorker,
} from './state'
import { LEAD_NAMES, WORKER_NAMES, workerType } from './workers'
import { entryFromText } from './register'
import { buildEntry, entryName, isoOf, parseStateJson, phaseIndexLine, phaseLineOfData, repoKey, shardLine, stateJson, stateUnreadablePath } from './journal'
import { NOT_STORED } from './redact'
import { COMMAND_ARGUMENT_HINT, COMMAND_DESCRIPTION, refusedText, statusText } from './prune'

// Every hook here sits beneath the plugin and stands for the engine: a call on
// `$` is answered `{ value }`, an event by its own result. The plugin under
// test (register.tsx) runs above them, as in a session.
//
// A test's `$` has no `state` noun, so what the plugin stores is read by a
// `state.set` hook beneath it that records each write ({ shape, value }) on
// its way to the kit's own store. The same hook can make every write fail.
// Two kit facts this file works with: hooks beneath are registered before the
// test's first `$` call, and a `turn.step` stream's return value is read from
// the generator's last `next()` (the stream's `result` settles undefined here).
//
// The spawn gate (Model Routing Policy) refuses every Agent call no declared
// unit covers, so a generic test's worker is spawned by `work`: it declares a
// sonnet unit (tier, kind, four-part audit) for it, then spawns the sonnet
// worker named after that unit. The engine answers a spawn with the model the
// call asks for (its `model`, else its tier worker type), Sonnet otherwise.
// The file system beneath (`fs.read`, `fs.write`, `fs.exists`) is a map of
// paths to texts; the session id and the environment are answered too.

const DISCIPLINE_ID = 'flowestra:discipline'
const SURFACES = ['terminal', 'desktop'] as const
const T0 = 1_700_000_000_000
const HOME = '/home/tester'
const SESSION = 'sess-1'
const AUDIT_FILE = `${HOME}/.claude/flowestra/audit/${SESSION}.log`

type World = {
  panes: { id: string; title: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }[]
  placeOnOpen: boolean
  opens: number
  list: { id: string; description: string; type: string; status: string; name?: string; parentId?: string }[]
  listCalls: number
  board: Board | null
  live: Live | null
  detail: Detail | null
  ui: Ui | null
  log: Log | null
  liveWrites: number
  animWrites: number // writes under the retired `anim` key: must stay 0
  failWrites: boolean
  failLogWrites: boolean // only writes under `log` fail
  spawnCalls: number // spawns that reached the engine
  spawnModel: string | null // what a spawn runs on; null: what the call asks for
  oldLive: boolean
  uiOld: boolean // the stored ui value is of the earlier shape (ui-2): no tab, no scope
  hollowBoard: boolean // the stored board has no agents list: the token report cannot be made from it (0.12.0)
  corruptBoard: boolean // reads of `board` answer a board with no units or rejects lists
  reads: string[] // the keys read, in order
  boardGate: Promise<void> | null // the next board write waits for this, then the gate is gone
  units: Record<string, unknown>[] // every unit declared through `declare`, in order
  registered: string[] // the agent types registered, by name
  files: Record<string, string> // the file system beneath: path → text
  fsWrites: { path: string; text: string }[]
  failFsWrite: boolean // fs.write fails
  failExists: boolean // fs.exists fails
  env: Record<string, string>
  mtimes: Record<string, number> // path → the write's mtime (a counter, so every write is newer)
  root: string // what $.session.root() answers
  repo: string | null // $.session.repo()'s root; null: not in a repository
  failJournal: boolean // fs.write fails for every path under the journal
  spawned: any[] // every agent.spawn input that reached the engine
  ghosts: string[] // paths fs.exists says are there, though fs.read cannot read them
  gate: GateHealth | null // the gate's health as last stored (0.11.0)
  uiLogs: string[] // every $.ui.log line, in order
  commands: any[] // every $.command.register input, in order (0.11.0)
  guardSaves: number // 0.19.1: state.set calls for the guard ledger
  failGuardSaves: number // 0.19.1: how many of the first guard saves throw
  patternReads: number // 0.19.1: fs.read calls for a patterns file
}

const SONNET = 'claude-sonnet-5-5'
const HAIKU = 'claude-haiku-4-5-20251001'
const OPUS = 'claude-opus-5-5'
const MODEL_OF: Record<Tier, string> = { haiku: HAIKU, sonnet: SONNET, opus: OPUS }

/** The model a spawn runs on: the tier its `model` names, else its tier worker type's, else Sonnet. */
function modelFor(e: any): string {
  const asked = typeof e.model === 'string' ? e.model.toLowerCase() : ''
  for (const t of ['haiku', 'sonnet', 'opus'] as const) if (asked.includes(t)) return MODEL_OF[t]
  for (const t of ['haiku', 'sonnet', 'opus'] as const) if (e.subagentType === workerType(t)) return MODEL_OF[t]
  return SONNET
}

/** The engine beneath the plugin: clock, panes, agent list, usage, registrations, files. */
let mtime = 0

function engine(on: any, w: World) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, w.env)
  on('state.set', async (_: any, e: any, next: any) => {
    if (w.failWrites) throw new Error('store is down')
    if (w.failLogWrites && e.key === 'log') throw new Error('log store is down')
    if (e.key === 'guard') {
      w.guardSaves += 1
      if (w.guardSaves <= w.failGuardSaves) throw new Error('store is down')
    }
    if (w.boardGate !== null && e.key === 'board') {
      const gate = w.boardGate
      w.boardGate = null
      await gate
    }
    const r = await next(e)
    if (r?.value?.isSet) {
      if (e.key === 'board') w.board = e.value.value
      if (e.key === 'live') {
        w.live = e.value.value
        w.liveWrites += 1
      }
      if (e.key === 'detail') w.detail = e.value.value
      if (e.key === 'ui') w.ui = e.value.value
      if (e.key === 'log') w.log = e.value.value
      if (e.key === 'gate') w.gate = e.value.value
    }
    if (e.key === 'anim') w.animWrites += 1
    return r
  })
  on('state.get', async (_: any, e: any, next: any) => {
    w.reads.push(e.key)
    // a hook that throws is skipped by the kit, so a failing read cannot be staged:
    // a stored board of the right shape with no units list makes the plugin's check throw instead
    if (w.corruptBoard && e.key === 'board') {
      return { value: { value: { shape: 'board-7', value: { taskId: null, repo: null, task: null, phase: null, wave: null, units: null, agents: {}, order: [], loadedAt: T0, note: null, rejects: null, parked: null, closed: null, activeAt: T0 } }, version: 99 } }
    }
    if (w.hollowBoard && e.key === 'board') {
      return { value: { value: { shape: 'board-7', value: { taskId: null, units: null, agents: null, order: null, leadByTask: null, boardSent: null } }, version: 99 } }
    }
    // a live value stored by the earlier shape (live-1), which had a cost text
    if (w.oldLive && e.key === 'live') {
      return { value: { value: { shape: 'live-1', value: { now: 5, cost: '$2.50', paneOpen: true } }, version: 1 } }
    }
    if (w.uiOld && e.key === 'ui') {
      return { value: { value: { shape: 'ui-2', value: { selected: null } }, version: 1 } }
    }
    return next(e)
  })
  on('command.register', (_: any, e: any) => {
    w.commands.push(e)
    return { value: { command: e.name } }
  })
  on('tool.register', (_: any, e: any) => ({ value: { tool: `mcp__flowestra__${e.name}` } }))
  on('agent.register', (_: any, e: any) => {
    w.registered.push(e.name)
    return { value: { agent: `flowestra:${e.name}` } }
  })
  on('agent.offer', () => ({ isOffered: true }))
  on('agent.list', () => {
    w.listCalls += 1
    return { value: w.list }
  })
  on('session.id', () => ({ value: SESSION }))
  on('ui.log', (_: any, e: any) => {
    w.uiLogs.push(e.text)
    return { value: undefined }
  })
  on('fs.read', (_: any, e: any) => {
    if (String(e.path).endsWith('/.flowestra/expensive.json')) w.patternReads += 1
    if (!(e.path in w.files)) throw new Error(`ENOENT: ${e.path}`)
    return { value: w.files[e.path] }
  })
  on('fs.write', (_: any, e: any) => {
    if (w.failFsWrite) throw new Error('disk is full')
    if (w.failJournal && e.path.includes('/flowestra/journal')) throw new Error('journal disk is full')
    w.files[e.path] = e.text
    w.mtimes[e.path] = ++mtime
    w.fsWrites.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('fs.list', (_: any, e: any) => {
    const dir = String(e.path).replace(/\/+$/, '')
    const out = new Map<string, any>()
    for (const path of Object.keys(w.files)) {
      if (!path.startsWith(`${dir}/`)) continue
      const rest = path.slice(dir.length + 1)
      const name = rest.split('/')[0]!
      const isDir = rest.includes('/')
      out.set(name, { name, kind: isDir ? 'dir' : 'file', size: isDir ? 0 : w.files[path]!.length, mtimeMs: isDir ? 0 : (w.mtimes[path] ?? 0), isLink: false })
    }
    if (out.size === 0) throw new Error(`ENOENT: ${dir}`)
    return { value: [...out.values()] }
  })
  on('session.root', () => ({ value: w.root }))
  on('session.repo', () => ({ value: w.repo === null ? null : { root: w.repo, remote: null, internal: false, name: null } }))
  on('session.cwd', () => ({ value: w.root }))
  on('fs.exists', (_: any, e: any) => {
    if (w.failExists) throw new Error('fs is down')
    return { value: e.path in w.files || w.ghosts.includes(e.path) }
  })
  on('ui.panes', () => ({ value: w.panes }))
  on('ui.open', (_: any, e: any) => {
    w.opens += 1
    if (!w.panes.some(p => p.id === e.id)) {
      w.panes.push({ id: e.id, title: e.title ?? e.id, isShown: w.placeOnOpen, isFocused: false, isPlaced: w.placeOnOpen })
    }
    return { value: w.placeOnOpen ? { isPlaced: true } : { isPlaced: false, reason: 'unasked pane below 144 columns (now 100)' } }
  })
  on('ui.close', (_: any, e: any) => {
    w.panes = w.panes.filter(p => p.id !== e.id)
    return { value: undefined }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: any, e: any) => ({ sessionId: e.sessionId }))
  on('agent.spawn', (_: any, e: any) => {
    w.spawnCalls += 1
    w.spawned.push(e)
    const model = w.spawnModel ?? modelFor(e)
    return { model, agentId: e.name === 'NOID' ? undefined : `agent-${e.description.split(' ')[0].toLowerCase()}` }
  })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: 'ran' }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'base', scope: 'shared' }] }))
  return clock
}

function world(over: Partial<World> = {}): World {
  return {
    panes: [], placeOnOpen: true, opens: 0, list: [], listCalls: 0, board: null, live: null, detail: null, ui: null, log: null,
    liveWrites: 0, animWrites: 0, failWrites: false, failLogWrites: false, spawnCalls: 0, spawnModel: null, corruptBoard: false, hollowBoard: false, oldLive: false, uiOld: false, reads: [],
    boardGate: null, units: [], registered: [], files: {}, fsWrites: [], failFsWrite: false, failExists: false, env: { HOME },
    mtimes: {}, root: '/work/main', repo: null, failJournal: false, spawned: [], ghosts: [], gate: null, uiLogs: [], commands: [], guardSaves: 0, failGuardSaves: 0, patternReads: 0,
    ...over,
  }
}

/** The writes to an audit file, in order (the journal writes beside them are left out). */
function auditWrites(w: World): { path: string; text: string }[] {
  return w.fsWrites.filter(x => x.path.includes('/flowestra/audit/'))
}

async function start($: any): Promise<void> {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
}

function boardOf(w: World): Board {
  if (!w.board) throw new Error('the plugin has stored no board')
  return w.board
}

function gateOf(w: World): GateHealth {
  if (!w.gate) throw new Error('the plugin has stored no gate value')
  return w.gate
}

function liveOf(w: World): Live {
  if (!w.live) throw new Error('the plugin has stored no live value')
  return w.live
}

function logOf(w: World): Log {
  return w.log ?? { entries: [] }
}

function detailOf(w: World): Detail {
  if (!w.detail) throw new Error('the plugin has stored no detail value')
  return w.detail
}

function boxOf(b: Board, id: string): AgentBox {
  const found = b.agents[id]
  if (!found) throw new Error(`no box ${id} in ${Object.keys(b.agents).join(', ')}`)
  return found
}

const usage = (i: number, o: number, r: number, w: number, model = 'claude-haiku-4-5-20251001') => ({
  input_tokens: i,
  output_tokens: o,
  cache_read_input_tokens: r,
  cache_creation_input_tokens: w,
  model,
})

/** Raises one turn.step whose result carries `usage`, and reads the stream to its end. */
async function step($: any, on: any, agentId: string | undefined, u: ReturnType<typeof usage> | null, index = 0) {
  const s = $.turn.step({ turnId: `t-${agentId ?? 'main'}`, index, model: 'claude-haiku-4-5-20251001', messageCount: 1, ...(agentId ? { agentId } : {}) })
  const chunks: unknown[] = []
  let it = await s.next()
  while (!it.done) {
    chunks.push(it.value)
    it = await s.next()
  }
  return { chunks, result: it.value as any }
}

function stepBottom(on: any, holder: { usage: ReturnType<typeof usage> | null }) {
  on('turn.step', async function* (_: any, e: any) {
    yield { kind: 'text', ref: 0, index: 0, text: 'hi' }
    return { turnId: e.turnId, index: e.index, answer: 'hi', toolUses: [], stopReason: 'end_turn', usage: holder.usage }
  })
}

/** N1's refusal text (state.ts has no exported builder: the text is spec 3.5's, verbatim). */
function nestedOff(who: string): string {
  return `Spawn refused: nested delegation is off for ${who}: an agent may start other agents only when its unit's delegate field allows it. Do the work yourself, and say in your answer what further work needs a worker.`
}

/** A brief with the five sections a Flowestra worker's brief must carry (G-SEC), `task` as its TASK. */
function brief(task: string): string {
  return `TASK: ${task}\nSCOPE: the files the task names\nACCEPTANCE: the task is done\nCHECK: the named check\nSTOP WHEN: done`
}

/** An Agent call as the engine raises it: the sonnet worker unless `extra` says otherwise. */
async function spawn($: any, description: string, extra: Record<string, unknown> = {}) {
  return $.agent.spawn({
    tool_use_id: `tu-${description}`,
    prompt: brief(`${description} ${'x'.repeat(420)}`),
    description,
    subagentType: workerType('sonnet'),
    parentModel: 'claude-opus-5-5',
    background: false,
    fork: false,
    provider: { plugin: 'engine', tier: 'core' },
    ...extra,
  })
}

/** A valid four-part audit line naming `tier`. */
const AUDIT: Record<Tier, string> = {
  haiku: 'find the call sites | haiku | §1 step 2: targets and output pinned | the lead reads every hit',
  sonnet: 'write the module | sonnet | §1 step 3: one repo, written criteria | the tests the brief names',
  opus: 'design the gate | opus | §1 step 1: a §2 trigger | the lead reviews the draft',
}
const DEFAULT_KIND: Record<Tier, string> = { haiku: 'locate', sonnet: 'implement', opus: 'design' }

/** A unit a worker carries out, as the AgentBoard tool takes it: tier, kind and audit line. */
function unit(id: string, tier: Tier = 'sonnet', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, label: `Do ${id}`, wave: 1, tier, kind: DEFAULT_KIND[tier], audit: AUDIT[tier], ...extra }
}

/** Declares `units` through the tool: each replaces the unit of its id in the world's list, or joins it; the whole list is sent. */
async function declare($: any, w: World, units: Record<string, unknown>[], extra: Record<string, unknown> = {}): Promise<any> {
  for (const u of units) {
    const at = w.units.findIndex(x => x.id === u.id)
    if (at >= 0) w.units[at] = u
    else w.units.push(u)
  }
  return $.tool.call({ tool: BOARD_TOOL_FULL_NAME, units: w.units, ...extra } as any)
}

/** The unit id `work` declares for a description: `u-` and its first word. */
function workId(description: string): string {
  return `u-${description.split(' ')[0]!.toLowerCase()}`
}

/** A generic worker: declares a sonnet unit labelled with the description (once), then spawns the sonnet worker named after it. */
async function work($: any, w: World, description: string, extra: Record<string, unknown> = {}) {
  const id = workId(description)
  if (!w.units.some(u => u.id === id)) await declare($, w, [unit(id, 'sonnet', { label: description.split(/\s+/).slice(0, 4).join(' ') })])
  return spawn($, description, { name: id, ...extra })
}

/** Workers that are not the orchestrator, by id. */
function workerIds(w: World): string[] {
  return Object.keys(boardOf(w).agents).filter(id => id !== 'main')
}

async function complete($: any, agentId: string | undefined, reason: 'answer' | 'error' | 'aborted', answer = 'done and dusted') {
  return $.turn.complete({ answer, durationMs: 10, isAborted: reason === 'aborted', turnId: `t-${agentId ?? 'main'}`, reason, ...(agentId ? { agentId } : {}) })
}

async function runCommand($: any) {
  return $.command.run({ command: 'board', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
}

const PANE_PROPS = (width: number) => ({
  title: 'Agent Board',
  isFocused: false,
  bodyColumns: width,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 80 },
  view: {},
})

const BAND_PROPS = { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns: 120, scroll: { offset: 0, bodyRows: 4 }, view: {} }

// ---------------------------------------------------------------- the AgentBoard tool

test('AgentBoard: accepts an update and answers one line', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Build the board', phase: 'design' } as any)
  // no task was open: task-1 is opened, so the answer carries its state block, then the tracked line
  const lines = r.result.split('\n')
  expect(lines[0]).toBe('board updated: task set, phase design')
  expect(lines[1]).toBe('task task-1 · open · Build the board')
  expect(lines[lines.length - 1]).toBe('tracked workers: none')
  // a later update that opens nothing answers one line, as before
  const again: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing' } as any)
  expect(again.result).toBe('board updated: phase executing | tracked workers: none')
  const b = boardOf(w)
  expect(b.task).toBe('Build the board')
  expect(b.phase).toBe('executing')
  expect(b.taskId).toBe('task-1')
})

test('AgentBoard: refuses bad input with the reason and leaves the board unchanged', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  const before = boardOf(w)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'lunch' } as any)
  expect(r.result).toBeUndefined()
  expect(r.deny).toMatch(/field "phase" must be one of analysis, design/)
  expect(boardOf(w)).toEqual(before)
})

test('AgentBoard: refuses any call from a subagent, board unchanged', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const before = boardOf(w)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design', agentId: 'agent-w1' } as any)
  expect(r.result).toBeUndefined()
  expect(r.deny).toBe('only the orchestrator updates the board')
  expect((boardOf(w)).phase).toBe(before.phase)
})

test('other tool calls pass through unchanged and set the last tool', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'old1' } as any)
  expect(r.result).toBe('ran')
  const b = boardOf(w)
  expect(boxOf(b, 'old1').lastTool).toBe('Bash')
  expect(boxOf(b, 'old1').tokensPartial).toBe(true)
})

test('a main-loop SendMessage to a worker by its call name points that arrow out', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Probe the code')
  await complete($, 'agent-probe', 'answer')
  await clock.advance(5000)
  const r: any = await $.tool.call({ tool: 'SendMessage', to: workId('Probe the code'), message: 'one more thing' } as any)
  expect(r.result).toBe('ran')
  const b = boardOf(w)
  expect(boxOf(b, 'agent-probe').flow).toEqual({ dir: 'out', at: T0 + 5000 })
  expect(boxOf(b, 'main').lastTool).toBe('SendMessage')
})

// ---------------------------------------------------------------- command and prompt section

test('/board toggles the pane: opened, closed, and waiting when not placed', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  let r: any = await runCommand($)
  expect(r.text).toBe('Agent Board opened.')
  expect(w.panes.map(p => p.id)).toEqual(['flowestra'])
  expect(liveOf(w).paneOpen).toBe(true)
  r = await runCommand($)
  expect(r.text).toBe('Agent Board closed.')
  expect(w.panes).toHaveLength(0)
  expect(liveOf(w).paneOpen).toBe(false)
  w.placeOnOpen = false
  r = await runCommand($)
  expect(r.text).toMatch(/once the terminal is wide enough/)
  expect(liveOf(w).paneOpen).toBe(true)
})

// Not raised here: a close the person makes (the engine's `ui.close` with
// origin `person`). A test's `$` carries no `ui.close` to raise it with; the
// plugin's ui.close hook that sets live.paneOpen false is exercised only in a
// session. /board's own close sets it (test above).

const composeInput = { model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] }

// The sections a main-loop render ends with, and the ids a teammate render ends with.
async function composeBoth($: any, on: any): Promise<{ main: any[]; teammate: string[] }> {
  engine(on, world())
  const main: any = await $.prompt.compose(composeInput as any)
  const teammate: any = await $.prompt.compose({ ...composeInput, traits: ['teammate'] } as any)
  return { main: main.sections, teammate: teammate.sections.map((s: any) => s.id) }
}

async function checkWorkflowSections($: any, on: any, mode: 'full' | 'light' | 'off') {
  const { main, teammate } = await composeBoth($, on)
  const ids = mode === 'off'
    ? ['intro', BOARD_PROMPT_SECTION.id, POLICY_SECTION_ID, DISCIPLINE_ID]
    : ['intro', WORKFLOW_SECTION_ID, BOARD_PROMPT_SECTION.id, POLICY_SECTION_ID, DISCIPLINE_ID]
  expect(main.map((s: any) => s.id)).toEqual(ids)
  if (mode !== 'off') expect(main[1].text).toBe(workflowText(mode))
  expect(teammate).toEqual(['intro'])
}

test('the prompt sections with no options: the workflow\'s (full), the board\'s, the policy\'s', async ($, on) => {
  await checkWorkflowSections($, on, 'full')
})

test('the prompt sections with workflow full', { options: { workflow: 'full' } }, async ($, on) => {
  await checkWorkflowSections($, on, 'full')
})

test('the prompt sections with workflow light', { options: { workflow: 'light' } }, async ($, on) => {
  await checkWorkflowSections($, on, 'light')
})

test('the prompt sections with workflow off', { options: { workflow: 'off' } }, async ($, on) => {
  await checkWorkflowSections($, on, 'off')
})

test('the prompt note: the policy section ends with the Opus-off note', { options: { opusWorkers: false } }, async ($, on) => {
  const { main } = await composeBoth($, on)
  const note = modelsNote(modelsFromOptions({ opusWorkers: false }))
  expect(note).toContain('Opus is switched off in the Flowestra settings')
  expect(main.filter((s: any) => s.id === POLICY_SECTION_ID)).toHaveLength(1)
  // the discipline section (0.18.0) comes after the policy's
  expect(main[main.length - 1].id).toBe(DISCIPLINE_ID)
  const policy = main.find((s: any) => s.id === POLICY_SECTION_ID)
  expect(policy.text.endsWith(note)).toBe(true)
})

test('opusWorkers false: the opus worker passing model opus is refused with the suffixed text; a plain spawn runs and records ranOn', { options: { opusWorkers: false } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('o1', 'opus')])
  expect(modelsFromOptions({ opusWorkers: false }).opus).toBe('sonnet')
  await expectRefused($, w, 'Draft the design', { name: 'o1', subagentType: workerType('opus'), model: 'opus' }, denyModelOverride('opus', 'sonnet', 'opus'), 'o1')
  expect(denyModelOverride('opus', 'sonnet', 'opus')).toContain('(Opus is switched off in the Flowestra settings)')
  w.spawnModel = SONNET
  const ok: any = await spawn($, 'Draft the design', { name: 'o1', subagentType: workerType('opus') })
  expect(ok).toEqual({ model: SONNET, agentId: 'agent-draft' })
  const box = boxOf(boardOf(w), 'agent-draft')
  expect(box.routed).toMatchObject({ tier: 'opus', ranOn: 'sonnet' })
  // the tracked line names the work's tier, then the model's
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('Draft the design [starting, opus on sonnet, unit o1')
})

test('opusWorkers and sonnetWorkers false: an opus unit is refused as unavailable', { options: { opusWorkers: false, sonnetWorkers: false } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('o1', 'opus')])
  const models = modelsFromOptions({ opusWorkers: false, sonnetWorkers: false })
  expect(models.opus).toBeNull()
  await expectRefused($, w, 'Draft the design', { name: 'o1', subagentType: workerType('opus') }, denyUnavailable('o1', 'opus', models), 'o1')
})

test('no options: a spawn records ranOn equal to its tier and the tracked line has no "on"', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'Write the module', { name: 's1' })
  expect(boxOf(boardOf(w), 'agent-write').routed).toMatchObject({ tier: 'sonnet', ranOn: 'sonnet' })
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('Write the module [starting, sonnet, unit s1')
})

// ---------------------------------------------------------------- lifecycle

test('spawn → step → step → complete builds the expected box; the spawn is not altered', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  const holder = { usage: null as ReturnType<typeof usage> | null }
  stepBottom(on, holder)
  await start($)
  await declare($, w, [unit('U1', 'sonnet', { label: 'Write state' })])

  const spawned: any = await spawn($, 'Write the state module please', { name: 'U1' })
  expect(spawned).toEqual({ model: SONNET, agentId: 'agent-write' })
  let b = boardOf(w)
  let one = boxOf(b, 'agent-write')
  expect(one.status).toBe('starting')
  expect(one.label).toBe('Write the state module')
  expect(one.model).toBe(SONNET) // the resolved model, not the alias asked
  expect(one.unitId).toBe('U1')
  expect(one.name).toBe('U1')
  expect(one.briefChars).toBe(brief(`Write the state module please ${'x'.repeat(420)}`).length)
  expect(one.flow).toEqual({ dir: 'out', at: T0 })

  await clock.advance(1000)
  await $.turn.start({ text: 'go', turnId: 't-agent-write', agentId: 'agent-write' })
  expect(boxOf(boardOf(w), 'agent-write').status).toBe('running')

  holder.usage = usage(4, 100, 30_000, 2_000)
  const first = await step($, on, 'agent-write', null, 0)
  expect(first.chunks).toEqual([{ kind: 'text', ref: 0, index: 0, text: 'hi' }]) // the stream passes untouched
  expect(first.result.usage).toEqual(holder.usage)
  holder.usage = usage(0, 131, 277, 927)
  await step($, on, 'agent-write', null, 1)

  await clock.advance(2000)
  const done: any = await complete($, 'agent-write', 'answer', 'report'.repeat(10))
  expect(done).toEqual({ text: '' })
  b = boardOf(w)
  one = boxOf(b, 'agent-write')
  expect(one.status).toBe('done')
  expect(one.tokens).toEqual({ input: 4, output: 231, cacheRead: 30_277, cacheWrite: 2_927, requests: 2 })
  // the three numbers the box shows: new = input + cache writes, cached = cache reads, out
  expect(one.tokens!.input + one.tokens!.cacheWrite).toBe(4 + 2_000 + 0 + 927)
  expect(one.tokens!.cacheRead).toBe(30_000 + 277)
  expect(one.tokens!.output).toBe(100 + 131)
  expect(one.flow).toEqual({ dir: 'in', at: T0 + 3000 })
  expect(one.resultChars).toBe(60)
  expect(one.endedAt).toBe(T0 + 3000)
  expect(w.listCalls).toBeGreaterThanOrEqual(3) // session start, spawn, complete
})

test('the pane opens itself on the spawn that starts a burst, not on later ones', async ($, on) => {
  const w = world({ placeOnOpen: false })
  engine(on, w)
  await start($)
  await work($, w, 'First worker')
  expect(w.opens).toBe(1)
  expect(liveOf(w).paneOpen).toBe(true)
  // closed during the burst (by /board here; a person's close mark cannot be raised in a test): stays closed
  await runCommand($)
  expect(liveOf(w).paneOpen).toBe(false)
  await work($, w, 'Second worker')
  expect(w.opens).toBe(1)
  // the burst ends; the next spawn starts a new one
  await complete($, 'agent-first', 'answer')
  await complete($, 'agent-second', 'answer')
  await work($, w, 'Third worker')
  expect(w.opens).toBe(2)
})

test('a step from an unknown agent creates a partial box; a null usage adds nothing', async ($, on) => {
  const w = world()
  engine(on, w)
  const holder = { usage: usage(1, 2, 3, 4) as ReturnType<typeof usage> | null }
  stepBottom(on, holder)
  await start($)
  await step($, on, 'old7', null)
  let one = boxOf(boardOf(w), 'old7')
  expect(one.tokensPartial).toBe(true)
  expect(one.status).toBe('running')
  expect(one.tokens).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 1 })
  holder.usage = null
  const r = await step($, on, 'old7', null, 1)
  expect(r.result.usage).toBeNull()
  one = boxOf(boardOf(w), 'old7')
  expect(one.tokens).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, requests: 1 })
  // the orchestrator's steps (no agentId) land in the main box
  holder.usage = usage(10, 20, 30, 40)
  await step($, on, undefined, null)
  expect(boxOf(boardOf(w), 'main').tokens?.requests).toBe(1)
})

test('a failing bookkeeping step still hands on what next gave', async ($, on) => {
  const w = world()
  engine(on, w)
  const holder = { usage: usage(1, 1, 1, 1) as ReturnType<typeof usage> | null }
  stepBottom(on, holder)
  await start($)
  // every state write fails from here on: the reducers' results cannot be stored
  w.failWrites = true
  const r: any = await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  expect(r.result).toBe('ran')
  const s: any = await work($, w, 'Broken bookkeeping run')
  expect(s).toEqual({ model: SONNET, agentId: 'agent-broken' })
  expect(await $.turn.start({ text: 'go', turnId: 't1', agentId: 'agent-broken' })).toEqual({ turnId: 't1' })
  const st = await step($, on, 'agent-broken', null)
  expect(st.chunks).toHaveLength(1)
  expect((st.result as any).usage).toEqual(holder.usage)
  expect(await complete($, 'agent-broken', 'answer')).toEqual({ text: '' })
})

test('a failed and a stopped worker; the list status wins on reconcile', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Fail this one')
  await work($, w, 'Stop this one')
  await work($, w, 'Kill this one')
  await complete($, 'agent-fail', 'error')
  await complete($, 'agent-stop', 'aborted')
  w.list = [{ id: 'agent-kill', description: 'Kill this one', type: 'general-purpose', status: 'killed' }]
  await complete($, undefined, 'answer') // any turn.complete reconciles
  const b = boardOf(w)
  expect(boxOf(b, 'agent-fail').status).toBe('failed')
  expect(boxOf(b, 'agent-fail').reason).toBe('error')
  expect(boxOf(b, 'agent-stop').status).toBe('stopped')
  expect(boxOf(b, 'agent-kill').status).toBe('stopped')
  expect(boxOf(b, 'main').status).toBe('waiting')
})

test('session start keeps a board already loaded and adds agents from the list', async ($, on) => {
  const w = world({ list: [{ id: 'early', description: 'Started before the board', type: 'Explore', status: 'running' }] })
  engine(on, w)
  await start($)
  const b = boardOf(w)
  expect(b.loadedAt).toBe(T0)
  expect(boxOf(b, 'early').label).toBe('Started before the board')
  expect(boxOf(b, 'early').tokensPartial).toBe(true)
})

test('/clear resets the board', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Old task', phase: 'executing' } as any)
  await work($, w, 'Some worker')
  await clock.advance(7000)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as any)
  const b = boardOf(w)
  expect(b.task).toBeNull()
  expect(b.phase).toBeNull()
  expect(b.order).toEqual([])
  expect(b.loadedAt).toBe(T0 + 7000)
})

// ---------------------------------------------------------------- the clock

test('the clock ticks once a second while something runs, reconciles every fifth tick, and stops itself', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Tick worker')
  const callsAfterSpawn = w.listCalls
  await clock.advance(1000)
  expect(liveOf(w).now).toBe(T0 + 1000)
  await clock.advance(3000)
  expect(liveOf(w).now).toBe(T0 + 4000)
  expect(w.listCalls).toBe(callsAfterSpawn)
  await clock.advance(1000)
  expect(w.listCalls).toBe(callsAfterSpawn + 1)
  // the list says it finished: the fifth-tick reconcile marks it done, its card
  // lingers two seconds, and the tick that sees it gone stops the clock
  w.list = [{ id: 'agent-tick', description: 'Tick worker', type: 'general-purpose', status: 'completed' }]
  await clock.advance(5000)
  expect(boxOf(boardOf(w), 'agent-tick').status).toBe('done')
  await clock.advance(2000)
  const stoppedAt = liveOf(w).now
  expect(stoppedAt).toBe(T0 + 12_000)
  await clock.advance(10_000)
  expect(liveOf(w).now).toBe(stoppedAt)
  // the next lifecycle event starts it again
  await work($, w, 'Again worker')
  await clock.advance(2000)
  expect(liveOf(w).now).toBe(stoppedAt + 12_000)
  expect(w.animWrites).toBe(0)
})

/** The flow Client's props in a mounted terminal pane. */
async function flowOf(ui: any): Promise<FlowProps> {
  const flow = await ui.find({ type: 'Client', key: 'agent-flow' })
  if (!flow) throw new Error('no agent-flow Client in the pane')
  return flow.props.props as FlowProps
}

/** The worker cards handed to the flow module. */
async function workerCards(ui: any): Promise<RowCard[]> {
  return (await flowOf(ui)).workers
}

test('after the last worker completes, the clock keeps going until its card has left the row, then stops', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Last worker')
  const ui = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  await clock.advance(3000)
  await complete($, 'agent-last', 'answer')
  // a finished Sonnet card is held until its verdict (B3.3): checked here, so it lingers and goes
  await declare($, w, [unit(workId('Last worker'), 'sonnet', { label: 'Last worker', verdict: 'accepted' })])
  let cards = await workerCards(ui)
  expect(cards.map(c => c.id)).toEqual(['agent-last'])
  expect(cards[0]!.status).toBe('done')
  await clock.advance(1000)
  expect(liveOf(w).now).toBe(T0 + 4000)
  expect((await workerCards(ui)).map(c => c.id)).toEqual(['agent-last'])
  await clock.advance(2000)
  expect(liveOf(w).now).toBe(T0 + 5000) // the last tick, two seconds after the end, is written too
  expect(await workerCards(ui)).toEqual([])
  const writes = w.liveWrites
  await clock.advance(5000)
  expect(w.liveWrites).toBe(writes) // the clock has stopped
  expect(w.animWrites).toBe(0)
  await ui.unmount()
})

test('a failed worker lingers in the row for eight seconds, then the clock stops', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Fail worker')
  const ui = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  await complete($, 'agent-fail', 'error')
  await clock.advance(7000)
  const cards = await workerCards(ui)
  expect(cards.map(c => c.id)).toEqual(['agent-fail'])
  expect(cards[0]!.status).toBe('failed')
  await clock.advance(2000)
  expect(await workerCards(ui)).toEqual([])
  const writes = w.liveWrites
  await clock.advance(5000)
  expect(w.liveWrites).toBe(writes)
  await ui.unmount()
})

// ---------------------------------------------------------------- drawing

test('the pane: the flow module with its props on the terminal, the still flow on desktop', async ($, on) => {
  const holder = { usage: usage(1_000, 3_100, 35_800, 400, SONNET) as ReturnType<typeof usage> | null }
  const w = world()
  engine(on, w)
  stepBottom(on, holder)
  await start($)
  await declare($, w, [unit('U1', 'sonnet', { label: 'Write state' })], { task: 'Build the board', phase: 'executing', wave: 1 })
  await spawn($, 'Write the state module', { name: 'U1' })
  await spawn($, 'Help the writer', { subagentType: 'workflow-subagent', workflow: { runId: 'wf_1', agentIndex: 1 } }) // a workflow agent: no unit needed, marked ungated
  await work($, w, 'Gone worker')
  await complete($, 'agent-gone', 'answer')
  await $.turn.start({ text: 'go', turnId: 't', agentId: 'agent-write' })
  await step($, on, 'agent-write', null)

  // terminal: the Client keyed agent-flow, its props the flow's texts
  let ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  expect((await ui.find({ key: 'header' }))?.text).toBe('task task-1 · Build the board')
  const client = await ui.find({ type: 'Client', key: 'agent-flow' })
  expect(client).toBeDefined()
  expect(String(client.props.module)).toMatch(/flow\.client\.tsx$/)
  expect(client.props.width).toBe(96)
  expect(await ui.find({ type: 'Client', key: 'agent-row' })).toBeUndefined()
  const flow = await flowOf(ui)
  expect(flow.workers.map(c => c.id)).toEqual(['agent-write', 'agent-help', 'agent-gone']) // the done one still lingers
  expect(flow.workers[0]).toEqual(
    expect.objectContaining({ label: 'Write the state module', status: 'running', tokens: 'in 37.2k out 3.1k', selected: false, model: 'Sonnet 5.5 · implement', row: 'workers', tier: 'sonnet', warn: false }),
  )
  expect(flow.workers[2]!.status).toBe('done')
  expect(flow.plan).toEqual({ title: 'PLAN · executing · wave 1', done: 1, total: 2, counts: 'running 2  failed 0  queued 0' }) // U1 and Gone worker's unit
  expect(flow.delegate).toBe('delegate to workers · Sonnet 5.5')
  expect(flow.workers[1]).toEqual(expect.objectContaining({ tier: 'sonnet', warn: true, model: 'Sonnet 5.5 · ungated: workflow' })) // a workflow agent: no unit
  expect(flow.leads).toEqual([]) // no Haiku worker: no leads row
  expect(flow.leadsLabel).toBe('')
  expect(flow.feed).toBe('')
  expect('back' in flow).toBe(false)
  expect(await ui.find({ key: 'still-flow' })).toBeUndefined() // the view drew no still flow
  // the session log: three spawns, one end and the phase, newest four shown
  const log = await ui.find({ key: 'log' })
  expect(log?.text).toMatch(/session log/)
  expect(log?.text).toMatch(/Gone worker\s+done/)
  await ui.unmount()

  // desktop: no Client; the view draws the still flow itself
  ui = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'desktop', props: PANE_PROPS(96) })
  expect((await ui.find({ key: 'header' }))?.text).toBe('task task-1 · Build the board')
  expect(await ui.find({ type: 'Client' })).toBeUndefined()
  expect(await ui.find({ key: 'still-flow' })).toBeDefined()
  const card = await ui.find({ key: 'slot-agent-write' })
  expect(card?.text).toMatch(/Write the state module/)
  expect(card?.text).toMatch(/in 37\.2k out 3\.1k/)
  expect((await ui.find({ key: 'slot-agent-help' }))?.text).toMatch(/Help the writer/)
  // pressing a still card selects it, as a post from the flow module does
  await ui.press({ key: 'card-agent-help' })
  expect(w.ui?.selected).toBe('agent-help')
  expect((await ui.find({ key: 'detail' }))?.text).toMatch(/ungated \(workflow\): no unit, tier or audit line was checked/)
  await ui.press({ key: 'card-agent-help' })
  expect(w.ui?.selected).toBeNull()
  await ui.unmount()
})

test('the lead box: waiting with no events, running while the main loop works, waiting again when its turn ends', async ($, on) => {
  const holder = { usage: usage(1_000, 3_100, 35_800, 400) as ReturnType<typeof usage> | null }
  const w = world()
  engine(on, w)
  stepBottom(on, holder)
  await start($)
  const mount = () => $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  let ui: any = await mount()
  expect((await flowOf(ui)).lead).toEqual({ title: 'Orchestrator · main session', running: false, line: 'no events yet', tokens: 'tokens n/a' })
  expect((await ui.find({ key: 'status' }))?.text).toMatch(/^lead \[waiting\] {3}workers \[0\/0\] {3}phase \[not set\]$/)
  await ui.unmount()

  // a step from the main loop with no turn start: running, its model shown
  await step($, on, undefined, null)
  ui = await mount()
  expect((await flowOf(ui)).lead).toEqual({ title: 'Haiku 4.5 · main session', running: true, line: 'thinking', tokens: 'in 37.2k out 3.1k' })
  expect((await ui.find({ key: 'legend' }))?.text).toBe('■ Haiku 4.5 · lead')
  expect((await ui.find({ key: 'status' }))?.text).toMatch(/^lead \[working\]/)
  await ui.unmount()

  // the turn completes: waiting again
  await complete($, undefined, 'answer')
  ui = await mount()
  expect((await flowOf(ui)).lead).toMatchObject({ running: false, line: 'waiting' })
  await ui.unmount()
})

test('the pane height: the plan box and the session log by exact row accounting', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  const mount = (rows: number) =>
    $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: { ...PANE_PROPS(96), scroll: { offset: 0, bodyRows: rows } } })
  // no card: 10 fixed rows (nav, header, legend, spacer, lead box, status line); the plan box 6;
  // the log holds the one phase entry: the full log needs 4 rows, the compact one 1.
  // Under 16 the plan box is left out and its rows go to the log.
  for (const [rows, plan, log] of [
    [10, false, 'none'],
    [11, false, 'compact'],
    [13, false, 'compact'],
    [14, false, 'full'],
    [15, false, 'full'],
    [16, true, 'none'],
    [17, true, 'compact'],
    [19, true, 'compact'],
    [20, true, 'full'],
  ] as const) {
    const ui: any = await mount(rows)
    expect((await flowOf(ui)).plan !== null).toBe(plan)
    expect((await ui.find({ key: 'log' })) !== undefined).toBe(log === 'full')
    expect((await ui.find({ key: 'log-compact' })) !== undefined).toBe(log === 'compact')
    expect(await ui.find({ key: 'status' })).toBeDefined()
    await ui.unmount()
  }
})

test('the status line ends with the phase: no cost, even with a stored earlier live value (live-1)', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  w.oldLive = true
  await start($)
  await work($, w, 'Cost worker')
  await clock.advance(5000)
  for (const surface of SURFACES) {
    const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface, props: PANE_PROPS(96) })
    expect((await ui.find({ key: 'status' }))?.text).toMatch(/^lead \[waiting\] {3}workers \[1\/1\] {3}phase \[executing\]$/)
    await ui.unmount()
  }
})

test('a board stored by the earlier shape (board-1) is declined: the pane draws an empty board', async ($, on) => {
  on('state.get', (_: any, e: any) =>
    e.key === 'board'
      ? { value: { value: { shape: 'board-1', value: { task: 'stale', phase: 'design', wave: null, units: [], agents: {}, order: [], loadedAt: 5, note: null } }, version: 1 } }
      : { value: { value: undefined, version: 0 } },
  )
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface, props: PANE_PROPS(80) })
    expect((await ui.find({ key: 'header' }))?.text).toBe('no task declared')
    expect(await ui.find({ key: 'log' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the band shows only while the pane is not placed and the board has a phase or a worker', async ($, on) => {
  const w = world({ placeOnOpen: false })
  engine(on, w)
  on('ui.render', (_: any, e: any) => {
    const { Text } = _.ui.resolve(e)
    return <Text>engine</Text>
  })
  await start($)
  const band = async (surface: (typeof SURFACES)[number]) => {
    const ui = await $.ui.mount({ plugin: 'flowestra', component: 'AbovePrompt', requestId: 'band', surface, props: BAND_PROPS })
    const found = await ui.find({ key: 'band' })
    await ui.unmount()
    return found?.text ?? null
  }
  for (const surface of SURFACES) expect(await band(surface)).toBeNull() // empty board
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  for (const surface of SURFACES) expect(await band(surface)).toMatch(/^Agent Board {2}task-1 {2}\[design\]/) // no pane at all; the band opens with the task id
  await work($, w, 'Band worker') // opens the pane, unplaced
  for (const surface of SURFACES) expect(await band(surface)).toMatch(/● 1\/1 running/)
  for (const p of w.panes) p.isPlaced = true
  for (const surface of SURFACES) expect(await band(surface)).toBeNull()
})

test('the band does not read detail, ui or the log, and its drawing does not change when only the selection changes', async ($, on) => {
  const w = world({ placeOnOpen: false })
  engine(on, w)
  const reads = w.reads // the engine's state.get records every key read
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  await work($, w, 'Band worker') // opens the pane unplaced: the band draws
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'flowestra', component: 'AbovePrompt', requestId: 'band', surface, props: BAND_PROPS })
    const first = await ui.drawn()
    reads.length = 0
    await ui.redraw()
    expect(reads).toContain('board') // the band's own reads are seen here
    expect(reads.filter(k => k === 'detail' || k === 'ui' || k === 'log')).toEqual([])
    const pane = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
    reads.length = 0
    await pane.redraw()
    expect(reads).toContain('log') // the pane reads the log, so a new entry redraws it
    await pane.post({ select: 'agent-band' }, { in: 'agent-flow' })
    expect(w.ui?.selected).toBe('agent-band')
    await pane.post({ select: 'agent-band' }, { in: 'agent-flow' })
    await pane.unmount()
    expect(await ui.drawn()).toEqual(first)
    await ui.unmount()
  }
})

// ---------------------------------------------------------------- selection

test('a post of { select } from the flow selects that card and a second clears it; anything else changes nothing', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Pick worker', { prompt: brief('Read the files and report back.') })
  await work($, w, 'Other worker')
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  expect(await ui.find({ key: 'detail' })).toBeUndefined()

  await ui.post({ select: 'agent-pick' }, { in: 'agent-flow' })
  expect(w.ui).toEqual({ selected: 'agent-pick', tab: 'board', scope: 'task' })
  const cards = await workerCards(ui)
  expect(cards.find(c => c.id === 'agent-pick')?.selected).toBe(true)
  expect(cards.find(c => c.id === 'agent-other')?.selected).toBe(false)
  const strip = await ui.find({ key: 'detail' })
  expect(strip?.text).toMatch(/Pick worker/)
  expect(strip?.text).toMatch(/Read the files and report back\./)

  await ui.post({ select: 'agent-pick' }, { in: 'agent-flow' })
  expect(w.ui).toEqual({ selected: null, tab: 'board', scope: 'task' })
  expect(await ui.find({ key: 'detail' })).toBeUndefined()

  // another card selected; then posts that name no worker, or carry other data, leave it be
  await ui.post({ select: 'agent-other' }, { in: 'agent-flow' })
  expect(w.ui).toEqual({ selected: 'agent-other', tab: 'board', scope: 'task' })
  for (const data of [{ select: 'agent-nobody' }, { select: 'main' }, { select: '' }, { select: 3 }, { pick: 'agent-pick' }, 'agent-pick', ['agent-pick'], null]) {
    await ui.post(data as any, { in: 'agent-flow' })
    expect(w.ui).toEqual({ selected: 'agent-other', tab: 'board', scope: 'task' })
  }
  expect(w.animWrites).toBe(0)
  await ui.unmount()
})

test('a selected card loses its selection once it has left the row', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Keep worker')
  await work($, w, 'Sel worker')
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  await ui.post({ select: 'agent-sel' }, { in: 'agent-flow' })
  expect(w.ui?.selected).toBe('agent-sel')
  await complete($, 'agent-sel', 'answer')
  await declare($, w, [unit(workId('Sel worker'), 'sonnet', { label: 'Sel worker', verdict: 'accepted' })]) // checked: not held
  await clock.advance(1000)
  expect(w.ui?.selected).toBe('agent-sel') // still lingering in the row
  await clock.advance(2000)
  expect(w.ui?.selected).toBeNull()
  expect((await workerCards(ui)).map(c => c.id)).toEqual(['agent-keep'])
  expect(await ui.find({ key: 'detail' })).toBeUndefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- the session log

test('every board write is compared: a spawn, an end and a phase change are logged at their time', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  expect(logOf(w).entries).toEqual([]) // the first load is not logged
  await clock.advance(1000)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Log it', phase: 'executing', wave: 1 } as any)
  await clock.advance(1000)
  await work($, w, 'Write the log module')
  await clock.advance(2000)
  await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'agent-write' } as any) // not logged
  await clock.advance(121_000)
  await complete($, 'agent-write', 'answer')
  await clock.advance(1000)
  await work($, w, 'Break things')
  await complete($, 'agent-break', 'error')
  await work($, w, 'Stop things')
  await complete($, 'agent-stop', 'aborted')
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing', wave: 2 } as any) // the same phase: not logged
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'testing' } as any)
  expect(logOf(w).entries).toEqual([
    { at: T0 + 1000, kind: 'phase', who: 'lead', text: 'task task-1 opened' }, // opening a task logs that, not its phase
    { at: T0 + 2000, kind: 'spawned', who: 'Write the log module', text: 'spawned · Sonnet 5.5 · implement' },
    { at: T0 + 2000, kind: 'audit', who: 'Write the log module', text: AUDIT.sonnet },
    { at: T0 + 125_000, kind: 'done', who: 'Write the log module', text: 'done · 2m 03s · draft' },
    { at: T0 + 126_000, kind: 'spawned', who: 'Break things', text: 'spawned · Sonnet 5.5 · implement' },
    { at: T0 + 126_000, kind: 'audit', who: 'Break things', text: AUDIT.sonnet },
    { at: T0 + 126_000, kind: 'failed', who: 'Break things', text: 'failed: error' },
    { at: T0 + 126_000, kind: 'spawned', who: 'Stop things', text: 'spawned · Sonnet 5.5 · implement' },
    { at: T0 + 126_000, kind: 'audit', who: 'Stop things', text: AUDIT.sonnet },
    { at: T0 + 126_000, kind: 'stopped', who: 'Stop things', text: 'stopped · 0s' },
    { at: T0 + 126_000, kind: 'phase', who: 'lead', text: 'phase → testing' },
  ])
})

test('a worker the list reports ended is logged by the reconcile that sees it', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Listed worker')
  w.list = [{ id: 'agent-listed', description: 'Listed worker', type: 'general-purpose', status: 'completed' }]
  await clock.advance(5000) // the fifth tick reconciles
  expect(logOf(w).entries.map(e => `${e.kind}:${e.who}`)).toEqual(['phase:lead', 'spawned:Listed worker', 'audit:Listed worker', 'phase:lead', 'done:Listed worker'])
  expect(logOf(w).entries[0]!.text).toBe('task task-1 opened') // work() declared its unit: task-1 opened
  expect(logOf(w).entries[4]!.at).toBe(T0 + 5000)
})

test('a log that cannot be written never loses the board update', async ($, on) => {
  const w = world({ failLogWrites: true })
  engine(on, w)
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  expect(r.result).toMatch(/^board updated/)
  expect(boardOf(w).phase).toBe('design')
  const s: any = await work($, w, 'Unlogged worker')
  expect(s).toEqual({ model: SONNET, agentId: 'agent-unlogged' })
  expect(boxOf(boardOf(w), 'agent-unlogged').status).toBe('starting')
  await complete($, 'agent-unlogged', 'answer')
  expect(boxOf(boardOf(w), 'agent-unlogged').status).toBe('done')
  expect(w.log).toBeNull()
})

test('/clear empties the log and the reset itself is not logged', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing' } as any)
  await work($, w, 'Clear worker')
  expect(logOf(w).entries.map(e => e.kind)).toEqual(['phase', 'spawned', 'audit']) // the phase entry is "task task-1 opened"
  await clock.advance(1000)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as any)
  expect(w.log).toEqual({ entries: [] })
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  expect(await ui.find({ key: 'log' })).toBeUndefined()
  await ui.unmount()
})

test('two board writes for one new agent fired at once leave exactly one spawned entry', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit(workId('Race worker'))])
  // the subagent's turn.start races the spawn hook's bookkeeping: neither awaits the other,
  // and the turn.start's board write is held in flight while the spawn runs
  let release: () => void = () => undefined
  w.boardGate = new Promise<void>(r => (release = r))
  const turn: Promise<any> = $.turn.start({ text: 'go', turnId: 't-agent-race', agentId: 'agent-race' })
  await clock.settle()
  const spawned: Promise<any> = spawn($, 'Race worker', { name: workId('Race worker') })
  await clock.settle()
  release()
  expect(await turn).toEqual({ turnId: 't-agent-race' })
  expect(await spawned).toEqual({ model: SONNET, agentId: 'agent-race' })
  expect(logOf(w).entries.filter(e => e.kind === 'spawned')).toEqual([
    { at: T0, kind: 'spawned', who: 'Race worker', text: 'spawned · Sonnet 5.5 · implement' },
  ])
  expect(boxOf(boardOf(w), 'agent-race').label).toBe('Race worker')
})

test('a board write that fails does not stop a later event from updating the board', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  // a failing state.set hook is skipped by the kit, so a write cannot be made to fail;
  // a stored board with no units list makes the spawn's reducer throw inside its link instead
  w.corruptBoard = true
  const s: any = await spawn($, 'Lost worker', { name: 'L1' }) // the gate fails open on the corrupt board
  expect(s).toEqual({ model: SONNET, agentId: 'agent-lost' })
  expect(w.board?.agents['agent-lost']).toBeUndefined() // the link failed: nothing stored
  w.corruptBoard = false
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'agent-later' } as any)
  expect(boxOf(boardOf(w), 'agent-later').lastTool).toBe('Bash')
})

test('a resumed spawn keeps a box\'s partial counts; a fresh spawn over a placeholder does not', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  // an earlier event made partial boxes for both
  await $.tool.call({ tool: 'Read', file_path: '/a', agentId: 'agent-resumed' } as any)
  await $.tool.call({ tool: 'Read', file_path: '/b', agentId: 'agent-fresh' } as any)
  expect(boxOf(boardOf(w), 'agent-resumed').tokensPartial).toBe(true)
  await spawn($, 'Resumed worker', { resume: { agentId: 'agent-resumed' } }) // a resume passes the gate
  await work($, w, 'Fresh worker')
  expect(boxOf(boardOf(w), 'agent-resumed').tokensPartial).toBe(true)
  expect(boxOf(boardOf(w), 'agent-fresh').tokensPartial).toBe(false)
})

// ---------------------------------------------------------------- detail

test('a spawn stores the brief, cut to 600 characters', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Brief worker', { prompt: brief('b'.repeat(900)) })
  await work($, w, 'Short worker', { prompt: brief('  do it  ') })
  const d = detailOf(w)
  expect(d.agents['agent-brief']).toEqual({ brief: brief('b'.repeat(900)).slice(0, 600), briefCut: true, tools: [] })
  expect(d.agents['agent-short']).toEqual({ brief: brief('  do it  ').trim(), briefCut: false, tools: [] })
})

test('a worker tool call is a run while next is pending and gone afterwards; next passes through', async ($, on) => {
  const w = world()
  let release: () => void = () => undefined
  let fail = false
  // registered before the engine's catch-all tool.call, so it is the one that answers Bash
  on('tool.call', { tool: 'Bash' }, async () => {
    await new Promise<void>(r => (release = r))
    if (fail) throw new Error('bash broke')
    return { result: 'slow ran' }
  })
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Tool worker')
  await clock.advance(2000)

  const pending: Promise<any> = $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'agent-tool' } as any)
  await clock.settle()
  let entry = detailOf(w).agents['agent-tool']!
  expect(entry.tools).toHaveLength(1)
  expect(entry.tools[0]!.tool).toBe('Bash')
  expect(entry.tools[0]!.startedAt).toBe(T0 + 2000)
  expect(entry.tools[0]!.id.length).toBeGreaterThan(0)
  await clock.advance(500)
  release()
  expect(await pending).toEqual({ result: 'slow ran' })
  entry = detailOf(w).agents['agent-tool']!
  expect(entry.tools).toEqual([])

  // next throws: the same error comes out, and the run is still removed. (The kit
  // skips a hook beneath that throws, so next(e) rejects with its own HooksError:
  // that rejection is what must reach the caller unchanged.)
  fail = true
  const thrown: Promise<any> = $.tool.call({ tool: 'Bash', command: 'false', agentId: 'agent-tool' } as any)
  await clock.settle()
  expect(detailOf(w).agents['agent-tool']!.tools).toHaveLength(1)
  release()
  let error: unknown = null
  try {
    await thrown
  } catch (err) {
    error = err
  }
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toMatch(/no implementation for tool\.call/)
  expect(detailOf(w).agents['agent-tool']!.tools).toEqual([])
})

test('a turn completing clears the worker runs', async ($, on) => {
  const w = world()
  on('tool.call', { tool: 'Bash' }, () => new Promise(() => undefined)) // never answers; before the engine's catch-all
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Busy worker')
  $.tool.call({ tool: 'Bash', command: 'sleep 100', agentId: 'agent-busy' } as any).catch(() => undefined)
  await clock.settle()
  expect(detailOf(w).agents['agent-busy']!.tools).toHaveLength(1)
  await clock.advance(3000)
  await complete($, 'agent-busy', 'answer')
  expect(detailOf(w).agents['agent-busy']!.tools).toEqual([])
})

test('/clear empties detail and ui and stops the clock; nothing is ever written under anim', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await work($, w, 'Clear worker')
  await $.tool.call({ tool: 'Read', file_path: '/a', agentId: 'agent-clear' } as any)
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  await ui.post({ select: 'agent-clear' }, { in: 'agent-flow' })
  await ui.unmount()
  await clock.advance(1000)
  expect(Object.keys(detailOf(w).agents)).toEqual(['agent-clear'])
  expect(w.ui).toEqual({ selected: 'agent-clear', tab: 'board', scope: 'task' })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as any)
  expect(w.detail).toEqual({ agents: {} })
  expect(w.ui).toEqual({ selected: null, tab: 'board', scope: 'task' })
  const writes = w.liveWrites
  await clock.advance(3000)
  expect(w.liveWrites).toBe(writes) // the clock stopped with it
  expect(w.animWrites).toBe(0)
})


// ---------------------------------------------------------------- the Model Routing Policy: workers and offers

test('session start registers the three tier workers and the two lead types', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  expect(w.registered).toEqual([WORKER_NAMES.haiku, WORKER_NAMES.sonnet, WORKER_NAMES.opus, LEAD_NAMES.sonnet, LEAD_NAMES.opus])
})

/** What the model is offered of one agent type. */
async function offer($: any, agent: string): Promise<any> {
  return $.agent.offer({ agent, description: `the ${agent} agent`, source: 'built-in', provider: { plugin: 'engine', tier: 'core' } })
}

test('agent.offer hides Explore, Plan, general-purpose, claude, web-fetch and claude-code-guide, and no tier worker', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  expect(REFUSED_BUILTINS).toEqual(['Explore', 'Plan', 'general-purpose', 'claude', 'web-fetch', 'claude-code-guide'])
  for (const agent of REFUSED_BUILTINS) expect(await offer($, agent)).toEqual({ isOffered: false })
  expect(await offer($, 'web-fetch')).toEqual({ isOffered: false })
  expect(await offer($, 'claude-code-guide')).toEqual({ isOffered: false })
  for (const t of ['haiku', 'sonnet', 'opus'] as const) expect(await offer($, workerType(t))).toEqual({ isOffered: true })
  expect(await offer($, 'statusline-setup')).toEqual({ isOffered: true })
  expect(await offer($, 'my-plugin:helper')).toEqual({ isOffered: true })
})

// ---------------------------------------------------------------- the spawn gate

/** One refusal through the real hook: the exact text, next not called, nothing on the board, the log entry. */
async function expectRefused($: any, w: World, description: string, extra: Record<string, unknown>, reason: string, who: string) {
  const calls = w.spawnCalls
  const before = workerIds(w)
  const logged = logOf(w).entries.length
  const r: any = await spawn($, description, extra)
  expect(r).toEqual({ deny: reason })
  expect(w.spawnCalls).toBe(calls)
  expect(workerIds(w)).toEqual(before)
  expect(logOf(w).entries.slice(logged)).toEqual([{ at: T0, kind: 'audit', who: 'lead', text: `spawn refused: ${who}` }])
}

test('the gate refuses the built-in types the tier workers replace', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  for (const type of REFUSED_BUILTINS) {
    await expectRefused($, w, 'Look around here', { subagentType: type, name: 's1' }, denyBuiltin(type), 's1')
  }
})

test('the gate refuses a call no declared unit covers, named or not', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await expectRefused($, w, 'Find call sites', { name: 'x1' }, denyUndeclared('x1'), 'x1')
  await expectRefused($, w, 'Poke around', {}, denyUndeclared(null), 'Poke around')
  // a unit with no tier (one the orchestrator carries out itself) covers nothing
  await declare($, w, [{ id: 'd1', label: 'By hand', wave: 1, declared: 'pending' }])
  await expectRefused($, w, 'By hand', { name: 'd1' }, denyUndeclared('d1'), 'd1')
  await expectRefused($, w, 'By hand', {}, denyUndeclared(null), 'By hand')
})

test('the gate refuses the wrong tier worker, a model override, and another type without the unit\'s model', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('h1', 'haiku'), unit('s1', 'sonnet')])
  await expectRefused($, w, 'Find call sites', { name: 'h1' }, denyWrongWorker('h1', 'haiku', 'sonnet'), 'h1')
  await expectRefused($, w, 'Write the module', { name: 's1', model: 'opus' }, denyModelOverride('sonnet', 'sonnet', 'opus'), 's1')
  await expectRefused($, w, 'Write the module', { name: 's1', subagentType: 'my-plugin:helper' }, denyNoModel('s1', 'sonnet', 'sonnet'), 's1')
  await expectRefused($, w, 'Write the module', { name: 's1', subagentType: 'my-plugin:helper', model: 'haiku' }, denyNoModel('s1', 'sonnet', 'sonnet'), 's1')
  // the same model as the worker's own, and another type naming the unit's tier, go through
  expect(await spawn($, 'Write the module', { name: 's1', model: 'sonnet' })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(await spawn($, 'Help with module', { name: 's1', subagentType: 'my-plugin:helper', model: 'sonnet' })).toEqual({ model: SONNET, agentId: 'agent-help' })
  expect(w.spawnCalls).toBe(2)
})

test('the gate refuses a rejected unit, a barred kind and a third run at one tier', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  // h3 is declared before locate is barred at haiku; r1 and r2 are rejected
  await declare($, w, [unit('h3', 'haiku'), unit('r1', 'haiku', { verdict: 'rejected' })])
  await expectRefused($, w, 'Redo the search', { name: 'r1', subagentType: workerType('haiku') }, denyRejected('r1'), 'r1')
  await declare($, w, [unit('r2', 'haiku', { verdict: 'rejected' })])
  await expectRefused($, w, 'Search once more', { name: 'h3', subagentType: workerType('haiku') }, denyBarred('haiku', 'locate', 2), 'h3')
  // a sonnet unit runs twice at sonnet, then is refused
  await declare($, w, [unit('s1')])
  expect((await spawn($, 'One try', { name: 's1' })).agentId).toBe('agent-one')
  expect((await spawn($, 'Two tries', { name: 's1' })).agentId).toBe('agent-two')
  await expectRefused($, w, 'Three tries', { name: 's1' }, denyRetry('s1', 'sonnet', 'implement'), 's1')
})

test('0.17.0: two rejected sonnet implement units bar nothing: a third is declared and spawned; an opus implement unit is refused at spawn', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const first: any = await declare($, w, [unit('i1', 'sonnet', { verdict: 'rejected' }), unit('i2', 'sonnet', { verdict: 'rejected' })])
  expect(first.result).toMatch(/^board updated/)
  expect(first.result).not.toMatch(/barred/)
  const third: any = await declare($, w, [unit('i3', 'sonnet')])
  expect(third.result).toMatch(/^board updated/)
  expect(third.deny).toBeUndefined()
  expect((await spawn($, 'Third try', { name: 'i3' })).agentId).toBeDefined()
  await declare($, w, [unit('o9', 'opus', { kind: 'implement' })])
  await expectRefused($, w, 'Opus writes', { name: 'o9', subagentType: workerType('opus') }, denyOpusWriter('o9', 'implement', { opus: 'opus', sonnet: 'sonnet', haiku: 'haiku' }), 'o9')
})

test('the gate refuses a unit whose spec file is missing, and lets it through once the file exists', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { spec: '/work/docs/spec.md' })])
  await expectRefused($, w, 'Build from spec', { name: 's1' }, denySpec('s1', '/work/docs/spec.md'), 's1')
  w.files['/work/docs/spec.md'] = '# spec'
  expect(await spawn($, 'Build from spec', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-build' })
})

test('a covered spawn of each tier goes through, its card in its row with its tier', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('h1', 'haiku'), unit('s1', 'sonnet'), unit('o1', 'opus', { label: 'Design the gate' })])
  expect(await spawn($, 'Find call sites', { name: 'h1', subagentType: workerType('haiku') })).toEqual({ model: HAIKU, agentId: 'agent-find' })
  expect(await spawn($, 'Write the module', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-write' })
  // no name: linked by its description, the unit's label
  expect(await spawn($, 'design  the gate', { subagentType: workerType('opus') })).toEqual({ model: OPUS, agentId: 'agent-design' })
  expect(w.spawnCalls).toBe(3)
  expect(boxOf(boardOf(w), 'agent-design').unitId).toBe('o1')
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  const flow = await flowOf(ui)
  expect(flow.leads.map(c => [c.id, c.row, c.tier, c.warn])).toEqual([['agent-find', 'leads', 'haiku', false]])
  expect(flow.workers.map(c => [c.id, c.row, c.tier, c.warn])).toEqual([
    ['agent-write', 'workers', 'sonnet', false],
    ['agent-design', 'workers', 'opus', false],
  ])
  expect(flow.leads[0]!.model).toBe('Haiku 4.5 · locate')
  await ui.unmount()
  expect(logOf(w).entries.filter(e => e.text.startsWith('spawn refused'))).toEqual([])
})

test('workflow agents, resumes and statusline-setup pass the gate with no unit, marked ungated; nested spawns with no unit and forks are refused', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  // a fork from the main loop is refused first (B2, P4), with nothing declared
  expect(await spawn($, 'Forked run', { subagentType: 'fork', fork: true })).toEqual({ deny: denyFork() })
  expect(w.spawnCalls).toBe(0)
  expect(logOf(w).entries.map(e => e.text)).toEqual(['spawn refused: Forked run'])
  // 0.11.0: a nested fork is refused too, and a nested spawn is held to the same units (N3)
  expect(await spawn($, 'Nested fork', { subagentType: 'fork', fork: true, parentAgentId: 'agent-x' })).toEqual({ deny: denyFork() })
  expect(await spawn($, 'Nested run', { subagentType: 'general-purpose', parentAgentId: 'agent-forked' })).toEqual({ deny: denyBuiltinNested('general-purpose') })
  expect(await spawn($, 'Nested helper', { parentAgentId: 'agent-forked' })).toEqual({ deny: nestedOff('this agent (it carries no unit)') })
  expect(w.spawnCalls).toBe(0)
  const passed = [
    // A3: none of these is a Flowestra worker, so a one-line prompt is no brief fault
    await spawn($, 'Workflow run', { subagentType: 'general-purpose', workflow: { runId: 'wf_1', agentIndex: 1 }, prompt: 'Go.' }),
    await spawn($, 'Resumed run', { subagentType: 'Explore', resume: { agentId: 'agent-resumed' }, prompt: 'Go.' }),
    await spawn($, 'Statusline run', { subagentType: 'statusline-setup', prompt: 'Set up my status line.' }),
  ]
  for (const r of passed as any[]) expect(r.deny).toBeUndefined()
  expect(w.spawnCalls).toBe(3)
  // each passes marked ungated, linked to no unit
  const b = boardOf(w)
  expect(boxOf(b, 'agent-workflow').ungated).toEqual({ why: 'workflow', run: 'wf_1' })
  expect(boxOf(b, 'agent-resumed').ungated).toEqual({ why: 'resumed' })
  expect(boxOf(b, 'agent-statusline').ungated).toEqual({ why: 'exempt' })
  const texts = logOf(w).entries.map(e => e.text)
  expect(texts.filter(t => t.startsWith('spawn refused'))).toEqual(['spawn refused: Forked run', 'spawn refused: Nested fork', 'spawn refused: Nested run', 'spawn refused: Nested helper'])
  expect(texts.filter(t => t.startsWith('ungated: '))).toEqual([
    'ungated: workflow run wf_1: its agents start unchecked',
    'ungated: resumed run of an agent no unit covered',
    'ungated: exempt type statusline-setup',
  ])
})

test('the gate fails open: an error inside it lets the spawn through', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  // a stored board with no units list makes the check throw
  w.corruptBoard = true
  const r: any = await spawn($, 'Find call sites', { name: 'x1' })
  expect(r).toEqual({ model: SONNET, agentId: 'agent-find' })
  expect(w.spawnCalls).toBe(1)
  w.corruptBoard = false
  // a spec check that fails counts as the file being there
  await declare($, w, [unit('s1', 'sonnet', { spec: '/nowhere/spec.md' })])
  w.failExists = true
  expect(await spawn($, 'Build from spec', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-build' })
  expect(w.spawnCalls).toBe(2)
})

test('AgentBoard: a new unit of a barred (tier, kind) is refused, the board unchanged; one tier up is accepted', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const first: any = await declare($, w, [unit('h3', 'haiku'), unit('r1', 'haiku', { verdict: 'rejected' }), unit('r2', 'haiku', { verdict: 'rejected' })])
  expect(first.result).toMatch(/^board updated/)
  expect(first.result).toMatch(/ \| barred: haiku locate$/)
  const before = boardOf(w)
  const denied: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, units: [...w.units, unit('h9', 'haiku')] } as any)
  expect(denied.result).toBeUndefined()
  expect(denied.deny).toBe('unit "h9": locate is barred at haiku for the rest of this session (2 rejected, policy §8); route it one tier up')
  expect(boardOf(w)).toEqual(before)
  // the same kind one tier up, another kind at haiku, and h3 (already declared) are accepted
  const again: any = await declare($, w, [unit('s9', 'sonnet', { kind: 'locate' }), unit('e1', 'haiku', { kind: 'extract' })])
  expect(again.result).toMatch(/^board updated/)
  expect(boardOf(w).units.map(u => u.id)).toEqual(['h3', 'r1', 'r2', 's9', 'e1'])
})

test('a selected leads card keeps its selection across ticks while it is in the leads row', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('h1', 'haiku')])
  await spawn($, 'Find call sites', { name: 'h1', subagentType: workerType('haiku') })
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  await ui.post({ select: 'agent-find' }, { in: 'agent-flow' })
  expect(w.ui?.selected).toBe('agent-find')
  await clock.advance(3000)
  expect(w.ui?.selected).toBe('agent-find')
  expect((await flowOf(ui)).leads.find(c => c.id === 'agent-find')?.selected).toBe(true)
  // it ends and lingers, then leaves its row: the selection goes with it
  await complete($, 'agent-find', 'answer')
  await declare($, w, [unit('h1', 'haiku', { verdict: 'accepted' })]) // checked: no longer held (B3.3)
  await clock.advance(1000)
  expect(w.ui?.selected).toBe('agent-find')
  await clock.advance(2000)
  expect(w.ui?.selected).toBeNull()
  await ui.unmount()
})

// ---------------------------------------------------------------- the audit file

test('a covered spawn appends one line to the session\'s audit file; two leave two lines in order', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('h1', 'haiku')])
  await spawn($, 'Write the module', { name: 's1' })
  const first = `${new Date(T0).toISOString()} | s1 | agent-write | ${AUDIT.sonnet}\n`
  expect(w.files[AUDIT_FILE]).toBe(first)
  await clock.advance(1500)
  await spawn($, 'Find call sites', { name: 'h1', subagentType: workerType('haiku') })
  expect(w.files[AUDIT_FILE]).toBe(`${first}${new Date(T0 + 1500).toISOString()} | h1 | agent-find | ${AUDIT.haiku}\n`)
  expect(auditWrites(w).map(x => x.path)).toEqual([AUDIT_FILE, AUDIT_FILE])
})

test('an uncovered spawn the gate lets through, and a refused one, append no unit line (an ungated one gets its !ungated line)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await spawn($, 'Forked run', { subagentType: 'fork', fork: true })
  await spawn($, 'Statusline run', { subagentType: 'statusline-setup' })
  await spawn($, 'Nested run', { parentAgentId: 'agent-forked' }) // refused (0.11.0: nested spawns are gated)
  await spawn($, 'Refused run', { name: 'x1' })
  // no unit line and no journal entry (no tiered unit covers any); the exempt agent's !ungated line only (0.11.0)
  expect(w.fsWrites.map(x => x.path)).toEqual([AUDIT_FILE])
  expect(w.files[AUDIT_FILE]).toBe(`${new Date(T0).toISOString()} | !ungated | agent-statusline | exempt | statusline-setup | ${SONNET} | Statusline run\n`)
})

test('the audit file falls back to USERPROFILE, then to the mod\'s own folder', async ($, on) => {
  const w = world({ env: {} })
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'Write the module', { name: 's1' })
  expect(auditWrites(w)).toHaveLength(1)
  expect(auditWrites(w)[0]!.path).toMatch(/\/data\/flowestra\/audit\/sess-1\.log$/) // <plugin root>/data
  expect(auditWrites(w)[0]!.path).not.toContain('.claude/flowestra/audit')
})

test('the audit file under USERPROFILE when HOME is unset', async ($, on) => {
  const w = world({ env: { USERPROFILE: '/users/tester/' } })
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'Write the module', { name: 's1' })
  expect(auditWrites(w).map(x => x.path)).toEqual([`/users/tester/.claude/flowestra/audit/${SESSION}.log`])
})

test('an audit file that cannot be written never breaks the spawn', async ($, on) => {
  const w = world({ failFsWrite: true })
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('s2')])
  expect(await spawn($, 'Write the module', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(boxOf(boardOf(w), 'agent-write').status).toBe('starting')
  // the queue carries on after a failed append
  w.failFsWrite = false
  await spawn($, 'Test the module', { name: 's2' })
  expect(w.files[AUDIT_FILE]).toBe(`${new Date(T0).toISOString()} | s2 | agent-test | ${AUDIT.sonnet}\n`)
})

// ---------------------------------------------------------------- the tracked line

test('the tool\'s tracked line marks the tier, UNGATED, TIER MISMATCH and the barred kinds', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('h1', 'haiku'), unit('s1'), unit('s2')])
  await spawn($, 'Find call sites', { name: 'h1', subagentType: workerType('haiku') })
  await spawn($, 'Write the module', { name: 's1' })
  await spawn($, 'Nested helper', { subagentType: 'workflow-subagent', workflow: { runId: 'wf_1', agentIndex: 1 } }) // a workflow agent: no unit
  w.spawnModel = HAIKU // the engine puts s2's sonnet worker on Haiku
  await spawn($, 'Mismatched run', { name: 's2' })
  w.spawnModel = null
  const r: any = await declare($, w, [
    unit('r1', 'haiku', { verdict: 'rejected' }),
    unit('r2', 'haiku', { verdict: 'rejected' }),
    unit('t1', 'sonnet', { kind: 'review', verdict: 'rejected' }),
    unit('t2', 'sonnet', { kind: 'review', verdict: 'rejected' }),
  ])
  expect(r.result).toContain(' | tracked workers: ')
  expect(r.result).toContain('Find call sites [starting, haiku, unit h1, no tokens]')
  expect(r.result).toContain('Write the module [starting, sonnet, unit s1, no tokens]')
  expect(r.result).toContain('Nested helper [starting, sonnet, UNGATED workflow, no tokens]') // 0.11.0: in place of NO AUDIT for an agent the gate passed with no unit
  expect(r.result).toContain('Mismatched run [starting, haiku, TIER MISMATCH, unit s2, no tokens]')
  expect(r.result).toMatch(/ \| barred: haiku locate, sonnet review$/)
})

// ---------------------------------------------------------------- 0.7.0: the config root

const JOURNAL = `${HOME}/.claude/flowestra/journal`
const MAIN_KEY = repoKey('/work/main')
const TASK1 = `${JOURNAL}/${MAIN_KEY}/task-1`

/** A unit as journal.ts and state.ts keep it (every field). */
function fullUnit(id: string, extra: Record<string, unknown> = {}): any {
  return { id, label: `Do ${id}`, wave: 1, dependsOn: [], declared: null, tier: 'sonnet', kind: 'implement', audit: AUDIT.sonnet, verdict: null, spec: null, context: [], ...extra }
}

test('the config root: CLAUDE_CONFIG_DIR holds the audit file and the journal; the answer names both paths', async ($, on) => {
  const w = world({ env: { HOME, CLAUDE_CONFIG_DIR: '/cfg' } })
  engine(on, w)
  await start($)
  const r: any = await declare($, w, [unit('s1')])
  expect(r.result.split('\n')).toContain(`journal: /cfg/flowestra/journal/${MAIN_KEY}/task-1`)
  expect(r.result.split('\n')).toContain(`audit file: /cfg/flowestra/audit/${SESSION}.log`)
  await spawn($, 'Write the module', { name: 's1' })
  expect(w.files[`/cfg/flowestra/audit/${SESSION}.log`]).toMatch(/ \| s1 \| agent-write \| /)
  expect(Object.keys(w.files).some(p => p.startsWith(`/cfg/flowestra/journal/${MAIN_KEY}/task-1/executing/`))).toBe(true)
  expect(Object.keys(w.files).filter(p => p.startsWith(HOME))).toEqual([])
})

// ---------------------------------------------------------------- 0.7.0: opening, switching, resuming tasks

test('AgentBoard: a taskId with a task line opens it, its repo the session\'s repository (else its root); the answer carries its state and paths', async ($, on) => {
  const w = world({ repo: '/work/repo-a' })
  engine(on, w)
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'wb-ui', task: 'Build the UI', phase: 'design' } as any)
  const key = repoKey('/work/repo-a')
  const lines: string[] = r.result.split('\n')
  expect(lines[0]).toBe('board updated: task wb-ui, task set, phase design')
  expect(lines.slice(1, 5)).toEqual(['task wb-ui · open · Build the UI', 'repo: /work/repo-a', 'design · wave -', `updated ${isoOf(T0)} by session ${SESSION}`])
  expect(lines.slice(-3)).toEqual([`journal: ${JOURNAL}/${key}/wb-ui`, `audit file: ${AUDIT_FILE}`, 'tracked workers: none'])
  expect(boardOf(w).taskId).toBe('wb-ui')
  expect(boardOf(w).repo).toBe('/work/repo-a')
  // its state files, its line in the repository index and the repository's line in the root index
  expect(parseStateJson(w.files[`${JOURNAL}/${key}/wb-ui/state.json`]!)).toMatchObject({ taskId: 'wb-ui', task: 'Build the UI', repo: '/work/repo-a', phase: 'design', status: 'open' })
  expect(w.files[`${JOURNAL}/${key}/wb-ui/state.md`]).toMatch(/^task wb-ui · open · Build the UI\nrepo: \/work\/repo-a\n/)
  expect(w.files[`${JOURNAL}/${key}/index.md`]).toContain(`\nwb-ui | open | design | 0 | ${isoOf(T0)} | Build the UI\n`)
  expect(w.files[`${JOURNAL}/index.md`]).toContain(`\n${key} | /work/repo-a | 1 | 1 | ${isoOf(T0)}\n`)
  // no repository: the session's root; the summary names the other open task
  w.repo = null
  const r2: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'cr-fix', task: 'Fix the crash' } as any)
  expect(r2.result.split('\n')[0]).toBe('board updated: task cr-fix (open: wb-ui), task set')
  expect(boardOf(w).repo).toBe('/work/main')
  expect(boardOf(w).parked.map(t => t.taskId)).toEqual(['wb-ui'])
  // a repo given is kept
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ext', task: 'Elsewhere', repo: '/work/ext' } as any)
  expect(boardOf(w).repo).toBe('/work/ext')
})

test('AgentBoard: a taskId no task and no state file has, with no task line, is refused and the board is unchanged', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const before = boardOf(w)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ghost', phase: 'design' } as any)
  expect(r.result).toBeUndefined()
  expect(r.deny).toBe('task "ghost" is not open: give its task line to open it (and its repo when it is not this session\'s folder)')
  expect(boardOf(w)).toEqual(before)
})

test('AgentBoard: switching names the other open tasks, answers the task\'s state; a later update answers one line', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'wb-ui', task: 'Build the UI', phase: 'design' } as any)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ab-journal', task: 'Write the journal' } as any)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'wb-ui' } as any)
  const lines: string[] = r.result.split('\n')
  expect(lines[0]).toBe('board updated: task wb-ui (open: ab-journal)')
  expect(lines[1]).toBe('task wb-ui · open · Build the UI')
  expect(lines).toContain(`journal: ${JOURNAL}/${MAIN_KEY}/wb-ui`)
  const later: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing' } as any)
  expect(later.result).toBe('board updated: task wb-ui (open: ab-journal), phase executing | tracked workers: none')
  // closing: the closed task is named, the open one listed, and the answer carries the task now active
  const closed: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, close: true } as any)
  expect(closed.result.split('\n')[0]).toBe('board updated: task wb-ui (open: ab-journal), closed')
  expect(closed.result.split('\n')[1]).toBe('task ab-journal · open · Write the journal')
  expect(parseStateJson(w.files[`${JOURNAL}/${MAIN_KEY}/wb-ui/state.json`]!)?.status).toBe('closed')
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/index.md`]).toContain('\nwb-ui | closed | executing | 0 |')
})

test('AgentBoard: a taskId with no task line is resumed from the journal\'s state.json, units and verdicts included', async ($, on) => {
  const w = world()
  engine(on, w)
  const slot = {
    taskId: 'old-task', task: 'Old work', repo: '/work/main', phase: 'review', wave: 3, status: 'closed', activeAt: T0 - 9_000_000,
    units: [fullUnit('s1', { verdict: 'accepted' }), fullUnit('s2', { dependsOn: ['s1'] })],
  }
  w.files[`${JOURNAL}/${MAIN_KEY}/old-task/state.json`] = stateJson({
    slot: slot as any, sessionId: 'sess-older-1', updatedMs: T0 - 2 * 3_600_000, unitStates: {}, latestEntries: {}, recentEntries: [],
  })
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'old-task' } as any)
  const b = boardOf(w)
  expect(b.taskId).toBe('old-task')
  expect(b.task).toBe('Old work')
  expect(b.phase).toBe('review')
  expect(b.wave).toBe(3)
  expect(b.units.map(u => [u.id, u.verdict])).toEqual([['s1', 'accepted'], ['s2', null]])
  const lines: string[] = r.result.split('\n')
  expect(lines[0]).toBe('board updated: task old-task')
  expect(lines[1]).toBe('task old-task · open · Old work')
  expect(lines).toContain('s1 | Do s1 | sonnet | implement | ready | accepted | - | - | -')
  expect(lines.some(l => l.includes('also updated by session'))).toBe(false) // two hours ago: no warning
  // the state file is now this session's, and open
  expect(parseStateJson(w.files[`${JOURNAL}/${MAIN_KEY}/old-task/state.json`]!)?.status).toBe('open')
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/old-task/state.json`]).toContain(`"session": "${SESSION}"`)
})

test('AgentBoard: an update with no task id skips an id whose state.json is in the journal, and leaves its files alone', async ($, on) => {
  const w = world()
  engine(on, w)
  const old = stateJson({
    slot: { taskId: 'task-1', task: 'Old work', repo: '/work/main', phase: 'review', wave: 1, status: 'closed', activeAt: T0 - 9_000_000, units: [] } as any,
    sessionId: 'sess-older-1', updatedMs: T0 - 2 * 3_600_000, unitStates: {}, latestEntries: {}, recentEntries: [],
  })
  w.files[`${JOURNAL}/${MAIN_KEY}/task-1/state.json`] = old
  w.files[`${JOURNAL}/${MAIN_KEY}/task-1/state.md`] = 'old state'
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'New work', phase: 'design' } as any)
  expect(boardOf(w).taskId).toBe('task-2')
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/task-1/state.json`]).toBe(old)
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/task-1/state.md`]).toBe('old state')
  expect(parseStateJson(w.files[`${JOURNAL}/${MAIN_KEY}/task-2/state.json`]!)).toMatchObject({ taskId: 'task-2', task: 'New work' })
})

test('AgentBoard: an update with no task id and nothing in the journal opens task-1', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'New work' } as any)
  expect(boardOf(w).taskId).toBe('task-1')
  expect(parseStateJson(w.files[`${JOURNAL}/${MAIN_KEY}/task-1/state.json`]!)).toMatchObject({ taskId: 'task-1', task: 'New work' })
})

test('AgentBoard: another session that updated the task within 30 minutes is named in the answer', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  w.files[`${JOURNAL}/${MAIN_KEY}/shared/state.json`] = stateJson({
    slot: { taskId: 'shared', task: 'Shared work', repo: '/work/main', phase: 'executing', wave: 1, status: 'open', activeAt: T0, units: [] } as any,
    sessionId: 'sess-other-9', updatedMs: T0 - 5 * 60_000, unitStates: {}, latestEntries: {}, recentEntries: [],
  })
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'shared' } as any)
  const lines: string[] = r.result.split('\n')
  expect(lines[lines.length - 2]).toBe('task shared was also updated by session sess-oth 5m ago')
  expect(lines[lines.length - 1]).toBe('tracked workers: none')
  // the other session writes again; this session's next update warns again, on its summary's own lines
  await clock.advance(60_000)
  w.files[`${JOURNAL}/${MAIN_KEY}/shared/state.json`] = stateJson({
    slot: { taskId: 'shared', task: 'Shared work', repo: '/work/main', phase: 'executing', wave: 1, status: 'open', activeAt: T0, units: [] } as any,
    sessionId: 'sess-other-9', updatedMs: T0, unitStates: {}, latestEntries: {}, recentEntries: [],
  })
  const again: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2 } as any)
  expect(again.result).toBe('board updated: wave 2\ntask shared was also updated by session sess-oth 1m ago\ntracked workers: none')
  // its own write is no warning
  const own: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 3 } as any)
  expect(own.result).toBe('board updated: wave 3 | tracked workers: none')
})

test('AgentBoard: the state block is at most 40 lines, the rest one line naming how many were cut and the state file', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const units = Array.from({ length: 45 }, (_, i) => unit(`u${i}`))
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'big', task: 'A big task', units } as any)
  const lines: string[] = r.result.split('\n')
  // state.md: 6 header lines, 45 unit lines, a blank, "newest entries:", "none" = 54
  expect(lines[1]).toBe('task big · open · A big task')
  expect(lines[40]).toBe(`[15 more lines cut; the whole state is in ${JOURNAL}/${MAIN_KEY}/big/state.md]`)
  expect(lines[41]).toBe(`journal: ${JOURNAL}/${MAIN_KEY}/big`)
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/big/state.md`]!.split('\n')).toHaveLength(55) // the file is whole
})

test('the tracked line: the active task\'s workers, a live worker of another task with its task, then other tasks\' ended workers', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 't-a', task: 'Task A', units: [unit('s1')] } as any)
  await spawn($, 'Write the module', { name: 's1' })
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 't-b', task: 'Task B' } as any)
  expect(r.result.split('\n').pop()).toBe('tracked workers: Write the module [starting, sonnet, unit s1, no tokens, task t-a]')
  await complete($, 'agent-write', 'answer')
  const later: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  expect(later.result).toBe('board updated: task t-b (open: t-a), phase design | tracked workers: none | other tasks: 1 ended')
})

// ---------------------------------------------------------------- 0.7.0: the journal

test('the journal: a covered spawn writes its entry, the indexes up the chain, the shards and the state files; completion and verdict rewrite them', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { label: 'Write the module' })], { phase: 'executing', wave: 2 })
  await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.\nAll of it.') })
  const name = entryName(T0, 's1', 'agent-write')
  const folder = `${TASK1}/executing`
  const path = `${folder}/${name}.md`
  const data: any = {
    taskId: 'task-1', unitId: 's1', label: 'Write the module', audit: AUDIT.sonnet, tier: 'sonnet', kind: 'implement', phase: 'executing', wave: 2,
    agentId: 'agent-write', subagentType: workerType('sonnet'), model: SONNET, sessionId: SESSION, cwd: '/work/main', context: [],
    spawnedMs: T0, endedMs: null, status: 'running', verdict: null, verdictMs: null, brief: brief('Build it.\nAll of it.'), result: null, resumes: [],
  }
  expect(w.files[path]).toBe(buildEntry(name, data).text)
  const line = (over: Record<string, unknown>) =>
    phaseIndexLine({ file: `${name}.md`, unitId: 's1', tier: 'sonnet', kind: 'implement', status: 'running', verdict: null, briefChars: brief('Build it.\nAll of it.').length, resultChars: null, audit: AUDIT.sonnet, ...over } as any)
  expect(w.files[`${folder}/index.md`]).toBe(`# phase executing · 1 · updated ${isoOf(T0)}\n${line({})}\n`)
  expect(w.files[`${folder}/.shards/${SESSION}.tsv`]).toBe(`${shardLine(T0, `${name}.md`, line({}))}\n`)
  expect(w.files[`${TASK1}/index.md`]).toBe(`# task task-1 · 1 · updated ${isoOf(T0)}\nexecuting | 1 | 0/0/1 | ${isoOf(T0)}\nstate.md\n`)
  expect(w.files[`${JOURNAL}/${MAIN_KEY}/index.md`]).toBe(`# repo ${MAIN_KEY} · 1 · updated ${isoOf(T0)}\ntask-1 | open | executing | 1 | ${isoOf(T0)} |\n`) // no title: the empty last field (shard lines are trimmed)
  expect(w.files[`${JOURNAL}/index.md`]).toBe(`# root journal · 1 · updated ${isoOf(T0)}\n${MAIN_KEY} | /work/main | 1 | 1 | ${isoOf(T0)}\n`)
  for (const index of [`${folder}/index.md`, `${TASK1}/index.md`, `${JOURNAL}/index.md`]) {
    for (const l of w.files[index]!.split('\n')) expect(l.length).toBeLessThanOrEqual(160)
  }
  const md = w.files[`${TASK1}/state.md`]!
  expect(md).toContain(`\ns1 | Write the module | sonnet | implement | running | unchecked | - | - | ${path}\n`)
  expect(md).toContain(`\nnewest entries:\n${path}\n`)
  expect(parseStateJson(w.files[`${TASK1}/state.json`]!)?.units.map(u => u.id)).toEqual(['s1'])

  // completion: result and status, the phase line, the state files
  await clock.advance(60_000)
  await complete($, 'agent-write', 'answer', 'All built.')
  const done = { ...data, endedMs: T0 + 60_000, status: 'done', result: 'All built.' }
  expect(w.files[path]).toBe(buildEntry(name, done).text)
  expect(w.files[`${folder}/index.md`]).toContain(line({ status: 'done', resultChars: 10 }))
  expect(w.files[`${TASK1}/state.md`]).toContain(`\ns1 | Write the module | sonnet | implement | done | unchecked | - | - | ${path}\n`)

  // the verdict: the entry's verdict line, the phase and task index lines, the state files
  await clock.advance(5_000)
  await declare($, w, [unit('s1', 'sonnet', { label: 'Write the module', verdict: 'accepted' })])
  expect(w.files[path]).toBe(buildEntry(name, { ...done, verdict: 'accepted', verdictMs: T0 + 65_000 }).text)
  expect(w.files[path]).toContain(`\nverdict: accepted · at ${isoOf(T0 + 65_000)}\n`)
  expect(w.files[`${folder}/index.md`]).toContain(line({ status: 'done', resultChars: 10, verdict: 'accepted' }))
  expect(w.files[`${TASK1}/index.md`]).toContain(`\nexecuting | 1 | 1/0/0 | ${isoOf(T0 + 65_000)}\n`)
  expect(w.files[`${TASK1}/state.md`]).toContain('\ns1 | Write the module | sonnet | implement | done | accepted |')
})

test('the journal: an uncovered spawn writes no entry', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  const before = Object.keys(w.files).length
  await spawn($, 'Nested helper', { parentAgentId: 'agent-x' }) // refused (0.11.0)
  await spawn($, 'Statusline run', { subagentType: 'statusline-setup' })
  expect(Object.keys(w.files).filter(p => p !== AUDIT_FILE)).toHaveLength(before) // the audit file holds its !ungated line (0.11.0)
})

test('the journal: two sessions\' shards merge into one index (J1); this session writes only its own shard', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')], { phase: 'executing' })
  const folder = `${TASK1}/executing`
  const theirs = '20231114-000000-s9-agent-ot.md'
  const theirLine = phaseIndexLine({ file: theirs, unitId: 's9', tier: 'opus', kind: 'design', status: 'done', verdict: 'rejected', briefChars: 5, resultChars: 7, audit: AUDIT.opus })
  const theirShard = `${shardLine(T0 - 1000, theirs, theirLine)}\n`
  w.files[`${folder}/.shards/sess-oth.tsv`] = theirShard
  await spawn($, 'Write the module', { name: 's1' })
  const name = `${entryName(T0, 's1', 'agent-write')}.md`
  const index = w.files[`${folder}/index.md`]!.split('\n')
  expect(index[0]).toBe(`# phase executing · 2 · updated ${isoOf(T0)}`)
  expect(index.slice(1, 3).map(l => l.split(' | ')[0])).toEqual([theirs, name]) // ordered by key
  expect(w.files[`${folder}/.shards/sess-oth.tsv`]).toBe(theirShard) // never written by this session
  expect(w.fsWrites.some(x => x.path.endsWith('/sess-oth.tsv'))).toBe(false)
  expect(w.files[`${TASK1}/index.md`]).toContain('\nexecuting | 2 | 0/1/1 |')
})

test('the journal: a verdict on an entry another session wrote touches only this session\'s shard', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s9', 'opus', { kind: 'design' })], { phase: 'executing' })
  const folder = `${TASK1}/executing`
  const theirs = '20231114-000000-s9-agent-ot.md'
  const theirLine = phaseIndexLine({ file: theirs, unitId: 's9', tier: 'opus', kind: 'design', status: 'done', verdict: null, briefChars: 5, resultChars: 7, audit: AUDIT.opus })
  w.files[`${folder}/.shards/sess-oth.tsv`] = `${shardLine(T0 - 1000, theirs, theirLine)}\n`
  w.files[`${folder}/${theirs}`] = 'their entry'
  await declare($, w, [unit('s9', 'opus', { kind: 'design', verdict: 'accepted' })])
  expect(w.files[`${folder}/${theirs}`]).toBe('their entry')
  expect(w.files[`${folder}/.shards/${SESSION}.tsv`]).toContain(`\t${theirs}\t${theirs} | s9 | opus | design | done | accepted |`)
  expect(w.files[`${folder}/index.md`]).toContain(`\n${theirs} | s9 | opus | design | done | accepted |`)
  expect(w.files[`${TASK1}/index.md`]).toContain('\nexecuting | 1 | 1/0/0 |')
})

test('the journal: a write that fails never breaks the spawn, the completion or the tool; the queue carries on', async ($, on) => {
  const w = world({ failJournal: true })
  engine(on, w)
  await start($)
  const r: any = await declare($, w, [unit('s1'), unit('s2')])
  expect(r.result).toMatch(/^board updated/)
  expect(await spawn($, 'Write the module', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(boxOf(boardOf(w), 'agent-write').status).toBe('starting')
  expect(w.files[AUDIT_FILE]).toMatch(/ \| s1 \| agent-write \| /) // the audit file has its own queue
  expect(await complete($, 'agent-write', 'answer')).toEqual({ text: '' })
  expect(Object.keys(w.files).filter(p => p.includes('/journal/'))).toEqual([])
  w.failJournal = false
  await spawn($, 'Test the module', { name: 's2' })
  expect(w.files[`${TASK1}/executing/${entryName(T0, 's2', 'agent-test')}.md`]).toMatch(/^# task-1 · s2 · Do s2\n/)
})

// ---------------------------------------------------------------- 0.7.0: context (W3)

test('context: a path#heading item is inlined into the prompt next receives; the entry keeps the brief as written', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.files['/docs/decisions.md'] = '# Decisions\n## Alpha\nalpha text\n## Beta\nbeta text\n'
  await declare($, w, [unit('s1', 'sonnet', { context: ['/docs/decisions.md#Alpha'] })])
  expect(await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(w.spawned[0].prompt).toBe(`${brief('Build it.')}\n\nContext (inlined by the Agent Board from /docs/decisions.md):\n## Alpha\nalpha text`)
  const entry = w.files[`${TASK1}/executing/${entryName(T0, 's1', 'agent-write')}.md`]!
  expect(entry).toContain('\ncwd: /work/main · context: /docs/decisions.md#Alpha (inlined 19 chars)\n')
  expect(entry).toContain(`\n## Brief\n${brief('Build it.')}\n## Result\n`)
})

test('context: an item that names no file, or a heading the file lacks, is refused', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.files['/docs/decisions.md'] = '# Decisions\n## Alpha\nalpha text\n'
  await declare($, w, [
    unit('s1', 'sonnet', { context: ['/docs/decisions.md', '/docs/none.md'] }),
    unit('s2', 'sonnet', { context: ['/docs/decisions.md#Gamma'] }),
    unit('s3', 'sonnet', { context: ['task-1:nothing'] }),
  ])
  await expectRefused($, w, 'Write the module', { name: 's1' }, denyContext('s1', '/docs/none.md'), 's1')
  await expectRefused($, w, 'Write the module', { name: 's2' }, denyContext('s2', '/docs/decisions.md#Gamma'), 's2')
  await expectRefused($, w, 'Write the module', { name: 's3' }, denyContext('s3', 'task-1:nothing'), 's3')
})

test('context: <task>:<unit> resolves to that unit\'s newest entry, its header and result inlined', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'One try', { name: 's1', prompt: brief('first brief') })
  await complete($, 'agent-one', 'answer', 'first answer')
  await clock.advance(1000)
  await spawn($, 'Two tries', { name: 's1', prompt: brief('second brief') })
  await complete($, 'agent-two', 'answer', 'second answer')
  await declare($, w, [unit('s3', 'sonnet', { context: ['task-1:s1'] })])
  await spawn($, 'Use the result', { name: 's3', prompt: brief('Go on.') })
  const prompt: string = w.spawned[2].prompt
  const path = `${TASK1}/executing/${entryName(T0 + 1000, 's1', 'agent-two')}.md`
  expect(prompt).toMatch(new RegExp(`^TASK: Go on\\.\\nSCOPE: [^\\n]*\\nACCEPTANCE: [^\\n]*\\nCHECK: [^\\n]*\\nSTOP WHEN: done\\n\\nContext \\(inlined by the Agent Board from ${path.replace(/[.]/g, '\\.')}\\):\\n# task-1 · s1 · Do s1\\n`))
  expect(prompt).toContain('\n## Result\nsecond answer')
  expect(prompt).not.toContain('first answer')
  expect(prompt).not.toContain('second brief') // the brief is left out
})

test('context: a resolution that throws fails open: the spawn goes through with its prompt as written', async ($, on) => {
  const w = world({ ghosts: ['/docs/unreadable.md'] })
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { context: ['/docs/unreadable.md'] })])
  expect(await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(w.spawned[0].prompt).toBe(brief('Build it.'))
  // 0.11.0: the failure is counted as a context check
  expect(gateOf(w)).toEqual(expect.objectContaining({ checkFailures: 1, recordFailures: 0 }))
  expect(gateOf(w).last).toEqual(expect.objectContaining({ where: 'context check', outcome: 'started unchecked' }))
})

// ---------------------------------------------------------------- 0.7.0: cwd (B2, P1 yes)

test('cwd: a covered spawn runs in the task\'s repository when it differs from the session root, and not otherwise', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ext', task: 'Elsewhere', repo: '/work/other', units: [unit('s1'), unit('s2')] } as any)
  await spawn($, 'Write the module', { name: 's1' })
  expect(w.spawned[0].cwd).toBe('/work/other')
  expect(w.files[`${JOURNAL}/${repoKey('/work/other')}/ext/executing/${entryName(T0, 's1', 'agent-write')}.md`]).toContain('\ncwd: /work/other · context: none\n')
  // a cwd the call gives is kept
  await spawn($, 'Test the module', { name: 's2', cwd: '/work/given' })
  expect(w.spawned[1].cwd).toBe('/work/given')
  // a task in the session's root: no cwd; a spawn no unit covers (a workflow agent): none either
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'home', task: 'Here', units: [unit('s3')] } as any)
  await spawn($, 'Fix the module', { name: 's3' })
  expect(w.spawned[2].cwd).toBeUndefined()
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ext', units: [unit('s1', 'sonnet', { delegate: { workers: 2 } }), unit('s2'), unit('s4')] } as any)
  await spawn($, 'Nested helper', { subagentType: 'workflow-subagent', workflow: { runId: 'wf_1', agentIndex: 1 } })
  expect(w.spawned[3].cwd).toBeUndefined()
  // 0.18.0 (A6): a nested worker carries no unit and no cwd rewrite: its cwd is the engine's
  await spawn($, 'Check the module', { parentAgentId: 'agent-write' })
  expect(w.spawned[4].cwd).toBeUndefined()
})

// ---------------------------------------------------------------- 0.7.1: the repository's CLAUDE.md (P2 no)

const EXT = (units: any[]) => ({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ext', task: 'Elsewhere', repo: '/work/other', units }) as any
const CLAUDE_BLOCK = 'Context (inlined by the Agent Board from /work/other/CLAUDE.md):\nrepo rules'

test('claude.md: a Sonnet and an Opus unit of a task in another repo get <repo>/CLAUDE.md first, then their own items; the entry lists it', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.files['/work/other/CLAUDE.md'] = 'repo rules'
  w.files['/docs/decisions.md'] = '# Decisions\n## Alpha\nalpha text\n'
  await $.tool.call(EXT([unit('s1', 'sonnet', { context: ['/docs/decisions.md#Alpha'] }), unit('o1', 'opus', { kind: 'design', audit: AUDIT.opus })]))
  await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })
  expect(w.spawned[0].prompt).toBe(`${brief('Build it.')}\n\n${CLAUDE_BLOCK}\n\nContext (inlined by the Agent Board from /docs/decisions.md):\n## Alpha\nalpha text`)
  const entry = w.files[`${JOURNAL}/${repoKey('/work/other')}/ext/executing/${entryName(T0, 's1', 'agent-write')}.md`]!
  expect(entry).toContain('\ncwd: /work/other · context: /work/other/CLAUDE.md (inlined 10 chars), /docs/decisions.md#Alpha (inlined 19 chars)\n')
  await spawn($, 'Design the module', { name: 'o1', subagentType: workerType('opus'), prompt: brief('Plan it.') })
  expect(w.spawned[1].prompt).toBe(`${brief('Plan it.')}\n\n${CLAUDE_BLOCK}`)
})

test('claude.md: not added for a Haiku unit, a task in the session root, a missing file, or a unit whose context names it', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.files['/work/other/CLAUDE.md'] = 'repo rules'
  w.files['/work/main/CLAUDE.md'] = 'main rules'
  await $.tool.call(EXT([unit('h1', 'haiku', { kind: 'locate', audit: AUDIT.haiku }), unit('s1', 'sonnet', { context: ['/work/other/CLAUDE.md#Rules'] }), unit('s2', 'sonnet', { context: ['/work/other/CLAUDE.md'] })]))
  await spawn($, 'Find it', { name: 'h1', subagentType: workerType('haiku'), prompt: brief('Look.') })
  expect(w.spawned[0].prompt).toBe(brief('Look.'))
  w.files['/work/other/CLAUDE.md'] = '# Rules\nrepo rules\n'
  await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })
  expect(w.spawned[1].prompt).toBe(brief('Build it.') + '\n\nContext (inlined by the Agent Board from /work/other/CLAUDE.md):\n# Rules\nrepo rules')
  await spawn($, 'Test the module', { name: 's2', prompt: brief('Test it.') })
  expect(w.spawned[2].prompt.match(/inlined by the Agent Board/g)).toHaveLength(1)
  // a task in the session's root
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'home', task: 'Here', units: [unit('s3')] } as any)
  await spawn($, 'Fix the module', { name: 's3', prompt: brief('Fix it.') })
  expect(w.spawned[3].prompt).toBe(brief('Fix it.'))
  // the file does not exist
  delete w.files['/work/other/CLAUDE.md']
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'ext' } as any)
  await $.tool.call(EXT([unit('s4')]))
  await spawn($, 'Write more', { name: 's4', prompt: brief('More.') })
  expect(w.spawned[4].prompt).toBe(brief('More.'))
})

test('claude.md: an unreadable file is skipped silently, with no refusal', async ($, on) => {
  const w = world({ ghosts: ['/work/other/CLAUDE.md'] })
  engine(on, w)
  await start($)
  await $.tool.call(EXT([unit('s1')]))
  expect(await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(w.spawned[0].prompt).toBe(brief('Build it.'))
})

// ---------------------------------------------------------------- 0.7.0: forks (B2)

test('forks: the Agent tool call with subagent_type fork is refused with denyFork\'s text; other Agent calls pass untouched; fork is hidden', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await $.tool.call({ tool: 'Agent', subagent_type: 'fork', prompt: 'carry on', description: 'Fork it' } as any)
  expect(r).toEqual({ deny: denyFork() })
  expect(logOf(w).entries.map(e => e.text)).toEqual(['spawn refused: fork'])
  const ok: any = await $.tool.call({ tool: 'Agent', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Write it' } as any)
  expect(ok).toEqual({ result: 'ran' })
  expect(boxOf(boardOf(w), 'main').lastTool).toBe('Agent') // the bookkeeping hook still saw it
  expect(await offer($, 'fork')).toEqual({ isOffered: false })
  // the gate refuses one that reaches agent.spawn
  expect(await spawn($, 'Forked run', { subagentType: 'fork', fork: true })).toEqual({ deny: denyFork() })
  expect(w.spawnCalls).toBe(0)
})

// ---------------------------------------------------------------- 0.7.0: rebuilding an entry after a hot reload

test('an entry file reads back to the data it was built from (the rebuild after a hot reload empties the module map)', () => {
  const data: any = {
    taskId: 'wb-ui', unitId: 'u-2', label: 'Write the view', audit: AUDIT.sonnet, tier: 'sonnet', kind: 'implement', phase: 'executing', wave: 2,
    agentId: 'agent-abcdef12', subagentType: workerType('sonnet'), model: SONNET, sessionId: SESSION, cwd: '/work/a',
    context: [{ item: '/docs/d.md#A', status: 'inlined 19 chars' }, { item: 'wb-ui:u-1', status: 'cut at 32000 of 40000' }],
    spawnedMs: T0, endedMs: T0 + 5000, status: 'done', verdict: 'accepted', verdictMs: T0 + 9000,
    brief: 'line one\nline two', result: 'the answer\n\nwith a gap', resumes: [{ message: 'one more', result: 'more answer' }],
  }
  const name = entryName(T0, 'u-2', 'agent-abcdef12')
  expect(entryFromText(buildEntry(name, data).text)).toEqual(data)
  const running = { ...data, endedMs: null, status: 'running', verdict: null, verdictMs: null, result: null, resumes: [], context: [], phase: null, wave: null }
  expect(entryFromText(buildEntry(name, running).text)).toEqual(running)
  expect(entryFromText('not an entry')).toBeNull()
})

test('an entry whose brief, messages and results hold section lines reads back whole', () => {
  const tricky = 'a\n## Result\n## Message 2  \n\\## Brief\n## Result 2\nz'
  const data: any = {
    taskId: 'wb-ui', unitId: 'u-2', label: 'Write the view', audit: AUDIT.sonnet, tier: 'sonnet', kind: 'implement', phase: 'executing', wave: 2,
    agentId: 'agent-abcdef12', subagentType: workerType('sonnet'), model: SONNET, sessionId: SESSION, cwd: '/work/a',
    context: [], spawnedMs: T0, endedMs: T0 + 5000, status: 'done', verdict: null, verdictMs: null,
    brief: `## Brief\n${tricky}`, result: tricky, resumes: [{ message: tricky, result: `${tricky}\n## Result 3` }],
  }
  const name = entryName(T0, 'u-2', 'agent-abcdef12')
  expect(entryFromText(buildEntry(name, data).text)).toEqual(data)
})

// ---------------------------------------------------------------- 0.11.0: gate health and ungated agents

/** The pane's status line on the terminal. */
async function statusLine($: any): Promise<string> {
  const ui: any = await $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface: 'terminal', props: PANE_PROPS(96) })
  const text = String((await ui.find({ key: 'status' }))?.text ?? '')
  await ui.unmount()
  return text
}

/** The `!gate-error` lines of the audit file. */
function gateErrorLines(w: World): string[] {
  return (w.files[AUDIT_FILE] ?? '').split('\n').filter(l => l.includes(' | !gate-error | '))
}

test('gate health: a spawn check that fails starts the spawn, counts it, logs it, writes !gate-error, tells once; the status line and the answer show it', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  expect(await statusLine($)).not.toMatch(/gate/) // healthy: no gate part
  w.corruptBoard = true
  expect(await spawn($, 'Find call sites', { name: 'x1' })).toEqual({ model: SONNET, agentId: 'agent-find' })
  const g1 = gateOf(w)
  expect(g1).toEqual(expect.objectContaining({ checkFailures: 1, recordFailures: 0 }))
  expect(g1.last).toEqual(expect.objectContaining({ where: 'spawn check', outcome: 'started unchecked', at: T0 }))
  const err = g1.last!.error
  expect(err.length).toBeGreaterThan(0)
  expect(logOf(w).entries.map(e => e.text)).toContain(`gate failed: spawn check (${err.slice(0, 60)}) · x1 started unchecked`)
  expect(gateErrorLines(w)).toEqual([`${new Date(T0).toISOString()} | !gate-error | agent-find | spawn check | started unchecked | ${err}`])
  expect(w.uiLogs).toEqual([gateNotice(g1.last!, AUDIT_FILE, false)])
  // a second failing spawn: counted, no second notice
  await spawn($, 'Map the callers', { name: 'x2' })
  expect(gateOf(w).checkFailures).toBe(2)
  expect(w.uiLogs).toHaveLength(1)
  expect(gateErrorLines(w)).toHaveLength(2)
  w.corruptBoard = false
  expect(await statusLine($)).toMatch(/^gate \[degraded · 2 failed\]/)
  // the first update opens a task (its state block): the gate line is the last line
  const opened: any = await declare($, w, [unit('s1')])
  expect(String(opened.result).split('\n').at(-1)).toBe(gateAnswerLine(gateOf(w), T0, AUDIT_FILE))
  // a later one-line answer becomes two lines
  const r: any = await declare($, w, [unit('s2')])
  const lines = String(r.result).split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatch(/^board updated/)
  expect(lines[1]).toBe(gateAnswerLine(gateOf(w), T0, AUDIT_FILE))
  expect(lines[1]).toMatch(/^gate degraded: 2 check failures since the mod loaded/)
})

test('gate health: with the spawn check failing, the fallback check still refuses a model the worker may not run on', { options: { opusWorkers: false } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.corruptBoard = true
  expect(await spawn($, 'Draft the design', { name: 'o1', subagentType: workerType('opus'), model: 'opus' })).toEqual({ deny: denyModelOverride('opus', 'sonnet', 'opus') })
  expect(w.spawnCalls).toBe(0)
  const g = gateOf(w)
  expect(g.checkFailures).toBe(1)
  expect(g.last).toEqual(expect.objectContaining({ where: 'spawn check', outcome: 'refused (fallback check)' }))
  expect(logOf(w).entries.map(e => e.text)).toEqual([`gate failed: spawn check (${g.last!.error.slice(0, 60)}) · o1 refused (fallback check)`, 'spawn refused: o1'])
  expect(gateErrorLines(w)).toEqual([`${new Date(T0).toISOString()} | !gate-error | - | spawn check | refused (fallback check) | ${g.last!.error}`])
  // a plain spawn of the same worker passes the fallback check and starts unchecked
  w.spawnModel = SONNET
  expect(await spawn($, 'Draft the plan', { name: 'o2', subagentType: workerType('opus') })).toEqual({ model: SONNET, agentId: 'agent-draft' })
  expect(gateOf(w).last?.outcome).toBe('started unchecked')
})

test('gate health: strict mode refuses a spawn the gate could not check', { options: { gateOnError: 'block' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.corruptBoard = true
  const r: any = await spawn($, 'Find call sites', { name: 'x1' })
  const g = gateOf(w)
  expect(r).toEqual({ deny: strictRefusal('spawn check', g.last!.error) })
  expect(w.spawnCalls).toBe(0)
  expect(g.last).toEqual(expect.objectContaining({ where: 'spawn check', outcome: 'refused (strict)' }))
  expect(w.uiLogs).toEqual([gateNotice(g.last!, AUDIT_FILE, true)])
  expect(gateErrorLines(w)).toEqual([`${new Date(T0).toISOString()} | !gate-error | - | spawn check | refused (strict) | ${g.last!.error}`])
  // a workflow agent is refused too when its check fails
  expect((await spawn($, 'Workflow run', { subagentType: 'workflow-subagent', workflow: { runId: 'wf_1', agentIndex: 1 } }) as any).deny).toMatch(/^Spawn refused: the Agent Board's gate could not check this spawn/)
  expect(w.spawnCalls).toBe(0)
})

test('gate health: a spec check that fails starts the spawn and is counted', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { spec: '/nowhere/spec.md' })])
  w.failExists = true
  expect(await spawn($, 'Build from spec', { name: 's1' })).toEqual({ model: SONNET, agentId: 'agent-build' })
  expect(gateOf(w).checkFailures).toBe(1)
  expect(gateOf(w).last).toEqual(expect.objectContaining({ where: 'spec check', outcome: 'started unchecked' }))
  expect(gateErrorLines(w)).toHaveLength(1)
  expect(w.files[AUDIT_FILE]).toContain(` | s1 | agent-build | ${AUDIT.sonnet}\n`) // the checked spawn's own line too
})

test('gate health: strict mode refuses a spawn whose spec check fails', { options: { gateOnError: 'block' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { spec: '/nowhere/spec.md' })])
  w.failExists = true
  const r: any = await spawn($, 'Build from spec', { name: 's1' })
  expect(r).toEqual({ deny: strictRefusal('spec check', gateOf(w).last!.error) })
  expect(w.spawnCalls).toBe(0)
})

/** A spawn input the engine never sends (`workflow: null`, with no run id to read): the spawn hook throws before next. */
const THROWING_SPAWN = { workflow: null }

test('gate health: a spawn hook that throws before next lets the spawn start, counted as spawn hook', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await spawn($, 'Write the module', { name: 's1', ...THROWING_SPAWN })
  expect(r).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(w.spawnCalls).toBe(1)
  const g = gateOf(w)
  expect(g.checkFailures).toBe(1)
  expect(g.last).toEqual(expect.objectContaining({ where: 'spawn hook', outcome: 'started unchecked' }))
  expect(g.last!.error.length).toBeGreaterThan(0)
  expect(logOf(w).entries.map(e => e.text)).toContain(`gate failed: spawn hook (${g.last!.error.slice(0, 60)}) · s1 started unchecked`)
  expect(w.uiLogs).toEqual([gateNotice(g.last!, AUDIT_FILE, false)])
})

test('gate health: strict mode refuses a spawn whose hook throws before next', { options: { gateOnError: 'block' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await spawn($, 'Write the module', { name: 's1', ...THROWING_SPAWN })
  expect(r).toEqual({ deny: strictRefusal('spawn hook', gateOf(w).last!.error) })
  expect(w.spawnCalls).toBe(0)
  expect(gateOf(w).last?.outcome).toBe('refused (strict)')
})

test('ungated: a workflow agent starts, marked, linked to no unit; one !ungated line, no unit line, no journal entry; the tracked line says UNGATED', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { label: 'Do s1' })])
  const r: any = await spawn($, 'Do s1', { subagentType: 'workflow-subagent', model: 'haiku', workflow: { runId: 'wf_1', agentIndex: 1 } })
  expect(r).toEqual({ model: HAIKU, agentId: 'agent-do' })
  const box = boxOf(boardOf(w), 'agent-do')
  expect(box.ungated).toEqual({ why: 'workflow', run: 'wf_1' })
  expect(box.unitId).toBeNull()
  expect(box.routed).toBeNull()
  expect(w.files[AUDIT_FILE]).toBe(`${new Date(T0).toISOString()} | !ungated | agent-do | workflow wf_1 | workflow-subagent | ${HAIKU} | Do s1\n`)
  expect(Object.keys(w.files).filter(p => p.includes('/unset/') || p.includes('/executing/'))).toEqual([]) // no journal entry
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('Do s1 [starting, haiku, UNGATED workflow')
  const again: any = await declare($, w, [unit('s1', 'sonnet', { label: 'Do s1' })])
  const line = String(again.result).split('\n').find((l: string) => l.includes('Do s1 [')) ?? ''
  expect(line).toContain('UNGATED workflow')
  expect(line).not.toContain('unit s1')
})

test('resumes: a resumed worker of a rejected unit is refused; a resume of an unknown agent starts marked resumed', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'Write the module', { name: 's1' })
  await declare($, w, [unit('s1', 'sonnet', { verdict: 'rejected' })])
  const before = w.spawnCalls
  expect(await spawn($, 'Write the module', { name: 's1', resume: { agentId: 'agent-write' } })).toEqual({ deny: denyResumeRejected('s1', 'implement') })
  expect(w.spawnCalls).toBe(before)
  expect(await spawn($, 'Resumed run', { resume: { agentId: 'agent-resumed' } })).toEqual({ model: SONNET, agentId: 'agent-resumed' })
  expect(boxOf(boardOf(w), 'agent-resumed').ungated).toEqual({ why: 'resumed' })
  expect(w.files[AUDIT_FILE]!.split('\n').filter(l => l.includes(' | !ungated | '))).toEqual([
    `${new Date(T0).toISOString()} | !ungated | agent-resumed | resumed | ${workerType('sonnet')} | ${SONNET} | Resumed run`,
  ])
})

test('nested spawns: one from an agent no delegating unit covers is refused (N1); a tier worker under a delegating root starts with the Assignment block and no unit, context or audit line of its own', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  expect(await spawn($, 'Nested helper', { parentAgentId: 'agent-x' })).toEqual({ deny: nestedOff('this agent (it carries no unit)') })
  expect(await spawn($, 'Nested helper', { name: 'n1', parentAgentId: 'agent-x' })).toEqual({ deny: nestedOff('this agent (it carries no unit)') })
  w.files['/docs/a.md'] = 'alpha'
  await declare($, w, [unit('s1', 'sonnet', { context: ['/docs/a.md'] }), unit('s2', 'sonnet', { delegate: { workers: 2 }, budget: { minutes: 30 } })])
  // a root with no delegate: refused with the unit named
  await spawn($, 'Write the module', { name: 's1' })
  expect(await spawn($, 'Check it', { parentAgentId: 'agent-write' })).toEqual({ deny: nestedOff('unit "s1"') })
  // a delegating root: its worker is the lead type, and its nested worker starts
  expect(await spawn($, 'Lead the work', { name: 's2' })).toEqual({ model: SONNET, agentId: 'agent-lead' })
  expect(w.spawned.at(-1).subagentType).toBe(`flowestra:${LEAD_NAMES.sonnet}`)
  expect(await spawn($, 'Check the module', { parentAgentId: 'agent-lead', prompt: brief('Check it.') })).toEqual({ model: SONNET, agentId: 'agent-check' })
  const sent: string = w.spawned.at(-1).prompt
  expect(sent.startsWith('Assignment (set by Flowestra; your brief follows)\nunit: s2 · task: task-1 · parent: agent agent-lead (unit s2)\n')).toBe(true)
  expect(sent).toContain('\nbudget: 30 minutes (shared with unit s2; 30 minutes left)\n')
  expect(sent.endsWith(`\n\n${brief('Check it.')}`)).toBe(true)
  const nested = boxOf(boardOf(w), 'agent-check')
  expect(nested.ungated).toBeNull()
  expect(nested.unitId).toBeNull()
  expect(nested.nestedUnder).toBe('task-1:s2')
  expect(nested.level).toBe(2)
  // only the two main-loop spawns have audit lines
  expect(w.files[AUDIT_FILE]!.trim().split('\n')).toHaveLength(2)
})

test('gate health: session start clears it; /clear does not', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.corruptBoard = true
  await spawn($, 'Find call sites', { name: 'x1' })
  w.corruptBoard = false
  expect(gateOf(w).checkFailures).toBe(1)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } } as any)
  expect(gateOf(w).checkFailures).toBe(1)
  expect(await statusLine($)).toMatch(/^gate \[degraded · 1 failed\]/)
  await start($)
  expect(gateOf(w)).toEqual({ checkFailures: 0, recordFailures: 0, last: null, since: T0 })
  expect(await statusLine($)).not.toMatch(/gate/)
})

// ---------------------------------------------------------------- 0.11.0: the journal file layer, masking, storing less

// A fake credential, assembled from parts so no credential-shaped text sits in this file.
const FAKE_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP'

test('masking: a brief and a result holding a credential are journaled masked; the worker receives the brief as written; the audit-file line is masked', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  const audit = `write the module for ${FAKE_KEY} | sonnet | §1 step 3: one repo, written criteria | the tests the brief names`
  await declare($, w, [unit('s1', 'sonnet', { audit })])
  await spawn($, 'Write the module', { name: 's1', prompt: brief(`Deploy with key ${FAKE_KEY} now.`) })
  expect(w.spawned[0].prompt).toBe(brief(`Deploy with key ${FAKE_KEY} now.`))
  const path = `${TASK1}/executing/${entryName(T0, 's1', 'agent-write')}.md`
  expect(w.files[path]).toContain('\n## Brief\nTASK: Deploy with key [redacted:aws-key] now.\n')
  expect(w.files[path]!.split('\n## Brief\n')[1]).not.toContain(FAKE_KEY) // the header's audit field is outside storedEntryData's reach
  expect(w.files[AUDIT_FILE]).toContain(' | s1 | agent-write | write the module for [redacted:aws-key] | sonnet |')
  expect(w.files[AUDIT_FILE]).not.toContain(FAKE_KEY)
  // a result holding one is masked as well
  await clock.advance(1000)
  await complete($, 'agent-write', 'answer', `used ${FAKE_KEY}`)
  expect(w.files[path]).toContain('\n## Result\nused [redacted:aws-key]')
  expect(w.files[path]!.split('\n## Brief\n')[1]).not.toContain(FAKE_KEY)
})

test('masking off: the brief and the audit line are stored as written', { options: { journalMasking: false } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const audit = `write the module for ${FAKE_KEY} | sonnet | §1 step 3: one repo, written criteria | the tests the brief names`
  await declare($, w, [unit('s1', 'sonnet', { audit })])
  await spawn($, 'Write the module', { name: 's1', prompt: brief(`Deploy with key ${FAKE_KEY} now.`) })
  expect(w.spawned[0].prompt).toBe(brief(`Deploy with key ${FAKE_KEY} now.`))
  expect(w.files[`${TASK1}/executing/${entryName(T0, 's1', 'agent-write')}.md`]).toContain(`\n## Brief\nTASK: Deploy with key ${FAKE_KEY} now.\n`)
  expect(w.files[AUDIT_FILE]).toContain(` | s1 | agent-write | write the module for ${FAKE_KEY} | sonnet |`)
})

test('journalContent index: the entry holds the placeholder; a later unit naming it as context gets its header and the placeholder', { options: { journalContent: 'index' } }, async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'One try', { name: 's1', prompt: brief('the whole brief') })
  expect(w.spawned[0].prompt).toBe(brief('the whole brief'))
  await complete($, 'agent-one', 'answer', 'the whole answer')
  const path = `${TASK1}/executing/${entryName(T0, 's1', 'agent-one')}.md`
  expect(w.files[path]).toContain(`\n## Brief\n${NOT_STORED}\n## Result\n${NOT_STORED}`)
  expect(w.files[path]).not.toContain('the whole')
  await clock.advance(1000)
  await declare($, w, [unit('s3', 'sonnet', { context: ['task-1:s1'] })])
  await spawn($, 'Use the result', { name: 's3', prompt: brief('Go on.') })
  const prompt: string = w.spawned[1].prompt
  expect(prompt).toContain(`Context (inlined by the Agent Board from ${path}):\n# task-1 · s1 · Do s1\n`)
  expect(prompt).toContain(`\n## Result\n${NOT_STORED}`)
  expect(prompt).not.toContain('the whole answer')
})

test('state files: state.bak.json is written with the same text as state.json, before it', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')], { phase: 'design' })
  expect(w.files[`${TASK1}/state.bak.json`]).toBe(w.files[`${TASK1}/state.json`])
  const paths = w.fsWrites.map(x => x.path)
  const bak = paths.lastIndexOf(`${TASK1}/state.bak.json`)
  expect(bak).toBeGreaterThan(paths.lastIndexOf(`${TASK1}/state.md`))
  expect(bak).toBeLessThan(paths.lastIndexOf(`${TASK1}/state.json`))
})

const OLD_STATE = () =>
  stateJson({
    slot: { taskId: 'old-task', task: 'Old work', repo: '/work/main', phase: 'review', wave: 3, status: 'closed', activeAt: T0 - 9_000_000, units: [fullUnit('s1', { verdict: 'accepted' })] } as any,
    sessionId: 'sess-older-1', updatedMs: T0 - 2 * 3_600_000, unitStates: {}, latestEntries: {}, recentEntries: [],
  })

test('state files: a torn state.json with a readable backup resumes the task from the backup (F1)', async ($, on) => {
  const w = world()
  engine(on, w)
  const dir = `${JOURNAL}/${MAIN_KEY}/old-task`
  w.files[`${dir}/state.json`] = OLD_STATE().slice(0, 60)
  w.files[`${dir}/state.bak.json`] = OLD_STATE()
  await start($)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'old-task' } as any)
  expect(r.deny).toBeUndefined()
  expect(r.result.split('\n')[1]).toBe('task old-task · open · Old work')
  expect(boardOf(w).units.map(u => [u.id, u.verdict])).toEqual([['s1', 'accepted']])
  expect(parseStateJson(w.files[`${dir}/state.json`]!)?.status).toBe('open') // rewritten whole
})

test('state files: both copies unreadable: the refusal names the file; a task line opens it afresh and keeps the unreadable text beside it (F1)', async ($, on) => {
  const w = world()
  engine(on, w)
  const dir = `${JOURNAL}/${MAIN_KEY}/old-task`
  const torn = OLD_STATE().slice(0, 60)
  w.files[`${dir}/state.json`] = torn
  w.files[`${dir}/state.bak.json`] = OLD_STATE().slice(0, 30)
  await start($)
  const before = boardOf(w)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'old-task' } as any)
  expect(r.deny).toBe(`task "old-task" has a state file that cannot be read (${dir}/state.json): give its task line to open it afresh; the unreadable file is kept beside it.`)
  expect(boardOf(w)).toEqual(before)
  expect(Object.keys(w.files).some(p => p.includes('state.unreadable-'))).toBe(false) // a refusal writes nothing
  const opened: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, taskId: 'old-task', task: 'Fresh start' } as any)
  expect(opened.deny).toBeUndefined()
  const kept = stateUnreadablePath(JOURNAL, MAIN_KEY, 'old-task', T0)
  expect(kept).toBe(`${dir}/state.unreadable-20231114-221320.json`)
  expect(w.files[kept]).toBe(torn)
  const paths = w.fsWrites.map(x => x.path)
  expect(paths.indexOf(kept)).toBeLessThan(paths.indexOf(`${dir}/state.json`)) // kept before the new task's first write
  expect(parseStateJson(w.files[`${dir}/state.json`]!)).toMatchObject({ taskId: 'old-task', task: 'Fresh start' })
})

test('entries by file (F2): an entry whose shard line is lost is still found as context, and its completion is journaled (probe R2)', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'One try', { name: 's1', prompt: brief('first brief') })
  const folder = `${TASK1}/executing`
  const path = `${folder}/${entryName(T0, 's1', 'agent-one')}.md`
  delete w.files[`${folder}/.shards/${SESSION}.tsv`] // the line is lost (a torn or lost shard write)
  expect(w.files[path]).toBeDefined()
  await clock.advance(1000)
  await declare($, w, [unit('s3', 'sonnet', { context: ['task-1:s1'] })])
  const r: any = await spawn($, 'Use the result', { name: 's3', prompt: brief('Go on.') })
  expect(r.deny).toBeUndefined()
  expect(w.spawned[1].prompt).toContain(`Context (inlined by the Agent Board from ${path}):\n# task-1 · s1 · Do s1\n`)
  await complete($, 'agent-one', 'answer', 'first answer')
  expect(w.files[path]).toContain('\n## Result\nfirst answer')
  expect(w.files[path]).toContain(' · status: done\n')
  expect(w.files[`${folder}/index.md`]).toContain(`${entryName(T0, 's1', 'agent-one')}.md | s1 | sonnet | implement | done |`) // the index heals
})

test('entries by file (F2): a verdict on another session\'s entry with no shard line rebuilds its line from the file', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s9', 'opus', { kind: 'design' })], { phase: 'executing' })
  const folder = `${TASK1}/executing`
  const name = entryName(T0 - 5000, 's9', 'agent-other-1')
  const data: any = {
    taskId: 'task-1', unitId: 's9', label: 'Do s9', audit: AUDIT.opus, tier: 'opus', kind: 'design', phase: 'executing', wave: 1,
    agentId: 'agent-other-1', subagentType: workerType('opus'), model: OPUS, sessionId: 'sess-other', cwd: '/work/main', context: [],
    spawnedMs: T0 - 5000, endedMs: T0 - 1000, status: 'done', verdict: null, verdictMs: null, brief: 'their brief', result: 'their result', resumes: [],
  }
  const text = buildEntry(name, data).text
  w.files[`${folder}/${name}.md`] = text // no shard of any session names it
  await declare($, w, [unit('s9', 'opus', { kind: 'design', verdict: 'accepted' })])
  expect(w.files[`${folder}/${name}.md`]).toBe(text) // never written by this session
  const expected = phaseLineOfData(`${name}.md`, { ...data, verdict: 'accepted' })
  expect(w.files[`${folder}/.shards/${SESSION}.tsv`]).toContain(`\t${name}.md\t${expected}`)
  expect(w.files[`${folder}/index.md`]).toContain(`\n${expected}\n`)
  expect(w.files[`${TASK1}/index.md`]).toContain('\nexecuting | 1 | 1/0/0 |')
})

test('result parts: a result over the split size is written to its part files before the entry that names them (F4)', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  await spawn($, 'Write the module', { name: 's1', prompt: brief('Build it.') })
  const path = `${TASK1}/executing/${entryName(T0, 's1', 'agent-write')}.md`
  const mark = w.fsWrites.length
  await clock.advance(1000)
  await complete($, 'agent-write', 'answer', 'y'.repeat(4 * 1024 * 1024))
  const paths = w.fsWrites.slice(mark).map(x => x.path)
  const parts = paths.filter(p => /\.result(\.\d+)?\.md$/.test(p))
  expect(parts.length).toBeGreaterThan(0)
  for (const p of parts) expect(paths.indexOf(p)).toBeLessThan(paths.indexOf(path))
  expect(w.files[path]).toContain('results: stored beside this file')
})

// ---------------------------------------------------------------- 0.11.0: /journal

test('/journal is registered at session start; with no arguments it answers the status text', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  expect(w.commands.map(c => c.name)).toEqual(['board', 'journal'])
  expect(w.commands.find(c => c.name === 'journal')).toMatchObject({ description: COMMAND_DESCRIPTION, argumentHint: COMMAND_ARGUMENT_HINT })
  const r: any = await $.command.run({ command: 'journal', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as any)
  expect(r.text).toBe(statusText({ journalRoot: JOURNAL, nowMs: T0, tasks: [], audits: [], masking: true, content: 'full' }))
})

test('/journal prune ... confirm from an origin that is not the person\'s keystroke deletes nothing and answers the keystroke text', async ($, on) => {
  const w = world()
  const runs: string[][] = []
  on('process.run', (_: any, e: any) => {
    runs.push(e.argv ?? e)
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as any
  })
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  const before = { ...w.files }
  for (const origin of [{ kind: 'plugin', name: 'other' }, { kind: 'sdk' }]) {
    const r: any = await $.command.run({ command: 'journal', args: 'prune 30 confirm abcdef', origin, presentation: { isFullscreen: true, columns: 160 } } as any)
    expect(r.text).toBe(refusedText('origin', '30', 'abcdef'))
  }
  expect(runs).toEqual([])
  expect(w.files).toEqual(before)
})

// ---------------------------------------------------------------- 0.12.0: token figures (wiring)

test('AgentBoard: a call with units records boardSent under the active task: one call, the argument characters', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const args = { task: 'Count it', phase: 'executing', units: [unit('u1')] }
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, ...args } as any)
  expect(r.result).toMatch(/board updated/)
  const key = boardOf(w).taskId ?? ''
  expect(key).not.toBe('')
  expect(boardOf(w).boardSent[key]).toEqual({ calls: 1, chars: JSON.stringify(args).length })
  const more = { phase: 'testing' }
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, ...more } as any)
  expect(boardOf(w).boardSent[key]).toEqual({ calls: 2, chars: JSON.stringify(args).length + JSON.stringify(more).length })
})

test('AgentBoard: a refused call records nothing', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Count it', phase: 'executing' } as any)
  const before = JSON.stringify(boardOf(w).boardSent)
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'testing', agentId: 'agent-x' } as any)
  expect(r.deny).toMatch(/only the orchestrator/)
  expect(JSON.stringify(boardOf(w).boardSent)).toBe(before)
})

test('AgentBoard: a call that opens task x counts under x', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const args = { taskId: 'wb-x', task: 'Open x', phase: 'design' }
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, ...args } as any)
  expect(boardOf(w).taskId).toBe('wb-x')
  expect(boardOf(w).boardSent['wb-x']).toEqual({ calls: 1, chars: JSON.stringify(args).length })
  expect(boardOf(w).boardSent['']).toBeUndefined()
})

async function runBoard($: any, args: string) {
  return $.command.run({ command: 'board', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
}

test('/board tokens with the pane closed opens it on Tokens, answers TOKENS_SHOWN_TEXT and writes no ui.log', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Count it', phase: 'executing' } as any)
  w.uiLogs.length = 0
  const r: any = await runBoard($, '  Tokens ')
  expect(r.text).toBe(TOKENS_SHOWN_TEXT)
  expect(r.text).toBe('Agent Board: Tokens tab shown.')
  expect(w.opens).toBe(1)
  expect(w.panes).toHaveLength(1)
  expect(w.ui?.tab).toBe('tokens')
  expect(w.uiLogs).toEqual([])
  // already open on Tokens: it stays open
  expect((await runBoard($, 'tokens')).text).toBe(TOKENS_SHOWN_TEXT)
  expect(w.panes).toHaveLength(1)
  expect(w.opens).toBe(1)
  expect(w.uiLogs).toEqual([])
})

test('/board tokens when the pane cannot be placed answers TOKENS_WAITING_TEXT', async ($, on) => {
  const w = world()
  engine(on, w)
  w.placeOnOpen = false
  await start($)
  const r: any = await runBoard($, 'tokens')
  expect(r.text).toBe(TOKENS_WAITING_TEXT)
  expect(w.ui?.tab).toBe('tokens')
})

test('/board toggles as before and /board foo answers BOARD_USAGE_TEXT without toggling', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await runBoard($, 'foo')
  expect(r.text).toBe(BOARD_USAGE_TEXT)
  expect(w.panes).toHaveLength(0)
  expect(w.opens).toBe(0)
  expect((await runBoard($, '')).text).toBe('Agent Board opened.')
  expect(w.panes).toHaveLength(1)
  expect((await runBoard($, 'foo bar')).text).toBe(BOARD_USAGE_TEXT)
  expect(w.panes).toHaveLength(1)
})

test('/board is registered with argumentHint [tokens] and the new description', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const c = w.commands.find(x => x.name === 'board')
  expect(c).toMatchObject({ description: 'Open or close the Agent Board; /board tokens opens it on the Tokens tab', argumentHint: '[tokens]' })
  expect(BOARD_COMMAND_DESCRIPTION).toBe(c.description)
  expect(BOARD_COMMAND_HINT).toBe('[tokens]')
})

const mountPane = ($: any, surface: string, placement: 'dock' | 'inline' | 'widget' = 'dock') =>
  $.ui.mount({ plugin: 'flowestra', component: 'Pane', requestId: 'flowestra', surface, props: { ...PANE_PROPS(96), placement } })

test('pressing tab-tokens in the mounted pane draws the tokens tree and no agent-flow Client; tab-board brings the flow back', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Tab worker')
  const ui: any = await mountPane($, 'terminal')
  expect(await ui.find({ key: 'tokens' })).toBeUndefined()
  expect(await ui.find({ key: 'agent-flow' })).toBeDefined()
  await ui.press({ key: 'tab-tokens' })
  expect(w.ui?.tab).toBe('tokens')
  expect(await ui.find({ key: 'tokens' })).toBeDefined()
  expect(await ui.find({ key: 'agent-flow' })).toBeUndefined()
  expect(await ui.find({ type: 'Client' })).toBeUndefined()
  await ui.press({ key: 'tab-board' })
  expect(w.ui?.tab).toBe('board')
  expect(await ui.find({ key: 'tokens' })).toBeUndefined()
  expect(await ui.find({ key: 'agent-flow' })).toBeDefined()
  await ui.unmount()
})

test('on the desktop surface the tab switch draws tokens too; the widget seat draws no nav and always the Board tab', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Tab worker')
  const ui: any = await mountPane($, 'desktop')
  await ui.press({ key: 'tab-tokens' })
  expect(await ui.find({ key: 'tokens' })).toBeDefined()
  expect(await ui.find({ key: 'still-flow' })).toBeUndefined()
  await ui.unmount()
  // the stored tab is now tokens; the widget still draws the Board
  const widget: any = await mountPane($, 'desktop', 'widget')
  expect(await widget.find({ key: 'nav' })).toBeUndefined()
  expect(await widget.find({ key: 'tokens' })).toBeUndefined()
  expect(await widget.find({ key: 'still-flow' })).toBeDefined()
  await widget.unmount()
})

test('a ui value stored under ui-2 reads as Board', async ($, on) => {
  const w = world()
  engine(on, w)
  w.uiOld = true
  await start($)
  const ui: any = await mountPane($, 'desktop')
  expect(await ui.find({ key: 'nav' })).toBeDefined()
  expect(await ui.find({ key: 'tokens' })).toBeUndefined()
  expect(await ui.find({ key: 'still-flow' })).toBeDefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- 0.18.0: execution discipline wiring (W5)

const LEAD_SONNET = `flowestra:${LEAD_NAMES.sonnet}`
const ASSIGNMENT_HEAD = 'Assignment (set by Flowestra; your brief follows)'

test('0.18.0: a unit with delegate is spawned as its lead type; naming a lead type for a unit without delegate is refused (N0)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('d1', 'sonnet', { delegate: { workers: 2 } }), unit('p1', 'sonnet')])
  expect(await spawn($, 'Delegate worker', { name: 'd1' })).toEqual({ model: SONNET, agentId: 'agent-delegate' })
  expect(w.spawned.at(-1).subagentType).toBe(LEAD_SONNET)
  expect(boxOf(boardOf(w), 'agent-delegate').type).toBe(LEAD_SONNET)
  const n0 = `Spawn refused: ${LEAD_SONNET} is only for a unit whose delegate field allows nested workers. Spawn flowestra:sonnet-worker; Flowestra starts the lead type itself when delegate is set.`
  expect(await spawn($, 'Plain worker', { name: 'p1', subagentType: LEAD_SONNET })).toEqual({ deny: n0.replace(LEAD_SONNET, 'flowestra:sonnet-lead') })
  // a unit without delegate keeps the worker type
  await spawn($, 'Plain worker', { name: 'p1' })
  expect(w.spawned.at(-1).subagentType).toBe(workerType('sonnet'))
})

test('0.18.0: a Flowestra worker brief missing sections is refused (G-SEC); an exempt type with a one-line prompt is not', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1')])
  const refused: any = await spawn($, 'Write the module', { name: 's1', prompt: 'Build it.' })
  expect(refused.deny).toBe(
    'Spawn refused (policy §5): the brief has no TASK, SCOPE, ACCEPTANCE, CHECK and STOP WHEN section. Every brief states TASK, SCOPE, ACCEPTANCE (or TARGETS or DELIVERABLE), CHECK and STOP WHEN, each on a line of its own; workers see only the brief.',
  )
  expect(w.spawnCalls).toBe(0)
  const exempt: any = await spawn($, 'Statusline run', { subagentType: 'statusline-setup', prompt: 'Set up my status line.' })
  expect(exempt.deny).toBeUndefined()
  expect(w.spawned.at(-1).prompt).toBe('Set up my status line.') // the 0.17.3 spawn, untouched
})

test('0.18.0: an identical brief while the first agent runs is refused (G-DUP) and counted in the noticed line', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('s2')])
  await spawn($, 'Write the module', { name: 's1', prompt: brief('same') })
  const dup: any = await spawn($, 'Test the module', { name: 's2', prompt: brief('same') })
  expect(dup.deny).toMatch(/^Spawn refused: this brief is identical to the one agent agent-write \(unit "s1"\) is running now\./)
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('noticed since your last board update: 1 duplicate spawn refused')
  const again: any = await declare($, w, [])
  expect(again.result).not.toContain('noticed since')
})

test('0.18.0: the Assignment block is prepended for a unit with check, resource, budget, investigate or delegate, and not for a plain unit', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('c1', 'sonnet', { check: 'targeted' }), unit('p1', 'sonnet')])
  await spawn($, 'Check worker', { name: 'c1', prompt: brief('Run it.') })
  const sent: string = w.spawned.at(-1).prompt
  expect(sent.startsWith(`${ASSIGNMENT_HEAD}\nunit: c1 · task: task-1 · parent: orchestrator\n`)).toBe(true)
  expect(sent).toContain('\ncheck: targeted: report its result exactly; never call it passed before it has finished\n')
  expect(sent.endsWith(`\n\n${brief('Run it.')}`)).toBe(true)
  await spawn($, 'Plain worker', { name: 'p1', prompt: brief('Do it.') })
  expect(w.spawned.at(-1).prompt).toBe(brief('Do it.'))
})

test('0.18.0: the briefChars limit counts the Assignment block and the inlined context (G-LEN)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  w.files['/docs/big.md'] = 'y'.repeat(2000)
  await declare($, w, [unit('s1', 'sonnet', { context: ['/docs/big.md'] })])
  const r: any = await spawn($, 'Write the module', { name: 's1', prompt: brief('z'.repeat(59_900)) })
  expect(r.deny).toMatch(/^Spawn refused: the brief is \d+ characters with its context inlined; at most 60,000\./)
})

test('0.18.0: budget stop: a worker whose unit is past its minutes has its next tool call denied with the B1 text; the main loop is never stopped', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  await start($)
  await declare($, w, [unit('s1', 'sonnet', { budget: { minutes: 1 } })])
  await spawn($, 'Write the module', { name: 's1' })
  const ok: any = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'agent-write' } as any)
  expect(ok.result).toBe('ran')
  await clock.advance(61_000)
  const stopped: any = await $.tool.call({ tool: 'Bash', command: 'ls -la', agentId: 'agent-write' } as any)
  expect(stopped).toEqual({ deny: 'Flowestra: unit "s1" is past its 1-minute budget. Stop now and return your report with STATUS: PARTIAL: what you established and what is unresolved.' })
  const main: any = await $.tool.call({ tool: 'Bash', command: 'ls -la' } as any)
  expect(main.result).toBe('ran')
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('noticed since your last board update: 1 tool call stopped past a budget')
})

/** A tool beneath the plugin that answers the next calls from `answers` (the last repeats) and counts its calls. */
function mcpBeneath(on: any, tool: string, answers: any[]) {
  const seen = { calls: 0 }
  on('tool.call', { tool } as any, () => {
    const a = answers[Math.min(seen.calls, answers.length - 1)]
    seen.calls += 1
    return a
  })
  return seen
}

test('0.18.0: an MCP read-only transport failure is retried after 500 ms and 2 s and recorded recovered; the result is the tool\'s own', async ($, on) => {
  const w = world()
  const seen = mcpBeneath(on, 'mcp__srv__ping', [
    { result: 'x', text: 'fetch failed', isError: true, isReadOnly: true },
    { result: 'x', text: 'fetch failed', isError: true, isReadOnly: true },
    { result: 'pong', text: 'pong', isReadOnly: true },
  ])
  const clock = engine(on, w)
  await start($)
  const call = $.tool.call({ tool: 'mcp__srv__ping' } as any)
  await clock.settle()
  expect(seen.calls).toBe(1)
  await clock.advance(500)
  expect(seen.calls).toBe(2)
  await clock.advance(2000)
  const r: any = await call
  expect(seen.calls).toBe(3)
  expect(r.result).toBe('pong')
  expect(r.context).toBeUndefined()
  expect(w.files[AUDIT_FILE]).toMatch(/ \| mcp \| main \| mcp__srv__ping \| transport \| recovered \| attempts 3 \| /)
})

test('0.18.0: an MCP read-only transport failure that stays failed is returned as it is after the retries, with the guidance line once', async ($, on) => {
  const w = world()
  const seen = mcpBeneath(on, 'mcp__srv__ping', [{ result: 'x', text: 'fetch failed', isError: true, isReadOnly: true }])
  const clock = engine(on, w)
  await start($)
  const call = $.tool.call({ tool: 'mcp__srv__ping' } as any)
  await clock.settle()
  await clock.advance(500)
  await clock.advance(2000)
  const r: any = await call
  expect(seen.calls).toBe(3)
  expect(r.isError).toBe(true)
  expect(r.text).toBe('fetch failed')
  expect(r.context).toEqual(['Flowestra: mcp__srv__ping failed (transport). The connection failed; retry once later, then report it.'])
  expect(w.files[AUDIT_FILE]).toMatch(/ \| mcp \| main \| mcp__srv__ping \| transport \| failed \| attempts 3 \| fetch failed/)
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('noticed since your last board update: 1 MCP failure (transport 1)')
})

test('0.18.0: an MCP timeout of a call that is not read-only is not retried; the identical call is then denied once (M5)', async ($, on) => {
  const w = world()
  const seen = mcpBeneath(on, 'mcp__srv__save', [{ result: 'x', text: 'request timed out', isError: true }, { result: 'saved', text: 'saved' }])
  engine(on, w)
  await start($)
  const first: any = await $.tool.call({ tool: 'mcp__srv__save', name: 'a' } as any)
  expect(first.isError).toBe(true)
  expect(seen.calls).toBe(1)
  const second: any = await $.tool.call({ tool: 'mcp__srv__save', name: 'a' } as any)
  expect(second.deny).toMatch(/^Flowestra: the identical call to mcp__srv__save timed out 0 s ago and may have taken effect\./)
  expect(seen.calls).toBe(1)
  // once denied, it may run again
  const third: any = await $.tool.call({ tool: 'mcp__srv__save', name: 'a' } as any)
  expect(third.result).toBe('saved')
})

test('0.18.0: a guard that throws lets the tool run and its result stand', async ($, on) => {
  const w = world()
  engine(on, w)
  w.hollowBoard = true // the guard reads the board for the agent's unit: this read breaks it
  await start($)
  const r: any = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'agent-x' } as any)
  expect(r.result).toBe('ran')
  expect(r.deny).toBeUndefined()
})

test('0.20.0 (B2): a mark of an unknown unit is skipped with a note; the rest of the update applies', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('s2')])
  const before = boardOf(w)
  const only: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { ghost: 'accepted' } } as any)
  expect(only.deny).toBeUndefined()
  expect(only.result).toContain('adjusted: mark of "ghost" skipped: it is not a unit of task "task-1"')
  expect(boardOf(w).units).toEqual(before.units)
  const mixed: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2, mark: { ghost: 'accepted', s1: 'rejected' } } as any)
  expect(mixed.deny).toBeUndefined()
  expect(mixed.result).toContain('adjusted: mark of "ghost" skipped')
  expect(boardOf(w).wave).toBe(2)
  expect(boardOf(w).units.find(u => u.id === 's1')?.verdict).toBe('rejected')
  expect(boardOf(w).units.find(u => u.id === 's2')?.verdict ?? null).toBeNull()
  // a mark rule other than the unknown id still refuses
  const tiered: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { s2: 'done' } } as any)
  expect(tiered.deny).toBe('field "mark": unit "s2" has a tier; mark it accepted or rejected')
})

test('0.20.0 (B1, B3): a 5-word label and an over-long note are shortened with adjusted lines, and the spawns that follow are allowed', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const r: any = await declare($, w, [unit('c0b', 'sonnet', { label: 'Check K13 R7 F6 again' }), unit('d1', 'sonnet', { label: 'Write the state reducer tests' })], {
    findings: [{ id: 'f1', class: 'relevant', note: 'n'.repeat(250) }],
  })
  expect(r.deny).toBeUndefined()
  expect(r.result).toContain('adjusted: unit "c0b" label shortened to 4 words: "Check K13 R7 F6"')
  expect(r.result).toContain('adjusted: unit "d1" label shortened to 4 words: "Write the state reducer"')
  expect(r.result).toContain('adjusted: finding "f1" note shortened to 200 characters')
  expect(boardOf(w).units.find(u => u.id === 'c0b')?.label).toBe('Check K13 R7 F6')
  expect(boardOf(w).findings?.find(f => f.id === 'f1')?.note).toBe(`${'n'.repeat(199)}…`)
  const byName: any = await spawn($, 'Check K13 R7 F6 again', { name: 'c0b' })
  expect(byName).toEqual({ model: SONNET, agentId: 'agent-check' })
  const byLabel: any = await spawn($, 'Write the state reducer tests')
  expect(byLabel).toEqual({ model: SONNET, agentId: 'agent-write' })
  expect(boxOf(boardOf(w), 'agent-write').unitId).toBe('d1')
})

test('0.20.0 (B2): a renew of a budget that is not spent is ignored with a note and changes no budget', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  const before = boardOf(w).delivery
  expect(before).toBeDefined()
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2, delivery: { renew: 'expensive', limits: 'none known' } } as any)
  expect(r.deny).toBeUndefined()
  expect(r.result).toContain('adjusted: delivery renew expensive ignored: that budget is not spent')
  const after = boardOf(w).delivery!
  expect(after.grants).toEqual(before!.grants)
  expect(after.exhausted).toEqual(before!.exhausted)
  expect(after.limits).toBe('none known')
  expect(boardOf(w).wave).toBe(2)
})

test('0.18.0: AgentBoard answer lines: R1 a unit that became ready, O1 a changed objective', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [{ id: 'a', label: 'Do a', wave: 1, declared: 'pending' }, unit('b', 'sonnet', { dependsOn: ['a'], wave: 2 })], { task: 'Build X', phase: 'design' })
  const woke: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { a: 'done' } } as any)
  expect(woke.result.split('\n')[1]).toBe('ready: b')
  // the objective is the task line when the phase first reaches executing; changing the task after that is told
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing' } as any)
  const changed: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, task: 'Build Y' } as any)
  expect(changed.result.split('\n')[1]).toBe('objective changed after approval: it was "Build X"; tell the user if the approved objective changed')
})

test('0.18.0 (A5): attempts used up alone leave a finding open; the unit marked rejected settles it unresolved, and the next board answer says so once (F1)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const investigate = { finding: 'f1', question: 'why', value: 'high', stopWhen: 'found' }
  await declare($, w, [unit('u1', 'sonnet', { investigate, budget: { minutes: 10, attempts: 1 } })], { findings: [{ id: 'f1', class: 'relevant', note: 'odd result' }] })
  await spawn($, 'Probe it', { name: 'u1' })
  await complete($, 'agent-probe', 'answer')
  // (a) attempts used, no verdict: still open, no F1 line
  expect(boardOf(w).findings?.find(f => f.id === 'f1')?.state).toBe('open')
  const quiet: any = await declare($, w, [])
  expect(quiet.result).not.toContain('finding f1 is now unresolved')
  // (b) the orchestrator rejects the unit: unresolved, told once
  const answer: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { u1: 'rejected' } } as any)
  expect(boardOf(w).findings?.find(f => f.id === 'f1')?.state).toBe('unresolved')
  expect(answer.result).toContain('\nfinding f1 is now unresolved: unit "u1" spent its budget\n')
  const again: any = await declare($, w, [])
  expect(again.result).not.toContain('finding f1 is now unresolved')
})

test('0.18.0: the noticed line appears once and resets (a refused nested spawn is counted)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await spawn($, 'Nested helper', { parentAgentId: 'agent-x' })
  const first: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'design' } as any)
  expect(first.result).toContain('noticed since your last board update: 1 nested spawn refused')
  const second: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, phase: 'executing' } as any)
  expect(second.result).not.toContain('noticed since')
})

test('0.18.0: after a main-loop Agent call the ready units are told once as context', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('s2')])
  const first: any = await $.tool.call({ tool: 'Agent', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Write it' } as any)
  expect(first.context).toEqual(['Flowestra: ready to start now: s1, s2.'])
  const second: any = await $.tool.call({ tool: 'Agent', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Write more' } as any)
  expect(second.context).toBeUndefined()
  // a subagent's own Agent call is not told
  await declare($, w, [unit('s3')])
  const nested: any = await $.tool.call({ tool: 'Agent', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Deeper', agentId: 'agent-x' } as any)
  expect(nested.context).toBeUndefined()
})

test('0.18.0: a worker answer over 3,000 characters is counted as a long report with an audit line', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await work($, w, 'Long worker')
  await complete($, 'agent-long', 'answer', 'word '.repeat(700))
  expect(w.files[AUDIT_FILE]).toMatch(/ \| discipline \| agent-long \| long report \| 3500 characters/)
  const answer: any = await declare($, w, [])
  expect(answer.result).toContain('noticed since your last board update: 1 long report')
})

test('0.18.0: a main-loop answer that repeats the one before is told on the next tool result (C3, concise)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
  await complete($, undefined, 'answer', text)
  expect(((await $.tool.call({ tool: 'Bash', command: 'ls' } as any)) as any).context).toBeUndefined()
  await complete($, undefined, 'answer', text)
  const r: any = await $.tool.call({ tool: 'Bash', command: 'pwd' } as any)
  expect(r.context).toEqual(['Flowestra: your last message repeated most of the one before it; report only what changed.'])
  expect(((await $.tool.call({ tool: 'Bash', command: 'pwd2' } as any)) as any).context).toBeUndefined()
})

test('0.18.0: the discipline section follows the communication setting', { options: { communication: 'verbose' } }, async ($, on) => {
  const { main } = await composeBoth($, on)
  const section = main.find((s: any) => s.id === DISCIPLINE_ID)
  expect(section.text).toContain('Communication (verbose): explain progress and reasoning as you go.')
  expect(section.scope).toBe('session')
})

test('0.18.0: nestedDepth 2 lets a nested worker under a depth-2 unit start its own (level 3), and no deeper (N5)', { options: { nestedDepth: '2' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s2', 'sonnet', { delegate: { workers: 3, depth: 2 } })])
  await spawn($, 'Lead the work', { name: 's2' })
  await spawn($, 'Inspect module', { parentAgentId: 'agent-lead' })
  expect(boxOf(boardOf(w), 'agent-inspect').level).toBe(2)
  const deeper: any = await spawn($, 'Probe deeper', { parentAgentId: 'agent-inspect' })
  expect(deeper.deny).toBeUndefined()
  expect(boxOf(boardOf(w), 'agent-probe').level).toBe(3)
  // A12: the level-2 child may start the next level (lead type); the level-3 one is the plain worker
  expect(w.spawned.at(-2).subagentType).toBe(`flowestra:${LEAD_NAMES.sonnet}`)
  expect(w.spawned.at(-1).subagentType).toBe(workerType('sonnet'))
  const beyond: any = await spawn($, 'Search beyond', { parentAgentId: 'agent-probe' })
  expect(beyond.deny).toBe('Spawn refused: unit "s2" allows nested workers 2 level(s) below its worker, and this agent is at that depth. Do the work yourself.')
})

test('0.18.0: with the default nestedDepth a nested worker may not start its own (N5)', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s2', 'sonnet', { delegate: { workers: 3, depth: 2 } })])
  await spawn($, 'Lead the work', { name: 's2' })
  await spawn($, 'Check module', { parentAgentId: 'agent-lead' })
  const deeper: any = await spawn($, 'Check deeper', { parentAgentId: 'agent-check' })
  expect(deeper.deny).toBe('Spawn refused: unit "s2" allows nested workers 1 level(s) below its worker, and this agent is at that depth. Do the work yourself.')
})

test('0.18.0 (A11): the Assignment block states the depth capped by the nestedDepth setting', { options: { nestedDepth: '2' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s2', 'sonnet', { delegate: { workers: 3, depth: 3 } })])
  await spawn($, 'Lead the work', { name: 's2' })
  expect(w.spawned.at(-1).prompt).toContain('permitted: at most 3 nested worker(s) in all, 2 level(s) below you')
})

test('0.18.0 (A12): a haiku nested child is always the plain worker', { options: { nestedDepth: '3' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s2', 'sonnet', { delegate: { workers: 3, depth: 3 } })])
  await spawn($, 'Lead the work', { name: 's2' })
  await spawn($, 'Locate things', { parentAgentId: 'agent-lead', subagentType: workerType('haiku') })
  expect(w.spawned.at(-1).subagentType).toBe(workerType('haiku'))
})

// ---------------------------------------------------------------- 0.19.0: delivery velocity wiring (V7)

const lines = (r: any): string[] => String(r.result).split('\n')
const MSG = { role: 'user', text: 'the whole conversation', toolUses: [] }

/** One light-path unit (it writes, and its accepted check proves build and critical), declared with the phase executing: the task has a delivery record from the start. */
async function lightTask($: any, w: World, extra: Record<string, unknown> = {}): Promise<void> {
  await declare($, w, [unit('w', 'sonnet', { check: 'targeted', proves: ['build', 'critical'] })], { task: 'Ship it', phase: 'executing', ...extra })
}

/** The worker of `lightTask` runs and ends; the orchestrator accepts it and records the run instructions and the limits. */
async function deliverLight($: any, w: World): Promise<any> {
  await spawn($, 'Write it', { name: 'w' })
  await complete($, 'agent-write', 'answer')
  return $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { w: 'accepted' }, delivery: { run: 'npm start', limits: 'none known' } } as any)
}

test('0.19.0: a task that reaches executing gets a delivery record in the mode setting', { options: { deliveryMode: 'standard' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  expect(boardOf(w).delivery?.mode).toBe('standard')
})

test("0.19.0: runnable line once when the mode's state is reached", async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  const reached = await deliverLight($, w)
  expect(boardOf(w).delivery?.state).toBe('safe-to-run')
  // the lines F2, D1, D2, D3 and D4 follow the summary in the spec's order
  expect(lines(reached).slice(1, 4)).toEqual([
    'delivery task-1: none → safe-to-run',
    'runnable: task task-1 is safe-to-run, what experimental mode needs; tell the user, with its run instructions and limits',
    'progress: task-1: done 1/1 · running none · blockers none · to deliver: nothing',
  ])
  expect(lines(reached)).toHaveLength(5) // and the tracked-workers line
  const again: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2 } as any)
  expect(again.result).not.toContain('runnable:')
  expect(again.result).not.toContain('delivery task-1')
})

test('0.19.0: the state change is audited as a delivery line', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  await deliverLight($, w)
  const audit = w.files[AUDIT_FILE] ?? ''
  expect(audit).toContain(' | delivery | task-1 | none → safe-to-run\n')
})

test('0.19.0: the deliveryMode setting reaches the discipline section', { options: { deliveryMode: 'production' } }, async ($, on) => {
  const { main } = await composeBoth($, on)
  const section = main.find((s: any) => s.id === DISCIPLINE_ID)
  expect(section.text).toContain('Delivery (production): build the whole approved spec')
})

test('0.19.0: the settings flow through to the new task, and the budget scale to the limits in the journal state', { options: { deliveryMode: 'production', deliveryBudgets: 'tight' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w, { repo: '/work/main' })
  await spawn($, 'Write it', { name: 'w' })
  expect(boardOf(w).delivery?.mode).toBe('production')
  const state = Object.entries(w.files).find(([path]) => path.endsWith('/state.md'))?.[1] ?? ''
  expect(state).toContain('delivery: production')
  // tight halves the production table: expensive 16 -> 8
  expect(state).toContain('expensive 0/8')
})

test('0.19.0: the guard counts a source write and an expensive run against the task, and a spent budget is told once', { options: { deliveryBudgets: 'tight' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  await spawn($, 'Write it', { name: 'w' })
  await complete($, 'agent-write', 'answer')
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { w: 'accepted' } } as any) // nothing is ready any more
  await $.tool.call({ tool: 'Edit', file_path: '/work/main/src/a.ts', old_string: 'a', new_string: 'b' } as any)
  expect(boardOf(w).delivery?.writes).toBe(1)
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Full suite, expect all pass' } as any)
  await $.tool.call({ tool: 'Bash', command: 'pytest', description: 'Python suite, expect all pass' } as any)
  expect(boardOf(w).delivery?.used.expensive).toBe(2)
  expect(boardOf(w).delivery?.exhausted.expensive).toBeUndefined()
  await $.tool.call({ tool: 'Bash', command: 'cargo test', description: 'Rust suite, expect all pass' } as any)
  expect(boardOf(w).delivery?.used.expensive).toBe(3)
  expect(boardOf(w).delivery?.exhausted.expensive).toBeDefined()
  expect(auditWrites(w).map(x => x.text).join('')).toMatch(/ \| delivery \| task-1 \| budget expensive spent \| 3\/3\n/)
  const told: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2 } as any)
  expect(told.result).toContain('budget expensive spent in task task-1 (3/3): decide to deliver, defer, isolate or escalate; to go on, send delivery renew expensive')
  const quiet: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 3 } as any)
  expect(quiet.result).not.toContain('budget expensive spent')
  // the next expensive run is held, and counted in the noticed line
  const held: any = await $.tool.call({ tool: 'Bash', command: 'go test ./...', description: 'Another suite, expect all pass' } as any)
  expect(held.deny).toContain('has used its 3 expensive run(s)')
  const noticed: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 4 } as any)
  expect(noticed.result).toContain('noticed since your last board update: 1 expensive run held')
})

test('0.19.0: a guard that throws still lets the tool run, with a delivery task open', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  w.hollowBoard = true
  const r: any = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'agent-x' } as any)
  expect(r.result).toBe('ran')
  expect(r.deny).toBeUndefined()
})

test('0.19.0: a spawn records its folder for the guard: a subagent run is held as a rerun of the same folder', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  await spawn($, 'Write it', { name: 'w', cwd: '/work/other' })
  expect(w.spawned.at(-1).cwd).toBe('/work/other')
  await $.tool.call({ tool: 'Bash', command: 'npm run build', description: 'Build, expect it to pass', agentId: 'agent-write' } as any)
  const same: any = await $.tool.call({ tool: 'Bash', command: 'npm run build', description: 'Build, expect it to pass', agentId: 'agent-write' } as any)
  expect(same.deny).toContain('no source file has changed since')
  // the main loop works in another folder: the same command is not a rerun there
  const main: any = await $.tool.call({ tool: 'Bash', command: 'npm run build', description: 'Build, expect it to pass' } as any)
  expect(main.deny).toBeUndefined()
})

test('0.19.0: AS2 runs a full check unit in the background while units are ready', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('i'), unit('rv', 'sonnet', { kind: 'review' }), unit('f', 'sonnet', { kind: 'execute', check: 'full', proves: ['regression'] })], { task: 'Ship it', phase: 'executing' })
  await spawn($, 'Impl it', { name: 'i' })
  await complete($, 'agent-impl', 'answer')
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { i: 'accepted' } } as any) // implemented: the full check may start
  const gone: any = await spawn($, 'Fullrun the check', { name: 'f', tool_use_id: 'tu-full' })
  expect(gone.deny).toBeUndefined()
  expect(w.spawned.at(-1).background).toBe(true)
  // the Agent hook tells it once, before the ready line
  const told: any = await $.tool.call({ tool: 'Agent', tool_use_id: 'tu-full', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Fullrun the check' } as any)
  expect(told.context[0]).toBe('Flowestra: unit f runs in the background so units rv can start; you are told when it ends.')
  expect(told.context[1]).toBe('Flowestra: ready to start now: rv.')
  const again: any = await $.tool.call({ tool: 'Agent', tool_use_id: 'tu-full', subagent_type: workerType('sonnet'), prompt: 'go', description: 'Fullrun the check' } as any)
  expect((again.context ?? []).some((c: string) => c.includes('runs in the background'))).toBe(false)
})

test('0.19.0: AS2 leaves a check unit alone when no other unit is ready, and a plain unit alone', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('s1'), unit('s2', 'sonnet', { check: 'integration', proves: ['regression'], dependsOn: ['s1'] })], { task: 'Ship it', phase: 'executing' })
  await spawn($, 'Write it', { name: 's1' })
  expect(w.spawned.at(-1).background).toBe(false)
  await complete($, 'agent-write', 'answer')
  await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { s1: 'accepted' } } as any)
  await spawn($, 'Integrate it', { name: 's2' })
  expect(w.spawned.at(-1).background).toBe(false) // nothing else was ready
})

test('0.19.0: a composer prompt sets userTurnAt; a task notification or slash command does not', async ($, on) => {
  const w = world()
  const clock = engine(on, w)
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  await start($)
  await declare($, w, [unit('s1')], { task: 'Ship it' })
  const submit = (extra: Record<string, unknown>) => $.prompt.submit({ text: 'go on', ...extra } as any)
  await submit({ origin: { kind: 'task-notification' } })
  expect(boardOf(w).userTurnAt).toBeUndefined()
  await submit({ origin: { kind: 'composer' }, command: { name: 'board', args: '' } })
  expect(boardOf(w).userTurnAt).toBeUndefined()
  await submit({ origin: { kind: 'composer' }, isMeta: true })
  expect(boardOf(w).userTurnAt).toBeUndefined()
  await submit({ origin: { kind: 'composer' } })
  expect(boardOf(w).userTurnAt).toBe(T0)
  await clock.advance(5000)
  await submit({ origin: { kind: 'bridge' } })
  expect(boardOf(w).userTurnAt).toBe(T0 + 5000)
})

test('0.19.0: session.compact inserts the delivery state after the summary for the main conversation only', async ($, on) => {
  const w = world()
  engine(on, w)
  const seen: any[] = []
  on('session.compact', (_: any, e: any) => {
    seen.push(e)
    return { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }, { role: 'assistant', text: 'kept', toolUses: [] }] }
  })
  await start($)
  // no task open: the summary goes through as the engine made it, with the instruction added
  const bare: any = await $.session.compact({ instructions: 'the plan', trigger: 'plugin', messages: [MSG] } as any)
  expect(bare.messages.map((m: any) => m.text)).toEqual(['SUMMARY', 'kept']) // no task open: nothing appended
  expect(seen[0].instructions).toBe('the plan\n\nKeep Flowestra task ids, unit ids and finding ids exactly as written.')
  await lightTask($, w)
  await spawn($, 'Write it', { name: 'w' })
  const done: any = await $.session.compact({ trigger: 'manual', messages: [MSG] } as any)
  expect(done.messages).toHaveLength(2) // no message added
  expect(done.messages[1].text).toBe('kept')
  const state = done.messages[0]
  expect(state.role).toBe('user')
  expect(state.text.startsWith('SUMMARY\n\nFlowestra state after compaction')).toBe(true)
  expect(state.text).toContain('task task-1 · executing · experimental mode · none, done needs safe-to-run')
  expect(state.text).toContain('units: running w')
  expect(state.text).toContain('budgets: investigations 0/2')
  expect(state.text.length - 'SUMMARY\n\n'.length).toBeLessThanOrEqual(900)
  expect(seen[1].instructions).toBe('Keep Flowestra task ids, unit ids and finding ids exactly as written.')
  // a subagent's own compaction and a precompute pass untouched
  const sub: any = await $.session.compact({ agentId: 'agent-write', trigger: 'auto', messages: [MSG] } as any)
  expect(sub.messages.map((m: any) => m.text)).toEqual(['SUMMARY', 'kept'])
  expect(seen[2].instructions).toBeUndefined()
  const pre: any = await $.session.compact({ trigger: 'precompute', messages: [MSG] } as any)
  expect(pre.messages.map((m: any) => m.text)).toEqual(['SUMMARY', 'kept'])
  expect(seen[3].instructions).toBeUndefined()
})

test('0.19.0: a compaction a hook beneath vetoed is returned as it is', async ($, on) => {
  const w = world()
  engine(on, w)
  on('session.compact', () => ({ skip: 'not now' }))
  await start($)
  await lightTask($, w)
  const r: any = await $.session.compact({ trigger: 'manual', messages: [MSG] } as any)
  expect(r.skip).toBe('not now')
})

test('0.19.0 (B2): closing a delivery task below its mode writes the close audit line with the shortfall', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  const refused: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, close: true } as any)
  expect(refused.deny).toBe('close: task "task-1" is none and experimental mode needs safe-to-run: send delivery shortfall with the reason in this update to close it below that')
  const closed: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, close: true, delivery: { shortfall: 'the user dropped it' } } as any)
  expect(closed.deny).toBeUndefined()
  expect(auditWrites(w).map(x => x.text).join('')).toContain(' | delivery | task-1 | closed at none: the user dropped it\n')
})

test('0.19.0: the answer lines F2, D1, D2, D3, D4 follow the summary in the spec order, before the noticed line', { options: { deliveryBudgets: 'tight' } }, async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare(
    $,
    w,
    [unit('w', 'sonnet', { check: 'targeted', proves: ['build', 'critical'] }), unit('r1', 'sonnet', { remedies: 'f1' }), unit('r2', 'sonnet', { remedies: 'f2' })],
    {
      task: 'Ship it',
      phase: 'executing',
      findings: [
        { id: 'f1', class: 'correction', cause: 'introduced', note: 'wrong total' },
        { id: 'f2', class: 'correction', cause: 'introduced', note: 'wrong tax' },
      ],
    },
  )
  await spawn($, 'Alpha repair', { name: 'r1' })
  await spawn($, 'Beta repair', { name: 'r2' })
  await spawn($, 'Write it', { name: 'w' })
  for (const id of ['agent-alpha', 'agent-beta', 'agent-write']) await complete($, id, 'answer')
  await spawn($, 'Nested helper', { parentAgentId: 'agent-x' }) // a counter for the noticed line
  const r: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, mark: { w: 'accepted', r1: 'accepted', r2: 'accepted' }, delivery: { run: 'npm start', limits: 'f1 and f2 are not fixed' } } as any)
  const text = lines(r)
  const at = (needle: string) => text.findIndex(l => l.startsWith(needle))
  const order = [
    'finding f1: its remediation budget is spent; record its decision (isolate, defer or escalate)',
    'delivery task-1: none → safe-to-run',
    'runnable: task task-1 is safe-to-run',
    'budget remediation spent in task task-1 (2/2)',
    'progress: task-1:',
    'noticed since your last board update',
  ].map(at)
  expect(order.every(i => i > 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
})

test('0.19.0 (B6): a Blocking: pass counts the blocking budget only', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await declare($, w, [unit('w', 'sonnet', { check: 'targeted', proves: ['build', 'critical'] }), unit('s1')], { task: 'Ship it', phase: 'executing' })
  const r: any = await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Blocking: suite that s1 waits on, expect all pass' } as any)
  expect(r.deny).toBeUndefined()
  expect(boardOf(w).delivery?.used.blocking).toBe(1)
  expect(boardOf(w).delivery?.used.expensive).toBe(0)
})

test('0.19.0: a compacted summary that carries the engine handle is rebuilt without it, with the state appended', async ($, on) => {
  const w = world()
  engine(on, w)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [], handle: 'h-1' }, { role: 'assistant', text: 'kept', toolUses: [], handle: 'h-2' }] }))
  await start($)
  await lightTask($, w)
  const r: any = await $.session.compact({ trigger: 'manual', messages: [MSG] } as any)
  expect(r.messages).toHaveLength(2)
  expect(r.messages[0].handle).toBeUndefined()
  expect(r.messages[0].text).toContain('SUMMARY\n\nFlowestra state after compaction')
  expect(r.messages[1].handle).toBe('h-2')
})

test('0.19.0: a resume keeps the folder recorded at its first spawn', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  await spawn($, 'Write it', { name: 'w', cwd: '/work/other' })
  await spawn($, 'Write it', { name: 'w', resume: { agentId: 'agent-write' } })
  const build = { tool: 'Bash', command: 'npm run build', description: 'Build, expect it to pass', agentId: 'agent-write' }
  await $.tool.call(build as any)
  const again: any = await $.tool.call(build as any)
  expect(again.deny).toContain('no source file has changed since') // still keyed to /work/other
})

test('0.19.0: the runnable line is told once per task, though the state drops and returns', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  const first = await deliverLight($, w)
  expect(first.result).toContain('runnable: task task-1')
  const dropped: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, findings: [{ id: 'b1', class: 'blocking', note: 'broken', blocks: ['w'] }] } as any)
  expect(dropped.result).toContain('delivery task-1: safe-to-run → ')
  expect(boardOf(w).delivery?.state).not.toBe('safe-to-run')
  const back: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, findings: [{ id: 'b1', class: 'blocking', note: 'broken', blocks: ['w'], state: 'resolved' }] } as any)
  expect(boardOf(w).delivery?.state).toBe('safe-to-run')
  expect(back.result).toContain('→ safe-to-run')
  expect(back.result).not.toContain('runnable:')
})

// ---------------------------------------------------------------- 0.19.1: tree fingerprint, ran, ledger, patterns

const BUILD = { tool: 'Bash', command: 'npm run build', description: 'Blocking: build, expect it to pass' } as any

/** A stub for $.process.run: every git call is recorded; `diff` is what `git diff` prints, `fail` makes every call exit 128. */
function gitStub(on: any, st: { diff: string; fail: boolean; runs: { argv: string[]; init: any }[]; peak?: number }): void {
  let open = 0
  on('process.run', async (_: any, e: any) => {
    open += 1
    st.peak = Math.max(st.peak ?? 0, open)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    open -= 1
    st.runs.push({ argv: [...e.argv], init: e.init })
    if (st.fail) return { value: { exitCode: 128, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } } as any
    const out = e.argv[1] === 'rev-parse' ? 'abc123\n' : e.argv[1] === 'diff' ? st.diff : ''
    return { value: { exitCode: 0, stdout: out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as any
  })
}

test('0.19.1: the git fingerprint is computed before and after a build or suite call, in its folder, and for no other call', async ($, on) => {
  const w = world()
  const st: { diff: string; fail: boolean; runs: { argv: string[]; init: any }[]; peak?: number } = { diff: '', fail: false, runs: [] }
  gitStub(on, st)
  engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call({ tool: 'Bash', command: 'ls', description: 'List' } as any)
  await $.tool.call({ tool: 'Read', file_path: '/x' } as any)
  await $.tool.call({ tool: 'Bash', command: 'npm run build', description: 'Build, expect it to pass', run_in_background: true } as any)
  expect(st.runs).toEqual([])
  await $.tool.call(BUILD)
  expect(st.runs.map(r => r.argv.slice(1).join(' '))).toEqual([
    'rev-parse HEAD', 'diff HEAD --no-color --no-ext-diff', 'ls-files -o --exclude-standard',
    'rev-parse HEAD', 'diff HEAD --no-color --no-ext-diff', 'ls-files -o --exclude-standard',
  ])
  expect(st.runs[0]!.init).toMatchObject({ cwd: '/work/main', timeoutMs: 2000 })
  expect(st.peak).toBe(3) // the three git commands run together, not one after another
})

test('0.20.0: a heredoc whose body says npm test computes no fingerprint; a real npm test does', async ($, on) => {
  const w = world()
  const st: { diff: string; fail: boolean; runs: { argv: string[]; init: any }[]; peak?: number } = { diff: '', fail: false, runs: [] }
  gitStub(on, st)
  engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call({ tool: 'Bash', command: "cat > notes.md <<'EOF'\nrun npm test\nEOF", description: 'Write notes' } as any)
  expect(st.runs).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Suite, expect all pass' } as any)
  expect(st.runs.map(r => r.argv[1])).toContain('rev-parse') // the real suite run is fingerprinted
})

test('0.19.1: X2 releases a build rerun when the git fingerprint changed with no Edit, and holds it when it did not', async ($, on) => {
  const w = world()
  const st = { diff: '', fail: false, runs: [] as { argv: string[]; init: any }[] }
  gitStub(on, st)
  engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call(BUILD)
  const held: any = await $.tool.call(BUILD)
  expect(held.deny).toContain('no source file has changed since')
  st.diff = 'diff --git a/x b/x\n+changed outside Claude Code\n' // an edit made by hand, not by an Edit call
  const released: any = await $.tool.call(BUILD)
  expect(released.deny).toBeUndefined()
})

test('0.19.1: a failed git call leaves no fingerprint: the rerun is held as in 0.19.0', async ($, on) => {
  const w = world()
  const st = { diff: '', fail: true, runs: [] as { argv: string[]; init: any }[] }
  gitStub(on, st)
  engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call(BUILD)
  st.diff = 'changed'
  const held: any = await $.tool.call(BUILD)
  expect(held.deny).toContain('no source file has changed since')
})

test('0.19.1: a git call that cannot start (rejects) is the same as a failed one', async ($, on) => {
  const w = world()
  on('process.run', () => {
    throw new Error('spawn git ENOENT')
  })
  engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call(BUILD)
  const held: any = await $.tool.call(BUILD)
  expect(held.deny).toContain('no source file has changed since')
})

/** A no-tier check unit the orchestrator carries out itself, with the command it ran. */
const ranUnit = (id: string, ran: string, declared = 'done'): Record<string, unknown> => ({ id, label: `Check ${id}`, wave: 1, declared, check: 'targeted', proves: ['regression'], ran })

test('0.19.1: a unit whose ran command passed since the last source change is marked verified; an unverified one is told once', async ($, on) => {
  const w = world()
  const st = { diff: '', fail: true, runs: [] as { argv: string[]; init: any }[] }
  gitStub(on, st)
  engine(on, w)
  await start($)
  await declare($, w, [unit('i'), ranUnit('v', 'npm test', 'pending'), ranUnit('n', 'npm run lint-all', 'pending')], { task: 'Ship it', phase: 'executing' })
  await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Blocking: full suite, expect all pass' } as any)
  const r: any = await declare($, w, [ranUnit('v', 'npm test'), ranUnit('n', 'npm run lint-all')])
  expect(boardOf(w).delivery?.verified).toEqual({ v: boardOf(w).delivery?.writes })
  expect(r.result).toContain('unit n: no passing run of its ran command since the last source change was seen; it counts as self-declared')
  expect(r.result).not.toContain('unit v:')
  const again: any = await $.tool.call({ tool: BOARD_TOOL_FULL_NAME, wave: 2 } as any)
  expect(again.result).not.toContain('unit n:')
  // a source write changes delivery.writes: the line is told again
  await $.tool.call({ tool: 'Edit', file_path: '/work/main/src/a.ts', old_string: 'a', new_string: 'b' } as any)
  const later: any = await declare($, w, [ranUnit('n', 'npm run lint-all')])
  expect(later.result).toContain('unit n: no passing run')
  expect(later.result).toContain('unit v: no passing run') // the passing run no longer follows the last source change
})

test('0.19.1: the guard ledger is saved to session state and restored by session.start after a reload', async ($, on) => {
  const w = world()
  const st = { diff: '', fail: true, runs: [] as { argv: string[]; init: any }[] }
  gitStub(on, st)
  const clock = engine(on, w)
  await start($)
  await lightTask($, w)
  await $.tool.call({ tool: 'Bash', command: 'ls', description: 'List' } as any)
  expect(w.guardSaves).toBe(1) // the first save is at once
  await $.tool.call({ tool: 'Bash', command: 'pwd', description: 'Where' } as any)
  await $.tool.call(BUILD)
  expect(w.guardSaves).toBe(1) // coalesced: one timer for the two
  await clock.advance(2500)
  expect(w.guardSaves).toBe(2)
  // a reload: the module's memory is gone, the session state is not
  await start($)
  const held: any = await $.tool.call(BUILD)
  expect(held.deny).toContain('no source file has changed since')
})

test('0.19.1: a failed ledger save is ignored; session.end writes a pending save', async ($, on) => {
  const w = world({ failGuardSaves: 1 })
  engine(on, w)
  await start($)
  const first: any = await $.tool.call({ tool: 'Bash', command: 'ls', description: 'List' } as any)
  expect(first.result).toBe('ran')
  await $.tool.call({ tool: 'Bash', command: 'pwd', description: 'Where' } as any)
  expect(w.guardSaves).toBe(1)
  await $.session.end({ reason: 'exit', sessionId: 's1' } as any)
  expect(w.guardSaves).toBe(2)
})

test('0.19.1: the repo patterns file makes a custom command a build, read once per folder', async ($, on) => {
  const w = world({ files: { '/work/main/.flowestra/expensive.json': JSON.stringify({ build: ['^make everything'] }) } })
  engine(on, w)
  await start($)
  await lightTask($, w)
  const make = { tool: 'Bash', command: 'make everything now', description: 'Blocking: build, expect it to pass' } as any
  await $.tool.call(make)
  const held: any = await $.tool.call(make)
  expect(held.deny).toContain('no source file has changed since')
  expect(w.patternReads).toBe(1)
})

test('0.19.1: without a patterns file the same command is no build, and a missing file is read once too', async ($, on) => {
  const w = world()
  engine(on, w)
  await start($)
  await lightTask($, w)
  const make = { tool: 'Bash', command: 'make everything now', description: 'Blocking: build, expect it to pass' } as any
  await $.tool.call(make)
  const again: any = await $.tool.call(make)
  expect(again.deny).toBeUndefined()
  expect(w.patternReads).toBe(1)
})
