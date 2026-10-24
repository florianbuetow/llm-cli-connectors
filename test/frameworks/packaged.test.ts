import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, it } from 'vitest'

import { createPackagedHarness } from '../fixtures/packaged-harness.js'
import { frameworkClientFactories } from './index.js'
import { runFrameworkHarness } from './suite.js'

interface PackageManifest {
  readonly bin: Readonly<Record<string, string>>
}

function runOrThrow(
  command: string,
  args: readonly string[],
  cwd: string,
): void {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}): ${result.stderr}`,
    )
  }
}

describe('packaged framework compatibility', () => {
  const manifest = JSON.parse(
    readFileSync('package.json', 'utf8'),
  ) as PackageManifest
  let packageDirectory = ''
  let packageTestDirectory = ''
  let binPath = ''

  beforeAll(() => {
    packageTestDirectory = mkdtempSync(join(tmpdir(), 'framework-pack-test-'))
    runOrThrow(
      'npm',
      ['pack', '--pack-destination', packageTestDirectory],
      process.cwd(),
    )
    const tarballs = readdirSync(packageTestDirectory).filter((name) =>
      name.endsWith('.tgz'),
    )
    const tarball = tarballs[0]
    if (tarballs.length !== 1 || tarball === undefined) {
      throw new Error(`expected one package tarball, found ${tarballs.length}`)
    }
    runOrThrow(
      'tar',
      ['-xzf', join(packageTestDirectory, tarball), '-C', packageTestDirectory],
      packageTestDirectory,
    )
    packageDirectory = join(packageTestDirectory, 'package')
    const declaredBin = Object.values(manifest.bin)[0]
    if (declaredBin === undefined) {
      throw new Error('package.json declares no bin')
    }
    binPath = declaredBin.replace(/^\.\//, '')
  }, 60_000)

  afterAll(() => {
    if (packageTestDirectory.length > 0) {
      rmSync(packageTestDirectory, { recursive: true, force: true })
    }
  })

  for (const registration of frameworkClientFactories) {
    it(`runs ${registration.name} through the extracted package`, async () => {
      const harness = await createPackagedHarness(packageDirectory, binPath)
      await runFrameworkHarness(registration, harness)
    }, 180_000)
  }
})
