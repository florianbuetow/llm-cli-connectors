import { PassThrough, Readable } from 'node:stream'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  loadConfiguration: vi.fn(),
  runMcp: vi.fn(),
  startBridge: vi.fn(),
  close: vi.fn(),
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: mocks.readFile,
}))
vi.mock('../../src/cli/configuration.js', () => ({
  loadConfiguration: mocks.loadConfiguration,
}))
vi.mock('../../src/cli/mcp-server.js', () => ({ runMcp: mocks.runMcp }))
vi.mock('../../src/cli/serve.js', () => ({ startBridge: mocks.startBridge }))

import {
  EXIT_FAILURE,
  EXIT_SUCCESS,
  EXIT_USAGE,
  run,
  type CliIo,
} from '../../src/cli/run.js'

interface Captured {
  readonly io: CliIo
  readonly stdout: () => string
  readonly stderr: () => string
}

function capture(): Captured {
  const out: string[] = []
  const err: string[] = []
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')))
  stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')))
  return {
    io: { stdin: Readable.from([]), stdout, stderr },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env['BRIDGE_TRACE_DATA']
  mocks.readFile.mockResolvedValue('{}')
  mocks.loadConfiguration.mockResolvedValue({ models: [] })
  mocks.runMcp.mockResolvedValue(undefined)
  mocks.close.mockResolvedValue(undefined)
  mocks.startBridge.mockResolvedValue({
    baseUrl: 'http://127.0.0.1:1234/v1',
    close: mocks.close,
  })
})

describe('run', () => {
  it('prints usage and succeeds for --help', async () => {
    const captured = capture()
    expect(await run(['--help'], captured.io)).toBe(EXIT_SUCCESS)
    expect(captured.stdout()).toContain('serve --config <file>')
    expect(captured.stderr()).toBe('')
  })

  it('returns the usage exit code and prints usage for bad arguments', async () => {
    const captured = capture()
    expect(await run(['summarize'], captured.io)).toBe(EXIT_USAGE)
    expect(captured.stdout()).toBe('')
    expect(captured.stderr()).toContain('error: unknown command: summarize')
    expect(captured.stderr()).toContain('Usage:')
  })

  it('loads MCP identity and runs the stdio sidecar', async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({
        socketPath: '/tmp/router.sock',
        sessionId: 'session-1',
        token: 'secret',
      }),
    )
    const captured = capture()
    expect(await run(['mcp', '--config', '/tmp/mcp.json'], captured.io)).toBe(
      EXIT_SUCCESS,
    )
    expect(mocks.readFile).toHaveBeenCalledWith('/tmp/mcp.json', 'utf8')
    expect(mocks.runMcp).toHaveBeenCalledWith(
      {
        socketPath: '/tmp/router.sock',
        sessionId: 'session-1',
        token: 'secret',
      },
      captured.io,
    )
    expect(captured.stdout()).toBe('')
    expect(captured.stderr()).toBe('')
  })

  it('reports invalid MCP configuration as a runtime failure', async () => {
    mocks.readFile.mockResolvedValue('{not-json')
    const captured = capture()
    expect(await run(['mcp', '--config', '/tmp/mcp.json'], captured.io)).toBe(
      EXIT_FAILURE,
    )
    expect(mocks.runMcp).not.toHaveBeenCalled()
    expect(captured.stderr()).toContain('error:')
    expect(captured.stderr()).not.toContain('Usage:')
  })

  it('starts and stops the server while keeping trace data opt-in', async () => {
    const captured = capture()
    const pending = run(['serve', '--config', '/tmp/server.json'], captured.io)
    await vi.waitFor(() => expect(mocks.startBridge).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(process.listenerCount('SIGTERM')).toBe(1))
    const runtime = mocks.startBridge.mock.calls[0]?.[1] as {
      readonly entrypoint: string
      readonly nodeExecutable: string
      readonly environment: Readonly<Record<string, string>>
      readonly event: (event: {
        type: string
        sessionId: string
        data: unknown
      }) => void
    }
    runtime.event({ type: 'start', sessionId: 'session-1', data: 'hidden' })
    process.env['BRIDGE_TRACE_DATA'] = '1'
    runtime.event({ type: 'inject', sessionId: 'session-1', data: ['visible'] })
    delete process.env['BRIDGE_TRACE_DATA']
    process.emit('SIGTERM')

    expect(await pending).toBe(EXIT_SUCCESS)
    expect(mocks.loadConfiguration).toHaveBeenCalledWith('/tmp/server.json')
    expect(runtime.entrypoint).toMatch(/index\.js$/)
    expect(runtime.nodeExecutable).toBe(process.execPath)
    expect(mocks.close).toHaveBeenCalledOnce()
    expect(captured.stdout()).toBe('{"baseUrl":"http://127.0.0.1:1234/v1"}\n')
    expect(captured.stderr().split('\n').filter(Boolean)).toEqual([
      '{"type":"start","sessionId":"session-1"}',
      '{"type":"inject","sessionId":"session-1","data":["visible"]}',
    ])
  })

  it('reports server startup failures without printing usage', async () => {
    mocks.startBridge.mockRejectedValue(new Error('bind failed'))
    const captured = capture()
    expect(
      await run(['serve', '--config', '/tmp/server.json'], captured.io),
    ).toBe(EXIT_FAILURE)
    expect(captured.stdout()).toBe('')
    expect(captured.stderr()).toBe('error: bind failed\n')
  })
})
