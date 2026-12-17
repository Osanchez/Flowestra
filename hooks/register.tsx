// Agent Board wiring (spec 2.2, 2.4, 2.7, 2.8, 7; visual layer 0.4.0; Model
// Routing Policy 0.6.0): every hook of the mod. Events feed the pure reducers in
// state.ts and detail.ts, the board, live, detail, ui and log values live in
// $.state, the pane and the band are drawn by view.tsx, and the orchestrator's
// tool, prompt sections (the board's and the Model Routing Policy's) and /board
// come from board.ts. The three tier workers (workers.ts) are registered at
// session start; the built-in types they replace are hidden from the model's
// listing. A worker's tier is measured from its model: Haiku workers are drawn
// in the leads row, everyone else in the workers row, each tied to the unit the
// orchestrator declared (tier, kind, audit line, verdict, spec).
//
// Where the files live (B3.5): one config root, CLAUDE_CONFIG_DIR when set and
// not empty, else `<HOME>/.claude`, else `<USERPROFILE>/.claude`, else
// `<plugin root>/data` (journal.ts's configRoot).
//
// The audit file: every spawn a declared unit covers appends one line,
// `<ISO time> | <unit id> | <agent id> | <audit line>`, to
// `<config root>/flowestra/audit/<session id>.log`. Appends are serialised
// through a queue of their own and never break the spawn.
//
// Tasks and the work journal (0.7.0): the AgentBoard tool opens, switches,
// resumes (from the journal's state.json) and closes tasks; its answer to an
// update that opens, resumes or switches a task carries that task's state.
// Every spawn a tiered unit covers gets a journal entry under
// `<config root>/flowestra/journal/<repo-key>/<task-id>/<phase>/` (brief at
// spawn, result at completion, verdict line when a verdict changes), with the
// indexes above it and the task's state.md / state.json. The journal is written
// through a queue of its own (journal-fs.ts's `journaled`): a failure there never
// touches the spawn, the board or the tool's answer. Concurrent sessions (option
// J1): this session writes only its own entries and its own shard file
// (`.shards/<sid8>.tsv`) in each folder; every index.md is regenerated from the
// folder's shards, and once more if a shard changed while it was written.
//
// The journal's file layer (0.11.0): every read and write of the journal, the
// one journal queue and the one cache of this session's shard files live in
// journal-fs.ts, shared with upkeep.ts, so a runtime has one of each. Entries
// are found by listing their files (a lost shard line hides nothing); each
// state.json has a backup copy, state.bak.json; result parts are written before
// the entry that names them. What is written is masked and stored less at write
// time (redact.ts's storedEntryData, from the settings journalMasking and
// journalContent, read once in `register`), audit-file lines are masked too, and
// the brief a worker receives is never changed by either. `/journal` (upkeep.ts)
// shows, prunes and checks the journal; nothing is ever deleted on its own, and
// that command's prune, confirmed by the person's own typed code, is the only
// way anything in the journal is deleted.
//
// Every write to the board goes through changeBoard, which compares the board
// before and after and pushes what changed (a worker spawned or ended, the
// phase moved) onto the session log (log.ts). A reset (first load, /clear) is
// not logged; /clear empties the log.
//
// Board writes run one at a time: each changeBoard body (read before, update,
// read after, log push) is one link of a module-level promise chain
// (boardQueue), and so is the /clear reset. Events arrive concurrently (a
// subagent's turn.start races the agent.spawn hook's bookkeeping); without the
// queue two bodies could read the same `before` and both log one new worker.
// A link that throws rejects only its own caller; the chain carries on.
//
// The flow diagram (lead box, plan box, fan-out, worker cards, fan-in, return
// box) is a surface module (flow.client.tsx) drawn in the pane on the
// terminal: it animates on its own clock from the flow props handed here and
// posts `{ select: id }` (ui.message) when a worker card is pressed. Other
// surfaces get the view's own still stack. The 1-second clock keeps going
// while an ended worker's card lingers, so its card drops out of the props on
// time.
//
// Safety (2.8): the mod denies nothing but the AgentBoard tool's own answer,
// the spawns the Model Routing Policy does not allow (§1, §8, §9, a missing
// spec file, a context item that names no journal entry or file): the spawn
// gate (state.ts's spawnCheck), and forks: a fork from the main loop is refused
// by the gate, and an Agent tool call whose `subagent_type` is `fork` by a
// `tool.call` hook on the Agent tool. Every refusal path (the gate, the fork
// hook, the spec check, the context resolution) runs inside guard.ts's
// runCheck: an error in it refuses nothing unless the setting gateOnError is
// refuse; the board-free fallback check still refuses forks, replaced
// built-ins and a model a worker may not run on; each failure is counted and
// shown. Hiding the built-in agent types and `fork` from the model's listing
// (agent.offer) is the same policy's §1.
//
// Gate health and ungated agents (0.11.0): a check of the gate that fails with
// an error (the spawn check, the spec check, the context check, the fork check,
// or the spawn hook itself) is a check failure; a lost record of a checked
// spawn (its bookkeeping, an audit-file line) a record failure. Both are
// counted in the gate atom (with a module mirror, kept when a state write
// fails), written to the audit file as `!gate-error` lines and to the session
// log; the first check failure of a module load is also told once in the
// transcript. While any check failed the status line and the band read "gate
// degraded" until the mod loads again (session start or reload, not /clear),
// and the AgentBoard answer carries a gate line. Agents the gate passes
// without holding them to a unit (workflow agents, a resume of an agent no unit
// covered, the exempt types) are marked ungated on their box, never linked to a
// unit, given a `!ungated` audit-file line and no journal entry; agents first
// seen by another event are marked unseen. A nested spawn (0.18.0) is allowed
// only under a unit whose `delegate` field says so, and carries no unit of its
// own. The setting gateOnError (`allow` by default,
// `refuse`) decides whether a spawn the gate could not check starts or is
// refused.
//
// Rewrites: the mod changes a spawn it lets through in four ways only, all for
// a Flowestra worker spawn a declared unit covers (or, for the last two, a
// nested one under such a unit). When the unit names `context`, the text of
// each item is appended to the prompt (W3, under a heading saying it was
// inlined by the Agent Board); when the call gives no `cwd` and the active
// task's repository differs from the session's root, `cwd` is set to that
// repository; the Assignment block (contract.ts) is put in front of the brief
// when the unit has check, resource, budget, investigate or delegate fields
// or the spawn is nested; and a unit with `delegate` has its worker type
// replaced by the tier's lead type. No other kind of spawn is touched (A3).
// The tool-call guard (guard-calls.ts) never changes a result but by appending
// context lines, and may deny a call before it runs. Nothing else of a spawn is changed. Every other bit of
// bookkeeping is wrapped, so a failure inside it still hands on what `next(e)`
// gave.
//
// Worker models (0.10.0): the three settings opusWorkers, sonnetWorkers and
// haikuWorkers say which model runs each tier's work; models.ts derives it from
// the options, once, in `register`, and it reaches the worker registration, the
// spawn gate, the board's spawn bookkeeping and the prompt note. The mod never
// changes the main session's model.

import { atom, read, update } from 'claude-code'
import type { AgentSpawnInput, EngineInterface, Next, Register, Timer, ToolCallInput, ToolCallResult, TurnUsage } from 'claude-code'

import type { Board, SavedLedger, DeliveryMode, DeliveryState, GateCheck, GateFault, GateHealth, GateOutcome, LogEntry, TaskSlot, Tier, Unit, UngatedMark, Verdict, WorkerModels } from '../types'
import { communicationMode, nestedDepthOf } from './comms'
import type { CommMode } from './comms'
import { BUDGET_NAMES, atLeast, budgetScaleOf, compactionText, deliveryModeOf, limitOf, progressLine, requiredState } from './delivery'
import type { BudgetScale } from './delivery'
import { assignmentBlock, missingSections } from './contract'
import { failOpen, runCheck } from './guard'
import { AUDIT_CAP, C3_CONTEXT, afterCall, beforeCall, checkReport, classifyMcp, commandClass, loadLedger, newLedger, parsePatterns, RERUN_MIN_MS, saveLedger, stableHash, treeFingerprint, verifiedRun } from './guard-calls'
import type { BeforeResult, CallInfo, CallLedger, CallResult, CallTask, ExtraPatterns } from './guard-calls'
import {
  GATE_SHAPE,
  UNGATED_SHORT,
  classifySpawn,
  emptyHealth,
  faultError,
  gateAnswerLine,
  gateFaultLine,
  gateLogText,
  gateNotice,
  gateOnError,
  isCheck,
  recordFault,
  strictRefusal,
  ungatedLine,
} from './gate'
import {
  buildEntry,
  entryFromText,
  entryName,
  entryPath,
  extractContext,
  fitLine,
  parseContextItem,
  parseEntryFileName,
  parseStateJson,
  parseStateWriter,
  phaseDir,
  phaseLineOfData,
  repoDir,
  repoIndexLine,
  repoKey,
  rootIndexLine,
  sid8,
  stateJson,
  stateJsonPath,
  stateMd,
  stateMdPath,
  stateUnreadablePath,
  taskDir,
  taskLineOf,
  withContext,
} from './journal'
import type { ContextStatus, EntryData, EntryStatus, ResolvedContext, StateInput } from './journal'
import {
  auditFilePath,
  journalRootOf,
  journaled,
  listEntryFiles,
  listOrNone,
  readOrNull,
  readShards,
  readStateText,
  readWholeEntry,
  regenIndex,
  writeShard,
  writeStateFiles,
} from './journal-fs'
import { journalPolicy, maskLine, storedEntryData } from './redact'
import type { JournalPolicy } from './redact'
import { registerJournalCommand, runJournalCommand } from './upkeep'
import { failureText } from './prune'

// entryFromText moved to journal.ts (0.11.0); re-exported for the tests that import it from here.
export { entryFromText } from './journal'
import {
  answerBoardCall,
  summarizeUpdate,
  BOARD_USAGE_TEXT,
  TOKENS_FAILED_TEXT,
  TOKENS_SHOWN_TEXT,
  TOKENS_WAITING_TEXT,
  boardCommandText,
  registerBoardCommand,
  registerBoardTool,
  toolArguments,
  wantsBoardSection,
  withFlowestraSections,
} from './board'
import { injectedParts } from './report'
import type { Injected } from './report'
import { effortsFromOptions, modelsFromOptions, modelsNote } from './models'
import type { WorkerEfforts } from './models'
import { workflowMode } from './workflow'
import type { BoardToggleResult, BoardUpdate } from './board'
import {
  BOARD_SHAPE,
  LIVE_SHAPE,
  MAIN_ID,
  anythingLingering,
  anythingRunning,
  applyBoardSent,
  applyBoardUpdate,
  applyComplete,
  applySpawn,
  applyStep,
  applyToolCall,
  applyTurnStart,
  auditIssue,
  barred,
  barredUnit,
  blockingFindingFor,
  boardFreeCheck,
  bumpDelivery,
  coveringUnit,
  deliveryReport,
  denyFork,
  emptyBoard,
  emptyLive,
  isQuiet,
  openTask,
  otherEnded,
  otherTaskOf,
  readyUnits,
  reconcile,
  resetBoard,
  rootOf,
  rowAgents,
  runTier,
  settleDelivery,
  settleFindings,
  shownBoxes,
  slotOf,
  spawnCheck,
  taskSlots,
  tierOf,
  unitBudgetState,
  markVerified,
  unitState,
  ungatedOf,
  updateRefusal,
  skipUnappliable,
} from './state'
import type { CompleteInfo, ListEntry, SpawnRequest } from './state'
import {
  DETAIL_SHAPE,
  UI_SHAPE,
  detailComplete,
  detailSpawn,
  detailToolEnd,
  detailToolStart,
  dropSelection,
  emptyDetail,
  emptyUi,
  selectCard,
  selectScope,
  selectTab,
} from './detail'
import { LOG_SHAPE, emptyLog, logDiff, logPush } from './log'
import { drawTokens } from './tokens'
import { drawBand, drawPane, flowProps } from './view'
import type { ViewModel } from './view'
import { LEAD_NAMES, isLeadType, tierOfWorkerType, workerSpecs } from './workers'

// The same values as state.ts's boardAtom and liveAtom (same refs, initial
// values and shape tags), made here because validate reads only an atom made
// in the file that passes it to read/update. The log's atom lives only here.
const boardAtom = atom({ plugin: 'flowestra', key: 'board' } as const, emptyBoard(0), { shape: BOARD_SHAPE })
const liveAtom = atom({ plugin: 'flowestra', key: 'live' } as const, emptyLive(), { shape: LIVE_SHAPE })
const detailAtom = atom({ plugin: 'flowestra', key: 'detail' } as const, emptyDetail(), { shape: DETAIL_SHAPE })
const uiAtom = atom({ plugin: 'flowestra', key: 'ui' } as const, emptyUi(), { shape: UI_SHAPE })
const logAtom = atom({ plugin: 'flowestra', key: 'log' } as const, emptyLog(), { shape: LOG_SHAPE })
// Gate health (0.11.0): its own atom, so a board that cannot be read never loses the count.
const gateAtom = atom({ plugin: 'flowestra', key: 'gate' } as const, emptyHealth(0), { shape: GATE_SHAPE })

// The guard ledger kept in session state (0.19.1), so a mod reload keeps it.
const GUARD_SHAPE = 'guard-1'
const guardAtom = atom({ plugin: 'flowestra', key: 'guard' } as const, saveLedger(newLedger()), { shape: GUARD_SHAPE })

const PANE_ID = 'flowestra'
const PANE_TITLE = 'Agent Board'
const TICK_MS = 1000
const RECONCILE_EVERY_TICKS = 5

// The running clock. A module variable is right here: a hot reload drops the
// old environment's timers together with this variable (reference: "timers
// run until cancelled or until the module reloads"), and the reloaded
// module's session.start starts a fresh one, so ticks never double.
let ticker: Timer | null = null
let ticks = 0

// The board-write queue: every changeBoard body and the /clear reset run as one
// link of this chain, in order, never interleaved. A module variable for the
// same reason as the clock's: a hot reload drops it with the old module.
let boardQueue: Promise<void> = Promise.resolve()

// The audit file's own append queue: each append (read, then write the whole
// file) is one link, so two spawns never lose a line to each other.
let auditQueue: Promise<void> = Promise.resolve()

// The journal's own write queue is journal-fs.ts's `journaled`: every journal
// job (a spawn's entry, a completion, a verdict, a task's slot change, a
// `/journal` run) is one link, so two jobs never interleave their
// read-modify-writes of this session's shard files. Neither queue blocks the
// other.

// The journal settings (masking, content), as `register` read them from the
// options: a module variable, set once per module load by `register` (a setting
// change reloads the module), so the audit file's appends and the entry writes
// read the same policy without a parameter through the gate-health code.
let policyNow: JournalPolicy = { masking: true, content: 'full' }

// The gate's health as this module load counted it: updated first (a plain
// assignment) on every failure, so the count survives a state write that
// fails; read beside the gate atom (readGate). `gateNoticed`: the one-time
// transcript notice has been given in this module load. Both are reset by
// session.start, and a hot reload drops them with the old module.
let gateMirror: GateHealth = emptyHealth(0)
let gateNoticed = false

// The communication and nestedDepth settings (0.18.0), set once per module load by `register` like policyNow.
let commNow: CommMode = 'concise'
let effortsNow: WorkerEfforts = {} // 0.20.0: the worker effort settings (B5)
let nestedDepthNow: 1 | 2 | 3 = 1
// The deliveryMode and deliveryBudgets settings (0.19.0), set once per module load by `register`.
let deliveryModeNow: DeliveryMode = 'experimental'
let budgetScaleNow: BudgetScale = 'default'

