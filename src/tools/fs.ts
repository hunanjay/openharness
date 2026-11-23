import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Tool } from './base.js'

export const readFileTool: Tool = {
  name: 'read_file',
  description: 'Read a UTF-8 file within the working directory.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Relative file path' } },
    required: ['path'],
  },
  run(args, ctx) {
    const target = String(args['path'] ?? '')
    const safePath = ctx.sandbox.resolveSafe(target)
    return { content: readFileSync(safePath, 'utf8') }
  },
}

export const writeFileTool: Tool = {
  name: 'write_file',
  description: 'Write UTF-8 content to a file within the working directory.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative file path' },
      content: { type: 'string', description: 'File content' },
    },
    required: ['path', 'content'],
  },
  run(args, ctx) {
    const target = String(args['path'] ?? '')
    const content = String(args['content'] ?? '')
    const safePath = ctx.sandbox.resolveSafe(target)
    mkdirSync(dirname(safePath), { recursive: true })
    writeFileSync(safePath, content, 'utf8')
    return { content: `Wrote ${content.length} bytes to ${target}` }
  },
}
