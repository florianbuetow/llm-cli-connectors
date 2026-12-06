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

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function describeValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function childPath(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`
  return /^[A-Za-z_$][\w$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`
}

/**
 * Explains why a value does not match a schema, naming the JSON path and the
 * failed rule, or returns null when the value matches.
 */
export function schemaMismatch(
  schema: unknown,
  value: unknown,
  path = '$',
): string | null {
  const s = record(schema, 'schema')
  if (s['type'] !== undefined) {
    const types = Array.isArray(s['type']) ? s['type'] : [s['type']]
    if (!types.some((type) => matchesType(type, value)))
      return `${path}: expected ${types.map(String).join(' or ')}, got ${describeType(value)}`
  }
  if (
    Array.isArray(s['enum']) &&
    !s['enum'].some((item) => isDeepStrictEqual(item, value))
  )
    return `${path}: not one of ${s['enum'].map(describeValue).join(', ')}`
  if (Object.hasOwn(s, 'const') && !isDeepStrictEqual(s['const'], value))
    return `${path}: expected constant ${describeValue(s['const'])}`
  if (Array.isArray(s['anyOf'])) {
    const reasons: string[] = []
    for (const child of s['anyOf']) {
      const reason = schemaMismatch(child, value, path)
      if (reason === null) {
        reasons.length = 0
        break
      }
      reasons.push(reason)
    }
    if (reasons.length > 0 || s['anyOf'].length === 0)
      return `${path}: matches none of the alternatives (${reasons.join('; ')})`
  }
  if (typeof value === 'number') {
    if (typeof s['minimum'] === 'number' && value < s['minimum'])
      return `${path}: ${value} is below minimum ${s['minimum']}`
    if (typeof s['maximum'] === 'number' && value > s['maximum'])
      return `${path}: ${value} is above maximum ${s['maximum']}`
  }
  if (typeof value === 'string') {
    const length = [...value].length
    if (typeof s['minLength'] === 'number' && length < s['minLength'])
      return `${path}: length ${length} is below minLength ${s['minLength']}`
    if (typeof s['maxLength'] === 'number' && length > s['maxLength'])
      return `${path}: length ${length} is above maxLength ${s['maxLength']}`
  }
  if (Array.isArray(value)) {
    if (typeof s['minItems'] === 'number' && value.length < s['minItems'])
      return `${path}: ${value.length} items is below minItems ${s['minItems']}`
    if (typeof s['maxItems'] === 'number' && value.length > s['maxItems'])
      return `${path}: ${value.length} items is above maxItems ${s['maxItems']}`
    if (s['items'] !== undefined) {
      for (const [index, item] of value.entries()) {
        const reason = schemaMismatch(s['items'], item, childPath(path, index))
        if (reason !== null) return reason
      }
    }
  } else if (typeof value === 'object' && value !== null) {
    const object = record(value, 'arguments')
    const properties =
      s['properties'] === undefined ? {} : record(s['properties'], 'properties')
    if (Array.isArray(s['required'])) {
      for (const key of s['required']) {
        if (!Object.hasOwn(object, String(key)))
          return `${childPath(path, String(key))}: missing required property`
      }
    }
    for (const [key, item] of Object.entries(object)) {
      if (Object.hasOwn(properties, key)) {
        const reason = schemaMismatch(
          properties[key],
          item,
          childPath(path, key),
        )
        if (reason !== null) return reason
      } else if (s['additionalProperties'] === false)
        return `${childPath(path, key)}: unexpected property`
    }
  }
  return null
}

export function matchesSchema(schema: unknown, value: unknown): boolean {
  return schemaMismatch(schema, value) === null
}
