import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ChatService,
  type BridgeEvent,
  type ChatServiceOptions,
  type SessionLaunch,
  type SessionProcess,
} from '../../src/application/complete-chat.js'
import {
  BridgeError,
  type ChatCompletion,
  type ChatRequest,
} from '../../src/domain/chat-completion.js'
import type { ConversationMessage } from '../../src/domain/conversation-router.js'

class FakeProcess implements SessionProcess {
  waitForTurnEnd?: () => Promise<void>
  readonly injections: (readonly unknown[])[] = []
  live = true
  stopped = false
  stopFailure: Error | undefined

  async inject(messages: readonly unknown[]): Promise<void> {
    this.injections.push(structuredClone(messages))
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.stopFailure !== undefined) throw this.stopFailure
  }

  async alive(): Promise<boolean> {
    return this.live
  }
}

interface ServiceHarness {
  readonly service: ChatService
  readonly launches: SessionLaunch[]
  readonly processes: FakeProcess[]
  readonly events: BridgeEvent[]
}

const services: ChatService[] = []

function harness(overrides: Partial<ChatServiceOptions> = {}): ServiceHarness {
  let nextId = 0
  const launches: SessionLaunch[] = []
  const processes: FakeProcess[] = []
  const events: BridgeEvent[] = []
  const options: ChatServiceOptions = {
    async start(launch) {
      launches.push(structuredClone(launch))
      const process = new FakeProcess()
      processes.push(process)
      return process
    },
    newId: () => `id-${++nextId}`,
    now: () => 1_700_000_000_999,
    requestTimeoutMs: 1_000,
    toolTimeoutMs: 2_000,
    idleTimeoutMs: 3_000,
    event: (event) => events.push(structuredClone(event)),
    ...overrides,
  }
  const service = new ChatService(options)
  services.push(service)
  return { service, launches, processes, events }
}

