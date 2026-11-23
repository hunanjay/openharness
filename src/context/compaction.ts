import { userText, type Message } from '../core/messages.js'

export interface CompactionOptions {
  /** Compact when message count exceeds this threshold. Defaults to 24. */
  readonly maxMessages?: number
  /** Number of recent messages to preserve verbatim. Defaults to 6. */
  readonly keepRecent?: number
}

/**
 * Compacts older conversation turns into a structured summary when history grows past maxMessages.
 */
export function maybeCompact(messages: readonly Message[], options: CompactionOptions = {}): Message[] {
  const maxMessages = options.maxMessages ?? 24
  const keepRecent = options.keepRecent ?? 6

  if (messages.length <= maxMessages || messages.length <= keepRecent + 1) {
    return [...messages]
  }

  const splitAt = messages.length - keepRecent
  const older = messages.slice(0, splitAt)
  const recent = messages.slice(splitAt)

  const toolNames = new Set<string>()
  let userTurns = 0
  for (const msg of older) {
    if (msg.role === 'user') userTurns++
    for (const block of msg.content) {
      if (block.type === 'tool_use') toolNames.add(block.name)
    }
  }

  const summary = [
    `[Compacted ${older.length} earlier messages (${userTurns} user turns)]`,
    toolNames.size > 0 ? `Tools used: ${[...toolNames].join(', ')}` : 'Tools used: none',
  ].join('\n')

  return [userText(summary), ...recent]
}
