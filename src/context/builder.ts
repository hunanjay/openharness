import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SystemPromptContext {
  readonly cwd?: string
  readonly provider?: string
  readonly model?: string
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
}

/** Assemble a stable system prompt from ordered sections and optional project files. */
export function buildSystemPrompt(options: SystemPromptOptions = {}): string {
  const context: SystemPromptContext = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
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
  return parts.map(part => part.trim()).filter(Boolean).join('\n\n')
}
