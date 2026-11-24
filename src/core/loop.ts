import { buildSystemPrompt, type SystemPromptOptions } from '../context/builder.js'
import { compactionInputBudget, measureInputTokens, maybeCompact, type CompactionOptions } from '../context/compaction.js'
import type { HarnessHooks } from '../extensions/hooks.js'
import { runProvider, type LLMProvider } from '../providers/base.js'
import type { Policy } from '../safety/permissions.js'
import type { SessionStoreHandle } from '../state/session.js'
import type { ToolRegistry, ToolResult } from '../tools/base.js'
import { headlessUI, type HarnessUI } from '../ui/cli.js'
import { EventBus } from './events.js'
import {
  assistantMessage,
  toolResultBlock,
  userText,
  type Message,
  type Response,
  type ToolResultBlock,
  type ToolUseBlock,
} from './messages.js'

export type RunMode = 'full_access' | 'ask_for_approve'

export interface RunOptions {
  readonly task: string
  readonly provider: LLMProvider
  readonly tools: ToolRegistry
  readonly policy: Policy
  readonly mode?: RunMode
  readonly cwd?: string
  readonly maxTurns?: number
  readonly system?: SystemPromptOptions
  readonly compaction?: CompactionOptions
  readonly hooks?: HarnessHooks
  readonly ui?: HarnessUI
  readonly events?: EventBus
  readonly session?: { readonly id: string; readonly store: SessionStoreHandle; readonly runId?: string; readonly model?: string }
  readonly signal?: AbortSignal
  readonly spillDir?: string
}

export interface RunResult {
  readonly response: Response
  readonly messages: readonly Message[]
  readonly turns: number
  readonly reason: 'completed' | 'max_turns' | 'max_tokens' | 'stopped'
}

/**
 * Minimal thin Agent Harness loop:
 * user -> LLM -> policy check -> tool execution -> observation -> compaction.
 */
