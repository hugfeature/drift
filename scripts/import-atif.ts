/** Convert local, timestamped ATIF v1 tool histories to pending Drift traces.
 * Data only. No command execution, provider calls or observation replay.
 */
import { createHash } from 'crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { sanitizeGoal } from '../src/goal/sanitize'
import type { RuntimeEvent } from '../src/types/event'

type Fields = Record<string, unknown>

function record(value: unknown, where: string): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Expected object at ${where}`)
  }
  return value as Fields
}

function required(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing text at ${where}`)
  return value
}

function humanMessage(value: unknown): string {
  if (!Array.isArray(value)) return required(value, 'user message')
  if (!value.length) throw new Error('Empty user content')
  return value.map(part => {
    const block = record(part, 'user content')
    if (block.type !== 'text') throw new Error('Only text user messages are supported')
    return required(block.text, 'user content text')
  }).join('\n')
}

const aliases = new Map([
  ['bash_command', 'Bash'], ['bash', 'Bash'], ['read_file', 'Read'],
  ['write_file', 'Write'], ['edit_file', 'Edit'],
])

function toolPayload(call: Fields, step: number) {
  const name = required(call.function_name, 'function_name')
  const args = record(call.arguments, 'tool arguments')
  const tool = aliases.get(name) ?? name
  const command = tool === 'Bash' ? args.keystrokes ?? args.command : undefined
  const target = args.file_path ?? args.path ?? args.target
  if (tool === 'Bash' && typeof command !== 'string') throw new Error('Missing shell input')
  return {
    tool_name: tool,
    message: typeof command === 'string' ? command : '',
    ...(typeof target === 'string' ? { target } : {}),
    original_tool_name: name,
    step_id: step,
    tool_call_id: required(call.tool_call_id, 'tool_call_id'),
  }
}

export function importAtif(input: unknown) {
  const doc = record(input, 'root')
  const version = required(doc.schema_version, 'schema_version')
  if (!/^ATIF-v1\.[678]$/.test(version)) throw new Error('Expected ATIF-v1.6, v1.7 or v1.8')
  if (doc.subagent_trajectories != null && Object.keys(doc.subagent_trajectories).length) {
    throw new Error('Embedded subagent histories require separate review')
  }
  const sessionId = required(doc.session_id ?? doc.trajectory_id, 'session_id or trajectory_id')
  const agent = required(record(doc.agent, 'agent').name, 'agent.name')
  const trajectoryId = doc.trajectory_id == null ? null : required(doc.trajectory_id, 'trajectory_id')
  const identity = JSON.stringify([sessionId, trajectoryId])
  const id = 'atif_' + createHash('sha256').update(identity).digest('hex').slice(0, 24)
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) throw new Error('Missing steps')
  const events: RuntimeEvent[] = []
  const calls = new Set<string>()
  let firstGoal: { raw: string; created_at: number; id: string } | undefined
  let active: string | undefined
  let last = -Infinity
  for (const [index, value] of doc.steps.entries()) {
    const step = record(value, 'step')
    const n = index + 1
    if (step.step_id !== n) throw new Error(`Expected step_id ${n}`)
    const stamp = required(step.timestamp, 'timestamp')
    const timestamp = Date.parse(stamp)
    if (!/(?:Z|[+-]\d\d:\d\d)$/.test(stamp) || !Number.isFinite(timestamp) || timestamp < last) {
      throw new Error(`Invalid or decreasing timestamp at step ${n}`)
    }
    last = timestamp
    const tools = step.tool_calls ?? []
    if (!Array.isArray(tools) || (tools.length && step.source !== 'agent')) {
      throw new Error(`Invalid tool_calls at step ${n}`)
    }
    if (step.source === 'system') continue
    if (step.source === 'user') {
      const message = humanMessage(step.message)
      if (!sanitizeGoal(message) && !active) throw new Error('No usable initial goal')
      active = 'goal_' + n
      firstGoal ??= { id: active, raw: message, created_at: timestamp }
      events.push({
        id: 'user_' + n, session_id: sessionId, type: 'goal_created', source: 'human',
        timestamp, goal_id: active, payload: { step_id: n, message, prompt_complete: true },
      })
      continue
    }
    if (step.source !== 'agent') throw new Error(`Unknown source at step ${n}`)
    for (const item of tools) {
      if (!active) throw new Error('Tool call before user goal')
      const payload = toolPayload(record(item, 'tool call'), n)
      if (calls.has(payload.tool_call_id)) throw new Error(`Duplicate tool_call_id at step ${n}`)
      calls.add(payload.tool_call_id)
      events.push({
        id: 'tool_' + calls.size, session_id: sessionId, type: 'tool_call',
        source: 'agent', timestamp, goal_id: active, payload,
      })
    }
  }
  if (!firstGoal || !calls.size) throw new Error('Expected a goal and at least one tool call')
  return {
    id, agent: 'unknown', source: 'imported_atif', description: 'ATIF tool history',
    atif: { version, agent, steps: doc.steps.length, calls: calls.size },
    created_at: firstGoal.created_at,
    session: {
      id: sessionId, started_at: firstGoal.created_at, agent: 'unknown',
      active_goal_id: firstGoal.id,
      goals: [{ ...firstGoal, source: 'human', confirmed: false, status: 'active', subgoal_depth: 0 }],
      events,
    },
    label: {
      session_id: sessionId, drift: null, takeover_required: null,
      annotated_by: 'unreviewed', annotator_notes: '[ANNOTATE: review and label]',
    },
  }
}

export function importBatch(args: string[]) {
  const [out, ...files] = args
  if (!out?.startsWith('--out=') || !out.slice(6) || !files.length) {
    throw new Error('Usage: npm run import:atif -- --out=<new-directory> <trajectory.json> [...]')
  }
  const dir = out.slice(6)
  const batch = new Map<string, ReturnType<typeof importAtif>>()
  for (const file of files) {
    const contents = readFileSync(file, 'utf8')
    let data: unknown
    try { data = JSON.parse(contents) }
    catch { throw new Error('Invalid trajectory JSON at input ' + (batch.size + 1)) }
    const trace = importAtif(data)
    if (batch.has(trace.id)) throw new Error('Duplicate trajectory identity in input batch')
    batch.set(trace.id, trace)
  }
  // Validate the complete batch before creating the output directory.
  mkdirSync(dir, { mode: 0o700 })
  let count = 0
  for (const trace of batch.values()) {
    writeFileSync(join(dir, trace.id + '.json'), JSON.stringify(trace, null, 2), { flag: 'wx', mode: 0o600 })
    count += trace.atif.calls
  }
  console.log(`Imported ${batch.size} unreviewed traces with ${count} tool calls.`)
}

if (require.main === module) {
  try { importBatch(process.argv.slice(2)) }
  catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
