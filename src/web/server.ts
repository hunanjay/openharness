import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventBus, type HarnessEvent } from '../core/events.js'
import { run, type RunMode } from '../core/loop.js'
import type { LLMProvider } from '../providers/base.js'
import { AnthropicProvider } from '../providers/anthropic.js'
import { DeepSeekProvider } from '../providers/deepseek.js'
import { OpenAICompatibleProvider } from '../providers/openai.js'
import { ReplayProvider } from '../providers/replay.js'
import { RulePolicy, type PolicyVerdict } from '../safety/permissions.js'
import { PathSandbox } from '../safety/sandbox.js'
import { CredentialStore, type ProviderCredentialKey } from '../state/credentials.js'
import { rewindMessagesToUserTurn, sanitizeSessionId, type SessionPersistence } from '../state/session.js'
import { SqliteSessionPersistence } from '../state/sqlite-session.js'
import { WorkspaceStore } from '../state/workspaces.js'
import { ToolRegistry } from '../tools/base.js'
import { createPiTools } from '../tools/fs.js'
import { McpGatewayClient, type McpExposureMode, type McpGatewayServerRegistration } from '../tools/mcp.js'
import { AgentGatewayClient, type AgentGatewayRegistration } from '../tools/agents.js'

const defaultWorkspaceDir = join(process.cwd(), '.openharness', 'workspace')

function loadDotEnv(filePath: string): void {
  if (!existsSync(filePath)) return
  const raw = readFileSync(filePath, 'utf8')
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = val
    }
  }
}

loadDotEnv(join(process.cwd(), '.env'))

const credentialStore = new CredentialStore(join(process.cwd(), '.openharness', 'credentials.json'))
const sessionsDir = join(process.cwd(), '.openharness', 'sessions')
let mcpGatewayUrl = (process.env['MCP_GATEWAY_URL'] ?? 'http://127.0.0.1:4090').replace(/\/+$/, '')
let agentGatewayUrl = (process.env['AGENT_GATEWAY_URL'] ?? 'http://127.0.0.1:4091').replace(/\/+$/, '')
let defaultSessionDb: SqliteSessionPersistence | undefined
function getDefaultSessionDb(): SqliteSessionPersistence {
  if (!defaultSessionDb) {
    defaultSessionDb = new SqliteSessionPersistence(join(process.cwd(), '.openharness', 'sessions.db'))
    defaultSessionDb.importFromJsonDir(sessionsDir)
  }
  return defaultSessionDb
}

let defaultWorkspaceStore: WorkspaceStore | undefined
function getDefaultWorkspaceStore(): WorkspaceStore {
  if (!defaultWorkspaceStore) {
    defaultWorkspaceStore = new WorkspaceStore(join(process.cwd(), '.openharness', 'workspaces.db'), defaultWorkspaceDir)
  }
  return defaultWorkspaceStore
}

function resolveActiveWorkspaceDir(workspaceId?: string): string {
  const store = getDefaultWorkspaceStore()
  if (workspaceId) {
    const ws = store.get(workspaceId)
    if (!ws) throw new Error(`Workspace not found: ${workspaceId}`)
    if (!existsSync(ws.path) || !statSync(ws.path).isDirectory()) {
      throw new Error(`Workspace directory missing: ${ws.path}`)
    }
    return ws.path
  }
  return store.get('default')?.path ?? defaultWorkspaceDir
}

interface PendingApproval {
  readonly resolve: (approved: boolean) => void
}

const pendingApprovals = new Map<string, PendingApproval>()
const activeRuns = new Map<string, AbortController>()
const activeSessions = new Set<string>()

