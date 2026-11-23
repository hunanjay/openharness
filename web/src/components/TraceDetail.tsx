import { useEffect, useState } from 'react'
import { Activity, ArrowLeft, ChevronDown, CircleDot, Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface TraceEvent {
  type: string
  sessionId?: string
  runId?: string
  provider?: string
  model?: string
  timestamp?: number
  [key: string]: unknown
}

function MessageContent({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object') return <p className="text-xs text-muted-foreground">Not recorded</p>
  const data = value as { system?: unknown; messages?: unknown; content?: unknown }
  const blocks = (content: unknown) => Array.isArray(content) ? content.map((block, index) => {
    if (!block || typeof block !== 'object') return null
    if (block.type === 'text') return <div key={index} className="whitespace-pre-wrap break-words">{block.text}</div>
    if (block.type === 'thinking') return <details key={index} className="text-muted-foreground"><summary className="cursor-pointer">Thinking</summary><div className="mt-2 whitespace-pre-wrap break-words">{block.thinking}</div></details>
    if (block.type === 'tool_use') return <div key={index}><div className="font-medium">Tool call · {block.name}</div><pre className="mt-2 whitespace-pre-wrap break-words text-muted-foreground">{JSON.stringify(block.input, null, 2)}</pre></div>
    if (block.type === 'tool_result') return <div key={index}><div className="font-medium">Tool result{block.isError ? ' · Error' : ''}</div><div className="mt-2 whitespace-pre-wrap break-words text-muted-foreground">{block.content}</div></div>
    return <pre key={index} className="whitespace-pre-wrap break-words">{JSON.stringify(block, null, 2)}</pre>
  }) : null
  if (Array.isArray(data.messages)) return <div className="space-y-3">
    {typeof data.system === 'string' && <details className="rounded-md border p-3 text-xs"><summary className="cursor-pointer font-medium text-muted-foreground">System prompt</summary><div className="mt-2 whitespace-pre-wrap break-words">{data.system}</div></details>}
    {data.messages.map((message, index) => <div key={index} className="rounded-md bg-secondary/50 p-3 text-xs"><div className="mb-2 font-medium capitalize text-muted-foreground">{message.role}</div><div className="space-y-3">{blocks(message.content)}</div></div>)}
  </div>
  if (Array.isArray(data.content)) return <div className="space-y-3 rounded-md bg-secondary/50 p-3 text-xs">{blocks(data.content)}</div>
  return <pre className="whitespace-pre-wrap break-words rounded-md bg-secondary/50 p-3 text-xs">{JSON.stringify(value, null, 2)}</pre>
}

export function TraceDetail({ events, onBack }: { events: TraceEvent[]; onBack: () => void }) {
  const runs = new Map<string, TraceEvent[]>()
  for (const event of events) {
    const id = event.runId ?? 'unknown'
    runs.set(id, [...(runs.get(id) ?? []), event])
  }
  const [selection, setSelection] = useState<{ runId: string; event?: TraceEvent }>(() => ({ runId: runs.keys().next().value ?? 'unknown' }))
  const [tab, setTab] = useState<'info' | 'metadata'>('info')
  const [messages, setMessages] = useState<Array<{ role: string; content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown; toolUseId?: string; content?: string }> }>>([])
  const sessionId = events[0]?.sessionId
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    fetch(`/api/sessions/${encodeURIComponent(sessionId)}`).then(res => res.ok ? res.json() : null).then(data => {
      if (!cancelled) setMessages(data?.session?.messages ?? [])
    }).catch(() => {})
    return () => { cancelled = true }
  }, [sessionId])
  const runEvents = runs.get(selection.runId) ?? []
  const start = runEvents.find(event => event.type === 'run/start')
  const end = [...runEvents].reverse().find(event => event.type === 'run/end')
  const focused = selection.event ?? start ?? runEvents[0]
  const duration = start?.timestamp !== undefined && end?.timestamp !== undefined ? `${((end.timestamp - start.timestamp) / 1000).toFixed(2)}s` : '—'
  const status = end?.reason === 'completed' ? 'Completed' : end ? String(end.reason) : 'Incomplete'
  const responses = runEvents.filter(event => event.type === 'llm/response')
  const response = selection.event?.type === 'llm/response' ? selection.event : !selection.event ? responses[responses.length - 1] : undefined
  const matchingInputs = messages.map((message, index) => ({ message, index })).filter(({ message }) =>
    message.role === 'user' && message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() === start?.task,
  )
  const matchesRuns = [...runs.values()].filter(run => run.some(event => event.type === 'run/start' && event.task === start?.task) && run.some(event => event.type === 'run/end'))
  let recoveredInput: unknown
  let recoveredOutput: unknown
  if (response && matchingInputs.length === 1 && matchesRuns.length === 1 && end) {
    const userIndex = matchingInputs[0]!.index
    const nextUser = messages.findIndex((message, index) => index > userIndex && message.role === 'user' && message.content.some(block => block.type === 'text'))
    const runMessages = messages.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser)
    const assistants = runMessages.filter(message => message.role === 'assistant')
    const assistant = assistants[Number(response.turn) - 1]
    if (assistant) {
      const offset = runMessages.indexOf(assistant)
      recoveredInput = { messages: messages.slice(0, userIndex + 1 + offset) }
      recoveredOutput = { content: assistant.content }
    }
  }
  let toolInput = selection.event?.type === 'tool/result' ? selection.event.input : undefined
  let toolOutput = selection.event?.type === 'tool/result' ? selection.event.output : undefined
  let recoveredTool = false
  if (selection.event?.type === 'tool/result' && toolInput === undefined && matchingInputs.length === 1 && matchesRuns.length === 1 && end) {
    const userIndex = matchingInputs[0]!.index
    const nextUser = messages.findIndex((message, index) => index > userIndex && message.role === 'user' && message.content.some(block => block.type === 'text'))
    const runMessages = messages.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser)
    const assistant = runMessages.filter(message => message.role === 'assistant')[Number(selection.event.turn) - 1]
    const matchingEvents = runEvents.filter(event => event.type === 'tool/result' && event.turn === selection.event?.turn && event.tool === selection.event?.tool)
    const matchingCalls = assistant?.content.filter(block => block.type === 'tool_use' && block.name === selection.event?.tool) ?? []
    const call = matchingEvents.length === matchingCalls.length ? matchingCalls[matchingEvents.indexOf(selection.event)] : undefined
    const result = call?.id ? runMessages.flatMap(message => message.content).find(block => block.type === 'tool_result' && block.toolUseId === call.id) : undefined
    if (call && result) {
      toolInput = call.input
      toolOutput = result.content
      recoveredTool = true
    }
  }
  const modelInput = response?.input ?? recoveredInput
  const modelOutput = response?.output ?? recoveredOutput
  const showContent = (value: unknown) => value === undefined ? 'Not recorded' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const exportRun = () => {
    const url = URL.createObjectURL(new Blob([runEvents.map(event => JSON.stringify(event)).join('\n')], { type: 'application/x-ndjson' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${selection.runId}.jsonl`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4" /> Traces</Button>
        <div className="flex items-center gap-2 text-xs"><span className="rounded-md border px-3 py-1.5 text-muted-foreground">{duration}</span><span className="rounded-md border px-3 py-1.5">{status}</span></div>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-y py-2 text-[11px] text-muted-foreground">
        <span><span className="font-medium">Created</span> {start?.timestamp ? new Date(start.timestamp).toLocaleString() : '—'}</span>
        <span className="break-all"><span className="font-medium">Run</span> <span className="font-mono">{selection.runId}</span></span>
        <span className="break-all"><span className="font-medium">Session</span> <span className="font-mono">{focused?.sessionId ?? '—'}</span></span>
      </div>
      <div className="grid min-h-[380px] overflow-hidden rounded-lg border md:grid-cols-[minmax(220px,1fr)_minmax(0,1.5fr)]">
        <div className="border-b md:border-b-0 md:border-r">
          <div className="flex items-center justify-between border-b px-4 py-3"><span className="text-xs font-medium">{runs.size} {runs.size === 1 ? 'run' : 'runs'}</span><Button variant="ghost" size="icon" onClick={exportRun} aria-label="Export selected run"><Download className="h-4 w-4" /></Button></div>
          <div className="space-y-2 p-2">
            {[...runs.entries()].map(([runId, run]) => <div key={runId}>
              <button className={cn('flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-secondary', selection.runId === runId && !selection.event && 'bg-secondary font-medium')} onClick={() => setSelection({ runId })}><ChevronDown className="h-3.5 w-3.5 shrink-0" /><Activity className="h-3.5 w-3.5 shrink-0" /><span className="min-w-0 flex-1 truncate">{run[0]?.provider || 'Run'} · {runId}</span></button>
              <div className="ml-4 border-l pl-2">{run.filter(event => event.type !== 'run/start' && event.type !== 'run/end').map((event, index) => <button key={index} onClick={() => setSelection({ runId, event })} className={cn('flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-secondary', selection.event === event && 'bg-secondary font-medium')}><CircleDot className="h-3 w-3 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{event.type}{typeof event.tool === 'string' ? ` · ${event.tool}` : ''}</span><span className="shrink-0 text-[10px] text-muted-foreground">{event.timestamp ? new Date(event.timestamp).toLocaleTimeString() : ''}</span></button>)}</div>
            </div>)}
          </div>
        </div>
        <div className="min-w-0">
          <div className="flex items-center justify-between gap-3 border-b px-4 py-4"><div className="min-w-0 truncate text-sm font-medium">{selection.event ? selection.event.type : `${focused?.provider || 'Run'} · ${selection.runId}`}</div><span className="shrink-0 text-xs text-muted-foreground">{selection.event ? (typeof selection.event.durationMs === 'number' ? `${selection.event.durationMs.toFixed(0)} ms` : 'Event') : status}</span></div>
          <div className="flex gap-5 border-b px-4" role="tablist" aria-label="Trace detail">
            {(['info', 'metadata'] as const).map(value => <button key={value} role="tab" aria-selected={tab === value} onClick={() => setTab(value)} className={cn('border-b-2 py-3 text-[11px] font-medium uppercase tracking-wider', tab === value ? 'border-foreground' : 'border-transparent text-muted-foreground')}>{value}</button>)}
          </div>
          <div className="space-y-5 p-4" role="tabpanel">
            {tab === 'metadata' ? <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-secondary/50 p-3 text-xs">{JSON.stringify(focused, null, 2)}</pre> : response ? <>
              {!response.input && recoveredInput !== undefined && <p className="text-xs text-muted-foreground">Recovered from the saved session; the original system prompt was not recorded.</p>}
              <section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Model input</h3><div className="mt-2 max-h-96 overflow-auto"><MessageContent value={modelInput} /></div></section>
              <section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Model output</h3><div className="mt-2 max-h-96 overflow-auto"><MessageContent value={modelOutput} /></div></section>
            </> : selection.event?.type === 'tool/result' ? <>
              {recoveredTool && <p className="text-xs text-muted-foreground">Recovered from the saved session.</p>}
              <section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Tool input</h3><pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-secondary/50 p-3 text-xs">{showContent(toolInput)}</pre></section>
              <section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Tool output</h3><pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-secondary/50 p-3 text-xs">{showContent(toolOutput)}</pre></section>
            </> : selection.event ? <><div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Event data</div><pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-secondary/50 p-3 text-xs">{JSON.stringify(selection.event, null, 2)}</pre></> : <><section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Input</h3><div className="mt-2 whitespace-pre-wrap break-words rounded-md bg-secondary/50 p-3 text-xs">{typeof start?.task === 'string' ? start.task : 'Not recorded'}</div></section><section><h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Output</h3><div className="mt-2 rounded-md bg-secondary/50 p-3 text-xs text-muted-foreground">Not recorded</div></section></>}

          </div>
        </div>
      </div>
    </div>
  )
}
