import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ReplayProvider,
  RulePolicy,
  SessionStore,
  SqliteSessionPersistence,
  ToolRegistry,
  run,
} from '../src/index.js'

describe('SqliteSessionPersistence', () => {
  it('persists, resumes across runs, lists, deletes, and imports legacy JSON sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-sqlite-'))
    const db = new SqliteSessionPersistence(join(dir, 'sessions.db'))
    try {
      const legacyDir = join(dir, 'legacy')
      new SessionStore(join(legacyDir, 'legacy-1.json')).save('legacy-1', [
        { role: 'user', content: [{ type: 'text', text: 'Legacy task' }] },
      ])
      expect(db.importFromJsonDir(legacyDir)).toBe(1)
      expect(db.importFromJsonDir(legacyDir)).toBe(0)

      const tools = new ToolRegistry()
      const policy = new RulePolicy({ defaultVerdict: 'allow' })

      await run({
        task: 'Hello SQLite',
        provider: new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'Hi!' }] }]),
        tools,
        policy,
        session: { id: 's-sql-1', store: db.forSession('s-sql-1') },
      })

      const secondProvider = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'Second!' }] }])
      const res = await run({
        task: 'Follow up',
        provider: secondProvider,
        tools,
        policy,
        session: { id: 's-sql-1', store: db.forSession('s-sql-1') },
      })

      expect(res.messages).toHaveLength(4)
      expect(secondProvider.calls[0]?.messages).toHaveLength(3)

      const list = db.list()
      expect(list.map(s => s.sessionId)).toEqual(['s-sql-1', 'legacy-1'])
      expect(list[0]?.title).toBe('Hello SQLite')
      expect(list[0]?.messageCount).toBe(4)

      expect(db.delete('s-sql-1')).toBe(true)
      expect(db.load('s-sql-1')).toBeUndefined()
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('records interruption and restores completed and missing tool results in call order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openharness-recovery-'))
  const path = join(dir, 'sessions.db')
  let db = new SqliteSessionPersistence(path)
  try {
    const controller = new AbortController()
    const tools = new ToolRegistry().register({
      name: 'first', description: 'first tool', inputSchema: {},
      run() { controller.abort(new Error('stopped')); return { content: 'finished' } },
    })
    const provider = new ReplayProvider([{ stopReason: 'tool_use', content: [
      { type: 'tool_use', id: 'a', name: 'first', input: {} },
      { type: 'tool_use', id: 'b', name: 'second', input: {} },
    ] }])
    await expect(run({ task: 'do work', provider, tools, policy: new RulePolicy({ defaultVerdict: 'allow' }), signal: controller.signal, session: { id: 's1', store: db.forSession('s1'), runId: 'r1' } })).rejects.toThrow('stopped')
    expect(db.listTraces().at(-1)).toMatchObject({ type: 'run/end', reason: 'stopped' })
    db.close()
    db = new SqliteSessionPersistence(path)
    const restored = db.load('s1')!
    expect(restored.messages[2]?.content).toEqual([
      { type: 'tool_result', toolUseId: 'a', content: 'finished' },
      { type: 'tool_result', toolUseId: 'b', content: expect.stringContaining('execution may have occurred'), isError: true },
    ])
    const resumed = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] }])
    await run({ task: 'continue', provider: resumed, tools: new ToolRegistry(), policy: new RulePolicy(), session: { id: 's1', store: db.forSession('s1'), runId: 'r2' } })
    expect(resumed.calls[0]?.messages[2]?.content).toEqual(restored.messages[2]?.content)
    expect(db.load('s1')?.messages[2]?.content).toEqual(restored.messages[2]?.content)
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('records a failed model call without losing the user request', async () => {
  const db = new SqliteSessionPersistence(':memory:')
  try {
    await expect(run({ task: 'question', provider: new ReplayProvider([]), tools: new ToolRegistry(), policy: new RulePolicy(), session: { id: 's1', store: db.forSession('s1') } })).rejects.toThrow('no scripted response')
    expect(db.load('s1')?.messages).toMatchObject([{ role: 'user', content: [{ text: 'question' }] }])
    expect(db.listTraces()).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'llm/start' }), expect.objectContaining({ type: 'llm/error', durationMs: expect.any(Number) })]))
    expect(db.listTraces().at(-1)).toMatchObject({ type: 'run/end', reason: 'failed', durationMs: expect.any(Number) })
  } finally { db.close() }
})

