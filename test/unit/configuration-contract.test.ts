import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  loadConfiguration,
  parseServerConfiguration,
} from '../../src/cli/configuration.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

const directories: string[] = []

function valid() {
  return {
    host: '127.0.0.1',
    port: 8080,
    stateDirectory: '/tmp/bridge-state',
    socketPath: '/tmp/bridge.sock',
    requestTimeoutMs: 1_000,
    toolTimeoutMs: 2_000,
    idleTimeoutMs: 3_000,
    maxBodyBytes: 4_096,
    credentials: [{ key: 'local-key', scope: 'owner' }],
    models: [
      {
        id: 'model/test',
        backend: 'fixture',
        executable: '/usr/bin/node',
        workspace: '/tmp/workspace',
        model: 'test-model',
        settings: { args: ['/tmp/fixture.mjs'] },
        environment: { HOME: '/tmp/home' },
      },
    ],
  }
}

function failure(input: unknown): BridgeError {
  try {
    parseServerConfiguration(input)
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError)
    return error as BridgeError
  }
  throw new Error('expected configuration failure')
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map(async (directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
  )
})

describe('server configuration contract', () => {
  it('preserves the complete explicit configuration', () => {
    expect(parseServerConfiguration(valid())).toEqual(valid())
  })

  it('accepts only the two loopback hosts and full port boundaries', () => {
    for (const host of ['127.0.0.1', '::1']) {
      for (const port of [0, 65_535]) {
        expect(
          parseServerConfiguration({ ...valid(), host, port }),
        ).toMatchObject({ host, port })
      }
    }
    for (const host of ['', 'localhost', '0.0.0.0', '::']) {
      expect(failure({ ...valid(), host })).toMatchObject({
        code: 'invalid_request',
        param: 'host',
      })
    }
    for (const port of [-1, 65_536, 1.5, '8080', null]) {
      expect(failure({ ...valid(), port })).toMatchObject({
        code: 'invalid_request',
        param: 'port',
      })
    }
  })

  it.each([
    'requestTimeoutMs',
    'toolTimeoutMs',
    'idleTimeoutMs',
    'maxBodyBytes',
  ] as const)('requires positive integer %s', (field) => {
    expect(parseServerConfiguration({ ...valid(), [field]: 1 })[field]).toBe(1)
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(failure({ ...valid(), [field]: value })).toMatchObject({
        code: 'invalid_request',
        param: field,
      })
    }
  })

  it.each([
    ['stateDirectory', 'relative/state'],
    ['socketPath', 'relative.sock'],
  ] as const)('requires absolute %s', (field, value) => {
    expect(failure({ ...valid(), [field]: value })).toMatchObject({
      code: 'invalid_request',
      param: field,
    })
  })

  it('rejects unknown root, credential, model, and obsolete sandbox keys', () => {
    expect(failure({ ...valid(), extra: true })).toMatchObject({
      code: 'unsupported_parameter',
      param: 'config.extra',
    })
    expect(
      failure({
        ...valid(),
        credentials: [{ key: 'key', scope: 'scope', extra: true }],
      }),
    ).toMatchObject({
      code: 'unsupported_parameter',
      param: 'credentials.extra',
    })
    const config = valid()
    expect(
      failure({
        ...config,
        models: [{ ...config.models[0], extra: true }],
      }),
    ).toMatchObject({ code: 'unsupported_parameter', param: 'models.extra' })
    expect(
      failure({
        ...config,
        models: [
          { ...config.models[0], sandbox: { readPaths: [], writePaths: [] } },
        ],
      }),
    ).toMatchObject({ code: 'unsupported_parameter', param: 'models.sandbox' })
  })

  it('requires nonempty unique credential keys and scopes', () => {
    for (const credentials of [undefined, null, {}, [], [null]]) {
      expect(failure({ ...valid(), credentials })).toMatchObject({
        code: 'invalid_request',
      })
    }
    for (const credential of [
      { key: '', scope: 'scope' },
      { key: 'key', scope: '' },
      { key: 1, scope: 'scope' },
    ]) {
      expect(failure({ ...valid(), credentials: [credential] })).toMatchObject({
        code: 'invalid_request',
      })
    }
    expect(
      failure({
        ...valid(),
        credentials: [
          { key: 'same', scope: 'one' },
          { key: 'same', scope: 'two' },
        ],
      }),
    ).toMatchObject({
      code: 'invalid_request',
      param: 'credentials',
      message: 'credential keys must be unique',
    })
  })

  it('accepts exactly the supported backend names', () => {
    for (const backend of [
      'claude',
      'codex',
      'grok',
      'antigravity',
      'fixture',
    ] as const) {
      const config = valid()
      expect(
        parseServerConfiguration({
          ...config,
          models: [{ ...config.models[0], backend, settings: {} }],
        }).models[0]?.backend,
      ).toBe(backend)
    }
    expect(
      failure({
        ...valid(),
        models: [{ ...valid().models[0], backend: 'other' }],
      }),
    ).toMatchObject({ code: 'invalid_request', param: 'backend' })
  })

  it.each([
    ['claude', { reasoning_effort: 'high' }],
    ['codex', { reasoning_effort: 'high', verbosity: 'low' }],
    ['grok', { reasoning_effort: 'high', temperature: 0.4, top_p: 0.8 }],
    ['antigravity', { reasoning_effort: 'high' }],
    [
      'fixture',
      {
        args: ['/tmp/fixture.mjs'],
        workspace_file: '.fixture-ready',
        pane_ready_marker: 'READY',
        readiness_timeout_ms: 250,
        turn_end_marker: '/tmp/turn-end',
        turn_end_timeout_ms: 500,
        copy_source: '/tmp/source',
        copy_target: 'auth.json',
      },
    ],
  ] as const)('accepts valid %s settings', (backend, settings) => {
    const config = valid()
    expect(() =>
      parseServerConfiguration({
        ...config,
        models: [{ ...config.models[0], backend, settings }],
      }),
    ).not.toThrow()
  })

  it.each([
    ['claude', { reasonng_effort: 'high' }, 'settings.reasonng_effort'],
    ['claude', { verbosity: 'low' }, 'settings.verbosity'],
    ['codex', { temperature: 0.5 }, 'settings.temperature'],
    ['grok', { verbosity: 'low' }, 'settings.verbosity'],
    ['antigravity', { top_p: 0.5 }, 'settings.top_p'],
  ] as const)(
    'rejects unsupported %s settings before launch',
    (backend, settings, param) => {
      const config = valid()
      expect(
        failure({
          ...config,
          models: [{ ...config.models[0], backend, settings }],
        }),
      ).toMatchObject({ code: 'unsupported_parameter', param })
    },
  )

  it.each([
    ['claude', { reasoning_effort: '' }, 'settings.reasoning_effort'],
    ['codex', { verbosity: 1 }, 'settings.verbosity'],
    ['grok', { temperature: Number.NaN }, 'settings.temperature'],
    ['grok', { temperature: 2.1 }, 'settings.temperature'],
    ['grok', { top_p: -0.1 }, 'settings.top_p'],
    ['fixture', { args: ['valid', 1] }, 'settings.args'],
    ['fixture', { readiness_timeout_ms: 0 }, 'settings.readiness_timeout_ms'],
    ['fixture', { copy_source: '/tmp/source' }, 'settings.copy_source'],
  ] as const)(
    'rejects invalid %s setting values',
    (backend, settings, param) => {
      const config = valid()
      expect(
        failure({
          ...config,
          models: [{ ...config.models[0], backend, settings }],
        }),
      ).toMatchObject({ code: 'invalid_request', param })
    },
  )

  it.each([
    { executable: 'relative' },
    { workspace: 'relative' },
    { id: '' },
    { model: '' },
    { settings: null },
    { environment: null },
    { environment: { HOME: 1 } },
  ])('rejects malformed model fields: %j', (change) => {
    const config = valid()
    expect(
      failure({
        ...config,
        models: [{ ...config.models[0], ...change }],
      }).code,
    ).toBe('invalid_request')
  })

  it('requires nonempty models with unique IDs', () => {
    for (const models of [undefined, null, {}, []]) {
      expect(failure({ ...valid(), models })).toMatchObject({
        code: 'invalid_request',
        param: 'models',
      })
    }
    const config = valid()
    expect(
      failure({ ...config, models: [...config.models, ...config.models] }),
    ).toMatchObject({
      code: 'invalid_request',
      param: 'models',
      message: 'model IDs must be unique',
    })
  })

  it('loads valid JSON and wraps missing or malformed files as config errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'config-contract-'))
    directories.push(directory)
    const path = join(directory, 'server.json')
    await writeFile(path, JSON.stringify(valid()))
    await expect(loadConfiguration(path)).resolves.toEqual(valid())

    await writeFile(path, '{invalid')
    await expect(loadConfiguration(path)).rejects.toMatchObject({
      code: 'invalid_request',
      param: 'config',
      message: expect.stringContaining('cannot read configuration:'),
    })
    await expect(
      loadConfiguration(join(directory, 'missing.json')),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      param: 'config',
      message: expect.stringContaining('cannot read configuration:'),
    })
  })
})
