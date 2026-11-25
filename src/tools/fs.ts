import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { PathSandbox } from '../safety/sandbox.js'
import type { Tool, ToolContext, ToolResult } from './base.js'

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
  properties: {
    path: { type: 'string', description: 'Relative file path' },
    offset: { type: 'integer', minimum: 1, description: '1-indexed line number to start reading from' },
    limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to read' },
  },
  required: ['path'],
  additionalProperties: false,
}

const writeSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Relative file path' },
    content: { type: 'string', description: 'File content' },
  },
  required: ['path', 'content'],
  additionalProperties: false,
}

const editSchema = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Relative file path' },
    oldText: { type: 'string', minLength: 1, description: 'Exact text to find and replace (must match uniquely)' },
    newText: { type: 'string', description: 'Replacement text' },
  },
  required: ['path', 'oldText', 'newText'],
  additionalProperties: false,
}

const bashSchema = {
  type: 'object',
  properties: {
    command: { type: 'string', minLength: 1, description: 'Shell command to execute in the workspace' },
  },
  required: ['command'],
  additionalProperties: false,
}

const globSchema = {
  type: 'object',
  properties: {
    pattern: { type: 'string', minLength: 1, description: 'Glob or substring pattern to match relative file paths (e.g. "src/**/*.ts" or "*.json")' },
    path: { type: 'string', description: 'Optional relative subdirectory to search within' },
    limit: { type: 'integer', minimum: 1, description: 'Maximum number of matching file paths to return (default 100)' },
  },
  required: ['pattern'],
  additionalProperties: false,
}

const grepSchema = {
  type: 'object',
  properties: {
    pattern: { type: 'string', minLength: 1, description: 'Regular expression or literal pattern to search for in file contents' },
    path: { type: 'string', description: 'Optional relative file or subdirectory to search within' },
    include: { type: 'string', description: 'Optional file glob filter (e.g. "*.ts")' },
    ignoreCase: { type: 'boolean', description: 'Case-insensitive search (default false)' },
    limit: { type: 'integer', minimum: 1, description: 'Maximum number of matching lines to return (default 100)' },
  },
  required: ['pattern'],
  additionalProperties: false,
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.openharness', '.oh-mcp'])

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/')
  let regex = '^'
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i]!
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.+/)?'
          i += 2
        } else {
          regex += '.*'
          i++
        }
      } else {
        regex += '[^/]*'
      }
    } else if (c === '?') {
      regex += '[^/]'
    } else if ('+()^$.{}|[]\\'.includes(c)) {
      regex += `\\${c}`
    } else {
      regex += c
    }
  }
  regex += '$'
  return new RegExp(regex)
}

function walkWorkspaceFiles(sandbox: PathSandbox, subPath = '.', maxFiles = 5000): string[] {
  const startDir = sandbox.resolveSafe(subPath)
  const stat = lstatSync(startDir)
  if (stat.isFile()) {
    return [relative(sandbox.root, startDir).split(sep).join('/')]
  }
  const results: string[] = []
  const visit = (dir: string) => {
    if (results.length >= maxFiles) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break
      if (IGNORED_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      try {
        const safe = sandbox.resolveSafe(relative(sandbox.root, full))
        const lstat = lstatSync(safe)
        if (lstat.isDirectory()) {
          visit(safe)
        } else if (lstat.isFile()) {
          results.push(relative(sandbox.root, safe).split(sep).join('/'))
        }
      } catch {
        // Skip symlinks or entries escaping sandbox
      }
    }
  }
  visit(startDir)
  return results.sort()
}

