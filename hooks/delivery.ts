// Delivery tables (0.19.0): the two setting parsers, the budget table, the state order and the two
// short texts built from the board (progress line, compaction message). Pure; type-only imports;
// plain inputs so the caller holding the board fills them (like guard-calls.ts).

import type { PluginOptions } from 'claude-code'
import type { BudgetName, DeliveryMode, DeliveryState } from '../types'

export type BudgetScale = 'tight' | 'default' | 'generous'

/** The `deliveryMode` setting; anything but `standard` or `production` is `experimental`. */
export function deliveryModeOf(options: PluginOptions | undefined | null): DeliveryMode {
  const v = (options as Record<string, unknown> | undefined | null)?.deliveryMode
  return v === 'standard' || v === 'production' ? v : 'experimental'
}

/** The `deliveryBudgets` setting; anything but `tight` or `generous` is `default`. */
export function budgetScaleOf(options: PluginOptions | undefined | null): BudgetScale {
  const v = (options as Record<string, unknown> | undefined | null)?.deliveryBudgets
  return v === 'tight' || v === 'generous' ? v : 'default'
}

export const BUDGET_NAMES: readonly BudgetName[] = ['investigations', 'reviews', 'remediation', 'expensive', 'blocking', 'nested']

/** Base limits per task, by mode (spec 3.6). */
export const BUDGETS: Record<BudgetName, Record<DeliveryMode, number>> = {
  investigations: { experimental: 2, standard: 4, production: 6 },
  reviews: { experimental: 1, standard: 2, production: 3 },
  remediation: { experimental: 3, standard: 5, production: 8 },
  expensive: { experimental: 6, standard: 10, production: 16 },
  blocking: { experimental: 2, standard: 4, production: 6 },
  nested: { experimental: 4, standard: 8, production: 12 },
}

/** Remediation attempts per finding, by mode. */
export const FINDING_REMEDY: Record<DeliveryMode, number> = { experimental: 2, standard: 2, production: 3 }

export const SCALE: Record<BudgetScale, number> = { tight: 0.5, default: 1, generous: 2 }

const scaled = (base: number, scale: BudgetScale): number => Math.max(1, Math.ceil(base * (SCALE[scale] ?? 1)))
const times = (grants: number | undefined): number => 1 + Math.max(0, grants ?? 0)

/** Task budget limit: max(1, ceil(base x scale)) x (1 + grants[name]). */
export function limitOf(
  mode: DeliveryMode,
  scale: BudgetScale,
  name: BudgetName,
  grants?: Partial<Record<BudgetName, number>> | null,
): number {
  return scaled(BUDGETS[name][mode], scale) * times(grants?.[name])
}

/** Remediation attempts one finding may take: max(1, ceil(base x scale)) x (1 + finding grants). */
export function findingRemedyLimit(mode: DeliveryMode, scale: BudgetScale, findingGrants?: number): number {
  return scaled(FINDING_REMEDY[mode], scale) * times(findingGrants)
}

export const STATE_ORDER: readonly DeliveryState[] = ['none', 'implemented', 'buildable', 'safe-to-run', 'validated', 'production-ready']

/** The state a task must reach to be done in a mode. */
export function requiredState(mode: DeliveryMode): DeliveryState {
  return mode === 'production' ? 'production-ready' : mode === 'standard' ? 'validated' : 'safe-to-run'
}

/** True when state `a` is at or past state `b`. */
export function atLeast(a: DeliveryState, b: DeliveryState): boolean {
  return STATE_ORDER.indexOf(a) >= STATE_ORDER.indexOf(b)
}

const ID_CAP = 6

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

/** Ids joined by ", ", at most 6 then `+k`; `empty` when none. */
function idList(ids: readonly string[], empty: string): string {
  if (ids.length === 0) return empty
  const shown = ids.slice(0, ID_CAP).join(', ')
  return ids.length > ID_CAP ? `${shown} +${ids.length - ID_CAP}` : shown
}

export type ProgressInput = {
  task: string // task id
  done: number // units finished successfully
  total: number // all units of the task
  running: readonly string[] // ids of units running now
  blockers: readonly string[] // open blocking finding ids and units held by them
  missing: readonly string[] // what is still needed to deliver (deliveryReport.missing)
}