// Execution discipline (0.18.0), all in module memory (a reload drops it; session.start resets it):
// the tool-call guard's ledger, the counters the "noticed" answer line reports, the finding settlements
// made at a completion or a spawn (told on the next board answer), the ready units already announced
// per task, the briefs of the workers this module load started (for the restated-brief detector), and
// the main loop's previous answer (for the repeat detector, C3).
let ledger: CallLedger = newLedger()
type Noticed = {
  mcp: Record<string, number>; poll: number; rerun: number; budget: number; nested: number; dup: number; long: number; restates: number
  expensive: number; invalidate: number; async: number // 0.19.0: the guard's expensive-run, cache-clearing and foreground-run holds
}
const emptyNoticed = (): Noticed => ({ mcp: {}, poll: 0, rerun: 0, budget: 0, nested: 0, dup: 0, long: 0, restates: 0, expensive: 0, invalidate: 0, async: 0 })
let noticed: Noticed = emptyNoticed()
let pendingSettled: string[] = []
let announced = new Map<string, Set<string>>()
const BRIEFS_MAX = 200
let briefs = new Map<string, string>()
let previousMain = ''
let c3Pending = false

// Delivery velocity (0.19.0), module memory like the above. `spawnCwds`: where each agent this module load
// started runs (X2 compares folders). `asyncNotes`: spawns AS2 rewrote to the background, by the Agent
// call's tool_use_id, told once by the Agent hook. The pending lines are what settlements made outside an
// AgentBoard answer (a completion, a spawn, a guard counter) leave for the next one: state changes (D1, D2),
// remediation budgets spent (F2), tasks whose progress is due (D4); `budgetTold` remembers which spent
// budget (task, name) was told at which `exhausted` time (D3).
const spawnCwds = new Map<string, string>()
type AsyncNote = { unit: string; others: string[] }
let asyncNotes = new Map<string, AsyncNote>()
type StateChange = { taskId: string; from: DeliveryState; to: DeliveryState; selfDeclared: boolean }
let pendingChanges: StateChange[] = []
let pendingRemediation: string[] = []
let progressDue = new Set<string>()
let budgetTold = new Map<string, number>()
let runnableTold = new Set<string>() // D2: tasks whose runnable line was told (once per task)

function resetDelivery(): void {
  asyncNotes = new Map()
  pendingChanges = []
  pendingRemediation = []
  progressDue = new Set()
  budgetTold = new Map()
  runnableTold = new Set()
}

// 0.19.1: the repo's command patterns (<cwd>/.flowestra/expensive.json), read once per folder (at most 20 kept);
// the ranTold lines (unit ran-command not verified, told once per delivery.writes); the coalesced ledger save.
const PATTERNS_CAP = 20
const patternsByCwd = new Map<string, ExtraPatterns>()
const ranTold = new Map<string, number>()
const SAVE_EVERY_MS = 2000
let lastSaveAt = -Infinity
let saveDirty = false
let saveTimer: { cancel: () => void } | null = null

function resetDiscipline(): void {
  patternsByCwd.clear()
  ranTold.clear()
  saveDirty = false
  if (saveTimer) {
    try {
      saveTimer.cancel()
    } catch {
      // nothing to stop
    }
  }
  saveTimer = null
  spawnCwds.clear()
  resetDelivery()
  ledger = newLedger()
  noticed = emptyNoticed()
  pendingSettled = []
  announced = new Map()
  briefs = new Map()
  previousMain = ''
  c3Pending = false
}

/** Keeps the folder an agent runs in (X2); the oldest go past BRIEFS_MAX. */
function rememberCwd(agentId: string, cwd: string): void {
  spawnCwds.delete(agentId)
  spawnCwds.set(agentId, cwd)
  while (spawnCwds.size > BRIEFS_MAX) spawnCwds.delete(spawnCwds.keys().next().value as string)
}

/** Keeps a worker's brief for the restated-brief detector; the oldest go past BRIEFS_MAX. */
function rememberBrief(agentId: string, prompt: string): void {
  briefs.delete(agentId)
  briefs.set(agentId, prompt)
  while (briefs.size > BRIEFS_MAX) briefs.delete(briefs.keys().next().value as string)
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** The "noticed since your last board update" line from the counters, or '' when none moved; the counters reset. */
function takeNoticed(): string {
  const n = noticed
  noticed = emptyNoticed()
  const parts: string[] = []
  const mcp = Object.entries(n.mcp).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const failures = mcp.reduce((sum, [, c]) => sum + c, 0)
  if (failures > 0) parts.push(`${plural(failures, 'MCP failure')} (${mcp.map(([k, c]) => `${k} ${c}`).join(', ')})`)
  if (n.poll > 0) parts.push(`${plural(n.poll, 'polling call')} held`)
  if (n.rerun > 0) parts.push(`${plural(n.rerun, 'rerun')} held`)
  if (n.budget > 0) parts.push(`${plural(n.budget, 'tool call')} stopped past a budget`)
  if (n.nested > 0) parts.push(`${plural(n.nested, 'nested spawn')} refused`)
  if (n.dup > 0) parts.push(`${plural(n.dup, 'duplicate spawn')} refused`)
  if (n.expensive > 0) parts.push(`${plural(n.expensive, 'expensive run')} held`)
  if (n.invalidate > 0) parts.push(`${plural(n.invalidate, 'cache-clearing command')} held`)
  if (n.async > 0) parts.push(`${plural(n.async, 'foreground run')} held`)
  if (n.long > 0) parts.push(plural(n.long, 'long report'))
  if (n.restates > 0) parts.push(`${plural(n.restates, 'report')} restating ${n.restates === 1 ? 'its' : 'their'} brief`)
  return parts.length === 0 ? '' : `noticed since your last board update: ${parts.join(', ')}`
}

type Settled = Array<{ taskId: string; findingId: string; unitId: string }>

/** F1: one line per finding a settlement turned unresolved. */
const settledLines = (settled: Settled): string[] => settled.map(s => `finding ${s.findingId} is now unresolved: unit "${s.unitId}" spent its budget`)

/** What this session needs to rewrite one of its own journal entries. */
type JournalEntry = {
  root: string // the journal root
  key: string // the repo key
  repo: string // the repository, absolute
  taskId: string
  phase: string // the phase folder ('unset' before any)
  name: string // the entry name (no .md)
  data: EntryData
}

// This session's own entries, by agent id: a module map, so a hot reload
// empties it; an entry missing from it is rebuilt on demand from its file
// (rebuildEntry), found through the board's box and the task's phase shards.
const journalEntries = new Map<string, JournalEntry>()

/** Runs `body` as the next link of the board-write queue; settles (or rejects) with that link alone. */
function queued(body: () => Promise<void>): Promise<void> {
  const link = boardQueue.then(body)
  boardQueue = link.catch(() => undefined) // a failed link never breaks the chain
  return link
}

// ---------------------------------------------------------------- helpers ($ only in top-level declarations)

async function now($: EngineInterface): Promise<number> {
  return $.clock.now()
}

/**
 * Every write to the board but a reset: read it, apply `fn`, read it again,
 * and push what changed onto the session log, stamped `at`. The log's part is
 * wrapped: a failure there never loses the board update. The whole body is one
 * link of the board-write queue, so two calls never interleave.
 */
async function changeBoard($: EngineInterface, fn: (b: Board) => Board, at: number): Promise<void> {
  await queued(() => changeBoardNow($, fn, at))
}

/**
 * changeBoard with settlement (0.18.0, 0.19.0): `fn`'s board goes through settleFindings and then
 * settleDelivery (the derived state, remediation budgets) in the same write, and what findings settled is
 * returned. A settlement that throws leaves the board as `fn` (or the step before) made it. What the delivery
 * settlement changed is queued for the next answer and written to the audit file (noteDelivery).
 */
async function changeAndSettle($: EngineInterface, fn: (b: Board) => Board, at: number): Promise<Settled> {
  let settled: Settled = []
  let first: Board | null = null
  let last: Board | null = null
  let changes: StateChange[] = []
  let remediation: Array<{ taskId: string; findingId: string }> = []
  await changeBoard(
    $,
    b => {
      first = b
      let next = fn(b)
      try {
        const r = settleFindings(next, at)
        settled = r.settled
        next = r.board
      } catch {
        settled = []
      }
      changes = []
      remediation = []
      try {
        const d = settleDelivery(next, at, budgetScaleNow)
        next = d.board
        changes = d.changes.map(c => ({ ...c, selfDeclared: slotOf(d.board, c.taskId)?.delivery?.selfDeclared === true }))
        remediation = d.remediation
      } catch {
        changes = []
        remediation = []
      }
      last = next
      return next
    },
    at,
  )
  try {
    if (first !== null && last !== null) await noteDelivery($, first, last, changes, remediation, at)
  } catch {
    // the delivery lines are missing this time; the board stands
  }
  return settled
}

/** An audit line under the shared 200-line cap of the guard's ledger (the cap line once, then none); null past it. */
function cappedAudit(line: string, at: number): string | null {
  if (ledger.auditCount < AUDIT_CAP) {
    ledger.auditCount++
    return line
  }
  if (!ledger.auditCapped) {
    ledger.auditCapped = true
    return `${new Date(at).toISOString()} | discipline | - | audit cap | further lines counted only`
  }
  return null
}

const openUnitStates = (board: Board, slot: TaskSlot): UnitStateName[] => slot.units.map(u => unitState(board, u, slot.taskId))
type UnitStateName = ReturnType<typeof unitState>

/**
 * What one board write changed in the delivery records (0.19.0): the state changes and spent remediation
 * budgets are queued for the next answer (D1, D2, F2), a task whose last running unit ended is marked for a
 * progress line (D4), and the audit file gets the delivery lines (state, mode, budget spent or renewed after
 * a user turn, and B2's close below the mode's state). Runs after the write; never throws into it.
 */
async function noteDelivery(
  $: EngineInterface,
  before: Board,
  after: Board,
  changes: StateChange[],
  remediation: Array<{ taskId: string; findingId: string }>,
  at: number,
): Promise<void> {
  const iso = new Date(at).toISOString()
  const lines: string[] = []
  for (const c of changes) {
    pendingChanges.push(c)
    progressDue.add(c.taskId)
    lines.push(`${iso} | delivery | ${c.taskId} | ${c.from} → ${c.to}`)
  }
  for (const r of remediation) pendingRemediation.push(`finding ${r.findingId}: its remediation budget is spent; record its decision (isolate, defer or escalate)`)
  for (const slot of taskSlots(after)) {
    const d = slot.delivery
    if (d === undefined) continue
    const was = slotOf(before, slot.taskId)
    const wd = was?.delivery
    if (slot.status === 'closed') {
      if (was !== null && was.status !== 'closed' && !atLeast(d.state, requiredState(d.mode))) {
        lines.push(`${iso} | delivery | ${slot.taskId} | closed at ${d.state}: ${d.shortfall?.reason ?? '-'}`)
      }
      continue
    }
    if (was !== null && wd !== undefined) {
      if (wd.mode !== d.mode) lines.push(`${iso} | delivery | ${slot.taskId} | mode ${wd.mode} → ${d.mode}`)
      const ran = openUnitStates(before, was).includes('running')
      if (ran && !openUnitStates(after, slot).includes('running')) progressDue.add(slot.taskId)
    }
    for (const name of BUDGET_NAMES) {
      const had = wd?.exhausted?.[name]
      const has = d.exhausted?.[name]
      if (had === undefined && has !== undefined) lines.push(`${iso} | delivery | ${slot.taskId} | budget ${name} spent | ${d.used[name]}/${limitOf(d.mode, budgetScaleNow, name, d.grants)}`)
      else if (had !== undefined && has === undefined) lines.push(`${iso} | delivery | ${slot.taskId} | renewed ${name} after user turn`)
    }
  }
  for (const line of lines) await auditLine($, cappedAudit(line, at))
}

/** The settlements made outside an AgentBoard answer (a completion, a spawn): told on the next board answer. */
function keepSettled(settled: Settled): void {
  pendingSettled.push(...settledLines(settled))
}

/** changeBoard's body; run only as a link of the board-write queue. */
async function changeBoardNow($: EngineInterface, fn: (b: Board) => Board, at: number): Promise<void> {
  let before: Board | null = null
  try {
    before = await read($, boardAtom)
  } catch {
    before = null
  }
  await update($, boardAtom, fn)
  if (before === null) return
  try {
    const after = await read($, boardAtom)
    const entries = logDiff(before, after, at)
    if (entries.length > 0) await update($, logAtom, log => logPush(log, entries))
  } catch {
    // the log misses this change; the board has it
  }
}

/** The /clear reset of the board, through the queue so it never lands inside a link. */
async function resetBoardQueued($: EngineInterface, at: number): Promise<void> {
  await queued(async () => {
    await update($, boardAtom, () => resetBoard(at))
  })
}

/** Moves `live.now` to an event's time, so arrows and elapsed times match the board. */
async function touchNow($: EngineInterface, at: number): Promise<void> {
  await update($, liveAtom, live => ({ ...live, now: at }))
}

async function reconcileNow($: EngineInterface): Promise<void> {
  const list = (await $.agent.list()) as readonly ListEntry[]
  const at = await now($)
  await changeBoard($, b => reconcile(b, list, at), at)
}

/** Whether the clock has work: something runs, or an ended worker's card still lingers in the row. */
function clockWanted(board: Board, at: number): boolean {
  return anythingRunning(board) || anythingLingering(board, at)
}

/**
 * One clock tick: `live.now` moves on every tick, the last included, so a
 * lingering card leaves the flow props on time; a selection whose card left
 * its row (the leads' or the workers') is dropped; every fifth tick reconciles; the clock stops itself
 * once nothing runs or lingers.
 */
async function tick($: EngineInterface): Promise<void> {
  const at = await now($)
  ticks += 1
  await update($, liveAtom, live => ({ ...live, now: at }))
  if (ticks % RECONCILE_EVERY_TICKS === 0) {
    try {
      await reconcileNow($)
    } catch {
      // the list could not be read this time; the next fifth tick tries again
    }
  }
  const board = await read($, boardAtom)
  try {
    const present = rowAgents(board, at).map(b => b.id)
    await update($, uiAtom, u => dropSelection(u, present))
  } catch {
    // the selection is checked again on the next tick
  }
  if (!clockWanted(board, at)) stopClock()
}

function stopClock(): void {
  if (ticker) ticker.cancel()
  ticker = null
}

/** Starts the 1-second tick when something runs or lingers and none is going. */
async function ensureClock($: EngineInterface): Promise<void> {
  if (ticker) return
  const board = await read($, boardAtom)
  const at = await now($)
  if (!clockWanted(board, at)) return
  if (ticker) return // another call started it while this one awaited
  ticks = 0
  ticker = $.clock.every(TICK_MS, () => {
    tick($).catch(() => undefined)
  })
}

/** A press on a worker's card (posted by the flow module): select it, or clear the selection when it is the one selected. */
async function pressCard($: EngineInterface, id: string): Promise<void> {
  if (id === MAIN_ID) return
  const board = await read($, boardAtom)
  if (!board.agents[id]) return
  await update($, uiAtom, u => selectCard(u, id))
}

async function paneIsOpen($: EngineInterface): Promise<{ open: boolean; placed: boolean }> {
  const panes = await $.ui.panes()
  const pane = panes.find(p => p.id === PANE_ID)
  return { open: pane !== undefined, placed: pane?.isPlaced === true }
}

async function setPaneOpen($: EngineInterface, open: boolean): Promise<void> {
  await update($, liveAtom, live => (live.paneOpen === open ? live : { ...live, paneOpen: open }))
}

async function openPane($: EngineInterface): Promise<boolean> {
  const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
  await setPaneOpen($, true)
  return opened.isPlaced
}

// ---------------------------------------------------------------- bookkeeping per event

/** Registers the worker types of the available tiers and, with the communication setting, the lead types. Never throws. */
async function registerWorkerTypes($: EngineInterface, models: WorkerModels, comm: CommMode): Promise<void> {
  for (const spec of workerSpecs(models, comm, effortsNow)) {
    try {
      await $.agent.register(spec)
    } catch (error) {
      $.ui.log(`flowestra: worker ${spec.name} not registered: ${String(error)}`)
    }
  }
}

async function onSessionStart($: EngineInterface, models: WorkerModels): Promise<void> {
  await registerWorkerTypes($, models, commNow) // never throws
  const at = await now($)
  const board = await read($, boardAtom)
  if (board.loadedAt === 0) await update($, boardAtom, () => resetBoard(at))
  await update($, liveAtom, live => ({ ...live, now: at }))
  try {
    await reconcileNow($)
  } catch {
    // no list yet; the next lifecycle event reconciles
  }
  try {
    await setPaneOpen($, (await paneIsOpen($)).open)
  } catch {
    // keep what live says
  }
  await ensureClock($)
}

async function toggleBoard($: EngineInterface): Promise<BoardToggleResult> {
  const { open } = await paneIsOpen($)
  if (open) {
    await $.ui.close({ id: PANE_ID })
    await setPaneOpen($, false)
    return 'closed'
  }
  return (await openPane($)) ? 'opened' : 'waiting'
}

/** `/board tokens`: the Tokens tab is selected, then the pane is opened unless it already is. */
async function showTokens($: EngineInterface): Promise<string> {
  await update($, uiAtom, u => selectTab(u, 'tokens'))
  const state = await paneIsOpen($)
  if (state.open) return state.placed ? TOKENS_SHOWN_TEXT : TOKENS_WAITING_TEXT
  return (await openPane($)) ? TOKENS_SHOWN_TEXT : TOKENS_WAITING_TEXT
}

type SpawnSeen = {
  agentId: string
  description: string
  subagentType: string
  model: string
  name?: string
  parentAgentId?: string
  promptChars: number
  prompt: string
  resumed: boolean
  models: WorkerModels
  ungated: UngatedMark | null // the gate did not hold it to a unit (0.11.0)
  nestedUnder?: string | null // 0.18.0: the root unit key of a nested child
  level?: number
  childTier?: Tier | null
  briefHash?: string | null
}

/**
 * Whether a spec path names no file on disk. When the check itself fails it
 * counts as there (`missing` false) and gives the fault (`spec check`).
 */
async function specIsMissing($: EngineInterface, spec: string | null | undefined): Promise<{ missing: boolean; fault: GateFault | null }> {
  if (typeof spec !== 'string' || spec === '') return { missing: false, fault: null }
  const r = await runCheck(async () => !(await $.fs.exists(spec)))
  if (r.ok) return { missing: r.value ?? false, fault: null }
  return { missing: false, fault: await faultOf($, 'spec check', r.error) }
}

type SpawnFields = Pick<
  AgentSpawnInput,
  'subagentType' | 'model' | 'name' | 'description' | 'fork' | 'workflow' | 'resume' | 'parentAgentId'
>

/**
 * The Model Routing Policy's refusal (§1, §8, §9, a missing spec file, a
 * context item that did not resolve) for an Agent call, or null when it may
 * start (state.ts's spawnCheck). Runs inside runCheck: an error here means no
 * refusal, and is given back as a fault (`spawn check`), beside the spec
 * check's own fault.
 */
async function spawnRefusal(
  $: EngineInterface,
  e: SpawnFields,
  contextMissing: string | null,
  models: WorkerModels,
  plan: BriefPlan = NO_PLAN,
): Promise<{ refusal: string | null; faults: GateFault[] }> {
  const faults: GateFault[] = []
  const r = await runCheck(async () => {
    const board = await read($, boardAtom)
    // a nested spawn carries no unit of its own (0.18.0): the spec is not looked up for it
    const unit = e.parentAgentId !== undefined ? null : coveringUnit(board, { name: e.name, description: e.description })
    let specMissing = false
    if (unit !== null) {
      const spec = await specIsMissing($, unit.spec)
      specMissing = spec.missing
      if (spec.fault !== null) faults.push(spec.fault)
    }
    const extra: Partial<SpawnRequest> = {
      parentAgentId: e.parentAgentId ?? null,
      now: await now($),
      nestedDepthMax: nestedDepthNow,
      ...(isLeadType(e.subagentType) ? { lead: true } : {}),
      ...plan.fields,
    }
    return spawnCheck(board, { ...spawnRequest(e, models), ...extra, specMissing, contextMissing })
  })
  if (!r.ok) faults.push(await faultOf($, 'spawn check', r.error))
  return { refusal: r.ok ? r.value : null, faults }
}

/** The gate's request for an Agent call, with nothing read from the board or the disk. */
function spawnRequest(e: SpawnFields, models: WorkerModels): SpawnRequest {
  return {
    subagentType: e.subagentType,
    workerTier: tierOfWorkerType(e.subagentType),
    model: e.model,
    name: e.name,
    description: e.description,
    fork: e.fork,
    workflow: e.workflow !== undefined,
    resume: e.resume !== undefined,
    resumeOf: e.resume?.agentId ?? null,
    nested: e.parentAgentId !== undefined,
    models,
    budgetScale: budgetScaleNow,
  }
}

/**
 * What a Flowestra worker or lead spawn needs beyond the gate's old inputs (0.18.0, A3): its brief rules'
 * inputs (`fields`), the Assignment block, the lead type a delegating unit's spawn is rewritten to, and,
 * for a nested spawn, the root unit's key, the child's level and tier. Every other kind of spawn (exempt
 * types, workflow agents, resumes, forks, refused built-ins) gets NO_PLAN: its request is the 0.17.3 one.
 */
type BriefPlan = {
  fields: Pick<SpawnRequest, 'briefHash' | 'briefMissing' | 'briefChars'> | Record<string, never>
  block: string | null
  lead: string | null
  nested: { key: string; level: number; tier: Tier } | null
  hash: string | null
}
const NO_PLAN: BriefPlan = { fields: {}, block: null, lead: null, nested: null, hash: null }

const tierOfUnit = (u: Pick<Unit, 'tier'> | null | undefined): Tier | null => (u?.tier === 'opus' || u?.tier === 'sonnet' || u?.tier === 'haiku' ? u.tier : null)

/**
 * The plan for `e`, whose prompt reaches the engine as `inlinedPrompt` (context inlined) behind the block.
 * Reads the board; runs inside runCheck by the caller.
 */
async function briefPlan($: EngineInterface, e: AgentSpawnInput, inlinedPrompt: string): Promise<BriefPlan> {
  if (classifySpawn(e) !== 'checked' || e.fork || tierOfWorkerType(e.subagentType) === null) return NO_PLAN
  const board = await read($, boardAtom)
  const at = await now($)
  const hash = stableHash(e.prompt.trim().replace(/\s+/g, ' ').toLowerCase())
  const missing = missingSections(e.prompt) // on the prompt as the call gave it
  let block: string | null = null
  let lead: string | null = null
  let nested: BriefPlan['nested'] = null
  if (e.parentAgentId !== undefined) {
    const parent = board.agents[e.parentAgentId]
    const root = parent ? rootOf(board, parent) : null
    const rootTier = tierOfUnit(root?.unit)
    if (parent && root && rootTier !== null) {
      const minutes = root.unit.budget?.minutes
      const run = board.unitRuns?.[root.key]
      const minutesLeft = minutes !== undefined && run ? Math.max(0, Math.ceil(minutes - (at - run.firstAt) / 60000)) : undefined
      const taskId = root.key.slice(0, root.key.indexOf(':'))
      const cappedDepth = Math.min(root.unit.delegate?.depth ?? 1, nestedDepthNow) // A11: what N5 enforces
      const childLevel = (parent.level ?? 1) + 1
      const childTier = tierOfWorkerType(e.subagentType)!
      block = assignmentBlock({
        unitId: root.unit.id,
        taskId: taskId === '' ? null : taskId,
        tier: rootTier,
        budget: root.unit.budget,
        delegate: root.unit.delegate && { ...root.unit.delegate, depth: cappedDepth },
        nested: { parentId: e.parentAgentId, rootId: root.unit.id, ...(minutesLeft !== undefined ? { minutesLeft } : {}) },
      })
      nested = { key: root.key, level: childLevel, tier: childTier }
      // A12: a child that may itself start the next level is the tier's lead type
      if ((childTier === 'sonnet' || childTier === 'opus') && childLevel < 1 + cappedDepth) lead = `flowestra:${LEAD_NAMES[childTier]}`
    }
  } else {
    const unit = coveringUnit(board, { name: e.name, description: e.description })
    const tier = tierOfUnit(unit)
    if (unit !== null && tier !== null) {
      block = assignmentBlock({
        unitId: unit.id,
        taskId: board.taskId,
        tier,
        check: unit.check,
        resource: unit.resource,
        budget: unit.budget,
        investigate: unit.investigate,
        delegate: unit.delegate && { ...unit.delegate, depth: Math.min(unit.delegate.depth ?? 1, nestedDepthNow) }, // A11
      })
      if (unit.delegate && (tier === 'sonnet' || tier === 'opus') && !isLeadType(e.subagentType)) lead = `flowestra:${LEAD_NAMES[tier]}`
    }
  }
  const sent = block === null ? inlinedPrompt : `${block}\n\n${inlinedPrompt}`
  return { fields: { briefHash: hash, briefMissing: missing, briefChars: sent.length }, block, lead, nested, hash }
}

/** The context the covering unit names, resolved: the texts to inline, or the first item that did not resolve. */
type SpawnContext = { resolved: ResolvedContext[]; missing: string | null }

/**
 * The covering unit's `context` items, resolved (W3), for a spawn the gate
 * judges (a nested one included); null when there is none to resolve. Runs
 * inside runCheck: an error while resolving gives no context (no refusal, none
 * inlined) and the fault (`context check`).
 */
async function spawnContext($: EngineInterface, e: SpawnFields): Promise<{ context: SpawnContext | null; fault: GateFault | null }> {
  const r = await runCheck<SpawnContext>(async () => {
    // a nested child carries no unit of its own (0.18.0): nothing to inline for it
    if (e.fork || e.workflow !== undefined || e.resume !== undefined || e.parentAgentId !== undefined) return null
    const board = await read($, boardAtom)
    const unit = coveringUnit(board, { name: e.name, description: e.description })
    if (unit === null) return null
    const own = Array.isArray(unit.context) ? unit.context : []
    const implicit = unit.tier === 'sonnet' || unit.tier === 'opus' ? await repoClaudeMd($, board, own) : null
    if (own.length === 0 && implicit === null) return null
    const rest = own.length === 0 ? { resolved: [], missing: null } : await resolveContext($, board, own)
    return implicit === null ? rest : { resolved: [implicit, ...rest.resolved], missing: rest.missing }
  })
  return r.ok ? { context: r.value, fault: null } : { context: null, fault: await faultOf($, 'context check', r.error) }
}

/**
 * The implicit first context item of a Sonnet or Opus spawn (0.7.1, P2 no): the
 * active task's `<repo>/CLAUDE.md`, when the repo differs from the session's
 * root (a worker started there loads no CLAUDE.md of it), the file can be read,
 * and `own` (the unit's items) does not already name it. Null otherwise; never
 * a reason to refuse. It is outside the unit's limit of 8 items.
 */
async function repoClaudeMd($: EngineInterface, board: Board, own: readonly string[]): Promise<ResolvedContext | null> {
  try {
    const repo = board.repo
    if (typeof repo !== 'string' || repo === '') return null
    const trim = (p: string) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p)
    if (trim(repo) === trim(await $.session.root())) return null
    const path = `${trim(repo)}/CLAUDE.md`
    for (const item of own) {
      const parsed = parseContextItem(item)
      if (parsed !== null && parsed.kind === 'path' && parsed.path === path) return null
    }
    if (!(await $.fs.exists(path))) return null
    return { item: path, path, text: String(await $.fs.read(path)) }
  } catch {
    return null
  }
}

