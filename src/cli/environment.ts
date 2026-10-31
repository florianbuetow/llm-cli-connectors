import type { CliModelConfiguration } from './configuration.js'

const runtimeKeys = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'LLM_CLI_TMUX_SOCKET',
])
const authenticationKeys: Record<
  CliModelConfiguration['backend'],
  readonly string[]
> = {
  claude: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
  ],
  codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'],
  grok: ['XAI_API_KEY', 'GROK_API_KEY', 'GROK_HOME', 'GROK_BASE_URL'],
  antigravity: [
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
  ],
  fixture: [],
}

export function launchEnvironment(
  source: Readonly<Record<string, string>>,
  model: CliModelConfiguration,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (
      runtimeKeys.has(key) ||
      key.startsWith('LC_') ||
      authenticationKeys[model.backend].includes(key)
    )
      result[key] = value
  }
  return { ...result, ...model.environment }
}
