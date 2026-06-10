import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

type SessionMeta = {
  id: string
  title?: string
  messageCount: number
  updatedAt: number
  busy: boolean
  pendingPermission: boolean
}

type TranscriptEntry =
  | { kind: 'user' | 'assistant' | 'progress'; body: string }
  | { kind: 'tool'; body: string; toolName: string; status: 'running' | 'success' | 'error' }

type PermissionChoice = {
  key: string
  label: string
  decision: string
}

type PermissionRequest = {
  kind: 'path' | 'command' | 'edit'
  summary: string
  details: string[]
  scope: string
  choices: PermissionChoice[]
}

type PendingPermission = {
  requestId: string
  request: PermissionRequest
}

type StatusPayload = {
  cwd: string
  model: string | null
  runtimeSource: string | null
  permissions: string[]
  tools: Array<{ name: string; description: string; inputSchema?: unknown }>
  session: {
    id: string
    busy: boolean
    messageCount: number
    systemPromptDigest: string
    systemPromptUpdatedAt: number
  } | null
  pendingPermission: PendingPermission | null
  context: {
    totalTokens: number
    providerUsageTokens: number
    estimatedTokens: number
    contextWindow: number
    effectiveInput: number
    utilization: number
    warningLevel: 'normal' | 'warning' | 'critical' | 'blocked'
    accounting: {
      source: 'provider_usage' | 'provider_usage_plus_estimate' | 'estimate_only'
      isExact: boolean
      stale?: boolean
      reason?: string
    }
  } | null
  skills: Array<{ name: string; path?: string }>
  mcp: {
    total: number
    connected: number
    connecting: number
    error: number
    servers: Array<{ name: string; status: string; toolCount: number }>
  }
  memory: {
    count: number
    report: string
  }
}

type WebEvent =
  | { type: 'connected'; sessionId: string }
  | { type: 'user'; body: string }
  | { type: 'assistant'; body: string }
  | { type: 'progress'; body: string }
  | { type: 'tool_start'; toolName: string; input: unknown }
  | { type: 'tool_result'; toolName: string; output: string; isError: boolean }
  | { type: 'permission_request'; requestId: string; request: PermissionRequest }
  | { type: 'context'; body: string }
  | { type: 'status'; body: string }
  | { type: 'error'; body: string }
  | { type: 'done' }

function updateLastRunningTool(
  entries: TranscriptEntry[],
  toolName: string,
  output: string,
  isError: boolean,
): TranscriptEntry[] {
  const next = [...entries]
  let index = -1
  for (let i = next.length - 1; i >= 0; i--) {
    const entry = next[i]!
    if (entry.kind === 'tool' && entry.toolName === toolName && entry.status === 'running') {
      index = i
      break
    }
  }
  if (index < 0) {
    return [
      ...entries,
      {
        kind: 'tool',
        toolName,
        status: isError ? 'error' : 'success',
        body: output,
      },
    ]
  }
  next[index] = {
    kind: 'tool',
    toolName,
    status: isError ? 'error' : 'success',
    body: output,
  }
  return next
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const data = await response.json() as T
  if (!response.ok) {
    const error = data as { error?: string }
    throw new Error(error.error ?? `Request failed: ${response.status}`)
  }
  return data
}

function formatTime(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(timestamp))
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(Math.round(value))
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

function formatSchema(schema: unknown): string {
  if (schema === undefined) return 'No input schema.'
  try {
    return JSON.stringify(schema, null, 2)
  } catch {
    return String(schema)
  }
}

