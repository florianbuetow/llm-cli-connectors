import { describe, expect, test } from 'vitest'

import {
  pastePlaceholderShown,
  scrolledPasteShown,
} from '../../src/cli/tmux.js'

describe('pastePlaceholderShown', () => {
  const payload = ['first line', 'second line', 'third line'].join('\n')

  test('accepts the Codex placeholder when the character count matches', () => {
    expect(
      pastePlaceholderShown(
        `› [Pasted Content ${payload.length} chars]`,
        payload,
      ),
    ).toBe(true)
  })

  test('rejects the Codex placeholder when the character count differs', () => {
    expect(
      pastePlaceholderShown(
        `› [Pasted Content ${payload.length + 1} chars]`,
        payload,
      ),
    ).toBe(false)
  })

  test('accepts the Antigravity placeholder when the line count matches', () => {
    expect(pastePlaceholderShown('> [Pasted text #1 +3 lines]', payload)).toBe(
      true,
    )
  })

  test('accepts a later Antigravity placeholder when an earlier one is still in the pane', () => {
    const pane = [
      '> [Pasted text #1 +126 lines]',
      '  Done.',
      '> [Pasted text #2 +3 lines]',
    ].join('\n')
    expect(pastePlaceholderShown(pane, payload)).toBe(true)
  })

  test('accepts a later Codex placeholder when an earlier one is still in the pane', () => {
    const pane = [
      '› [Pasted Content 999 chars]',
      'Done.',
      `› [Pasted Content ${payload.length} chars]`,
    ].join('\n')
    expect(pastePlaceholderShown(pane, payload)).toBe(true)
  })

  test('rejects the Antigravity placeholder when the line count differs', () => {
    expect(pastePlaceholderShown('> [Pasted text #1 +4 lines]', payload)).toBe(
      false,
    )
  })

  test('rejects a pane without a placeholder', () => {
    expect(pastePlaceholderShown('> ', payload)).toBe(false)
  })
})

describe('scrolledPasteShown', () => {
  const rule = '─'.repeat(80)
  const payload = [
    'MESSAGE FROM USER:',
    'line 1 hidden',
    'line 2 hidden',
    'visible line 3',
    'visible final line 4',
  ].join('\n')

  test('accepts an Antigravity scrolled input box showing the exact payload tail', () => {
    const pane = [
      rule,
      '> ↑ 3 more lines',
      '  visible line 3',
      '  visible final line 4',
      rule,
      '',
    ].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(true)
  })

  test('accepts singular line count in the Antigravity scroll marker', () => {
    const pane = [rule, '> ↑ 1 more line', '  visible final line 4', rule].join(
      '\n',
    )
    expect(scrolledPasteShown(pane, payload)).toBe(true)
  })

  test('rejects an Antigravity scrolled input box whose tail does not match the payload end', () => {
    const pane = [rule, '> ↑ 2 more lines', '  visible line 3', rule].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(false)
  })

  test('rejects an Antigravity scrolled input box without a closing rule', () => {
    const pane = [rule, '> ↑ 2 more lines', '  visible final line 4'].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(false)
  })

  test('rejects an Antigravity scrolled input box with no visible content', () => {
    const pane = [rule, '> ↑ 2 more lines', '   ', rule].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(false)
  })

  test('accepts a Codex overflowing input box showing the exact indented payload tail', () => {
    const pane = [
      '  visible line 3',
      '  visible final line 4',
      rule,
      '  Waiting for startup',
    ].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(true)
  })

  test('rejects a Codex overflowing input box whose tail does not match the payload end', () => {
    const pane = ['  line 2 hidden', '  visible line 3', rule].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(false)
  })

  test('rejects an empty prompt pane', () => {
    const pane = [rule, '> ', rule].join('\n')
    expect(scrolledPasteShown(pane, payload)).toBe(false)
  })
})
