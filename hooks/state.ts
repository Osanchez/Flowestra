import { atom } from 'claude-code'
import type { ModelUsage } from 'claude-code'

import type { AgentBox, Board, BoxStatus, BudgetName, Delivery, DeliveryMode, DeliveryState, Finding, Live, Phase, Proof, Routed, Row, TaskKind, TaskSlot, Tier, Tokens, Unit, UngatedMark, WorkerModels } from '../types'
import type { FindingPatch, MarkValue } from './board'
import { atLeast, findingRemedyLimit, limitOf, requiredState } from './delivery'
import type { BudgetScale } from './delivery'
import { ALL_ON, offList, tierTitle } from './models'
import { KINDS_BY_TIER, WRITE_KINDS } from './policy'

// A running worker with no event at all for this long gets the quiet mark (owner's decision 2).
export const QUIET_SECONDS = 120

export const MAIN_ID = 'main'
const MAIN_LABEL = 'Orchestrator'
const DEFAULT_TYPE = 'general-purpose'

// Change the tag when Board's fields change: a value an older version stored
// outlives a reload, and the tag is how new code declines it.
// board-2: AgentBox gained `name` and `parentId`. A value stored under
// board-1 (or untagged) is read as the initial board, per the shape rule.
// board-3: Unit gained tier, kind, audit, verdict; Board gained rejects.
// board-4: three tiers (opus, sonnet, haiku); Unit gained spec; a reject records its tier.
// board-5: workstreams. Board gained taskId, repo, parked, closed, activeAt;
// AgentBox gained taskId and routed; a reject records its taskId; Unit gained context.
// board-6: Routed gained ranOn.
// board-7: AgentBox gained peakIn; Board gained leadByTask and boardSent.
// register.tsx declares its own atoms over the same refs with these tags
// (`claude plugin validate` reads only an atom made in the file that uses it).
export const BOARD_SHAPE = 'board-7'
export const LIVE_SHAPE = 'live-2'

export const boardAtom = atom({ plugin: 'flowestra', key: 'board' } as const, emptyBoard(0), {
  shape: BOARD_SHAPE,
})

export function emptyLive(): Live {
  return { now: 0, paneOpen: false }
}

// The clock tick the view draws from, whether the pane is open.
export const liveAtom = atom({ plugin: 'flowestra', key: 'live' } as const, emptyLive(), {
  shape: LIVE_SHAPE,
})

/** A board with no task open and no agent seen; `now` is when it loaded (and its empty slot became active). */
export function emptyBoard(now: number): Board {
  return {
    taskId: null,
    repo: null,
    task: null,
    phase: null,
    wave: null,
    units: [],
    agents: {},
    order: [],
    loadedAt: now,
    note: null,
    rejects: [],
    parked: [],
    closed: [],
    activeAt: now,
    leadByTask: {},
    boardSent: {},
  }
}

export function resetBoard(now: number): Board {
  return emptyBoard(now)
}

// ---- text helpers shared by the view and the session log (pure) ----

/** `45s`, `3m 12s`, `1h 02m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}

/**
 * The model's short name: `model n/a` when unknown; otherwise the id less a
 * leading `claude-` and a trailing date stamp (`-` and 8 digits).
 */
export function shortModel(model: string | null): string {
  if (model === null || model === '') return 'model n/a'
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

/**
 * The model's display name: `claude-opus-5-5` → `Opus 5.5`,
 * `claude-haiku-5-5-20261001` → `Haiku 5.5`, `opus` → `Opus`. The leading
 * non-numeric words capitalised, the numeric parts joined with `.`; an id of
 * any other shape comes back as `shortModel` gives it; `model n/a` when unknown.
 */
export function prettyModel(model: string | null): string {
  const short = shortModel(model)
  if (model === null || model === '') return short
  const parts = short.split('-')
  const words: string[] = []
  let i = 0
  while (i < parts.length && parts[i] !== '' && !/^\d+$/.test(parts[i] as string)) {
    words.push(parts[i] as string)
    i += 1
  }
  const nums = parts.slice(i)
  if (words.length === 0 || !nums.every(p => /^\d+$/.test(p))) return short
  const name = words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  return nums.length > 0 ? `${name} ${nums.join('.')}` : name
}

/** The Agent description cut to its first 4 words; the type when it has none. */
export function cutLabel(description: string | null | undefined, fallback: string): string {
  const words = (description ?? '').trim().split(/\s+/).filter(w => w.length > 0)
  return words.length > 0 ? words.slice(0, 4).join(' ') : fallback
}

/** A label's match key: its first 4 words, lower-cased, joined by single spaces. */
export function labelKey(text: string | null | undefined): string {
  return cutLabel(text, '').toLowerCase()
}

/**
 * The unit whose label matches `description` (both cut to their first 4 words,
 * case and spacing ignored), when the key is non-empty and exactly one unit matches.
 */
export function unitByLabel(board: Board, description: string | null | undefined): Unit | null {
  const key = labelKey(description)
  if (key === '') return null
  const hits = board.units.filter(u => labelKey(u.label) === key)
  return hits.length === 1 ? hits[0]! : null
}

function newBox(id: string, now: number, over: Partial<AgentBox>): AgentBox {
  return {
    id,
    label: id,
    type: '',
    model: null,
    unitId: null,
    name: null,
    parentId: null,
    status: 'running',
    reason: null,
    tokens: null,
    tokensPartial: false,
    startedAt: null,
    endedAt: null,
    lastEventAt: null,
    lastTool: null,
    briefChars: null,
    resultChars: null,
    peakIn: null,
    flow: { dir: null, at: null },
    taskId: null,
    routed: null,
    ...over,
  }
}

function put(board: Board, box: AgentBox): Board {
  const known = board.agents[box.id] !== undefined
  return {
    ...board,
    agents: { ...board.agents, [box.id]: box },
    order: known ? board.order : [...board.order, box.id],
  }
}

/**
 * The box events for `agentId` land in, made when missing: `undefined` is the
 * orchestrator; an unknown worker id was alive before the board loaded (spec 5),
 * so its counts are partial and its label is its id until reconcile fills it.
 */
function boxFor(board: Board, agentId: string | undefined, now: number): AgentBox {
  const id = agentId ?? MAIN_ID
  const known = board.agents[id]
  if (known) return known
  if (id === MAIN_ID) {
    return newBox(MAIN_ID, now, { label: MAIN_LABEL, type: 'orchestrator', status: 'running', startedAt: now })
  }
  return newBox(id, now, { status: 'running', tokensPartial: true, ungated: { why: 'unseen' } })
}

/** A worker box known only by its id so far (its label is its id); never the orchestrator. */
export function isPlaceholder(box: AgentBox): boolean {
  return box.id !== MAIN_ID && box.label === box.id
}

function unitIds(board: Board): Set<string> {
  return new Set(board.units.map(u => u.id))
}

// ---- tasks (workstreams, 0.7.0): the active slot, parked and closed tasks (pure) ----

function parkedOf(board: Board): TaskSlot[] {
  return board.parked ?? []
}

function closedOf(board: Board): TaskSlot[] {
  return board.closed ?? []
}

function copyUnit(u: Unit): Unit {
  return { ...u, dependsOn: [...u.dependsOn], context: [...(u.context ?? [])] }
}

/** The active task as a slot (status open), or null when no task is open. */
function activeSlot(board: Board): TaskSlot | null {
  if (board.taskId === null) return null
  return {
    taskId: board.taskId,
    task: board.task,
    repo: board.repo,
    phase: board.phase,
    wave: board.wave,
    units: board.units,
    status: 'open',
    activeAt: board.activeAt,
    ...(board.findings !== undefined ? { findings: board.findings } : {}),
    ...(board.objective !== undefined ? { objective: board.objective } : {}),
    ...(board.delivery !== undefined ? { delivery: board.delivery } : {}),
  }
}

/** `board` with `slot` (or an empty slot when null) loaded as the active task, active since `now`. */
function loadActive(board: Board, slot: TaskSlot | null, now: number): Board {
  return {
    ...board,
    taskId: slot?.taskId ?? null,
    repo: slot?.repo ?? null,
    task: slot?.task ?? null,
    phase: slot?.phase ?? null,
    wave: slot?.wave ?? null,
    units: slot ? slot.units : [],
    activeAt: now,
    findings: slot?.findings,
    objective: slot?.objective,
    delivery: slot?.delivery,
  }
}

function freshSlot(taskId: string, now: number): TaskSlot {
  return { taskId, task: null, repo: null, phase: null, wave: null, units: [], status: 'open', activeAt: now }
}

/** The first `task-N` (N from 1) that names no open or closed task. */
function nextTaskId(board: Board): string {
  const used = new Set(taskSlots(board).map(s => s.taskId))
  let n = 1
  while (used.has(`task-${n}`)) n += 1
  return `task-${n}`
}

/**
 * Makes `taskId` the active task: the active one already, nothing changes; a
 * parked one is swapped with the active slot (which is parked with its
 * `activeAt`); a closed one is reopened (moved out of `closed`); an unknown one
 * is opened empty. The previous active slot, when there is one, is parked.
 */
function switchTo(board: Board, taskId: string, now: number): Board {
  if (taskId === board.taskId) return board
  const parked = parkedOf(board)
  const closed = closedOf(board)
  const target = parked.find(s => s.taskId === taskId) ?? closed.find(s => s.taskId === taskId) ?? freshSlot(taskId, now)
  const current = activeSlot(board)
  return {
    ...loadActive(board, target, now),
    parked: [...parked.filter(s => s.taskId !== taskId), ...(current ? [current] : [])],
    closed: closed.filter(s => s.taskId !== taskId),
  }
}

/**
 * Closes the active task: its slot moves to `closed` with status closed; the
 * parked task with the greatest `activeAt` (the first of equals) becomes active;
 * with none parked, the active slot is empty. No task open: unchanged.
 */
function closeActive(board: Board, now: number): Board {
  const current = activeSlot(board)
  if (current === null) return board
  const parked = parkedOf(board)
  let next: TaskSlot | null = null
  for (const s of parked) if (next === null || s.activeAt > next.activeAt) next = s
  return {
    ...loadActive(board, next, now),
    parked: parked.filter(s => s !== next),
    closed: [...closedOf(board).filter(s => s.taskId !== current.taskId), { ...current, status: 'closed' }],
  }
}

/**
 * Makes a task loaded from the journal's state file the active one, active
 * since `now` (the wiring calls it when an update names an id the board does
 * not know but the journal has a state file for). The previous active task is
 * parked; a parked or closed slot of the same id is replaced. Whatever status
 * the file gave, the task is open once loaded. No reject is added: bars are per
 * session (policy §8).
 */
export function openTask(board: Board, slot: TaskSlot, now: number): Board {
  const others = (s: TaskSlot) => s.taskId !== slot.taskId
  const current = activeSlot(board)
  const loaded: TaskSlot = { ...slot, units: slot.units.map(copyUnit), status: 'open' }
  return {
    ...loadActive(board, loaded, now),
    parked: [...parkedOf(board).filter(others), ...(current && others(current) ? [current] : [])],
    closed: closedOf(board).filter(others),
  }
}

/** Every task of the session: the active one first (when open), then the parked ones, then the closed ones. */
export function taskSlots(board: Board): TaskSlot[] {
  const current = activeSlot(board)
  return [...(current ? [current] : []), ...parkedOf(board), ...closedOf(board)]
}

/** The task with this id (active, parked or closed), or null. */
export function slotOf(board: Board, taskId: string): TaskSlot | null {
  return taskSlots(board).find(s => s.taskId === taskId) ?? null
}

/** The units of task `taskId` (the active list when it is the active id, or null with no task open); [] for an unknown task. */
function unitsOfTask(board: Board, taskId: string | null): Unit[] {
  if (taskId === board.taskId) return board.units
  if (taskId === null) return []
  return [...parkedOf(board), ...closedOf(board)].find(s => s.taskId === taskId)?.units ?? []
}

/** The task whose units a box's unit id refers to: its own; with none recorded, the active task's. */
function boxTask(board: Board, box: AgentBox): string | null {
  return box.taskId ?? board.taskId
}

/** The box carries out unit `unitId` of task `taskId`. */
function carries(board: Board, box: AgentBox, taskId: string | null, unitId: string): boolean {
  return box.unitId === unitId && boxTask(board, box) === taskId
}

/**
 * The box belongs to the active task: its `taskId` equals the board's. With no
 * task open, only a box of no task does: the agents of closed tasks are counted
 * nowhere (spec section 1).
 */
export function inActiveTask(board: Board, box: AgentBox): boolean {
  return board.taskId === null ? box.taskId === null : box.taskId === board.taskId
}

/** The id of the other task a box belongs to; null when it belongs to the active task or to none. */
export function otherTaskOf(board: Board, box: AgentBox): string | null {
  return inActiveTask(board, box) ? null : (box.taskId ?? null)
}

/** The routing a unit gives a box at spawn: its tier, kind and audit line when it has all three; else null. */
function routedOf(unit: Unit | null | undefined, models: WorkerModels = ALL_ON): Routed | null {
  const tier = unitTier(unit)
  if (!unit || tier === null || unit.kind === null || unit.kind === undefined || !given(unit.audit)) return null
  return { tier, kind: unit.kind, audit: unit.audit, ranOn: models[tier] ?? tier }
}

export type SpawnInfo = {
  agentId: string
  description?: string | null
  subagentType?: string | null
  model?: string | null
  name?: string | null
  parentAgentId?: string | null
  promptChars?: number | null
  resumed?: boolean // true when the spawn resumes an existing agent
  models?: WorkerModels // the worker models the settings give at spawn; absent = all on
  ungated?: UngatedMark | null // set when the gate did not hold the spawn to a unit: no link to a unit, no routing
  nestedUnder?: string | null // 0.18.0: the root unit key (`${taskId ?? ''}:${unitId}`) of a nested child
  level?: number // the nested child's level (its parent's + 1)
  childTier?: Tier | null // the nested child's tier (its worker type's)
  briefHash?: string | null
}

/**
 * `agent.spawn` answered with an agentId. `name` is kept, and links the box to
 * a unit when it equals a declared unit id (or later, when such a unit is
 * declared). `parentAgentId` is kept as `parentId`. A spawn the board saw is
 * observed for its whole life, so its counts are complete (`tokensPartial`
 * false), even over a placeholder box an earlier event made; only a spawn that
 * resumes an existing agent (`resumed`) keeps the previous box's value.
 *
 * Tasks (0.7.0): the box is stamped with the active `taskId`, and the unit is
 * looked up in the active task only. It records `routed` (tier, kind, audit)
 * from its covering unit when that unit has all three, else null. A spawn that
 * resumes an existing agent keeps that box's `taskId` and `routed`; when the
 * box belongs to another task than the active one, its unit link is kept too.
 */
export function applySpawn(board: Board, info: SpawnInfo, now: number, defaultMode?: DeliveryMode, budgetScale?: BudgetScale): Board {
  const type = info.subagentType || DEFAULT_TYPE
  const prev = board.agents[info.agentId]
  const kept = info.resumed === true ? prev : undefined
  const freshNested = given(info.nestedUnder)
  const isNested = freshNested || (info.resumed === true && given(prev?.nestedUnder))
  const taskId = kept ? (kept.taskId ?? null) : board.taskId
  const linkable = taskId === null || taskId === board.taskId
  const ungated = freshNested ? null : (info.ungated ?? null)
  const linked = ungated || isNested || !linkable
    ? null
    : info.name && unitIds(board).has(info.name)
      ? info.name
      : !info.name
        ? (unitByLabel(board, info.description)?.id ?? null)
        : null
  const unitId = ungated || isNested ? null : (linked ?? prev?.unitId ?? null)
  const routed = freshNested
    ? nestedRouted(unitByKey(board, info.nestedUnder!), info.childTier ?? null, info.models)
    : ungated
    ? null
    : kept
    ? (kept.routed ?? null)
    : routedOf(unitId !== null ? board.units.find(u => u.id === unitId) : null, info.models)
  const fields: Partial<AgentBox> = {
    label: cutLabel(info.description, type),
    type,
    model: info.model ?? prev?.model ?? null,
    unitId,
    taskId,
    routed,
    ungated,
    name: info.name ?? prev?.name ?? null,
    parentId: info.parentAgentId ?? prev?.parentId ?? null,
    status: 'starting',
    reason: null,
    startedAt: now,
    endedAt: null,
    lastEventAt: now,
    briefChars: kept ? (kept.briefChars ?? 0) + (info.promptChars ?? 0) : (info.promptChars ?? null),
    flow: { dir: 'out', at: now },
    tokensPartial: info.resumed ? (prev?.tokensPartial ?? false) : false,
    briefHash: info.briefHash ?? prev?.briefHash ?? null,
  }
  if (freshNested) {
    fields.nestedUnder = info.nestedUnder
    if (info.level !== undefined) fields.level = info.level
  }
  let put1 = put(board, prev ? { ...prev, ...fields } : newBox(info.agentId, now, fields))
  // 0.18.0: a fresh spawn or a resume of a unit's worker is one attempt at that unit.
  const runUnit = kept
    ? (ungated || kept.unitId === null ? null : { key: unitKey(kept.taskId ?? board.taskId, kept.unitId) })
    : linked !== null && !ungated && !isNested && board.units.find(u => u.id === linked)?.tier
      ? { key: unitKey(board.taskId, linked) }
      : null
  // 0.19.0: the first spawn of a unit of a delivery task (its unitRuns entry is created now) is counted.
  const firstRun = runUnit !== null && kept === undefined && put1.unitRuns?.[runUnit.key] === undefined
  if (runUnit) {
    const run = put1.unitRuns?.[runUnit.key]
    put1 = { ...put1, unitRuns: { ...(put1.unitRuns ?? {}), [runUnit.key]: { ...run, firstAt: run?.firstAt ?? now, attempts: (run?.attempts ?? 0) + 1, raises: run?.raises ?? 0 } } }
  }
  // 0.19.0: a nested child counts against the nested budget of the root unit's task.
  if (freshNested && given(info.nestedUnder)) {
    const k = info.nestedUnder.indexOf(':')
    if (k >= 0) put1 = bumpDelivery(put1, info.nestedUnder.slice(0, k) || null, { nested: 1 }, now, budgetScale)
  }
  // 0.17.0: a started unit raises the wave and moves the phase to executing when it writes. Never backwards.
  const unit = !info.resumed && !ungated && !isNested && linked !== null ? board.units.find(u => u.id === linked) : undefined
  if (!unit || !unit.tier) return put1
  const phase = unit.kind !== null && unit.kind !== undefined && WRITE_KINDS.includes(unit.kind) && (put1.phase === null || EARLY_PHASES.includes(put1.phase))
    ? 'executing'
    : put1.phase
  const started = withDelivery(board, withObjective(board, { ...put1, wave: Math.max(put1.wave ?? 0, unit.wave), phase }), defaultMode, now)
  return firstRun ? countFirstSpawn(started, unit, now, budgetScale) : started
}

/** The first time the phase reaches executing, the task line becomes the objective (never cleared). */
function withObjective(before: Board, after: Board): Board {
  if (before.phase === 'executing' || after.phase !== 'executing') return after
  if (after.objective !== undefined && after.objective !== null) return after
  if (after.task === null) return after
  return { ...after, objective: after.task }
}

/** What a nested child records as its routing: its tier, the root unit's kind when the tier takes it, and an audit line naming the root. */
function nestedRouted(root: Unit | null, childTier: Tier | null, models: WorkerModels | undefined): Routed | null {
  if (root === null || childTier === null) return null
  const kinds = KINDS_BY_TIER[childTier]
  const rootKind = root.kind
  const kind = rootKind !== null && rootKind !== undefined && kinds.includes(rootKind) ? rootKind : kinds[0]!
  return { tier: childTier, kind, audit: `nested under unit ${root.id}: ${root.audit ?? ''}`.slice(0, 500), ranOn: (models ?? ALL_ON)[childTier] ?? childTier }
}

const EARLY_PHASES: readonly Phase[] = ['analysis', 'design', 'approval']

export function applyTurnStart(board: Board, agentId: string | undefined, now: number): Board {
  const box = boxFor(board, agentId, now)
  return put(board, {
    ...box,
    status: 'running',
    reason: null,
    startedAt: box.startedAt ?? now,
    endedAt: null,
    lastEventAt: now,
  })
}

export type StepUsage = Pick<
  ModelUsage,
  'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'
> & { model?: string | null }

/** One model request finished. A null usage adds nothing; tokens stay as they were. */
export function applyStep(board: Board, agentId: string | undefined, usage: StepUsage | null, now: number): Board {
  const box = boxFor(board, agentId, now)
  let tokens = box.tokens
  let peakIn = box.peakIn ?? null
  let leadByTask = board.leadByTask ?? {}
  if (usage) {
    const t: Tokens = tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 }
    tokens = {
      input: t.input + (usage.input_tokens ?? 0),
      cacheWrite: t.cacheWrite + (usage.cache_creation_input_tokens ?? 0),
      cacheRead: t.cacheRead + (usage.cache_read_input_tokens ?? 0),
      output: t.output + (usage.output_tokens ?? 0),
      requests: t.requests + 1,
    }
    peakIn = Math.max(peakIn ?? 0, (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0))
    if (agentId === undefined) {
      const key = board.taskId ?? ''
      const l: Tokens = leadByTask[key] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 }
      leadByTask = {
        ...leadByTask,
        [key]: {
          input: l.input + (usage.input_tokens ?? 0),
          cacheWrite: l.cacheWrite + (usage.cache_creation_input_tokens ?? 0),
          cacheRead: l.cacheRead + (usage.cache_read_input_tokens ?? 0),
          output: l.output + (usage.output_tokens ?? 0),
          requests: l.requests + 1,
        },
      }
    }
  }
  return put({ ...board, leadByTask }, {
    ...box,
    tokens,
    peakIn,
    model: usage?.model ?? box.model,
    status: activeStatus(box, agentId),
    lastEventAt: now,
  })
}

