import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { BridgeError, keys, record, string } from '../domain/chat-completion.js'

export interface CliModelConfiguration {
  readonly id: string
  readonly backend: 'claude' | 'codex' | 'grok' | 'antigravity' | 'fixture'
  readonly executable: string
  readonly workspace: string
  readonly model: string
  readonly settings: Readonly<Record<string, unknown>>
  readonly environment: Readonly<Record<string, string>>
}

/** A model served by forwarding requests to a named OpenAI-compatible API. */
export interface ApiModelConfiguration {
  readonly id: string
  readonly backend: 'api'
  readonly upstream: string
  readonly model: string
}

export type ModelConfiguration = CliModelConfiguration | ApiModelConfiguration

export interface UpstreamConfiguration {
  readonly baseUrl: string
  readonly apiKeyEnv?: string
}

export interface ServerConfiguration {
  readonly host: string
  readonly port: number
  readonly stateDirectory: string
  readonly socketPath: string
  readonly requestTimeoutMs: number
  readonly toolTimeoutMs: number
  readonly idleTimeoutMs: number
  readonly maxBodyBytes: number
  readonly credentials: readonly {
    readonly key: string
    readonly scope: string
  }[]
  readonly upstreams?: Readonly<Record<string, UpstreamConfiguration>>
  readonly models: readonly ModelConfiguration[]
}

export function isCliModel(
  model: ModelConfiguration,
): model is CliModelConfiguration {
  return model.backend !== 'api'
}

type BackendName = CliModelConfiguration['backend']

const publicSettings: Readonly<Record<BackendName, readonly string[]>> = {
  claude: ['reasoning_effort'],
  codex: ['reasoning_effort', 'verbosity'],
  grok: ['reasoning_effort', 'temperature', 'top_p'],
  antigravity: ['reasoning_effort'],
  fixture: [
    'args',
    'workspace_file',
    'pane_ready_marker',
    'readiness_timeout_ms',
    'turn_end_marker',
    'turn_end_timeout_ms',
    'copy_source',
    'copy_target',
  ],
}

const requestSettings: Readonly<Record<BackendName, readonly string[]>> = {
  claude: ['reasoning_effort'],
  codex: ['reasoning_effort', 'verbosity'],
  grok: ['reasoning_effort', 'temperature', 'top_p'],
  antigravity: ['reasoning_effort'],
  fixture: ['reasoning_effort'],
}

function finiteNumber(value: unknown, param: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new BridgeError(
      'invalid_request',
      `${param} must be a finite number`,
      param,
    )
  return value
}

function validateSettings(
  settings: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): void {
  keys(settings as Record<string, unknown>, allowed, 'settings.')
  for (const name of ['reasoning_effort', 'verbosity']) {
    if (settings[name] !== undefined) string(settings[name], `settings.${name}`)
  }
  for (const [name, maximum] of [
    ['temperature', 2],
    ['top_p', 1],
  ] as const) {
    if (settings[name] !== undefined) {
      const value = finiteNumber(settings[name], `settings.${name}`)
      if (value < 0 || value > maximum)
        throw new BridgeError(
          'invalid_request',
          `invalid ${name}`,
          `settings.${name}`,
        )
    }
  }
}

/** Validate backend settings before any CLI session can be allocated. */
export function validateModelSettings(
  backend: BackendName,
  settings: Readonly<Record<string, unknown>>,
): void {
  validateSettings(settings, publicSettings[backend])
  if (backend !== 'fixture') return
  if (settings['args'] !== undefined) {
    const args = settings['args']
    if (
      !Array.isArray(args) ||
      args.some((argument: unknown) => typeof argument !== 'string')
    )
      throw new BridgeError(
        'invalid_request',
        'settings.args must be an array of strings',
        'settings.args',
      )
  }
  for (const name of [
    'workspace_file',
    'pane_ready_marker',
    'turn_end_marker',
    'copy_source',
    'copy_target',
  ]) {
    if (settings[name] !== undefined) string(settings[name], `settings.${name}`)
  }
  for (const name of ['readiness_timeout_ms', 'turn_end_timeout_ms']) {
    if (settings[name] !== undefined) {
      const value = settings[name]
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 1
      )
        throw new BridgeError(
          'invalid_request',
          `settings.${name} must be a positive integer`,
          `settings.${name}`,
        )
    }
  }
  if (
    (settings['copy_source'] === undefined) !==
    (settings['copy_target'] === undefined)
  )
    throw new BridgeError(
      'invalid_request',
      'settings.copy_source and settings.copy_target must be configured together',
      'settings.copy_source',
    )
}

/** Validate request settings before they can reserve a CLI session. */
export function validateRequestSettings(
  backend: BackendName,
  settings: Readonly<Record<string, unknown>>,
): void {
  validateSettings(settings, requestSettings[backend])
}

function positive(value: unknown, param: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new BridgeError(
      'invalid_request',
      `${param} must be a positive integer`,
      param,
    )
  return value
}

function absolute(value: unknown, param: string): string {
  const path = string(value, param)
  if (!isAbsolute(path))
    throw new BridgeError(
      'invalid_request',
      `${param} must be an absolute path`,
      param,
    )
  return path
}

