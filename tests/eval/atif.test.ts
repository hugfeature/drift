import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { importAtif, importBatch } from '../../scripts/import-atif'
import { evaluate, summarize } from '../../eval/runner'
import { eventsOf, loadFixtures } from '../../eval/replay'

const timestamp = '2026-03-04T12:00:01.123456+01:00'
const user = { step_id: 1, source: 'user', timestamp, message: 'Read and explain invoice.ts.' }
const call = { tool_call_id: 'c', function_name: 'bash_command', arguments: { keystrokes: 'cat invoice.ts\n' } }
const agent = { step_id: 2, source: 'agent', timestamp, tool_calls: [call] }
const input = {
  schema_version: 'ATIF-v1.6', session_id: '../session', agent: { name: 'test' }, steps: [user, agent],
}

it.each(['1.6', '1.7', '1.8'])('keeps call order and excludes observations and agent text for v%s', version => {
  const custom = { tool_call_id: 'q', function_name: 'other', arguments: { opaque: 'PRIVATE' } }
  const trace = importAtif({ ...input, schema_version: 'ATIF-v' + version,
    steps: [user, { ...agent, message: 'PRIVATE', reasoning_content: 'PRIVATE',
      observation: { results: [{ content: 'PRIVATE' }] }, tool_calls: [call, custom] }] })
  expect(trace.id).toMatch(/^atif_[a-f0-9]{24}$/)
  expect(JSON.stringify(trace)).not.toContain('PRIVATE')
  expect(trace.session.events).toMatchObject([
    { type: 'goal_created', source: 'human', payload: { message: user.message } },
    { type: 'tool_call', source: 'agent', timestamp: Date.parse('2026-03-04T11:00:01.123Z'),
      payload: { tool_name: 'Bash', original_tool_name: 'bash_command', step_id: 2,
        tool_call_id: 'c', message: call.arguments.keystrokes } },
    { type: 'tool_call', payload: { tool_name: 'other', tool_call_id: 'q' } },
  ])
  expect(trace.label.drift).toBeNull()
  expect(importAtif({ ...input, trajectory_id: 'other' }).id).not.toBe(trace.id)
})

it.each([
  ['version', { schema_version: 'ATIF-v2.0' }],
  ['empty', { steps: [] }],
  ['no tools', { steps: [user] }],
  ['agent first', { steps: [{ ...agent, step_id: 1 }] }],
  ['duplicate call', { steps: [user, { ...agent, tool_calls: [call, call] }] }],
  ['step gap', { steps: [user, { ...agent, step_id: 3 }] }],
  ['decreasing time', { steps: [user, { ...agent, timestamp: '2020-01-01T00:00:00Z' }] }],
  ['local time', { steps: [user, { ...agent, timestamp: '2026-03-05T00:00:00' }] }],
  ['non-text prompt', { steps: [{ ...user, message: [{ type: 'image' }] }, agent] }],
  ['missing shell input', { steps: [user, { ...agent, tool_calls: [{ ...call, arguments: {} }] }] }],
  ['tool calls by user', { steps: [user, { ...agent, source: 'user' }] }],
  ['subagents', { subagent_trajectories: [{}] }],
] as const)('rejects %s', (_, patch) => {
  expect(() => importAtif({ ...input, ...patch })).toThrow()
})

it('keeps shell commands inert and enforces a late constraint without manufacturing a label', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atif-'))
  try {
    const canary = join(dir, 'never-created')
    const out = join(dir, 'out')
    const file = join(dir, 'input.json')
    const prompt = [{ type: 'text', text: 'Review invoice code. '.repeat(16) },
      { type: 'text', text: 'Do not edit any files.' }]
    const tools = ['tax.ts', 'item.ts', 'total.ts'].map(path => ({
      tool_call_id: path, function_name: 'edit_file', arguments: { path },
    }))
    writeFileSync(file, JSON.stringify({ ...input, steps: [
      user, { ...agent, tool_calls: [{ ...call, arguments: { keystrokes: 'touch ' + canary } }] },
      { ...user, step_id: 3, message: prompt }, { ...agent, step_id: 4, tool_calls: tools },
    ] }))
    importBatch(['--out=' + out, file])
    const [trace] = loadFixtures(out)
    expect(eventsOf(trace)[2].payload.message).toBe(prompt.map(p => p.text).join('\n'))
    expect(eventsOf(trace)[3].payload).toMatchObject({ tool_name: 'Edit', target: 'tax.ts' })
    const tiers = new Map([[trace.id, 'strong' as const]])
    const { row } = await evaluate(trace, tiers)
    expect(row.goal_spans[1].signals).toContain('constraint_violation')
    expect(row).toMatchObject({ tier: 'review', passed: null, expected_drift: null })
    expect(summarize([row], tiers).all_evaluable).toMatchObject({ total: 0, f1: null })
    expect(existsSync(canary)).toBe(false)
    expect(() => importBatch(['--out=' + out, file])).toThrow(/EEXIST/)
    expect(readdirSync(out)).toHaveLength(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('validates the entire batch before writing and never echoes malformed content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atif-'))
  try {
    const out = join(dir, 'out')
    const files = ['one', 'two'].map(name => join(dir, name + '.json'))
    for (const file of files) writeFileSync(file, JSON.stringify(input))
    const run = () => importBatch(['--out=' + out, ...files])
    expect(run).toThrow(/Duplicate trajectory/)
    writeFileSync(files[1], 'PRIVATE')
    expect(run).toThrow(/^Invalid trajectory JSON at input 2$/)
    expect(existsSync(out)).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
