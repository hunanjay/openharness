import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleDot,
  Copy,
  Cpu,
  KeyRound,
  Layers,
  Network,
  Play,
  Plug,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Search,
  Server,
  Shield,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

export type McpServerState = 'registered' | 'active' | 'failed'
export type McpExposureMode = 'eager' | 'lazy'
export type PolicyVerdict = 'allow' | 'ask' | 'deny'
export type ControlPlaneTab = 'overview' | 'servers' | 'tools' | 'topology' | 'clients' | 'keys' | 'logs'

export interface McpServerStatus {
  name: string
  transport: 'stdio' | 'http' | 'builtin'
  state: McpServerState
  connected: boolean
  toolCount: number
  mode: McpExposureMode
  builtin?: boolean
  allowTools?: string[]
  denyTools?: string[]
  config?: {
    transport?: 'stdio' | 'http'
    command?: string
    args?: string[]
    url?: string
    workspace?: string
  }
  lastError?: string
  requestCount?: number
  errorCount?: number
  avgLatencyMs?: number
  lastLatencyMs?: number
}

export interface McpToolDescriptor {
  name: string
  server?: string
  originalName?: string
  mode?: McpExposureMode
  enabled?: boolean
  policy?: PolicyVerdict
  description: string
  inputSchema: Record<string, unknown>
  callCount?: number
  errorCount?: number
  avgLatencyMs?: number
}

export interface GatewayCallLog {
  id: string
  timestamp: number
  client: string
  server: string
  tool: string
  namespacedTool: string
  args: Record<string, unknown>
  durationMs: number
  isError: boolean
  preview: string
}

export interface GatewayClientRecord {
  id: string
  name: string
  protocol: 'rest' | 'mcp-jsonrpc'
  userAgent: string
  firstSeenAt: number
  lastSeenAt: number
  requestCount: number
}

export interface GatewayApiKeyRecord {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt?: number
}

interface GatewayStatusPayload {
  gatewayUrl: string
  online: boolean
  workspaceDir?: string
  startedAt?: number
  error?: string
  servers: McpServerStatus[]
  activeTools: McpToolDescriptor[]
  catalogTools: McpToolDescriptor[]
  clients?: GatewayClientRecord[]
  logs?: GatewayCallLog[]
  apiKeys?: GatewayApiKeyRecord[]
  policies?: Record<string, PolicyVerdict>
}

interface McpGatewayViewProps {
  toolPolicies: Record<string, PolicyVerdict>
  onChangeToolPolicy: (toolName: string, verdict: PolicyVerdict) => void
  activeTab?: ControlPlaneTab
  onTabChange?: (tab: ControlPlaneTab) => void
  addServerNonce?: number
}

function defaultArgsForTool(toolName: string): string {
  if (toolName === 'write') return '{\n  "path": "hello.txt",\n  "content": "Hello OpenHarness!"\n}'
  if (toolName === 'read') return '{\n  "path": "hello.txt"\n}'
  if (toolName === 'edit') return '{\n  "path": "hello.txt",\n  "oldText": "OpenHarness",\n  "newText": "Pi + MCP"\n}'
  if (toolName === 'bash') return '{\n  "command": "ls -la"\n}'
  if (toolName === 'demo__calc') return '{\n  "op": "mul",\n  "a": 6,\n  "b": 7\n}'
  if (toolName === 'mcp_list_tools') return '{\n  "query": ""\n}'
  return '{}'
}

