import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test } from 'vitest'

import { formatPrompt } from '../../src/cli/prompt-format.js'
import { launchSession, type LaunchedSession } from '../../src/cli/tmux.js'
import { BridgeError } from '../../src/domain/chat-completion.js'
import {
  registerOwnedTmuxServer,
  stopOwnedTmuxServer,
} from '../fixtures/tmux-cleanup.js'

const execFileAsync = promisify(execFile)

const directories: string[] = []
const sessions: LaunchedSession[] = []
const tmuxSockets: string[] = []

function ownedTmuxSocket(prefix: string): string {
  const socket = `${prefix}-${randomUUID()}`
  registerOwnedTmuxServer(socket)
  tmuxSockets.push(socket)
  return socket
}

afterEach(async () => {
  await Promise.all(
    tmuxSockets.splice(0).map(async (socket) => stopOwnedTmuxServer(socket)),
  )
  await Promise.allSettled(
    sessions.splice(0).map(async (session) => session.stop()),
  )
  await Promise.allSettled(
    directories
      .splice(0)
      .map(async (directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
  )
})

async function eventually<T>(
  read: () => Promise<T>,
  attempts = 50,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await read()
    } catch (error: unknown) {
      lastError = error
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 20))
    }
  }
  throw lastError
}

function waitForTurnEnd(session: LaunchedSession): Promise<void> {
  if (session.waitForTurnEnd === undefined) {
    throw new Error('session has no turn-end barrier')
  }
  return session.waitForTurnEnd()
}

function sessionName(sessionId: string): string {
  return `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 20)}`
}

async function expectTmuxSessionAbsent(
  socket: string,
  session: string,
): Promise<void> {
  await expect(
    execFileAsync('tmux', [
      '-L',
      socket,
      '-f',
      '/dev/null',
      'has-session',
      '-t',
      `=${session}`,
    ]),
  ).rejects.toThrow()
}

