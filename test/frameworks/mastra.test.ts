import { createMastraClient } from './mastra-client.js'
import { defineFrameworkSuite } from './suite.js'

defineFrameworkSuite({ name: 'mastra', create: createMastraClient })
