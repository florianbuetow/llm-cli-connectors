import {
  BackendConfigurationError,
  mcpEnvironment,
  optionalNumberSetting,
  optionalStringArraySetting,
  optionalStringSetting,
  type BackendLaunch,
  type BackendOptions,
} from './types.js'

export function fixtureLaunch(options: BackendOptions): BackendLaunch {
  const workspaceFile = optionalStringSetting(
    options.settings,
    'workspace_file',
  )
  const paneMarker = optionalStringSetting(
    options.settings,
    'pane_ready_marker',
  )
  const copySource = optionalStringSetting(options.settings, 'copy_source')
  const copyTarget = optionalStringSetting(options.settings, 'copy_target')
  if ((copySource === undefined) !== (copyTarget === undefined)) {
    throw new BackendConfigurationError(
      'copy_source and copy_target must be configured together',
    )
  }
  const readinessTimeout = optionalNumberSetting(
    options.settings,
    'readiness_timeout_ms',
  )
  const turnEndMarker = optionalStringSetting(
    options.settings,
    'turn_end_marker',
  )
  const turnEndTimeout = optionalNumberSetting(
    options.settings,
    'turn_end_timeout_ms',
  )
  return {
    executable: options.executable,
    args: optionalStringArraySetting(options.settings, 'args') ?? [],
    environment: {
      ...options.environment,
      LLM_CLI_BACKEND: 'fixture',
      LLM_CLI_MODEL: options.model,
      LLM_CLI_SYSTEM_INSTRUCTIONS: options.instructions,
      LLM_CLI_MCP_CONFIG: JSON.stringify({
        command: options.mcp.command,
        args: options.mcp.args,
        env: mcpEnvironment(options),
      }),
    },
    files: [
      ...(workspaceFile === undefined
        ? []
        : [
            {
              relativePath: workspaceFile,
              content: 'fixture workspace file',
              scope: 'workspace' as const,
            },
          ]),
      ...(copySource === undefined || copyTarget === undefined
        ? []
        : [{ relativePath: copyTarget, sourcePath: copySource }]),
    ],
    ...(paneMarker === undefined
      ? {}
      : {
          paneReadyMarker: {
            marker: paneMarker,
            timeoutMs: readinessTimeout ?? 100,
          },
        }),
    ...(turnEndMarker === undefined
      ? {}
      : {
          turnEndMarker: {
            file: turnEndMarker,
            timeoutMs: turnEndTimeout ?? 100,
          },
        }),
  }
}
