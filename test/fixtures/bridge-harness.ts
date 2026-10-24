import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startBridge } from '../../src/cli/serve.js'
import type { BridgeEvent } from '../../src/application/complete-chat.js'
import type { ServerConfiguration } from '../../src/cli/configuration.js'
import {
  registerOwnedTmuxServer,
  stopOwnedTmuxServer,
  stopOwnedTmuxSession,
} from './tmux-cleanup.js'

async function waitForClosed(
  events: readonly BridgeEvent[],
  sessionId: string,
  start: number,
): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (
      events
        .slice(start)
        .some(
          (event) => event.type === 'closed' && event.sessionId === sessionId,
        )
    ) {
      return
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10))
  }
  throw new Error(`session ${sessionId} did not close after its CLI stopped`)
}

export async function createBridgeHarness(model = 'fixture/default') {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-test-'))
  const events: BridgeEvent[] = []
  const apiKey = randomUUID()
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined) environment[name] = value
  const tmuxSocket = `bridge-${randomUUID()}`
  registerOwnedTmuxServer(tmuxSocket)
  environment['LLM_CLI_TMUX_SOCKET'] = tmuxSocket
  const configuration: ServerConfiguration = {
    host: '127.0.0.1',
    port: 0,
    stateDirectory: join(directory, 'sessions'),
    socketPath: join(directory, 'router.sock'),
    requestTimeoutMs: 15000,
    toolTimeoutMs: 15000,
    idleTimeoutMs: 60000,
    maxBodyBytes: 1024 * 1024,
    credentials: [{ key: apiKey, scope: 'shared-test-owner' }],
    models: [
      {
        id: model,
        backend: 'fixture',
        executable: process.execPath,
        workspace: directory,
        model: 'fixture',
        settings: { args: [resolve('test/fixtures/agent.mjs')] },
        environment: {},
      },
    ],
  }
  let server: Awaited<ReturnType<typeof startBridge>>
  try {
    server = await startBridge(configuration, {
      entrypoint: resolve('dist/index.js'),
      nodeExecutable: process.execPath,
      environment,
      event: (event) => events.push(event),
    })
  } catch (error) {
    await stopOwnedTmuxServer(tmuxSocket)
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return {
    baseUrl: server.baseUrl,
    model,
    apiKey,
    events,
    retireSession: async (sessionId: string) => {
      const identity = events.find(
        (event) => event.type === 'process' && event.sessionId === sessionId,
      )?.data as { tmuxSession?: unknown } | undefined
      if (typeof identity?.tmuxSession !== 'string') {
        throw new Error(`session ${sessionId} has no tmux process identity`)
      }
      const start = events.length
      await stopOwnedTmuxSession(tmuxSocket, identity.tmuxSession)
      await waitForClosed(events, sessionId, start)
    },
    close: async () => {
      const independentStop = stopOwnedTmuxServer(tmuxSocket)
      const [serverResult, tmuxResult] = await Promise.allSettled([
        server.close(),
        independentStop,
      ])
      await rm(directory, { recursive: true, force: true })
      if (serverResult.status === 'rejected') throw serverResult.reason
      if (tmuxResult.status === 'rejected') throw tmuxResult.reason
    },
  }
}