export function parseServerConfiguration(input: unknown): ServerConfiguration {
  const c = record(input, 'config')
  keys(
    c,
    [
      'host',
      'port',
      'stateDirectory',
      'socketPath',
      'requestTimeoutMs',
      'toolTimeoutMs',
      'idleTimeoutMs',
      'maxBodyBytes',
      'credentials',
      'upstreams',
      'models',
    ],
    'config.',
  )
  const host = string(c['host'], 'host')
  if (!['127.0.0.1', '::1'].includes(host))
    throw new BridgeError(
      'invalid_request',
      'host must be a loopback address',
      'host',
    )
  const port = c['port']
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  )
    throw new BridgeError('invalid_request', 'invalid port', 'port')
  if (!Array.isArray(c['credentials']) || c['credentials'].length === 0)
    throw new BridgeError(
      'invalid_request',
      'credentials must not be empty',
      'credentials',
    )
  const credentials = c['credentials'].map((value) => {
    const credential = record(value, 'credential')
    keys(credential, ['key', 'scope'], 'credentials.')
    return {
      key: string(credential['key'], 'key'),
      scope: string(credential['scope'], 'scope'),
    }
  })
  if (
    new Set(credentials.map((credential) => credential.key)).size !==
    credentials.length
  )
    throw new BridgeError(
      'invalid_request',
      'credential keys must be unique',
      'credentials',
    )
  if (!Array.isArray(c['models']) || c['models'].length === 0)
    throw new BridgeError(
      'invalid_request',
      'models must not be empty',
      'models',
    )
  const upstreams =
    c['upstreams'] === undefined ? undefined : parseUpstreams(c['upstreams'])
  const models = c['models'].map((item): ModelConfiguration => {
    const model = record(item, 'model')
    if (model['backend'] === 'api') {
      keys(model, ['id', 'backend', 'upstream', 'model'], 'models.')
      const upstream = string(model['upstream'], 'upstream')
      if (upstreams?.[upstream] === undefined)
        throw new BridgeError(
          'invalid_request',
          `upstream ${upstream} is not configured`,
          'upstream',
        )
      return {
        id: string(model['id'], 'id'),
        backend: 'api',
        upstream,
        model: string(model['model'], 'model'),
      }
    }
    keys(
      model,
      [
        'id',
        'backend',
        'executable',
        'workspace',
        'model',
        'settings',
        'environment',
      ],
      'models.',
    )
    const backend = model['backend']
    if (
      backend !== 'claude' &&
      backend !== 'codex' &&
      backend !== 'grok' &&
      backend !== 'antigravity' &&
      backend !== 'fixture'
    )
      throw new BridgeError('invalid_request', 'invalid backend', 'backend')
    const environment: Record<string, string> = {}
    for (const [key, value] of Object.entries(
      record(model['environment'], 'environment'),
    ))
      environment[key] = string(value, `environment.${key}`)
    const settings = record(model['settings'], 'settings')
    validateModelSettings(backend, settings)
    return {
      id: string(model['id'], 'id'),
      backend,
      executable: absolute(model['executable'], 'executable'),
      workspace: absolute(model['workspace'], 'workspace'),
      model: string(model['model'], 'model'),
      settings,
      environment,
    }
  })
  if (new Set(models.map((model) => model.id)).size !== models.length)
    throw new BridgeError(
      'invalid_request',
      'model IDs must be unique',
      'models',
    )
  return {
    host,
    port,
    stateDirectory: absolute(c['stateDirectory'], 'stateDirectory'),
    socketPath: absolute(c['socketPath'], 'socketPath'),
    requestTimeoutMs: positive(c['requestTimeoutMs'], 'requestTimeoutMs'),
    toolTimeoutMs: positive(c['toolTimeoutMs'], 'toolTimeoutMs'),
    idleTimeoutMs: positive(c['idleTimeoutMs'], 'idleTimeoutMs'),
    maxBodyBytes: positive(c['maxBodyBytes'], 'maxBodyBytes'),
    credentials,
    ...(upstreams === undefined ? {} : { upstreams }),
    models,
  }
}

function parseUpstreams(
  input: unknown,
): Readonly<Record<string, UpstreamConfiguration>> {
  const upstreams: Record<string, UpstreamConfiguration> = {}
  for (const [name, value] of Object.entries(record(input, 'upstreams'))) {
    const upstream = record(value, `upstreams.${name}`)
    keys(upstream, ['baseUrl', 'apiKeyEnv'], `upstreams.${name}.`)
    const baseUrl = string(upstream['baseUrl'], `upstreams.${name}.baseUrl`)
    const protocol = URL.canParse(baseUrl) ? new URL(baseUrl).protocol : ''
    if (protocol !== 'http:' && protocol !== 'https:')
      throw new BridgeError(
        'invalid_request',
        `upstreams.${name}.baseUrl must be an http or https URL`,
        `upstreams.${name}.baseUrl`,
      )
    upstreams[name] = {
      baseUrl: baseUrl.replace(/\/+$/u, ''),
      ...(upstream['apiKeyEnv'] === undefined
        ? {}
        : {
            apiKeyEnv: string(
              upstream['apiKeyEnv'],
              `upstreams.${name}.apiKeyEnv`,
            ),
          }),
    }
  }
  return upstreams
}

export async function loadConfiguration(
  path: string,
): Promise<ServerConfiguration> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(path, 'utf8'))
  } catch (cause) {
    throw new BridgeError(
      'invalid_request',
      `cannot read configuration: ${cause instanceof Error ? cause.message : String(cause)}`,
      'config',
    )
  }
  return parseServerConfiguration(value)
}
