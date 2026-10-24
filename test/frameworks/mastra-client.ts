import type { FrameworkClientFactory } from './client.js'
import { createFrameworkProcessClient } from './process-client.js'

export const createMastraClient: FrameworkClientFactory = async (options) =>
  createFrameworkProcessClient('mastra', options)