/**
 * Each context item to its text: a path (`$.fs.exists`, then `$.fs.read`, then
 * its `#heading` section when it names one); `<task-id>:<unit-id>` that unit's
 * newest journal entry (header and Result, a split result joined whole). The
 * first item that does not resolve stops it, as `missing`.
 */
async function resolveContext($: EngineInterface, board: Board, items: readonly string[]): Promise<SpawnContext> {
  const resolved: ResolvedContext[] = []
  for (const item of items) {
    const parsed = parseContextItem(item)
    if (parsed === null) return { resolved, missing: item }
    if (parsed.kind === 'path') {
      if (!(await $.fs.exists(parsed.path))) return { resolved, missing: item }
      const text = extractContext(parsed, String(await $.fs.read(parsed.path)))
      if (text === null) return { resolved, missing: item }
      resolved.push({ item, path: parsed.path, text })
    } else {
      const found = await newestEntryOf($, board, parsed.taskId, parsed.unitId)
      if (found === null) return { resolved, missing: item }
      const whole = await readWholeEntry($, found)
      resolved.push({ item, path: found, text: extractContext(parsed, whole) ?? whole })
    }
  }
  return { resolved, missing: null }
}

/**
 * The folder a covered spawn should run in (B2, P1's yes branch): the active
 * task's repository when it is set and differs from the session's root; null
 * otherwise, or when either cannot be read.
 */
async function taskCwd($: EngineInterface): Promise<string | null> {
  return failOpen(async () => {
    const board = await read($, boardAtom)
    const repo = board.repo
    if (typeof repo !== 'string' || repo === '') return null
    const root = await $.session.root()
    const trim = (p: string) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p)
    return trim(repo) === trim(root) ? null : repo
  })
}

/**
 * AS2: the unit a main-loop spawn would run in the background and the other units that can start meanwhile,
 * or null: the covering unit's `check` is integration or full and another unit is ready now. An error in
 * the check gives null (the spawn goes on in the foreground).
 */
async function asyncCheck($: EngineInterface, e: Pick<AgentSpawnInput, 'name' | 'description'>): Promise<AsyncNote | null> {
  return failOpen(async () => {
    const board = await read($, boardAtom)
    const u = coveringUnit(board, { name: e.name, description: e.description })
    if (u === null || (u.check !== 'integration' && u.check !== 'full')) return null
    const others = readyUnits(board).filter(id => id !== u.id)
    return others.length > 0 ? { unit: u.id, others } : null
  })
}

const ASYNC_NOTES_MAX = 50

/** Keeps the AS2 note for the Agent tool call `toolUseId` (the Agent hook tells it once, then drops it). */
function rememberAsync(toolUseId: string | undefined, note: AsyncNote): void {
  const key = toolUseId ?? ''
  asyncNotes.delete(key)
  asyncNotes.set(key, note)
  while (asyncNotes.size > ASYNC_NOTES_MAX) asyncNotes.delete(asyncNotes.keys().next().value as string)
}

/** The AS2 line for the Agent call `toolUseId`, once; null when its spawn was not rewritten. */
function takeAsyncLine(toolUseId: string | undefined): string | null {
  const key = toolUseId ?? ''
  const note = asyncNotes.get(key)
  if (note === undefined) return null
  asyncNotes.delete(key)
  return `Flowestra: unit ${note.unit} runs in the background so units ${note.others.join(', ')} can start; you are told when it ends.`
}

/**
 * The Agent tool's fork refusal (B2): `denyFork()` for a call whose
 * `subagent_type` is `fork`, else null. An error in the check refuses nothing
 * and gives the fault (`fork check`).
 */
async function forkRefusal($: EngineInterface, input: unknown): Promise<{ refusal: string | null; fault: GateFault | null }> {
  const r = await runCheck(() => {
    const type = input !== null && typeof input === 'object' ? (input as { subagent_type?: unknown }).subagent_type : undefined
    return type === 'fork' ? denyFork() : null
  })
  return r.ok ? { refusal: r.value, fault: null } : { refusal: null, fault: await faultOf($, 'fork check', r.error) }
}

/** One audit entry on the session log for a refused spawn. */
async function logRefusal($: EngineInterface, who: string): Promise<void> {
  const at = await now($)
  const entry: LogEntry = { at, kind: 'audit', who: 'lead', text: `spawn refused: ${who}` }
  await update($, logAtom, log => logPush(log, [entry]))
}

/**
 * A units list that newly declares a unit of a (tier, kind) barred this
 * session (policy §8): the tool's refusal text, or null.
 */
