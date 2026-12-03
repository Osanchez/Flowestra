import { describe, expect, test } from 'claude-code/testing'

import {
  BUDGETS,
  BUDGET_NAMES,
  STATE_ORDER,
  atLeast,
  budgetScaleOf,
  compactionText,
  deliveryModeOf,
  findingRemedyLimit,
  limitOf,
  progressLine,
  requiredState,
} from './delivery'

const MODES = ['experimental', 'standard', 'production'] as const
const SCALES = ['tight', 'default', 'generous'] as const
const MUL = { tight: 0.5, default: 1, generous: 2 }

describe('parsers', () => {
  test('deliveryModeOf defaults to experimental', () => {
    expect(deliveryModeOf({ deliveryMode: 'standard' })).toBe('standard')
    expect(deliveryModeOf({ deliveryMode: 'production' })).toBe('production')
    expect(deliveryModeOf({ deliveryMode: 'experimental' })).toBe('experimental')
    expect(deliveryModeOf({ deliveryMode: 'PRODUCTION' })).toBe('experimental')
    expect(deliveryModeOf({ deliveryMode: 3 })).toBe('experimental')
    expect(deliveryModeOf({})).toBe('experimental')
    expect(deliveryModeOf(undefined)).toBe('experimental')
    expect(deliveryModeOf(null)).toBe('experimental')
  })
  test('budgetScaleOf defaults to default', () => {
    expect(budgetScaleOf({ deliveryBudgets: 'tight' })).toBe('tight')
    expect(budgetScaleOf({ deliveryBudgets: 'generous' })).toBe('generous')
    expect(budgetScaleOf({ deliveryBudgets: 'default' })).toBe('default')
    expect(budgetScaleOf({ deliveryBudgets: 'huge' })).toBe('default')
    expect(budgetScaleOf({ deliveryBudgets: 1 })).toBe('default')
    expect(budgetScaleOf({})).toBe('default')
    expect(budgetScaleOf(undefined)).toBe('default')
  })
})

describe('limitOf', () => {
  test('follows the formula for every mode, scale and grants; tight is never below 1', () => {
    for (const name of BUDGET_NAMES) {
      for (const mode of MODES) {
        for (const scale of SCALES) {
          for (const g of [0, 1, 2, 5]) {
            const want = Math.max(1, Math.ceil(BUDGETS[name][mode] * MUL[scale])) * (1 + g)
            expect(limitOf(mode, scale, name, { [name]: g })).toBe(want)
            if (g === 0) expect(limitOf(mode, scale, name, { [name]: 0 })).toBeGreaterThanOrEqual(1)
          }
          expect(limitOf(mode, scale, name)).toBe(limitOf(mode, scale, name, {}))
          expect(limitOf(mode, scale, name, { [name === 'reviews' ? 'nested' : 'reviews']: 3 })).toBe(limitOf(mode, scale, name))
        }
      }
    }
  })
  test('table values', () => {
    expect(limitOf('experimental', 'default', 'reviews')).toBe(1)
    expect(limitOf('experimental', 'tight', 'reviews')).toBe(1)
    expect(limitOf('production', 'generous', 'nested')).toBe(24)
    expect(limitOf('standard', 'tight', 'blocking')).toBe(2)
    expect(limitOf('experimental', 'default', 'remediation', { remediation: 1 })).toBe(6)
  })
})

describe('findingRemedyLimit', () => {
  test('base 2/2/3 scaled, grants multiply, never below 1', () => {
    expect(findingRemedyLimit('experimental', 'default')).toBe(2)
    expect(findingRemedyLimit('standard', 'default')).toBe(2)
    expect(findingRemedyLimit('production', 'default')).toBe(3)
    expect(findingRemedyLimit('experimental', 'tight')).toBe(1)
    expect(findingRemedyLimit('production', 'tight')).toBe(2)
    expect(findingRemedyLimit('production', 'generous')).toBe(6)
    expect(findingRemedyLimit('experimental', 'default', 1)).toBe(4)
    expect(findingRemedyLimit('experimental', 'tight', 2)).toBe(3)
  })
})

