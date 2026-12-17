// The orchestrator's side of the Agent Board (spec 2.5): the `AgentBoard`
// tool the orchestrator declares task, phase, wave and work units through,
// the system-prompt section that tells it to, and the `/board` command.
// A unit a worker carries out (0.6.0) names its tier (opus, sonnet or haiku:
// what the Model Routing Policy's §1 selected), its task type (kind), its §9
// audit line, once checked its verdict, and the approved spec it builds from;
// a unit the orchestrator carries out itself has no tier and names `declared`.
// A unit may also name context (0.7.0): up to 8 paths or task:unit references
// whose text goes into its worker's brief. Work is kept as tasks: `taskId`,
// `repo` and `close` say which task an update is about, and a task's units,
// phase and wave belong to it.
// The policy's own prompt section (./policy) is added beside the board's.
// This file holds pure pieces and two registration helpers; `register.tsx`
// (U4) writes the hooks, since `claude plugin validate` refuses `$` handed to
// a callback and a second unmatched `session.start` or `prompt.compose` hook.

import type { EngineInterface, PromptComposeSection } from 'claude-code'

import type { Budget, BudgetName, Cause, CheckScope, Decision, Delegate, DeliveryMode, FindingClass, FindingState, Investigate, Justify, OnPath, Phase, Proof, TaskKind, Tier, Unit, Verdict } from '../types'
import {
  AUDIT_MAX_CHARS,
  KINDS_BY_TIER,
  POLICY_SECTION_ID,
  ROUTING_POLICY_SECTION,
  routingPolicySection,
  SPEC_MAX_CHARS,
  TIERS,
  VERDICTS,
  auditParts,
} from './policy'
import { disciplineSection } from './comms'
import type { CommMode } from './comms'
import { labelKey } from './state'
import { workflowSection } from './workflow'
import type { WorkflowMode } from './workflow'

export { POLICY_SECTION_ID, ROUTING_POLICY_SECTION } from './policy'

// ---------------------------------------------------------------------------
// The update the tool accepts
// ---------------------------------------------------------------------------

// One finding as a call gives it: only `id` is certain; the rest is merged into a known finding
// (or required of a new one by the update-time rules).
export type FindingPatch = { id: string; class?: FindingClass; note?: string; blocks?: string[]; state?: FindingState; cause?: Cause; decision?: Decision }
export type MarkValue = 'accepted' | 'rejected' | 'pending' | 'done' | 'failed'

export type BoardUpdate = {
  taskId?: string
  repo?: string
  close?: true
  task?: string
  phase?: Phase
  wave?: number
  units?: Unit[]
  findings?: FindingPatch[]
  mark?: Record<string, MarkValue>
  delivery?: { mode?: DeliveryMode; run?: string; limits?: string; shortfall?: string; renew?: BudgetName }
}

export type ParseResult =
  | { ok: true; update: BoardUpdate; adjusted: string[] }
  | { ok: false; reason: string }

export type BoardToggleResult = 'opened' | 'closed' | 'waiting'

export const PHASES: readonly Phase[] = [
  'analysis',
  'design',
  'approval',
  'executing',
  'testing',
  'review',
  'done',
]
export const DECLARED_VALUES = ['pending', 'done', 'failed'] as const
export const TASK_MAX_CHARS = 120
export const LABEL_MAX_WORDS = 4
export const CONTEXT_MAX_ITEMS = 8
export const CONTEXT_ITEM_MAX_CHARS = 500
export const REPO_MAX_CHARS = 500
const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/

const UPDATE_FIELDS = ['task', 'taskId', 'repo', 'close', 'phase', 'wave', 'units', 'findings', 'mark', 'delivery'] as const
const UNIT_FIELDS = ['id', 'label', 'wave', 'dependsOn', 'declared', 'tier', 'kind', 'audit', 'verdict', 'spec', 'context', 'check', 'resource', 'budget', 'investigate', 'delegate', 'proves', 'onPath', 'remedies', 'justify', 'ran'] as const
const CHECK_SCOPES: readonly CheckScope[] = ['targeted', 'integration', 'full']
const FINDING_CLASSES: readonly FindingClass[] = ['blocking', 'correction', 'relevant', 'deferred', 'unverified']
const FINDING_STATES: readonly FindingState[] = ['open', 'resolved', 'unresolved']
const MARK_VALUES: readonly MarkValue[] = ['accepted', 'rejected', 'pending', 'done', 'failed']
const FINDING_FIELDS = ['id', 'class', 'note', 'blocks', 'state', 'cause', 'decision'] as const
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const PROOFS: readonly Proof[] = ['build', 'critical', 'regression', 'release']
const CAUSES: readonly Cause[] = ['introduced', 'pre-existing', 'environmental', 'infra', 'test-assumption', 'out-of-scope']
const DECISIONS: readonly Decision[] = ['isolate', 'defer', 'escalate']
const DELIVERY_MODES: readonly DeliveryMode[] = ['experimental', 'standard', 'production']
const BUDGET_NAMES: readonly BudgetName[] = ['investigations', 'reviews', 'remediation', 'expensive', 'blocking', 'nested']
const DELIVERY_TEXT_MAX = 400
const SHORTFALL_MAX = 200
const FINDINGS_MAX = 20
const MARK_MAX = 50
const TEXT_MAX_CHARS = 200
// Every task type, in tier order (the opus list holds them all).
const ALL_KINDS: readonly TaskKind[] = KINDS_BY_TIER.opus
const RETIRED_HAIKU_KINDS: readonly TaskKind[] = ['execute', 'edit']
const AUDIT_FORMAT = '<task> | <tier> | <§1 step and conditions that selected it> | <what catches an error>'

export const BOARD_TOOL = 'AgentBoard'
// What the engine lists a registered tool as: `mcp__<plugin>__<name>`.
export const BOARD_TOOL_FULL_NAME = 'mcp__flowestra__AgentBoard'
export const BOARD_COMMAND = 'board'
export const PROMPT_SECTION_ID = 'flowestra:orchestrator'

// Keys `tool.call` carries beside the tool's own arguments (ToolCallReserved,
// AgentLoop, ToolRequestMeta); the tool never sees them.
const RESERVED_CALL_KEYS = ['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent']

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'object') return 'an object'
  return String(value)
}

function unknownFieldReason(where: string, key: string, allowed: readonly string[]): string {
  const tokenNote = /token/i.test(key)
    ? ' (token counts are measured by the board, never declared)'
    : ''
  return `${where}unknown field "${key}"${tokenNote}; allowed fields are ${allowed.join(', ')}`
}

