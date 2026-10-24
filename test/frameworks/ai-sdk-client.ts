import type { FrameworkClientFactory } from './client.js'
import { createFrameworkProcessClient } from './process-client.js'

export const createAiSdkClient: FrameworkClientFactory = async (options) =>
  createFrameworkProcessClient('ai-sdk', options)
