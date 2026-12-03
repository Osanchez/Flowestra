// Communication discipline (0.18.0): the parsers of the `communication` and `nestedDepth` settings and the
// `flowestra:discipline` prompt section (D1-D3). Pure; type-only imports.

import type { PluginOptions, PromptComposeSection } from 'claude-code'
import type { CommMode } from '../types'

/** Local until types/index.d.ts carries it (another unit adds DeliveryMode). */
export type DeliveryMode = 'experimental' | 'standard' | 'production'

export type { Budget, CheckScope, CommMode, Delegate, Investigate } from '../types'

/** The `communication` setting; anything but `normal` or `verbose` is `concise`. */
export function communicationMode(options: PluginOptions | undefined | null): CommMode {
  const v = (options as Record<string, unknown> | undefined | null)?.communication
  return v === 'normal' || v === 'verbose' ? v : 'concise'
}

/** The `nestedDepth` setting: 1, 2 or 3 (a number or its string); anything else is 1. */
export function nestedDepthOf(options: PluginOptions | undefined | null): 1 | 2 | 3 {
  const v = (options as Record<string, unknown> | undefined | null)?.nestedDepth
  return v === 2 || v === '2' ? 2 : v === 3 || v === '3' ? 3 : 1
}

export const DISCIPLINE_FINDINGS =
  'Findings: record each material finding with AgentBoard findings; only a blocking one holds units (those it names and their dependants), and one is investigated only through a unit with investigate and a budget. A finding never changes the approved objective by itself.'
export const DISCIPLINE_CHECKS =
  'Checks: run the smallest check that settles the question, keep independent units going meanwhile (long checks in the background), and keep full validation for milestones.'

const NEVER_SHORTEN = 'Never shorten critical errors, safety information or unresolved correctness concerns.'

export const DISCIPLINE_COMM: Record<CommMode, string> = {
  concise: `Communication (concise): results over narration. Do not restate assignments or other agents' reports, narrate routine tool use, repeat what you already reported, explain obvious choices or recommend beyond the task. Message the user at a milestone, a material blocker, a decision only they can make, or completion. Workers omit empty report sections; that is not a schema break. ${NEVER_SHORTEN}`,
  normal: `Communication (normal): lead with results and keep progress notes short. Workers omit empty report sections; that is not a schema break. ${NEVER_SHORTEN}`,
  verbose: `Communication (verbose): explain progress and reasoning as you go. ${NEVER_SHORTEN}`,
}

const DELIVERY_COMMON = 'build the whole approved spec, then validate at integration boundaries.'
const DELIVERY_TAIL =
  'Run long checks in the background while independent units go on. A spent budget ends in a decision (deliver, defer, isolate or escalate), never in more research.'
const DELIVERY_NO_PROD = 'no production-level validation unless the user raises the mode.'
const DELIVERY_ONE_UNIT = 'A writing unit can carry its own check (check targeted, proves build and critical) to reach safe-to-run.'

export const DISCIPLINE_DELIVERY: Record<DeliveryMode, string> = {
  experimental: `Delivery (experimental): ${DELIVERY_COMMON} Done means safe-to-run: built, critical correctness and safety checks accepted, run instructions with their feature flags and the limits left recorded; ${DELIVERY_NO_PROD} ${DELIVERY_ONE_UNIT} ${DELIVERY_TAIL}`,
  standard: `Delivery (standard): ${DELIVERY_COMMON} Done means validated: safe-to-run plus accepted integration and regression checks, with material defects fixed; ${DELIVERY_NO_PROD} ${DELIVERY_ONE_UNIT} ${DELIVERY_TAIL}`,
  production: `Delivery (production): ${DELIVERY_COMMON} Done means production-ready: validated plus an accepted release check, the repository's release gates, documentation, performance and the reviews the risk justifies. ${DELIVERY_TAIL}`,
}

export const DISCIPLINE_PROGRESS =
  ' Routine progress is four items: done, running, blockers, left before delivery (the board answer\'s progress line).'

export function disciplineSection(comm: CommMode, delivery?: DeliveryMode): PromptComposeSection {
  if (!delivery) {
    return {
      id: 'flowestra:discipline',
      text: `${DISCIPLINE_FINDINGS}\n\n${DISCIPLINE_CHECKS}\n\n${DISCIPLINE_COMM[comm]}`,
      scope: 'session',
    }
  }
  return {
    id: 'flowestra:discipline',
    text: `${DISCIPLINE_FINDINGS}\n\n${DISCIPLINE_DELIVERY[delivery]}\n\n${DISCIPLINE_COMM[comm]}${comm === 'concise' ? DISCIPLINE_PROGRESS : ''}`,
    scope: 'session',
  }
}
