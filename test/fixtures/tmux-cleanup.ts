import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'

export const TMUX_REGISTRY_ENV = 'LLM_CLI_TEST_TMUX_REGISTRY'

function validSocket(socket: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(socket)
}

function validSession(session: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(session)
}

export function registerOwnedTmuxServer(socket: string): void {
  if (!validSocket(socket)) {
    throw new TmuxCleanupError(socket, {
      cause: new Error('invalid test-owned tmux socket name'),
    })
  }
  const registry = process.env[TMUX_REGISTRY_ENV]
  if (registry !== undefined) {
    appendFileSync(registry, `${socket}\n`, { encoding: 'utf8' })
  }
}

export class TmuxCleanupError extends Error {
  constructor(socket: string, options: ErrorOptions) {
    super(`cannot stop test-owned tmux server: ${socket}`, options)
    this.name = 'TmuxCleanupError'
  }
}

function isAbsent(error: Error, stderr: string): boolean {
  const code = 'code' in error ? error.code : undefined
  return (
    code === 1 &&
    (/no server running on/u.test(stderr) ||
      /error connecting to .+\(No such file or directory\)/u.test(stderr))
  )
}

/** Idempotently stops exactly one test-owned tmux server. */
export async function stopOwnedTmuxServer(socket: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      'tmux',
      ['-L', socket, '-f', '/dev/null', 'kill-server'],
      (error, _stdout, stderr) => {
        if (error === null || isAbsent(error, stderr)) {
          resolve()
          return
        }
        reject(new TmuxCleanupError(socket, { cause: error }))
      },
    )
  })
}

/** Stops exactly one session on a test-owned tmux server. */
export async function stopOwnedTmuxSession(
  socket: string,
  session: string,
): Promise<void> {
  if (!validSocket(socket) || !validSession(session)) {
    throw new TmuxCleanupError(socket, {
      cause: new Error('invalid test-owned tmux socket or session name'),
    })
  }
  await new Promise<void>((resolve, reject) => {
    execFile(
      'tmux',
      ['-L', socket, '-f', '/dev/null', 'kill-session', '-t', session],
      (error) => {
        if (error === null) {
          resolve()
          return
        }
        reject(new TmuxCleanupError(socket, { cause: error }))
      },
    )
  })
}
