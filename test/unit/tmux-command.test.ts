import type { execFile as ExecFile } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test, vi } from 'vitest'

const childProcess = vi.hoisted(() => ({
  run: vi.fn<
    (
      command: string,
      args: readonly string[],
    ) => Promise<{ readonly stdout: string; readonly stderr: string }>
  >(),
}))

const fsOperations = vi.hoisted(() => ({
  failRmPath: undefined as string | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const realRm = actual.rm
  return {
    ...actual,
    rm: async (...args: Parameters<typeof realRm>) => {
      if (fsOperations.failRmPath === String(args[0])) {
        throw Object.assign(new Error('injected artifact cleanup failure'), {
          code: 'EPERM',
        })
      }
      return realRm(...args)
    },
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = actual.execFile.bind(null)
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), {
    value: childProcess.run,
  })
  return { ...actual, execFile: execFile as typeof ExecFile }
})

const { launchSession } = await import('../../src/cli/tmux.js')

function tmuxOperation(args: readonly string[]): string | undefined {
  return args[4]
}

function success(stdout = ''): {
  readonly stdout: string
  readonly stderr: string
} {
  return { stdout, stderr: '' }
}

function failure(
  stderr: string | Buffer,
  command = 'tmux command containing RAW_COMMAND_SECRET',
): Error & { readonly stderr: string | Buffer; readonly cmd: string } {
  return Object.assign(new Error('command failed'), { stderr, cmd: command })
}

function launch(
  environment: Readonly<Record<string, string>> = {},
): ReturnType<typeof launchSession> {
  return launchSession({
    sessionId: `tmux-command-${crypto.randomUUID()}`,
    directory: tmpdir(),
    executable: '/usr/bin/true',
    backend: 'fixture',
    model: 'fixture-model',
    instructions: 'fixture instructions',
    mcp: { command: '/usr/bin/true', args: [], env: {} },
    settings: {},
    environment: {
      HOME: tmpdir(),
      PATH: '/usr/bin:/bin',
      ...environment,
    },
  })
}

function launchCodex(
  environment: Readonly<Record<string, string>> = {},
): ReturnType<typeof launchSession> {
  return launchSession({
    sessionId: `codex-command-${crypto.randomUUID()}`,
    directory: tmpdir(),
    executable: '/opt/codex',
    backend: 'codex',
    model: 'test-model',
    instructions: 'fixture instructions',
    mcp: { command: '/usr/bin/true', args: [], env: {} },
    settings: {},
    environment: {
      HOME: tmpdir(),
      CODEX_HOME: '/custom/codex-home',
      PATH: '/usr/bin:/bin',
      ...environment,
    },
  })
}

function mockHealthyTmux(): void {
  childProcess.run.mockImplementation(async (_command, args) => {
    if (tmuxOperation(args) === 'display-message') {
      return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
    }
    return success()
  })
}

async function rejectedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw new Error('expected an Error rejection', { cause: error })
  }
  throw new Error('expected promise to reject')
}

afterEach(() => {
  childProcess.run.mockReset()
  fsOperations.failRmPath = undefined
  vi.restoreAllMocks()
})