interface RunPayload {
  readonly runId: string
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly rewindToUserTurn?: number
  readonly task: string
  readonly provider: 'replay' | 'deepseek-native' | 'deepseek' | 'openai' | 'anthropic' | 'volcengine' | 'qwen'
  readonly model?: string
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly thinking?: boolean
  readonly mode?: RunMode
  readonly policy?: {
    readonly read?: PolicyVerdict
    readonly write?: PolicyVerdict
    readonly edit?: PolicyVerdict
    readonly bash?: PolicyVerdict
    readonly read_file?: PolicyVerdict
    readonly write_file?: PolicyVerdict
    readonly edit_file?: PolicyVerdict
    readonly [toolName: string]: PolicyVerdict | undefined
  }
}

function buildProvider(payload: RunPayload): LLMProvider {
  const apiKey = payload.apiKey?.trim() || ''
  const model = payload.model?.trim() || ''

  switch (payload.provider) {
    case 'replay':
      return new ReplayProvider([
        {
          stopReason: 'tool_use',
          content: [
            { type: 'thinking', thinking: 'I will write a verification file first using write (which triggers HITL ask if configured), then read it back.' },
            { type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'demo.txt', content: `Verified via OpenHarness at ${new Date().toISOString()}` } },
          ],
        },
        {
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'call_2', name: 'read', input: { path: 'demo.txt' } },
          ],
        },
        {
          stopReason: 'end_turn',
          content: [
            {
              type: 'text',
              text: `Harness verification complete.\n\n- Workspace: \`${resolveActiveWorkspaceDir(payload.workspaceId)}\`\n- Checked policy enforcement, tool execution, and event trace logging.`,
            },
          ],
        },
      ])
    case 'deepseek-native': {
      const resolvedKey = credentialStore.resolve('deepseek', apiKey)
      if (!resolvedKey) throw new Error('Missing API key for deepseek-native. Save it in the sidebar or set DEEPSEEK_API_KEY.')
      return new DeepSeekProvider({
        apiKey: resolvedKey,
        model: model || 'deepseek-flash',
        ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}),
        ...(payload.thinking !== undefined ? { thinking: payload.thinking } : { thinking: true }),
      })
    }
    case 'anthropic': {
      const resolvedKey = credentialStore.resolve('anthropic', apiKey)
      if (!resolvedKey) throw new Error('Missing API key for anthropic. Save it in the sidebar or set ANTHROPIC_API_KEY.')
      return new AnthropicProvider({
        apiKey: resolvedKey,
        model: model || 'claude-3-7-sonnet-latest',
        ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}),
      })
    }
    case 'deepseek':
    case 'openai':
    case 'volcengine':
    case 'qwen': {
      const resolvedKey = credentialStore.resolve(payload.provider, apiKey)
      if (!resolvedKey) throw new Error(`Missing API key for ${payload.provider}. Save it in the sidebar or set it in .env.`)
      const defaultModels: Record<typeof payload.provider, string> = {
        deepseek: 'deepseek-flash',
        openai: 'gpt-4o-mini',
        volcengine: 'doubao-1-5-pro-32k-250115',
        qwen: 'qwen-plus',
      }
      return new OpenAICompatibleProvider({
        vendor: payload.provider,
        apiKey: resolvedKey,
        model: model || defaultModels[payload.provider],
        ...(payload.provider === 'deepseek' && payload.thinking !== undefined ? { thinking: payload.thinking } : {}),
        ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}),
      })
    }
  }
}

function sendSse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024

class HttpRequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
  }
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new HttpRequestError(413, `Payload exceeds maximum size of ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
  } catch {
    throw new HttpRequestError(400, 'Malformed JSON request body')
  }
}

function loadAsset(urlPath: string): { content: Buffer; contentType: string } | undefined {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(urlPath)
  } catch {
    return undefined
  }
  if (decodedPath.includes('\0')) return undefined
  const distDir = resolve(process.cwd(), 'web', 'dist')
  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  if (existsSync(distDir) && statSync(distDir).isDirectory()) {
    try {
      const candidate = new PathSandbox(distDir).resolveSafe(relPath)
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = candidate.split('.').pop() ?? ''
        const mime: Record<string, string> = {
          html: 'text/html; charset=utf-8',
          js: 'application/javascript; charset=utf-8',
          css: 'text/css; charset=utf-8',
          svg: 'image/svg+xml',
          png: 'image/png',
          json: 'application/json',
        }
        return { content: readFileSync(candidate), contentType: mime[ext] ?? 'application/octet-stream' }
      }
    } catch {
      return undefined
    }
  } else {
    const candidate = resolve(distDir, relPath)
    const rel = relative(distDir, candidate)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  }
  const hasExtension = /\.[a-zA-Z0-9]+$/.test(decodedPath)
  if (!hasExtension) {
    const distIndex = join(distDir, 'index.html')
    if (existsSync(distIndex) && statSync(distIndex).isFile()) {
      return { content: readFileSync(distIndex), contentType: 'text/html; charset=utf-8' }
    }
    return {
      content: Buffer.from('<!doctype html><title>OpenHarness</title><pre>Web UI not built. Run: npm run build:web</pre>', 'utf8'),
      contentType: 'text/html; charset=utf-8',
    }
  }
  return undefined
}

export function createHarnessServer(sessionDb: SessionPersistence = getDefaultSessionDb()) {
  return createServer(async (req, res) => {
    try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const host = req.headers.host
    let allowedHost = false
    try {
      const parsed = new URL(`http://${host}`)
      allowedHost = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && Number(parsed.port || 80) === req.socket.localPort
    } catch { /* Reject malformed hosts. */ }
    if (!allowedHost) {
      res.writeHead(403); res.end('Forbidden'); return
    }
    if (url.pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin
      const allowedOrigins = [`http://${host}`, 'http://localhost:5173', 'http://127.0.0.1:5173']
      if ((origin && !allowedOrigins.includes(origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
        res.writeHead(403); res.end('Forbidden'); return
      }
      if (req.method === 'POST' || req.method === 'PATCH' || (req.method === 'DELETE' && url.pathname === '/api/credentials')) {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
          res.writeHead(415); res.end('Expected application/json'); return
        }
      }
    }

    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const asset = loadAsset(url.pathname)
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset.contentType })
        res.end(asset.content)
        return
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/credentials') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ credentials: credentialStore.listStatus() }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/credentials') {
      const body = await readJsonBody<{ provider: ProviderCredentialKey; apiKey: string }>(req)
      credentialStore.set(body.provider, body.apiKey)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ credentials: credentialStore.listStatus() }))
      return
    }

    if (req.method === 'DELETE' && url.pathname === '/api/credentials') {
      const body = await readJsonBody<{ provider: ProviderCredentialKey }>(req)
      credentialStore.delete(body.provider)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ credentials: credentialStore.listStatus() }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/workspaces') {
      const store = getDefaultWorkspaceStore()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ workspaces: store.list(), defaultWorkspaceId: 'default' }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/workspaces') {
      try {
        const body = await readJsonBody<{ path?: string; title?: string }>(req)
        if (!body?.path?.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Missing workspace path' }))
          return
        }
        const store = getDefaultWorkspaceStore()
        const workspace = store.add(body.path, body.title)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ workspace, workspaces: store.list() }))
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      }
      return
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/workspaces/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/workspaces/'.length))
      const store = getDefaultWorkspaceStore()
      const deleted = store.delete(id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ deleted, workspaces: store.list() }))
      return
    }

    if (url.pathname.startsWith('/api/mcp')) {
      const client = new McpGatewayClient({ baseUrl: mcpGatewayUrl })
      const activeWsId = url.searchParams.get('workspaceId') ?? undefined
      const workspaceDir = resolveActiveWorkspaceDir(activeWsId)
      const builtinTools = createPiTools(workspaceDir)
      const builtinDescriptors = builtinTools.map(t => ({
        name: t.name,
        server: 'builtin',
        originalName: t.name,
        mode: 'eager' as const,
        enabled: true,
        policy: t.name === 'read' || t.name === 'glob' || t.name === 'grep' ? ('allow' as const) : ('ask' as const),
        description: t.description,
        inputSchema: t.inputSchema,
        callCount: 0,
        errorCount: 0,
        avgLatencyMs: 1,
      }))
      const builtinServer = {
        name: 'builtin',
        transport: 'builtin' as const,
        state: 'active' as const,
        connected: true,
        toolCount: builtinDescriptors.length,
        mode: 'eager' as const,
        builtin: true,
        config: { workspace: workspaceDir },
        requestCount: 0,
        errorCount: 0,
        avgLatencyMs: 1,
      }

      try {
        if (req.method === 'GET' && url.pathname === '/api/mcp/status') {
          try {
            const cpRes = await fetch(`${mcpGatewayUrl}/api/control-plane`)
            if (!cpRes.ok) throw new Error(`Gateway returned ${cpRes.status}`)
            const cp = (await cpRes.json()) as {
              startedAt?: number
              servers?: unknown[]
              activeTools?: unknown[]
              catalogTools?: unknown[]
              clients?: unknown[]
              logs?: unknown[]
              apiKeys?: unknown[]
              policies?: Record<string, string>
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                gatewayUrl: mcpGatewayUrl,
                online: true,
                workspaceDir,
                startedAt: cp.startedAt ?? Date.now(),
                servers: [builtinServer, ...(cp.servers ?? [])],
                activeTools: [...builtinDescriptors, ...(cp.activeTools ?? [])],
                catalogTools: [...builtinDescriptors, ...(cp.catalogTools ?? [])],
                clients: cp.clients ?? [],
                logs: cp.logs ?? [],
                apiKeys: cp.apiKeys ?? [],
                policies: cp.policies ?? {},
              }),
            )
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                gatewayUrl: mcpGatewayUrl,
                online: false,
                workspaceDir,
                error: err instanceof Error ? err.message : String(err),
                servers: [builtinServer],
                activeTools: [...builtinDescriptors],
                catalogTools: [...builtinDescriptors],
                clients: [],
                logs: [],
                apiKeys: [],
                policies: {},
              }),
            )
          }
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/keys') {
          const body = await readJsonBody<{ name?: string }>(req)
          const r = await fetch(`${mcpGatewayUrl}/api/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await r.json()
          res.writeHead(r.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }

        if (req.method === 'DELETE' && url.pathname.startsWith('/api/mcp/keys/')) {
          const id = url.pathname.slice('/api/mcp/keys/'.length)
          const r = await fetch(`${mcpGatewayUrl}/api/keys/${id}`, { method: 'DELETE' })
          const data = await r.json()
          res.writeHead(r.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/policies') {
          const body = await readJsonBody<{ tool: string; policy: string }>(req)
          const r = await fetch(`${mcpGatewayUrl}/api/policies`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await r.json()
          res.writeHead(r.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/config') {
          const body = await readJsonBody<{ gatewayUrl?: string }>(req)
          if (body.gatewayUrl?.trim()) {
            mcpGatewayUrl = body.gatewayUrl.trim().replace(/\/+$/, '')
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ gatewayUrl: mcpGatewayUrl }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/servers') {
          const body = await readJsonBody<McpGatewayServerRegistration>(req)
          const servers = await client.registerServer(body)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ servers: [builtinServer, ...servers] }))
          return
        }

        if (url.pathname.startsWith('/api/mcp/servers/')) {
          const rest = url.pathname.slice('/api/mcp/servers/'.length).split('/')
          const name = decodeURIComponent(rest[0] ?? '')
          const action = rest[1]

          if (req.method === 'POST' && action === 'connect') {
            const servers = await client.connectServer(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ servers: [builtinServer, ...servers] }))
            return
          }
          if (req.method === 'POST' && action === 'disconnect') {
            const servers = await client.disconnectServer(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ servers: [builtinServer, ...servers] }))
            return
          }
          if (req.method === 'PATCH' && !action) {
            const patch = await readJsonBody<{ mode?: McpExposureMode; allowTools?: string[]; denyTools?: string[] }>(req)
            const servers = await client.updateServer(name, patch)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ servers: [builtinServer, ...servers] }))
            return
          }
          if (req.method === 'DELETE' && !action) {
            const servers = await client.removeServer(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ servers: [builtinServer, ...servers] }))
            return
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/mcp/tools/call') {
          const body = await readJsonBody<{ name: string; arguments?: Record<string, unknown> }>(req)
          const startedAt = performance.now()
          const matchedBuiltin = builtinTools.find(t => t.name === body.name)
          if (matchedBuiltin) {
            const registry = new ToolRegistry()
            for (const bt of builtinTools) registry.register(bt)
            const result = await registry.run(
              body.name,
              body.arguments ?? {},
              { signal: new AbortController().signal, cwd: workspaceDir },
            )
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ...result, durationMs: Math.round(performance.now() - startedAt) }))
            return
          }
          const result = await client.callTool(body.name, body.arguments ?? {})
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ...result, durationMs: Math.round(performance.now() - startedAt) }))
          return
        }
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        return
      }
    }

    if (url.pathname.startsWith('/api/agents')) {
      const client = new AgentGatewayClient({ baseUrl: agentGatewayUrl })
      const activeWsId = url.searchParams.get('workspaceId') ?? undefined
      const workspaceDir = resolveActiveWorkspaceDir(activeWsId)

      try {
        if (req.method === 'GET' && url.pathname === '/api/agents/status') {
          try {
            const cpRes = await fetch(`${agentGatewayUrl}/api/control-plane`)
            if (!cpRes.ok) throw new Error(`Agent gateway returned ${cpRes.status}`)
            const cp = (await cpRes.json()) as {
              startedAt?: number
              agents?: unknown[]
              activeTools?: unknown[]
              catalogTools?: unknown[]
              logs?: unknown[]
              policies?: Record<string, string>
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                gatewayUrl: agentGatewayUrl,
                online: true,
                workspaceDir,
                startedAt: cp.startedAt ?? Date.now(),
                agents: cp.agents ?? [],
                activeTools: cp.activeTools ?? [],
                catalogTools: cp.catalogTools ?? [],
                logs: cp.logs ?? [],
                policies: cp.policies ?? {},
              }),
            )
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                gatewayUrl: agentGatewayUrl,
                online: false,
                workspaceDir,
                error: err instanceof Error ? err.message : String(err),
                agents: [],
                activeTools: [],
                catalogTools: [],
                logs: [],
                policies: {},
              }),
            )
          }
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/agents/config') {
          const body = await readJsonBody<{ gatewayUrl?: string }>(req)
          if (body.gatewayUrl?.trim()) {
            agentGatewayUrl = body.gatewayUrl.trim().replace(/\/+$/, '')
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ gatewayUrl: agentGatewayUrl }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/agents/policies') {
          const body = await readJsonBody<{ tool: string; policy: string }>(req)
          const r = await fetch(`${agentGatewayUrl}/api/policies`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await r.json()
          res.writeHead(r.status, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(data))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/agents/registry') {
          const body = await readJsonBody<AgentGatewayRegistration>(req)
          const agents = await client.registerAgent(body)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ agents }))
          return
        }

        if (url.pathname.startsWith('/api/agents/registry/')) {
          const rest = url.pathname.slice('/api/agents/registry/'.length).split('/')
          const name = decodeURIComponent(rest[0] ?? '')
          const action = rest[1]

          if (req.method === 'POST' && action === 'enable') {
            const agents = await client.enableAgent(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ agents }))
            return
          }
          if (req.method === 'POST' && action === 'disable') {
            const agents = await client.disableAgent(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ agents }))
            return
          }
          if (req.method === 'PATCH' && !action) {
            const patch = await readJsonBody<Partial<AgentGatewayRegistration>>(req)
            const agents = await client.updateAgent(name, patch)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ agents }))
            return
          }
          if (req.method === 'DELETE' && !action) {
            const agents = await client.removeAgent(name)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ agents }))
            return
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/agents/delegate') {
          const body = await readJsonBody<{
            name: string
            arguments?: Record<string, unknown>
            provider?: string
            model?: string
          }>(req)
          const startedAt = performance.now()
          const result = await client.callTool(body.name, body.arguments ?? {}, {
            cwd: workspaceDir,
            ...(body.provider ? { routeProvider: { provider: body.provider, ...(body.model ? { model: body.model } : {}) } } : {}),
          })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ...result, durationMs: Math.round(performance.now() - startedAt) }))
          return
        }
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        return
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/traces') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ traces: sessionDb.listTraces() }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ sessions: sessionDb.list() }))
      return
    }

    if (url.pathname.startsWith('/api/sessions/')) {
      const rawId = decodeURIComponent(url.pathname.slice('/api/sessions/'.length))
      try {
        const sessionId = sanitizeSessionId(rawId)
        if (req.method === 'GET') {
          const snap = sessionDb.load(sessionId)
          if (!snap) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Session not found' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ session: snap }))
          return
        }
        if (req.method === 'DELETE') {
          if (activeSessions.has(sessionId)) { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Session is active' })); return }
          const deleted = sessionDb.delete(sessionId)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ deleted, sessions: sessionDb.list() }))
          return
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid sessionId' }))
        return
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/approve') {
      const body = await readJsonBody<{ approvalId: string; approved: boolean }>(req)
      const pending = pendingApprovals.get(body.approvalId)
      if (!pending) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Approval not found' }))
        return
      }
      pendingApprovals.delete(body.approvalId)
      pending.resolve(body.approved)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/abort') {
      const body = await readJsonBody<{ runId: string }>(req)
      activeRuns.get(body.runId)?.abort(new Error('Aborted by user'))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/run') {
      const payload = await readJsonBody<RunPayload>(req)
      const sessionId = payload.sessionId ? sanitizeSessionId(payload.sessionId) : `s-${randomUUID()}`
      if (activeSessions.has(sessionId) || activeRuns.has(payload.runId)) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Session or run is already active' }))
        return
      }
      activeSessions.add(sessionId)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      const controller = new AbortController()
      activeRuns.set(payload.runId, controller)

      let unsub = () => {}
      try {
      const sessionStore = sessionDb.forSession(sessionId)
      if (payload.rewindToUserTurn !== undefined) {
        const existing = sessionStore.load()
        if (existing) {
          sessionStore.save(sessionId, rewindMessagesToUserTurn(existing.messages, payload.rewindToUserTurn), existing.title)
        }
      }
      sendSse(res, 'session', { sessionId })

      const events = new EventBus()
      unsub = events.on((ev: HarnessEvent) => {
        const trace = { ...ev, sessionId, runId: payload.runId, provider: payload.provider, model: payload.model?.trim() || '' }
        sendSse(res, 'trace', trace)
      })

      const allow: string[] = []
      const deny: string[] = []
      const rawPolicy = payload.policy ?? {}
      const resolvedPolicy: Record<string, PolicyVerdict | undefined> = {
        ...rawPolicy,
        read: rawPolicy.read ?? rawPolicy.read_file,
        glob: rawPolicy.glob ?? rawPolicy.read ?? rawPolicy.read_file ?? 'allow',
        grep: rawPolicy.grep ?? rawPolicy.read ?? rawPolicy.read_file ?? 'allow',
        write: rawPolicy.write ?? rawPolicy.write_file,
        edit: rawPolicy.edit ?? rawPolicy.edit_file ?? rawPolicy.write ?? rawPolicy.write_file,
        bash: rawPolicy.bash,
      }
      for (const [tool, verdict] of Object.entries(resolvedPolicy)) {
        if (verdict === 'allow') allow.push(tool)
        if (verdict === 'deny') deny.push(tool)
      }

      const activeRunWorkspaceDir = resolveActiveWorkspaceDir(payload.workspaceId)
      const tools = new ToolRegistry()
      for (const tool of createPiTools(activeRunWorkspaceDir)) {
        tools.register(tool)
      }

      try {
        const mcpClient = new McpGatewayClient({ baseUrl: mcpGatewayUrl })
        const descriptors = await mcpClient.listToolDescriptors({ signal: controller.signal })
        for (const desc of descriptors) {
          tools.register(mcpClient.createTool(desc))
          if (rawPolicy[desc.name] === undefined) {
            if (desc.policy === 'allow') allow.push(desc.name)
            else if (desc.policy === 'deny') deny.push(desc.name)
          }
        }
      } catch {
        // Proceed with built-in tools if oh-mcp gateway is offline.
      }

      try {
        const agentClient = new AgentGatewayClient({
          baseUrl: agentGatewayUrl,
          defaultCwd: activeRunWorkspaceDir,
          routeProvider: {
            provider: payload.provider,
            ...(payload.model ? { model: payload.model } : {}),
            ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
            ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}),
            ...(payload.thinking !== undefined ? { thinking: payload.thinking } : {}),
          },
        })
        const agentDescriptors = await agentClient.listToolDescriptors({ signal: controller.signal })
        for (const desc of agentDescriptors) {
          tools.register(agentClient.createTool(desc))
          if (rawPolicy[desc.name] === undefined) {
            if (desc.policy === 'allow') allow.push(desc.name)
            else if (desc.policy === 'deny') deny.push(desc.name)
          }
        }
      } catch {
        // Proceed without subagents if oh-agents gateway is offline.
      }
      const policy = new RulePolicy({ allow, deny, defaultVerdict: 'ask' })

        const provider = buildProvider(payload)
        const result = await run({
          task: payload.task,
          provider,
          tools,
          policy,
          mode: payload.mode ?? 'ask_for_approve',
          cwd: activeRunWorkspaceDir,
          events,
          session: { id: sessionId, store: sessionStore, runId: payload.runId, model: payload.model?.trim() || '' },
          signal: controller.signal,
          hooks: {
            preTool(call) {
              sendSse(res, 'tool_start', { id: call.id, name: call.name, input: call.input })
            },
            postTool(call, toolRes) {
              sendSse(res, 'tool_end', { id: call.id, name: call.name, content: toolRes.content, isError: Boolean(toolRes.isError) })
            },
          },
          ui: {
            confirm(call) {
              const approvalId = `${payload.runId}-${call.id}-${Date.now()}`
              sendSse(res, 'approval_request', { approvalId, call })
              return new Promise<boolean>(resolve => {
                pendingApprovals.set(approvalId, { resolve })
                controller.signal.addEventListener(
                  'abort',
                  () => {
                    pendingApprovals.delete(approvalId)
                    resolve(false)
                  },
                  { once: true },
                )
              })
            },
            onText(text) {
              sendSse(res, 'assistant_text', { text })
            },
            onTextDelta(delta) {
              sendSse(res, 'assistant_delta', { text: delta })
            },
            onThinkingDelta(delta) {
              sendSse(res, 'thinking_delta', { text: delta })
            },
          },
        })

        sendSse(res, 'done', { reason: result.reason, turns: result.turns })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        sendSse(res, 'error', { message })
      } finally {
        unsub()
        activeRuns.delete(payload.runId)
        activeSessions.delete(sessionId)
        res.end()
      }
      return
    }

    if (url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `API route not found: ${req.method} ${url.pathname}` }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof HttpRequestError ? err.statusCode : 500
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const port = Number(process.env['PORT'] ?? 3090)
  const server = createHarnessServer()
  server.listen(port, '127.0.0.1', () => {
    console.log(`OpenHarness Web UI running at http://127.0.0.1:${port}`)
    console.log(`Default workspace: ${resolveActiveWorkspaceDir()}`)
  })
}
