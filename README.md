# llm-cli-connectors

Expose a locally installed Claude Code, Codex, Grok, or Gemini Antigravity CLI through an OpenAI-compatible, non-streaming Chat Completions API. The bridge keeps provider authentication in the CLI's existing login and gives each conversation its own sandboxed CLI session.

## Quick start

### Requirements

- macOS, Linux, or Windows through WSL2
- Node.js 24 or newer, npm, and tmux
- At least one supported CLI installed and already authenticated

On Windows, run the bridge and CLI tools inside WSL2. The bridge preserves the existing CLI login; it does not start a login flow or copy provider credentials into its configuration.

### Clone and build

```bash
git clone https://github.com/florianbuetow/llm-cli-connectors
cd llm-cli-connectors
npm ci
npm run build
```

`npm ci` installs the checked-in dependency versions. You can install only the CLI backend you plan to use; the examples below use Codex.

### Choose a CLI, workspace, and model

Make sure Codex is installed and signed in. Choose a trusted project directory for the CLI to use, then run these commands from that directory:

```bash
codex --version
command -v codex
pwd
```

`command -v codex` prints the executable path. `pwd` prints the absolute workspace path. The `model` value in the configuration is the name accepted by your installed Codex CLI (the examples use `gpt-6-sol`). The `id` is a separate alias that your HTTP and framework clients send; this example uses `codex-local`.

Generate a local bridge API key and save a one-backend configuration under your home directory. Replace `gpt-6-sol` if your installed CLI uses a different model name.

```bash
export CODEX_EXECUTABLE="$(command -v codex)"
export BRIDGE_WORKSPACE="$(pwd)"
export CODEX_MODEL="gpt-6-sol"
export BRIDGE_API_KEY="$(node --input-type=commonjs -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"

node --input-type=module <<'NODE'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const { BRIDGE_API_KEY, CODEX_EXECUTABLE, BRIDGE_WORKSPACE, CODEX_MODEL } =
  process.env
if (!BRIDGE_API_KEY || !CODEX_EXECUTABLE || !BRIDGE_WORKSPACE || !CODEX_MODEL) {
  throw new Error('Set the Codex path, workspace, model, and bridge API key first')
}

const configDirectory = join(homedir(), '.config', 'llm-cli-connectors')
const stateDirectory = join(homedir(), '.local', 'state', 'llm-cli-connectors')
const configPath = join(configDirectory, 'server.json')
await mkdir(configDirectory, { recursive: true, mode: 0o700 })
await mkdir(stateDirectory, { recursive: true, mode: 0o700 })

const config = {
  host: '127.0.0.1',
  port: 43123,
  stateDirectory,
  socketPath: join(stateDirectory, 'router.sock'),
  requestTimeoutMs: 120000,
  toolTimeoutMs: 120000,
  idleTimeoutMs: 900000,
  maxBodyBytes: 1048576,
  credentials: [{ key: BRIDGE_API_KEY, scope: 'local-agents' }],
  models: [
    {
      id: 'codex-local',
      backend: 'codex',
      executable: CODEX_EXECUTABLE,
      workspace: BRIDGE_WORKSPACE,
      model: CODEX_MODEL,
      settings: {},
      environment: {},
    },
  ],
}
await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
  encoding: 'utf8',
  mode: 0o600,
})
await chmod(configPath, 0o600)
console.log(`Saved private server configuration to ${configPath}`)
NODE
```

The generated `BRIDGE_API_KEY` authenticates clients to this local bridge. It is not a Codex or provider API key. The config file is created with private file permissions and should not be committed or shared.

### Start the bridge

In a terminal at the cloned repository root, start the server and leave it
running. Return to the clone if you changed to a different workspace directory
while creating the configuration:

```bash
cd /path/to/llm-cli-connectors
just run serve --config "$HOME/.config/llm-cli-connectors/server.json"
```

With `just` installed, this command builds and starts the bridge. Without `just`,
start the build created earlier directly:

```bash
node dist/index.js serve --config "$HOME/.config/llm-cli-connectors/server.json"
```

The server prints its base URL as JSON, for example:

```json
{ "baseUrl": "http://127.0.0.1:43123/v1" }
```

Runtime diagnostics go to stderr. The server only binds to loopback addresses.

For a persistent tmux session instead of the foreground command above, run
`just start`. It starts `just run serve --config data/runtime/server.json` in
the exact tmux session `llm-cli-connectors-bridge` and is safe to repeat. The
`data/` directory is gitignored; create that file by copying the tracked
`server.template.json` and filling in your paths, bridge key, and models. Only
the template is ever committed.

When the bridge runs in a tmux session named `llm-cli-connectors-bridge`, stop
it gracefully with:

```bash
just stop
```

This sends an interrupt to that exact tmux session. The bridge then closes its
HTTP server and every open backend session before the tmux session exits. Pass
a different exact session name as the first argument when needed, for example
`just stop integration-bridge`.

