import { appendFileSync, writeFileSync } from 'node:fs'

const output = process.argv[2]
if (output === undefined) process.exit(2)

process.stdin.setRawMode?.(true)
process.stdin.setEncoding('utf8')
process.stdout.write('TTY_READY\n')
process.stdin.on('data', (chunk) => {
  const clear = chunk.lastIndexOf('\u0015')
  if (clear !== -1) {
    writeFileSync(output, '')
    chunk = chunk.slice(clear + 1)
  }
  const content = chunk.replaceAll('\r', '').replaceAll('\n', '')
  if (content.length > 0) appendFileSync(output, content)
})
