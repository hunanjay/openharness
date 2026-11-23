import { userText, type Message } from '../core/messages.js'
import type { LLMProvider, ToolSchema } from '../providers/base.js'

export interface CompactionOptions {
  /** Compact when message count exceeds this threshold. Defaults to 24. */
  readonly maxMessages?: number
  /** Number of recent messages to preserve verbatim. Defaults to 6. */
  readonly keepRecent?: number
  /** Input-token threshold; model limits and output headroom must be configured by the caller. */
  readonly maxInputTokens?: number
}

const SUMMARY_INSTRUCTION = `Summarize the preceding conversation so another assistant can continue the task.
Preserve the user's goals and constraints, key findings, decisions and reasons, exact paths and identifiers, completed work, unresolved problems, and the next action. Incorporate any prior checkpoint and discard superseded information. Use concise sections and output only the summary; do not call tools.`

/** Approximate request size, including the system prompt and tool schemas. */
export function estimateInputTokens(system: string, messages: readonly Message[], tools: readonly ToolSchema[] = []): number {
  // shortcut: byte count approximates tokens, use a provider-aware token meter when available.
  return Math.ceil(Buffer.byteLength(JSON.stringify({ system, messages, tools }), 'utf8') / 3)
}

/** Prefer a provider's exact request count; otherwise use an approximate size estimate. */
export function measureInputTokens(provider: LLMProvider, system: string, messages: readonly Message[], tools: readonly ToolSchema[] = []): { tokens: number; exact: boolean } {
  if (!provider.countInputTokens) return { tokens: estimateInputTokens(system, messages, tools), exact: false }
  const tokens = provider.countInputTokens(system, messages, tools)
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('Provider returned an invalid input token count')
  return { tokens, exact: true }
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
  const maxMessages = options.maxMessages ?? 24
  const keepRecent = options.keepRecent ?? 6
  const overBudget = (input: readonly Message[]) => options.maxInputTokens !== undefined && measureInputTokens(provider, system, input, tools).tokens > options.maxInputTokens
  if (messages.length <= maxMessages && !overBudget(messages)) return [...messages]
  if (keepRecent < 1 || messages.length <= keepRecent + 1) {
    if (overBudget(messages)) throw new Error('Context compaction failed: request exceeds the configured input budget and no safe history can be compacted')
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
    if (overBudget(messages)) throw new Error('Context compaction failed: no tool-balanced history fits the configured input budget')
    return [...messages]
  }

  const older = messages.slice(0, splitAt)
  signal?.throwIfAborted()
  const result = await provider.complete(system, [...older, userText(SUMMARY_INSTRUCTION)], [], signal)
  signal?.throwIfAborted()
  const summary = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (result.stopReason !== 'end_turn' || !summary || result.content.some(block => block.type === 'tool_use')) throw new Error('Context compaction failed: the summary was incomplete or empty')
  const checkpoint = userText(`[Earlier conversation checkpoint]\n${summary}`)
  if (measureInputTokens(provider, system, [checkpoint], tools).tokens >= measureInputTokens(provider, system, older, tools).tokens) throw new Error('Context compaction failed: the summary did not reduce context size')
  const compacted = [checkpoint, ...messages.slice(splitAt)]
  if (overBudget(compacted)) {
    if (splitAt === 1) throw new Error('Context compaction failed: the retained context exceeds the configured input budget')
    return maybeCompact(compacted, provider, system, options, signal, tools)
  }
  return compacted
}
