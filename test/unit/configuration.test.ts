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
