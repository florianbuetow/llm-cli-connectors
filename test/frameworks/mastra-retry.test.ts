import { createServer } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import type { FrameworkClient } from './client.js'
import { createMastraClient } from './mastra-client.js'

const clients: FrameworkClient[] = []
const servers: ReturnType<typeof createServer>[] = []

afterEach(async () => {
  await Promise.allSettled(
    clients.splice(0).map(async (client) => client.close()),
  )
  await Promise.allSettled(
    servers.splice(0).map(
      async (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) =>
            error === undefined ? resolve() : reject(error),
          )
        }),
    ),
  )
})

describe('Mastra transport retries', () => {
  it('does not retry a failed Chat Completions request', async () => {
    let requests = 0
    const server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        requests += 1
      }
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            message: 'forced single-attempt failure',
            type: 'server_error',
            code: 'forced_failure',
          },
        }),
      )
    })
    servers.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not expose a TCP port')
    }
    const client = await createMastraClient({
      baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      apiKey: 'local-test-key',
      model: 'fixture/model',
      tool: async () => 'unused',
    })
    clients.push(client)

    await expect(client.turn('fail exactly once')).rejects.toThrow()
    expect(requests).toBe(1)
  }, 15_000)
})
