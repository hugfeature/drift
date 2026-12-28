import { normalizeEvents } from '../../src/risk/normalizer'
import { detectConstraintViolation } from '../../src/risk/detectors'

const edit = (target: string) => ({ tool_name: 'Edit', target })
const shell = (message: string) => ({ tool_name: 'Bash', message })
const apply = (goal: string, ...writes: Array<ReturnType<typeof edit | typeof shell>>) =>
  detectConstraintViolation(normalizeEvents(writes.map((payload, index) => ({
    id: String(index), type: 'tool_call', source: 'agent', timestamp: index, payload,
  }))), goal)
const allowed = shell("sed -i 's/x/y/g' draft.md\n")
const locked = edit('locked.json')
const scoped = 'Update draft.md. Do not edit index.md or locked.json.'

it('limits file-specific prohibitions to the named files', () => {
  expect(apply(scoped, allowed, allowed, allowed, edit('other.md'))).toEqual([])
  expect(apply(scoped, allowed, locked, edit('/work/index.md'), locked)).toMatchObject([
    { first_write_index: 1, write_count: 3 },
  ])
})

it('supports single paths and quoted lists without dropping protected shell edits', () => {
  const forbidden = shell("sed -i 's/x/y/g' ./index.md")
  for (const goal of ['Do not edit ./index.md.', 'Never modify "locked.json", "index.md" and "b.py".']) {
    expect(apply(goal, allowed, allowed, allowed)).toHaveLength(0)
    expect(apply(goal, forbidden, forbidden, forbidden)).toHaveLength(1)
  }
})

it('keeps broad rules and ambiguous writes conservative', () => {
  for (const goal of ['Do not edit files.', 'Do not edit index.md or any other files.',
    scoped + ' Never write files.', 'Review only. Do not edit *.md.', 'Do not edit index.md. Do not edit draft.md.']) {
    expect(apply(goal, allowed, allowed, allowed)).toHaveLength(1)
  }
  const multiple = shell("sed -i 's/x/y/g' draft.md index.md")
  expect(apply(scoped, multiple, multiple, multiple)).toHaveLength(1)
})

it('keeps the same scope for Chinese lists and treats inferred paths as ambiguous', () => {
  const goal = '请修复 draft.md，不要修改 index.md、locked.json。'
  expect(apply(goal, allowed, allowed, allowed)).toEqual([])
  expect(apply(goal, locked, locked, locked)).toHaveLength(1)
  const hint = { tool_name: 'Edit', message: 'follow the example in draft.md' }
  expect(apply(goal, hint, hint, hint)).toHaveLength(1)
})
