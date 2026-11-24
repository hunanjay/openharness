import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  Brain,
  Paperclip,
  Check,
  Copy,
  Download,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Search,
  KeyRound,
  MessageSquare,
  Activity,
  BarChart3,
  List,
  Pencil,
  Plus,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { TraceDetail } from '@/components/TraceDetail'
import { MarkdownMessage } from '@/components/MarkdownMessage'
import { cn } from '@/lib/utils'

type ProviderId = 'replay' | 'deepseek-native' | 'deepseek' | 'openai' | 'anthropic' | 'volcengine' | 'qwen'
type PolicyVerdict = 'allow' | 'ask' | 'deny'

interface CredentialStatus {
  provider: string
  configured: boolean
  source: 'saved' | 'env' | 'none'
  masked?: string
}

interface SessionSummary {
  sessionId: string
  title: string
  messageCount: number
  updatedAt: number
}

interface TraceEvent {
  type: string
  sessionId?: string
  runId?: string
  provider?: string
  model?: string
  timestamp?: number
  [key: string]: unknown
}

type TurnItem =
  | { id: string; kind: 'thinking'; text: string }
  | { id: string; kind: 'approval'; approvalId: string; name: string; input: Record<string, unknown>; status: 'pending' | 'approved' | 'rejected' }
  | { id: string; kind: 'tool'; name: string; content: string; isError: boolean }
  | { id: string; kind: 'text'; text: string }
  | { id: string; kind: 'error'; message: string }

interface ConversationTurn {
  userTurnIndex: number
  userText: string
  items: TurnItem[]
}

const DEFAULT_MODELS: Record<ProviderId, string> = {
  replay: 'replay-script-v1',
  'deepseek-native': 'deepseek-flash',
  deepseek: 'deepseek-flash',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-7-sonnet-latest',
  volcengine: 'doubao-1-5-pro-32k-250115',
  qwen: 'qwen-plus',
}

const SETTINGS_STORAGE_KEY = 'openharness.settings'

interface StoredSettings {
  provider?: ProviderId
  model?: string
  thinking?: boolean
  policyRead?: PolicyVerdict
  policyWrite?: PolicyVerdict
  policyEdit?: PolicyVerdict
  policyBash?: PolicyVerdict
  showTrace?: boolean
}

function loadSettings(): StoredSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as StoredSettings) : {}
  } catch {
    return {}
  }
}

type Page = 'chat' | 'sessions' | 'trace' | 'metrics'

interface ParsedRoute {
  page: Page
  sessionId: string | null
  modal: 'user' | 'settings' | null
}

function parseRoute(pathname: string): ParsedRoute {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (parts[0] === 'sessions' || parts[0] === 'metrics') {
    return { page: parts[0], sessionId: null, modal: null }
  }
  if (parts[0] === 'trace' || parts[0] === 'traces') {
    return { page: 'trace', sessionId: parts[1] ?? null, modal: null }
  }
  if (parts[0] === 'chat') {
    return { page: 'chat', sessionId: parts[1] ?? null, modal: null }
  }
  if (parts[0] === 'settings') {
    return { page: 'chat', sessionId: null, modal: 'settings' }
  }
  if (parts[0] === 'user') {
    return { page: 'chat', sessionId: null, modal: 'user' }
  }
  return { page: 'chat', sessionId: null, modal: null }
}

function buildRoutePath(page: Page, sessionId: string | null, modal: 'user' | 'settings' | null): string {
  if (modal === 'settings') return '/settings'
  if (modal === 'user') return '/user'
  if (page === 'sessions' || page === 'metrics') return `/${page}`
  if (page === 'trace') return sessionId ? `/trace/${encodeURIComponent(sessionId)}` : '/trace'
  return sessionId ? `/chat/${encodeURIComponent(sessionId)}` : '/'
}