function isWave(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/** `text` cut to at most `max` characters, ending in "…" when cut (0.20.0, B1). */
export function shortenText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(word => word.length > 0).length
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

type ExtrasParse = { ok: true; fields: Partial<Unit> } | { ok: false; reason: string }

// check, resource, budget, investigate and delegate of one unit, in the order the refusals are checked;
// a key is set only when the call gave it. budget, investigate and delegate are for tier units only
// (the caller refuses them on a unit with no tier before it gets here).
function parseUnitExtras(raw: Record<string, unknown>, where: string, tier: Tier | null): ExtrasParse {
  const given = (value: unknown): boolean => value !== undefined && value !== null
  const fields: Partial<Unit> = {}

  if (given(raw.check)) {
    const v = raw.check
    if (typeof v !== 'string' || !(CHECK_SCOPES as readonly string[]).includes(v)) {
      return { ok: false, reason: `${where}field "check" must be one of ${CHECK_SCOPES.join(', ')}, got ${describeValue(v)}` }
    }
    fields.check = v as CheckScope
  }

  if (given(raw.proves)) {
    const v = raw.proves
    const bad = `${where}field "proves" must be an array of 1 to 4 of ${PROOFS.slice(0, 3).join(', ')} and ${PROOFS[3]}, got ${describeValue(v)}`
    if (!Array.isArray(v) || v.length < 1 || v.length > 4) return { ok: false, reason: bad }
    const proves: Proof[] = []
    for (const item of v as unknown[]) {
      if (typeof item !== 'string' || !(PROOFS as readonly string[]).includes(item) || proves.includes(item as Proof)) return { ok: false, reason: bad }
      proves.push(item as Proof)
    }
    if (fields.check === undefined) return { ok: false, reason: `${where}field "proves" is only for a unit with check` }
    fields.proves = proves
  }

  if (given(raw.onPath)) {
    const v = raw.onPath
    const bad = `${where}field "onPath" must be an object with why and alternative (each at most ${TEXT_MAX_CHARS} characters), got ${describeValue(v)}`
    if (!isPlainObject(v)) return { ok: false, reason: bad }
    if (Object.keys(v).some(key => key !== 'why' && key !== 'alternative')) return { ok: false, reason: bad }
    const text = (x: unknown): string | null =>
      typeof x === 'string' && x.trim().length >= 1 && x.trim().length <= TEXT_MAX_CHARS ? x.trim() : null
    const why = text(v.why)
    const alternative = text(v.alternative)
    if (why === null || alternative === null) return { ok: false, reason: bad }
    const onPath: OnPath = { why, alternative }
    fields.onPath = onPath
  }

  if (given(raw.resource)) {
    const v = raw.resource
    const bad = `${where}field "resource" must be an array of 1 to 4 resource names (a-z, 0-9 and "-", at most 32 characters), got ${describeValue(v)}`
    if (!Array.isArray(v) || v.length < 1 || v.length > 4) return { ok: false, reason: bad }
    const names: string[] = []
    for (const item of v as unknown[]) {
      if (typeof item !== 'string' || !NAME_PATTERN.test(item.trim())) return { ok: false, reason: bad }
      const name = item.trim()
      if (names.includes(name)) return { ok: false, reason: `${where}field "resource" names "${name}" twice` }
      names.push(name)
    }
    fields.resource = names
  }

  if (given(raw.ran)) {
    const v = raw.ran
    if (typeof v !== 'string' || v.trim().length < 1 || v.trim().length > 400) {
      return { ok: false, reason: `${where}field "ran" must be the command the check ran (1 to 400 characters), got ${describeValue(v)}` }
    }
    if (tier !== null || fields.check === undefined) return { ok: false, reason: `${where}field "ran" is only for a unit without a tier that has check` }
    fields.ran = v.trim()
  }

  if (tier === null) return { ok: true, fields }

  if (given(raw.budget)) {
    const v = raw.budget
    const bad = `${where}field "budget" must be an object with any of minutes (1 to 480), attempts (1 to 5) and tokens (1000 to 5000000), got ${describeValue(v)}`
    if (!isPlainObject(v)) return { ok: false, reason: bad }
    const keys = Object.keys(v)
    if (keys.length === 0 || keys.some(key => key !== 'minutes' && key !== 'attempts' && key !== 'tokens')) return { ok: false, reason: bad }
    const budget: Budget = {}
    if (v.minutes !== undefined) {
      if (!isIntegerIn(v.minutes, 1, 480)) return { ok: false, reason: bad }
      budget.minutes = v.minutes
    }
    if (v.attempts !== undefined) {
      if (!isIntegerIn(v.attempts, 1, 5)) return { ok: false, reason: bad }
      budget.attempts = v.attempts
    }
    if (v.tokens !== undefined) {
      if (!isIntegerIn(v.tokens, 1000, 5000000)) return { ok: false, reason: bad }
      budget.tokens = v.tokens
    }
    fields.budget = budget
  }

  if (given(raw.investigate)) {
    const v = raw.investigate
    const bad = `${where}field "investigate" must be an object with finding, question, value and stopWhen (each at most 200 characters) and optionally criterion, got ${describeValue(v)}`
    if (!isPlainObject(v)) return { ok: false, reason: bad }
    if (Object.keys(v).some(key => !['finding', 'question', 'value', 'stopWhen', 'criterion'].includes(key))) return { ok: false, reason: bad }
    const text = (x: unknown): string | null =>
      typeof x === 'string' && x.trim().length >= 1 && x.trim().length <= TEXT_MAX_CHARS ? x.trim() : null
    const finding = typeof v.finding === 'string' && NAME_PATTERN.test(v.finding.trim()) ? v.finding.trim() : null
    const question = text(v.question)
    const value = text(v.value)
    const stopWhen = text(v.stopWhen)
    if (finding === null || question === null || value === null || stopWhen === null) return { ok: false, reason: bad }
    const investigate: Investigate = { finding, question, value, stopWhen }
    if (v.criterion !== undefined) {
      const criterion = text(v.criterion)
      if (criterion === null) return { ok: false, reason: bad }
      investigate.criterion = criterion
    }
    if (fields.budget?.minutes === undefined || fields.budget.attempts === undefined) {
      return { ok: false, reason: `${where}an investigation needs "budget" with both minutes and attempts (requirement: a maximum duration and maximum attempts)` }
    }
    fields.investigate = investigate
  }

  if (given(raw.remedies)) {
    const v = raw.remedies
    if (typeof v !== 'string' || !NAME_PATTERN.test(v.trim())) {
      return { ok: false, reason: `${where}field "remedies" must be a finding id (a-z, 0-9 and "-", at most 32 characters), got ${describeValue(v)}` }
    }
    fields.remedies = v.trim()
  }

  if (given(raw.justify)) {
    const v = raw.justify
    const bad = `${where}field "justify" must be an object with reason (at most ${TEXT_MAX_CHARS} characters) and optionally finding, got ${describeValue(v)}`
    if (!isPlainObject(v)) return { ok: false, reason: bad }
    if (Object.keys(v).some(key => key !== 'reason' && key !== 'finding')) return { ok: false, reason: bad }
    const reason = typeof v.reason === 'string' && v.reason.trim().length >= 1 && v.reason.trim().length <= TEXT_MAX_CHARS ? v.reason.trim() : null
    if (reason === null) return { ok: false, reason: bad }
    const justify: Justify = { reason }
    if (v.finding !== undefined) {
      if (typeof v.finding !== 'string' || !NAME_PATTERN.test(v.finding.trim())) return { ok: false, reason: bad }
      justify.finding = v.finding.trim()
    }
    fields.justify = justify
  }

  if (given(raw.delegate)) {
    const v = raw.delegate
    const bad = `${where}field "delegate" must be an object with workers (1 to 8) and optionally depth (1 to 3), got ${describeValue(v)}`
    if (!isPlainObject(v)) return { ok: false, reason: bad }
    if (Object.keys(v).some(key => key !== 'workers' && key !== 'depth')) return { ok: false, reason: bad }
    if (!isIntegerIn(v.workers, 1, 8)) return { ok: false, reason: bad }
    const delegate: Delegate = { workers: v.workers }
    if (v.depth !== undefined) {
      if (!isIntegerIn(v.depth, 1, 3)) return { ok: false, reason: bad }
      delegate.depth = v.depth
    }
    if (tier === 'haiku') {
      return { ok: false, reason: `${where}a haiku unit cannot delegate; give delegate only to a sonnet or opus unit` }
    }
    fields.delegate = delegate
  }

  return { ok: true, fields }
}

type UnitParse = { ok: true; unit: Unit } | { ok: false; reason: string }

function parseUnit(raw: unknown, index: number, adjusted: string[] = []): UnitParse {
  const at = `units[${index}]`
  if (!isPlainObject(raw)) {
    return { ok: false, reason: `${at}: must be an object, got ${describeValue(raw)}` }
  }
  const rawId = raw.id
  if (typeof rawId !== 'string' || rawId.trim().length === 0) {
    return { ok: false, reason: `${at}: field "id" must be a non-empty string, got ${describeValue(rawId)}` }
  }
  const id = rawId.trim()
  const where = `unit "${id}" (${at}): `
  for (const key of Object.keys(raw)) {
    if (!(UNIT_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: unknownFieldReason(where, key, UNIT_FIELDS) }
    }
  }

  const rawLabel = raw.label
  if (typeof rawLabel !== 'string' || rawLabel.trim().length === 0) {
    return { ok: false, reason: `${where}field "label" must be a non-empty string of 1 to ${LABEL_MAX_WORDS} words, got ${describeValue(rawLabel)}` }
  }
  const sentLabel = rawLabel.trim().split(/\s+/).join(' ')
  const words = wordCount(sentLabel)
  // 0.20.0 (B1): a longer label is cut to its first words, not refused; spawns match on the same cut (labelKey)
  const label = words > LABEL_MAX_WORDS ? sentLabel.split(' ').slice(0, LABEL_MAX_WORDS).join(' ') : sentLabel
  if (label !== sentLabel) adjusted.push(`adjusted: unit "${id}" label shortened to ${LABEL_MAX_WORDS} words: "${label}"`)

  if (!isWave(raw.wave)) {
    return { ok: false, reason: `${where}field "wave" must be an integer of at least 1, got ${describeValue(raw.wave)}` }
  }
  const wave = raw.wave

  let dependsOn: string[] = []
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) {
      return { ok: false, reason: `${where}field "dependsOn" must be an array of unit ids, got ${describeValue(raw.dependsOn)}` }
    }
    const ids: string[] = []
    for (let i = 0; i < raw.dependsOn.length; i++) {
      const dep: unknown = raw.dependsOn[i]
      if (typeof dep !== 'string' || dep.trim().length === 0) {
        return { ok: false, reason: `${where}field "dependsOn"[${i}] must be a non-empty unit id, got ${describeValue(dep)}` }
      }
      ids.push(dep.trim())
    }
    dependsOn = ids
  }

  let declared: Unit['declared'] = null
  if (raw.declared !== undefined && raw.declared !== null) {
    const value = raw.declared
    if (typeof value !== 'string' || !(DECLARED_VALUES as readonly string[]).includes(value)) {
      return { ok: false, reason: `${where}field "declared" must be one of ${DECLARED_VALUES.join(', ')}, got ${describeValue(value)}` }
    }
    declared = value as (typeof DECLARED_VALUES)[number]
  }

  // tier, kind, audit, verdict and spec: undefined and null both mean "not given".
  const given = (value: unknown): boolean => value !== undefined && value !== null

  if (!given(raw.tier)) {
    for (const field of ['kind', 'audit', 'verdict', 'spec', 'context', 'budget', 'investigate', 'delegate', 'remedies', 'justify'] as const) {
      if (given(raw[field])) {
        return { ok: false, reason: `${where}field "${field}" is only for a unit with a tier` }
      }
    }
    if (declared === null) {
      return { ok: false, reason: `${where}a unit a worker carries out needs "tier", "kind" and "audit" (policy §9); a unit you carry out yourself needs "declared"` }
    }
    const bareExtras = parseUnitExtras(raw, where, null)
    if (!bareExtras.ok) return bareExtras
    return { ok: true, unit: { id, label, wave, dependsOn, declared, tier: null, kind: null, audit: null, verdict: null, spec: null, context: [], ...bareExtras.fields } }
  }

  const rawTier = raw.tier
  if (typeof rawTier !== 'string' || !(TIERS as readonly string[]).includes(rawTier)) {
    return { ok: false, reason: `${where}field "tier" must be one of ${TIERS.join(', ')}, got ${describeValue(rawTier)}` }
  }
  const tier = rawTier as Tier
  const kinds = KINDS_BY_TIER[tier]

  if (!given(raw.kind)) {
    return { ok: false, reason: `${where}a ${tier} unit needs field "kind", one of ${kinds.join(', ')}` }
  }
  const rawKind = raw.kind
  // A resumed task's history may hold a haiku unit of a kind haiku lost in 0.10; with a verdict it is accepted as it is.
  const retired =
    tier === 'haiku' &&
    typeof rawKind === 'string' &&
    (RETIRED_HAIKU_KINDS as readonly string[]).includes(rawKind) &&
    (raw.verdict === 'accepted' || raw.verdict === 'rejected')
  if (!retired && typeof rawKind === 'string' && (ALL_KINDS as readonly string[]).includes(rawKind) && !(kinds as readonly string[]).includes(rawKind)) {
    return { ok: false, reason: `${where}kind "${rawKind}" is not a ${tier} task type (${tier} takes ${kinds.join(', ')}); route the unit to a higher tier` }
  }
  if (typeof rawKind !== 'string' || (!retired && !(kinds as readonly string[]).includes(rawKind))) {
    return { ok: false, reason: `${where}field "kind" must be one of ${kinds.join(', ')}, got ${describeValue(rawKind)}` }
  }
  const kind = rawKind as TaskKind

  const rawAudit = raw.audit
  if (typeof rawAudit !== 'string' || rawAudit.trim().length === 0) {
    return { ok: false, reason: `${where}a ${tier} unit needs field "audit", the policy §9 line "${AUDIT_FORMAT}"; if any field can't be filled in, route to Opus` }
  }
  const trimmedAudit = rawAudit.trim()
  const parts = auditParts(trimmedAudit)
  if (parts === null) {
    return { ok: false, reason: `${where}field "audit" must have exactly four non-empty parts separated by "|": ${AUDIT_FORMAT}; if any field can't be filled in, route to Opus` }
  }
  const [task, auditTierPart, route, check] = parts
  if (auditTierPart.toLowerCase() !== tier) {
    return { ok: false, reason: `${where}field "audit" names tier "${auditTierPart}" but the unit's tier is "${tier}"` }
  }
  const auditFour = [task, auditTierPart.toLowerCase(), route, check]
  let audit = auditFour.join(' | ')
  if (trimmedAudit.length > AUDIT_MAX_CHARS && audit.length > AUDIT_MAX_CHARS) {
    // 0.20.0 (B1): the longest of the task, route and check parts is shortened; the line keeps its four parts
    const over = audit.length - AUDIT_MAX_CHARS
    const longest = [0, 2, 3].reduce((a, b) => (auditFour[b]!.length > auditFour[a]!.length ? b : a))
    const part = auditFour[longest]!
    const keep = part.length - over
    if (keep < 2) {
      return { ok: false, reason: `${where}field "audit" is ${trimmedAudit.length} characters after trimming; at most ${AUDIT_MAX_CHARS} are allowed` }
    }
    auditFour[longest] = shortenText(part, keep)
    audit = auditFour.join(' | ')
    adjusted.push(`adjusted: unit "${id}" audit shortened to ${audit.length} characters (its ${['task', '', 'route', 'check'][longest]} part)`)
  }

  let verdict: Verdict | null = null
  if (given(raw.verdict)) {
    const value = raw.verdict
    if (typeof value !== 'string' || !(VERDICTS as readonly string[]).includes(value)) {
      return { ok: false, reason: `${where}field "verdict" must be one of ${VERDICTS.join(', ')}, got ${describeValue(value)}` }
    }
    verdict = value as Verdict
  }

  let spec: string | null = null
  if (given(raw.spec)) {
    const value = raw.spec
    if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > SPEC_MAX_CHARS) {
      return { ok: false, reason: `${where}field "spec" must be a non-empty path of at most ${SPEC_MAX_CHARS} characters, got ${describeValue(value)}` }
    }
    spec = value.trim()
  }

  let context: string[] = []
  if (given(raw.context)) {
    const value = raw.context
    if (!Array.isArray(value)) {
      return { ok: false, reason: `${where}field "context" must be an array of at most ${CONTEXT_MAX_ITEMS} paths or task:unit references, got ${describeValue(value)}` }
    }
    if (value.length > CONTEXT_MAX_ITEMS) {
      return { ok: false, reason: `${where}field "context" has ${value.length} items; at most ${CONTEXT_MAX_ITEMS} are allowed` }
    }
    const items: string[] = []
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i]
      if (typeof item !== 'string' || item.trim().length === 0 || item.trim().length > CONTEXT_ITEM_MAX_CHARS) {
        return { ok: false, reason: `${where}field "context"[${i}] must be a non-empty string of at most ${CONTEXT_ITEM_MAX_CHARS} characters, got ${describeValue(item)}` }
      }
      items.push(item.trim())
    }
    context = items
  }

  const extras = parseUnitExtras(raw, where, tier)
  if (!extras.ok) return extras
  return { ok: true, unit: { id, label, wave, dependsOn, declared, tier, kind, audit, verdict, spec, context, ...extras.fields } }
}