describe('tmux runtime', () => {
  test('stops only the exactly owned session when a prefixed session also exists', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-exact-session-'))
    directories.push(directory)
    const socket = ownedTmuxSocket('llm-cli-exact-session')
    const session = await launchSession({
      sessionId: 'exact-session-test',
      directory,
      executable: '/usr/bin/tee',
      backend: 'fixture',
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      settings: { args: [join(directory, 'output.txt')] },
      environment: {
        HOME: directory,
        PATH: '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: socket,
      },
    })
    sessions.push(session)
    const unrelated = `${session.identity.tmuxSession}-unrelated`
    await execFileAsync('tmux', [
      '-L',
      socket,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      unrelated,
    ])
    await session.stop()
    await expectTmuxSessionAbsent(socket, session.identity.tmuxSession)
    await expect(
      execFileAsync('tmux', [
        '-L',
        socket,
        '-f',
        '/dev/null',
        'has-session',
        '-t',
        `=${unrelated}`,
      ]),
    ).resolves.toBeDefined()
  })

  test('launches an interactive fixture and injects readable chat text through a named buffer', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-test-'))
    directories.push(directory)
    const output = join(directory, 'events.jsonl')
    const fixture = resolve('test/fixtures/tty-recorder.mjs')
    const socket = ownedTmuxSocket('llm-cli-test')
    const session = await launchSession({
      sessionId: 'literal-prompt-test',
      directory,
      executable: process.execPath,
      backend: 'fixture',
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      settings: {
        args: [fixture, output],
        pane_ready_marker: 'TTY_READY',
        readiness_timeout_ms: 1_000,
      },
      environment: {
        HOME: directory,
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: socket,
      },
    })
    sessions.push(session)
    expect(session.identity.tmuxSession).toMatch(/^session-/)
    expect(session.identity.pid).toBeGreaterThan(0)
    expect(session.waitForTurnEnd).toBeUndefined()
    const messages = [
      {
        role: 'user',
        content: `line one\nline two \`$(touch nope)\` “unicode λ” ${'x'.repeat(320_000)}`,
      },
    ]
    const prompt = formatPrompt(messages)
    const recordedPrompt = prompt.replaceAll('\n', '')
    await session.inject(messages)
    const contents = await eventually(async () => {
      const value = await readFile(output, 'utf8')
      expect(value).toContain(recordedPrompt)
      return value
    }, 300)
    expect(contents.trim()).toBe(recordedPrompt)
    expect(contents).toContain('MESSAGE FROM USER:line one')
    expect(contents).not.toContain('[{"role":"user"')
    expect(await session.alive()).toBe(true)
    await session.stop()
    expect(await session.alive()).toBe(false)
    await expectTmuxSessionAbsent(socket, session.identity.tmuxSession)
    await expect(session.inject(messages)).rejects.toThrow(
      'cannot inject into a stopped CLI session',
    )
  }, 15_000)

  test('clears stale turn markers and waits for a newly created marker', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-turn-end-'))
    directories.push(directory)
    const fixture = join(directory, 'turn-end-fixture.cjs')
    const observation = join(directory, 'observation.json')
    const trigger = join(directory, 'complete-turn')
    await writeFile(
      fixture,
      [
        "const { existsSync, writeFileSync } = require('node:fs');",
        'const [marker, observation, trigger] = process.argv.slice(2);',
        "writeFileSync(marker, 'stale');",
        "process.stdout.write('READY\\n');",
        'process.stdin.setRawMode?.(true);',
        "process.stdin.setEncoding('utf8');",
        'let handled = false;',
        "process.stdin.on('data', (chunk) => {",
        "  if (handled || chunk.replaceAll(/[\\u0000-\\u001f]/g, '').length === 0) return;",
        '  handled = true;',
        '  writeFileSync(observation, JSON.stringify({ marker, staleCleared: !existsSync(marker) }));',
        '  const timer = setInterval(() => {',
        '    if (!existsSync(trigger)) return;',
        '    clearInterval(timer);',
        "    writeFileSync(marker, '', { mode: 0o600 });",
        '  }, 10);',
        '});',
      ].join('\n'),
    )
    const session = await launchSession({
      sessionId: 'turn-end-success',
      directory,
      executable: process.execPath,
      backend: 'fixture',
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      settings: {
        args: [
          fixture,
          '${RUNTIME_DIRECTORY}/turn-ended',
          observation,
          trigger,
        ],
        pane_ready_marker: 'READY',
        readiness_timeout_ms: 1_000,
        turn_end_marker: '${RUNTIME_DIRECTORY}/turn-ended',
        turn_end_timeout_ms: 1_000,
      },
      environment: {
        HOME: directory,
        PATH: process.env['PATH'] ?? '/bin',
        LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-turn-end'),
      },
    })
    sessions.push(session)

    await session.inject([{ role: 'user', content: 'finish this turn' }])
    const observed = await eventually(
      async () =>
        JSON.parse(await readFile(observation, 'utf8')) as {
          marker: string
          staleCleared: boolean
        },
    )
    expect(observed.staleCleared).toBe(true)
    await expect(access(observed.marker)).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const completed = waitForTurnEnd(session)
    await writeFile(trigger, 'complete')
    await expect(completed).resolves.toBeUndefined()
    await expect(readFile(observed.marker, 'utf8')).resolves.toBe('')

    await rm(observed.marker)
    await symlink(trigger, observed.marker)
    await expect(waitForTurnEnd(session)).rejects.toThrow(
      'backend turn-end marker must be a regular file',
    )
  })

  test('turn-end waits fail on timeout and a stopped process', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-turn-end-'))
    directories.push(directory)
    const common = {
      directory,
      executable: '/usr/bin/tee',
      backend: 'fixture' as const,
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      environment: {
        HOME: directory,
        PATH: '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-turn-failure'),
      },
    }
    await expect(
      launchSession({
        ...common,
        sessionId: 'turn-end-invalid-timeout',
        settings: {
          args: [join(directory, 'invalid-timeout.txt')],
          turn_end_marker: '${RUNTIME_DIRECTORY}/turn-ended',
          turn_end_timeout_ms: 0,
        },
      }),
    ).rejects.toThrow('backend turn-end marker is invalid')
    await expect(
      launchSession({
        ...common,
        sessionId: 'turn-end-escape',
        settings: {
          args: [join(directory, 'escape.txt')],
          turn_end_marker: join(directory, 'outside-runtime'),
          turn_end_timeout_ms: 100,
        },
      }),
    ).rejects.toThrow('backend turn-end marker escapes runtime state')
    const timeoutSession = await launchSession({
      ...common,
      sessionId: 'turn-end-timeout',
      settings: {
        args: [join(directory, 'timeout-output.txt')],
        turn_end_marker: '${RUNTIME_DIRECTORY}/turn-ended',
        turn_end_timeout_ms: 75,
      },
    })
    sessions.push(timeoutSession)
    await timeoutSession.inject([{ role: 'user', content: 'never finishes' }])
    await expect(waitForTurnEnd(timeoutSession)).rejects.toMatchObject({
      code: 'timeout',
      message: 'backend turn-end marker timed out',
    })
    await expect(waitForTurnEnd(timeoutSession)).rejects.toBeInstanceOf(
      BridgeError,
    )

    const stoppedSession = await launchSession({
      ...common,
      sessionId: 'turn-end-stopped',
      settings: {
        args: [join(directory, 'stopped-output.txt')],
        turn_end_marker: '${RUNTIME_DIRECTORY}/turn-ended',
        turn_end_timeout_ms: 1_000,
      },
    })
    sessions.push(stoppedSession)
    await stoppedSession.stop()
    await expect(waitForTurnEnd(stoppedSession)).rejects.toMatchObject({
      code: 'session_unavailable',
      message: 'CLI exited before ending the turn',
    })
    await expect(
      stoppedSession.inject([{ role: 'user', content: 'after stop' }]),
    ).rejects.toMatchObject({
      code: 'session_unavailable',
      message: 'cannot inject into a stopped CLI session',
    })
  })

  test('preserves trailing semicolons in direct command arguments and environment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-semicolon-'))
    directories.push(directory)
    const output = join(directory, 'arguments.json')
    const script = [
      "const { writeFileSync } = require('node:fs');",
      'writeFileSync(process.argv[1], JSON.stringify({',
      '  argument: process.argv[2],',
      '  environment: process.env.TRAILING_VALUE,',
      '}));',
      'setInterval(() => undefined, 1000);',
    ].join(' ')
    const session = await launchSession({
      sessionId: 'trailing-semicolon-test',
      directory,
      executable: process.execPath,
      backend: 'fixture',
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      settings: { args: ['-e', script, output, 'argument;'] },
      environment: {
        HOME: directory,
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        TRAILING_VALUE: 'environment;',
        LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-semicolon'),
      },
    })
    sessions.push(session)
    await expect(
      eventually(async () => readFile(output, 'utf8')),
    ).resolves.toBe(
      JSON.stringify({ argument: 'argument;', environment: 'environment;' }),
    )
    expect(await session.alive()).toBe(true)
  })

  test('creates workspace files exclusively and removes them on stop', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-workspace-'))
    directories.push(directory)
    const output = join(directory, 'output.txt')
    const workspaceFile = '.agents/agents/session.md'
    const session = await launchSession({
      sessionId: 'workspace-file-test',
      directory,
      executable: '/usr/bin/tee',
      backend: 'fixture',
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      settings: { args: [output], workspace_file: workspaceFile },
      environment: {
        HOME: directory,
        PATH: '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-workspace'),
      },
    })
    sessions.push(session)
    expect(await readFile(join(directory, workspaceFile), 'utf8')).toBe(
      'fixture workspace file',
    )
    expect((await stat(join(directory, workspaceFile))).mode & 0o777).toBe(
      0o600,
    )
    expect((await stat(join(directory, '.agents'))).mode & 0o777).toBe(0o700)
    expect(
      (await stat(join(directory, '.agents', 'agents'))).mode & 0o777,
    ).toBe(0o700)
    await session.stop()
    await expect(access(join(directory, workspaceFile))).rejects.toThrow()
  })

  test('refuses preexisting workspace files and symlink parents', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-workspace-'))
    directories.push(directory)
    await mkdir(join(directory, '.agents', 'agents'), { recursive: true })
    const existing = join(directory, '.agents', 'agents', 'session.md')
    await writeFile(existing, 'keep me')
    const launch = (workspaceFile: string) =>
      launchSession({
        sessionId: `collision-${workspaceFile}`,
        directory,
        executable: '/usr/bin/tee',
        backend: 'fixture',
        model: 'fixture-model',
        instructions: 'fixture instructions',
        mcp: { command: '/usr/bin/true', args: [], env: {} },
        settings: {
          args: [join(directory, 'output.txt')],
          workspace_file: workspaceFile,
        },
        environment: {
          HOME: directory,
          PATH: '/usr/bin:/bin',
          LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-collision'),
        },
      })
    await expect(launch('.agents/agents/session.md')).rejects.toThrow()
    expect(await readFile(existing, 'utf8')).toBe('keep me')

    const linkedTarget = join(directory, 'linked-target')
    await mkdir(linkedTarget)
    await symlink(linkedTarget, join(directory, 'linked'))
    await expect(launch('linked/session.md')).rejects.toThrow(
      'backend file parent must be a real directory',
    )
  })

  test.each([
    '/private/tmp/absolute.md',
    '.agents//session.md',
    '.agents/./session.md',
    '.agents/../session.md',
    '.agents\\..\\session.md',
  ])('rejects unsafe generated backend path %s', async (workspaceFile) => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-path-'))
    directories.push(directory)
    await expect(
      launchSession({
        sessionId: `unsafe-path-${workspaceFile}`,
        directory,
        executable: '/usr/bin/tee',
        backend: 'fixture',
        model: 'fixture-model',
        instructions: 'fixture instructions',
        mcp: { command: '/usr/bin/true', args: [], env: {} },
        settings: {
          args: [join(directory, 'output.txt')],
          workspace_file: workspaceFile,
        },
        environment: {
          HOME: directory,
          PATH: '/usr/bin:/bin',
          LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-unsafe-path'),
        },
      }),
    ).rejects.toThrow('backend file path is invalid')
  })

  test('fails when startup readiness times out or the process exits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-ready-'))
    directories.push(directory)
    const socket = ownedTmuxSocket('llm-cli-ready')
    const common = {
      directory,
      backend: 'fixture' as const,
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      environment: {
        HOME: directory,
        PATH: '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: socket,
      },
    }
    await expect(
      launchSession({
        ...common,
        sessionId: 'readiness-invalid',
        executable: '/usr/bin/tee',
        settings: {
          args: [join(directory, 'invalid-output.txt')],
          pane_ready_marker: 'READY',
          readiness_timeout_ms: 0,
        },
      }),
    ).rejects.toThrow('pane text readiness configuration is invalid')
    await expectTmuxSessionAbsent(socket, sessionName('readiness-invalid'))
    await expect(
      launchSession({
        ...common,
        sessionId: 'readiness-timeout',
        executable: '/usr/bin/tee',
        settings: {
          args: [join(directory, 'output.txt')],
          pane_ready_marker: 'never appears',
          readiness_timeout_ms: 100,
        },
      }),
    ).rejects.toMatchObject({
      code: 'timeout',
      message: 'expected pane text timed out',
    })
    await expectTmuxSessionAbsent(socket, sessionName('readiness-timeout'))
    await expect(
      launchSession({
        ...common,
        sessionId: 'process-death',
        executable: '/usr/bin/false',
        settings: {},
      }),
    ).rejects.toThrow('CLI process exited during launch')
    await expectTmuxSessionAbsent(socket, sessionName('process-death'))
  })

  test('copies exact adapter-declared auth bytes privately and cleans runtime state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-copy-'))
    directories.push(directory)
    const sourceRoot = join(directory, 'auth')
    const nested = join(sourceRoot, 'nested')
    await mkdir(nested, { recursive: true })
    const source = join(nested, 'snapshot.bin')
    const bytes = Buffer.from([0, 1, 2, 127, 128, 254, 255])
    await writeFile(source, bytes, { mode: 0o640 })
    const output = join(directory, 'copy-result.json')
    const probe = join(directory, 'copy-probe.cjs')
    await writeFile(
      probe,
      [
        "const { createHash } = require('node:crypto');",
        "const { readFileSync, statSync, writeFileSync } = require('node:fs');",
        'const [snapshot, output] = process.argv.slice(2);',
        'const bytes = readFileSync(snapshot);',
        "const digest = createHash('sha256').update(bytes).digest('hex');",
        'const mode = statSync(snapshot).mode & 0o777;',
        'writeFileSync(output, JSON.stringify({ snapshot, digest, mode, length: bytes.length }));',
        'setInterval(() => undefined, 1000);',
      ].join(' '),
    )
    const common = {
      directory,
      backend: 'fixture' as const,
      model: 'fixture-model',
      instructions: 'fixture instructions',
      mcp: { command: '/usr/bin/true', args: [], env: {} },
      environment: {
        HOME: directory,
        PATH: '/usr/bin:/bin',
        LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-copy'),
      },
    }
    const session = await launchSession({
      ...common,
      sessionId: 'copy-success',
      executable: process.execPath,
      settings: {
        args: [probe, '${RUNTIME_DIRECTORY}/private/source.bin', output],
        copy_source: source,
        copy_target: 'private/source.bin',
      },
    })
    sessions.push(session)
    const result = await eventually(
      async () =>
        JSON.parse(await readFile(output, 'utf8')) as {
          snapshot: string
          digest: string
          mode: number
          length: number
        },
    )
    expect(result).toEqual({
      snapshot: expect.stringContaining('/private/source.bin'),
      digest: createHash('sha256').update(bytes).digest('hex'),
      mode: 0o600,
      length: bytes.length,
    })
    expect((await stat(source)).mode & 0o777).toBe(0o640)
    expect(await session.alive()).toBe(true)
    await session.stop()
    await expect(access(result.snapshot)).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const linked = join(directory, 'linked.json')
    await symlink(source, linked)
    await expect(
      launchSession({
        ...common,
        sessionId: 'copy-symlink',
        executable: process.execPath,
        settings: {
          args: [probe, '${RUNTIME_DIRECTORY}/private/source.bin', output],
          copy_source: linked,
          copy_target: 'private/source.bin',
        },
      }),
    ).rejects.toThrow('backend file source must be a regular file')

    await expect(
      launchSession({
        ...common,
        sessionId: 'copy-directory',
        executable: process.execPath,
        settings: {
          args: [probe, '${RUNTIME_DIRECTORY}/private/source.bin', output],
          copy_source: nested,
          copy_target: 'private/source.bin',
        },
      }),
    ).rejects.toThrow('backend file source must be a regular file')
  })

  test('rolls back a partial Antigravity auth snapshot without touching preexisting workspace state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'llm-cli-agy-copy-'))
    directories.push(directory)
    const workspace = join(directory, 'workspace')
    const agents = join(workspace, '.agents', 'agents')
    const keep = join(agents, 'keep.txt')
    await mkdir(agents, { recursive: true })
    await writeFile(keep, 'preserve workspace state', { mode: 0o640 })

    const home = join(directory, 'home')
    const auth = join(home, '.gemini', 'antigravity-cli')
    await mkdir(join(auth, 'cache'), { recursive: true })
    const jetski = Buffer.from([1, 3, 3, 7])
    const settings = Buffer.from('{"theme":"test"}')
    await writeFile(join(auth, 'jetski_state.pbtxt'), jetski, { mode: 0o600 })
    await writeFile(join(auth, 'settings.json'), settings, { mode: 0o600 })

    const sessionId = 'partial-auth-copy'
    const agentDirectory = join(agents, `llm-cli-bridge-${sessionId}`)
    const agentFile = join(agentDirectory, 'agent.md')
    await expect(
      launchSession({
        sessionId,
        directory: workspace,
        executable: '/usr/bin/true',
        backend: 'antigravity',
        model: 'fixture-model',
        instructions: 'fixture instructions',
        mcp: { command: '/usr/bin/true', args: [], env: {} },
        settings: {},
        environment: {
          HOME: home,
          PATH: '/usr/bin:/bin',
          LLM_CLI_TMUX_SOCKET: ownedTmuxSocket('llm-cli-agy-copy'),
        },
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' })

    await expect(access(agentFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(agentDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readFile(keep, 'utf8')).toBe('preserve workspace state')
    expect((await stat(keep)).mode & 0o777).toBe(0o640)
    expect(await readFile(join(auth, 'jetski_state.pbtxt'))).toEqual(jetski)
    expect(await readFile(join(auth, 'settings.json'))).toEqual(settings)
    expect((await stat(agents)).isDirectory()).toBe(true)
  })
})
