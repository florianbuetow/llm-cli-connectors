import { mkdtemp, rm } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createRouterChannel,
  RouterChannelError,
} from '../../src/cli/router-channel.js'

interface TestRouter {
  readonly socketPath: string
  readonly requests: Record<string, unknown>[]
  readonly wire: {
    readonly method: string | undefined
    readonly url: string | undefined
    readonly contentType: string | undefined
  }[]
  close(): Promise<void>
}

const routers: TestRouter[] = []

async function listen(
  respond: (
    body: Record<string, unknown>,
    response: ServerResponse,
    request: IncomingMessage,
  ) => void,
): Promise<TestRouter> {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-channel-'))
  const socketPath = join(directory, 'router.sock')
  const requests: Record<string, unknown>[] = []
  const wire: TestRouter['wire'][number][] = []
  const server = createServer((request, response) => {
    wire.push({
      method: request.method,
      url: request.url,
      contentType: request.headers['content-type'],
    })
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
        string,
        unknown
      >
      requests.push(body)
      respond(body, response, request)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  const router = {
    socketPath,
    requests,
    wire,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((cause) => {
          if (cause === undefined) resolve()
          else reject(cause)
        })
      })
      await rm(directory, { recursive: true })
    },
  }
  routers.push(router)
  return router
}

afterEach(async () => {
  await Promise.all(routers.splice(0).map(async (router) => router.close()))
})

const tools = [
  {
    name: 'bridge_reply',
    description: 'Return the final answer',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'bridge_tool_0',
    description: 'Call a client tool',
    inputSchema: { type: 'object', properties: {} },
  },
]

describe('router channel', () => {
  it('registers, submits an answer, and waits for a client tool result', async () => {
    let releaseTool: (() => void) | undefined
    const router = await listen((body, response) => {
      response.setHeader('content-type', 'application/json')
      if (body['operation'] === 'register') {
        response.end(JSON.stringify({ tools }))
      } else if (body['operation'] === 'ready') {
        response.end('{}')
      } else if (body['operation'] === 'answer') {
        response.end(
          JSON.stringify({
            content: [{ type: 'text', text: 'answer accepted' }],
          }),
        )
      } else {
        releaseTool = () => {
          response.end(
            JSON.stringify({
              content: [{ type: 'text', text: 'client result' }],
            }),
          )
        }
      }
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })

    await expect(channel.register()).resolves.toEqual({ tools })
    await expect(channel.ready()).resolves.toBeUndefined()
    await expect(channel.answer('complete')).resolves.toEqual({
      content: [{ type: 'text', text: 'answer accepted' }],
    })
    const pending = channel.callTool('bridge_tool_0', { value: 42 })
    await expect.poll(() => releaseTool).toBeTypeOf('function')
    let settled = false
    void pending.finally(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    releaseTool?.()
    await expect(pending).resolves.toEqual({
      content: [{ type: 'text', text: 'client result' }],
    })
    expect(router.requests).toEqual([
      {
        sessionId: 'session-1',
        token: 'secret',
        operation: 'register',
      },
      {
        sessionId: 'session-1',
        token: 'secret',
        operation: 'ready',
      },
      {
        sessionId: 'session-1',
        token: 'secret',
        operation: 'answer',
        text: 'complete',
      },
      {
        sessionId: 'session-1',
        token: 'secret',
        operation: 'tool',
        name: 'bridge_tool_0',
        arguments: { value: 42 },
      },
    ])
    expect(router.wire).toEqual(
      router.requests.map(() => ({
        method: 'POST',
        url: '/mcp',
        contentType: 'application/json',
      })),
    )
  })

  it('rejects invalid configuration and router responses with typed errors', async () => {
    for (const config of [
      { socketPath: '', sessionId: 'session-1', token: 'secret' },
      { socketPath: 'relative.sock', sessionId: 'session-1', token: 'secret' },
      { socketPath: '/tmp/router.sock', sessionId: '', token: 'secret' },
      { socketPath: '/tmp/router.sock', sessionId: 'session-1', token: '' },
    ]) {
      expect(() => createRouterChannel(config)).toThrow(RouterChannelError)
    }

    const router = await listen((_body, response) => {
      response.end(JSON.stringify({ tools: [] }))
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })
    await expect(channel.register()).rejects.toThrow(
      'router registration must contain unique tools and bridge_reply',
    )
  })

  it('rejects every malformed registration boundary', async () => {
    const registrations = [
      null,
      {},
      { tools: 'bad' },
      { tools: [null] },
      { tools: [{ name: '', description: 'x', inputSchema: {} }] },
      { tools: [{ name: 'bridge_reply', description: 1, inputSchema: {} }] },
      {
        tools: [
          { name: 'bridge_reply', description: 'x', inputSchema: {} },
          { name: 'bridge_reply', description: 'duplicate', inputSchema: {} },
        ],
      },
      {
        tools: [
          {
            name: 'bridge_tool_0',
            description: 'missing reply',
            inputSchema: {},
          },
        ],
      },
    ]
    let index = 0
    const router = await listen((_body, response) => {
      response.end(JSON.stringify(registrations[index]))
      index += 1
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })
    for (let attempt = 0; attempt < registrations.length; attempt += 1) {
      await expect(channel.register()).rejects.toBeInstanceOf(
        RouterChannelError,
      )
    }
  })

  it('rejects malformed tool result content and error flags', async () => {
    const results = [
      null,
      {},
      { content: 'bad' },
      { content: [null] },
      { content: [{ type: 'image', text: 'x' }] },
      { content: [{ type: 'text', text: 1 }] },
      { content: [{ type: 'text', text: 'x' }], isError: 'yes' },
    ]
    let index = 0
    const router = await listen((_body, response) => {
      response.end(JSON.stringify(results[index]))
      index += 1
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })
    for (let attempt = 0; attempt < results.length; attempt += 1) {
      await expect(channel.callTool('bridge_tool_0', {})).rejects.toThrow(
        'router returned an invalid tool result',
      )
    }
  })

  it('rejects router responses over the one-megabyte boundary', async () => {
    const router = await listen((_body, response) => {
      response.end('x'.repeat(1024 * 1024 + 1))
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })
    await expect(channel.ready()).rejects.toMatchObject({
      name: 'RouterChannelError',
      message: expect.stringMatching(/^router (request|response) failed$/u),
    })
  })

  it('cancels a pending Unix-socket request through AbortSignal', async () => {
    const router = await listen((_body, _response) => undefined)
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })
    const controller = new AbortController()
    const pending = channel.callTool('bridge_tool_0', {}, controller.signal)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(RouterChannelError)
  })

  it('reports HTTP, JSON, and tool-result protocol failures', async () => {
    let call = 0
    const router = await listen((_body, response) => {
      call += 1
      if (call === 1) {
        response.statusCode = 403
        response.end('denied')
      } else if (call === 2) {
        response.end('{malformed')
      } else if (call === 3) {
        response.end(JSON.stringify({ tools }))
      } else {
        response.end(JSON.stringify({ content: [{ type: 'image' }] }))
      }
    })
    const channel = createRouterChannel({
      socketPath: router.socketPath,
      sessionId: 'session-1',
      token: 'secret',
    })

    await expect(channel.register()).rejects.toThrow(
      'router rejected request with HTTP 403: denied',
    )
    await expect(channel.register()).rejects.toThrow(
      'router returned malformed JSON',
    )
    await expect(channel.register()).resolves.toEqual({ tools })
    await expect(channel.callTool('bridge_tool_0', {})).rejects.toThrow(
      'router returned an invalid tool result',
    )
  })
})
