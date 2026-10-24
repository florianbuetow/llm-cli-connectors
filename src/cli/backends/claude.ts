import {
  mcpEnvironment,
  optionalStringSetting,
  type BackendLaunch,
  type BackendOptions,
} from './types.js'

export function claudeLaunch(options: BackendOptions): BackendLaunch {
  const effort = optionalStringSetting(options.settings, 'reasoning_effort')
  const stopHookScript = '${RUNTIME_DIRECTORY}/claude-stop-hook.mjs'
  const stopMarker = '${RUNTIME_DIRECTORY}/turn-ended'
  const mcpConfig = JSON.stringify({
    mcpServers: {
      llm_cli_bridge: {
        type: 'stdio',
        command: options.mcp.command,
        args: options.mcp.args,
        env: mcpEnvironment(options),
      },
    },
  })
  const settings = JSON.stringify({
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
    },
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: options.mcp.command,
              args: [stopHookScript, stopMarker],
            },
          ],
        },
      ],
    },
  })
  const args = [
    '--model',
    options.model,
    '--system-prompt',
    options.instructions,
    '--mcp-config',
    mcpConfig,
    '--strict-mcp-config',
    '--settings',
    settings,
    '--restricted',
    '--tools',
    'mcp__llm_cli_bridge__*',
    '--allowedTools',
    'mcp__llm_cli_bridge__*',
    '--permission-mode',
    'dontAsk',
    '--disable-slash-commands',
  ]
  if (options.environment['BRIDGE_TRACE_MCP'] === '1') {
    args.push('--debug', 'mcp')
    const debugFile = options.environment['BRIDGE_TRACE_MCP_FILE']
    if (debugFile !== undefined && debugFile.length > 0) {
      args.push('--debug-file', debugFile)
    }
  }
  if (effort !== undefined) args.push('--effort', effort)
  return {
    executable: options.executable,
    args,
    environment: options.environment,
    files: [
      {
        relativePath: 'claude-stop-hook.mjs',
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
    ],
    turnEndMarker: { file: stopMarker, timeoutMs: 30_000 },
  }
}
