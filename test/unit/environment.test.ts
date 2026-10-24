import { describe, expect, it } from 'vitest'
import { launchEnvironment } from '../../src/cli/environment.js'
import type { ModelConfiguration } from '../../src/cli/configuration.js'

const model: ModelConfiguration = {
  id: 'claude',
  backend: 'claude',
  workspace: '/tmp',
  executable: '/bin/claude',
  model: 'sonnet',
  settings: {},
  environment: { CUSTOM: 'explicit' },
}

describe('CLI environment', () => {
  it('preserves login context and only the selected backend authentication', () => {
    const result = launchEnvironment(
      {
        HOME: '/home/user',
        PATH: '/bin',
        TERM: 'xterm',
        LC_ALL: 'C',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        ANTHROPIC_API_KEY: 'claude-test-value',
        OPENAI_API_KEY: 'codex-test-value',
        ROUTER_SECRET: 'never-forward',
        AWS_SECRET_ACCESS_KEY: 'never-forward',
      },
      model,
    )
    expect(result).toEqual({
      HOME: '/home/user',
      PATH: '/bin',
      TERM: 'xterm',
      LC_ALL: 'C',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      ANTHROPIC_API_KEY: 'claude-test-value',
      CUSTOM: 'explicit',
    })
  })
  it.each(['codex', 'grok', 'antigravity', 'fixture'] as const)(
    'has an explicit environment policy for %s',
    (backend) => {
      expect(
        launchEnvironment(
          { HOME: '/original', ROUTER_SECRET: 'private' },
          { ...model, backend, environment: { HOME: '/configured' } },
        ),
      ).toEqual({ HOME: '/configured' })
    },
  )
})
