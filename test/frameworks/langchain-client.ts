import type { FrameworkClientFactory } from './client.js'
import { createFrameworkProcessClient } from './process-client.js'

export const createLangChainClient: FrameworkClientFactory = async (options) =>
  createFrameworkProcessClient('langchain', options)
