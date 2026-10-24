export type Command =
  | { readonly kind: 'help' }
  | { readonly kind: 'serve'; readonly config: string }
  | { readonly kind: 'mcp'; readonly config: string }

export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export const USAGE = `Usage:
  llm-cli-connectors serve --config <file>  Start the local Chat Completions server
  llm-cli-connectors mcp --config <file>    Run the per-session stdio MCP server
  llm-cli-connectors --help                 Show this help

Exit codes:
  0  success
  1  runtime failure
  2  usage error
`

export function parseArguments(argv: readonly string[]): Command {
  if (argv.length === 0) {
    throw new UsageError('missing command')
  }
  const [command, ...rest] = argv
  if (command === '--help' || command === '-h') {
    return { kind: 'help' }
  }
  if (command === 'serve' || command === 'mcp') {
    if (
      rest.length !== 2 ||
      rest[0] !== '--config' ||
      rest[1] === undefined ||
      rest[1].length === 0
    ) {
      throw new UsageError(`${command} requires --config <file>`)
    }
    return { kind: command, config: rest[1] }
  }
  throw new UsageError(`unknown command: ${command}`)
}