/**
 * Activity means running: the orchestrator is running whatever it was (a
 * missed turn start leaves it nowhere else); a worker starting or waiting is
 * running; a worker that ended (done, failed, stopped) is never revived.
 */
function activeStatus(box: AgentBox, agentId: string | undefined): BoxStatus {
  if (agentId === undefined) return 'running'
  return box.status === 'starting' || box.status === 'waiting' ? 'running' : box.status
}

/**
 * A tool call. When the orchestrator calls `SendMessage`, pass the receiving
 * agent's id as `target`: that box's arrow points out.
 */
export function applyToolCall(
  board: Board,
  agentId: string | undefined,
  tool: string,
  now: number,
  target?: string | null,
): Board {
  const box = boxFor(board, agentId, now)
  const status = activeStatus(box, agentId)
  const revived = agentId === undefined && box.status !== 'running' ? { endedAt: null } : {}
  let next = put(board, { ...box, ...revived, status, lastTool: tool, lastEventAt: now })
  if (agentId === undefined && tool === 'SendMessage' && target && target !== MAIN_ID) {
    const to = next.agents[target]
    if (to) next = put(next, { ...to, flow: { dir: 'out', at: now } })
  }
  return next
}

export type CompleteInfo = { reason: 'answer' | 'aborted' | 'refusal' | 'error'; answerChars?: number | null }

/** A turn ended. Workers: answer → done, error/refusal → failed, aborted → stopped. Orchestrator → waiting. */
export function applyComplete(board: Board, agentId: string | undefined, info: CompleteInfo, now: number): Board {
  return stampEnd(completeBox(board, agentId, info, now), agentId)
}

/** 0.19.0: the ended agent's unit gets the task's write count at its end (writesEnd and delivery.ends). */
function stampEnd(board: Board, agentId: string | undefined): Board {
  const box = agentId === undefined ? undefined : board.agents[agentId]
  if (!box || box.unitId === null || box.endedAt === null || ENDED.has(box.status) === false) return board
  const taskId = boxTask(board, box)
  const d = deliveryOf(board, taskId)
  if (!d) return board
  return stampUnit(board, taskId, box.unitId, d.writes, box.endedAt)
}

/** Records `writes` as the count at which unit `unitId` of task `taskId` ended: unitRuns[key].writesEnd and delivery.ends. */
function stampUnit(board: Board, taskId: string | null, unitId: string, writes: number, now: number): Board {
  const key = unitKey(taskId, unitId)
  const run = board.unitRuns?.[key]
  const withRun: Board = { ...board, unitRuns: { ...(board.unitRuns ?? {}), [key]: { firstAt: run?.firstAt ?? now, attempts: run?.attempts ?? 0, raises: run?.raises ?? 0, ...(run ?? {}), writesEnd: writes } } }
  return mapDelivery(withRun, taskId, d => ({ ...d, ends: { ...(d.ends ?? {}), [unitId]: writes } }))
}

function completeBox(board: Board, agentId: string | undefined, info: CompleteInfo, now: number): Board {
  const box = boxFor(board, agentId, now)
  if (agentId === undefined) {
    return put(board, { ...box, status: 'waiting', reason: null, endedAt: now, lastEventAt: now })
  }
  const base = { ...box, endedAt: now, lastEventAt: now }
  switch (info.reason) {
    case 'answer':
      return put(board, {
        ...base,
        status: 'done',
        reason: null,
        resultChars: box.endedAt === null ? (info.answerChars == null ? box.resultChars : (box.resultChars ?? 0) + info.answerChars) : box.resultChars,
        flow: { dir: 'in', at: now },
      })
    case 'error':
    case 'refusal':
      return put(board, { ...base, status: 'failed', reason: info.reason })
    case 'aborted':
      return put(board, { ...base, status: 'stopped', reason: 'aborted' })
    default:
      return board
  }
}

/** An AgentBoard call was applied: count it, and the characters it carried, under the task `key` ('' = no task). */
export function applyBoardSent(board: Board, key: string, chars: number): Board {
  const boardSent = board.boardSent ?? {}
  const prev = boardSent[key] ?? { calls: 0, chars: 0 }
  return { ...board, boardSent: { ...boardSent, [key]: { calls: prev.calls + 1, chars: prev.chars + Math.max(0, chars) } } }
}

export type ListEntry = {
  id: string
  description?: string | null
  type?: string | null
  status: 'pending' | 'running' | 'waiting' | 'idle' | 'completed' | 'failed' | 'killed'
  parentId?: string | null
  name?: string | null
}

const LIST_STATUS: Record<ListEntry['status'], BoxStatus> = {
  pending: 'starting',
  running: 'running',
  waiting: 'waiting',
  idle: 'waiting',
  completed: 'done',
  failed: 'failed',
  killed: 'stopped',
}

const ENDED: ReadonlySet<BoxStatus> = new Set<BoxStatus>(['done', 'failed', 'stopped'])

/**
 * `$.agent.list()`: adds agents not yet known (partial counts), fills label and
 * type for boxes known only by id, links a unit from the list's `name`, and lets
 * the list's status win, except that a box ended by its own turn.complete is
 * not moved back to waiting by a lingering entry. The name links to a unit of
 * the active task, so only a box of the active task (or of none) is linked.
 */
export function reconcile(board: Board, list: readonly ListEntry[], now: number): Board {
  let next = board
  const units = unitIds(board)
  for (const entry of list) {
    if (!entry || !entry.id || entry.id === MAIN_ID) continue
    const mapped = LIST_STATUS[entry.status]
    const type = entry.type || DEFAULT_TYPE
    const linked = entry.name && units.has(entry.name) ? entry.name : null
    const prev = next.agents[entry.id]
    if (!prev) {
      next = put(
        next,
        newBox(entry.id, now, {
          label: cutLabel(entry.description, type),
          type,
          unitId: linked,
          ungated: { why: 'unseen' },
          name: entry.name ?? null,
          parentId: entry.parentId ?? null,
          status: mapped ?? 'running',
          reason: mapped === 'failed' ? 'failed' : mapped === 'stopped' ? 'killed' : null,
          tokensPartial: true,
          endedAt: mapped && ENDED.has(mapped) ? now : null,
        }),
      )
      continue
    }
    let box = prev
    if (box.label === box.id) box = { ...box, label: cutLabel(entry.description, type), type }
    else if (!box.type) box = { ...box, type }
    if (box.unitId === null && linked && !neverLinked(box) && (box.taskId === null || box.taskId === board.taskId)) box = { ...box, unitId: linked }
    if (box.name === null && entry.name) box = { ...box, name: entry.name }
    if (box.parentId === null && entry.parentId) box = { ...box, parentId: entry.parentId }
    if (mapped && mapped !== box.status && !(ENDED.has(box.status) && mapped === 'waiting')) {
      if (ENDED.has(mapped)) {
        box = {
          ...box,
          status: mapped,
          endedAt: box.endedAt ?? now,
          reason: box.reason ?? (mapped === 'failed' ? 'failed' : mapped === 'stopped' ? 'killed' : null),
        }
      } else {
        box = { ...box, status: mapped, endedAt: mapped === 'waiting' ? box.endedAt : null }
      }
    }
    if (box !== prev) next = put(next, box)
  }
  return next
}

export type BoardUpdate = {
  taskId?: string // the task the update is for: switched to, reopened or opened first
  repo?: string // the active task's repository (absolute)
  close?: true // close the active task, after the other fields applied
  task?: string | null
  phase?: Phase | null
  wave?: number | null
  units?: Unit[]
  findings?: FindingPatch[]
  mark?: Record<string, MarkValue>
  delivery?: { mode?: DeliveryMode; run?: string; limits?: string; shortfall?: string; renew?: BudgetName }
}