export function McpGatewayView({
  toolPolicies,
  onChangeToolPolicy,
  activeTab,
  onTabChange,
  addServerNonce,
}: McpGatewayViewProps) {
  const [internalTab, setInternalTab] = useState<ControlPlaneTab>('overview')
  const tab = activeTab ?? internalTab
  const setTab = (next: ControlPlaneTab) => {
    setInternalTab(next)
    onTabChange?.(next)
  }
  const [status, setStatus] = useState<GatewayStatusPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [gatewayUrlInput, setGatewayUrlInput] = useState('http://127.0.0.1:4090')

  // Servers filters & detail
  const [serverQuery, setServerQuery] = useState('')
  const [stateFilter, setStateFilter] = useState<'all' | McpServerState>('all')
  const [selectedServerName, setSelectedServerName] = useState<string | null>(null)

  // Tools filters & detail/playground
  const [toolQuery, setToolQuery] = useState('')
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null)
  const [playgroundArgs, setPlaygroundArgs] = useState<string>('{}')
  const [playgroundRunning, setPlaygroundRunning] = useState(false)
  const [playgroundResult, setPlaygroundResult] = useState<{
    content: string
    isError?: boolean
    durationMs?: number
  } | null>(null)

  // Add Server form
  const [showAddForm, setShowAddForm] = useState(false)
  const [newName, setNewName] = useState('')
  const [newTransport, setNewTransport] = useState<'stdio' | 'http'>('stdio')
  const [newMode, setNewMode] = useState<McpExposureMode>('eager')
  const [newCommand, setNewCommand] = useState('npx')
  const [newArgs, setNewArgs] = useState('-y @modelcontextprotocol/server-memory')
  const [newUrl, setNewUrl] = useState('http://127.0.0.1:8080/mcp')
  const [connectImmediately, setConnectImmediately] = useState(true)
  const [formError, setFormError] = useState<string | null>(null)

  // API Keys
  const [newKeyName, setNewKeyName] = useState('')
  const [createdToken, setCreatedToken] = useState<string | null>(null)
  const [copiedToken, setCopiedToken] = useState(false)

  // Logs
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null)

  async function refreshStatus() {
    setLoading(true)
    try {
      const res = await fetch('/api/mcp/status')
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(
          res.status === 404
            ? 'OpenHarness 后端尚未加载最新 /api/mcp 路由，请重启 npm run web'
            : `${res.status} ${text || res.statusText}`,
        )
      }
      const data = (await res.json()) as GatewayStatusPayload
      setStatus(data)
      if (data.gatewayUrl) setGatewayUrlInput(data.gatewayUrl)
    } catch (err) {
      setStatus({
        gatewayUrl: gatewayUrlInput,
        online: false,
        error: err instanceof Error ? err.message : String(err),
        servers: [],
        activeTools: [],
        catalogTools: [],
        clients: [],
        logs: [],
        apiKeys: [],
        policies: {},
      })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refreshStatus()
  }, [])

  useEffect(() => {
    if (addServerNonce && addServerNonce > 0) {
      setTab('servers')
      setShowAddForm(true)
    }
  }, [addServerNonce])

  async function handleSaveGatewayUrl() {
    if (!gatewayUrlInput.trim()) return
    await fetch('/api/mcp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gatewayUrl: gatewayUrlInput.trim() }),
    })
    await refreshStatus()
  }

  async function handleRegisterServer() {
    setFormError(null)
    const name = newName.trim()
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || name.includes('__')) {
      setFormError('Server 名称需为字母、数字、下划线或连字符，且不能包含 "__"')
      return
    }
    const payload: Record<string, unknown> = {
      name,
      transport: newTransport,
      mode: newMode,
      connect: connectImmediately,
    }
    if (newTransport === 'stdio') {
      if (!newCommand.trim()) {
        setFormError('Stdio 模式需要填写 Command')
        return
      }
      payload['command'] = newCommand.trim()
      payload['args'] = newArgs.trim() ? newArgs.trim().split(/\s+/) : []
    } else {
      if (!newUrl.trim()) {
        setFormError('HTTP 模式需要填写 URL')
        return
      }
      payload['url'] = newUrl.trim()
    }

    const res = await fetch('/api/mcp/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string }
      setFormError(err.error ?? '注册失败')
      return
    }
    setNewName('')
    setShowAddForm(false)
    await refreshStatus()
  }

  async function handleServerLifecycle(name: string, action: 'connect' | 'disconnect' | 'delete') {
    if (action === 'delete') {
      await fetch(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'DELETE' })
      if (selectedServerName === name) setSelectedServerName(null)
    } else {
      await fetch(`/api/mcp/servers/${encodeURIComponent(name)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    }
    await refreshStatus()
  }

  async function handleToggleMode(server: McpServerStatus, nextMode: McpExposureMode) {
    if (server.mode === nextMode) return
    await fetch(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: nextMode }),
    })
    await refreshStatus()
  }

  async function handleToggleToolEnabled(server: McpServerStatus, originalToolName: string, currentlyEnabled: boolean) {
    const currentDeny = new Set(server.denyTools ?? [])
    if (currentlyEnabled) currentDeny.add(originalToolName)
    else currentDeny.delete(originalToolName)
    await fetch(`/api/mcp/servers/${encodeURIComponent(server.name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ denyTools: [...currentDeny] }),
    })
    await refreshStatus()
  }

  async function handlePolicyChange(toolName: string, verdict: PolicyVerdict, isBuiltin: boolean) {
    onChangeToolPolicy(toolName, verdict)
    if (!isBuiltin) {
      await fetch('/api/mcp/policies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: toolName, policy: verdict }),
      }).catch(() => {})
    }
  }

  async function handleRunTool(toolName: string) {
    setPlaygroundRunning(true)
    setPlaygroundResult(null)
    try {
      const parsedArgs = playgroundArgs.trim() ? (JSON.parse(playgroundArgs) as Record<string, unknown>) : {}
      const res = await fetch('/api/mcp/tools/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: toolName, arguments: parsedArgs }),
      })
      const data = (await res.json()) as { content?: string; error?: string; isError?: boolean; durationMs?: number }
      setPlaygroundResult({
        content: data.content ?? data.error ?? '(empty response)',
        isError: Boolean(data.isError || !res.ok),
        ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
      })
      await refreshStatus()
    } catch (err) {
      setPlaygroundResult({
        content: err instanceof Error ? err.message : String(err),
        isError: true,
      })
    } finally {
      setPlaygroundRunning(false)
    }
  }

  async function handleCreateKey() {
    const res = await fetch('/api/mcp/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newKeyName.trim() || 'Agent Key' }),
    })
    if (res.ok) {
      const data = (await res.json()) as { token?: string }
      if (data.token) setCreatedToken(data.token)
      setNewKeyName('')
      await refreshStatus()
    }
  }

  async function handleDeleteKey(id: string) {
    await fetch(`/api/mcp/keys/${encodeURIComponent(id)}`, { method: 'DELETE' })
    await refreshStatus()
  }

  const servers = status?.servers ?? []
  const catalogTools = status?.catalogTools ?? []
  const activeTools = status?.activeTools ?? []
  const clients = status?.clients ?? []
  const logs = status?.logs ?? []
  const apiKeys = status?.apiKeys ?? []
  const gatewayPolicies = status?.policies ?? {}

  const activeServersCount = servers.filter(s => s.state === 'active').length
  const totalRequests = servers.reduce((acc, s) => acc + (s.requestCount ?? 0), 0)
  const totalErrors = servers.reduce((acc, s) => acc + (s.errorCount ?? 0), 0)
  const successRate = totalRequests > 0 ? (((totalRequests - totalErrors) / totalRequests) * 100).toFixed(1) : '100.0'
  const avgLatency = useMemo(() => {
    const withLatency = servers.filter(s => (s.avgLatencyMs ?? 0) > 0)
    if (withLatency.length === 0) return 0
    return Math.round(withLatency.reduce((acc, s) => acc + (s.avgLatencyMs ?? 0), 0) / withLatency.length)
  }, [servers])

  const filteredServers = servers.filter(s => {
    const matchesState = stateFilter === 'all' || s.state === stateFilter
    const q = serverQuery.trim().toLowerCase()
    const matchesQuery = !q || s.name.toLowerCase().includes(q) || s.transport.toLowerCase().includes(q)
    return matchesState && matchesQuery
  })

  const filteredTools = catalogTools.filter(t => {
    const q = toolQuery.trim().toLowerCase()
    return !q || t.name.toLowerCase().includes(q) || (t.server ?? '').toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
  })

  const selectedServer = servers.find(s => s.name === selectedServerName) ?? null
  const selectedTool = catalogTools.find(t => t.name === selectedToolName) ?? null

  function renderStateDot(state: McpServerState) {
    if (state === 'active') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          Active
        </span>
      )
    }
    if (state === 'failed') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-destructive">
          <span className="h-2 w-2 rounded-full bg-destructive" />
          Failed
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span className="h-2 w-2 rounded-full bg-zinc-400" />
        Registered
      </span>
    )
  }

  const tabs: Array<{ id: ControlPlaneTab; label: string; icon: typeof Activity; badge?: number }> = [
    { id: 'overview', label: 'Overview', icon: Activity },
    { id: 'servers', label: 'Servers', icon: Server, badge: servers.length },
    { id: 'tools', label: 'Tools', icon: Wrench, badge: catalogTools.length },
    { id: 'topology', label: 'Topology', icon: Network },
    { id: 'clients', label: 'Clients', icon: Cpu, badge: clients.length },
    { id: 'keys', label: 'API Keys', icon: KeyRound, badge: apiKeys.length },
    { id: 'logs', label: 'Logs', icon: Terminal, badge: logs.length },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* Control Plane Top Bar */}
      <div className="border-b bg-card px-6 pt-4">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-3">
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border bg-primary text-primary-foreground">
                <Layers className="h-4 w-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-base font-semibold tracking-tight">MCP Gateway Control Plane</h1>
                  <Badge variant="outline" className="text-[10px] font-mono">
                    Production
                  </Badge>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium',
                      status?.online
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                        : 'border-red-200 bg-red-50 text-red-700',
                    )}
                  >
                    <span className={cn('h-1.5 w-1.5 rounded-full', status?.online ? 'bg-emerald-500' : 'bg-red-500')} />
                    {status?.online ? 'Operational' : 'Gateway Offline'}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Agent 基础设施控制平面 · 统一治理 MCP Servers、Tool Registry、连接拓扑、接入凭证与调用链路
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Input
                value={gatewayUrlInput}
                onChange={e => setGatewayUrlInput(e.target.value)}
                className="h-8 w-48 font-mono text-xs"
                placeholder="http://127.0.0.1:4090"
              />
              <Button variant="outline" size="sm" onClick={handleSaveGatewayUrl}>
                Connect
              </Button>
              <Button variant="outline" size="sm" onClick={refreshStatus} disabled={loading}>
                <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setTab('servers')
                  setShowAddForm(true)
                }}
                disabled={!status?.online}
              >
                <Plus className="h-3.5 w-3.5" /> Add Server
              </Button>
            </div>
          </div>

          {/* Sub-navigation Tabs (hidden when controlled by outer 2-tier sidebar) */}
          {!activeTab && (
            <div className="flex gap-1 overflow-x-auto">
              {tabs.map(item => {
                const Icon = item.icon
                const active = tab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                      active
                        ? 'border-zinc-950 text-foreground'
                        : 'border-transparent text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{item.label}</span>
                    {item.badge !== undefined && (
                      <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {item.badge}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Main Workspace */}
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-7xl space-y-6">
          {!status?.online && (
            <Card className="border-amber-200 bg-amber-50/50 p-4 text-xs text-amber-900">
              <div className="font-medium">未连接到 oh-mcp 网关 ({status?.gatewayUrl ?? gatewayUrlInput})</div>
              <div className="mt-1 text-amber-800">
                内置工具 (`builtin`) 仍可用。如需管理外部 MCP Server，请确保网关已启动：
                <code className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 font-mono">cd ../oh-mcp && npm start</code>
                {status?.error ? ` · ${status.error}` : ''}
              </div>
            </Card>
          )}

          {/* TAB 1: OVERVIEW */}
          {tab === 'overview' && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Card className="bg-background p-4">
                  <div className="text-xs font-medium text-muted-foreground">MCP Servers</div>
                  <div className="mt-2 text-3xl font-semibold tracking-tight">{servers.length}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {activeServersCount} active · {servers.filter(s => s.state === 'registered').length} registered ·{' '}
                    {servers.filter(s => s.state === 'failed').length} failed
                  </div>
                </Card>

                <Card className="bg-background p-4">
                  <div className="text-xs font-medium text-muted-foreground">Available Tools</div>
                  <div className="mt-2 text-3xl font-semibold tracking-tight">{catalogTools.length}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {activeTools.length} eager exposed · across {activeServersCount} active sources
                  </div>
                </Card>

                <Card className="bg-background p-4">
                  <div className="text-xs font-medium text-muted-foreground">Total Requests</div>
                  <div className="mt-2 text-3xl font-semibold tracking-tight">{totalRequests}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {logs.length} recent trace logs recorded
                  </div>
                </Card>

                <Card className="bg-background p-4">
                  <div className="text-xs font-medium text-muted-foreground">Avg. Latency</div>
                  <div className="mt-2 text-3xl font-semibold tracking-tight">{avgLatency} ms</div>
                  <div className="mt-1 text-xs text-muted-foreground">{successRate}% success rate</div>
                </Card>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
                {/* Recent Request Traffic */}
                <Card className="bg-background lg:col-span-2">
                  <CardHeader className="border-b py-3">
                    <div className="text-xs font-semibold">Recent Request Traffic & Latency</div>
                    <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={() => setTab('logs')}>
                      View all logs <ArrowRight className="h-3 w-3" />
                    </Button>
                  </CardHeader>
                  <CardContent className="pt-4">
                    {logs.length === 0 ? (
                      <div className="flex h-44 flex-col items-center justify-center rounded-lg border border-dashed text-xs text-muted-foreground">
                        <div>暂无网关工具调用流量</div>
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-3"
                          onClick={() => {
                            setTab('tools')
                            if (catalogTools[0]) {
                              setSelectedToolName(catalogTools[0].name)
                              setPlaygroundArgs(defaultArgsForTool(catalogTools[0].name))
                            }
                          }}
                        >
                          <Play className="h-3 w-3" /> 去 Tools Playground 发起测试调用
                        </Button>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="flex h-28 items-end gap-1.5 border-b pb-2">
                          {logs
                            .slice(0, 24)
                            .reverse()
                            .map(log => {
                              const maxDur = Math.max(...logs.slice(0, 24).map(l => l.durationMs), 20)
                              const heightPct = Math.max(14, Math.round((log.durationMs / maxDur) * 100))
                              return (
                                <div
                                  key={log.id}
                                  title={`${log.namespacedTool} · ${log.durationMs}ms · ${log.isError ? 'ERROR' : 'OK'}`}
                                  style={{ height: `${heightPct}%` }}
                                  className={cn(
                                    'flex-1 rounded-t transition-all',
                                    log.isError ? 'bg-destructive/80' : 'bg-caramel/85 hover:bg-chestnut',
                                  )}
                                />
                              )
                            })}
                        </div>
                        <div className="divide-y text-xs">
                          {logs.slice(0, 4).map(log => (
                            <div key={log.id} className="flex items-center justify-between py-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={cn(
                                    'h-1.5 w-1.5 rounded-full shrink-0',
                                    log.isError ? 'bg-destructive' : 'bg-emerald-500',
                                  )}
                                />
                                <code className="font-mono font-medium truncate">{log.namespacedTool}</code>
                                <span className="text-muted-foreground truncate">{log.client}</span>
                              </div>
                              <div className="flex items-center gap-3 shrink-0 font-mono text-[11px] text-muted-foreground">
                                <span>{log.durationMs} ms</span>
                                <span>{new Date(log.timestamp).toLocaleTimeString()}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>

                {/* Server Health */}
                <Card className="bg-background">
                  <CardHeader className="border-b py-3">
                    <div className="text-xs font-semibold">Server Health</div>
                    <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={() => setTab('servers')}>
                      Manage <ArrowRight className="h-3 w-3" />
                    </Button>
                  </CardHeader>
                  <CardContent className="divide-y p-0">
                    {servers.map(s => (
                      <div
                        key={s.name}
                        onClick={() => {
                          setSelectedServerName(s.name)
                          setTab('servers')
                        }}
                        className="flex cursor-pointer items-center justify-between px-4 py-3 text-xs hover:bg-secondary/40"
                      >
                        <div>
                          <div className="font-mono font-medium">{s.builtin ? 'builtin (Pi Core)' : s.name}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {s.toolCount} tools · {s.transport}
                          </div>
                        </div>
                        {renderStateDot(s.state)}
                      </div>
                    ))}
                  </CardContent>
                </Card>
              </div>
            </div>
          )}

          {/* TAB 2: SERVERS */}
          {tab === 'servers' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative w-64">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    value={serverQuery}
                    onChange={e => setServerQuery(e.target.value)}
                    placeholder="Search servers..."
                    className="h-8 bg-background pl-8 text-xs"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex rounded-md border bg-background p-0.5 text-xs">
                    {(['all', 'active', 'registered', 'failed'] as const).map(st => (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setStateFilter(st)}
                        className={cn(
                          'rounded px-2.5 py-1 capitalize cursor-pointer',
                          stateFilter === st ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {st}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {showAddForm && (
                <Card className="border-zinc-300 bg-background">
                  <CardHeader className="border-b py-3">
                    <div className="text-xs font-semibold">Register New Upstream MCP Server</div>
                    <Button variant="ghost" size="sm" onClick={() => setShowAddForm(false)}>
                      Cancel
                    </Button>
                  </CardHeader>
                  <CardContent className="space-y-3 pt-4 text-xs">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      <div className="space-y-1">
                        <label className="font-medium text-muted-foreground">Server Name</label>
                        <Input value={newName} onChange={e => setNewName(e.target.value)} placeholder="github, memory, docs" />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-muted-foreground">Transport</label>
                        <select
                          value={newTransport}
                          onChange={e => setNewTransport(e.target.value as 'stdio' | 'http')}
                          className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                        >
                          <option value="stdio">stdio (Local Subprocess)</option>
                          <option value="http">Streamable HTTP (Remote)</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-muted-foreground">Exposure Mode</label>
                        <select
                          value={newMode}
                          onChange={e => setNewMode(e.target.value as McpExposureMode)}
                          className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                        >
                          <option value="eager">Eager (Direct Schema Exposure)</option>
                          <option value="lazy">Lazy (Meta-tool On-Demand)</option>
                        </select>
                      </div>
                    </div>

                    {newTransport === 'stdio' ? (
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                        <div className="space-y-1">
                          <label className="font-medium text-muted-foreground">Command</label>
                          <Input value={newCommand} onChange={e => setNewCommand(e.target.value)} className="font-mono" />
                        </div>
                        <div className="space-y-1 md:col-span-2">
                          <label className="font-medium text-muted-foreground">Arguments</label>
                          <Input value={newArgs} onChange={e => setNewArgs(e.target.value)} className="font-mono" />
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <label className="font-medium text-muted-foreground">Remote URL</label>
                        <Input value={newUrl} onChange={e => setNewUrl(e.target.value)} className="font-mono" />
                      </div>
                    )}

                    <div className="flex items-center justify-between pt-1">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={connectImmediately}
                          onChange={e => setConnectImmediately(e.target.checked)}
                        />
                        <span>Connect immediately after registration</span>
                      </label>
                      <Button size="sm" onClick={handleRegisterServer}>
                        Save Server
                      </Button>
                    </div>
                    {formError && <div className="text-destructive">{formError}</div>}
                  </CardContent>
                </Card>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {filteredServers.map(s => {
                  const isSelected = selectedServerName === s.name
                  return (
                    <Card
                      key={s.name}
                      onClick={() => setSelectedServerName(isSelected ? null : s.name)}
                      className={cn(
                        'cursor-pointer bg-background transition-all hover:border-zinc-400',
                        isSelected && 'ring-2 ring-zinc-950',
                      )}
                    >
                      <CardContent className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-sm font-semibold">
                                {s.builtin ? 'builtin (Pi Core)' : s.name}
                              </span>
                              <Badge variant="outline" className="font-mono text-[10px]">
                                {s.builtin ? 'in-process' : s.transport === 'http' ? 'Streamable HTTP' : 'stdio'}
                              </Badge>
                            </div>
                            <div className="mt-1 font-mono text-[11px] text-muted-foreground truncate max-w-md">
                              {s.config?.workspace
                                ? `Workspace: ${s.config.workspace}`
                                : s.config?.url
                                  ? s.config.url
                                  : s.config?.command
                                    ? `${s.config.command} ${(s.config.args ?? []).join(' ')}`
                                    : s.transport}
                            </div>
                          </div>
                          {renderStateDot(s.state)}
                        </div>

                        <div className="grid grid-cols-3 gap-2 border-t pt-3 text-xs">
                          <div>
                            <div className="text-[11px] text-muted-foreground">Tools</div>
                            <div className="font-semibold">{s.toolCount}</div>
                          </div>
                          <div>
                            <div className="text-[11px] text-muted-foreground">Latency</div>
                            <div className="font-semibold">
                              {s.state === 'active' ? `${s.avgLatencyMs ?? 1} ms` : '—'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-muted-foreground">Exposure</div>
                            <div className="font-semibold uppercase text-[11px]">{s.mode}</div>
                          </div>
                        </div>

                        {s.lastError && (
                          <div className="rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
                            {s.lastError}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  )
                })}
              </div>

              {/* Selected Server Detail Drawer */}
              {selectedServer && (
                <Card className="bg-background">
                  <CardHeader className="border-b py-3">
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-sm font-semibold">{selectedServer.name}</span>
                      {renderStateDot(selectedServer.state)}
                      <Badge variant="outline" className="text-[10px]">
                        {selectedServer.mode}
                      </Badge>
                    </div>
                    {!selectedServer.builtin && (
                      <div className="flex items-center gap-2">
                        <div className="inline-flex rounded border bg-secondary/50 p-0.5 text-[11px]">
                          {(['eager', 'lazy'] as const).map(m => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => handleToggleMode(selectedServer, m)}
                              className={cn(
                                'rounded px-2 py-0.5 uppercase cursor-pointer',
                                selectedServer.mode === m ? 'bg-background font-semibold shadow-2xs' : 'text-muted-foreground',
                              )}
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                        {selectedServer.state === 'active' ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleServerLifecycle(selectedServer.name, 'disconnect')}
                          >
                            <PowerOff className="h-3.5 w-3.5" /> Disconnect
                          </Button>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleServerLifecycle(selectedServer.name, 'connect')}
                          >
                            <Power className="h-3.5 w-3.5 text-emerald-600" />{' '}
                            {selectedServer.state === 'failed' ? 'Reconnect' : 'Connect'}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive"
                          onClick={() => handleServerLifecycle(selectedServer.name, 'delete')}
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Remove
                        </Button>
                      </div>
                    )}
                  </CardHeader>
                  <CardContent className="pt-4 space-y-4">
                    <div className="text-xs font-medium text-muted-foreground">
                      Server Tools ({catalogTools.filter(t => t.server === selectedServer.name).length})
                    </div>
                    <div className="divide-y rounded-md border">
                      {catalogTools
                        .filter(t => t.server === selectedServer.name)
                        .map(t => (
                          <div key={t.name} className="flex items-center justify-between px-3 py-2.5 text-xs">
                            <div className="min-w-0 flex-1 pr-4">
                              <div className="font-mono font-medium">{t.name}</div>
                              <div className="text-muted-foreground truncate">{t.description}</div>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-[11px]"
                              onClick={() => {
                                setSelectedToolName(t.name)
                                setPlaygroundArgs(defaultArgsForTool(t.name))
                                setPlaygroundResult(null)
                                setTab('tools')
                              }}
                            >
                              <Play className="h-3 w-3" /> Test
                            </Button>
                          </div>
                        ))}
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>
          )}

          {/* TAB 3: TOOLS REGISTRY & PLAYGROUND */}
          {tab === 'tools' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-7">
                <div className="flex items-center justify-between gap-3">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      value={toolQuery}
                      onChange={e => setToolQuery(e.target.value)}
                      placeholder="Filter tools by name, server, or description..."
                      className="h-8 bg-background pl-8 text-xs"
                    />
                  </div>
                </div>

                <Card className="overflow-hidden bg-background">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b bg-secondary/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                        <tr>
                          <th className="px-3.5 py-2.5 font-medium">Tool Name</th>
                          <th className="px-3.5 py-2.5 font-medium">Server</th>
                          <th className="px-3.5 py-2.5 font-medium">Calls</th>
                          <th className="px-3.5 py-2.5 font-medium">Policy</th>
                          <th className="px-3.5 py-2.5 font-medium">Enabled</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {filteredTools.map(tool => {
                          const isBuiltin = tool.server === 'builtin'
                          const isSelected = selectedToolName === tool.name
                          const defaultVerdict: PolicyVerdict = tool.name === 'read' ? 'allow' : 'ask'
                          const verdict = toolPolicies[tool.name] ?? gatewayPolicies[tool.name] ?? defaultVerdict
                          const serverObj = servers.find(s => s.name === tool.server)
                          const enabled = tool.enabled !== false

                          return (
                            <tr
                              key={tool.name}
                              onClick={() => {
                                setSelectedToolName(tool.name)
                                setPlaygroundArgs(defaultArgsForTool(tool.name))
                                setPlaygroundResult(null)
                              }}
                              className={cn(
                                'cursor-pointer transition-colors hover:bg-secondary/30',
                                isSelected && 'bg-secondary/60',
                              )}
                            >
                              <td className="px-3.5 py-2.5">
                                <div className="font-mono font-medium">{tool.name}</div>
                              </td>
                              <td className="px-3.5 py-2.5">
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {tool.server}
                                </Badge>
                              </td>
                              <td className="px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                                {tool.callCount ?? 0}
                              </td>
                              <td className="px-3.5 py-2.5" onClick={e => e.stopPropagation()}>
                                <select
                                  value={verdict}
                                  onChange={e => handlePolicyChange(tool.name, e.target.value as PolicyVerdict, isBuiltin)}
                                  className="h-6 rounded border border-input bg-background px-1.5 text-[11px]"
                                >
                                  <option value="allow">allow</option>
                                  <option value="ask">ask</option>
                                  <option value="deny">deny</option>
                                </select>
                              </td>
                              <td className="px-3.5 py-2.5" onClick={e => e.stopPropagation()}>
                                {isBuiltin ? (
                                  <Badge variant="success" className="text-[10px]">
                                    core
                                  </Badge>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      serverObj &&
                                      tool.originalName &&
                                      handleToggleToolEnabled(serverObj, tool.originalName, enabled)
                                    }
                                    className={cn(
                                      'h-5 w-9 rounded-full p-0.5 transition-colors cursor-pointer',
                                      enabled ? 'bg-caramel' : 'bg-border',
                                    )}
                                  >
                                    <span
                                      className={cn(
                                        'block h-4 w-4 rounded-full bg-white transition-transform',
                                        enabled ? 'translate-x-4' : 'translate-x-0',
                                      )}
                                    />
                                  </button>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </div>

              {/* Tool Inspector & Playground */}
              <div className="lg:col-span-5">
                <Card className="sticky top-0 bg-background">
                  <CardHeader className="border-b py-3">
                    <div className="flex items-center gap-2 text-xs font-semibold">
                      <Plug className="h-3.5 w-3.5" />
                      <span>{selectedTool ? selectedTool.name : 'Tool Inspector & Playground'}</span>
                    </div>
                    {selectedTool && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {selectedTool.server}
                      </Badge>
                    )}
                  </CardHeader>
                  <CardContent className="space-y-4 pt-4 text-xs">
                    {!selectedTool ? (
                      <div className="py-10 text-center text-muted-foreground">
                        点击左侧任意工具查看 JSON Schema 并发起在线测试调用。
                      </div>
                    ) : (
                      <>
                        <div>
                          <div className="font-medium text-muted-foreground">Description</div>
                          <div className="mt-1 text-foreground">{selectedTool.description}</div>
                        </div>

                        <div>
                          <div className="font-medium text-muted-foreground">Input JSON Schema</div>
                          <pre className="mt-1 max-h-40 overflow-auto rounded border bg-[#fafafa] p-2.5 font-mono text-[11px]">
                            {JSON.stringify(selectedTool.inputSchema, null, 2)}
                          </pre>
                        </div>

                        <div className="space-y-1.5">
                          <div className="font-medium text-muted-foreground">Test Arguments (JSON)</div>
                          <Textarea
                            value={playgroundArgs}
                            onChange={e => setPlaygroundArgs(e.target.value)}
                            rows={4}
                            className="font-mono text-[11px]"
                          />
                          <Button
                            size="sm"
                            className="w-full"
                            disabled={playgroundRunning}
                            onClick={() => handleRunTool(selectedTool.name)}
                          >
                            <Play className="h-3.5 w-3.5" /> {playgroundRunning ? 'Executing...' : `Execute ${selectedTool.name}`}
                          </Button>
                        </div>

                        {playgroundResult && (
                          <div className="space-y-1.5 border-t pt-3">
                            <div className="flex items-center justify-between">
                              <Badge variant={playgroundResult.isError ? 'destructive' : 'success'}>
                                {playgroundResult.isError ? 'Error' : '200 OK'}
                              </Badge>
                              {playgroundResult.durationMs !== undefined && (
                                <span className="font-mono text-[11px] text-muted-foreground">
                                  {playgroundResult.durationMs} ms
                                </span>
                              )}
                            </div>
                            <pre className="max-h-48 overflow-auto rounded border bg-[#fafafa] p-2.5 font-mono text-[11px] whitespace-pre-wrap">
                              {playgroundResult.content}
                            </pre>
                          </div>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>
              </div>
            </div>
          )}

          {/* TAB 4: GATEWAY TOPOLOGY */}
          {tab === 'topology' && (
            <Card className="bg-background p-6">
              <div className="mb-6 flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold">Gateway Live Topology</h3>
                  <p className="text-xs text-muted-foreground">
                    {clients.length} Clients → 1 MCP Gateway → {servers.length} Tool Sources
                  </p>
                </div>
                <Badge variant="outline" className="font-mono text-[11px]">
                  Live Routing Mesh
                </Badge>
              </div>

              <div className="grid grid-cols-1 items-center gap-6 lg:grid-cols-11">
                {/* Column 1: Agent Clients */}
                <div className="space-y-3 lg:col-span-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Agent Clients
                  </div>
                  {clients.map(c => (
                    <div key={c.id} className="rounded-lg border bg-[#fafafa] p-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-medium">{c.name}</span>
                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                      </div>
                      <div className="mt-1 flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                        <span>{c.protocol}</span>
                        <span>{c.requestCount} reqs</span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Connector */}
                <div className="hidden items-center justify-center lg:col-span-1 lg:flex">
                  <div className="h-px w-full bg-zinc-300" />
                </div>

                {/* Column 2: Gateway Core */}
                <div className="lg:col-span-3">
                  <div className="rounded-xl border-2 border-primary bg-primary p-5 text-primary-foreground shadow-sm">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-sm font-semibold">oh-mcp Gateway</span>
                      <span className="h-2 w-2 rounded-full bg-emerald-400" />
                    </div>
                    <div className="mt-1 font-mono text-[11px] opacity-75">{status?.gatewayUrl}</div>
                    <div className="mt-4 grid grid-cols-2 gap-2 border-t border-white/15 pt-3 text-xs">
                      <div>
                        <div className="text-[10px] opacity-75">Active Tools</div>
                        <div className="font-semibold">{activeTools.length}</div>
                      </div>
                      <div>
                        <div className="text-[10px] opacity-75">Catalog</div>
                        <div className="font-semibold">{catalogTools.length}</div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Connector */}
                <div className="hidden items-center justify-center lg:col-span-1 lg:flex">
                  <div className="h-px w-full bg-zinc-300" />
                </div>

                {/* Column 3: Upstream Servers */}
                <div className="space-y-3 lg:col-span-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Upstream MCP Servers
                  </div>
                  {servers.map(s => (
                    <div
                      key={s.name}
                      onClick={() => {
                        setSelectedServerName(s.name)
                        setTab('servers')
                      }}
                      className="cursor-pointer rounded-lg border bg-[#fafafa] p-3 text-xs hover:border-zinc-400"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono font-semibold">{s.builtin ? 'builtin (Pi Core)' : s.name}</span>
                        {renderStateDot(s.state)}
                      </div>
                      <div className="mt-1 flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                        <span>{s.transport} · {s.mode}</span>
                        <span>{s.toolCount} tools</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Card>
          )}

          {/* TAB 5: CLIENTS */}
          {tab === 'clients' && (
            <Card className="overflow-hidden bg-background">
              <CardHeader className="border-b py-3">
                <div className="text-xs font-semibold">Connected Agent Clients</div>
              </CardHeader>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b bg-secondary/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="px-4 py-3 font-medium">Client</th>
                      <th className="px-4 py-3 font-medium">Protocol</th>
                      <th className="px-4 py-3 font-medium">Requests</th>
                      <th className="px-4 py-3 font-medium">Last Active</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {clients.map(c => (
                      <tr key={c.id}>
                        <td className="px-4 py-3">
                          <div className="font-medium">{c.name}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">{c.userAgent}</div>
                        </td>
                        <td className="px-4 py-3 font-mono">{c.protocol}</td>
                        <td className="px-4 py-3 font-mono">{c.requestCount}</td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {new Date(c.lastSeenAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {/* TAB 6: API KEYS */}
          {tab === 'keys' && (
            <div className="space-y-4">
              <Card className="bg-background p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={newKeyName}
                    onChange={e => setNewKeyName(e.target.value)}
                    placeholder="Key label (e.g. Claude Desktop, CI Agent)"
                    className="h-8 max-w-xs text-xs"
                  />
                  <Button size="sm" onClick={handleCreateKey} disabled={!status?.online}>
                    <Plus className="h-3.5 w-3.5" /> Generate API Key
                  </Button>
                </div>
                {createdToken && (
                  <div className="mt-3 flex items-center justify-between rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs">
                    <code className="font-mono text-emerald-900">{createdToken}</code>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        navigator.clipboard?.writeText(createdToken)
                        setCopiedToken(true)
                        setTimeout(() => setCopiedToken(false), 1200)
                      }}
                    >
                      {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedToken ? 'Copied' : 'Copy'}
                    </Button>
                  </div>
                )}
              </Card>

              <Card className="overflow-hidden bg-background">
                <table className="w-full text-left text-xs">
                  <thead className="border-b bg-secondary/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                    <tr>
                      <th className="px-4 py-3 font-medium">Name</th>
                      <th className="px-4 py-3 font-medium">Token</th>
                      <th className="px-4 py-3 font-medium">Created</th>
                      <th className="px-4 py-3 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {apiKeys.length === 0 && (
                      <tr>
                        <td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">
                          No gateway API keys generated yet.
                        </td>
                      </tr>
                    )}
                    {apiKeys.map(k => (
                      <tr key={k.id}>
                        <td className="px-4 py-3 font-medium">{k.name}</td>
                        <td className="px-4 py-3 font-mono text-muted-foreground">{k.prefix}</td>
                        <td className="px-4 py-3 text-muted-foreground">{new Date(k.createdAt).toLocaleString()}</td>
                        <td className="px-4 py-3 text-right">
                          <Button variant="ghost" size="sm" onClick={() => handleDeleteKey(k.id)}>
                            <Trash2 className="h-3.5 w-3.5 text-destructive" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            </div>
          )}

          {/* TAB 7: LOGS */}
          {tab === 'logs' && (
            <Card className="overflow-hidden bg-background">
              <CardHeader className="border-b py-3">
                <div className="text-xs font-semibold">Gateway Request & Execution Logs</div>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {logs.length} entries
                </Badge>
              </CardHeader>
              <div className="divide-y">
                {logs.length === 0 && (
                  <div className="p-10 text-center text-xs text-muted-foreground">
                    No tool calls recorded yet.
                  </div>
                )}
                {logs.map(log => {
                  const open = expandedLogId === log.id
                  return (
                    <div key={log.id} className="text-xs">
                      <div
                        onClick={() => setExpandedLogId(open ? null : log.id)}
                        className="flex cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-secondary/30"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <Badge variant={log.isError ? 'destructive' : 'success'} className="text-[10px]">
                            {log.isError ? 'ERR' : 'OK'}
                          </Badge>
                          <code className="font-mono font-medium">{log.namespacedTool}</code>
                          <span className="text-muted-foreground">{log.client}</span>
                        </div>
                        <div className="flex items-center gap-4 font-mono text-[11px] text-muted-foreground">
                          <span>{log.durationMs} ms</span>
                          <span>{new Date(log.timestamp).toLocaleTimeString()}</span>
                        </div>
                      </div>
                      {open && (
                        <div className="border-t bg-[#fafafa] px-4 py-3 space-y-2 font-mono text-[11px]">
                          <div>
                            <span className="text-muted-foreground">Arguments: </span>
                            {JSON.stringify(log.args)}
                          </div>
                          <div>
                            <span className="text-muted-foreground">Output: </span>
                            <pre className="mt-1 whitespace-pre-wrap rounded border bg-background p-2">{log.preview}</pre>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  )
}