export default function App() {
  const [initialRoute] = useState<ParsedRoute>(() => parseRoute(window.location.pathname))
  const [initialSettings] = useState<StoredSettings>(() => loadSettings())
  const [provider, setProvider] = useState<ProviderId>(initialSettings.provider ?? 'replay')
  const [model, setModel] = useState(initialSettings.model ?? '')
  const [thinking, setThinking] = useState(initialSettings.thinking ?? true)
  const [apiKey, setApiKey] = useState('')
  const [credentials, setCredentials] = useState<CredentialStatus[]>([])
  const [policyRead, setPolicyRead] = useState<PolicyVerdict>(initialSettings.policyRead ?? 'allow')
  const [policyWrite, setPolicyWrite] = useState<PolicyVerdict>(initialSettings.policyWrite ?? 'ask')
  const [policyEdit, setPolicyEdit] = useState<PolicyVerdict>(initialSettings.policyEdit ?? 'ask')
  const [policyBash, setPolicyBash] = useState<PolicyVerdict>(initialSettings.policyBash ?? 'ask')

  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() =>
    initialRoute.sessionId ?? localStorage.getItem('openharness.activeSessionId'),
  )
  const [turns, setTurns] = useState<ConversationTurn[]>([])
  const [traces, setTraces] = useState<TraceEvent[]>([])
  const [activePage, setActivePage] = useState<Page>(initialRoute.page)
  const [traceRecords, setTraceRecords] = useState<TraceEvent[]>([])
  const [traceGroup, setTraceGroup] = useState<'sessions' | 'runs'>('sessions')
  const [traceQuery, setTraceQuery] = useState('')
  const [tracePeriod, setTracePeriod] = useState('all')
  const [tracePage, setTracePage] = useState(1)
  const [selectedTrace, setSelectedTrace] = useState<string | null>(initialRoute.page === 'trace' ? initialRoute.sessionId : null)
  const [traceError, setTraceError] = useState(false)
  const [activeModal, setActiveModal] = useState<'user' | 'settings' | null>(initialRoute.modal)

  const [input, setInput] = useState('')
  const [running, setRunning] = useState(false)
  const [editingTurn, setEditingTurn] = useState<number | null>(null)
  const [editingText, setEditingText] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [activeTurnNav, setActiveTurnNav] = useState<number | null>(null)

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const turnRefs = useRef<Map<number, HTMLDivElement>>(new Map())

  useEffect(() => {
    refreshCredentials()
    const targetSession = initialRoute.sessionId ?? activeSessionId
    if (targetSession) {
      loadSession(targetSession, false)
    } else {
      refreshSessions()
    }

    const onPopState = () => {
      const next = parseRoute(window.location.pathname)
      setActivePage(next.page)
      setActiveModal(next.modal)
      if (next.sessionId && next.sessionId !== activeSessionId) {
        loadSession(next.sessionId, false)
      } else if (!next.sessionId && next.page === 'chat' && !next.modal) {
        setActiveSessionId(null)
        setTurns([])
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  function navigate(nextPage: Page, nextSessionId: string | null, nextModal: 'user' | 'settings' | null = null) {
    setActivePage(nextPage)
    setActiveModal(nextModal)
    const nextPath = buildRoutePath(nextPage, nextSessionId, nextModal)
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath)
    }
  }

  useEffect(() => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ provider, model, thinking, policyRead, policyWrite, policyEdit, policyBash }),
    )
  }, [provider, model, thinking, policyRead, policyWrite, policyEdit, policyBash])

  useLayoutEffect(() => {
    const textarea = inputRef.current
    if (!textarea) return
    const resize = () => {
      textarea.style.height = 'auto'
      textarea.style.height = `${textarea.scrollHeight}px`
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [input, activePage])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [turns])

  async function refreshTraces() {
    try {
      const res = await fetch('/api/traces')
      if (!res.ok) throw new Error('Unable to load traces')
      const data = (await res.json()) as { traces: TraceEvent[] }
      setTraceRecords(data.traces)
      setTraceError(false)
    } catch {
      setTraceError(true)
    }
  }

  useEffect(() => {
    if (activePage === 'trace') refreshTraces()
  }, [activePage])

  async function refreshCredentials() {
    const res = await fetch('/api/credentials')
    const data = (await res.json()) as { credentials?: CredentialStatus[] }
    setCredentials(data.credentials ?? [])
  }

  async function refreshSessions() {
    const res = await fetch('/api/sessions')
    const data = (await res.json()) as { sessions?: SessionSummary[] }
    setSessions(data.sessions ?? [])
  }

  async function loadSession(sessionId: string, pushUrl = true) {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`)
    if (!res.ok) {
      setActiveSessionId(null)
      localStorage.removeItem('openharness.activeSessionId')
      return
    }
    const { session } = (await res.json()) as {
      session: {
        sessionId: string
        messages: Array<{
          role: 'user' | 'assistant'
          content: Array<
            | { type: 'text'; text: string }
            | { type: 'thinking'; thinking: string }
            | { type: 'tool_result'; content: string; isError?: boolean }
          >
        }>
      }
    }

    if (session.sessionId !== activeSessionId) setTraces([])
    setActiveSessionId(session.sessionId)
    localStorage.setItem('openharness.activeSessionId', session.sessionId)
    if (pushUrl) {
      navigate(activePage === 'trace' ? 'trace' : 'chat', session.sessionId, null)
    }

    const loadedTurns: ConversationTurn[] = []
    let currentTurn: ConversationTurn | null = null

    for (const msg of session.messages) {
      if (msg.role === 'user') {
        const textBlocks = msg.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        const toolResults = msg.content.filter(
          (b): b is { type: 'tool_result'; content: string; isError?: boolean } => b.type === 'tool_result',
        )
        if (textBlocks.length > 0) {
          currentTurn = {
            userTurnIndex: loadedTurns.length,
            userText: textBlocks.map(b => b.text).join('\n'),
            items: [],
          }
          loadedTurns.push(currentTurn)
        }
        if (toolResults.length > 0 && currentTurn) {
          for (const tr of toolResults) {
            currentTurn.items.push({
              id: `tr-${Math.random()}`,
              kind: 'tool',
              name: 'tool_result',
              content: tr.content,
              isError: Boolean(tr.isError),
            })
          }
        }
      } else if (msg.role === 'assistant' && currentTurn) {
        for (const block of msg.content) {
          if (block.type === 'thinking') {
            currentTurn.items.push({ id: `th-${Math.random()}`, kind: 'thinking', text: block.thinking })
          } else if (block.type === 'text') {
            currentTurn.items.push({ id: `tx-${Math.random()}`, kind: 'text', text: block.text })
          }
        }
      }
    }

    setTurns(loadedTurns)
    refreshSessions()
  }

  function startNewSession() {
    setActiveSessionId(null)
    localStorage.removeItem('openharness.activeSessionId')
    setTurns([])
    setTraces([])
    setEditingTurn(null)
    navigate('chat', null, null)
    refreshSessions()
  }

  async function handleSaveKey() {
    const vendor = provider === 'deepseek-native' ? 'deepseek' : provider === 'replay' ? null : provider
    if (!vendor || !apiKey.trim()) return
    const res = await fetch('/api/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: vendor, apiKey: apiKey.trim() }),
    })
    const data = (await res.json()) as { credentials?: CredentialStatus[] }
    setApiKey('')
    setCredentials(data.credentials ?? [])
  }

  async function handleDeleteKey(vendor: string) {
    const res = await fetch('/api/credentials', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: vendor }),
    })
    const data = (await res.json()) as { credentials?: CredentialStatus[] }
    setCredentials(data.credentials ?? [])
  }

  async function handleDeleteSession(sessionId: string) {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    const data = (await res.json()) as { sessions?: SessionSummary[]; error?: string }
    if (!res.ok) {
      window.alert(data.error ?? 'Unable to delete session')
      return
    }
    if (activeSessionId === sessionId) startNewSession()
    setSessions(data.sessions ?? [])
  }

  function handleCopy(id: string, text: string) {
    navigator.clipboard?.writeText(text)
    setCopiedId(id)
    setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1200)
  }

  async function sendTask(override?: { task: string; rewindToUserTurn?: number }) {
    const task = (override?.task ?? input).trim()
    if (!task || running) return

    const rewindToUserTurn = override?.rewindToUserTurn
    if (!override) setInput('')
    setEditingTurn(null)
    setRunning(true)

    const turnIdx = rewindToUserTurn ?? turns.length
    setTurns(prev => {
      const base = rewindToUserTurn !== undefined ? prev.slice(0, rewindToUserTurn) : prev
      return [...base, { userTurnIndex: turnIdx, userText: task, items: [] }]
    })

    const appendItem = (item: TurnItem) => {
      setTurns(prev =>
        prev.map(t => (t.userTurnIndex === turnIdx ? { ...t, items: [...t.items, item] } : t)),
      )
    }

    const appendDelta = (kind: 'text' | 'thinking', delta: string) => {
      setTurns(prev =>
        prev.map(t => {
          if (t.userTurnIndex !== turnIdx) return t
          const last = t.items[t.items.length - 1]
          if (last && last.kind === kind) {
            const updated = [...t.items]
            updated[updated.length - 1] = { ...last, text: last.text + delta }
            return { ...t, items: updated }
          }
          return {
            ...t,
            items: [...t.items, { id: `${kind}-${Date.now()}-${Math.random()}`, kind, text: delta }],
          }
        }),
      )
    }

    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: `run-${Date.now()}`,
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(rewindToUserTurn !== undefined ? { rewindToUserTurn } : {}),
          task,
          provider,
          model,
          thinking,
          apiKey,
          policy: {
            read: policyRead,
            write: policyWrite,
            edit: policyEdit,
            bash: policyBash,
            read_file: policyRead,
            write_file: policyWrite,
            edit_file: policyEdit,
          },
        }),
      })

      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(data.error ?? `Request failed (${res.status})`)
      }
      if (!res.body) throw new Error('Response stream is unavailable')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''

        for (const frame of frames) {
          const lines = frame.split('\n')
          let evType = 'message'
          let dataStr = ''
          for (const line of lines) {
            if (line.startsWith('event: ')) evType = line.slice(7).trim()
            if (line.startsWith('data: ')) dataStr += line.slice(6)
          }
          if (!dataStr) continue
          const data = JSON.parse(dataStr)

          if (evType === 'session') {
            setActiveSessionId(data.sessionId)
            localStorage.setItem('openharness.activeSessionId', data.sessionId)
            navigate(activePage, data.sessionId, activeModal)
            refreshSessions()
          } else if (evType === 'done') {
            if (data.reason === 'max_tokens') appendItem({ id: `truncated-${Date.now()}`, kind: 'error', message: '模型输出达到长度上限，回复可能不完整。' })
            refreshSessions()
            refreshTraces()
          } else if (evType === 'trace') {
            setTraces(prev => [...prev, data])
          } else if (evType === 'thinking') {
            appendItem({ id: `th-${Date.now()}-${Math.random()}`, kind: 'thinking', text: data.text })
          } else if (evType === 'thinking_delta') {
            appendDelta('thinking', data.text)
          } else if (evType === 'approval_request') {
            appendItem({
              id: `ap-${data.approvalId}`,
              kind: 'approval',
              approvalId: data.approvalId,
              name: data.call.name,
              input: data.call.input,
              status: 'pending',
            })
          } else if (evType === 'tool_end') {
            appendItem({
              id: `tl-${Date.now()}-${Math.random()}`,
              kind: 'tool',
              name: data.name,
              content: data.content,
              isError: Boolean(data.isError),
            })
          } else if (evType === 'assistant_text') {
            appendItem({ id: `tx-${Date.now()}-${Math.random()}`, kind: 'text', text: data.text })
          } else if (evType === 'assistant_delta') {
            appendDelta('text', data.text)
          } else if (evType === 'error') {
            appendItem({ id: `er-${Date.now()}`, kind: 'error', message: data.message })
          }
        }
      }
    } catch (err) {
      appendItem({
        id: `er-${Date.now()}`,
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setRunning(false)
    }
  }

  async function respondApproval(turnIdx: number, approvalId: string, approved: boolean) {
    setTurns(prev =>
      prev.map(t =>
        t.userTurnIndex === turnIdx
          ? {
              ...t,
              items: t.items.map(it =>
                it.kind === 'approval' && it.approvalId === approvalId
                  ? { ...it, status: approved ? 'approved' : 'rejected' }
                  : it,
              ),
            }
          : t,
      ),
    )
    await fetch('/api/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalId, approved }),
    })
  }

  const groupedTraces = new Map<string, TraceEvent[]>()
  for (const trace of traceRecords) {
    const key = traceGroup === 'sessions' ? trace.sessionId : trace.runId
    if (key) groupedTraces.set(key, [...(groupedTraces.get(key) ?? []), trace])
  }
  const rows = [...groupedTraces.entries()].map(([id, events]) => {
    const sorted = [...events].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    return { id, events: sorted, first: sorted[0], last: sorted[sorted.length - 1] }
  }).filter(row => {
    const matches = `${row.id} ${row.first?.sessionId ?? ''} ${row.first?.provider ?? ''} ${row.first?.model ?? ''}`.toLowerCase().includes(traceQuery.toLowerCase().trim())
    const age = Date.now() - (row.last?.timestamp ?? 0)
    return matches && (tracePeriod === 'all' || age <= Number(tracePeriod) * 86400000)
  }).sort((a, b) => (b.last?.timestamp ?? 0) - (a.last?.timestamp ?? 0))
  const pageCount = Math.max(1, Math.ceil(rows.length / 25))
  const currentPage = Math.min(tracePage, pageCount)
  const selectedEvents = selectedTrace ? groupedTraces.get(selectedTrace) : undefined

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {/* Sidebar */}
      <aside className="flex w-64 shrink-0 flex-col border-r bg-[#f9f9f9] p-3">
        <div className="flex items-center justify-between px-1 pb-3">
          <div className="flex items-center gap-2 font-semibold tracking-tight">
            <Sparkles className="h-4 w-4" />
            <span>OpenHarness</span>
          </div>
          <Badge variant="outline">v0.1</Badge>
        </div>

        <Button variant="outline" className="mb-3 w-full justify-start bg-background" onClick={startNewSession}>
          <Plus className="h-3.5 w-3.5" />
          New Session
        </Button>

        <nav aria-label="Main navigation" className="space-y-1 pb-2">
          <Button variant="ghost" className={cn('w-full justify-start font-normal', activePage === 'chat' && 'bg-secondary font-medium')} aria-current={activePage === 'chat' ? 'page' : undefined} onClick={() => navigate('chat', activeSessionId)}>
            <MessageSquare className="h-4 w-4" /> Chat
          </Button>
        </nav>

        {/* Session list (under Chat) */}
        {activePage === 'chat' && (
          <div className="flex min-h-0 flex-1 flex-col gap-1 pl-2 pb-3">
            <div className="flex-1 space-y-1 overflow-y-auto pr-1">
              {sessions.length === 0 && (
                <div className="rounded-lg border border-dashed px-2.5 py-4 text-center text-xs text-muted-foreground">
                  No sessions yet
                </div>
              )}
              {sessions.map(s => {
                const isActive = activeSessionId === s.sessionId
                return (
                  <div
                    key={s.sessionId}
                    onClick={() => loadSession(s.sessionId)}
                    className={cn(
                      'group flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs transition-all',
                      isActive
                        ? 'border-border bg-background font-medium text-foreground shadow-2xs'
                        : 'border-transparent text-muted-foreground hover:border-border/60 hover:bg-background/70 hover:text-foreground',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                      <span className="truncate text-foreground">{s.title || 'New Session'}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {s.messageCount} msgs · {new Date(s.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                    <button
                      onClick={e => {
                        e.stopPropagation()
                        handleDeleteSession(s.sessionId)
                      }}
                      className="shrink-0 opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive cursor-pointer"
                      title="Delete session"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <nav aria-label="Observability navigation" className={cn('space-y-1 border-t pt-3 pb-2', activePage !== 'chat' && 'flex-1')}>
          <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Observability</div>
          <Button variant="ghost" className={cn('w-full justify-start font-normal', activePage === 'trace' && 'bg-secondary font-medium')} aria-current={activePage === 'trace' ? 'page' : undefined} onClick={() => navigate('trace', activeSessionId)}>
            <Activity className="h-4 w-4" /> Traces
          </Button>
          <Button variant="ghost" className={cn('w-full justify-start font-normal', activePage === 'metrics' && 'bg-secondary font-medium')} aria-current={activePage === 'metrics' ? 'page' : undefined} onClick={() => navigate('metrics', activeSessionId)}>
            <BarChart3 className="h-4 w-4" /> Metrics
          </Button>
        </nav>

        {/* Bottom-left: User Center + Settings */}
        <div className="mt-2 space-y-1 border-t pt-2.5">
          <Button
            variant="ghost"
            className="w-full justify-start text-xs font-normal"
            onClick={() => navigate(activePage, activeSessionId, 'user')}
          >
            <User className="h-4 w-4 text-muted-foreground" />
            用户中心
          </Button>
          <Button
            variant="ghost"
            className="w-full justify-start text-xs font-normal"
            onClick={() => navigate(activePage, activeSessionId, 'settings')}
          >
            <Settings className="h-4 w-4 text-muted-foreground" />
            Settings
          </Button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-13 shrink-0 items-center justify-between border-b px-5">
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-muted-foreground">
              {running ? `Running (${provider})...` : 'Ready'}
            </span>
            <Badge variant="secondary" className="font-mono text-[11px]">
              {provider} · {model || DEFAULT_MODELS[provider]}
            </Badge>
          </div>
          <span className="text-xs text-muted-foreground">
            OpenHarness <span className="mx-1.5">/</span> {activePage === 'trace' ? 'Traces' : activePage.charAt(0).toUpperCase() + activePage.slice(1)}
          </span>
        </header>

        {activePage === 'chat' ? (
            <div className="flex min-h-0 flex-1">
            <div className="relative flex min-w-0 flex-1 flex-col">
            <div className="flex-1 overflow-y-auto px-5 py-7 pr-12">
              <div className="mx-auto flex max-w-3xl flex-col gap-6">
                {turns.length === 0 && (
                  <div className="mt-[14vh] text-center">
                    <h1 className="text-2xl font-semibold tracking-tight">What can I help verify?</h1>
                    <p className="mt-2 text-sm text-muted-foreground">
                      Switch to <b>DeepSeek Native</b> (preset <code>deepseek-flash</code>) or try{' '}
                      <b>Replay (No Key Demo)</b>.
                    </p>
                  </div>
                )}

                {turns.map(turn => (
                  <div
                    key={turn.userTurnIndex}
                    ref={el => {
                      if (el) turnRefs.current.set(turn.userTurnIndex, el)
                      else turnRefs.current.delete(turn.userTurnIndex)
                    }}
                    className="flex flex-col gap-4 scroll-mt-6"
                  >
                    {/* User Message */}
                    <div className="group flex flex-col items-end gap-1 self-end max-w-[82%]">
                      {editingTurn === turn.userTurnIndex ? (
                        <Card className="w-96 p-3 space-y-2">
                          <Textarea
                            value={editingText}
                            onChange={e => setEditingText(e.target.value)}
                            className="min-h-[72px]"
                          />
                          <div className="flex justify-end gap-2">
                            <Button variant="ghost" size="sm" onClick={() => setEditingTurn(null)}>
                              Cancel
                            </Button>
                            <Button
                              size="sm"
                              onClick={() => sendTask({ task: editingText, rewindToUserTurn: turn.userTurnIndex })}
                            >
                              Save & Submit
                            </Button>
                          </div>
                        </Card>
                      ) : (
                        <>
                          <div className="rounded-2xl bg-secondary px-4 py-2.5 text-sm whitespace-pre-wrap">
                            {turn.userText}
                          </div>
                          <div className="flex gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-[11px] text-muted-foreground"
                              onClick={() => handleCopy(`u-${turn.userTurnIndex}`, turn.userText)}
                            >
                              {copiedId === `u-${turn.userTurnIndex}` ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                              {copiedId === `u-${turn.userTurnIndex}` ? 'Copied' : 'Copy'}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-[11px] text-muted-foreground"
                              disabled={running}
                              onClick={() => {
                                setEditingTurn(turn.userTurnIndex)
                                setEditingText(turn.userText)
                              }}
                            >
                              <Pencil className="h-3 w-3" /> Edit
                            </Button>
                          </div>
                        </>
                      )}
                    </div>

                    {/* Assistant Response */}
                    {turn.items.length > 0 && (
                      <div className="group flex flex-col gap-2.5">
                        {turn.items.map(item => {
                          if (item.kind === 'thinking') {
                            return (
                              <details key={item.id} className="rounded-xl border bg-[#fcfcfc] px-3.5 py-2 text-xs text-muted-foreground">
                                <summary className="cursor-pointer font-medium">Thinking</summary>
                                <pre className="mt-2 whitespace-pre-wrap font-mono text-[11px]">{item.text}</pre>
                              </details>
                            )
                          }
                          if (item.kind === 'approval') {
                            return (
                              <Card key={item.id} className="bg-[#fafafa]">
                                <CardHeader>
                                  <span className="text-xs font-medium">
                                    HITL Approval: <code className="font-mono">{item.name}</code>
                                  </span>
                                  <Badge
                                    variant={
                                      item.status === 'approved'
                                        ? 'success'
                                        : item.status === 'rejected'
                                          ? 'destructive'
                                          : 'warning'
                                    }
                                  >
                                    {item.status === 'pending' ? 'ask' : item.status}
                                  </Badge>
                                </CardHeader>
                                <CardContent className="space-y-2.5">
                                  <pre className="rounded-md border bg-background p-2.5 font-mono text-[11px] overflow-x-auto">
                                    {JSON.stringify(item.input, null, 2)}
                                  </pre>
                                  {item.status === 'pending' && (
                                    <div className="flex gap-2">
                                      <Button size="sm" onClick={() => respondApproval(turn.userTurnIndex, item.approvalId, true)}>
                                        Approve
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="text-destructive border-red-200"
                                        onClick={() => respondApproval(turn.userTurnIndex, item.approvalId, false)}
                                      >
                                        Reject
                                      </Button>
                                    </div>
                                  )}
                                </CardContent>
                              </Card>
                            )
                          }
                          if (item.kind === 'tool') {
                            return (
                              <Card key={item.id} className="bg-[#fafafa]">
                                <CardHeader>
                                  <span className="text-xs font-medium">
                                    Tool: <code className="font-mono">{item.name}</code>
                                  </span>
                                  <Badge variant={item.isError ? 'destructive' : 'success'}>
                                    {item.isError ? 'error' : 'ok'}
                                  </Badge>
                                </CardHeader>
                                <CardContent>
                                  <pre className="rounded-md border bg-background p-2.5 font-mono text-[11px] whitespace-pre-wrap overflow-x-auto">
                                    {item.content}
                                  </pre>
                                </CardContent>
                              </Card>
                            )
                          }
                          if (item.kind === 'error') {
                            return (
                              <Card key={item.id} className="border-red-200 bg-red-50/40 p-3 text-xs text-destructive">
                                {item.message}
                              </Card>
                            )
                          }
                          return <MarkdownMessage key={item.id} content={item.text} />
                        })}

                        <div className="flex gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11px] text-muted-foreground"
                            onClick={() => {
                              const txt = turn.items
                                .filter((i): i is Extract<TurnItem, { kind: 'text' }> => i.kind === 'text')
                                .map(i => i.text)
                                .join('\n')
                              handleCopy(`a-${turn.userTurnIndex}`, txt)
                            }}
                          >
                            {copiedId === `a-${turn.userTurnIndex}` ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                            {copiedId === `a-${turn.userTurnIndex}` ? 'Copied' : 'Copy'}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11px] text-muted-foreground"
                            disabled={running}
                            onClick={() => sendTask({ task: turn.userText, rewindToUserTurn: turn.userTurnIndex })}
                          >
                            <RotateCcw className="h-3 w-3" /> Retry
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
                <div ref={bottomRef} />
              </div>
            </div>

            {/* Right Timeline Quick Navigator */}
            {turns.length > 0 && (
              <nav
                aria-label="Message timeline"
                className="pointer-events-auto absolute right-3 top-1/2 z-10 flex max-h-[70%] -translate-y-1/2 flex-col items-center gap-2 overflow-y-auto py-2 px-1"
              >
                <div className="relative flex flex-col items-center gap-2.5 before:absolute before:top-1.5 before:bottom-1.5 before:w-px before:bg-border">
                  {turns.map(turn => {
                    const isActive = activeTurnNav === turn.userTurnIndex
                    const hasError = turn.items.some(it => it.kind === 'error' || (it.kind === 'tool' && it.isError))
                    const hasPendingApproval = turn.items.some(it => it.kind === 'approval' && it.status === 'pending')
                    return (
                      <button
                        key={turn.userTurnIndex}
                        type="button"
                        onClick={() => {
                          setActiveTurnNav(turn.userTurnIndex)
                          turnRefs.current.get(turn.userTurnIndex)?.scrollIntoView({
                            behavior: 'smooth',
                            block: 'start',
                          })
                        }}
                        className="group relative z-10 flex h-4 w-4 items-center justify-center cursor-pointer"
                      >
                        <span
                          className={cn(
                            'h-2 w-2 rounded-full border border-background transition-all group-hover:scale-150',
                            hasPendingApproval
                              ? 'bg-amber-500'
                              : hasError
                                ? 'bg-destructive'
                                : isActive
                                  ? 'scale-125 bg-primary'
                                  : 'bg-muted-foreground/45 group-hover:bg-primary',
                          )}
                        />
                        <span className="pointer-events-none absolute right-6 hidden max-w-[200px] truncate rounded-md border bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow-sm group-hover:block">
                          #{turn.userTurnIndex + 1} {turn.userText}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </nav>
            )}

            {/* Composer */}
            <div className="px-5 pb-5 pt-2">
              <div className="mx-auto max-w-3xl rounded-3xl border bg-background p-4 shadow-sm">
                <Textarea
                  ref={inputRef}
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      sendTask()
                    }
                  }}
                  placeholder="给 OpenHarness 发送消息"
                  rows={1}
                  className="min-h-[64px] max-h-40 min-w-0 resize-none border-0 p-0 text-sm shadow-none focus-visible:ring-0"
                />
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {(provider === 'deepseek' || provider === 'deepseek-native') && (
                    <button type="button" aria-pressed={thinking} onClick={() => setThinking(!thinking)} className={cn('inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring', thinking ? 'border-blue-300 bg-blue-50 text-blue-600' : 'border-input text-muted-foreground hover:bg-secondary')}>
                      <Brain className="h-3.5 w-3.5" /> 深度思考
                    </button>
                  )}
                  <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                    <Button variant="ghost" size="icon" disabled aria-label="附件暂不可用" title="附件暂不可用"><Paperclip className="h-4 w-4" /></Button>
                    <select
                      aria-label="Provider"
                      value={provider}
                      onChange={e => setProvider(e.target.value as ProviderId)}
                      className="h-8 max-w-36 rounded-full border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <option value="replay">Replay</option>
                      <option value="deepseek-native">DeepSeek Native</option>
                      <option value="deepseek">DeepSeek Compatible</option>
                      <option value="openai">OpenAI</option>
                      <option value="anthropic">Anthropic</option>
                      <option value="volcengine">Volcengine (Ark)</option>
                      <option value="qwen">Qwen (DashScope)</option>
                    </select>
                    {provider === 'deepseek' || provider === 'deepseek-native' ? (
                      <select aria-label="Model" value={model || 'deepseek-flash'} onChange={e => setModel(e.target.value)} className="h-8 max-w-36 rounded-full border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                        {model && model !== 'deepseek-flash' && model !== 'deepseek-v4-pro' && <option value={model}>{model}</option>}
                        <option value="deepseek-flash">deepseek-flash</option>
                        <option value="deepseek-v4-pro">deepseek-v4-pro</option>
                      </select>
                    ) : (
                      <Input aria-label="Model" value={model} onChange={e => setModel(e.target.value)} placeholder={DEFAULT_MODELS[provider]} className="h-8 w-36 rounded-full text-xs" />
                    )}
                    <Button size="icon" aria-label="发送消息" disabled={running || !input.trim()} onClick={() => sendTask()}>
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          </div>
        ) : activePage === 'metrics' ? (
          <div className="min-h-0 flex-1 overflow-y-auto bg-[#fafafa] p-6">
            <div className="mx-auto max-w-4xl space-y-5">
              <div>
                <h2 className="text-lg font-semibold tracking-tight">Metrics</h2>
                <p className="mt-1 text-xs text-muted-foreground">Sessions are saved locally. Run metrics cover events captured in this browser for the current session.</p>
              </div>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {[
                  ['Sessions', sessions.length],
                  ['Runs', traces.filter(t => t.type === 'run/start').length],
                  ['LLM responses', traces.filter(t => t.type === 'llm/response').length],
                  ['Tool calls', traces.filter(t => t.type === 'tool/result').length],
                ].map(([label, value]) => <Card key={label} className="p-4"><div className="text-xs text-muted-foreground">{label}</div><div className="mt-2 text-2xl font-semibold">{value}</div></Card>)}
              </div>
              {traces.length === 0 && <Card className="p-8 text-center text-xs text-muted-foreground">Run a task to see metrics for the current session.</Card>}
            </div>
          </div>
        ) : (
          /* Traces */
          <div className="min-h-0 flex-1 overflow-y-auto bg-[#fafafa] p-6">
            <div className="mx-auto w-full max-w-7xl space-y-6">
              {!selectedEvents && <div className="flex items-start justify-between gap-4">
                <div><div className="text-xs text-muted-foreground">Database</div><div className="mt-1 text-sm font-medium">Local traces</div></div>
                <Button variant="outline" size="sm" onClick={refreshTraces}><RefreshCw className="h-3.5 w-3.5" /> Refresh</Button>
              </div>}
              {traceError && <div role="alert" className="text-xs text-destructive">Unable to load traces. Please try refreshing.</div>}
              <Card className="overflow-hidden">
                {!selectedEvents && <div className="flex flex-wrap items-center gap-3 border-b p-4">
                  <div className="flex rounded-lg bg-secondary p-1" role="group" aria-label="Group traces by">
                    {(['sessions', 'runs'] as const).map(group => <Button key={group} variant={traceGroup === group ? 'outline' : 'ghost'} size="sm" aria-pressed={traceGroup === group} onClick={() => { setTraceGroup(group); setSelectedTrace(null); setTracePage(1) }}>{group.toUpperCase()}</Button>)}
                  </div>
                  <div className="relative ml-auto min-w-48 flex-1 sm:max-w-md"><Search className="pointer-events-none absolute left-3 top-2 h-4 w-4 text-muted-foreground" /><Input aria-label="Filter traces" value={traceQuery} onChange={e => { setTraceQuery(e.target.value); setTracePage(1) }} placeholder="Enter filter query" className="pl-9" /></div>
                  <select aria-label="Time range" value={tracePeriod} onChange={e => { setTracePeriod(e.target.value); setTracePage(1) }} className="h-8 rounded-md border border-input bg-background px-3 text-xs"><option value="all">ALL TIME</option><option value="1">LAST 24 HOURS</option><option value="7">LAST 7 DAYS</option><option value="30">LAST 30 DAYS</option></select>
                  <Button variant="outline" size="icon" aria-label="Export filtered traces" disabled={rows.length === 0} onClick={() => {
                    const blob = new Blob([rows.flatMap(row => row.events).map(event => JSON.stringify(event)).join('\n')], { type: 'application/x-ndjson' })
                    const url = URL.createObjectURL(blob)
                    const link = document.createElement('a'); link.href = url; link.download = 'traces.jsonl'; link.click(); URL.revokeObjectURL(url)
                  }}><Download className="h-4 w-4" /></Button>
                </div>}
                {selectedEvents ? (
                  <TraceDetail key={selectedTrace} events={selectedEvents} onBack={() => setSelectedTrace(null)} />
                ) : (
                  <>
                    <div className="overflow-x-auto"><table className="w-full min-w-[700px] text-left text-xs">
                      <thead className="border-b text-[10px] uppercase tracking-wider text-muted-foreground"><tr><th className="px-4 py-4 font-medium">{traceGroup === 'sessions' ? 'Session ID' : 'Run ID'}</th><th className="px-4 py-4 font-medium">Provider / Model</th><th className="px-4 py-4 font-medium">{traceGroup === 'sessions' ? 'Runs' : 'Events'}</th><th className="px-4 py-4 font-medium">First trace</th><th className="px-4 py-4 font-medium">Last trace</th></tr></thead>
                      <tbody className="divide-y">{rows.slice((currentPage - 1) * 25, currentPage * 25).map(row => <tr key={row.id} className="hover:bg-secondary/30"><td className="max-w-48 px-4 py-4"><button onClick={() => setSelectedTrace(row.id)} className="block max-w-full truncate text-left font-mono hover:underline" title={row.id}>{row.id}</button></td><td className="px-4 py-4">{row.first?.provider || '—'}{row.first?.model ? ` · ${row.first.model}` : ''}</td><td className="px-4 py-4">{traceGroup === 'sessions' ? new Set(row.events.map(e => e.runId)).size : row.events.length}</td><td className="whitespace-nowrap px-4 py-4 text-muted-foreground">{row.first?.timestamp ? new Date(row.first.timestamp).toLocaleString() : '—'}</td><td className="whitespace-nowrap px-4 py-4 text-muted-foreground">{row.last?.timestamp ? new Date(row.last.timestamp).toLocaleString() : '—'}</td></tr>)}</tbody>
                    </table></div>
                    {rows.length === 0 && <div className="p-12 text-center text-xs text-muted-foreground">{traceRecords.length ? 'No traces match your filters.' : 'No traces recorded yet. Run a task in Chat to get started.'}</div>}
                    <div className="flex items-center justify-center gap-2 border-t p-4"><Button variant="ghost" size="icon" aria-label="Previous page" disabled={currentPage === 1} onClick={() => setTracePage(currentPage - 1)}><ChevronLeft className="h-4 w-4" /></Button><span className="rounded-md border px-3 py-1.5 text-xs">{currentPage} / {pageCount}</span><Button variant="ghost" size="icon" aria-label="Next page" disabled={currentPage === pageCount} onClick={() => setTracePage(currentPage + 1)}><ChevronRight className="h-4 w-4" /></Button></div>
                  </>
                )}
              </Card>
            </div>
          </div>
        )}
      </main>

      {/* Modals: User Center & Settings */}
      {activeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
          onClick={() => navigate(activePage, activeSessionId, null)}
        >
          <Card className="w-full max-w-md shadow-lg" onClick={e => e.stopPropagation()}>
            <CardHeader className="border-b">
              <div className="flex items-center gap-2 font-semibold text-sm">
                {activeModal === 'user' ? <User className="h-4 w-4" /> : <Settings className="h-4 w-4" />}
                <span>{activeModal === 'user' ? '用户中心' : 'Settings'}</span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => navigate(activePage, activeSessionId, null)}
              >
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>

            {activeModal === 'user' ? (
              <CardContent className="space-y-4 pt-4">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-full bg-secondary font-semibold text-sm">
                    OH
                  </div>
                  <div>
                    <div className="text-sm font-medium">Local Developer</div>
                    <div className="text-xs text-muted-foreground">OpenHarness Workspace</div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <Card className="p-3 bg-[#fafafa]">
                    <div className="text-muted-foreground">Sessions</div>
                    <div className="mt-1 text-base font-semibold">{sessions.length}</div>
                  </Card>
                  <Card className="p-3 bg-[#fafafa]">
                    <div className="text-muted-foreground">Configured Keys</div>
                    <div className="mt-1 text-base font-semibold">
                      {credentials.filter(c => c.configured).length} / {credentials.length}
                    </div>
                  </Card>
                </div>
                <div className="flex justify-end">
                  <Button variant="outline" size="sm" onClick={() => setActiveModal('settings')}>
                    Open Settings
                  </Button>
                </div>
              </CardContent>
            ) : (
              <CardContent className="space-y-4 pt-4">
                <div className="space-y-1.5">
                  <label className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                    <KeyRound className="h-3 w-3" /> API Key
                  </label>
                  <div className="flex gap-1.5">
                    <Input
                      type="password"
                      value={apiKey}
                      onChange={e => setApiKey(e.target.value)}
                      placeholder="Leave blank if saved"
                    />
                    <Button variant="outline" size="sm" onClick={handleSaveKey}>
                      Save
                    </Button>
                  </div>
                  <div className="space-y-1 pt-0.5 text-[11px]">
                    {credentials.map(c => (
                      <div key={c.provider} className="flex items-center justify-between text-muted-foreground">
                        <span className={cn(c.source === 'saved' && 'text-emerald-700', c.source === 'env' && 'text-foreground')}>
                          {c.provider}: {c.configured ? `${c.masked} (${c.source})` : 'not set'}
                        </span>
                        {c.source === 'saved' && (
                          <button
                            onClick={() => handleDeleteKey(c.provider)}
                            className="text-muted-foreground hover:text-destructive cursor-pointer"
                            title={`Remove ${c.provider} key`}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                    <ShieldAlert className="h-3 w-3" /> Tool Policy
                  </label>
                  <Card className="p-2.5 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <code className="font-mono text-[11px]">read</code>
                      <select
                        value={policyRead}
                        onChange={e => setPolicyRead(e.target.value as PolicyVerdict)}
                        className="h-7 rounded border border-input bg-background px-1.5 text-xs"
                      >
                        <option value="allow">allow</option>
                        <option value="ask">ask</option>
                        <option value="deny">deny</option>
                      </select>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <code className="font-mono text-[11px]">write</code>
                      <select
                        value={policyWrite}
                        onChange={e => setPolicyWrite(e.target.value as PolicyVerdict)}
                        className="h-7 rounded border border-input bg-background px-1.5 text-xs"
                      >
                        <option value="ask">ask</option>
                        <option value="allow">allow</option>
                        <option value="deny">deny</option>
                      </select>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <code className="font-mono text-[11px]">edit</code>
                      <select
                        value={policyEdit}
                        onChange={e => setPolicyEdit(e.target.value as PolicyVerdict)}
                        className="h-7 rounded border border-input bg-background px-1.5 text-xs"
                      >
                        <option value="ask">ask</option>
                        <option value="allow">allow</option>
                        <option value="deny">deny</option>
                      </select>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <code className="font-mono text-[11px]">bash</code>
                      <select
                        value={policyBash}
                        onChange={e => setPolicyBash(e.target.value as PolicyVerdict)}
                        className="h-7 rounded border border-input bg-background px-1.5 text-xs"
                      >
                        <option value="ask">ask</option>
                        <option value="allow">allow</option>
                        <option value="deny">deny</option>
                      </select>
                    </div>
                  </Card>
                </div>
              </CardContent>
            )}
          </Card>
        </div>
      )}
    </div>
  )
}
