import type { Message, Response } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'
import { buildMessagesRequestBody, parseMessagesResponse, streamMessagesSse, type MessagesApiRawResponse } from './messages-sse.js'

export interface AnthropicProviderConfig {
  readonly apiKey: string
  readonly model: string
  readonly baseUrl?: string
  readonly maxTokens?: number
  readonly apiVersion?: string
  readonly fetchImpl?: typeof fetch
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
    if (/^claude-(3|4|sonnet|opus|haiku)/i.test(config.model)) {
      this.contextWindow = 200_000
      this.maxOutputTokens = this.maxTokens
    }
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<globalThis.Response> {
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
    return res
  }

  async complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response> {
    const body = buildMessagesRequestBody(this.config.model, this.maxTokens, system, messages, tools)
    const res = await this.post(body, signal)
    return parseMessagesResponse((await res.json()) as MessagesApiRawResponse)
  }

  async *stream(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    const body = buildMessagesRequestBody(this.config.model, this.maxTokens, system, messages, tools, { stream: true })
    const res = await this.post(body, signal)
    if (!res.body) throw new Error('anthropic API error: missing response stream body')
    yield* streamMessagesSse(res.body, signal)
  }
}
