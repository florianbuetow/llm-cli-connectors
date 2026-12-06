import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { describe, expect, it } from 'vitest'
import { ChatService } from '../../src/application/complete-chat.js'
import { startHttpServer } from '../../src/cli/http-server.js'
import type { ServerConfiguration } from '../../src/cli/configuration.js'
import type { ForwardRequest } from '../../src/cli/http-server.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

const noForward: ForwardRequest = () => {
  throw new Error('must not forward')
}

function unixPost(
  socketPath: string,
  payload: unknown,
): {
  readonly abort: () => void
  readonly response: Promise<string>
} {
  const controller = new AbortController()
  const body = JSON.stringify(payload)
  const response = new Promise<string>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        signal: controller.signal,
      },
      (incoming) => {
        const chunks: Buffer[] = []
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
        incoming.on('end', () =>
          resolve(Buffer.concat(chunks).toString('utf8')),
        )
      },
    )
    request.on('error', reject)
    request.end(body)
  })
  return { abort: () => controller.abort(), response }
}

async function unixRaw(
  socketPath: string,
  method: string,
  path: string,
  body: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
              string,
              unknown
            >,
          })
        })
      },
    )
    request.on('error', reject)
    request.end(body)
  })
}

describe('HTTP contract', () => {
  it('maps unexpected request failures to a non-disclosing server error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bridge-http-internal-'))
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory: directory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 1_000,
      toolTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      maxBodyBytes: 1_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'model/test',
          backend: 'fixture',
          executable: '/usr/bin/node',
          workspace: directory,
          model: 'test',
          settings: {},
          environment: {},
        },
      ],
    }
    const service = new ChatService({
      newId: randomUUID,
      now: Date.now,
      requestTimeoutMs: 1_000,
      toolTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      event: () => undefined,
      start: async () => {
        throw new Error('must not start')
      },
    })
    const server = await startHttpServer(
      config,
      service,
      (event) => {
        if (event.type === 'http')
          throw new Error('sensitive implementation detail')
      },
      noForward,
    )
    try {
      const response = await fetch(`${server.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'model/test',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({
        error: {
          message: 'internal server error',
          type: 'server_error',
          param: null,
          code: 'internal_error',
        },
      })
    } finally {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('surfaces curated BridgeError timeout code and message from session failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bridge-http-timeout-'))
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory: directory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 1_000,
      toolTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      maxBodyBytes: 1_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'model/test',
          backend: 'fixture',
          executable: '/usr/bin/node',
          workspace: directory,
          model: 'test',
          settings: {},
          environment: {},
        },
      ],
    }
    const service = new ChatService({
      newId: randomUUID,
      now: Date.now,
      requestTimeoutMs: 1_000,
      toolTimeoutMs: 1_000,
      idleTimeoutMs: 1_000,
      event: () => undefined,
      start: async () => {
        throw new BridgeError(
          'timeout',
          'pasted prompt verification timed out',
          null,
        )
      },
    })
    const server = await startHttpServer(
      config,
      service,
      () => undefined,
      noForward,
    )
    try {
      const response = await fetch(`${server.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'model/test',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      expect(response.status).toBe(504)
      expect(await response.json()).toEqual({
        error: {
          message: 'pasted prompt verification timed out',
          type: 'invalid_request_error',
          param: null,
          code: 'timeout',
        },
      })
    } finally {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('validates endpoints/auth/payloads before dispatching and returns OpenAI envelopes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bridge-http-'))
    let starts = 0
    let sessionLaunch: { sessionId: string; token: string } | undefined
    const answerCallbacks: Promise<void>[] = []
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory: directory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 1000,
      toolTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      maxBodyBytes: 1000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'model/test',
          backend: 'fixture',
          executable: '/usr/bin/node',
          workspace: directory,
          model: 'test',
          settings: {},
          environment: {},
        },
      ],
    }
    const events: unknown[] = []
    const service: ChatService = new ChatService({
      newId: randomUUID,
      now: Date.now,
      requestTimeoutMs: 1000,
      toolTimeoutMs: 1000,
      idleTimeoutMs: 1000,
      event: (event) => events.push(event),
      start: async (started) => {
        starts++
        sessionLaunch = started
        service.register(started.sessionId, started.token)
        return {
          alive: async () => true,
          stop: async () => {
            events.push('stopped')
          },
          inject: async () => {
            answerCallbacks.push(
              service.answer(started.sessionId, started.token, 'answer'),
            )
          },
        }
      },
    })
    const server = await startHttpServer(
      config,
      service,
      (event) => events.push(event),
      noForward,
    )
    try {
      const unauthenticated = await fetch(`${server.baseUrl}/models`)
      expect(unauthenticated.status).toBe(401)
      expect(await unauthenticated.json()).toEqual({
        error: {
          message: 'bearer authentication required',
          type: 'invalid_request_error',
          param: null,
          code: 'unauthorized',
        },
      })
      const wrongCredential = await fetch(`${server.baseUrl}/models`, {
        headers: { authorization: 'Bearer wrong-key' },
      })
      expect(wrongCredential.status).toBe(401)
      expect(await wrongCredential.json()).toMatchObject({
        error: { message: 'invalid credential', code: 'unauthorized' },
      })
      const headers = {
        authorization: 'Bearer test-key',
        'content-type': 'application/json',
      }
      const models = await fetch(`${server.baseUrl}/models`, { headers })
      expect(await models.json()).toEqual({
        object: 'list',
        data: [
          {
            id: 'model/test',
            object: 'model',
            created: 0,
            owned_by: 'fixture',
          },
        ],
      })
      const model = await fetch(`${server.baseUrl}/models/model%2Ftest`, {
        headers,
      })
      expect(model.status).toBe(200)
      expect(await model.json()).toEqual({
        id: 'model/test',
        object: 'model',
        created: 0,
        owned_by: 'fixture',
      })
      const missingModel = await fetch(`${server.baseUrl}/models/missing`, {
        headers,
      })
      expect(missingModel.status).toBe(404)
      expect(await missingModel.json()).toMatchObject({
        error: {
          message: 'model not found',
          param: 'model',
          code: 'not_found',
        },
      })
      const wrongEndpoint = await fetch(`${server.baseUrl}/responses`, {
        headers,
      })
      expect(wrongEndpoint.status).toBe(404)
      expect(await wrongEndpoint.json()).toMatchObject({
        error: { message: 'endpoint not found', code: 'not_found' },
      })
      expect(
        (
          await fetch(`${server.baseUrl}/chat/completions`, {
            headers,
          })
        ).status,
      ).toBe(404)
      const post = (body: string) =>
        fetch(`${server.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body,
        })
      for (const [body, code, param] of [
        ['{', 'invalid_request', null],
        [
          JSON.stringify({ model: 'model/test', messages: [] }),
          'invalid_request',
          'messages',
        ],
        [
          JSON.stringify({
            model: 'model/test',
            messages: [{ role: 'user', content: 'x' }],
            stream: true,
          }),
          'unsupported_parameter',
          'stream',
        ],
        [
          JSON.stringify({
            model: 'model/test',
            messages: [{ role: 'user', content: 'x' }],
            temperature: 0.2,
          }),
          'unsupported_parameter',
          'temperature',
        ],
        [
          JSON.stringify({
            model: 'model/test',
            messages: [{ role: 'user', content: 'x' }],
            verbosity: 'low',
          }),
          'unsupported_parameter',
          'verbosity',
        ],
        ...[
          { type: 'string' },
          { type: 'array', items: { type: 'string' } },
          { properties: { value: { type: 'string' } } },
        ].map(
          (parameters) =>
            [
              JSON.stringify({
                model: 'model/test',
                messages: [{ role: 'user', content: 'x' }],
                tools: [
                  {
                    type: 'function',
                    function: { name: 'lookup', parameters },
                  },
                ],
              }),
              'invalid_request',
              'tools',
            ] as const,
        ),
      ] as const) {
        const response = await post(body)
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: { code, param } })
      }
      expect(starts).toBe(0)
      const missing = await post(
        JSON.stringify({
          model: 'missing',
          messages: [{ role: 'user', content: 'x' }],
        }),
      )
      expect(missing.status).toBe(404)
      expect(await missing.json()).toMatchObject({
        error: {
          message: 'model not found',
          param: 'model',
          code: 'not_found',
        },
      })
      const firstRequest = post(
        JSON.stringify({
          model: 'model/test',
          messages: [{ role: 'user', content: 'x' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'lookup',
                parameters: {
                  type: 'object',
                  properties: {
                    query: { type: 'string' },
                    tags: { type: 'array', items: { type: 'integer' } },
                  },
                },
              },
            },
          ],
        }),
      )
      await expect.poll(() => sessionLaunch).toBeTruthy()
      if (sessionLaunch === undefined)
        throw new Error('expected session launch')
      const ready = unixPost(config.socketPath, {
        sessionId: sessionLaunch.sessionId,
        token: sessionLaunch.token,
        operation: 'ready',
      })
      await expect(ready.response).resolves.toBe('{}')
      const first = await firstRequest
      expect(first.status).toBe(200)
      await Promise.all(answerCallbacks)
      expect(await first.json()).toMatchObject({
        object: 'chat.completion',
        model: 'model/test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'answer' },
            finish_reason: 'stop',
          },
        ],
      })
      expect(starts).toBe(1)
      for (const [method, path, payload, status, code, param] of [
        ['GET', '/mcp', {}, 404, 'not_found', null],
        ['POST', '/wrong', {}, 404, 'not_found', null],
        ['POST', '/mcp', '{', 400, 'invalid_request', null],
        [
          'POST',
          '/mcp',
          {
            sessionId: sessionLaunch.sessionId,
            token: sessionLaunch.token,
            operation: 'answer',
            text: 1,
          },
          400,
          'invalid_request',
          'text',
        ],
        [
          'POST',
          '/mcp',
          {
            sessionId: sessionLaunch.sessionId,
            token: sessionLaunch.token,
            operation: 'tool',
            arguments: {},
          },
          400,
          'invalid_request',
          'name',
        ],
        [
          'POST',
          '/mcp',
          {
            sessionId: sessionLaunch.sessionId,
            token: sessionLaunch.token,
            operation: 'tool',
            name: 'bridge_tool_0',
            arguments: [],
          },
          400,
          'invalid_request',
          'arguments',
        ],
        [
          'POST',
          '/mcp',
          {
            sessionId: sessionLaunch.sessionId,
            token: sessionLaunch.token,
            operation: 'unknown',
          },
          400,
          'invalid_request',
          'operation',
        ],
      ] as const) {
        const body =
          typeof payload === 'string' ? payload : JSON.stringify(payload)
        const response = await unixRaw(config.socketPath, method, path, body)
        expect(response.status).toBe(status)
        expect(response.body).toMatchObject({ error: { code, param } })
      }
      const oversized = await post(
        JSON.stringify({
          model: 'model/test',
          messages: [{ role: 'user', content: 'x'.repeat(2000) }],
        }),
      )
      expect(oversized.status).toBe(413)
      expect(await oversized.json()).toEqual({
        error: {
          message: 'request body exceeds configured limit',
          type: 'invalid_request_error',
          param: null,
          code: 'payload_too_large',
        },
      })
    } finally {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('cancels and retires a pending tool callback when its Unix request disconnects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'bridge-http-tool-'))
    let launch: { sessionId: string; token: string } | undefined
    const launches: { sessionId: string; token: string }[] = []
    const injections: { sessionId: string; messages: readonly unknown[] }[] = []
    const answerCallbacks: Promise<void>[] = []
    let starts = 0
    let stopped = false
    const config: ServerConfiguration = {
      host: '127.0.0.1',
      port: 0,
      stateDirectory: directory,
      socketPath: join(directory, 'router.sock'),
      requestTimeoutMs: 2_000,
      toolTimeoutMs: 2_000,
      idleTimeoutMs: 2_000,
      maxBodyBytes: 10_000,
      credentials: [{ key: 'test-key', scope: 'owner' }],
      models: [
        {
          id: 'model/test',
          backend: 'fixture',
          executable: '/usr/bin/node',
          workspace: directory,
          model: 'test',
          settings: {},
          environment: {},
        },
      ],
    }
    const events: { type: string }[] = []
    const service = new ChatService({
      newId: randomUUID,
      now: Date.now,
      requestTimeoutMs: 2_000,
      toolTimeoutMs: 2_000,
      idleTimeoutMs: 2_000,
      event: (event) => events.push(event),
      start: async (started) => {
        starts += 1
        const launchNumber = starts
        launch = started
        launches.push(started)
        service.register(started.sessionId, started.token)
        service.ready(started.sessionId, started.token)
        return {
          alive: async () => true,
          stop: async () => {
            if (launchNumber === 1) stopped = true
          },
          inject: async (messages) => {
            injections.push({
              sessionId: started.sessionId,
              messages: structuredClone(messages),
            })
            if (launchNumber === 2)
              answerCallbacks.push(
                service.answer(
                  started.sessionId,
                  started.token,
                  'replayed answer',
                ),
              )
          },
        }
      },
    })
    const server = await startHttpServer(
      config,
      service,
      () => undefined,
      noForward,
    )
    const headers = {
      authorization: 'Bearer test-key',
      'content-type': 'application/json',
    }
    const user = { role: 'user', content: 'use the lookup tool' }
    const tools = [
      {
        type: 'function',
        function: {
          name: 'lookup',
          parameters: { type: 'object', additionalProperties: false },
        },
      },
    ]
    try {
      const completionRequest = fetch(`${server.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'model/test', messages: [user], tools }),
      })
      await expect.poll(() => launch).toBeTruthy()
      await expect
        .poll(() => events.some(({ type }) => type === 'inject'))
        .toBe(true)
      if (launch === undefined) throw new Error('expected session launch')
      const callback = unixPost(config.socketPath, {
        sessionId: launch.sessionId,
        token: launch.token,
        operation: 'tool',
        name: 'bridge_tool_0',
        arguments: {},
      })
      const completion = await completionRequest
      expect(completion.status).toBe(200)
      const payload = (await completion.json()) as {
        choices: { message: Record<string, unknown> }[]
      }
      const toolMessage = payload.choices[0]!.message
      const calls = toolMessage['tool_calls'] as { id: string }[]
      const callbackFailure = expect(callback.response).rejects.toHaveProperty(
        'name',
        'AbortError',
      )
      callback.abort()
      await callbackFailure
      await expect.poll(() => stopped).toBe(true)

      const lateToolResult = {
        role: 'tool',
        tool_call_id: calls[0]!.id,
        content: 'late',
      }
      const replay = [user, toolMessage, lateToolResult]
      const lateResult = await fetch(`${server.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'model/test',
          messages: replay,
          tools,
        }),
      })
      expect(lateResult.status).toBe(200)
      expect(await lateResult.json()).toMatchObject({
        choices: [
          {
            message: { role: 'assistant', content: 'replayed answer' },
            finish_reason: 'stop',
          },
        ],
      })
      await Promise.all(answerCallbacks)
      expect(starts).toBe(2)
      expect(launches[1]?.sessionId).not.toBe(launches[0]?.sessionId)
      expect(injections).toEqual([
        { sessionId: launches[0]!.sessionId, messages: [user] },
        { sessionId: launches[1]!.sessionId, messages: replay },
      ])

      const retiredCallback = await unixRaw(
        config.socketPath,
        'POST',
        '/mcp',
        JSON.stringify({
          sessionId: launches[0]!.sessionId,
          token: launches[0]!.token,
          operation: 'answer',
          text: 'stale answer',
        }),
      )
      expect(retiredCallback.status).toBe(401)
      expect(retiredCallback.body).toMatchObject({
        error: {
          code: 'unauthorized',
          message: 'invalid session credentials',
        },
      })
    } finally {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