async function barredRefusal($: EngineInterface, units: BoardUpdate['units']): Promise<string | null> {
  if (units === undefined) return null
  const board = await read($, boardAtom)
  const u = barredUnit(board, units)
  if (u === null) return null
  const bar = barred(board).find(x => x.tier === u.tier && x.kind === u.kind)
  if (bar === undefined) return null
  return `unit "${u.id}": ${bar.kind} is barred at ${bar.tier} for the rest of this session (${bar.n} rejected, policy §8); route it one tier up`
}

/** The unit an Agent call carries out, when it has a tier and an audit line: the one whose line the audit file gets. */
async function auditedUnit($: EngineInterface, e: Pick<AgentSpawnInput, 'name' | 'description'>): Promise<Unit | null> {
  try {
    const board = await read($, boardAtom)
    const u = coveringUnit(board, { name: e.name, description: e.description })
    if (u === null || (u.tier !== 'opus' && u.tier !== 'sonnet' && u.tier !== 'haiku')) return null
    return typeof u.audit === 'string' && u.audit !== '' ? u : null
  } catch {
    return null
  }
}

/**
 * Appends one line to the audit file as the next link of the audit queue: read
 * (empty when missing), then write the whole file. The line is masked first
 * (redact.ts's maskLine) when the journalMasking setting is on.
 */
async function appendAudit($: EngineInterface, line: string): Promise<void> {
  const stored = policyNow.masking ? maskLine(line) : line
  const link = auditQueue.then(async () => {
    const path = await auditFilePath($)
    let text = ''
    try {
      text = String(await $.fs.read(path))
    } catch {
      text = '' // no file yet
    }
    await $.fs.write(path, `${text}${stored}\n`)
  })
  auditQueue = link.catch(() => undefined) // a failed append never breaks the chain
  await link
}

/** The audit file's line for a started spawn of `unit`. */
async function auditSpawn($: EngineInterface, unit: Unit, agentId: string): Promise<void> {
  const at = await now($)
  await appendAudit($, `${new Date(at).toISOString()} | ${unit.id} | ${agentId} | ${unit.audit}`)
}

// ---------------------------------------------------------------- gate health (decisions.md 0.11.0 part 1, 3 and 4.6)

/** The time of a fault: the engine's clock, else the process clock. Never throws. */
async function faultTime($: EngineInterface): Promise<number> {
  try {
    return await now($)
  } catch {
    return Date.now()
  }
}

/** A fault of `where`, stamped now, its error written by the audit file's rule; `started unchecked` until the caller sets the outcome. */
async function faultOf(
  $: EngineInterface,
  where: GateFault['where'],
  error: unknown,
  outcome: GateOutcome = 'started unchecked',
): Promise<GateFault> {
  return { where, at: await faultTime($), error: faultError(error), outcome }
}

/** The error text of a failed hook (a `.catch` handler's `next.error`): `timeout` for a timeout. */
function hookError(error: { kind: 'throw' | 'timeout'; message?: string } | undefined): string {
  if (error !== undefined && error.kind === 'timeout') return 'timeout'
  return faultError(error?.message)
}

/**
 * Counts one failure: the mirror first (a plain assignment), then the gate
 * atom, then one session-log entry (5.3), then, for the first check failure of
 * this module load that started a spawn unchecked or refused it in strict mode,
 * the transcript notice (3.4). Each step in its own try: never throws.
 */
async function noteFault($: EngineInterface, f: GateFault, label: string | null): Promise<void> {
  gateMirror = recordFault(gateMirror, f)
  try {
    await update($, gateAtom, h => recordFault(h, f))
  } catch {
    // the mirror keeps the count
  }
  try {
    const entry: LogEntry = { at: f.at, kind: 'audit', who: 'lead', text: gateLogText(f, label) }
    await update($, logAtom, log => logPush(log, [entry]))
  } catch {
    // the log misses this failure; the count and the audit file keep it
  }
  const told = f.outcome === 'started unchecked' || f.outcome === 'refused (strict)'
  if (isCheck(f.where) && told && !gateNoticed) {
    gateNoticed = true
    try {
      $.ui.log(gateNotice(f, await auditFilePath($), f.outcome === 'refused (strict)'))
    } catch {
      // no notice; the board shows the degraded state
    }
  }
}

/** The gate's health: the atom, else the mirror; the one that counted more failures. Never throws. */
async function readGate($: EngineInterface): Promise<GateHealth> {
  let stored: GateHealth | null = null
  try {
    stored = await read($, gateAtom)
  } catch {
    stored = null
  }
  const total = (h: GateHealth) => h.checkFailures + h.recordFailures
  return stored !== null && total(stored) >= total(gateMirror) ? stored : gateMirror
}

/** The AgentBoard answer's gate line (5.4), or '' when nothing failed or it cannot be made. */
async function gateLine($: EngineInterface, at: number): Promise<string> {
  try {
    const h = await readGate($)
    if (h.checkFailures + h.recordFailures === 0) return ''
    return gateAnswerLine(h, at, await auditFilePath($))
  } catch {
    return ''
  }
}

/** A failed audit-file append: counted as a record failure (`audit file`), never written to the audit file. Never throws. */
async function noteAuditFailure($: EngineInterface, err: unknown): Promise<void> {
  try {
    await noteFault($, await faultOf($, 'audit file', err, 'recorded only'), null)
  } catch {
    // noteFault never throws; nothing more to do
  }
}

/** The audit file's `!gate-error` line for a fault (3.5); `agentId` null when none started. Never throws. */
async function auditGateFault($: EngineInterface, agentId: string | null, f: GateFault): Promise<void> {
  try {
    await appendAudit($, gateFaultLine(new Date(f.at).toISOString(), agentId, f))
  } catch (err) {
    await noteAuditFailure($, err)
  }
}

/** The audit file's `!ungated` line for an agent that started ungated (3.5). Never throws. */
async function auditUngated(
  $: EngineInterface,
  agentId: string,
  mark: UngatedMark,
  e: Pick<AgentSpawnInput, 'subagentType' | 'description'>,
  model: string | null,
): Promise<void> {
  try {
    const iso = new Date(await now($)).toISOString()
    await appendAudit($, ungatedLine(iso, agentId, mark, e.subagentType, model, e.description))
  } catch (err) {
    await noteAuditFailure($, err)
  }
}

/**
 * The mark of a resumed spawn: none when the board saw the agent gated (a box
 * with `routed`; resumeCheck re-checks it), else `resumed`, also when the board
 * cannot be read.
 */
async function resumeMark($: EngineInterface, agentId: string): Promise<UngatedMark | null> {
  const r = await runCheck(async () => {
    const board = await read($, boardAtom)
    return board.agents[agentId]?.routed ? true : null
  })
  return r.ok && r.value === true ? null : { why: 'resumed' }
}

// ---------------------------------------------------------------- the journal (decisions.md 0.7.0, section 2)

/** The default repository of a task: the session's repository root, else the session's root; null when neither can be read. */
async function defaultRepo($: EngineInterface): Promise<string | null> {
  const repo = await failOpen(async () => (await $.session.repo())?.root ?? null)
  if (typeof repo === 'string' && repo !== '') return repo
  const root = await failOpen(() => $.session.root())
  return typeof root === 'string' && root !== '' ? root : null
}

/** Where a task's files are: the journal root, its repository and that repository's key. Throws when no repository is known. */
type TaskPlace = { root: string; repo: string; key: string }

async function placeOf($: EngineInterface, slot: Pick<TaskSlot, 'repo'>): Promise<TaskPlace> {
  const repo = slot.repo ?? (await defaultRepo($))
  if (repo === null) throw new Error('no repository for the task')
  return { root: await journalRootOf($), repo, key: repoKey(repo) }
}

/** The fields of an index line, split on ` | `. */
function fieldsOf(line: string): string[] {
  return line.split(' | ')
}

/** One entry of a task: its file, and its merged phase index line (null when no shard has one). */
type EntryRef = { phase: string; file: string; unitId: string; line: string | null; path: string }

/**
 * Every entry of a task across its phase folders, newest first (F2): the entry
 * files each folder lists are authoritative; each gets the merged shard line of
 * its name when one exists. The unit id is the line's, else the file name's. A
 * shard line whose file is gone is ignored.
 */
async function taskEntries($: EngineInterface, place: TaskPlace, taskId: string): Promise<EntryRef[]> {
  const dir = taskDir(place.root, place.key, taskId)
  const out: EntryRef[] = []
  for (const d of await listOrNone($, dir)) {
    if (d.kind !== 'dir' || d.name.startsWith('.')) continue
    const folder = phaseDir(place.root, place.key, taskId, d.name)
    const files = await listEntryFiles($, folder)
    if (files.length === 0) continue
    const lines = new Map<string, string>()
    for (const line of (await readShards($, folder)).lines) {
      const file = fieldsOf(line)[0] ?? ''
      if (file !== '') lines.set(file, line)
    }
    for (const f of files) {
      const line = lines.get(f.name) ?? null
      const unitId = (line === null ? undefined : fieldsOf(line)[1]) || (parseEntryFileName(f.name)?.unitId ?? '')
      out.push({ phase: d.name, file: f.name, unitId, line, path: `${folder}/${f.name}` })
    }
  }
  return out.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0))
}

/** The state file input of a task's slot: unit states from the board, entries from the journal. */
async function stateInputOf($: EngineInterface, board: Board, slot: TaskSlot, place: TaskPlace, at: number): Promise<StateInput> {
  const unitStates: Record<string, string> = {}
  for (const u of slot.units) unitStates[u.id] = unitState(board, u, slot.taskId)
  const entries = await taskEntries($, place, slot.taskId)
  const latestEntries: Record<string, string> = {}
  for (const e of entries) if (latestEntries[e.unitId] === undefined) latestEntries[e.unitId] = e.path
  return {
    slot,
    sessionId: await $.session.id(),
    updatedMs: at,
    unitStates,
    latestEntries,
    recentEntries: entries.slice(0, 5).map(e => e.path),
    budgetScale: budgetScaleNow,
  }
}

/** Rewrites a task's state.md, state.bak.json and state.json (last writer wins; F1: the backup before the main file). */
async function writeState($: EngineInterface, board: Board, slot: TaskSlot, place: TaskPlace, at: number): Promise<void> {
  const input = await stateInputOf($, board, slot, place, at)
  await writeStateFiles($, place.root, place.key, slot.taskId, stateMd(input), stateJson(input))
}

/** Writes this session's line for `phase` in the task's shard, regenerates the task index. */
async function updateTaskIndex($: EngineInterface, place: TaskPlace, taskId: string, phase: string, phaseLines: readonly string[], at: number): Promise<void> {
  const dir = taskDir(place.root, place.key, taskId)
  await writeShard($, dir, phase, taskLineOf(phase, phaseLines, at), at)
  await regenIndex($, dir, 'task', taskId, at)
}

/** The task's line in the repository index and the repository's line in the root index (each through this session's shard). */
async function updateRepoIndex($: EngineInterface, place: TaskPlace, slot: TaskSlot, at: number): Promise<void> {
  const taskLines = await regenIndex($, taskDir(place.root, place.key, slot.taskId), 'task', slot.taskId, at)
  let entries = 0
  for (const l of taskLines) entries += Number(fieldsOf(l)[1]) || 0
  const rdir = repoDir(place.root, place.key)
  await writeShard($, rdir, slot.taskId, repoIndexLine({ taskId: slot.taskId, status: slot.status, phase: slot.phase, entries, updatedMs: at, title: slot.task }), at)
  const repoLines = await regenIndex($, rdir, 'repo', place.key, at)
  const open = repoLines.filter(l => fieldsOf(l)[1] === 'open').length
  await writeShard($, place.root, place.key, rootIndexLine({ repoKey: place.key, root: place.repo, openTasks: open, tasks: repoLines.length, updatedMs: at }), at)
  await regenIndex($, place.root, 'root', 'journal', at)
}

/**
 * Writes one of this session's entries, then its phase index line; returns the
 * phase's merged lines. What is written is the stored form of the entry's data
 * (redact.ts's storedEntryData: stored less per journalContent, then masked per
 * journalMasking); `je.data` itself keeps the raw data. The result part files
 * are written before the entry that names them (F4), and the index line is
 * computed from the stored data.
 */
async function writeEntry($: EngineInterface, je: JournalEntry, at: number): Promise<string[]> {
  const stored = storedEntryData(je.data, policyNow)
  const files = buildEntry(je.name, stored)
  const folder = phaseDir(je.root, je.key, je.taskId, je.phase)
  for (const p of files.parts) await $.fs.write(`${folder}/${p.name}`, p.text)
  await $.fs.write(entryPath(je.root, je.key, je.taskId, je.phase, je.name), files.text)
  await writeShard($, folder, `${je.name}.md`, phaseLineOfData(`${je.name}.md`, stored), at)
  return regenIndex($, folder, 'phase', je.phase, at)
}

/** Rewrites a task's state files from the current board, when the task is on it. */
async function stateOfTask($: EngineInterface, taskId: string, place: TaskPlace, at: number): Promise<void> {
  const board = await read($, boardAtom)
  const slot = slotOf(board, taskId)
  if (slot !== null) await writeState($, board, slot, place, at)
}

/** A started spawn a tiered unit covers: its entry (running), the indexes up the chain, the task's state files. */
async function journalSpawn($: EngineInterface, je: JournalEntry, at: number): Promise<void> {
  journalEntries.set(je.data.agentId, je)
  await journaled(async () => {
    const place: TaskPlace = { root: je.root, repo: je.repo, key: je.key }
    const phaseLines = await writeEntry($, je, at)
    await updateTaskIndex($, place, je.taskId, je.phase, phaseLines, at)
    const board = await read($, boardAtom)
    const slot = slotOf(board, je.taskId)
    if (slot !== null) {
      await updateRepoIndex($, place, slot, at)
      await writeState($, board, slot, place, at)
    }
  })
}

/** Builds the journal entry for a started spawn a tiered unit covers. */
async function newEntry(
  $: EngineInterface,
  unit: Unit,
  seen: { agentId: string; subagentType: string; model: string; prompt: string; cwd: string | null; context: ContextStatus[] },
  at: number,
): Promise<JournalEntry | null> {
  const board = await read($, boardAtom)
  if (board.taskId === null) return null
  const place = await placeOf($, board)
  const phase = board.phase ?? 'unset'
  const name = entryName(at, unit.id, seen.agentId)
  return {
    ...place,
    taskId: board.taskId,
    phase,
    name,
    data: {
      taskId: board.taskId,
      unitId: unit.id,
      label: unit.label,
      audit: unit.audit,
      tier: unit.tier,
      kind: unit.kind,
      phase: board.phase,
      wave: board.wave,
      agentId: seen.agentId,
      subagentType: seen.subagentType,
      model: seen.model,
      sessionId: await $.session.id(),
      cwd: seen.cwd,
      context: seen.context,
      spawnedMs: at,
      endedMs: null,
      status: 'running',
      verdict: unit.verdict,
      verdictMs: null,
      brief: seen.prompt,
      result: null,
      resumes: [],
    },
  }
}

/** The newest entry of unit `unitId` of task `taskId`: its path, from the task's entry files (F2); null when none. */
async function newestEntryOf($: EngineInterface, board: Board, taskId: string, unitId: string): Promise<string | null> {
  const root = await journalRootOf($)
  const keys: string[] = []
  const slot = slotOf(board, taskId)
  if (slot !== null && slot.repo !== null) keys.push(repoKey(slot.repo))
  for (const d of await listOrNone($, root)) if (d.kind === 'dir' && !d.name.startsWith('.') && !keys.includes(d.name)) keys.push(d.name)
  for (const key of keys) {
    const place: TaskPlace = { root, repo: '', key }
    const hit = (await taskEntries($, place, taskId)).find(e => e.unitId === unitId)
    if (hit !== undefined) return hit.path
  }
  return null
}

/**
 * One of this session's entries by agent id: from the module map, else rebuilt
 * from its file (after a hot reload), found through the agent's box (its task
 * and unit) and the task's entry files (F2: also when its shard line is
 * missing). Null when the agent has no entry.
 */
