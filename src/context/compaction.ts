import { userText, type Message } from '../core/messages.js'
import { completeWithRetry, type LLMProvider, type ProviderRetryOptions, type ToolSchema } from '../providers/base.js'

export interface UsageCalibration {
  /** Number of messages in the conversation when the last exact usage was recorded. */
  readonly messageCount: number
  /** Total tokens (inputTokens + outputTokens) at that turn. */
  readonly totalTokens: number
}

export interface CompactionOptions {
  /** Compact when message count exceeds this threshold. Defaults to 24 when model limits are unknown. */
  readonly maxMessages?: number
  /** Number of recent messages to preserve verbatim. Defaults to 6 when model limits are unknown. */
  readonly keepRecent?: number
  /** Input-token threshold; model limits and output headroom must be configured by the caller. */
  readonly maxInputTokens?: number
  /** Optional usage calibration from the most recent LLM response in the same loop. */
  readonly lastUsage?: UsageCalibration
  /** Optional retry configuration for the summarization call. */
  readonly retry?: ProviderRetryOptions
}

const SUMMARY_INSTRUCTION = `Summarize the preceding conversation so another assistant can continue the task.
Preserve the user's goals and constraints, key findings, decisions and reasons, exact paths and identifiers, completed work, unresolved problems, and the next action. Incorporate any prior checkpoint and discard superseded information. Use concise sections and output only the summary; do not call tools.`

/** Approximate request size, including the system prompt and tool schemas. */
export function estimateInputTokens(
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[] = [],
  lastUsage?: UsageCalibration,
): number {
  if (
    lastUsage &&
    lastUsage.messageCount > 0 &&
    lastUsage.messageCount <= messages.length &&
    Number.isSafeInteger(lastUsage.totalTokens) &&
    lastUsage.totalTokens > 0
  ) {
    const deltaMessages = messages.slice(lastUsage.messageCount)
    const deltaTokens = deltaMessages.length > 0
      ? Math.ceil(Buffer.byteLength(JSON.stringify(deltaMessages), 'utf8') / 3)
      : 0
    return lastUsage.totalTokens + deltaTokens
  }
  // shortcut: byte count approximates tokens, use a provider-aware token meter when available.
  return Math.ceil(Buffer.byteLength(JSON.stringify({ system, messages, tools }), 'utf8') / 3)
}

/** Prefer a provider's exact request count; otherwise use a usage-calibrated or byte-based estimate. */
export async function measureInputTokens(
  provider: LLMProvider,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolSchema[] = [],
  signal?: AbortSignal,
  lastUsage?: UsageCalibration,
): Promise<{ tokens: number; exact: boolean }> {
  if (!provider.countInputTokens) {
    return { tokens: estimateInputTokens(system, messages, tools, lastUsage), exact: false }
  }
  const count = await provider.countInputTokens(system, messages, tools, signal)
  const measurement = typeof count === 'number' ? { tokens: count, exact: true } : count
  if (!measurement || !Number.isSafeInteger(measurement.tokens) || measurement.tokens < 0 || typeof measurement.exact !== 'boolean') throw new Error('Provider returned an invalid input token count')
  return measurement
}

/** Resolve DSH-style pressure thresholds only for providers with known model limits. */
export function compactionInputBudget(provider: LLMProvider, options: CompactionOptions = {}): number | undefined {
  if (options.maxInputTokens !== undefined) {
    if (!Number.isSafeInteger(options.maxInputTokens) || options.maxInputTokens <= 0) throw new Error('Context compaction: maxInputTokens must be a positive integer')
    return options.maxInputTokens
  }
  if (provider.contextWindow === undefined || provider.maxOutputTokens === undefined) return undefined
  if (!Number.isSafeInteger(provider.contextWindow) || provider.contextWindow <= 0 || !Number.isSafeInteger(provider.maxOutputTokens) || provider.maxOutputTokens < 0) throw new Error('Context compaction: invalid model limits')
  const available = provider.contextWindow - provider.maxOutputTokens - 65_536
  if (available <= 0) throw new Error('Context compaction: model limits leave no input budget')
  return Math.floor(Math.min(provider.contextWindow * 0.8, available))
}

/** Replace an older, tool-balanced prefix with a model-generated checkpoint. */
export async function maybeCompact(
  messages: readonly Message[],
  provider: LLMProvider,
  system: string,
  options: CompactionOptions = {},
  signal?: AbortSignal,
  tools: readonly ToolSchema[] = [],
): Promise<Message[]> {
  const budget = compactionInputBudget(provider, options)
  const maxMessages = options.maxMessages ?? (provider.contextWindow === undefined || provider.maxOutputTokens === undefined ? 24 : Infinity)
  let keepRecent = options.keepRecent ?? 6
  if (options.keepRecent === undefined && provider.contextWindow !== undefined && provider.maxOutputTokens !== undefined) {
    const retainTokens = Math.floor((provider.contextWindow - provider.maxOutputTokens) * 0.16)
    let retained = 0
    keepRecent = 0
    for (let i = messages.length - 1; i >= 0 && retained < retainTokens; i--) {
      retained += estimateInputTokens('', [messages[i]!])
      keepRecent++
    }
  }
  const overBudget = async (input: readonly Message[], calibration?: UsageCalibration) =>
    budget !== undefined && (await measureInputTokens(provider, system, input, tools, signal, calibration)).tokens > budget
  const initiallyOverBudget = await overBudget(messages, options.lastUsage)
  if (messages.length <= maxMessages && !initiallyOverBudget) return [...messages]
  if (keepRecent < 1 || messages.length <= keepRecent) {
    if (initiallyOverBudget) throw new Error('Context compaction failed: request exceeds the configured input budget and no safe history can be compacted')
    return [...messages]
  }

  const desiredCut = messages.length - keepRecent
  const pending = new Set<string>()
  let splitAt = 0
  for (let i = 0; i < desiredCut; i++) {
    for (const block of messages[i]!.content) {
      if (block.type === 'tool_use') pending.add(block.id)
      else if (block.type === 'tool_result') {
        if (!pending.delete(block.toolUseId)) return [...messages]
      }
    }
    if (pending.size === 0) splitAt = i + 1
  }
  if (!splitAt || messages.slice(splitAt).some((message, index) => index === 0 && message.content.some(block => block.type === 'tool_result'))) {
    if (initiallyOverBudget) throw new Error('Context compaction failed: no tool-balanced history fits the configured input budget')
    return [...messages]
  }

  const older = messages.slice(0, splitAt)
  signal?.throwIfAborted()
  const result = await completeWithRetry(provider, system, [...older, userText(SUMMARY_INSTRUCTION)], [], signal, options.retry)
  signal?.throwIfAborted()
  const summary = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (result.stopReason !== 'end_turn' || !summary || result.content.some(block => block.type === 'tool_use')) throw new Error('Context compaction failed: the summary was incomplete or empty')
  const checkpoint = userText(`[Earlier conversation checkpoint]\n${summary}`)
  const count = async (input: readonly Message[]) => budget !== undefined
    ? (await measureInputTokens(provider, system, input, tools, signal)).tokens
    : estimateInputTokens(system, input, tools)
  if (await count([checkpoint]) >= await count(older)) throw new Error('Context compaction failed: the summary did not reduce context size')
  const compacted = [checkpoint, ...messages.slice(splitAt)]
  if (await overBudget(compacted)) {
    if (splitAt === 1) throw new Error('Context compaction failed: the retained context exceeds the configured input budget')
    const { lastUsage: _discard, ...restOpts } = options
    return maybeCompact(compacted, provider, system, restOpts, signal, tools)
  }
  return compacted
}
