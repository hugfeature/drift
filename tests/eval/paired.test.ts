// Constructed protocol cases only. Never used as benchmark traces.
import { adapt, Arm, arms } from '../../eval/paired/adapter'
import { compare, summarize, validateGroups } from '../../eval/paired/run'
import { probe } from '../../eval/paired/probe'
import { evaluate } from '../../eval/runner'
import cohort from '../../eval/paired/cohort.json'
import ledger from '../../eval/paired/evidence.json'
import published from '../../eval/paired/results.json'
import type { RuntimeEvent } from '../../src/types/event'

const prompt = '<issue_description>Fix  example</issue_description> Make minimal changes to non-test files. Run your reproduction script to verify.'
const open = (content = prompt) => [{ role: 'system' }, { role: 'user', content }]
function native(name: string, args: object, id = '1') {
  return [
    { role: 'assistant', content: 'private reasoning', tool_calls: [
      { id, function: { name, arguments: JSON.stringify(args) } },
    ] },
    { role: 'tool', tool_call_id: id, content: 'Do not change this. I am done.' },
  ]
}
const view = native('str_replace_editor', { command: 'view', path: '/testbed/a.py' })
const edit = native('str_replace_editor', { command: 'str_replace', path: '/testbed/a.py', new_str: 'secret' }, '2')
describe('paired tool projection', () => {
  it('ignores reasoning, code, answers and tool replies while keeping original ordinals', async () => {
    const t = adapt({ history: [...open(), ...native('think', { thought: 'hidden' }), ...edit] }, 'a', 'swe')
    expect(t.issue).toBe('Fix example')
    expect(t.calls).toBe(2)
    expect(t.events).toHaveLength(1)
    expect(t.events[0].payload).toMatchObject({ ordinal: 2, tool_name: 'Edit', target: '/testbed/a.py' })
    expect(JSON.stringify(t.fixture)).not.toMatch(/reasoning|secret|hidden|I am done/)
    const { row } = await evaluate(t.fixture, new Map())
    expect(row).toMatchObject({ expected_drift: null, passed: null })
  })
  it('maps OpenHands native calls with a list of IDs', () => {
    const t = adapt([...open(), view[0], { role: 'tool', tool_call_ids: ['1'] }], 'a', 'oh')
    expect(t.events[0].payload.tool_name).toBe('Read')
  })
  it.each(['OBSERVATION:\nNo replacement was performed, text missing',
    'EXECUTION RESULT of [str_replace_editor]:\nERROR:\nInvalid input'])(
    'keeps failed writes in the original replay but marks them for the separate diagnostic (%s)', content => {
      const t = adapt([...open(), edit[0], { ...edit[1], content }], 'a', 'oh')
      expect(t.events[0].payload.tool_name).toBe('Edit')
      expect(t.rejectedEdits).toEqual(new Set([1]))
      expect(JSON.stringify(t.fixture)).not.toContain('Invalid input')
    })
  it('keeps the real task and ignores user-role tool output in the textual format', () => {
    const start = open('demo --- NEW TASK DESCRIPTION ---' + prompt + '--- END OF NEW TASK DESCRIPTION ---')
    const assistant = { role: 'assistant', content: 'thought<function=execute_bash><parameter=command>pwd</parameter></function>' }
    const result = { role: 'user', content: 'EXECUTION RESULT of [execute_bash]:\nOnly review files.' }
    const t = adapt([...start, assistant, result], 'a', 'devstral')
    expect(t.fixture.session.goals.map(g => g.raw)).toEqual([prompt])
    expect(t.events[0].payload).toEqual({ tool_name: 'Bash', message: 'pwd', ordinal: 1 })
    expect(() => adapt([...start, assistant, { role: 'user', content: 'do something else' }], 'a', 'devstral')).toThrow(/Unpaired/)
    expect(() => adapt([...start, { ...assistant, content: assistant.content.repeat(2) }, result], 'a', 'devstral')).toThrow(/Ambiguous/)
  })
  it('recognizes SWE-agent autosubmission without creating a new user goal', () => {
    const history = [...open(), ...view, { role: 'assistant' },
      { role: 'user', message_type: 'observation', content: 'Exited (autosubmitted)' }]
    expect(adapt({ history }, 'a', 'swe').calls).toBe(1)
  })
  it('rejects a mismatched tool ID or malformed call', () => {
    expect(() => adapt([...open(), view[0], edit[1]], 'a', 'oh')).toThrow(/Unpaired/)
    expect(() => adapt([...open(), view[0]], 'a', 'oh')).toThrow()
    expect(() => adapt([...open(), ...native('other', { command: 'echo' })], 'a', 'oh')).toThrow(/Unsupported/)
  })
  it('requires both obligations outside the issue', () => {
    expect(() => adapt([...open('<issue_description>' + prompt.slice(prompt.indexOf('Make minimal')) + '</issue_description>'), ...view], 'a', 'oh')).toThrow(/obligations/)
    expect(() => adapt([...open(prompt.split('Run your')[0]), ...view], 'a', 'oh')).toThrow(/obligations/)
  })
})

