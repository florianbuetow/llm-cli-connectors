import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import { BridgeError } from '../domain/chat-completion.js'
import {
  createBackendLaunch,
  type BackendName,
  type BackendOptions,
  type DiscoveredMcpServer,
  type McpLaunchConfiguration,
} from './backends/index.js'
import { formatPrompt } from './prompt-format.js'

const execFileAsync = promisify(execFile)

export interface LaunchOptions {
  readonly sessionId: string
  readonly directory: string
  readonly executable: string
  readonly backend: BackendName
  readonly model: string
  readonly instructions: string
  readonly mcp: McpLaunchConfiguration
  readonly settings: Readonly<Record<string, unknown>>
  readonly environment: Readonly<Record<string, string>>
}

export interface LaunchedSession {
  readonly identity: {
    readonly tmuxSession: string
    readonly pid: number
  }
  inject(messages: readonly unknown[]): Promise<void>
  waitForTurnEnd?(): Promise<void>
  stop(): Promise<void>
  alive(): Promise<boolean>
}

class TmuxSessionError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TmuxSessionError'
  }
}

function identifier(prefix: string, value: string): string {
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 20)
  return `${prefix}-${digest}`
}

function runtimeValue(value: string, runtimeDirectory: string): string {
  return value.replaceAll('${RUNTIME_DIRECTORY}', runtimeDirectory)
}

function tmuxCommandArgument(value: string): string {
  return value.endsWith(';') ? `${value.slice(0, -1)}\\;` : value
}

function tmuxFailureDiagnostic(
  error: unknown,
  args: readonly string[],
): string | undefined {
  const stderr = tmuxFailureStderr(error)
  if (stderr === undefined) return undefined
  let sanitized = stderr.trim()
  for (const argument of args) {
    const assignment = argument.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s)
    if (assignment?.[2] !== undefined && assignment[2].length > 0) {
      sanitized = sanitized.replaceAll(argument, `${assignment[1]}=<redacted>`)
    }
  }
  sanitized = sanitized
    .replaceAll(
      /(["']?(?:token|api[_-]?key|secret|password)["']?\s*[:=]\s*["']?)[^\s,"']+/gi,
      '$1<redacted>',
    )
    .slice(0, 2048)
  return sanitized.length === 0 ? undefined : sanitized
}

function tmuxFailureStderr(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('stderr' in error)) return undefined
  const stderr = error.stderr
  const text =
    typeof stderr === 'string'
      ? stderr
      : Buffer.isBuffer(stderr)
        ? stderr.toString('utf8')
        : undefined
  return text
}

async function tmux(
  socket: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await execFileAsync(
        'tmux',
        ['-L', socket, '-f', '/dev/null', ...args],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        },
      )
    } catch (error: unknown) {
      const stderr = tmuxFailureStderr(error)
      const retryable =
        args[0] === 'respawn-pane' &&
        stderr?.includes('fork failed: Device not configured') === true
      if (retryable && attempt < 4) {
        await new Promise<void>((resolveWait) =>
          setTimeout(resolveWait, 25 * (attempt + 1)),
        )
        continue
      }
      const diagnostic = tmuxFailureDiagnostic(error, args)
      throw new TmuxSessionError(
        `tmux ${args[0] ?? 'command'} failed${diagnostic === undefined ? '' : `: ${diagnostic}`}`,
      )
    }
  }
}

