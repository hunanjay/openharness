export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ThinkingBlock {
  readonly type: 'thinking'
  readonly thinking: string
  readonly signature?: string
}

export interface ToolUseBlock {
  readonly type: 'tool_use'
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
}

export interface ToolResultBlock {
  readonly type: 'tool_result'
  readonly toolUseId: string
  readonly content: string
  readonly isError?: boolean
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock

export interface Message {
  readonly role: 'user' | 'assistant'
  readonly content: readonly ContentBlock[]
}

export interface Usage {
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface Response {
  readonly content: readonly ContentBlock[]
  readonly stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
  readonly usage?: Usage
}

export function userText(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }] }
}

export function assistantMessage(content: readonly ContentBlock[]): Message {
  return { role: 'assistant', content }
}

export function toolResultBlock(toolUseId: string, content: string, isError = false): ToolResultBlock {
  return isError
    ? { type: 'tool_result', toolUseId, content, isError: true }
    : { type: 'tool_result', toolUseId, content }
}

/** The current provider contract supports textual messages and textual tool results only. */
export function assertSupportedMessages(messages: readonly Message[]): void {
  for (const message of messages) {
    if ((message.role !== 'user' && message.role !== 'assistant') || !Array.isArray(message.content)) throw new Error('Unsupported message format')
    for (const block of message.content) {
      if (!block || typeof block !== 'object') throw new Error('Unsupported content block')
      if (block.type === 'text' && typeof block.text === 'string') continue
      if (block.type === 'thinking' && typeof block.thinking === 'string') continue
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' && block.input && typeof block.input === 'object' && !Array.isArray(block.input)) continue
      if (block.type === 'tool_result' && typeof block.toolUseId === 'string' && typeof block.content === 'string') continue
      throw new Error('Unsupported content block or non-text tool result')
    }
  }
}