describe('tmux command execution', () => {
  test('discovers Codex MCP servers through the configured executable and disables exact names', async () => {
    childProcess.run.mockImplementation(async (command, args) => {
      if (command === '/opt/codex') {
        expect(args).toEqual(['mcp', 'list', '--json'])
        return success(
          JSON.stringify([
            {
              name: 'plain-name',
              enabled: true,
              transport: { type: 'stdio' },
            },
            {
              name: 'quoted.name',
              enabled: true,
              transport: { type: 'stdio' },
            },
            {
              name: 'disabled-plugin',
              enabled: false,
              transport: { type: 'stdio' },
            },
            {
              name: 'remote-server',
              enabled: true,
              transport: { type: 'streamable_http' },
            },
          ]),
        )
      }
      if (tmuxOperation(args) === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
      }
      if (tmuxOperation(args) === 'capture-pane') {
        return success('Ask Codex to do anything')
      }
      return success()
    })

    const session = await launchCodex()
    const respawn = childProcess.run.mock.calls.find(
      ([, args]) => tmuxOperation(args) === 'respawn-pane',
    )?.[1]
    expect(respawn).toContain(
      'mcp_servers={ "plain-name" = { enabled = false, command = "/usr/bin/true", args = [] }, "quoted.name" = { enabled = false, command = "/usr/bin/true", args = [] }, "disabled-plugin" = { enabled = false, command = "/usr/bin/true", args = [] }, "remote-server" = { enabled = false, url = "http://127.0.0.1:1" } }',
    )
    expect(respawn).toContain('CODEX_HOME=/custom/codex-home')
    expect(respawn).not.toContain('mcp_servers.quoted.name.enabled=false')
    await session.stop()
  })

  test.each([
    { output: 'not json', message: 'malformed JSON' },
    { output: '{"servers":[]}', message: 'malformed output' },
    { output: '[null]', message: 'malformed output' },
    { output: '[{}]', message: 'malformed output' },
    {
      output: '[{"name":"missing-transport","enabled":true}]',
      message: 'malformed output',
    },
    {
      output: '[{"name":"missing-enabled","transport":{"type":"stdio"}}]',
      message: 'malformed output',
    },
    {
      output:
        '[{"name":"unknown-transport","enabled":true,"transport":{"type":"unknown"}}]',
      message: 'malformed output',
    },
    {
      output:
        '[{"name":"coerced-transport","enabled":true,"transport":{"type":["stdio"]}}]',
      message: 'malformed output',
    },
    { output: '[{"name":1}]', message: 'malformed output' },
    { output: '[{"name":""}]', message: 'malformed output' },
    {
      output: '[{"name":"valid"},{"name":""}]',
      message: 'malformed output',
    },
  ])(
    'rejects invalid Codex MCP discovery output',
    async ({ output, message }) => {
      childProcess.run.mockImplementation(async (command) => {
        if (command === '/opt/codex') return success(output)
        return success()
      })
      await expect(launchCodex()).rejects.toThrow(message)
      expect(
        childProcess.run.mock.calls.some(
          ([, args]) => tmuxOperation(args) === 'new-session',
        ),
      ).toBe(false)
    },
  )

  test('fails explicitly when Codex MCP discovery fails without exposing output', async () => {
    childProcess.run.mockImplementation(async (command) => {
      if (command === '/opt/codex') {
        throw failure('discovery secret output')
      }
      return success()
    })
    const error = await rejectedError(launchCodex())
    expect(error.message).toBe('cannot discover Codex MCP servers')
    expect(error.message).not.toContain('discovery secret output')
    expect(error.cause).toBeUndefined()
  })

  test.each(['set-option', 'respawn-pane'])(
    'cleans the exact owned session when %s fails during launch',
    async (failedOperation) => {
      childProcess.run.mockImplementation(async (_command, args) => {
        const operation = tmuxOperation(args)
        if (operation === failedOperation)
          throw failure(`${failedOperation} failed`)
        return success()
      })
      await expect(launch()).rejects.toThrow(`${failedOperation} failed`)
      const kill = childProcess.run.mock.calls.find(
        ([, args]) => tmuxOperation(args) === 'kill-session',
      )?.[1]
      expect(kill?.at(-1)).toMatch(/^=session-/)
    },
  )

  test('kills an owned session even when its pane is dead', async () => {
    let paneDead = false
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'display-message') {
        if (args.at(-1) === '#{pane_pid}') return success('42\n')
        return success(paneDead ? '1\n' : '0\n')
      }
      return success()
    })
    const session = await launch()
    paneDead = true
    await session.stop()
    expect(
      childProcess.run.mock.calls.some(
        ([, args]) => tmuxOperation(args) === 'kill-session',
      ),
    ).toBe(true)
  })

  test('surfaces failure to kill an owned session', async () => {
    mockHealthyTmux()
    const session = await launch()
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'kill-session') {
        throw failure('kill denied')
      }
      return success()
    })
    await expect(session.stop()).rejects.toThrow('kill denied')
  })

  test('reports simultaneous tmux and backend-artifact cleanup failures', async () => {
    let backendArtifact = ''
    childProcess.run.mockImplementation(async (command, args) => {
      if (command === '/opt/codex') return success('[]')
      const operation = tmuxOperation(args)
      if (operation === 'respawn-pane') {
        const sqliteHome = args.find((argument) =>
          argument.includes('sqlite_home='),
        )
        if (sqliteHome === undefined)
          throw new Error('missing Codex runtime path')
        backendArtifact = join(
          sqliteHome.slice(sqliteHome.indexOf('=') + 1).replaceAll('"', ''),
          '.keep',
        )
      }
      if (operation === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
      }
      if (operation === 'capture-pane')
        return success('Ask Codex to do anything')
      return success()
    })
    const session = await launchCodex()
    fsOperations.failRmPath = backendArtifact
    expect(backendArtifact).toContain('/codex-state/.keep')
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'kill-session') throw failure('kill denied')
      return success()
    })

    await expect(session.stop()).rejects.toThrow(
      'multiple session cleanup operations failed',
    )
  })

  test('accepts only confirmed session absence during cleanup', async () => {
    mockHealthyTmux()
    const absentSession = await launch()
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'has-session') {
        throw Object.assign(failure("can't find session: =owned"), { code: 1 })
      }
      return success()
    })
    await expect(absentSession.stop()).resolves.toBeUndefined()
    expect(
      childProcess.run.mock.calls.some(
        ([, args]) => tmuxOperation(args) === 'kill-session',
      ),
    ).toBe(false)

    childProcess.run.mockReset()
    mockHealthyTmux()
    const uninspectableSession = await launch()
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'has-session') {
        throw Object.assign(failure('permission denied'), { code: 1 })
      }
      return success()
    })
    await expect(uninspectableSession.stop()).rejects.toThrow(
      'tmux has-session failed: permission denied',
    )
  })

  test('retries only the transient respawn failure with bounded backoff', async () => {
    const delays: number[] = []
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((callback: () => void, delay?: number) => {
        delays.push(delay ?? 0)
        callback()
        return 0 as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout)
    let respawns = 0
    childProcess.run.mockImplementation(async (_command, args) => {
      const operation = tmuxOperation(args)
      if (operation === 'respawn-pane') {
        respawns += 1
        if (respawns < 5) {
          throw failure(
            'respawn pane failed: fork failed: Device not configured',
          )
        }
      }
      if (operation === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
      }
      return success()
    })

    const session = await launch()
    expect(respawns).toBe(5)
    expect(delays).toEqual([25, 50, 75, 100, 50])
    await session.stop()
    setTimeoutSpy.mockRestore()

    childProcess.run.mockClear()
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'respawn-pane') {
        throw failure('respawn pane failed: permission denied')
      }
      return success()
    })
    await expect(launch()).rejects.toThrow('permission denied')
    expect(
      childProcess.run.mock.calls.filter(
        ([, args]) => tmuxOperation(args) === 'respawn-pane',
      ),
    ).toHaveLength(1)

    childProcess.run.mockReset()
    const retryDelays: number[] = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      retryDelays.push(delay ?? 0)
      callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'respawn-pane') {
        throw failure('respawn pane failed: fork failed: Device not configured')
      }
      return success()
    })
    await expect(launch()).rejects.toThrow('fork failed: Device not configured')
    expect(
      childProcess.run.mock.calls.filter(
        ([, args]) => tmuxOperation(args) === 'respawn-pane',
      ),
    ).toHaveLength(5)
    expect(retryDelays).toEqual([25, 50, 75, 100])
    vi.restoreAllMocks()

    childProcess.run.mockReset()
    childProcess.run.mockRejectedValue(
      failure('fork failed: Device not configured'),
    )
    await expect(launch()).rejects.toThrow('tmux new-session failed')
    expect(childProcess.run).toHaveBeenCalledTimes(1)
  })

  test.each([['string', ''] as const, ['Buffer', Buffer.alloc(0)] as const])(
    'sanitizes and bounds %s stderr without retaining the raw command',
    async (_label, empty) => {
      const diagnostic = [
        'safe failure reason',
        'ANTHROPIC_API_KEY=API_KEY_SECRET',
        '{"token":"TOKEN_SECRET","password":"PASSWORD_SECRET"}',
        'x'.repeat(3_000),
      ].join(' ')
      childProcess.run.mockImplementation(async (_command, args) => {
        if (tmuxOperation(args) === 'respawn-pane') {
          throw failure(
            typeof empty === 'string' ? diagnostic : Buffer.from(diagnostic),
          )
        }
        return success()
      })

      const error = await rejectedError(launch())
      expect(error.message).toContain('safe failure reason')
      expect(error.message).toContain('ANTHROPIC_API_KEY=<redacted>')
      expect(error.message).not.toMatch(
        /API_KEY_SECRET|TOKEN_SECRET|PASSWORD_SECRET|RAW_COMMAND_SECRET/,
      )
      expect(error.message.length).toBeLessThanOrEqual(2_100)
      expect(error.cause).toBeUndefined()
    },
  )

  test('keeps a tmux failure without stderr generic', async () => {
    childProcess.run.mockRejectedValue(new Error('RAW_COMMAND_SECRET'))
    const error = await rejectedError(launch())
    expect(error.message).toBe('tmux new-session failed')
    expect(error.cause).toBeUndefined()
  })

  test('sets a safe default TERM and preserves an explicit terminal type', async () => {
    mockHealthyTmux()
    const defaultSession = await launch()
    const defaultRespawn = childProcess.run.mock.calls.find(
      ([, args]) => tmuxOperation(args) === 'respawn-pane',
    )?.[1]
    expect(defaultRespawn).toContain('TERM=tmux-256color')
    await defaultSession.stop()

    childProcess.run.mockClear()
    const explicitSession = await launch({ TERM: 'screen-256color' })
    const explicitRespawn = childProcess.run.mock.calls.find(
      ([, args]) => tmuxOperation(args) === 'respawn-pane',
    )?.[1]
    expect(explicitRespawn).toContain('TERM=screen-256color')
    expect(explicitRespawn).not.toContain('TERM=tmux-256color')
    await explicitSession.stop()
  })

  test('rejects an invalid pane PID and tears down the started session', async () => {
    childProcess.run.mockImplementation(async (_command, args) => {
      if (tmuxOperation(args) === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '0\n' : '0\n')
      }
      return success()
    })

    await expect(launch()).rejects.toThrow(
      'tmux did not report a valid CLI process ID',
    )
    expect(
      childProcess.run.mock.calls.some(
        ([, args]) => tmuxOperation(args) === 'kill-session',
      ),
    ).toBe(true)
  })

  test('rejects a corrupted prompt buffer and deletes the named buffer', async () => {
    mockHealthyTmux()
    childProcess.run.mockImplementation(async (_command, args) => {
      const operation = tmuxOperation(args)
      if (operation === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
      }
      if (operation === 'show-buffer') return success('corrupted')
      return success()
    })
    const session = await launch()

    await expect(
      session.inject([{ role: 'user', content: 'exact prompt' }]),
    ).rejects.toThrow('tmux prompt buffer verification failed')
    expect(
      childProcess.run.mock.calls.some(
        ([, args]) => tmuxOperation(args) === 'delete-buffer',
      ),
    ).toBe(true)
    await session.stop()
  })

  test('removes the private prompt file when tmux cannot load it', async () => {
    let promptFile: string | undefined
    childProcess.run.mockImplementation(async (_command, args) => {
      const operation = tmuxOperation(args)
      if (operation === 'display-message') {
        return success(args.at(-1) === '#{pane_pid}' ? '42\n' : '0\n')
      }
      if (operation === 'load-buffer') {
        promptFile = args.at(-1)
        throw failure('load buffer failed')
      }
      return success()
    })
    const session = await launch()

    await expect(
      session.inject([{ role: 'user', content: 'private prompt' }]),
    ).rejects.toThrow('load buffer failed')
    expect(promptFile).toBeDefined()
    await expect(access(promptFile ?? '')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await session.stop()
  })

  test.each([
    {
      platform: 'darwin' as const,
      sttyExecutable: '/bin/stty',
      deviceFlag: '-f',
    },
    {
      platform: 'linux' as const,
      sttyExecutable: '/usr/bin/stty',
      deviceFlag: '-F',
    },
  ])(
    'waits for raw input and readiness on $platform',
    async ({ platform, sttyExecutable, deviceFlag }) => {
      const originalPlatform = process.platform
      Object.defineProperty(process, 'platform', { value: platform })
      const directory = await mkdtemp(join(tmpdir(), 'tmux-agy-command-'))
      const workspace = join(directory, 'workspace')
      const home = join(directory, 'home')
      const auth = join(home, '.gemini', 'antigravity-cli')
      await mkdir(join(auth, 'cache'), { recursive: true })
      await mkdir(workspace)
      for (const name of [
        'jetski_state.pbtxt',
        'settings.json',
        'installation_id',
        'keybindings.json',
        'antigravity-oauth-token',
      ]) {
        await writeFile(join(auth, name), `fixture ${name}`)
      }
      for (const name of ['onboarding.json', 'nux_state.json']) {
        await writeFile(join(auth, 'cache', name), `fixture ${name}`)
      }
      childProcess.run.mockImplementation(async (command, args) => {
        if (command === sttyExecutable) {
          expect(args.slice(0, 3)).toEqual([deviceFlag, '/dev/ttys999', '-a'])
          return success('speed 9600 baud; -icanon -echo;')
        }
        const operation = tmuxOperation(args)
        if (operation === 'respawn-pane') {
          const logFlag = args.indexOf('--log-file')
          const logPath = args[logFlag + 1]
          if (logFlag < 0 || logPath === undefined) {
            throw new Error('missing Antigravity log path')
          }
          await writeFile(logPath, 'CLI ready for user input')
        }
        if (operation === 'display-message') {
          const format = args.at(-1)
          if (format === '#{pane_tty}') return success('/dev/ttys999\n')
          return success(format === '#{pane_pid}' ? '42\n' : '0\n')
        }
        if (operation === 'capture-pane') return success('? for shortcuts')
        return success()
      })

      try {
        const session = await launchSession({
          sessionId: 'agy-readiness-control',
          directory: workspace,
          executable: '/usr/bin/true',
          backend: 'antigravity',
          model: 'fixture-model',
          instructions: 'fixture instructions',
          mcp: { command: '/usr/bin/true', args: [], env: {} },
          settings: {},
          environment: { HOME: home, PATH: '/usr/bin:/bin' },
        })
        expect(session.identity.pid).toBe(42)
        expect(
          childProcess.run.mock.calls.some(
            ([command]) => command === sttyExecutable,
          ),
        ).toBe(true)
        await session.stop()
        await expect(
          access(
            join(
              workspace,
              '.agents',
              'agents',
              'llm-cli-bridge-agy-readiness-control',
              'agent.md',
            ),
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform })
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  test('rejects native Windows with an explicit WSL2 requirement', async () => {
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      await expect(launch()).rejects.toThrow(
        'native Windows is not supported; run llm-cli-connectors under WSL2',
      )
      expect(childProcess.run).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }
  })
})