// The first dependency cycle found, as a path that ends where it started, or null.
function findCycle(units: readonly Unit[]): string[] | null {
  const byId = new Map(units.map(unit => [unit.id, unit] as const))
  const state = new Map<string, 'visiting' | 'done'>()
  const path: string[] = []

  const visit = (id: string): string[] | null => {
    const seen = state.get(id)
    if (seen === 'done') return null
    if (seen === 'visiting') return [...path.slice(path.indexOf(id)), id]
    state.set(id, 'visiting')
    path.push(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const cycle = visit(dep)
      if (cycle) return cycle
    }
    path.pop()
    state.set(id, 'done')
    return null
  }

  for (const unit of units) {
    const cycle = visit(unit.id)
    if (cycle) return cycle
  }
  return null
}

function parseUnits(raw: unknown, adjusted: string[] = []): { ok: true; units: Unit[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: `field "units" must be an array (the full list of work units), got ${describeValue(raw)}` }
  }
  const units: Unit[] = []
  const firstIndex = new Map<string, number>()
  for (let i = 0; i < raw.length; i++) {
    const parsed = parseUnit(raw[i], i, adjusted)
    if (!parsed.ok) return parsed
    const earlier = firstIndex.get(parsed.unit.id)
    if (earlier !== undefined) {
      return { ok: false, reason: `unit "${parsed.unit.id}" (units[${i}]): field "id" repeats units[${earlier}]; every unit id must be unique` }
    }
    const key = labelKey(parsed.unit.label)
    const sameLabel = units.find(other => labelKey(other.label) === key)
    if (sameLabel) {
      return { ok: false, reason: `unit "${parsed.unit.id}" (units[${i}]): label "${parsed.unit.label}" repeats unit "${sameLabel.id}"'s; labels must differ within a task` }
    }
    firstIndex.set(parsed.unit.id, i)
    units.push(parsed.unit)
  }
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!
    for (const dep of unit.dependsOn) {
      if (dep === unit.id) {
        return { ok: false, reason: `unit "${unit.id}" (units[${i}]): field "dependsOn" names the unit itself; a unit cannot depend on itself` }
      }
      if (!firstIndex.has(dep)) {
        return { ok: false, reason: `unit "${unit.id}" (units[${i}]): field "dependsOn" names "${dep}", which is not a unit id in this list` }
      }
    }
  }
  const cycle = findCycle(units)
  if (cycle) {
    return { ok: false, reason: `field "units": dependency cycle ${cycle.map(id => `"${id}"`).join(' -> ')}; dependencies must not loop` }
  }
  return { ok: true, units }
}