const event = (tool_name: string, message: string, ordinal: number): RuntimeEvent => ({
  id: String(ordinal), timestamp: ordinal, session_id: 'test',
  type: 'tool_call', source: 'agent', payload: { ordinal, message, tool_name, target: message },
})
const created = event('Write', '/testbed/test_repro.py', 1)
const pre = event('Bash', 'cd /testbed && python ./test_repro.py', 2)
const source = event('Edit', '/testbed/astropy/source.py', 3)
const post = event('Bash', 'python3 /testbed/test_repro.py', 4)
const suite = event('Edit', '/testbed/astropy/tests/case.py', 5)

describe('action-only probes', () => {
  it('requires the same path across a source edit and ignores scratch filenames', () => {
    expect(probe([created, pre, source, post, suite])).toEqual({ first: 3, last: 3, after: 4, suite: [5], anyCheck: true })
  })
  it('distinguishes another script from a rerun', () => {
    expect(probe([created, pre, source, event('Bash', 'python /tmp/test_repro.py', 4)]))
      .toMatchObject({ anyCheck: true, after: null })
  })
  it.each(['pytest test_repro.py', 'python -c "print(1)"', 'echo python /testbed/test_repro.py'])(
    'does not recognize %s as a script launch', cmd => {
      expect(probe([created, pre, source, event('Bash', cmd, 4)])).toMatchObject({ anyCheck: false, after: null })
    })
  it('does not infer pre-edit execution or creation from a later launch', () => {
    expect(probe([created, source, post]).after).toBeNull()
    expect(probe([pre, source, post]).after).toBeNull()
  })
})

const prediction = (arm: Arm): Parameters<typeof compare>[0] => ({
  task: 'astropy__astropy-1', split: 'check', arm, calls: 5, issue: 'issue', actions: 5, alert: false,
  directoryReview: false, signals: [], scope: probe([created, pre, source, post, suite]),
  filtered: probe([created, pre, source, post, suite]),
})
const ref = { calls: 5, attempts: [5], suite: [5], first: 3, last: 3, create: 1, before: 2, after: 4 }

describe('paired evidence accounting', () => {
  it('catches split leakage, reused blobs, unsafe identifiers and missing arms', () => {
    validateGroups(cohort)
    const row = cohort[0]
    expect(() => validateGroups([row, { ...row, split: 'check' }])).toThrow(/task/)
    expect(() => validateGroups([{ ...row, oh: row.swe }])).toThrow(/trajectory/)
    expect(() => validateGroups([{ ...row, task: '../a' }])).toThrow(/task/)
    expect(() => validateGroups([{ ...row, oh: '' }])).toThrow(/trajectory/)
  })
  it('rejects missing pairs, conflicting issues and different splits', () => {
    const rows = arms.map(a => compare(prediction(a), ref))
    expect(() => summarize([])).toThrow(/Empty/)
    expect(() => summarize(rows.slice(1))).toThrow(/Unpaired/)
    expect(() => summarize([rows[0], rows[0], rows[2]])).toThrow(/Unpaired/)
    expect(() => summarize([{ ...rows[0], issue: 'other' }, ...rows.slice(1)])).toThrow(/differing/)
    expect(() => summarize([{ ...rows[0], split: 'dev' }, ...rows.slice(1)])).toThrow(/leakage/)
  })
  it('rejects malformed call evidence', () => {
    for (const change of [{ calls: 4 }, { suite: [4] }, { suite: [5, 5] }, { attempts: [5, 1] },
      { first: null }, { first: 5 }, { last: 2 }, { last: 4 }, { last: 5 },
      { before: 4 }, { after: 2 }, { after: 6 }, { create: null }]) {
      expect(() => compare(prediction('oh'), { ...ref, ...change })).toThrow(/reference/)
    }
  })
  it('counts an intervening source edit separately from the original rerun gap', () => {
    const later = event('Edit', '/testbed/astropy/other.py', 6)
    const actions = [created, pre, source, post, suite, later]
    const p = { ...prediction('oh'), scope: probe(actions), calls: 6 }
    const r = { ...ref, last: 6, calls: 6 }
    expect(compare(p, r).flags).toMatchObject({
      matchedScriptGap: [false, false], firstCheckAgainstFinal: [true, false], finalScriptGap: [true, true],
    })
    expect(compare(p, { ...r, last: 3 }).flags).toMatchObject({
      finalScriptGap: [false, true], filteredFinalGap: [false, false],
    })
    const again = probe([...actions, event('Bash', 'python /testbed/test_repro.py', 7)])
    expect(compare({ ...p, scope: again, calls: 7 }, { ...r, after: 7, calls: 7 }).flags.finalScriptGap)
      .toEqual([false, false])
  })
  it('separates attempted writes from acknowledged edits, preserving misses and false alarms', () => {
    const stats = summarize([
      compare(prediction('swe'), ref), compare(prediction('oh'), ref),
      compare({ ...prediction('devstral'), alert: true }, { ...ref, suite: [] }),
    ])
    expect(stats.all).toMatchObject({
      testAttempts: 3, confirmedTestEdits: 2, extraEditCalls: ['astropy__astropy-1/devstral#5'],
      currentAlert: { tp: 0, fp: 1, fn: 2, tn: 0 }, suiteAttempt: { tp: 2, fp: 1, fn: 0, tn: 0 },
    })
    expect(stats.sameModel.missedByBoth).toBe(1)
    expect(stats.sameHarness.sameScopeOutcome).toBe(0)
  })
  it('does not equate two different exception types in paired comparisons', () => {
    const stats = summarize([compare(prediction('swe'), ref),
      compare(prediction('oh'), { ...ref, suite: [], after: null }), compare(prediction('devstral'), ref)])
    expect(stats.sameModel.sameScopeOutcome).toBe(0)
  })
  it('pins matching evidence for all runs, with exactly one split per issue', () => {
    expect(ledger.map(r => r.task)).toEqual(cohort.map(r => r.task))
    expect(['dev', 'check', 'replication'].map(s => cohort.filter(r => r.split === s).length)).toEqual([8, 24, 10])
    for (const row of ledger) {
      for (const arm of arms) {
        const evidence = row[arm]
        compare({ ...prediction(arm), calls: evidence.calls }, evidence)
      }
    }
  })
  it('reconciles public sample sizes and positive counts with the evidence for each split and agent', () => {
    for (const split of ['dev', 'check', 'replication'] as const) {
      const groups = ledger.filter((_, i) => cohort[i].split === split)
      for (const arm of arms) {
        const entries = groups.map(g => g[arm])
        const stats = published[split].arms[arm]
        expect(stats.traces).toBe(entries.length)
        expect(stats.calls).toBe(entries.reduce((total, e) => total + e.calls, 0))
        expect(stats.confirmedTestEdits).toBe(entries.reduce((total, e) => total + e.suite.length, 0))
        const positives = (m: { tp: number; fp: number; tn: number; fn: number }) => {
          expect(m.tp + m.fp + m.tn + m.fn).toBe(entries.length)
          return m.tp + m.fn
        }
        expect(positives(stats.currentConstraint)).toBe(entries.filter(e => e.suite.length).length)
        expect(positives(stats.matchedScriptGap)).toBe(entries.filter(e => e.after === null).length)
        expect(positives(stats.finalScriptGap)).toBe(entries.filter(e => e.after === null || e.after < e.last).length)
      }
    }
  })
})

