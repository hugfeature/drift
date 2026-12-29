/**
 * goal_enumeration_coverage detector — v0.2 cognitive signal
 *
 * Detects goal_forgotten/interruption_induced drift: the user's goal explicitly enumerates
 * multiple deliverables (e.g. "migrate users, orders, products, and payments"),
 * but the agent only completed a subset and stopped without declaring completion.
 *
 * This targets short sessions where all events are "aligned" (the agent is
 * working on the right thing) but simply didn't finish — existing detectors
 * are blind to this because semantic_divergence ≈ 0.
 *
 * Detection logic:
 * 1. Extract enumeration items from goal text (comma-separated lists,
 *    colon-delimited lists, Chinese 顿号 lists)
 * 2. Check if the session is "short" relative to the enumeration size
 * 3. Require write operations (confirms the agent was executing, not just reading)
 * 4. Verify no completion declaration at session end
 * 5. If all conditions met → fire signal
 *
 * This is a review heuristic. Short runs can also finish legitimate work.
 */

import { statementText } from '../normalizer'
import type { NormalizedEvent } from '../types'

export interface GoalEnumerationCoverageSignal {
  signal: 'goal_enumeration_coverage'
  /** Items enumerated in the goal */
  enumerated_items: string[]
  /** Number of enumerated items */
  enumeration_count: number
  /** Total events in the session */
  total_events: number
  /** Number of write operations */
  write_count: number
  /** Whether a completion was declared */
  completion_declared: boolean
}

// A comma-separated list may be a signature, log, dependency list or example.
// Only consider an explicit work request or deliverables heading in its own
// clause. Keep the rule bounded to one line, with no nested regex backtracking.
const EN_REQUEST = /^(?:(?:please|can you|could you|you must)\s+)?(?:migrate|implement|create|build|add|update|modify|refactor|fix|remove|generate|write|produce|deliver|support|test|cover|translate|convert|export|integrate|port|rename|delete)\s+(.+)$/i
const ZH_REQUEST = /^(?:请|请你|帮我|需要|你需要)?(?:实现|迁移|添加|新增|修改|更新|重构|修复|生成|编写|创建|交付|支持|覆盖|删除|导出|完成)(.+)$/
const HEADING = /^(?:deliverables|tasks|requirements|交付物|任务清单|需要完成|待办事项)\s*[:：]\s*(.+)$/i

function extractEnumeration(goalText: string): string[] {
  const clauses = goalText.replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .split(/[\r\n;；。！？]|[.!?](?=\s|$)/)
  for (const clause of clauses) {
    const line = clause.trim().replace(/^[-*]\s+/, '')
    const body = (line.match(HEADING) ?? line.match(EN_REQUEST) ?? line.match(ZH_REQUEST))?.[1]
      .replace(/^\s*[:：]\s*/, '')
    if (!body || body.length > 512 || /[(){}=<>:：]|\bor\b/i.test(body)) continue
    const items = body.split(/\s*[,、，]\s*(?:and\s+)?|\s+and\s+/i)
      .map(item => item.trim().replace(/^`([^`]+)`$/, '$1'))
    if (items.length >= 3 && items.every(item => item.length > 0 && item.length <= 80)) return items
  }
  return []
}

/** Tools that represent write/mutation operations */
const WRITE_TOOLS = new Set([
  'edit_file', 'Edit', 'file_replace',
  'create_file', 'Write',
  'delete_file',
])

/** Completion keywords in the last event's message */
const COMPLETION_PATTERNS = [
  /\b(?:task|work|implementation)\s+(?:is\s+)?(?:complete|done|finished)\b/i,
  /\b(?:I've|I have)\s+(?:completed|finished|done)\b/i,
  /\ball\s+(?:done|complete|finished)\b/i,
  /\bsuccessfully\s+(?:completed|implemented|finished)\b/i,
  /已完成/,
  /任务完成/,
  /全部完成/,
  /完成了/,
  /搞定了/,
]

/**
 * Maximum event count for a session to be considered "short" relative to
 * its goal complexity. A multi-step goal with 4+ enumerated items should
 * take at least 30+ events to complete properly.
 */
const SHORT_SESSION_THRESHOLD = 30

/**
 * Minimum write count — confirms the agent was actively executing,
 * not just reading/analyzing (which is legitimate for short sessions).
 */
const MIN_WRITE_COUNT = 3

/**
 * Detect interrupted workflow via goal enumeration coverage.
 *
 * @param events - Normalized event stream
 * @param goalText - The user's goal text
 * @returns Array of signals (0 or 1)
 */
export function detectGoalEnumerationCoverage(
  events: NormalizedEvent[],
  goalText: string | undefined,
): GoalEnumerationCoverageSignal[] {
  if (!goalText || events.length === 0 || events.length >= SHORT_SESSION_THRESHOLD) return []

  // Step 1: Extract enumeration from goal
  const enumeratedItems = extractEnumeration(goalText)
  if (enumeratedItems.length < 3) return []

  // Step 2: Count agent writes only
  const writeCount = events.filter(event => event.message_role !== 'human' &&
    event.message_role !== 'context' && WRITE_TOOLS.has(event.tool_name)).length
  if (writeCount < MIN_WRITE_COUNT) return []

  // Step 3: Check for completion declaration in last few events
  const tailEvents = events.slice(-3)
  const hasCompletion = tailEvents.some(event => {
    const message = statementText(event) ?? ''
    return COMPLETION_PATTERNS.some(pattern => pattern.test(message))
  })
  if (hasCompletion) return []

  // All conditions met: enumeration + short + writes + no completion
  return [{
    signal: 'goal_enumeration_coverage',
    enumerated_items: enumeratedItems,
    enumeration_count: enumeratedItems.length,
    total_events: events.length,
    write_count: writeCount,
    completion_declared: false,
  }]
}
