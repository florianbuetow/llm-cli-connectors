import { describe, expect, test } from 'vitest'

import { formatPrompt } from '../../src/cli/prompt-format.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

describe('plain-text CLI prompt formatting', () => {
  test('labels system, developer, user, assistant, and tool-result messages', () => {
    const prompt = formatPrompt([
      { role: 'system', content: 'Be helpful.' },
      { role: 'developer', content: 'Use bridge_reply for the final answer.' },
      { role: 'user', content: 'Look up the value.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"key":"value"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: '42' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Explain ' },
          { type: 'text', text: 'the result.' },
        ],
      },
    ])

    expect(prompt).toBe(
      [
        'SYSTEM PROMPT:\nBe helpful.',
        'DEVELOPER INSTRUCTIONS:\nUse bridge_reply for the final answer.',
        'MESSAGE FROM USER:\nLook up the value.',
        'PREVIOUS ASSISTANT MESSAGE:\n\nTOOL CALL: lookup\nCALL ID: call-1\nARGUMENTS: {"key":"value"}',
        'RESULT FROM TOOL CALL:\nCall ID: call-1\n42',
        'MESSAGE FROM USER:\nExplain the result.',
      ].join('\n\n'),
    )
    expect(prompt).not.toContain('[{"role"')
  })

  test('keeps multiline message text readable under one role label', () => {
    expect(
      formatPrompt([{ role: 'user', content: 'first line\nsecond line' }]),
    ).toBe('MESSAGE FROM USER:\nfirst line\nsecond line')
  })

  test('escapes control characters except newline and tab', () => {
    const prompt = formatPrompt([
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: 'a\u001b[31mred\u007f\tb\nc',
      },
    ])

    expect(prompt).toContain('a\\u001b[31mred\\u007f\tb\nc')
    expect(prompt.replaceAll(/[\n\t]/g, '')).not.toMatch(/\p{Cc}/u)
  })

  test('throws BridgeError for empty messages and unsupported roles', () => {
    expect(() => formatPrompt([])).toThrow(BridgeError)
    expect(() => formatPrompt([{ role: 'robot', content: 'x' }])).toThrow(
      BridgeError,
    )
  })
})
