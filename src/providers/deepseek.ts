import { assertSupportedMessages } from '../core/messages.js'
import type { ContentBlock, Message, Response } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'
import { streamMessagesSse } from './messages-sse.js'

export interface DeepSeekProviderConfig {
  readonly apiKey: string
  readonly model: string
  /** Defaults to DeepSeek's native Messages API root: https://api.deepseek.com/anthropic */
  readonly baseUrl?: string
  readonly maxTokens?: number
  readonly thinking?: boolean
  readonly effort?: 'low' | 'high' | 'max'
  readonly temperature?: number
  readonly fetchImpl?: typeof fetch
}

interface DeepSeekMessagesResponse {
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

/**
 * Native DeepSeek Messages API provider (/v1/messages), supporting thinking blocks and effort control.
 */
export class DeepSeekProvider implements LLMProvider {
  readonly name = 'deepseek-native'
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  private readonly baseUrl: string
  private readonly maxTokens: number
  private readonly fetchImpl: typeof fetch

  constructor(private readonly config: DeepSeekProviderConfig) {
    this.baseUrl = (config.baseUrl ?? 'https://api.deepseek.com/anthropic').replace(/\/+$/, '')
    this.maxTokens = config.maxTokens ?? 8192
    if (!config.baseUrl || this.baseUrl === 'https://api.deepseek.com/anthropic') {
      if (config.model === 'deepseek-flash' || config.model === 'deepseek-v4-pro') {
        this.contextWindow = 1_048_576
        this.maxOutputTokens = this.maxTokens
      } else if (config.model === 'deepseek-chat' || config.model === 'deepseek-reasoner') {
        this.contextWindow = 128_000
        this.maxOutputTokens = this.maxTokens
      }
    }
    this.fetchImpl = config.fetchImpl ?? fetch
  }

  async complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response> {
    assertSupportedMessages(messages)
    const endpoint = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: this.maxTokens,
      ...(system.trim() ? { system } : {}),
      ...(this.config.thinking !== undefined
        ? { thinking: { type: this.config.thinking ? 'enabled' : 'disabled' } }
        : {}),
      ...(this.config.effort ? { output_config: { effort: this.config.effort } } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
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

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`deepseek API error (${res.status}): ${text || res.statusText}`)
    }

    const data = (await res.json()) as DeepSeekMessagesResponse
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

  async *stream(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    assertSupportedMessages(messages)
    const endpoint = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl}/messages`
      : `${this.baseUrl}/v1/messages`

    const body: Record<string, unknown> = {
      model: this.config.model,
      max_tokens: this.maxTokens,
      stream: true,
      ...(system.trim() ? { system } : {}),
      ...(this.config.thinking !== undefined
        ? { thinking: { type: this.config.thinking ? 'enabled' : 'disabled' } }
        : {}),
      ...(this.config.effort ? { output_config: { effort: this.config.effort } } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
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

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      throw new Error(`deepseek API error (${res.status}): ${text || res.statusText}`)
    }

    yield* streamMessagesSse(res.body, signal)
  }
}