export function createGlobTool(cwd: string, name = 'glob'): Tool {
  const sandbox = new PathSandbox(cwd)
  return {
    name,
    description: 'Find files by glob pattern within the working directory (read-only, parallel-safe).',
    inputSchema: globSchema,
    parallel: true,
    run(args) {
      const pattern = String(args['pattern'] ?? '').trim()
      const subPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : '.'
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100
      const files = walkWorkspaceFiles(sandbox, subPath)
      const hasGlobMeta = /[*?]/.test(pattern)
      const matcher = hasGlobMeta
        ? globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`)
        : undefined
      const matched = files.filter(f => (matcher ? matcher.test(f) : f.includes(pattern))).slice(0, limit)
      return { content: matched.length > 0 ? matched.join('\n') : '(no matching files)' }
    },
  }
}

export function createGrepTool(cwd: string, name = 'grep'): Tool {
  const sandbox = new PathSandbox(cwd)
  return {
    name,
    description: 'Search file contents by regular expression within the working directory (read-only, parallel-safe).',
    inputSchema: grepSchema,
    parallel: true,
    run(args) {
      const pattern = String(args['pattern'] ?? '')
      const subPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : '.'
      const include = typeof args['include'] === 'string' && args['include'].trim() ? args['include'].trim() : undefined
      const ignoreCase = Boolean(args['ignoreCase'])
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 100
      const regex = new RegExp(pattern, ignoreCase ? 'i' : '')
      const includeMatcher = include ? globToRegExp(include.includes('/') ? include : `**/${include}`) : undefined

      const files = walkWorkspaceFiles(sandbox, subPath)
      const matches: string[] = []

      for (const relFile of files) {
        if (matches.length >= limit) break
        if (includeMatcher && !includeMatcher.test(relFile)) continue
        let raw: string
        try {
          const buf = readFileSync(sandbox.resolveSafe(relFile))
          if (buf.subarray(0, 512).includes(0)) continue
          raw = buf.toString('utf8')
        } catch {
          continue
        }
        const lines = raw.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i]!)) {
            matches.push(`${relFile}:${i + 1}: ${lines[i]!}`)
            if (matches.length >= limit) break
          }
        }
      }
      return { content: matches.length > 0 ? matches.join('\n') : '(no matches)' }
    },
  }
}

function sliceLines(raw: string, offset?: number, limit?: number): string {
  if (offset === undefined && limit === undefined) return raw
  const lines = raw.split(/\r?\n/)
  const start = Math.max(0, (offset ?? 1) - 1)
  const end = limit !== undefined ? start + limit : lines.length
  return lines.slice(start, end).join('\n')
}

function applyExactEdit(target: string, raw: string, oldText: string, newText: string): { updated: string; result: ToolResult } | { error: ToolResult } {
  const hasCrlf = raw.includes('\r\n')
  const normRaw = hasCrlf ? raw.replace(/\r\n/g, '\n') : raw
  const normOld = hasCrlf ? oldText.replace(/\r\n/g, '\n') : oldText
  const normNew = hasCrlf ? newText.replace(/\r\n/g, '\n') : newText

  if (!normOld) {
    return { error: { content: `oldText must not be empty when editing ${target}`, isError: true } }
  }
  const firstIdx = normRaw.indexOf(normOld)
  if (firstIdx === -1) {
    return { error: { content: `Could not find exact oldText in ${target}`, isError: true } }
  }
  const secondIdx = normRaw.indexOf(normOld, firstIdx + normOld.length)
  if (secondIdx !== -1) {
    return { error: { content: `Found multiple matches for oldText in ${target}; provide more surrounding context lines to make it unique`, isError: true } }
  }
  const replaced = normRaw.slice(0, firstIdx) + normNew + normRaw.slice(firstIdx + normOld.length)
  const updated = hasCrlf ? replaced.replace(/\n/g, '\r\n') : replaced
  return {
    updated,
    result: { content: `Edited ${target} (replaced ${oldText.length} chars with ${newText.length} chars)` },
  }
}

export function createReadTool(workspace: Workspace, name = 'read'): Tool {
  return {
    name,
    description: 'Read a UTF-8 file within the working directory, optionally sliced by 1-indexed line offset and limit.',
    inputSchema: readSchema,
    parallel: true,
    async run(args) {
      const raw = await workspace.readFile(String(args['path'] ?? ''))
      const offset = typeof args['offset'] === 'number' ? args['offset'] : undefined
      const limit = typeof args['limit'] === 'number' ? args['limit'] : undefined
      return { content: sliceLines(raw, offset, limit) }
    },
  }
}

export function createWriteTool(workspace: Workspace, name = 'write'): Tool {
  return {
    name,
    description: 'Create or overwrite a UTF-8 file within the working directory.',
    inputSchema: writeSchema,
    async run(args) {
      const target = String(args['path'] ?? '')
      const content = String(args['content'] ?? '')
      await workspace.writeFile(target, content)
      return { content: `Wrote ${content.length} bytes to ${target}` }
    },
  }
}

export function createEditTool(workspace: Workspace, name = 'edit'): Tool {
  return {
    name,
    description: 'Replace an exact, unique occurrence of oldText with newText in a UTF-8 file within the working directory.',
    inputSchema: editSchema,
    async run(args) {
      const target = String(args['path'] ?? '')
      const oldText = String(args['oldText'] ?? '')
      const newText = String(args['newText'] ?? '')
      const raw = await workspace.readFile(target)
      const outcome = applyExactEdit(target, raw, oldText, newText)
      if ('error' in outcome) return outcome.error
      await workspace.writeFile(target, outcome.updated)
      return outcome.result
    },
  }
}

export interface BashToolOptions {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly shell?: string
  readonly maxOutputBytes?: number
}

const DEFAULT_MAX_BASH_BYTES = 4 * 1024 * 1024

export function createBashTool(options: string | BashToolOptions = {}, name = 'bash'): Tool {
  const opts: BashToolOptions = typeof options === 'string' ? { cwd: options } : options
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_BASH_BYTES
  return {
    name,
    description: 'Execute a bash/sh command in the working directory and return combined stdout/stderr.',
    inputSchema: bashSchema,
    run(args, ctx: ToolContext): Promise<ToolResult> {
      const command = String(args['command'] ?? '')
      const workDir = opts.cwd ?? ctx.cwd ?? process.cwd()
      const shell = opts.shell ?? (process.platform === 'win32' ? 'cmd.exe' : 'bash')
      const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]

      return new Promise<ToolResult>(resolve => {
        const child = spawn(shell, shellArgs, {
          cwd: workDir,
          env: opts.env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })

        const chunks: Buffer[] = []
        let capturedBytes = 0
        let droppedBytes = 0
        const onChunk = (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const remaining = maxBytes - capturedBytes
          if (remaining <= 0) {
            droppedBytes += buf.length
            return
          }
          if (buf.length <= remaining) {
            chunks.push(buf)
            capturedBytes += buf.length
          } else {
            chunks.push(buf.subarray(0, remaining))
            capturedBytes += remaining
            droppedBytes += buf.length - remaining
          }
        }
        child.stdout?.on('data', onChunk)
        child.stderr?.on('data', onChunk)

        let killedByAbort = false
        const killTree = () => {
          killedByAbort = true
          if (child.pid === undefined) return
          try {
            if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
            else child.kill('SIGKILL')
          } catch {
            try { child.kill('SIGKILL') } catch { /* Process already exited */ }
          }
        }

        if (ctx.signal.aborted) {
          killTree()
        } else {
          ctx.signal.addEventListener('abort', killTree, { once: true })
        }

        child.on('error', err => {
          ctx.signal.removeEventListener('abort', killTree)
          resolve({ content: `Command failed to spawn: ${err.message}`, isError: true })
        })

        child.on('close', (code, signal) => {
          ctx.signal.removeEventListener('abort', killTree)
          const rawOutput = Buffer.concat(chunks).toString('utf8').trimEnd()
          const output = droppedBytes > 0
            ? `${rawOutput}\n... [bash output capped at ${maxBytes} bytes; dropped ${droppedBytes} bytes]`
            : rawOutput
          if (killedByAbort) {
            const reason = ctx.signal.reason instanceof Error ? ctx.signal.reason.message : 'Command aborted'
            resolve({ content: output ? `${output}\n[${reason}]` : `[${reason}]`, isError: true })
            return
          }
          if (code !== 0) {
            const status = code !== null ? `exit code ${code}` : `signal ${signal}`
            resolve({ content: output ? `${output}\n[Command failed with ${status}]` : `[Command failed with ${status}]`, isError: true })
            return
          }
          resolve({ content: output || '(no output)' })
        })
      })
    },
  }
}

/** Register the core Pi-style tools (read, write, edit, bash, plus read-only glob & grep when a local directory is available). */
export function createPiTools(cwdOrWorkspace: string | Workspace, bashCwd?: string): Tool[] {
  const workspace = typeof cwdOrWorkspace === 'string' ? createLocalWorkspace(cwdOrWorkspace) : cwdOrWorkspace
  const dir = typeof cwdOrWorkspace === 'string' ? cwdOrWorkspace : bashCwd
  const base: Tool[] = [
    createReadTool(workspace),
    createWriteTool(workspace),
    createEditTool(workspace),
    createBashTool(dir ? { cwd: dir } : {}),
  ]
  if (dir) {
    base.push(createGlobTool(dir), createGrepTool(dir))
  }
  return base
}

export function createReadFileTool(workspace: Workspace): Tool {
  return createReadTool(workspace, 'read_file')
}

export function createWriteFileTool(workspace: Workspace): Tool {
  return createWriteTool(workspace, 'write_file')
}

export function createEditFileTool(workspace: Workspace): Tool {
  return createEditTool(workspace, 'edit_file')
}

export const readTool: Tool = {
  ...createReadTool({ readFile: () => '', writeFile: () => {} }),
  run(args, ctx: ToolContext) { return createReadTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}

export const writeTool: Tool = {
  ...createWriteTool({ readFile: () => '', writeFile: () => {} }),
  run(args, ctx: ToolContext) { return createWriteTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}

export const editTool: Tool = {
  ...createEditTool({ readFile: () => '', writeFile: () => {} }),
  run(args, ctx: ToolContext) { return createEditTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}

export const bashTool: Tool = createBashTool()

/** @deprecated Bind a workspace with createReadTool or createReadFileTool. */
export const readFileTool: Tool = {
  ...createReadFileTool({ readFile: () => '', writeFile: () => {} }),
  run(args, ctx: ToolContext) { return createReadFileTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}

/** @deprecated Bind a workspace with createWriteTool or createWriteFileTool. */
export const writeFileTool: Tool = {
  ...createWriteFileTool({ readFile: () => '', writeFile: () => {} }),
  run(args, ctx: ToolContext) { return createWriteFileTool(createLocalWorkspace(ctx.cwd ?? process.cwd())).run(args, ctx) },
}
