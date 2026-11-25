import { buildSystemPrompt, type SystemPromptOptions } from '../context/builder.js'
import { compactionInputBudget, measureInputTokens, maybeCompact, type CompactionOptions, type UsageCalibration } from '../context/compaction.js'
import type { HarnessHooks } from '../extensions/hooks.js'
import { runProvider, type LLMProvider, type ProviderRetryOptions } from '../providers/base.js'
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
  /** Maximum concurrent parallel tool calls per batch (default 10; 1 forces serial execution). */
  readonly maxParallelToolCalls?: number
  readonly system?: SystemPromptOptions
  readonly compaction?: CompactionOptions
  readonly retry?: ProviderRetryOptions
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
  let lastUsage: UsageCalibration | undefined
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
    const retryConfig: ProviderRetryOptions = {
      ...options.retry,
      onRetry: info => {
        options.retry?.onRetry?.(info)
        events.emit({ type: 'llm/retry', turn, attempt: info.attempt, delayMs: info.delayMs, error: info.error, timestamp: Date.now() })
      },
    }
    const compactionOpts: CompactionOptions = {
      ...options.compaction,
      ...(options.compaction?.lastUsage ?? lastUsage ? { lastUsage: options.compaction?.lastUsage ?? lastUsage! } : {}),
      retry: options.compaction?.retry ?? retryConfig,
    }
    let compacted: Message[]
    try {
      compacted = await maybeCompact(messages, options.provider, system, compactionOpts, signal, toolSchemas)
    } catch (error) {
      if (signal.aborted) throw error
      const threshold = compactionInputBudget(options.provider, compactionOpts)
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
      lastUsage = undefined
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
        }, signal, retryConfig,
      )
    } catch (error) {
      events.emit({ type: 'llm/error', turn, durationMs: performance.now() - llmStartedAt, error: error instanceof Error ? error.message : String(error), timestamp: Date.now() })
      throw error
    }
    const { response: resp, streamed } = response
    lastResponse = resp
    events.emit({ type: 'llm/response', turn, stopReason: resp.stopReason, durationMs: performance.now() - llmStartedAt, input: { system, messages: [...messages] }, output: resp, timestamp: Date.now() })

    messages.push(assistantMessage(resp.content))
    if (resp.usage && resp.usage.inputTokens > 0) {
      lastUsage = {
        messageCount: messages.length,
        totalTokens: resp.usage.inputTokens + Math.max(0, resp.usage.outputTokens),
      }
    }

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

    const results = await executeToolBatch(calls, options, { signal, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) }, turn, events)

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

async function executeToolBatch(
  calls: readonly ToolUseBlock[],
  options: RunOptions,
  ctx: { signal: AbortSignal; cwd?: string },
  turn: number,
  events: EventBus,
): Promise<ToolResultBlock[]> {
  const ui = options.ui ?? headlessUI
  const maxParallel = Math.max(1, options.maxParallelToolCalls ?? 10)
  const results: ToolResultBlock[] = []
  let idx = 0

  while (idx < calls.length) {
    const isGroupParallel = maxParallel > 1 && options.tools.isParallel(calls[idx]!.name)
    const group: ToolUseBlock[] = [calls[idx]!]
    idx++
    if (isGroupParallel) {
      while (idx < calls.length && options.tools.isParallel(calls[idx]!.name)) {
        group.push(calls[idx]!)
        idx++
      }
    }

    // 1. Policy & HITL approvals run in model order before dispatch.
    const approvedCalls: Array<{
      index: number
      call: ToolUseBlock
      immediate?: ToolResult
    }> = []

    for (let i = 0; i < group.length; i++) {
      const call = group[i]!
      ctx.signal.throwIfAborted()
      const verdict = options.mode === 'full_access'
        ? 'allow'
        : await options.policy.check(call.name, call.input)
      let confirmed: boolean | undefined
      if (verdict === 'ask') confirmed = await ui.confirm(call)
      events.emit({
        type: 'tool/decision',
        turn,
        tool: call.name,
        verdict,
        ...(confirmed !== undefined ? { confirmed } : {}),
        timestamp: Date.now(),
      })

      if (verdict === 'deny') {
        approvedCalls.push({ index: i, call, immediate: { content: `denied by policy: ${call.name}`, isError: true } })
      } else if (verdict === 'ask' && !confirmed) {
        approvedCalls.push({ index: i, call, immediate: { content: `rejected by user: ${call.name}`, isError: true } })
      } else {
        approvedCalls.push({ index: i, call })
      }
    }

    // 2. Execute approved calls in a bounded rolling pool, committing results in model order.
    const outcomes: Array<{ result?: ToolResult; durationMs: number; error?: unknown } | undefined> = new Array(group.length)
    let cursor = 0
    let firstError: unknown
    const runWorker = async () => {
      while (cursor < approvedCalls.length) {
        const item = approvedCalls[cursor++]!
        if (item.immediate) {
          outcomes[item.index] = { result: item.immediate, durationMs: 0 }
          continue
        }
        if (ctx.signal.aborted || firstError !== undefined) {
          if (firstError === undefined) {
            try { ctx.signal.throwIfAborted() } catch (err) { firstError = err }
          }
          break
        }
        const toolStartedAt = performance.now()
        events.emit({ type: 'tool/start', turn, tool: item.call.name, callId: item.call.id, timestamp: Date.now() })
        try {
          const result = await executeWithHooks(item.call, options, ctx)
          outcomes[item.index] = { result, durationMs: performance.now() - toolStartedAt }
        } catch (error) {
          const durationMs = performance.now() - toolStartedAt
          events.emit({
            type: 'tool/error',
            turn,
            tool: item.call.name,
            callId: item.call.id,
            durationMs,
            error: error instanceof Error ? error.message : String(error),
            timestamp: Date.now(),
          })
          outcomes[item.index] = { durationMs, error }
          firstError ??= error
        }
      }
    }

    const poolSize = isGroupParallel ? Math.min(maxParallel, approvedCalls.length) : 1
    await Promise.all(Array.from({ length: poolSize }, () => runWorker()))

    for (let i = 0; i < group.length; i++) {
      const call = group[i]!
      const outcome = outcomes[i]
      if (!outcome?.result) {
        firstError ??= outcome?.error
        continue
      }
      events.emit({
        type: 'tool/result',
        turn,
        tool: call.name,
        callId: call.id,
        input: call.input,
        output: outcome.result.content,
        isError: Boolean(outcome.result.isError),
        durationMs: outcome.durationMs,
        timestamp: Date.now(),
      })
      results.push(toolResultBlock(call.id, outcome.result.content, Boolean(outcome.result.isError)))
    }
    if (firstError !== undefined) throw firstError
  }

  return results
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
