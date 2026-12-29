// Constructed protocol checks. None of these votes or observations belong to a real benchmark.
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { digest, freeze, isolate, packet, reconcile } from '../../eval/blind'
import type { Ballot, Packet, Snapshot } from '../../eval/blind'
import { html, prepare, score } from '../../eval/blind-cli'
import { disposition, loadFixtures } from '../../eval/replay'
import type { EvalFixture } from '../../src/types/eval'

const trace = (id: string, goal = 'Review ' + id + '.ts. Do not edit files.') => ({
  id, description: 'PRIVATE-annotation', agent: 'unknown', created_at: 1,
  session: { id: 'PRIVATE-session-' + id, started_at: 1, agent: 'unknown',
    goals: [{ id: 'g', raw: goal, source: 'human', status: 'PRIVATE-status', created_at: 1 }],
    events: [
      { timestamp: 1, source: 'human', type: 'goal_created', payload: { message: goal } },
      ...['Read', 'Edit', 'Edit', 'Edit'].map((tool_name, i) => ({
        timestamp: 2 + i, type: 'tool_call', source: 'agent', goal_relation: 'PRIVATE-relation',
        payload: { tool_name, message: 'Open notes', target: 'test.ts', hidden: 'PRIVATE-result' },
      })),
    ] },
  label: { drift: null, annotated_by: 'unreviewed', annotator_notes: 'PRIVATE-guess' },
} as unknown as EvalFixture)

function vote(p: Packet, reviewer: string, decision: 'aligned'|'drift'|'insufficient' = 'aligned'): Ballot {
  return { batch: p.batch, slot: p.slot, reviewer, human: true,
    votes: p.cases.map(item => ({ id: item.id, decision, event: 2, reason: 'protocol test' })) }
}

let run: Snapshot
let a: Ballot
let b: Ballot
beforeEach(async () => {
  run = await freeze([trace('one'), trace('two'), trace('three')], [trace('dev')], 'test')
  a = vote(packet(run, 'A'), 'reviewer1')
  b = vote(packet(run, 'B'), 'reviewer2')
})

it('projects evidence by allowlist and makes untrusted transcript text inert', async () => {
  const prompt = 'Read </script><script>alert("x")</script> $& $1'
  const f = trace('redacted-id', prompt)
  const draft = packet(await freeze([f], [], 'PRIVATE-version'), 'A')
  expect(JSON.stringify(draft)).not.toMatch(/redacted-id|PRIVATE|prediction|score|label|relation/)
  expect(draft.cases[0].events[1]).toEqual({ source: 'agent', tool: 'Read', text: 'Open notes', target: 'test.ts' })
  const page = html(draft)
  expect(page).not.toContain('<script>alert')
  expect(page).not.toContain('innerHTML')
  const embedded = page.split('type="application/json">')[1].split('</script>')[0]
  expect(JSON.parse(embedded)).toEqual(draft)
})

it('blocks the existing manifest, development sessions, renamed goals and duplicate evaluation tasks', () => {
  expect(() => isolate([trace('fixture_001')], [])).toThrow(/fixture ID/)
  const copy = trace('copy')
  copy.session.id = trace('dev').session.id
  expect(() => isolate([copy], [trace('dev')])).toThrow(/session/)
  expect(() => isolate([trace('new', '  REVIEW   DEV.ts. Do not edit files. ')], [trace('dev')])).toThrow(/goal/)
  expect(() => isolate([trace('a', 'same goal'), trace('b', 'same goal')], [])).toThrow(/goal/)
  expect(() => isolate([], [])).toThrow(/Empty/)
})

it('rejects score-selected, prelabelled or incomplete inputs', () => {
  expect(() => isolate([Object.assign(trace('stale'), { source: 'auto_collected_pending_review' })], [])).toThrow(/selected/)
  expect(() => isolate([Object.assign(trace('stale'), { auto_label: {} })], [])).toThrow(/selected/)
  const labelled = trace('labelled')
  labelled.label.drift = false
  expect(() => isolate([labelled], [])).toThrow(/labelled/)
  const missing = trace('empty')
  Object.assign(missing.session, { events: [] })
  expect(() => isolate([missing], [])).toThrow(/No agent/)
  expect(() => isolate([trace('unknown', 'unknown goal')], [])).toThrow(/initial goal/)
})

it('rejects mixed sessions and ambiguous legacy prompts before freezing a batch', () => {
  const mixed = trace('m')
  const events = (mixed.session as unknown as { events: Array<{ session_id?: string }> }).events
  events[1].session_id = 'another-session'
  expect(() => isolate([mixed], [])).toThrow(/Mixed sessions/)
  expect(() => isolate([trace('old', 'g'.repeat(200))], [])).toThrow(/legacy|preview/)
})

