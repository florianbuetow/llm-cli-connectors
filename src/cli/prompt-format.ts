import {
  BridgeError,
  messageText,
  record,
  string,
} from '../domain/chat-completion.js'
import type { ConversationMessage } from '../domain/conversation-router.js'

/** Render validated chat messages as a readable prompt for an interactive CLI. */
export function formatPrompt(messages: readonly unknown[]): string {
  if (messages.length === 0)
    throw new BridgeError(
      'invalid_request',
      'prompt has no messages',
      'messages',
    )

  const prompt = messages
    .map((value) => {
      const message = record(value, 'messages[]')
      const role = string(message['role'], 'messages[].role')
      const content = messageText(message as ConversationMessage)
      if (role === 'system') return `SYSTEM PROMPT:\n${content}`
      if (role === 'developer') return `DEVELOPER INSTRUCTIONS:\n${content}`
      if (role === 'user') return `MESSAGE FROM USER:\n${content}`
      if (role === 'tool') {
        const callId = string(message['tool_call_id'], 'tool_call_id')
        return `RESULT FROM TOOL CALL:\nCall ID: ${callId}\n${content}`
      }
      if (role === 'assistant') {
        const toolCalls = message['tool_calls']
        if (!Array.isArray(toolCalls) || toolCalls.length === 0)
          return `PREVIOUS ASSISTANT MESSAGE:\n${content}`
        const calls = toolCalls.map((call) => {
          const tool = record(call, 'tool_calls[]')
          const func = record(tool['function'], 'tool_calls[].function')
          const id = string(tool['id'], 'tool_calls[].id')
          const name = string(func['name'], 'tool_calls[].function.name')
          const args = string(
            func['arguments'],
            'tool_calls[].function.arguments',
          )
          return `TOOL CALL: ${name}\nCALL ID: ${id}\nARGUMENTS: ${args}`
        })
        return `PREVIOUS ASSISTANT MESSAGE:\n${content}\n${calls.join('\n')}`
      }
      throw new BridgeError(
        'invalid_request',
        `unsupported prompt role: ${role}`,
        'messages[].role',
      )
    })
    .join('\n\n')
  return escapeControlCharacters(prompt)
}

/** Make control characters visible so pasted text survives pane-capture verification. */
function escapeControlCharacters(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) =>
    char === '\n' || char === '\t'
      ? char
      : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}
