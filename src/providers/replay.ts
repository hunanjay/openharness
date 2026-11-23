import type { Message, Response } from '../core/messages.js'
import type { LLMProvider, StreamDelta, ToolSchema } from './base.js'

export interface RecordedCall {
  readonly system: string
  readonly messages: readonly Message[]
  readonly tools: readonly ToolSchema[]
}

/**
 * Deterministic keyless provider for offline tests and trajectory replay.
 */
export class ReplayProvider implements LLMProvider {
  readonly name = 'replay'
  readonly calls: RecordedCall[] = []
  private cursor = 0

  constructor(private readonly responses: readonly Response[]) {}

  async complete(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): Promise<Response> {
    signal?.throwIfAborted()
    this.calls.push({ system, messages: structuredClone(messages), tools })
    const next = this.responses[this.cursor++]
    if (!next) {
      throw new Error(`ReplayProvider: no scripted response for call #${this.cursor}`)
    }
    return next
  }

  async *stream(
    system: string,
    messages: readonly Message[],
    tools: readonly ToolSchema[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    const response = await this.complete(system, messages, tools, signal)
    for (const block of response.content) {
      if (block.type === 'thinking') {
        for (const chunk of chunkText(block.thinking, 12)) {
          signal?.throwIfAborted()
          await Promise.resolve()
          yield { type: 'thinking_delta', text: chunk }
        }
      } else if (block.type === 'text') {
        for (const chunk of chunkText(block.text, 12)) {
          signal?.throwIfAborted()
          await Promise.resolve()
          yield { type: 'text_delta', text: chunk }
        }
      }
    }
    yield { type: 'done', response }
  }
}

function chunkText(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) {
    out.push(text.slice(i, i + size))
  }
  return out
}
