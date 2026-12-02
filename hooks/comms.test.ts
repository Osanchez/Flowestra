import { describe, expect, test } from 'claude-code/testing'

import { DISCIPLINE_CHECKS, DISCIPLINE_COMM, DISCIPLINE_FINDINGS, communicationMode, disciplineSection, nestedDepthOf } from './comms'

describe('communicationMode', () => {
  test('accepts the three modes, anything else is concise', () => {
    expect(communicationMode({ communication: 'normal' })).toBe('normal')
    expect(communicationMode({ communication: 'verbose' })).toBe('verbose')
    expect(communicationMode({ communication: 'concise' })).toBe('concise')
    expect(communicationMode({ communication: 'LOUD' })).toBe('concise')
    expect(communicationMode({ communication: 3 })).toBe('concise')
    expect(communicationMode({})).toBe('concise')
    expect(communicationMode(undefined)).toBe('concise')
    expect(communicationMode(null)).toBe('concise')
  })
})

describe('nestedDepthOf', () => {
  test('1, 2, 3 as string or number, anything else is 1', () => {
    expect(nestedDepthOf({ nestedDepth: '2' })).toBe(2)
    expect(nestedDepthOf({ nestedDepth: '3' })).toBe(3)
    expect(nestedDepthOf({ nestedDepth: 3 })).toBe(3)
    expect(nestedDepthOf({ nestedDepth: '1' })).toBe(1)
    expect(nestedDepthOf({ nestedDepth: '4' })).toBe(1)
    expect(nestedDepthOf({ nestedDepth: 0 })).toBe(1)
    expect(nestedDepthOf({})).toBe(1)
    expect(nestedDepthOf(undefined)).toBe(1)
  })
})

describe('disciplineSection', () => {
  test('id, scope and the text D1 + D2 + D3', () => {
    for (const mode of ['concise', 'normal', 'verbose'] as const) {
      const s = disciplineSection(mode)
      expect(s.id).toBe('flowestra:discipline')
      expect(s.scope).toBe('session')
      expect(s.text).toBe(`${DISCIPLINE_FINDINGS}\n\n${DISCIPLINE_CHECKS}\n\n${DISCIPLINE_COMM[mode]}`)
    }
  })
  test('verbatim openings', () => {
    expect(DISCIPLINE_FINDINGS.startsWith('Findings: record each material finding with AgentBoard findings;')).toBe(true)
    expect(DISCIPLINE_CHECKS.startsWith('Checks: run the smallest check that settles the question,')).toBe(true)
    expect(DISCIPLINE_COMM.concise.startsWith('Communication (concise): results over narration.')).toBe(true)
    expect(DISCIPLINE_COMM.normal).toBe(
      'Communication (normal): lead with results and keep progress notes short. Workers omit empty report sections; that is not a schema break. Never shorten critical errors, safety information or unresolved correctness concerns.',
    )
    expect(DISCIPLINE_COMM.verbose).toBe(
      'Communication (verbose): explain progress and reasoning as you go. Never shorten critical errors, safety information or unresolved correctness concerns.',
    )
  })
})
