import { assertSupportedMessages, type ContentBlock, type Message, type Response } from '../core/messages.js'
import type { StreamDelta, ToolSchema } from './base.js'
import { parseSseStream } from '../utils/sse.js'

export interface MessagesApiRawResponse {
  content?: Array<
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string; signature?: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  >
  stop_reason?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
  }
}

export function buildMessagesRequestBody(
  model: string,
  maxTokens: number,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  assertSupportedMessages(messages)
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    ...(system.trim() ? { system } : {}),
    ...extra,
    messages: messages.map(m => ({
      role: m.role,
      content: m.content.map(block =>
        block.type === 'tool_result'
          ? {
              type: 'tool_result',
              tool_use_id: block.toolUseId,
              content: block.content,
              ...(block.isError ? { is_error: true } : {}),
            }
          : block,
      ),
    })),
  }
  if (tools.length > 0) {
    body['tools'] = tools.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }))
  }
  return body
}

export function parseMessagesResponse(data: MessagesApiRawResponse): Response {
  const content: ContentBlock[] = (data.content ?? []).map(block => {
    if (block.type === 'text') return { type: 'text', text: block.text }
    if (block.type === 'thinking') {
      return {
        type: 'thinking',
        thinking: block.thinking,
        ...(block.signature !== undefined ? { signature: block.signature } : {}),
      }
    }
    return { type: 'tool_use', id: block.id, name: block.name, input: block.input }
  })
  assertSupportedMessages([{ role: 'assistant', content }])
  const stopReason: Response['stopReason'] =
    data.stop_reason === 'max_tokens'
      ? 'max_tokens'
      : data.stop_reason === 'tool_use' || content.some(b => b.type === 'tool_use')
        ? 'tool_use'
        : 'end_turn'
  return {
    content,
    stopReason,
    ...(data.usage
      ? {
          usage: {
            inputTokens: data.usage.input_tokens ?? 0,
            outputTokens: data.usage.output_tokens ?? 0,
          },
        }
      : {}),
  }
}

interface MessagesSseEvent {
  type?: string
  index?: number
  content_block?:
    | { type: 'text'; text?: string }
    | { type: 'thinking'; thinking?: string; signature?: string }
    | { type: 'tool_use'; id: string; name: string }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
    partial_json?: string
    stop_reason?: string
  }
  usage?: {
    input_tokens?: number
    output_tokens?: number
  }
}

type ActiveBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; rawJson: string }

/**
 * Parses an Anthropic / DeepSeek `/v1/messages` SSE response into StreamDeltas and a final Response.
 */
export async function* streamMessagesSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<StreamDelta> {
  const blocks = new Map<number, ActiveBlock>()
  let stopReasonRaw: string | undefined
  let messageStopped = false
  let inputTokens = 0
  let outputTokens = 0

  for await (const frame of parseSseStream(body)) {
    signal?.throwIfAborted()
    if (!frame.data || frame.data === '[DONE]') continue
    const ev = JSON.parse(frame.data) as MessagesSseEvent

    if (ev.type === 'error' || frame.event === 'error') throw new Error(`Messages stream error: ${frame.data}`)
    if (ev.type === 'message_stop') messageStopped = true
    if (ev.type === 'message_start' && ev.usage) {
      inputTokens = ev.usage.input_tokens ?? inputTokens
    } else if (ev.type === 'content_block_start' && ev.index !== undefined && ev.content_block) {
      if (ev.content_block.type === 'text') {
        blocks.set(ev.index, { type: 'text', text: ev.content_block.text ?? '' })
      } else if (ev.content_block.type === 'thinking') {
        blocks.set(ev.index, {
          type: 'thinking',
          thinking: ev.content_block.thinking ?? '',
          ...(ev.content_block.signature !== undefined ? { signature: ev.content_block.signature } : {}),
        })
      } else if (ev.content_block.type === 'tool_use') {
        blocks.set(ev.index, { type: 'tool_use', id: ev.content_block.id, name: ev.content_block.name, rawJson: '' })
      } else {
        throw new Error('Unsupported streaming content block')
      }
    } else if (ev.type === 'content_block_delta' && ev.index !== undefined && ev.delta) {
      const block = blocks.get(ev.index)
      if (!block) continue
      if (ev.delta.type === 'text_delta' && ev.delta.text && block.type === 'text') {
        block.text += ev.delta.text
        yield { type: 'text_delta', text: ev.delta.text }
      } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking && block.type === 'thinking') {
        block.thinking += ev.delta.thinking
        yield { type: 'thinking_delta', text: ev.delta.thinking }
      } else if (ev.delta.type === 'signature_delta' && ev.delta.signature && block.type === 'thinking') {
        block.signature = (block.signature ?? '') + ev.delta.signature
      } else if (ev.delta.type === 'input_json_delta' && ev.delta.partial_json && block.type === 'tool_use') {
        block.rawJson += ev.delta.partial_json
      }
    } else if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stopReasonRaw = ev.delta.stop_reason
      if (ev.usage?.output_tokens !== undefined) outputTokens = ev.usage.output_tokens
    }
  }

  if (!messageStopped || !stopReasonRaw) throw new Error('Messages stream ended without a complete response')

  const content: ContentBlock[] = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, block]): ContentBlock => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      if (block.type === 'thinking') {
        return {
          type: 'thinking',
          thinking: block.thinking,
          ...(block.signature !== undefined ? { signature: block.signature } : {}),
        }
      }
      let input: Record<string, unknown> = {}
      try {
        input = block.rawJson ? (JSON.parse(block.rawJson) as Record<string, unknown>) : {}
      } catch {
        throw new Error(`Messages stream returned invalid tool arguments for ${block.name}`)
      }
      if (!block.id || !block.name || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Messages stream returned an invalid tool call')
      return { type: 'tool_use', id: block.id, name: block.name, input }
    })

  const stopReason: Response['stopReason'] =
    stopReasonRaw === 'max_tokens'
      ? 'max_tokens'
      : stopReasonRaw === 'tool_use' || content.some(b => b.type === 'tool_use')
        ? 'tool_use'
        : 'end_turn'

  yield {
    type: 'done',
    response: {
      content,
      stopReason,
      ...(inputTokens > 0 || outputTokens > 0 ? { usage: { inputTokens, outputTokens } } : {}),
    },
  }
}
