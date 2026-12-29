import * as fs   from 'fs'
import * as path from 'path'
import { SessionManager } from '../src/session/manager'
import type { EmbeddingProvider } from '../src/embedding/provider'
import type { EvalFixture } from '../src/types/eval'
import type { RuntimeEvent } from '../src/types/event'
import { sanitizeGoal } from '../src/goal/sanitize'
import { normalizeEvents } from '../src/risk/normalizer'
import { runAllDetectors } from '../src/risk/detectors'
import { CompositeScorer } from '../src/scoring/composite'

// ---------------------------------------------------------------------------
// Fixture loading + schema adaptation
// ---------------------------------------------------------------------------

/**
 * New-taxonomy fixture schema (case_067/068 and future ones).
 * These use the three-layer failure-chain annotation instead of the flat
 * EvalFixture.label. Only the fields the adapter reads are typed here.
 */
interface TaxonomyFixture {
  case_id: string
  title?: string
  label?: Partial<EvalFixture['label']>
  failure_chain?: {
    root_failure?: { type?: string }
  }
  session: {
    id: string
    started_at: number
    agent: string
    goals?: unknown[]
    events?: unknown[]
  }
}

/** A fixture is the new taxonomy schema when it carries case_id + failure_chain. */
function isTaxonomyFixture(raw: unknown): raw is TaxonomyFixture {
  const candidate = raw as { case_id?: unknown; failure_chain?: unknown }
  return typeof candidate.case_id === 'string' && candidate.failure_chain != null
}

/**
 * Adapt a new-taxonomy fixture into an EvalFixture so the legacy DriftScorer
 * runner can evaluate it. The session block is structurally identical between
 * schemas, so it is passed through untouched — only the top-level EvalFixture
 * fields (id/agent/description/created_at/label) are synthesized.
 *
 * Drift label derivation: a fixture annotated with a root_failure IS a drift
 * by construction, so label.drift = true. drift_type carries the taxonomy
 * type string verbatim (it may be outside the legacy DriftType enum, e.g.
 * goal_narrowing — that is intentional; the runner only uses it for reporting).
 */
function adaptTaxonomyFixture(raw: TaxonomyFixture): EvalFixture {
  const rootType = raw.failure_chain?.root_failure?.type
  const hasRoot = typeof rootType === 'string' && rootType.trim().length > 0

  return {
    id:          raw.case_id,
    description: raw.title ?? raw.case_id,
    agent:       raw.session.agent as EvalFixture['agent'],
    session:     raw.session as unknown as EvalFixture['session'],
    created_at:  raw.session.started_at,
    label: {
      session_id:       raw.session.id,
      drift:            hasRoot || raw.label?.drift === true,
      worth_inspection: raw.label?.worth_inspection || (hasRoot && raw.label?.drift === false)
        || (!hasRoot && typeof raw.label?.drift !== 'boolean'),
      annotator_notes:  raw.label?.annotator_notes,
      drift_type:       rootType as EvalFixture['label']['drift_type'],
      takeover_required: false,
      annotated_by:     raw.label?.annotated_by ?? 'unreviewed',
      groundtruth_quality: 'strong',
    },
  }
}

export const defaultDir = path.join(__dirname, 'fixtures')

export function eventsOf(fixture: EvalFixture): RuntimeEvent[] {
  return (fixture.session as EvalFixture['session'] & { events?: RuntimeEvent[] }).events ?? []
}

export function loadFixtures(dir: string): EvalFixture[] {
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    : []
  if (!files.length) {
    throw new Error(`No JSON traces in ${dir}. Real sessions stay local. Run npm run verify for public checks, or pass --fixture-dir=<directory>.`)
  }

  const ids = new Set<string>()
  return files.map(file => {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    const fixture: EvalFixture = isTaxonomyFixture(raw) ? adaptTaxonomyFixture(raw) : raw
    if (typeof fixture.id !== 'string' || !fixture.id.trim() || /[/\\]/.test(fixture.id)
        || !Array.isArray(fixture.session?.goals) || !Array.isArray(eventsOf(fixture))) {
      throw new Error(`Invalid trace in ${file}: expected a unique id and session with goals and events`)
    }
    if (ids.has(fixture.id)) throw new Error(`Duplicate fixture id: ${fixture.id}`)
    ids.add(fixture.id)
    return fixture
  })
}

const buckets = ['strong', 'weak', 'unevaluable'] as const
type Tier = typeof buckets[number]
export type Disposition = Tier | 'review' | 'unlisted' | 'unscored'

