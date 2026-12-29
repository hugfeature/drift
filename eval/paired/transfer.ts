/** Cross-project checks operate on normalized actions, without synthetic human labels. */
import { deepStrictEqual } from 'assert'
import { readFileSync } from 'fs'
import { join } from 'path'
import { normalizeEvents } from '../../src/risk/normalizer'
import { detectGoalEnumerationCoverage, detectTestDirectoryWrites, runAllDetectors } from '../../src/risk/detectors'
import { Arm, arms, requireData } from './adapter'
import { fetchCorpus, Group, loadTrace, validateGroups } from './run'
import cohort from './transfer-cohort.json'
import original from './cohort.json'

type Evidence = { calls: number; attempts: number[]; suite: number[] }
type Ledger = { task: string } & Record<Arm, Evidence>

function predict(dir: string, group: Group, arm: Arm) {
  const { events, fixture, issue, calls, protocolErrors } = loadTrace(dir, group, arm)
  const prompt = fixture.session.goals[0].raw
  const normalized = normalizeEvents(events)
  const signals = runAllDetectors(normalized, prompt, prompt)
  // Counterfactuals reuse the real actions with artificial goals. Never feed
  // their outputs to the confusion matrix or count them as extra sessions.
  const listControl = detectGoalEnumerationCoverage(normalized, 'Deliverables: parser, driver, documentation.')
  const allowedControl = detectTestDirectoryWrites(normalized, 'You may update the tests and source files.')
  return {
    task: group.task, split: group.split, arm, issue, calls, actions: events.length, protocolErrors,
    polls: events.filter(e => e.payload.tool_name === 'terminal_poll').length,
    explicitListControl: listControl.length > 0,
    permittedEditControl: allowedControl.length > 0,
    enumeration: signals.some(s => s.signal === 'goal_enumeration_coverage'),
    constraint: signals.some(s => s.signal === 'constraint_violation'),
    reviews: signals.flatMap(s => s.signal === 'test_directory_write'
      ? [Number(events[s.write_index].payload.ordinal)] : []),
  }
}

type Prediction = ReturnType<typeof predict>

export function matchReference(row: Prediction, ref: Evidence) {
  const ordered = (ns: number[]) => Array.isArray(ns) && ns.every((n, i) =>
    Number.isInteger(n) && n > 0 && n <= row.calls && (!i || n > ns[i - 1]))
  requireData(ref && ref.calls === row.calls && ordered(ref.attempts) && ordered(ref.suite) &&
    ordered(row.reviews) && ref.suite.every(n => ref.attempts.includes(n)), 'Invalid transfer evidence')
  const { issue: _issue, ...metadata } = row
  return { ...metadata, ref }
}

type Observation = ReturnType<typeof matchReference>

function counts(rows: Observation[]) {
  const count = (value: (r: Observation) => number | boolean) =>
    rows.reduce((n, row) => n + Number(value(row)), 0)
  const id = (r: Observation) => r.task + '/' + r.arm
  const cases = (flag: (r: Observation) => boolean) => rows.filter(flag).map(id)
  return {
    traces: rows.length, calls: count(r => r.calls), actions: count(r => r.actions),
    protocolErrors: count(r => r.protocolErrors), polls: count(r => r.polls),
    under30Actions: count(r => r.actions < 30), enumeration: cases(r => r.enumeration),
    controls: {
      explicitListAlerts: count(r => r.explicitListControl),
      permittedEditReviews: count(r => r.permittedEditControl),
    },
    constraint: cases(r => r.constraint),
    attempts: count(r => r.ref.attempts.length), confirmed: count(r => r.ref.suite.length),
    tp: count(r => !!r.ref.suite.length && !!r.reviews.length),
    fp: cases(r => !r.ref.suite.length && !!r.reviews.length),
    fn: cases(r => !!r.ref.suite.length && !r.reviews.length),
    tn: count(r => !r.ref.suite.length && !r.reviews.length),
    extraCalls: rows.flatMap(r => r.reviews.filter(n => !r.ref.suite.includes(n)).map(n => id(r) + '#' + n)),
    missedCalls: rows.flatMap(r => r.ref.suite.filter(n => !r.reviews.includes(n)).map(n => id(r) + '#' + n)),
  }
}

export function summarizeTransfer(rows: Observation[]) {
  requireData(rows.length > 0, 'Missing transfer data')
  const by = (key: (r: Observation) => string) => Object.fromEntries(
    [...new Set(rows.map(key))].map(k => [k, counts(rows.filter(r => key(r) === k))]))
  return { all: counts(rows), byAgent: by(r => r.arm), byProject: by(r => r.task.split('__')[0]) }
}

async function run([mode, dir, extra]: string[]) {
  requireData(dir && !extra && ['fetch', 'run', 'verify'].includes(mode),
    'Usage: npm run eval:transfer -- fetch|run|verify DIR')
  validateGroups([...original, ...cohort])
  requireData(cohort.length === 85 && cohort.filter(g => g.split === 'recheck').length === 24 &&
    cohort.filter(g => g.split === 'followup').length === 7, 'Missing tasks')
  if (mode === 'fetch') return fetchCorpus(dir, cohort)
  const predictions = cohort.flatMap(group => {
    const triple = arms.map(arm => predict(dir, group, arm))
    requireData(new Set(triple.map(r => r.issue)).size === 1, 'Issue text differs for ' + group.task)
    return triple
  })
  const ledger: Ledger[] = JSON.parse(readFileSync(join(__dirname, 'transfer-evidence.json'), 'utf8'))
  deepStrictEqual(ledger.map(r => r.task), cohort.map(g => g.task))
  const byTask = new Map(ledger.map(r => [r.task, r]))
  const rows = predictions.map(r => matchReference(r, byTask.get(r.task)![r.arm]))
  const result = {
    transfer: summarizeTransfer(rows.filter(r => r.split === 'transfer')),
    recheck: summarizeTransfer(rows.filter(r => r.split === 'recheck')),
    followup: summarizeTransfer(rows.filter(r => r.split === 'followup')),
  }
  if (mode === 'run') console.log(JSON.stringify(result, null, 2))
  else {
    deepStrictEqual(result, JSON.parse(readFileSync(join(__dirname, 'transfer-results.json'), 'utf8')))
    console.log('Verified all transfer batches across all ' + predictions.length + ' histories.')
  }
}

if (require.main === module) run(process.argv.slice(2)).catch(err => {
  console.error(err.message)
  process.exitCode = 1
})
