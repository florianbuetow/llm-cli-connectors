import { createAiSdkClient } from './ai-sdk-client.js'
import { defineFrameworkSuite } from './suite.js'

defineFrameworkSuite({ name: 'ai-sdk', create: createAiSdkClient })