export const PROGRESS_MAX = 300

/** `${t}: done d/n · running ids|none · blockers ids|none · to deliver: missing|nothing`, at most 300 characters. */
export function progressLine(i: ProgressInput): string {
  const head = `${i.task}: done ${i.done}/${i.total} · running ${idList(i.running, 'none')} · blockers ${idList(i.blockers, 'none')} · to deliver: `
  const missing = i.missing.length ? i.missing.join('; ') : 'nothing'
  return cut(head + missing, PROGRESS_MAX)
}

export type CompactionInput = {
  task?: string // the open task's id; absent or empty = no task open
  phase: string // its phase
  mode: DeliveryMode // its delivery mode
  state: DeliveryState // its derived delivery state
  required?: DeliveryState // state the mode needs (default requiredState(mode))
  missing?: readonly string[] // what is still needed (deliveryReport.missing)
  units?: { done?: readonly string[]; running?: readonly string[]; ready?: readonly string[]; blocked?: readonly string[] } // unit ids by status
  findings?: ReadonlyArray<{ id: string; class: string; cause?: string; decision?: string }> // open findings
  budgets?: Partial<Record<BudgetName, { used: number; limit: number }>> // used/limit per budget
  objective?: string // the approved objective
  others?: ReadonlyArray<{ task: string; phase: string; state: DeliveryState }> // other open tasks
  stateMdPath?: string // where the detail lives
}

export const COMPACTION_MAX = 900

/** The message inserted after a compaction summary; '' when no task is open. At most 900 characters. */
export function compactionText(i: CompactionInput): string {
  if (!i.task) return ''
  const required = i.required ?? requiredState(i.mode)
  const lines: string[] = [
    `Flowestra state after compaction (from the board${i.stateMdPath ? `; detail in ${i.stateMdPath}` : ''}):`,
  ]
  const miss = i.missing?.length ? i.missing.join('; ') : ''
  lines.push(`task ${i.task} · ${i.phase} · ${i.mode} mode · ${i.state}, done needs ${required}${miss ? ` (missing: ${miss})` : ''}`)

  const u = i.units
  const parts = (['done', 'running', 'ready', 'blocked'] as const)
    .filter((k) => u?.[k]?.length)
    .map((k) => `${k} ${idList(u![k]!, '')}`)
  if (parts.length) lines.push(`units: ${parts.join(' · ')}`)

  if (i.findings?.length) {
    const shown = i.findings.slice(0, ID_CAP).map((f) => `${f.id} ${f.class}${f.cause ? ` ${f.cause}` : ''}${f.decision ? ` ${f.decision}` : ''}`)
    const more = i.findings.length > ID_CAP ? `; +${i.findings.length - ID_CAP}` : ''
    lines.push(`open findings: ${shown.join('; ')}${more}`)
  }

  const bud = BUDGET_NAMES.filter((n) => i.budgets?.[n]).map((n) => `${n} ${i.budgets![n]!.used}/${i.budgets![n]!.limit}`)
  if (bud.length) lines.push(`budgets: ${bud.join(' · ')}`)

  const others = (i.others ?? []).slice(0, ID_CAP).map((o) => `${o.task} (${o.phase}, ${o.state})`)
  const othersLine = others.length
    ? `other open tasks: ${others.join('; ')}${(i.others?.length ?? 0) > ID_CAP ? `; +${i.others!.length - ID_CAP}` : ''}`
    : ''

  // The objective takes whatever room is left, so the cap never cuts ids or numbers.
  const objective = i.objective?.trim().replace(/\s+/g, ' ')
  const fixed = [...lines, ...(othersLine ? [othersLine] : [])]
  if (objective) {
    const room = COMPACTION_MAX - (fixed.join('\n').length + 1) - 'objective: '.length - 1
    if (room >= 20) lines.push(`objective: ${cut(objective, room)}`)
  }
  if (othersLine) lines.push(othersLine)
  return cut(lines.join('\n'), COMPACTION_MAX)
}
