import { describe, expectTypeOf, it } from 'vitest'

import {
  BridgeError,
  ChatService,
  ConversationRouter,
  matchesSchema,
  parseChatRequest,
  validateSchema,
  type ChatCompletion,
  type ChatRequest,
  type ChatServiceOptions,
  type ConversationDispatch,
  type ConversationMessage,
} from '../../src/lib.js'

describe('public bridge API contract', () => {
  it('parses unknown wire input into the supported chat request', () => {
    expectTypeOf(parseChatRequest).toEqualTypeOf<
      (value: unknown) => ChatRequest
    >()
    expectTypeOf<ChatRequest['messages']>().toEqualTypeOf<
      readonly ConversationMessage[]
    >()
  })

  it('exposes reusable chat orchestration independently of CLI adapters', () => {
    expectTypeOf(ChatService).constructorParameters.toEqualTypeOf<
      [ChatServiceOptions]
    >()
    expectTypeOf<ChatService['complete']>().returns.toEqualTypeOf<
      Promise<ChatCompletion>
    >()
    expectTypeOf<
      ConversationRouter['reserve']
    >().returns.toEqualTypeOf<ConversationDispatch>()
  })

  it('exposes schema validation and matching', () => {
    expectTypeOf(validateSchema).toEqualTypeOf<(schema: unknown) => void>()
    expectTypeOf(matchesSchema).toEqualTypeOf<
      (schema: unknown, value: unknown) => boolean
    >()
  })

  it('uses typed bridge failures', () => {
    expectTypeOf<BridgeError>().toMatchTypeOf<
      Error & { readonly code: string; readonly param: string | null }
    >()
  })
})
