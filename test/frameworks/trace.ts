import type { BridgeEvent } from '../../src/application/complete-chat.js'

function eventsOfType(
  events: readonly BridgeEvent[],
  type: string,
): readonly BridgeEvent[] {
  return events.filter((event) => event.type === type)
}

function uniqueSessions(events: readonly BridgeEvent[]): ReadonlySet<string> {
  return new Set(events.map((event) => event.sessionId))
}

function requireCount(
  events: readonly BridgeEvent[],
  type: string,
  expected: number,
): void {
  const actual = eventsOfType(events, type).length
  if (actual !== expected) {
    throw new Error(`Expected ${expected} ${type} events, received ${actual}`)
  }
}

function verifyChatCompletionsRequests(events: readonly BridgeEvent[]): void {
  const requests = eventsOfType(events, 'http')
  if (requests.length === 0) {
    throw new Error('Framework sent no HTTP inference requests')
  }
  for (const request of requests) {
    const data = request.data as Record<string, unknown>
    const body = data['body'] as Record<string, unknown>
    if (data['path'] !== '/v1/chat/completions') {
      throw new Error(
        `Framework used unexpected endpoint ${String(data['path'])}`,
      )
    }
    if (body['stream'] === true) {
      throw new Error('Framework enabled streaming')
    }
    if ('previous_response_id' in body || 'conversation' in body) {
      throw new Error('Framework used a Responses conversation identifier')
    }
  }
}

function verifyProcesses(events: readonly BridgeEvent[], count: number): void {
  const processes = eventsOfType(events, 'process')
  requireCount(events, 'process', count)
  const pids = new Set<number>()
  for (const event of processes) {
    const identity = event.data as { pid?: unknown; tmuxSession?: unknown }
    if (
      typeof identity.pid !== 'number' ||
      !Number.isInteger(identity.pid) ||
      identity.pid <= 0 ||
      typeof identity.tmuxSession !== 'string'
    )
      throw new Error('Missing real CLI process identity')
    pids.add(identity.pid)
  }
  if (pids.size !== count)
    throw new Error('Independent CLI sessions shared a process')
  for (const event of eventsOfType(events, 'continue')) {
    if (!Array.isArray(event.data) || event.data.length !== 1)
      throw new Error('Continuation did not dispatch exactly the last message')
  }
}

function messagesFromHttp(event: BridgeEvent | undefined): unknown {
  return (event?.data as { body?: { messages?: unknown } } | undefined)?.body
    ?.messages
}

