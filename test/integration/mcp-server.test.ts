import { mkdtemp, rm } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { runMcp } from '../../src/cli/mcp-server.js'

const tools = [
  {
    name: 'bridge_reply',
    description: 'Return the complete assistant answer',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_tool_0',
    description: 'Execute the client-provided lookup tool',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
]

interface Harness {
  readonly input: PassThrough
  readonly output: PassThrough
  readonly errors: PassThrough
  readonly messages: Record<string, unknown>[]
  readonly routerRequests: Record<string, unknown>[]
  readonly run: Promise<void>
  expectRunFailure(): void
  close(): Promise<void>
}

const harnesses: Harness[] = []

async function harness(
  respond?: (
    body: Record<string, unknown>,
    response: ServerResponse,
    request: IncomingMessage,
  ) => void,
  registeredTools: unknown = tools,
): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-sidecar-'))
  const socketPath = join(directory, 'router.sock')
  const routerRequests: Record<string, unknown>[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
        string,
        unknown
      >
      routerRequests.push(body)
      if (body['operation'] === 'register') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ tools: registeredTools }))
      } else if (respond !== undefined) {
        respond(body, response, request)
      } else {
        response.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: 'Answer delivered. Wait for the next user message.',
              },
            ],
          }),
        )
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const errors = new PassThrough()
  const messages: Record<string, unknown>[] = []
  let outputBuffer = ''
  output.on('data', (chunk: Buffer) => {
    outputBuffer += chunk.toString('utf8')
    const lines = outputBuffer.split('\n')
    outputBuffer = lines.pop() ?? ''
    for (const line of lines) {
      messages.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  const run = runMcp(
    { socketPath, sessionId: 'session-secret', token: 'token-secret' },
    { stdin: input, stdout: output, stderr: errors },
  )
  void run.catch(() => undefined)
  let expectedRunFailure = false
  const result = {
    input,
    output,
    errors,
    messages,
    routerRequests,
    run,
    expectRunFailure() {
      expectedRunFailure = true
    },
    async close() {
      input.end()
      if (expectedRunFailure) await run.catch(() => undefined)
      else await run
      await new Promise<void>((resolve, reject) => {
        server.close((cause) => {
          if (cause === undefined) resolve()
          else reject(cause)
        })
      })
      await rm(directory, { recursive: true })
    },
  }
  harnesses.push(result)
  await expect.poll(() => routerRequests.length).toBe(1)
  return result
}

function send(input: PassThrough, message: unknown): void {
  input.write(`${JSON.stringify(message)}\n`)
}

async function initialize(test: Harness, protocolVersion = '2025-11-25') {
  send(test.input, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  })
  await expect.poll(() => test.messages.find(({ id }) => id === 1)).toBeTruthy()
  send(test.input, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  })
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map(async (test) => test.close()))
})

