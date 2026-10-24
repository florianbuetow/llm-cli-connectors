export interface FrameworkClientOptions {
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly tool: () => Promise<string>
  readonly unsupportedParameter?: true
}

export interface FrameworkHistoryMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

export interface FrameworkClient {
  turn(text: string): Promise<string>
  editFirstUser(text: string): Promise<void>
  shortenLastExchange(): Promise<void>
  snapshotHistory(): Promise<readonly FrameworkHistoryMessage[]>
  replaceHistory(history: readonly FrameworkHistoryMessage[]): Promise<void>
  close(): Promise<void>
}

export type FrameworkClientFactory = (
  options: FrameworkClientOptions,
) => Promise<FrameworkClient>

export interface FrameworkClientRegistration {
  readonly name: 'langchain' | 'ai-sdk' | 'mastra'
  readonly create: FrameworkClientFactory
}
