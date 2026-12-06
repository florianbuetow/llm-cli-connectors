import {
  BridgeError,
  messageText,
  validateToolHistory,
  type ChatCompletion,
  type ChatRequest,
  type FunctionTool,
} from '../domain/chat-completion.js'
import {
  ConversationRouter,
  type ConversationDispatch,
  type ConversationMessage,
  type JsonValue,
} from '../domain/conversation-router.js'
import { schemaMismatch } from '../domain/tool-schema.js'

export interface SessionProcess {
  readonly mcpAfterPrompt?: boolean
  readonly mcpBootstrap?: readonly unknown[]
  waitForTurnEnd?(): Promise<void>
  inject(messages: readonly unknown[]): Promise<void>
  stop(): Promise<void>
  alive(): Promise<boolean>
}

export interface SessionLaunch {
  readonly sessionId: string
  readonly token: string
  readonly request: ChatRequest
}

export interface BridgeEvent {
  readonly type: string
  readonly sessionId: string
  readonly data: unknown
}

export interface ChatServiceOptions {
  readonly start: (launch: SessionLaunch) => Promise<SessionProcess>
  readonly newId: () => string
  readonly now: () => number
  readonly requestTimeoutMs: number
  readonly toolTimeoutMs: number
  readonly idleTimeoutMs: number
  readonly event: (event: BridgeEvent) => void
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

interface Active {
  readonly dispatch: ConversationDispatch
  readonly request: ChatRequest
  readonly response: ReturnType<typeof deferred<ChatCompletion>>
  readonly delivered: ReturnType<typeof deferred<void>>
  phase: 'pending' | 'injecting' | 'ready' | 'finishing'
}

interface ToolWait {
  readonly callId: string
  readonly result: ReturnType<typeof deferred<string>>
  readonly timer: ReturnType<typeof setTimeout>
}

interface Session {
  readonly id: string
  readonly token: string
  readonly tools: readonly FunctionTool[]
  readonly ready: ReturnType<typeof deferred<void>>
  process: SessionProcess | null
  active: Active | null
  tool: ToolWait | null
  idleTimer: ReturnType<typeof setTimeout> | null
  registered: boolean
  catalogReady: boolean
}

export class ChatService {
  private readonly routes: ConversationRouter
  private readonly sessions = new Map<string, Session>()
  private readonly stopped = new Set<Promise<void>>()
  private readonly deliveries = new Set<Promise<void>>()
  private closed = false

  constructor(private readonly options: ChatServiceOptions) {
    this.routes = new ConversationRouter(options.newId)
  }