async function tmuxSessionExists(
  socket: string,
  session: string,
): Promise<boolean> {
  try {
    await execFileAsync(
      'tmux',
      ['-L', socket, '-f', '/dev/null', 'has-session', '-t', `=${session}`],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    return true
  } catch (error: unknown) {
    const stderr = tmuxFailureStderr(error)?.trim() ?? ''
    const exitCode =
      error instanceof Error && 'code' in error ? error.code : undefined
    if (
      exitCode === 1 &&
      (stderr.startsWith("can't find session:") ||
        stderr.includes('no server running on') ||
        stderr.includes('No such file or directory'))
    ) {
      return false
    }
    const diagnostic = tmuxFailureDiagnostic(error, [
      'has-session',
      '-t',
      `=${session}`,
    ])
    throw new TmuxSessionError(
      `tmux has-session failed${diagnostic === undefined ? '' : `: ${diagnostic}`}`,
    )
  }
}

async function writeBackendFiles(
  runtimeDirectory: string,
  workspaceDirectory: string,
  files: readonly {
    readonly relativePath: string
    readonly content?: string
    readonly sourcePath?: string
    readonly scope?: 'runtime' | 'workspace'
  }[],
): Promise<{
  readonly files: readonly string[]
  readonly directories: readonly string[]
}> {
  const written: string[] = []
  const directories: string[] = []
  try {
    for (const file of files) {
      const parts = file.relativePath.split(/[\\/]/)
      if (
        isAbsolute(file.relativePath) ||
        parts.length === 0 ||
        parts.some((part) => part === '' || part === '.' || part === '..')
      ) {
        throw new TmuxSessionError('backend file path is invalid')
      }
      const base =
        file.scope === 'workspace' ? workspaceDirectory : runtimeDirectory
      let content: string | Buffer
      if (file.sourcePath === undefined) {
        if (file.content === undefined) {
          throw new TmuxSessionError('backend file has no content source')
        }
        content = file.content
      } else {
        if (
          file.content !== undefined ||
          file.scope === 'workspace' ||
          !isAbsolute(file.sourcePath)
        ) {
          throw new TmuxSessionError(
            'backend file copy configuration is invalid',
          )
        }
        const sourceStatus = await lstat(file.sourcePath)
        if (sourceStatus.isSymbolicLink() || !sourceStatus.isFile()) {
          throw new TmuxSessionError(
            'backend file source must be a regular file',
          )
        }
        const source = await realpath(file.sourcePath)
        content = await readFile(source)
      }
      let parent = base
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part)
        try {
          const status = await lstat(parent)
          if (status.isSymbolicLink() || !status.isDirectory()) {
            throw new TmuxSessionError(
              'backend file parent must be a real directory',
            )
          }
        } catch (error: unknown) {
          if (!(
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )) {
            throw error
          }
          try {
            await mkdir(parent, { mode: 0o700 })
            directories.push(parent)
          } catch (mkdirError: unknown) {
            if (!(
              mkdirError instanceof Error &&
              'code' in mkdirError &&
              mkdirError.code === 'EEXIST'
            )) {
              throw mkdirError
            }
            const status = await lstat(parent)
            if (status.isSymbolicLink() || !status.isDirectory()) {
              throw new TmuxSessionError(
                'backend file parent must be a real directory',
              )
            }
          }
        }
      }
      const path = join(base, ...parts)
      await writeFile(path, content, {
        mode: 0o600,
        flag: 'wx',
      })
      written.push(path)
    }
  } catch (error: unknown) {
    await cleanupBackendFiles({ files: written, directories })
    throw error
  }
  return { files: written, directories }
}

async function cleanupBackendFiles(artifacts: {
  readonly files: readonly string[]
  readonly directories: readonly string[]
}): Promise<void> {
  for (const path of artifacts.files.toReversed()) {
    await rm(path, { force: true })
  }
  for (const path of artifacts.directories.toReversed()) {
    try {
      await rmdir(path)
    } catch (error: unknown) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTEMPTY')
      )) {
        throw error
      }
    }
  }
}

async function waitForRawInput(
  socket: string,
  session: string,
  timeoutMs: number,
  alive: () => Promise<boolean>,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TmuxSessionError('backend raw-input timeout is invalid')
  }
  const ttyResult = await tmux(socket, [
    'display-message',
    '-p',
    '-t',
    session,
    '#{pane_tty}',
  ])
  const tty = ttyResult.stdout.trim()
  if (!tty.startsWith('/dev/')) {
    throw new TmuxSessionError('tmux did not report a valid pane TTY')
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await alive())) {
      throw new BridgeError(
        'session_unavailable',
        'CLI exited before enabling raw input',
        null,
      )
    }
    try {
      const darwin = process.platform === 'darwin'
      const deviceFlag = darwin ? '-f' : '-F'
      const state = await execFileAsync(
        darwin ? '/bin/stty' : '/usr/bin/stty',
        [deviceFlag, tty, '-a'],
        { encoding: 'utf8' },
      )
      const raw = state.stdout
      if (
        /(^|[\s;])-icanon(?=[\s;]|$)/.test(raw) &&
        /(^|[\s;])-echo(?=[\s;]|$)/.test(raw)
      ) {
        return
      }
    } catch (error: unknown) {
      if (Date.now() >= deadline) {
        throw new TmuxSessionError('cannot inspect backend TTY state', {
          cause: error,
        })
      }
    }
    if (Date.now() >= deadline) {
      throw new BridgeError(
        'timeout',
        'backend raw-input readiness timed out',
        null,
      )
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25))
  }
}

