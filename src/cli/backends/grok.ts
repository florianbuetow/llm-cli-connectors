import {
  mcpEnvironment,
  optionalNumberSetting,
  optionalStringSetting,
  type BackendLaunch,
  type BackendOptions,
} from './types.js'

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(', ')}]`
}

function grokConfig(options: BackendOptions): string {
  const env = Object.entries(mcpEnvironment(options))
    .map(([name, value]) => `${tomlString(name)} = ${tomlString(value)}`)
    .join(', ')
  const lines = [
    '[compat.claude]',
    'mcps = false',
    'hooks = false',
    'rules = false',
    'skills = false',
    'agents = false',
    'sessions = false',
    '[compat.cursor]',
    'mcps = false',
    'hooks = false',
    'rules = false',
    'skills = false',
    'agents = false',
    'sessions = false',
    '[mcp_servers.llm_cli_bridge]',
    `command = ${tomlString(options.mcp.command)}`,
    `args = ${tomlArray(options.mcp.args)}`,
    `env = { ${env} }`,
    'enabled = true',
  ]
  const temperature = optionalNumberSetting(options.settings, 'temperature')
  const topP = optionalNumberSetting(options.settings, 'top_p')
  if (temperature !== undefined || topP !== undefined) {
    lines.push(`[model.${tomlString(options.model)}]`)
    if (temperature !== undefined)
      lines.push(`temperature = ${String(temperature)}`)
    if (topP !== undefined) lines.push(`top_p = ${String(topP)}`)
  }
  lines.push('')
  return lines.join('\n')
}

export function grokLaunch(options: BackendOptions): BackendLaunch {
  const args = [
    '--cwd',
    '${RUNTIME_DIRECTORY}',
    '--leader-socket',
    '${RUNTIME_DIRECTORY}/grok-leader.sock',
    '--model',
    options.model,
    '--session-id',
    options.sessionId,
    '--system-prompt-override',
    options.instructions,
    '--tools',
    'search_tool,use_tool',
    '--disable-web-search',
    '--no-subagents',
    '--no-memory',
    '--always-approve',
    '--sandbox',
    'workspace',
    '--no-alt-screen',
    '--verbatim',
  ]
  const effort = optionalStringSetting(options.settings, 'reasoning_effort')
  if (effort !== undefined) args.push('--reasoning-effort', effort)
  return {
    executable: options.executable,
    args,
    environment: {
      ...options.environment,
      GROK_CONFIG_PATH: '${RUNTIME_DIRECTORY}/grok-config.toml',
      GROK_FOLDER_TRUST: '0',
      GROK_WORKFLOWS: '0',
    },
    files: [
      { relativePath: 'grok-config.toml', content: grokConfig(options) },
      {
        relativePath: '.grok/config.toml',
        content: grokConfig(options),
      },
    ],
  }
}
