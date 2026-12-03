import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PathSandbox } from '../src/safety/sandbox.js'
import { ToolRegistry } from '../src/tools/base.js'
import { createBashTool, createEditTool, createLocalWorkspace, createPiTools, createReadTool, createWriteTool, readTool, writeTool } from '../src/tools/fs.js'
import { McpGatewayClient } from '../src/tools/mcp.js'

it('validates tool arguments against the declared schema before execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'))
  try {
    const registry = new ToolRegistry().register(writeTool)
    const ctx = { cwd: dir, sandbox: new PathSandbox(dir), signal: new AbortController().signal }
    expect(await registry.run('write', { path: 'x' }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining('Invalid arguments') })
    expect(await registry.run('write', { path: 'x', content: 1 }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write', { path: 'x', content: 'ok' }, ctx)).not.toHaveProperty('isError')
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
    const registry = new ToolRegistry().register(readTool).register(writeTool)
    const ctx = { cwd: dir, sandbox: new PathSandbox(dir), signal: new AbortController().signal }
    expect(await registry.run('read', { path: 'escape/secret' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write', { path: 'escape/new/file', content: 'bad' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write', { path: 'dangling', content: 'bad' }, ctx)).toMatchObject({ isError: true })
    expect(await registry.run('write', { path: 'safe/new', content: 'ok' }, ctx)).not.toHaveProperty('isError')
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
  const files = new Map<string, string>()
  const workspace = {
    async readFile(path: string) { return files.get(path) ?? '' },
    async writeFile(path: string, content: string) { files.set(path, content) },
  }
  const registry = new ToolRegistry().register(createReadTool(workspace)).register(createWriteTool(workspace))
  const ctx = { signal: new AbortController().signal }
  expect(await registry.run('write', { path: 'virtual', content: 'hello' }, ctx)).not.toHaveProperty('isError')
  expect(await registry.run('read', { path: 'virtual' }, ctx)).toEqual({ content: 'hello' })
  expect(await registry.run('write', { path: 'virtual' }, ctx)).toMatchObject({ isError: true })
})

it('rejects non-text tool results instead of forwarding unsupported data', async () => {
  const registry = new ToolRegistry().register({ name: 'structured', description: '', inputSchema: {}, run: () => ({ content: { value: 1 } } as never) })
  expect(await registry.run('structured', {}, { signal: new AbortController().signal })).toMatchObject({ isError: true, content: expect.stringContaining('must be text') })
})

it('supports pi-style read (with offset/limit), write, edit (unique match), and bash tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tools-'))
  try {
    const registry = new ToolRegistry()
    for (const tool of createPiTools(dir)) registry.register(tool)
    const ctx = { signal: new AbortController().signal }

    // 1. write
    expect(await registry.run('write', { path: 'notes.txt', content: 'line1\nline2\nline3\nline4' }, ctx)).toEqual({
      content: 'Wrote 23 bytes to notes.txt',
    })

    // 2. read with offset and limit
    expect(await registry.run('read', { path: 'notes.txt', offset: 2, limit: 2 }, ctx)).toEqual({
      content: 'line2\nline3',
    })

    // 3. edit requires unique match
    expect(await registry.run('edit', { path: 'notes.txt', oldText: 'missing', newText: 'x' }, ctx)).toMatchObject({
      isError: true,
      content: expect.stringContaining('Could not find exact oldText'),
    })
    expect(await registry.run('edit', { path: 'notes.txt', oldText: 'line', newText: 'LINE' }, ctx)).toMatchObject({
      isError: true,
      content: expect.stringContaining('Found multiple matches'),
    })
    expect(await registry.run('edit', { path: 'notes.txt', oldText: 'line2\nline3', newText: 'LINE2\nLINE3' }, ctx)).toMatchObject({
      content: expect.stringContaining('Edited notes.txt'),
    })
    expect(await registry.run('read', { path: 'notes.txt' }, ctx)).toEqual({
      content: 'line1\nLINE2\nLINE3\nline4',
    })

    // 4. bash execution & non-zero exit code
    const echoRes = await registry.run('bash', { command: 'printf "hello from bash"' }, ctx)
    expect(echoRes).toEqual({ content: 'hello from bash' })

    const failRes = await registry.run('bash', { command: 'echo "oops" >&2; exit 2' }, ctx)
    expect(failRes).toMatchObject({
      isError: true,
      content: expect.stringContaining('exit code 2'),
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves CRLF line endings when editing CRLF files and terminates bash on timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-edge-'))
  try {
    const ws = createLocalWorkspace(dir)
    const registry = new ToolRegistry({ timeoutMs: 40 })
      .register(createWriteTool(ws))
      .register(createEditTool(ws))
      .register(createReadTool(ws))
      .register(createBashTool({ cwd: dir }))
    const ctx = { signal: new AbortController().signal }

    await registry.run('write', { path: 'win.txt', content: 'alpha\r\nbeta\r\ngamma' }, ctx)
    expect(await registry.run('edit', { path: 'win.txt', oldText: 'alpha\nbeta', newText: 'ALPHA\nBETA' }, ctx)).not.toHaveProperty('isError')
    expect(readFileSync(join(dir, 'win.txt'), 'utf8')).toBe('ALPHA\r\nBETA\r\ngamma')

    const timedOut = await registry.run('bash', { command: 'sleep 5' }, ctx)
    expect(timedOut).toMatchObject({ isError: true })

    const cappedRegistry = new ToolRegistry().register(createBashTool({ cwd: dir, maxOutputBytes: 16 }))
    const capped = await cappedRegistry.run('bash', { command: 'printf "0123456789abcdefghijklmnopqrstuvwxyz"' }, ctx)
    expect(capped.content).toContain('0123456789abcdef')
    expect(capped.content).toContain('bash output capped at 16 bytes; dropped 20 bytes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('bridges tools from an oh-mcp gateway into ToolRegistry with schema validation', async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/tools')) {
      return new Response(
        JSON.stringify({
          tools: [
            {
              name: 'github__get_issue',
              description: '[github] Get an issue by number',
              inputSchema: {
                type: 'object',
                properties: { issueNumber: { type: 'integer' } },
                required: ['issueNumber'],
                additionalProperties: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.endsWith('/api/tools/call')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; arguments: { issueNumber: number } }
      return new Response(
        JSON.stringify({ content: `Issue #${body.arguments.issueNumber}: Open` }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('Not Found', { status: 404 })
  }

  const client = new McpGatewayClient({ baseUrl: 'http://127.0.0.1:4090', fetchImpl: mockFetch })
  const registry = new ToolRegistry()
  for (const tool of await client.listTools()) {
    registry.register(tool)
  }

  const ctx = { signal: new AbortController().signal }
  expect(await registry.run('github__get_issue', { issueNumber: 'bad' }, ctx)).toMatchObject({
    isError: true,
    content: expect.stringContaining('Invalid arguments'),
  })
  expect(await registry.run('github__get_issue', { issueNumber: 42 }, ctx)).toEqual({
    content: 'Issue #42: Open',
  })
})

it('supports read-only parallel glob and grep tools and argument-level RulePolicy', async () => {
  const { RulePolicy } = await import('../src/safety/permissions.js')
  const dir = mkdtempSync(join(tmpdir(), 'glob-grep-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const greeting = "hello openharness"\nexport const version = 2\n')
    writeFileSync(join(dir, 'README.md'), '# Project Docs\n')

    const registry = new ToolRegistry()
    for (const tool of createPiTools(dir)) registry.register(tool)
    expect(registry.isParallel('glob')).toBe(true)
    expect(registry.isParallel('grep')).toBe(true)

    const ctx = { signal: new AbortController().signal }
    const globRes = await registry.run('glob', { pattern: '*.ts' }, ctx)
    expect(globRes.content).toBe('src/app.ts')

    const grepRes = await registry.run('grep', { pattern: 'openharness', include: '*.ts' }, ctx)
    expect(grepRes.content).toBe('src/app.ts:1: export const greeting = "hello openharness"')

    const policy = new RulePolicy({
      allow: ['read', 'glob', 'grep'],
      allowBashPrefixes: ['git status', 'npm test'],
      denyBashPrefixes: ['rm -rf', 'git push'],
      defaultVerdict: 'ask',
    })

    expect(policy.check('glob', { pattern: '*.ts' })).toBe('allow')
    expect(policy.check('bash', { command: 'git status -s' })).toBe('allow')
    expect(policy.check('bash', { command: 'git status && rm -rf /' })).toBe('ask')
    expect(policy.check('bash', { command: 'git push origin main' })).toBe('deny')
    expect(policy.check('bash', { command: 'npm install' })).toBe('ask')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('bridges isolated subagents from oh-agents gateway into ToolRegistry with parallel fan-out flags', async () => {
  const { AgentGatewayClient } = await import('../src/tools/agents.js')
  const capturedBodies: Array<Record<string, unknown>> = []
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/tools')) {
      return new Response(
        JSON.stringify({
          tools: [
            {
              name: 'agent__researcher',
              agent: 'researcher',
              mode: 'eager',
              policy: 'allow',
              parallel: true,
              description: '[Subagent: researcher] Read-only codebase explorer',
              inputSchema: {
                type: 'object',
                properties: {
                  task: { type: 'string' },
                  context: { type: 'string' },
                  files: { type: 'array', items: { type: 'string' } },
                },
                required: ['task'],
                additionalProperties: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url.endsWith('/api/tools/call')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      capturedBodies.push(parsed)
      const args = parsed['arguments'] as { task: string; context?: string }
      return new Response(
        JSON.stringify({
          content: `[researcher] task="${args.task}" ctx="${args.context ?? ''}"`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('Not Found', { status: 404 })
  }

  const client = new AgentGatewayClient({
    baseUrl: 'http://127.0.0.1:4091',
    fetchImpl: mockFetch,
    defaultCwd: '/workspace/proj',
    routeProvider: { provider: 'deepseek-native', model: 'deepseek-flash' },
  })
  const registry = new ToolRegistry()
  for (const tool of await client.listTools()) {
    registry.register(tool)
  }

  expect(registry.isParallel('agent__researcher')).toBe(true)
  const ctx = { signal: new AbortController().signal }
  const res = await registry.run(
    'agent__researcher',
    { task: 'Inspect loop.ts', context: 'Check parallel batching', files: ['src/core/loop.ts'] },
    ctx,
  )
  expect(res).toEqual({
    content: '[researcher] task="Inspect loop.ts" ctx="Check parallel batching"',
  })
  expect(capturedBodies[0]).toMatchObject({
    name: 'agent__researcher',
    cwd: '/workspace/proj',
    routeProvider: { provider: 'deepseek-native', model: 'deepseek-flash' },
  })
})

it('ToolRegistry honors per-tool timeoutMs override and AgentGatewayClient configures extended subagent timeouts', async () => {
  const registry = new ToolRegistry({ timeoutMs: 30 })
  registry.register({
    name: 'slow_override',
    description: 'Slow tool with custom timeout',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    timeoutMs: 300,
    run: async () => {
      await new Promise(resolve => setTimeout(resolve, 70))
      return { content: 'finished' }
    },
  })

  const res = await registry.run('slow_override', {}, { signal: new AbortController().signal })
  expect(res).toEqual({ content: 'finished' })

  const { AgentGatewayClient } = await import('../src/tools/agents.js')
  const client = new AgentGatewayClient({ baseUrl: 'http://127.0.0.1:4091', timeoutMs: 180_000 })
  const agentTool = client.createTool({
    name: 'agent__coder',
    description: 'Coder',
    inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
  })
  const delegateTool = client.createTool({
    name: 'agent_delegate',
    description: 'Delegate',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, task: { type: 'string' } } },
  })
  const listTool = client.createTool({
    name: 'agent_list',
    description: 'List',
    inputSchema: { type: 'object', properties: {} },
  })
  expect(agentTool.timeoutMs).toBe(180_000)
  expect(delegateTool.timeoutMs).toBe(180_000)
  expect(listTool.timeoutMs).toBeUndefined()
})
