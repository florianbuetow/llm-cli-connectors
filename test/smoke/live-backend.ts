import { resolve } from 'node:path'

import type { BridgeEvent } from '../../src/application/complete-chat.js'
import { loadConfiguration } from '../../src/cli/configuration.js'
import { startBridge } from '../../src/cli/serve.js'
import { createAiSdkClient } from '../frameworks/ai-sdk-client.js'

function environment(): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

function requireContains(actual: string, expected: string): void {
  if (!actual.includes(expected)) {
    throw new Error(`Expected reply to contain ${JSON.stringify(expected)}`)
  }
}

const configPath = process.argv[2]
if (configPath === undefined) {
  throw new Error('Usage: npm run smoke:backend -- <server-config>')
}
const configuration = await loadConfiguration(configPath)
if (configuration.models.length !== 1) {
  throw new Error('Live backend probe requires exactly one configured model')
}
const model = configuration.models[0]
const credential = configuration.credentials[0]
if (model === undefined || credential === undefined) {
  throw new Error('Live backend probe requires one model and one credential')
}
const events: BridgeEvent[] = []
const server = await startBridge(configuration, {
  entrypoint: resolve('dist/index.js'),
  nodeExecutable: process.execPath,
  environment: environment(),
  event: (event) => events.push(event),
})
const toolValue = 'bridge-client-tool-OK'
const client = await createAiSdkClient({
  baseUrl: server.baseUrl,
  model: model.id,
  apiKey: credential.key,
  tool: async () => toolValue,
})

try {
  const first = await client.turn('Reply with: bridge smoke OK')
  requireContains(first, 'bridge smoke OK')
  const second = await client.turn('Reply with: bridge smoke continued')
  requireContains(second, 'bridge smoke continued')
  const tool = await client.turn(
    'Call get_test_value once and return its result exactly.',
  )
  requireContains(tool, toolValue)

  const routes = events.filter(
    (event) => event.type === 'start' || event.type === 'continue',
  )
  const sessions = new Set(routes.map((event) => event.sessionId))
  if (
    routes.filter((event) => event.type === 'start').length !== 1 ||
    sessions.size !== 1 ||
    !events.some((event) => event.type === 'tool') ||
    !events.some((event) => event.type === 'tool_result')
  ) {
    throw new Error('Live backend did not preserve one session and tool loop')
  }
  process.stdout.write(
    `${JSON.stringify({
      backend: model.backend,
      model: model.id,
      status: 'passed',
      eventTypes: events.map((event) => event.type),
    })}\n`,
  )
} catch (error) {
  process.stderr.write(
    `${JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
      eventTypes: events.map((event) => event.type),
      errors: events
        .filter((event) => event.type === 'error')
        .map((event) => event.data),
    })}\n`,
  )
  throw error
} finally {
  await client.close()
  await server.close()
}