function request(
  messages: readonly ConversationMessage[],
  options: Partial<ChatRequest> = {},
): ChatRequest {
  return {
    model: 'claude/default',
    messages,
    tools: [],
    toolChoice: 'auto',
    generation: {},
    ...options,
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function credentials(test: ServiceHarness, index = 0): SessionLaunch {
  const launch = test.launches[index]
  if (launch === undefined) throw new Error('expected a session launch')
  return launch
}

async function startRegistered(
  test: ServiceHarness,
  chat: ChatRequest,
  signal = new AbortController().signal,
): Promise<{
  readonly completion: Promise<ChatCompletion>
  readonly launch: SessionLaunch
}> {
  const completion = test.service.complete('shared-scope', chat, signal)
  await settle()
  const launch = credentials(test, test.launches.length - 1)
  test.service.register(launch.sessionId, launch.token)
  test.service.ready(launch.sessionId, launch.token)
  await settle()
  return { completion, launch }
}

beforeEach(() => vi.useFakeTimers())

afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => service.close()))
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('ChatService', () => {
  it('never starts a process after the router has shut down', async () => {
    const test = harness()
    await test.service.close()
    await expect(
      test.service.complete(
        'scope',
        request([{ role: 'user', content: 'hello' }]),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'session_unavailable',
      message: 'router is closed',
    })
    expect(test.launches).toHaveLength(0)
  })

  it.each([
    { model: 'grok/alternate' },
    { generation: { reasoning_effort: 'low' } },
    {
      tools: [
        {
          type: 'function' as const,
          function: {
            name: 'lookup',
            parameters: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          },
        },
      ],
    },
    { toolChoice: 'none' as const },
  ])(
    'starts a distinct configured CLI when launch controls change: %j',
    async (changed) => {
      const test = harness()
      const user = { role: 'user', content: 'hello' }
      const initial = await startRegistered(test, request([user]))
      await test.service.answer(
        initial.launch.sessionId,
        initial.launch.token,
        'hello back',
      )
      const first = await initial.completion
      const next = await startRegistered(
        test,
        request(
          [user, first.choices[0].message, { role: 'user', content: 'next' }],
          changed,
        ),
      )
      expect(test.launches).toHaveLength(2)
      expect(next.launch.sessionId).not.toBe(initial.launch.sessionId)
      await test.service.answer(
        next.launch.sessionId,
        next.launch.token,
        'new configuration',
      )
      await next.completion
    },
  )

  it('removes a finished HTTP request deadline and disconnect handler before session reuse', async () => {
    const test = harness()
    const controller = new AbortController()
    const user = { role: 'user', content: 'hello' }
    const initial = await startRegistered(
      test,
      request([user]),
      controller.signal,
    )
    await vi.advanceTimersByTimeAsync(100)
    await test.service.answer(
      initial.launch.sessionId,
      initial.launch.token,
      'hello back',
    )
    const first = await initial.completion
    await vi.advanceTimersByTimeAsync(100)
    const pending = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'user', content: 'next' },
      ]),
      new AbortController().signal,
    )
    await settle()
    await vi.advanceTimersByTimeAsync(850)
    controller.abort()
    expect(test.events.filter((event) => event.type === 'closed')).toHaveLength(
      0,
    )
    await test.service.answer(
      initial.launch.sessionId,
      initial.launch.token,
      'next answer',
    )
    expect((await pending).choices[0].message['content']).toBe('next answer')
  })

  it('cancels the previous idle deadline while a reused CLI has an active turn', async () => {
    const test = harness()
    const user = { role: 'user', content: 'hello' }
    const initial = await startRegistered(test, request([user]))
    await test.service.answer(
      initial.launch.sessionId,
      initial.launch.token,
      'hello back',
    )
    const first = await initial.completion
    await vi.advanceTimersByTimeAsync(2500)
    const pending = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'user', content: 'next' },
      ]),
      new AbortController().signal,
    )
    await settle()
    await vi.advanceTimersByTimeAsync(600)
    expect(test.events.filter((event) => event.type === 'closed')).toHaveLength(
      0,
    )
    await test.service.answer(
      initial.launch.sessionId,
      initial.launch.token,
      'still active',
    )
    await pending
  })

  it('waits for a late process launch to be stopped before shutdown completes', async () => {
    const launched = Promise.withResolvers<SessionProcess>()
    const process = new FakeProcess()
    const test = harness({ start: async () => launched.promise })
    const pending = test.service.complete(
      'scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    const failure = expect(pending).rejects.toMatchObject({
      code: 'session_unavailable',
      message: 'router shutting down',
    })
    await settle()
    const closed = vi.fn()
    const closing = test.service.close().then(closed)
    await failure
    await settle()
    expect(closed).not.toHaveBeenCalled()
    launched.resolve(process)
    await closing
    expect(process.stopped).toBe(true)
  })

  it('waits for the delivered MCP tool catalog after process registration', async () => {
    const test = harness()
    const pending = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    await settle()
    const launch = credentials(test)
    expect(() => test.service.ready(launch.sessionId, 'wrong')).toThrow(
      'invalid session credentials',
    )
    expect(() => test.service.ready(launch.sessionId, launch.token)).toThrow(
      'MCP process is not registered',
    )
    test.service.register(launch.sessionId, launch.token)
    await settle()
    expect(test.processes[0]?.injections).toEqual([])
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'too early'),
    ).rejects.toThrow('prompt has not been dispatched')
    test.service.ready(launch.sessionId, launch.token)
    test.service.ready(launch.sessionId, launch.token)
    await settle()
    expect(test.processes[0]?.injections).toEqual([
      [{ role: 'user', content: 'hello' }],
    ])
    expect(test.events.filter((event) => event.type === 'ready')).toHaveLength(
      1,
    )
    await test.service.answer(launch.sessionId, launch.token, 'hello back')
    expect((await pending).choices[0]?.message['content']).toBe('hello back')
  })
  it('acknowledges MCP final text but withholds HTTP completion until the native turn ends', async () => {
    const test = harness()
    const user = { role: 'user', content: 'first' }
    const { completion, launch } = await startRegistered(test, request([user]))
    const process = test.processes[0]
    if (process === undefined) throw new Error('expected process')
    const turnEnd = Promise.withResolvers<void>()
    process.waitForTurnEnd = () => turnEnd.promise
    const received = vi.fn()
    void completion.then(received)

    await test.service.answer(launch.sessionId, launch.token, 'first answer')
    await settle()
    expect(received).not.toHaveBeenCalled()
    expect(test.events.filter((event) => event.type === 'reply')).toHaveLength(
      0,
    )
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'duplicate'),
    ).rejects.toThrow('a final answer is already pending')
    await expect(
      test.service.tool(launch.sessionId, launch.token, 'bridge_tool_0', {}),
    ).rejects.toThrow('a final answer is already pending')

    turnEnd.resolve()
    const first = await completion
    expect(first.choices[0]?.message['content']).toBe('first answer')
    const secondTurn = Promise.withResolvers<void>()
    process.waitForTurnEnd = () => secondTurn.promise
    const next = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0]!.message,
        { role: 'user', content: 'next' },
      ]),
      new AbortController().signal,
    )
    await settle()
    expect(test.launches).toHaveLength(1)
    expect(process.injections).toEqual([
      [user],
      [{ role: 'user', content: 'next' }],
    ])
    await test.service.answer(launch.sessionId, launch.token, 'next answer')
    secondTurn.resolve()
    expect((await next).choices[0]?.message['content']).toBe('next answer')
  })

  it('rejects a staged final response when the native turn barrier fails', async () => {
    const test = harness()
    const { completion, launch } = await startRegistered(
      test,
      request([{ role: 'user', content: 'hello' }]),
    )
    const process = test.processes[0]
    if (process === undefined) throw new Error('expected process')
    const turnEnd = Promise.withResolvers<void>()
    process.waitForTurnEnd = () => turnEnd.promise
    const failure = expect(completion).rejects.toThrow('native turn failed')
    await test.service.answer(launch.sessionId, launch.token, 'staged answer')
    turnEnd.reject(new Error('native turn failed'))
    await failure
    await settle()
    expect(process.stopped).toBe(true)
    expect(test.events.filter((event) => event.type === 'reply')).toHaveLength(
      0,
    )
  })

  it('does not publish staged text after request cancellation and a late native Stop', async () => {
    const test = harness()
    const controller = new AbortController()
    const { completion, launch } = await startRegistered(
      test,
      request([{ role: 'user', content: 'hello' }]),
      controller.signal,
    )
    const process = test.processes[0]
    if (process === undefined) throw new Error('expected process')
    const turnEnd = Promise.withResolvers<void>()
    process.waitForTurnEnd = () => turnEnd.promise
    const failure = expect(completion).rejects.toThrow('request disconnected')
    await test.service.answer(launch.sessionId, launch.token, 'staged answer')
    controller.abort()
    await failure
    turnEnd.resolve()
    await settle()
    expect(process.stopped).toBe(true)
    expect(test.events.filter((event) => event.type === 'reply')).toHaveLength(
      0,
    )
  })
  it('rejects a pre-dispatch stale answer and cannot apply it to a later turn', async () => {
    const alive = Promise.withResolvers<boolean>()
    const process = new FakeProcess()
    process.alive = async () => alive.promise
    let launched: SessionLaunch | undefined
    const test = harness({
      start: async (launch) => {
        launched = launch
        return process
      },
    })
    const user = { role: 'user', content: 'first' }
    const firstPending = test.service.complete(
      'shared-scope',
      request([user]),
      new AbortController().signal,
    )
    await settle()
    if (launched === undefined) throw new Error('expected launch')
    test.service.register(launched.sessionId, launched.token)
    test.service.ready(launched.sessionId, launched.token)

    await expect(
      test.service.answer(launched.sessionId, launched.token, 'stale'),
    ).rejects.toThrow('prompt has not been dispatched')
    alive.resolve(true)
    await settle()
    await test.service.answer(launched.sessionId, launched.token, 'first reply')
    const first = await firstPending
    expect(first.choices[0].message['content']).toBe('first reply')

    const secondPending = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'user', content: 'second' },
      ]),
      new AbortController().signal,
    )
    await settle()
    await test.service.answer(
      launched.sessionId,
      launched.token,
      'second reply',
    )
    await expect(secondPending).resolves.toMatchObject({
      choices: [{ message: { content: 'second reply' } }],
    })
  })

  it('holds a callback received during injection until delivery completes', async () => {
    const injection = Promise.withResolvers<void>()
    const process = new FakeProcess()
    process.inject = async (messages) => {
      process.injections.push(structuredClone(messages))
      await injection.promise
    }
    let launched: SessionLaunch | undefined
    const test = harness({
      start: async (launch) => {
        launched = launch
        return process
      },
    })
    const completion = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    await settle()
    if (launched === undefined) throw new Error('expected launch')
    test.service.register(launched.sessionId, launched.token)
    test.service.ready(launched.sessionId, launched.token)
    await settle()
    expect(process.injections).toHaveLength(1)

    let answered = false
    const answer = test.service
      .answer(launched.sessionId, launched.token, 'after injection')
      .then(() => {
        answered = true
      })
    await settle()
    expect(answered).toBe(false)
    injection.resolve()
    await answer
    expect(answered).toBe(true)
    await expect(completion).resolves.toMatchObject({
      choices: [{ message: { content: 'after injection' } }],
    })
  })

  it('starts once, returns MCP answers, and reuses exact history with only the last message', async () => {
    const test = harness()
    const user = { role: 'user', content: 'hello' }
    const { completion: firstPending, launch } = await startRegistered(
      test,
      request([user]),
    )
    expect(test.processes[0]?.injections).toEqual([[user]])
    await test.service.answer(launch.sessionId, launch.token, 'hello back')
    const first = await firstPending
    expect(first).toEqual({
      id: 'chatcmpl_id-3',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'claude/default',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'hello back' },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
    })
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'duplicate'),
    ).rejects.toThrow('session has no active request')

    const next = { role: 'user', content: 'continue' }
    const secondPending = test.service.complete(
      'shared-scope',
      request([user, first.choices[0].message, next]),
      new AbortController().signal,
    )
    await settle()
    expect(test.launches).toHaveLength(1)
    expect(test.processes[0]?.injections).toEqual([[user], [next]])
    await test.service.answer(launch.sessionId, launch.token, 'continued')
    await expect(secondPending).resolves.toMatchObject({
      choices: [
        {
          message: { role: 'assistant', content: 'continued' },
          finish_reason: 'stop',
        },
      ],
    })
    expect(test.events.map(({ type }) => type)).toEqual([
      'start',
      'registered',
      'ready',
      'inject',
      'reply',
      'continue',
      'inject',
      'reply',
    ])
  })

  it('exposes aliased tools and completes a client-executed serial tool round trip', async () => {
    const test = harness()
    const user = { role: 'user', content: 'look it up' }
    const tool = {
      type: 'function' as const,
      function: {
        name: 'lookup',
        description: 'Lookup a value',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    }
    const firstPending = test.service.complete(
      'shared-scope',
      request([user], { tools: [tool] }),
      new AbortController().signal,
    )
    await settle()
    const launch = credentials(test)
    const registration = test.service.register(launch.sessionId, launch.token)
    test.service.ready(launch.sessionId, launch.token)
    expect(registration.tools).toMatchObject([
      { name: 'bridge_reply' },
      {
        name: 'bridge_tool_0',
        description: 'lookup: Lookup a value. Executed by the API client.',
        inputSchema: tool.function.parameters,
      },
    ])
    await settle()

    const process = test.processes[0]
    if (process === undefined) throw new Error('expected process')
    const turnEnd = Promise.withResolvers<void>()
    process.waitForTurnEnd = vi.fn(() => turnEnd.promise)
    const waiting = test.service.tool(
      launch.sessionId,
      launch.token,
      'bridge_tool_0',
      { query: 'key' },
    )
    const toolCompletion = await firstPending
    expect(process.waitForTurnEnd).not.toHaveBeenCalled()
    expect(toolCompletion.choices[0]).toMatchObject({
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            type: 'function',
            function: { name: 'lookup', arguments: '{"query":"key"}' },
          },
        ],
      },
    })
    const call = toolCompletion.choices[0].message['tool_calls'] as {
      id: string
    }[]
    const toolResult = {
      role: 'tool',
      tool_call_id: call[0]!.id,
      content: [{ type: 'text', text: 'unpredictable-result' }],
    }
    const finalPending = test.service.complete(
      'shared-scope',
      request([user, toolCompletion.choices[0].message, toolResult], {
        tools: [tool],
      }),
      new AbortController().signal,
    )
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'too early'),
    ).rejects.toThrow('prompt has not been dispatched')
    await expect(waiting).resolves.toBe('unpredictable-result')
    expect(test.processes[0]?.injections).toEqual([[user]])
    await test.service.answer(launch.sessionId, launch.token, 'final result')
    expect(process.waitForTurnEnd).toHaveBeenCalledTimes(1)
    turnEnd.resolve()
    await expect(finalPending).resolves.toMatchObject({
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'final result' },
        },
      ],
    })
  })

  it('rejects unavailable tools, forbidden tools, and schema-invalid arguments', async () => {
    const tool = {
      type: 'function' as const,
      function: {
        name: 'lookup',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    }
    for (const testCase of [
      {
        name: 'bridge_tool_1',
        args: { query: 'x' },
        toolChoice: 'auto' as const,
      },
      {
        name: 'bridge_tool_0',
        args: { query: 1 },
        toolChoice: 'auto' as const,
        message:
          'tool arguments do not match the schema: $.query: expected string, got number',
      },
      {
        name: 'bridge_tool_0',
        args: {},
        toolChoice: 'auto' as const,
        message:
          'tool arguments do not match the schema: $.query: missing required property',
      },
      {
        name: 'bridge_tool_0',
        args: { query: 'x' },
        toolChoice: 'none' as const,
      },
    ]) {
      const test = harness()
      const pending = test.service.complete(
        'shared-scope',
        request([{ role: 'user', content: 'go' }], {
          tools: [tool],
          toolChoice: testCase.toolChoice,
        }),
        new AbortController().signal,
      )
      await settle()
      const launch = credentials(test)
      test.service.register(launch.sessionId, launch.token)
      test.service.ready(launch.sessionId, launch.token)
      await settle()
      await expect(
        test.service.tool(
          launch.sessionId,
          launch.token,
          testCase.name,
          testCase.args,
        ),
      ).rejects.toMatchObject({
        code: 'tool_error',
        ...(testCase.message === undefined
          ? {}
          : { message: testCase.message }),
      })
      await test.service.answer(launch.sessionId, launch.token, 'done')
      await pending
      await test.service.close()
    }
  })

  it('rejects a mismatched tool result without disturbing the pending invocation', async () => {
    const test = harness()
    const user = { role: 'user', content: 'call a tool' }
    const tool = {
      type: 'function' as const,
      function: {
        name: 'lookup',
        parameters: { type: 'object', additionalProperties: true },
      },
    }
    const { completion: firstPending, launch } = await startRegistered(
      test,
      request([user], { tools: [tool] }),
    )
    const waiting = test.service.tool(
      launch.sessionId,
      launch.token,
      'bridge_tool_0',
      {},
    )
    const first = await firstPending
    const next = test.service.complete(
      'shared-scope',
      request(
        [
          user,
          first.choices[0].message,
          { role: 'tool', tool_call_id: 'wrong', content: 'result' },
        ],
        { tools: [tool] },
      ),
      new AbortController().signal,
    )
    const nextFailure = expect(next).rejects.toMatchObject({
      code: 'invalid_request',
      param: 'messages',
    })
    await nextFailure
    expect(test.processes[0]?.stopped).toBe(false)
    expect(test.launches).toHaveLength(1)
    const calls = first.choices[0].message['tool_calls'] as { id: string }[]
    const corrected = test.service.complete(
      'shared-scope',
      request(
        [
          user,
          first.choices[0].message,
          { role: 'tool', tool_call_id: calls[0]!.id, content: 'corrected' },
        ],
        { tools: [tool] },
      ),
      new AbortController().signal,
    )
    expect(await waiting).toBe('corrected')
    await test.service.answer(launch.sessionId, launch.token, 'done')
    expect((await corrected).choices[0].message).toEqual({
      role: 'assistant',
      content: 'done',
    })
    expect(test.processes[0]?.injections).toEqual([[user]])
  })

  it('times out completion startup and retires the process', async () => {
    const test = harness()
    const pending = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    const failure = expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await settle()
    await vi.advanceTimersByTimeAsync(1_000)
    await failure
    expect(test.processes[0]?.stopped).toBe(true)
    expect(test.events.at(-1)).toMatchObject({ type: 'closed' })
  })

  it('stops a process that finishes launching after its request timed out', async () => {
    const delayed = Promise.withResolvers<SessionProcess>()
    const test = harness({ start: async () => delayed.promise })
    const pending = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    const failure = expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(1_000)
    await failure
    const process = new FakeProcess()
    delayed.resolve(process)
    await settle()
    expect(process.stopped).toBe(true)
  })

  it('rejects a tool message when no client tool call is pending', async () => {
    const test = harness()
    const user = { role: 'user', content: 'hello' }
    const { completion, launch } = await startRegistered(test, request([user]))
    await test.service.answer(launch.sessionId, launch.token, 'reply')
    const first = await completion
    const unexpected = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'tool', tool_call_id: 'unexpected', content: 'value' },
      ]),
      new AbortController().signal,
    )
    await expect(unexpected).rejects.toMatchObject({
      code: 'invalid_request',
      param: 'messages',
    })
    expect(test.processes[0]?.stopped).toBe(false)
    const continued = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'user', content: 'valid next turn' },
      ]),
      new AbortController().signal,
    )
    await settle()
    await test.service.answer(launch.sessionId, launch.token, 'still usable')
    expect((await continued).choices[0].message['content']).toBe('still usable')
    expect(test.launches).toHaveLength(1)
  })

  it('aborts an active request and rejects an already-aborted request', async () => {
    const test = harness()
    const controller = new AbortController()
    const { completion: pending } = await startRegistered(
      test,
      request([{ role: 'user', content: 'hello' }]),
      controller.signal,
    )
    const failure = expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    controller.abort()
    await failure
    expect(test.processes[0]?.stopped).toBe(true)

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      test.service.complete(
        'scope',
        request([{ role: 'user', content: 'never starts' }]),
        aborted.signal,
      ),
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(test.launches).toHaveLength(1)
  })

  it('expires idle sessions and starts a new process for the same history', async () => {
    const test = harness()
    const user = { role: 'user', content: 'hello' }
    const { completion: firstPending, launch: firstLaunch } =
      await startRegistered(test, request([user]))
    await test.service.answer(firstLaunch.sessionId, firstLaunch.token, 'reply')
    const first = await firstPending
    await vi.advanceTimersByTimeAsync(3_000)
    expect(test.processes[0]?.stopped).toBe(true)

    const next = test.service.complete(
      'shared-scope',
      request([
        user,
        first.choices[0].message,
        { role: 'user', content: 'again' },
      ]),
      new AbortController().signal,
    )
    await settle()
    expect(test.launches).toHaveLength(2)
    const second = credentials(test, 1)
    test.service.register(second.sessionId, second.token)
    test.service.ready(second.sessionId, second.token)
    await settle()
    expect(test.processes[1]?.injections[0]).toHaveLength(3)
    await test.service.answer(second.sessionId, second.token, 'new session')
    await next
  })

  it('times out pending client tools and rejects their MCP wait', async () => {
    const test = harness()
    const tool = {
      type: 'function' as const,
      function: {
        name: 'lookup',
        parameters: { type: 'object', additionalProperties: true },
      },
    }
    const { completion, launch } = await startRegistered(
      test,
      request([{ role: 'user', content: 'go' }], { tools: [tool] }),
    )
    const waiting = test.service.tool(
      launch.sessionId,
      launch.token,
      'bridge_tool_0',
      {},
    )
    await completion
    const failure = expect(waiting).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(2_000)
    await failure
    expect(test.processes[0]?.stopped).toBe(true)
  })

  it('retires the exact pending tool call when its MCP request disconnects', async () => {
    const test = harness()
    const user = { role: 'user', content: 'go' }
    const tool = {
      type: 'function' as const,
      function: {
        name: 'lookup',
        parameters: { type: 'object', additionalProperties: true },
      },
    }
    const { completion, launch } = await startRegistered(
      test,
      request([user], { tools: [tool] }),
    )
    const controller = new AbortController()
    const waiting = test.service.tool(
      launch.sessionId,
      launch.token,
      'bridge_tool_0',
      {},
      controller.signal,
    )
    const toolCompletion = await completion
    const failure = expect(waiting).rejects.toMatchObject({ code: 'cancelled' })
    controller.abort()
    await failure
    expect(test.processes[0]?.stopped).toBe(true)

    const call = toolCompletion.choices[0].message['tool_calls'] as {
      id: string
    }[]
    const history = [
      user,
      toolCompletion.choices[0].message,
      { role: 'tool', tool_call_id: call[0]!.id, content: 'late result' },
    ]
    const replay = await startRegistered(
      test,
      request(history, { tools: [tool] }),
    )
    expect(replay.launch.sessionId).not.toBe(launch.sessionId)
    expect(test.launches).toHaveLength(2)
    expect(test.processes[1]?.injections).toEqual([history])
    await test.service.answer(
      replay.launch.sessionId,
      replay.launch.token,
      'replayed result',
    )
    expect((await replay.completion).choices[0].message['content']).toBe(
      'replayed result',
    )
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'stale'),
    ).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('replays completed tool history after a router restart', async () => {
    const history = [
      { role: 'user', content: 'lookup a value' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'previous-router-call',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'previous-router-call',
        content: [{ type: 'text', text: 'historical value' }],
      },
    ]
    const test = harness()
    const { completion, launch } = await startRegistered(test, request(history))
    expect(test.processes[0]?.injections).toEqual([history])
    await test.service.answer(
      launch.sessionId,
      launch.token,
      'historical value',
    )
    const reply = await completion
    const next = { role: 'user', content: 'continue' }
    const continued = test.service.complete(
      'shared-scope',
      request([...history, reply.choices[0].message, next]),
      new AbortController().signal,
    )
    await settle()
    await test.service.answer(launch.sessionId, launch.token, 'continued')
    await continued
    expect(test.launches).toHaveLength(1)
    expect(test.processes[0]?.injections).toEqual([history, [next]])
  })

  it('replays tool history for changed settings while preserving the original pending call', async () => {
    const test = harness()
    const user = { role: 'user', content: 'lookup a value' }
    const tools = [
      {
        type: 'function' as const,
        function: {
          name: 'lookup',
          parameters: { type: 'object', additionalProperties: false },
        },
      },
    ]
    const original = await startRegistered(test, request([user], { tools }))
    const waiting = test.service.tool(
      original.launch.sessionId,
      original.launch.token,
      'bridge_tool_0',
      {},
    )
    const first = await original.completion
    const calls = first.choices[0].message['tool_calls'] as { id: string }[]
    const history = [
      user,
      first.choices[0].message,
      { role: 'tool', tool_call_id: calls[0]!.id, content: 'value' },
    ]
    const changed = await startRegistered(
      test,
      request(history, { tools, generation: { reasoning_effort: 'high' } }),
    )
    expect(changed.launch.sessionId).not.toBe(original.launch.sessionId)
    expect(changed.launch.request.generation).toEqual({
      reasoning_effort: 'high',
    })
    expect(test.processes[1]?.injections).toEqual([history])
    await test.service.answer(
      changed.launch.sessionId,
      changed.launch.token,
      'replayed',
    )
    await changed.completion
    const continued = test.service.complete(
      'shared-scope',
      request(history, { tools }),
      new AbortController().signal,
    )
    expect(await waiting).toBe('value')
    await test.service.answer(
      original.launch.sessionId,
      original.launch.token,
      'original',
    )
    expect((await continued).choices[0].message['content']).toBe('original')
    expect(test.processes[0]?.injections).toEqual([[user]])
    expect(test.launches).toHaveLength(2)
  })

  it('rejects malformed tool history before launching any process', async () => {
    const test = harness()
    await expect(
      test.service.complete(
        'shared-scope',
        request([{ role: 'tool', tool_call_id: 'orphan', content: 'value' }]),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'invalid_request', param: 'messages' })
    expect(test.launches).toEqual([])
    expect(test.events).toEqual([])
  })

  it('rejects bad MCP credentials, duplicate registration, dead processes, and inactive replies', async () => {
    const test = harness()
    const pending = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    await settle()
    const launch = credentials(test)
    expect(() => test.service.register(launch.sessionId, 'wrong')).toThrowError(
      BridgeError,
    )
    test.processes[0]!.live = false
    test.service.register(launch.sessionId, launch.token)
    test.service.ready(launch.sessionId, launch.token)
    expect(() => test.service.register(launch.sessionId, launch.token)).toThrow(
      'MCP process already registered',
    )
    await expect(pending).rejects.toMatchObject({ code: 'session_unavailable' })
    await expect(
      test.service.answer(launch.sessionId, launch.token, 'late'),
    ).rejects.toThrow('invalid session credentials')
  })

  it('closes pending sessions and reports process cleanup failures', async () => {
    const test = harness()
    const pending = test.service.complete(
      'shared-scope',
      request([{ role: 'user', content: 'hello' }]),
      new AbortController().signal,
    )
    const failure = expect(pending).rejects.toMatchObject({
      code: 'session_unavailable',
    })
    await settle()
    test.processes[0]!.stopFailure = new Error('cannot stop fixture')
    await test.service.close()
    await failure
    expect(test.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'closed' }),
        expect.objectContaining({
          type: 'cleanup_error',
          data: 'cannot stop fixture',
        }),
      ]),
    )
  })
})
