import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConfiguration } from '../../src/cli/configuration.js'

const templatePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'server.template.json',
)

describe('server.template.json', () => {
  it('is a complete, parseable configuration with placeholder secrets only', async () => {
    const config = await loadConfiguration(templatePath)
    expect(config.credentials).toEqual([
      { key: 'replace-with-your-own-bridge-key', scope: 'local-agents' },
    ])
    expect(Object.keys(config.upstreams ?? {})).toEqual([
      'lmstudio',
      'ollama',
      'openrouter',
    ])
    expect(config.models.map((model) => [model.id, model.backend])).toEqual([
      ['codex-local', 'codex'],
      ['qwen-local', 'api'],
      ['router-model', 'api'],
    ])
  })
})