async function entryOf($: EngineInterface, agentId: string): Promise<JournalEntry | null> {
  const known = journalEntries.get(agentId)
  if (known !== undefined) return known
  const board = await read($, boardAtom)
  const box = board.agents[agentId]
  if (box === undefined || box.taskId === null || box.unitId === null || box.routed === null) return null
  const slot = slotOf(board, box.taskId)
  if (slot === null) return null
  const place = await placeOf($, slot)
  const suffix = `-${box.unitId}-${agentId.slice(0, 8)}.md`
  const ref = (await taskEntries($, place, box.taskId)).find(e => e.file.endsWith(suffix))
  if (ref === undefined) return null
  const data = entryFromText(await readWholeEntry($, ref.path))
  if (data === null || data.agentId !== agentId) return null
  const je: JournalEntry = { ...place, taskId: box.taskId, phase: ref.phase, name: ref.file.replace(/\.md$/, ''), data }
  journalEntries.set(agentId, je)
  return je
}

/** A resumed run of an agent with an entry: `## Message N` (the resuming prompt), running again. */
async function journalResume($: EngineInterface, agentId: string, prompt: string, at: number): Promise<void> {
  await journaled(async () => {
    const je = await entryOf($, agentId)
    if (je === null) return
    je.data = { ...je.data, endedMs: null, status: 'running', resumes: [...je.data.resumes, { message: prompt, result: null }] }
    await writeEntry($, je, at)
    await stateOfTask($, je.taskId, je, at)
  })
}

/** A turn.complete of an agent with an entry: the entry rewritten with the result and status, its phase line, the state files. */
async function journalComplete($: EngineInterface, agentId: string, reason: string, answer: string, at: number): Promise<void> {
  await journaled(async () => {
    const je = await entryOf($, agentId)
    if (je === null) return
    const status: EntryStatus = reason === 'answer' ? 'done' : reason === 'aborted' ? 'stopped' : 'failed'
    const d = je.data
    const resumes = d.resumes.length > 0 ? d.resumes.map((r, i) => (i === d.resumes.length - 1 ? { ...r, result: answer } : r)) : d.resumes
    je.data = { ...d, endedMs: at, status, result: d.resumes.length > 0 ? d.result : answer, resumes }
    await writeEntry($, je, at)
    await stateOfTask($, je.taskId, je, at)
  })
}

/** A slot compared without its activeAt (a switch away alone does not rewrite a task's files). */
function slotKey(slot: TaskSlot): string {
  return JSON.stringify({ ...slot, activeAt: 0 })
}

type VerdictChange = { taskId: string; unitId: string; verdict: Verdict | null }

/** The units of every task whose verdict changed between two boards (units with a tier only). */
function verdictChanges(before: Board, after: Board): VerdictChange[] {
  const out: VerdictChange[] = []
  for (const slot of taskSlots(after)) {
    const prev = slotOf(before, slot.taskId)
    for (const u of slot.units) {
      if (u.tier === null) continue
      const was = prev?.units.find(x => x.id === u.id)?.verdict ?? null
      if (prev !== null && was !== u.verdict) out.push({ taskId: slot.taskId, unitId: u.id, verdict: u.verdict })
    }
  }
  return out
}

/**
 * A verdict change: the unit's newest entry gets it. This session's own entry
 * is rewritten (its verdict line); another session's is not touched (J1): only
 * its phase index line, with the new verdict, goes into this session's shard
 * (F2: when no shard has a line for the entry, the line is rebuilt from the
 * entry file; when that file does not parse, the verdict misses the journal).
 * Then the task index line for that phase.
 */
async function journalVerdict($: EngineInterface, board: Board, change: VerdictChange, at: number): Promise<void> {
  const slot = slotOf(board, change.taskId)
  if (slot === null) return
  const place = await placeOf($, slot)
  const newest = (await taskEntries($, place, change.taskId)).find(e => e.unitId === change.unitId)
  if (newest === undefined) return
  const agent8 = newest.file.replace(/\.md$/, '').slice(-8)
  const own = Object.values(board.agents).find(b => b.id.slice(0, 8) === agent8 && b.unitId === change.unitId && b.taskId === change.taskId)
  const je = own !== undefined ? await entryOf($, own.id) : null
  let phaseLines: string[]
  if (je !== null && `${je.name}.md` === newest.file) {
    je.data = { ...je.data, verdict: change.verdict, verdictMs: at }
    phaseLines = await writeEntry($, je, at)
  } else {
    let line = newest.line
    if (line === null) {
      const data = entryFromText(await readWholeEntry($, newest.path))
      if (data === null) return
      line = phaseLineOfData(newest.file, data)
    }
    const f = fieldsOf(line)
    f[5] = change.verdict ?? 'unchecked'
    const folder = phaseDir(place.root, place.key, change.taskId, newest.phase)
    await writeShard($, folder, newest.file, fitLine(f, [8, 1]), at)
    phaseLines = await regenIndex($, folder, 'phase', newest.phase, at)
  }
  await updateTaskIndex($, place, change.taskId, newest.phase, phaseLines, at)
}

/** Regenerates a task's indexes from the shards (J1's healing on open and switch): each phase index, then the task index. */
async function healTask($: EngineInterface, place: TaskPlace, taskId: string, at: number): Promise<void> {
  const dir = taskDir(place.root, place.key, taskId)
  for (const d of await listOrNone($, dir)) {
    if (d.kind === 'dir' && !d.name.startsWith('.')) await regenIndex($, phaseDir(place.root, place.key, taskId, d.name), 'phase', d.name, at)
  }
  await regenIndex($, dir, 'task', taskId, at)
}

/**
 * The journal's part of an AgentBoard update: verdict changes; for every task
 * whose slot changed, its state files and its repository and root index lines;
 * on open, resume or switch, the active task's indexes regenerated first.
 */
async function journalBoardChange($: EngineInterface, before: Board, after: Board, at: number, entered: boolean): Promise<void> {
  await journaled(async () => {
    for (const change of verdictChanges(before, after)) {
      try {
        await journalVerdict($, after, change, at)
      } catch {
        // this verdict misses the journal; the board has it
      }
    }
    if (entered && after.taskId !== null) {
      const slot = slotOf(after, after.taskId)
      if (slot !== null) await healTask($, await placeOf($, slot), slot.taskId, at)
    }
    const changed = verdictChanges(before, after).map(c => c.taskId)
    for (const slot of taskSlots(after)) {
      const prev = slotOf(before, slot.taskId)
      if (prev !== null && slotKey(prev) === slotKey(slot) && !changed.includes(slot.taskId)) continue
      try {
        const place = await placeOf($, slot)
        await updateRepoIndex($, place, slot, at)
        await writeState($, after, slot, place, at)
      } catch {
        // this task's files miss this change; the next one rewrites them
      }
    }
  })
}

// ---------------------------------------------------------------- the AgentBoard tool's update and answer

/** What the journal of a repository holds for a task id: its slot, or the text of a state file that cannot be read. */
type StoredState = { slot: TaskSlot | null; unreadable: { path: string; text: string } | null }

/**
 * The slot a task's state holds, from the journal of `repo` (F1): state.json,
 * else its backup state.bak.json; `unreadable` (the path of state.json and the
 * text read) when a state file is there but neither copy parses. Both null when
 * there is none, it names another task, or the journal cannot be read.
 */
async function storedSlot($: EngineInterface, repo: string, taskId: string): Promise<StoredState> {
  return (
    (await failOpen(async (): Promise<StoredState> => {
      const root = await journalRootOf($)
      const key = repoKey(repo)
      const got = await readStateText($, root, key, taskId)
      if (got === null) return { slot: null, unreadable: null }
      if (got.source === 'unreadable') return { slot: null, unreadable: { path: stateJsonPath(root, key, taskId), text: got.text } }
      const slot = parseStateJson(got.text)
      return { slot: slot !== null && slot.taskId === taskId ? slot : null, unreadable: null }
    })) ?? { slot: null, unreadable: null }
  )
}

/** Keeps an unreadable state text beside it, as `state.unreadable-<stamp>.json`, before a fresh task of that id is written (F1). Never throws. */
async function keepUnreadableState($: EngineInterface, repo: string, taskId: string, text: string, at: number): Promise<void> {
  await journaled(async () => {
    await $.fs.write(stateUnreadablePath(await journalRootOf($), repoKey(repo), taskId, at), text)
  })
}

/**
 * The first `task-N` (N from 1 to 999) that is no open or closed task of the board and has no state.json in
 * the journal under `repo`; null when every id is taken or the journal cannot be read.
 */
async function freeTaskId($: EngineInterface, board: Board, repo: string): Promise<string | null> {
  return failOpen(async () => {
    const used = new Set(taskSlots(board).map(s => s.taskId))
    const root = await journalRootOf($)
    const key = repoKey(repo)
    for (let n = 1; n <= 999; n++) {
      const id = `task-${n}`
      if (!used.has(id) && (await readOrNull($, stateJsonPath(root, key, id))) === null) return id
    }
    return null
  })
}

/** The summary line, naming the other open tasks: `board updated: task wb-ui (open: ab-journal, cr-fix), phase executing, …`. */
function summaryLine(line: string, change: BoardUpdate, before: Board, after: Board): string {
  const named = change.taskId ?? before.taskId ?? after.taskId
  if (named === null) return line
  const open = taskSlots(after).filter(s => s.status === 'open' && s.taskId !== named).map(s => s.taskId)
  if (open.length === 0) return line
  const tag = `task ${named} (open: ${open.join(', ')})`
  if (change.taskId !== undefined) return line.replace(`board updated: task ${change.taskId}`, `board updated: ${tag}`)
  return line.replace(/^board updated: /, `board updated: ${tag}, `)
}

const STATE_LINES_MAX = 40
const OTHER_SESSION_MS = 30 * 60_000

/**
 * The active task's state, for the answer to an update that opened, resumed or
 * switched it: state.md's text (at most 40 lines: past that, 39 and a line
 * saying how many were cut and where the whole is), then `journal: <folder>`
 * and `audit file: <path>`. [] when it cannot be made.
 */
async function stateBlock($: EngineInterface, board: Board, at: number): Promise<string[]> {
  return (
    (await failOpen(async () => {
      if (board.taskId === null) return null
      const slot = slotOf(board, board.taskId)
      if (slot === null) return null
      const place = await placeOf($, slot)
      const md = stateMd(await stateInputOf($, board, slot, place, at)).replace(/\n+$/, '').split('\n')
      const path = stateMdPath(place.root, place.key, slot.taskId)
      const shown =
        md.length > STATE_LINES_MAX
          ? [...md.slice(0, STATE_LINES_MAX - 1), `[${md.length - (STATE_LINES_MAX - 1)} more lines cut; the whole state is in ${path}]`]
          : md
      return [...shown, `journal: ${taskDir(place.root, place.key, slot.taskId)}`, `audit file: ${await auditFilePath($)}`]
    })) ?? []
  )
}

/** `task <id> was also updated by session <sid8> <n>m ago`, when the active task's state.json names another session within 30 minutes; else null. */
async function otherSessionLine($: EngineInterface, board: Board, at: number): Promise<string | null> {
  return failOpen(async () => {
    if (board.taskId === null) return null
    const slot = slotOf(board, board.taskId)
    if (slot === null) return null
    const place = await placeOf($, slot)
    const got = await readStateText($, place.root, place.key, slot.taskId)
    const writer = got === null || got.source === 'unreadable' ? null : parseStateWriter(got.text)
    if (writer === null || writer.session === (await $.session.id())) return null
    const age = at - writer.updatedMs
    if (age < 0 || age > OTHER_SESSION_MS) return null
    return `task ${slot.taskId} was also updated by session ${sid8(writer.session)} ${Math.floor(age / 60_000)}m ago`
  })
}

/** The progress line of task `taskId` (D4), or null when it has no delivery or is closed. */
function progressOf(board: Board, taskId: string): string | null {
  const slot = slotOf(board, taskId)
  if (slot === null || slot.delivery === undefined || slot.status === 'closed') return null
  const states = slot.units.map(u => ({ u, st: unitState(board, u, taskId) }))
  const findings = (slot.findings ?? []).filter(f => f.class === 'blocking' && (f.state === 'open' || f.state === 'unresolved')).map(f => f.id)
  const held = states.filter(x => x.st !== 'done' && blockingFindingFor(board, x.u, taskId) !== null).map(x => x.u.id)
  return progressLine({
    task: taskId,
    done: states.filter(x => x.st === 'done').length,
    total: slot.units.length,
    running: states.filter(x => x.st === 'running').map(x => x.u.id),
    blockers: [...findings, ...held],
    missing: leftToDeliver(board, taskId),
  })
}

/** What the task still needs for its mode's state (deliveryReport names the next state's needs, so nothing once the mode's state holds). */
function leftToDeliver(board: Board, taskId: string): string[] {
  const r = deliveryReport(board, taskId)
  return atLeast(r.state, r.required) ? [] : r.missing
}

/**
 * The delivery answer lines (0.19.0), in order: D1 every state change since the last answer, D2 the
 * mode's state reached (a runnable line), D3 a budget spent (once per `exhausted` time), D4 the progress
 * of the active task when its state changed or its last running unit ended. The queues are taken here.
 */
function deliveryLines(after: Board): string[] {
  const changes = pendingChanges
  pendingChanges = []
  const due = progressDue
  progressDue = new Set()
  const out: string[] = []
  for (const c of changes) out.push(`delivery ${c.taskId}: ${c.from} → ${c.to}${c.selfDeclared ? ' (self-declared check)' : ''}`)
  for (const c of changes) {
    const d = slotOf(after, c.taskId)?.delivery
    if (d === undefined) continue
    const required = requiredState(d.mode)
    if (atLeast(c.to, required) && !atLeast(c.from, required) && !runnableTold.has(c.taskId)) {
      runnableTold.add(c.taskId)
      out.push(`runnable: task ${c.taskId} is ${c.to}, what ${d.mode} mode needs; tell the user, with its run instructions and limits`)
    }
  }
  for (const slot of taskSlots(after)) {
    const d = slot.delivery
    if (d === undefined || slot.status === 'closed') continue
    for (const name of BUDGET_NAMES) {
      const key = `${slot.taskId}:${name}`
      const at = d.exhausted?.[name]
      if (at === undefined) {
        budgetTold.delete(key)
        continue
      }
      if (budgetTold.get(key) === at) continue
      budgetTold.set(key, at)
      out.push(
        `budget ${name} spent in task ${slot.taskId} (${d.used[name]}/${limitOf(d.mode, budgetScaleNow, name, d.grants)}): decide to deliver, defer, isolate or escalate; to go on, send delivery renew ${name}`,
      )
    }
  }
  // only the active task's progress is told: a parked task's is not what the orchestrator is working on
  for (const id of due) {
    const line = id === after.taskId ? progressOf(after, id) : null
    if (line !== null) out.push(`progress: ${line}`)
  }
  return out
}

/**
 * The answer lines after the summary (3.8), in this order, each only when non-empty: R1 units that were
 * blocked and are ready now, O1 a changed objective, F1 findings that became unresolved, F2 remediation
 * budgets spent, D1-D4 the delivery lines (deliveryLines), N1 what the guard noticed since the last board
 * update (its counters reset here). Never throws: a failure leaves a line out.
 */