it.skipIf(process.platform === 'win32')('creates SQLite session storage with owner-only permissions', async () => {
  const { statSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-permissions-'))
  const path = join(dir, 'sessions.db')
  const db = new SqliteSessionPersistence(path)
  try { expect(statSync(path).mode & 0o777).toBe(0o600) }
  finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('persists repeated compaction across multiple tool turns and resumes after reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'long-session-'))
  const path = join(dir, 'sessions.db')
  let db = new SqliteSessionPersistence(path)
  try {
    const call = (id: string) => ({ stopReason: 'tool_use' as const, content: [{ type: 'tool_use' as const, id, name: 'lookup', input: {} }] })
    const checkpoint = { stopReason: 'end_turn' as const, content: [{ type: 'text' as const, text: 'Goal: inspect configuration. Pending: finish the task.' }] }
    const provider = new ReplayProvider([call('a'), call('b'), checkpoint, call('c'), checkpoint, { stopReason: 'end_turn', content: [{ type: 'text', text: 'finished' }] }])
    const tools = new ToolRegistry().register({ name: 'lookup', description: '', inputSchema: {}, run: () => ({ content: 'configuration detail '.repeat(50) }) })
    const result = await run({ task: 'inspect', provider, tools, policy: new RulePolicy({ defaultVerdict: 'allow' }), session: { id: 's1', store: db.forSession('s1'), runId: 'r1' }, compaction: { maxMessages: 4, keepRecent: 2 } })
    expect(result.reason).toBe('completed')
    expect(db.listTraces().filter(event => event.type === 'context/compact')).toHaveLength(2)
    for (const call of provider.calls) {
      const pending = new Set<string>()
      for (const message of call.messages) for (const block of message.content) {
        if (block.type === 'tool_use') pending.add(block.id)
        if (block.type === 'tool_result') expect(pending.delete(block.toolUseId)).toBe(true)
      }
      expect(pending.size).toBe(0)
    }
    const before = db.load('s1')!.messages
    db.close()
    db = new SqliteSessionPersistence(path)
    expect(db.load('s1')?.messages).toEqual(before)
    const next = new ReplayProvider([{ stopReason: 'end_turn', content: [{ type: 'text', text: 'resumed' }] }])
    await run({ task: 'continue', provider: next, tools, policy: new RulePolicy(), session: { id: 's1', store: db.forSession('s1'), runId: 'r2' } })
    expect(next.calls[0]?.messages.slice(0, -1)).toEqual(before)
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('persists workspaces in SQLite and checks live directory status', async () => {
  const { WorkspaceStore } = await import('../src/state/workspaces.js')
  const { mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'openharness-ws-'))
  const projDir = join(dir, 'my-project')
  mkdirSync(projDir)
  const dbPath = join(dir, 'workspaces.db')
  try {
    const store1 = new WorkspaceStore(dbPath, join(dir, 'default-ws'))
    expect(store1.list().map(w => w.id)).toEqual(['default'])
    const added = store1.add(projDir, 'My Project')
    expect(added.status).toBe('ok')
    store1.close()

    rmSync(projDir, { recursive: true, force: true })
    const store2 = new WorkspaceStore(dbPath, join(dir, 'default-ws'))
    const found = store2.get(added.id)!
    expect(found.title).toBe('My Project')
    expect(found.status).toBe('missing-dir')
    expect(store2.delete('default')).toBe(false)
    expect(store2.delete(added.id)).toBe(true)
    store2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('avoids full snapshot rewrites during mid-run events and remains consistent across separate DB connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openharness-multiproc-'))
  const dbPath = join(dir, 'sessions.db')
  const writer = new SqliteSessionPersistence(dbPath)
  const reader = new SqliteSessionPersistence(dbPath)
  try {
    const meta = { sessionId: 's-shared', runId: 'r1', provider: 'replay', model: '' }
    writer.appendEvent({ ...meta, type: 'run/start', task: 'Multi-conn task', timestamp: 10 })
    writer.appendEvent({
      ...meta,
      type: 'llm/response',
      turn: 1,
      stopReason: 'tool_use',
      input: { system: '', messages: [] },
      output: {
        stopReason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'c1', name: 'read', input: {} },
          { type: 'tool_use', id: 'c2', name: 'read', input: {} },
        ],
      },
      timestamp: 20,
    })
    writer.appendEvent({
      ...meta,
      type: 'tool/result',
      turn: 1,
      tool: 'read',
      callId: 'c1',
      input: {},
      output: 'file-1',
      isError: false,
      durationMs: 1,
      timestamp: 30,
    })

    const midSnap = reader.load('s-shared')!
    expect(midSnap.messages).toHaveLength(3)
    expect(midSnap.messages[2]?.content).toEqual([
      { type: 'tool_result', toolUseId: 'c1', content: 'file-1' },
      { type: 'tool_result', toolUseId: 'c2', content: expect.stringContaining('execution may have occurred'), isError: true },
    ])

    writer.appendEvent({
      ...meta,
      type: 'tool/result',
      turn: 1,
      tool: 'read',
      callId: 'c2',
      input: {},
      output: 'file-2',
      isError: false,
      durationMs: 1,
      timestamp: 40,
    })
    writer.appendEvent({ ...meta, type: 'run/end', reason: 'completed', turns: 1, timestamp: 50 })

    const finalSnap = reader.load('s-shared')!
    expect(finalSnap.messages[2]?.content).toEqual([
      { type: 'tool_result', toolUseId: 'c1', content: 'file-1' },
      { type: 'tool_result', toolUseId: 'c2', content: 'file-2' },
    ])
    expect(reader.list()[0]?.messageCount).toBe(3)
  } finally {
    writer.close()
    reader.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
