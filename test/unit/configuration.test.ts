import { describe, expect, it } from 'vitest'
import { parseServerConfiguration } from '../../src/cli/configuration.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

const valid = () => ({
  host: '127.0.0.1',
  port: 8080,
  stateDirectory: '/tmp/bridge-state',
  socketPath: '/tmp/bridge.sock',
  requestTimeoutMs: 1000,
  toolTimeoutMs: 1000,
  idleTimeoutMs: 1000,
  maxBodyBytes: 1024,
  credentials: [{ key: 'local-test-key', scope: 'owner' }],
  models: [
    {
      id: 'test',
      backend: 'fixture',
      executable: '/usr/bin/node',
      workspace: '/tmp',
      model: 'test',
      settings: {},
      environment: {},
    },
  ],
})

describe('server configuration', () => {
  it('requires explicit settings and preserves them', () => {
    expect(parseServerConfiguration(valid())).toEqual(valid())
  })
  it.each([
    'host',
    'port',
    'stateDirectory',
    'socketPath',
    'requestTimeoutMs',
    'toolTimeoutMs',
    'idleTimeoutMs',
    'maxBodyBytes',
    'credentials',
    'models',
  ])('rejects missing %s', (key) => {
    const input: Record<string, unknown> = valid()
    delete input[key]
    expect(() => parseServerConfiguration(input)).toThrow(BridgeError)
  })
  it.each([
    { host: '0.0.0.0' },
    { port: -1 },
    { port: 65536 },
    { port: 0.5 },
    { stateDirectory: 'relative' },
    { socketPath: '' },
    { requestTimeoutMs: 0 },
    { maxBodyBytes: 0.5 },
    { credentials: [] },
    { models: [] },
    { extra: true },
    {
      credentials: [
        { key: 'a', scope: 'a' },
        { key: 'a', scope: 'b' },
      ],
    },
  ])('rejects invalid config %j', (change) => {
    expect(() => parseServerConfiguration({ ...valid(), ...change })).toThrow(
      BridgeError,
    )
  })
  it.each([
    { backend: 'unknown' },
    { executable: 'relative' },
    { settings: null },
    { sandbox: { readPaths: [], writePaths: [] } },
    { environment: { TOKEN: 5 } },
    { extra: true },
  ])('rejects invalid model %j', (change) => {
    const config = valid()
    expect(() =>
      parseServerConfiguration({
        ...config,
        models: [{ ...config.models[0], ...change }],
      }),
    ).toThrow(BridgeError)
  })
  it('rejects duplicate model identifiers', () => {
    const config = valid()
    expect(() =>
      parseServerConfiguration({
        ...config,
        models: [...config.models, ...config.models],
      }),
    ).toThrow('model IDs must be unique')
  })
})

describe('API pass-through configuration', () => {
  const withUpstreams = () => ({
    ...valid(),
    upstreams: {
      lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1/' },
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
      },
    },
    models: [
      ...valid().models,
      {
        id: 'qwen-local',
        backend: 'api',
        upstream: 'lmstudio',
        model: 'qwen3-0.6b-mlx',
      },
      {
        id: 'router-model',
        backend: 'api',
        upstream: 'openrouter',
        model: 'vendor/model',
      },
    ],
  })
  it('parses named upstreams, strips trailing slashes, and keeps api models', () => {
    const parsed = parseServerConfiguration(withUpstreams())
    expect(parsed.upstreams).toEqual({
      lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1' },
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
      },
    })
    expect(parsed.models[1]).toEqual({
      id: 'qwen-local',
      backend: 'api',
      upstream: 'lmstudio',
      model: 'qwen3-0.6b-mlx',
    })
    expect(parsed.models[2]).toEqual({
      id: 'router-model',
      backend: 'api',
      upstream: 'openrouter',
      model: 'vendor/model',
    })
  })
  it('omits upstreams when none are configured', () => {
    expect('upstreams' in parseServerConfiguration(valid())).toBe(false)
  })
  it.each([
    [{ upstreams: [] }, 'upstreams must be an object'],
    [{ upstreams: { lmstudio: 'http://x' } }, 'upstreams.lmstudio must be'],
    [
      { upstreams: { lmstudio: { baseUrl: 'ftp://x/v1' } } },
      'upstreams.lmstudio.baseUrl must be an http or https URL',
    ],
    [
      { upstreams: { lmstudio: { baseUrl: 'not a url' } } },
      'upstreams.lmstudio.baseUrl must be an http or https URL',
    ],
    [
      { upstreams: { lmstudio: { baseUrl: 'http://x/v1', apiKeyEnv: '' } } },
      'upstreams.lmstudio.apiKeyEnv must be a nonempty string',
    ],
    [
      { upstreams: { lmstudio: { baseUrl: 'http://x/v1', extra: 1 } } },
      'unsupported parameter: upstreams.lmstudio.extra',
    ],
  ])('rejects invalid upstreams %j', (change, message) => {
    expect(() =>
      parseServerConfiguration({ ...withUpstreams(), ...change }),
    ).toThrow(message)
  })
  it.each([
    [{ upstream: 'missing' }, 'upstream missing is not configured'],
    [{ upstream: 5 }, 'upstream must be a nonempty string'],
    [{ model: '' }, 'model must be a nonempty string'],
    [
      { executable: '/usr/bin/node' },
      'unsupported parameter: models.executable',
    ],
    [{ settings: {} }, 'unsupported parameter: models.settings'],
  ])('rejects invalid api model %j', (change, message) => {
    const config = withUpstreams()
    expect(() =>
      parseServerConfiguration({
        ...config,
        models: [{ ...config.models[1], ...change }],
      }),
    ).toThrow(message)
  })
  it('rejects api models when no upstreams are configured', () => {
    const config = withUpstreams()
    expect(() =>
      parseServerConfiguration({
        ...valid(),
        models: [config.models[1]],
      }),
    ).toThrow('upstream lmstudio is not configured')
  })
})
