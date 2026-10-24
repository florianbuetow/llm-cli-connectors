import type { BridgeEvent } from '../../src/application/complete-chat.js'
import type { FrameworkClientRegistration } from './client.js'
import {
  runBackendFailureScenario,
  runConcurrentDuplicateHistoryScenario,
  runNonmatchingHistoryScenario,
  runToolReplayAfterRetirementScenario,
  runUnsupportedParameterScenario,
} from './scenarios.js'
import {
  verifyConcurrentDuplicateHistoryTrace,
  verifyNonmatchingHistoryTrace,
  verifyToolReplayAfterRetirementTrace,
  verifyUnsupportedParameterTrace,
} from './trace.js'

export interface FrameworkEdgeHarness {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly events: BridgeEvent[]
  retireSession(sessionId: string): Promise<void>
}

export async function runFrameworkEdgeScenarios(
  registration: FrameworkClientRegistration,
  harness: FrameworkEdgeHarness,
): Promise<void> {
  const options = {
    baseUrl: harness.baseUrl,
    model: harness.model,
    apiKey: harness.apiKey,
  }
  const nonmatchingStart = harness.events.length
  await runNonmatchingHistoryScenario(registration.create, options)
  verifyNonmatchingHistoryTrace(harness.events.slice(nonmatchingStart))

  const duplicateStart = harness.events.length
  await runConcurrentDuplicateHistoryScenario(registration.create, options)
  verifyConcurrentDuplicateHistoryTrace(harness.events.slice(duplicateStart))

  const unsupportedStart = harness.events.length
  await runUnsupportedParameterScenario(registration.create, options)
  verifyUnsupportedParameterTrace(harness.events.slice(unsupportedStart))

  const replayStart = harness.events.length
  await runToolReplayAfterRetirementScenario(
    registration.create,
    options,
    (sessionId) => harness.retireSession(sessionId),
    harness.events,
  )
  verifyToolReplayAfterRetirementTrace(harness.events.slice(replayStart))

  await runBackendFailureScenario(registration.create, {
    model: harness.model,
    apiKey: harness.apiKey,
  })
}