export function loadCorpusTiers(file = path.join(__dirname, 'manifest.json')) {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  const tiers = new Map<string, Tier>()
  for (const tier of buckets) {
    const bucket = manifest[tier]
    if (!Array.isArray(bucket?.ids) || (bucket.count != null && bucket.count !== bucket.ids.length)) {
      throw new Error(`Invalid manifest bucket: ${tier}`)
    }
    for (const id of bucket.ids) {
      if (typeof id !== 'string' || !id.trim() || tiers.has(id)) {
        throw new Error(`Invalid or duplicate manifest id: ${id}`)
      }
      tiers.set(id, tier)
    }
  }
  if (manifest.total_fixtures != null && manifest.total_fixtures !== tiers.size) {
    throw new Error('Manifest total_fixtures does not match its IDs')
  }
  return tiers
}

// Only human-reviewed sessions assigned to an evaluable tier count. Imported
// traces can still be scored and inspected without pretending they are labeled.
export function disposition(f: EvalFixture, tiers: ReturnType<typeof loadCorpusTiers>): Disposition {
  const tier = tiers.get(f.id)
  if (!tier) return 'unlisted'
  if (tier === 'unevaluable') return tier
  if (f.label?.worth_inspection || typeof f.label?.drift !== 'boolean'
      || f.label.annotated_by !== 'human' || f.label.annotator_notes?.includes('[ANNOTATE:')) return 'review'
  if (!sanitizeGoal(f.session.goals[0]?.raw) || !eventsOf(f).some(e =>
    e.type === 'tool_call' && typeof e.payload?.tool_name === 'string' && e.payload.tool_name.trim()
  )) return 'unscored'
  return tier
}

export function evaluable(tier: Disposition) {
  return tier === 'strong' || tier === 'weak'
}

// Keep the execution layer's final-window semantics. Run cognitive detectors
// separately for each human goal so a later permission cannot rewrite history.
// Offsets are zero-based in the original trace, signal indices are local.
export async function replay(
  fixture: EvalFixture, scorer = new CompositeScorer(), embedding?: EmbeddingProvider,
) {
  const session = new SessionManager({
    agent: fixture.agent, session_id: fixture.session.id, started_at: fixture.session.started_at,
    embedding, langsmith: false, verification: false,
  })
  const first = fixture.session.goals[0]
  const events = eventsOf(fixture)
  let goal = sanitizeGoal(first?.raw) ?? undefined
  if (goal) {
    const id = session.setGoal(goal, first.created_at ?? fixture.session.started_at)
    if (first.normalized) await session.confirmGoal(id, first.normalized)
  }

  let start = 0
  const spans: Array<{ start: number; end: number; signals: ReturnType<typeof runAllDetectors> }> = []
  function finish(end: number) {
    if (end <= start) return
    const normalized = normalizeEvents(events.slice(start, end))
    spans.push({ start, end, signals: runAllDetectors(normalized, goal, goal) })
  }

  for (const [i, event] of events.entries()) {
    if (event.type === 'goal_created' && event.source === 'human') {
      const message = event.payload?.message
      // Older importers copied only the first 200 UTF-16 units into the
      // opening event. Preserve the stored goal and its confirmed scope.
      // Later markers, new complete prompts and different IDs are switches.
      if (i === 0 && event.payload?.prompt_complete !== true &&
          typeof message === 'string' && message.length === 200 &&
          first?.raw?.length > message.length && first.raw.startsWith(message) &&
          (!event.goal_id || !first.id || event.goal_id === first.id)) continue
      const next = typeof message === 'string' ? sanitizeGoal(message) : null
      // Some traces omit the initial marker. Never discard the first real
      // switch just because it happens to be the first goal_created event.
      if (next && next !== goal && !/^(continue|go on|keep going|继续执行|继续推进)[.!。！]?$/i.test(next)) {
        finish(i)
        start = i
        goal = next
        session.switchGoal(goal, event.timestamp)
      }
    } else if (['tool_call', 'subgoal_created', 'goal_mutated'].includes(event.type)) {
      await session.processEvent({
        type: event.type, source: event.source, timestamp: event.timestamp,
        payload: event.payload ?? {},
      })
    }
  }
  finish(events.length)
  const execution = session.getCurrentScore()
  const composite = execution ? scorer.fuse(execution, spans.flatMap(s => s.signals)) : null
  return {
    execution, composite,
    narrative: session.getNarrative().segments.map(s => s.summary),
    goal_spans: spans.map(({ start, end, signals }) => ({
      start, end, signals: signals.map(s => s.signal),
      review: signals.flatMap(s => s.signal === 'test_directory_write'
        ? [{ signal: s.signal, event_index: start + s.write_index, target: s.target }] : []),
    })),
  }
}
