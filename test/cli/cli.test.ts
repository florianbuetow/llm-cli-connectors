import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const CLI = join(process.cwd(), 'dist', 'index.js')
const directories: string[] = []

interface Result {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

function runCli(args: readonly string[]): Result {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
  })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function configuration(content: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-cli-test-'))
  directories.push(directory)
  const path = join(directory, 'config.json')
  writeFileSync(path, JSON.stringify(content))
  return path
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('built CLI', () => {
  it('prints bridge usage and exits successfully for --help', () => {
    const result = runCli(['--help'])
    expect(result).toEqual({
      status: 0,
      stdout: expect.stringContaining('serve --config <file>'),
      stderr: '',
    })
    expect(result.stdout).toContain('mcp --config <file>')
    expect(result.stdout).not.toContain('summarize')
  })

  it.each([
    { args: [] },
    { args: ['unknown'] },
    { args: ['serve'] },
    { args: ['mcp', '--config'] },
  ])('reports usage errors for malformed arguments: %j', ({ args }) => {
    const result = runCli(args)
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('error:')
    expect(result.stderr).toContain('Usage:')
  })

  it('reports an unreadable server configuration as a runtime failure', () => {
    const result = runCli([
      'serve',
      '--config',
      join(tmpdir(), 'missing-bridge-config.json'),
    ])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('error: cannot read configuration:')
    expect(result.stderr).not.toContain('Usage:')
  })

  it('validates required MCP sidecar configuration fields', () => {
    const result = runCli([
      'mcp',
      '--config',
      configuration({ socketPath: '/tmp/router.sock', sessionId: 'session' }),
    ])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('error: token must be a nonempty string\n')
  })
})