function answerLines(change: BoardUpdate, before: Board, after: Board, settled: Settled): string[] {
  const out: string[] = []
  try {
    if (before.taskId !== null && before.taskId === after.taskId) {
      const ready = new Set(readyUnits(after))
      const woke = before.units.filter(u => unitState(before, u) === 'blocked' && ready.has(u.id)).map(u => u.id)
      if (woke.length > 0) {
        out.push(`ready: ${woke.join(', ')}`)
        const seen = announced.get(after.taskId) ?? new Set<string>()
        for (const id of woke) seen.add(id)
        announced.set(after.taskId, seen)
      }
    }
  } catch {
    // no ready line
  }
  try {
    const objective = before.objective
    if (change.task !== undefined && typeof objective === 'string' && objective !== '' && before.task !== after.task && after.task !== objective) {
      out.push(`objective changed after approval: it was "${objective}"; tell the user if the approved objective changed`)
    }
  } catch {
    // no objective line
  }
  try {
    out.push(...pendingSettled, ...settledLines(settled))
    pendingSettled = []
  } catch {
    // no finding lines
  }
  try {
    out.push(...pendingRemediation) // F2
    pendingRemediation = []
  } catch {
    // no remediation lines
  }
  try {
    out.push(...deliveryLines(after)) // D1 state, D2 runnable, D3 budget, D4 progress
  } catch {
    // no delivery lines
  }
  try {
    const seen = takeNoticed()
    if (seen !== '') out.push(seen)
  } catch {
    // no noticed line
  }
  return out
}

/**
 * Applies an AgentBoard update and answers it. A `taskId` naming no task of the
 * board is resumed from its state.json in the journal (the repository: `repo`,
 * else the session's repository, else its root), or opened when the update has
 * a `task` line, else refused. A newly opened task with no `repo` gets that
 * default. The journal is then written through its queue.
 */
async function boardToolUpdate($: EngineInterface, change: BoardUpdate, line: string, chars = 0, adjusted: readonly string[] = []): Promise<{ deny: string } | { text: string }> {
  const at = await now($)
  const before = await read($, boardAtom)
  const id = change.taskId
  const unknown = id !== undefined && slotOf(before, id) === null
  const implicit = id === undefined && before.taskId === null
  let stored: TaskSlot | null = null
  let applied: BoardUpdate = change
  if (unknown || implicit) {
    const repo = change.repo ?? (await defaultRepo($))
    const found: StoredState = unknown && id !== undefined && repo !== null ? await storedSlot($, repo, id) : { slot: null, unreadable: null }
    stored = found.slot
    if (unknown && stored === null && found.unreadable !== null) {
      if (change.task === undefined) {
        return { deny: `task "${id}" has a state file that cannot be read (${found.unreadable.path}): give its task line to open it afresh; the unreadable file is kept beside it.` }
      }
      // opened afresh over it: the unreadable text is kept beside it before the new task's first write
      if (id !== undefined && repo !== null) await keepUnreadableState($, repo, id, found.unreadable.text, at)
    }
    if (unknown && stored === null && change.task === undefined) {
      return { deny: `task "${id}" is not open: give its task line to open it (and its repo when it is not this session's folder)` }
    }
    if (stored === null && change.repo === undefined && repo !== null) applied = { ...change, repo }
    if (implicit && repo !== null) {
      const free = await freeTaskId($, before, repo)
      if (free !== null) applied = { ...applied, taskId: free }
    }
  }
  const resumed = stored
  // the task the update named, else the one active before it ('' = none): where its characters are counted
  const sentKey = applied.taskId ?? before.taskId ?? ''
  let ranLines: string[] = []
  let ranToldNow: Array<[string, number]> = []
  const settled = await changeAndSettle(
    $,
    b => {
      const applied1 = applyBoardSent(applyBoardUpdate(resumed !== null && slotOf(b, resumed.taskId) === null ? openTask(b, resumed, at) : b, applied, at, deliveryModeNow), sentKey, chars)
      ranLines = []
      ranToldNow = []
      return verifyRan(applied1, ranLines, ranToldNow)
    },
    at,
  )
  const after = await read($, boardAtom)
  const entered = after.taskId !== null && after.taskId !== before.taskId
  const lines = [summaryLine(line, change, before, after)]
  lines.push(...answerLines(change, before, after, settled))
  lines.push(...adjusted)
  lines.push(...ranLines)
  for (const [k, w] of ranToldNow) ranTold.set(k, w)
  if (entered) lines.push(...(await stateBlock($, after, at)))
  const warning = await otherSessionLine($, after, at)
  if (warning !== null) lines.push(warning)
  const tracked = await trackedLine($)
  await journalBoardChange($, before, after, at, entered)
  const gate = await gateLine($, at) // a last line of its own while any gate failure is counted
  const text =
    lines.length === 1
      ? tracked === '' ? lines[0]! : `${lines[0]} | ${tracked}`
      : [...lines, ...(tracked === '' ? [] : [tracked])].join('\n')
  return { text: gate === '' ? text : `${text}\n${gate}` }
}

/**
 * 0.19.1 (C2): the no-tier check units that declare `ran` and are done. A passing run of that exact command since the
 * last source change (verifiedRun) marks the unit verified; otherwise one answer line, told once per delivery.writes.
 * Never throws: an error leaves the board as it was.
 */
function verifyRan(board: Board, lines: string[], told: Array<[string, number]>): Board {
  try {
    const taskId = board.taskId
    if (taskId === null) return board
    const slot = slotOf(board, taskId)
    const writes = slot?.delivery?.writes
    if (!slot || writes === undefined) return board
    const verified = slot.delivery?.verified
    let next = board
    for (const u of slot.units) {
      if (u.tier !== null || u.check === undefined || !u.proves || u.proves.length === 0 || u.ran === undefined || u.declared !== 'done') continue
      if (verified?.[u.id] === writes) continue
      if (verifiedRun(ledger, 'main', u.ran)) {
        next = markVerified(next, taskId, u.id)
      } else if (ranTold.get(`${taskId}|${u.id}`) !== writes) {
        told.push([`${taskId}|${u.id}`, writes])
        lines.push(`unit ${u.id}: no passing run of its ran command since the last source change was seen; it counts as self-declared`)
      }
    }
    return next
  } catch {
    return board
  }
}

async function onSpawn($: EngineInterface, seen: SpawnSeen): Promise<void> {
  const at = await now($)
  const before = await read($, boardAtom)
  const burstStarts = !Object.values(before.agents).some(
    b => b.id !== MAIN_ID && (b.status === 'starting' || b.status === 'running'),
  )
  keepSettled(await changeAndSettle(
    $,
    b =>
    applySpawn(
      b,
      {
        agentId: seen.agentId,
        description: seen.description,
        subagentType: seen.subagentType,
        model: seen.model,
        name: seen.name ?? null,
        parentAgentId: seen.parentAgentId ?? null,
        promptChars: seen.promptChars,
        resumed: seen.resumed,
        models: seen.models,
        ungated: seen.ungated,
        nestedUnder: seen.nestedUnder ?? null,
        ...(seen.level !== undefined ? { level: seen.level } : {}),
        childTier: seen.childTier ?? null,
        briefHash: seen.briefHash ?? null,
      },
      at,
      deliveryModeNow,
      budgetScaleNow,
    ),
    at,
  ))
  try {
    await update($, detailAtom, d => detailSpawn(d, seen.agentId, seen.prompt, at))
  } catch {
    // the detail strip shows no brief for this one
  }
  await touchNow($, at)
  if (burstStarts) {
    try {
      await openPane($)
    } catch {
      // the pane could not be opened; /board can
    }
  }
  try {
    await reconcileNow($)
  } catch {
    // keep the board as the spawn left it
  }
  await ensureClock($)
}

async function onTurnStart($: EngineInterface, agentId: string | undefined): Promise<void> {
  const at = await now($)
  await changeBoard($, b => applyTurnStart(b, agentId, at), at)
  await touchNow($, at)
  await ensureClock($)
}

async function onStep($: EngineInterface, agentId: string | undefined, usage: TurnUsage | null): Promise<void> {
  const at = await now($)
  await changeBoard($, b => applyStep(b, agentId, usage, at), at)
  await touchNow($, at)
  await ensureClock($)
}

async function onComplete($: EngineInterface, agentId: string | undefined, info: CompleteInfo): Promise<void> {
  const at = await now($)
  keepSettled(await changeAndSettle($, b => applyComplete(b, agentId, info, at), at))
  await touchNow($, at)
  try {
    await update($, detailAtom, d => detailComplete(d, agentId, at))
  } catch {
    // the detail strip keeps its runs until the next event
  }
  try {
    await reconcileNow($)
  } catch {
    // keep the board as the turn left it
  }
  // the last worker's end leaves its card lingering: the clock carries on until it has gone
  await ensureClock($)
}

/** A main-loop SendMessage's `to`, as a box id: an id as is, else a box whose call name it is. */
function targetOf(board: Board, to: unknown): string | null {
  if (typeof to !== 'string' || to.length === 0) return null
  if (board.agents[to]) return to
  const named = Object.values(board.agents).find(b => b.name === to)
  return named ? named.id : null
}

async function onToolCall($: EngineInterface, agentId: string | undefined, tool: string, to: unknown): Promise<void> {
  const at = await now($)
  const board = await read($, boardAtom)
  const target = agentId === undefined && tool === 'SendMessage' ? targetOf(board, to) : null
  await changeBoard($, b => applyToolCall(b, agentId, tool, at, target), at)
  await touchNow($, at)
  await ensureClock($)
}

/** A tool call with an id started: a run in flight in the agent's detail. */
async function onToolStartDetail($: EngineInterface, agentId: string | undefined, callId: string, tool: string, to: unknown): Promise<void> {
  const at = await now($)
  const board = await read($, boardAtom)
  const target = agentId === undefined && tool === 'SendMessage' ? targetOf(board, to) : null
  await update($, detailAtom, d => detailToolStart(d, agentId, callId, tool, at, target))
}

/** That call ended (answered or thrown): the run goes. */
async function onToolEndDetail($: EngineInterface, agentId: string | undefined, callId: string): Promise<void> {
  const at = await now($)
  await update($, detailAtom, d => detailToolEnd(d, agentId, callId, at))
}

async function onClear($: EngineInterface): Promise<void> {
  announced = new Map()
  pendingSettled = []
  resetDelivery()
  const at = await now($)
  await resetBoardQueued($, at)
  await touchNow($, at)
  stopClock()
  await update($, detailAtom, () => emptyDetail())
  await update($, uiAtom, () => emptyUi())
  await update($, logAtom, () => emptyLog())
}

async function onPaneClosed($: EngineInterface): Promise<void> {
  await setPaneOpen($, false)
}

/**
 * What the board measures right now, so the orchestrator can check it without
 * seeing the pane: the active task's workers and any live worker of another
 * task (with `, task <id>` in its bracket), then ` | other tasks: N ended`
 * when N > 0, then the barred kinds. '' when it cannot be read.
 */
async function trackedLine($: EngineInterface): Promise<string> {
  try {
    const board = await read($, boardAtom)
    const workers = shownBoxes(board)
    const bars = barred(board)
    const ended = otherEnded(board)
    const tail = `${ended > 0 ? ` | other tasks: ${ended} ended` : ''}${bars.length > 0 ? ` | barred: ${bars.map(x => `${x.tier} ${x.kind}`).join(', ')}` : ''}`
    if (workers.length === 0) return `tracked workers: none${tail}`
    const parts = workers.map(w => {
      const tier = runTier(board, w)
      const ranOn = tierOf(board, w)
      const other = otherTaskOf(board, w)
      const issue = auditIssue(board, w)
      const ungated = ungatedOf(w)
      const mark =
        ungated !== null
          ? `, UNGATED ${UNGATED_SHORT[ungated.why]}`
          : issue === 'no-audit' ? ', NO AUDIT' : issue === 'tier-mismatch' ? ', TIER MISMATCH' : ''
      return `${w.label} [${w.status}${tier !== null ? `, ${tier}${ranOn !== null && ranOn !== tier && issue !== 'tier-mismatch' ? ` on ${ranOn}` : ''}` : ''}${mark}${w.unitId ? `, unit ${w.unitId}` : ''}${w.tokens ? '' : ', no tokens'}${other !== null ? `, task ${other}` : ''}]`
    })
    return `tracked workers: ${parts.join('; ')}${tail}`
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- drawing inputs

type BaseModel = Omit<ViewModel, 'detail' | 'ui' | 'log' | 'onSelect'>

async function baseModel($: EngineInterface, width: number, height: number | null): Promise<BaseModel> {
  const board = await read($, boardAtom)
  const live = await read($, liveAtom)
  const at = live.now > 0 ? live.now : board.loadedAt
  const unitStates: ViewModel['unitStates'] = {}
  for (const u of board.units) unitStates[u.id] = unitState(board, u)
  const quiet: ViewModel['quiet'] = {}
  for (const box of Object.values(board.agents)) if (isQuiet(box, at)) quiet[box.id] = true
  let gate: GateHealth | undefined
  try {
    gate = await read($, gateAtom) // subscribes the drawing to the gate's health
  } catch {
    gate = undefined
  }
  return { board, now: at, width, height, unitStates, quiet, gate }
}

/** The pane's model: reads (and so redraws on) detail, ui and the log as well. */
async function paneModel(
  $: EngineInterface,
  width: number,
  height: number | null,
  placement: 'dock' | 'inline' | 'widget' | undefined,
  injected: Injected[],
): Promise<ViewModel> {
  const base = await baseModel($, width, height)
  const detail = await read($, detailAtom)
  const ui = await read($, uiAtom)
  const log = await read($, logAtom)
  return {
    ...base,
    detail,
    ui,
    log,
    onSelect: id => {
      pressCard($, id).catch(() => undefined)
    },
    onTab: tab => {
      update($, uiAtom, u => selectTab(u, tab)).catch(() => undefined)
    },
    onScope: scope => {
      update($, uiAtom, u => selectScope(u, scope)).catch(() => undefined)
    },
    placement,
    injected,
  }
}

/** The band's model: never reads detail, ui or the log, so a selection or a log entry does not redraw it. */
async function bandModel($: EngineInterface, width: number): Promise<ViewModel> {
  const base = await baseModel($, width, null)
  return { ...base, detail: emptyDetail(), ui: emptyUi(), log: emptyLog(), onSelect: () => undefined }
}

/** Whether the band should draw: the pane is not placed and the board has a phase or a worker. */
async function wantsBand($: EngineInterface): Promise<boolean> {
  const board = await read($, boardAtom)
  const live = await read($, liveAtom) // subscribes the band to pane open/close and the tick
  const hasWorker = board.order.some(id => id !== MAIN_ID)
  if (board.phase === null && !hasWorker) return false
  try {
    return !(await paneIsOpen($)).placed
  } catch {
    return !live.paneOpen
  }
}

// ---------------------------------------------------------------- execution discipline (0.18.0, 3.7)

/** Appends one discipline or MCP audit line (masked by appendAudit); a failed append is counted, never thrown. */
async function auditLine($: EngineInterface, line: string | null): Promise<void> {
  if (line === null) return
  try {
    await appendAudit($, line)
  } catch (err) {
    await noteAuditFailure($, err)
  }
}

/** The ready units not yet announced for the active task, as the context line; null when none. */
async function readyContext($: EngineInterface): Promise<string | null> {
  const board = await read($, boardAtom)
  if (board.taskId === null) return null
  const seen = announced.get(board.taskId) ?? new Set<string>()
  const fresh = readyUnits(board).filter(id => !seen.has(id))
  if (fresh.length === 0) return null
  for (const id of fresh) seen.add(id)
  announced.set(board.taskId, seen)
  return `Flowestra: ready to start now: ${fresh.join(', ')}.`
}

/** C1-C3 for a finished turn: counters, audit lines, and the repeat flag for the lead's next tool result. */
async function checkReports($: EngineInterface, agentId: string | undefined, answer: string): Promise<void> {
  const at = await now($)
  const r = checkReport(
    ledger,
    {
      agent: agentId ?? 'main',
      answer,
      ...(agentId !== undefined && briefs.has(agentId) ? { brief: briefs.get(agentId)! } : {}),
      ...(agentId === undefined ? { previousMain, concise: commNow === 'concise' } : {}),
    },
    at,
  )
  if (r.long) noticed.long += 1
  if (r.restates) noticed.restates += 1
  if (r.repeated) c3Pending = true
  if (agentId === undefined) previousMain = answer
  for (const line of r.audit) await auditLine($, line)
}

const isMcpTool = (tool: string): boolean => tool.startsWith('mcp__') && !tool.startsWith('mcp__flowestra__')

/** The call's arguments as the guard hashes them: the event without the keys the engine adds. */
function callInput(e: object): Record<string, unknown> {
  const skip = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])
  return Object.fromEntries(Object.entries(e).filter(([k]) => !skip.has(k)))
}

