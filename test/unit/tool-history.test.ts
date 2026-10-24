import { describe, expect, it } from 'vitest'

import { validateToolHistory } from '../../src/domain/chat-completion.js'
import type { ConversationMessage } from '../../src/domain/conversation-router.js'

const call = {
  role: 'assistant',
  content: null,
  tool_calls: [
    {
      id: 'lookup-1',
      type: 'function',
      function: { name: 'lookup', arguments: '{}' },
    },
  ],
}
const result = { role: 'tool', tool_call_id: 'lookup-1', content: 'value' }

describe('serial tool history', () => {
  it('accepts complete historical exchanges without any live invocation', () => {
    const history = [
      { role: 'system', content: 'Use tools' },
      { role: 'user', content: 'Look up two values' },
      call,
      result,
      { ...call, tool_calls: [{ ...call.tool_calls[0]!, id: 'lookup-2' }] },
      { ...result, tool_call_id: 'lookup-2' },
    ]
    const original = structuredClone(history)
    expect(() => validateToolHistory(history)).not.toThrow()
    expect(history).toEqual(original)
    expect(() =>
      validateToolHistory([
        ...history,
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'continue' },
      ]),
    ).not.toThrow()
  })

  const invalid: readonly (readonly ConversationMessage[])[] = [
    [result],
    [call],
    [call, { ...result, tool_call_id: 'wrong' }],
    [call, { role: 'user', content: 'skip the result' }],
    [call, { role: 'assistant', content: 'skip the result' }],
    [call, call, result],
    [call, result, result],
    [{ ...call, role: 'user' }, result],
    [{ ...call, tool_calls: [] }, result],
    [{ ...call, tool_calls: 'invalid' }, result],
    [{ ...call, tool_calls: [...call.tool_calls, ...call.tool_calls] }, result],
    [{ ...call, tool_calls: [{ id: '' }] }, result],
  ]
  it.each(invalid.map((messages) => ({ messages })))(
    'rejects malformed serial history $messages',
    ({ messages }) => {
      expect(() => validateToolHistory(messages)).toThrowError(
        expect.objectContaining({ code: 'invalid_request', param: 'messages' }),
      )
    },
  )
})
