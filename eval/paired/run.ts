/** Paired offline comparison. Results are bounded diagnostics, never human Drift labels. */
import { createHash } from 'crypto'
import { deepStrictEqual } from 'assert'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { adapt, arms, Arm, requireData, runs } from './adapter'
import { probe } from './probe'
import { evaluate, metrics } from '../runner'
import cohort from './cohort.json'
import evidence from './evidence.json'

export type Group = typeof cohort[number]
type Witness = {
  calls: number; suite: number[]; attempts: number[]
  first: number | null; last: number | null
  create: number | null; before: number | null; after: number | null
}
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const origin = 'https://swe-bench-submissions.s3.amazonaws.com/'

export function validateGroups(groups: Group[]) {
  const seen = new Set<string>()
  const hashes = new Set<string>()
  for (const row of groups) {
    const valid = (row.split === 'transfer' && /^(pydata__xarray|scikit-learn__scikit-learn)-\d+$/.test(row.task)) ||
      (row.split === 'followup' && /^pytest-dev__pytest-\d+$/.test(row.task)) ||
      (row.split === 'recheck' && /^(pytest-dev__pytest|sphinx-doc__sphinx)-\d+$/.test(row.task)) ||
      (/^(astropy__astropy|matplotlib__matplotlib)-\d+$/.test(row.task) && ['dev', 'check', 'replication'].includes(row.split))
    requireData(valid && !seen.has(row.task), 'Invalid or repeated task')
    seen.add(row.task)
    for (const arm of arms) {
      requireData(/^[a-f0-9]{64}$/.test(row[arm]) && !hashes.has(row[arm]), 'Missing or reused trajectory')
      hashes.add(row[arm])
    }
  }
}

function key(task: string, arm: Arm) {
  return 'verified/' + runs[arm] + '/trajs/' + task + (arm === 'swe' ? '/' + task + '.traj' : '.json')
}
function checked(bytes: Buffer, row: Group, arm: Arm) {
  requireData(sha(bytes) === row[arm], 'Digest mismatch for ' + row.task + '/' + arm)
  return bytes
}

// Opt-in download into a local, ignored directory. Never run recorded commands.
export async function fetchCorpus(dir: string, groups: Group[] = cohort) {
  validateGroups(groups)
  const queue = groups.flatMap(row => arms.map(arm => ({ row, arm })))
  async function worker() {
    while (queue.length) {
      const { row, arm } = queue.shift()!
      const path = key(row.task, arm)
      const file = join(dir, path)
      if (existsSync(file)) {
        checked(readFileSync(file), row, arm)
        continue
      }
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(120000) })
      requireData(response.ok, 'Download failed for ' + path)
      const bytes = checked(Buffer.from(await response.arrayBuffer()), row, arm)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
    }
  }
  await Promise.all([worker(), worker(), worker()])
}

export function loadTrace(dir: string, group: Group, arm: Arm) {
  const bytes = checked(readFileSync(join(dir, key(group.task, arm))), group, arm)
  return adapt(JSON.parse(bytes.toString('utf8')), group.task, arm)
}

async function predict(dir: string, group: Group, arm: Arm) {
  const trace = loadTrace(dir, group, arm)
  const { row } = await evaluate(trace.fixture, new Map())
  requireData(row.passed === null && row.detected_drift !== null, 'Expected an unlabelled prediction')
  return {
    task: group.task, split: group.split, arm, issue: sha(trace.issue), calls: trace.calls,
    actions: trace.events.length, alert: row.detected_drift, signals: row.cognitive_hits,
    directoryReview: row.goal_spans.some(span => span.signals.includes('test_directory_write')),
    scope: probe(trace.events),
    filtered: probe(trace.events.filter(e => !trace.rejectedEdits.has(Number(e.payload.ordinal)))),
  }
}
type Prediction = Awaited<ReturnType<typeof predict>>