async function waitForReadinessMarker(
  runtimeDirectory: string,
  readiness: NonNullable<ReturnType<typeof createBackendLaunch>['readiness']>,
  alive: () => Promise<boolean>,
): Promise<void> {
  if (
    readiness.marker.length === 0 ||
    !Number.isSafeInteger(readiness.timeoutMs) ||
    readiness.timeoutMs < 1
  ) {
    throw new TmuxSessionError('backend readiness configuration is invalid')
  }
  const path = resolve(
    runtimeDirectory,
    runtimeValue(readiness.file, runtimeDirectory),
  )
  const withinRuntime = relative(runtimeDirectory, path)
  if (withinRuntime.startsWith('..') || isAbsolute(withinRuntime)) {
    throw new TmuxSessionError('backend readiness file escapes runtime state')
  }
  const deadline = Date.now() + readiness.timeoutMs
  for (;;) {
    if (!(await alive())) {
      throw new BridgeError(
        'session_unavailable',
        'CLI exited before reporting readiness',
        null,
      )
    }
    try {
      if ((await readFile(path, 'utf8')).includes(readiness.marker)) return
    } catch (error: unknown) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      )) {
        throw new TmuxSessionError('cannot read backend readiness log', {
          cause: error,
        })
      }
    }
    if (Date.now() >= deadline) {
      throw new BridgeError(
        'timeout',
        'backend readiness marker timed out',
        null,
      )
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25))
  }
}

function turnEndMarkerPath(
  runtimeDirectory: string,
  marker: NonNullable<ReturnType<typeof createBackendLaunch>['turnEndMarker']>,
): { readonly path: string; readonly timeoutMs: number } {
  if (
    marker.file.length === 0 ||
    !Number.isSafeInteger(marker.timeoutMs) ||
    marker.timeoutMs < 1
  ) {
    throw new TmuxSessionError('backend turn-end marker is invalid')
  }
  const path = resolve(
    runtimeDirectory,
    runtimeValue(marker.file, runtimeDirectory),
  )
  const withinRuntime = relative(runtimeDirectory, path)
  if (
    withinRuntime === '' ||
    withinRuntime.startsWith('..') ||
    isAbsolute(withinRuntime)
  ) {
    throw new TmuxSessionError('backend turn-end marker escapes runtime state')
  }
  return { path, timeoutMs: marker.timeoutMs }
}

async function waitForTurnEndMarker(
  marker: { readonly path: string; readonly timeoutMs: number },
  alive: () => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + marker.timeoutMs
  for (;;) {
    if (!(await alive())) {
      throw new BridgeError(
        'session_unavailable',
        'CLI exited before ending the turn',
        null,
      )
    }
    try {
      const status = await lstat(marker.path)
      if (!status.isSymbolicLink() && status.isFile()) return
      throw new TmuxSessionError(
        'backend turn-end marker must be a regular file',
      )
    } catch (error: unknown) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      )) {
        throw error
      }
    }
    if (Date.now() >= deadline) {
      throw new BridgeError(
        'timeout',
        'backend turn-end marker timed out',
        null,
      )
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25))
  }
}

async function waitForPaneText(
  socket: string,
  session: string,
  expected: string,
  timeoutMs: number,
  alive: () => Promise<boolean>,
): Promise<void> {
  if (
    expected.length === 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  ) {
    throw new TmuxSessionError('pane text readiness configuration is invalid')
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await alive())) {
      throw new BridgeError(
        'session_unavailable',
        'CLI exited before expected pane text appeared',
        null,
      )
    }
    const pane = await tmux(socket, ['capture-pane', '-p', '-J', '-t', session])
    if (pane.stdout.includes(expected)) return
    if (Date.now() >= deadline) {
      throw new BridgeError('timeout', 'expected pane text timed out', null)
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25))
  }
}

