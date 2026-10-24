import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import type {
  FrameworkClient,
  FrameworkClientOptions,
  FrameworkHistoryMessage,
} from './client.js'

type FrameworkName = 'langchain' | 'ai-sdk' | 'mastra'

interface RunnerReply {
  readonly id: number
  readonly ok: boolean
  readonly event?: 'tool'
  readonly toolRequestId?: number
  readonly text?: string
  readonly error?: string
  readonly history?: readonly FrameworkHistoryMessage[]
}

interface PendingReply {
  readonly resolve: (reply: RunnerReply) => void
  readonly reject: (error: Error) => void
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

export async function createFrameworkProcessClient(
  framework: FrameworkName,
  options: FrameworkClientOptions,
): Promise<FrameworkClient> {
  const runner = fileURLToPath(
    new URL('./framework-runner.mjs', import.meta.url),
  )
  const child = spawn(process.execPath, [runner], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map<number, PendingReply>()
  let nextId = 1
  let stdout = ''
  let stderr = ''
  let closed = false

  function rejectPending(error: Error): void {
    for (const pendingReply of pending.values()) {
      pendingReply.reject(error)
    }
    pending.clear()
  }

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk
    for (;;) {
      const newline = stdout.indexOf('\n')
      if (newline === -1) {
        break
      }
      const line = stdout.slice(0, newline)
      stdout = stdout.slice(newline + 1)
      let reply: RunnerReply
      try {
        reply = JSON.parse(line) as RunnerReply
      } catch (error) {
        rejectPending(
          new Error(
            `Framework runner returned invalid JSON: ${errorMessage(error)}`,
          ),
        )
        continue
      }
      if (reply.event === 'tool' && reply.toolRequestId !== undefined) {
        const toolReplyId = nextId
        nextId += 1
        void options
          .tool()
          .then((value) => {
            child.stdin.write(
              `${JSON.stringify({
                id: toolReplyId,
                command: 'tool_result',
                toolRequestId: reply.toolRequestId,
                value,
              })}\n`,
            )
          })
          .catch((error: unknown) => {
            child.stdin.write(
              `${JSON.stringify({
                id: toolReplyId,
                command: 'tool_error',
                toolRequestId: reply.toolRequestId,
                error: errorMessage(error),
              })}\n`,
            )
          })
        continue
      }
      const pendingReply = pending.get(reply.id)
      if (pendingReply !== undefined) {
        pending.delete(reply.id)
        pendingReply.resolve(reply)
      }
    }
  })
  child.on('exit', (code, signal) => {
    const detail = stderr.trim()
    rejectPending(
      new Error(
        `Framework runner exited (${String(code ?? signal)})${detail.length > 0 ? `: ${detail}` : ''}`,
      ),
    )
  })
  child.on('error', rejectPending)

  async function request(
    command: Record<string, unknown>,
  ): Promise<RunnerReply> {
    if (closed) {
      throw new Error('Framework client is closed')
    }
    const id = nextId
    nextId += 1
    const reply = new Promise<RunnerReply>((resolve, reject) => {
      pending.set(id, { resolve, reject })
    })
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`)
    const result = await reply
    if (!result.ok) {
      throw new Error(
        result.error ?? 'Framework runner failed without an error',
      )
    }
    return result
  }

  try {
    await request({
      command: 'initialize',
      framework,
      baseUrl: options.baseUrl,
      model: options.model,
      apiKey: options.apiKey,
      unsupportedParameter: options.unsupportedParameter,
    })
  } catch (error) {
    closed = true
    child.stdin.end()
    child.kill()
    throw error
  }

  return {
    async turn(text: string): Promise<string> {
      const result = await request({ command: 'turn', text })
      if (result.text === undefined) {
        throw new Error('Framework runner returned no text')
      }
      return result.text
    },
    async editFirstUser(text: string): Promise<void> {
      await request({ command: 'edit_first_user', text })
    },
    async shortenLastExchange(): Promise<void> {
      await request({ command: 'shorten_last_exchange' })
    },
    async snapshotHistory(): Promise<readonly FrameworkHistoryMessage[]> {
      const result = await request({ command: 'snapshot_history' })
      if (result.history === undefined) {
        throw new Error('Framework runner returned no history')
      }
      return result.history
    },
    async replaceHistory(
      history: readonly FrameworkHistoryMessage[],
    ): Promise<void> {
      await request({ command: 'replace_history', history })
    },
    async close(): Promise<void> {
      if (closed) {
        return
      }
      try {
        await request({ command: 'close' })
      } finally {
        closed = true
        child.stdin.end()
      }
    },
  }
}
