import { describe, expect, it } from 'vitest'

import { createBridgeHarness } from '../fixtures/bridge-harness.js'
import { createLangChainClient } from './langchain-client.js'
import { defineFrameworkSuite } from './suite.js'

defineFrameworkSuite({ name: 'langchain', create: createLangChainClient })

describe('langchain Chat Completions selection', () => {
  it('uses /chat/completions when the API model ID contains codex', async () => {
    const harness = await createBridgeHarness('codex/gpt-6-sol')
    const client = await createLangChainClient({
      baseUrl: harness.baseUrl,
      model: harness.model,
      apiKey: harness.apiKey,
      tool: async () => 'unused',
    })
    try {
      await expect(
        client.turn('Reply with: chat completions OK'),
      ).resolves.toBe('chat completions OK')
      const paths = harness.events
        .filter(({ type }) => type === 'http')
        .map(({ data }) => (data as { path: string }).path)
      expect(paths).toEqual(['/v1/chat/completions'])
    } finally {
      await client.close()
      await harness.close()
    }
  })
})
