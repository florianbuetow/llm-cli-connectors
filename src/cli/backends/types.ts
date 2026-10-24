export type BackendName =
  'claude' | 'codex' | 'grok' | 'antigravity' | 'fixture'

export interface McpLaunchConfiguration {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export interface DiscoveredMcpServer {
  readonly name: string
  readonly transport: 'stdio' | 'streamable_http'
}

export interface BackendOptions {
  readonly sessionId: string
  readonly directory: string
  readonly executable: string
  readonly model: string
  readonly instructions: string
  readonly mcp: McpLaunchConfiguration
  readonly settings: Readonly<Record<string, unknown>>
  readonly disabledMcpServers?: readonly DiscoveredMcpServer[]
  readonly environment: Readonly<Record<string, string>>
}

interface GeneratedBackendFile {
  readonly relativePath: string
  readonly content: string
  readonly scope?: 'runtime' | 'workspace'
  readonly sourcePath?: never
}

interface CopiedBackendFile {
  readonly relativePath: string
  readonly sourcePath: string
  readonly scope?: 'runtime'
  readonly content?: never
}

type BackendFile = GeneratedBackendFile | CopiedBackendFile

export interface BackendLaunch {
  readonly executable: string
  readonly args: readonly string[]
  readonly environment: Readonly<Record<string, string>>
  readonly files: readonly BackendFile[]
  readonly workingDirectory?: string
  readonly rawInputTimeoutMs?: number
  readonly readiness?: {
    readonly file: string
    readonly marker: string
    readonly timeoutMs: number
  }
  readonly paneReadyMarker?: {
    readonly marker: string
    readonly timeoutMs: number
  }
  readonly verifyPastedPrompt?: {
    readonly timeoutMs: number
  }
  readonly turnEndMarker?: {
    readonly file: string
    readonly timeoutMs: number
  }
}

export class BackendConfigurationError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'BackendConfigurationError'
  }
}

export function mcpEnvironment(
  options: Pick<BackendOptions, 'sessionId' | 'mcp'>,
): Readonly<Record<string, string>> {
  return {
    ...options.mcp.env,
    LLM_CLI_SESSION_ID: options.sessionId,
  }
}

export function optionalStringSetting(
  settings: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = settings[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new BackendConfigurationError(`${name} must be a non-empty string`)
  }
  return value
}

export function optionalStringArraySetting(
  settings: Readonly<Record<string, unknown>>,
  name: string,
): readonly string[] | undefined {
  const value = settings[name]
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.some((item: unknown) => typeof item !== 'string')
  ) {
    throw new BackendConfigurationError(`${name} must be an array of strings`)
  }
  return value
}

export function optionalNumberSetting(
  settings: Readonly<Record<string, unknown>>,
  name: string,
): number | undefined {
  const value = settings[name]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BackendConfigurationError(`${name} must be a finite number`)
  }
  return value
}
