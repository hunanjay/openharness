import { useEffect, useState } from 'react'
import {
  Activity,
  Bot,
  CheckCircle2,
  GitFork,
  Layers,
  Network,
  Play,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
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

export type AgentExposureMode = 'eager' | 'lazy'
export type PolicyVerdict = 'allow' | 'ask' | 'deny'
export type AgentControlTab = 'overview' | 'subagents' | 'handoff' | 'logs'

export interface SubagentRecord {
  name: string
  namespacedName: string
  description: string
  systemPrompt: string
  mode: AgentExposureMode
  policy: PolicyVerdict
  parallel: boolean
  provider?: string
  model?: string
  maxTurns: number
  allowedTools: string[]
  state: 'registered' | 'active' | 'disabled'
  enabled: boolean
  runCount: number
  errorCount: number
  avgDurationMs: number
  lastDurationMs?: number
  totalTokens: number
  lastError?: string
}

export interface AgentToolRecord {
  name: string
  agent: string
  mode: AgentExposureMode
  enabled: boolean
  policy: PolicyVerdict
  parallel: boolean
  description: string
  inputSchema: Record<string, unknown>
}

export interface AgentCallLogRecord {
  id: string
  timestamp: number
  client: string
  agent: string
  namespacedTool: string
  task: string
  hasContext: boolean
  files: string[]
  turns: number
  toolCalls: number
  durationMs: number
  isError: boolean
  preview: string
}

interface AgentGatewayStatusPayload {
  gatewayUrl: string
  online: boolean
  workspaceDir?: string
  startedAt?: number
  error?: string
  agents: SubagentRecord[]
  activeTools: AgentToolRecord[]
  catalogTools: AgentToolRecord[]
  logs: AgentCallLogRecord[]
  policies: Record<string, PolicyVerdict>
}

interface AgentGatewayViewProps {
  activeTab: AgentControlTab
  onTabChange: (tab: AgentControlTab) => void
  addAgentNonce: number
  activeWorkspaceId?: string
  routeProvider: string
  routeModel: string
  toolPolicies: Record<string, PolicyVerdict>
  onChangeToolPolicy: (toolName: string, verdict: PolicyVerdict) => void
}

const BUILTIN_TOOL_CHOICES = ['read', 'glob', 'grep', 'write', 'edit', 'bash']

export function AgentGatewayView({
  activeTab,
  onTabChange,
  addAgentNonce,
  activeWorkspaceId,
  routeProvider,
  routeModel,
  toolPolicies,
  onChangeToolPolicy,
}: AgentGatewayViewProps) {
  const [status, setStatus] = useState<AgentGatewayStatusPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [gatewayUrlInput, setGatewayUrlInput] = useState('http://127.0.0.1:4091')
  const [showAddForm, setShowAddForm] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  // New Subagent Form
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newPrompt, setNewPrompt] = useState(
    'You are a specialized Subagent. You do NOT share conversation history with the Route Agent. Analyze the task, context, and files passed to you and return a concise report.',
  )
  const [newMode, setNewMode] = useState<AgentExposureMode>('eager')
  const [newPolicy, setNewPolicy] = useState<PolicyVerdict>('allow')
  const [newParallel, setNewParallel] = useState(true)
  const [newMaxTurns, setNewMaxTurns] = useState(12)
  const [newTools, setNewTools] = useState<string[]>(['read', 'glob', 'grep'])

  // Handoff Playground
  const [selectedAgent, setSelectedAgent] = useState('agent__researcher')
  const [handoffTask, setHandoffTask] = useState('Summarize the architecture and key modules of this repository.')
  const [handoffContext, setHandoffContext] = useState(
    'Route Agent Context: The user wants a quick architectural check. Subagent has no access to our prior chat history.',
  )
  const [handoffFiles, setHandoffFiles] = useState('README.md, package.json')
  const [runningHandoff, setRunningHandoff] = useState(false)
  const [handoffResult, setHandoffResult] = useState<{
    content: string
    isError?: boolean
    turns?: number
    toolCalls?: number
    durationMs?: number
  } | null>(null)

  useEffect(() => {
    if (addAgentNonce > 0) {
      setShowAddForm(true)
    }
  }, [addAgentNonce])

  async function refreshStatus() {
    setLoading(true)
    setActionError(null)
    try {
      const qs = activeWorkspaceId ? `?workspaceId=${encodeURIComponent(activeWorkspaceId)}` : ''
      const res = await fetch(`/api/agents/status${qs}`)
      const contentType = res.headers.get('content-type') ?? ''
      if (!contentType.includes('application/json')) {
        const text = await res.text()
        throw new Error(
          `Backend returned "${text.slice(0, 60)}" (${res.status}) — please restart the OpenHarness web server (npm run web) to load /api/agents routes.`,
        )
      }
      const data = (await res.json()) as AgentGatewayStatusPayload & { error?: string }
      if (!res.ok) {
        throw new Error(data.error ?? `Request failed (${res.status})`)
      }
      setStatus(data)
      if (data.gatewayUrl) setGatewayUrlInput(data.gatewayUrl)
      if (data.policies) {
        for (const [t, p] of Object.entries(data.policies)) {
          if (toolPolicies[t] !== p) onChangeToolPolicy(t, p)
        }
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refreshStatus()
  }, [activeWorkspaceId])

  async function handleSaveGatewayUrl() {
    if (!gatewayUrlInput.trim()) return
    await fetch('/api/agents/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gatewayUrl: gatewayUrlInput.trim() }),
    })
    await refreshStatus()
  }

  async function handleToggleEnable(agent: SubagentRecord) {
    setActionError(null)
    const action = agent.enabled ? 'disable' : 'enable'
    const res = await fetch(`/api/agents/registry/${encodeURIComponent(agent.name)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string }
      setActionError(d.error ?? 'Failed to toggle subagent state')
    }
    await refreshStatus()
  }

  async function handleChangeMode(agent: SubagentRecord, mode: AgentExposureMode) {
    setActionError(null)
    await fetch(`/api/agents/registry/${encodeURIComponent(agent.name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
    await refreshStatus()
  }

  async function handleChangeParallel(agent: SubagentRecord, parallel: boolean) {
    setActionError(null)
    await fetch(`/api/agents/registry/${encodeURIComponent(agent.name)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parallel }),
    })
    await refreshStatus()
  }

  async function handleChangePolicy(namespacedName: string, policy: PolicyVerdict) {
    onChangeToolPolicy(namespacedName, policy)
    await fetch('/api/agents/policies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: namespacedName, policy }),
    })
    await refreshStatus()
  }

  async function handleDeleteAgent(name: string) {
    setActionError(null)
    await fetch(`/api/agents/registry/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    })
    await refreshStatus()
  }

  async function handleRegisterAgent() {
    setActionError(null)
    if (!newName.trim() || !newDesc.trim() || !newPrompt.trim()) {
      setActionError('Please fill in Subagent Name, Description, and System Prompt.')
      return
    }
    const res = await fetch('/api/agents/registry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newName.trim(),
        description: newDesc.trim(),
        systemPrompt: newPrompt.trim(),
        mode: newMode,
        policy: newPolicy,
        parallel: newParallel,
        maxTurns: newMaxTurns,
        allowedTools: newTools,
        enabled: true,
      }),
    })
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string }
      setActionError(d.error ?? 'Failed to register subagent')
      return
    }
    setNewName('')
    setNewDesc('')
    setShowAddForm(false)
    await refreshStatus()
  }

  async function handleRunHandoff() {
    if (!handoffTask.trim() || runningHandoff) return
    setRunningHandoff(true)
    setHandoffResult(null)
    try {
      const files = handoffFiles
        .split(',')
        .map(f => f.trim())
        .filter(Boolean)
      const res = await fetch('/api/agents/delegate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: selectedAgent,
          provider: routeProvider,
          model: routeModel,
          arguments: {
            task: handoffTask.trim(),
            ...(handoffContext.trim() ? { context: handoffContext.trim() } : {}),
            ...(files.length > 0 ? { files } : {}),
          },
        }),
      })
      const data = (await res.json()) as {
        content?: string
        error?: string
        isError?: boolean
        turns?: number
        toolCalls?: number
        durationMs?: number
      }
      setHandoffResult({
        content: data.content ?? data.error ?? 'No output',
        isError: Boolean(data.isError || !res.ok),
        ...(data.turns !== undefined ? { turns: data.turns } : {}),
        ...(data.toolCalls !== undefined ? { toolCalls: data.toolCalls } : {}),
        ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
      })
      await refreshStatus()
    } catch (err) {
      setHandoffResult({
        content: err instanceof Error ? err.message : String(err),
        isError: true,
      })
    } finally {
      setRunningHandoff(false)
    }
  }

  const agents = status?.agents ?? []
  const activeCount = agents.filter(a => a.enabled).length
  const eagerCount = agents.filter(a => a.enabled && a.mode === 'eager').length
  const lazyCount = agents.filter(a => a.enabled && a.mode === 'lazy').length
  const totalRuns = agents.reduce((sum, a) => sum + a.runCount, 0)

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background p-6">
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Top Banner */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-lg font-semibold tracking-tight">oh-agents Subagent Gateway</h1>
              <Badge variant={status?.online ? 'success' : 'destructive'}>
                {status?.online ? 'Online (:4091)' : 'Offline'}
              </Badge>
              <Badge variant="secondary" className="font-mono text-[11px]">
                Route Agent + Isolated Subagents
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Subagents never share chat history with the Route Agent or each other. Context is explicitly handed off via{' '}
              <code className="font-mono">{'{ task, context, files }'}</code>.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Input
              value={gatewayUrlInput}
              onChange={e => setGatewayUrlInput(e.target.value)}
              className="h-8 w-52 font-mono text-xs"
              placeholder="http://127.0.0.1:4091"
            />
            <Button variant="outline" size="sm" onClick={handleSaveGatewayUrl}>
              Connect
            </Button>
            <Button variant="outline" size="sm" onClick={refreshStatus} disabled={loading}>
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
              Refresh
            </Button>
          </div>
        </div>

        {!status?.online && (
          <Card className="border-amber-300 bg-amber-50/60 p-4 text-xs text-amber-900">
            <div className="font-semibold">oh-agents Gateway is currently offline ({status?.gatewayUrl})</div>
            <div className="mt-1 text-amber-800">
              Start the standalone agent gateway in a terminal:{' '}
              <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono">cd ../oh-agents && npm start</code>
            </div>
          </Card>
        )}

        {actionError && (
          <Card className="border-red-200 bg-red-50/50 p-3 text-xs text-destructive">{actionError}</Card>
        )}

        {/* Overview Tab */}
        {activeTab === 'overview' && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Card className="p-4">
                <div className="text-xs text-muted-foreground">Active Subagents</div>
                <div className="mt-2 text-2xl font-semibold">
                  {activeCount} <span className="text-sm font-normal text-muted-foreground">/ {agents.length}</span>
                </div>
              </Card>
              <Card className="p-4">
                <div className="text-xs text-muted-foreground">Exposure (Eager / Lazy)</div>
                <div className="mt-2 text-2xl font-semibold">
                  {eagerCount} <span className="text-sm font-normal text-muted-foreground">eager</span> · {lazyCount}{' '}
                  <span className="text-sm font-normal text-muted-foreground">lazy</span>
                </div>
              </Card>
              <Card className="p-4">
                <div className="text-xs text-muted-foreground">Parallel Read-Only Workers</div>
                <div className="mt-2 text-2xl font-semibold">{agents.filter(a => a.enabled && a.parallel).length}</div>
              </Card>
              <Card className="p-4">
                <div className="text-xs text-muted-foreground">Delegated Sub-Runs</div>
                <div className="mt-2 text-2xl font-semibold">{totalRuns}</div>
              </Card>
            </div>

            {/* Architecture Topology Card */}
            <Card className="p-5">
              <div className="flex items-center justify-between pb-4">
                <div>
                  <h3 className="text-sm font-semibold">Route Agent → Isolated Subagent Topology</h3>
                  <p className="text-xs text-muted-foreground">
                    Each delegation spawns a fresh OpenHarness loop with its own System Prompt, tool whitelist, and zero shared memory.
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => onTabChange('handoff')}>
                  <Play className="h-3.5 w-3.5" /> Test Handoff
                </Button>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                {agents.map(agent => (
                  <Card
                    key={agent.name}
                    className={cn('p-4 transition-all', !agent.enabled && 'opacity-55 bg-secondary/30')}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Bot className="h-4 w-4 text-chestnut" />
                        <span className="font-mono text-xs font-semibold">{agent.namespacedName}</span>
                      </div>
                      <Badge variant={agent.enabled ? 'success' : 'secondary'}>
                        {agent.enabled ? 'active' : 'disabled'}
                      </Badge>
                    </div>
                    <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{agent.description}</p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      <Badge variant="secondary" className="text-[10px]">
                        mode: {agent.mode}
                      </Badge>
                      <Badge variant="secondary" className="text-[10px]">
                        policy: {agent.policy}
                      </Badge>
                      <Badge variant="secondary" className="text-[10px]">
                        {agent.parallel ? 'parallel: rolling-pool' : 'serial: barrier'}
                      </Badge>
                    </div>
                    <div className="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
                      Allowed Tools:{' '}
                      <span className="font-mono text-foreground">{agent.allowedTools.join(', ')}</span>
                    </div>
                  </Card>
                ))}
              </div>
            </Card>
          </div>
        )}

        {/* Subagents Registry Tab */}
        {(activeTab === 'subagents' || showAddForm) && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold">Registered Subagents</h2>
                <p className="text-xs text-muted-foreground">
                  Configure exposure mode (<code className="font-mono">eager</code> vs <code className="font-mono">lazy</code>), HITL approval policy, concurrency, and tool sandboxes.
                </p>
              </div>
              <Button size="sm" onClick={() => setShowAddForm(!showAddForm)}>
                <Plus className="h-3.5 w-3.5" />
                {showAddForm ? 'Close Form' : 'New Subagent'}
              </Button>
            </div>

            {showAddForm && (
              <Card className="border-caramel/50 bg-sand/30 p-4 space-y-3">
                <div className="text-xs font-semibold">Register Specialist Subagent</div>
                <div className="grid gap-3 md:grid-cols-3">
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground">Name (mounted as agent__name)</label>
                    <Input
                      value={newName}
                      onChange={e => setNewName(e.target.value)}
                      placeholder="e.g. security_auditor"
                      className="mt-1 h-8 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground">Exposure Mode</label>
                    <select
                      value={newMode}
                      onChange={e => setNewMode(e.target.value as AgentExposureMode)}
                      className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                    >
                      <option value="eager">eager (Direct agent__name tool)</option>
                      <option value="lazy">lazy (Via agent_list / agent_delegate)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground">Approval Policy & Concurrency</label>
                    <div className="mt-1 flex items-center gap-2">
                      <select
                        value={newPolicy}
                        onChange={e => setNewPolicy(e.target.value as PolicyVerdict)}
                        className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                      >
                        <option value="allow">allow</option>
                        <option value="ask">ask (HITL)</option>
                        <option value="deny">deny</option>
                      </select>
                      <label className="flex items-center gap-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={newParallel}
                          onChange={e => setNewParallel(e.target.checked)}
                        />
                        Parallel
                      </label>
                    </div>
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-4">
                  <div className="md:col-span-3">
                    <label className="text-[11px] font-medium text-muted-foreground">Role Description (shown to Route Agent)</label>
                    <Input
                      value={newDesc}
                      onChange={e => setNewDesc(e.target.value)}
                      placeholder="Describe when the Route Agent should delegate to this subagent..."
                      className="mt-1 h-8 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground">Max Turns</label>
                    <Input
                      type="number"
                      value={newMaxTurns}
                      onChange={e => setNewMaxTurns(Number(e.target.value) || 10)}
                      className="mt-1 h-8 text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-muted-foreground">Allowed Built-in Tools Whitelist</label>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {BUILTIN_TOOL_CHOICES.map(tool => {
                      const checked = newTools.includes(tool)
                      return (
                        <button
                          key={tool}
                          type="button"
                          onClick={() =>
                            setNewTools(prev => (prev.includes(tool) ? prev.filter(t => t !== tool) : [...prev, tool]))
                          }
                          className={cn(
                            'rounded-md border px-2.5 py-1 font-mono text-xs transition-colors cursor-pointer',
                            checked
                              ? 'border-chestnut bg-latte text-chestnut font-medium'
                              : 'border-input bg-background text-muted-foreground',
                          )}
                        >
                          {tool}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div>
                  <label className="text-[11px] font-medium text-muted-foreground">Subagent System Prompt</label>
                  <Textarea
                    value={newPrompt}
                    onChange={e => setNewPrompt(e.target.value)}
                    rows={3}
                    className="mt-1 font-mono text-xs"
                  />
                </div>

                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setShowAddForm(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={handleRegisterAgent}>
                    Save Subagent
                  </Button>
                </div>
              </Card>
            )}

            <div className="space-y-3">
              {agents.map(agent => (
                <Card key={agent.name} className="p-4">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="space-y-1.5 max-w-2xl">
                      <div className="flex items-center gap-2">
                        <Bot className="h-4 w-4 text-chestnut" />
                        <span className="font-mono text-sm font-semibold">{agent.namespacedName}</span>
                        <Badge variant={agent.enabled ? 'success' : 'secondary'}>
                          {agent.enabled ? 'active' : 'disabled'}
                        </Badge>
                        <Badge variant="secondary" className="font-mono text-[10px]">
                          maxTurns={agent.maxTurns}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">{agent.description}</p>
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-muted-foreground">
                        <span>Allowed Tools:</span>
                        {agent.allowedTools.map(t => (
                          <code key={t} className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                            {t}
                          </code>
                        ))}
                        <span className="ml-2">
                          Runs: <b>{agent.runCount}</b> · Avg: <b>{agent.avgDurationMs}ms</b> · Tokens:{' '}
                          <b>{agent.totalTokens}</b>
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label={`Mode for ${agent.name}`}
                        value={agent.mode}
                        onChange={e => handleChangeMode(agent, e.target.value as AgentExposureMode)}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                      >
                        <option value="eager">mode: eager</option>
                        <option value="lazy">mode: lazy</option>
                      </select>

                      <select
                        aria-label={`Policy for ${agent.name}`}
                        value={toolPolicies[agent.namespacedName] ?? agent.policy}
                        onChange={e => handleChangePolicy(agent.namespacedName, e.target.value as PolicyVerdict)}
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                      >
                        <option value="allow">policy: allow</option>
                        <option value="ask">policy: ask</option>
                        <option value="deny">policy: deny</option>
                      </select>

                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleChangeParallel(agent, !agent.parallel)}
                        title="Toggle parallel rolling-pool execution vs exclusive barrier"
                      >
                        <GitFork className="h-3.5 w-3.5" />
                        {agent.parallel ? 'Parallel' : 'Serial'}
                      </Button>

                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleToggleEnable(agent)}
                      >
                        {agent.enabled ? <PowerOff className="h-3.5 w-3.5" /> : <Power className="h-3.5 w-3.5" />}
                        {agent.enabled ? 'Disable' : 'Enable'}
                      </Button>

                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => handleDeleteAgent(agent.name)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* Handoff Playground Tab */}
        {activeTab === 'handoff' && (
          <Card className="p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold">Route Agent → Subagent Context Handoff Simulator</h2>
              <p className="text-xs text-muted-foreground">
                Directly test how the Route Agent delegates an isolated task with explicit{' '}
                <code className="font-mono">task</code>, <code className="font-mono">context</code>, and{' '}
                <code className="font-mono">files</code> without sharing session history.
              </p>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">Target Subagent</label>
                <select
                  value={selectedAgent}
                  onChange={e => setSelectedAgent(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 font-mono text-xs"
                >
                  {agents.map(a => (
                    <option key={a.namespacedName} value={a.namespacedName}>
                      {a.namespacedName} ({a.mode} · tools: {a.allowedTools.join(',')})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-[11px] font-medium text-muted-foreground">
                  Suggested Files (comma-separated relative paths)
                </label>
                <Input
                  value={handoffFiles}
                  onChange={e => setHandoffFiles(e.target.value)}
                  className="mt-1 h-8 font-mono text-xs"
                  placeholder="README.md, src/core/loop.ts"
                />
              </div>
            </div>

            <div>
              <label className="text-[11px] font-medium text-muted-foreground">Delegated Task Instruction</label>
              <Input
                value={handoffTask}
                onChange={e => setHandoffTask(e.target.value)}
                className="mt-1 h-8 text-xs"
              />
            </div>

            <div>
              <label className="text-[11px] font-medium text-muted-foreground">
                Explicit Handoff Context from Route Agent (Only context the Subagent will see)
              </label>
              <Textarea
                value={handoffContext}
                onChange={e => setHandoffContext(e.target.value)}
                rows={3}
                className="mt-1 text-xs"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-[11px] text-muted-foreground">
                Using Route Provider fallback: <code className="font-mono">{routeProvider}</code>
              </span>
              <Button size="sm" onClick={handleRunHandoff} disabled={runningHandoff}>
                <Play className="h-3.5 w-3.5" />
                {runningHandoff ? 'Running Isolated Subagent...' : 'Execute Isolated Handoff'}
              </Button>
            </div>

            {handoffResult && (
              <Card className={cn('p-4', handoffResult.isError ? 'border-red-200 bg-red-50/30' : 'bg-[#fafafa]')}>
                <div className="flex items-center justify-between pb-2 text-xs font-medium">
                  <span>Subagent Synthesized Report</span>
                  <div className="flex items-center gap-2">
                    {handoffResult.turns !== undefined && (
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        {handoffResult.turns} turns · {handoffResult.toolCalls ?? 0} tool calls · {handoffResult.durationMs ?? 0}ms
                      </Badge>
                    )}
                    <Badge variant={handoffResult.isError ? 'destructive' : 'success'}>
                      {handoffResult.isError ? 'error' : 'completed'}
                    </Badge>
                  </div>
                </div>
                <pre className="whitespace-pre-wrap rounded-md border bg-background p-3 font-mono text-xs">
                  {handoffResult.content}
                </pre>
              </Card>
            )}
          </Card>
        )}

        {/* Call Logs Tab */}
        {activeTab === 'logs' && (
          <Card className="overflow-hidden">
            <CardHeader className="border-b py-3">
              <div className="text-xs font-semibold">Subagent Delegation Call Logs</div>
            </CardHeader>
            {(status?.logs ?? []).length === 0 ? (
              <div className="p-8 text-center text-xs text-muted-foreground">
                No subagent delegations recorded yet.
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-secondary/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Time</th>
                    <th className="px-4 py-2.5 font-medium">Subagent</th>
                    <th className="px-4 py-2.5 font-medium">Delegated Task</th>
                    <th className="px-4 py-2.5 font-medium">Handoff</th>
                    <th className="px-4 py-2.5 font-medium">Turns / Tools</th>
                    <th className="px-4 py-2.5 font-medium">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {(status?.logs ?? []).map(log => (
                    <tr key={log.id}>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {new Date(log.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="px-4 py-2.5 font-mono font-medium">{log.namespacedTool}</td>
                      <td className="max-w-xs truncate px-4 py-2.5" title={log.task}>
                        {log.task}
                      </td>
                      <td className="px-4 py-2.5 text-[11px] text-muted-foreground">
                        {log.hasContext ? '+context ' : ''}
                        {log.files.length > 0 ? `(${log.files.length} files)` : ''}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px]">
                        {log.turns}t / {log.toolCalls}c
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px]">{log.durationMs}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        )}
      </div>
    </div>
  )
}
