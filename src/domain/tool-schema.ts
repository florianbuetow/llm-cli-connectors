import { isDeepStrictEqual } from 'node:util'
import { BridgeError, keys, record } from './chat-completion.js'

const annotations = ['$schema', 'title', 'description', 'default', 'examples']

/** A deliberately explicit JSON Schema subset for client function arguments. */
export function validateSchema(schema: unknown): void {
  const s = record(schema, 'tools.function.parameters')
  keys(
    s,
    [
      ...annotations,
      'type',
      'properties',
      'required',
      'additionalProperties',
      'items',
      'enum',
      'const',
      'anyOf',
      'minimum',
      'maximum',
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
    ],
    'schema.',
  )
  if (s['type'] !== undefined) {
    const types = Array.isArray(s['type']) ? s['type'] : [s['type']]
    if (
      types.length === 0 ||
      types.some(
        (type) =>
          typeof type !== 'string' ||
          ![
            'object',
            'array',
            'string',
            'number',
            'integer',
            'boolean',
            'null',
          ].includes(type),
      )
    ) {
      throw new BridgeError(
        'invalid_request',
        'unsupported schema type',
        'tools',
      )
    }
  }
  if (s['properties'] !== undefined)
    Object.values(record(s['properties'], 'properties')).forEach(validateSchema)
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    const value = s[key]
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    ) {
      throw new BridgeError(
        'invalid_request',
        `${key} must be a nonnegative integer`,
        'tools',
      )
    }
  }
  if (s['items'] !== undefined) validateSchema(s['items'])
  if (s['anyOf'] !== undefined) {
    if (!Array.isArray(s['anyOf']) || s['anyOf'].length === 0)
      throw new BridgeError(
        'invalid_request',
        'anyOf must be a nonempty array',
        'tools',
      )
    s['anyOf'].forEach(validateSchema)
  }
  if (
    s['required'] !== undefined &&
    (!Array.isArray(s['required']) ||
      s['required'].some((key) => typeof key !== 'string'))
  )
    throw new BridgeError(
      'invalid_request',
      'required must be an array of strings',
      'tools',
    )
  if (
    s['additionalProperties'] !== undefined &&
    typeof s['additionalProperties'] !== 'boolean'
  )
    throw new BridgeError(
      'unsupported_parameter',
      'additionalProperties must be boolean',
      'tools',
    )
  if (
    s['enum'] !== undefined &&
    (!Array.isArray(s['enum']) || s['enum'].length === 0)
  )
    throw new BridgeError(
      'invalid_request',
      'enum must be a nonempty array',
      'tools',
    )
  for (const key of [
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
  ]) {
    if (
      s[key] !== undefined &&
      (typeof s[key] !== 'number' || !Number.isFinite(s[key]))
    )
      throw new BridgeError('invalid_request', `invalid schema ${key}`, 'tools')
  }
}

function matchesType(type: unknown, value: unknown): boolean {
  if (type === 'null') return value === null
  if (type === 'array') return Array.isArray(value)
  if (type === 'object')
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  if (type === 'integer') return Number.isInteger(value)
  return typeof value === type
}

export function matchesSchema(schema: unknown, value: unknown): boolean {
  const s = record(schema, 'schema')
  if (s['type'] !== undefined) {
    const types = Array.isArray(s['type']) ? s['type'] : [s['type']]
    if (!types.some((type) => matchesType(type, value))) return false
  }
  if (
    Array.isArray(s['enum']) &&
    !s['enum'].some((item) => isDeepStrictEqual(item, value))
  )
    return false
  if (Object.hasOwn(s, 'const') && !isDeepStrictEqual(s['const'], value))
    return false
  if (
    Array.isArray(s['anyOf']) &&
    !s['anyOf'].some((child) => matchesSchema(child, value))
  )
    return false
  if (typeof value === 'number') {
    if (typeof s['minimum'] === 'number' && value < s['minimum']) return false
    if (typeof s['maximum'] === 'number' && value > s['maximum']) return false
  }
  if (typeof value === 'string') {
    if (
      typeof s['minLength'] === 'number' &&
      [...value].length < s['minLength']
    )
      return false
    if (
      typeof s['maxLength'] === 'number' &&
      [...value].length > s['maxLength']
    )
      return false
  }
  if (Array.isArray(value)) {
    if (typeof s['minItems'] === 'number' && value.length < s['minItems'])
      return false
    if (typeof s['maxItems'] === 'number' && value.length > s['maxItems'])
      return false
    if (
      s['items'] !== undefined &&
      !value.every((item) => matchesSchema(s['items'], item))
    )
      return false
  } else if (typeof value === 'object' && value !== null) {
    const object = record(value, 'arguments')
    const properties =
      s['properties'] === undefined ? {} : record(s['properties'], 'properties')
    if (
      Array.isArray(s['required']) &&
      s['required'].some((key) => !Object.hasOwn(object, String(key)))
    )
      return false
    for (const [key, item] of Object.entries(object)) {
      if (Object.hasOwn(properties, key)) {
        if (!matchesSchema(properties[key], item)) return false
      } else if (s['additionalProperties'] === false) return false
    }
  }
  return true
}