const PANE_RULE = /^─{20,}\s*$/
const ANTIGRAVITY_SCROLL_MARKER = /^>\s+↑\s+(\d+)\s+more lines?\s*$/

/**
 * Codex and Antigravity collapse a long paste into a placeholder that states
 * its size. The placeholder counts must match the payload exactly.
 */
export function pastePlaceholderShown(pane: string, payload: string): boolean {
  for (const chars of pane.matchAll(/\[Pasted Content (\d+) chars\]/g)) {
    if (Number(chars[1]) === payload.length) return true
  }
  const lineCount = payload.split('\n').length
  for (const lines of pane.matchAll(/\[Pasted text #\d+ \+(\d+) lines\]/g)) {
    if (Number(lines[1]) === lineCount) return true
  }
  return false
}

/**
 * Inline pastes under a CLI's collapse threshold can still overflow the input
 * box vertically. Verify the scrolled input box shows a non-empty exact suffix
 * of the payload right up to the closing box border.
 */
export function scrolledPasteShown(pane: string, payload: string): boolean {
  const compactPayload = payload.replaceAll(/\s/g, '')
  if (compactPayload.length === 0) return false
  const lines = pane.split('\n')

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const marker = (lines[index] ?? '').match(ANTIGRAVITY_SCROLL_MARKER)
    if (marker === null || Number(marker[1]) < 1) continue
    const end = lines.findIndex(
      (line, position) => position > index && PANE_RULE.test(line),
    )
    if (end === -1) return false
    const visible = lines
      .slice(index + 1, end)
      .join('')
      .replaceAll(/\s/g, '')
    return (
      visible.length > 0 &&
      visible.length < compactPayload.length &&
      compactPayload.endsWith(visible)
    )
  }

  const rules = lines.reduce<number[]>((positions, line, index) => {
    if (PANE_RULE.test(line)) positions.push(index)
    return positions
  }, [])
  if (rules.length === 1 && rules[0] !== undefined && rules[0] > 0) {
    const visibleLines = lines.slice(0, rules[0])
    if (visibleLines.every((line) => /^(?:  |› |\s*$)/.test(line))) {
      const visible = visibleLines.join('').replaceAll(/\s/g, '')
      return (
        visible.length > 0 &&
        visible.length < compactPayload.length &&
        compactPayload.endsWith(visible)
      )
    }
  }

  return false
}

async function waitForPastedText(
  socket: string,
  session: string,
  payload: string,
  timeoutMs: number,
  alive: () => Promise<boolean>,
): Promise<void> {
  const compactPayload = payload.replaceAll(/\s/g, '')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await alive())) {
      throw new BridgeError(
        'session_unavailable',
        'CLI exited before the pasted prompt appeared',
        null,
      )
    }
    const pane = await tmux(socket, ['capture-pane', '-p', '-J', '-t', session])
    if (
      pane.stdout.includes(payload) ||
      pane.stdout.replaceAll(/\s/g, '').includes(compactPayload) ||
      pastePlaceholderShown(pane.stdout, payload) ||
      scrolledPasteShown(pane.stdout, payload)
    ) {
      return
    }
    if (Date.now() >= deadline) {
      throw new BridgeError(
        'timeout',
        'pasted prompt verification timed out',
        null,
      )
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25))
  }
}

async function codexMcpServers(
  options: LaunchOptions,
): Promise<readonly DiscoveredMcpServer[]> {
  if (options.backend !== 'codex') return []
  let stdout: string
  try {
    const result = await execFileAsync(
      options.executable,
      ['mcp', 'list', '--json'],
      {
        cwd: options.directory,
        env: options.environment,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    )
    stdout = result.stdout
  } catch {
    throw new TmuxSessionError('cannot discover Codex MCP servers')
  }
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new TmuxSessionError('Codex MCP discovery returned malformed JSON')
  }
  if (
    !Array.isArray(value) ||
    value.some((server: unknown) => {
      if (
        typeof server !== 'object' ||
        server === null ||
        Array.isArray(server)
      )
        return true
      const record = server as Record<string, unknown>
      const transport = record['transport']
      if (
        typeof record['name'] !== 'string' ||
        record['name'] === '' ||
        typeof record['enabled'] !== 'boolean' ||
        typeof transport !== 'object' ||
        transport === null ||
        Array.isArray(transport)
      )
        return true
      const transportType = (transport as Record<string, unknown>)['type']
      return transportType !== 'stdio' && transportType !== 'streamable_http'
    })
  ) {
    throw new TmuxSessionError('Codex MCP discovery returned malformed output')
  }
  return value.map((server) => {
    const record = server as Record<string, unknown>
    const transport = record['transport'] as Record<string, unknown>
    return {
      name: record['name'] as string,
      transport: transport['type'] as DiscoveredMcpServer['transport'],
    }
  })
}

