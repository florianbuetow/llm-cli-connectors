import {
  BackendConfigurationError,
  mcpEnvironment,
  optionalStringSetting,
  type BackendLaunch,
  type BackendOptions,
} from './types.js'

function config(key: string, value: unknown): readonly string[] {
  return ['--config', `${key}=${JSON.stringify(value)}`]
}

function disabledMcpServersConfig(
  servers: BackendOptions['disabledMcpServers'],
): readonly string[] {
  const entries = (servers ?? [])
    .filter((server) => server.name !== 'llm_cli_bridge')
    .map((server) => {
      const transport =
        server.transport === 'stdio'
          ? 'command = "/usr/bin/true", args = []'
          : 'url = "http://127.0.0.1:1"'
      return `${JSON.stringify(server.name)} = { enabled = false, ${transport} }`
    })
  return ['--config', `mcp_servers={ ${entries.join(', ')} }`]
}

export function codexLaunch(options: BackendOptions): BackendLaunch {
  const args = [
    '--model',
    options.model,
    '--cd',
    options.directory,
    '--sandbox',
    'read-only',
    '--ask-for-approval',
    'never',
    '--no-alt-screen',
    '--no-daemon',
    ...config('developer_instructions', options.instructions),
    ...config('sqlite_home', '${RUNTIME_DIRECTORY}/codex-state'),
    ...config('log_dir', '${RUNTIME_DIRECTORY}/codex-logs'),
    ...config('history.persistence', 'none'),
    ...config('check_for_update_on_startup', false),
    ...config('web_search', 'disabled'),
    ...config('features.shell_tool', false),
    ...config('features.apps', false),
    ...config('features.browser_use', false),
    ...config('features.browser_use_external', false),
    ...config('features.computer_use', false),
    ...config('features.hooks', false),
    ...config('features.memories', false),
    ...config('features.multi_agent', false),
    ...config('features.plugin_sharing', false),
    ...config('features.plugins', false),
    ...config('features.remote_plugin', false),
    ...config('features.skill_mcp_dependency_install', false),
    ...config('agents.enabled', false),
    ...config('apps._default.enabled', false),
    ...config('computer_use.default_app_access', 'deny'),
    ...disabledMcpServersConfig(options.disabledMcpServers ?? []),
    ...config('mcp_servers.llm_cli_bridge.command', options.mcp.command),
    ...config('mcp_servers.llm_cli_bridge.args', options.mcp.args),
    ...config('mcp_servers.llm_cli_bridge.cwd', options.directory),
    ...config('mcp_servers.llm_cli_bridge.enabled', true),
    ...config('mcp_servers.llm_cli_bridge.required', true),
    ...config('mcp_servers.llm_cli_bridge.startup_timeout_sec', 10),
    ...config('mcp_servers.llm_cli_bridge.tool_timeout_sec', 600),
    ...config(
      'mcp_servers.llm_cli_bridge.default_tools_approval_mode',
      'approve',
    ),
  ]
  for (const [name, value] of Object.entries(mcpEnvironment(options))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new BackendConfigurationError(
        `MCP environment key is not portable: ${name}`,
      )
    }
    args.push(...config(`mcp_servers.llm_cli_bridge.env.${name}`, value))
  }
  const effort = optionalStringSetting(options.settings, 'reasoning_effort')
  if (effort !== undefined)
    args.push(...config('model_reasoning_effort', effort))
  const verbosity = optionalStringSetting(options.settings, 'verbosity')
  if (verbosity !== undefined)
    args.push(...config('model_verbosity', verbosity))
  return {
    executable: options.executable,
    args,
    paneReadyMarker: {
      marker: 'Ask Codex to do anything',
      timeoutMs: 30_000,
    },
    verifyPastedPrompt: { timeoutMs: 30_000 },
    environment: options.environment,
    files: [
      { relativePath: 'codex-logs/.keep', content: '' },
      { relativePath: 'codex-state/.keep', content: '' },
    ],
  }
}
