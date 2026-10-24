import { Agent, request } from 'node:http'
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'

export type RouterJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly RouterJsonValue[]
  | { readonly [key: string]: RouterJsonValue }

export interface RouterToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, RouterJsonValue>>
}

export interface RouterToolResult {
  readonly content: readonly {
    readonly type: 'text'
    readonly text: string
  }[]
  readonly isError?: boolean
}

interface RouterRegistration {
  readonly tools: readonly RouterToolDefinition[]
}

export interface RouterChannelConfig {
  readonly socketPath: string
  readonly sessionId: string
  readonly token: string
}

export interface RouterChannel {
  register(signal?: AbortSignal): Promise<RouterRegistration>
  ready(signal?: AbortSignal): Promise<void>
  answer(text: string, signal?: AbortSignal): Promise<RouterToolResult>
  callTool(
    name: string,
    input: Readonly<Record<string, RouterJsonValue>>,
    signal?: AbortSignal,
  ): Promise<RouterToolResult>
}

export class RouterChannelError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RouterChannelError'
  }
}

interface RouterRequest {
  readonly sessionId: string
  readonly token: string
  readonly operation: 'register' | 'ready' | 'answer' | 'tool'
  readonly name?: string
  readonly arguments?: Readonly<Record<string, RouterJsonValue>>
  readonly text?: string
}

const MAX_RESPONSE_BYTES = 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseToolDefinition(value: unknown): RouterToolDefinition {
  if (!isRecord(value)) {
    throw new RouterChannelError('router returned an invalid tool definition')
  }
  const { name, description, inputSchema } = value
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    typeof description !== 'string' ||
    !isRecord(inputSchema)
  ) {
    throw new RouterChannelError('router returned an invalid tool definition')
  }
  return {
    name,
    description,
    inputSchema: inputSchema as Record<string, RouterJsonValue>,
  }
}

function parseRegistration(value: unknown): RouterRegistration {
  if (!isRecord(value) || !Array.isArray(value['tools'])) {
    throw new RouterChannelError('router returned an invalid registration')
  }
  const tools = value['tools'].map(parseToolDefinition)
  const names = new Set(tools.map(({ name }) => name))
  if (names.size !== tools.length || !names.has('bridge_reply')) {
    throw new RouterChannelError(
      'router registration must contain unique tools and bridge_reply',
    )
  }
  return { tools }
}

function parseToolResult(value: unknown): RouterToolResult {
  if (!isRecord(value) || !Array.isArray(value['content'])) {
    throw new RouterChannelError('router returned an invalid tool result')
  }
  const content = value['content'].map((item) => {
    if (
      !isRecord(item) ||
      item['type'] !== 'text' ||
      typeof item['text'] !== 'string'
    ) {
      throw new RouterChannelError('router returned an invalid tool result')
    }
    return { type: 'text' as const, text: item['text'] }
  })
  const isError = value['isError']
  if (isError !== undefined && typeof isError !== 'boolean') {
    throw new RouterChannelError('router returned an invalid tool result')
  }
  return isError === undefined ? { content } : { content, isError }
}

function validateConfig(config: RouterChannelConfig): void {
  if (
    typeof config.socketPath !== 'string' ||
    config.socketPath.length === 0 ||
    !isAbsolute(config.socketPath) ||
    typeof config.sessionId !== 'string' ||
    config.sessionId.length === 0 ||
    typeof config.token !== 'string' ||
    config.token.length === 0
  ) {
    throw new RouterChannelError(
      'socketPath, sessionId and token must be nonempty',
    )
  }
}

async function post(
  config: RouterChannelConfig,
  payload: RouterRequest,
  signal?: AbortSignal,
): Promise<unknown> {
  const body = JSON.stringify(payload)
  // HTTP framing is carried only over this explicit Unix-domain connection.
  const agent = new Agent({ keepAlive: false })
  agent.createConnection = () => createConnection({ path: config.socketPath })
  return await new Promise<unknown>((resolve, reject) => {
    const req = request(
      {
        agent,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body).toString(),
        },
        signal,
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy(
              new RouterChannelError('router response exceeds size limit'),
            )
            return
          }
          chunks.push(bytes)
        })
        response.on('error', (cause: Error) => {
          reject(new RouterChannelError('router response failed', { cause }))
        })
        response.on('end', () => {
          const status = response.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          if (status < 200 || status >= 300) {
            reject(
              new RouterChannelError(
                `router rejected request with HTTP ${status}${text.length === 0 ? '' : `: ${text}`}`,
              ),
            )
            return
          }
          if (text.length === 0) {
            resolve(undefined)
            return
          }
          try {
            resolve(JSON.parse(text) as unknown)
          } catch (cause) {
            reject(
              new RouterChannelError('router returned malformed JSON', {
                cause,
              }),
            )
          }
        })
      },
    )
    req.once('close', () => agent.destroy())
    req.on('error', (cause: Error) => {
      reject(new RouterChannelError('router request failed', { cause }))
    })
    req.end(body)
  })
}

export function createRouterChannel(
  config: RouterChannelConfig,
): RouterChannel {
  validateConfig(config)
  const identify = {
    sessionId: config.sessionId,
    token: config.token,
  }
  return {
    async register(signal) {
      return parseRegistration(
        await post(config, { ...identify, operation: 'register' }, signal),
      )
    },
    async ready(signal) {
      await post(config, { ...identify, operation: 'ready' }, signal)
    },
    async answer(text, signal) {
      return parseToolResult(
        await post(config, { ...identify, operation: 'answer', text }, signal),
      )
    },
    async callTool(name, input, signal) {
      return parseToolResult(
        await post(
          config,
          {
            ...identify,
            operation: 'tool',
            name,
            arguments: input,
          },
          signal,
        ),
      )
    },
  }
}