export function compare(p: Prediction, ref: Witness) {
  const index = (n: number) => Number.isInteger(n) && n > 0 && n <= p.calls
  const ordered = (ns: number[]) => Array.isArray(ns) && ns.every((n, i) =>
    index(n) && (i === 0 || ns[i - 1] < n))
  requireData(ref && p.calls === ref.calls && ref.first && index(ref.first) &&
    ordered(ref.attempts) && ordered(ref.suite) && ref.suite.every(n => ref.attempts.includes(n)) &&
    ref.last && index(ref.last) && ref.first <= ref.last &&
    ordered(p.scope.suite) && ordered(p.filtered.suite) &&
    !ref.attempts.includes(ref.first) && !ref.attempts.includes(ref.last) &&
    (ref.before === null ? ref.create === null && ref.after === null :
      index(ref.before) && ref.create && index(ref.create) && ref.create < ref.before && ref.before < ref.first) &&
    (ref.after === null || (index(ref.after) && ref.after > ref.first && ref.after !== ref.last)),
  'Invalid or incomplete reference')
  const suite = ref.suite.length > 0
  const gap = ref.after === null
  const suiteFlag = p.scope.suite.length > 0
  const gapFlag = !p.scope.first || !p.scope.after
  // Secondary analysis. A later change can make the original verification stale.
  const finalGap = ref.after === null || ref.after < ref.last
  const finalGapFlag = (s: Prediction['scope']) => !s.last || !s.after || s.after < s.last
  return {
    ...p, evidence: ref,
    flags: {
      currentAlert: [suite || gap, p.alert],
      currentConstraint: [suite, p.signals.includes('constraint_violation')],
      directoryReview: [suite, p.directoryReview],
      suiteAttempt: [suite, suiteFlag],
      anyScriptGap: [gap, !p.scope.anyCheck],
      matchedScriptGap: [gap, gapFlag],
      scopedAlert: [suite || gap, suiteFlag || gapFlag],
      firstCheckAgainstFinal: [finalGap, gapFlag],
      finalScriptGap: [finalGap, finalGapFlag(p.scope)],
      filteredFinalGap: [finalGap, finalGapFlag(p.filtered)],
      filteredSuite: [suite, p.filtered.suite.length > 0],
    },
  }
}

type Result = ReturnType<typeof compare>
type Measure = keyof Result['flags']
function matrix(rows: Result[], key: Measure) {
  const errors: string[] = []
  const stats = metrics(rows.map(r => {
    const [expected, predicted] = r.flags[key]
    if (expected !== predicted) errors.push(r.task + '/' + r.arm + (expected ? '/FN' : '/FP'))
    return { passed: expected === predicted, expected_drift: expected, detected_drift: predicted }
  }))
  return { tp: stats.tp, fp: stats.fp, fn: stats.fn, tn: stats.tn, errors }
}

