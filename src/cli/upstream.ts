import { BridgeError } from '../domain/chat-completion.js'

export interface UpstreamTarget {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model: string
}

export interface UpstreamResponse {
  readonly status: number
  readonly contentType: string
  readonly body: ReadableStream<Uint8Array> | null
}

/** Forward a chat-completion body to an OpenAI-compatible API unchanged except for the model id. */
export async function forwardChatCompletion(
  target: UpstreamTarget,
  body: Readonly<Record<string, unknown>>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<UpstreamResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (target.apiKey !== undefined)
    headers['authorization'] = `Bearer ${target.apiKey}`
  let response: Response
  try {
    response = await fetch(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, model: target.model }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
  } catch (cause: unknown) {
    if (signal.aborted)
      throw new BridgeError('cancelled', 'request disconnected', null)
    if (cause instanceof DOMException && cause.name === 'TimeoutError')
      throw new BridgeError('timeout', 'upstream request timed out', null)
    throw new BridgeError(
      'session_unavailable',
      `upstream is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`,
      null,
    )
  }
  return {
    status: response.status,
    contentType:
      response.headers.get('content-type') ?? 'application/json; charset=utf-8',
    body: response.body,
  }
}
