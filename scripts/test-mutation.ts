import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  stopOwnedTmuxServer,
  TMUX_REGISTRY_ENV,
} from '../test/fixtures/tmux-cleanup.js'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const strykerCli = resolve(
  projectRoot,
  'node_modules/@stryker-mutator/core/bin/stryker.js',
)

export interface MutationOutcome {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

interface SignalSource {
  on(event: NodeJS.Signals, listener: () => void): unknown
  off(event: NodeJS.Signals, listener: () => void): unknown
}

function childOutcome(child: ChildProcess): Promise<MutationOutcome> {
  return new Promise((resolveOutcome, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolveOutcome({ code, signal }))
  })
}

async function registeredSockets(registry: string): Promise<readonly string[]> {
  const content = await readFile(registry, 'utf8')
  const sockets = [...new Set(content.split('\n').filter(Boolean))]
  if (
    sockets.some(
      (socket) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(socket),
    )
  ) {
    throw new Error('mutation tmux registry contains an invalid socket name')
  }
  return sockets
}

export async function runMutation(
  signalSource: SignalSource = process,
): Promise<MutationOutcome> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-cli-mutation-'))
  const registry = join(directory, 'tmux-sockets')
  await writeFile(registry, '', { mode: 0o600 })
  const child = spawn(
    process.execPath,
    [strykerCli, 'run', resolve(projectRoot, 'config/stryker.config.json')],
    {
      cwd: projectRoot,
      env: { ...process.env, [TMUX_REGISTRY_ENV]: registry },
      stdio: 'inherit',
    },
  )
  const forwardInterrupt = () => child.kill('SIGINT')
  const forwardTerminate = () => child.kill('SIGTERM')
  signalSource.on('SIGINT', forwardInterrupt)
  signalSource.on('SIGTERM', forwardTerminate)
  let outcome: MutationOutcome | undefined
  let childFailure: unknown
  try {
    outcome = await childOutcome(child)
  } catch (error: unknown) {
    childFailure = error
  } finally {
    signalSource.off('SIGINT', forwardInterrupt)
    signalSource.off('SIGTERM', forwardTerminate)
  }

  let cleanupFailure: unknown
  try {
    const sockets = await registeredSockets(registry)
    for (let index = 0; index < sockets.length; index += 8) {
      const results = await Promise.allSettled(
        sockets
          .slice(index, index + 8)
          .map(async (socket) => stopOwnedTmuxServer(socket)),
      )
      const failed = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      )
      if (cleanupFailure === undefined && failed !== undefined) {
        cleanupFailure = failed.reason
      }
    }
  } catch (error: unknown) {
    cleanupFailure = error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  if (childFailure !== undefined) throw childFailure
  if (outcome === undefined)
    throw new Error('mutation process produced no outcome')
  return outcome
}

async function main(): Promise<void> {
  const outcome = await runMutation()
  if (outcome.signal !== null) {
    process.kill(process.pid, outcome.signal)
    return
  }
  process.exitCode = outcome.code ?? 1
}

const invokedPath = process.argv[1]
if (
  invokedPath !== undefined &&
  resolve(invokedPath) === fileURLToPath(import.meta.url)
) {
  await main()
}
