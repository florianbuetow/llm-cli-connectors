import { describe, expect, it } from 'vitest'
import { Agent, request } from 'node:http'
import { createBridgeHarness } from '../fixtures/bridge-harness.js'

describe('HTTP to tmux to stdio MCP', () => {
  it('routes two shared-key conversations independently over the same HTTP connection', async () => {
    const server = await createBridgeHarness()
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const send = (messages: unknown[]) =>
      new Promise<{ role: string; content: string }>((resolve, reject) => {
        const payload = JSON.stringify({
          model: server.model,
          messages,
          stream: false,
        })
        const req = request(
          `${server.baseUrl}/chat/completions`,
          {
            agent,
            method: 'POST',
            headers: {
              authorization: `Bearer ${server.apiKey}`,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('error', reject)
            res.on('end', () => {
              try {
                expect(res.statusCode).toBe(200)
                resolve(
                  (
                    JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                      choices: { message: { role: string; content: string } }[]
                    }
                  ).choices[0]!.message,
                )
              } catch (error) {
                reject(error)
              }
            })
          },
        )
        req.on('error', reject)
        req.end(payload)
      })
    try {
      const a = {
        role: 'user',
        content: 'Remember the project codename Atlas.',
      }
      const b = {
        role: 'user',
        content: 'Remember the project codename Borealis.',
      }
      const ar = await send([a])
      const br = await send([b])
      const next = { role: 'user', content: 'Repeat the project codename.' }
      expect((await send([a, ar, next])).content).toBe('Atlas.')
      expect((await send([b, br, next])).content).toBe('Borealis.')
      expect(
        server.events.filter((event) => event.type === 'start'),
      ).toHaveLength(2)
      expect(
        server.events.filter((event) => event.type === 'continue'),
      ).toHaveLength(2)
      const connections = new Set(
        server.events
          .filter((event) => event.type === 'http')
          .map(
            (event) => (event.data as { connectionId: number }).connectionId,
          ),
      )
      expect(connections.size).toBe(1)
    } finally {
      agent.destroy()
      await server.close()
    }
  }, 45000)

  it('reuses the running process by exact history and returns only MCP replies', async () => {
    const server = await createBridgeHarness()
    try {
      const firstMessage = {
        role: 'user',
        content: 'Remember the project codename Atlas.',
      }
      const send = async (messages: unknown[]) => {
        const response = await fetch(`${server.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${server.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: server.model,
            messages,
            stream: false,
          }),
        })
        const data = (await response.json()) as {
          choices: { message: { role: string; content: string } }[]
          error?: unknown
        }
        expect(
          response.status,
          JSON.stringify({ data, events: server.events }),
        ).toBe(200)
        return data.choices[0]!.message
      }
      const first = await send([firstMessage])
      expect(first.content).toBe('Remembered Atlas.')
      const next = {
        role: 'user',
        content: 'What project codename did I give you?',
      }
      const second = await send([firstMessage, first, next])
      expect(second.content).toBe('Atlas.')
      expect(
        server.events.filter((event) => event.type === 'start'),
      ).toHaveLength(1)
      expect(
        server.events.filter((event) => event.type === 'continue'),
      ).toHaveLength(1)
      expect(
        server.events
          .filter((event) => event.type === 'inject')
          .map((event) => event.data),
      ).toEqual([[firstMessage], [next]])
    } finally {
      await server.close()
    }
  }, 45000)
})
