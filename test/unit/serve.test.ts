import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatService } from '../../src/application/complete-chat.js'

const mocks = vi.hoisted(() => ({
  launchSession: vi.fn(),
  startHttpServer: vi.fn(),
  writeFile: vi.fn(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  mocks.writeFile.mockImplementation(actual.writeFile)
  return { ...actual, writeFile: mocks.writeFile }
})

vi.mock('../../src/cli/tmux.js', () => ({
  launchSession: mocks.launchSession,
}))

vi.mock('../../src/cli/http-server.js', () => ({
  startHttpServer: mocks.startHttpServer,
}))

import { parseChatRequest } from '../../src/application/parse-chat-request.js'
import type { ServerConfiguration } from '../../src/cli/configuration.js'
import { startBridge } from '../../src/cli/serve.js'

const directories: string[] = []

afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(
    directories
      .splice(0)
      .map(async (directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
  )
})

describe('startBridge composition', () => {
  it('removes session state when MCP configuration creation fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'serve-mcp-failure-'))
    directories.push(directory)
    const stateDirectory = join(directory, 'state')
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 5_000,
      toolTimeoutMs: 5_000,
      idleTimeoutMs: 60_000,
      maxBodyBytes: 100_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'claude/test',
          backend: 'claude',
          executable: '/opt/test/claude',
          workspace: directory,
          model: 'sonnet-test',
          settings: {},
          environment: { HOME: '/home/test' },
        },
      ],
    }
    mocks.writeFile.mockRejectedValueOnce(new Error('MCP config write failed'))
    mocks.startHttpServer.mockImplementation(
      async (_config: ServerConfiguration, service: ChatService) => {
        await expect(
          service.complete(
            'owner',
            parseChatRequest({
              model: 'claude/test',
              messages: [{ role: 'user', content: 'hello' }],
            }),
            new AbortController().signal,
          ),
        ).rejects.toThrow('MCP config write failed')
        return {
          baseUrl: 'http://127.0.0.1:1/v1',
          close: async () => undefined,
        }
      },
    )

    await startBridge(config, {
      entrypoint: '/opt/bridge/dist/index.js',
      nodeExecutable: '/opt/test/node',
      environment: { HOME: '/home/test', PATH: '/usr/bin:/bin' },
      event: () => undefined,
    })
    expect(await readdir(stateDirectory)).toEqual([])
    expect(mocks.launchSession).not.toHaveBeenCalled()
  })

  it('validates programmatic model settings before allocating server state', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'serve-validation-'))
    directories.push(directory)
    const stateDirectory = join(directory, 'state')
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 5_000,
      toolTimeoutMs: 5_000,
      idleTimeoutMs: 60_000,
      maxBodyBytes: 100_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'claude/invalid',
          backend: 'claude',
          executable: '/opt/test/claude',
          workspace: directory,
          model: 'sonnet-test',
          settings: { verbosity: 'high' },
          environment: { HOME: '/home/test' },
        },
      ],
    }
    await expect(
      startBridge(config, {
        entrypoint: '/opt/bridge/dist/index.js',
        nodeExecutable: '/opt/test/node',
        environment: { HOME: '/home/test', PATH: '/usr/bin:/bin' },
        event: () => undefined,
      }),
    ).rejects.toThrow('unsupported parameter: settings.verbosity')
    await expect(stat(stateDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(mocks.launchSession).not.toHaveBeenCalled()
    expect(mocks.startHttpServer).not.toHaveBeenCalled()
  })

  it('passes the complete MCP-only catalog and waits for native turn completion', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'serve-composition-'))
    directories.push(directory)
    const workspace = join(directory, 'workspace')
    const turnEnded = Promise.withResolvers<void>()
    const inject = vi.fn(async () => undefined)
    const stop = vi.fn(async () => undefined)
    const waitForTurnEnd = vi.fn(() => turnEnded.promise)
    mocks.launchSession.mockResolvedValue({
      identity: { tmuxSession: 'owned-session', pid: 4321 },
      inject,
      stop,
      alive: async () => true,
      waitForTurnEnd,
    })
    let service: ChatService | undefined
    const closeServer = vi.fn(async () => service?.close())
    mocks.startHttpServer.mockImplementation(
      async (_config: ServerConfiguration, chatService: ChatService) => {
        service = chatService
        return { baseUrl: 'http://127.0.0.1:1/v1', close: closeServer }
      },
    )
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory: join(directory, 'state'),
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 5_000,
      toolTimeoutMs: 5_000,
      idleTimeoutMs: 60_000,
      maxBodyBytes: 100_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'claude/test',
          backend: 'claude',
          executable: '/opt/test/claude',
          workspace,
          model: 'sonnet-test',
          settings: { reasoning_effort: 'low' },
          environment: { HOME: '/home/test', BRIDGE_TRACE_MCP: '1' },
        },
      ],
    }
    const entrypoint = '/opt/bridge/dist/index.js'
    const events: { type: string; sessionId: string; data: unknown }[] = []
    const bridge = await startBridge(config, {
      entrypoint,
      nodeExecutable: '/opt/test/node',
      environment: { HOME: '/home/test', PATH: '/usr/bin:/bin' },
      event: (event) => events.push(event),
    })
    if (service === undefined)
      throw new Error('HTTP server did not receive service')

    const user = { role: 'user' as const, content: 'Use lookup, then answer.' }
    const parameters = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    }
    const completion = service.complete(
      'owner',
      parseChatRequest({
        model: 'claude/test',
        messages: [user],
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup',
              description: 'Look up a client value',
              parameters,
            },
          },
        ],
        reasoning_effort: 'high',
      }),
      new AbortController().signal,
    )

    await vi.waitFor(() => expect(mocks.launchSession).toHaveBeenCalledOnce())
    const launch = mocks.launchSession.mock.calls[0]?.[0] as {
      sessionId: string
      directory: string
      instructions: string
      mcp: { command: string; args: string[]; env: Record<string, string> }
      settings: Record<string, unknown>
    }
    const mcpPath = launch.mcp.args.at(-1)
    if (mcpPath === undefined) throw new Error('missing MCP config path')
    const identity = JSON.parse(await readFile(mcpPath, 'utf8')) as {
      socketPath: string
      sessionId: string
      token: string
    }
    expect((await stat(mcpPath)).mode & 0o777).toBe(0o600)
    expect(identity).toEqual({
      socketPath: config.socketPath,
      sessionId: launch.sessionId,
      token: expect.any(String),
    })
    expect(launch).toMatchObject({
      directory: workspace,
      mcp: {
        command: '/opt/test/node',
        args: [entrypoint, 'mcp', '--config', mcpPath],
        env: {
          BRIDGE_SESSION_ID: launch.sessionId,
          BRIDGE_TRACE_MCP: '1',
        },
      },
      settings: { reasoning_effort: 'high' },
    })
    expect(launch.instructions).toContain('Use only bridge MCP tools')
    expect(launch.instructions).toContain(
      'bridge_reply: Return the complete final answer.',
    )
    expect(launch.instructions).toContain(
      `bridge_tool_0: lookup: Look up a client value. Parameters: ${JSON.stringify(parameters)}`,
    )
    expect(launch.instructions).not.toContain(identity.sessionId)
    expect(launch.instructions).not.toContain(identity.token)

    expect(service.register(identity.sessionId, identity.token)).toEqual({
      tools: [
        expect.objectContaining({ name: 'bridge_reply' }),
        {
          name: 'bridge_tool_0',
          description:
            'lookup: Look up a client value. Executed by the API client.',
          inputSchema: parameters,
        },
      ],
    })
    service.ready(identity.sessionId, identity.token)
    await vi.waitFor(() => expect(inject).toHaveBeenCalledWith([user]))

    let completionSettled = false
    void completion.finally(() => {
      completionSettled = true
    })
    await service.answer(identity.sessionId, identity.token, 'complete answer')
    expect(waitForTurnEnd).toHaveBeenCalledOnce()
    expect(completionSettled).toBe(false)
    turnEnded.resolve()
    await expect(completion).resolves.toMatchObject({
      choices: [
        {
          message: { role: 'assistant', content: 'complete answer' },
          finish_reason: 'stop',
        },
      ],
    })
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'process',
          sessionId: launch.sessionId,
        }),
        expect.objectContaining({
          type: 'registered',
          sessionId: launch.sessionId,
        }),
        expect.objectContaining({
          type: 'ready',
          sessionId: launch.sessionId,
        }),
      ]),
    )

    await bridge.close()
    expect(closeServer).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    await expect(stat(dirname(mcpPath))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
