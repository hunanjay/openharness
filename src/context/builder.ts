import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SystemPromptContext {
  readonly cwd?: string
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
}

export interface RuntimeContextOptions {
  readonly currentDatetime?: string
  readonly timezone?: string
  /** Optional locale string (or set `includeLocale: true` to use host locale). */
  readonly locale?: string
  readonly includeLocale?: boolean
  /** Explicitly inject session_id only when the model needs to reference it. */
  readonly sessionId?: string
}

export interface SystemPromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: SystemPromptContext) => string)
  /** Set to false for literal text containing template-like syntax. */
  readonly interpolate?: boolean
}

export interface SystemPromptOptions extends SystemPromptContext {
  readonly basePrompt?: string
  readonly memoryFiles?: readonly string[]
  readonly sections?: readonly SystemPromptSection[]
  readonly variables?: Readonly<Record<string, string>>
  readonly includeRuntimeContext?: boolean
  /** Append structured `runtime_context` JSON at the end of the system prompt for better KV cache hit rate. */
  readonly runtimeContext?: boolean | RuntimeContextOptions
}

export function formatLocalIsoDatetime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const hh = pad(Math.floor(absMin / 60))
  const mm = pad(absMin % 60)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hh}:${mm}`
}

/** Assemble a stable system prompt from ordered sections and optional project files. */
export function buildSystemPrompt(options: SystemPromptOptions = {}): string {
  const context: SystemPromptContext = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
  }
  const variables: Readonly<Record<string, string | undefined>> = { ...context, ...options.variables }
  const sections = [...(options.sections ?? [])]
  const names = new Set<string>()
  for (const section of sections) {
    if (!section.name.trim() || !Number.isFinite(section.order)) throw new Error('System prompt sections require a name and finite order')
    if (names.has(section.name)) throw new Error(`Duplicate system prompt section: ${section.name}`)
    names.add(section.name)
  }
  sections.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const parts = [options.basePrompt ?? 'You are a helpful AI agent. Use the provided tools carefully and concisely.']
  if (options.includeRuntimeContext && context.cwd) parts.push(`Working directory: ${context.cwd}`)
  for (const section of sections) {
    const text = typeof section.text === 'function' ? section.text(context) : section.text
    const rendered = section.interpolate === false ? text : text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, name: string) => {
      const value = variables[name]
      if (value === undefined) throw new Error(`Unknown system prompt variable: ${name}`)
      return value
    })
    if (rendered.trim()) parts.push(rendered.trim())
  }
  if (options.cwd && options.memoryFiles?.length) {
    for (const relPath of options.memoryFiles) {
      const fullPath = join(options.cwd, relPath)
      if (existsSync(fullPath)) {
        const content = readFileSync(fullPath, 'utf8').trim()
        if (content) parts.push(`## Memory (${relPath})\n${content}`)
      }
    }
  }
  if (options.runtimeContext) {
    const rcOpts = typeof options.runtimeContext === 'object' ? options.runtimeContext : {}
    const resolved = Intl.DateTimeFormat().resolvedOptions()
    const locale = rcOpts.locale ?? (rcOpts.includeLocale ? resolved.locale : undefined)
    const runtimePayload = {
      runtime_context: {
        current_datetime: rcOpts.currentDatetime ?? formatLocalIsoDatetime(),
        timezone: rcOpts.timezone ?? resolved.timeZone ?? 'UTC',
        ...(locale ? { locale } : {}),
        ...(rcOpts.sessionId ? { session_id: rcOpts.sessionId } : {}),
      },
    }
    parts.push(JSON.stringify(runtimePayload, null, 2))
  }
  return parts.map(part => part.trim()).filter(Boolean).join('\n\n')
}
