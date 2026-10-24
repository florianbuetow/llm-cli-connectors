import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import {
  registerOwnedTmuxServer,
  stopOwnedTmuxServer,
  stopOwnedTmuxSession,
} from './tmux-cleanup.js'

interface PackagedEvent {
  readonly type: string
  readonly sessionId: string
  readonly data: unknown
}

function parseEvent(line: string): PackagedEvent | null {
  try {
    const event = JSON.parse(line) as Record<string, unknown>
    if (
      typeof event['type'] === 'string' &&
      typeof event['sessionId'] === 'string'
    ) {
      return {
        type: event['type'],
        sessionId: event['sessionId'],
        data: event['data'],
      }
    }
  } catch {
    return null
  }
  return null
}

export interface PackagedHarness {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly events: PackagedEvent[]
  retireSession(sessionId: string): Promise<void>
  request(body: unknown): Promise<Record<string, unknown>>
  close(): Promise<void>
}

async function waitForClosed(
  events: readonly PackagedEvent[],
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
  throw new PackagedHarnessError(
    `session ${sessionId} did not close after its CLI stopped`,
  )
}

class PackagedHarnessError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PackagedHarnessError'
  }
}

async function waitForStartup(
  child: ChildProcessWithoutNullStreams,
  diagnostics: string[],
): Promise<string> {
  const lines = createInterface({ input: child.stdout })
  return await new Promise<string>((resolveStartup, rejectStartup) => {
    const timer = setTimeout(() => {
      cleanup()
      rejectStartup(
        new PackagedHarnessError(
          `packaged server did not start in time: ${diagnostics.join('\n')}`,
        ),
      )
    }, 10_000)
    timer.unref()
    const onLine = (line: string) => {
      try {
        const message = JSON.parse(line) as { baseUrl?: unknown }
        if (typeof message.baseUrl !== 'string') {
          throw new PackagedHarnessError(
            'server emitted an invalid startup line',
          )
        }
        cleanup()
        resolveStartup(message.baseUrl)
      } catch (cause) {
        cleanup()
        rejectStartup(
          new PackagedHarnessError('cannot parse server startup line', {
            cause,
          }),
        )
      }
    }
    const onExit = (code: number | null) => {
      cleanup()
      rejectStartup(
        new PackagedHarnessError(
          `packaged server exited before startup (${String(code)}): ${diagnostics.join('\n')}`,
        ),
      )
    }
    const cleanup = () => {
      clearTimeout(timer)
      lines.off('line', onLine)
      child.off('exit', onExit)
    }
    lines.once('line', onLine)
    child.once('exit', onExit)
  })
}

async function stopProcess(
  child: ChildProcessWithoutNullStreams,
): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolveExit) => {
    child.once('exit', () => resolveExit())
  })
  child.kill('SIGTERM')
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(
      () =>
        reject(
          new PackagedHarnessError('packaged server did not stop in time'),
        ),
      10_000,
    ).unref()
  })
  try {
    await Promise.race([exited, timeout])
  } catch (cause) {
    child.kill('SIGKILL')
    await exited
    throw cause
  }
}

export async function createPackagedHarness(
  packageDirectory: string,
  binPath: string,
): Promise<PackagedHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'packed-bridge-'))
  const apiKey = randomUUID()
  const model = 'fixture/default'
  const configurationPath = join(directory, 'server.json')
  const fixture = resolve('test/fixtures/agent.mjs')
  const tmuxSocket = `packed-bridge-${randomUUID()}`
  registerOwnedTmuxServer(tmuxSocket)
  await writeFile(
    configurationPath,
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      stateDirectory: join(directory, 'sessions'),
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 15_000,
      toolTimeoutMs: 15_000,
      idleTimeoutMs: 60_000,
      maxBodyBytes: 1024 * 1024,
      credentials: [{ key: apiKey, scope: 'packed-test-owner' }],
      models: [
        {
          id: model,
          backend: 'fixture',
          executable: process.execPath,
          workspace: directory,
          model: 'fixture',
          settings: { args: [fixture] },
          environment: {
            LLM_CLI_TMUX_SOCKET: tmuxSocket,
          },
        },
      ],
    }),
    { mode: 0o600 },
  )

  const child = spawn(
    process.execPath,
    [join(packageDirectory, binPath), 'serve', '--config', configurationPath],
    {
      cwd: packageDirectory,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, BRIDGE_TRACE_DATA: '1' },
    },
  )
  const diagnostics: string[] = []
  const events: PackagedEvent[] = []
  createInterface({ input: child.stderr }).on('line', (line) => {
    diagnostics.push(line)
    const event = parseEvent(line)
    if (event !== null) events.push(event)
  })

  try {
    const baseUrl = await waitForStartup(child, diagnostics)
    return {
      baseUrl,
      apiKey,
      model,
      events,
      async retireSession(sessionId) {
        const identity = events.find(
          (event) => event.type === 'process' && event.sessionId === sessionId,
        )?.data as { tmuxSession?: unknown } | undefined
        if (typeof identity?.tmuxSession !== 'string') {
          throw new PackagedHarnessError(
            `session ${sessionId} has no tmux process identity`,
          )
        }
        const start = events.length
        await stopOwnedTmuxSession(tmuxSocket, identity.tmuxSession)
        await waitForClosed(events, sessionId, start)
      },
      async request(body) {
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })
        const payload = (await response.json()) as Record<string, unknown>
        if (!response.ok) {
          throw new PackagedHarnessError(
            `chat completion failed (${response.status}): ${JSON.stringify(payload)}`,
          )
        }
        return payload
      },
      async close() {
        const independentStop = stopOwnedTmuxServer(tmuxSocket)
        const [processResult, tmuxResult] = await Promise.allSettled([
          stopProcess(child),
          independentStop,
        ])
        await rm(directory, { recursive: true, force: true })
        if (processResult.status === 'rejected') throw processResult.reason
        if (tmuxResult.status === 'rejected') throw tmuxResult.reason
      },
    }
  } catch (cause) {
    await stopProcess(child).catch(() => undefined)
    await stopOwnedTmuxServer(tmuxSocket)
    await rm(directory, { recursive: true, force: true })
    throw cause
  }
}
