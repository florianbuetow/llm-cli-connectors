import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }))

vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))

import {
  registerOwnedTmuxServer,
  stopOwnedTmuxServer,
  stopOwnedTmuxSession,
  TMUX_REGISTRY_ENV,
  TmuxCleanupError,
} from '../fixtures/tmux-cleanup.js'

type Callback = (
  error: (Error & { code?: string | number }) | null,
  stdout: string,
  stderr: string,
) => void

function result(
  error: (Error & { code?: string | number }) | null,
  stderr = '',
): void {
  mocks.execFile.mockImplementation((...values: unknown[]) => {
    const callback = values.at(-1) as Callback
    callback(error, '', stderr)
  })
}

beforeEach(() => vi.clearAllMocks())

describe('test-owned tmux cleanup', () => {
  it('kills only the exact dedicated tmux server', async () => {
    result(null)
    await expect(
      stopOwnedTmuxServer('bridge-owned-123'),
    ).resolves.toBeUndefined()
    expect(mocks.execFile).toHaveBeenCalledWith(
      'tmux',
      ['-L', 'bridge-owned-123', '-f', '/dev/null', 'kill-server'],
      expect.any(Function),
    )
  })

  it('kills only the exact session on the exact dedicated tmux server', async () => {
    result(null)
    await expect(
      stopOwnedTmuxSession('bridge-owned-123', 'session-owned-456'),
    ).resolves.toBeUndefined()
    expect(mocks.execFile).toHaveBeenCalledWith(
      'tmux',
      [
        '-L',
        'bridge-owned-123',
        '-f',
        '/dev/null',
        'kill-session',
        '-t',
        'session-owned-456',
      ],
      expect.any(Function),
    )
  })

  it('rejects unsafe session targeting before invoking tmux', async () => {
    await expect(
      stopOwnedTmuxSession('bridge-owned-123', '../another-session'),
    ).rejects.toMatchObject({ name: 'TmuxCleanupError' })
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('registers an exact owned socket before allocation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tmux-registry-test-'))
    const registry = join(directory, 'sockets')
    await writeFile(registry, '')
    const previous = process.env[TMUX_REGISTRY_ENV]
    process.env[TMUX_REGISTRY_ENV] = registry
    try {
      registerOwnedTmuxServer('bridge-owned-123')
      await expect(readFile(registry, 'utf8')).resolves.toBe(
        'bridge-owned-123\n',
      )
      expect(() => registerOwnedTmuxServer('../not-owned')).toThrow(
        'cannot stop test-owned tmux server',
      )
    } finally {
      if (previous === undefined) delete process.env[TMUX_REGISTRY_ENV]
      else process.env[TMUX_REGISTRY_ENV] = previous
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    'no server running on /private/tmp/tmux-501/bridge-missing',
    'error connecting to /private/tmp/tmux-501/bridge-missing (No such file or directory)',
  ])('is idempotent only for tmux absence: %s', async (stderr) => {
    result(Object.assign(new Error('tmux exited 1'), { code: 1 }), stderr)
    await expect(stopOwnedTmuxServer('bridge-missing')).resolves.toBeUndefined()
  })

  it.each([
    Object.assign(new Error('permission denied'), { code: 1 }),
    Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }),
  ])('propagates unexpected cleanup failure %#', async (failure) => {
    result(failure, 'permission denied')
    await expect(stopOwnedTmuxServer('bridge-owned-123')).rejects.toMatchObject(
      {
        name: 'TmuxCleanupError',
        message: 'cannot stop test-owned tmux server: bridge-owned-123',
        cause: failure,
      } satisfies Partial<TmuxCleanupError>,
    )
  })
})
