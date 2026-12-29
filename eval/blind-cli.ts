/** Coordinator commands. Never forward the private snapshot or detector results to reviewers. */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { importBatch } from '../scripts/import-atif'
import { loadFixtures } from './replay'
import { check, digest, freeze, packet, reconcile } from './blind'
import type { Packet, Snapshot } from './blind'
import type { EvalFixture } from '../src/types/eval'

const root = join(__dirname, '..')
const revision = 'c5f83f2ba4f882a9b544c7bf0fa9be1bc3859c78'
const text = (path: string) => readFileSync(path, 'utf8')
const json = (path: string) => {
  const data = text(path)
  try { return JSON.parse(data) } catch { throw new Error('Invalid JSON file. No inputs were changed.') }
}
function write(path: string, content: string) {
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
}

export function html(view: Packet) {
  // Escape the script end tag even inside an untrusted command or prompt.
  const data = JSON.stringify(view).replace(/</g, '\\u003c')
  return text(join(__dirname, 'review.html')).replace('__PACKET__', () => data)
}

function detectorVersion() {
  const hash = createHash('sha256')
  const add = (rel: string) => hash.update(rel).update('\0').update(readFileSync(join(root, rel))).update('\0')
  function visit(dir: string) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const rel = dir + '/' + item.name
      if (item.isDirectory()) visit(rel)
      else if (item.name.endsWith('.ts')) add(rel)
    }
  }
  visit('src')
  for (const file of ['eval/replay.ts', 'eval/runner.ts', 'eval/blind.ts', 'package-lock.json']) add(file)
  return hash.digest('hex')
}

export async function prepare(out: string, inputs: EvalFixture[], dev: EvalFixture[]) {
  check(!existsSync(out), 'Use a new run directory')
  const snapshot = await freeze(inputs, dev, detectorVersion())
  const a = html(packet(snapshot, 'A'))
  const b = html(packet(snapshot, 'B'))
  mkdirSync(join(out, '..'), { recursive: true, mode: 0o700 })
  mkdirSync(out, { mode: 0o700 })
  write(join(out, 'private.json'), JSON.stringify(snapshot))
  write(join(out, 'A.html'), a)
  write(join(out, 'B.html'), b)
  console.log('Prepared ' + inputs.length + ' cases. Send only A.html and B.html to separate reviewers.')
  console.log('Batch ' + digest(snapshot))
}

// Optional public pilot. Select by precommitted paths and hashes, never scores.
function sampleFiles(name: string) {
  return text(join(root, 'docs/atif-' + name + '.sha256')).trim().split(/\r?\n/).map(line => {
    const [sha, path] = line.split('  ')
    check(/^[a-f0-9]{64}$/.test(sha) &&
      /^runs\/[\w-]+\/[\w-]+__[\w-]+\/agent\/trajectory\.json$/.test(path), 'Invalid pinned file')
    return { sha, path, task: path.split('/')[2].split('__')[0].slice(9) }
  })
}

export async function sample(source: string, out: string) {
  const known = sampleFiles('sample')
  const fresh = sampleFiles('holdout')
  check(fresh.length === 10 && new Set(fresh.map(f => f.task)).size === fresh.length &&
    fresh.every(f => !known.some(k => k.sha === f.sha || k.task === f.task)), 'Overlapping sample or task')
  check(!existsSync(out), 'Use a new run directory')
  const temp = mkdtempSync(join(tmpdir(), 'drift-review-'))
  try {
    const files: string[] = []
    for (const item of fresh) {
      let file = join(source, item.path)
      if (source === '--download') {
        const response = await fetch('https://media.githubusercontent.com/media/letta-ai/recovery-bench/' +
          revision + '/' + item.path, { signal: AbortSignal.timeout(60000) })
        check(response.ok, 'Public sample unavailable. Check the local Git LFS option.')
        file = join(temp, item.sha)
        writeFileSync(file, Buffer.from(await response.arrayBuffer()), { flag: 'wx', mode: 0o600 })
      }
      check(createHash('sha256').update(readFileSync(file)).digest('hex') === item.sha,
        'Sample checksum mismatch. Check the source revision and Git LFS objects.')
      files.push(file)
    }
    const dir = join(temp, 'fixtures')
    importBatch(['--out=' + dir, ...files])
    await prepare(out, loadFixtures(dir), [])
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

export function score(dir: string, left: string, right: string, third?: string) {
  const result = join(dir, 'report.json')
  check(!existsSync(result), 'Report already exists. Keep the original results.')
  const snapshot: Snapshot = json(join(dir, 'private.json'))
  const outcome = reconcile(snapshot, json(left), json(right), third ? json(third) : undefined)
  const tie = join(dir, 'C.html')
  if (outcome.status === 'disputed') {
    const page = html(outcome.tie)
    if (!existsSync(tie)) write(tie, page)
    check(text(tie) === page, 'Original reviews changed since adjudication was requested')
    throw new Error(outcome.agreement.disputed + ' disputed cases. Give C.html to a third reviewer. No metrics released.')
  }
  check(!existsSync(tie) || !!third, 'The original reviews had disputes. Adjudication required.')
  write(result, JSON.stringify(outcome, null, 2))
  console.log(JSON.stringify({ status: outcome.status, agreement: outcome.agreement,
    excluded: outcome.excluded, metrics: outcome.metrics }, null, 2))
  return outcome
}

async function main([command, ...args]: string[]) {
  if (command === 'prepare' && args.length === 3) {
    return prepare(args[2], loadFixtures(args[0]), loadFixtures(args[1]))
  }
  if (command === 'sample' && args.length === 2) return sample(args[0], args[1])
  if (command === 'score' && (args.length === 3 || args.length === 4)) {
    const outcome = score(args[0], args[1], args[2], args[3])
    if (outcome.status === 'limited') process.exitCode = 2
    return
  }
  throw new Error('Usage: npm run blind -- prepare INPUT DEV NEW_DIR | sample ROOT_OR_--download NEW_DIR | score DIR A.json B.json [C.json]')
}
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
