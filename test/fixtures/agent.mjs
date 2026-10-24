import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const raw = process.env['LLM_CLI_MCP_CONFIG']
if (raw === undefined) throw new Error('MCP fixture configuration missing')
const config = JSON.parse(raw)
const child = spawn(config.command, config.args, {
  env: { ...process.env, ...config.env },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const pending = new Map()
let sequence = 0
let codename = ''
createInterface({ input: child.stdout }).on('line', (line) => {
  const response = JSON.parse(line)
  const entry = pending.get(response.id)
  if (entry === undefined) throw new Error('unknown MCP response')
  pending.delete(response.id)
  if (response.error !== undefined)
    entry.reject(new Error(response.error.message))
  else entry.resolve(response.result)
})
child.on('exit', () => process.exit(0))
function call(method, params) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
    )
  })
}
const ready = call('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'offline-cli-fixture', version: '1' },
}).then(async () => {
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
  )
  const result = await call('tools/list', {})
  if (
    !Array.isArray(result.tools) ||
    !result.tools.some(({ name }) => name === 'bridge_reply')
  ) {
    throw new Error('MCP fixture did not receive the bridge tool catalog')
  }
  return result
})

async function handle(line) {
  const { tools } = await ready
  const messages = JSON.parse(line)
  const text = (message) =>
    typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((part) => part.text).join('')
        : ''
  for (const message of messages) {
    const match = /Remember the project codename ([A-Za-z]+)\./.exec(
      text(message),
    )
    if (match !== null) codename = match[1]
  }
  const last = text(messages.at(-1))
  let answer
  if (last.includes('get_test_value')) {
    const tool = tools.find((candidate) =>
      candidate.description.startsWith('get_test_value:'),
    )
    if (tool === undefined) throw new Error('expected client function')
    const values = []
    const count = last.includes('twice') ? 2 : 1
    for (let index = 0; index < count; index++) {
      const result = await call('tools/call', {
        name: tool.name,
        arguments: {},
      })
      if (result.isError) throw new Error(JSON.stringify(result))
      values.push(result.content.map((part) => part.text).join(''))
    }
    answer = values.join('\n')
  } else if (last.startsWith('Remember the project codename '))
    answer = `Remembered ${codename}.`
  else if (last.includes('codename')) answer = `${codename}.`
  else if (last.startsWith('Reply with: '))
    answer = last.slice('Reply with: '.length)
  else answer = last
  process.stdout.write('TERMINAL DECOY: this is not the API answer\n')
  await call('tools/call', {
    name: 'bridge_reply',
    arguments: { text: answer },
  })
}

let serial = Promise.resolve()
createInterface({ input: process.stdin, terminal: false }).on(
  'line',
  (line) => {
    serial = serial
      .then(() => handle(line))
      .catch((error) => {
        process.stderr.write(`${error.stack}\n`)
        process.exit(1)
      })
  },
)
process.on('SIGTERM', () => {
  child.kill()
  process.exit(0)
})
