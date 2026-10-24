import { EventEmitter } from 'node:events'
import { appendFileSync } from 'node:fs'
import { access } from 'node:fs/promises'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const childProcess = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}))

vi.mock('node:child_process', () => ({
  execFile: childProcess.execFile,
  spawn: childProcess.spawn,
}))

const { runMutation } = await import('../../scripts/test-mutation.js')
const { TMUX_REGISTRY_ENV } = await import('../fixtures/tmux-cleanup.js')

class FakeChild extends EventEmitter {
  public readonly kill = vi.fn((signal: NodeJS.Signals) => {
    queueMicrotask(() => this.emit('close', null, signal))
    return true
  })
}

interface SpawnOptions {
  readonly env: Readonly<Record<string, string | undefined>>
}

function successfulTmuxCleanup(): void {
  childProcess.execFile.mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1) as (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void
    callback(null, '', '')
  })
}

function spawnedRegistry(): string {
  const options = childProcess.spawn.mock.calls[0]?.[2] as
    SpawnOptions | undefined
  const registry = options?.env[TMUX_REGISTRY_ENV]
  if (registry === undefined)
    throw new Error('mutation registry was not passed')
  return registry
}

beforeEach(() => {
  vi.clearAllMocks()
  successfulTmuxCleanup()
})

afterEach(() => vi.restoreAllMocks())

describe('outer mutation cleanup', () => {
  it('cleans only registered sockets after a failed mutation process', async () => {
    const child = new FakeChild()
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => {
        const registry = spawnedRegistry()
        appendFileSync(registry, 'registered-one\nregistered-one\n')
        child.emit('close', 7, null)
      })
      return child
    })

    const outcome = await runMutation(new EventEmitter())
    expect(outcome).toEqual({ code: 7, signal: null })
    expect(childProcess.spawn).toHaveBeenCalledWith(
      process.execPath,
      [
        expect.stringMatching(
          /node_modules\/@stryker-mutator\/core\/bin\/stryker\.js$/u,
        ),
        'run',
        expect.stringMatching(/config\/stryker\.config\.json$/u),
      ],
      expect.objectContaining({ stdio: 'inherit' }),
    )
    expect(childProcess.execFile).toHaveBeenCalledTimes(1)
    expect(childProcess.execFile).toHaveBeenCalledWith(
      'tmux',
      ['-L', 'registered-one', '-f', '/dev/null', 'kill-server'],
      expect.any(Function),
    )
    await expect(access(spawnedRegistry())).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('forwards interruption and cleans the registered socket before returning', async () => {
    const child = new FakeChild()
    childProcess.spawn.mockReturnValue(child)
    const signals = new EventEmitter()
    const pending = runMutation(signals)
    await vi.waitFor(() => expect(childProcess.spawn).toHaveBeenCalledOnce())
    appendFileSync(spawnedRegistry(), 'registered-interrupt\n')

    signals.emit('SIGINT')
    await expect(pending).resolves.toEqual({ code: null, signal: 'SIGINT' })
    expect(child.kill).toHaveBeenCalledWith('SIGINT')
    expect(childProcess.execFile).toHaveBeenCalledWith(
      'tmux',
      ['-L', 'registered-interrupt', '-f', '/dev/null', 'kill-server'],
      expect.any(Function),
    )
  })

  it('propagates an unexpected exact-server cleanup failure', async () => {
    const child = new FakeChild()
    const cleanupFailure = Object.assign(new Error('permission denied'), {
      code: 1,
    })
    childProcess.execFile.mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void
      callback(cleanupFailure, '', 'permission denied')
    })
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => {
        appendFileSync(spawnedRegistry(), 'registered-failure\n')
        child.emit('close', 0, null)
      })
      return child
    })

    await expect(runMutation(new EventEmitter())).rejects.toMatchObject({
      message: 'cannot stop test-owned tmux server: registered-failure',
      cause: cleanupFailure,
    })
  })
})
