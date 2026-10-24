import { createAiSdkClient } from './ai-sdk-client.js'
import type { FrameworkClientRegistration } from './client.js'
import { createLangChainClient } from './langchain-client.js'
import { createMastraClient } from './mastra-client.js'

export const frameworkClientFactories: readonly FrameworkClientRegistration[] =
  [
    { name: 'langchain', create: createLangChainClient },
    { name: 'ai-sdk', create: createAiSdkClient },
    { name: 'mastra', create: createMastraClient },
  ]