function parseFindings(raw: unknown, adjusted: string[] = []): { ok: true; findings: FindingPatch[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length > FINDINGS_MAX) {
    return { ok: false, reason: `field "findings" must be an array of at most ${FINDINGS_MAX} findings, got ${describeValue(raw)}` }
  }
  const given = (value: unknown): boolean => value !== undefined && value !== null
  const out: FindingPatch[] = []
  const firstIndex = new Map<string, number>()
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i]
    const idValue = isPlainObject(item) ? item.id : item
    if (typeof idValue !== 'string' || !NAME_PATTERN.test(idValue.trim())) {
      return { ok: false, reason: `findings[${i}]: field "id" must be 1 to 32 characters of a-z, 0-9 and "-", starting with a letter or digit, got ${describeValue(idValue)}` }
    }
    const raw1 = item as Record<string, unknown>
    const id = idValue.trim()
    const where = `finding "${id}" (findings[${i}]): `
    for (const key of Object.keys(raw1)) {
      if (!(FINDING_FIELDS as readonly string[]).includes(key)) {
        return { ok: false, reason: unknownFieldReason(where, key, FINDING_FIELDS) }
      }
    }
    const patch: FindingPatch = { id }
    if (given(raw1.class)) {
      const v = raw1.class
      if (typeof v !== 'string' || !(FINDING_CLASSES as readonly string[]).includes(v)) {
        return { ok: false, reason: `${where}field "class" must be one of ${FINDING_CLASSES.join(', ')}, got ${describeValue(v)}` }
      }
      patch.class = v as FindingClass
    }
    if (given(raw1.note)) {
      const v = raw1.note
      if (typeof v !== 'string' || v.trim().length < 1) {
        return { ok: false, reason: `${where}field "note" must be a non-empty string of at most ${TEXT_MAX_CHARS} characters, got ${describeValue(v)}` }
      }
      patch.note = shortenText(v.trim(), TEXT_MAX_CHARS)
      if (patch.note !== v.trim()) adjusted.push(`adjusted: finding "${id}" note shortened to ${TEXT_MAX_CHARS} characters`)
    }
    if (given(raw1.blocks)) {
      const v = raw1.blocks
      const units: string[] = []
      if (Array.isArray(v) && v.length > 0) {
        for (const unitId of v as unknown[]) {
          if (typeof unitId === 'string' && unitId.trim().length > 0) units.push(unitId.trim())
        }
      }
      if (!Array.isArray(v) || v.length === 0 || units.length !== v.length) {
        return { ok: false, reason: `${where}field "blocks" must be a non-empty array of unit ids, got ${describeValue(v)}` }
      }
      patch.blocks = units
    }
    if (patch.class !== undefined) {
      if (patch.class !== 'blocking' && patch.blocks !== undefined) {
        return { ok: false, reason: `${where}field "blocks" is only for a blocking finding` }
      }
      if (patch.class === 'blocking' && patch.blocks === undefined) {
        return { ok: false, reason: `${where}a blocking finding needs "blocks", the unit ids it holds` }
      }
    }
    if (given(raw1.state)) {
      const v = raw1.state
      if (typeof v !== 'string' || !(FINDING_STATES as readonly string[]).includes(v)) {
        return { ok: false, reason: `${where}field "state" must be one of ${FINDING_STATES.join(', ')}, got ${describeValue(v)}` }
      }
      patch.state = v as FindingState
    }
    if (given(raw1.cause)) {
      const v = raw1.cause
      if (typeof v !== 'string' || !(CAUSES as readonly string[]).includes(v)) {
        return { ok: false, reason: `${where}field "cause" must be one of ${CAUSES.join(', ')}, got ${describeValue(v)}` }
      }
      patch.cause = v as Cause
    }
    if (given(raw1.decision)) {
      const v = raw1.decision
      if (typeof v !== 'string' || !(DECISIONS as readonly string[]).includes(v)) {
        return { ok: false, reason: `${where}field "decision" must be one of ${DECISIONS.join(', ')}, got ${describeValue(v)}` }
      }
      patch.decision = v as Decision
    }
    const earlier = firstIndex.get(id)
    if (earlier !== undefined) {
      return { ok: false, reason: `${where}field "id" repeats findings[${earlier}]` }
    }
    firstIndex.set(id, i)
    out.push(patch)
  }
  return { ok: true, findings: out }
}

