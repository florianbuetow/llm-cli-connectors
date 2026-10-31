import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatService } from '../../src/application/complete-chat.js'
import type { ServerConfiguration } from '../../src/cli/configuration.js'
import {
  type ForwardRequest,
  startHttpServer,
} from '../../src/cli/http-server.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function serve(forward: ForwardRequest): Promise<{
  baseUrl: string
  events: { type: string; data: unknown }[]
}> {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-forward-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const config: ServerConfiguration = {
    host: '127.0.0.1',
    port: 0,
    stateDirectory: directory,
    socketPath: join(directory, 'router.sock'),
    requestTimeoutMs: 1_000,
    toolTimeoutMs: 1_000,
    idleTimeoutMs: 1_000,
    maxBodyBytes: 10_000,
    credentials: [{ key: 'test-key', scope: 'owner' }],
    upstreams: { lmstudio: { baseUrl: 'http://127.0.0.1:1/v1' } },
    models: [
      {
        id: 'cli/test',
        backend: 'fixture',
        executable: '/usr/bin/node',
        workspace: directory,
        model: 'test',
        settings: {},
        environment: {},
      },
      {
        id: 'api/test',
        backend: 'api',
        upstream: 'lmstudio',
        model: 'qwen3-0.6b-mlx',
      },
    ],
  }
  const events: { type: string; data: unknown }[] = []
  const service = new ChatService({
    newId: randomUUID,
    now: Date.now,
    requestTimeoutMs: 1_000,
    toolTimeoutMs: 1_000,
    idleTimeoutMs: 1_000,
    event: () => undefined,
    start: async () => {
      throw new BridgeError('not_found', 'model not configured', 'model')
    },
  })
  const server = await startHttpServer(
    config,
    service,
    (event) => events.push({ type: event.type, data: event.data }),
    forward,
  )
  cleanups.push(() => server.close())
  return { baseUrl: server.baseUrl, events }
}

function post(baseUrl: string, body: unknown, key = 'test-key') {
  return fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

describe('HTTP pass-through', () => {
  it('relays the upstream status, content type and streamed body for api models', async () => {
    const calls: unknown[] = []
    const { baseUrl, events } = await serve(async (model, body, signal) => {
      calls.push({ model, body, aborted: signal.aborted })
      return {
        status: 202,
        contentType: 'text/event-stream',
        body: new Blob(['data: one\n\n', 'data: [DONE]\n\n']).stream(),
      }
    })
    const request = {
      model: 'api/test',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }
    const response = await post(baseUrl, request)
    expect(response.status).toBe(202)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe('data: one\n\ndata: [DONE]\n\n')
    expect(calls).toEqual([
      {
        model: {
          id: 'api/test',
          backend: 'api',
          upstream: 'lmstudio',
          model: 'qwen3-0.6b-mlx',
        },
        body: request,
        aborted: false,
      },
    ])
    expect(events.map((event) => event.type)).toEqual(['http', 'forward'])
    expect(events[1]?.data).toEqual({
      model: 'api/test',
      upstream: 'lmstudio',
      status: 202,
    })
  })

  it('ends an empty-bodied upstream response', async () => {
    const { baseUrl } = await serve(async () => ({
      status: 204,
      contentType: 'application/json',
      body: null,
    }))
    const response = await post(baseUrl, { model: 'api/test', messages: [] })
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
  })

  it('maps forwarder failures to OpenAI error envelopes', async () => {
    const { baseUrl } = await serve(async () => {
      throw new BridgeError(
        'session_unavailable',
        'upstream is unreachable: x',
        null,
      )
    })
    const response = await post(baseUrl, { model: 'api/test', messages: [] })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: {
        message: 'upstream is unreachable: x',
        type: 'invalid_request_error',
        param: null,
        code: 'session_unavailable',
      },
    })
  })

  it('still authenticates, validates, and routes CLI models normally', async () => {
    let forwarded = 0
    const { baseUrl } = await serve(async () => {
      forwarded++
      return { status: 200, contentType: 'application/json', body: null }
    })
    expect((await post(baseUrl, { model: 'api/test' }, 'wrong')).status).toBe(
      401,
    )
    const cli = await post(baseUrl, {
      model: 'cli/test',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(cli.status).toBe(404)
    const unknown = await post(baseUrl, {
      model: 'api/other',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(unknown.status).toBe(404)
    const invalid = await post(baseUrl, ['api/test'])
    expect(invalid.status).toBe(400)
    const models = await fetch(`${baseUrl}/models`, {
      headers: { authorization: 'Bearer test-key' },
    })
    expect(
      ((await models.json()) as { data: { id: string; owned_by: string }[] })
        .data,
    ).toEqual([
      { id: 'cli/test', object: 'model', created: 0, owned_by: 'fixture' },
      { id: 'api/test', object: 'model', created: 0, owned_by: 'api' },
    ])
    expect(forwarded).toBe(0)
  })
})
