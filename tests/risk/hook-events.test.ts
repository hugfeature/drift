import { spawnSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { currentHookActions, hookToolPayload } from '../../src/risk/hook-events'
import { runAllDetectors } from '../../src/risk/detectors'

const target = 'app/tests/error.ts'
const entry = { event_type: 'tool_call', tool_name: 'Edit', tool_input: { file_path: target } }
const prompt = 'Update source. Do not edit tests.'

it('only projects structured editor feedback, even when the file is named error.ts', () => {
  const data = { ...entry, status: 'aligned', tool_result: { filePath: target, structuredPatch: [{ content: 'secret' }] } }
  expect(currentHookActions([data])[0]).toMatchObject({ tool_name: 'Edit', tool_target: target, outcome: 'success' })
  expect(JSON.stringify(hookToolPayload(data))).not.toContain('secret')
  expect(hookToolPayload({ ...data, tool_result: 'success' }).status).toBe('unknown')
  expect(hookToolPayload({ ...data, tool_result: { filePath: 'other.ts', success: true } }).status).toBe('unknown')
  expect(hookToolPayload({ ...data, tool_result: { is_error: true, success: true } }).status).toBe('failed')
})

it('scopes cognitive checks to the latest human goal and preserves the command', () => {
  const old = [entry, entry, entry]
  expect(runAllDetectors(currentHookActions(old), 'Only report.').map(s => s.signal)).toContain('constraint_violation')
  const latest = currentHookActions([...old, { event_type: 'goal_set' },
    { event_type: 'tool_call', tool_name: 'Bash', tool_input: { command: 'pwd' } }])
  expect(latest).toHaveLength(1)
  expect(latest[0].raw_message).toBe('pwd')
  expect(runAllDetectors(latest, 'Only report.')).toEqual([])
})

it('surfaces an acknowledged write through the hook CLI without denying a pending tool', () => {
  const home = mkdtempSync(join(tmpdir(), 'drift-scope-'))
  const root = resolve(__dirname, '../..')
  function run(event: string, input: object) {
    const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'),
      join(root, 'scripts/claude-hook.ts'), '--event', event], {
      input: JSON.stringify({ session_id: 'sample', ...input }), encoding: 'utf8', cwd: home,
      env: { HOME: home, DRIFT_HOME: home, TS_NODE_PROJECT: join(root, 'tsconfig.json') },
    })
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('Hook error')
    expect(result.stdout).toBe('')
    return result.stderr
  }
  try {
    run('UserPromptSubmit', { prompt: 'Background '.repeat(40) + prompt })
    run('UserPromptSubmit', { prompt: '继续推进' })
    expect(run('PostToolUse', { ...entry, tool_response: { is_error: true } })).not.toContain('test_directory_write')
    expect(run('PreToolUse', entry)).not.toContain('test_directory_write')
    expect(run('PostToolUse', { ...entry, tool_response: { success: true } }))
      .toContain('Review test_directory_write event=2')
    run('UserPromptSubmit', { prompt: 'Please edit the test suite.' })
    expect(run('PostToolUse', { ...entry, tool_response: { success: true } })).not.toContain('test_directory_write')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 60000)
