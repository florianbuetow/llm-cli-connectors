import { lstat, unlink } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { BridgeError } from '../domain/chat-completion.js'

export async function prepareSocketPath(path: string): Promise<void> {
  let original
  try {
    original = await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return
    throw error
  }
  if (!original.isSocket() || original.uid !== process.getuid?.())
    throw new BridgeError(
      'conflict',
      'socket path is not an owned Unix socket',
      null,
    )
  const stale = await new Promise<boolean>((resolve, reject) => {
    const socket = createConnection({ path })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy()
      if (error.code === 'ECONNREFUSED') resolve(true)
      else reject(error)
    })
  })
  if (!stale)
    throw new BridgeError(
      'conflict',
      'another router is listening on this socket',
      null,
    )
  const current = await lstat(path)
  if (current.ino !== original.ino || current.dev !== original.dev)
    throw new BridgeError(
      'conflict',
      'socket ownership changed during startup',
      null,
    )
  await unlink(path)
}
