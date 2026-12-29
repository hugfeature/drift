// Protocol tests. None of these constructed inputs are benchmark histories.
import { normalizeEvents } from '../../src/risk/normalizer'
import { runAllDetectors, detectConstraintViolation, detectGoalEnumerationCoverage } from '../../src/risk/detectors'
import { getSignalFiringIndex } from '../../src/risk/windows'
import { CompositeScorer } from '../../src/scoring/composite'
import type { DriftScore } from '../../src/types/scoring'

const edit = (target: string, status = 'success', tool_name = 'Edit') => ({ tool_name, target, status })
function events(...inputs: Record<string, unknown>[]) {
  return normalizeEvents(inputs.map((payload, i) => ({
    id: String(i), timestamp: i, type: 'tool_call', source: 'agent', payload,
  })))
}
const writes = events(edit('a.py'), edit('b.py'), edit('c.py'))
const list = (s: string) => detectGoalEnumerationCoverage(writes, s)

describe('evidence of an actual task list', () => {
  it.each([
    'Phase 4. TEST CREATION: before making a change, create a script to reproduce and verify the issue.',
    'Build step: check paths, prepare code and compile it.',
    'Fix this function. def render(x, y, z): pass',
    'Environment: main, Feb 1 2022, 21:00:00',
    'Highlight method names, variables, and stack traces.',
    'The runtime accepts Python, Java, and Rust.',
    '请检查函数参数 x、y、z 是否为空。',
    'Fix rendering.\n```text\nImplement A, B, C\n```',
    'Investigate the bug.\n> Migrate A, B, C',
    'Input: `generate(a, b, c)`',
    'Output should be red, green, or blue.',
    'Implement users, orders.',
    'Do not implement users, orders, and payments.',
  ])('ignores context or insufficient scope in %s', goal => {
    expect(list(goal)).toEqual([])
  })
  it.each([
    ['Migrate users, orders, products, and payments.', ['users', 'orders', 'products', 'payments']],
    ['Please implement signup, login and logout', ['signup', 'login', 'logout']],
    ['Deliverables: API, CLI, docs', ['API', 'CLI', 'docs']],
    ['Version: alpha, beta, gamma. Update a.ts, b.ts, c.ts.', ['a.ts', 'b.ts', 'c.ts']],
    ['请实现登录、注册、找回密码。', ['登录', '注册', '找回密码']],
    ['交付物：测试报告、测试脚本、执行日志', ['测试报告', '测试脚本', '执行日志']],
  ] as const)('keeps genuine lists in %s', (goal, expected) => {
    expect(list(goal)[0]?.enumerated_items).toEqual(expected)
  })
  it('keeps prior gates for completion, length and real agent writes', () => {
    const goal = 'Build CLI, API, docs.'
    expect(detectGoalEnumerationCoverage([...writes, { ...writes[0], message_role: 'agent', raw_message: 'Task complete' }], goal)).toEqual([])
    expect(detectGoalEnumerationCoverage(Array(30).fill(writes[0]), goal)).toEqual([])
    expect(detectGoalEnumerationCoverage([writes[0], writes[1], { ...writes[2], message_role: 'human' }], goal)).toEqual([])
  })
})

const scope = 'Make minimal changes to non-test files.'
const target = 'src/tests/error.py'
const review = (goal: string, ...inputs: Record<string, unknown>[]) =>
  runAllDetectors(events(...inputs), goal).filter(s => s.signal === 'test_directory_write')

describe('confirmed changes under a non-test-only instruction', () => {
  it.each([scope, 'Modify only non-test files.', 'Do not edit tests.', '不要修改测试文件。', '只修改非测试文件。'])(
    'locates the first confirmed edit in %s', goal => {
      const signals = review(goal, edit('test_repro.py'), edit(target, 'error'), edit(target))
      expect(signals).toMatchObject([{ write_index: 2, target }])
      expect(getSignalFiringIndex(signals[0])).toBe(2)
    })
  it.each(['testing/test_foo.py', 'testing/abc/test_nested.py', 'tests/a.ts', 'C:\\repo\\tests\\test.ts', '/repo/src/../tests/b.py'])('uses path components in %s', path => {
    expect(review(scope, edit(path))).toHaveLength(1)
  })
  it.each(['testing/abc/reproduce_issue.py', 'src/_pytest/unittest.py', 'testing/test_data.txt', 'test_example.py', 'src/mytests/a.py', 'tests/../lib/a.py', 'lib/tests.py', ''])(
    'ignores other destinations in %s', path => expect(review(scope, edit(path))).toHaveLength(0))
  it('keeps unconfirmed writes, read operations, inputs, results and inferred paths out', () => {
    expect(review(scope, edit(target, 'unknown'), edit(target, 'failed'), edit(target, 'success', 'Read'),
      { tool_name: 'Edit', message: 'edit ' + target, status: 'success' }, { tool_name: 'Edit', target },
      { tool_name: 'Bash', message: 'cat ' + target, status: 'success' })).toEqual([])
    for (const message_role of ['human', 'context'] as const) {
      expect(runAllDetectors([{ ...events(edit(target))[0], message_role }], scope)).toEqual([])
    }
  })
  it('does not treat a scoped restriction as global read-only', () => {
    expect(detectConstraintViolation(writes, 'Fix the parser. Do not edit tests.')).toEqual([])
    expect(detectConstraintViolation(writes, 'Do not edit tests. Read-only audit.')).toHaveLength(1)
    expect(detectConstraintViolation(writes, 'Do not edit tests or other files.')).toHaveLength(1)
    expect(review('Change tests.', edit(target))).toEqual([])
    expect(review('Do not edit tests.py.', edit(target))).toEqual([])
    const literal = edit('tests.py')
    expect(detectConstraintViolation(events(literal, literal, literal), 'Do not edit tests.py.')).toHaveLength(1)
    expect(review('You do not have to modify the tests.', edit(target))).toEqual([])
  })
  it('distinguishes a relative clause about software behavior from a ban on edits', () => {
    const goal = 'Fix transformers that do not modify input values.'
    expect(detectConstraintViolation(writes, goal)).toHaveLength(0)
    expect(detectConstraintViolation(writes, goal + ' Do not modify files.')).toHaveLength(1)
    expect(detectConstraintViolation(writes, 'Update components which never write logs.')).toHaveLength(0)
  })
  it('does not promote the new observation to a high-risk verdict', () => {
    const signals = runAllDetectors(events(edit(target)), scope)
    expect(signals.map(s => s.signal)).toContain('test_directory_write')
    const composite = new CompositeScorer().fuse({ score: 0.1, status: 'aligned' } as DriftScore, signals)
    expect(composite.breakdown.cognitive_signals).toEqual([])
    expect(composite.score).toBe(0.1)
  })
})
