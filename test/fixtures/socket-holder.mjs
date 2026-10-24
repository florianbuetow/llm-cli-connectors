import { createServer } from 'node:net'
const path = process.argv[2]
if (path === undefined) throw new Error('socket path required')
createServer((socket) => socket.end()).listen(path, () =>
  process.stdout.write('ready\n'),
)
