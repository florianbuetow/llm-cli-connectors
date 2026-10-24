import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

import type {
  FrameworkClientFactory,
  FrameworkClientOptions,
  FrameworkClientRegistration,
} from './client.js'

export interface CompatibilityScenarioResult {
  readonly ordinaryReplies: readonly [string, string, string]
  readonly toolReply: string
  readonly serialToolReply: string
  readonly toolValues: readonly string[]
}

export interface SharedKeyScenarioResult {
  readonly atlasReply: string
  readonly borealisReply: string
}

export interface CrossFrameworkScenarioResult {
  readonly replies: Readonly<Record<string, string>>
}

export interface NonmatchingHistoryScenarioResult {
  readonly editedReply: string
  readonly shortenedReply: string
}

export interface ConcurrentDuplicateHistoryScenarioResult {
  readonly replies: readonly [string, string]
}

export interface FailureScenarioResult {
  readonly error: string
  readonly requests: number
}

export interface ToolReplayScenarioResult {
  readonly reply: string
  readonly value: string
}

function requireTextContains(
  actual: string,
  expected: string,
  context: string,
): void {
  if (!actual.toLowerCase().includes(expected.toLowerCase())) {
    throw new Error(`${context} did not contain ${JSON.stringify(expected)}`)
  }
}

function createToolValues(): readonly [string, string, string] {
  return [
    `tool-value-${randomUUID()}`,
    `tool-value-${randomUUID()}`,
    `tool-value-${randomUUID()}`,
  ]
}

function requireToolExecutions(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new Error(
      `Expected ${expected} total tool executions, received ${actual}`,
    )
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function requireFailure(operation: Promise<unknown>): Promise<string> {
  try {
    await operation
  } catch (error) {
    return errorMessage(error)
  }
  throw new Error('Framework operation unexpectedly succeeded')
}

export async function runCompatibilityScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<CompatibilityScenarioResult> {
  const toolValues = createToolValues()
  let toolIndex = 0
  const client = await factory({
    ...options,
    tool: async () => {
      const value = toolValues[toolIndex]
      if (value === undefined) {
        throw new Error(
          'Framework executed get_test_value more than three times',
        )
      }
      toolIndex += 1
      return value
    },
  })

  try {
    const first = await client.turn('Remember the project codename Atlas.')
    if (first.length === 0) {
      throw new Error('Framework returned an empty first reply')
    }

    const second = await client.turn('What project codename did I give you?')
    requireTextContains(second, 'Atlas', 'Second ordinary reply')

    const third = await client.turn('Repeat the project codename.')
    requireTextContains(third, 'Atlas', 'Third ordinary reply')

    const toolReply = await client.turn(
      'Call get_test_value once and return its result exactly.',
    )
    requireTextContains(toolReply, toolValues[0], 'Single-tool reply')
    requireToolExecutions(toolIndex, 1)

    const serialToolReply = await client.turn(
      'Call get_test_value twice, one call at a time, then return both results.',
    )
    requireTextContains(serialToolReply, toolValues[1], 'Serial-tool reply')
    requireTextContains(serialToolReply, toolValues[2], 'Serial-tool reply')
    requireToolExecutions(toolIndex, 3)

    return {
      ordinaryReplies: [first, second, third],
      toolReply,
      serialToolReply,
      toolValues,
    }
  } finally {
    await client.close()
  }
}

export async function runSharedKeyScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<SharedKeyScenarioResult> {
  const clients = await Promise.all([
    factory({ ...options, tool: async () => 'unused-atlas-tool' }),
    factory({ ...options, tool: async () => 'unused-borealis-tool' }),
  ])
  const atlas = clients[0]
  const borealis = clients[1]

  try {
    await atlas.turn('Remember the project codename Atlas.')
    await borealis.turn('Remember the project codename Borealis.')
    const atlasReply = await atlas.turn('What project codename did I give you?')
    const borealisReply = await borealis.turn(
      'What project codename did I give you?',
    )
    requireTextContains(atlasReply, 'Atlas', 'Atlas client reply')
    requireTextContains(borealisReply, 'Borealis', 'Borealis client reply')
    return { atlasReply, borealisReply }
  } finally {
    await Promise.all(clients.map(async (client) => client.close()))
  }
}

export async function runCrossFrameworkSharedKeyScenario(
  registrations: readonly FrameworkClientRegistration[],
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<CrossFrameworkScenarioResult> {
  const codenames = ['Atlas', 'Borealis', 'Cygnus'] as const
  if (registrations.length !== codenames.length) {
    throw new Error(
      'Cross-framework scenario requires exactly three frameworks',
    )
  }
  const clients = await Promise.all(
    registrations.map(async (registration) =>
      registration.create({ ...options, tool: async () => 'unused-tool' }),
    ),
  )

  try {
    for (const [index, client] of clients.entries()) {
      const codename = codenames[index]
      if (codename === undefined) {
        throw new Error('Missing cross-framework codename')
      }
      await client.turn(`Remember the project codename ${codename}.`)
    }

    const replies: Record<string, string> = {}
    for (const [index, client] of clients.entries()) {
      const registration = registrations[index]
      const codename = codenames[index]
      if (registration === undefined || codename === undefined) {
        throw new Error('Missing cross-framework client registration')
      }
      const reply = await client.turn('What project codename did I give you?')
      requireTextContains(reply, codename, `${registration.name} reply`)
      replies[registration.name] = reply
    }
    return { replies }
  } finally {
    await Promise.all(clients.map(async (client) => client.close()))
  }
}

export async function runNonmatchingHistoryScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<NonmatchingHistoryScenarioResult> {
  const edited = await factory({ ...options, tool: async () => 'unused' })
  const shortened = await factory({ ...options, tool: async () => 'unused' })
  try {
    await edited.turn('Remember the project codename Atlas.')
    await edited.turn('What project codename did I give you?')
    await edited.editFirstUser('Remember the project codename Borealis.')
    const editedReply = await edited.turn(
      'What project codename did I give you after the edit?',
    )
    requireTextContains(editedReply, 'Borealis', 'Edited-history reply')

    await shortened.turn('Remember the project codename Cygnus.')
    await shortened.turn('What project codename did I give you?')
    await shortened.shortenLastExchange()
    const shortenedReply = await shortened.turn(
      'What project codename remains in this shorter history?',
    )
    requireTextContains(shortenedReply, 'Cygnus', 'Shortened-history reply')
    return { editedReply, shortenedReply }
  } finally {
    await Promise.all([edited.close(), shortened.close()])
  }
}

export async function runConcurrentDuplicateHistoryScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<ConcurrentDuplicateHistoryScenarioResult> {
  const concurrentValue = `concurrent-tool-value-${randomUUID()}`
  const bothEntered = Promise.withResolvers<void>()
  let entered = 0
  const concurrentTool = async () => {
    entered += 1
    if (entered === 2) bothEntered.resolve()
    await bothEntered.promise
    return concurrentValue
  }
  const source = await factory({ ...options, tool: async () => 'unused' })
  const first = await factory({ ...options, tool: concurrentTool })
  const second = await factory({ ...options, tool: concurrentTool })
  try {
    await source.turn('Remember the project codename Atlas.')
    const history = await source.snapshotHistory()
    if (history.length !== 2) {
      throw new Error(
        `Expected one framework exchange in snapshot, received ${history.length} messages`,
      )
    }
    await Promise.all([
      first.replaceHistory(history),
      second.replaceHistory(history),
    ])
    const guardedTurn = async (
      label: string,
      operation: Promise<string>,
    ): Promise<string> => {
      try {
        const reply = await operation
        if (entered < 2) {
          throw new Error(
            `${label} completed before both duplicate-history tools executed`,
          )
        }
        return reply
      } catch (error) {
        bothEntered.resolve()
        throw error
      }
    }
    const prompt = 'Call get_test_value once and return its result exactly.'
    const replies = await Promise.all([
      guardedTurn('First framework client', first.turn(prompt)),
      guardedTurn('Second framework client', second.turn(prompt)),
    ])
    for (const reply of replies) {
      requireTextContains(
        reply,
        concurrentValue,
        'Concurrent duplicate-history reply',
      )
    }
    return { replies }
  } finally {
    bothEntered.resolve()
    await Promise.all([source.close(), first.close(), second.close()])
  }
}

export async function runUnsupportedParameterScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
): Promise<FailureScenarioResult> {
  const client = await factory({
    ...options,
    tool: async () => 'unused',
    unsupportedParameter: true,
  })
  try {
    const error = await requireFailure(
      client.turn('This request must reject frequency_penalty.'),
    )
    return { error, requests: 1 }
  } finally {
    await client.close()
  }
}

export async function runBackendFailureScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'baseUrl' | 'tool'>,
): Promise<FailureScenarioResult> {
  let requests = 0
  const paths: (string | undefined)[] = []
  const server = createServer((request, response) => {
    requests += 1
    paths.push(request.url)
    request.resume()
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        error: {
          message: 'forced single-attempt backend failure',
          type: 'server_error',
          code: 'forced_failure',
        },
      }),
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Failure server did not expose a TCP port')
  }
  let client: Awaited<ReturnType<FrameworkClientFactory>> | undefined
  try {
    client = await factory({
      ...options,
      baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      tool: async () => 'unused',
    })
    const error = await requireFailure(
      client.turn('Surface this backend failure without retrying.'),
    )
    if (requests !== 1) {
      throw new Error(
        `Framework retried a failed request: expected 1 attempt, received ${requests}`,
      )
    }
    if (paths[0] !== '/v1/chat/completions') {
      throw new Error(
        `Framework used unexpected failure endpoint ${String(paths[0])}`,
      )
    }
    return { error, requests }
  } finally {
    await client?.close()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    })
  }
}

