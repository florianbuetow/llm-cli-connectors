import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { BridgeError } from '../../src/domain/chat-completion.js'
import {
  matchesSchema,
  schemaMismatch,
  validateSchema,
} from '../../src/domain/tool-schema.js'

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

describe('schema mismatch reasons', () => {
  it('returns null when the value matches', () => {
    expect(schemaMismatch({ type: 'string' }, 'x')).toBeNull()
  })

  it.each([
    [{ type: 'string' }, 5, '$: expected string, got number'],
    [
      { type: ['string', 'null'] },
      true,
      '$: expected string or null, got boolean',
    ],
    [{ type: 'object' }, [], '$: expected object, got array'],
    [{ type: 'integer' }, null, '$: expected integer, got null'],
    [
      { enum: ['KEEP', 'REWRITE', 'REMOVE'] },
      'DROP',
      '$: not one of KEEP, REWRITE, REMOVE',
    ],
    [{ enum: [1, { a: 1 }] }, 2, '$: not one of 1, {"a":1}'],
    [{ const: 'x' }, 'y', '$: expected constant x'],
    [{ const: 1 }, 2, '$: expected constant 1'],
    [
      { anyOf: [{ type: 'string' }, { type: 'null' }] },
      1,
      '$: matches none of the alternatives ($: expected string, got number; $: expected null, got number)',
    ],
    [{ minimum: 2 }, 1, '$: 1 is below minimum 2'],
    [{ maximum: 4 }, 5, '$: 5 is above maximum 4'],
    [{ minLength: 3 }, 'ab', '$: length 2 is below minLength 3'],
    [{ maxLength: 1 }, 'ab', '$: length 2 is above maxLength 1'],
    [{ minItems: 2 }, [1], '$: 1 items is below minItems 2'],
    [{ maxItems: 1 }, [1, 2], '$: 2 items is above maxItems 1'],
  ])('explains %j against %j', (schema, value, reason) => {
    expect(schemaMismatch(schema, value)).toBe(reason)
  })

  it('names missing required properties and unexpected properties', () => {
    const schema = {
      type: 'object',
      properties: { evidence: { type: 'string' } },
      required: ['evidence'],
      additionalProperties: false,
    }
    expect(schemaMismatch(schema, {})).toBe(
      '$.evidence: missing required property',
    )
    expect(schemaMismatch(schema, { evidence: 'x', extra: 1 })).toBe(
      '$.extra: unexpected property',
    )
    expect(schemaMismatch({ required: ['a b'] }, {})).toBe(
      '$["a b"]: missing required property',
    )
  })

  it('names the nested JSON path of the first failure', () => {
    const schema = {
      type: 'object',
      properties: {
        status: { enum: ['KEEP', 'REMOVE'] },
        citations: {
          type: 'array',
          items: {
            type: 'object',
            properties: { quote: { type: 'string' } },
          },
        },
      },
    }
    expect(
      schemaMismatch(schema, {
        citations: [{ quote: 'a' }, { quote: 'b' }, { quote: 3 }],
      }),
    ).toBe('$.citations[2].quote: expected string, got number')
    expect(schemaMismatch(schema, { status: 'REWRITE' })).toBe(
      '$.status: not one of KEEP, REMOVE',
    )
  })

  it('agrees with matchesSchema for generated schemas and values', () => {
    const json = fc.jsonValue({ maxDepth: 2 })
    const names = fc.constantFrom('a', 'b', 'c d')
    const types = fc.constantFrom(
      'object',
      'array',
      'string',
      'number',
      'integer',
      'boolean',
      'null',
    )
    const leaf = fc.oneof(
      fc.record({ type: types }),
      fc.record({
        type: fc.uniqueArray(types, { minLength: 1, maxLength: 3 }),
      }),
      fc.record({ enum: fc.array(json, { minLength: 1, maxLength: 3 }) }),
      fc.record({ const: json }),
      fc.record({ minimum: fc.integer({ min: -5, max: 5 }) }),
      fc.record({ maximum: fc.integer({ min: -5, max: 5 }) }),
      fc.record(
        { minLength: fc.nat(4), maxLength: fc.nat(4) },
        { requiredKeys: [] },
      ),
      fc.record(
        { minItems: fc.nat(3), maxItems: fc.nat(3) },
        { requiredKeys: [] },
      ),
      fc.record({ required: fc.array(names, { maxLength: 2 }) }),
    )
    const schema: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
      node: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        leaf,
        fc.record({
          type: fc.constant('array'),
          items: tie('node'),
          minItems: fc.nat(3),
        }),
        fc.record({
          type: fc.constant('object'),
          properties: fc.dictionary(names, tie('node'), { maxKeys: 3 }),
          required: fc.array(names, { maxLength: 2 }),
          additionalProperties: fc.boolean(),
        }),
        fc.record({
          anyOf: fc.array(tie('node'), { minLength: 1, maxLength: 3 }),
        }),
      ),
    })).node
    const value = fc.oneof(
      json,
      fc.dictionary(names, json, { maxKeys: 3 }),
      fc.array(fc.dictionary(names, json, { maxKeys: 3 }), { maxLength: 3 }),
    )
    fc.assert(
      fc.property(schema, value, (s, v) => {
        expect(matchesSchema(s, v)).toBe(schemaMismatch(s, v) === null)
      }),
    )
  })
})
