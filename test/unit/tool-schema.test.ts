import { describe, expect, it } from 'vitest'

import { BridgeError } from '../../src/domain/chat-completion.js'
import { matchesSchema, validateSchema } from '../../src/domain/tool-schema.js'

function validationError(schema: unknown): BridgeError {
  try {
    validateSchema(schema)
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError)
    return error as BridgeError
  }
  throw new Error('expected validateSchema to reject')
}

describe('tool JSON Schema subset', () => {
  it('accepts a nested schema composed from every supported construct', () => {
    expect(() =>
      validateSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'Lookup',
        description: 'Lookup input',
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 20,
            examples: ['hello'],
          },
          limit: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
          tags: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 3,
          },
          mode: { enum: ['fast', 'full'], default: 'fast' },
          enabled: { const: true },
          selector: { anyOf: [{ type: 'number' }, { type: 'boolean' }] },
        },
        required: ['query'],
        additionalProperties: false,
      }),
    ).not.toThrow()
  })

  it.each([
    [null, 'invalid_request'],
    [{ unknown: true }, 'unsupported_parameter'],
    [{ type: [] }, 'invalid_request'],
    [{ type: 'date' }, 'invalid_request'],
    [{ type: null }, 'invalid_request'],
    [{ properties: [] }, 'invalid_request'],
    [{ items: 'string' }, 'invalid_request'],
    [{ anyOf: [] }, 'invalid_request'],
    [{ anyOf: 'string' }, 'invalid_request'],
    [{ required: 'x' }, 'invalid_request'],
    [{ required: [1] }, 'invalid_request'],
    [{ additionalProperties: {} }, 'unsupported_parameter'],
    [{ enum: [] }, 'invalid_request'],
    [{ minimum: Number.NaN }, 'invalid_request'],
    [{ maximum: Number.POSITIVE_INFINITY }, 'invalid_request'],
    [{ minLength: -1 }, 'invalid_request'],
    [{ maxLength: 1.5 }, 'invalid_request'],
    [{ minItems: -1 }, 'invalid_request'],
    [{ maxItems: 2.5 }, 'invalid_request'],
  ] as const)('rejects an invalid schema %#', (schema, code) => {
    expect(validationError(schema).code).toBe(code)
  })

  it('matches primitive, enum, const, union, and numeric constraints', () => {
    expect(matchesSchema({ type: 'null' }, null)).toBe(true)
    expect(matchesSchema({ type: 'boolean' }, true)).toBe(true)
    expect(matchesSchema({ type: 'integer' }, 2)).toBe(true)
    expect(matchesSchema({ type: 'integer' }, 2.5)).toBe(false)
    expect(matchesSchema({ type: ['string', 'number'] }, 2)).toBe(true)
    expect(matchesSchema({ enum: [{ key: 1 }] }, { key: 1 })).toBe(true)
    expect(matchesSchema({ enum: ['a'] }, 'b')).toBe(false)
    expect(matchesSchema({ const: ['x'] }, ['x'])).toBe(true)
    expect(matchesSchema({ const: 1 }, 2)).toBe(false)
    expect(
      matchesSchema({ anyOf: [{ const: 'x' }, { const: 'y' }] }, 'y'),
    ).toBe(true)
    expect(matchesSchema({ anyOf: [{ const: 'x' }] }, 'y')).toBe(false)
    expect(matchesSchema({ type: 'number', minimum: 2, maximum: 4 }, 3)).toBe(
      true,
    )
    expect(matchesSchema({ minimum: 2 }, 1)).toBe(false)
    expect(matchesSchema({ maximum: 4 }, 5)).toBe(false)
  })

  it('counts Unicode code points for string length constraints', () => {
    expect(matchesSchema({ minLength: 2 }, '👍')).toBe(false)
    expect(matchesSchema({ minLength: 1, maxLength: 1 }, '👍')).toBe(true)
    expect(matchesSchema({ maxLength: 1 }, 'ab')).toBe(false)
  })

  it('matches arrays recursively and enforces item counts', () => {
    const schema = {
      type: 'array',
      items: { type: 'integer', minimum: 1 },
      minItems: 1,
      maxItems: 2,
    }
    expect(matchesSchema(schema, [1, 2])).toBe(true)
    expect(matchesSchema(schema, [])).toBe(false)
    expect(matchesSchema(schema, [1, 2, 3])).toBe(false)
    expect(matchesSchema(schema, [0])).toBe(false)
    expect(matchesSchema(schema, 'not-array')).toBe(false)
  })

  it('matches required object properties and rejects unexpected keys', () => {
    const schema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        options: {
          type: 'object',
          properties: { exact: { type: 'boolean' } },
          additionalProperties: false,
        },
      },
      required: ['query'],
      additionalProperties: false,
    }
    expect(
      matchesSchema(schema, { query: 'x', options: { exact: true } }),
    ).toBe(true)
    expect(matchesSchema(schema, {})).toBe(false)
    expect(matchesSchema(schema, { query: 1 })).toBe(false)
    expect(matchesSchema(schema, { query: 'x', extra: true })).toBe(false)
    expect(
      matchesSchema(schema, { query: 'x', options: { extra: true } }),
    ).toBe(false)
  })
})
