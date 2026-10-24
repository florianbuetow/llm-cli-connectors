import { describe, expect, test } from 'vitest'

import {
  BackendConfigurationError,
  createBackendLaunch,
  type BackendOptions,
} from '../../src/cli/backends/index.js'

const base: BackendOptions = {
  sessionId: 'session-42',
  directory: '/workspace',
  executable: '/bin/backend',
  model: 'test-model',
  instructions: 'Reply only through the bridge.',
  mcp: {
    command: '/bin/mcp',
    args: ['--socket', '/tmp/router.sock'],
    env: { ROUTER_SOCKET: '/tmp/router.sock' },
  },
  settings: {},
  environment: { HOME: '/users/test', PATH: '/bin' },
}

const mcpEnvironment = {
  ROUTER_SOCKET: '/tmp/router.sock',
  LLM_CLI_SESSION_ID: 'session-42',
}

function config(key: string, value: unknown): readonly string[] {
  return ['--config', `${key}=${JSON.stringify(value)}`]
}

describe('backend launch configuration', () => {
  test('Claude launch is exactly restricted to its session MCP tools', () => {
    const mcpConfig = JSON.stringify({
      mcpServers: {
        llm_cli_bridge: {
          type: 'stdio',
          command: '/bin/mcp',
          args: ['--socket', '/tmp/router.sock'],
          env: mcpEnvironment,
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
                command: '/bin/mcp',
                args: [
                  '${RUNTIME_DIRECTORY}/claude-stop-hook.mjs',
                  '${RUNTIME_DIRECTORY}/turn-ended',
                ],
              },
            ],
          },
        ],
      },
    })
    expect(
      createBackendLaunch('claude', {
        ...base,
        settings: { reasoning_effort: 'high' },
      }),
    ).toEqual({
      executable: '/bin/backend',
      args: [
        '--model',
        'test-model',
        '--system-prompt',
        'Reply only through the bridge.',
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
        '--effort',
        'high',
      ],
      environment: { HOME: '/users/test', PATH: '/bin' },
      files: [
        {
          relativePath: 'claude-stop-hook.mjs',
          content: expect.stringContaining(
            "await writeFile(marker, '', { encoding: 'utf8', mode: 0o600 })",
          ),
        },
      ],
      turnEndMarker: {
        file: '${RUNTIME_DIRECTORY}/turn-ended',
        timeoutMs: 30_000,
      },
    })
  })

  test('Claude diagnostics are explicit and do not weaken restrictions', () => {
    const launch = createBackendLaunch('claude', {
      ...base,
      environment: {
        ...base.environment,
        BRIDGE_TRACE_MCP: '1',
        BRIDGE_TRACE_MCP_FILE: '/tmp/claude-mcp.log',
      },
    })
    expect(launch.args.slice(-4)).toEqual([
      '--debug',
      'mcp',
      '--debug-file',
      '/tmp/claude-mcp.log',
    ])
    expect(launch.args).toContain('--restricted')
    expect(launch.args).toContain('--strict-mcp-config')
  })

  test('Codex launch contains the complete isolation and MCP override contract', () => {
    const launch = createBackendLaunch('codex', {
      ...base,
      disabledMcpServers: [
        { name: 'context7', transport: 'stdio' },
        { name: 'remote', transport: 'streamable_http' },
        { name: 'llm_cli_bridge', transport: 'stdio' },
      ],
      settings: {
        reasoning_effort: 'high',
        verbosity: 'low',
      },
    })
    expect(launch).toEqual({
      executable: '/bin/backend',
      args: [
        '--model',
        'test-model',
        '--cd',
        '/workspace',
        '--sandbox',
        'read-only',
        '--ask-for-approval',
        'never',
        '--no-alt-screen',
        '--no-daemon',
        ...config('developer_instructions', 'Reply only through the bridge.'),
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
        '--config',
        'mcp_servers={ "context7" = { enabled = false, command = "/usr/bin/true", args = [] }, "remote" = { enabled = false, url = "http://127.0.0.1:1" } }',
        ...config('mcp_servers.llm_cli_bridge.command', '/bin/mcp'),
        ...config('mcp_servers.llm_cli_bridge.args', [
          '--socket',
          '/tmp/router.sock',
        ]),
        ...config('mcp_servers.llm_cli_bridge.cwd', '/workspace'),
        ...config('mcp_servers.llm_cli_bridge.enabled', true),
        ...config('mcp_servers.llm_cli_bridge.required', true),
        ...config('mcp_servers.llm_cli_bridge.startup_timeout_sec', 10),
        ...config('mcp_servers.llm_cli_bridge.tool_timeout_sec', 600),
        ...config(
          'mcp_servers.llm_cli_bridge.default_tools_approval_mode',
          'approve',
        ),
        ...config(
          'mcp_servers.llm_cli_bridge.env.ROUTER_SOCKET',
          '/tmp/router.sock',
        ),
        ...config(
          'mcp_servers.llm_cli_bridge.env.LLM_CLI_SESSION_ID',
          'session-42',
        ),
        ...config('model_reasoning_effort', 'high'),
        ...config('model_verbosity', 'low'),
      ],
      paneReadyMarker: {
        marker: 'Ask Codex to do anything',
        timeoutMs: 30_000,
      },
      verifyPastedPrompt: { timeoutMs: 30_000 },
      environment: { HOME: '/users/test', PATH: '/bin' },
      files: [
        { relativePath: 'codex-logs/.keep', content: '' },
        { relativePath: 'codex-state/.keep', content: '' },
      ],
    })
  })

  test('Codex rejects non-portable MCP environment names', () => {
    expect(() =>
      createBackendLaunch('codex', {
        ...base,
        mcp: { ...base.mcp, env: { 'NOT.PORTABLE': 'value' } },
      }),
    ).toThrow('MCP environment key is not portable: NOT.PORTABLE')
  })

  test('Grok launch exactly confines compatibility, tools, and state', () => {
    const configText = [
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
      'command = "/bin/mcp"',
      'args = ["--socket", "/tmp/router.sock"]',
      'env = { "ROUTER_SOCKET" = "/tmp/router.sock", "LLM_CLI_SESSION_ID" = "session-42" }',
      'enabled = true',
      '[model."test-model"]',
      'temperature = 0.4',
      'top_p = 0.8',
      '',
    ].join('\n')
    expect(
      createBackendLaunch('grok', {
        ...base,
        settings: {
          reasoning_effort: 'high',
          temperature: 0.4,
          top_p: 0.8,
        },
      }),
    ).toEqual({
      executable: '/bin/backend',
      args: [
        '--cwd',
        '${RUNTIME_DIRECTORY}',
        '--leader-socket',
        '${RUNTIME_DIRECTORY}/grok-leader.sock',
        '--model',
        'test-model',
        '--session-id',
        'session-42',
        '--system-prompt-override',
        'Reply only through the bridge.',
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
        '--reasoning-effort',
        'high',
      ],
      environment: {
        HOME: '/users/test',
        PATH: '/bin',
        GROK_CONFIG_PATH: '${RUNTIME_DIRECTORY}/grok-config.toml',
        GROK_FOLDER_TRUST: '0',
        GROK_WORKFLOWS: '0',
      },
      files: [
        { relativePath: 'grok-config.toml', content: configText },
        { relativePath: '.grok/config.toml', content: configText },
      ],
    })
  })

  test('Antigravity launch exactly scopes its agent, auth copies, and readiness', () => {
    const agentName = 'llm-cli-bridge-session-42'
    const mcpServer = JSON.stringify({
      name: 'llm_cli_bridge',
      command: '/bin/mcp',
      args: ['--socket', '/tmp/router.sock'],
      env: mcpEnvironment,
    })
    const agent = [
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
      'Reply only through the bridge.',
      '# Required tool protocol',
      'For every non-bootstrap turn, make a real call_mcp_tool function call. Never write the final answer as terminal text.',
      'For a final answer, call call_mcp_tool with ServerName "llm_cli_bridge", ToolName "bridge_reply", and Arguments {"text":"<complete answer>"}. Stop after the call.',
      'For a client tool, call call_mcp_tool with ServerName "llm_cli_bridge", the required bridge_tool_N ToolName, and its JSON Arguments. Stop after the call so its result can arrive in the next turn.',
      '',
    ].join('\n')
    const stopHook = [
      "import { writeFile } from 'node:fs/promises'",
      '',
      'const marker = process.argv[2]',
      "if (marker === undefined) throw new Error('missing turn-end marker path')",
      'for await (const _chunk of process.stdin) {}',
      "await writeFile(marker, '', { encoding: 'utf8', mode: 0o600 })",
      '',
    ].join('\n')
    const hooks = JSON.stringify({
      'llm-cli-bridge-turn-end': {
        Stop: [
          {
            type: 'command',
            command:
              '\'/bin/mcp\' "$TMPDIR/agy-stop-hook.mjs" "$TMPDIR/turn-ended"',
            timeout: 30,
          },
        ],
      },
    })
    expect(
      createBackendLaunch('antigravity', {
        ...base,
        settings: { reasoning_effort: 'high' },
      }),
    ).toEqual({
      executable: '/bin/backend',
      args: [
        '--model',
        'test-model',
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
        '--effort',
        'high',
      ],
      rawInputTimeoutMs: 30_000,
      readiness: {
        file: '${RUNTIME_DIRECTORY}/agy.log',
        marker: 'CLI ready for user input',
        timeoutMs: 30_000,
      },
      paneReadyMarker: { marker: '? for shortcuts', timeoutMs: 30_000 },
      verifyPastedPrompt: { timeoutMs: 30_000 },
      turnEndMarker: {
        file: '${RUNTIME_DIRECTORY}/turn-ended',
        timeoutMs: 30_000,
      },
      environment: { HOME: '/users/test', PATH: '/bin' },
      files: [
        {
          relativePath: `.agents/agents/${agentName}/agent.md`,
          scope: 'workspace',
          content: agent,
        },
        { relativePath: 'agy-stop-hook.mjs', content: stopHook },
        { relativePath: 'gemini/config/hooks.json', content: hooks },
        ...[
          'jetski_state.pbtxt',
          'settings.json',
          'installation_id',
          'keybindings.json',
          'antigravity-oauth-token',
          'cache/onboarding.json',
          'cache/nux_state.json',
        ].map((relativePath) => ({
          relativePath: `gemini/antigravity-cli/${relativePath}`,
          sourcePath: `/users/test/.gemini/antigravity-cli/${relativePath}`,
        })),
      ],
    })
  })

  test('Antigravity quotes its fixed Stop-hook executable for the vendor shell', () => {
    const launch = createBackendLaunch('antigravity', {
      ...base,
      mcp: { ...base.mcp, command: "/node path/it's-node" },
    })
    const hooksFile = launch.files.find(
      ({ relativePath }) => relativePath === 'gemini/config/hooks.json',
    )
    if (hooksFile === undefined || hooksFile.content === undefined) {
      throw new Error('expected Antigravity hooks file')
    }
    expect(JSON.parse(hooksFile.content)).toMatchObject({
      'llm-cli-bridge-turn-end': {
        Stop: [
          {
            type: 'command',
            command:
              "'/node path/it'\\''s-node' \"$TMPDIR/agy-stop-hook.mjs\" \"$TMPDIR/turn-ended\"",
            timeout: 30,
          },
        ],
      },
    })
  })

  test('Antigravity requires authenticated HOME', () => {
    expect(() =>
      createBackendLaunch('antigravity', {
        ...base,
        environment: { PATH: '/bin' },
      }),
    ).toThrow('Antigravity requires HOME')
  })

  test('fixture launch preserves exact MCP, workspace, readiness, and copy contract', () => {
    expect(
      createBackendLaunch('fixture', {
        ...base,
        settings: {
          args: ['fixture.mjs', 'events.jsonl'],
          workspace_file: '.fixture-ready',
          pane_ready_marker: 'READY',
          readiness_timeout_ms: 250,
          turn_end_marker: '${RUNTIME_DIRECTORY}/turn-ended',
          turn_end_timeout_ms: 500,
          copy_source: '/source/auth.json',
          copy_target: 'auth.json',
        },
      }),
    ).toEqual({
      executable: '/bin/backend',
      args: ['fixture.mjs', 'events.jsonl'],
      environment: {
        HOME: '/users/test',
        PATH: '/bin',
        LLM_CLI_BACKEND: 'fixture',
        LLM_CLI_MODEL: 'test-model',
        LLM_CLI_SYSTEM_INSTRUCTIONS: 'Reply only through the bridge.',
        LLM_CLI_MCP_CONFIG: JSON.stringify({
          command: '/bin/mcp',
          args: ['--socket', '/tmp/router.sock'],
          env: mcpEnvironment,
        }),
      },
      files: [
        {
          relativePath: '.fixture-ready',
          content: 'fixture workspace file',
          scope: 'workspace',
        },
        { relativePath: 'auth.json', sourcePath: '/source/auth.json' },
      ],
      paneReadyMarker: { marker: 'READY', timeoutMs: 250 },
      turnEndMarker: {
        file: '${RUNTIME_DIRECTORY}/turn-ended',
        timeoutMs: 500,
      },
    })
  })

  test.each([
    { backend: 'claude' as const, settings: { reasoning_effort: '' } },
    { backend: 'codex' as const, settings: { verbosity: 1 } },
    { backend: 'grok' as const, settings: { temperature: Number.NaN } },
    { backend: 'fixture' as const, settings: { args: 'fixture.mjs' } },
  ])('rejects invalid $backend settings', ({ backend, settings }) => {
    expect(() => createBackendLaunch(backend, { ...base, settings })).toThrow(
      BackendConfigurationError,
    )
  })

  test('fixture requires copy source and target together', () => {
    expect(() =>
      createBackendLaunch('fixture', {
        ...base,
        settings: { copy_source: '/source/file' },
      }),
    ).toThrow('copy_source and copy_target must be configured together')
  })
})
