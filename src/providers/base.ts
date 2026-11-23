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

export async function runProvider(
  provider: LLMProvider,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[],
  onDelta?: (delta: Exclude<StreamDelta, { type: 'done' }>) => void,
  signal?: AbortSignal,
): Promise<{ response: Response; streamed: boolean }> {
  assertSupportedMessages(messages)
  if (!provider.stream) {
    const response = await provider.complete(system, messages, tools, signal)
    assertSupportedMessages([{ role: 'assistant', content: response.content }])
    return { response, streamed: false }
  }

  let finalResponse: Response | undefined
  for await (const delta of provider.stream(system, messages, tools, signal)) {
    if (delta.type === 'done') {
      finalResponse = delta.response
    } else {
      onDelta?.(delta)
    }
  }

  if (!finalResponse) {
    throw new Error(`Provider "${provider.name}" stream ended without a final response`)
  }
  assertSupportedMessages([{ role: 'assistant', content: finalResponse.content }])
  return { response: finalResponse, streamed: true }
}