/**
 * The AgentBoard tool's partial update, in this order:
 *
 * 1. The task. `taskId` naming the active task: nothing to switch; a parked
 *    task: switched to (the active slot is parked with its `activeAt`); a closed
 *    task: reopened and made active; an unknown id: a new empty task is opened
 *    and made active (the previous active slot, when there is one, is parked).
 *    No `taskId` while no task is open: the first `task-N` no open or closed
 *    task uses is opened. A task made active here is active since `now`.
 * 2. The other fields apply to the active task: a field left out keeps its
 *    value; `units` replaces the whole list. When `units` is given, every box of
 *    the active task (or of no task) whose `name` equals a unit id is linked to
 *    it, an unnamed one is linked by its label, and a link to a unit no longer
 *    in the list is cleared; boxes of other tasks are not touched. Each unit with
 *    a tier, a kind and the verdict 'rejected' is added to `rejects` once per
 *    (taskId, unitId) (a unit dropped from the list keeps its entry); each unit
 *    with the verdict 'accepted' withdraws the entry of the same (taskId,
 *    unitId), if any (B3.2: a verdict can be corrected).
 * 3. `close: true`: the active task is closed (see `closeActive`): the parked
 *    task with the greatest `activeAt` becomes active, or none.
 *
 * 0.18.0, applied after the steps above (and before the close): `mark` sets the
 * verdict (accepted, rejected) or the declared state (pending, done, failed) of
 * units of the addressed task, exactly as resending them would; `findings` are
 * upserted by id; the objective is set to the task line when the phase first
 * reaches executing; a started unit whose budget number rose has one more raise.
 */
export function applyBoardUpdate(board: Board, update: BoardUpdate, now: number, defaultMode?: DeliveryMode): Board {
  let next = board
  if (given(update.taskId)) next = switchTo(next, update.taskId, now)
  else if (next.taskId === null) next = switchTo(next, nextTaskId(next), now)
  const before = next
  next = {
    ...next,
    task: update.task !== undefined ? update.task : next.task,
    repo: update.repo !== undefined ? update.repo : next.repo,
    phase: update.phase !== undefined ? update.phase : next.phase,
    wave: update.wave !== undefined ? update.wave : next.wave,
    units: update.units !== undefined ? update.units.map(copyUnit) : next.units,
  }
  if (update.units !== undefined) next = applyUnits(next, update.units)
  if (update.mark !== undefined) {
    next = { ...next, units: markUnits(next.units, update.mark) }
    next = applyUnits(next, next.units)
  }
  next = withObjective(before, next)
  next = withDelivery(before, next, defaultMode, now, update.delivery !== undefined)
  if (update.findings !== undefined) next = { ...next, findings: upsertFindings(next.findings ?? [], update.findings, now, next.delivery !== undefined) }
  if (update.delivery !== undefined) next = patchDelivery(next, update.delivery, now)
  next = stampDeclared(before, next, now)
  if (update.units !== undefined) next = countRaises(next, before.units, update.units)
  if (update.close === true) next = closeActive(next, now)
  return next
}

/** `units` with each marked unit's verdict (accepted, rejected) or declared state (pending, done, failed) replaced. */
function markUnits(units: readonly Unit[], mark: Record<string, MarkValue>): Unit[] {
  return units.map(u => {
    const v = mark[u.id]
    if (v === undefined) return u
    return v === 'accepted' || v === 'rejected' ? { ...copyUnit(u), verdict: v } : { ...copyUnit(u), declared: v }
  })
}

/** The findings with the patches applied by id: new ones open at `now`, known ones merged (blocks cleared when the class leaves blocking); ordered by `at`. */
function upsertFindings(findings: readonly Finding[], patches: readonly FindingPatch[], now: number, delivery = false): Finding[] {
  const out = findings.map(f => ({ ...f, blocks: [...f.blocks] }))
  for (const p of patches) {
    const i = out.findIndex(f => f.id === p.id)
    if (i < 0) {
      out.push({
        id: p.id, class: p.class ?? 'relevant', note: p.note ?? '', blocks: [...(p.blocks ?? [])], state: p.state ?? 'open', at: now,
        ...(p.cause !== undefined ? { cause: p.cause } : {}),
        ...(p.decision !== undefined ? { decision: p.decision, decidedAt: now } : {}),
      })
      continue
    }
    const f = out[i]!
    const cls = p.class ?? f.class
    out[i] = {
      ...f,
      class: cls,
      note: p.note ?? f.note,
      state: p.state ?? f.state,
      blocks: cls !== 'blocking' && f.class === 'blocking' ? [] : p.blocks !== undefined ? [...p.blocks] : f.blocks,
    }
    const g = out[i]!
    if (p.cause !== undefined) g.cause = p.cause
    if (p.decision !== undefined) {
      g.decision = p.decision
      g.decidedAt = now
    }
    if (delivery && p.state === 'open' && f.state === 'unresolved') {
      // a reopened finding is one more grant (U13 passed): its remediation budget renews, its decision clears
      g.grants = (f.grants ?? 0) + 1
      g.remedied = 0
      delete g.decision
      delete g.decidedAt
    }
    if (delivery && g.state !== f.state && g.state !== 'open') g.closedAt = now
  }
  return out.map((f, i) => ({ f, i })).sort((a, b) => a.f.at - b.f.at || a.i - b.i).map(x => x.f)
}

const BUDGET_KEYS = ['attempts', 'minutes', 'tokens'] as const

/** The budget numbers of `after` that are above the same unit's in `before` (both given). */
function raisedBudgets(before: Unit | undefined, after: Unit): boolean {
  if (!before?.budget || !after.budget) return false
  return BUDGET_KEYS.some(k => {
    const was = before.budget![k]
    const now = after.budget![k]
    return was !== undefined && now !== undefined && now > was
  })
}

/** One more raise for each started unit of the active task whose budget number rose. */
function countRaises(board: Board, before: readonly Unit[], sent: readonly Unit[]): Board {
  let runs = board.unitRuns
  for (const u of sent) {
    const key = unitKey(board.taskId, u.id)
    const run = runs?.[key]
    if (!run || !raisedBudgets(before.find(k => k.id === u.id), u)) continue
    runs = { ...runs, [key]: { ...run, raises: run.raises + 1 } }
  }
  return runs === board.unitRuns ? board : { ...board, unitRuns: runs }
}

/** Rejects and links after the active task's units list was replaced by `units` (already on `board`). */
function applyUnits(board: Board, units: readonly Unit[]): Board {
  const taskId = board.taskId
  const same = (r: { unitId: string; taskId?: string | null }, unitId: string) => r.unitId === unitId && (r.taskId ?? null) === taskId
  let rejects = board.rejects ?? []
  for (const u of units) {
    const tier = unitTier(u)
    if (tier === null || u.kind === null || u.kind === undefined || u.verdict !== 'rejected') continue
    if (rejects.some(r => same(r, u.id))) continue
    rejects = [...rejects, { unitId: u.id, tier, kind: u.kind, taskId }]
  }
  for (const u of units) {
    if (u.verdict === 'accepted' && rejects.some(r => same(r, u.id))) rejects = rejects.filter(r => !same(r, u.id))
  }
  const ids = unitIds(board)
  let agents = board.agents
  for (const [id, box] of Object.entries(board.agents)) {
    if (box.taskId !== null && box.taskId !== undefined && box.taskId !== taskId) continue
    if (neverLinked(box)) continue
    let unitId = box.name !== null && ids.has(box.name) ? box.name : box.unitId !== null && ids.has(box.unitId) ? box.unitId : null
    if (unitId === null && box.name === null && id !== MAIN_ID) unitId = unitByLabel(board, box.label)?.id ?? null
    if (unitId !== box.unitId) {
      if (agents === board.agents) agents = { ...board.agents }
      agents[id] = { ...box, unitId }
    }
  }
  return { ...board, rejects, agents }
}

/**
 * The rejects present in `before` and gone from `after`, as (taskId, unitId):
 * the rejections an update withdrew (B3.2), for the session log.
 */
export function withdrawn(before: Board, after: Board): Array<{ taskId: string | null; unitId: string }> {
  const key = (r: { unitId: string; taskId?: string | null }) => `${r.taskId ?? ''}\u0000${r.unitId}`
  const kept = new Set((after.rejects ?? []).map(key))
  return (before.rejects ?? []).filter(r => !kept.has(key(r))).map(r => ({ taskId: r.taskId ?? null, unitId: r.unitId }))
}

// ---- selectors (pure) ----

export type UnitState = 'running' | 'blocked' | 'ready' | 'done' | 'failed'

/**
 * Spec 2.3 "Derived": failed first when it is a unit with a tier the
 * orchestrator rejected (policy §8, whatever its agents did); running if an agent with its unitId is starting or running;
 * done / failed from that agent's end (the latest ended one; stopped counts as
 * failed), or from `declared` when no agent ended it; blocked while any
 * dependsOn unit is not done; otherwise ready.
 *
 * Tasks (0.7.0): `unit` is a unit of task `taskId` (the active task when left
 * out); only boxes of that task count (a box with no task counts for the
 * active one), and its dependencies are looked up in that task's units.
 */
export function unitState(board: Board, unit: Unit, taskId: string | null = board.taskId): UnitState {
  return unitStateIn(board, unit, taskId, new Set())
}

function unitStateIn(board: Board, unit: Unit, taskId: string | null, visiting: Set<string>): UnitState {
  if (unitTier(unit) !== null && unit.verdict === 'rejected') return 'failed'
  const boxes = board.order
    .map(id => board.agents[id])
    .filter((b): b is AgentBox => !!b && carries(board, b, taskId, unit.id))
  if (boxes.some(b => b.status === 'starting' || b.status === 'running')) return 'running'
  const ended = boxes.filter(b => ENDED.has(b.status))
  const last = ended[ended.length - 1]
  if (last) return last.status === 'done' ? 'done' : 'failed'
  if (unit.declared === 'done' || unit.declared === 'failed') return unit.declared
  visiting.add(unit.id)
  const units = unitsOfTask(board, taskId)
  for (const dep of unit.dependsOn) {
    const du = units.find(u => u.id === dep)
    if (!du || visiting.has(dep) || unitStateIn(board, du, taskId, visiting) !== 'done') {
      visiting.delete(unit.id)
      return 'blocked'
    }
  }
  visiting.delete(unit.id)
  return 'ready'
}

/** Seconds a running worker has gone without any event; null when it is not running or never timed. */
export function quietFor(box: AgentBox, now: number): number | null {
  if (box.id === MAIN_ID || box.status !== 'running') return null
  const since = box.lastEventAt ?? box.startedAt
  if (since === null) return null
  return Math.max(0, Math.floor((now - since) / 1000))
}

export function isQuiet(box: AgentBox, now: number): boolean {
  const s = quietFor(box, now)
  return s !== null && s >= QUIET_SECONDS
}

export function anythingRunning(board: Board): boolean {
  return Object.values(board.agents).some(b => b.status === 'starting' || b.status === 'running')
}

export type Totals = Tokens & { unknown: number; partial: number }

/** Sums of the known counts, with how many boxes have none (`unknown`) or only part (`partial`). */
export function totals(board: Board): Totals {
  const t: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, unknown: 0, partial: 0 }
  for (const b of Object.values(board.agents)) {
    if (b.tokensPartial) t.partial += 1
    if (b.tokens === null) {
      t.unknown += 1
      continue
    }
    t.input += b.tokens.input
    t.output += b.tokens.output
    t.cacheRead += b.tokens.cacheRead
    t.cacheWrite += b.tokens.cacheWrite
    t.requests += b.tokens.requests
  }
  return t
}

// ---- the row of live workers (0.3.0) ----

// How long an ended worker stays in the row after it ends.
export const LINGER_DONE_MS = 2000
export const LINGER_FAILED_MS = 8000

/** How long a box lingers in the row once ended: longer for a failure; 0 while it has not ended. */
export function lingerFor(box: AgentBox): number {
  if (box.status === 'failed') return LINGER_FAILED_MS
  if (box.status === 'done' || box.status === 'stopped') return LINGER_DONE_MS
  return 0
}

/** An ended worker still inside its linger time at `now`. The orchestrator never lingers. */
export function isLingering(box: AgentBox, now: number): boolean {
  if (box.id === MAIN_ID || !ENDED.has(box.status) || box.endedAt === null) return false
  return now - box.endedAt < lingerFor(box)
}

/** Box ids in order of first appearance, then any box missing from `order`; each once. */
function orderedIds(board: Board): string[] {
  const ids = [...board.order, ...Object.keys(board.agents).filter(id => !board.order.includes(id))]
  return [...new Set(ids)]
}

function isLive(b: AgentBox): boolean {
  return b.status === 'starting' || b.status === 'running' || b.status === 'waiting'
}

/** A worker shown in a row at `now`: of the active task, live, lingering or held; of another task (or none), live only. */
function inRow(board: Board, b: AgentBox, now: number): boolean {
  if (isLive(b)) return true
  return inActiveTask(board, b) && (isLingering(b, now) || isHeld(board, b))
}

/**
 * The agents that belong in the workers row at `now`, in order of first
 * appearance, of row 'workers' only (Haiku workers have the leads row): the
 * active task's live, lingering and held ones, and live ones of other tasks.
 */
export function rowWorkers(board: Board, now: number): AgentBox[] {
  const out: AgentBox[] = []
  for (const id of orderedIds(board)) {
    const b = board.agents[id]
    if (!b || b.id === MAIN_ID || rowOf(board, b) !== 'workers') continue
    if (inRow(board, b, now)) out.push(b)
  }
  return out
}

/**
 * The agents that belong in the leads row at `now`, in order of first
 * appearance: the active task's live, lingering and held ones, and live ones of
 * other tasks.
 */
export function rowLeads(board: Board, now: number): AgentBox[] {
  const out: AgentBox[] = []
  for (const id of orderedIds(board)) {
    const b = board.agents[id]
    if (!b || b.id === MAIN_ID || rowOf(board, b) !== 'leads') continue
    if (inRow(board, b, now)) out.push(b)
  }
  return out
}

/**
 * The workers the legend and the tracked line cover, in order of first
 * appearance: every box of the active task, plus the live (starting, running or
 * waiting) boxes of any other task (or of none). Never the orchestrator.
 */
export function shownBoxes(board: Board): AgentBox[] {
  const out: AgentBox[] = []
  for (const id of orderedIds(board)) {
    const b = board.agents[id]
    if (!b || b.id === MAIN_ID) continue
    if (inActiveTask(board, b) || isLive(b)) out.push(b)
  }
  return out
}

