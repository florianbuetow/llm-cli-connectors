import { isDeepStrictEqual } from 'node:util'

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export interface ConversationMessage {
  readonly role: string
  readonly [key: string]: JsonValue
}

export interface ConversationRequest {
  readonly scope: string
  readonly configuration: JsonValue
  readonly messages: readonly ConversationMessage[]
}

export interface ConversationDispatch {
  readonly kind: 'start' | 'continue'
  readonly sessionId: string
  readonly messages: readonly ConversationMessage[]
  readonly complete: (reply: ConversationMessage) => void
}

export class ConversationRoutingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationRoutingError'
  }
}

interface Session {
  readonly scope: string
  readonly configuration: JsonValue
  history: readonly ConversationMessage[]
  pending: readonly ConversationMessage[] | null
}

function normalizeText(
  messages: readonly ConversationMessage[],
): readonly ConversationMessage[] {
  return messages.map((message) => {
    const content = message['content']
    if (
      !Array.isArray(content) ||
      !content.every((part: unknown) => {
        if (typeof part !== 'object' || part === null || Array.isArray(part))
          return false
        const item = part as Record<string, unknown>
        return (
          item['type'] === 'text' &&
          typeof item['text'] === 'string' &&
          Object.keys(item).every((key) => key === 'type' || key === 'text')
        )
      })
    )
      return structuredClone(message)
    return {
      ...structuredClone(message),
      content: content.map((part) => part.text as string).join(''),
    }
  })
}

/**
 * Router-owned state, independent of HTTP connections and CLI prompt contents.
 * Call reserve synchronously before any asynchronous launch or prompt injection.
 * Only confirmed MCP replies advance history. Discard failed/cancelled sessions.
 */
export class ConversationRouter {
  private readonly sessions = new Map<string, Session>()
  private readonly issuedIds = new Set<string>()

  constructor(private readonly createSessionId: () => string) {}

  reserve(request: ConversationRequest): ConversationDispatch {
    const last = request.messages.at(-1)
    if (last === undefined) {
      throw new ConversationRoutingError('messages must not be empty')
    }

    const prefix = normalizeText(request.messages.slice(0, -1))
    if (prefix.length > 0) {
      for (const [sessionId, session] of this.sessions) {
        if (
          session.pending === null &&
          session.scope === request.scope &&
          isDeepStrictEqual(session.configuration, request.configuration) &&
          isDeepStrictEqual(session.history, prefix)
        ) {
          session.pending = structuredClone(request.messages)
          const pending = session.pending
          return {
            kind: 'continue',
            sessionId,
            messages: structuredClone([last]),
            complete: (reply) => this.complete(sessionId, pending, reply),
          }
        }
      }
    }

    const sessionId = this.createSessionId()
    if (sessionId.length === 0 || this.issuedIds.has(sessionId)) {
      throw new ConversationRoutingError(
        'session ID must be nonempty and unique',
      )
    }
    this.issuedIds.add(sessionId)
    const pending = structuredClone(request.messages)
    this.sessions.set(sessionId, {
      scope: request.scope,
      configuration: structuredClone(request.configuration),
      history: [],
      pending,
    })
    return {
      kind: 'start',
      sessionId,
      messages: structuredClone(request.messages),
      complete: (reply) => this.complete(sessionId, pending, reply),
    }
  }

  private complete(
    sessionId: string,
    pending: readonly ConversationMessage[],
    reply: ConversationMessage,
  ): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.pending !== pending) {
      throw new ConversationRoutingError('session has no pending request')
    }
    if (reply.role !== 'assistant') {
      throw new ConversationRoutingError('reply must be an assistant message')
    }
    session.history = normalizeText([...session.pending, reply])
    session.pending = null
  }

  discard(sessionId: string): void {
    if (!this.sessions.delete(sessionId)) {
      throw new ConversationRoutingError('session does not exist')
    }
  }
}
