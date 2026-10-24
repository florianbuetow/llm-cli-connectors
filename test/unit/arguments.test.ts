import { describe, expect, it } from 'vitest'

import { parseArguments, USAGE, UsageError } from '../../src/cli/arguments.js'

describe('parseArguments', () => {
  it('recognizes both help flags', () => {
    expect(parseArguments(['--help'])).toEqual({ kind: 'help' })
    expect(parseArguments(['-h'])).toEqual({ kind: 'help' })
    expect(USAGE).toContain('serve --config <file>')
    expect(USAGE).toContain('mcp --config <file>')
  })

  it.each(['serve', 'mcp'] as const)(
    'parses %s with its required configuration path',
    (command) => {
      expect(parseArguments([command, '--config', '/tmp/bridge.json'])).toEqual(
        {
          kind: command,
          config: '/tmp/bridge.json',
        },
      )
    },
  )

  it('rejects a missing or unknown command with a typed usage error', () => {
    expect(() => parseArguments([])).toThrow(UsageError)
    expect(() => parseArguments([])).toThrow('missing command')
    expect(() => parseArguments(['summarize'])).toThrow(
      'unknown command: summarize',
    )
  })

  it.each([
    ['serve'],
    ['serve', '/tmp/config.json'],
    ['serve', '--config'],
    ['serve', '--config', ''],
    ['serve', '--config', 'a', 'extra'],
    ['mcp'],
    ['mcp', '--config'],
  ])('rejects malformed command arguments: %j', (...argv) => {
    expect(() => parseArguments(argv)).toThrow(/requires --config <file>/)
  })
})