Run `just debug` in another terminal to inspect backend sessions on the
bridge's separate tmux socket. Like `tmon`, it waits for an unattached session
and opens the newest one read-only. Detach with Ctrl-b d to return to your
terminal, or press q while waiting.

### Send the first request

In a second terminal, load the bridge key from the private config without printing it, then send a request. The `model` field is the configured alias, `codex-local`.

```bash
export BRIDGE_API_KEY="$(node --input-type=commonjs -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).credentials[0].key)' "$HOME/.config/llm-cli-connectors/server.json")"

curl -fsS http://127.0.0.1:43123/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"codex-local","messages":[{"role":"user","content":"Reply with exactly: hello"}],"stream":false}'
```

### Connect an agent framework

Run these examples in a Node.js app with the listed SDK package installed. Set `BRIDGE_API_KEY` in that app's environment using the command above, and use the same configured model alias.

**LangChain.js** (`npm install @langchain/openai`):

```js
import { ChatOpenAICompletions } from '@langchain/openai'

const model = new ChatOpenAICompletions({
  model: 'codex-local',
  apiKey: process.env.BRIDGE_API_KEY,
  configuration: { baseURL: 'http://127.0.0.1:43123/v1' },
  streaming: false,
  disableStreaming: true,
  outputVersion: 'v1',
  maxRetries: 0,
})
const reply = await model.invoke('Reply with exactly: hello')
console.log(reply.content)
```

**Vercel AI SDK** (`npm install ai @ai-sdk/openai-compatible`):

```js
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText } from 'ai'

const provider = createOpenAICompatible({
  name: 'llm-cli-connectors',
  baseURL: 'http://127.0.0.1:43123/v1',
  apiKey: process.env.BRIDGE_API_KEY,
})
const { text } = await generateText({
  model: provider.chatModel('codex-local'),
  prompt: 'Reply with exactly: hello',
  maxRetries: 0,
})
console.log(text)
```

**Mastra** (`npm install @mastra/core`):

```js
import { Agent } from '@mastra/core/agent'

const agent = new Agent({
  id: 'local-codex',
  name: 'Local Codex',
  instructions: 'Answer the user clearly.',
  model: {
    providerId: 'llm-cli-connectors',
    modelId: 'codex-local',
    url: 'http://127.0.0.1:43123/v1',
    apiKey: process.env.BRIDGE_API_KEY,
    api: 'chat',
    headers: { Connection: 'close' },
  },
  maxRetries: 0,
})
const reply = await agent.generate('Reply with exactly: hello')
console.log(reply.text)
```

If you change the configured port, update the base URL in the framework client too. The bridge supports non-streaming Chat Completions; leave streaming disabled and avoid automatic retries when you need each request to make one CLI turn.

## Troubleshooting

- **Connection refused:** Keep the `serve` process running and use the base URL it printed. If port `43123` is occupied, choose a free port in `server.json` and update the client URL.
- **401 Unauthorized:** The client's `BRIDGE_API_KEY` must exactly match the key in `credentials[0].key`. The bridge key is separate from provider authentication.
- **Model not configured:** Send the model `id` from `server.json` (for example, `codex-local`), not the vendor model string such as `gpt-6-sol`.
- **CLI exits during launch:** Confirm the configured executable path with `command -v codex`, verify the CLI works with its existing login, and check that the configured model and workspace are accepted by that CLI.

## Configuration and API reference

The server requires explicit configuration; it has no defaults for paths, credentials, models, or timeouts. The quick-start script writes the full configuration shape. Add more entries to `models` to expose additional locally installed CLIs. Give each one a unique `id`, an absolute executable path, an absolute trusted workspace, and a model name accepted by that CLI.

### API pass-through

A model entry with `"backend": "api"` forwards requests to a named OpenAI-compatible API instead of a CLI. Declare the APIs once under `upstreams`, then reference them by name from any number of models:

```json
{
  "upstreams": {
    "lmstudio": { "baseUrl": "http://127.0.0.1:1234/v1" },
    "ollama": { "baseUrl": "http://127.0.0.1:11434/v1" },
    "openrouter": {
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKeyEnv": "OPENROUTER_API_KEY"
    }
  },
  "models": [
    {
      "id": "qwen-local",
      "backend": "api",
      "upstream": "lmstudio",
      "model": "qwen3-0.6b-mlx"
    },
    {
      "id": "router-model",
      "backend": "api",
      "upstream": "openrouter",
      "model": "vendor/model"
    }
  ]
}
```

