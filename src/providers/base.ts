import type { Message, Response } from '../core/messages.js'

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
  if (!provider.stream) {
    return { response: await provider.complete(system, messages, tools, signal), streamed: false }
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
  return { response: finalResponse, streamed: true }
}