export async function run(options: RunOptions): Promise<RunResult> {
  const cwd = options.cwd ?? process.cwd()
  const maxTurns = options.maxTurns ?? 50
  const ui = options.ui ?? headlessUI
  const events = options.events ?? new EventBus()
  const controller = new AbortController()
  const signal = options.signal ?? controller.signal
  const toolSchemas = options.tools.schemas()

  const resumed = options.session?.store.load()
  let messages: Message[] = resumed
    ? [...resumed.messages, userText(options.task)]
    : [userText(options.task)]

  const runId = options.session?.runId ?? `run-${Date.now()}`
  const unsubscribeSession = options.session ? events.on(event => options.session!.store.appendEvent({
    ...event, sessionId: options.session!.id, runId, provider: options.provider.name, model: options.session!.model ?? '',
  }), true) : undefined
  let lastResponse: Response = { content: [], stopReason: 'end_turn' }
  let turns = 0
  let started = false
  const runStartedAt = performance.now()
  try {
  events.emit({ type: 'run/start', task: options.task, timestamp: Date.now() })
  started = true

  for (let turn = 1; turn <= maxTurns; turn++) {
    signal.throwIfAborted()
    turns = turn
    events.emit({ type: 'turn/start', turn, timestamp: Date.now() })

    const system = buildSystemPrompt({
      cwd,
      provider: options.provider.name,
      ...(options.session?.model ? { model: options.session.model } : {}),
      runtimeContext: true,
      ...options.system,
    })
    const beforeCount = messages.length
    let compacted: Message[]
    try {
      compacted = await maybeCompact(messages, options.provider, system, options.compaction, signal, toolSchemas)
    } catch (error) {
      if (signal.aborted) throw error
      const threshold = compactionInputBudget(options.provider, options.compaction)
      let continued = false
      if (threshold !== undefined && options.provider.countInputTokens) {
        try {
          const measurement = await measureInputTokens(options.provider, system, messages, toolSchemas, signal)
          continued = measurement.exact && measurement.tokens <= threshold
        } catch { /* An unreliable token count cannot justify fallback. */ }
      }
      events.emit({ type: 'context/compact_error', turn, error: error instanceof Error ? error.message : String(error), continued, timestamp: Date.now() })
      if (!continued) throw error
      compacted = [...messages]
    }
    if (compacted.length !== messages.length || compacted.some((message, index) => message !== messages[index])) {
      events.emit({ type: 'context/compact', turn, beforeCount, afterCount: compacted.length, messages: compacted, timestamp: Date.now() })
      messages = compacted
    }
    const llmStartedAt = performance.now()
    events.emit({ type: 'llm/start', turn, timestamp: Date.now() })
    let response: Awaited<ReturnType<typeof runProvider>>
    try {
      response = await runProvider(
        options.provider, system, messages, toolSchemas,
        delta => {
          if (delta.type === 'text_delta') ui.onTextDelta?.(delta.text)
          else ui.onThinkingDelta?.(delta.text)
        }, signal,
      )
    } catch (error) {
      events.emit({ type: 'llm/error', turn, durationMs: performance.now() - llmStartedAt, error: error instanceof Error ? error.message : String(error), timestamp: Date.now() })
      throw error
    }
    const { response: resp, streamed } = response
    lastResponse = resp
    events.emit({ type: 'llm/response', turn, stopReason: resp.stopReason, durationMs: performance.now() - llmStartedAt, input: { system, messages: [...messages] }, output: resp, timestamp: Date.now() })

    messages.push(assistantMessage(resp.content))

    if (!streamed) {
      for (const block of resp.content) {
        if (block.type === 'text') ui.onText?.(block.text)
      }
    }

    if (resp.stopReason === 'max_tokens') {
      events.emit({ type: 'run/end', reason: 'max_tokens', turns, durationMs: performance.now() - runStartedAt, timestamp: Date.now() })
      return { response: resp, messages, turns, reason: 'max_tokens' }
    }

    const calls = resp.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
    if (calls.length === 0) {
      const shouldContinue = await options.hooks?.onStop?.(resp)
      if (!shouldContinue) {
        events.emit({ type: 'run/end', reason: 'completed', turns, durationMs: performance.now() - runStartedAt, timestamp: Date.now() })
        return { response: resp, messages, turns, reason: 'completed' }
      }
      continue
    }

    const results: ToolResultBlock[] = []
    for (const call of calls) {
      signal.throwIfAborted()
      const verdict = options.mode === 'full_access'
        ? 'allow'
        : await options.policy.check(call.name, call.input)
      let confirmed: boolean | undefined
      if (verdict === 'ask') confirmed = await ui.confirm(call)
      events.emit({ type: 'tool/decision', turn, tool: call.name, verdict, ...(confirmed !== undefined ? { confirmed } : {}), timestamp: Date.now() })

      let result: ToolResult
      let durationMs = 0
      if (verdict === 'deny') {
        result = { content: `denied by policy: ${call.name}`, isError: true }
      } else if (verdict === 'ask' && !confirmed) {
        result = { content: `rejected by user: ${call.name}`, isError: true }
      } else {
        signal.throwIfAborted()
        const toolStartedAt = performance.now()
        events.emit({ type: 'tool/start', turn, tool: call.name, callId: call.id, timestamp: Date.now() })
        try {
          result = await executeWithHooks(call, options, { signal, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) })
          durationMs = performance.now() - toolStartedAt
        } catch (error) {
          events.emit({ type: 'tool/error', turn, tool: call.name, callId: call.id, durationMs: performance.now() - toolStartedAt, error: error instanceof Error ? error.message : String(error), timestamp: Date.now() })
          throw error
        }
      }
      events.emit({ type: 'tool/result', turn, tool: call.name, callId: call.id, input: call.input, output: result.content, isError: Boolean(result.isError), durationMs, timestamp: Date.now() })

      results.push(toolResultBlock(call.id, result.content, Boolean(result.isError)))
    }

    messages.push({ role: 'user', content: results })


  }

  events.emit({ type: 'run/end', reason: 'max_turns', turns, durationMs: performance.now() - runStartedAt, timestamp: Date.now() })
  return { response: lastResponse, messages, turns, reason: 'max_turns' }
  } catch (error) {
    if (started) {
      events.emit({ type: 'run/end', reason: signal.aborted ? 'stopped' : 'failed', turns, durationMs: performance.now() - runStartedAt, error: error instanceof Error ? error.message : String(error), timestamp: Date.now() })
    }
    throw error
  } finally { unsubscribeSession?.() }
}

async function executeWithHooks(
  call: ToolUseBlock,
  options: RunOptions,
  ctx: { signal: AbortSignal; cwd?: string },
): Promise<ToolResult> {
  await options.hooks?.preTool?.(call)
  const raw = await options.tools.run(call.name, call.input, ctx, options.spillDir)
  const modified = await options.hooks?.postTool?.(call, raw)
  return modified ?? raw
}
