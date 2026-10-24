import { describe, expectTypeOf, it } from 'vitest'

import {
  ConversationRouter,
  ConversationRoutingError,
  type ConversationDispatch,
  type ConversationMessage,
  type ConversationRequest,
} from '../../src/lib.js'

describe('conversation router public contract', () => {
  it('exposes routing independently of HTTP, tmux and MCP', () => {
    expectTypeOf<ConversationRouter['reserve']>()
      .parameter(0)
      .toEqualTypeOf<ConversationRequest>()
    expectTypeOf<
      ConversationRouter['reserve']
    >().returns.toEqualTypeOf<ConversationDispatch>()
    expectTypeOf<ConversationDispatch['messages']>().toEqualTypeOf<
      readonly ConversationMessage[]
    >()
    expectTypeOf<ConversationDispatch['kind']>().toEqualTypeOf<
      'start' | 'continue'
    >()
    expectTypeOf<ConversationRoutingError>().toMatchTypeOf<Error>()
  })
})
