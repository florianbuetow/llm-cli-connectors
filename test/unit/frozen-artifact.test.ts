import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  freezeBuiltArtifact,
  type FrozenArtifact,
} from '../fixtures/frozen-artifact.js'

const artifacts: FrozenArtifact[] = []
const projects: string[] = []

afterEach(async () => {
  await Promise.all([
    ...artifacts.splice(0).map(async (artifact) => artifact.close()),
    ...projects
      .splice(0)
      .map(async (project) => rm(project, { recursive: true, force: true })),
  ])
})

describe('frozen smoke artifact', () => {
  it('keeps the sidecar and ESM package boundary immutable', async () => {
    const project = await mkdtemp(join(tmpdir(), 'smoke-artifact-source-'))
    projects.push(project)
    await mkdir(join(project, 'dist'))
    await writeFile(join(project, 'dist', 'index.js'), 'original sidecar\n')
    await writeFile(
      join(project, 'package.json'),
      '{"type":"module","version":"1.0.0"}\n',
    )

    const artifact = await freezeBuiltArtifact(project)
    artifacts.push(artifact)
    await writeFile(join(project, 'dist', 'index.js'), 'mutated sidecar\n')
    await writeFile(join(project, 'package.json'), '{"type":"commonjs"}\n')

    await expect(readFile(artifact.entrypoint, 'utf8')).resolves.toBe(
      'original sidecar\n',
    )
    await expect(
      readFile(join(artifact.directory, 'package.json'), 'utf8'),
    ).resolves.toBe('{"type":"module","version":"1.0.0"}\n')
  })
})
