// Communication discipline (0.18.0): the parsers of the `communication` and `nestedDepth` settings and the
// `flowestra:discipline` prompt section (D1-D3). Pure; type-only imports.

import type { PluginOptions, PromptComposeSection } from 'claude-code'
import type { CommMode } from '../types'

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

export function disciplineSection(comm: CommMode): PromptComposeSection {
  return {
    id: 'flowestra:discipline',
    text: `${DISCIPLINE_FINDINGS}\n\n${DISCIPLINE_CHECKS}\n\n${DISCIPLINE_COMM[comm]}`,
    scope: 'session',
  }
}
