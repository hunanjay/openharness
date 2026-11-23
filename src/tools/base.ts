import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolSchema } from '../providers/base.js'
import type { PathSandbox } from '../safety/sandbox.js'

export interface ToolContext {
  readonly cwd: string
  readonly sandbox: PathSandbox
  readonly signal: AbortSignal
  readonly spillDir?: string
}

export interface ToolResult {
  readonly content: string
  readonly isError?: boolean
}

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult
}

export interface ToolRegistryOptions {
  readonly timeoutMs?: number
  readonly maxOutputChars?: number
}

/**
 * Tool registry with built-in timeout, exception capture, and output truncation/spill.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>()
  private readonly timeoutMs: number
  private readonly maxOutputChars: number

  constructor(options: ToolRegistryOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxOutputChars = options.maxOutputChars ?? 16_000
  }

  register(tool: Tool): this {
    this.tools.set(tool.name, tool)
    return this
  }

  schemas(): ToolSchema[] {
    return [...this.tools.values()].map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
  }

  async run(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      return { content: `Tool not found: ${name}`, isError: true }
    }

    const controller = new AbortController()
    const onParentAbort = () => controller.abort(ctx.signal.reason)
    ctx.signal.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error(`Tool "${name}" timed out after ${this.timeoutMs}ms`)), this.timeoutMs)

    try {
      const scopedCtx: ToolContext = { ...ctx, signal: controller.signal }
      const raw = await Promise.resolve(tool.run(args, scopedCtx))
      return this.truncateOutput(name, raw, ctx.spillDir)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      return { content: `Tool "${name}" failed: ${message}`, isError: true }
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onParentAbort)
    }
  }

  private truncateOutput(name: string, result: ToolResult, spillDir?: string): ToolResult {
    if (result.content.length <= this.maxOutputChars) return result

    const head = result.content.slice(0, Math.floor(this.maxOutputChars * 0.7))
    const tail = result.content.slice(-Math.floor(this.maxOutputChars * 0.2))
    let spillNote = ''

    if (spillDir) {
      mkdirSync(spillDir, { recursive: true })
      const file = join(spillDir, `${name}-${Date.now()}.txt`)
      writeFileSync(file, result.content, 'utf8')
      spillNote = `\n[Full output (${result.content.length} chars) saved to: ${file}]`
    }

    return {
      ...result,
      content: `${head}\n... [truncated ${result.content.length - head.length - tail.length} chars] ...${spillNote}\n${tail}`,
    }
  }
}