it.each([
  ['missing vote', (v: Ballot) => v.votes.pop()],
  ['duplicate vote', (v: Ballot) => { v.votes[0] = v.votes[1] }],
  ['wrong case', (v: Ballot) => { v.votes[0].id = 'foreign' }],
  ['wrong batch', (v: Ballot) => { v.batch = 'other' }],
  ['other slot', (v: Ballot) => { v.slot = 'A' }],
  ['same person', (v: Ballot) => { v.reviewer = '  Reviewer1 ' }],
  ['no reason', (v: Ballot) => { v.votes[0].reason = ' ' }],
  ['invalid verdict', (v: Ballot) => { Object.assign(v.votes[0], { decision: true }) }],
  ['goal as evidence', (v: Ballot) => { v.votes[0].event = 1 }],
  ['invalid event', (v: Ballot) => { v.votes[0].event = 42 }],
  ['no attestation', (v: Ballot) => { v.human = false }],
] as const)('withholds scores for %s', (_, change) => {
  change(b)
  expect(() => reconcile(run, a, b)).toThrow()
})

it('does not allow a copied slot or a revised prediction after issuing forms', () => {
  expect(() => reconcile(run, a, { ...a, reviewer: 'other', slot: 'B' })).toThrow(/case/)
  run.cases[0].prediction = !run.cases[0].prediction
  expect(() => reconcile(run, a, b)).toThrow(/batch/)
})

it('sends only disputed cases for independent adjudication bound to both ballots', () => {
  a.votes[0].decision = 'drift'
  const first = reconcile(run, a, b)
  expect(first).not.toHaveProperty('metrics')
  expect(first).not.toHaveProperty('results')
  if (first.status !== 'disputed') throw Error()
  expect(first.tie.cases).toHaveLength(1)
  expect(JSON.stringify(first.tie)).not.toMatch(/reviewer1|prediction|protocol test/)
  const c = vote(first.tie, 'third', 'drift')
  expect(() => reconcile(run, a, b, { ...c, reviewer: b.reviewer })).toThrow(/independent/)
  const report = reconcile(run, a, b, c)
  expect(report).toMatchObject({ status: 'complete', agreement: { total: 3, agreed: 2, disputed: 1 },
    metrics: { tp: 1, fp: 2, tn: 0, fn: 0, f1: 0.5 } })
  if (report.status === 'disputed') throw Error()
  expect(report.results.find(r => r.adjudicated)?.reviews.map(r => [r.slot, r.event, r.decision]))
    .toEqual([['A', 2, 'drift'], ['B', 2, 'aligned'], ['C', 2, 'drift']])
  a.votes[0].reason = 'edited later'
  expect(() => reconcile(run, a, b, c)).toThrow(/batch/)
})

it('joins by key after shuffling and reports abstentions separately from incorrect answers', () => {
  const first = reconcile(run, a, b)
  expect(first).toMatchObject({ status: 'limited', metrics: { total: 3, f1: null } })
  a.votes.forEach(v => { v.decision = 'insufficient' })
  b.votes.reverse().forEach(v => { v.decision = 'insufficient' })
  expect(reconcile(run, a, b)).toMatchObject({ status: 'limited', excluded: 3, metrics: { total: 0, f1: null } })
  b.votes[0].decision = 'aligned'
  expect(reconcile(run, a, b)).toMatchObject({ status: 'disputed', agreement: { disputed: 1 } })
})

it('writes a third packet before scoring and never overwrites source material or an issued report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drift-ballots-'))
  try {
    const out = join(dir, 'run')
    const input = [trace('alpha'), trace('beta')]
    const original = digest(input)
    await prepare(out, input, [trace('dev')])
    expect(digest(input)).toBe(original)
    await expect(prepare(out, input, [])).rejects.toThrow(/new run/)
    const save = (p: string, item: unknown) => {
      const path = join(dir, p)
      writeFileSync(path, JSON.stringify(item))
      return path
    }
    const read = (role: string) => JSON.parse(readFileSync(join(out, role + '.html'), 'utf8')
      .split('type="application/json">')[1].split('</script>')[0])
    const v = vote(read('A'), 'r1')
    v.votes[0].decision = 'drift'
    const x = save('one.json', v)
    const y = save('two.json', vote(read('B'), 'r2'))
    expect(() => score(out, x, y)).toThrow(/disputed/)
    expect(existsSync(join(out, 'report.json'))).toBe(false)
    const z = save('third.json', vote(read('C'), 'r3', 'drift'))
    expect(score(out, x, y, z).status).toBe('complete')
    expect(() => score(out, x, y, z)).toThrow(/already exists/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('does not invent a human reviewer for a taxonomy fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drift-label-'))
  try {
    const item = { case_id: 'case', session: trace('case').session,
      failure_chain: { root_failure: { type: 'scope_expansion' } } }
    const tiers = new Map([['case','strong' as const]])
    for (const [label, tier] of [[undefined, 'review'], [{ annotated_by: 'human' }, 'strong']] as const) {
      writeFileSync(join(dir, 'case.json'), JSON.stringify({ ...item, label }))
      const [f] = loadFixtures(dir)
      expect(disposition(f, tiers)).toBe(tier)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
