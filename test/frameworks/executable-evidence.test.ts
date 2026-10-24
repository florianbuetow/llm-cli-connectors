import { realpath } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import type { BridgeEvent } from '../../src/application/complete-chat.js'
import {
  linuxProcessExecutablePath,
  verifyExecutables,
} from './executable-evidence.js'

function currentProcessEvent(): BridgeEvent {
  return {
    type: 'process',
    sessionId: 'current-node-session',
    data: { pid: process.pid },
  }
}

describe('real executable evidence', () => {
  it('uses the Linux procfs executable symlink used by WSL2', () => {
    expect(linuxProcessExecutablePath(42)).toBe('/proc/42/exe')
    expect(() => linuxProcessExecutablePath(0)).toThrow(
      'process ID must be a positive safe integer',
    )
  })

  it('proves the current process runs the configured Node executable', async () => {
    const expected = await realpath(process.execPath)
    await expect(
      verifyExecutables([currentProcessEvent()], process.execPath),
    ).resolves.toEqual([
      {
        sessionId: 'current-node-session',
        pid: process.pid,
        configuredExecutable: expected,
        observedExecutable: expected,
      },
    ])
  })

  it('rejects evidence when the observed process is a different executable', async () => {
    const wrong = await realpath('/usr/bin/false')
    await expect(
      verifyExecutables([currentProcessEvent()], wrong),
    ).rejects.toThrow(
      `CLI process ${String(process.pid)} runs ${await realpath(process.execPath)}; expected ${wrong}`,
    )
  })
})
