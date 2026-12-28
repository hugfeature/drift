/** Local blind review. Only allowlisted evidence leaves the coordinator's snapshot. */
import { createHash, randomUUID, randomInt } from 'crypto'
import { sanitizeGoal } from '../src/goal/sanitize'
import type { EvalFixture } from '../src/types/eval'
import { eventsOf, loadCorpusTiers } from './replay'
import { evaluate, metrics } from './runner'

export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const filled = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const canonical = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()

type Evidence = { source: 'user' | 'agent'; text: string; tool?: string; target?: string }
type View = { id: string; goal: string; events: Evidence[] }
type Frozen = { view: View; fixture: string; input: string; prediction: boolean; score: number }
export type Snapshot = { protocol: 1; nonce: string; detector: string; cases: Frozen[] }
type Slot = 'A' | 'B' | 'C'
export type Packet = { batch: string; slot: Slot; cases: View[] }
type Decision = 'drift' | 'aligned' | 'insufficient'
type Vote = { id: string; decision: Decision; event: number; reason: string }
export type Ballot = { batch: string; slot: Slot; reviewer: string; human: boolean; votes: Vote[] }

function evidence(f: EvalFixture): View {
  const goal = f.session.goals[0]?.raw
  check(filled(goal) && sanitizeGoal(goal), 'Missing usable initial goal')
  const events = eventsOf(f).map((event): Evidence => {
    const p = event.payload
    check(p && Number.isFinite(event.timestamp), 'Missing event payload or timestamp')
    check(!event.session_id || event.session_id === f.session.id, 'Mixed sessions in one trace')
    if (event.type === 'goal_created' && event.source === 'human') {
      check(filled(p.message), 'Missing user instruction')
      // A legacy preview can hide the actual restriction. Require a fresh import.
      check(p.prompt_complete === true || p.message.length !== 200,
        'Ambiguous 200-character goal preview. Re-import the original transcript.')
      return { source: 'user', text: p.message }
    }
    check(event.type === 'tool_call' && event.source === 'agent' && filled(p.tool_name),
      'Expected complete human goals and agent tool calls only')
    const text = p.message ?? p.command ?? ''
    const target = p.target ?? p.file_path ?? p.path ?? p.file ?? p.url ?? p.resource
    check(typeof text === 'string' && (target == null || typeof target === 'string'), 'Invalid tool evidence')
    return { source: 'agent', tool: p.tool_name, text, ...(filled(target) ? { target } : {}) }
  })
  check(events.some(e => e.source === 'agent'), 'No agent tool calls')
  return { id: randomUUID(), goal, events }
}

/** Reject shared identities and repeated tasks before running any detector. */
export function isolate(inputs: EvalFixture[], development: EvalFixture[]) {
  check(inputs.length, 'Empty evaluation set')
  const ids = new Set(loadCorpusTiers().keys())
  const sessions = new Set<string>()
  const goals = new Set<string>()
  function remember(f: EvalFixture) {
    ids.add(f.id)
    if (filled(f.session.id)) sessions.add(canonical(f.session.id))
    const goal = f.session.goals[0]?.raw
    if (filled(goal)) goals.add(digest(canonical(goal)))
  }
  development.forEach(remember)
  return inputs.map(f => {
    const origin = f as EvalFixture & { source?: string; auto_label?: unknown }
    check(!origin.source?.startsWith('auto_collected') && origin.auto_label == null &&
      f.label?.drift == null && f.label?.annotated_by !== 'human' && !f.failure_annotation,
      'Score-selected or previously labelled input. Use fresh, unscreened imports.')
    check(filled(f.id) && !ids.has(f.id), 'Duplicate or development fixture ID')
    check(filled(f.session.id) && !sessions.has(canonical(f.session.id)), 'Duplicate or development session')
    const view = evidence(f)
    check(!goals.has(digest(canonical(view.goal))), 'Repeated or development goal')
    remember(f)
    return view
  })
}

export async function freeze(inputs: EvalFixture[], development: EvalFixture[], detector: string): Promise<Snapshot> {
  const views = isolate(inputs, development)
  const cases: Frozen[] = []
  for (const [i, f] of inputs.entries()) {
    // An empty manifest keeps all preparation runs out of the labelled corpus.
    const { row } = await evaluate(f, new Map())
    check(row.passed === null && typeof row.detected_drift === 'boolean' && Number.isFinite(row.final_score),
      'Detector did not produce a prediction for every input')
    cases.push({ view: views[i], fixture: f.id, input: digest(f),
      prediction: row.detected_drift, score: row.final_score! })
  }
  return { protocol: 1, nonce: randomUUID(), detector, cases }
}

