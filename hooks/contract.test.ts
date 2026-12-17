import { describe, expect, test } from 'claude-code/testing'

import { assignmentBlock, missingSections } from './contract'

describe('missingSections', () => {
  test('a heading line may combine sections (0.20.0, B4)', () => {
    expect(missingSections('TASK\nx\nSCOPE: y\nACCEPTANCE / CHECK: z\nSTOP WHEN: s')).toEqual([])
    expect(missingSections('TASK & SCOPE\nx\n**Acceptance, Check**\nz\nStop when: s')).toEqual([])
    expect(missingSections('TASK\nSCOPE\nACCEPTANCE + CHECK and STOP WHEN: all')).toEqual([])
  })
  test('prose naming sections does not count as a heading', () => {
    expect(missingSections('TASK\nSCOPE: y\nRun it, then the tests and check: soon\nSTOP WHEN: s')).toEqual(['ACCEPTANCE', 'CHECK'])
    expect(missingSections('TASK: a\nSCOPE: b\nACCEPTANCE: c\nSTOP WHEN: the acceptance / check passes')).toEqual(['CHECK'])
  })
  test('plain headings', () => {
    expect(missingSections('TASK\nx\nSCOPE: y\nACCEPTANCE: z\nCHECK: c\nSTOP WHEN: s')).toEqual([])
  })
  test('bold, markdown heading and bullet forms, any case', () => {
    expect(missingSections('**TASK:** a\n## Scope\n- check: x\n> **Stop when** done\n### Acceptance criteria')).toEqual([])
  })
  test('ACCEPTANCE aliases', () => {
    for (const h of ['ACCEPTANCE', 'Acceptance criteria', 'TARGETS', 'DELIVERABLE', 'Deliverables']) {
      expect(missingSections(`TASK\nSCOPE\n${h}:\nCHECK\nSTOP WHEN`)).toEqual([])
    }
  })
  test('reports the missing ones in the fixed order', () => {
    expect(missingSections('')).toEqual(['TASK', 'SCOPE', 'ACCEPTANCE', 'CHECK', 'STOP WHEN'])
    expect(missingSections('STOP WHEN: x\nTASK: y')).toEqual(['SCOPE', 'ACCEPTANCE', 'CHECK'])
  })
  test('a word that only starts with a name is not a heading', () => {
    expect(missingSections('TASKS: a\nSCOPED\nCHECKED it\nTARGETED')).toEqual(['TASK', 'SCOPE', 'ACCEPTANCE', 'CHECK', 'STOP WHEN'])
  })
  test('any non-alphanumeric character after the name counts', () => {
    expect(missingSections("TASK - x\nSCOPE (including what is out)\nACCEPTANCE CRITERIA (from x)\nCHECK\nSTOP WHEN - done")).toEqual([])
    expect(missingSections('Task - build it')).not.toContain('TASK')
    expect(missingSections('TASKS\nChecked it')).toEqual(['TASK', 'SCOPE', 'ACCEPTANCE', 'CHECK', 'STOP WHEN'])
  })
  test('a heading must start the line', () => {
    expect(missingSections('do the TASK: now')).toContain('TASK')
  })
})

describe('assignmentBlock', () => {
  test('null for a plain, non-nested unit', () => {
    expect(assignmentBlock({ unitId: 'u1', tier: 'sonnet' })).toBeNull()
    expect(assignmentBlock({ unitId: 'u1', taskId: 't', tier: 'sonnet', resource: [] })).toBeNull()
  })
  test('check only', () => {
    expect(assignmentBlock({ unitId: 'u1', taskId: 't1', tier: 'sonnet', check: 'targeted' })).toBe(
      [
        'Assignment (set by Flowestra; your brief follows)',
        'unit: u1 · task: t1 · parent: orchestrator',
        'scope: as your brief states',
        'delegation: not permitted',
        'check: targeted: report its result exactly; never call it passed before it has finished',
      ].join('\n'),
    )
  })
  test('every field, not nested', () => {
    const b = assignmentBlock({
      unitId: 'u2',
      tier: 'opus',
      check: 'full',
      resource: ['gpu', 'port 80'],
      budget: { minutes: 20, attempts: 2, tokens: 5000 },
      delegate: { workers: 3, depth: 2 },
      investigate: { finding: 'f1', question: 'why?', value: 'high', stopWhen: 'found', criterion: 'AC2' },
    })!
    expect(b.split('\n')).toEqual([
      'Assignment (set by Flowestra; your brief follows)',
      'unit: u2 · task: none · parent: orchestrator',
      'scope: as your brief states',
      'delegation: permitted: at most 3 nested worker(s) in all, 2 level(s) below you; flowestra:<tier>-worker types at or below opus',
      'budget: 20 minutes · 2 attempts · 5000 tokens',
      'check: full: report its result exactly; never call it passed before it has finished',
      'resources: gpu, port 80: only you use them while you run',
      'investigation: finding f1: why? · worth: high · affects: AC2 · stop when: found; when the budget is spent, stop and report the finding unresolved',
    ])
  })
  test('budget lists only what is present; delegate depth defaults to 1', () => {
    const b = assignmentBlock({ unitId: 'u', tier: 'sonnet', budget: { attempts: 3 }, delegate: { workers: 1 } })!
    expect(b).toContain('budget: 3 attempts')
    expect(b).not.toContain('minutes')
    expect(b).toContain('1 level(s) below you')
  })
  test('nested spawn always gets a block', () => {
    const b = assignmentBlock({
      unitId: 'u3',
      taskId: 't',
      tier: 'haiku',
      budget: { minutes: 10 },
      nested: { parentId: 'a7', rootId: 'u1', minutesLeft: 6 },
    })!
    expect(b).toContain('unit: u3 · task: t · parent: agent a7 (unit u1)')
    expect(b).toContain('scope: inherited from unit u1; do not widen it')
    expect(b).toContain('budget: 10 minutes (shared with unit u1; 6 minutes left)')
    expect(assignmentBlock({ unitId: 'u3', tier: 'haiku', nested: { parentId: 'a7', rootId: 'u1' } })).not.toBeNull()
  })
  test('no investigation, resources or check lines when absent', () => {
    const b = assignmentBlock({ unitId: 'u', tier: 'sonnet', delegate: { workers: 2 } })!
    expect(b).not.toContain('investigation')
    expect(b).not.toContain('resources')
    expect(b).not.toContain('check:')
    expect(b).not.toContain('budget')
  })
})
