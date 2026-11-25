import { assertSupportedMessages, type Message, type Response } from '../core/messages.js'

export interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export type StreamDelta =
  | { readonly type: 'thinking_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'done'; readonly response: Response }

export interface LLMProvider {
  readonly name: string
  /** Context and output limits when known for the selected model. */
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  /** Count the serialized request, including system and tools; declare whether the count is exact. */
  countInputTokens?(system: string, messages: readonly Message[], tools: readonly ToolSchema[], signal?: AbortSignal): number | { tokens: number; exact: boolean } | Promise<number | { tokens: number; exact: boolean }>
  complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response>
  stream?(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta>
}

export interface ProviderRetryOptions {
  /** Maximum number of retry attempts on transient 429/5xx or network errors (default 2; 0 disables retries). */
  readonly maxRetries?: number
  /** Base backoff delay in milliseconds (default 500ms, doubles each attempt). */
  readonly baseDelayMs?: number
  readonly onRetry?: (info: { readonly attempt: number; readonly delayMs: number; readonly error: string }) => void
}

export function isRetryableProviderError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  if (/API error \((408|409|429|500|502|503|504|529)\)/i.test(msg)) return true
  if (/\b(fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|network error|overloaded)\b/i.test(msg)) return true
  return false
}

async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (delayMs <= 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted during retry backoff'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function completeWithRetry(
  provider: LLMProvider,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[],
  signal?: AbortSignal,
  retry?: ProviderRetryOptions,
): Promise<Response> {
  const maxRetries = Math.max(0, retry?.maxRetries ?? 2)
  const baseDelayMs = Math.max(0, retry?.baseDelayMs ?? 500)
  let attempt = 0
  for (;;) {
    signal?.throwIfAborted()
    try {
      return await provider.complete(system, messages, tools, signal)
    } catch (error) {
      if (signal?.aborted || attempt >= maxRetries || !isRetryableProviderError(error)) {
        throw error
      }
      attempt++
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1)
      retry?.onRetry?.({
        attempt,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      })
      await sleepWithAbort(delayMs, signal)
    }
  }
}

export async function runProvider(
  provider: LLMProvider,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[],
  onDelta?: (delta: Exclude<StreamDelta, { type: 'done' }>) => void,
  signal?: AbortSignal,
  retry?: ProviderRetryOptions,
): Promise<{ response: Response; streamed: boolean }> {
  assertSupportedMessages(messages)
  const maxRetries = Math.max(0, retry?.maxRetries ?? 2)
  const baseDelayMs = Math.max(0, retry?.baseDelayMs ?? 500)

  if (!provider.stream) {
    const response = await completeWithRetry(provider, system, messages, tools, signal, retry)
    assertSupportedMessages([{ role: 'assistant', content: response.content }])
    return { response, streamed: false }
  }

  let attempt = 0
  for (;;) {
    signal?.throwIfAborted()
    let emittedDelta = false
    let finalResponse: Response | undefined
    try {
      for await (const delta of provider.stream(system, messages, tools, signal)) {
        if (delta.type === 'done') {
          finalResponse = delta.response
        } else {
          emittedDelta = true
          onDelta?.(delta)
        }
      }
      if (!finalResponse) {
        throw new Error(`Provider "${provider.name}" stream ended without a final response`)
      }
      assertSupportedMessages([{ role: 'assistant', content: finalResponse.content }])
      return { response: finalResponse, streamed: true }
    } catch (error) {
      // Only retry a stream if no partial text/thinking deltas have been emitted to the UI yet.
      if (emittedDelta || signal?.aborted || attempt >= maxRetries || !isRetryableProviderError(error)) {
        throw error
      }
      attempt++
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1)
      retry?.onRetry?.({
        attempt,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      })
      await sleepWithAbort(delayMs, signal)
    }
  }
}
