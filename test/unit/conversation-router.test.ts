import { describe, expect, it } from 'vitest'

import {
  ConversationRouter,
  ConversationRoutingError,
  type ConversationMessage,
  type ConversationRequest,
} from '../../src/domain/conversation-router.js'

const user = { role: 'user', content: 'Hello' }
const reply = { role: 'assistant', content: 'Hello back' }
const next = { role: 'user', content: 'Continue' }

function router(): ConversationRouter {
  let id = 0
  return new ConversationRouter(() => `session-${++id}`)
}

function request(
  messages: readonly ConversationMessage[],
): ConversationRequest {
  return {
    scope: 'shared-credential-owner',
    configuration: { model: 'claude' },
    messages,
  }
}

describe('exact conversation routing', () => {
  it('starts a session with the full supplied conversation', () => {
    const result = router().reserve(request([user, reply, next]))
    expect(result).toMatchObject({
      kind: 'start',
      sessionId: 'session-1',
      messages: [user, reply, next],
    })
  })

  it('reuses an exact history and dispatches only the last message', () => {
    const routes = router()
    const first = routes.reserve(request([user]))
    first.complete(reply)
    const second = routes.reserve(request([user, reply, next]))
    expect(second).toMatchObject({
      kind: 'continue',
      sessionId: first.sessionId,
      messages: [next],
    })
    const final = { role: 'assistant', content: 'Continued' }
    second.complete(final)
    expect(
      routes.reserve(request([user, reply, next, final, user])),
    ).toMatchObject({
      kind: 'continue',
      sessionId: first.sessionId,
      messages: [user],
    })
  })

  it('keeps unrelated histories separate even with the same credential scope', () => {
    const routes = router()
    const other = { role: 'user', content: 'Different conversation' }
    const a = routes.reserve(request([user]))
    const b = routes.reserve(request([other]))
    a.complete(reply)
    b.complete(reply)
    expect(routes.reserve(request([other, reply, next])).sessionId).toBe(
      b.sessionId,
    )
    expect(routes.reserve(request([user, reply, next])).sessionId).toBe(
      a.sessionId,
    )
  })

  it('does not match a shorter stored history even when it is a prefix', () => {
    const routes = router()
    const a = routes.reserve(request([user]))
    a.complete(reply)
    expect(routes.reserve(request([user, reply, next, reply, user])).kind).toBe(
      'start',
    )
  })

  it('starts a new branch after a rewind without modifying the original session', () => {
    const routes = router()
    const a = routes.reserve(request([user, reply, next]))
    a.complete(reply)
    const replacement = { role: 'user', content: 'Alternative continuation' }
    expect(routes.reserve(request([user, reply, replacement])).kind).toBe(
      'start',
    )
    expect(
      routes.reserve(request([user, reply, next, reply, user])).sessionId,
    ).toBe(a.sessionId)
  })

  it('starts a new session for an edited earlier message or changed role', () => {
    for (const edited of [
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'Hello' },
    ]) {
      const routes = router()
      const a = routes.reserve(request([user]))
      a.complete(reply)
      expect(routes.reserve(request([edited, reply, next])).kind).toBe('start')
    }
  })

  it('compares structured messages regardless of JSON object key order', () => {
    const routes = router()
    const a = routes.reserve(request([user]))
    a.complete(reply)
    expect(
      routes.reserve(
        request([
          { content: 'Hello', role: 'user' },
          { content: 'Hello back', role: 'assistant' },
          next,
        ]),
      ).sessionId,
    ).toBe(a.sessionId)
  })

  it('includes tool calls and tool-call IDs in exact history comparisons', () => {
    const routes = router()
    const a = routes.reserve(request([user]))
    const toolReply = {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call-one',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"a"}' },
        },
      ],
    }
    a.complete(toolReply)
    const toolResult = {
      role: 'tool',
      tool_call_id: 'call-one',
      content: 'contents',
    }
    const changed = {
      ...toolReply,
      tool_calls: [
        {
          id: 'call-two',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"a"}' },
        },
      ],
    }
    expect(routes.reserve(request([user, changed, toolResult])).kind).toBe(
      'start',
    )
    expect(
      routes.reserve(request([user, toolReply, toolResult])),
    ).toMatchObject({
      kind: 'continue',
      sessionId: a.sessionId,
      messages: [toolResult],
    })
  })

  it('normalizes equivalent text strings and text-part arrays on both sides', () => {
    const routes = router()
    const first = routes.reserve(
      request([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Hel' },
            { type: 'text', text: 'lo' },
          ],
        },
      ]),
    )
    first.complete(reply)
    const result = routes.reserve(
      request([
        user,
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'text', text: 'back' },
          ],
        },
        next,
      ]),
    )
    expect(result.kind).toBe('continue')
    expect(result.sessionId).toBe(first.sessionId)
    expect(result.messages).toEqual([next])
  })

  it.each([
    { role: 'assistant', content: [{ type: 'text', text: 'Hello back ' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello back' }],
      name: 'different',
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello back', annotation: 'keep' }],
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'https://example.invalid/image' },
        },
      ],
    },
    { role: 'assistant', content: null },
    { role: 'assistant', content: [null] },
  ])('does not normalize away meaningful differences: %j', (changed) => {
    const routes = router()
    const first = routes.reserve(request([user]))
    first.complete(reply)
    expect(routes.reserve(request([user, changed, next])).kind).toBe('start')
  })

  it('does not share sessions across authorization scopes or launch configurations', () => {
    const routes = router()
    const a = routes.reserve(request([user]))
    a.complete(reply)
    const continuation = request([user, reply, next])
    expect(routes.reserve({ ...continuation, scope: 'other-owner' }).kind).toBe(
      'start',
    )
    expect(
      routes.reserve({ ...continuation, configuration: { model: 'codex' } })
        .kind,
    ).toBe('start')
    expect(routes.reserve(continuation).sessionId).toBe(a.sessionId)
  })

  it('reserves atomically and preserves multiple sessions with identical histories', () => {
    const routes = router()
    const a = routes.reserve(request([user]))
    const b = routes.reserve(request([user]))
    a.complete(reply)
    b.complete(reply)
    const one = routes.reserve(request([user, reply, next]))
    const two = routes.reserve(request([user, reply, next]))
    const three = routes.reserve(request([user, reply, next]))
    expect(one.sessionId).toBe(a.sessionId)
    expect(two.sessionId).toBe(b.sessionId)
    expect(three.kind).toBe('start')
    expect(new Set([one.sessionId, two.sessionId, three.sessionId]).size).toBe(
      3,
    )
  })

  it('does not publish an incomplete history', () => {
    const routes = router()
    routes.reserve(request([user]))
    expect(routes.reserve(request([user, reply, next])).kind).toBe('start')
  })

  it('rejects an old callback while the same session processes a later turn', () => {
    const routes = router()
    const first = routes.reserve(request([user]))
    first.complete(reply)
    const second = routes.reserve(request([user, reply, next]))
    expect(second.sessionId).toBe(first.sessionId)
    expect(() => first.complete(reply)).toThrow(
      'session has no pending request',
    )
    const final = { role: 'assistant', content: 'Second answer' }
    second.complete(final)
    expect(
      routes.reserve(request([user, reply, next, final, user])).sessionId,
    ).toBe(first.sessionId)
  })

  it('does not let external mutation change a stored or pending history', () => {
    const routes = router()
    const input = [{ ...user }]
    const config = { model: 'claude' }
    const output = { ...reply }
    const a = routes.reserve({
      scope: 'shared-credential-owner',
      configuration: config,
      messages: input,
    })
    input[0]!.content = 'changed'
    config.model = 'changed'
    a.complete(output)
    output.content = 'changed'
    expect(routes.reserve(request([user, reply, next])).sessionId).toBe(
      a.sessionId,
    )
  })

  it('rejects empty input, invalid replies, and unsolicited completions', () => {
    const routes = router()
    expect(() => routes.reserve(request([]))).toThrow(
      'messages must not be empty',
    )
    const a = routes.reserve(request([user]))
    expect(() => a.complete(user)).toThrow('reply must be an assistant message')
    a.complete(reply)
    expect(() => a.complete(reply)).toThrow(ConversationRoutingError)
    expect(new ConversationRoutingError('test').name).toBe(
      'ConversationRoutingError',
    )
  })

  it('discards failed sessions and never reuses their identifiers', () => {
    const routes = new ConversationRouter(() => 'fixed')
    const a = routes.reserve(request([user]))
    routes.discard(a.sessionId)
    expect(() => a.complete(reply)).toThrow(ConversationRoutingError)
    expect(() => routes.discard(a.sessionId)).toThrow('session does not exist')
    expect(() => routes.reserve(request([user]))).toThrow(
      'session ID must be nonempty and unique',
    )
    expect(() =>
      new ConversationRouter(() => '').reserve(request([user])),
    ).toThrow(ConversationRoutingError)
  })
})