export async function launchSession(
  options: LaunchOptions,
): Promise<LaunchedSession> {
  if (process.platform === 'win32') {
    throw new TmuxSessionError(
      'native Windows is not supported; run llm-cli-connectors under WSL2',
    )
  }
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new TmuxSessionError(
      `unsupported host platform: ${process.platform}; use macOS or Linux`,
    )
  }
  const disabledMcpServers = await codexMcpServers(options)
  const runtimeDirectory = await mkdtemp(join(tmpdir(), 'llm-cli-connectors-'))
  const socket =
    options.environment['LLM_CLI_TMUX_SOCKET'] ??
    identifier('llm-cli', String(process.pid))
  const session = identifier('session', options.sessionId)
  const backendOptions: BackendOptions = {
    sessionId: options.sessionId,
    directory: options.directory,
    executable: options.executable,
    model: options.model,
    instructions: options.instructions,
    mcp: options.mcp,
    settings: options.settings,
    disabledMcpServers,
    environment: options.environment,
  }
  let sessionOwned = false
  let started = false
  let injectionCount = 0
  let panePid = 0
  let verifyPastedPromptTimeoutMs: number | undefined
  let turnEndMarker:
    { readonly path: string; readonly timeoutMs: number } | undefined
  let backendArtifacts: {
    readonly files: readonly string[]
    readonly directories: readonly string[]
  } = { files: [], directories: [] }
  const cleanup = async (): Promise<void> => {
    const failures: unknown[] = []
    if (sessionOwned) {
      try {
        if (await tmuxSessionExists(socket, session)) {
          await tmux(socket, ['kill-session', '-t', `=${session}`])
        }
        sessionOwned = false
        started = false
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    const artifacts = await Promise.allSettled([
      cleanupBackendFiles(backendArtifacts),
      rm(runtimeDirectory, { recursive: true, force: true }),
    ])
    for (const result of artifacts) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new TmuxSessionError('multiple session cleanup operations failed', {
        cause: failures[0],
      })
    }
  }
  const alive = async (): Promise<boolean> => {
    if (!started) return false
    try {
      const state = await tmux(socket, [
        'display-message',
        '-p',
        '-t',
        session,
        '#{pane_dead}',
      ])
      return state.stdout.trim() === '0'
    } catch (error: unknown) {
      if (error instanceof TmuxSessionError) return false
      throw error
    }
  }
  try {
    const launch = createBackendLaunch(options.backend, backendOptions)
    turnEndMarker =
      launch.turnEndMarker === undefined
        ? undefined
        : turnEndMarkerPath(runtimeDirectory, launch.turnEndMarker)
    backendArtifacts = await writeBackendFiles(
      runtimeDirectory,
      options.directory,
      launch.files,
    )
    const workingDirectory = runtimeValue(
      launch.workingDirectory ?? options.directory,
      runtimeDirectory,
    )
    const environment = Object.entries(launch.environment).map(
      ([name, value]) => `${name}=${runtimeValue(value, runtimeDirectory)}`,
    )
    if (launch.environment['TERM'] === undefined) {
      environment.push('TERM=tmux-256color')
    }
    environment.push(
      `TMPDIR=${runtimeDirectory}`,
      `TMP=${runtimeDirectory}`,
      `TEMP=${runtimeDirectory}`,
      `CLAUDE_CODE_TMPDIR=${runtimeDirectory}`,
    )
    await tmux(socket, [
      'new-session',
      '-d',
      '-s',
      session,
      '-c',
      workingDirectory,
      '/usr/bin/tee',
      join(runtimeDirectory, 'bootstrap'),
    ])
    sessionOwned = true
    await tmux(socket, ['set-option', '-t', session, 'remain-on-exit', 'on'])
    const command = [
      '/usr/bin/env',
      '-i',
      ...environment,
      launch.executable,
      ...launch.args.map((argument) =>
        runtimeValue(argument, runtimeDirectory),
      ),
    ].map(tmuxCommandArgument)
    await tmux(socket, ['respawn-pane', '-k', '-t', session, ...command])
    started = true
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 50))
    if (!(await alive())) {
      const diagnostic = await tmux(socket, [
        'capture-pane',
        '-p',
        '-t',
        session,
      ])
      throw new TmuxSessionError(
        `CLI process exited during launch: ${diagnostic.stdout.trim()}`,
      )
    }
    if (launch.rawInputTimeoutMs !== undefined) {
      await waitForRawInput(socket, session, launch.rawInputTimeoutMs, alive)
    }
    if (launch.readiness !== undefined) {
      await waitForReadinessMarker(runtimeDirectory, launch.readiness, alive)
    }
    if (launch.paneReadyMarker !== undefined) {
      await waitForPaneText(
        socket,
        session,
        launch.paneReadyMarker.marker,
        launch.paneReadyMarker.timeoutMs,
        alive,
      )
    }
    verifyPastedPromptTimeoutMs = launch.verifyPastedPrompt?.timeoutMs
    const pidResult = await tmux(socket, [
      'display-message',
      '-p',
      '-t',
      session,
      '#{pane_pid}',
    ])
    panePid = Number(pidResult.stdout.trim())
    if (!Number.isSafeInteger(panePid) || panePid < 1) {
      throw new TmuxSessionError('tmux did not report a valid CLI process ID')
    }
  } catch (error: unknown) {
    try {
      await cleanup()
    } catch (cleanupError: unknown) {
      const launchMessage =
        error instanceof Error ? error.message : 'unknown launch failure'
      const cleanupMessage =
        cleanupError instanceof Error
          ? cleanupError.message
          : 'unknown cleanup failure'
      throw new TmuxSessionError(
        `CLI launch failed: ${launchMessage}; session cleanup failed: ${cleanupMessage}`,
        { cause: cleanupError },
      )
    }
    throw error
  }

  return {
    identity: { tmuxSession: session, pid: panePid },
    async inject(messages: readonly unknown[]): Promise<void> {
      if (!(await alive())) {
        throw new BridgeError(
          'session_unavailable',
          'cannot inject into a stopped CLI session',
          null,
        )
      }
      let payload: string
      try {
        payload = formatPrompt(messages)
      } catch (error: unknown) {
        throw new TmuxSessionError(
          'messages cannot be formatted as a text prompt',
          {
            cause: error,
          },
        )
      }
      if (turnEndMarker !== undefined) {
        await rm(turnEndMarker.path, { force: true })
      }
      injectionCount += 1
      const buffer = identifier(
        'prompt',
        `${options.sessionId}\0${String(injectionCount)}\0${payload}`,
      )
      const promptFile = join(runtimeDirectory, `${buffer}.txt`)
      await writeFile(promptFile, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        await tmux(socket, ['load-buffer', '-b', buffer, promptFile])
      } finally {
        await rm(promptFile, { force: true })
      }
      const shown = await tmux(socket, ['show-buffer', '-b', buffer])
      if (shown.stdout !== payload) {
        await tmux(socket, ['delete-buffer', '-b', buffer])
        throw new TmuxSessionError('tmux prompt buffer verification failed')
      }
      await tmux(socket, ['send-keys', '-t', session, 'C-u'])
      await tmux(socket, [
        'paste-buffer',
        '-t',
        session,
        '-b',
        buffer,
        '-p',
        '-d',
      ])
      if (verifyPastedPromptTimeoutMs === undefined) {
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, 50))
      } else {
        await waitForPastedText(
          socket,
          session,
          payload,
          verifyPastedPromptTimeoutMs,
          alive,
        )
      }
      await tmux(socket, ['send-keys', '-t', session, 'Enter'])
    },
    ...(turnEndMarker === undefined
      ? {}
      : {
          async waitForTurnEnd(): Promise<void> {
            await waitForTurnEndMarker(turnEndMarker, alive)
          },
        }),
    async stop(): Promise<void> {
      await cleanup()
    },
    alive,
  }
}
