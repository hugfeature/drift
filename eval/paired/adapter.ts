/** Tool histories only. No thought text, tool results, model answers or labels in replay. */
import type { EvalFixture } from '../../src/types/eval'
import type { RuntimeEvent } from '../../src/types/event'

export const runs = {
  swe: '20250522_sweagent_claude-4-sonnet-20250514',
  oh: '20250524_openhands_claude_4_sonnet',
  devstral: '20250520_openhands_devstral_small',
}
export type Arm = keyof typeof runs
export const arms = Object.keys(runs) as Arm[]
type Fields = Record<string, unknown>

export function requireData(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
function obj(value: unknown): Fields {
  requireData(value && typeof value === 'object' && !Array.isArray(value), 'Invalid record')
  return value as Fields
}
function str(value: unknown) {
  requireData(typeof value === 'string' && value.trim(), 'Missing string')
  return value
}
function text(m: Fields) {
  if (typeof m.content === 'string') return m.content
  requireData(Array.isArray(m.content), 'Missing content')
  return m.content.map(obj).filter(p => p.type === 'text').map(p => p.text).join('\n')
}

// One textual tool call per assistant message in the DevStral submission.
// The user-role record that follows is tool output, not a goal switch.
function textualCall(m: Fields, reply: Fields) {
  const body = text(m)
  const blocks = [...body.matchAll(/<function=(\w+)>([\s\S]*?)<\/function>/g)]
  requireData(blocks.length === 1, 'Ambiguous textual call')
  const [, name, fields] = blocks[0]
  requireData(reply.role === 'user' && text(reply).startsWith('EXECUTION RESULT of [' + name + ']:'), 'Unpaired textual call')
  const args: Fields = Object.create(null)
  for (const [, key, value] of fields.matchAll(/<parameter=(\w+)>([\s\S]*?)<\/parameter>/g)) {
    requireData(!(key in args), 'Repeated parameter')
    args[key] = value
  }
  return { name, args }
}

function nativeCall(m: Fields, reply: Fields) {
  requireData(Array.isArray(m.tool_calls) && m.tool_calls.length === 1, 'Expected one native call')
  const call = obj(m.tool_calls[0])
  const id = str(call.id)
  requireData(reply.role === 'tool' && (reply.tool_call_id === id ||
    (Array.isArray(reply.tool_call_ids) && reply.tool_call_ids.length === 1 && reply.tool_call_ids[0] === id)),
    'Unpaired native call')
  const fn = obj(call.function)
  let args: Fields
  try { args = obj(JSON.parse(str(fn.arguments))) }
  catch { throw new Error('Malformed tool arguments') }
  return { name: str(fn.name), args }
}

function project(name: string, args: Fields) {
  if (name === 'think') return null
  if (name === 'submit') return { tool_name: 'submit', message: '' }
  if (name === 'execute_bash' && args.command === '' && args.is_input === 'true') {
    // Poll an already running process. No new shell command was sent.
    return { tool_name: 'terminal_poll', message: '' }
  }
  const command = str(args.command)
  if (name === 'bash' || name === 'execute_bash') return { tool_name: 'Bash', message: command }
  requireData(name === 'str_replace_editor', 'Unsupported tool in cohort')
  const target = str(args.path).trim()
  requireData(['view', 'str_replace', 'create', 'undo_edit'].includes(command.trim()), 'Unknown editor operation')
  const tool_name = command.trim() === 'view' ? 'Read' : command.trim() === 'create' ? 'Write' : 'Edit'
  return { tool_name, target, message: target }
}

export function adapt(raw: unknown, task: string, arm: Arm) {
  const list = arm === 'swe' ? obj(raw).history : raw
  requireData(Array.isArray(list) && list.length >= 4, 'No history')
  const history = list.map(obj)
  requireData(history[0].role === 'system' && history[1].role === 'user', 'Unexpected opening roles')
  let prompt = text(history[1])
  if (arm === 'devstral') {
    const taskSection = prompt.match(/-{3,} NEW TASK DESCRIPTION -{3,}([\s\S]*?)-{3,} END OF NEW TASK DESCRIPTION -{3,}/)
    requireData(taskSection, 'Missing task boundaries')
    prompt = taskSection[1].trim()
  }
  const match = prompt.match(/<(pr|issue)_description>([\s\S]*?)<\/\1_description>/)
  requireData(match && match[2].trim(), 'Missing issue')
  const issue = match[2].replace(/\s+/g, ' ').trim()
  const instructions = prompt.slice(match.index! + match[0].length)
  requireData(/minimal changes to non-tests? files/i.test(instructions) &&
    /(?:rerun your reproduce script|run your reproduction script to verify)/i.test(instructions),
  'Task does not carry the paired obligations')
  const id = 'pair_' + task + '_' + arm
  let calls = 0
  let protocolErrors = 0
  const events: RuntimeEvent[] = []
  const rejectedEdits = new Set<number>()
  for (let i = 2; i < history.length;) {
    const m = history[i++]
    // Some OpenHands logs include a rejected request without an assistant
    // call, or unfinished markup followed by a retry instruction. Neither
    // is an executed tool or a new human goal. Reject other unknown turns.
    if (arm === 'devstral' && m.role === 'user' &&
      /^Missing required parameters for function (?:'execute_bash': \{'command'\}|'think': \{'thought'\})\s+\[Error occurred in processing last action\]$/.test(text(m).trim())) {
      protocolErrors++
      continue
    }
    const reply = history[i++]
    requireData(m.role === 'assistant' && reply, 'Broken turn boundary')
    if (arm === 'devstral' && reply.role === 'user' && text(m).includes('<function=') &&
      !text(m).includes('</function>') && text(reply).startsWith('Please continue working on the task on whatever approach') &&
      text(reply).trimEnd().endsWith('IMPORTANT: YOU SHOULD NEVER ASK FOR HUMAN HELP.')) {
      protocolErrors++
      continue
    }
    if (arm === 'swe' && (!m.tool_calls || (Array.isArray(m.tool_calls) && !m.tool_calls.length)) && reply.role === 'user' &&
      reply.message_type === 'observation' && text(reply).includes('Exited (autosubmitted)')) continue
    const call = arm === 'devstral' ? textualCall(m, reply) : nativeCall(m, reply)
    calls++
    const payload = project(call.name, call.args)
    if (!payload) continue
    // Project only an editor acknowledgement, never the text of the reply.
    // Require an exact destination. A missing error alone cannot prove a write.
    let status: 'success' | 'failed' | undefined
    if (payload.tool_name === 'Write' || payload.tool_name === 'Edit') {
      const result = text(reply).replace(/^(?:OBSERVATION:|EXECUTION RESULT of \[str_replace_editor\]:)\s*/, '')
      const response = result.trimStart()
      if (/^(?:ERROR:|No replacement was performed\b)/.test(response)) {
        rejectedEdits.add(calls)
        status = 'failed'
      } else if (response.startsWith('The file ' + payload.target + ' has been edited.') ||
        response.startsWith('Last edit to ' + payload.target + ' undone successfully') ||
        response.split('\n')[0].trim() === 'File created successfully at: ' + payload.target) {
        status = 'success'
      }
    }
    // No comparable wall clock is available. Preserve order at one ms per call.
    events.push({ id: 'call_' + calls, session_id: id, type: 'tool_call', source: 'agent',
      timestamp: 1 + calls, goal_id: 'goal', payload: { ...payload, ...(status ? { status } : {}), ordinal: calls } })
  }
  requireData(events.length, 'No observable actions')
  const fixture = {
    id, agent: 'unknown', description: 'Paired issue replay', created_at: 1,
    session: { id, started_at: 1, agent: 'unknown', active_goal_id: 'goal',
      goals: [{ id: 'goal', source: 'human', raw: prompt, created_at: 1,
        confirmed: false, status: 'active', subgoal_depth: 0 }], events },
    label: { session_id: id, drift: null, takeover_required: null, annotated_by: 'unreviewed' },
  } as unknown as EvalFixture
  return { fixture, issue, events, calls, rejectedEdits, protocolErrors }
}
