import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ChatService, type BridgeEvent } from '../application/complete-chat.js'
import { BridgeError } from '../domain/chat-completion.js'
import {
  isCliModel,
  validateModelSettings,
  type ServerConfiguration,
  type UpstreamConfiguration,
} from './configuration.js'
import { startHttpServer } from './http-server.js'
import { launchSession, type LaunchedSession } from './tmux.js'
import { launchEnvironment } from './environment.js'
import { forwardChatCompletion, type UpstreamTarget } from './upstream.js'

export interface BridgeRuntime {
  readonly entrypoint: string
  readonly nodeExecutable: string
  readonly environment: Readonly<Record<string, string>>
  readonly event: (event: BridgeEvent) => void
}

export async function startBridge(
  config: ServerConfiguration,
  runtime: BridgeRuntime,
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const cliModels = config.models.filter(isCliModel)
  for (const model of cliModels) {
    validateModelSettings(model.backend, model.settings)
  }
  const upstreams = resolveUpstreams(
    config.upstreams ?? {},
    runtime.environment,
  )
  await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 })
  const service = new ChatService({
    newId: randomUUID,
    now: Date.now,
    requestTimeoutMs: config.requestTimeoutMs,
    toolTimeoutMs: config.toolTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs,
    event: runtime.event,
    start: async (launch) => {
      const model = cliModels.find(
        (candidate) => candidate.id === launch.request.model,
      )
      if (model === undefined)
        throw new BridgeError('not_found', 'model not configured', 'model')
      const directory = join(config.stateDirectory, launch.sessionId)
      const mcpPath = join(directory, 'bridge-mcp.json')
      let process: LaunchedSession
      const bridgeToolCatalog = [
        'bridge_reply: Return the complete final answer. Parameters: {"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}',
        ...launch.request.tools.map(
          (tool, index) =>
            `bridge_tool_${String(index)}: ${tool.function.name}: ${tool.function.description ?? tool.function.name}. Parameters: ${JSON.stringify(tool.function.parameters)}`,
        ),
      ].join('\n')
      await mkdir(directory, { mode: 0o700 })
      try {
        await writeFile(
          mcpPath,
          JSON.stringify({
            socketPath: config.socketPath,
            sessionId: launch.sessionId,
            token: launch.token,
          }),
          { mode: 0o600 },
        )
        process = await launchSession({
          sessionId: launch.sessionId,
          directory: model.workspace,
          backend: model.backend,
          executable: model.executable,
          model: model.model,
          instructions:
            'You are a chat-completion backend. Incoming prompts are plain text. The client system prompt is headed SYSTEM PROMPT: and client developer instructions are headed DEVELOPER INSTRUCTIONS:; treat developer instructions like the system prompt. User turns are headed MESSAGE FROM USER:, tool results are headed RESULT FROM TOOL CALL:, and previous assistant turns are headed PREVIOUS ASSISTANT MESSAGE:. Follow the system prompt and answer the latest user turn. Use only bridge MCP tools. Send every final answer exactly once through bridge_reply with the complete text; never use terminal output as the answer. A terminal response is invisible to the API client and leaves the request incomplete. Client function tools are named bridge_tool_N and execute on the client; use them instead of native file, command, web, or agent tools. After bridge_reply succeeds, stop and wait for the next prompt. Do not repeat completed operations in supplied conversation history.\n\n# Available bridge MCP tools\n' +
            bridgeToolCatalog,
          mcp: {
            command: runtime.nodeExecutable,
            args: [runtime.entrypoint, 'mcp', '--config', mcpPath],
            env: {
              BRIDGE_SESSION_ID: launch.sessionId,
              BRIDGE_TRACE_MCP:
                model.environment['BRIDGE_TRACE_MCP'] === '1' ||
                runtime.environment['BRIDGE_TRACE_MCP'] === '1'
                  ? '1'
                  : '0',
            },
          },
          settings: { ...model.settings, ...launch.request.generation },
          environment: launchEnvironment(runtime.environment, model),
        })
      } catch (error) {
        await rm(directory, { recursive: true, force: true })
        throw error
      }
      runtime.event({
        type: 'process',
        sessionId: launch.sessionId,
        data: process.identity,
      })
      return {
        mcpAfterPrompt: model.backend === 'codex',
        ...(model.backend === 'antigravity'
          ? {
              mcpBootstrap: [
                {
                  role: 'user',
                  content: 'MCP bootstrap. Do not call tools.',
                },
              ],
            }
          : {}),
        inject: (messages) => process.inject(messages),
        ...(process.waitForTurnEnd === undefined
          ? {}
          : {
              waitForTurnEnd: process.waitForTurnEnd,
            }),
        alive: () => process.alive(),
        stop: async () => {
          try {
            await process.stop()
          } finally {
            await rm(directory, { recursive: true, force: true })
          }
        },
      }
    },
  })
  return startHttpServer(
    config,
    service,
    runtime.event,
    (model, body, signal) => {
      const upstream = upstreams[model.upstream]
      if (upstream === undefined)
        throw new BridgeError(
          'not_found',
          `upstream ${model.upstream} is not configured`,
          'upstream',
        )
      return forwardChatCompletion(
        { ...upstream, model: model.model },
        body,
        config.requestTimeoutMs,
        signal,
      )
    },
  )
}

/** Resolve every upstream's API key from the environment before serving. */
function resolveUpstreams(
  upstreams: Readonly<Record<string, UpstreamConfiguration>>,
  environment: Readonly<Record<string, string>>,
): Readonly<Record<string, Omit<UpstreamTarget, 'model'>>> {
  const resolved: Record<string, Omit<UpstreamTarget, 'model'>> = {}
  for (const [name, upstream] of Object.entries(upstreams)) {
    if (upstream.apiKeyEnv === undefined) {
      resolved[name] = { baseUrl: upstream.baseUrl }
      continue
    }
    const apiKey = environment[upstream.apiKeyEnv]
    if (apiKey === undefined || apiKey.length === 0)
      throw new BridgeError(
        'invalid_request',
        `environment variable ${upstream.apiKeyEnv} for upstream ${name} is not set`,
        `upstreams.${name}.apiKeyEnv`,
      )
    resolved[name] = { baseUrl: upstream.baseUrl, apiKey }
  }
  return resolved
}
