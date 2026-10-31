import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { forwardChatCompletion } from '../../src/cli/upstream.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

const servers: Server[] = []

interface Seen {
  readonly path: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: unknown
}

async function upstream(
  respond: (seen: Seen, response: import('node:http').ServerResponse) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      respond(
        {
          path: request.url ?? '',
          headers: request.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        },
        response,
      )
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('upstream address unavailable')
  return `http://127.0.0.1:${String(address.port)}/v1`
}

async function text(
  stream: ReadableStream<Uint8Array> | null,
): Promise<string> {
  if (stream === null) return ''
  return await new Response(stream).text()
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
})

describe('upstream forwarding', () => {
  it('posts the body with the upstream model id and bearer key, relaying the reply', async () => {
    let seen: Seen | undefined
    const baseUrl = await upstream((request, response) => {
      seen = request
      response.writeHead(201, { 'content-type': 'application/json' })
      response.end('{"id":"chatcmpl-1","choices":[]}')
    })
    const result = await forwardChatCompletion(
      { baseUrl, apiKey: 'secret', model: 'vendor/model' },
      { model: 'alias', messages: [{ role: 'user', content: 'hi' }], n: 1 },
      5_000,
      new AbortController().signal,
    )
    expect(seen?.path).toBe('/v1/chat/completions')
    expect(seen?.headers['authorization']).toBe('Bearer secret')
    expect(seen?.headers['content-type']).toBe('application/json')
    expect(seen?.body).toEqual({
      model: 'vendor/model',
      messages: [{ role: 'user', content: 'hi' }],
      n: 1,
    })
    expect(result.status).toBe(201)
    expect(result.contentType).toBe('application/json')
    expect(await text(result.body)).toBe('{"id":"chatcmpl-1","choices":[]}')
  })

  it('sends no authorization header without a key and defaults the content type', async () => {
    let seen: Seen | undefined
    const baseUrl = await upstream((request, response) => {
      seen = request
      response.removeHeader('content-type')
      response.writeHead(200)
      response.end('plain')
    })
    const result = await forwardChatCompletion(
      { baseUrl, model: 'm' },
      { model: 'alias', messages: [] },
      5_000,
      new AbortController().signal,
    )
    expect(seen?.headers['authorization']).toBeUndefined()
    expect(result.contentType).toBe('application/json; charset=utf-8')
    expect(await text(result.body)).toBe('plain')
  })

  it('relays upstream error statuses unchanged', async () => {
    const baseUrl = await upstream((_request, response) => {
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end('{"error":{"message":"slow down"}}')
    })
    const result = await forwardChatCompletion(
      { baseUrl, model: 'm' },
      { model: 'alias', messages: [] },
      5_000,
      new AbortController().signal,
    )
    expect(result.status).toBe(429)
    expect(await text(result.body)).toBe('{"error":{"message":"slow down"}}')
  })

  it('maps an unreachable upstream to session_unavailable', async () => {
    const baseUrl = await upstream(() => undefined)
    const server = servers[0]
    if (server === undefined) throw new Error('missing server')
    await new Promise<void>((resolve) => server.close(() => resolve()))
    const failure = await forwardChatCompletion(
      { baseUrl, model: 'm' },
      { model: 'alias', messages: [] },
      5_000,
      new AbortController().signal,
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(BridgeError)
    expect((failure as BridgeError).code).toBe('session_unavailable')
    expect((failure as BridgeError).message).toMatch(
      /^upstream is unreachable: /u,
    )
  })

  it('maps an upstream that never answers to timeout', async () => {
    const baseUrl = await upstream(() => undefined)
    const failure = await forwardChatCompletion(
      { baseUrl, model: 'm' },
      { model: 'alias', messages: [] },
      50,
      new AbortController().signal,
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(BridgeError)
    expect((failure as BridgeError).code).toBe('timeout')
    expect((failure as BridgeError).message).toBe('upstream request timed out')
  })

  it('maps a disconnected client to cancelled', async () => {
    const baseUrl = await upstream(() => undefined)
    const controller = new AbortController()
    const pending = forwardChatCompletion(
      { baseUrl, model: 'm' },
      { model: 'alias', messages: [] },
      5_000,
      controller.signal,
    ).catch((error: unknown) => error)
    controller.abort()
    const failure = await pending
    expect(failure).toBeInstanceOf(BridgeError)
    expect((failure as BridgeError).code).toBe('cancelled')
    expect((failure as BridgeError).message).toBe('request disconnected')
  })
})
