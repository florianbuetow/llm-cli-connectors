import { describe, expect, it } from 'vitest'

import type { BridgeEvent } from '../../src/application/complete-chat.js'
import {
  verifySharedKeyTrace,
  verifyToolReplayAfterRetirementTrace,
} from '../frameworks/trace.js'

function sharedTrace(): BridgeEvent[] {
  return ['atlas', 'borealis'].flatMap((sessionId, index) => [
    {
      type: 'http',
      sessionId: '',
      data: { path: '/v1/chat/completions', body: { stream: false } },
    },
    {
      type: 'start',
      sessionId,
      data: [{ role: 'user', content: `Remember ${sessionId}` }],
    },
    {
      type: 'process',
      sessionId,
      data: { pid: index + 1, tmuxSession: sessionId },
    },
    {
      type: 'inject',
      sessionId,
      data: [{ role: 'user', content: `Remember ${sessionId}` }],
    },
    {
      type: 'reply',
      sessionId,
      data: { role: 'assistant', content: 'Remembered' },
    },
    {
      type: 'http',
      sessionId: '',
      data: { path: '/v1/chat/completions', body: { stream: false } },
    },
    {
      type: 'continue',
      sessionId,
      data: [{ role: 'user', content: 'What codename?' }],
    },
    {
      type: 'inject',
      sessionId,
      data: [{ role: 'user', content: 'What codename?' }],
    },
    {
      type: 'reply',
      sessionId,
      data: { role: 'assistant', content: sessionId },
    },
  ])
}

describe('shared-key framework evidence', () => {
  it('allows an automatic client tool round trip while retaining exactly two user continuations', () => {
    const events = sharedTrace()
    const result = { role: 'tool', tool_call_id: 'call-1', content: 'value' }
    events.push(
      { type: 'tool', sessionId: 'borealis', data: { callId: 'call-1' } },
      {
        type: 'http',
        sessionId: '',
        data: { path: '/v1/chat/completions', body: { stream: false } },
      },
      { type: 'continue', sessionId: 'borealis', data: [result] },
      { type: 'tool_result', sessionId: 'borealis', data: result },
      {
        type: 'reply',
        sessionId: 'borealis',
        data: { role: 'assistant', content: 'Borealis' },
      },
    )
    expect(() => verifySharedKeyTrace(events)).not.toThrow()
    expect(() =>
      verifySharedKeyTrace(events.filter((event) => event.type !== 'reply')),
    ).toThrow('reply')
    expect(() =>
      verifySharedKeyTrace(
        events.filter((event) => event.type !== 'tool_result'),
      ),
    ).toThrow('tool_result')
    expect(() =>
      verifySharedKeyTrace(
        events.map((event) =>
          event.type === 'tool_result'
            ? { ...event, sessionId: 'atlas' }
            : event,
        ),
      ),
    ).toThrow('own session invocation')
  })

  it('rejects an extra user continuation and two user continuations routed to one session', () => {
    const events = sharedTrace()
    expect(() =>
      verifySharedKeyTrace([
        ...events,
        {
          type: 'continue',
          sessionId: 'atlas',
          data: [{ role: 'user', content: 'extra' }],
        },
      ]),
    ).toThrow('Each shared-key conversation')
    expect(() =>
      verifySharedKeyTrace(
        events.map((event) =>
          event.type === 'continue' ? { ...event, sessionId: 'atlas' } : event,
        ),
      ),
    ).toThrow('Each shared-key conversation')
  })

  it('rejects prompt injection for tool results', () => {
    expect(() =>
      verifySharedKeyTrace([
        ...sharedTrace(),
        {
          type: 'inject',
          sessionId: 'atlas',
          data: [{ role: 'tool', content: 'value' }],
        },
      ]),
    ).toThrow('inject')
  })
})

describe('replay retirement evidence', () => {
  it('ignores unrelated idle expiry but requires retirement of the original session before replay', () => {
    const user = { role: 'user', content: 'call a tool' }
    const assistant = {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'lookup', arguments: '{}' },
        },
      ],
    }
    const history = [
      user,
      assistant,
      { role: 'tool', tool_call_id: 'call-1', content: 'value' },
    ]
    const events: BridgeEvent[] = [
      {
        type: 'http',
        sessionId: '',
        data: { path: '/v1/chat/completions', body: { messages: [user] } },
      },
      { type: 'start', sessionId: 'original', data: [user] },
      {
        type: 'process',
        sessionId: 'original',
        data: { pid: 1, tmuxSession: 'original' },
      },
      { type: 'inject', sessionId: 'original', data: [user] },
      { type: 'closed', sessionId: 'older-unrelated', data: 'session expired' },
      { type: 'reply', sessionId: 'original', data: assistant },
      { type: 'tool', sessionId: 'original', data: { callId: 'call-1' } },
      {
        type: 'closed',
        sessionId: 'original',
        data: 'MCP tool call disconnected',
      },
      {
        type: 'http',
        sessionId: '',
        data: { path: '/v1/chat/completions', body: { messages: history } },
      },
      { type: 'start', sessionId: 'replacement', data: history },
      {
        type: 'process',
        sessionId: 'replacement',
        data: { pid: 2, tmuxSession: 'replacement' },
      },
      { type: 'inject', sessionId: 'replacement', data: history },
      {
        type: 'reply',
        sessionId: 'replacement',
        data: { role: 'assistant', content: 'value' },
      },
    ]
    expect(() => verifyToolReplayAfterRetirementTrace(events)).not.toThrow()
    const withoutRetirement = events.filter(
      (event) => !(event.type === 'closed' && event.sessionId === 'original'),
    )
    expect(() =>
      verifyToolReplayAfterRetirementTrace(withoutRetirement),
    ).toThrow('original replay session')
    expect(() =>
      verifyToolReplayAfterRetirementTrace([
        ...withoutRetirement,
        { type: 'closed', sessionId: 'original', data: 'late' },
      ]),
    ).toThrow('original replay session')
    expect(() =>
      verifyToolReplayAfterRetirementTrace([
        ...events,
        { type: 'closed', sessionId: 'replacement', data: 'unexpected' },
      ]),
    ).toThrow('original replay session')
  })
})
