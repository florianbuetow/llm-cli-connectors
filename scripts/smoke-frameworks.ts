import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

import type { BridgeEvent } from '../src/application/complete-chat.js'
import {
  loadConfiguration,
  type ModelConfiguration,
  type ServerConfiguration,
} from '../src/cli/configuration.js'
import { startBridge } from '../src/cli/serve.js'
import { frameworkClientFactories } from '../test/frameworks/index.js'
import { runFrameworkEdgeScenarios } from '../test/frameworks/edge-suite.js'
import {
  verifyExecutables,
  type ExecutableEvidence,
} from '../test/frameworks/executable-evidence.js'
import { freezeBuiltArtifact } from '../test/fixtures/frozen-artifact.js'
import {
  registerOwnedTmuxServer,
  stopOwnedTmuxServer,
  stopOwnedTmuxSession,
} from '../test/fixtures/tmux-cleanup.js'
import {
  runCompatibilityScenario,
  runCrossFrameworkSharedKeyScenario,
  runSharedKeyScenario,
} from '../test/frameworks/scenarios.js'
import {
  verifyCompatibilityTrace,
  verifyCrossFrameworkTrace,
  verifySharedKeyTrace,
} from '../test/frameworks/trace.js'

const execFileAsync = promisify(execFile)
const backends = ['claude', 'codex', 'grok', 'antigravity'] as const
type RealBackend = (typeof backends)[number]
type SmokeScenario = 'all' | 'cross-framework'

interface Arguments {
  readonly config: string
  readonly report: string
  readonly selectedBackends: readonly RealBackend[]
  readonly selectedFrameworks: readonly string[]
  readonly scenario: SmokeScenario
  readonly frameworkFilter: boolean
}

interface SmokeResult {
  readonly framework: string
  readonly backend: RealBackend
  readonly model: string
  readonly cliVersion: string | null
  readonly status: 'passed' | 'failed'
  readonly durationMs: number
  readonly events: readonly BridgeEvent[]
  readonly executableEvidence?: readonly ExecutableEvidence[]
  readonly error?: string
}

interface SmokeHarness {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly events: BridgeEvent[]
  retireSession(sessionId: string): Promise<void>
  executableEvidence(): Promise<readonly ExecutableEvidence[]>
  close(): Promise<void>
}

function argumentsFrom(values: readonly string[]): Arguments {
  const selectedBackends: RealBackend[] = []
  const selectedFrameworks: string[] = []
  let scenario: SmokeScenario = 'all'
  let scenarioProvided = false
  const frameworkNames = frameworkClientFactories.map(({ name }) => name)
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index]
    const value = values[index + 1]
    if (
      ![
        '--config',
        '--report',
        '--backend',
        '--framework',
        '--scenario',
      ].includes(String(flag)) ||
      value === undefined ||
      value.startsWith('--')
    )
      throw new Error(
        'Expected --config, --report, --backend, --framework, or --scenario followed by a value',
      )
    if (flag === '--backend') {
      if (
        !(backends as readonly string[]).includes(value) ||
        selectedBackends.includes(value as RealBackend)
      )
        throw new Error('Invalid or duplicate backend selection')
      selectedBackends.push(value as RealBackend)
    }
    if (flag === '--framework') {
      if (
        !frameworkNames.includes(value as (typeof frameworkNames)[number]) ||
        selectedFrameworks.includes(value)
      ) {
        throw new Error('Invalid or duplicate framework selection')
      }
      selectedFrameworks.push(value)
    }
    if (flag === '--scenario') {
      if (scenarioProvided || value !== 'cross-framework') {
        throw new Error('Invalid or duplicate scenario selection')
      }
      scenario = value
      scenarioProvided = true
    }
  }
  const configIndex = values.indexOf('--config')
  const reportIndex = values.indexOf('--report')
  const config = values[configIndex + 1]
  const report =
    reportIndex === -1
      ? 'reports/framework-smoke.json'
      : values[reportIndex + 1]
  if (
    configIndex === -1 ||
    config === undefined ||
    config.length === 0 ||
    report === undefined ||
    report.length === 0
  ) {
    throw new Error(
      'Usage: npm run smoke:frameworks -- --config <server-config> [--report <file>] [--backend <name>] [--framework <name>] [--scenario cross-framework]',
    )
  }
  if (scenario === 'cross-framework' && selectedFrameworks.length > 0) {
    throw new Error(
      '--scenario cross-framework cannot be combined with --framework',
    )
  }
  return {
    config,
    report,
    selectedBackends:
      selectedBackends.length === 0 ? backends : selectedBackends,
    selectedFrameworks:
      selectedFrameworks.length === 0 ? frameworkNames : selectedFrameworks,
    scenario,
    frameworkFilter: selectedFrameworks.length > 0,
  }
}

