import { describe, expect, it } from 'vitest'
import { ChatService } from '../../src/application/complete-chat.js'
import { parseChatRequest } from '../../src/application/parse-chat-request.js'

describe('CLI with lazy MCP initialization', () => {
  it.each([false, true])(
    'bootstraps registration before injecting the first client turn (native barrier: %s)',
    async (nativeBarrier) => {
      const injected: unknown[] = []
      const events: string[] = []
      const callbacks: Promise<void>[] = []
      let registrations = 0
      let starts = 0
      let ids = 0
      const service: ChatService = new ChatService({
        newId: () => String(++ids),
        now: Date.now,
        requestTimeoutMs: 1000,
        toolTimeoutMs: 1000,
        idleTimeoutMs: 10000,
        event: (event) => events.push(event.type),
        start: async (launch) => {
          starts++
          return {
            ...(nativeBarrier
              ? {
                  waitForTurnEnd: async () => {
                    events.push('native_stop')
                  },
                }
              : {}),
            mcpBootstrap: [
              { role: 'user', content: 'initialize MCP in the terminal' },
            ],
            alive: async () => true,
            stop: async () => {
              injected.push('stopped')
            },
            inject: async (messages) => {
              injected.push(messages)
              if (registrations === 0) {
                service.register(launch.sessionId, launch.token)
                service.ready(launch.sessionId, launch.token)
                registrations++
                return
              }
              callbacks.push(
                service.answer(launch.sessionId, launch.token, 'answer'),
              )
            },
          }
        },
      })
      try {
        const initial = { role: 'user', content: 'first' }
        const first = await service.complete(
          'scope',
          parseChatRequest({ model: 'agy', messages: [initial] }),
          new AbortController().signal,
        )
        const next = { role: 'user', content: 'second' }
        await service.complete(
          'scope',
          parseChatRequest({
            model: 'agy',
            messages: [initial, first.choices[0].message, next],
          }),
          new AbortController().signal,
        )
        await Promise.all(callbacks)
        expect(starts).toBe(1)
        expect(registrations).toBe(1)
        expect(events.indexOf('bootstrap')).toBeLessThan(
          events.indexOf('registered'),
        )
        expect(events.indexOf('registered')).toBeLessThan(
          events.indexOf('inject'),
        )
        if (nativeBarrier) {
          expect(events.indexOf('registered')).toBeLessThan(
            events.indexOf('native_stop'),
          )
          expect(events.indexOf('native_stop')).toBeLessThan(
            events.indexOf('inject'),
          )
          expect(
            events.filter((event) => event === 'native_stop'),
          ).toHaveLength(3)
        }
        expect(injected).toEqual([
          [{ role: 'user', content: 'initialize MCP in the terminal' }],
          [initial],
          [next],
        ])
      } finally {
        await service.close()
      }
    },
  )
})
