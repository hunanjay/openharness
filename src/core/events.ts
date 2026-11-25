import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Message, Response } from './messages.js'

export type HarnessEvent =
  | { readonly type: 'run/start'; readonly task: string; readonly timestamp: number }
  | { readonly type: 'turn/start'; readonly turn: number; readonly timestamp: number }
  | { readonly type: 'llm/start'; readonly turn: number; readonly timestamp: number }
  | { readonly type: 'llm/retry'; readonly turn: number; readonly attempt: number; readonly delayMs: number; readonly error: string; readonly timestamp: number }
  | { readonly type: 'llm/error'; readonly turn: number; readonly durationMs: number; readonly error: string; readonly timestamp: number }
  | { readonly type: 'llm/response'; readonly turn: number; readonly stopReason: string; readonly durationMs?: number; readonly input: { readonly system: string; readonly messages: readonly Message[] }; readonly output: Response; readonly timestamp: number }
  | { readonly type: 'tool/decision'; readonly turn: number; readonly tool: string; readonly verdict: 'allow' | 'ask' | 'deny'; readonly confirmed?: boolean; readonly timestamp: number }
  | { readonly type: 'tool/start'; readonly turn: number; readonly tool: string; readonly callId: string; readonly timestamp: number }
  | { readonly type: 'tool/error'; readonly turn: number; readonly tool: string; readonly callId: string; readonly durationMs: number; readonly error: string; readonly timestamp: number }
  | { readonly type: 'tool/result'; readonly turn: number; readonly tool: string; readonly callId: string; readonly input: Record<string, unknown>; readonly output: string; readonly isError: boolean; readonly durationMs: number; readonly timestamp: number }
  | { readonly type: 'context/compact_error'; readonly turn: number; readonly error: string; readonly continued: boolean; readonly timestamp: number }
  | { readonly type: 'context/compact'; readonly turn: number; readonly beforeCount: number; readonly afterCount: number; readonly messages: readonly Message[]; readonly timestamp: number }
  | { readonly type: 'run/end'; readonly reason: 'completed' | 'max_turns' | 'max_tokens' | 'stopped' | 'failed'; readonly turns: number; readonly durationMs?: number; readonly error?: string; readonly timestamp: number }

export type EventListener = (event: HarnessEvent) => void

export class EventBus {
  private readonly listeners = new Set<EventListener>()
  readonly history: HarnessEvent[] = []

  constructor(private readonly traceFilePath?: string) {}

  emit(event: HarnessEvent): void {
    this.history.push(event)
    if (this.traceFilePath) {
      mkdirSync(dirname(this.traceFilePath), { recursive: true })
      appendFileSync(this.traceFilePath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 })
    }
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  on(listener: EventListener, first = false): () => void {
    if (first) {
      const existing = [...this.listeners]
      this.listeners.clear()
      this.listeners.add(listener)
      for (const current of existing) this.listeners.add(current)
    } else this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
