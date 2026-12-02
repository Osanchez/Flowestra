import { describe, expect, test } from 'claude-code/testing'

import { BOARD_PROMPT_SECTION_TEXT, BOARD_TOOL_DESCRIPTION, BOARD_TOOL_SCHEMA } from './board'
import { disciplineSection } from './comms'
import { routingPolicySection } from './policy'
import { injectedParts } from './report'
import { WORKFLOW_ROLE_TEXT, workflowText } from './workflow'

const BASELINE_0_17_3 = 6_933 + 827 + 8_210 + 6_146

describe('injectedParts', () => {
  test('full: the lengths of the four source texts', () => {
    expect(injectedParts('full', '')).toEqual([
      { name: 'workflow', chars: workflowText('full').length },
      { name: 'board', chars: BOARD_PROMPT_SECTION_TEXT.length },
      { name: 'routing policy', chars: routingPolicySection('').text.length },
      { name: 'AgentBoard tool', chars: BOARD_TOOL_DESCRIPTION.length + JSON.stringify(BOARD_TOOL_SCHEMA).length },
    ])
  })

  test('light uses the role text; the note is part of the policy section', () => {
    expect(injectedParts('light', '')[0]).toEqual({ name: 'workflow', chars: WORKFLOW_ROLE_TEXT.length })
    const plain = injectedParts('full', '')[2] as { chars: number }
    const noted = injectedParts('full', 'Haiku work runs on Sonnet.')[2] as { chars: number }
    expect(noted.chars).toBe(plain.chars + 2 + 'Haiku work runs on Sonnet.'.length)
  })

  test('0.18.0: with a communication mode a discipline part follows the routing policy', () => {
    const parts = injectedParts('full', '', 'concise')
    expect(parts.map(p => p.name)).toEqual(['workflow', 'board', 'routing policy', 'discipline', 'AgentBoard tool'])
    expect(parts[3]).toEqual({ name: 'discipline', chars: disciplineSection('concise').text.length })
    // without it the four parts are the 0.17.3 ones
    expect(injectedParts('full', '').map(p => p.name)).toEqual(['workflow', 'board', 'routing policy', 'AgentBoard tool'])
  })

  test('0.18.0 ceiling: the lead prompt grows by at most 3,200 characters over 0.17.3 (both numbers pinned)', () => {
    const total = (parts: { chars: number }[]) => parts.reduce((n, p) => n + p.chars, 0)
    // 0.17.3 baseline: workflow 6,933 + board 827 + routing policy 8,210 + AgentBoard tool 6,146
    expect(BASELINE_0_17_3).toBe(22_116)
    const now = total(injectedParts('full', '', 'concise'))
    expect(now).toBe(25_282)
    expect(now).toBeLessThanOrEqual(BASELINE_0_17_3 + 3_200) // 25,316: the ceiling; trim the schema text, never this number
  })
})
