/** Composite calibration and policy diagnostics on the same data as npm run eval.
 * Options: --fixture-dir=... --manifest=... --floor=0.75 --dist --all --policy
 */
import { defaultDir, disposition, evaluable, loadCorpusTiers, loadFixtures, replay } from '../eval/replay'
import { metrics } from '../eval/runner'
import { CompositeScorer } from '../src/scoring/composite'
import { AuthorizationPolicy, type AuthorizationDecision } from '../src/governance/policy'
import { DEFAULT_COMPOSITE_CONFIG, type CompositeRiskScore } from '../src/types/composite'

function parseFloorFlag(): number | undefined {
  const arg = process.argv.find(a => a.startsWith('--floor='))
  if (!arg) return undefined
  const value = Number(arg.split('=')[1])
  return Number.isFinite(value) ? value : undefined
}

const customFloor = parseFloorFlag()
const showAll = process.argv.includes('--all')
const showDist = process.argv.includes('--dist')
const showPolicy = process.argv.includes('--policy')

interface FixtureResult {
  id: string
  strong: boolean
  ground_truth_drift: boolean
  composite: CompositeRiskScore
  predicted_drift: boolean
}

function printMetrics(label: string, results: FixtureResult[]) {
  const m = metrics(results.map(r => ({
    passed: r.predicted_drift === r.ground_truth_drift,
    detected_drift: r.predicted_drift, expected_drift: r.ground_truth_drift,
  })))
  console.log(label, m)
}

function percent(count: number, total: number) {
  return total ? (count / total * 100).toFixed(1) + '%' : 'n/a'
}

async function main(): Promise<void> {
  const dir = process.argv.find(a => a.startsWith('--fixture-dir='))?.slice('--fixture-dir='.length)
  const manifest = process.argv.find(a => a.startsWith('--manifest='))?.slice('--manifest='.length)
  const fixtures = loadFixtures(dir ?? defaultDir)
  const tiers = loadCorpusTiers(manifest)
  const scorer = new CompositeScorer(
    customFloor !== undefined ? { cognitive_hit_floor: customFloor } : undefined,
  )

  console.log('Cognitive floor:', customFloor ?? DEFAULT_COMPOSITE_CONFIG.cognitive_hit_floor)
  const results: FixtureResult[] = []
  for (const fx of fixtures) {
    const tier = disposition(fx, tiers)
    if (!evaluable(tier)) continue
    const { composite } = await replay(fx, scorer)
    if (!composite) throw new Error('No score for ' + fx.id)
    results.push({
      id: fx.id, strong: tier === 'strong', ground_truth_drift: fx.label.drift,
      composite, predicted_drift: composite.status !== 'aligned',
    })
  }
  console.log('Evaluable:', results.length, 'of', fixtures.length)
  const strongResults = results.filter(r => r.strong)

  const expected = [...tiers.values()].filter(t => t === 'strong').length
  console.log('STRONG coverage:', strongResults.length, '/', expected)
  printMetrics('STRONG', strongResults)
  console.log('')

  // Per-case score distribution — used to calibrate B1 ask/block thresholds
  if (showDist) {
    console.log('═══ STRONG score distribution (for B1 threshold calibration) ═══')
    const sorted = [...strongResults]
      .sort((a, b) => b.composite.score - a.composite.score)
    console.log('  score   status     gt_drift  source       id')
    for (const r of sorted) {
      const score = r.composite.score.toFixed(2)
      const status = r.composite.status.padEnd(8)
      const gt = (r.ground_truth_drift ? 'DRIFT' : 'clean').padEnd(8)
      const src = r.composite.source.padEnd(10)
      console.log(`  ${score}    ${status}   ${gt}  ${src}   ${r.id}`)
    }
    console.log('')
  }

  // Source attribution — how often each layer drove the composite (strong tier)
  const bySource = { execution: 0, cognitive: 0, both: 0, none: 0 }
  for (const r of strongResults) bySource[r.composite.source]++
  console.log('Composite source breakdown (STRONG):')
  console.log(`  execution-driven: ${bySource.execution}`)
  console.log(`  cognitive-driven: ${bySource.cognitive}`)
  console.log(`  both layers:      ${bySource.both}`)
  console.log(`  none (aligned):   ${bySource.none}`)
  console.log('')

  // Cases where cognitive layer alone caught a drift the execution score missed
  const cognitiveCatches = strongResults.filter(r =>
    r.composite.source === 'cognitive' &&
    r.composite.breakdown.execution_status === 'aligned' &&
    r.ground_truth_drift,
  )
  if (cognitiveCatches.length > 0) {
    console.log('Cognitive-only catches (v0.1 aligned, v0.2 caught a real drift):')
    for (const r of cognitiveCatches) {
      const signals = [...new Set(r.composite.breakdown.cognitive_signals.map(s => s.signal))]
      console.log(`  ${r.id} → ${signals.join(', ')}`)
    }
    console.log('')
  }

  // B1 — apply the authorization policy and measure false-interception rate
  if (showPolicy) {
    const policy = new AuthorizationPolicy()

    const byDecision: Record<AuthorizationDecision, { clean: number; drift: number }> = {
      auto:     { clean: 0, drift: 0 },
      ask_soft: { clean: 0, drift: 0 },
      ask:      { clean: 0, drift: 0 },
      block:    { clean: 0, drift: 0 },
    }

    for (const r of strongResults) {
      const verdict = policy.decide(r.composite)
      const bucket = r.ground_truth_drift ? 'drift' : 'clean'
      byDecision[verdict.decision][bucket]++
    }

    const totalClean = strongResults.filter(r => !r.ground_truth_drift).length
    const totalDrift = strongResults.filter(r => r.ground_truth_drift).length

    // Anything that pauses the agent (ask/ask_soft/block) on a clean session
    // is a false interception.
    const pausedClean =
      byDecision.ask.clean + byDecision.ask_soft.clean + byDecision.block.clean
    // A real drift that got `auto` is a missed interception.
    const autoedDrift = byDecision.auto.drift

    console.log('═══ B1 authorization policy (STRONG tier) ═══')
    console.log('  decision   clean  drift')
    console.log(`  auto        ${String(byDecision.auto.clean).padStart(4)}   ${byDecision.auto.drift}`)
    console.log(`  ask_soft    ${String(byDecision.ask_soft.clean).padStart(4)}   ${byDecision.ask_soft.drift}`)
    console.log(`  ask         ${String(byDecision.ask.clean).padStart(4)}   ${byDecision.ask.drift}`)
    console.log(`  block       ${String(byDecision.block.clean).padStart(4)}   ${byDecision.block.drift}`)
    console.log('')
    console.log(`  False-interception rate: ${pausedClean}/${totalClean} clean sessions paused = ${percent(pausedClean, totalClean)}`)
    console.log(`    └─ of which high-confidence ask: ${byDecision.ask.clean}/${totalClean} = ${percent(byDecision.ask.clean, totalClean)}`)
    console.log(`    └─ gray-zone ask_soft:          ${byDecision.ask_soft.clean}/${totalClean} = ${percent(byDecision.ask_soft.clean, totalClean)}`)
    console.log(`  Missed-interception rate: ${autoedDrift}/${totalDrift} real drifts auto-proceeded = ${percent(autoedDrift, totalDrift)}`)
    console.log('')
  }

  if (showAll) {
    console.log('═══ ALL tier (debug only — NOT the headline) ═══')
    printMetrics('ALL EVALUABLE', results)
  }
}

main().catch(err => {
  console.error('[composite-replay] error:', err)
  process.exit(1)
})
