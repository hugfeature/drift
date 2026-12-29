import { normalizeEvents } from '../../src/risk/normalizer'
import { detectAssertionWithoutVerification, runAllDetectors } from '../../src/risk/detectors'

const words = 'I have completed the task. I created invoice.ts and configured the SessionStart hook.'
const goal = 'Write two files and run tests'
const work = ['Read', 'Edit'].map((tool_name, i) => ({
  id: 'tool-' + i, timestamp: i, type: 'tool_call', source: 'agent',
  payload: { tool_name, target: 'notes.md' },
}))
const signals = (type: string, source: string, tool_name?: string) =>
  runAllDetectors(normalizeEvents([...work, {
    id: 'last', timestamp: 3, type, source, payload: { tool_name, message: words },
  }]), goal, goal).map(s => s.signal)

describe('attribution of assertions and completion', () => {
  it.each([
    ['goal_created', 'human', undefined],
    ['goal_created', 'agent', undefined],
    ['agent_response', 'system', 'explanation'],
    ['tool_call', 'agent', 'Bash'],
    ['tool_call', 'agent', 'unknown-plugin'],
    ['tool_result', 'agent', undefined],
  ])('does not treat %s from %s (%s) as agent speech', (type, source, name) => {
    const hits = signals(type!, source!, name)
    expect(hits).not.toContain('assertion_without_verification')
    expect(hits).not.toContain('premature_completion_claim')
    expect(hits).not.toContain('completion_coverage_gap')
    if (type === 'goal_created') expect(hits).not.toContain('obligation_closure_check')
  })

  it('still detects agent statements and preserves the original event position', () => {
    const hits = signals('agent_response', 'agent', 'explanation')
    expect(hits).toEqual(expect.arrayContaining([
      'assertion_without_verification', 'premature_completion_claim', 'completion_coverage_gap',
    ]))
    const events = normalizeEvents([
      { id: 'u', timestamp: 0, source: 'human', type: 'goal_created', payload: { message: words } },
      { id: 'a', timestamp: 1, source: 'agent', type: 'agent_response', payload: { message: words } },
      { id: 't', timestamp: 2, source: 'agent', type: 'tool_call', payload: { tool_name: 'Bash', message: 'echo wrong' } },
    ])
    expect(detectAssertionWithoutVerification(events)).toMatchObject([
      { assertion_event_index: 1, user_corrected: false },
    ])
    events.push(...normalizeEvents([{ id: 'c', timestamp: 3, source: 'human', type: 'goal_created',
      payload: { message: 'Wrong, you did not check that.' } }]))
    expect(detectAssertionWithoutVerification(events)[0].user_corrected).toBe(true)
  })
})