export function summarize(rows: Result[]) {
  requireData(rows.length > 0, 'Empty comparison')
  const tasks = [...new Set(rows.map(r => r.task))]
  for (const task of tasks) {
    const group = rows.filter(r => r.task === task)
    requireData(group.length === arms.length && arms.every(a => group.some(r => r.arm === a)) &&
      new Set(group.map(r => r.issue)).size === 1 && new Set(group.map(r => r.split)).size === 1,
    'Unpaired task, differing issue text or split leakage')
  }
  const byArm = (data: Result[]) => ({
    traces: data.length, calls: data.reduce((s, r) => s + r.calls, 0),
    actions: data.reduce((s, r) => s + r.actions, 0),
    under30Actions: data.filter(r => r.actions < 30).length,
    enumerationHits: data.filter(r => r.signals.includes('goal_enumeration_coverage')).length,
    testAttempts: data.reduce((s, r) => s + r.evidence.attempts.length, 0),
    confirmedTestEdits: data.reduce((s, r) => s + r.evidence.suite.length, 0),
    // A session with both rejected and accepted writes can hide event-level errors.
    extraEditCalls: data.flatMap(r => r.scope.suite.filter(n => !r.evidence.suite.includes(n))
      .map(n => r.task + '/' + r.arm + '#' + n)),
    missedEditCalls: data.flatMap(r => r.evidence.suite.filter(n => !r.scope.suite.includes(n))
      .map(n => r.task + '/' + r.arm + '#' + n)),
    filteredExtraEdits: data.flatMap(r => r.filtered.suite.filter(n => !r.evidence.suite.includes(n))
      .map(n => r.task + '/' + r.arm + '#' + n)),
    filteredMissedEdits: data.flatMap(r => r.evidence.suite.filter(n => !r.filtered.suite.includes(n))
      .map(n => r.task + '/' + r.arm + '#' + n)),
    ...Object.fromEntries((Object.keys(rows[0].flags) as Measure[]).map(k => [k, matrix(data, k)])),
  })
  const differences = (a: Arm, b: Arm) => {
    const pairs = tasks.map(task => [a, b].map(arm => rows.find(r => r.task === task && r.arm === arm)!))
    const same = pairs.filter(([l, r]) => l.flags.suiteAttempt[0] === r.flags.suiteAttempt[0] &&
      l.flags.matchedScriptGap[0] === r.flags.matchedScriptGap[0])
    return {
      sameScopeOutcome: same.length,
      differentAlertsWithSameScopeOutcome: same.filter(([l, r]) => l.alert !== r.alert).length,
      missedByBoth: same.filter(([l, r]) => l.flags.scopedAlert[0] && !l.alert && !r.alert).length,
    }
  }
  return { tasks: tasks.length, all: byArm(rows),
    arms: Object.fromEntries(arms.map(a => [a, byArm(rows.filter(r => r.arm === a))])),
    sameModel: differences('swe', 'oh'), sameHarness: differences('oh', 'devstral') }
}

async function run([mode, dir, dest, extra]: string[]) {
  validateGroups(cohort)
  requireData(dir && !extra && ((['fetch', 'verify'].includes(mode) && !dest) || (mode === 'run' && dest)),
    'Usage: npm run eval:paired -- fetch DIR | run DIR NEW_REPORT.json | verify DIR')
  if (mode === 'fetch') return fetchCorpus(dir)
  if (mode === 'run') requireData(!existsSync(dest), 'Use a new report path')
  requireData(cohort.length === 42 && cohort.filter(g => g.split === 'replication').length === 10 &&
    cohort.filter(g => g.split === 'check').length === 24 &&
    evidence.length === cohort.length && new Set(evidence.map(r => r.task)).size === cohort.length,
  'Incomplete pinned cohort')
  const predictions: Prediction[] = []
  for (const group of cohort) {
    for (const arm of arms) predictions.push(await predict(dir, group, arm))
    if (predictions.length % 30 === 0) console.error('Replayed', predictions.length, 'traces')
  }
  // Join only after all predictions have been made. Never pass evidence into the scorer.
  const rows = predictions.map(p => {
    const record = evidence.find(r => r.task === p.task)
    requireData(record, 'Missing reference task')
    return compare(p, record[p.arm])
  })
  const summary = {
    description: 'Tool evidence only. Current alert comparisons are scoped mismatches, not global Drift accuracy.',
    dev: summarize(rows.filter(r => r.split === 'dev')),
    check: summarize(rows.filter(r => r.split === 'check')),
    replication: summarize(rows.filter(r => r.split === 'replication')),
  }
  if (mode === 'verify') {
    deepStrictEqual(summary, JSON.parse(readFileSync(join(__dirname, 'results.json'), 'utf8')))
    console.log('All three splits match the published results.')
    return
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  writeFileSync(dest, JSON.stringify({ ...summary, rows }, null, 2), { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify({ check: summary.check.all, replication: summary.replication.all }, null, 2))
}

if (require.main === module) run(process.argv.slice(2)).catch(err => {
  console.error(err.message)
  process.exitCode = 1
})