describe('stdio MCP sidecar', () => {
  it.each([
    [
      'missing object schema',
      [
        {
          name: 'bridge_reply',
          description: 'reply',
          inputSchema: { type: 'string' },
        },
      ],
      'bridge_reply must require a text string argument',
    ],
    [
      'missing text property',
      [
        {
          name: 'bridge_reply',
          description: 'reply',
          inputSchema: { type: 'object', properties: {}, required: ['text'] },
        },
      ],
      'bridge_reply must require a text string argument',
    ],
    [
      'wrong text type',
      [
        {
          name: 'bridge_reply',
          description: 'reply',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'number' } },
            required: ['text'],
          },
        },
      ],
      'bridge_reply must require a text string argument',
    ],
    [
      'missing required text',
      [
        {
          name: 'bridge_reply',
          description: 'reply',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: [],
          },
        },
      ],
      'bridge_reply must require a text string argument',
    ],
    [
      'invalid alias prefix',
      [tools[0], { ...tools[1], name: 'xbridge_tool_0' }],
      'client tools must use router-assigned bridge_tool aliases',
    ],
    [
      'invalid alias suffix',
      [tools[0], { ...tools[1], name: 'bridge_tool_0x' }],
      'client tools must use router-assigned bridge_tool aliases',
    ],
  ] as const)(
    'rejects registered tool contract: %s',
    async (_label, registeredTools, message) => {
      const test = await harness(undefined, registeredTools)
      test.expectRunFailure()
      await expect(test.run).rejects.toThrow(message)
    },
  )

  it('strictly validates legacy initialization, JSON-RPC IDs, and tool arguments', async () => {
    const test = await harness()
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    send(test.input, { jsonrpc: '2.0', id: 9, method: 'tools/list' })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 9))
      .toMatchObject({
        error: { code: -32000, message: 'Server is not initialized' },
      })

    const invalidInitializations = [
      undefined,
      {},
      {
        protocolVersion: 1,
        capabilities: {},
        clientInfo: { name: 'x', version: '1' },
      },
      {
        protocolVersion: '2025-11-25',
        capabilities: [],
        clientInfo: { name: 'x', version: '1' },
      },
      { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: [] },
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 1, version: '1' },
      },
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'x', version: 1 },
      },
    ]
    for (const [index, params] of invalidInitializations.entries()) {
      const id = 20 + index
      send(test.input, { jsonrpc: '2.0', id, method: 'initialize', params })
      await expect
        .poll(() => test.messages.find((message) => message['id'] === id))
        .toMatchObject({
          error: { code: -32602 },
        })
    }

    test.input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 40,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      })}\r\n`,
    )
    await expect
      .poll(() => test.messages.find(({ id }) => id === 40))
      .toBeTruthy()
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })

    const invalidCalls = [
      undefined,
      {},
      { name: 1 },
      { name: 'bridge_tool_0', arguments: [] },
      { name: 'bridge_tool_0', arguments: 'bad' },
    ]
    for (const [index, params] of invalidCalls.entries()) {
      const id = 50 + index
      send(test.input, { jsonrpc: '2.0', id, method: 'tools/call', params })
      await expect
        .poll(() => test.messages.find((message) => message['id'] === id))
        .toMatchObject({
          error: { code: -32602 },
        })
    }

    send(test.input, { jsonrpc: '2.0', id: null, method: 'ping' })
    send(test.input, { jsonrpc: '2.0', id: true, method: 'ping' })
    send(test.input, { jsonrpc: '1.0', id: 60, method: 'ping' })
    await expect
      .poll(
        () =>
          test.messages.filter(
            ({ id, error }) =>
              id === null &&
              typeof error === 'object' &&
              error !== null &&
              (error as { code?: number }).code === -32600,
          ).length,
      )
      .toBe(3)
  })

  it('serves current stateless discovery and per-request tool calls', async () => {
    let test: Harness
    let readyAfterList = false
    test = await harness((body, response) => {
      if (body['operation'] === 'ready') {
        readyAfterList = test.messages.some(({ id }) => id === 'modern-list')
      }
      response.end('{}')
    })
    const metadata = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': {
        name: 'modern-test',
        version: '1.0.0',
      },
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    send(test.input, {
      jsonrpc: '2.0',
      id: 'discover-without-metadata',
      method: 'server/discover',
      params: {},
    })
    await expect
      .poll(() =>
        test.messages.find(({ id }) => id === 'discover-without-metadata'),
      )
      .toMatchObject({ error: { code: -32602 } })
    for (const [index, invalidMetadata] of [
      {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      },
      {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': [],
      },
      {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 1, version: '1' },
      },
      {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: 1 },
      },
    ].entries()) {
      const id = `invalid-modern-${String(index)}`
      send(test.input, {
        jsonrpc: '2.0',
        id,
        method: 'tools/list',
        params: { _meta: invalidMetadata },
      })
      await expect
        .poll(() => test.messages.find((message) => message['id'] === id))
        .toMatchObject({
          error: { code: -32602 },
        })
    }
    send(test.input, {
      jsonrpc: '2.0',
      id: 'modern-ping',
      method: 'ping',
      params: { _meta: metadata },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'modern-ping'))
      .toMatchObject({ error: { code: -32601 } })
    send(test.input, {
      jsonrpc: '2.0',
      id: 'discover',
      method: 'server/discover',
      params: { _meta: metadata },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'discover'))
      .toMatchObject({
        result: {
          resultType: 'complete',
          supportedVersions: ['2026-07-28'],
          capabilities: { tools: {} },
          _meta: {
            'io.modelcontextprotocol/serverInfo': {
              name: 'llm-cli-connectors',
              version: '0.1.0',
            },
          },
        },
      })
    expect(
      test.routerRequests.some(({ operation }) => operation === 'ready'),
    ).toBe(false)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'modern-list',
      method: 'tools/list',
      params: { _meta: metadata },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'modern-list'))
      .toMatchObject({
        result: {
          resultType: 'complete',
          tools,
          ttlMs: 0,
          cacheScope: 'private',
          _meta: {
            'io.modelcontextprotocol/serverInfo': {
              name: 'llm-cli-connectors',
              version: '0.1.0',
            },
          },
        },
      })
    await expect
      .poll(
        () =>
          test.routerRequests.filter(({ operation }) => operation === 'ready')
            .length,
      )
      .toBe(1)
    expect(readyAfterList).toBe(true)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'modern-list-again',
      method: 'tools/list',
      params: { _meta: metadata },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'modern-list-again'))
      .toBeTruthy()
    expect(
      test.routerRequests.filter(({ operation }) => operation === 'ready'),
    ).toHaveLength(1)
  })

  it('terminates when the router rejects catalog readiness after list delivery', async () => {
    const test = await harness((body, response) => {
      if (body['operation'] === 'ready') {
        response.statusCode = 500
        response.end('ready rejected')
        return
      }
      response.end('{}')
    })
    test.expectRunFailure()
    const runFailure = expect(test.run).rejects.toThrow(
      'MCP request handling failed',
    )
    await initialize(test)
    send(test.input, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 2))
      .toBeTruthy()
    await runFailure
    expect(
      test.routerRequests.filter(({ operation }) => operation === 'ready'),
    ).toHaveLength(1)
  })

  it('fails explicitly when stdout cannot carry a protocol response', async () => {
    const test = await harness()
    test.expectRunFailure()
    test.output.on('error', () => undefined)
    const failure = expect(test.run).rejects.toThrow('MCP output failed')
    test.output.destroy(new Error('stdout failed'))
    send(test.input, { jsonrpc: '2.0', id: 1, method: 'ping' })
    await failure
  })

  it('fails explicitly when the MCP input stream errors', async () => {
    const test = await harness()
    test.expectRunFailure()
    const failure = expect(test.run).rejects.toThrow('MCP input failed')
    test.input.destroy(new Error('stdin failed'))
    await failure
  })

  it('processes one final JSON-RPC frame without a trailing newline', async () => {
    const test = await harness()
    test.input.end(
      JSON.stringify({ jsonrpc: '2.0', id: 'final-ping', method: 'ping' }),
    )
    await test.run
    expect(test.messages).toContainEqual({
      jsonrpc: '2.0',
      id: 'final-ping',
      result: {},
    })
  })

  it('negotiates initialization, handles split UTF-8 frames, ping, and lists tools', async () => {
    const test = await harness()
    const encoded = Buffer.from(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test-🌍', version: '1.0.0' },
        },
      })}\n`,
    )
    const globe = encoded.indexOf(Buffer.from('🌍'))
    test.input.write(encoded.subarray(0, globe + 1))
    test.input.write(encoded.subarray(globe + 1))
    await expect
      .poll(() => test.messages.find(({ id }) => id === 1))
      .toMatchObject({
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
        },
      })

    send(test.input, { jsonrpc: '2.0', id: 2, method: 'ping' })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 2))
      .toEqual({
        jsonrpc: '2.0',
        id: 2,
        result: {},
      })
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    send(test.input, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 3))
      .toEqual({
        jsonrpc: '2.0',
        id: 3,
        result: { tools },
      })
    expect(JSON.stringify(test.messages)).not.toContain('session-secret')
    expect(JSON.stringify(test.messages)).not.toContain('token-secret')
  })

  it('delivers complete replies through the answer operation', async () => {
    const test = await harness()
    await initialize(test)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'answer-1',
      method: 'tools/call',
      params: { name: 'bridge_reply', arguments: { text: 'final answer' } },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'answer-1'))
      .toEqual({
        jsonrpc: '2.0',
        id: 'answer-1',
        result: {
          content: [
            {
              type: 'text',
              text: 'Answer delivered. Wait for the next user message.',
            },
          ],
        },
      })
    expect(test.routerRequests.at(-1)).toEqual({
      sessionId: 'session-secret',
      token: 'token-secret',
      operation: 'answer',
      text: 'final answer',
    })
  })

  it('keeps tool calls pending, supports concurrency, and cancels by request ID', async () => {
    const pending = new Map<
      string,
      { readonly response: ServerResponse; readonly request: IncomingMessage }
    >()
    const test = await harness((body, response, request) => {
      pending.set(String((body['arguments'] as { query: string }).query), {
        response,
        request,
      })
    })
    await initialize(test)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'first',
      method: 'tools/call',
      params: {
        name: 'bridge_tool_0',
        arguments: { query: 'first' },
      },
    })
    await expect.poll(() => pending.has('first')).toBe(true)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'first',
      method: 'tools/call',
      params: {
        name: 'bridge_tool_0',
        arguments: { query: 'duplicate-id' },
      },
    })
    await expect
      .poll(() =>
        test.messages.find(
          ({ id, error }) =>
            id === 'first' &&
            typeof error === 'object' &&
            error !== null &&
            (error as { code?: number }).code === -32600,
        ),
      )
      .toBeTruthy()
    send(test.input, {
      jsonrpc: '2.0',
      id: 'second',
      method: 'tools/call',
      params: {
        name: 'bridge_tool_0',
        arguments: { query: 'second' },
      },
    })
    await expect.poll(() => pending.size).toBe(2)
    pending.get('second')?.response.end(
      JSON.stringify({
        content: [{ type: 'text', text: 'second result' }],
        isError: false,
      }),
    )
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'second'))
      .toMatchObject({
        result: {
          content: [{ type: 'text', text: 'second result' }],
          isError: false,
        },
      })

    let cancelled = false
    pending.get('first')?.response.once('close', () => {
      cancelled = true
    })
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: { invalid: true } },
    })
    send(test.input, { jsonrpc: '2.0', id: 'cancel-guard', method: 'ping' })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'cancel-guard'))
      .toBeTruthy()
    expect(cancelled).toBe(false)
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'first', reason: 'test cancellation' },
    })
    await expect.poll(() => cancelled).toBe(true)
    test.input.end()
    await test.run
    expect(
      test.messages.filter(
        ({ id, result }) => id === 'first' && result !== undefined,
      ),
    ).toHaveLength(0)
  })

  it('returns JSON-RPC protocol errors without corrupting stdout', async () => {
    const test = await harness()
    test.input.write('{not-json}\n')
    send(test.input, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    send(test.input, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: 'unsupported-version',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 2))
      .toMatchObject({
        result: { protocolVersion: '2025-11-25' },
      })
    send(test.input, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    send(test.input, { jsonrpc: '2.0', id: 3, method: 'unknown' })
    send(test.input, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'bridge_reply', arguments: {} },
    })
    send(test.input, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        },
      },
    })
    send(test.input, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2099-01-01',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })
    send(test.input, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'missing', arguments: {} },
    })
    send(test.input, {
      jsonrpc: '2.0',
      id: 8,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    })
    await expect.poll(() => test.messages.length).toBeGreaterThanOrEqual(9)
    expect(test.messages).toEqual(
      expect.arrayContaining([
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: 'Server is not initialized' },
        },
        {
          jsonrpc: '2.0',
          id: 3,
          error: { code: -32601, message: 'Method not found' },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          error: {
            code: -32602,
            message: 'bridge_reply requires a text string',
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          error: {
            code: -32602,
            message: 'Invalid modern protocol metadata',
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supportedVersions: ['2026-07-28'] },
          },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          error: { code: -32602, message: 'Unknown tool: missing' },
        },
        {
          jsonrpc: '2.0',
          id: 8,
          error: { code: -32600, message: 'Server is already initialized' },
        },
      ]),
    )
  })

  it('turns router failures into protocol errors and stderr diagnostics', async () => {
    const test = await harness((_body, response) => {
      response.statusCode = 500
      response.end('router unavailable')
    })
    await initialize(test)
    send(test.input, {
      jsonrpc: '2.0',
      id: 'failed-answer',
      method: 'tools/call',
      params: {
        name: 'bridge_reply',
        arguments: { text: 'cannot deliver' },
      },
    })
    await expect
      .poll(() => test.messages.find(({ id }) => id === 'failed-answer'))
      .toEqual({
        jsonrpc: '2.0',
        id: 'failed-answer',
        error: {
          code: -32603,
          message:
            'Router operation failed: router rejected request with HTTP 500: router unavailable',
        },
      })
    const diagnostics = test.errors.read()?.toString('utf8') ?? ''
    expect(diagnostics).toContain('router rejected request with HTTP 500')
  })
})
