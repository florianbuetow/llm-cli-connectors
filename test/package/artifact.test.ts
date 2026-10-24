import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPackagedHarness } from '../fixtures/packaged-harness.js'

interface PackageManifest {
  readonly name: string
  readonly bin: Readonly<Record<string, string>>
  readonly exports: Readonly<Record<string, Readonly<Record<string, string>>>>
}

function runOrThrow(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  if (result.error !== undefined) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status}): ${result.stderr}`,
    )
  }
  return result.stdout
}

describe('packed artifact', () => {
  const manifest = JSON.parse(
    readFileSync('package.json', 'utf8'),
  ) as PackageManifest
  let packageDir = ''
  let packageTestDir = ''

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'pack-test-'))
    packageTestDir = dir
    runOrThrow('npm', ['pack', '--pack-destination', dir], process.cwd())
    const tarballs = readdirSync(dir).filter((name) => name.endsWith('.tgz'))
    if (tarballs.length !== 1) {
      throw new Error(`expected exactly one tarball, found ${tarballs.length}`)
    }
    const [tarball] = tarballs
    if (tarball === undefined) {
      throw new Error('tarball name missing')
    }
    runOrThrow('tar', ['-xzf', join(dir, tarball), '-C', dir], dir)
    packageDir = join(dir, 'package')
  })

  afterAll(() => {
    if (packageTestDir.length > 0) {
      rmSync(packageTestDir, { recursive: true, force: true })
    }
  })

  it('ships the compiled bin, public API, and declarations, but no sources or tests', () => {
    const shipped = readdirSync(packageDir, { recursive: true })
      .map(String)
      .sort()
    const [binPath] = Object.values(manifest.bin)
    expect(binPath).toBeDefined()
    expect(shipped).toContain(binPath?.replace(/^\.\//, ''))
    expect(shipped).toContain('dist/lib.js')
    expect(shipped).toContain('dist/lib.d.ts')
    expect(shipped).toContain('package.json')
    expect(shipped.some((entry) => entry.startsWith('src'))).toBe(false)
    expect(shipped.some((entry) => entry.startsWith('test'))).toBe(false)
  })

  it('runs the shipped CLI', () => {
    const [binPath] = Object.values(manifest.bin)
    if (binPath === undefined) {
      throw new Error('package.json declares no bin')
    }
    const output = runOrThrow(
      process.execPath,
      [join(packageDir, binPath), '--help'],
      packageDir,
    )
    expect(output).toContain('Usage:')
  })

  it('exposes the public API from the shipped package', async () => {
    const entry = manifest.exports['.']?.['import']
    if (entry === undefined) {
      throw new Error('package.json declares no "." import export')
    }
    const api = (await import(join(packageDir, entry))) as {
      parseChatRequest: (value: unknown) => unknown
    }
    expect(
      api.parseChatRequest({
        model: 'fixture/default',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    ).toEqual({
      model: 'fixture/default',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      toolChoice: 'auto',
      generation: {},
    })
  })

  it('serves text continuation and a client-tool round trip from shipped files', async () => {
    const [declaredBin] = Object.values(manifest.bin)
    if (declaredBin === undefined) {
      throw new Error('package.json declares no bin')
    }
    const binPath = declaredBin.replace(/^\.\//, '')
    const bridge = await createPackagedHarness(packageDir, binPath)
    try {
      const remembered = await bridge.request({
        model: bridge.model,
        messages: [
          {
            role: 'user',
            content: 'Remember the project codename Atlas.',
          },
        ],
      })
      const rememberedMessage = (
        remembered['choices'] as { message: Record<string, unknown> }[]
      )[0]?.message
      expect(rememberedMessage).toEqual({
        role: 'assistant',
        content: 'Remembered Atlas.',
      })

      const continued = await bridge.request({
        model: bridge.model,
        messages: [
          {
            role: 'user',
            content: 'Remember the project codename Atlas.',
          },
          rememberedMessage,
          { role: 'user', content: 'What is the project codename?' },
        ],
      })
      expect(
        (continued['choices'] as { message: Record<string, unknown> }[])[0]
          ?.message,
      ).toEqual({ role: 'assistant', content: 'Atlas.' })

      await expect
        .poll(
          () =>
            bridge.events.find(({ type }) => type === 'continue')?.sessionId,
        )
        .toBe(bridge.events.find(({ type }) => type === 'start')?.sessionId)

      const toolUser = {
        role: 'user',
        content: 'Call get_test_value and return its value.',
      }
      const tools = [
        {
          type: 'function',
          function: {
            name: 'get_test_value',
            description: 'Return a value known only to the API client',
            parameters: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          },
        },
      ]
      const toolCompletion = await bridge.request({
        model: bridge.model,
        messages: [toolUser],
        tools,
        parallel_tool_calls: false,
      })
      const toolMessage = (
        toolCompletion['choices'] as {
          message: Record<string, unknown>
        }[]
      )[0]?.message
      const toolCalls = toolMessage?.['tool_calls'] as
        | {
            id: string
            type: string
            function: { name: string; arguments: string }
          }[]
        | undefined
      expect(toolCalls).toHaveLength(1)
      expect(toolCalls?.[0]).toMatchObject({
        type: 'function',
        function: { name: 'get_test_value', arguments: '{}' },
      })

      const clientValue = `client-${randomUUID()}`
      const final = await bridge.request({
        model: bridge.model,
        messages: [
          toolUser,
          toolMessage,
          {
            role: 'tool',
            tool_call_id: toolCalls?.[0]?.id,
            content: clientValue,
          },
        ],
        tools,
        parallel_tool_calls: false,
      })
      expect(
        (final['choices'] as { message: Record<string, unknown> }[])[0]
          ?.message,
      ).toEqual({ role: 'assistant', content: clientValue })

      const toolEvent = bridge.events.find(({ type }) => type === 'tool')
      await expect
        .poll(() =>
          bridge.events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.sessionId === toolEvent?.sessionId,
          ),
        )
        .toBe(true)
    } finally {
      await bridge.close()
    }
  }, 30_000)
})
