import { StringDecoder } from 'node:string_decoder'

import {
  createRouterChannel,
  type RouterChannelConfig,
  type RouterJsonValue,
  type RouterToolDefinition,
  type RouterToolResult,
} from './router-channel.js'

export interface McpConfig extends RouterChannelConfig {}

export interface McpIo {
  readonly stdin: NodeJS.ReadableStream
  readonly stdout: NodeJS.WritableStream
  readonly stderr: NodeJS.WritableStream
}

class McpServerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'McpServerError'
  }
}

type JsonRpcId = number | string

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id: JsonRpcId
  readonly method: string
  readonly params?: unknown
}

interface JsonRpcNotification {
  readonly jsonrpc: '2.0'
  readonly method: string
  readonly params?: unknown
}

interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const

const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
const MODERN_PROTOCOL_VERSION = '2026-07-28'
const SERVER_INFO = {
  name: 'llm-cli-connectors',
  version: '0.1.0',
} as const
const SERVER_INFO_META = {
  'io.modelcontextprotocol/serverInfo': SERVER_INFO,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number'
}

function requestKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`
}

function chooseProtocolVersion(requested: string): string {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION
}

function parseMessage(value: unknown): JsonRpcRequest | JsonRpcNotification {
  if (
    !isRecord(value) ||
    value['jsonrpc'] !== '2.0' ||
    typeof value['method'] !== 'string'
  ) {
    throw new McpServerError('invalid JSON-RPC request')
  }
  if (value['id'] === undefined) {
    return {
      jsonrpc: '2.0',
      method: value['method'],
      ...(value['params'] === undefined ? {} : { params: value['params'] }),
    }
  }
  if (!isJsonRpcId(value['id'])) {
    throw new McpServerError('invalid JSON-RPC request ID')
  }
  return {
    jsonrpc: '2.0',
    id: value['id'],
    method: value['method'],
    ...(value['params'] === undefined ? {} : { params: value['params'] }),
  }
}

function validateReplyTool(tools: readonly RouterToolDefinition[]): void {
  const reply = tools.find(({ name }) => name === 'bridge_reply')
  const schema = reply?.inputSchema
  const properties = schema?.['properties']
  const required = schema?.['required']
  if (
    schema?.['type'] !== 'object' ||
    !isRecord(properties) ||
    !isRecord(properties['text']) ||
    properties['text']['type'] !== 'string' ||
    !Array.isArray(required) ||
    !required.includes('text')
  ) {
    throw new McpServerError('bridge_reply must require a text string argument')
  }
  if (
    tools.some(
      ({ name }) =>
        name !== 'bridge_reply' && !/^bridge_tool_[0-9]+$/u.test(name),
    )
  ) {
    throw new McpServerError(
      'client tools must use router-assigned bridge_tool aliases',
    )
  }
}

function parseToolCall(params: unknown): {
  readonly name: string
  readonly arguments: Readonly<Record<string, RouterJsonValue>>
} {
  if (!isRecord(params) || typeof params['name'] !== 'string') {
    throw new McpServerError('tools/call requires a tool name')
  }
  const input = params['arguments']
  if (input !== undefined && !isRecord(input)) {
    throw new McpServerError('tool arguments must be an object')
  }
  return {
    name: params['name'],
    arguments: (input ?? {}) as Record<string, RouterJsonValue>,
  }
}

function parseReplyText(
  input: Readonly<Record<string, RouterJsonValue>>,
): string {
  const text = input['text']
  if (typeof text !== 'string') {
    throw new McpServerError('bridge_reply requires a text string')
  }
  return text
}

function writeChunk(
  output: NodeJS.WritableStream,
  chunk: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    output.write(chunk, (cause?: Error | null) => {
      if (cause !== undefined && cause !== null) {
        reject(new McpServerError('MCP output failed', { cause }))
        return
      }
      resolve()
    })
  })
}

class JsonRpcWriter {
  private pending = Promise.resolve()

  constructor(private readonly output: NodeJS.WritableStream) {}

  write(value: unknown): Promise<void> {
    const line = `${JSON.stringify(value)}\n`
    const current = this.pending.then(async () => {
      await writeChunk(this.output, line)
    })
    this.pending = current.catch(() => undefined)
    return current
  }

  result(id: JsonRpcId, result: unknown): Promise<void> {
    return this.write({ jsonrpc: '2.0', id, result })
  }

  modernResult(id: JsonRpcId, result: object): Promise<void> {
    return this.result(id, {
      resultType: 'complete',
      ...result,
      _meta: SERVER_INFO_META,
    })
  }

  error(id: JsonRpcId | null, error: JsonRpcError): Promise<void> {
    return this.write({ jsonrpc: '2.0', id, error })
  }
}

function errorDetails(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function modernVersion(params: unknown): string | undefined {
  if (!isRecord(params) || !isRecord(params['_meta'])) {
    return undefined
  }
  const version = params['_meta']['io.modelcontextprotocol/protocolVersion']
  return typeof version === 'string' ? version : undefined
}

function hasValidModernEnvelope(params: unknown): boolean {
  if (!isRecord(params) || !isRecord(params['_meta'])) {
    return false
  }
  const metadata = params['_meta']
  const clientInfo = metadata['io.modelcontextprotocol/clientInfo']
  return (
    isRecord(metadata['io.modelcontextprotocol/clientCapabilities']) &&
    (clientInfo === undefined ||
      (isRecord(clientInfo) &&
        typeof clientInfo['name'] === 'string' &&
        typeof clientInfo['version'] === 'string'))
  )
}

function stopInput(input: NodeJS.ReadableStream): void {
  const destroy = (input as NodeJS.ReadableStream & { destroy?: () => void })
    .destroy
  destroy?.call(input)
}

/**
 * Run one stdio MCP server bound to one router-owned CLI session.
 * stdout is reserved for newline-delimited JSON-RPC; diagnostics use stderr.
 */
export async function runMcp(config: McpConfig, io: McpIo): Promise<void> {
  const channel = createRouterChannel(config)
  const registration = await channel.register()
  validateReplyTool(registration.tools)
  const tools = new Map(registration.tools.map((tool) => [tool.name, tool]))
  const writer = new JsonRpcWriter(io.stdout)
  const active = new Map<string, AbortController>()
  const tasks = new Set<Promise<void>>()
  let state: 'uninitialized' | 'initializing' | 'ready' = 'uninitialized'
  let fatal: McpServerError | undefined
  let catalogReady: Promise<void> | undefined

  const signalCatalogReady = async (): Promise<void> => {
    catalogReady ??= channel.ready()
    await catalogReady
  }

  const schedule = (task: Promise<void>): void => {
    let tracked: Promise<void>
    tracked = task
      .catch((cause: unknown) => {
        fatal ??=
          cause instanceof McpServerError
            ? cause
            : new McpServerError('MCP request handling failed', { cause })
        stopInput(io.stdin)
      })
      .finally(() => tasks.delete(tracked))
    tasks.add(tracked)
  }

  const handleRequest = async (message: JsonRpcRequest): Promise<void> => {
    if (process.env['BRIDGE_TRACE_MCP'] === '1')
      io.stderr.write(`${JSON.stringify({ mcpMethod: message.method })}\n`)
    const requestedModernVersion = modernVersion(message.params)
    const isModern = requestedModernVersion !== undefined
    if (isModern && requestedModernVersion !== MODERN_PROTOCOL_VERSION) {
      await writer.error(message.id, {
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supportedVersions: [MODERN_PROTOCOL_VERSION] },
      })
      return
    }
    if (isModern && !hasValidModernEnvelope(message.params)) {
      await writer.error(message.id, {
        code: -32602,
        message: 'Invalid modern protocol metadata',
      })
      return
    }
    if (message.method === 'server/discover') {
      if (requestedModernVersion !== MODERN_PROTOCOL_VERSION) {
        await writer.error(message.id, {
          code: -32602,
          message: 'server/discover requires modern protocol metadata',
        })
        return
      }
      await writer.modernResult(message.id, {
        supportedVersions: [MODERN_PROTOCOL_VERSION],
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: 'private',
      })
      return
    }
    if (message.method === 'ping' && !isModern) {
      await writer.result(message.id, {})
      return
    }
    if (message.method === 'initialize') {
      if (state !== 'uninitialized') {
        await writer.error(message.id, {
          code: -32600,
          message: 'Server is already initialized',
        })
        return
      }
      if (
        !isRecord(message.params) ||
        typeof message.params['protocolVersion'] !== 'string' ||
        !isRecord(message.params['capabilities']) ||
        !isRecord(message.params['clientInfo']) ||
        typeof message.params['clientInfo']['name'] !== 'string' ||
        typeof message.params['clientInfo']['version'] !== 'string'
      ) {
        await writer.error(message.id, {
          code: -32602,
          message:
            'initialize requires protocolVersion, capabilities and clientInfo',
        })
        return
      }
      state = 'initializing'
      await writer.result(message.id, {
        protocolVersion: chooseProtocolVersion(
          message.params['protocolVersion'],
        ),
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      })
      return
    }
    if (!isModern && state !== 'ready') {
      await writer.error(message.id, {
        code: -32000,
        message: 'Server is not initialized',
      })
      return
    }
    if (message.method === 'tools/list') {
      const result = { tools: [...tools.values()] }
      if (isModern) {
        await writer.modernResult(message.id, {
          ...result,
          ttlMs: 0,
          cacheScope: 'private',
        })
      } else {
        await writer.result(message.id, result)
      }
      await signalCatalogReady()
      return
    }
    if (message.method !== 'tools/call') {
      await writer.error(message.id, {
        code: -32601,
        message: 'Method not found',
      })
      return
    }

    let call: ReturnType<typeof parseToolCall>
    try {
      call = parseToolCall(message.params)
    } catch (cause) {
      await writer.error(message.id, {
        code: -32602,
        message: errorDetails(cause),
      })
      return
    }
    if (!tools.has(call.name)) {
      await writer.error(message.id, {
        code: -32602,
        message: `Unknown tool: ${call.name}`,
      })
      return
    }
    let replyText: string | undefined
    if (call.name === 'bridge_reply') {
      try {
        replyText = parseReplyText(call.arguments)
      } catch (cause) {
        await writer.error(message.id, {
          code: -32602,
          message: errorDetails(cause),
        })
        return
      }
    }
    const key = requestKey(message.id)
    if (active.has(key)) {
      await writer.error(message.id, {
        code: -32600,
        message: 'Request ID is already active',
      })
      return
    }
    const controller = new AbortController()
    active.set(key, controller)
    try {
      let result: RouterToolResult
      if (call.name === 'bridge_reply') {
        if (replyText === undefined) {
          throw new McpServerError('validated reply text is missing')
        }
        result = await channel.answer(replyText, controller.signal)
      } else {
        result = await channel.callTool(
          call.name,
          call.arguments,
          controller.signal,
        )
      }
      if (!controller.signal.aborted) {
        if (isModern) {
          await writer.modernResult(message.id, result)
        } else {
          await writer.result(message.id, result)
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const details = errorDetails(cause)
        await writeChunk(io.stderr, `MCP router operation failed: ${details}\n`)
        await writer.error(message.id, {
          code: -32603,
          message: `Router operation failed: ${details}`,
        })
      }
    } finally {
      active.delete(key)
    }
  }

  const handleNotification = (message: JsonRpcNotification): void => {
    if (
      message.method === 'notifications/initialized' &&
      state === 'initializing'
    ) {
      state = 'ready'
      return
    }
    if (
      message.method === 'notifications/cancelled' &&
      isRecord(message.params) &&
      isJsonRpcId(message.params['requestId'])
    ) {
      active.get(requestKey(message.params['requestId']))?.abort()
    }
  }

  const processLine = async (line: string): Promise<void> => {
    let value: unknown
    try {
      value = JSON.parse(line) as unknown
    } catch {
      await writer.error(null, { code: -32700, message: 'Parse error' })
      return
    }
    let message: JsonRpcRequest | JsonRpcNotification
    try {
      message = parseMessage(value)
    } catch {
      await writer.error(null, { code: -32600, message: 'Invalid Request' })
      return
    }
    if ('id' in message) {
      await handleRequest(message)
    } else {
      handleNotification(message)
    }
  }

  const decoder = new StringDecoder('utf8')
  let buffered = ''
  try {
    for await (const chunk of io.stdin as AsyncIterable<Buffer | string>) {
      buffered +=
        typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk))
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        schedule(processLine(line))
      }
      if (fatal !== undefined) {
        break
      }
    }
    buffered += decoder.end()
    if (buffered.length > 0) {
      schedule(processLine(buffered))
    }
  } catch (cause) {
    fatal ??= new McpServerError('MCP input failed', { cause })
  } finally {
    for (const controller of active.values()) {
      controller.abort()
    }
    await Promise.all(tasks)
  }

  if (fatal !== undefined) {
    throw fatal
  }
}
