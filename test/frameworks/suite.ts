import { describe, it } from 'vitest'

import type { BridgeEvent } from '../../src/application/complete-chat.js'
import { createBridgeHarness } from '../fixtures/bridge-harness.js'
import type { FrameworkClientRegistration } from './client.js'
import { runFrameworkEdgeScenarios } from './edge-suite.js'
import { runCompatibilityScenario, runSharedKeyScenario } from './scenarios.js'
import { verifyCompatibilityTrace, verifySharedKeyTrace } from './trace.js'

export interface FrameworkHarness {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly events: BridgeEvent[]
  retireSession(sessionId: string): Promise<void>
  close(): Promise<void>
}

async function runFrameworkScenarios(
  registration: FrameworkClientRegistration,
  harness: FrameworkHarness,
): Promise<void> {
  const options = {
    baseUrl: harness.baseUrl,
    model: harness.model,
    apiKey: harness.apiKey,
  }
  const compatibilityStart = harness.events.length
  await runCompatibilityScenario(registration.create, options)
  verifyCompatibilityTrace(harness.events.slice(compatibilityStart))

  const sharedStart = harness.events.length
  await runSharedKeyScenario(registration.create, options)
  verifySharedKeyTrace(harness.events.slice(sharedStart))
}

export async function runFrameworkHarness(
  registration: FrameworkClientRegistration,
  harness: FrameworkHarness,
): Promise<void> {
  try {
    await runFrameworkScenarios(registration, harness)
    await runFrameworkEdgeScenarios(registration, harness)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `${message}\nBridge trace: ${JSON.stringify(harness.events, null, 2)}`,
      { cause: error },
    )
  } finally {
    await harness.close()
  }
}

export function defineFrameworkSuite(
  registration: FrameworkClientRegistration,
): void {
  describe(registration.name, () => {
    it('uses genuine multi-turn and tool loops through Chat Completions', async () => {
      const harness = await createBridgeHarness()
      await runFrameworkHarness(registration, harness)
    }, 180_000)
  })
}
