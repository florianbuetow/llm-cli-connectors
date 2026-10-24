import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { ChatOpenAICompletions } from '@langchain/openai'
import { Agent } from '@mastra/core/agent'
import { createTool } from '@mastra/core/tools'
import { LibSQLStore } from '@mastra/libsql'
import { Memory } from '@mastra/memory'
import { ToolLoopAgent, tool as aiTool } from 'ai'
import {
  AIMessage,
  createAgent,
  HumanMessage,
  tool as langChainTool,
} from 'langchain'
import { z } from 'zod'

const diagnostic = (...values) => {
  process.stderr.write(`${values.map(String).join(' ')}\n`)
}

console.log = diagnostic
console.info = diagnostic
console.warn = diagnostic
console.error = diagnostic

const writeReply = (reply) => {
  process.stdout.write(`${JSON.stringify(reply)}\n`)
}

const messageText = (message) => {
  if (typeof message.content === 'string') {
    return message.content
  }
  const parts = Array.isArray(message.content)
    ? message.content
    : Array.isArray(message.content?.parts)
      ? message.content.parts
      : []
  return parts
    .flatMap((part) => {
      if (typeof part === 'string') {
        return [part]
      }
      return part.type === 'text' && typeof part.text === 'string'
        ? [part.text]
        : []
    })
    .join('')
}

const ordinaryHistory = (messages, role) =>
  messages
    .map((message) => ({ role: role(message), content: messageText(message) }))
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        message.content.length > 0,
    )

const requireOrdinaryHistory = (history) => {
  if (
    !Array.isArray(history) ||
    history.some(
      (message) =>
        (message.role !== 'user' && message.role !== 'assistant') ||
        typeof message.content !== 'string',
    )
  ) {
    throw new Error('Replacement history is invalid')
  }
  return history
}

const createLangChainRuntime = async (config) => {
  const getTestValue = langChainTool(async () => config.tool(), {
    name: 'get_test_value',
    description:
      'Return the unpredictable value used by the compatibility test.',
    schema: z.object({}),
  })
  const model = new ChatOpenAICompletions({
    model: config.model,
    apiKey: config.apiKey,
    configuration: {
      baseURL: config.baseUrl,
      defaultHeaders: { Connection: 'close' },
    },
    streaming: false,
    disableStreaming: true,
    outputVersion: 'v1',
    maxRetries: 0,
    ...(config.unsupportedParameter ? { frequencyPenalty: 0.25 } : {}),
  })
  const agent = createAgent({ model, tools: [getTestValue] })
  let messages = []
  return {
    async turn(text) {
      const result = await agent.invoke({
        messages: [...messages, new HumanMessage(text)],
      })
      messages = [...result.messages]
      const reply = messages.at(-1)
      if (reply === undefined) {
        throw new Error('LangChain agent returned no messages')
      }
      return messageText(reply)
    },
    async editFirstUser(text) {
      const index = messages.findIndex(
        (message) => message.getType?.() === 'human',
      )
      if (index === -1) throw new Error('LangChain history has no user message')
      messages = messages.with(index, new HumanMessage(text))
    },
    async shortenLastExchange() {
      const index = messages.findLastIndex(
        (message) => message.getType?.() === 'human',
      )
      if (index === -1)
        throw new Error('LangChain history has no user exchange')
      messages = messages.slice(0, index)
    },
    async snapshotHistory() {
      return ordinaryHistory(messages, (message) => {
        const type = message.getType?.()
        return type === 'human' ? 'user' : type === 'ai' ? 'assistant' : type
      })
    },
    async replaceHistory(history) {
      messages = requireOrdinaryHistory(history).map((message) =>
        message.role === 'user'
          ? new HumanMessage(message.content)
          : new AIMessage(message.content),
      )
    },
    async close() {},
  }
}

const createAiSdkRuntime = async (config) => {
  const provider = createOpenAICompatible({
    name: 'llm-cli-connectors-test',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    headers: { Connection: 'close' },
  })
  const agent = new ToolLoopAgent({
    model: provider.chatModel(config.model),
    maxRetries: 0,
    ...(config.unsupportedParameter ? { frequencyPenalty: 0.25 } : {}),
    tools: {
      get_test_value: aiTool({
        description:
          'Return the unpredictable value used by the compatibility test.',
        inputSchema: z.object({}),
        execute: async () => config.tool(),
      }),
    },
  })
  let messages = []
  return {
    async turn(text) {
      const userMessage = { role: 'user', content: text }
      const result = await agent.generate({
        messages: [...messages, userMessage],
      })
      messages = [...messages, userMessage, ...result.responseMessages]
      return result.text
    },
    async editFirstUser(text) {
      const index = messages.findIndex((message) => message.role === 'user')
      if (index === -1) throw new Error('AI SDK history has no user message')
      messages = messages.with(index, { role: 'user', content: text })
    },
    async shortenLastExchange() {
      const index = messages.findLastIndex((message) => message.role === 'user')
      if (index === -1) throw new Error('AI SDK history has no user exchange')
      messages = messages.slice(0, index)
    },
    async snapshotHistory() {
      return ordinaryHistory(messages, (message) => message.role)
    },
    async replaceHistory(history) {
      messages = requireOrdinaryHistory(history).map((message) => ({
        role: message.role,
        content: message.content,
      }))
    },
    async close() {},
  }
}

