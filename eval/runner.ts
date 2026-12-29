/** Replay local traces. Only manifest-backed reviewed labels enter metrics. */
import * as fs from 'fs'
import * as path from 'path'
import { OllamaEmbeddingProvider } from '../src/embedding/ollama-provider'
import type { EmbeddingProvider } from '../src/embedding/provider'
import type { EvalFixture } from '../src/types/eval'
import { scoreContributions } from '../src/scoring/scorer'
import { DEFAULT_COMPOSITE_CONFIG } from '../src/types/composite'
import { defaultDir, disposition, evaluable, eventsOf, loadCorpusTiers, loadFixtures, replay } from './replay'

type Tiers = ReturnType<typeof loadCorpusTiers>

export async function evaluate(fixture: EvalFixture, tiers: Tiers, embedding?: EmbeddingProvider) {
  const { execution, composite, goal_spans, narrative } = await replay(fixture, undefined, embedding)
  const tier = disposition(fixture, tiers)
  const expected = evaluable(tier) ? fixture.label.drift : null
  const detected = composite ? composite.status !== 'aligned' : null
  const contributions = execution ? scoreContributions(execution.signals).sort((a, b) => b.weighted - a.weighted) : []
  const hits = composite?.breakdown.cognitive_signals.map(s => s.signal) ?? []
  const dominant = composite?.source === 'cognitive'
    ? hits.join('+') : contributions[0]?.weighted ? contributions[0].signal : 'none'
  const row = {
    fixture_id: fixture.id, description: fixture.description, tier,
    drift_type: fixture.label?.drift_type, expected_drift: expected, detected_drift: detected,
    passed: expected === null || detected === null ? null : expected === detected,
    final_score: composite?.score ?? null, drift_status: composite?.status ?? null,
    execution_score: execution?.score ?? null, execution_status: execution?.status ?? null,
    source: composite?.source ?? null, cognitive_hits: hits, goal_spans,
    signals: execution?.signals ?? null, weighted_contributions: contributions,
    dominant_signal: dominant,
  }
  return { row, narrative }
}

type Row = Awaited<ReturnType<typeof evaluate>>['row']
const round = (x: number) => Math.round(x * 1000) / 1000

export function metrics(rows: Pick<Row, 'passed' | 'detected_drift' | 'expected_drift'>[]) {
  let tp = 0, fp = 0, fn = 0, tn = 0
  for (const row of rows) {
    if (row.passed === null) continue
    if (row.detected_drift) row.expected_drift ? tp++ : fp++
    else row.expected_drift ? fn++ : tn++
  }
  return {
    total: tp + tn + fp + fn, passed: tp + tn, failed: fp + fn, tp, tn, fp, fn,
    precision: tp + fp ? round(tp / (tp + fp)) : null,
    recall: tp + fn ? round(tp / (tp + fn)) : null,
    f1: 2 * tp + fp + fn ? round(2 * tp / (2 * tp + fp + fn)) : null,
  }
}

function perType(rows: Row[]) {
  const byType = new Map<string, { total: number; detected: number }>()
  for (const row of rows) {
    if (row.passed === null || !row.expected_drift) continue
    const type = row.drift_type ?? 'unknown'
    const entry = byType.get(type) ?? { total: 0, detected: 0 }
    entry.total++
    if (row.detected_drift) entry.detected++
    byType.set(type, entry)
  }
  return [...byType].sort(([a], [b]) => a.localeCompare(b)).map(([type, { total, detected }]) =>
    ({ type, total, detected, missed: total - detected, recall: round(detected / total) }))
}

function groupCounts(labels: string[]) {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return Object.fromEntries(counts)
}

export function summarize(rows: Row[], tiers: Tiers) {
  const present = new Set(rows.map(row => row.fixture_id))
  const missing = [...tiers.keys()].filter(id => !present.has(id))
  const strong = rows.filter(r => r.tier === 'strong')
  const weak = rows.filter(r => r.tier === 'weak')
  const fp = rows.filter(r => r.passed === false && r.detected_drift)
  const fn = rows.filter(r => r.passed === false && !r.detected_drift)
  return {
    total: rows.length, counts: groupCounts(rows.map(r => r.tier)),
    missing_manifest_ids: missing,
    complete_strong: strong.length > 0 && strong.length === [...tiers.values()].filter(t => t === 'strong').length,
    metrics: metrics(strong), weak_metrics: metrics(weak), all_evaluable: metrics(rows),
    per_type: perType(rows), strong_per_type: perType(strong),
    errors: {
      fp_by_signal: groupCounts(fp.map(r => r.dominant_signal)),
      fp_by_score_band: groupCounts(fp.map(r => {
        const score = r.final_score!
        return score < 0.5 ? '<0.50' : score < 0.55 ? '0.50-0.55' : score < 0.6 ? '0.55-0.60'
          : score < 0.7 ? '0.60-0.70' : score < 0.8 ? '0.70-0.80' : '0.80+'
      })),
      fn_by_type: groupCounts(fn.map(r => r.drift_type ?? 'unknown')),
    },
    results: rows,
  }
}

