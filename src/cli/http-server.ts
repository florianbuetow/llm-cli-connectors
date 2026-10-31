import { timingSafeEqual } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ChatService, type BridgeEvent } from '../application/complete-chat.js'
import { parseChatRequest } from '../application/parse-chat-request.js'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BridgeError, record, string } from '../domain/chat-completion.js'
import {
  type ApiModelConfiguration,
  type CliModelConfiguration,
  isCliModel,
  type ServerConfiguration,
  validateRequestSettings,
} from './configuration.js'
import { prepareSocketPath } from './socket-path.js'
import type { UpstreamResponse } from './upstream.js'

export type ForwardRequest = (
  model: ApiModelConfiguration,
  body: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) => Promise<UpstreamResponse>

function apiModel(
  config: ServerConfiguration,
  raw: unknown,
): ApiModelConfiguration | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined
  const requested = (raw as Record<string, unknown>)['model']
  return config.models.find(
    (candidate): candidate is ApiModelConfiguration =>
      candidate.backend === 'api' && candidate.id === requested,
  )
}

async function body(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    length += buffer.length
    if (length > limit)
      throw new BridgeError(
        'payload_too_large',
        'request body exceeds configured limit',
        null,
      )
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new BridgeError(
      'invalid_request',
      'body must contain valid JSON',
      null,
    )
  }
}

function send(
  response: ServerResponse,
  status: number,
  payload: unknown,
): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(payload))
}

function errorResponse(response: ServerResponse, error: unknown): void {
  const failure =
    error instanceof BridgeError
      ? error
      : new BridgeError('internal_error', 'internal server error', null)
  const statuses: Record<string, number> = {
    invalid_request: 400,
    unsupported_parameter: 400,
    unauthorized: 401,
    not_found: 404,
    conflict: 409,
    payload_too_large: 413,
    tool_error: 400,
    timeout: 504,
    session_unavailable: 503,
    cancelled: 499,
  }
  const knownStatus = statuses[failure.code]
  send(response, knownStatus === undefined ? 500 : knownStatus, {
    error: {
      message: failure.message,
      type:
        failure.code === 'internal_error'
          ? 'server_error'
          : 'invalid_request_error',
      param: failure.param,
      code: failure.code,
    },
  })
}

function authenticate(
  request: IncomingMessage,
  config: ServerConfiguration,
): string {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer '))
    throw new BridgeError(
      'unauthorized',
      'bearer authentication required',
      null,
    )
  const key = Buffer.from(header.slice(7))
  for (const credential of config.credentials) {
    const expected = Buffer.from(credential.key)
    if (expected.length === key.length && timingSafeEqual(expected, key))
      return credential.scope
  }
  throw new BridgeError('unauthorized', 'invalid credential', null)
}

function listen(
  server: Server,
  address: string | { host: string; port: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(address, () => {
      server.off('error', onError)
      resolve()
    })
  })
}

function close(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  )
}