function App() {
  const [status, setStatus] = useState<StatusPayload | null>(null)
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null)
  const [feedback, setFeedback] = useState('')
  const [memoryDraft, setMemoryDraft] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const transcriptRef = useRef<HTMLDivElement | null>(null)

  const activeSession = useMemo(
    () => sessions.find(session => session.id === sessionId),
    [sessions, sessionId],
  )
  const activeBusy = busy || Boolean(activeSession?.busy) || Boolean(status?.session?.busy)

  const statusUrl = (id = sessionId) => (
    id ? `/api/status?sessionId=${encodeURIComponent(id)}` : '/api/status'
  )

  const refreshStatus = async (id = sessionId) => {
    const nextStatus = await api<StatusPayload>(statusUrl(id))
    setStatus(nextStatus)
    if (id && id === nextStatus.session?.id) {
      setPendingPermission(nextStatus.pendingPermission)
    }
    if (id && !nextStatus.pendingPermission && !nextStatus.session?.busy) {
      setPendingPermission(null)
    }
    return nextStatus
  }

  const refreshCapabilities = async () => {
    setRefreshing(true)
    setError(null)
    try {
      const url = sessionId
        ? `/api/refresh?sessionId=${encodeURIComponent(sessionId)}`
        : '/api/refresh'
      setStatus(await api<StatusPayload>(url, { method: 'POST', body: '{}' }))
      await refreshSessions()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshing(false)
    }
  }

  const saveProjectMemory = async () => {
    const content = memoryDraft.trim()
    if (!content) return
    setRefreshing(true)
    setError(null)
    try {
      const data = await api<{ status: StatusPayload }>('/api/memory/project', {
        method: 'POST',
        body: JSON.stringify({ content }),
      })
      if (sessionId) {
        await refreshStatus(sessionId)
      } else {
        setStatus(data.status)
      }
      setMemoryDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshing(false)
    }
  }

  const refreshSessions = async () => {
    const data = await api<{ sessions: SessionMeta[] }>('/api/sessions')
    setSessions(data.sessions)
    return data.sessions
  }

  const createSession = async () => {
    const data = await api<{ sessionId: string }>('/api/sessions', { method: 'POST', body: '{}' })
    setSessionId(data.sessionId)
    setTranscript([])
    await refreshSessions()
    await refreshStatus(data.sessionId)
  }

  const loadTranscript = async (id: string) => {
    const data = await api<{ transcript: TranscriptEntry[] }>(`/api/sessions/${id}/transcript`)
    setTranscript(data.transcript)
  }

  useEffect(() => {
    void Promise.all([refreshStatus(), refreshSessions()]).then(async ([, loadedSessions]) => {
      const first = loadedSessions[0]
      if (first) {
        setSessionId(first.id)
        await loadTranscript(first.id)
        await refreshStatus(first.id)
      } else {
        await createSession()
      }
    }).catch(err => setError(err instanceof Error ? err.message : String(err)))
  }, [])

  useEffect(() => {
    if (!sessionId) return
    const source = new EventSource(`/api/sessions/${sessionId}/events`)
    source.onmessage = event => {
      const payload = JSON.parse(event.data) as WebEvent
      if (payload.type === 'user') {
        setTranscript(entries => [...entries, { kind: 'user', body: payload.body }])
      }
      if (payload.type === 'assistant') {
        setTranscript(entries => [...entries, { kind: 'assistant', body: payload.body }])
      }
      if (payload.type === 'progress') {
        setTranscript(entries => [...entries, { kind: 'progress', body: payload.body }])
      }
      if (payload.type === 'tool_start') {
        setTranscript(entries => [
          ...entries,
          {
            kind: 'tool',
            toolName: payload.toolName,
            status: 'running',
            body: JSON.stringify(payload.input, null, 2),
          },
        ])
      }
      if (payload.type === 'tool_result') {
        setTranscript(entries => updateLastRunningTool(
          entries,
          payload.toolName,
          payload.output,
          payload.isError,
        ))
      }
      if (payload.type === 'permission_request') {
        setPendingPermission({ requestId: payload.requestId, request: payload.request })
      }
      if (payload.type === 'context' || payload.type === 'status') {
        setTranscript(entries => [...entries, { kind: 'progress', body: payload.body }])
      }
      if (payload.type === 'error') {
        setError(payload.body)
      }
      if (payload.type === 'done') {
        setBusy(false)
        setPendingPermission(null)
        void Promise.all([refreshSessions(), refreshStatus(sessionId)])
      }
    }
    source.onerror = () => {
      setError('SSE 连接中断，正在等待浏览器重连。')
    }
    return () => source.close()
  }, [sessionId])

  useEffect(() => {
    transcriptRef.current?.scrollTo({
      top: transcriptRef.current.scrollHeight,
      behavior: 'smooth',
    })
  }, [transcript])

  const sendMessage = async () => {
    if (!sessionId || !input.trim() || activeBusy) return
    const nextInput = input.trim()
    setInput('')
    setBusy(true)
    setError(null)
    try {
      await api(`/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ input: nextInput }),
      })
      await refreshSessions()
    } catch (err) {
      setBusy(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const selectSession = async (id: string) => {
    setSessionId(id)
    setError(null)
    const next = sessions.find(session => session.id === id)
    setBusy(Boolean(next?.busy))
    await loadTranscript(id)
    await refreshStatus(id)
  }

  const forkActiveSession = async () => {
    if (!sessionId) return
    const data = await api<{ sessionId: string }>(`/api/sessions/${sessionId}/fork`, {
      method: 'POST',
      body: '{}',
    })
    setSessionId(data.sessionId)
    await loadTranscript(data.sessionId)
    await refreshSessions()
  }

  const renameActiveSession = async () => {
    if (!sessionId) return
    const title = window.prompt('新的会话标题', activeSession?.title ?? '')
    if (!title?.trim()) return
    await api(`/api/sessions/${sessionId}/rename`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    await refreshSessions()
  }

  const deleteActiveSession = async () => {
    if (!sessionId) return
    const label = activeSession?.title ?? sessionId
    if (!window.confirm(`删除会话「${label}」？此操作无法撤销。`)) return
    await api(`/api/sessions/${sessionId}`, { method: 'DELETE' })
    const loadedSessions = await refreshSessions()
    const next = loadedSessions.find(session => session.id !== sessionId)
    if (next) {
      setSessionId(next.id)
      await loadTranscript(next.id)
      await refreshStatus(next.id)
      return
    }
    await createSession()
  }

  const respondPermission = async (decision: string) => {
    if (!pendingPermission) return
    await api(`/api/permissions/${pendingPermission.requestId}`, {
      method: 'POST',
      body: JSON.stringify({ decision, feedback }),
    })
    setPendingPermission(null)
    setFeedback('')
  }

  const runShortcut = async (command: string) => {
    setInput(command)
    if (!sessionId || activeBusy) return
    setInput('')
    setBusy(true)
    setError(null)
    try {
      await api(`/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ input: command }),
      })
      await refreshSessions()
    } catch (err) {
      setBusy(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">M</div>
          <div>
            <h1>MiniCode</h1>
            <p>Claude Code WebUI</p>
          </div>
        </div>
        <button className="primary" onClick={createSession}>新会话</button>
        <div className="session-list">
          {sessions.map(session => (
            <button
              key={session.id}
              className={`session-item ${session.id === sessionId ? 'active' : ''} ${session.busy ? 'busy' : ''} ${session.pendingPermission ? 'pending' : ''}`}
              onClick={() => void selectSession(session.id)}
            >
              <span>{session.title ?? session.id}</span>
              <small>
                {formatTime(session.updatedAt)} · {session.messageCount}
                {session.busy ? ' · 运行中' : ''}
                {session.pendingPermission ? ' · 待审批' : ''}
              </small>
            </button>
          ))}
        </div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div>
            <strong>{activeSession?.title ?? sessionId ?? '会话'}</strong>
            <span>{status?.cwd ?? '加载中'}</span>
          </div>
          <div className="actions">
            <button onClick={() => void runShortcut('/tools')}>工具</button>
            <button onClick={() => void runShortcut('/memory')}>记忆</button>
            <button onClick={() => void runShortcut('/collapse')}>压缩</button>
            <button disabled={refreshing} onClick={() => void refreshCapabilities()}>
              {refreshing ? '刷新中' : '刷新'}
            </button>
            <button onClick={renameActiveSession}>重命名</button>
            <button onClick={forkActiveSession}>Fork</button>
            <button disabled={!sessionId || activeBusy} onClick={() => void deleteActiveSession()}>删除</button>
          </div>
        </header>

        {error && <div className="error-bar">{error}</div>}

        <div ref={transcriptRef} className="transcript">
          {transcript.length === 0 && (
            <div className="empty-state">
              <h2>开始一个本地工程回合</h2>
              <p>输入需求后，MiniCode 会按同一套 Agent loop 调用工具、记录会话并显示状态。</p>
            </div>
          )}
          {transcript.map((entry, index) => (
            <TranscriptBlock key={`${entry.kind}-${index}`} entry={entry} />
          ))}
        </div>

        <footer className="composer">
          <textarea
            value={input}
            placeholder="输入任务，或使用 /tools /memory /collapse"
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void sendMessage()
              }
            }}
          />
          <button className="send" disabled={activeBusy || !input.trim()} onClick={() => void sendMessage()}>
            {activeBusy ? '运行中' : '发送'}
          </button>
        </footer>
      </section>

      <aside className="inspector">
        <Panel title="运行状态">
          <dl>
            <dt>模型</dt>
            <dd>{status?.model ?? '未配置'}</dd>
            <dt>来源</dt>
            <dd>{status?.runtimeSource ?? '-'}</dd>
            <dt>工具</dt>
            <dd>{status?.tools.length ?? 0}</dd>
            <dt>会话</dt>
            <dd>{activeBusy ? '运行中' : '空闲'}</dd>
            <dt>Prompt</dt>
            <dd>{status?.session?.systemPromptDigest ?? '-'}</dd>
            <dt>MCP</dt>
            <dd>{status ? `${status.mcp.connected}/${status.mcp.total} connected` : '-'}</dd>
            <dt>Skills</dt>
            <dd>{status?.skills.length ?? 0}</dd>
            <dt>Memory</dt>
            <dd>{status?.memory.count ?? 0}</dd>
          </dl>
          <button disabled={refreshing} onClick={() => void refreshCapabilities()}>
            {refreshing ? '刷新中' : '刷新能力'}
          </button>
        </Panel>

        <Panel title="上下文">
          {status?.context ? (
            <div className={`context-meter ${status.context.warningLevel}`}>
              <div className="meter-line">
                <span>利用率</span>
                <strong>{formatPercent(status.context.utilization)}</strong>
              </div>
              <div className="meter-track">
                <div style={{ width: formatPercent(status.context.utilization) }} />
              </div>
              <dl>
                <dt>tokens</dt>
                <dd>{formatNumber(status.context.totalTokens)}</dd>
                <dt>window</dt>
                <dd>{formatNumber(status.context.contextWindow)}</dd>
                <dt>input</dt>
                <dd>{formatNumber(status.context.effectiveInput)}</dd>
                <dt>来源</dt>
                <dd>{status.context.accounting.source}</dd>
              </dl>
            </div>
          ) : (
            <span className="muted">选择会话后显示上下文预算。</span>
          )}
        </Panel>

        <Panel title="工具">
          <div className="tool-list">
            {status?.tools.map(tool => (
              <details key={tool.name} className="tool-row">
                <summary>
                  <strong>{tool.name}</strong>
                  <span>{tool.description}</span>
                </summary>
                <pre>{formatSchema(tool.inputSchema)}</pre>
              </details>
            )) ?? <span>加载中</span>}
          </div>
        </Panel>

        <Panel title="MCP">
          <div className="tool-list">
            {status?.mcp.servers.length
              ? status.mcp.servers.map(server => (
                <div key={server.name} className="tool-row">
                  <strong>{server.name}</strong>
                  <span>{server.status} · {server.toolCount} tools</span>
                </div>
              ))
              : <span>暂无 MCP server</span>}
          </div>
        </Panel>

        <Panel title="权限边界">
          <pre>{status?.permissions.join('\n') ?? '加载中'}</pre>
        </Panel>

        <Panel title="记忆">
          <div className="memory-editor">
            <textarea
              value={memoryDraft}
              placeholder="例如：本项目验证命令是 npm test"
              onChange={event => setMemoryDraft(event.target.value)}
            />
            <button disabled={refreshing || !memoryDraft.trim()} onClick={() => void saveProjectMemory()}>
              保存到项目
            </button>
          </div>
          <pre>{status?.memory.report ?? '暂无记忆文件'}</pre>
        </Panel>
      </aside>

      {pendingPermission && (
        <div className="approval-backdrop">
          <section className="approval">
            <h2>需要审批</h2>
            <p>{pendingPermission.request.summary}</p>
            <pre>{pendingPermission.request.details.join('\n')}</pre>
            <textarea
              value={feedback}
              placeholder="拒绝并反馈给模型时可填写说明"
              onChange={event => setFeedback(event.target.value)}
            />
            <div className="approval-actions">
              {pendingPermission.request.choices.map(choice => (
                <button key={choice.key} onClick={() => void respondPermission(choice.decision)}>
                  {choice.label}
                </button>
              ))}
            </div>
          </section>
        </div>
      )}
    </main>
  )
}

function TranscriptBlock({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === 'tool') {
    return (
      <article className={`block tool ${entry.status}`}>
        <header>
          <span>tool</span>
          <strong>{entry.toolName}</strong>
          <em>{entry.status}</em>
        </header>
        <pre>{entry.body}</pre>
      </article>
    )
  }

  return (
    <article className={`block ${entry.kind}`}>
      <header>{entry.kind}</header>
      <pre>{entry.body}</pre>
    </article>
  )
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="panel">
      <h2>{title}</h2>
      {children}
    </section>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