/** `result` with `lines` appended to its context (never any other change); a deny has no context to add to. */
function withLines(result: ToolCallResult, lines: string[]): ToolCallResult {
  if (lines.length === 0 || result.deny !== undefined) return result
  return { ...result, context: [...(result.context ?? []), ...lines] } as ToolCallResult
}

/** The delivery task of a call for the guard: its id, mode, whether it is implemented and the two budgets; null when the task has no delivery or is closed. */
function callTaskOf(board: Board, taskId: string | null): CallTask | null {
  if (taskId === null) return null
  const slot = slotOf(board, taskId)
  const d = slot?.delivery
  if (!slot || !d || slot.status === 'closed') return null
  return {
    id: taskId,
    mode: d.mode,
    implemented: atLeast(d.state, 'implemented'),
    expensive: { used: d.used.expensive, limit: limitOf(d.mode, budgetScaleNow, 'expensive', d.grants) },
    blocking: { used: d.used.blocking, limit: limitOf(d.mode, budgetScaleNow, 'blocking', d.grants) },
  }
}

/** The repo's extra command patterns for a folder (C4): read once, cached (20 folders at most); none when missing or unreadable. */
async function patternsOf($: EngineInterface, cwd: string): Promise<ExtraPatterns | undefined> {
  const known = patternsByCwd.get(cwd)
  if (known !== undefined) return known
  let found: ExtraPatterns = {}
  try {
    found = parsePatterns(String(await $.fs.read(`${cwd.replace(/\/+$/, '')}/.flowestra/expensive.json`)))
  } catch {
    found = {}
  }
  if (patternsByCwd.size >= PATTERNS_CAP) patternsByCwd.delete(patternsByCwd.keys().next().value as string)
  patternsByCwd.set(cwd, found)
  return Object.keys(found).length > 0 ? found : undefined
}

/** The git tree fingerprint of a folder (C1); undefined on any failure, non-zero exit or truncation. */
async function gitTree($: EngineInterface, cwd: string): Promise<string | undefined> {
  try {
    const argvs = [['git', 'rev-parse', 'HEAD'], ['git', 'diff', 'HEAD', '--no-color', '--no-ext-diff'], ['git', 'ls-files', '-o', '--exclude-standard']]
    const results = await Promise.all(argvs.map(argv => $.process.run(argv, { cwd, timeoutMs: 2000 })))
    const out: string[] = []
    for (const r of results) {
      if (r.exitCode !== 0 || r.isStdoutTruncated === true || typeof r.stdout !== 'string') return undefined
      out.push(r.stdout)
    }
    return treeFingerprint(out[0]!, out[1]!, out[2]!)
  } catch {
    return undefined
  }
}

/** True when X2 may hold a rerun of this call: a build or suite, or a command the ledger has measured or recorded as X2. */
function wantsTree(call: CallInfo): boolean {
  const input = call.input as { command?: unknown; run_in_background?: unknown } | null | undefined
  if (call.tool !== 'Bash' || input?.run_in_background === true || !call.cwd || typeof input?.command !== 'string') return false
  const cmd = input.command.trim().replace(/\s+/g, ' ')
  if (cmd === '') return false
  const cls = commandClass(input.command, call.extra) // 0.20.0: the raw command (heredoc bodies are skipped)
  if (cls === 'build' || cls === 'suite') return true
  if (ledger.entries.has(`x|${call.cwd}|${cmd}`)) return true
  const r = ledger.entries.get(`r|${call.agent}|${cmd}`) as { dur?: unknown } | undefined
  return typeof r?.dur === 'number' && r.dur >= RERUN_MIN_MS
}

/** Saves the ledger to session state; a failure is ignored. */
async function saveGuard($: EngineInterface): Promise<void> {
  saveDirty = false
  saveTimer = null
  try {
    lastSaveAt = await now($)
    const saved = saveLedger(ledger)
    await update($, guardAtom, () => saved)
  } catch {
    // the ledger is kept in memory only until the next save
  }
}

/** Coalesced save (C3): at once when 2 s have passed since the last, else one timer through $.clock. */
async function scheduleGuardSave($: EngineInterface): Promise<void> {
  if (saveTimer !== null) return
  saveDirty = true
  const wait = SAVE_EVERY_MS - ((await now($)) - lastSaveAt)
  if (wait <= 0) {
    await saveGuard($)
    return
  }
  saveTimer = $.clock.after(wait, () => {
    saveGuard($).catch(() => undefined)
  })
}

/**
 * The tool-call guard around a call (B1, P1, P2, M1-M6, P3, C3): beforeCall may deny the call; afterCall
 * records it, may add context lines and, for a read-only MCP transport, timeout or conflict failure, asks
 * for bounded retries (waits through $.clock, 3 s at most in all). Everything here is inside a try: an
 * error passes the call through, or hands back the result the tool gave, untouched.
 */
async function guardedCall($: EngineInterface, e: ToolCallInput, next: Next<'tool.call'>): Promise<ToolCallResult> {
  const agent = e.agentId ?? 'main'
  const tool = String(e.tool)
  let call: CallInfo | null = null
  let hold: BeforeResult | null = null
  let treeWanted = false
  try {
    const start = await now($)
    const board = await read($, boardAtom)
    call = { agent, tool, input: callInput(e), start }
    if (e.agentId !== undefined) {
      const box = board.agents[e.agentId]
      const root = box ? rootOf(board, box) : null
      if (root) call.budget = unitBudgetState(board, root.key, start)
      const known = spawnCwds.get(e.agentId)
      if (known !== undefined) call.cwd = known
      const task = callTaskOf(board, box ? (box.taskId ?? board.taskId) : board.taskId)
      if (task !== null) call.task = task
    } else {
      call.readyAtStart = readyUnits(board)
      const cwd = await failOpen(() => $.session.cwd())
      if (typeof cwd === 'string' && cwd !== '') call.cwd = cwd
      const task = callTaskOf(board, board.taskId)
      if (task !== null) call.task = task
    }
    if (call.cwd !== undefined) {
      const extra = await patternsOf($, call.cwd)
      if (extra !== undefined) call.extra = extra
    }
    if (wantsTree(call)) {
      treeWanted = true
      const before = await gitTree($, call.cwd as string)
      if (before !== undefined) call.tree = before
    }
    hold = beforeCall(ledger, call, start)
  } catch {
    call = null
    hold = null
  }
  if (hold !== null) {
    try {
      if (hold.kind === 'budget') noticed.budget += 1
      else if (hold.kind === 'poll') noticed.poll += 1
      else if (hold.kind === 'rerun') noticed.rerun += 1
      else if (hold.kind === 'expensive') noticed.expensive += 1
      else if (hold.kind === 'invalidate') noticed.invalidate += 1
      else if (hold.kind === 'async') noticed.async += 1
    } catch {
      // counters only
    }
    await auditLine($, hold.audit)
    return { deny: hold.deny }
  }
  let latest = await next(e)
  const lines: string[] = []
  if (call !== null) {
    try {
      if (treeWanted) {
        const after = await gitTree($, call.cwd as string)
        if (after !== undefined) call.tree = after
        else delete call.tree
      }
      for (let attempts = 0; attempts < 3; attempts++) {
        const denied = latest.deny !== undefined
        const result: CallResult = {
          isError: latest.isError === true,
          text: latest.deny !== undefined ? latest.deny : typeof latest.text === 'string' ? latest.text : '',
          isReadOnly: latest.isReadOnly === true ? true : undefined,
          denied,
          attempts,
        }
        const end = await now($)
        if (e.agentId === undefined && call.readyAtStart !== undefined && end - (call.start ?? end) >= 60_000) {
          result.readyAtEnd = readyUnits(await read($, boardAtom))
        }
        const done = afterCall(ledger, call, result, end)
        if (done.retry !== null && done.retry.length > 0) {
          await $.clock.sleep(done.retry[0]!, { signal: next.signal })
          latest = await next(e)
          continue
        }
        if (isMcpTool(tool) && (result.isError || result.denied)) {
          const category = result.denied ? 'permission' : classifyMcp(result.text)
          noticed.mcp[category] = (noticed.mcp[category] ?? 0) + 1
        }
        await auditLine($, done.audit)
        if (done.context !== null) lines.push(done.context)
        if (tool === 'Bash' || tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit' || (isMcpTool(tool) && (result.isError || result.denied))) {
          await scheduleGuardSave($).catch(() => undefined)
        }
        // 0.19.0: the call's effects on its task's counters (source write, expensive or blocking start), one write
        const taskId = call.task?.id
        if (taskId !== undefined && (done.sourceWrite === true || (done.started !== undefined && done.started !== null))) {
          const bump = { ...(done.sourceWrite === true ? { writes: 1 } : {}), ...(done.started === 'expensive' ? { expensive: 1 } : {}), ...(done.started === 'blocking' ? { blocking: 1 } : {}) }
          keepSettled(await changeAndSettle($, b => bumpDelivery(b, taskId, bump, end, budgetScaleNow), end))
        }
        break
      }
    } catch {
      // the guard misses this call; the tool's result stands as it was
    }
  }
  if (c3Pending && e.agentId === undefined && latest.deny === undefined) {
    c3Pending = false
    lines.push(C3_CONTEXT)
  }
  return withLines(latest, lines)
}

// ---------------------------------------------------------------- compaction (0.19.0)

/** What the summarizer is told to keep, added to any instructions the compaction already has. */
const COMPACT_INSTRUCTION = 'Keep Flowestra task ids, unit ids and finding ids exactly as written.'

/** The text of the state message after a compaction, from the board's active task; '' when no task is open. */
async function compactionOf($: EngineInterface, board: Board): Promise<string> {
  if (board.taskId === null) return ''
  const taskId = board.taskId
  const slot = slotOf(board, taskId)
  if (slot === null) return ''
  const d = slot.delivery
  const mode = d?.mode ?? deliveryModeNow
  const report = deliveryReport(board, taskId)
  const states = slot.units.map(u => ({ id: u.id, st: unitState(board, u, taskId) }))
  const ids = (st: string): string[] => states.filter(x => x.st === st).map(x => x.id)
  const path = await failOpen(async () => {
    const place = await placeOf($, slot)
    return stateMdPath(place.root, place.key, taskId)
  })
  return compactionText({
    task: taskId,
    phase: slot.phase ?? 'unset',
    mode,
    state: d?.state ?? report.state,
    required: requiredState(mode),
    missing: leftToDeliver(board, taskId),
    units: { done: ids('done'), running: ids('running'), ready: readyUnits(board, taskId), blocked: ids('blocked') },
    findings: (slot.findings ?? []).filter(f => f.state === 'open' || f.state === 'unresolved').map(f => ({ id: f.id, class: f.class, ...(f.cause ? { cause: f.cause } : {}), ...(f.decision ? { decision: f.decision } : {}) })),
    ...(d ? { budgets: Object.fromEntries(BUDGET_NAMES.map(n => [n, { used: d.used[n], limit: limitOf(d.mode, budgetScaleNow, n, d.grants) }])) } : {}),
    ...(typeof slot.objective === 'string' && slot.objective !== '' ? { objective: slot.objective } : {}),
    others: taskSlots(board)
      .filter(t => t.status === 'open' && t.taskId !== taskId)
      .map(t => ({ task: t.taskId, phase: t.phase ?? 'unset', state: t.delivery?.state ?? 'none' })),
    ...(path ? { stateMdPath: path } : {}),
  })
}

// ---------------------------------------------------------------- hooks

