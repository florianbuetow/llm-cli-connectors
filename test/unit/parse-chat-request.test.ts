import { describe, expect, it } from 'vitest'

import { parseChatRequest } from '../../src/application/parse-chat-request.js'
import { BridgeError } from '../../src/domain/chat-completion.js'

function errorFrom(request: unknown): BridgeError {
  try {
    parseChatRequest(request)
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError)
    return error as BridgeError
  }
  throw new Error('expected parseChatRequest to reject')
}

const user = { role: 'user', content: 'hello' }

describe('parseChatRequest', () => {
  it('preserves the supported OpenAI request subset and clones input', () => {
    const request = {
      model: 'claude/default',
      messages: [
        { role: 'system', content: 'system' },
        {
          role: 'developer',
          name: 'policy',
          content: [{ type: 'text', text: 'developer' }],
        },
        user,
        {
          role: 'assistant',
          content: null,
          refusal: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"query":"x"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'Look up a value',
            strict: true,
            parameters: {
              type: 'object',
              properties: { query: { type: 'string', minLength: 1 } },
              required: ['query'],
              additionalProperties: false,
            },
          },
        },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      stream: false,
      n: 1,
      max_tokens: 6000,
      response_format: { type: 'text' },
      reasoning_effort: 'high',
      verbosity: 'medium',
      temperature: 0.4,
      top_p: 0.8,
    }

    const parsed = parseChatRequest(request)
    expect(parsed).toEqual({
      model: 'claude/default',
      messages: request.messages,
      tools: request.tools,
      toolChoice: 'auto',
      generation: {
        reasoning_effort: 'high',
        verbosity: 'medium',
        temperature: 0.4,
        top_p: 0.8,
      },
    })
    request.messages[0]!.content = 'mutated'
    request.tools[0]!.function.description = 'mutated'
    expect(parsed.messages[0]?.['content']).toBe('system')
    expect(parsed.tools[0]?.function.description).toBe('Look up a value')
  })

  it('applies defaults without inventing required inputs', () => {
    expect(
      parseChatRequest({ model: 'codex/default', messages: [user] }),
    ).toEqual({
      model: 'codex/default',
      messages: [user],
      tools: [],
      toolChoice: 'auto',
      generation: {},
    })
  })

  it.each([
    [null, 'invalid_request', 'request'],
    [{ messages: [user] }, 'invalid_request', 'model'],
    [{ model: 'm', messages: [] }, 'invalid_request', 'messages'],
    [
      { model: 'm', messages: [user], unknown: true },
      'unsupported_parameter',
      'unknown',
    ],
    [
      { model: 'm', messages: [user], stream: true },
      'unsupported_parameter',
      'stream',
    ],
    [{ model: 'm', messages: [user], n: 2 }, 'unsupported_parameter', 'n'],
    [
      { model: 'm', messages: [user], max_tokens: 0 },
      'invalid_request',
      'max_tokens',
    ],
    [
      { model: 'm', messages: [user], max_tokens: -1 },
      'invalid_request',
      'max_tokens',
    ],
    [
      { model: 'm', messages: [user], max_tokens: 1.5 },
      'invalid_request',
      'max_tokens',
    ],
    [
      { model: 'm', messages: [user], max_tokens: '6000' },
      'invalid_request',
      'max_tokens',
    ],
    [
      { model: 'm', messages: [user], max_tokens: null },
      'invalid_request',
      'max_tokens',
    ],
    [
      { model: 'm', messages: [user], parallel_tool_calls: true },
      'unsupported_parameter',
      'parallel_tool_calls',
    ],
    [
      {
        model: 'm',
        messages: [user],
        response_format: { type: 'json_object' },
      },
      'unsupported_parameter',
      'response_format',
    ],
    [
      { model: 'm', messages: [user], tool_choice: 'required' },
      'unsupported_parameter',
      'tool_choice',
    ],
    [
      { model: 'm', messages: [user], temperature: -1 },
      'invalid_request',
      'temperature',
    ],
    [
      { model: 'm', messages: [user], temperature: 2.1 },
      'invalid_request',
      'temperature',
    ],
    [
      { model: 'm', messages: [user], top_p: Number.NaN },
      'invalid_request',
      'top_p',
    ],
    [{ model: 'm', messages: [user], top_p: 1.1 }, 'invalid_request', 'top_p'],
  ] as const)(
    'rejects unsupported or invalid request options %#',
    (request, code, param) => {
      expect(errorFrom(request)).toMatchObject({ code, param })
    },
  )

  it.each([
    [{ role: 'unknown', content: 'x' }, 'invalid_request'],
    [{ role: 'user', content: 1 }, 'invalid_request'],
    [
      { role: 'user', content: [{ type: 'image_url', text: 'x' }] },
      'unsupported_parameter',
    ],
    [{ role: 'user', content: 'x', tool_call_id: 'call_1' }, 'invalid_request'],
    [{ role: 'tool', content: 'x' }, 'invalid_request'],
    [{ role: 'assistant', content: null, refusal: 1 }, 'invalid_request'],
    [{ role: 'assistant', content: null, tool_calls: [] }, 'invalid_request'],
    [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'custom',
            function: { name: 'x', arguments: '{}' },
          },
        ],
      },
      'unsupported_parameter',
    ],
    [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'x', arguments: '' },
          },
        ],
      },
      'invalid_request',
    ],
  ] as const)('rejects invalid message shape %#', (message, code) => {
    expect(errorFrom({ model: 'm', messages: [message] }).code).toBe(code)
  })

  it.each([
    ['tools is not an array', { tools: {} }, 'invalid_request'],
    [
      'non-function tool',
      { tools: [{ type: 'custom', function: {} }] },
      'unsupported_parameter',
    ],
    [
      'invalid tool name',
      {
        tools: [
          {
            type: 'function',
            function: { name: 'invalid name', parameters: { type: 'object' } },
          },
        ],
      },
      'invalid_request',
    ],
    [
      'duplicate tool name',
      {
        tools: ['one', 'two'].map(() => ({
          type: 'function',
          function: { name: 'same', parameters: { type: 'object' } },
        })),
      },
      'invalid_request',
    ],
    [
      'invalid description',
      {
        tools: [
          {
            type: 'function',
            function: {
              name: 'tool',
              description: 1,
              parameters: { type: 'object' },
            },
          },
        ],
      },
      'invalid_request',
    ],
    [
      'invalid strict',
      {
        tools: [
          {
            type: 'function',
            function: {
              name: 'tool',
              strict: 'yes',
              parameters: { type: 'object' },
            },
          },
        ],
      },
      'invalid_request',
    ],
  ] as const)('rejects %s', (_label, partial, code) => {
    expect(errorFrom({ model: 'm', messages: [user], ...partial }).code).toBe(
      code,
    )
  })

  it.each([
    ['primitive', { type: 'string' }],
    ['array', { type: 'array', items: { type: 'string' } }],
    ['implicit', { properties: { value: { type: 'string' } } }],
    ['union', { type: ['object', 'null'] }],
  ])('rejects a %s function-parameter root', (_label, parameters) => {
    expect(
      errorFrom({
        model: 'm',
        messages: [user],
        tools: [{ type: 'function', function: { name: 'tool', parameters } }],
      }),
    ).toMatchObject({ code: 'invalid_request', param: 'tools' })
  })

  it('accepts an object root containing nested primitive and array schemas', () => {
    expect(() =>
      parseChatRequest({
        model: 'm',
        messages: [user],
        tools: [
          {
            type: 'function',
            function: {
              name: 'tool',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  tags: { type: 'array', items: { type: 'integer' } },
                },
              },
            },
          },
        ],
      }),
    ).not.toThrow()
  })
})
