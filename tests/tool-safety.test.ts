import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PathSandbox } from '../src/safety/sandbox.js'
import { ToolRegistry } from '../src/tools/base.js'
import { readFileTool, writeFileTool } from '../src/tools/fs.js'

it('validates tool arguments against the declared schema before execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'))
  try {
    const registry = new ToolRegistry().register(writeFileTool)
    const ctx = { cwd: dir, sandbox: new PathSandbox(dir), signal: new AbortController().signal }
    expect(await registry.run('write_file', { path: 'x' }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining('Invalid arguments') })
    expect(await registry.run('write_file', { path: 'x', content: 1 }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write_file', { path: 'x', content: 'ok' }, ctx)).not.toHaveProperty('isError')
    expect(readFileSync(join(dir, 'x'), 'utf8')).toBe('ok')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('rejects external and dangling symlinks for reads and new writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-'))
  const outside = mkdtempSync(join(tmpdir(), 'outside-'))
  try {
    mkdirSync(join(dir, 'inside'))
    writeFileSync(join(outside, 'secret'), 'secret')
    symlinkSync(outside, join(dir, 'escape'))
    symlinkSync(join(outside, 'missing'), join(dir, 'dangling'))
    symlinkSync(join(dir, 'inside'), join(dir, 'safe'))
    const registry = new ToolRegistry().register(readFileTool).register(writeFileTool)
    const ctx = { cwd: dir, sandbox: new PathSandbox(dir), signal: new AbortController().signal }
    expect(await registry.run('read_file', { path: 'escape/secret' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write_file', { path: 'escape/new/file', content: 'bad' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write_file', { path: 'dangling', content: 'bad' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write_file', { path: 'safe/new', content: 'ok' }, ctx)).not.toHaveProperty('isError')
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

it('does not start an already cancelled tool and waits for noncooperative timed-out tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timeout-'))
  try {
    let calls = 0
    const registry = new ToolRegistry({ timeoutMs: 5 }).register({ name: 'slow', description: '', inputSchema: {}, async run() { calls++; await new Promise(resolve => setTimeout(resolve, 20)); return { content: 'completed' } } })
    const controller = new AbortController(); controller.abort()
    const ctx = { cwd: dir, sandbox: new PathSandbox(dir), signal: controller.signal }
    expect(await registry.run('slow', {}, ctx)).toMatchObject({ isError: true })
    expect(calls).toBe(0)
    expect(await registry.run('slow', {}, { ...ctx, signal: new AbortController().signal })).toMatchObject({ isError: true, content: expect.stringContaining('completed') })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('runs injected workspace tools without a local directory or filesystem sandbox', async () => {
  const { createReadFileTool, createWriteFileTool } = await import('../src/tools/fs.js')
  const files = new Map<string, string>()
  const workspace = {
    async readFile(path: string) { return files.get(path) ?? '' },
    async writeFile(path: string, content: string) { files.set(path, content) },
  }
  const registry = new ToolRegistry().register(createReadFileTool(workspace)).register(createWriteFileTool(workspace))
  const ctx = { signal: new AbortController().signal }
  expect(await registry.run('write_file', { path: 'virtual', content: 'hello' }, ctx)).not.toHaveProperty('isError')
  expect(await registry.run('read_file', { path: 'virtual' }, ctx)).toEqual({ content: 'hello' })
  expect(await registry.run('write_file', { path: 'virtual' }, ctx)).toMatchObject({ isError: true })
})

it('rejects non-text tool results instead of forwarding unsupported data', async () => {
  const registry = new ToolRegistry().register({ name: 'structured', description: '', inputSchema: {}, run: () => ({ content: { value: 1 } } as never) })
  expect(await registry.run('structured', {}, { signal: new AbortController().signal })).toMatchObject({ isError: true, content: expect.stringContaining('must be text') })
})
