import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  ConversationRouter,
  type ConversationMessage,
} from '../../src/domain/conversation-router.js'

describe('conversation routing properties', () => {
  it('keeps every exact continuation in one session and dispatches only its last message', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.string(), fc.string()), {
          minLength: 1,
          maxLength: 20,
        }),
        (turns) => {
          let id = 0
          const routes = new ConversationRouter(() => String(++id))
          const history: ConversationMessage[] = []
          for (const [input, output] of turns) {
            const message = { role: 'user', content: input }
            const reply = { role: 'assistant', content: output }
            history.push(message)
            const result = routes.reserve({
              scope: 'owner',
              configuration: { model: 'test' },
              messages: history,
            })
            expect(result.sessionId).toBe('1')
            expect(result.messages).toEqual([message])
            result.complete(reply)
            history.push(reply)
          }
          expect(id).toBe(1)
        },
      ),
      { numRuns: 1000 },
    )
  }, 15000)

  it('never uses a partial prefix match for additional or missing turns', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { minLength: 1, maxLength: 20 }),
        fc.string(),
        (texts, next) => {
          let id = 0
          const routes = new ConversationRouter(() => String(++id))
          const history = texts.map((content) => ({ role: 'user', content }))
          const request = {
            scope: 'owner',
            configuration: null,
            messages: history,
          }
          const first = routes.reserve(request)
          const reply = { role: 'assistant', content: next }
          first.complete(reply)
          const shorter = routes.reserve({
            ...request,
            messages: [...history, { role: 'user', content: next }],
          })
          const longer = routes.reserve({
            ...request,
            messages: [
              ...history,
              reply,
              reply,
              { role: 'user', content: next },
            ],
          })
          expect(shorter.kind).toBe('start')
          expect(longer.kind).toBe('start')
          expect(
            new Set([first.sessionId, shorter.sessionId, longer.sessionId])
              .size,
          ).toBe(3)
        },
      ),
      { numRuns: 1000 },
    )
  }, 15000)
})
