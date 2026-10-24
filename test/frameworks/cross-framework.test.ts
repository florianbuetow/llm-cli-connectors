import { describe, it } from 'vitest'

import { createBridgeHarness } from '../fixtures/bridge-harness.js'
import { frameworkClientFactories } from './index.js'
import { runCrossFrameworkSharedKeyScenario } from './scenarios.js'
import { verifyCrossFrameworkTrace } from './trace.js'

describe('cross-framework compatibility', () => {
  it('keeps three interleaved framework conversations separate under one key', async () => {
    const harness = await createBridgeHarness()
    try {
      await runCrossFrameworkSharedKeyScenario(frameworkClientFactories, {
        baseUrl: harness.baseUrl,
        model: harness.model,
        apiKey: harness.apiKey,
      })
      verifyCrossFrameworkTrace(harness.events)
    } finally {
      await harness.close()
    }
  }, 120_000)
})