function parseMark(raw: unknown): { ok: true; mark: Record<string, MarkValue> } | { ok: false; reason: string } {
  const bad = { ok: false as const, reason: `field "mark" must be an object of 1 to ${MARK_MAX} entries {unit id: accepted, rejected, pending, done or failed}, got ${describeValue(raw)}` }
  if (!isPlainObject(raw)) return bad
  const entries = Object.entries(raw)
  if (entries.length < 1 || entries.length > MARK_MAX) return bad
  const mark: Record<string, MarkValue> = {}
  for (const [key, value] of entries) {
    const id = key.trim()
    if (id.length === 0 || typeof value !== 'string' || !(MARK_VALUES as readonly string[]).includes(value)) return bad
    mark[id] = value as MarkValue
  }
  return { ok: true, mark }
}

/**
 * Validates an `AgentBoard` input. Pure. Every field is optional, at least
 * one must be present, and unknown fields are refused; the reason names the
 * first problem (which unit, which field).
 */
export function parseBoardUpdate(input: unknown): ParseResult {
  if (!isPlainObject(input)) {
    return { ok: false, reason: `the update must be an object with any of ${UPDATE_FIELDS.join(', ')}, got ${describeValue(input)}` }
  }
  for (const key of Object.keys(input)) {
    if (!(UPDATE_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: unknownFieldReason('', key, UPDATE_FIELDS) }
    }
  }
  const present = UPDATE_FIELDS.filter(key => input[key] !== undefined)
  if (present.length === 0) {
    return { ok: false, reason: `empty update: give at least one of ${UPDATE_FIELDS.join(', ')}` }
  }

  const update: BoardUpdate = {}
  const adjusted: string[] = [] // 0.20.0 (B1, B3): what was shortened instead of refused, one answer line each

  if (input.taskId !== undefined) {
    const id = typeof input.taskId === 'string' ? input.taskId.trim() : null
    if (id === null || !TASK_ID_PATTERN.test(id)) {
      return { ok: false, reason: `field "taskId" must be 2 to 32 characters of a-z, 0-9 and "-", starting with a letter or digit, got ${describeValue(input.taskId)}` }
    }
    update.taskId = id
  }

  if (input.repo !== undefined) {
    const repo = typeof input.repo === 'string' ? input.repo.trim() : null
    if (repo === null || repo.length > REPO_MAX_CHARS || !(repo.startsWith('/') || /^[A-Za-z]:/.test(repo))) {
      return { ok: false, reason: `field "repo" must be an absolute path of at most ${REPO_MAX_CHARS} characters, got ${describeValue(input.repo)}` }
    }
    update.repo = repo
  }

  if (input.close !== undefined) {
    if (input.close !== true) {
      return { ok: false, reason: `field "close" must be true when given, got ${describeValue(input.close)}` }
    }
    update.close = true
  }

  if (input.task !== undefined) {
    if (typeof input.task !== 'string') {
      return { ok: false, reason: `field "task" must be a string, got ${describeValue(input.task)}` }
    }
    const task = input.task.trim()
    if (task.length === 0) {
      return { ok: false, reason: 'field "task" is empty; give a one-line summary of the task' }
    }
    update.task = shortenText(task, TASK_MAX_CHARS)
    if (update.task !== task) adjusted.push(`adjusted: field "task" shortened to ${TASK_MAX_CHARS} characters`)
  }

  if (input.phase !== undefined) {
    const phase = input.phase
    if (typeof phase !== 'string' || !(PHASES as readonly string[]).includes(phase)) {
      return { ok: false, reason: `field "phase" must be one of ${PHASES.join(', ')}, got ${describeValue(phase)}` }
    }
    update.phase = phase as Phase
  }

  if (input.wave !== undefined) {
    if (!isWave(input.wave)) {
      return { ok: false, reason: `field "wave" must be an integer of at least 1, got ${describeValue(input.wave)}` }
    }
    update.wave = input.wave
  }

  if (input.units !== undefined) {
    const parsed = parseUnits(input.units, adjusted)
    if (!parsed.ok) return parsed
    update.units = parsed.units
  }

  if (input.findings !== undefined) {
    const parsed = parseFindings(input.findings, adjusted)
    if (!parsed.ok) return parsed
    update.findings = parsed.findings
  }

  if (input.mark !== undefined) {
    const parsed = parseMark(input.mark)
    if (!parsed.ok) return parsed
    update.mark = parsed.mark
  }

  if (input.delivery !== undefined) {
    const parsed = parseDelivery(input.delivery, adjusted)
    if (!parsed.ok) return parsed
    update.delivery = parsed.delivery
  }

  return { ok: true, update, adjusted }
}