  async complete(
    scope: string,
    request: ChatRequest,
    signal: AbortSignal,
  ): Promise<ChatCompletion> {
    if (this.closed)
      throw new BridgeError('session_unavailable', 'router is closed', null)
    if (signal.aborted)
      throw new BridgeError('cancelled', 'request cancelled', null)
    validateToolHistory(request.messages)
    const dispatch = this.routes.reserve({
      scope,
      configuration: {
        model: request.model,
        generation: request.generation,
        tools: request.tools as unknown as JsonValue,
        toolChoice: request.toolChoice,
      },
      messages: request.messages,
    })
    const response = deferred<ChatCompletion>()
    const active: Active = {
      dispatch,
      request,
      response,
      delivered: deferred<void>(),
      phase: 'pending',
    }
    let session: Session
    if (dispatch.kind === 'start') {
      session = {
        id: dispatch.sessionId,
        token: this.options.newId(),
        tools: request.tools,
        ready: deferred<void>(),
        process: null,
        active,
        tool: null,
        idleTimer: null,
        registered: false,
        catalogReady: false,
      }
      this.sessions.set(session.id, session)
      this.options.event({
        type: 'start',
        sessionId: session.id,
        data: request.messages,
      })
    } else {
      const existing = this.sessions.get(dispatch.sessionId)
      if (existing === undefined)
        throw new BridgeError(
          'session_unavailable',
          'session is no longer available',
          null,
        )
      session = existing
      if (session.idleTimer !== null) clearTimeout(session.idleTimer)
      session.idleTimer = null
      session.active = active
      this.options.event({
        type: 'continue',
        sessionId: session.id,
        data: dispatch.messages,
      })
    }
    const fail = (error: unknown) => this.fail(session, error)
    const timer = setTimeout(
      () => fail(new BridgeError('timeout', 'completion timed out', null)),
      this.options.requestTimeoutMs,
    )
    const abort = () =>
      fail(new BridgeError('cancelled', 'request disconnected', null))
    signal.addEventListener('abort', abort, { once: true })
    const delivery = this.deliver(session, dispatch).catch(fail)
    this.deliveries.add(delivery)
    void delivery.finally(() => this.deliveries.delete(delivery))
    try {
      return await response.promise
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  register(id: string, token: string): { tools: readonly unknown[] } {
    const session = this.authenticate(id, token)
    if (session.registered)
      throw new BridgeError('conflict', 'MCP process already registered', null)
    session.registered = true
    this.options.event({ type: 'registered', sessionId: id, data: null })
    return {
      tools: [
        {
          name: 'bridge_reply',
          description:
            'Return the complete final answer to the API client. Always call this instead of printing your answer.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
        },
        ...session.tools.map((tool, index) => ({
          name: `bridge_tool_${index}`,
          description: `${tool.function.name}: ${tool.function.description === undefined ? tool.function.name : tool.function.description}. Executed by the API client.`,
          inputSchema: tool.function.parameters,
        })),
      ],
    }
  }

  ready(id: string, token: string): void {
    const session = this.authenticate(id, token)
    if (!session.registered)
      throw new BridgeError('conflict', 'MCP process is not registered', null)
    if (session.catalogReady) return
    session.catalogReady = true
    session.ready.resolve()
    this.options.event({ type: 'ready', sessionId: id, data: null })
  }

  async answer(id: string, token: string, text: string): Promise<void> {
    const session = this.authenticate(id, token)
    const active = await this.callbackActive(session)
    this.checkCallback(session, active)
    if (session.tool !== null)
      throw new BridgeError('conflict', 'a tool result is still pending', null)
    if (session.process?.waitForTurnEnd !== undefined) {
      active.phase = 'finishing'
      const completion = session.process
        .waitForTurnEnd()
        .then(() => {
          if (this.sessions.get(id) === session && session.active === active) {
            this.respond(session, { role: 'assistant', content: text }, 'stop')
          }
        })
        .catch((error: unknown) => this.fail(session, error))
      this.deliveries.add(completion)
      void completion.finally(() => this.deliveries.delete(completion))
      return
    }
    this.respond(session, { role: 'assistant', content: text }, 'stop')
  }

  async tool(
    id: string,
    token: string,
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const session = this.authenticate(id, token)
    const active = await this.callbackActive(session)
    this.checkCallback(session, active)
    if (signal?.aborted)
      throw new BridgeError('cancelled', 'MCP call cancelled', null)
    if (session.tool !== null)
      throw new BridgeError(
        'conflict',
        'only one pending tool call is supported',
        null,
      )
    const index = session.tools.findIndex(
      (_, position) => name === `bridge_tool_${position}`,
    )
    const tool = session.tools[index]
    if (tool === undefined || active.request.toolChoice === 'none')
      throw new BridgeError(
        'tool_error',
        'tool is not available for this request',
        null,
      )
    const mismatch = schemaMismatch(tool.function.parameters, args)
    if (mismatch !== null)
      throw new BridgeError(
        'tool_error',
        `tool arguments do not match the schema: ${mismatch}`,
        null,
      )
    const callId = `call_${this.options.newId()}`
    const result = deferred<string>()
    const timer = setTimeout(
      () =>
        this.fail(
          session,
          new BridgeError('timeout', 'client tool result timed out', null),
        ),
      this.options.toolTimeoutMs,
    )
    session.tool = { callId, result, timer }
    const abort = () => {
      if (session.tool?.result === result)
        this.fail(
          session,
          new BridgeError('cancelled', 'MCP tool call disconnected', null),
        )
    }
    signal?.addEventListener('abort', abort, { once: true })
    this.respond(
      session,
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: tool.function.name,
              arguments: JSON.stringify(args),
            },
          },
        ],
      },
      'tool_calls',
    )
    this.options.event({
      type: 'tool',
      sessionId: id,
      data: { callId, name: tool.function.name, arguments: args },
    })
    try {
      return await result.promise
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const session of [...this.sessions.values()])
      this.fail(
        session,
        new BridgeError('session_unavailable', 'router shutting down', null),
      )
    await Promise.all([...this.deliveries])
    await Promise.all([...this.stopped])
  }

  private async deliver(
    session: Session,
    dispatch: ConversationDispatch,
  ): Promise<void> {
    const active = this.requireActive(session)
    if (dispatch.kind === 'start') {
      const process = await this.options.start({
        sessionId: session.id,
        token: session.token,
        request: active.request,
      })
      session.process = process
      if (!this.sessions.has(session.id)) {
        await process.stop()
        return
      }
      if (process.mcpBootstrap !== undefined) {
        this.options.event({
          type: 'bootstrap',
          sessionId: session.id,
          data: null,
        })
        await process.inject(process.mcpBootstrap)
        await session.ready.promise
        await process.waitForTurnEnd?.()
      } else if (process.mcpAfterPrompt !== true) {
        await session.ready.promise
      }
    }
    if (!this.sessions.has(session.id)) return
    if (session.process === null || !(await session.process.alive()))
      throw new BridgeError(
        'session_unavailable',
        'CLI process has exited',
        null,
      )
    const last = active.request.messages.at(-1)
    if (session.tool !== null) {
      if (last?.role !== 'tool' || last['tool_call_id'] !== session.tool.callId)
        throw new BridgeError(
          'invalid_request',
          'expected the matching tool result',
          'messages',
        )
      const waiting = session.tool
      session.tool = null
      clearTimeout(waiting.timer)
      active.phase = 'ready'
      active.delivered.resolve()
      waiting.result.resolve(messageText(last))
      this.options.event({
        type: 'tool_result',
        sessionId: session.id,
        data: last,
      })
    } else {
      if (last?.role === 'tool' && dispatch.kind === 'continue')
        throw new BridgeError(
          'invalid_request',
          'no matching pending tool call',
          'messages',
        )
      this.options.event({
        type: 'inject',
        sessionId: session.id,
        data: dispatch.messages,
      })
      active.phase = 'injecting'
      await session.process.inject(dispatch.messages)
      active.phase = 'ready'
      active.delivered.resolve()
    }
  }

  private respond(
    session: Session,
    message: ConversationMessage,
    finishReason: 'stop' | 'tool_calls',
  ): void {
    const active = this.requireActive(session)
    active.dispatch.complete(message)
    session.active = null
    const completion: ChatCompletion = {
      id: `chatcmpl_${this.options.newId()}`,
      object: 'chat.completion',
      created: Math.floor(this.options.now() / 1000),
      model: active.request.model,
      choices: [
        { index: 0, message, finish_reason: finishReason, logprobs: null },
      ],
    }
    this.options.event({ type: 'reply', sessionId: session.id, data: message })
    active.response.resolve(completion)
    if (session.tool === null)
      session.idleTimer = setTimeout(
        () =>
          this.fail(
            session,
            new BridgeError('session_unavailable', 'session expired', null),
          ),
        this.options.idleTimeoutMs,
      )
  }

  private authenticate(id: string, token: string): Session {
    const session = this.sessions.get(id)
    if (session === undefined || session.token !== token)
      throw new BridgeError('unauthorized', 'invalid session credentials', null)
    return session
  }

  private requireActive(session: Session): Active {
    if (session.active === null)
      throw new BridgeError('conflict', 'session has no active request', null)
    return session.active
  }

  private async callbackActive(session: Session): Promise<Active> {
    const active = this.requireActive(session)
    if (active.phase === 'pending')
      throw new BridgeError('conflict', 'prompt has not been dispatched', null)
    await active.delivered.promise
    return active
  }

  private checkCallback(session: Session, active: Active): void {
    if (this.sessions.get(session.id) !== session || session.active !== active)
      throw new BridgeError(
        'conflict',
        'callback reservation is no longer active',
        null,
      )
    if (active.phase === 'finishing')
      throw new BridgeError(
        'conflict',
        'a final answer is already pending',
        null,
      )
  }

  private fail(session: Session, error: unknown): void {
    if (!this.sessions.delete(session.id)) return
    this.routes.discard(session.id)
    session.ready.resolve()
    if (session.idleTimer !== null) clearTimeout(session.idleTimer)
    if (session.tool !== null) {
      clearTimeout(session.tool.timer)
      session.tool.result.reject(error)
    }
    session.active?.response.reject(error)
    session.active?.delivered.resolve()
    this.options.event({
      type: 'closed',
      sessionId: session.id,
      data: error instanceof Error ? error.message : String(error),
    })
    if (session.process !== null) {
      const stop = session.process.stop().catch((failure: unknown) => {
        this.options.event({
          type: 'cleanup_error',
          sessionId: session.id,
          data: failure instanceof Error ? failure.message : String(failure),
        })
      })
      this.stopped.add(stop)
      void stop.finally(() => this.stopped.delete(stop))
    }
  }
}
