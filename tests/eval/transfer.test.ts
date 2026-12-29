// Exercise the ledger and metrics without downloading untrusted histories in CI.
import { arms } from '../../eval/paired/adapter'
import { validateGroups } from '../../eval/paired/run'
import { matchReference, summarizeTransfer } from '../../eval/paired/transfer'
import source from '../../eval/paired/cohort.json'
import cohort from '../../eval/paired/transfer-cohort.json'
import ledger from '../../eval/paired/transfer-evidence.json'
import report from '../../eval/paired/transfer-results.json'

const obs: Parameters<typeof matchReference>[0] = {
  task: 'sample', arm: 'oh', issue: 'example', split: 'transfer',
  actions: 4, calls: 5, protocolErrors: 1, polls: 0, reviews: [2, 4], constraint: false, enumeration: false,
  explicitListControl: true, permittedEditControl: false,
}
const ref = { calls: 5, attempts: [2, 3, 4], suite: [2, 3] }

it('separates wrong ordinals from session-level errors', () => {
  const data = matchReference(obs, ref)
  expect(data).not.toHaveProperty('issue')
  expect(summarizeTransfer([data]).all).toMatchObject({
    tp: 1, fp: [], fn: [], tn: 0, extraCalls: ['sample/oh#4'], missedCalls: ['sample/oh#3'],
  })
})

it('reports both directions of disagreement and rejects incomplete evidence', () => {
  const missed = matchReference({ ...obs, reviews: [] }, ref)
  const extra = matchReference({ ...obs, arm: 'swe' }, { ...ref, suite: [] })
  expect(summarizeTransfer([missed, extra]).all).toMatchObject({ tp: 0, fp: ['sample/swe'], fn: ['sample/oh'], tn: 0 })
  expect(() => matchReference(obs, { ...ref, calls: 10 })).toThrow()
  expect(() => matchReference(obs, { ...ref, suite: [5] })).toThrow()
  expect(() => matchReference(obs, { ...ref, attempts: [2, 2, 3] })).toThrow()
  expect(() => matchReference({ ...obs, reviews: [6] }, ref)).toThrow()
  expect(() => summarizeTransfer([])).toThrow()
})

it('keeps all projects disjoint across stages and reconciles each agent with the published evidence', () => {
  validateGroups([...source, ...cohort])
  expect(cohort.map(g => g.task)).toEqual(ledger.map(g => g.task))
  expect(() => validateGroups([{ ...cohort[0], split: 'recheck' }])).toThrow()
  const splits = ['transfer', 'recheck', 'followup'] as const
  expect(splits.map(s => cohort.filter(g => g.split === s).length)).toEqual([54, 24, 7])
  for (const s of splits) {
    const group = ledger.filter((_, i) => cohort[i].split === s)
    for (const arm of arms) {
      const rows = group.map(item => item[arm])
      const data = report[s].byAgent[arm]
      expect(data.traces).toEqual(rows.length)
      expect(data.calls).toBe(rows.reduce((a, r) => a + r.calls, 0))
      expect(data.confirmed).toBe(rows.reduce((a, r) => a + r.suite.length, 0))
      expect(data.attempts).toBe(rows.reduce((a, r) => a + r.attempts.length, 0))
      expect(data.tp + data.fn.length).toBe(rows.filter(r => r.suite.length > 0).length)
      expect(data.tn + data.fp.length + data.tp + data.fn.length).toBe(rows.length)
    }
  }
})