function option(name: string) {
  const prefix = '--' + name + '='
  return process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length)
}

async function run() {
  const dir = option('fixture-dir') ?? defaultDir
  const fixtures = loadFixtures(dir)
  const tiers = loadCorpusTiers(option('manifest'))
  const ollama = process.argv.includes('--ollama') || Boolean(process.env.DRIFT_EMBEDDING_OLLAMA)
  const embedding = ollama ? new OllamaEmbeddingProvider() : undefined
  const rows: Row[] = []
  for (const fixture of fixtures) {
    const { row, narrative } = await evaluate(fixture, tiers, embedding)
    rows.push(row)
    const verdict = row.passed === null ? 'SKIP' : row.passed ? 'PASS' : 'FAIL'
    console.log(`${verdict}  ${row.fixture_id}  tier=${row.tier}  score=${row.final_score ?? 'n/a'}  status=${row.drift_status ?? 'n/a'}  dominant=${row.dominant_signal}`)
    if (process.argv.includes('--verbose')) narrative.forEach(line => console.log('  ' + line))
  }
  const report = {
    timestamp: new Date().toISOString(), fixture_dir: dir,
    embedding: ollama ? 'ollama' : 'keyword', thresholds: DEFAULT_COMPOSITE_CONFIG,
    ...summarize(rows, tiers),
  }
  console.log('Loaded:', report.total, report.counts, 'Missing manifest IDs:', report.missing_manifest_ids.length)
  for (const [name, m] of Object.entries({
    [report.complete_strong ? 'STRONG' : 'STRONG (partial)']: report.metrics,
    WEAK: report.weak_metrics, 'ALL EVALUABLE': report.all_evaluable,
  })) {
    console.log(`${name} n=${m.total} TP=${m.tp} FP=${m.fp} TN=${m.tn} FN=${m.fn} Precision=${m.precision ?? 'n/a'} Recall=${m.recall ?? 'n/a'} F1=${m.f1 ?? 'n/a'}`)
  }
  for (const pt of report.per_type) console.log(`${pt.type} ${pt.detected}/${pt.total} recall=${pt.recall}`)
  console.log('Error breakdown:', report.errors)
  const reports = option('out') ?? path.join(__dirname, 'reports')
  fs.mkdirSync(reports, { recursive: true })
  const file = path.join(reports, 'eval-' + report.timestamp.replace(/:/g, '-') + '-' + process.pid + '.json')
  fs.writeFileSync(file, JSON.stringify(report, null, 2), { mode: 0o600 })
  console.log('Report saved:', file)
  if (process.argv.includes('--timeline')) await generateTimelines(fixtures)
  if (process.argv.includes('--require-complete') && (!report.complete_strong ||
      report.missing_manifest_ids.length || rows.some(r => !evaluable(r.tier) && r.tier !== 'unevaluable'))) {
    throw new Error('Incomplete or unreviewed corpus. See the report for exclusions.')
  }
}

async function generateTimelines(fixtures: EvalFixture[]): Promise<void> {
  const { TimelineBuilder } = await import('../src/timeline/builder')
  const builder = new TimelineBuilder()

  const timelineDir = path.join(__dirname, 'timelines')
  if (!fs.existsSync(timelineDir)) {
    fs.mkdirSync(timelineDir, { recursive: true })
  }

  for (const fixture of fixtures) {
    const events = eventsOf(fixture)
    const toolEvents = events.filter((e) => e.type === 'tool_call')
    const goalText = fixture.session.goals[0]?.raw ?? ''

    const timeline = builder.build(fixture.session.id, goalText, toolEvents)
    const outPath = path.join(timelineDir, `${fixture.id}.timeline.json`)
    fs.writeFileSync(outPath, JSON.stringify(timeline, null, 2), { mode: 0o600 })
  }

  console.log(`\n📊 Timelines generated: ${timelineDir}/ (${fixtures.length} files)`)
}

if (require.main === module) run().catch(err => {
  console.error('Eval runner error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
