import { antigravityLaunch } from './antigravity.js'
import { claudeLaunch } from './claude.js'
import { codexLaunch } from './codex.js'
import { fixtureLaunch } from './fixture.js'
import { grokLaunch } from './grok.js'
import type { BackendLaunch, BackendName, BackendOptions } from './types.js'

export type {
  BackendLaunch,
  BackendName,
  BackendOptions,
  DiscoveredMcpServer,
  McpLaunchConfiguration,
} from './types.js'
export { BackendConfigurationError } from './types.js'

export function createBackendLaunch(
  backend: BackendName,
  options: BackendOptions,
): BackendLaunch {
  switch (backend) {
    case 'claude':
      return claudeLaunch(options)
    case 'codex':
      return codexLaunch(options)
    case 'grok':
      return grokLaunch(options)
    case 'antigravity':
      return antigravityLaunch(options)
    case 'fixture':
      return fixtureLaunch(options)
  }
}