describe('requiredState and atLeast', () => {
  test('requiredState by mode', () => {
    expect(requiredState('experimental')).toBe('safe-to-run')
    expect(requiredState('standard')).toBe('validated')
    expect(requiredState('production')).toBe('production-ready')
  })
  test('atLeast follows STATE_ORDER', () => {
    expect(STATE_ORDER).toEqual(['none', 'implemented', 'buildable', 'safe-to-run', 'validated', 'production-ready'])
    for (let a = 0; a < STATE_ORDER.length; a++) {
      for (let b = 0; b < STATE_ORDER.length; b++) expect(atLeast(STATE_ORDER[a]!, STATE_ORDER[b]!)).toBe(a >= b)
    }
  })
})

describe('progressLine', () => {
  test('four items, none and nothing when empty', () => {
    expect(progressLine({ task: 't1', done: 2, total: 5, running: ['a', 'b'], blockers: ['f1'], missing: ['an accepted build check', 'run instructions'] })).toBe(
      't1: done 2/5 · running a, b · blockers f1 · to deliver: an accepted build check; run instructions',
    )
    expect(progressLine({ task: 't1', done: 5, total: 5, running: [], blockers: [], missing: [] })).toBe(
      't1: done 5/5 · running none · blockers none · to deliver: nothing',
    )
  })
  test('id lists are cut to 6 plus +k', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `u${i + 1}`)
    const line = progressLine({ task: 't', done: 0, total: 9, running: ids, blockers: ids.slice(0, 6), missing: [] })
    expect(line).toContain('running u1, u2, u3, u4, u5, u6 +3 ·')
    expect(line).toContain('blockers u1, u2, u3, u4, u5, u6 ·')
    expect(line).not.toContain('u7')
  })
  test('at most 300 characters', () => {
    const line = progressLine({ task: 't', done: 0, total: 1, running: [], blockers: [], missing: Array.from({ length: 40 }, () => 'implementation units alpha-beta') })
    expect(line.length).toBeLessThanOrEqual(300)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('compactionText', () => {
  const full = {
    task: 'ship',
    phase: 'executing',
    mode: 'standard' as const,
    state: 'buildable' as const,
    missing: ['an accepted critical check', 'run instructions'],
    units: { done: ['a'], running: ['b'], ready: ['c', 'd'], blocked: ['e'] },
    findings: [{ id: 'f1', class: 'blocking', cause: 'introduced', decision: 'defer' }, { id: 'f2', class: 'relevant' }],
    budgets: { investigations: { used: 1, limit: 4 }, reviews: { used: 0, limit: 2 }, nested: { used: 3, limit: 8 } },
    objective: 'Make delivery faster',
    others: [{ task: 'old', phase: 'planning', state: 'none' as const }],
    stateMdPath: '.flowestra/state.md',
  }
  test('layout', () => {
    expect(compactionText(full)).toBe(
      [
        'Flowestra state after compaction (from the board; detail in .flowestra/state.md):',
        'task ship · executing · standard mode · buildable, done needs validated (missing: an accepted critical check; run instructions)',
        'units: done a · running b · ready c, d · blocked e',
        'open findings: f1 blocking introduced defer; f2 relevant',
        'budgets: investigations 1/4 · reviews 0/2 · nested 3/8',
        'objective: Make delivery faster',
        'other open tasks: old (planning, none)',
      ].join('\n'),
    )
  })
  test('leaves out lines without content', () => {
    const t = compactionText({ task: 'ship', phase: 'planning', mode: 'experimental', state: 'none' })
    expect(t).toBe(
      'Flowestra state after compaction (from the board):\ntask ship · planning · experimental mode · none, done needs safe-to-run',
    )
    const u = compactionText({ ...full, units: { running: ['b'] }, findings: [], budgets: {}, objective: '', others: [] })
    expect(u).toContain('units: running b')
    expect(u).not.toContain('done a')
    expect(u).not.toContain('open findings')
    expect(u).not.toContain('budgets')
    expect(u).not.toContain('objective')
    expect(u).not.toContain('other open tasks')
  })
  test("'' when no task is open", () => {
    expect(compactionText({ ...full, task: undefined })).toBe('')
    expect(compactionText({ ...full, task: '' })).toBe('')
  })
  test('at most 900 characters; the objective gives way, ids stay', () => {
    const t = compactionText({ ...full, objective: 'x'.repeat(5000) })
    expect(t.length).toBeLessThanOrEqual(900)
    expect(t).toContain('other open tasks: old (planning, none)')
    expect(t).toContain('objective: xxx')
    const many = Array.from({ length: 30 }, (_, i) => `unit-number-${i}`)
    const big = compactionText({ ...full, missing: many, units: { done: many, running: many } })
    expect(big.length).toBeLessThanOrEqual(900)
  })
})
