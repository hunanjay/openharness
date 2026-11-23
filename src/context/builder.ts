import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SystemPromptOptions {
  readonly basePrompt?: string
  readonly cwd?: string
  readonly memoryFiles?: readonly string[]
}

/**
 * Builds the system prompt and injects optional project memory files (e.g. AGENTS.md / MEMORY.md).
 */
export function buildSystemPrompt(options: SystemPromptOptions = {}): string {
  const parts: string[] = [
    options.basePrompt ?? 'You are a helpful AI agent. Use the provided tools carefully and concisely.',
  ]

  if (options.cwd && options.memoryFiles?.length) {
    for (const relPath of options.memoryFiles) {
      const fullPath = join(options.cwd, relPath)
      if (existsSync(fullPath)) {
        const content = readFileSync(fullPath, 'utf8').trim()
        if (content) {
          parts.push(`## Memory (${relPath})\n${content}`)
        }
      }
    }
  }

  return parts.join('\n\n')
}
