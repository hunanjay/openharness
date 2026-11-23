import { userText, type Message } from '../core/messages.js'
import type { LLMProvider } from '../providers/base.js'

export interface CompactionOptions {
  /** Compact when message count exceeds this threshold. Defaults to 24. */
  readonly maxMessages?: number
  /** Number of recent messages to preserve verbatim. Defaults to 6. */
  readonly keepRecent?: number
  /** Approximate input-token threshold; model limits and output headroom must be configured by the caller. */
  readonly maxInputTokens?: number
}

const SUMMARY_INSTRUCTION = `Summarize the preceding conversation so another assistant can continue the task.
Preserve the user's goals and constraints, key findings, decisions and reasons, exact paths and identifiers, completed work, unresolved problems, and the next action. Incorporate any prior checkpoint and discard superseded information. Use concise sections and output only the summary; do not call tools.`

/** Replace an older, tool-balanced prefix with a model-generated checkpoint. */
export async function maybeCompact(
  messages: readonly Message[],
  provider: LLMProvider,
  system: string,
  options: CompactionOptions = {},
  signal?: AbortSignal,
): Promise<Message[]> {
  const maxMessages = options.maxMessages ?? 24
  const keepRecent = options.keepRecent ?? 6
  // shortcut: characters only approximate tokens, use a provider-aware token meter when model budgets are available.
  const estimatedTokens = Math.ceil(JSON.stringify(messages).length / 3)
  if (messages.length <= maxMessages && (options.maxInputTokens === undefined || estimatedTokens <= options.maxInputTokens)) return [...messages]
  if (keepRecent < 1 || messages.length <= keepRecent + 1) return [...messages]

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
  if (!splitAt || messages.slice(splitAt).some((message, index) => index === 0 && message.content.some(block => block.type === 'tool_result'))) return [...messages]

  const older = messages.slice(0, splitAt)
  signal?.throwIfAborted()
  const result = await provider.complete(system, [...older, userText(SUMMARY_INSTRUCTION)], [], signal)
  signal?.throwIfAborted()
  const summary = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (result.stopReason !== 'end_turn' || !summary || result.content.some(block => block.type === 'tool_use')) throw new Error('Context compaction failed: the summary was incomplete or empty')
  const checkpoint = userText(`[Earlier conversation checkpoint]\n${summary}`)
  if (JSON.stringify(checkpoint).length >= JSON.stringify(older).length) throw new Error('Context compaction failed: the summary did not reduce context size')
  return [checkpoint, ...messages.slice(splitAt)]
}
