import { request } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'openharness-server-'))
const source = pathToFileURL(resolve('src/web/server.ts')).href
let child: ReturnType<typeof spawn>
let base: string

describe('local web server', () => {
  beforeAll(async () => {
    child = spawn(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', `import { createHarnessServer } from ${JSON.stringify(source)}; const s = createHarnessServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    const port = await new Promise<string>((resolvePort, reject) => {
      child.stdout!.once('data', chunk => resolvePort(String(chunk).trim()))
      child.once('exit', code => reject(new Error(`server exited ${code}`)))
      child.once('error', reject)
    })
    base = `http://127.0.0.1:${port}`
  })
  afterAll(() => { child?.kill(); rmSync(dir, { recursive: true, force: true }) })

  it('blocks cross-origin writes, simple requests, and DNS rebinding hosts', async () => {
    expect((await fetch(`${base}/api/credentials`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
    expect((await fetch(`${base}/api/credentials`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415)
    expect((await fetch(`${base}/api/credentials`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid-json' })).status).toBe(400)
    expect((await fetch(`${base}/%2e%2e/package.json`)).status).toBe(404)
    const status = await new Promise<number | undefined>((resolveStatus, reject) => { const req = request(`${base}/api/sessions`, { headers: { host: `evil.example:${new URL(base).port}` } }, res => { res.resume(); resolveStatus(res.statusCode) }); req.on('error', reject); req.end() })
    expect(status).toBe(403)
  })

  it('rejects overlapping session runs and permits another run after abort', async () => {
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const first = await post('/api/run', { runId: 'r1', sessionId: 's1', task: 'test', provider: 'replay' })
    expect(first.status).toBe(200)
    const reader = first.body!.getReader()
    let received = ''
    while (!received.includes('approval_request')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('run ended before approval')
      received += new TextDecoder().decode(chunk.value)
    }
    expect((await post('/api/run', { runId: 'r2', sessionId: 's1', task: 'test', provider: 'replay', rewindToUserTurn: 0 })).status).toBe(409)
    expect((await fetch(`${base}/api/sessions/s1`, { method: 'DELETE' })).status).toBe(409)
    await post('/api/abort', { runId: 'r1' })
    while (!(await reader.read()).done) {}
    const next = await post('/api/run', { runId: 'r2', sessionId: 's1', task: 'test', provider: 'replay', policy: { write_file: 'deny', read_file: 'deny' } })
    expect(next.status).toBe(200)
    await next.text()
  })
  it('allows independent sessions to run concurrently', async () => {
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const first = await post('/api/run', { runId: 'parallel1', sessionId: 'parallel-s1', task: 'first', provider: 'replay' })
    const second = await post('/api/run', { runId: 'parallel2', sessionId: 'parallel-s2', task: 'second', provider: 'replay' })
    expect([first.status, second.status]).toEqual([200, 200])
    const waitApproval = async (response: Response) => {
      const reader = response.body!.getReader()
      let data = ''
      while (!data.includes('approval_request')) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('run ended before approval')
        data += new TextDecoder().decode(chunk.value)
      }
      return reader
    }
    const [firstReader, secondReader] = await Promise.all([waitApproval(first), waitApproval(second)])
    await Promise.all([post('/api/abort', { runId: 'parallel1' }), post('/api/abort', { runId: 'parallel2' })])
    await Promise.all([firstReader.read(), secondReader.read()])
    await Promise.all([firstReader.cancel(), secondReader.cancel()])
  })

  it('accepts an injected JSONL persistence implementation', async () => {
    const isolated = mkdtempSync(join(tmpdir(), 'openharness-injected-'))
    const sessionMod = pathToFileURL(resolve('src/state/session.ts')).href
    const script = `import { createHarnessServer } from ${JSON.stringify(source)}; import { JsonlSessionPersistence } from ${JSON.stringify(sessionMod)}; const s = createHarnessServer(new JsonlSessionPersistence('./logs')); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`
    const server = spawn(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', script], { cwd: isolated, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      const port = await new Promise<string>((resolvePort, reject) => {
        server.stdout!.once('data', chunk => resolvePort(String(chunk).trim()))
        server.once('exit', code => reject(new Error(`server exited ${code}`)))
        server.once('error', reject)
      })
      const url = `http://127.0.0.1:${port}`
      const response = await fetch(`${url}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'injected-run', sessionId: 'injected-session', task: 'test', provider: 'replay', policy: { write_file: 'deny', read_file: 'deny' } }) })
      expect(response.status).toBe(200)
      await response.text()
      const traces = await (await fetch(`${url}/api/traces`)).json() as { traces: Array<{ sessionId: string }> }
      expect(traces.traces.some(trace => trace.sessionId === 'injected-session')).toBe(true)
      expect(existsSync(join(isolated, '.openharness', 'sessions.db'))).toBe(false)
    } finally {
      server.kill()
      await new Promise<void>(resolveExit => server.once('exit', () => resolveExit()))
      rmSync(isolated, { recursive: true, force: true })
    }
  })

})