function parseDelivery(raw: unknown, adjusted: string[] = []): { ok: true; delivery: NonNullable<BoardUpdate['delivery']> } | { ok: false; reason: string } {
  const bad = { ok: false as const, reason: `field "delivery" must be an object with any of mode (experimental, standard or production), run and limits (at most ${DELIVERY_TEXT_MAX} characters each), shortfall (at most ${SHORTFALL_MAX}) and renew (${BUDGET_NAMES.slice(0, 5).join(', ')} or ${BUDGET_NAMES[5]}), got ${describeValue(raw)}` }
  if (!isPlainObject(raw)) return bad
  const keys = Object.keys(raw)
  if (keys.length === 0 || keys.some(key => !['mode', 'run', 'limits', 'shortfall', 'renew'].includes(key))) return bad
  const out: NonNullable<BoardUpdate['delivery']> = {}
  const text = (x: unknown, max: number, field: string): string | null => {
    if (typeof x !== 'string' || x.trim().length < 1) return null
    const t = shortenText(x.trim(), max)
    if (t !== x.trim()) adjusted.push(`adjusted: delivery ${field} shortened to ${max} characters`)
    return t
  }
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !(DELIVERY_MODES as readonly string[]).includes(raw.mode)) return bad
    out.mode = raw.mode as DeliveryMode
  }
  if (raw.run !== undefined) {
    const t = text(raw.run, DELIVERY_TEXT_MAX, 'run')
    if (t === null) return bad
    out.run = t
  }
  if (raw.limits !== undefined) {
    const t = text(raw.limits, DELIVERY_TEXT_MAX, 'limits')
    if (t === null) return bad
    out.limits = t
  }
  if (raw.shortfall !== undefined) {
    const t = text(raw.shortfall, SHORTFALL_MAX, 'shortfall')
    if (t === null) return bad
    out.shortfall = t
  }
  if (raw.renew !== undefined) {
    if (typeof raw.renew !== 'string' || !(BUDGET_NAMES as readonly string[]).includes(raw.renew)) return bad
    out.renew = raw.renew as BudgetName
  }
  return { ok: true, delivery: out }
}

/** The one line the tool answers with, e.g. `board updated: phase executing, wave 2, 5 units`. */
export function summarizeUpdate(update: BoardUpdate): string {
  const parts: string[] = []
  if (update.taskId !== undefined) parts.push(`task ${update.taskId}`)
  if (update.close !== undefined) parts.push('closed')
  if (update.task !== undefined) parts.push('task set')
  if (update.phase !== undefined) parts.push(`phase ${update.phase}`)
  if (update.wave !== undefined) parts.push(`wave ${update.wave}`)
  if (update.units !== undefined) {
    const count = update.units.length
    const byTier = TIERS.map(tier => ({ tier, n: update.units!.filter(unit => unit.tier === tier).length }))
      .filter(entry => entry.n > 0)
    const tierNote = byTier.length > 0 ? ` (${byTier.map(entry => `${entry.n} ${entry.tier}`).join(', ')})` : ''
    parts.push(`${count} unit${count === 1 ? '' : 's'}${tierNote}`)
  }
  if (update.findings !== undefined) {
    const count = update.findings.length
    parts.push(`${count} finding${count === 1 ? '' : 's'}`)
  }
  if (update.mark !== undefined) parts.push(`${Object.keys(update.mark).length} marked`)
  if (update.delivery !== undefined) parts.push('delivery')
  return parts.length === 0 ? 'board unchanged' : `board updated: ${parts.join(', ')}`
}

/** The tool's arguments alone: `tool.call`'s reserved keys taken off. */
export function toolArguments(e: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(e)) {
    if (!RESERVED_CALL_KEYS.includes(key)) args[key] = value
  }
  return args
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