/** How many boxes of other tasks have ended (done, failed or stopped): the tracked line's "other tasks: N ended". */
export function otherEnded(board: Board): number {
  let n = 0
  for (const b of Object.values(board.agents)) {
    if (b.id !== MAIN_ID && ENDED.has(b.status) && otherTaskOf(board, b) !== null) n += 1
  }
  return n
}

/** The parked tasks, and how many live (starting, running or waiting) boxes belong to them: the header's `+N (n running)`. */
export function otherOpen(board: Board): { tasks: number; running: number } {
  const ids = new Set(parkedOf(board).map(s => s.taskId))
  let running = 0
  for (const b of Object.values(board.agents)) {
    if (b.id !== MAIN_ID && isLive(b) && b.taskId !== null && ids.has(b.taskId)) running += 1
  }
  return { tasks: ids.size, running }
}

/** Every agent shown in a row at `now`: the leads row first, then the workers row. */
export function rowAgents(board: Board, now: number): AgentBox[] {
  return [...rowLeads(board, now), ...rowWorkers(board, now)]
}

export function anythingLingering(board: Board, now: number): boolean {
  return Object.values(board.agents).some(b => isLingering(b, now))
}

export type Tally = { done: number; failed: number; queued: number }

/**
 * Workers done, workers failed or stopped, and declared units not started by
 * any worker yet. A done worker whose linked unit has a tier and was rejected
 * by the orchestrator (policy §8) counts as failed, not done. Only boxes of
 * the active task are counted (`inActiveTask`), against the active task's units.
 */
export function tally(board: Board): Tally {
  const t: Tally = { done: 0, failed: 0, queued: 0 }
  const carried = new Set<string>()
  for (const b of Object.values(board.agents)) {
    if (b.id === MAIN_ID || !inActiveTask(board, b)) continue
    if (b.unitId !== null) carried.add(b.unitId)
    if (b.status === 'done') {
      const u = unitOf(board, b)
      if (u !== null && unitTier(u) !== null && u.verdict === 'rejected') t.failed += 1
      else t.done += 1
    }
    else if (b.status === 'failed' || b.status === 'stopped') t.failed += 1
  }
  for (const u of board.units) {
    if (carried.has(u.id)) continue
    const s = unitState(board, u)
    if (s === 'blocked' || s === 'ready') t.queued += 1
  }
  return t
}

// ---- routing (0.6.0): the Model Routing Policy on the board (pure) ----
// The policy's text lives in hooks/policy.ts; this section cites it by section.

/**
 * The tier of a model id or alias: lower-cased text containing `haiku`,
 * `sonnet` or `opus` (checked in that order); null for any other model or when unknown.
 */
export function modelTier(model: string | null | undefined): Tier | null {
  if (typeof model !== 'string') return null
  const m = model.toLowerCase()
  if (m.includes('haiku')) return 'haiku'
  if (m.includes('sonnet')) return 'sonnet'
  if (m.includes('opus')) return 'opus'
  return null
}

/** A unit's declared tier (or a recorded routing's), compared against the literals: null when missing or anything else. */
function unitTier(unit: { tier?: Tier | null } | null | undefined): Tier | null {
  const t = unit?.tier
  return t === 'opus' || t === 'sonnet' || t === 'haiku' ? t : null
}

/**
 * The unit the box carries out, or null when it is linked to none (or to one no
 * longer declared). It is looked up in the box's own task (active, parked or
 * closed); a box with no task reads the active task's units.
 */
export function unitOf(board: Board, box: AgentBox): Unit | null {
  if (box.unitId === null) return null
  return unitsOfTask(board, boxTask(board, box)).find(u => u.id === box.unitId) ?? null
}

/**
 * The box's tier, measured from its model. With the model unknown, the tier
 * recorded at spawn (`routed`) stands in, then its linked unit's declared tier;
 * null when none gives one (a model outside the three tiers stays null). The
 * orchestrator is always null.
 */
export function tierOf(board: Board, box: AgentBox): Tier | null {
  if (box.id === MAIN_ID) return null
  if (box.model !== null && box.model !== undefined && box.model !== '') return modelTier(box.model)
  return box.routed?.tier ?? unitTier(unitOf(board, box))
}

/**
 * The tier of the work a box carries out. A run substituted as the settings said
 * (`routed.ranOn` differs from the unit's tier and the model measured is `ranOn`)
 * counts as the unit's tier; otherwise the tier measured by `tierOf`.
 */
export function runTier(board: Board, box: AgentBox): Tier | null {
  const r = box.routed
  if (r && r.ranOn !== undefined && r.ranOn !== r.tier && modelTier(box.model) === r.ranOn) return r.tier
  return tierOf(board, box)
}

/** The row a box is drawn in: Haiku workers lead, everyone else works. */
export function rowOf(board: Board, box: AgentBox): Row {
  return runTier(board, box) === 'haiku' ? 'leads' : 'workers'
}

export type AuditIssue = 'none' | 'no-audit' | 'tier-mismatch' | 'ungated'

/**
 * What is wrong with a box's routing (policy §9): 'ungated' when the gate did
 * not hold it to a unit (a mark, read first); 'no-audit' when it carries
 * out no unit with a tier and an audit line; 'tier-mismatch' when its model is
 * known and runs on another tier than its unit declares; otherwise (and for the
 * orchestrator) 'none'. The routing recorded at spawn (`routed`) is read first;
 * the unit only when `routed` is null (a box seen before the board knew its
 * unit). So a box does not turn 'no-audit' when its unit leaves the list or its
 * task is switched away from or closed.
 */
export function auditIssue(board: Board, box: AgentBox): AuditIssue {
  if (box.id === MAIN_ID) return 'none'
  if (ungatedOf(box) !== null) return 'ungated'
  const routed = box.routed ?? null
  let tier: Tier | null
  if (routed !== null) {
    tier = unitTier(routed)
    if (tier === null || !given(routed.audit)) return 'no-audit'
    tier = routed.ranOn ?? tier
  } else {
    const u = unitOf(board, box)
    tier = unitTier(u)
    if (u === null || tier === null || u.audit === null || u.audit === undefined) return 'no-audit'
  }
  if (box.model !== null && box.model !== undefined && box.model !== '' && modelTier(box.model) !== tier) {
    return 'tier-mismatch'
  }
  return 'none'
}

/** The mark that says the gate did not hold the agent to a unit, or null (a box stored before 0.11 has none). */
export function ungatedOf(box: AgentBox): UngatedMark | null {
  return box.ungated ?? null
}

/** True for a box the gate let through without a unit (workflow, resumed, nested, exempt): never linked to a unit by name or label. */
export function neverLinked(box: AgentBox): boolean {
  const why = ungatedOf(box)?.why
  return why === 'workflow' || why === 'resumed' || why === 'nested' || why === 'exempt' || given(box.nestedUnder)
}

/** The units that depend on `unitId`, in list order. */
export function fedUnits(board: Board, unitId: string): Unit[] {
  return board.units.filter(u => u.dependsOn.includes(unitId))
}

/** The units with a tier that `unit` depends on and that are declared, in the board's list order. */
export function feederUnits(board: Board, unit: Unit): Unit[] {
  return board.units.filter(u => unitTier(u) !== null && unit.dependsOn.includes(u.id))
}

/**
 * A finished card kept in its row until it is checked (B3.3). True when all
 * hold: not the orchestrator; done; of the active task (`inActiveTask`); the
 * last box, in order of first appearance, carrying its unit in its task (an
 * earlier box of the same unit is never held); its unit exists (`unitOf`); the
 * phase is not done; and EITHER (a) the unit's tier is haiku or sonnet and it
 * has no verdict yet, OR (b) the 0.6 rule: the unit's tier is haiku, its verdict
 * is not rejected, and a unit it feeds is neither done nor failed.
 */
export function isHeld(board: Board, box: AgentBox): boolean {
  if (box.id === MAIN_ID || box.status !== 'done' || !inActiveTask(board, box) || board.phase === 'done') return false
  const u = unitOf(board, box)
  if (!u) return false
  const task = boxTask(board, box)
  const carriers = orderedIds(board).filter(id => {
    const b = board.agents[id]
    return b !== undefined && carries(board, b, task, u.id)
  })
  if (carriers[carriers.length - 1] !== box.id) return false
  const tier = unitTier(u)
  const verdict = u.verdict ?? null
  if ((tier === 'haiku' || tier === 'sonnet') && verdict === null) return true
  if (tier !== 'haiku' || verdict === 'rejected') return false
  return fedUnits(board, u.id).some(f => {
    const s = unitState(board, f)
    return s !== 'done' && s !== 'failed'
  })
}

// Rejected units of one task type at one tier that bar the type at that tier
// for the session (policy §8). Enforced for haiku and sonnet; opus rejections
// are only recorded. Writing kinds at sonnet are never barred (0.17.0): writing has no tier above it.
export const BAR_AFTER = 2
export const BARRED_TIERS: readonly Tier[] = ['haiku', 'sonnet']

export type Barred = { tier: Tier; kind: TaskKind; n: number }

/**
 * The (tier, kind) pairs with at least BAR_AFTER rejects, for the tiers in
 * BARRED_TIERS: haiku before sonnet, then in order of first rejection.
 */
export function barred(board: Board): Barred[] {
  const groups: Barred[] = []
  for (const r of board.rejects ?? []) {
    if (!r || !BARRED_TIERS.includes(r.tier) || r.kind === null || r.kind === undefined) continue
    if (r.tier === 'sonnet' && WRITE_KINDS.includes(r.kind)) continue
    const g = groups.find(x => x.tier === r.tier && x.kind === r.kind)
    if (g) g.n += 1
    else groups.push({ tier: r.tier, kind: r.kind, n: 1 })
  }
  return BARRED_TIERS.flatMap(t => groups.filter(g => g.tier === t && g.n >= BAR_AFTER))
}

export function isBarred(board: Board, tier: Tier, kind: TaskKind): boolean {
  return barred(board).some(x => x.tier === tier && x.kind === kind)
}

/**
 * The first newly declared unit in `units` (no verdict yet) at a tier in
 * BARRED_TIERS whose kind is barred at that tier, or null. A unit already on
 * the board with the same id and the same tier is not counted as new.
 */
export function barredUnit(board: Board, units: readonly Unit[]): Unit | null {
  for (const u of units) {
    const tier = unitTier(u)
    if (tier === null || !BARRED_TIERS.includes(tier)) continue
    if ((u.verdict !== null && u.verdict !== undefined) || u.kind === null || u.kind === undefined) continue
    if (!isBarred(board, tier, u.kind)) continue
    if (board.units.some(k => k.id === u.id && unitTier(k) === tier)) continue
    return u
  }
  return null
}

// ---- the spawn gate (policy §1, §8, §9): every delegation ----

export type SpawnRequest = {
  subagentType: string
  workerTier: Tier | null // the tier of an flowestra worker type; null for any other type
  model?: string | null // the Agent call's `model` parameter as given
  name?: string | null
  description?: string | null
  fork?: boolean; workflow?: boolean; resume?: boolean
  resumeOf?: string | null // the resumed agent's id
  nested?: boolean // spawned from a subagent's loop, not the main loop
  models?: WorkerModels // the worker models the settings give; absent = all on
  specMissing?: boolean // the covering unit names a spec file that does not exist
  contextMissing?: string | null // the first of the covering unit's context items that did not resolve
  // 0.18.0: all optional; a rule whose input is absent is skipped
  parentAgentId?: string | null // the spawning agent of a nested call
  briefHash?: string | null
  briefMissing?: string[] | null // the sections the brief lacks (Flowestra workers only)
  briefChars?: number | null // the brief's length with its context inlined
  now?: number
  nestedDepthMax?: number // the nestedDepth setting
  budgetScale?: BudgetScale // 0.19.0: the deliveryBudgets setting; absent = default
  lead?: boolean // the call named a lead type
}

// Replaced by the tier workers: refused, and hidden from the model's listing.
export const REFUSED_BUILTINS: readonly string[] = ['Explore', 'Plan', 'general-purpose', 'claude', 'web-fetch', 'claude-code-guide']
// A settings utility the person triggers: never gated.
export const EXEMPT_TYPES: readonly string[] = ['statusline-setup']

const AUDIT_FORM = '"<task> | <tier> | <§1 step and conditions that selected it> | <what catches an error>"'
const DECLARE_TAIL =
  `(tier, kind, audit ${AUDIT_FORM}) and give this Agent call that unit id as its name, or, where the Agent tool takes no name, that unit's label as its description.`

function given(text: string | null | undefined): text is string {
  return text !== undefined && text !== null && text !== ''
}

/**
 * The unit an Agent call carries out, in the active task only: with a name,
 * the unit whose id equals it (the description is not consulted); with no
 * name, the unit whose label matches the description.
 */
export function coveringUnit(board: Board, req: Pick<SpawnRequest, 'name' | 'description'>): Unit | null {
  if (given(req.name)) return board.units.find(u => u.id === req.name) ?? null
  return unitByLabel(board, req.description)
}

/** A built-in type the tier workers replace (policy §1). */
export function denyBuiltin(type: string): string {
  return `Spawn refused (policy §1): the built-in type "${type}" is not used under the Model Routing Policy. Route the task with §1, declare its unit with AgentBoard, and spawn flowestra:haiku-worker, flowestra:sonnet-worker or flowestra:opus-worker.`
}

/** A unit of a parked task, found by an Agent call's description. */
export type ParkedMatch = { unitId: string; taskId: string }

/**
 * The one unit, across the parked tasks, whose label matches `description`
 * (as `unitByLabel` matches); null when none or more than one does.
 */
export function parkedMatch(board: Board, description: string | null | undefined): ParkedMatch | null {
  const key = labelKey(description)
  if (key === '') return null
  const hits: ParkedMatch[] = []
  for (const s of parkedOf(board)) {
    for (const u of s.units) if (labelKey(u.label) === key) hits.push({ unitId: u.id, taskId: s.taskId })
  }
  return hits.length === 1 ? hits[0]! : null
}

/**
 * No unit with a tier, a kind and an audit line covers the call (policy §9);
 * `name` null when it has none. With no name, `parked` (a unit of a parked task
 * the description matches) appends a hint to switch to that task.
 */
export function denyUndeclared(name: string | null, parked: ParkedMatch | null = null): string {
  if (!given(name)) {
    const hint = parked ? ` (it matches unit "${parked.unitId}" of task "${parked.taskId}": switch to it first)` : ''
    return `Spawn refused (policy §9): this Agent call has no name and its description matches no unit's label, so no unit with a tier, a kind and an audit line covers it. Declare one with AgentBoard first ${DECLARE_TAIL}${hint}`
  }
  return `Spawn refused (policy §9): no unit "${name}" with a tier, a kind and an audit line is declared. Declare it with AgentBoard first ${DECLARE_TAIL}`
}

