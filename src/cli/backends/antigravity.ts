import { join } from 'node:path'

import {
  BackendConfigurationError,
  mcpEnvironment,
  optionalStringSetting,
  type BackendLaunch,
  type BackendOptions,
} from './types.js'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function antigravityLaunch(options: BackendOptions): BackendLaunch {
  const home = options.environment['HOME']
  if (home === undefined || home.length === 0) {
    throw new BackendConfigurationError(
      'Antigravity requires HOME in the launch environment for authentication',
    )
  }
  const agentName = `llm-cli-bridge-${options.sessionId}`
  const args = [
    '--model',
    options.model,
    '--agent',
    agentName,
    '--mode',
    'accept-edits',
    '--sandbox',
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--log-file',
    '${RUNTIME_DIRECTORY}/agy.log',
    '--gemini_dir',
    '${RUNTIME_DIRECTORY}/gemini',
    '--app_data_dir',
    'antigravity-cli',
  ]
  const effort = optionalStringSetting(options.settings, 'reasoning_effort')
  if (effort !== undefined) args.push('--effort', effort)
  const mcpServer = JSON.stringify({
    name: 'llm_cli_bridge',
    command: options.mcp.command,
    args: options.mcp.args,
    env: mcpEnvironment(options),
  })
  const stopCommand = `${shellQuote(options.mcp.command)} "$TMPDIR/agy-stop-hook.mjs" "$TMPDIR/turn-ended"`
  const hooks = JSON.stringify({
    'llm-cli-bridge-turn-end': {
      Stop: [{ type: 'command', command: stopCommand, timeout: 30 }],
    },
  })
  return {
    executable: options.executable,
    args,
    rawInputTimeoutMs: 30_000,
    readiness: {
      file: '${RUNTIME_DIRECTORY}/agy.log',
      marker: 'CLI ready for user input',
      timeoutMs: 30_000,
    },
    paneReadyMarker: {
      marker: '? for shortcuts',
      timeoutMs: 30_000,
    },
    verifyPastedPrompt: { timeoutMs: 30_000 },
    turnEndMarker: {
      file: '${RUNTIME_DIRECTORY}/turn-ended',
      timeoutMs: 30_000,
    },
    environment: {
      ...options.environment,
    },
    files: [
      {
        relativePath: `.agents/agents/${agentName}/agent.md`,
        scope: 'workspace',
        content: [
          '---',
          `name: ${agentName}`,
          'description: Routes all replies and tool calls through the configured bridge.',
          'excludeDefaultComponents: true',
          'inheritMcp: false',
          'mainAgent: true',
          'subagent: false',
          'commandExecutionPolicy: sandbox',
          'mcpServers:',
          `  - ${mcpServer}`,
          '---',
          options.instructions,
          '# Required tool protocol',
          'For every non-bootstrap turn, make a real call_mcp_tool function call. Never write the final answer as terminal text.',
          'For a final answer, call call_mcp_tool with ServerName "llm_cli_bridge", ToolName "bridge_reply", and Arguments {"text":"<complete answer>"}. Stop after the call.',
          'For a client tool, call call_mcp_tool with ServerName "llm_cli_bridge", the required bridge_tool_N ToolName, and its JSON Arguments. Stop after the call so its result can arrive in the next turn.',
          '',
        ].join('\n'),
      },
      {
        relativePath: 'agy-stop-hook.mjs',
        content: [
          "import { writeFile } from 'node:fs/promises'",
          '',
          'const marker = process.argv[2]',
          "if (marker === undefined) throw new Error('missing turn-end marker path')",
          'for await (const _chunk of process.stdin) {}',
          "await writeFile(marker, '', { encoding: 'utf8', mode: 0o600 })",
          '',
        ].join('\n'),
      },
      {
        relativePath: 'gemini/config/hooks.json',
        content: hooks,
      },
      ...[
        'jetski_state.pbtxt',
        'settings.json',
        'installation_id',
        'keybindings.json',
        'antigravity-oauth-token',
      ].map((name) => ({
        relativePath: `gemini/antigravity-cli/${name}`,
        sourcePath: join(home, '.gemini', 'antigravity-cli', name),
      })),
      ...['onboarding.json', 'nux_state.json'].map((name) => ({
        relativePath: `gemini/antigravity-cli/cache/${name}`,
        sourcePath: join(home, '.gemini', 'antigravity-cli', 'cache', name),
      })),
    ],
  }
}