export const register: Register = (on, options) => {
  const mode = workflowMode(options)
  const models = modelsFromOptions(options)
  const onError = gateOnError(options)
  const policy = journalPolicy(options)
  policyNow = policy
  commNow = communicationMode(options)
  effortsNow = effortsFromOptions(options)
  nestedDepthNow = nestedDepthOf(options)
  deliveryModeNow = deliveryModeOf(options)
  budgetScaleNow = budgetScaleOf(options)
  on('session.start', async ($, e, next) => {
    // the gate's health clears each time the mod loads (C2), never on /clear
    gateMirror = emptyHealth(0)
    gateNoticed = false
    resetDiscipline()
    try {
      const rawG = await read($, guardAtom);  ledger = loadLedger(rawG) // 0.19.1: a reload keeps the guard ledger; a new session's state is empty
    } catch {
      ledger = newLedger()
    }
    try {
      const at = await now($)
      gateMirror = emptyHealth(at)
      await update($, gateAtom, () => emptyHealth(at))
    } catch {
      // the atom keeps its value; the mirror starts afresh
    }
    await registerBoardTool($)
    await registerBoardCommand($)
    try {
      await registerJournalCommand($)
    } catch {
      // never throws; /journal is missing this session, the session goes on
    }
    try {
      await onSessionStart($, models)
    } catch {
      // the board stays as it was
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const ended = await next(e)
    try {
      if (saveDirty) {
        if (saveTimer) saveTimer.cancel()
        await saveGuard($) // 0.19.1: a pending ledger save is written before the session goes
      }
    } catch {
      // the save is ignored
    }
    try {
      if (e.reason === 'clear') await onClear($)
      else stopClock()
    } catch {
      // nothing to undo
    }
    return ended
  })

  // The AgentBoard tool: the one hook that answers for itself.
  on('tool.call', { tool: 'mcp__flowestra__AgentBoard' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'only the orchestrator updates the board' }
    const parsed = answerBoardCall(e)
    if ('deny' in parsed) return { deny: parsed.deny }
    // 0.20.0 (B2): an unknown mark or an unspent renew is skipped, not refused; an error here skips nothing
    const skipped = (await failOpen(async () => skipUnappliable(await read($, boardAtom), parsed.update))) ?? { update: parsed.update, adjusted: [] }
    const answer = { update: skipped.update, line: skipped.adjusted.length > 0 ? summarizeUpdate(skipped.update) : parsed.line, adjusted: [...parsed.adjusted, ...skipped.adjusted] }
    const barred = await barredRefusal($, answer.update.units)
    if (barred !== null) return { deny: barred }
    // the update-time rules (U1-U8); an error in the check refuses nothing
    const refused = await failOpen(async () => updateRefusal(await read($, boardAtom), answer.update))
    if (refused !== null) return { deny: refused }
    let chars = 0
    try {
      chars = JSON.stringify(toolArguments(e)).length
    } catch {
      chars = 0
    }
    const done = await boardToolUpdate($, answer.update, answer.line, chars, answer.adjusted)
    return 'deny' in done ? { deny: done.deny } : { result: done.text }
  }).catch(() => ({ deny: 'AgentBoard could not update the board; it keeps its previous value' }))

  // Forks (B2): an Agent tool call whose subagent_type is `fork` is refused with
  // denyFork's text (the gate refuses a main-loop fork too, should it reach
  // agent.spawn); every other Agent call goes on untouched. An error in the
  // check, or in this hook, is counted (`fork check`) and lets the call
  // through, unless gateOnError is refuse.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const fork = await forkRefusal($, e)
    if (fork.fault !== null) {
      const f: GateFault = { ...fork.fault, outcome: onError === 'refuse' ? 'refused (strict)' : 'started unchecked' }
      await noteFault($, f, null)
      await auditGateFault($, null, f)
      if (onError === 'refuse') return { deny: strictRefusal('fork check', f.error) }
    }
    if (fork.refusal !== null) {
      try {
        await logRefusal($, 'fork')
      } catch {
        // the log misses this refusal; the refusal stands
      }
      return { deny: fork.refusal }
    }
    const started = await next(e)
    // 0.18.0: units that became startable, told once, after a main-loop Agent call
    try {
      if (e.agentId === undefined && started.deny === undefined && started.isError !== true) {
        const lines: string[] = []
        const background = takeAsyncLine(typeof e.tool_use_id === 'string' ? e.tool_use_id : undefined)
        if (background !== null) lines.push(background)
        const ready = await readyContext($)
        if (ready !== null) lines.push(ready)
        if (lines.length > 0) return { ...started, context: [...(started.context ?? []), ...lines] }
      }
    } catch {
      // no ready line; the call's own result stands
    }
    return started
  }).catch(async ($, e, next) => {
    const strict = onError === 'refuse' && !next.called
    const f: GateFault = {
      where: 'fork check',
      at: await faultTime($),
      error: hookError(next.error),
      outcome: next.called ? 'recorded only' : strict ? 'refused (strict)' : 'started unchecked',
    }
    await noteFault($, f, null)
    auditGateFault($, null, f).catch(() => undefined) // not awaited: the handler's grace is short
    if (strict) return { deny: strictRefusal('fork check', f.error) }
    return next(e)
  })

  // Every other tool call: last tool, a main-loop SendMessage's arrow, and
  // the run in flight in the agent's detail (only for a call with an id).
  on('tool.call', async ($, e, next) => {
    const to = (e as { to?: unknown }).to
    try {
      await onToolCall($, e.agentId, String(e.tool), to)
    } catch {
      // bookkeeping only
    }
    const callId = typeof e.tool_use_id === 'string' ? e.tool_use_id : ''
    if (callId.length === 0) return guardedCall($, e, next)
    try {
      await onToolStartDetail($, e.agentId, callId, String(e.tool), to)
    } catch {
      // bookkeeping only
    }
    try {
      return await guardedCall($, e, next)
    } finally {
      try {
        await onToolEndDetail($, e.agentId, callId)
      } catch {
        // bookkeeping only: next's answer or error passes on untouched
      }
    }
  }).catch(($, e, next) => next(e)) // a guard that failed or overran: the call goes on, as the tool answers it

  // The tier workers replace these built-in types (policy §1): kept out of the
  // model's listing and refused at dispatch. A hook that fails passes the type
  // through; the spawn gate refuses it all the same. The list is state.ts's
  // REFUSED_BUILTINS, then `fork` (B2: refused at the gate and at the Agent
  // tool), spelled out so validate reads the matcher off the source.
  on('agent.offer', { agent: ['Explore', 'Plan', 'general-purpose', 'claude', 'web-fetch', 'claude-code-guide', 'fork'] }, async () => ({ isOffered: false })).catch(
    ($, e, next) => (next.called ? next(e) : { isOffered: false }),
  )

  on('agent.spawn', async ($, e, next) => {
    const label = e.name ?? e.description
    // the pass rule it falls under, and the mark of a spawn the gate holds to no unit
    const kind = classifySpawn(e)
    const mark: UngatedMark | null =
      kind === 'workflow' && e.workflow !== undefined
        ? { why: 'workflow', run: e.workflow.runId }
        : kind === 'exempt'
          ? { why: 'exempt' }
          : kind === 'resume' && e.resume !== undefined
            ? await resumeMark($, e.resume.agentId)
            : null
    // the covering unit's context, resolved (W3); an error gives none and a fault
    const ctx = await spawnContext($, e)
    const context = ctx.context
    const inlined = context !== null && context.missing === null && context.resolved.length > 0 ? withContext(e.prompt, context.resolved) : null
    // a Flowestra worker's brief rules, Assignment block and lead rewrite (A3: no other spawn gets any); an error gives none and a fault
    const planned = await runCheck(() => briefPlan($, e, inlined?.prompt ?? e.prompt))
    const plan = planned.ok && planned.value !== null ? planned.value : NO_PLAN
    // the Model Routing Policy's spawn gate (§1, §8, §9, spec on disk, context, 0.18.0 discipline); an error gives no refusal and a fault
    const gate = await spawnRefusal($, e, context?.missing ?? null, models, plan)
    if (!planned.ok) gate.faults.unshift(await faultOf($, 'spawn check', planned.error))
    // a failed spawn check is the one fault of this spawn: the other checks read the same board
    const spawnFault = gate.faults.find(f => f.where === 'spawn check')
    const faults = spawnFault !== undefined ? [spawnFault] : [...(ctx.fault !== null ? [ctx.fault] : []), ...gate.faults]
    let refusal = gate.refusal
    let outcome: GateOutcome = 'started unchecked'
    if (faults.length > 0) {
      if (refusal !== null) outcome = 'recorded only' // refused for another reason anyway
      else {
        // the refusals that need no board and no disk (3.6); none for a workflow agent or a resume
        const fallback = kind === 'workflow' || kind === 'resume' ? null : await failOpen(() => boardFreeCheck(spawnRequest(e, models)))
        if (fallback !== null) {
          refusal = fallback
          outcome = 'refused (fallback check)'
        } else if (onError === 'refuse') {
          refusal = strictRefusal(faults[0]!.where as GateCheck, faults[0]!.error)
          outcome = 'refused (strict)'
        }
      }
    }
    const noted = faults.map(f => ({ ...f, outcome }))
    for (const f of noted) await noteFault($, f, label)
    if (refusal !== null) {
      if (e.parentAgentId !== undefined) noticed.nested += 1
      if (refusal.startsWith('Spawn refused: this brief is identical')) noticed.dup += 1
      try {
        await logRefusal($, label)
      } catch {
        // the log misses this refusal; the refusal stands
      }
      for (const f of noted) await auditGateFault($, null, f)
      return { deny: refusal }
    }
    // a nested child carries no unit of its own (0.18.0): no audit line, no journal entry
    const unit = mark === null && e.parentAgentId === undefined ? await auditedUnit($, e) : null
    // the rewrites, for a spawn a unit covers: context appended to the prompt, and
    // cwd set to the task's repository (B2, P1 yes; a nested child's cwd is left to
    // the engine, A6); for a Flowestra worker, the Assignment block in front of the
    // brief and, for a delegating unit or a nested child that may delegate, the lead type
    const cwd = unit !== null && e.cwd === undefined && e.resume === undefined ? await taskCwd($) : null
    const prompt = plan.block !== null ? `${plan.block}\n\n${inlined?.prompt ?? e.prompt}` : (inlined?.prompt ?? null)
    // AS2 (0.19.0): a main-loop integration or full check unit that starts while other units are ready runs in the background
    const background = mark === null && e.parentAgentId === undefined && e.background === false && !e.fork && e.resume === undefined ? await asyncCheck($, e) : null
    const sent =
      prompt === null && cwd === null && plan.lead === null && background === null
        ? e
        : {
            ...e,
            ...(prompt !== null ? { prompt } : {}),
            ...(cwd !== null ? { cwd } : {}),
            ...(plan.lead !== null ? { subagentType: plan.lead } : {}),
            ...(background !== null ? { background: true } : {}),
          }
    const result = await next(sent)
    const started = 'deny' in result && result.deny !== undefined ? null : result
    const agentId = started !== null && typeof started.agentId === 'string' ? started.agentId : ''
    if (started !== null && background !== null) rememberAsync(e.tool_use_id, background)
    // a resume carries no cwd: the folder recorded at its first spawn stands
    if (started !== null && agentId !== '' && !(e.resume !== undefined && spawnCwds.has(agentId))) {
      const ranIn = sent.cwd ?? e.cwd ?? (await failOpen(() => $.session.cwd()))
      if (typeof ranIn === 'string' && ranIn !== '') rememberCwd(agentId, ranIn)
    }
    try {
      if (started !== null && agentId !== '') {
        await onSpawn($, {
          agentId,
          description: e.description,
          subagentType: plan.lead ?? e.subagentType,
          model: started.model,
          name: e.name,
          parentAgentId: e.parentAgentId,
          promptChars: e.prompt.length,
          prompt: e.prompt,
          resumed: e.resume !== undefined,
          models,
          ungated: mark,
          nestedUnder: plan.nested?.key ?? null,
          ...(plan.nested !== null ? { level: plan.nested.level, childTier: plan.nested.tier } : {}),
          briefHash: plan.hash,
        })
        if (plan.hash !== null) rememberBrief(agentId, e.prompt)
      }
    } catch {
      // bookkeeping only: the spawn stands as it was answered
    }
    try {
      if (agentId !== '' && unit !== null) await auditSpawn($, unit, agentId)
    } catch (err) {
      await noteAuditFailure($, err) // the audit file misses this line; the spawn stands
    }
    if (started !== null && agentId !== '' && mark !== null) {
      await auditUngated($, agentId, mark, e, typeof started.model === 'string' && started.model !== '' ? started.model : (e.model ?? null))
    }
    for (const f of noted) await auditGateFault($, started !== null && agentId !== '' ? agentId : null, f)
    try {
      if (agentId !== '' && started !== null && mark === null) {
        const at = await now($)
        if (e.resume !== undefined) await journalResume($, agentId, e.prompt, at)
        else if (unit !== null) {
          const ranIn = cwd ?? e.cwd ?? (await failOpen(() => $.session.cwd()))
          const je = await newEntry(
            $,
            unit,
            { agentId, subagentType: plan.lead ?? e.subagentType, model: started.model, prompt: e.prompt, cwd: ranIn, context: inlined?.status ?? [] },
            at,
          )
          if (je !== null) await journalSpawn($, je, at)
        }
      }
    } catch {
      // the journal misses this spawn; the spawn stands
    }
    return result
  }).catch(async ($, e, next) => {
    // The hook failed (threw or overran). After its `next` the agent has
    // started: its bookkeeping is lost (`spawn bookkeeping`, F6). Before it, the
    // engine would start the spawn with no gate (`spawn hook`, F5): counted, and
    // refused only in strict mode. The audit line is not awaited before the
    // answer (the handler's grace is short).
    const error = hookError(next.error)
    const label = e.name ?? e.description
    if (next.called) {
      const f: GateFault = { where: 'spawn bookkeeping', at: await faultTime($), error, outcome: 'recorded only' }
      await noteFault($, f, label)
      const done = await next(e)
      const id = 'deny' in done && done.deny !== undefined ? null : typeof done.agentId === 'string' ? done.agentId : null
      auditGateFault($, id, f).catch(() => undefined)
      return done
    }
    const strict = onError === 'refuse'
    const f: GateFault = { where: 'spawn hook', at: await faultTime($), error, outcome: strict ? 'refused (strict)' : 'started unchecked' }
    await noteFault($, f, label)
    if (strict) {
      auditGateFault($, null, f).catch(() => undefined)
      return { deny: strictRefusal('spawn hook', error) }
    }
    const done = await next(e)
    const id = 'deny' in done && done.deny !== undefined ? null : typeof done.agentId === 'string' ? done.agentId : null
    auditGateFault($, id, f).catch(() => undefined)
    return done
  })

  on('turn.start', async ($, e, next) => {
    try {
      await onTurnStart($, e.agentId)
    } catch {
      // bookkeeping only
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    try {
      await onStep($, e.agentId, r.usage)
    } catch {
      // bookkeeping only
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    try {
      await onComplete($, e.agentId, { reason: e.reason, answerChars: e.answer.length })
    } catch {
      // bookkeeping only
    }
    try {
      await checkReports($, e.agentId, e.answer)
    } catch {
      // the detectors miss this turn; the turn stands
    }
    try {
      if (e.agentId !== undefined) await journalComplete($, e.agentId, e.reason, e.answer, await now($))
    } catch {
      // the journal misses this result; the turn stands
    }
    return done
  })

  // A composer or bridge prompt is a user turn (0.19.0): the board remembers when, for the rules that need
  // one (renewals, reopening, a shortfall's excuse). Observe only: next's answer is returned untouched.
  on('prompt.submit', async ($, e, next) => {
    const answered = await next(e)
    try {
      const kind = e.origin?.kind
      if ((kind === 'composer' || kind === 'bridge') && e.command === undefined && e.isMeta !== true && !('drop' in answered && answered.drop !== undefined)) {
        const at = await now($)
        await changeBoard($, b => ({ ...b, userTurnAt: at }), at)
      }
    } catch {
      // the turn is not recorded; the prompt goes on
    }
    return answered
  }).catch(($, e, next) => next(e))

  // A compaction of the main conversation (0.19.0): the summarizer is told to keep the ids, and the board's
  // state is appended to the summary's text (B9). Any other loop, and a precompute, pass untouched.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const told = { ...e, instructions: [e.instructions, COMPACT_INSTRUCTION].filter(Boolean).join('\n\n') }
    const compacted = await next(told)
    try {
      if (compacted.skip !== undefined || !Array.isArray(compacted.messages) || compacted.messages.length === 0) return compacted
      const text = await compactionOf($, await read($, boardAtom))
      if (text === '') return compacted
      // B9: the state goes into the summary message's own text (the first message), never a message of its own
      const [summary, ...rest] = compacted.messages
      if (summary === undefined || typeof summary.text !== 'string') return compacted
      // a message with the engine's handle stands as the engine has it: the rewritten summary is built without it
      const { handle: _handle, ...built } = summary
      return { ...compacted, messages: [{ ...built, text: `${summary.text}\n\n${text}` }, ...rest] }
    } catch {
      return compacted
    }
  }).catch(($, e, next) => next(e)) // a hook that failed: the compaction goes on as the engine makes it

  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    try {
      if (e.id === PANE_ID) await onPaneClosed($)
    } catch {
      // live.paneOpen is corrected at the next /board or session start
    }
    return closed
  })

  // `/board` toggles the pane; `/board tokens` opens it on the Tokens tab (and leaves it open if it already is).
  on('command.run', { command: 'board' }, async ($, e) => {
    const arg = String(e.args ?? '').trim().toLowerCase()
    if (arg === '') return { text: boardCommandText(await toggleBoard($)) }
    if (arg !== 'tokens') return { text: BOARD_USAGE_TEXT }
    return { text: await showTokens($) }
  }).catch(($, e) => {
    const arg = String(e.args ?? '').trim().toLowerCase()
    return { text: arg === 'tokens' ? TOKENS_FAILED_TEXT : 'Agent Board: the pane could not be opened or closed.' }
  })

  // `/journal` (upkeep.ts): status, prune, check. The event's args and origin go
  // through as received (only the person's own keystroke can confirm a prune);
  // the board's task slots (active, parked, closed) are what a prune must keep.
  on('command.run', { command: 'journal' }, async ($, e) => ({
    text: await runJournalCommand($, e, { slots: taskSlots(await read($, boardAtom)), policy }),
  })).catch(() => ({ text: failureText() }))

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!wantsBoardSection(e.traits)) return composed
    return { sections: withFlowestraSections(composed.sections, mode, modelsNote(models), commNow, deliveryModeNow) }
  })

  // The pane. On the terminal the flow diagram is the surface module, keyed
  // 'agent-flow' (what `e.element` carries at ui.message); the module path
  // must stay a string literal: the engine reads it off this source.
  on('ui.render', { component: 'Pane', requestId: 'flowestra' }, async ($, e) => {
    let injected: Injected[]
    try {
      injected = injectedParts(mode, modelsNote(models), commNow, deliveryModeNow)
    } catch {
      injected = []
    }
    const vm = await paneModel($, e.props.bodyColumns, e.props.scroll.bodyRows, e.props.placement, injected)
    if (vm.placement !== 'widget' && (vm.ui.tab ?? 'board') === 'tokens') return drawTokens($.ui.resolve(e), vm)
    if (e.surface === 'terminal') {
      const { Client } = $.ui.resolve(e)
      const flow = <Client key="agent-flow" module="./flow.client.tsx" props={flowProps(vm)} width={vm.width} />
      return drawPane($.ui.resolve(e), vm, flow)
    }
    return drawPane($.ui.resolve(e), vm, null)
  })

  // A worker card pressed in the flow module: `{ select: id }`. The data came from
  // code, so it is checked; the answer beneath is handed on untouched.
  on('ui.message', { element: 'agent-flow' }, async ($, e, next) => {
    const answer = await next(e)
    try {
      const data = e.data
      if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
        const select = (data as { select?: unknown }).select
        if (typeof select === 'string' && select.length > 0) await pressCard($, select)
      }
    } catch {
      // bookkeeping only
    }
    return answer
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!(await wantsBand($))) return next(e)
    const vm = await bandModel($, e.props.bodyColumns)
    return drawBand($.ui.resolve(e), vm)
  })
}