/** A tier worker of another tier than the unit's (policy §1). */
export function denyWrongWorker(id: string, unitTier: Tier, workerTier: Tier): string {
  return `Spawn refused (policy §1): unit "${id}" is routed to ${unitTier}, but this call uses the ${workerTier} worker. Spawn flowestra:${unitTier}-worker, or re-route the unit.`
}

/** A tier worker given a model of another tier (policy §1). */
export function denyModelOverride(workerTier: Tier, runsOn: Tier, model: string): string {
  const suffix = runsOn === workerTier ? '' : ` (${tierTitle(workerTier)} is switched off in the Flowestra settings)`
  return `Spawn refused (policy §1): the ${workerTier} worker runs on ${runsOn}${suffix}; do not pass model "${model}".`
}

/** Another agent type that does not name the unit's tier as its model (policy §1). */
export function denyNoModel(id: string, tier: Tier, runsOn: Tier): string {
  return `Spawn refused (policy §1): unit "${id}" is routed to ${tier}; an agent type other than the tier workers must name model "${runsOn}" in the call.`
}

/** A tier no worker model is on for (the settings switch off every model its cascade names). */
export function denyUnavailable(id: string, tier: Tier, models: WorkerModels): string {
  return `Spawn refused: unit "${id}" is routed to ${tier}, and no worker model is on for ${tier}-tier work (the Flowestra settings switch off ${offList(models)}). Do that work yourself, or ask the user to turn a worker model back on in /config.`
}

const isWriting = (kind: TaskKind | null | undefined): boolean => kind !== null && kind !== undefined && WRITE_KINDS.includes(kind)

/** An opus unit of a writing kind (policy §1: writing goes to Sonnet). */
export function denyOpusWriter(id: string, kind: TaskKind, models: WorkerModels): string {
  return `Spawn refused (policy §1): unit "${id}" is an opus unit of kind ${kind}, and writing goes to the sonnet tier even under a §2 trigger (it runs on ${tierTitle(models.sonnet ?? 'sonnet')}). Declare it at sonnet and spawn flowestra:sonnet-worker; Opus designs and reviews it.`
}

/** A unit of a kind its tier no longer takes (policy §3). */
export function denyKind(id: string, tier: Tier, kind: TaskKind): string {
  return `Spawn refused (policy §3): unit "${id}" is a ${tier} unit of kind ${kind}, which ${tier} no longer takes (${tier} takes ${KINDS_BY_TIER[tier].join(', ')}). Re-route it to a higher tier under a new unit.`
}

/** A unit the orchestrator rejected (policy §8). */
export function denyRejected(id: string, kind?: TaskKind | null): string {
  if (isWriting(kind)) {
    return `Spawn refused (policy §8): unit "${id}" was rejected. Tighten the spec and retry it once at sonnet under a new unit; if that one fails too, ask the user.`
  }
  return `Spawn refused (policy §8): unit "${id}" was rejected. Re-route the task upward under a new unit.`
}

/** A task type barred at a tier (policy §8). */
export function denyBarred(tier: Tier, kind: TaskKind, n: number): string {
  return `Spawn refused (policy §8): ${kind} is barred at ${tier} for the rest of this session (${n} rejected). Route the unit one tier up.`
}

/** A unit that already ran twice at its tier (policy §8). */
export function denyRetry(id: string, tier: Tier, kind?: TaskKind | null): string {
  if (isWriting(kind)) {
    return `Spawn refused (policy §8): unit "${id}" has already run twice at ${tier}. Tighten the spec and declare a new unit, or ask the user.`
  }
  return `Spawn refused (policy §8): unit "${id}" has already run twice at ${tier}. Never retry the same tier more than once: re-route it upward under a new unit.`
}

/** A unit whose spec file is not on disk. */
export function denySpec(id: string, spec: string): string {
  return `Spawn refused: unit "${id}" builds from spec "${spec}", which does not exist. No implementation starts before its approved spec is on disk.`
}

/** A unit whose context item resolves to no journal entry or file. */
export function denyContext(id: string, item: string): string {
  return `Spawn refused: unit "${id}" names context "${item}", which is no journal entry or file. Name an existing entry or file.`
}

/** An agent started by another agent that no declared unit covers (policy §9). */
export function denyNested(name: string | null): string {
  if (!given(name)) {
    return "Spawn refused (policy §9): an agent started by another agent must carry out a unit the orchestrator declared, and this call has no name and its description matches no unit's label. Only the orchestrator declares units: finish your own task, and say in your answer what further work needs a worker."
  }
  return `Spawn refused (policy §9): an agent started by another agent must carry out a unit the orchestrator declared, and no unit "${name}" with a tier, a kind and an audit line is declared. Only the orchestrator declares units: finish your own task, and say in your answer what further work needs a worker.`
}

/** A built-in type the tier workers replace, started by another agent (policy §1). */
export function denyBuiltinNested(type: string): string {
  return `Spawn refused (policy §1): the built-in type "${type}" is not used under the Model Routing Policy, and only the orchestrator delegates. Finish your own task, and say in your answer what further work needs a worker.`
}

/** A resume of the worker of a unit the orchestrator rejected (policy §8). */
export function denyResumeRejected(id: string, kind?: TaskKind | null): string {
  if (isWriting(kind)) {
    return `Spawn refused (policy §8): unit "${id}" was rejected, so its worker is not resumed. Tighten the spec and retry it once at sonnet under a new unit; if that one fails too, ask the user.`
  }
  return `Spawn refused (policy §8): unit "${id}" was rejected, so its worker is not resumed. Re-route the task upward under a new unit.`
}

/** A resume of a worker whose tier has no worker model on now. */
export function denyResumeUnavailable(id: string, tier: Tier, models: WorkerModels): string {
  return `Spawn refused: the worker of unit "${id}" is not resumed: no worker model is on for ${tier}-tier work now (the Flowestra settings switch off ${offList(models)}). Do that work yourself, or ask the user to turn a worker model back on in /config.`
}

/** A resume of a worker that runs on another model than its tier's now. */
export function denyResumeSwitched(id: string, tier: Tier, ran: Tier, runsOn: Tier): string {
  return `Spawn refused: the worker of unit "${id}" runs on ${tierTitle(ran)}, but ${tier}-tier work now runs on ${tierTitle(runsOn)} (the Flowestra settings changed since it started). Spawn flowestra:${tier}-worker again for the unit, or re-route it.`
}

/** A tier worker spawned when no worker model is on for its tier (the fallback check only). */
export function denyUnavailableWorker(workerTier: Tier, models: WorkerModels): string {
  return `Spawn refused: no worker model is on for ${workerTier}-tier work (the Flowestra settings switch off ${offList(models)}). Do that work yourself, or ask the user to turn a worker model back on in /config.`
}

/** A fork (policy §1, §9): it runs on the orchestrator's model with no tier and no audit line. */
export function denyFork(): string {
  return 'Spawn refused (policy §1, §9): a fork copies this whole conversation and runs on your own model, with no tier and no audit line. Route the task with §1, declare its unit with AgentBoard and spawn the tier\'s worker; for the context earlier work built, name the journal entries and the decisions.md entry it must read in the unit\'s context.'
}

/**
 * A resumed agent (a message to a finished one) is re-checked when the board
 * saw it routed: refused when its unit was rejected, when its kind is barred at
 * its tier, when no model is on for its tier now, or when it runs on another
 * model than the settings give its tier now. It is not counted as a run and
 * its covering unit, spec, context and kind are not checked again. An agent the
 * board does not know, or knows without `routed`, passes (the caller marks it
 * ungated).
 */
export function resumeCheck(board: Board, req: Pick<SpawnRequest, 'resumeOf' | 'models' | 'now'>): string | null {
  const box = given(req.resumeOf) ? board.agents[req.resumeOf] : undefined
  if (!box || !box.routed) return null
  const unit = unitOf(board, box)
  const id = box.unitId ?? box.label
  if (unit?.verdict === 'rejected') return denyResumeRejected(id, box.routed.kind)
  const tier = box.routed.tier
  const bar = barred(board).find(x => x.tier === tier && x.kind === box.routed!.kind)
  if (bar) return denyBarred(tier, bar.kind, bar.n)
  const models = req.models ?? ALL_ON
  if (tier === 'opus' && isWriting(box.routed.kind)) return denyOpusWriter(id, box.routed.kind!, models)
  const runsOn = models[tier]
  if (runsOn === null) return denyResumeUnavailable(id, tier, models)
  const ran = modelTier(box.model)
  if (ran !== null && ran !== runsOn) return denyResumeSwitched(id, tier, ran, runsOn)
  if (unit && box.unitId !== null) {
    const hit = budgetHit(board, unitKey(boxTask(board, box), box.unitId), unit, req.now)
    if (hit !== null) return denyBudget(hit, unit)
  }
  return null
}

/**
 * The refusals that need neither the board nor the disk, for when the full gate
 * failed with an error: a fork; a replaced built-in; a tier worker given a model
 * of another tier than the settings give its tier; a tier worker whose tier has
 * no model on. Every one is also refused by `spawnCheck` whatever the board
 * holds. A workflow agent, a resume or an exempt type gets none (the full gate
 * passes those without a unit check).
 */
export function boardFreeCheck(req: SpawnRequest): string | null {
  if (req.fork) return denyFork()
  if (req.workflow || req.resume || EXEMPT_TYPES.includes(req.subagentType)) return null
  if (REFUSED_BUILTINS.includes(req.subagentType)) return req.nested ? denyBuiltinNested(req.subagentType) : denyBuiltin(req.subagentType)
  if (req.workerTier === null || req.workerTier === undefined) return null
  const models = req.models ?? ALL_ON
  const runsOn = models[req.workerTier]
  if (runsOn === null) return denyUnavailableWorker(req.workerTier, models)
  if (given(req.model) && modelTier(req.model) !== runsOn) return denyModelOverride(req.workerTier, runsOn, req.model)
  return null
}

/**
 * The reason an Agent call is refused under the Model Routing Policy, or null
 * when it may start. The rules in order, the first match wins: a fork (from
 * any loop) is refused; a workflow agent passes; a resume is re-checked by
 * `resumeCheck`; exempt types pass; refused built-ins (their own text when
 * nested); no covering unit (its own text when nested) (in the active task)
 * with a tier, a kind and an audit line (with no name, the refusal names a
 * unit of a parked task the description matches); a tier no worker model is
 * on for (`req.models`, absent meaning all on); the call's tier (worker type)
 * against the unit's, and its model against the model the settings give that
 * tier; a rejected unit; a barred (tier, kind); a third run at one tier (runs
 * of the same unit id in the active task only, counted by `runTier`); a kind
 * the tier no longer takes; a missing spec file; a context item that did not
 * resolve.
 */
export function spawnCheck(board: Board, req: SpawnRequest): string | null {
  if (req.fork) return denyFork()
  if (req.workflow) return null
  if (req.resume) return resumeCheck(board, req)
  if (EXEMPT_TYPES.includes(req.subagentType)) return null
  if (REFUSED_BUILTINS.includes(req.subagentType)) return req.nested ? denyBuiltinNested(req.subagentType) : denyBuiltin(req.subagentType)
  const u = coveringUnit(board, req)
  const tier = unitTier(u)
  // A10: a nested spawn a declared tier unit covers keeps its 0.17.3 path; N1-N8 are for the uncovered ones.
  const covered = u !== null && tier !== null && u.kind !== null && u.kind !== undefined && !!u.audit
  if (req.nested && !covered) return nestedCheck(board, req)
  if (u === null || tier === null || u.kind === null || u.kind === undefined || !u.audit) {
    if (given(req.name)) return denyUndeclared(req.name)
    return denyUndeclared(null, u === null ? parkedMatch(board, req.description) : null)
  }
  const models = req.models ?? ALL_ON
  const runsOn = models[tier]
  if (runsOn === null) return denyUnavailable(u.id, tier, models)
  if (req.workerTier !== null && req.workerTier !== undefined) {
    if (req.workerTier !== tier) return denyWrongWorker(u.id, tier, req.workerTier)
    if (given(req.model) && modelTier(req.model) !== runsOn) return denyModelOverride(req.workerTier, runsOn, req.model)
  } else if (modelTier(req.model) !== runsOn) {
    return denyNoModel(u.id, tier, runsOn)
  }
  if (u.verdict === 'rejected') return denyRejected(u.id, u.kind)
  const bar = barred(board).find(x => x.tier === tier && x.kind === u.kind)
  if (bar) return denyBarred(tier, bar.kind, bar.n)
  const runs = Object.values(board.agents).filter(
    b => b.id !== MAIN_ID && carries(board, b, board.taskId, u.id) && runTier(board, b) === tier,
  )
  if (runs.length >= 2) return denyRetry(u.id, tier, u.kind)
  if (!KINDS_BY_TIER[tier].includes(u.kind)) return denyKind(u.id, tier, u.kind)
  if (tier === 'opus' && WRITE_KINDS.includes(u.kind)) return denyOpusWriter(u.id, u.kind, models)
  if (req.specMissing) return denySpec(u.id, u.spec ?? '')
  if (given(req.contextMissing)) return denyContext(u.id, req.contextMissing)
  return req.nested ? null : discipline(board, req, u, tier)
}

// ---- 0.18.0 execution discipline: findings, budgets, resources, nesting (pure) ----

/** The key of a unit in `unitRuns` and `nestedUnder`: `${taskId ?? ''}:${unitId}`. */
export function unitKey(taskId: string | null | undefined, unitId: string): string {
  return `${taskId ?? ''}:${unitId}`
}

/** The unit a key names (its task may be active, parked or closed), or null. */
function unitByKey(board: Board, key: string): Unit | null {
  const i = key.indexOf(':')
  if (i < 0) return null
  const task = key.slice(0, i)
  return unitsOfTask(board, task === '' ? null : task).find(u => u.id === key.slice(i + 1)) ?? null
}

/** The unit whose delegation a box runs under: the one it carries, or the one it is nested under; null when neither is declared. */
export function rootOf(board: Board, box: AgentBox): { key: string; unit: Unit } | null {
  if (box.unitId !== null) {
    const own = unitOf(board, box)
    if (own) return { key: unitKey(boxTask(board, box), box.unitId), unit: own }
  }
  if (given(box.nestedUnder)) {
    const unit = unitByKey(board, box.nestedUnder)
    if (unit) return { key: box.nestedUnder, unit }
  }
  return null
}

/** Whether a box belongs to the unit key: it carries the unit, or is nested under it. */
function inSubtree(board: Board, box: AgentBox, key: string): boolean {
  if (box.nestedUnder === key) return true
  return box.unitId !== null && unitKey(boxTask(board, box), box.unitId) === key
}

/** Input + cache writes + output over the unit's boxes and the boxes nested under it (cache reads left out). */
function subtreeTokens(board: Board, key: string): number {
  let n = 0
  for (const b of Object.values(board.agents)) {
    if (b.tokens && inSubtree(board, b, key)) n += b.tokens.input + b.tokens.cacheWrite + b.tokens.output
  }
  return n
}