function requireStructurallyEqual(
  actual: unknown,
  expected: unknown,
  context: string,
): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${context} did not preserve the framework history exactly`)
  }
}

export function verifyCompatibilityTrace(events: readonly BridgeEvent[]): void {
  verifyChatCompletionsRequests(events)
  const requests = eventsOfType(events, 'http')
  const connections = new Set(
    requests.map(
      (event) => (event.data as Record<string, unknown>)['connectionId'],
    ),
  )
  if (connections.has(undefined) || connections.size !== requests.length)
    throw new Error(
      'Reconnection scenario did not use a fresh HTTP connection for each request',
    )
  verifyProcesses(events, 1)
  const routes = events.filter(
    (event) => event.type === 'start' || event.type === 'continue',
  )
  requireCount(routes, 'start', 1)
  if (uniqueSessions(routes).size !== 1) {
    throw new Error('Framework ordinary and tool turns used different sessions')
  }
  requireCount(events, 'inject', 5)
  requireCount(events, 'tool', 3)
  requireCount(events, 'tool_result', 3)
  if (
    eventsOfType(events, 'reply').length !== eventsOfType(events, 'http').length
  ) {
    throw new Error('Not every framework HTTP request received one MCP reply')
  }
}

function verifySharedContinuations(
  events: readonly BridgeEvent[],
  clients: number,
): void {
  requireCount(events, 'reply', eventsOfType(events, 'http').length)
  const continuations = eventsOfType(events, 'continue')
  const userContinuations = continuations.filter(
    (event) => (event.data as { role: string }[])[0]?.role === 'user',
  )
  const toolContinuations = continuations.filter(
    (event) => (event.data as { role: string }[])[0]?.role === 'tool',
  )
  if (
    userContinuations.length !== clients ||
    uniqueSessions(userContinuations).size !== clients ||
    continuations.length !== userContinuations.length + toolContinuations.length
  ) {
    throw new Error(
      'Each shared-key conversation must continue once with its next user message',
    )
  }
  requireCount(events, 'tool', toolContinuations.length)
  requireCount(events, 'tool_result', toolContinuations.length)
  for (const continuation of toolContinuations) {
    const result = (continuation.data as { tool_call_id: string }[])[0]!
    const invocation = eventsOfType(events, 'tool').find(
      (event) =>
        event.sessionId === continuation.sessionId &&
        (event.data as { callId: string }).callId === result.tool_call_id,
    )
    const delivered = eventsOfType(events, 'tool_result').find(
      (event) =>
        event.sessionId === continuation.sessionId &&
        (event.data as { tool_call_id: string }).tool_call_id ===
          result.tool_call_id,
    )
    if (invocation === undefined || delivered === undefined) {
      throw new Error(
        'Automatic tool continuation did not resolve its own session invocation',
      )
    }
    requireStructurallyEqual(delivered.data, result, 'Automatic tool result')
  }
}

export function verifySharedKeyTrace(events: readonly BridgeEvent[]): void {
  verifyChatCompletionsRequests(events)
  verifyProcesses(events, 2)
  const routes = events.filter(
    (event) => event.type === 'start' || event.type === 'continue',
  )
  requireCount(routes, 'start', 2)
  verifySharedContinuations(events, 2)
  if (uniqueSessions(routes).size !== 2) {
    throw new Error('Shared-key clients did not retain two distinct sessions')
  }
  requireCount(events, 'inject', 4)
}

export function verifyCrossFrameworkTrace(
  events: readonly BridgeEvent[],
): void {
  verifyChatCompletionsRequests(events)
  verifyProcesses(events, 3)
  const routes = events.filter(
    (event) => event.type === 'start' || event.type === 'continue',
  )
  requireCount(routes, 'start', 3)
  verifySharedContinuations(events, 3)
  if (uniqueSessions(routes).size !== 3) {
    throw new Error('Cross-framework clients did not retain distinct sessions')
  }
  requireCount(events, 'inject', 6)
}

export function verifyNonmatchingHistoryTrace(
  events: readonly BridgeEvent[],
): void {
  verifyChatCompletionsRequests(events)
  verifyProcesses(events, 4)
  requireCount(events, 'start', 4)
  requireCount(events, 'continue', 2)
  requireCount(events, 'inject', 6)
  const requests = eventsOfType(events, 'http')
  const starts = eventsOfType(events, 'start')
  const injections = eventsOfType(events, 'inject')
  requireStructurallyEqual(
    starts[1]?.data,
    messagesFromHttp(requests[2]),
    'Edited-history start',
  )
  requireStructurallyEqual(
    injections[2]?.data,
    messagesFromHttp(requests[2]),
    'Edited-history injection',
  )
  requireStructurallyEqual(
    starts[3]?.data,
    messagesFromHttp(requests[5]),
    'Shortened-history start',
  )
  requireStructurallyEqual(
    injections[5]?.data,
    messagesFromHttp(requests[5]),
    'Shortened-history injection',
  )
}

export function verifyConcurrentDuplicateHistoryTrace(
  events: readonly BridgeEvent[],
): void {
  verifyChatCompletionsRequests(events)
  verifyProcesses(events, 2)
  requireCount(events, 'start', 2)
  requireCount(events, 'continue', 3)
  requireCount(events, 'inject', 3)
  requireCount(events, 'tool', 2)
  requireCount(events, 'tool_result', 2)
  const routes = events.filter(
    (event) => event.type === 'start' || event.type === 'continue',
  )
  if (uniqueSessions(routes).size !== 2) {
    throw new Error(
      'Concurrent duplicate histories did not reserve two sessions',
    )
  }
  const secondTool = events.findLastIndex((event) => event.type === 'tool')
  const firstResult = events.findIndex((event) => event.type === 'tool_result')
  if (secondTool === -1 || firstResult === -1 || secondTool > firstResult) {
    throw new Error(
      'Concurrent duplicate histories did not hold both reservations before either result',
    )
  }
}

export function verifyUnsupportedParameterTrace(
  events: readonly BridgeEvent[],
): void {
  verifyChatCompletionsRequests(events)
  requireCount(events, 'http', 1)
  requireCount(events, 'error', 1)
  requireCount(events, 'start', 0)
  requireCount(events, 'process', 0)
  const request = eventsOfType(events, 'http')[0]
  const body = (request?.data as { body?: Record<string, unknown> } | undefined)
    ?.body
  if (body?.['frequency_penalty'] !== 0.25) {
    throw new Error('Framework did not serialize frequency_penalty')
  }
}

export function verifyToolReplayAfterRetirementTrace(
  events: readonly BridgeEvent[],
): void {
  verifyChatCompletionsRequests(events)
  verifyProcesses(events, 2)
  requireCount(events, 'start', 2)
  requireCount(events, 'continue', 0)
  requireCount(events, 'inject', 2)
  requireCount(events, 'tool', 1)
  requireCount(events, 'tool_result', 0)
  requireCount(events, 'reply', 2)
  const starts = eventsOfType(events, 'start')
  const sessions = uniqueSessions(starts)
  const closures = eventsOfType(events, 'closed').filter((event) =>
    sessions.has(event.sessionId),
  )
  if (
    sessions.size !== 2 ||
    closures.length !== 1 ||
    closures[0]?.sessionId !== starts[0]?.sessionId ||
    events.indexOf(closures[0]!) >= events.indexOf(starts[1]!)
  ) {
    throw new Error(
      'The original replay session must close before its replacement starts',
    )
  }
  const replay = starts[1]?.data
  if (!Array.isArray(replay) || replay.at(-1)?.role !== 'tool') {
    throw new Error(
      'Retired tool replay did not start from a final tool message',
    )
  }
  const requests = eventsOfType(events, 'http')
  const injections = eventsOfType(events, 'inject')
  requireStructurallyEqual(
    replay,
    messagesFromHttp(requests[1]),
    'Tool-result replay start',
  )
  requireStructurallyEqual(
    injections[1]?.data,
    messagesFromHttp(requests[1]),
    'Tool-result replay injection',
  )
}
