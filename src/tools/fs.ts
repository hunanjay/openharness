import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { PathSandbox } from '../safety/sandbox.js'
import type { Tool, ToolContext } from './base.js'

export interface Workspace {
  readFile(path: string): string | Promise<string>
  writeFile(path: string, content: string): void | Promise<void>
}

export function createLocalWorkspace(cwd: string): Workspace {
  const sandbox = new PathSandbox(cwd)
  return {
    readFile(path) { return readFileSync(sandbox.resolveSafe(path), 'utf8') },
    writeFile(path, content) {
      const safePath = sandbox.resolveSafe(path)
      mkdirSync(dirname(safePath), { recursive: true })
      writeFileSync(safePath, content, 'utf8')
    },
  }
}

const readSchema = {
  type: 'object',
  properties: { path: { type: 'string', description: 'Relative file path' } },
  required: ['path'],
}
const writeSchema = {
  type: 'object',
  properties: { path: { type: 'string', description: 'Relative file path' }, content: { type: 'string', description: 'File content' } },
  required: ['path', 'content'],
}

const readDefinition = { name: 'read_file', description: 'Read a UTF-8 file within the working directory.', inputSchema: readSchema }
const writeDefinition = { name: 'write_file', description: 'Write UTF-8 content to a file within the working directory.', inputSchema: writeSchema }

export function createReadFileTool(workspace: Workspace): Tool {
  return {
    ...readDefinition,
    async run(args) { return { content: await workspace.readFile(String(args['path'] ?? '')) } },
  }
}

export function createWriteFileTool(workspace: Workspace): Tool {
  return {
    ...writeDefinition,
    async run(args) {
      const target = String(args['path'] ?? '')
      const content = String(args['content'] ?? '')
      await workspace.writeFile(target, content)
      return { content: `Wrote ${content.length} bytes to ${target}` }
    },
  }
}

/** @deprecated Bind a workspace with createReadFileTool. */
export const readFileTool: Tool = {
  ...readDefinition,
  run(args, ctx: ToolContext) { return createReadFileTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}

/** @deprecated Bind a workspace with createWriteFileTool. */
export const writeFileTool: Tool = {
  ...writeDefinition,
  run(args, ctx: ToolContext) { return createWriteFileTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}
