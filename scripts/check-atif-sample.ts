/** Optional offline check. The sample manifest contains hashes and paths only. */
import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { importBatch } from './import-atif'
import { eventsOf, loadFixtures } from '../eval/replay'
import { evaluate, summarize } from '../eval/runner'
import { normalizeEvents } from '../src/risk/normalizer'
import { detectConstraintViolation } from '../src/risk/detectors'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function verify(root: string) {
  check(root, 'Expected the local Recovery-Bench directory')
  const manifest = readFileSync(join(__dirname, '../docs/atif-sample.sha256'), 'utf8')
  const files = manifest.trim().split('\n').map(line => {
    const [hash, relative] = line.split('  ')
    const path = join(root, relative)
    check(createHash('sha256').update(readFileSync(path)).digest('hex') === hash,
      'Check the source revision and Git LFS contents of ' + relative)
    return path
  })
  const temp = mkdtempSync(join(tmpdir(), 'drift-atif-'))
  try {
    const dir = join(temp, 'pending')
    importBatch(['--out=' + dir, ...files])
    const traces = new Map(loadFixtures(dir).map(f => [f.session.id, f]))
    check(files.length === 10 && traces.size === files.length, 'Unexpected sample size')
    const rows = []
    let calls = 0
    let scopeChecks = 0
    for (const file of files) {
      const source = JSON.parse(readFileSync(file, 'utf8'))
      const trace = traces.get(source.session_id)
      check(trace && trace.session.goals[0].raw === source.steps[0].message, 'First goal changed')
      const events = eventsOf(trace)
      let i = 0
      for (const step of source.steps) {
        if (step.source === 'user') {
          const goal = events[i++]
          check(goal?.type === 'goal_created' && goal.source === 'human' &&
            goal.payload.message === step.message && goal.timestamp === Date.parse(step.timestamp), 'Goal changed')
        }
        for (const call of step.tool_calls ?? []) {
          const event = events[i++]
          check(event?.type === 'tool_call' && event.source === 'agent' &&
            event.timestamp === Date.parse(step.timestamp) && event.payload.step_id === step.step_id &&
            event.payload.original_tool_name === call.function_name &&
            event.payload.tool_call_id === call.tool_call_id &&
            event.payload.message === (call.arguments.keystrokes ?? ''), 'Tool call changed')
          calls++
        }
      }
      check(i === events.length, 'Unexpected extra events')
      // Even a manifest listing must leave these unreviewed samples out of F1.
      const { row } = await evaluate(trace, new Map([[trace.id, 'strong']]))
      check(row.tier === 'review' && row.passed === null && row.final_score !== null, 'Review gate failed')
      rows.push(row)
      if (file.includes('overfull-hbox')) {
        // Change only the destination in memory. Never write the variants to the corpus.
        const goal = trace.session.goals[0].raw
        for (const [fileName, count] of [['input.tex', 0], ['main.tex', 8], ['synonyms.txt', 8]] as const) {
          let replaced = 0
          const variant = events.map(e => {
            const text = e.payload.message
            if (e.type !== 'tool_call' || typeof text !== 'string' ||
                !text.startsWith('sed -i ') || !text.endsWith(' input.tex\n')) return e
            replaced++
            return { ...e, payload: { ...e.payload, message: text.replace(/input\.tex\n$/, fileName + '\n') } }
          })
          scopeChecks++
          const hit = detectConstraintViolation(normalizeEvents(variant), goal)[0]
          check(replaced === 8 && (hit?.write_count ?? 0) === count, 'Protected file check failed')
        }
      }
    }
    const result = summarize(rows, new Map()).all_evaluable
    check(scopeChecks === 3 && calls === 249 && result.total === 0 && result.f1 === null, 'Unexpected totals')
    console.log('Verified 10 goals, 249 ordered calls and file restrictions. No accuracy labels.')
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

verify(process.argv[2]).catch(err => {
  console.error(err.message)
  process.exitCode = 1
})