function findingsOfTask(board: Board, taskId: string | null): Finding[] {
  if (taskId === board.taskId) return board.findings ?? []
  return slotOf(board, taskId ?? '')?.findings ?? []
}

/** The open blocking finding of task `taskId` (the active task by default) that holds `unit`: it names the unit, or a unit it depends on. */
export function blockingFindingFor(board: Board, unit: Unit, taskId: string | null = board.taskId): Finding | null {
  const blocking = findingsOfTask(board, taskId).filter(f => f.class === 'blocking' && f.state === 'open')
  if (blocking.length === 0) return null
  const units = unitsOfTask(board, taskId)
  const reach = new Set<string>()
  const walk = (u: Unit) => {
    if (reach.has(u.id)) return
    reach.add(u.id)
    for (const d of u.dependsOn) {
      const du = units.find(x => x.id === d)
      if (du) walk(du)
      else reach.add(d)
    }
  }
  walk(unit)
  return blocking.find(f => f.blocks.some(id => reach.has(id))) ?? null
}

type BudgetHit = 'attempts' | 'minutes' | 'tokens'

/** The first budget of the unit that is spent (attempts, minutes, tokens), or null. `now` absent skips minutes; `attempts: false` skips attempts. */
function budgetHit(board: Board, key: string, unit: Unit, now: number | undefined, attempts = true): BudgetHit | null {
  const bud = unit.budget
  if (!bud) return null
  const run = board.unitRuns?.[key]
  if (attempts && bud.attempts !== undefined && run && run.attempts >= bud.attempts) return 'attempts'
  if (bud.minutes !== undefined && run && now !== undefined && now - run.firstAt >= bud.minutes * 60000) return 'minutes'
  if (bud.tokens !== undefined && subtreeTokens(board, key) >= bud.tokens) return 'tokens'
  return null
}

function denyBudget(hit: BudgetHit, unit: Unit): string {
  const tail = 'Record its result as it stands (its finding unresolved, if it has one) and continue independent work.'
  if (hit === 'attempts') return `Spawn refused: unit "${unit.id}" has used its ${unit.budget!.attempts} attempt(s). ${tail}`
  if (hit === 'minutes') return `Spawn refused: unit "${unit.id}" is past its ${unit.budget!.minutes}-minute budget. ${tail}`
  return `Spawn refused: unit "${unit.id}" has used its ${unit.budget!.tokens}-token budget. ${tail}`
}

/** Whether the unit named by `key` is over its minutes or its tokens at `now`, with the limit it passed. */
export function unitBudgetState(board: Board, key: string, now: number): { over: 'minutes' | 'tokens' | null; unitId: string; limit: number } {
  const unitId = key.slice(key.indexOf(':') + 1)
  const unit = unitByKey(board, key)
  const hit = unit ? budgetHit(board, key, unit, now, false) : null
  if (!unit || hit === null) return { over: null, unitId, limit: 0 }
  return { over: hit as 'minutes' | 'tokens', unitId, limit: unit.budget![hit as 'minutes' | 'tokens']! }
}

/** The first live agent of an open task that runs a unit (or is nested under one) sharing a resource name with `unit`. */
function resourceHolder(board: Board, unit: Unit): { other: string; resource: string } | null {
  const wanted = unit.resource ?? []
  if (wanted.length === 0) return null
  for (const id of orderedIds(board)) {
    const b = board.agents[id]
    if (!b || b.id === MAIN_ID || !isLive(b)) continue
    const t = boxTask(board, b)
    if (t !== board.taskId && !parkedOf(board).some(s => s.taskId === t)) continue
    const root = rootOf(board, b)
    const shared = root?.unit.resource?.find(r => wanted.includes(r))
    if (root && shared !== undefined) return { other: root.unit.id, resource: wanted.find(r => r === shared)! }
  }
  return null
}

/** The units of task `taskId` (the active one by default) a tier worker may start now: a tier, no verdict, ready, never carried by any agent, and held by no blocking finding or resource. */
export function readyUnits(board: Board, taskId: string | null = board.taskId): string[] {
  const out: string[] = []
  for (const u of unitsOfTask(board, taskId)) {
    if (unitTier(u) === null || (u.verdict !== null && u.verdict !== undefined)) continue
    if (unitState(board, u, taskId) !== 'ready') continue
    if (Object.values(board.agents).some(b => carries(board, b, taskId, u.id))) continue
    if (blockingFindingFor(board, u, taskId) !== null || resourceHolder(board, u) !== null) continue
    out.push(u.id)
  }
  return out
}

