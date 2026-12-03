import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv, type ValidateFunction } from 'ajv'
import type { ToolSchema } from '../providers/base.js'

export interface ToolContext {
  readonly signal: AbortSignal
  /** @deprecated Bind file tools to a workspace instead. */
  readonly cwd?: string
}

export interface ToolResult {
  readonly content: string
  readonly isError?: boolean
}

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  /** Read-only / side-effect-free tools can set `parallel: true` to run concurrently in a batch. */
  readonly parallel?: boolean
  /** Optional per-tool timeout override in milliseconds (falls back to ToolRegistry default). */
  readonly timeoutMs?: number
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
  private readonly validators = new Map<string, ValidateFunction>()
  private readonly ajv = new Ajv({ strict: true, allErrors: true })
  private readonly timeoutMs: number
  private readonly maxOutputChars: number
  private spillCounter = 0

  constructor(options: ToolRegistryOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxOutputChars = options.maxOutputChars ?? 16_000
  }

  register(tool: Tool): this {
    const validator = this.ajv.compile(tool.inputSchema)
    this.tools.set(tool.name, tool)
    this.validators.set(tool.name, validator)
    return this
  }

  schemas(): ToolSchema[] {
    return [...this.tools.values()].map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }))
  }

  isParallel(name: string): boolean {
    return Boolean(this.tools.get(name)?.parallel)
  }

  async run(name: string, args: Record<string, unknown>, ctx: ToolContext, spillDir?: string): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      return { content: `Tool not found: ${name}`, isError: true }
    }

    const validate = this.validators.get(name)!
    if (!validate(args)) {
      return { content: `Invalid arguments for tool "${name}": ${this.ajv.errorsText(validate.errors)}`, isError: true }
    }
    if (ctx.signal.aborted) return { content: `Tool "${name}" cancelled before execution`, isError: true }
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(ctx.signal.reason)
    ctx.signal.addEventListener('abort', onParentAbort, { once: true })
    let timedOut = false
    const effectiveTimeoutMs =
      tool.timeoutMs !== undefined && Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0
        ? tool.timeoutMs
        : this.timeoutMs
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Tool "${name}" timed out after ${effectiveTimeoutMs}ms`))
    }, effectiveTimeoutMs)

    try {
      const scopedCtx: ToolContext = { ...ctx, signal: controller.signal }
      const raw = await Promise.resolve(tool.run(args, scopedCtx))
      if (!raw || typeof raw.content !== 'string') throw new Error('Tool result content must be text')
      const result = timedOut ? { content: `${raw.content}\n[Tool exceeded its timeout and may have completed side effects]`, isError: true } : raw
      return this.truncateOutput(name, result, spillDir)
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
      const file = join(spillDir, `${name}-${Date.now()}-${++this.spillCounter}.txt`)
      writeFileSync(file, result.content, { encoding: 'utf8', mode: 0o600 })
      spillNote = `\n[Full output (${result.content.length} chars) saved to: ${file}]`
    }

    return {
      ...result,
      content: `${head}\n... [truncated ${result.content.length - head.length - tail.length} chars] ...${spillNote}\n${tail}`,
    }
  }
}
