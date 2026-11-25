import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EventBus,
  ReplayProvider,
  RulePolicy,
  SessionStore,
  ToolRegistry,
  readFileTool,
  run,
  writeFileTool,
} from '../src/index.js'

describe('OpenHarness thin loop', () => {
  it('executes allowed tools, blocks denied tools, and logs trace events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-test-'))
    try {
      const tools = new ToolRegistry().register(readFileTool).register(writeFileTool)
      const policy = new RulePolicy({ allow: ['write_file'], deny: ['read_file'] })
      const events = new EventBus(join(dir, 'trace.jsonl'))
      const store = new SessionStore(join(dir, 'session.json'))

      const provider = new ReplayProvider([
        {
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'hello.txt', content: 'hi harness' } },
            { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: 'hello.txt' } },
          ],
        },
        {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Done!' }],
        },
      ])

      const result = await run({
        task: 'Write hello.txt and try reading it',
        provider,
        tools,
        policy,
        cwd: dir,
        events,
        session: { id: 's1', store },
      })

      expect(result.reason).toBe('completed')
      expect(result.turns).toBe(2)
      expect(readFileSync(join(dir, 'hello.txt'), 'utf8')).toBe('hi harness')

      const secondCallMessages = provider.calls[1]?.messages ?? []
      const toolResultsMsg = secondCallMessages[2]
      expect(toolResultsMsg?.role).toBe('user')
      expect(toolResultsMsg?.content).toEqual([
        { type: 'tool_result', toolUseId: 'c1', content: 'Wrote 10 bytes to hello.txt' },
        { type: 'tool_result', toolUseId: 'c2', content: 'denied by policy: read_file', isError: true },
      ])

      const responseEvent = events.history.find(e => e.type === 'llm/response')
      expect(responseEvent?.type === 'llm/response' && responseEvent.input.messages).toHaveLength(1)
      expect(responseEvent?.type === 'llm/response' && responseEvent.output.content).toEqual(provider.calls[0] && [
        { type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'hello.txt', content: 'hi harness' } },
        { type: 'tool_use', id: 'c2', name: 'read_file', input: { path: 'hello.txt' } },
      ])
      const toolEvent = events.history.find(e => e.type === 'tool/result')
      expect(toolEvent?.type === 'tool/result' && [toolEvent.callId, toolEvent.input, toolEvent.output]).toEqual(['c1', { path: 'hello.txt', content: 'hi harness' }, 'Wrote 10 bytes to hello.txt'])
      expect(events.history.map(e => e.type)).toEqual([
        'run/start',
        'turn/start',
        'llm/start',
        'llm/response',
        'tool/decision',
        'tool/start',
        'tool/result',
        'tool/decision',
        'tool/result',
        'turn/start',
        'llm/start',
        'llm/response',
        'run/end',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('requires UI confirmation for ask verdicts and supports rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-ask-'))
    try {
      const tools = new ToolRegistry().register(writeFileTool)
      const policy = new RulePolicy({ defaultVerdict: 'ask' })
      const provider = new ReplayProvider([
        {
          stopReason: 'tool_use',
          content: [{ type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'blocked.txt', content: 'no' } }],
        },
        {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Understood, skipped.' }],
        },
      ])

      const result = await run({
        task: 'Write blocked.txt',
        provider,
        tools,
        policy,
        cwd: dir,
        ui: { confirm: () => false },
      })

      expect(result.reason).toBe('completed')
      const secondCallMsg = provider.calls[1]?.messages[2]
      expect(secondCallMsg?.content).toEqual([
        { type: 'tool_result', toolUseId: 'c1', content: 'rejected by user: write_file', isError: true },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('runs generic tools without creating a local workspace', async () => {
  const provider = new ReplayProvider([
    { stopReason: 'tool_use', content: [{ type: 'tool_use', id: '1', name: 'ping', input: {} }] },
    { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
  ])
  const tools = new ToolRegistry().register({ name: 'ping', description: '', inputSchema: {}, run: () => ({ content: 'pong' }) })
  const result = await run({ task: 'ping', provider, tools, policy: new RulePolicy({ defaultVerdict: 'allow' }), cwd: '/nonexistent/openharness-workspace' })
  expect(result.reason).toBe('completed')
  expect(provider.calls[1]?.messages[2]?.content[0]).toMatchObject({ type: 'tool_result', content: 'pong' })
})

it('records model and tool timings separately from approval', async () => {
  const events = new EventBus()
  const provider = new ReplayProvider([
    { stopReason: 'tool_use', content: [{ type: 'tool_use', id: '1', name: 'slow', input: {} }] },
    { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
  ])
  const tools = new ToolRegistry().register({ name: 'slow', description: '', inputSchema: {}, async run() { await new Promise(resolve => setTimeout(resolve, 15)); return { content: 'ok' } } })
  await run({ task: 'test', provider, tools, policy: new RulePolicy(), events, ui: { confirm: async () => { await new Promise(resolve => setTimeout(resolve, 10)); return true } } })
  const decision = events.history.find(event => event.type === 'tool/decision')!
  const start = events.history.find(event => event.type === 'tool/start')!
  const tool = events.history.find(event => event.type === 'tool/result')
  const llm = events.history.find(event => event.type === 'llm/response')
  const end = events.history.find(event => event.type === 'run/end')
  expect(start.timestamp).toBeGreaterThanOrEqual(decision.timestamp)
  expect(tool?.type === 'tool/result' && tool.durationMs).toBeGreaterThanOrEqual(10)
  expect(llm?.type === 'llm/response' && llm.durationMs).toEqual(expect.any(Number))
  expect(end?.type === 'run/end' && end.durationMs).toBeGreaterThanOrEqual(20)
})

it('reports max_tokens without executing a truncated tool call', async () => {
  let executed = false
  const events = new EventBus()
  const provider = new ReplayProvider([{ stopReason: 'max_tokens', content: [{ type: 'tool_use', id: '1', name: 'write', input: {} }] }])
  const tools = new ToolRegistry().register({ name: 'write', description: '', inputSchema: {}, run() { executed = true; return { content: 'ok' } } })
  const result = await run({ task: 'test', provider, tools, policy: new RulePolicy({ defaultVerdict: 'allow' }), events })
  expect(result.reason).toBe('max_tokens')
  expect(executed).toBe(false)
  expect(events.history.at(-1)).toMatchObject({ type: 'run/end', reason: 'max_tokens' })
})

it('bypasses HITL confirmation when mode is full_access and enforces policy in ask_for_approve', async () => {
  let confirmCalls = 0
  const tools = new ToolRegistry().register({ name: 'act', description: '', inputSchema: {}, run: () => ({ content: 'done' }) })
  const policy = new RulePolicy({ defaultVerdict: 'ask' })

  const fullAccessRes = await run({
    task: 'run without hitl',
    provider: new ReplayProvider([
      { stopReason: 'tool_use', content: [{ type: 'tool_use', id: '1', name: 'act', input: {} }] },
      { stopReason: 'end_turn', content: [{ type: 'text', text: 'ok' }] },
    ]),
    tools,
    policy,
    mode: 'full_access',
    ui: { confirm: () => { confirmCalls++; return false } },
  })
  expect(fullAccessRes.reason).toBe('completed')
  expect(confirmCalls).toBe(0)

  const askRes = await run({
    task: 'run with hitl',
    provider: new ReplayProvider([
      { stopReason: 'tool_use', content: [{ type: 'tool_use', id: '1', name: 'act', input: {} }] },
      { stopReason: 'end_turn', content: [{ type: 'text', text: 'denied' }] },
    ]),
    tools,
    policy,
    mode: 'ask_for_approve',
    ui: { confirm: () => { confirmCalls++; return false } },
  })
  expect(askRes.reason).toBe('completed')
  expect(confirmCalls).toBe(1)
})

it('runs parallel tools concurrently in a bounded pool while committing results in model order behind exclusive barriers', async () => {
  const timeline: string[] = []
  const tools = new ToolRegistry()
    .register({
      name: 'p_slow',
      description: 'slow parallel read',
      inputSchema: {},
      parallel: true,
      async run() {
        timeline.push('start:p_slow')
        await new Promise(r => setTimeout(r, 30))
        timeline.push('end:p_slow')
        return { content: 'slow-res' }
      },
    })
    .register({
      name: 'p_fast',
      description: 'fast parallel read',
      inputSchema: {},
      parallel: true,
      async run() {
        timeline.push('start:p_fast')
        await new Promise(r => setTimeout(r, 5))
        timeline.push('end:p_fast')
        return { content: 'fast-res' }
      },
    })
    .register({
      name: 'exclusive_write',
      description: 'exclusive write barrier',
      inputSchema: {},
      parallel: false,
      async run() {
        timeline.push('start:exclusive_write')
        return { content: 'write-res' }
      },
    })

  const provider = new ReplayProvider([
    {
      stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'c1', name: 'p_slow', input: {} },
        { type: 'tool_use', id: 'c2', name: 'p_fast', input: {} },
        { type: 'tool_use', id: 'c3', name: 'exclusive_write', input: {} },
      ],
    },
    { stopReason: 'end_turn', content: [{ type: 'text', text: 'all done' }] },
  ])

  const events = new EventBus()
  const res = await run({
    task: 'parallel then exclusive',
    provider,
    tools,
    policy: new RulePolicy({ defaultVerdict: 'allow' }),
    events,
  })
  expect(res.reason).toBe('completed')

  // p_fast starts before p_slow ends (true overlap) and finishes first,
  // while exclusive_write only starts after p_slow settles.
  expect(timeline.indexOf('start:p_fast')).toBeLessThan(timeline.indexOf('end:p_slow'))
  expect(timeline.indexOf('end:p_fast')).toBeLessThan(timeline.indexOf('end:p_slow'))
  expect(timeline.indexOf('start:exclusive_write')).toBeGreaterThan(timeline.indexOf('end:p_slow'))

  // Results in message history & events are strictly in model-call order [c1, c2, c3].
  expect(provider.calls[1]?.messages[2]?.content).toEqual([
    { type: 'tool_result', toolUseId: 'c1', content: 'slow-res' },
    { type: 'tool_result', toolUseId: 'c2', content: 'fast-res' },
    { type: 'tool_result', toolUseId: 'c3', content: 'write-res' },
  ])
})

it('preserves completed sibling tool results when another parallel tool throws in a hook', async () => {
  const events = new EventBus()
  const tools = new ToolRegistry()
    .register({
      name: 'p_ok',
      description: 'succeeds',
      inputSchema: {},
      parallel: true,
      async run() {
        return { content: 'sibling-completed' }
      },
    })
    .register({
      name: 'p_throw',
      description: 'hook throws',
      inputSchema: {},
      parallel: true,
      async run() {
        return { content: 'never-committed' }
      },
    })

  const provider = new ReplayProvider([
    {
      stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'c1', name: 'p_ok', input: {} },
        { type: 'tool_use', id: 'c2', name: 'p_throw', input: {} },
      ],
    },
  ])

  await expect(
    run({
      task: 'parallel hook failure',
      provider,
      tools,
      policy: new RulePolicy({ defaultVerdict: 'allow' }),
      events,
      hooks: {
        postTool(call) {
          if (call.name === 'p_throw') throw new Error('postTool exploded')
        },
      },
    }),
  ).rejects.toThrow('postTool exploded')

  const toolResults = events.history.filter(e => e.type === 'tool/result')
  expect(toolResults).toHaveLength(1)
  expect(toolResults[0]).toMatchObject({ type: 'tool/result', callId: 'c1', output: 'sibling-completed' })
  expect(events.history.some(e => e.type === 'tool/error' && e.callId === 'c2')).toBe(true)
})

it('automatically retries transient 429/5xx provider errors with exponential backoff and emits llm/retry events', async () => {
  let attempts = 0
  const events = new EventBus()
  const flakyProvider = {
    name: 'flaky',
    async complete() {
      attempts++
      if (attempts < 3) {
        throw new Error('deepseek API error (429): rate limit exceeded')
      }
      return { stopReason: 'end_turn' as const, content: [{ type: 'text' as const, text: 'recovered after retry' }] }
    },
  }

  const res = await run({
    task: 'test retry',
    provider: flakyProvider,
    tools: new ToolRegistry(),
    policy: new RulePolicy(),
    events,
    retry: { maxRetries: 2, baseDelayMs: 5 },
  })

  expect(res.reason).toBe('completed')
  expect(attempts).toBe(3)
  const retryEvents = events.history.filter(e => e.type === 'llm/retry')
  expect(retryEvents).toHaveLength(2)
  expect(retryEvents[0]).toMatchObject({ type: 'llm/retry', turn: 1, attempt: 1, delayMs: 5 })
  expect(retryEvents[1]).toMatchObject({ type: 'llm/retry', turn: 1, attempt: 2, delayMs: 10 })
})
