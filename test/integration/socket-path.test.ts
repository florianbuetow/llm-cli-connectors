import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { prepareSocketPath } from '../../src/cli/socket-path.js'

describe('router socket ownership', () => {
  it('preserves an active listener and removes only its abandoned owned socket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'socket-test-'))
    const path = join(dir, 'router.sock')
    const child = spawn(
      process.execPath,
      [resolve('test/fixtures/socket-holder.mjs'), path],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    try {
      await once(child.stdout, 'data')
      await expect(prepareSocketPath(path)).rejects.toThrow(
        'another router is listening',
      )
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
      await prepareSocketPath(path)
      await prepareSocketPath(path)
      await writeFile(path, 'do not remove')
      await expect(prepareSocketPath(path)).rejects.toThrow(
        'not an owned Unix socket',
      )
      expect(await readFile(path, 'utf8')).toBe('do not remove')
    } finally {
      child.kill()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
