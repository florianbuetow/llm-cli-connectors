import {
  BridgeError,
  keys,
  record,
  string,
  type ChatRequest,
  type FunctionTool,
} from '../domain/chat-completion.js'
import type {
  ConversationMessage,
  JsonValue,
} from '../domain/conversation-router.js'
import { validateSchema } from '../domain/tool-schema.js'

function validateMessage(input: unknown): ConversationMessage {
  const m = record(input, 'messages[]')
  keys(
    m,
    ['role', 'content', 'name', 'tool_calls', 'tool_call_id', 'refusal'],
    'messages[].',
  )
  if (
    !['system', 'developer', 'user', 'assistant', 'tool'].includes(
      String(m['role']),
    )
  )
    throw new BridgeError(
      'invalid_request',
      'unsupported message role',
      'messages',
    )
  if (m['name'] !== undefined) string(m['name'], 'messages[].name')
  if (
    m['refusal'] !== undefined &&
    m['refusal'] !== null &&
    typeof m['refusal'] !== 'string'
  )
    throw new BridgeError('invalid_request', 'invalid refusal', 'messages')
  const content = m['content']
  if (Array.isArray(content)) {
    for (const part of content) {
      const p = record(part, 'content[]')
      keys(p, ['type', 'text'], 'content[].')
      if (p['type'] !== 'text' || typeof p['text'] !== 'string')
        throw new BridgeError(
          'unsupported_parameter',
          'only text content parts are supported',
          'messages',
        )
    }
  } else if (
    typeof content !== 'string' &&
    !(m['role'] === 'assistant' && (content === null || content === undefined))
  ) {
    throw new BridgeError(
      'invalid_request',
      'message content must be text',
      'messages',
    )
  }
  if (m['role'] === 'tool') string(m['tool_call_id'], 'tool_call_id')
  else if (m['tool_call_id'] !== undefined)
    throw new BridgeError(
      'invalid_request',
      'tool_call_id requires a tool message',
      'messages',
    )
  if (m['tool_calls'] !== undefined) {
    if (
      m['role'] !== 'assistant' ||
      !Array.isArray(m['tool_calls']) ||
      m['tool_calls'].length !== 1
    )
      throw new BridgeError(
        'invalid_request',
        'only one assistant function call is supported per turn',
        'messages',
      )
    for (const value of m['tool_calls']) {
      const call = record(value, 'tool_calls[]')
      keys(call, ['id', 'type', 'function'], 'tool_calls[].')
      string(call['id'], 'tool_call_id')
      if (call['type'] !== 'function')
        throw new BridgeError(
          'unsupported_parameter',
          'only function tools are supported',
          'tools',
        )
      const fn = record(call['function'], 'function')
      keys(fn, ['name', 'arguments'], 'function.')
      string(fn['name'], 'function.name')
      string(fn['arguments'], 'function.arguments')
    }
  }
  return structuredClone(m) as ConversationMessage
}

export function parseChatRequest(input: unknown): ChatRequest {
  const raw = record(input, 'request')
  keys(
    raw,
    [
      'model',
      'messages',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'stream',
      'n',
      'max_tokens',
      'response_format',
      'reasoning_effort',
      'verbosity',
      'temperature',
      'top_p',
    ],
    '',
  )
  const model = string(raw['model'], 'model')
  if (!Array.isArray(raw['messages']) || raw['messages'].length === 0)
    throw new BridgeError(
      'invalid_request',
      'messages must be a nonempty array',
      'messages',
    )
  if (raw['stream'] !== undefined && raw['stream'] !== false)
    throw new BridgeError(
      'unsupported_parameter',
      'streaming is not supported',
      'stream',
    )
  if (raw['n'] !== undefined && raw['n'] !== 1)
    throw new BridgeError('unsupported_parameter', 'only n=1 is supported', 'n')
  if (
    raw['max_tokens'] !== undefined &&
    (!Number.isInteger(raw['max_tokens']) || Number(raw['max_tokens']) <= 0)
  )
    throw new BridgeError(
      'invalid_request',
      'max_tokens must be a positive integer',
      'max_tokens',
    )
  if (
    raw['parallel_tool_calls'] !== undefined &&
    raw['parallel_tool_calls'] !== false
  )
    throw new BridgeError(
      'unsupported_parameter',
      'parallel tool calls are not supported',
      'parallel_tool_calls',
    )
  if (raw['response_format'] !== undefined) {
    const format = record(raw['response_format'], 'response_format')
    keys(format, ['type'], 'response_format.')
    if (format['type'] !== 'text')
      throw new BridgeError(
        'unsupported_parameter',
        'only text response format is currently supported',
        'response_format',
      )
  }
  const tools: FunctionTool[] = []
  if (raw['tools'] !== undefined) {
    if (!Array.isArray(raw['tools']))
      throw new BridgeError(
        'invalid_request',
        'tools must be an array',
        'tools',
      )
    for (const value of raw['tools']) {
      const tool = record(value, 'tools[]')
      keys(tool, ['type', 'function'], 'tools[].')
      if (tool['type'] !== 'function')
        throw new BridgeError(
          'unsupported_parameter',
          'only function tools are supported',
          'tools',
        )
      const fn = record(tool['function'], 'function')
      keys(fn, ['name', 'description', 'parameters', 'strict'], 'function.')
      const name = string(fn['name'], 'function.name')
      if (
        !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
        tools.some((candidate) => candidate.function.name === name)
      )
        throw new BridgeError(
          'invalid_request',
          'tool names must be valid and unique',
          'tools',
        )
      if (
        fn['description'] !== undefined &&
        typeof fn['description'] !== 'string'
      )
        throw new BridgeError(
          'invalid_request',
          'description must be a string',
          'tools',
        )
      if (fn['strict'] !== undefined && typeof fn['strict'] !== 'boolean')
        throw new BridgeError(
          'invalid_request',
          'strict must be boolean',
          'tools',
        )
      const parameters = record(fn['parameters'], 'tools.function.parameters')
      if (parameters['type'] !== 'object')
        throw new BridgeError(
          'invalid_request',
          'function parameters must have an explicit object root',
          'tools',
        )
      validateSchema(parameters)
      tools.push(structuredClone(tool) as unknown as FunctionTool)
    }
  }
  const choice = raw['tool_choice']
  if (choice !== undefined && choice !== 'auto' && choice !== 'none')
    throw new BridgeError(
      'unsupported_parameter',
      'tool_choice must be auto or none',
      'tool_choice',
    )
  const generation: Record<string, JsonValue> = {}
  for (const key of ['reasoning_effort', 'verbosity']) {
    if (raw[key] !== undefined) generation[key] = string(raw[key], key)
  }
  for (const key of ['temperature', 'top_p']) {
    const option = raw[key]
    if (option !== undefined) {
      const max = key === 'temperature' ? 2 : 1
      if (
        typeof option !== 'number' ||
        !Number.isFinite(option) ||
        option < 0 ||
        option > max
      )
        throw new BridgeError('invalid_request', `invalid ${key}`, key)
      generation[key] = option
    }
  }
  return {
    model,
    messages: raw['messages'].map(validateMessage),
    tools,
    toolChoice: choice === 'none' ? 'none' : 'auto',
    generation,
  }
}
