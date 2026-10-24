import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'

import type { BridgeEvent } from '../../src/application/complete-chat.js'

const execFileAsync = promisify(execFile)

export interface ExecutableEvidence {
  readonly sessionId: string
  readonly pid: number
  readonly configuredExecutable: string
  readonly observedExecutable: string
}

export function linuxProcessExecutablePath(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid < 1) {
    throw new Error('process ID must be a positive safe integer')
  }
  return `/proc/${String(pid)}/exe`
}

async function observedProcessExecutable(pid: number): Promise<string> {
  if (process.platform === 'linux') {
    return realpath(linuxProcessExecutablePath(pid))
  }
  if (process.platform === 'darwin') {
    const result = await execFileAsync(
      '/bin/ps',
      ['-ww', '-p', String(pid), '-o', 'comm='],
      { encoding: 'utf8', timeout: 5_000 },
    )
    return realpath(result.stdout.trim())
  }
  throw new Error(
    `executable evidence is unsupported on ${process.platform}; use Linux or macOS`,
  )
}

export async function verifyExecutables(
  events: readonly BridgeEvent[],
  executable: string,
): Promise<readonly ExecutableEvidence[]> {
  const configuredExecutable = await realpath(executable)
  return Promise.all(
    events
      .filter((event) => event.type === 'process')
      .map(async (event) => {
        const identity = event.data as { pid: number }
        const observedExecutable = await observedProcessExecutable(identity.pid)
        if (observedExecutable !== configuredExecutable) {
          throw new Error(
            `CLI process ${String(identity.pid)} runs ${observedExecutable}; expected ${configuredExecutable}`,
          )
        }
        return {
          sessionId: event.sessionId,
          pid: identity.pid,
          configuredExecutable,
          observedExecutable,
        }
      }),
  )
}
