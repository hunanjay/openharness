import { assertSupportedMessages } from '../core/messages.js'
import type { ContentBlock, Message, Response, ThinkingBlock, ToolResultBlock, ToolUseBlock } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'
import { parseSseStream } from '../utils/sse.js'

export type OpenAICompatibleVendor = 'openai' | 'deepseek' | 'volcengine' | 'qwen'

export const OPENAI_COMPATIBLE_BASE_URLS: Record<OpenAICompatibleVendor, string> = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  volcengine: 'https://ark.cn-beijing.volces.com/api/v3',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
}

export interface OpenAIProviderConfig {
  readonly vendor?: OpenAICompatibleVendor
  readonly baseUrl?: string
  readonly apiKey: string
  readonly model: string
  readonly maxTokens?: number
  readonly thinking?: boolean
  readonly temperature?: number
  readonly headers?: Record<string, string>
  readonly fetchImpl?: typeof fetch
}

interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  reasoning_content?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id: string
        type: 'function'
        function: { name: string; arguments: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
  }
}

/**
 * OpenAI Chat Completions compatible provider covering OpenAI, DeepSeek, Volcengine (Ark), and Qwen.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  readonly countInputTokens?: NonNullable<LLMProvider['countInputTokens']>

  constructor(private readonly config: OpenAIProviderConfig) {
    this.name = config.vendor ?? 'openai-compatible'
    const resolvedBase = config.baseUrl ?? (config.vendor ? OPENAI_COMPATIBLE_BASE_URLS[config.vendor] : undefined)
    if (!resolvedBase) {
      throw new Error('OpenAICompatibleProvider requires either `vendor` or `baseUrl`')
    }
    this.baseUrl = resolvedBase.replace(/\/+$/, '')
    this.fetchImpl = config.fetchImpl ?? fetch
    if (config.vendor === 'deepseek' && this.baseUrl === OPENAI_COMPATIBLE_BASE_URLS.deepseek) {
      if (config.model === 'deepseek-flash' || config.model === 'deepseek-v4-pro') {
        this.contextWindow = 1_048_576
        this.maxOutputTokens = config.maxTokens ?? 256_000
      } else if (config.model === 'deepseek-chat' || config.model === 'deepseek-reasoner') {
        this.contextWindow = 128_000
        this.maxOutputTokens = config.maxTokens ?? 8_192
      }
    } else if (config.vendor === 'openai' && this.baseUrl === OPENAI_COMPATIBLE_BASE_URLS.openai) {
      if (/^(gpt-4o|gpt-4\.1|o1|o3|o4)/i.test(config.model)) {
        this.contextWindow = 128_000
        this.maxOutputTokens = config.maxTokens ?? 16_384
      }
    } else if (config.vendor === 'qwen' && this.baseUrl === OPENAI_COMPATIBLE_BASE_URLS.qwen) {
      if (/^qwen-(plus|max|turbo|coder)/i.test(config.model)) {
        this.contextWindow = 131_072
        this.maxOutputTokens = config.maxTokens ?? 8_192
      }
    }
    if (config.vendor === 'volcengine' && this.baseUrl === OPENAI_COMPATIBLE_BASE_URLS.volcengine) {
      this.countInputTokens = async (system, messages, tools, signal) => {
        assertSupportedMessages(messages)
        const res = await this.fetchImpl('https://ark.cn-beijing.volces.com/api/compatible/v1/messages/count_tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': config.apiKey },
          body: JSON.stringify({
            model: config.model,
            ...(system.trim() ? { system } : {}),
            messages: messages.map(message => ({
              role: message.role,
              content: message.content.map(block => block.type === 'tool_result'
                ? { type: 'tool_result', tool_use_id: block.toolUseId, content: block.content, ...(block.isError ? { is_error: true } : {}) }
                : block),
            })),
            ...(tools.length ? { tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) } : {}),
          }),
          ...(signal ? { signal } : {}),
        })
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          throw new Error(`volcengine token counting error (${res.status}): ${text || res.statusText}`)
        }
        const data = await res.json() as { input_tokens?: unknown }
        if (!Number.isSafeInteger(data.input_tokens) || (data.input_tokens as number) < 0) throw new Error('volcengine token counting returned invalid input_tokens')
        // Messages and Chat Completions may serialize the same conversation differently.
        return { tokens: data.input_tokens as number, exact: false }
      }
    }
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
      messages: toOpenAIMessages(system, messages),
      ...(this.config.vendor === 'deepseek' && this.config.thinking !== undefined
        ? { thinking: { type: this.config.thinking ? 'enabled' : 'disabled' } }
        : {}),
      ...(this.config.maxTokens !== undefined ? { max_tokens: this.config.maxTokens } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
    }

    if (tools.length > 0) {
      body['tools'] = tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }))
    }

    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
        ...this.config.headers,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`${this.name} API error (${res.status}): ${text || res.statusText}`)
    }

    const data = (await res.json()) as OpenAIChatResponse
    const choice = data.choices?.[0]
    if (!choice?.message) {
      throw new Error(`${this.name} API returned no choices`)
    }

    if (choice.message.content != null && typeof choice.message.content !== 'string') throw new Error('Unsupported response content')
    const content: ContentBlock[] = []
    if (choice.message.reasoning_content) {
      content.push({ type: 'thinking', thinking: choice.message.reasoning_content })
    }
    if (choice.message.content) {
      content.push({ type: 'text', text: choice.message.content })
    }
    for (const tc of choice.message.tool_calls ?? []) {
      let parsedInput: Record<string, unknown> = {}
      try {
        parsedInput = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {}
      } catch {
        throw new Error(`OpenAI-compatible response returned invalid tool arguments for ${tc.function.name}`)
      }
      if (!tc.id || !tc.function.name || !parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) throw new Error('OpenAI-compatible response returned an invalid tool call')
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input: parsedInput,
      })
    }

    assertSupportedMessages([{ role: 'assistant', content }])
    const stopReason = mapOpenAIFinishReason(choice.finish_reason, content)
    return {
      content,
      stopReason,
      ...(data.usage
        ? {
            usage: {
              inputTokens: data.usage.prompt_tokens ?? 0,
              outputTokens: data.usage.completion_tokens ?? 0,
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
      stream: true,
      stream_options: { include_usage: true },
      messages: toOpenAIMessages(system, messages),
      ...(this.config.vendor === 'deepseek' && this.config.thinking !== undefined
        ? { thinking: { type: this.config.thinking ? 'enabled' : 'disabled' } }
        : {}),
      ...(this.config.maxTokens !== undefined ? { max_tokens: this.config.maxTokens } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
    }

    if (tools.length > 0) {
      body['tools'] = tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }))
    }

    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
        ...this.config.headers,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    })

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      throw new Error(`${this.name} API error (${res.status}): ${text || res.statusText}`)
    }

    let thinkingText = ''
    let answerText = ''
    let finishReason: string | null | undefined
    let streamDone = false
    let usage: { inputTokens: number; outputTokens: number } | undefined
    const toolCalls = new Map<number, { id: string; name: string; args: string }>()

    for await (const frame of parseSseStream(res.body)) {
      signal?.throwIfAborted()
      if (frame.data === '[DONE]') { streamDone = true; break }
      const chunk = JSON.parse(frame.data) as {
        choices?: Array<{
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            tool_calls?: Array<{
              index?: number
              id?: string
              function?: { name?: string; arguments?: string }
            }>
          }
          finish_reason?: string | null
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }

      if ('error' in chunk) throw new Error(`OpenAI-compatible stream error: ${frame.data}`)
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        }
      }

      const choice = chunk.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason

      const delta = choice.delta
      if (!delta) continue
      if ((delta.content != null && typeof delta.content !== 'string') || 'audio' in delta) throw new Error('Unsupported streaming content')

      if (delta.reasoning_content) {
        thinkingText += delta.reasoning_content
        yield { type: 'thinking_delta', text: delta.reasoning_content }
      }
      if (delta.content) {
        answerText += delta.content
        yield { type: 'text_delta', text: delta.content }
      }
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0
        const existing = toolCalls.get(idx) ?? { id: '', name: '', args: '' }
        if (tc.id) existing.id = tc.id
        if (tc.function?.name) existing.name += tc.function.name
        if (tc.function?.arguments) existing.args += tc.function.arguments
        toolCalls.set(idx, existing)
      }
    }

    if (!streamDone || !finishReason) throw new Error('OpenAI-compatible stream ended without a complete response')
    const content: ContentBlock[] = []
    if (thinkingText) content.push({ type: 'thinking', thinking: thinkingText })
    if (answerText) content.push({ type: 'text', text: answerText })
    for (const [, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      let parsedInput: Record<string, unknown> = {}
      try {
        parsedInput = tc.args ? (JSON.parse(tc.args) as Record<string, unknown>) : {}
      } catch {
        throw new Error(`OpenAI-compatible stream returned invalid tool arguments for ${tc.name}`)
      }
      if (!tc.id || !tc.name || !parsedInput || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) throw new Error('OpenAI-compatible stream returned an invalid tool call')
      content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: parsedInput })
    }

    yield {
      type: 'done',
      response: {
        content,
        stopReason: mapOpenAIFinishReason(finishReason, content),
        ...(usage ? { usage } : {}),
      },
    }
  }
}

function toOpenAIMessages(system: string, messages: readonly Message[]): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = []
  if (system.trim()) {
    out.push({ role: 'system', content: system })
  }

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const thinkings = msg.content.filter((b): b is ThinkingBlock => b.type === 'thinking').map(b => b.thinking)
      const texts = msg.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text)
      const toolUses = msg.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
      out.push({
        role: 'assistant',
        content: texts.length > 0 ? texts.join('\n') : null,
        ...(thinkings.length > 0 ? { reasoning_content: thinkings.join('\n') } : {}),
        ...(toolUses.length > 0
          ? {
              tool_calls: toolUses.map(tu => ({
                id: tu.id,
                type: 'function' as const,
                function: { name: tu.name, arguments: JSON.stringify(tu.input) },
              })),
            }
          : {}),
      })
      continue
    }

    const toolResults = msg.content.filter((b): b is ToolResultBlock => b.type === 'tool_result')
    for (const tr of toolResults) {
      out.push({
        role: 'tool',
        tool_call_id: tr.toolUseId,
        content: tr.content,
      })
    }

    const userTexts = msg.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text)
    if (userTexts.length > 0) {
      out.push({ role: 'user', content: userTexts.join('\n') })
    }
  }

  return out
}

function mapOpenAIFinishReason(reason: string | null | undefined, content: readonly ContentBlock[]): Response['stopReason'] {
  if (reason === 'length') return 'max_tokens'
  if (reason === 'tool_calls' || content.some(b => b.type === 'tool_use')) return 'tool_use'
  return 'end_turn'
}
