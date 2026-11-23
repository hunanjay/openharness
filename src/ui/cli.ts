import type { ToolUseBlock } from '../core/messages.js'

export interface HarnessUI {
  confirm(call: ToolUseBlock): Promise<boolean> | boolean
  onText?(text: string): void
  onTextDelta?(delta: string): void
  onThinkingDelta?(delta: string): void
}

/**
 * Default non-interactive UI handler (denies 'ask' verdicts unless overridden).
 */
export const headlessUI: HarnessUI = {
  confirm: () => false,
}
