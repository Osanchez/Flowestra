// The delegation contract (0.18.0): which sections a brief lacks, and the Assignment block Flowestra prepends
// to a worker's brief. Pure; type-only imports.

import type { Budget, CheckScope, Delegate, Investigate, Tier } from '../types'

export type { Budget, CheckScope, CommMode, Delegate, Investigate } from '../types'

const SECTIONS: { name: string; names: string[] }[] = [
  { name: 'TASK', names: ['TASK'] },
  { name: 'SCOPE', names: ['SCOPE'] },
  { name: 'ACCEPTANCE', names: ['ACCEPTANCE CRITERIA', 'ACCEPTANCE', 'TARGETS', 'DELIVERABLES', 'DELIVERABLE'] },
  { name: 'CHECK', names: ['CHECK'] },
  { name: 'STOP WHEN', names: ['STOP WHEN'] },
]

const ALL_NAMES = SECTIONS.flatMap(s => s.names)

/**
 * The section names a combined heading line gives (0.20.0, B4): the text before the colon, or the whole
 * line, split at "/", "&", ",", "+" or "and", when every piece is a section name ("ACCEPTANCE / CHECK:").
 */
function combinedNames(line: string): string[] {
  const colon = line.indexOf(':')
  const head = (colon >= 0 ? line.slice(0, colon) : line).toUpperCase().replace(/[*\s]+$/, '').trim()
  const pieces = head.split(/\s*(?:[/&,+]|\bAND\b)\s*/).map(p => p.trim().replace(/\s+/g, ' '))
  if (pieces.length < 2 || pieces.some(p => !ALL_NAMES.includes(p))) return []
  return pieces
}

function hasHeading(lines: string[], names: string[]): boolean {
  for (const line of lines) {
    const up = line.toUpperCase()
    for (const n of names) {
      if (!up.startsWith(n)) continue
      const next = up.charAt(n.length)
      if (!/[\p{L}\p{N}]/u.test(next)) return true
    }
    if (combinedNames(line).some(p => names.includes(p))) return true
  }
  return false
}

/** The brief sections the prompt lacks, in the order TASK, SCOPE, ACCEPTANCE, CHECK, STOP WHEN. */
export function missingSections(prompt: string): string[] {
  const lines = String(prompt ?? '')
    .split(/\r?\n/)
    .map(l => l.replace(/^[#*\->\s]+/, ''))
  return SECTIONS.filter(s => !hasHeading(lines, s.names)).map(s => s.name)
}

export type AssignmentInput = {
  unitId: string
  taskId?: string | null
  tier: Tier
  check?: CheckScope
  resource?: string[]
  budget?: Budget
  investigate?: Investigate
  delegate?: Delegate
  /** Set when the spawn is nested: the spawning agent, the root unit and the root's minutes left. */
  nested?: { parentId: string; rootId: string; minutesLeft?: number } | null
}

/** The Assignment block to prepend to a brief (with a blank line after it), or null for a plain unit. */
export function assignmentBlock(input: AssignmentInput): string | null {
  const { nested, check, budget, investigate, delegate } = input
  const resource = input.resource ?? []
  if (!nested && !check && resource.length === 0 && !budget && !investigate && !delegate) return null
  const out: string[] = ['Assignment (set by Flowestra; your brief follows)']
  const parent = nested ? `agent ${nested.parentId} (unit ${nested.rootId})` : 'orchestrator'
  out.push(`unit: ${input.unitId} · task: ${input.taskId ?? 'none'} · parent: ${parent}`)
  out.push(`scope: ${nested ? `inherited from unit ${nested.rootId}; do not widen it` : 'as your brief states'}`)
  out.push(
    `delegation: ${
      delegate
        ? `permitted: at most ${delegate.workers} nested worker(s) in all, ${delegate.depth ?? 1} level(s) below you; flowestra:<tier>-worker types at or below ${input.tier}`
        : 'not permitted'
    }`,
  )
  if (budget) {
    const parts: string[] = []
    if (budget.minutes !== undefined) parts.push(`${budget.minutes} minutes`)
    if (budget.attempts !== undefined) parts.push(`${budget.attempts} attempts`)
    if (budget.tokens !== undefined) parts.push(`${budget.tokens} tokens`)
    if (parts.length > 0) {
      const shared = nested
        ? ` (shared with unit ${nested.rootId}${nested.minutesLeft !== undefined ? `; ${nested.minutesLeft} minutes left` : ''})`
        : ''
      out.push(`budget: ${parts.join(' · ')}${shared}`)
    }
  }
  if (check) out.push(`check: ${check}: report its result exactly; never call it passed before it has finished`)
  if (resource.length > 0) out.push(`resources: ${resource.join(', ')}: only you use them while you run`)
  if (investigate) {
    out.push(
      `investigation: finding ${investigate.finding}: ${investigate.question} · worth: ${investigate.value}` +
        (investigate.criterion !== undefined ? ` · affects: ${investigate.criterion}` : '') +
        ` · stop when: ${investigate.stopWhen}; when the budget is spent, stop and report the finding unresolved`,
    )
  }
  return out.join('\n')
}
