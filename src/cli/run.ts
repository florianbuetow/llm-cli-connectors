import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { record, string } from '../domain/chat-completion.js'
import { parseArguments, USAGE, UsageError } from './arguments.js'
import { loadConfiguration } from './configuration.js'
import { runMcp } from './mcp-server.js'
import { startBridge } from './serve.js'

export interface CliIo {
  readonly stdin: NodeJS.ReadableStream
  readonly stdout: NodeJS.WritableStream
  readonly stderr: NodeJS.WritableStream
}

export const EXIT_SUCCESS = 0
export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const command = parseArguments(argv)
    if (command.kind === 'help') {
      io.stdout.write(USAGE)
      return EXIT_SUCCESS
    }
    if (command.kind === 'mcp') {
      const config = record(
        JSON.parse(await readFile(command.config, 'utf8')),
        'mcp config',
      )
      await runMcp(
        {
          socketPath: string(config['socketPath'], 'socketPath'),
          sessionId: string(config['sessionId'], 'sessionId'),
          token: string(config['token'], 'token'),
        },
        io,
      )
      return EXIT_SUCCESS
    }

    const config = await loadConfiguration(command.config)
    const environment: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) environment[key] = value
    }
    const server = await startBridge(config, {
      entrypoint: fileURLToPath(new URL('../index.js', import.meta.url)),
      nodeExecutable: process.execPath,
      environment,
      event: (event) => {
        const traced =
          process.env['BRIDGE_TRACE_DATA'] === '1'
            ? event
            : { type: event.type, sessionId: event.sessionId }
        io.stderr.write(`${JSON.stringify(traced)}\n`)
      },
    })
    io.stdout.write(`${JSON.stringify({ baseUrl: server.baseUrl })}\n`)
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        void server.close().then(resolve, reject)
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
    return EXIT_SUCCESS
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr.write(`error: ${message}\n`)
    if (error instanceof UsageError) {
      io.stderr.write(USAGE)
      return EXIT_USAGE
    }
    return EXIT_FAILURE
  }
}
