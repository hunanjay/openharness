import { assertSupportedMessages } from '../core/messages.js'
import type { ContentBlock, Message, Response } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'
import { streamMessagesSse } from './messages-sse.js'

export interface AnthropicProviderConfig {
  readonly apiKey: string
  readonly model: string
  readonly baseUrl?: string
  readonly maxTokens?: number
  readonly apiVersion?: string
  readonly fetchImpl?: typeof fetch
}

interface AnthropicResponse {
  content?: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  >
  stop_reason?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
  }
}

function resolveAnthropicModelLimits(model: string, maxTokens: number): { contextWindow?: number; maxOutputTokens?: number } {
  if (/^claude-(3|4|sonnet|opus|haiku)/i.test(model)) {
    return { contextWindow: 200_000, maxOutputTokens: maxTokens }
  }
  return {}
}

/**
 * Anthropic Messages API provider (/v1/messages).
 */
export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic'
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  private readonly baseUrl: string
  private readonly apiVersion: string
  private readonly maxTokens: number
  private readonly fetchImpl: typeof fetch

  constructor(private readonly config: AnthropicProviderConfig) {
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '')
    this.apiVersion = config.apiVersion ?? '2023-06-01'
    this.maxTokens = config.maxTokens ?? 4096
    this.fetchImpl = config.fetchImpl ?? fetch
    const limits = resolveAnthropicModelLimits(config.model, this.maxTokens)
    if (limits.contextWindow !== undefined) this.contextWindow = limits.contextWindow
    if (limits.maxOutputTokens !== undefined) this.maxOutputTokens = limits.maxOutputTokens
  }

  async complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response> {
    assertSupportedMessages(messages)
    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: this.maxTokens,
      ...(system.trim() ? { system } : {}),
      messages: messages.map(m => ({
        role: m.role,
        content: m.content.map(block => {
          if (block.type === 'tool_result') {
            return {
              type: 'tool_result',
              tool_use_id: block.toolUseId,
              content: block.content,
              ...(block.isError ? { is_error: true } : {}),
            }
          }
          return block
        }),
      })),
    }

    if (tools.length > 0) {
      body['tools'] = tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }))
    }

    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': this.apiVersion,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`anthropic API error (${res.status}): ${text || res.statusText}`)
    }

    const data = (await res.json()) as AnthropicResponse
    const content: ContentBlock[] = (data.content ?? []).map(block => {
      if (block.type === 'text') return { type: 'text', text: block.text }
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

  async *stream(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    assertSupportedMessages(messages)
    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: this.maxTokens,
      stream: true,
      ...(system.trim() ? { system } : {}),
      messages: messages.map(m => ({
        role: m.role,
        content: m.content.map(block => {
          if (block.type === 'tool_result') {
            return {
              type: 'tool_result',
              tool_use_id: block.toolUseId,
              content: block.content,
              ...(block.isError ? { is_error: true } : {}),
            }
          }
          return block
        }),
      })),
    }

    if (tools.length > 0) {
      body['tools'] = tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }))
    }

    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': this.apiVersion,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      throw new Error(`anthropic API error (${res.status}): ${text || res.statusText}`)
    }

    yield* streamMessagesSse(res.body, signal)
  }
}