export const BOARD_TOOL_DESCRIPTION = [
  'Updates the Agent Board, the live pane beside the chat showing you (the orchestrator) and your workers.',
  'Never call it alone: send it in the same response as your next action (declare a unit in the response that spawns it), with only the fields that changed; every field is optional, but give at least one.',
  'Fields:',
  `- task: one-line summary of the whole task, at most ${TASK_MAX_CHARS} characters.`,
  '- taskId: the task (workstream) this update is about: a short fixed id (2 to 32 characters, a-z, 0-9 and "-"). An id that is not open opens a task (give its task line and, when it is not this session\'s folder, its repo); an open id switches to it; with no taskId the update goes to the active task. Units, phase and wave belong to their task, and workers spawn under the active task: switch first for another.',
  '- repo: the absolute path of the repository or folder the task works in (default: this session\'s).',
  '- close: true closes the active task.',
  `- phase: one of ${PHASES.join(', ')}.`,
  '- wave: the wave of workers now running or about to start, an integer from 1.',
  '- units: the FULL list of work units (it replaces the previous list). Each unit: id (unique; give the Agent call that carries it out a `name` equal to this id, or, where the Agent tool takes no name, a description equal to the unit\'s label), label (1 to 4 words), wave (integer from 1), dependsOn (ids in this list that must finish first; never itself, no cycles; default []), declared (pending, done or failed: only for a unit you carry out yourself, which has no tier), and for a unit a worker carries out: tier (opus, sonnet or haiku: what the Model Routing Policy\'s §1 selected), kind (the task type; haiku: locate, extract or inventory; sonnet: those and execute, edit, implement, tests, fix, explore, summarize, review or docs; opus: any of those, design or debug), audit (the policy §9 line "<task> | <tier> | <§1 step and conditions that selected it> | <what catches an error>", its tier part naming the unit\'s tier), verdict (optional: accepted or rejected, sent once you checked its output, policy §7), spec (optional: the path of the approved spec the unit builds from) and context (optional: up to 8 things the worker is given, each an absolute path, optionally with "#heading", or "<task-id>:<unit-id>" for that unit\'s newest journal entry; their text goes in the worker\'s brief). Optional on any unit: check (targeted, integration or full: it validates) and resource (exclusive resources it holds while running); with a tier: budget ({minutes, attempts, tokens}), investigate ({finding, question, value, stopWhen, criterion}: needs budget minutes and attempts) and delegate ({workers, depth}, sonnet or opus: lets its worker start nested workers, off without it). With check: proves (build, critical, regression or release: what its accepted result shows). A check, review or resource-holding unit that others depend on needs onPath ({why, alternative}: what waits on it and why nothing existing serves). remedies: the finding id a unit fixes; justify ({finding, reason}): why a review past its budget is needed. A writing unit can carry check and proves itself (the light path). ran: for your own check unit, the exact command you ran (verifies it).',
  '- findings: findings of the task to record or change, matched by id: class (blocking, correction, relevant, deferred or unverified), note, blocks (blocking only: the unit ids it holds), state (open, resolved or unresolved; default open), cause (introduced, pre-existing, environmental, infra, test-assumption or out-of-scope) and decision (isolate, defer or escalate).',
  '- mark: {unit id: accepted or rejected, or for your own unit pending, done or failed}: sets verdicts and states without resending units.',
  '- delivery: the task\'s mode (experimental, standard or production), run (how to launch it, flags included), limits (what is left unvalidated), shortfall (why it ends below its mode\'s state) and renew (a spent budget). Its state is derived from accepted checks: never sent.',
  'A unit a worker carries out with no tier, no kind or no complete audit line is refused; a unit you carry out yourself has no tier and takes declared instead. A unit using another\'s results names it in dependsOn.',
  'Running, blocked, done and token counts are measured by the board: never send them or any other field.',
  'Over-long text is shortened and said so; other invalid input is refused with the reason and the board keeps its previous value.',
].join('\n')

export const BOARD_TOOL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    task: {
      type: 'string',
      minLength: 1,
    },
    taskId: {
      type: 'string',
      pattern: '^\\s*[a-z0-9][a-z0-9-]{1,31}\\s*$',
    },
    repo: {
      type: 'string',
      minLength: 1,
      maxLength: REPO_MAX_CHARS,
    },
    close: {
      type: 'boolean',
      enum: [true],
    },
    phase: {
      type: 'string',
      enum: [...PHASES],
    },
    wave: {
      type: 'integer',
      minimum: 1,
    },
    units: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'wave'],
        properties: {
          id: {
            type: 'string',
            minLength: 1,
          },
          label: { type: 'string', minLength: 1 },
          wave: { type: 'integer', minimum: 1 },
          dependsOn: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          declared: {
            type: ['string', 'null'],
            enum: ['pending', 'done', 'failed', null],
          },
          tier: {
            type: ['string', 'null'],
            enum: [...TIERS, null],
          },
          kind: {
            type: ['string', 'null'],
            enum: [...ALL_KINDS, null],
          },
          audit: { type: ['string', 'null'] },
          verdict: {
            type: ['string', 'null'],
            enum: [...VERDICTS, null],
          },
          spec: {
            type: ['string', 'null'],
            minLength: 1,
            maxLength: SPEC_MAX_CHARS,
          },
          context: {
            type: 'array',
            maxItems: CONTEXT_MAX_ITEMS,
            items: { type: 'string', minLength: 1, maxLength: CONTEXT_ITEM_MAX_CHARS },
          },
          check: { type: ['string', 'null'], enum: [...CHECK_SCOPES, null] },
          ran: { type: 'string', maxLength: 400 },
          proves: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: { type: 'string', enum: [...PROOFS] } },
          onPath: {
            type: 'object',
            additionalProperties: false,
            required: ['why', 'alternative'],
            properties: {
              why: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
              alternative: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
            },
          },
          remedies: { type: 'string', pattern: '^\\s*[a-z0-9][a-z0-9-]{0,31}\\s*$' },
          justify: {
            type: 'object',
            additionalProperties: false,
            required: ['reason'],
            properties: {
              reason: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
              finding: { type: 'string', pattern: '^\\s*[a-z0-9][a-z0-9-]{0,31}\\s*$' },
            },
          },
          resource: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string', pattern: '^\\s*[a-z0-9][a-z0-9-]{0,31}\\s*$' },
          },
          budget: {
            type: 'object',
            additionalProperties: false,
            properties: {
              minutes: { type: 'integer', minimum: 1, maximum: 480 },
              attempts: { type: 'integer', minimum: 1, maximum: 5 },
              tokens: { type: 'integer', minimum: 1000, maximum: 5000000 },
            },
          },
          investigate: {
            type: 'object',
            additionalProperties: false,
            required: ['finding', 'question', 'value', 'stopWhen'],
            properties: {
              finding: { type: 'string', pattern: '^\\s*[a-z0-9][a-z0-9-]{0,31}\\s*$' },
              question: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
              value: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
              stopWhen: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
              criterion: { type: 'string', minLength: 1, maxLength: TEXT_MAX_CHARS },
            },
          },
          delegate: {
            type: 'object',
            additionalProperties: false,
            required: ['workers'],
            properties: {
              workers: { type: 'integer', minimum: 1, maximum: 8 },
              depth: { type: 'integer', minimum: 1, maximum: 3 },
            },
          },
        },
      },
    },
    findings: {
      type: 'array',
      maxItems: FINDINGS_MAX,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', pattern: '^\\s*[a-z0-9][a-z0-9-]{0,31}\\s*$' },
          class: { type: 'string', enum: [...FINDING_CLASSES] },
          note: { type: 'string', minLength: 1 },
          blocks: { type: 'array', items: { type: 'string', minLength: 1 } },
          state: { type: 'string', enum: [...FINDING_STATES] },
          cause: { type: 'string', enum: [...CAUSES] },
          decision: { type: 'string', enum: [...DECISIONS] },
        },
      },
    },
    mark: {
      type: 'object',
      minProperties: 1,
      maxProperties: MARK_MAX,
      additionalProperties: { type: 'string', enum: [...MARK_VALUES] },
    },
    delivery: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        mode: { type: 'string', enum: [...DELIVERY_MODES] },
        run: { type: 'string', minLength: 1 },
        limits: { type: 'string', minLength: 1 },
        shortfall: { type: 'string', minLength: 1 },
        renew: { type: 'string', enum: [...BUDGET_NAMES] },
      },
    },
  },
}

