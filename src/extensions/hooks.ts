import type { Response, ToolUseBlock } from '../core/messages.js'
import type { ToolResult } from '../tools/base.js'

export interface HarnessHooks {
  preTool?(call: ToolUseBlock): Promise<void> | void
  postTool?(call: ToolUseBlock, result: ToolResult): Promise<ToolResult | void> | ToolResult | void
  onStop?(response: Response): Promise<boolean | void> | boolean | void
}