export async function startHttpServer(
  config: ServerConfiguration,
  service: ChatService,
  event: (event: BridgeEvent) => void,
  forward: ForwardRequest,
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  let nextConnection = 0
  const connectionIds = new WeakMap<IncomingMessage['socket'], number>()
  const api = createServer((request, response) => {
    const controller = new AbortController()
    response.on('close', () => {
      if (!response.writableEnded) controller.abort()
    })
    void (async () => {
      const scope = authenticate(request, config)
      const path = request.url
      const modelObject = (model: ServerConfiguration['models'][number]) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: model.backend,
      })
      if (request.method === 'GET' && path === '/v1/models') {
        send(response, 200, {
          object: 'list',
          data: config.models.map(modelObject),
        })
        return
      }
      if (request.method === 'GET' && path?.startsWith('/v1/models/')) {
        const model = config.models.find(
          (candidate) =>
            candidate.id ===
            decodeURIComponent(path.slice('/v1/models/'.length)),
        )
        if (model === undefined)
          throw new BridgeError('not_found', 'model not found', 'model')
        send(response, 200, modelObject(model))
        return
      }
      if (request.method !== 'POST' || path !== '/v1/chat/completions')
        throw new BridgeError('not_found', 'endpoint not found', null)
      const raw = await body(request, config.maxBodyBytes)
      event({
        type: 'http',
        sessionId: '',
        data: {
          path,
          body: raw,
          connectionId: connectionIds.get(request.socket),
        },
      })
      const target = apiModel(config, raw)
      if (target !== undefined) {
        const upstream = await forward(
          target,
          raw as Record<string, unknown>,
          controller.signal,
        )
        event({
          type: 'forward',
          sessionId: '',
          data: {
            model: target.id,
            upstream: target.upstream,
            status: upstream.status,
          },
        })
        response.writeHead(upstream.status, {
          'content-type': upstream.contentType,
        })
        if (upstream.body === null) response.end()
        else await pipeline(Readable.fromWeb(upstream.body), response)
        return
      }
      const parsed = parseChatRequest(raw)
      const model = config.models.find(
        (candidate): candidate is CliModelConfiguration =>
          isCliModel(candidate) && candidate.id === parsed.model,
      )
      if (model === undefined)
        throw new BridgeError('not_found', 'model not found', 'model')
      try {
        validateRequestSettings(model.backend, parsed.generation)
      } catch (error: unknown) {
        if (!(error instanceof BridgeError)) throw error
        throw new BridgeError(
          error.code,
          error.message.replace('settings.', ''),
          error.param?.replace('settings.', '') ?? null,
        )
      }
      send(
        response,
        200,
        await service.complete(scope, parsed, controller.signal),
      )
    })().catch((error: unknown) => {
      event({
        type: 'error',
        sessionId: '',
        data: error instanceof Error ? error.message : String(error),
      })
      if (!response.destroyed) errorResponse(response, error)
    })
  })
  api.on('connection', (socket) => {
    connectionIds.set(socket, ++nextConnection)
  })
  const local = createServer((request, response) => {
    const controller = new AbortController()
    response.on('close', () => {
      if (!response.writableEnded) controller.abort()
    })
    void (async () => {
      if (request.method !== 'POST' || request.url !== '/mcp')
        throw new BridgeError('not_found', 'endpoint not found', null)
      const message = record(
        await body(request, config.maxBodyBytes),
        'callback',
      )
      const id = string(message['sessionId'], 'sessionId')
      const token = string(message['token'], 'token')
      switch (message['operation']) {
        case 'register':
          send(response, 200, service.register(id, token))
          return
        case 'ready':
          service.ready(id, token)
          send(response, 200, {})
          return
        case 'answer': {
          if (typeof message['text'] !== 'string')
            throw new BridgeError(
              'invalid_request',
              'text must be a string',
              'text',
            )
          await service.answer(id, token, message['text'])
          send(response, 200, {
            content: [
              {
                type: 'text',
                text: 'Answer delivered. Wait for the next user message.',
              },
            ],
          })
          return
        }
        case 'tool': {
          const text = await service.tool(
            id,
            token,
            string(message['name'], 'name'),
            record(message['arguments'], 'arguments'),
            controller.signal,
          )
          send(response, 200, { content: [{ type: 'text', text }] })
          return
        }
        default:
          throw new BridgeError(
            'invalid_request',
            'unknown callback operation',
            'operation',
          )
      }
    })().catch((error: unknown) => {
      if (!response.destroyed) errorResponse(response, error)
    })
  })
  await mkdir(dirname(config.socketPath), { recursive: true, mode: 0o700 })
  await prepareSocketPath(config.socketPath)
  await listen(local, config.socketPath)
  try {
    await chmod(config.socketPath, 0o600)
    await listen(api, { host: config.host, port: config.port })
  } catch (error) {
    await close(local)
    await rm(config.socketPath, { force: true })
    throw error
  }
  const address = api.address()
  if (address === null || typeof address === 'string')
    throw new BridgeError('internal_error', 'HTTP address unavailable', null)
  const host = config.host === '::1' ? '[::1]' : config.host
  return {
    baseUrl: `http://${host}:${address.port}/v1`,
    close: async () => {
      await service.close()
      await Promise.all([close(api), close(local)])
      await rm(config.socketPath, { force: true })
    },
  }
}