function listOf(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** G-DUP, G-SEC, G-LEN: the brief rules of a Flowestra worker or lead spawn (main loop and nested). */
function briefRules(board: Board, req: SpawnRequest): string | null {
  if (req.workerTier === null || req.workerTier === undefined) return null
  if (given(req.briefHash)) {
    const dup = orderedIds(board).map(id => board.agents[id]).find(b => b && isLive(b) && b.briefHash === req.briefHash)
    if (dup) {
      const other = rootOf(board, dup)?.unit.id ?? dup.unitId ?? dup.label
      return `Spawn refused: this brief is identical to the one agent ${dup.id} (unit "${other}") is running now. Wait for its result or message it; a different task needs a different brief.`
    }
  }
  if (req.briefMissing && req.briefMissing.length > 0) {
    return `Spawn refused (policy §5): the brief has no ${listOf(req.briefMissing)} section. Every brief states TASK, SCOPE, ACCEPTANCE (or TARGETS or DELIVERABLE), CHECK and STOP WHEN, each on a line of its own; workers see only the brief.`
  }
  if (typeof req.briefChars === 'number' && req.briefChars > BRIEF_CHARS_MAX) {
    return `Spawn refused: the brief is ${req.briefChars} characters with its context inlined; at most 60,000. Name sections (path#heading) or journal entries instead of whole files.`
  }
  return null
}

const BRIEF_CHARS_MAX = 60000

/** The new main-loop rules, after every older one: N0, G-FND, G-INV1-4, G-BUD1-3, G-RES, G-CHK, then the brief rules. */
function discipline(board: Board, req: SpawnRequest, u: Unit, tier: Tier): string | null {
  const task = board.taskId ?? ''
  if (req.lead && !u.delegate) {
    return `Spawn refused: flowestra:${tier}-lead is only for a unit whose delegate field allows nested workers. Spawn flowestra:${tier}-worker; Flowestra starts the lead type itself when delegate is set.`
  }
  const held = blockingFindingFor(board, u)
  if (held) {
    return `Spawn refused: unit "${u.id}" is held by blocking finding "${held.id}" (${held.note}). Independent units may start; send the finding with state resolved once it is settled.`
  }
  if (u.investigate) {
    const f = board.findings?.find(x => x.id === u.investigate!.finding)
    if (!f) return `Spawn refused: unit "${u.id}" investigates finding "${u.investigate.finding}", which task "${task}" has not recorded. Record it with AgentBoard findings first.`
    if (f.class === 'deferred') return `Spawn refused: finding "${f.id}" is deferred: it is recorded, not worked on, in this task. Change its class first if it now matters, or carry on.`
    if (f.state !== 'open') return `Spawn refused: finding "${f.id}" is ${f.state}. Send it with state open first if it must be investigated again.`
    // A5: units that settled it before (settledBy) plus other investigators rejected or failed
    const failed = new Set((f.settledBy ?? []).filter(id => id !== u.id))
    for (const x of board.units) {
      if (x.id === u.id || x.investigate?.finding !== f.id) continue
      if (x.verdict === 'rejected' || x.declared === 'failed' || unitState(board, x) === 'failed') failed.add(x.id)
    }
    if (failed.size >= 2 * (1 + (f.grants ?? 0))) {
      return `Spawn refused: finding "${f.id}" has had ${failed.size} unsuccessful investigations (units ${[...failed].sort().join(', ')}). It stays unresolved: continue independent work, or ask the user.`
    }
  }
  const hit = budgetHit(board, unitKey(board.taskId, u.id), u, req.now)
  if (hit !== null) return denyBudget(hit, u)
  const res = resourceHolder(board, u)
  if (res) {
    return `Spawn refused: unit "${u.id}" needs resource "${res.resource}", which unit "${res.other}" holds while it runs. Start independent units now and spawn this one when "${res.other}" finishes.`
  }
  if (u.check === 'integration' || u.check === 'full') {
    const writing = board.units.filter(x => x.id !== u.id && unitTier(x) !== null && isWriting(x.kind) && unitState(board, x) === 'running')
    if (writing.length > 0) {
      return `Spawn refused: unit "${u.id}" is a ${u.check} check and unit(s) ${writing.map(x => x.id).join(', ')} are still writing. Nothing is tested against partial work: start independent units now and spawn the check when they finish.`
    }
  }
  return deliveryRules(board, req, u) ?? briefRules(board, req)
}

const TIER_RANK: Record<Tier, number> = { opus: 3, sonnet: 2, haiku: 1 }

/** The nested path (N1-N8): an agent starts another only under a unit whose delegate field allows it. */
function nestedCheck(board: Board, req: SpawnRequest): string | null {
  const parent = given(req.parentAgentId) ? board.agents[req.parentAgentId] : undefined
  const root = parent ? rootOf(board, parent) : null
  const rootTier = unitTier(root?.unit)
  if (!parent || !root || !root.unit.delegate || rootTier === null) {
    const who = root ? `unit "${root.unit.id}"` : 'this agent (it carries no unit)'
    return `Spawn refused: nested delegation is off for ${who}: an agent may start other agents only when its unit's delegate field allows it. Do the work yourself, and say in your answer what further work needs a worker.`
  }
  const rootId = root.unit.id
  const delegate = root.unit.delegate
  const wrongWorker = `Spawn refused: a nested worker must be a Flowestra tier worker (flowestra:haiku-worker, flowestra:sonnet-worker or flowestra:opus-worker) at or below unit "${rootId}"'s tier (${rootTier}).`
  const child = req.workerTier
  if (child === null || child === undefined) return wrongWorker
  if (TIER_RANK[child] > TIER_RANK[rootTier] || (isWriting(root.unit.kind) && child === 'opus')) return wrongWorker
  const models = req.models ?? ALL_ON
  const runsOn = models[child]
  if (runsOn === null) return denyUnavailableWorker(child, models)
  if (given(req.model) && modelTier(req.model) !== runsOn) return denyModelOverride(child, runsOn, req.model)
  const depth = Math.min(delegate.depth ?? 1, req.nestedDepthMax ?? 1)
  if ((parent.level ?? 1) + 1 > 1 + depth) {
    return `Spawn refused: unit "${rootId}" allows nested workers ${depth} level(s) below its worker, and this agent is at that depth. Do the work yourself.`
  }
  if (Object.values(board.agents).filter(b => b.nestedUnder === root.key).length >= delegate.workers) {
    return `Spawn refused: unit "${rootId}" may start at most ${delegate.workers} nested worker(s) and has started them. Do the rest yourself.`
  }
  const rootTask = deliveryOf(board, root.key.slice(0, root.key.indexOf(':')) || null)
  if (rootTask && rootTask.used.nested >= limitOf(rootTask.mode, req.budgetScale ?? 'default', 'nested', rootTask.grants)) {
    const t = root.key.slice(0, root.key.indexOf(':'))
    return `Spawn refused: task "${t}" has started its ${rootTask.used.nested} nested worker(s) (${rootTask.mode} budget). Do the rest yourself, or escalate; to go on, send delivery renew nested.`
  }
  const hit = budgetHit(board, root.key, root.unit, req.now, false)
  if (hit !== null) return denyBudget(hit, root.unit)
  return briefRules(board, req)
}

// ---- 0.19.0 delivery velocity: the task's delivery record, derivation, gate and update rules (pure) ----

const CAUSE_NOT_REPAIRED: readonly string[] = ['pre-existing', 'environmental', 'infra', 'out-of-scope']
const PAST_EXECUTING: readonly Phase[] = ['executing', 'testing', 'review', 'done']

/** The delivery record of task `taskId` (active, parked or closed), or undefined. */
function deliveryOf(board: Board, taskId: string | null): Delivery | undefined {
  if (taskId === board.taskId) return board.delivery
  if (taskId === null) return undefined
  return [...parkedOf(board), ...closedOf(board)].find(s => s.taskId === taskId)?.delivery
}

/** `board` with `fn` applied to the delivery of the active or a parked task; unchanged when the task has none. */
function mapDelivery(board: Board, taskId: string | null, fn: (d: Delivery) => Delivery): Board {
  if (taskId === board.taskId) return board.delivery ? { ...board, delivery: fn(board.delivery) } : board
  const parked = parkedOf(board)
  const i = parked.findIndex(s => s.taskId === taskId)
  const d = i >= 0 ? parked[i]!.delivery : undefined
  if (i < 0 || !d) return board
  return { ...board, parked: parked.map((s, k) => (k === i ? { ...s, delivery: fn(d) } : s)) }
}

/** Records that the no-tier unit's own run was verified at the task's current `delivery.writes`; unchanged when the task has no delivery. */
export function markVerified(board: Board, taskId: string, unitId: string): Board {
  return mapDelivery(board, taskId, d => {
    const x = d as Delivery & { verified?: Record<string, number> }
    return { ...x, verified: { ...x.verified, [unitId]: d.writes } } as Delivery
  })
}

export function newDelivery(mode: DeliveryMode, now: number): Delivery {
  return {
    mode,
    modeAt: now,
    state: 'none',
    stateAt: now,
    used: { investigations: 0, reviews: 0, remediation: 0, expensive: 0, blocking: 0, nested: 0 },
    grants: {},
    exhausted: {},
    writes: 0,
  }
}

/**
 * Attaches `delivery` the first time the phase becomes executing (same transition as `withObjective`) when
 * the task has a tier unit with a writing kind and a default mode was given, or whenever `forced`.
 * A task loaded at or past executing without one keeps none.
 */
function withDelivery(before: Board, after: Board, defaultMode: DeliveryMode | undefined, now: number, forced = false): Board {
  if (after.delivery !== undefined) return after
  const becameExecuting = before.phase !== 'executing' && after.phase === 'executing'
  const writer = after.units.some(u => unitTier(u) !== null && isWriting(u.kind))
  if (!forced && !(defaultMode !== undefined && becameExecuting && writer)) return after
  return { ...after, delivery: newDelivery(defaultMode ?? 'experimental', now) }
}

/** The AgentBoard `delivery` patch on the active task: mode, run, limits, shortfall, renew. */
function patchDelivery(board: Board, p: NonNullable<BoardUpdate['delivery']>, now: number): Board {
  return mapDelivery(board, board.taskId, d => {
    const out: Delivery = { ...d, grants: { ...d.grants }, exhausted: { ...d.exhausted } }
    if (p.mode !== undefined && p.mode !== d.mode) {
      out.mode = p.mode
      out.modeAt = now
    }
    if (p.run !== undefined) out.run = p.run
    if (p.limits !== undefined) out.limits = p.limits
    if (p.shortfall !== undefined) out.shortfall = { reason: p.shortfall, at: now }
    if (p.renew !== undefined) {
      out.grants[p.renew] = (out.grants[p.renew] ?? 0) + 1
      delete out.exhausted[p.renew]
    }
    return out
  })
}

/** A declared unit that became done in this update records the task's write count (0.19.0 freshness). */
function stampDeclared(before: Board, after: Board, now: number): Board {
  const d = after.delivery
  if (!d || after.taskId === null) return after
  let out = after
  for (const u of after.units) {
    if (u.declared !== 'done') continue
    if (before.units.some(k => k.id === u.id && k.declared === 'done')) continue
    out = stampUnit(out, after.taskId, u.id, d.writes, now)
  }
  return out
}

export type DeliveryBump = Partial<Record<BudgetName | 'writes', number>>

function bumped(d: Delivery, bump: DeliveryBump, now: number, scale: BudgetScale): Delivery {
  const out: Delivery = { ...d, used: { ...d.used }, exhausted: { ...d.exhausted } }
  if (bump.writes) out.writes = d.writes + bump.writes
  for (const name of Object.keys(bump) as Array<BudgetName | 'writes'>) {
    if (name === 'writes' || !bump[name]) continue
    out.used[name] = d.used[name] + bump[name]!
    if (out.used[name] >= limitOf(d.mode, scale, name, d.grants) && out.exhausted[name] === undefined) out.exhausted[name] = now
  }
  return out
}

/**
 * Guard-side counters for task `taskId` (null: the active task): source writes into `delivery.writes`, and
 * budget uses (expensive runs, blocking passes, ...) into `delivery.used`; a budget that reaches its limit
 * gets `exhausted[name] = now`. A task without `delivery`: the board unchanged.
 */
export function bumpDelivery(board: Board, taskId: string | null, bump: DeliveryBump, now: number, scale: BudgetScale = 'default'): Board {
  return mapDelivery(board, taskId ?? board.taskId, d => bumped(d, bump, now, scale))
}

const isExempt = (u: Unit): boolean => u.proves?.includes('critical') === true

/** First spawn of a unit of a delivery task (its unitRuns entry was just created): the counters of spec 3.5. */
function countFirstSpawn(board: Board, u: Unit, now: number, scale: BudgetScale = 'default'): Board {
  if (!board.delivery) return board
  const bump: DeliveryBump = {}
  if (u.investigate) bump.investigations = 1
  if (u.kind === 'review' && !isExempt(u)) bump.reviews = 1
  let out = board
  if (u.remedies !== undefined) {
    bump.remediation = 1
    out = { ...out, findings: (out.findings ?? []).map(f => (f.id === u.remedies ? { ...f, remedied: (f.remedied ?? 0) + 1 } : f)) }
  }
  if ((u.check === 'integration' || u.check === 'full') && !isExempt(u)) bump.expensive = 1
  if (u.onPath && board.units.some(x => x.dependsOn.includes(u.id))) bump.blocking = 1
  return Object.keys(bump).length === 0 ? out : bumpDelivery(out, board.taskId, bump, now, scale)
}

// ---- derivation (spec 3.5) ----

export type DeliveryReport = { state: DeliveryState; required: DeliveryState; missing: string[]; selfDeclared: boolean }

type ProofUnit = { unit: Unit; tierless: boolean; fresh: boolean }

/** The units of the task with `check` that prove `p`, finished successfully, with whether each is fresh. */
function proofUnits(board: Board, taskId: string | null, units: readonly Unit[], d: Delivery, p: Proof): ProofUnit[] {
  const out: ProofUnit[] = []
  for (const u of units) {
    if (!u.check || !u.proves?.includes(p)) continue
    // a no-tier proof is self-declared unless the orchestrator's own run of it was verified at the current writes
    const tierless = unitTier(u) === null && (d as Delivery & { verified?: Record<string, number> }).verified?.[u.id] !== d.writes
    if (!finishedOk(board, taskId, u)) continue
    const end = d.ends?.[u.id] ?? board.unitRuns?.[unitKey(taskId, u.id)]?.writesEnd
    out.push({ unit: u, tierless, fresh: end === d.writes })
  }
  return out
}

/** Tier unit: done and accepted; no tier: declared done. */
function finishedOk(board: Board, taskId: string | null, u: Unit): boolean {
  return unitTier(u) !== null ? unitState(board, u, taskId) === 'done' && u.verdict === 'accepted' : u.declared === 'done'
}

/** Derives the task's completion state from its units, findings, `run` and `limits` (spec 3.5, with B1 and B7). */
export function deliveryReport(board: Board, taskId: string | null = board.taskId): DeliveryReport {
  const slot = taskId === null ? null : slotOf(board, taskId)
  const d = slot?.delivery
  if (!slot || !d) return { state: 'none', required: 'safe-to-run', missing: [], selfDeclared: false }
  const required = requiredState(d.mode)
  const units = slot.units
  const findings = slot.findings ?? []
  const listIds = (xs: readonly { id: string }[]) => xs.map(x => x.id).join(', ')
  let state: DeliveryState = 'none'
  let selfDeclared = false
  const fail = (missing: string[]): DeliveryReport => ({ state, required, missing, selfDeclared })
  // 1. implemented (B1, B8): writing tier units and units without check, investigate or review kind; superseded (rejected, failed) ones left out
  const capsBlocking = (f: Finding): boolean =>
    f.class === 'blocking' && (f.state === 'open' || f.state === 'unresolved') && !(f.decision === 'isolate' && f.cause !== undefined && CAUSE_NOT_REPAIRED.includes(f.cause))
  const mustFinish = units.filter(
    u => u.verdict !== 'rejected' && u.declared !== 'failed' && ((unitTier(u) !== null && isWriting(u.kind)) || (!u.check && !u.investigate && u.kind !== 'review')),
  )
  const unfinished = mustFinish.filter(u => !finishedOk(board, taskId, u))
  const openBlocking = findings.filter(capsBlocking)
  if (mustFinish.length === 0 || unfinished.length > 0 || openBlocking.length > 0) {
    const missing: string[] = []
    if (mustFinish.length === 0) missing.push('implementation units none declared')
    else if (unfinished.length > 0) missing.push(`implementation units ${listIds(unfinished)}`)
    if (openBlocking.length > 0) missing.push(`resolving blocking finding ${listIds(openBlocking)}`)
    return fail(missing)
  }
  state = 'implemented'
  // a proof of `p` that is fresh; `else` the missing phrase
  const proof = (p: Proof, what: string, ok: (u: Unit) => boolean = () => true): string | null => {
    const found = proofUnits(board, taskId, units, d, p).filter(x => ok(x.unit))
    const fresh = found.filter(x => x.fresh).sort((a, b) => Number(a.tierless) - Number(b.tierless))[0]
    if (fresh) {
      if (fresh.tierless) pending = true
      return null
    }
    return found.length > 0 ? `a fresh ${p} check (sources changed since ${found[0]!.unit.id})` : what
  }
  let pending = false
  // 2. buildable
  let miss = proof('build', 'an accepted build check')
  if (miss) return fail([miss])
  state = 'buildable'
  selfDeclared = pending
  // 3. safe-to-run
  const missing3: string[] = []
  pending = false
  miss = proof('critical', 'an accepted critical check')
  if (miss) missing3.push(miss)
  const capping = findings.filter(capsBlocking)
  if (capping.length > 0) missing3.push(`resolving blocking finding ${listIds(capping)}`)
  if (!given(d.run)) missing3.push('run instructions')
  const named = [...findings.filter(f => f.class === 'correction' && f.state === 'open'), ...findings.filter(f => f.decision === 'isolate' && f.state !== 'resolved')]
  const namedIds = [...new Set(named.map(f => f.id))]
  const limits = d.limits ?? ''
  if (!given(limits) || namedIds.some(id => !limits.includes(id))) missing3.push(namedIds.length > 0 ? `limits naming ${namedIds.join(', ')}` : 'limits')
  if (missing3.length > 0) return fail(missing3)
  state = 'safe-to-run'
  selfDeclared = selfDeclared || pending
  // 4. validated
  const missing4: string[] = []
  pending = false
  miss = proof('regression', 'an accepted regression check (integration or full)', u => u.check === 'integration' || u.check === 'full')
  if (miss) missing4.push(miss.startsWith('a fresh') ? miss : 'an accepted regression check (integration or full)')
  const corrections = findings.filter(f => f.class === 'correction' && f.state === 'open')
  if (corrections.length > 0) missing4.push(`fixing correction ${listIds(corrections)}`)
  if (missing4.length > 0) return fail(missing4)
  state = 'validated'
  selfDeclared = selfDeclared || pending
  // 5. production-ready
  const missing5: string[] = []
  pending = false
  if (d.mode !== 'production') missing5.push('mode production')
  miss = proof('release', 'an accepted release check (full)', u => u.check === 'full')
  if (miss) missing5.push(miss.startsWith('a fresh') ? miss : 'an accepted release check (full)')
  if (!units.some(u => unitTier(u) !== null && u.kind === 'review' && finishedOk(board, taskId, u))) missing5.push('an accepted review')
  const loose = findings.filter(f => (f.class === 'relevant' || f.class === 'unverified') && f.state === 'open')
  if (loose.length > 0) missing5.push(`closing finding ${listIds(loose)}`)
  if (missing5.length > 0) return fail(missing5)
  return { state: 'production-ready', required, missing: [], selfDeclared: selfDeclared || pending }
}

/** Findings of the task (active or parked) that have a live remedy agent. */
function remedyLive(board: Board, taskId: string, units: readonly Unit[], findingId: string): boolean {
  return units.some(u => u.remedies === findingId && Object.values(board.agents).some(b => isLive(b) && inSubtree(board, b, unitKey(taskId, u.id))))
}

/**
 * For the active and parked tasks with `delivery`: writes `state`, `stateAt` and `selfDeclared` from the derivation, and marks
 * `unresolved` (with `closedAt`) an open, undecided finding that has been remedied and whose remediation budget is spent
 * while no remedy unit of it is live.
 */
export function settleDelivery(
  board: Board,
  now: number,
  scale: BudgetScale = 'default',
): { board: Board; changes: Array<{ taskId: string; from: DeliveryState; to: DeliveryState }>; remediation: Array<{ taskId: string; findingId: string }> } {
  const changes: Array<{ taskId: string; from: DeliveryState; to: DeliveryState }> = []
  const remediation: Array<{ taskId: string; findingId: string }> = []
  const settleTask = (b: Board, taskId: string): Board => {
    const slot = slotOf(b, taskId)
    const d = slot?.delivery
    if (!slot || !d) return b
    let findings = slot.findings
    for (const f of slot.findings ?? []) {
      if (f.state !== 'open' || f.decision !== undefined || (f.remedied ?? 0) < 1) continue
      const spent = (f.remedied ?? 0) >= findingRemedyLimit(d.mode, scale, f.grants) || d.used.remediation >= limitOf(d.mode, scale, 'remediation', d.grants)
      if (!spent || remedyLive(b, taskId, slot.units, f.id)) continue
      findings = (findings ?? []).map(x => (x.id === f.id ? { ...x, state: 'unresolved' as const, closedAt: now } : x))
      remediation.push({ taskId, findingId: f.id })
    }
    const withFindings: Board = findings === slot.findings ? b : taskId === b.taskId ? { ...b, findings } : { ...b, parked: parkedOf(b).map(s => (s.taskId === taskId ? { ...s, findings } : s)) }
    const r = deliveryReport(withFindings, taskId)
    const was = d.state
    if (r.state !== was) changes.push({ taskId, from: was, to: r.state })
    return mapDelivery(withFindings, taskId, x => ({ ...x, state: r.state, stateAt: r.state !== x.state ? now : x.stateAt, selfDeclared: r.selfDeclared }))
  }
  let next = board
  if (board.taskId !== null) next = settleTask(next, board.taskId)
  for (const s of parkedOf(board)) next = settleTask(next, s.taskId)
  return { board: next, changes, remediation }
}

/** G-DM1 ... G-BLK: the delivery rules of a spawn in the main loop; null when the task has no `delivery`. */
function deliveryRules(board: Board, req: SpawnRequest, u: Unit): string | null {
  const d = board.delivery
  if (!d) return null
  const t = board.taskId ?? ''
  const scale = req.budgetScale ?? 'default'
  const lim = (name: BudgetName) => limitOf(d.mode, scale, name, d.grants)
  const exempt = isExempt(u)
  if (u.check === 'full' && d.mode !== 'production') {
    const r = deliveryReport(board, board.taskId)
    if (r.state === 'none') {
      return `Spawn refused: unit "${u.id}" is a full check and task "${t}" is not implemented yet (${r.missing.join(', ')}). In ${d.mode} mode the whole approved spec is built first: start the remaining implementation units, then the full check.`
    }
  }
  if (u.check && u.proves && u.proves.length > 0 && !u.justify) {
    const holders = u.proves.map(p => proofUnits(board, board.taskId, board.units.filter(x => x.id !== u.id), d, p).filter(x => x.fresh))
    if (holders.every(h => h.length > 0)) {
      const idList = [...new Set(holders.flat().map(h => h.unit.id))]
      return `Spawn refused: unit "${u.id}" would prove ${u.proves.join(', ')}, which accepted unit(s) ${idList.join(', ')} already prove with no source change since. Their result stands; give the unit justify naming a recorded finding if one needs it checked again.`
    }
  }
  if (u.kind === 'review' && !exempt && d.used.reviews >= lim('reviews')) {
    if (!u.justify) {
      return `Spawn refused: task "${t}" has had its ${d.used.reviews} review(s) (${d.mode} budget). Review later changes against the findings they affect: give this unit justify naming an open finding, and check targeted.`
    }
    const f = given(u.justify.finding) ? (board.findings ?? []).find(x => x.id === u.justify!.finding) : undefined
    if (!f || f.state !== 'open' || u.check !== 'targeted') {
      return `Spawn refused: a review past the budget re-checks only what a finding affects: justify must name an open finding of task "${t}" and the unit's check must be targeted.`
    }
  }
  if (u.investigate && d.used.investigations >= lim('investigations')) {
    return `Spawn refused: task "${t}" has used its ${d.used.investigations} investigation(s) (${d.mode} budget). Decide: deliver with the finding unresolved, defer it, isolate what it affects, or escalate to the user; to go on, send delivery renew investigations.`
  }
  if (u.remedies !== undefined) {
    const f = (board.findings ?? []).find(x => x.id === u.remedies)
    if (f) {
      if (f.cause !== undefined && CAUSE_NOT_REPAIRED.includes(f.cause) && f.class !== 'blocking') {
        return `Spawn refused: finding "${f.id}" is ${f.cause} and blocks no acceptance criterion: it is not repaired in this task. Use a workaround and name it in delivery limits, or record decision isolate or defer.`
      }
      if (f.decision !== undefined) {
        const tail = f.decision === 'escalate' ? ' until the user has answered and it is sent with state open' : ''
        return `Spawn refused: finding "${f.id}" is decided (${f.decision}): it is not remedied further in this task${tail}.`
      }
      const tail = 'Record its decision: isolate what it affects, defer it, or escalate to the user; more attempts are not started without the user.'
      if ((f.remedied ?? 0) >= findingRemedyLimit(d.mode, scale, f.grants)) {
        return `Spawn refused: finding "${f.id}" has had ${f.remedied ?? 0} remediation attempt(s) (${d.mode} budget). ${tail}`
      }
      if (d.used.remediation >= lim('remediation')) {
        return `Spawn refused: task "${t}" has used its ${d.used.remediation} remediation attempt(s) (${d.mode} budget). ${tail}`
      }
    }
  }
  if ((u.check === 'integration' || u.check === 'full') && !exempt && d.used.expensive >= lim('expensive')) {
    return `Spawn refused: task "${t}" has used its ${d.used.expensive} expensive run(s) (${d.mode} budget). Decide: deliver with what is validated, defer the check, isolate, or escalate; to go on, send delivery renew expensive.`
  }
  if (u.onPath && board.units.some(x => x.dependsOn.includes(u.id)) && !exempt && d.used.blocking >= lim('blocking')) {
    return `Spawn refused: task "${t}" has used its ${d.used.blocking} blocking operation(s) (${d.mode} budget). Let the units that wait on "${u.id}" go ahead without it (drop it from their dependsOn), or escalate; to go on, send delivery renew blocking.`
  }
  return null
}

// ---- update-time rules (U1-U8) and finding settlement (pure) ----

/**
 * 0.20.0 (B2): the parts of an update that are skipped rather than refused, taken off before the
 * update-time rules and before it is applied: a `mark` of an id that is not a unit of the task, and a
 * `delivery.renew` of a budget that is not spent (no budget changes). `adjusted` holds one answer line each.
 */
export function skipUnappliable(board: Board, update: BoardUpdate): { update: BoardUpdate; adjusted: string[] } {
  const adjusted: string[] = []
  if (update.mark === undefined && update.delivery?.renew === undefined) return { update, adjusted }
  const taskId = given(update.taskId) ? update.taskId : (board.taskId ?? nextTaskId(board))
  const slot = slotOf(board, taskId)
  const units = update.units ?? slot?.units ?? []
  let out: BoardUpdate = update
  if (update.mark !== undefined) {
    const kept: Record<string, MarkValue> = {}
    for (const [id, v] of Object.entries(update.mark)) {
      if (units.some(u => u.id === id)) kept[id] = v
      else adjusted.push(`adjusted: mark of "${id}" skipped: it is not a unit of task "${taskId}"`)
    }
    if (Object.keys(kept).length !== Object.keys(update.mark).length) {
      const { mark: _mark, ...rest } = out
      out = Object.keys(kept).length > 0 ? { ...rest, mark: kept } : rest
    }
  }
  const renew = update.delivery?.renew
  if (renew !== undefined && slot?.delivery?.exhausted[renew] === undefined) {
    adjusted.push(`adjusted: delivery renew ${renew} ignored: that budget is not spent`)
    const { renew: _renew, ...restDelivery } = update.delivery!
    const { delivery: _delivery, ...rest } = out
    out = Object.keys(restDelivery).length > 0 ? { ...rest, delivery: restDelivery } : rest
  }
  return { update: out, adjusted }
}

/**
 * The refusal for an AgentBoard update that would leave the board inconsistent,
 * or null. Evaluated against the task the update addresses (its `taskId`, else
 * the active task; a task not on the board yet has only the update's own units).
 * First match wins, U1 to U8.
 */
export function updateRefusal(board: Board, update: BoardUpdate): string | null {
  const mark = update.mark
  const patches = update.findings
  if (mark === undefined && patches === undefined && update.units === undefined && update.delivery === undefined && update.phase === undefined && update.close !== true) return null
  const taskId = given(update.taskId) ? update.taskId : (board.taskId ?? nextTaskId(board))
  const slot = slotOf(board, taskId)
  const unitsBefore = slot?.units ?? []
  const unitsAfter = update.units ?? unitsBefore
  const findingsBefore = slot?.findings ?? []
  const findingsAfter = patches !== undefined ? upsertFindings(findingsBefore, patches, 0) : findingsBefore
  const find = (id: string) => unitsAfter.find(u => u.id === id)
  const entries = mark ? Object.entries(mark) : []
  for (const [id] of entries) {
    if (!find(id)) return `field "mark": unit "${id}" is not a unit of task "${taskId}"`
  }
  for (const [id, v] of entries) {
    const hasTier = unitTier(find(id)) !== null
    if ((v === 'accepted' || v === 'rejected') && !hasTier) return `field "mark": unit "${id}" has no tier; mark it pending, done or failed`
    if ((v === 'pending' || v === 'done' || v === 'failed') && hasTier) return `field "mark": unit "${id}" has a tier; mark it accepted or rejected`
  }
  for (const p of patches ?? []) {
    if (!findingsBefore.some(f => f.id === p.id) && (p.class === undefined || p.note === undefined)) return `finding "${p.id}": a new finding needs class and note`
  }
  for (const p of patches ?? []) {
    for (const b of p.blocks ?? []) {
      if (!find(b)) return `finding "${p.id}": field "blocks" names "${b}", which is not a unit of task "${taskId}"`
    }
  }
  if (findingsAfter.length > FINDINGS_PER_TASK_MAX) {
    return `field "findings": task "${taskId}" would hold ${findingsAfter.length} findings; at most ${FINDINGS_PER_TASK_MAX} are kept per task`
  }
  for (const u of update.units ?? []) {
    if (u.investigate && !findingsAfter.some(f => f.id === u.investigate!.finding)) {
      return `unit "${u.id}": investigate.finding "${u.investigate.finding}" is not a finding of task "${taskId}"; record it in findings first`
    }
  }
  const marked = mark ? markUnits(unitsAfter, mark) : unitsAfter
  for (const u of marked) {
    const was = unitsBefore.find(k => k.id === u.id)?.verdict ?? null
    if (u.verdict === null || u.verdict === undefined || u.verdict === was || !u.check) continue
    // the state before the new verdict: a rejected tier unit reads as failed whatever its worker did
    const state = unitState(board, { ...u, verdict: was }, taskId)
    if (state !== 'done' && state !== 'failed') return `unit "${u.id}" is a check whose result is not in yet (its worker is ${state}); send its verdict once the result is in`
  }
  for (const u of update.units ?? []) {
    const run = board.unitRuns?.[unitKey(taskId, u.id)]
    if (run && run.raises >= 1 && raisedBudgets(unitsBefore.find(k => k.id === u.id), u)) {
      return `unit "${u.id}": its budget was already raised once after it started; record what it found (its finding unresolved, if it has one) or ask the user to extend it`
    }
  }
  return deliveryUpdateRefusal(board, update, taskId, slot, unitsAfter, findingsBefore)
}

/** U9-U17 (with U11b, U11c): the update rules of a task with `delivery`. */
function deliveryUpdateRefusal(
  board: Board,
  update: BoardUpdate,
  taskId: string,
  slot: TaskSlot | null,
  unitsAfter: readonly Unit[],
  findingsBefore: readonly Finding[],
): string | null {
  const d = slot?.delivery
  if (!d && update.delivery === undefined) return null
  // the close is judged on the task as it stands after the other fields (a closed slot loses its agents' task link)
  const after = applyBoardUpdate(board, { ...update, close: undefined }, 0)
  const afterSlot = slotOf(after, taskId)
  const dAfter = afterSlot?.delivery
  if (!dAfter) return null
  const findingsAfter = afterSlot?.findings ?? []
  const userSince = (at: number): boolean => board.userTurnAt !== undefined && board.userTurnAt > at
  // U9: a unit others wait on is expensive and says why it is on the path
  for (const u of unitsAfter) {
    const waiting = unitsAfter.filter(x => x.dependsOn.includes(u.id)).map(x => x.id)
    if (waiting.length === 0 || u.onPath) continue
    const what = u.check === 'integration' || u.check === 'full' ? `a ${u.check} check` : u.kind === 'review' ? 'a review' : (u.resource?.length ?? 0) > 0 ? `holding ${u.resource!.join(', ')}` : null
    if (what !== null) return `unit "${u.id}": units ${waiting.join(', ')} wait on it and it is ${what}: give it onPath ({why, alternative}) or let them go ahead without it`
  }
  // U10: the mode changes after work has started only after a user turn
  const newMode = update.delivery?.mode
  if (d && newMode !== undefined && newMode !== d.mode && slot?.phase != null && PAST_EXECUTING.includes(slot.phase) && !userSince(d.modeAt)) {
    return `field "delivery": task "${taskId}" is in ${d.mode} mode; after work has started it changes only when the user has answered since: tell the user what ${newMode} changes and send it after their answer`
  }
  const phaseAfter = afterSlot?.phase ?? null
  const report = deliveryReport(after, taskId)
  const short = !atLeast(report.state, report.required)
  if (update.phase === 'done') {
    // U11b
    const hard = findingsAfter.find(f => f.class === 'blocking' && (f.state === 'open' || f.state === 'unresolved') && (f.cause === undefined || f.cause === 'introduced'))
    if (hard) return `phase "done": finding "${hard.id}" is a blocking correctness issue (${hard.state}); it is resolved, or the task stays open (close it instead if it is abandoned)`
    // U11
    const excused = d?.shortfall !== undefined && userSince(d.shortfall.at)
    if (short && !excused) {
      return `phase "done": task "${taskId}" is ${report.state} and ${dAfter.mode} mode needs ${report.required} (missing: ${report.missing.join(', ')}). Finish what is missing, or send delivery shortfall with the reason and set done after the user has answered`
    }
  }
  // U11c (B2): closing below the mode's state needs a recorded shortfall
  if (update.close === true && short && phaseAfter !== 'done' && dAfter.shortfall === undefined) {
    return `close: task "${taskId}" is ${report.state} and ${dAfter.mode} mode needs ${report.required}: send delivery shortfall with the reason in this update to close it below that`
  }
  const renew = update.delivery?.renew
  if (renew !== undefined && d) {
    if (d.exhausted[renew] === undefined) return `field "delivery": renew ${renew}: that budget is not spent`
  }
  for (const p of update.findings ?? []) {
    const f = findingsBefore.find(x => x.id === p.id)
    if (p.state === 'open' && f?.state === 'unresolved' && !userSince(f.closedAt ?? 0)) {
      return `finding "${p.id}": it was settled unresolved; it reopens only after the user has answered since (work does not renew its budget)`
    }
  }
  for (const u of unitsAfter) {
    if (u.remedies !== undefined && !findingsAfter.some(f => f.id === u.remedies)) {
      return `unit "${u.id}": remedies "${u.remedies}" is not a finding of task "${taskId}"; record it in findings first`
    }
    if (u.justify?.finding !== undefined && !findingsAfter.some(f => f.id === u.justify!.finding)) {
      return `unit "${u.id}": justify.finding "${u.justify.finding}" is not a finding of task "${taskId}"; record it in findings first`
    }
  }
  for (const u of unitsAfter) {
    if (u.remedies === undefined) continue
    const f = findingsAfter.find(x => x.id === u.remedies)
    if (f && f.cause === undefined) {
      return `unit "${u.id}": finding "${f.id}" has no cause; classify it (introduced, pre-existing, environmental, infra, test-assumption or out-of-scope) before remedying it`
    }
  }
  for (const p of update.findings ?? []) {
    const f = findingsBefore.find(x => x.id === p.id)
    if (f && f.class === 'blocking' && (f.cause === undefined || f.cause === 'introduced') && p.class !== undefined && p.class !== 'blocking' && !userSince(f.at)) {
      return `finding "${p.id}": a blocking finding leaves blocking by being resolved; it is reclassified only after the user has answered since it was recorded`
    }
  }
  for (const p of update.findings ?? []) {
    if (p.decision !== 'isolate' && p.decision !== 'defer') continue
    const before = findingsBefore.find(x => x.id === p.id)
    const cur = findingsAfter.find(x => x.id === p.id)
    const cause = before ? before.cause : p.cause
    if (cur?.class === 'blocking' && (cause === undefined || cause === 'introduced')) {
      return `finding "${p.id}": a blocking defect the change introduced is fixed, not ${p.decision === 'isolate' ? 'isolated' : 'deferred'}; escalate it if it cannot be fixed`
    }
  }
  return null
}

const FINDINGS_PER_TASK_MAX = 50

/**
 * Open findings that a started investigating unit could not settle become
 * unresolved: no agent of the unit is live, and its attempts are used, its
 * minutes are up, its tokens are spent, or it was rejected. Active and parked tasks.
 */
export function settleFindings(
  board: Board,
  now: number,
): { board: Board; settled: Array<{ taskId: string; findingId: string; unitId: string }> } {
  const settled: Array<{ taskId: string; findingId: string; unitId: string }> = []
  const settleIn = (taskId: string, units: readonly Unit[], findings: Finding[] | undefined): Finding[] | undefined => {
    if (!findings || !findings.some(f => f.state === 'open')) return findings
    let changed = false
    const next = findings.map(f => {
      if (f.state !== 'open') return f
      for (const u of units) {
        if (u.investigate?.finding !== f.id || f.settledBy?.includes(u.id) || u.verdict === 'accepted') continue
        const key = unitKey(taskId, u.id)
        if (Object.values(board.agents).some(b => isLive(b) && inSubtree(board, b, key))) continue
        // A5: rejected or declared failed, or past its minutes or tokens; never attempts alone
        if (u.verdict === 'rejected' || u.declared === 'failed' || budgetHit(board, key, u, now, false) !== null) {
          settled.push({ taskId, findingId: f.id, unitId: u.id })
          changed = true
          return { ...f, state: 'unresolved' as const, settledBy: [...(f.settledBy ?? []), u.id], ...(deliveryOf(board, taskId) ? { closedAt: now } : {}) }
        }
      }
      return f
    })
    return changed ? next : findings
  }
  let next = board
  if (board.taskId !== null) {
    const findings = settleIn(board.taskId, board.units, board.findings)
    if (findings !== board.findings) next = { ...next, findings }
  }
  const parked = parkedOf(board).map(s => {
    const findings = settleIn(s.taskId, s.units, s.findings)
    return findings === s.findings ? s : { ...s, findings }
  })
  if (parked.some((s, i) => s !== parkedOf(board)[i])) next = { ...next, parked }
  return { board: next, settled }
}