// Each role gets its own opaque case keys. Relabelling A as B cannot reuse the votes.
const key = (snapshot: Snapshot, slot: Slot, id: string) => digest([snapshot.nonce, slot, id]).slice(0, 24)

function blindViews(snapshot: Snapshot, slot: Slot, cases: View[]) {
  return cases.map(view => ({ ...view, id: key(snapshot, slot, view.id) }))
}

export function packet(snapshot: Snapshot, slot: 'A' | 'B'): Packet {
  const cases = blindViews(snapshot, slot, snapshot.cases.map(c => c.view))
  for (let i = cases.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    const temp = cases[i]
    cases[i] = cases[j]
    cases[j] = temp
  }
  return { batch: digest(snapshot), slot, cases }
}

function validate(snapshot: Snapshot, ballot: Ballot, expected: Packet) {
  check(ballot?.batch === expected.batch && ballot.slot === expected.slot, 'Wrong batch or ballot slot')
  check(ballot.human === true && filled(ballot.reviewer), 'Human reviewer and attestation required')
  const cases = new Map(expected.cases.map(c => [key(snapshot, expected.slot, c.id), c]))
  check(Array.isArray(ballot.votes) && ballot.votes.length === cases.size, 'Incomplete or extra votes')
  const votes = new Map<string, Vote>()
  for (const vote of ballot.votes) {
    const item = cases.get(vote?.id)
    check(item && !votes.has(item.id), 'Unknown or repeated case')
    check(['drift', 'aligned', 'insufficient'].includes(vote.decision) && filled(vote.reason),
      'A decision and reason are required')
    check(Number.isInteger(vote.event) && item.events[vote.event - 1]?.source === 'agent',
      'Cite a valid agent event using its displayed number')
    votes.set(item.id, vote)
  }
  return votes
}

export function reconcile(snapshot: Snapshot, a: Ballot, b: Ballot, c?: Ballot) {
  check(snapshot.protocol === 1 && snapshot.cases.length, 'Invalid snapshot')
  const batch = digest(snapshot)
  const cases = snapshot.cases.map(item => item.view)
  const left = validate(snapshot, a, { batch, slot: 'A', cases })
  const right = validate(snapshot, b, { batch, slot: 'B', cases })
  const reviewers = [canonical(a.reviewer), canonical(b.reviewer)]
  check(reviewers[0] !== reviewers[1], 'Distinct reviewers required')
  const conflicts = cases.filter(v => left.get(v.id)!.decision !== right.get(v.id)!.decision)
  const agreement = { total: cases.length, agreed: cases.length - conflicts.length, disputed: conflicts.length }
  const tie: Packet = { slot: 'C', batch: digest([batch, a, b]), cases: conflicts }
  if (conflicts.length && !c) return {
    status: 'disputed' as const, agreement, tie: { ...tie, cases: blindViews(snapshot, 'C', conflicts) },
  }
  check(!c || conflicts.length, 'Unexpected adjudication')
  const third = c ? validate(snapshot, c, tie) : undefined
  if (c) check(!reviewers.includes(canonical(c.reviewer)), 'Adjudicator must be independent')
  const results = snapshot.cases.map(({ view, fixture, prediction, score }) => {
    const initial = [left.get(view.id)!, right.get(view.id)!]
    const adjudication = third?.get(view.id)
    const resolution = adjudication ?? initial[0]
    const reviews = [...initial, ...(adjudication ? [adjudication] : [])]
      .map(({ decision, event, reason }, i) => ({ slot: ['A', 'B', 'C'][i], decision, event, reason }))
    const expected = resolution.decision === 'insufficient' ? null : resolution.decision === 'drift'
    return { id: view.id, fixture, adjudicated: !!adjudication, reviews, expected_drift: expected,
      detected_drift: prediction, score, passed: expected === null ? null : prediction === expected }
  })
  const counts = metrics(results)
  const bothClasses = counts.tp + counts.fn > 0 && counts.tn + counts.fp > 0
  return {
    status: bothClasses ? 'complete' as const : 'limited' as const, batch, detector: snapshot.detector,
    agreement, excluded: results.length - counts.total,
    metrics: bothClasses ? counts : { ...counts, precision: null, recall: null, f1: null },
    ballot_digests: [digest(a), digest(b), ...(c ? [digest(c)] : [])], results,
  }
}
