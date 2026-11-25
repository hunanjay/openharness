import type { Message, Response } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'
import { buildMessagesRequestBody, parseMessagesResponse, streamMessagesSse, type MessagesApiRawResponse } from './messages-sse.js'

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

  private extraOptions(stream = false): Record<string, unknown> {
    return {
      ...(stream ? { stream: true } : {}),
      ...(this.config.thinking !== undefined
        ? { thinking: { type: this.config.thinking ? 'enabled' : 'disabled' } }
        : {}),
      ...(this.config.effort ? { output_config: { effort: this.config.effort } } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
    }
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<globalThis.Response> {
    const endpoint = this.baseUrl.endsWith('/v1') ? `${this.baseUrl}/messages` : `${this.baseUrl}/v1/messages`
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
    return res
  }

  async complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response> {
    const body = buildMessagesRequestBody(this.config.model, this.maxTokens, system, messages, tools, this.extraOptions(false))
    const res = await this.post(body, signal)
    return parseMessagesResponse((await res.json()) as MessagesApiRawResponse)
  }

  async *stream(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    const body = buildMessagesRequestBody(this.config.model, this.maxTokens, system, messages, tools, this.extraOptions(true))
    const res = await this.post(body, signal)
    if (!res.body) throw new Error('deepseek API error: missing response stream body')
    yield* streamMessagesSse(res.body, signal)
  }
}