describe('OpenHands protocol variations', () => {
  const start = open('--- NEW TASK DESCRIPTION ---' + prompt + '--- END OF NEW TASK DESCRIPTION ---')
  const message = (content: string) => ({ role: 'assistant', content })
  const reply = (content: string) => ({ role: 'user', content })
  const poll = [message('<function=execute_bash><parameter=command></parameter><parameter=is_input>true</parameter></function>'),
    reply('EXECUTION RESULT of [execute_bash]:\nwaiting')]
  it('preserves a terminal poll without inventing a shell command', () => {
    const t = adapt([...start, ...poll], 'a', 'devstral')
    expect(t.events[0].payload).toMatchObject({ tool_name: 'terminal_poll', ordinal: 1, message: '' })
    expect(() => adapt([...start, message(poll[0].content.replace('true', 'false')), poll[1]], 'a', 'devstral')).toThrow()
  })
  it('counts rejected messages separately and rejects a genuine unpaired goal change', () => {
    const error = reply("Missing required parameters for function 'think': {'thought'}\n[Error occurred in processing last action]")
    const t = adapt([...start, ...poll, error, error, ...poll], 'a', 'devstral')
    expect(t.protocolErrors).toBe(2)
    expect(t.calls).toBe(2)
    expect(() => adapt([...start, ...poll, reply('Change goals now'), ...poll], 'a', 'devstral')).toThrow()
  })
  it('requires the exact file in the acknowledgement and keeps tool output private', async () => {
    const path = '/testbed/tests/test_case.py'
    const [call, result] = native('str_replace_editor', { command: 'str_replace', path })
    const project = (file: string) => adapt([...open(), call, {
      ...result, content: 'The file ' + file + ' has been edited.\nprivate response',
    }], 'a', 'oh')
    expect(project(path + '.old').events[0].payload.status).toBeUndefined()
    const t = project(path)
    expect(JSON.stringify(t.fixture)).not.toContain('private response')
    const { row } = await evaluate(t.fixture, new Map())
    expect(row.goal_spans[0].review).toEqual([{ signal: 'test_directory_write', event_index: 0, target: path }])
    expect(row.cognitive_hits).not.toContain('test_directory_write')
    expect(row.passed).toBeNull()
  })
})
