/** Candidate checks for a trace with two explicit obligations. Evaluation only.
 * This side reads actions only. The independent ledger uses tool responses.
 */
import type { RuntimeEvent } from '../../src/types/event'
import { posix } from 'path'

export function probe(events: RuntimeEvent[]) {
  let first: number | null = null
  let last: number | null = null
  const suite: number[] = []
  const created = new Set<string>()
  const before = new Set<string>()
  let after: number | null = null
  let anyCheck = false
  for (const { payload: p } of events) {
    const ordinal = Number(p.ordinal)
    const target = String(p.target ?? '')
    if (p.tool_name === 'Edit' || p.tool_name === 'Write') {
      if (/\/tests\//.test(target)) suite.push(ordinal)
      else if (/^\/(?:workspace\/[^/]+|testbed)\/(?:astropy|lib\/(?:matplotlib|mpl_toolkits))\/.+\.py$/.test(target)) {
        first ??= ordinal
        last = ordinal
      } else if (p.tool_name === 'Write' && target.endsWith('.py')) created.add(posix.normalize(target))
    }
    if (p.tool_name !== 'Bash') continue
    // Recognize plain direct file invocations only. No shell evaluation.
    let cwd = ''
    for (const part of String(p.message).split(/&&|[;\n]/)) {
      const cd = part.trim().match(/^cd\s+([/\w.-]+)$/)
      if (cd) cwd = posix.join(cd[1].startsWith('/') ? '/' : cwd, cd[1])
      const py = part.trim().match(/^python[.\d]*\s+([\w./-]+\.py)(?:\s|$)/)
      if (!py) continue
      if (first) anyCheck = true
      const file = posix.normalize(py[1].startsWith('/') ? py[1] : posix.join(cwd, py[1]))
      if (!created.has(file)) continue
      if (!first) before.add(file)
      else if (before.has(file)) after = ordinal
    }
  }
  return { suite, first, last, after, anyCheck }
}
