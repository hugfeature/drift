import { normalizeEvents } from './normalizer'

interface HookRecord {
  event_type?: string
  timestamp?: number
  tool_name?: string
  tool_input?: unknown
  tool_result?: unknown
  message?: unknown
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

// The log's top-level status is Drift's own verdict. It says nothing about
// whether an editor accepted the change. Never parse free-form output as proof.
export function hookToolPayload(event: HookRecord) {
  const input = record(event.tool_input)
  const result = record(event.tool_result)
  const target = [input.file_path, input.path, input.relative_workspace_path].find(
    (v): v is string => typeof v === 'string' && !!v)
  const mismatch = typeof result.filePath === 'string' && result.filePath !== target
  const failed = result.is_error === true || result.success === false || !!result.error ||
    result.status === 'failed' || result.status === 'error'
  const confirmed = !mismatch && (result.success === true || result.status === 'success' ||
    result.is_error === false || (target && result.filePath === target &&
      (result.type === 'create' || result.type === 'update' ||
        (Array.isArray(result.structuredPatch) && result.structuredPatch.length > 0))))
  return {
    tool_name: event.tool_name ?? 'unknown', target,
    message: typeof input.command === 'string' ? input.command : typeof event.message === 'string' ? event.message : undefined,
    status: failed ? 'failed' : confirmed ? 'success' : 'unknown',
  }
}

export function currentHookActions(events: HookRecord[]) {
  let start = events.length
  while (start > 0 && events[start - 1].event_type !== 'goal_set') start--
  return normalizeEvents(events.slice(start).filter(e => e.event_type === 'tool_call').map((e, i) => ({
    id: String(i), timestamp: e.timestamp ?? i, type: 'tool_call', source: 'agent', payload: hookToolPayload(e),
  })))
}