export async function runToolReplayAfterRetirementScenario(
  factory: FrameworkClientFactory,
  options: Omit<FrameworkClientOptions, 'tool'>,
  retireSession: (sessionId: string) => Promise<void>,
  events: readonly { readonly type: string; readonly sessionId: string }[],
): Promise<ToolReplayScenarioResult> {
  const value = `replayed-tool-value-${randomUUID()}`
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<string>()
  let toolEntered = false
  let releaseSettled = false
  const client = await factory({
    ...options,
    tool: async () => {
      toolEntered = true
      entered.resolve()
      return await release.promise
    },
  })
  const start = events.length
  const turn = client.turn(
    'Call get_test_value once and return its result exactly.',
  )
  try {
    await Promise.race([
      entered.promise,
      turn.then(
        () => {
          throw new Error('Framework completed without executing the tool')
        },
        (error: unknown) => {
          throw error
        },
      ),
    ])
    const sessionId = events
      .slice(start)
      .find((event) => event.type === 'tool')?.sessionId
    if (sessionId === undefined) {
      throw new Error(
        'Framework tool callback began without a bridge tool event',
      )
    }
    try {
      await retireSession(sessionId)
      releaseSettled = true
      release.resolve(value)
    } catch (error) {
      releaseSettled = true
      release.reject(error)
      throw error
    }
    const reply = await turn
    requireTextContains(reply, value, 'Tool-result replay reply')
    return { reply, value }
  } finally {
    if (toolEntered && !releaseSettled) {
      release.reject(new Error('Tool-result replay scenario ended'))
    }
    await turn.catch(() => undefined)
    await client.close()
  }
}