`baseUrl` must be an `http` or `https` URL ending at the API version root; the bridge appends `/chat/completions`. `apiKeyEnv` names an environment variable of the `serve` process whose value is sent as the bearer token; omit it for local servers without authentication. A configured variable that is unset stops `serve` before it binds the port. Clients still authenticate with the bridge key. The request body is forwarded as is, with only `model` replaced by the upstream model id, and the upstream status, content type, and body are relayed unchanged, so streaming and tool calls work exactly as the upstream supports them. Pass-through models take no `executable`, `workspace`, `settings`, or `environment` and never create a CLI session.

Supported model settings are capability-gated:

| Setting                | Supported backends               |
| ---------------------- | -------------------------------- |
| `reasoning_effort`     | Claude, Codex, Grok, Antigravity |
| `verbosity`            | Codex                            |
| `temperature`, `top_p` | Grok                             |

Unknown setting names and unsupported backend settings are rejected before a CLI session starts. `reasoning_effort` and `verbosity` require nonempty strings; `temperature` must be finite and between 0 and 2; `top_p` must be finite and between 0 and 1. The selected CLI interprets vendor-specific string values.

The API implements `POST /v1/chat/completions`, `GET /v1/models`, and `GET /v1/models/{id}`. Its supported subset includes text messages and text content parts, system/developer/user/assistant/tool roles, one choice, serial function tools, `tool_choice` values `auto` and `none`, and text responses. A positive integer `max_tokens` is accepted for compatibility but is not enforced by CLI backends. `stream: true`, parallel tool calls, multiple choices, images, audio, files, and unsupported generation parameters return explicit errors.

The bridge renders those HTTP messages as readable CLI prompts. The system text
starts with `SYSTEM PROMPT:`, developer text with `DEVELOPER INSTRUCTIONS:`, user turns with `MESSAGE FROM USER:`, and tool
results with `RESULT FROM TOOL CALL:`. Interactive CLIs never receive a raw
JSON message array.

Function `parameters` schemas must explicitly declare `"type": "object"` at the root. Primitive and array roots, and roots without a type, are rejected before a session is allocated. Object properties may contain supported nested primitive, array, and object schemas.

Clients execute their own tools. The bridge returns a standard assistant `tool_calls` message, retains the blocked MCP invocation, and resolves it when the next request contains the matching tool result. Each tool result must follow its matching assistant function call.

## Conversation routing

Authentication authorizes an access scope; it does not identify a conversation. Multiple agents may share one API key.

For each request, the router compares `messages.slice(0, -1)` with each available CLI session's complete stored history in the same authorization scope and launch configuration. A match reuses that session and injects only the last message. No match starts a new CLI session with the complete supplied history.

This also applies to valid history ending with a tool result after the original session has retired or the launch settings change: a new CLI receives the entire history. Malformed tool histories are rejected before reserving a session, leaving existing conversations and pending tool calls intact. Busy sessions are reserved atomically and cannot accept another active request.

## How it works

```text
Agent framework
    │  OpenAI-compatible HTTP
    ▼
Local router
    │  exact history lookup, lifecycle, response correlation
    ▼
tmux session ──► sandboxed CLI
                     │ stdio MCP
                     ▼
                bridge sidecar
                     │ authenticated Unix-socket callback
                     └────────────────────────────► local router
```

The bridge does not add an OS sandbox wrapper. Each backend adapter removes native execution tools and enables the CLI's own sandbox; permission skipping is used only with native sandboxing enabled. These vendor controls do not promise confinement of the entire CLI process. Starting the sidecar does not make the CLI ready: the router waits for a readiness callback after the MCP tool catalog has been delivered. A turn-completion hook, where configured, signals completion without exposing answer text to the terminal or model-visible tool arguments.

## Development and validation

```bash
just init
just build
just test
just test-frameworks
just test-coverage
just test-mutation
just ci
```

`just init` installs development dependencies, enables the configured local pre-commit hook, and creates the ignored `reports/` directory. TypeScript, Knip, Stryker, and Oxlint configs are under `config/`. CI also creates ignored `coverage/`, `.stryker-tmp/`, and `.codeql-db/` artifacts. Run `just destroy` to remove generated dependencies, builds, reports, and validation caches.

The offline suite exercises local HTTP, Unix sockets, tmux, stdio MCP, the packed npm artifact, and LangChain.js, Vercel AI SDK, and Mastra against a deterministic CLI fixture. Authenticated live provider smoke tests are separate and use the installed CLIs' existing account logins. Use `just smoke-frameworks --config <file> --report reports/framework-smoke.json`; subset runs report which backends and frameworks did not run. Do not interpret a subset as full matrix acceptance.

The host environments are macOS, Linux, and Windows through WSL2. Linux/WSL2 launch branches are covered by unit tests; run live smoke tests on an authenticated host to verify a particular installation. Development and full validation also require Semgrep, codespell, CodeQL, Gitleaks, ShellCheck, and shfmt. `just ci` runs these checks; no check requires hosted services or live network data.

## License

[MIT License](LICENSE)