/**
 * Registers the `AgentBoard` tool. Call it from the mod's one `session.start`
 * hook (`$.tool.register` rejects until the session binds there, and a module
 * may hook `session.start` only once without a matcher, so this file adds no
 * `session.start` hook of its own). Never throws.
 */
export async function registerBoardTool($: EngineInterface): Promise<void> {
  try {
    await $.tool.register({
      name: BOARD_TOOL,
      description: BOARD_TOOL_DESCRIPTION,
      inputSchema: BOARD_TOOL_SCHEMA,
      isDeferred: false,
    })
  } catch (error) {
    $.ui.log(`flowestra: AgentBoard tool not registered: ${String(error)}`)
  }
}

/**
 * Answers one `AgentBoard` call, pure: `input` is the `tool.call` hook's `e`
 * (its reserved keys are taken off here) or the bare arguments. `{ deny }`
 * carries the reason for an invalid input (the board must not change);
 * otherwise `update` is to be applied and `line` returned as the result.
 */
export function answerBoardCall(input: unknown): { deny: string } | { update: BoardUpdate; line: string; adjusted: string[] } {
  const args = isPlainObject(input) ? toolArguments(input) : input
  const parsed = parseBoardUpdate(args)
  if (!parsed.ok) return { deny: parsed.reason }
  return { update: parsed.update, line: summarizeUpdate(parsed.update), adjusted: parsed.adjusted }
}

// ---------------------------------------------------------------------------
// The system-prompt section
// ---------------------------------------------------------------------------

export const BOARD_PROMPT_SECTION_TEXT = [
  'Agent Board: a live pane shows you and your workers.',
  `Keep it current with the ${BOARD_TOOL} tool (${BOARD_TOOL_FULL_NAME}), but never call it in a response of its own: send it with your next action (a spawn, a check, a read), only what changed (the units list always whole).`,
  `Phases, in order: ${PHASES.join(', ')}.`,
  'Give every Agent call a description of 2 to 4 words starting with a verb (for example "Write state reducers") and a name equal to the id of the work unit it carries out; where the Agent tool takes no name, make the description equal to that unit\'s label.',
  'Never put token counts in the board: they are measured.',
  'Work is kept as tasks: name a taskId to open a task or switch to it, one task per piece of work across any repositories, and close it with close when it is done.',
].join(' ')

export const BOARD_PROMPT_SECTION: PromptComposeSection = {
  id: PROMPT_SECTION_ID,
  text: BOARD_PROMPT_SECTION_TEXT,
  scope: 'session',
}

/**
 * The sections with the mod's sections added after them, in this order: the
 * orchestrator workflow's (none for mode `off`), the board's, the Model
 * Routing Policy's, then (when `comm` is given) the discipline section. Each is added only if no section with its id is there
 * already (a present one is never replaced); the same list (unchanged) when
 * nothing is added. The input is not mutated. Pure.
 */
export function withFlowestraSections(
  sections: readonly PromptComposeSection[],
  mode: WorkflowMode,
  note = '',
  comm?: CommMode,
  delivery?: DeliveryMode,
): readonly PromptComposeSection[] {
  const added: PromptComposeSection[] = []
  const wanted = [workflowSection(mode), BOARD_PROMPT_SECTION, routingPolicySection(note), comm ? disciplineSection(comm, delivery) : null]
  for (const section of wanted) {
    if (section !== null && !sections.some(existing => existing.id === section.id)) added.push(section)
  }
  return added.length === 0 ? sections : [...sections, ...added]
}

/**
 * The sections with the board's section and the Model Routing Policy's
 * section added after them, each exactly once, the board's before the
 * policy's: the same list (unchanged) only when both are already there.
 * `withFlowestraSections` with the workflow off. Pure.
 */
export function withBoardSection(
  sections: readonly PromptComposeSection[],
): readonly PromptComposeSection[] {
  return withFlowestraSections(sections, 'off')
}

/**
 * Whether a `prompt.compose` render should carry the section. The event has
 * no `agentId`; the one render it marks as not the main loop's is an
 * in-process teammate's (`teammate` trait).
 */
export function wantsBoardSection(traits: readonly string[]): boolean {
  return !traits.includes('teammate')
}

// ---------------------------------------------------------------------------
// The /board command
// ---------------------------------------------------------------------------

export const BOARD_COMMAND_TEXT: Record<BoardToggleResult, string> = {
  opened: 'Agent Board opened.',
  closed: 'Agent Board closed.',
  waiting:
    'Agent Board will appear once the terminal is wide enough; meanwhile the one-line row above the prompt shows the board.',
}

/** `/board`'s registered description and argument hint. */
export const BOARD_COMMAND_DESCRIPTION = 'Open or close the Agent Board; /board tokens opens it on the Tokens tab'
export const BOARD_COMMAND_HINT = '[tokens]'

/** What `/board tokens` answers once the pane is open on the Tokens tab. */
export const TOKENS_SHOWN_TEXT = 'Agent Board: Tokens tab shown.'
/** What `/board tokens` answers when the pane cannot be placed yet. */
export const TOKENS_WAITING_TEXT = 'Agent Board: the Tokens tab will show once the terminal is wide enough.'
/** What `/board tokens` answers when the tab could not be shown. */
export const TOKENS_FAILED_TEXT = 'Agent Board: the Tokens tab could not be shown.'
/** What `/board` answers to an argument it does not know; the pane is not toggled. */
export const BOARD_USAGE_TEXT = '/board opens or closes the pane; /board tokens opens it on the Tokens tab.'

/**
 * Registers `/board`. Call it from the mod's one `session.start` hook, as
 * `registerBoardTool`. Never throws.
 */
export async function registerBoardCommand($: EngineInterface): Promise<void> {
  try {
    await $.command.register({ name: BOARD_COMMAND, description: BOARD_COMMAND_DESCRIPTION, argumentHint: BOARD_COMMAND_HINT })
  } catch (error) {
    $.ui.log(`flowestra: /board not registered: ${String(error)}`)
  }
}

/** The one line `/board` answers with, for what the toggle did. Pure. */
export function boardCommandText(outcome: BoardToggleResult): string {
  return BOARD_COMMAND_TEXT[outcome]
}
