import { EventEmitter } from 'node:events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  lstat: vi.fn(),
  unlink: vi.fn(),
  createConnection: vi.fn(),
}))

vi.mock('node:fs/promises', () => ({
  lstat: mocks.lstat,
  unlink: mocks.unlink,
}))
vi.mock('node:net', () => ({ createConnection: mocks.createConnection }))

import { prepareSocketPath } from '../../src/cli/socket-path.js'

function status(
  options: {
    socket?: boolean
    uid?: number
    ino?: number
    dev?: number
  } = {},
) {
  return {
    isSocket: () => options.socket ?? true,
    uid: options.uid ?? process.getuid?.(),
    ino: options.ino ?? 10,
    dev: options.dev ?? 20,
  }
}

function connection() {
  const socket = new EventEmitter() as EventEmitter & {
    destroy: ReturnType<typeof vi.fn>
  }
  socket.destroy = vi.fn()
  mocks.createConnection.mockReturnValue(socket)
  return socket
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.unlink.mockResolvedValue(undefined)
})

describe('router socket path ownership', () => {
  it('accepts an absent path and propagates unrelated stat errors', async () => {
    mocks.lstat.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
    )
    await expect(
      prepareSocketPath('/tmp/missing.sock'),
    ).resolves.toBeUndefined()
    expect(mocks.createConnection).not.toHaveBeenCalled()

    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    mocks.lstat.mockRejectedValueOnce(denied)
    await expect(prepareSocketPath('/tmp/denied.sock')).rejects.toBe(denied)
  })

  it.each([
    status({ socket: false }),
    status({ uid: (process.getuid?.() ?? 0) + 1 }),
  ])('rejects non-socket or foreign-owned paths', async (original) => {
    mocks.lstat.mockResolvedValue(original)
    await expect(prepareSocketPath('/tmp/router.sock')).rejects.toMatchObject({
      code: 'conflict',
      message: 'socket path is not an owned Unix socket',
    })
    expect(mocks.createConnection).not.toHaveBeenCalled()
    expect(mocks.unlink).not.toHaveBeenCalled()
  })

  it('preserves a live listener and destroys the probe socket', async () => {
    mocks.lstat.mockResolvedValue(status())
    const socket = connection()
    const pending = prepareSocketPath('/tmp/router.sock')
    await vi.waitFor(() =>
      expect(mocks.createConnection).toHaveBeenCalledOnce(),
    )
    socket.emit('connect')
    await expect(pending).rejects.toMatchObject({
      code: 'conflict',
      message: 'another router is listening on this socket',
    })
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(mocks.unlink).not.toHaveBeenCalled()
  })

  it('removes only the same stale socket inode and device', async () => {
    mocks.lstat.mockResolvedValueOnce(status()).mockResolvedValueOnce(status())
    const socket = connection()
    const pending = prepareSocketPath('/tmp/router.sock')
    await vi.waitFor(() =>
      expect(mocks.createConnection).toHaveBeenCalledOnce(),
    )
    socket.emit(
      'error',
      Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
    )
    await expect(pending).resolves.toBeUndefined()
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(mocks.unlink).toHaveBeenCalledWith('/tmp/router.sock')
  })

  it.each([status({ ino: 11, dev: 20 }), status({ ino: 10, dev: 21 })])(
    'rejects a socket replaced during the stale probe',
    async (replacement) => {
      mocks.lstat
        .mockResolvedValueOnce(status())
        .mockResolvedValueOnce(replacement)
      const socket = connection()
      const pending = prepareSocketPath('/tmp/router.sock')
      await vi.waitFor(() =>
        expect(mocks.createConnection).toHaveBeenCalledOnce(),
      )
      socket.emit(
        'error',
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      )
      await expect(pending).rejects.toMatchObject({
        code: 'conflict',
        message: 'socket ownership changed during startup',
      })
      expect(mocks.unlink).not.toHaveBeenCalled()
    },
  )

  it('propagates probe errors other than connection refused', async () => {
    mocks.lstat.mockResolvedValue(status())
    const socket = connection()
    const pending = prepareSocketPath('/tmp/router.sock')
    await vi.waitFor(() =>
      expect(mocks.createConnection).toHaveBeenCalledOnce(),
    )
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    socket.emit('error', denied)
    await expect(pending).rejects.toBe(denied)
    expect(socket.destroy).toHaveBeenCalledOnce()
    expect(mocks.unlink).not.toHaveBeenCalled()
  })
})