function realModels(
  configuration: ServerConfiguration,
): Readonly<Record<RealBackend, ModelConfiguration>> {
  const result = {} as Record<RealBackend, ModelConfiguration>
  for (const backend of backends) {
    const matches = configuration.models.filter(
      (model) => model.backend === backend,
    )
    if (matches.length !== 1 || matches[0] === undefined) {
      throw new Error(
        `Smoke configuration requires exactly one ${backend} model, found ${matches.length}`,
      )
    }
    result[backend] = matches[0]
  }
  return result
}

function environment(): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

async function startSmokeHarness(
  source: ServerConfiguration,
  model: ModelConfiguration,
  entrypoint: string,
): Promise<SmokeHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'framework-smoke-'))
  const events: BridgeEvent[] = []
  const tmuxSocket = `framework-smoke-${randomUUID()}`
  registerOwnedTmuxServer(tmuxSocket)
  process.stdout.write(
    `${JSON.stringify({ stage: 'harness', backend: model.backend, tmuxSocket })}\n`,
  )
  const executableChecks: Promise<
    PromiseSettledResult<readonly ExecutableEvidence[]>[]
  >[] = []
  const credential = source.credentials[0]
  if (credential === undefined) {
    await rm(directory, { recursive: true, force: true })
    throw new Error('Smoke configuration has no credential')
  }
  const configuration: ServerConfiguration = {
    ...source,
    host: '127.0.0.1',
    port: 0,
    stateDirectory: join(directory, 'sessions'),
    socketPath: join(directory, 'router.sock'),
    models: [
      {
        ...model,
        environment: { ...model.environment, LLM_CLI_TMUX_SOCKET: tmuxSocket },
      },
    ],
  }
  try {
    const server = await startBridge(configuration, {
      entrypoint,
      nodeExecutable: process.execPath,
      environment: environment(),
      event: (event) => {
        events.push(event)
        if (event.type === 'process') {
          process.stdout.write(
            `${JSON.stringify({ stage: 'process', backend: model.backend, tmuxSocket, sessionId: event.sessionId, identity: event.data })}\n`,
          )
          executableChecks.push(
            Promise.allSettled([verifyExecutables([event], model.executable)]),
          )
        }
      },
    })
    return {
      baseUrl: server.baseUrl,
      apiKey: credential.key,
      model: model.id,
      events,
      async retireSession(sessionId) {
        const identity = events.find(
          (event) => event.type === 'process' && event.sessionId === sessionId,
        )
        if (identity === undefined)
          throw new Error('Cannot retire an unobserved smoke session')
        const processIdentity = identity.data as { tmuxSession: string }
        await stopOwnedTmuxSession(tmuxSocket, processIdentity.tmuxSession)
        const deadline = Date.now() + 10_000
        while (
          !events.some(
            (event) => event.type === 'closed' && event.sessionId === sessionId,
          )
        ) {
          if (Date.now() >= deadline)
            throw new Error(
              'Retired smoke session did not close its pending MCP call',
            )
          await delay(25)
        }
      },
      async executableEvidence() {
        return (await Promise.all(executableChecks))
          .flat()
          .flatMap((result) => {
            if (result.status === 'rejected') throw result.reason
            return result.value
          })
      },
      async close() {
        try {
          await server.close()
        } finally {
          await stopOwnedTmuxServer(tmuxSocket)
          await rm(directory, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    await stopOwnedTmuxServer(tmuxSocket)
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

async function cliVersion(model: ModelConfiguration): Promise<string> {
  const result = await execFileAsync(model.executable, ['--version'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: process.env,
  })
  return `${result.stdout}${result.stderr}`.trim()
}

async function packageVersions(): Promise<Readonly<Record<string, string>>> {
  const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
    readonly devDependencies?: Readonly<Record<string, string>>
  }
  const dependencies = manifest.devDependencies ?? {}
  const names = [
    'langchain',
    '@langchain/openai',
    'ai',
    '@ai-sdk/openai-compatible',
    '@mastra/core',
    '@mastra/memory',
    '@mastra/libsql',
  ]
  return Object.fromEntries(
    names.map((name) => [name, dependencies[name] ?? 'missing']),
  )
}

const command = argumentsFrom(process.argv.slice(2))
const configuration = await loadConfiguration(command.config)
const models = realModels(configuration)
const versions = await packageVersions()
const results: SmokeResult[] = []
const artifact = await freezeBuiltArtifact(resolve('.'))

async function saveReport(): Promise<void> {
  const expected = [
    ...frameworkClientFactories.flatMap((framework) =>
      backends.map((backend) => ({ framework: framework.name, backend })),
    ),
    ...backends.map((backend) => ({
      framework: 'cross-framework',
      backend,
    })),
  ]
  const selectedExpected = [
    ...(command.scenario === 'all'
      ? command.selectedFrameworks.flatMap((framework) =>
          command.selectedBackends.map((backend) => ({ framework, backend })),
        )
      : []),
    ...(command.scenario === 'cross-framework' || !command.frameworkFilter
      ? command.selectedBackends.map((backend) => ({
          framework: 'cross-framework',
          backend,
        }))
      : []),
  ]
  const missingFrom = (
    expectedResults: readonly {
      readonly framework: string
      readonly backend: RealBackend
    }[],
  ) =>
    expectedResults.filter(
      (expectedResult) =>
        !results.some(
          (result) =>
            result.framework === expectedResult.framework &&
            result.backend === expectedResult.backend,
        ),
    )
  const missing = missingFrom(expected)
  const selectedMissing = missingFrom(selectedExpected)
  const completeMatrix = missing.length === 0
  const selectedMatrixComplete = selectedMissing.length === 0
  const selectedResults = results.filter((result) =>
    selectedExpected.some(
      (expectedResult) =>
        result.framework === expectedResult.framework &&
        result.backend === expectedResult.backend,
    ),
  )
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    scenarios: [
      'ordinary continuation and serial client tools',
      'shared-key conversations',
      'edited and shortened history',
      'concurrent duplicate history',
      'unsupported parameter rejection',
      'tool-result replay after CLI retirement',
      'single-attempt error propagation against a local HTTP failure fixture',
      'all three frameworks active together with one shared key',
    ],
    packageVersions: versions,
    selection: {
      scenario: command.scenario,
      backends: command.selectedBackends,
      frameworks: command.selectedFrameworks,
    },
    completeMatrix,
    allPassed:
      completeMatrix && results.every((result) => result.status === 'passed'),
    selectedMatrixComplete,
    selectedRunsPassed:
      selectedMatrixComplete &&
      selectedResults.every((result) => result.status === 'passed'),
    selectedNotRun: selectedMissing,
    notRun: missing,
    results,
  }
  await mkdir(dirname(command.report), { recursive: true })
  await writeFile(command.report, `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  })
}

try {
  if (command.scenario === 'all') {
    for (const registration of frameworkClientFactories.filter(({ name }) =>
      command.selectedFrameworks.includes(name),
    )) {
      for (const backend of command.selectedBackends) {
        const model = models[backend]
        const startedAt = Date.now()
        let harness: SmokeHarness | undefined
        let version: string | null = null
        try {
          process.stdout.write(
            `${JSON.stringify({ framework: registration.name, backend, stage: 'starting' })}\n`,
          )
          version = await cliVersion(model)
          harness = await startSmokeHarness(
            configuration,
            model,
            artifact.entrypoint,
          )
          const compatibilityStart = harness.events.length
          await runCompatibilityScenario(registration.create, {
            baseUrl: harness.baseUrl,
            model: harness.model,
            apiKey: harness.apiKey,
          })
          verifyCompatibilityTrace(harness.events.slice(compatibilityStart))
          process.stdout.write(
            `${JSON.stringify({ framework: registration.name, backend, stage: 'continuation-and-tools-passed' })}\n`,
          )
          const sharedStart = harness.events.length
          await runSharedKeyScenario(registration.create, {
            baseUrl: harness.baseUrl,
            model: harness.model,
            apiKey: harness.apiKey,
          })
          verifySharedKeyTrace(harness.events.slice(sharedStart))
          process.stdout.write(
            `${JSON.stringify({ framework: registration.name, backend, stage: 'shared-key-passed' })}\n`,
          )
          await runFrameworkEdgeScenarios(registration, harness)
          const executableEvidence = await harness.executableEvidence()
          results.push({
            framework: registration.name,
            backend,
            model: model.id,
            cliVersion: version,
            status: 'passed',
            durationMs: Date.now() - startedAt,
            events: [...harness.events],
            executableEvidence,
          })
        } catch (error) {
          results.push({
            framework: registration.name,
            backend,
            model: model.id,
            cliVersion: version,
            status: 'failed',
            durationMs: Date.now() - startedAt,
            events: harness === undefined ? [] : [...harness.events],
            error: error instanceof Error ? error.message : String(error),
          })
        } finally {
          await harness?.close()
        }
        await saveReport()
        const last = results.at(-1)
        process.stdout.write(
          `${JSON.stringify({ framework: registration.name, backend, status: last?.status, durationMs: last?.durationMs, error: last?.error })}\n`,
        )
      }
    }
  }
  if (
    command.scenario === 'cross-framework' ||
    (command.scenario === 'all' && !command.frameworkFilter)
  ) {
    for (const backend of command.selectedBackends) {
      const model = models[backend]
      const startedAt = Date.now()
      let harness: SmokeHarness | undefined
      let version: string | null = null
      try {
        process.stdout.write(
          `${JSON.stringify({ framework: 'cross-framework', backend, stage: 'starting' })}\n`,
        )
        version = await cliVersion(model)
        harness = await startSmokeHarness(
          configuration,
          model,
          artifact.entrypoint,
        )
        const sharedStart = harness.events.length
        await runCrossFrameworkSharedKeyScenario(frameworkClientFactories, {
          baseUrl: harness.baseUrl,
          model: harness.model,
          apiKey: harness.apiKey,
        })
        verifyCrossFrameworkTrace(harness.events.slice(sharedStart))
        process.stdout.write(
          `${JSON.stringify({ framework: 'cross-framework', backend, stage: 'shared-key-passed' })}\n`,
        )
        const executableEvidence = await harness.executableEvidence()
        results.push({
          framework: 'cross-framework',
          backend,
          model: model.id,
          cliVersion: version,
          status: 'passed',
          durationMs: Date.now() - startedAt,
          events: [...harness.events],
          executableEvidence,
        })
      } catch (error) {
        results.push({
          framework: 'cross-framework',
          backend,
          model: model.id,
          cliVersion: version,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          events: harness === undefined ? [] : [...harness.events],
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        await harness?.close()
      }
      await saveReport()
      const last = results.at(-1)
      process.stdout.write(
        `${JSON.stringify({ framework: 'cross-framework', backend, status: last?.status, durationMs: last?.durationMs, error: last?.error })}\n`,
      )
    }
  }
  await saveReport()
} finally {
  await artifact.close()
}

if (results.some((result) => result.status === 'failed')) {
  process.exitCode = 1
}
