import { describe, expect, test } from 'claude-code/testing'

import { DISCIPLINE_CHECKS, DISCIPLINE_COMM, DISCIPLINE_DELIVERY, DISCIPLINE_FINDINGS, DISCIPLINE_PROGRESS, communicationMode, disciplineSection, nestedDepthOf } from './comms'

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

describe('disciplineSection with a delivery mode', () => {
  const modes = ['experimental', 'standard', 'production'] as const
  for (const d of modes) {
    for (const c of ['concise', 'normal', 'verbose'] as const) {
      test(`${d} x ${c}: D1 + delivery text + D3, D5 only in concise`, () => {
        const s = disciplineSection(c, d)
        expect(s.id).toBe('flowestra:discipline')
        expect(s.text).toBe(
          `${DISCIPLINE_FINDINGS}\n\n${DISCIPLINE_DELIVERY[d]}\n\n${DISCIPLINE_COMM[c]}${c === 'concise' ? DISCIPLINE_PROGRESS : ''}`,
        )
        expect(s.text.includes('Routine progress is four items')).toBe(c === 'concise')
        expect(s.text.includes(DISCIPLINE_CHECKS)).toBe(false)
        expect(s.text.includes('check targeted, proves build and critical')).toBe(d !== 'production')
      })
    }
  }
  test('verbatim texts', () => {
    expect(DISCIPLINE_DELIVERY.production).toBe(
      "Delivery (production): build the whole approved spec, then validate at integration boundaries. Done means production-ready: validated plus an accepted release check, the repository's release gates, documentation, performance and the reviews the risk justifies. Run long checks in the background while independent units go on. A spent budget ends in a decision (deliver, defer, isolate or escalate), never in more research.",
    )
    expect(DISCIPLINE_DELIVERY.experimental).toContain('Done means safe-to-run: built, critical correctness and safety checks accepted, run instructions with their feature flags and the limits left recorded; no production-level validation unless the user raises the mode. A writing unit')
    expect(DISCIPLINE_DELIVERY.standard).toContain('Done means validated: safe-to-run plus accepted integration and regression checks, with material defects fixed; no production-level validation')
  })
  test('no delivery is the 0.18.0 text', () => {
    expect(disciplineSection('concise', undefined).text).toBe(disciplineSection('concise').text)
  })
})
