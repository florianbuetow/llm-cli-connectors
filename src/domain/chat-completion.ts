import type { ConversationMessage, JsonValue } from './conversation-router.js'

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly param: string | null,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

export interface FunctionTool {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters: Record<string, JsonValue>
    readonly strict?: boolean
  }
}

export interface ChatRequest {
  readonly model: string
  readonly messages: readonly ConversationMessage[]
  readonly tools: readonly FunctionTool[]
  readonly toolChoice: 'auto' | 'none'
  readonly generation: Readonly<Record<string, JsonValue>>
}

export interface ChatCompletion {
  readonly id: string
  readonly object: 'chat.completion'
  readonly created: number
  readonly model: string
  readonly choices: readonly [
    {
      readonly index: 0
      readonly message: ConversationMessage
      readonly finish_reason: 'stop' | 'tool_calls'
      readonly logprobs: null
    },
  ]
}

export function record(value: unknown, param: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BridgeError(
      'invalid_request',
      `${param} must be an object`,
      param,
    )
  }
  return value as Record<string, unknown>
}

export function string(value: unknown, param: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BridgeError(
      'invalid_request',
      `${param} must be a nonempty string`,
      param,
    )
  }
  return value
}

export function keys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  param: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new BridgeError(
        'unsupported_parameter',
        `unsupported parameter: ${param}${key}`,
        `${param}${key}`,
      )
    }
  }
}

export function messageText(message: ConversationMessage): string {
  if (typeof message['content'] === 'string') return message['content']
  if (Array.isArray(message['content'])) {
    return message['content']
      .map((part) => String(record(part, 'content')['text']))
      .join('')
  }
  return ''
}

/** Validate serial tool exchanges before a request can reserve any session. */
export function validateToolHistory(
  messages: readonly ConversationMessage[],
): void {
  let pending: string | null = null
  for (const message of messages) {
    if (message.role === 'tool') {
      if (pending === null || message['tool_call_id'] !== pending)
        throw new BridgeError(
          'invalid_request',
          'tool result must follow its matching assistant tool call',
          'messages',
        )
      pending = null
      continue
    }
    if (pending !== null)
      throw new BridgeError(
        'invalid_request',
        'assistant tool call must be followed by its tool result',
        'messages',
      )
    const calls = message['tool_calls']
    if (calls !== undefined) {
      if (
        message.role !== 'assistant' ||
        !Array.isArray(calls) ||
        calls.length !== 1
      )
        throw new BridgeError(
          'invalid_request',
          'only one assistant function call is supported per turn',
          'messages',
        )
      pending = string(record(calls[0], 'messages')['id'], 'messages')
    }
  }
  if (pending !== null)
    throw new BridgeError(
      'invalid_request',
      'assistant tool call must be followed by its tool result',
      'messages',
    )
}
