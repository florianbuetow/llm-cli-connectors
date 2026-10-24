import { cp, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export interface FrozenArtifact {
  readonly directory: string
  readonly entrypoint: string
  close(): Promise<void>
}

export async function freezeBuiltArtifact(
  projectDirectory: string,
): Promise<FrozenArtifact> {
  const directory = await mkdtemp(join(tmpdir(), 'framework-smoke-artifact-'))
  try {
    await cp(resolve(projectDirectory, 'dist'), join(directory, 'dist'), {
      recursive: true,
      force: false,
      errorOnExist: true,
    })
    await copyFile(
      resolve(projectDirectory, 'package.json'),
      join(directory, 'package.json'),
    )
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return {
    directory,
    entrypoint: join(directory, 'dist', 'index.js'),
    async close() {
      await rm(directory, { recursive: true, force: true })
    },
  }
}