const createMastraRuntime = async (config) => {
  const identity = randomUUID()
  const storage = new LibSQLStore({
    id: `framework-test-${identity}`,
    url: ':memory:',
  })
  const memory = new Memory({
    storage,
    options: {
      lastMessages: 100,
      semanticRecall: false,
      workingMemory: { enabled: false },
    },
  })
  const getTestValue = createTool({
    id: 'get_test_value',
    description:
      'Return the unpredictable value used by the compatibility test.',
    inputSchema: z.object({}),
    outputSchema: z.string(),
    execute: async () => config.tool(),
  })
  const model = {
    providerId: 'llm-cli-connectors-test',
    modelId: config.model,
    url: config.baseUrl,
    apiKey: config.apiKey,
    api: 'chat',
    headers: { Connection: 'close' },
  }
  const agent = new Agent({
    id: `framework-test-${identity}`,
    name: 'Framework compatibility test agent',
    instructions:
      'Follow the user request and use registered tools when asked.',
    model: config.unsupportedParameter
      ? [{ model, maxRetries: 0, modelSettings: { frequencyPenalty: 0.25 } }]
      : model,
    tools: { get_test_value: getTestValue },
    memory,
    maxRetries: 0,
    errorProcessorDefaults: false,
  })
  const resourceId = `resource-${identity}`
  const threadId = `thread-${identity}`
  const ensureThread = async () => {
    if ((await memory.getThreadById({ threadId, resourceId })) !== null) return
    const now = new Date()
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Framework compatibility test thread',
        createdAt: now,
        updatedAt: now,
      },
    })
  }
  const recall = async () => {
    await ensureThread()
    return (
      await memory.recall({
        threadId,
        resourceId,
      })
    ).messages
  }
  const replaceHistory = async (history) => {
    const existing = await recall()
    if (existing.length > 0) {
      await memory.deleteMessages(existing.map((message) => message.id))
    }
    const now = Date.now() - (history.length + 1) * 1000
    await memory.saveMessages({
      messages: requireOrdinaryHistory(history).map((message, index) => ({
        id: randomUUID(),
        role: message.role,
        createdAt: new Date(now + index),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [{ type: 'text', text: message.content }],
        },
      })),
    })
  }
  return {
    async turn(text) {
      const result = await agent.generate(text, {
        memory: {
          resource: resourceId,
          thread: threadId,
        },
        maxSteps: 20,
      })
      return result.text
    },
    async editFirstUser(text) {
      const messages = await recall()
      const history = ordinaryHistory(messages, (message) => message.role)
      const index = history.findIndex((message) => message.role === 'user')
      if (index === -1) throw new Error('Mastra history has no user message')
      await replaceHistory(history.with(index, { role: 'user', content: text }))
    },
    async shortenLastExchange() {
      const messages = await recall()
      const index = messages.findLastIndex((message) => message.role === 'user')
      if (index === -1) throw new Error('Mastra history has no user exchange')
      await memory.deleteMessages(
        messages.slice(index).map((message) => message.id),
      )
    },
    async snapshotHistory() {
      return ordinaryHistory(await recall(), (message) => message.role)
    },
    async replaceHistory(history) {
      await replaceHistory(history)
    },
    async close() {
      await memory.settled()
      await storage.close()
    },
  }
}

const runtimeFactories = {
  langchain: createLangChainRuntime,
  'ai-sdk': createAiSdkRuntime,
  mastra: createMastraRuntime,
}

let runtime
let toolRequestId = 0
const pendingTools = new Map()

const requestTool = () => {
  toolRequestId += 1
  const id = toolRequestId
  writeReply({ id: 0, ok: true, event: 'tool', toolRequestId: id })
  return new Promise((resolve, reject) => {
    pendingTools.set(id, { resolve, reject })
  })
}

const handle = async (request) => {
  if (request.command === 'initialize') {
    if (runtime !== undefined) {
      throw new Error('Framework runner is already initialized')
    }
    const factory = runtimeFactories[request.framework]
    if (factory === undefined) {
      throw new Error(`Unknown framework: ${String(request.framework)}`)
    }
    runtime = await factory({ ...request, tool: requestTool })
    return undefined
  }
  if (runtime === undefined) {
    throw new Error('Framework runner is not initialized')
  }
  if (request.command === 'turn') {
    return runtime.turn(request.text)
  }
  if (request.command === 'edit_first_user') {
    await runtime.editFirstUser(request.text)
    return undefined
  }
  if (request.command === 'shorten_last_exchange') {
    await runtime.shortenLastExchange()
    return undefined
  }
  if (request.command === 'snapshot_history') {
    return { history: await runtime.snapshotHistory() }
  }
  if (request.command === 'replace_history') {
    await runtime.replaceHistory(request.history)
    return undefined
  }
  if (request.command === 'close') {
    await runtime.close()
    return undefined
  }
  throw new Error(`Unknown command: ${String(request.command)}`)
}

const settleTool = (request) => {
  const pending = pendingTools.get(request.toolRequestId)
  if (pending === undefined) {
    writeReply({
      id: request.id,
      ok: false,
      error: `Unknown tool request: ${String(request.toolRequestId)}`,
    })
    return
  }
  pendingTools.delete(request.toolRequestId)
  if (request.command === 'tool_error') {
    pending.reject(new Error(request.error))
  } else {
    pending.resolve(request.value)
  }
  writeReply({ id: request.id, ok: true })
}

let queue = Promise.resolve()
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', (line) => {
  let request
  try {
    request = JSON.parse(line)
  } catch (error) {
    writeReply({
      id: 0,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  if (request.command === 'tool_result' || request.command === 'tool_error') {
    settleTool(request)
    return
  }
  queue = queue.then(async () => {
    try {
      const result = await handle(request)
      writeReply({
        id: request.id,
        ok: true,
        ...(result === undefined
          ? {}
          : typeof result === 'string'
            ? { text: result }
            : result),
      })
    } catch (error) {
      writeReply({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
})
