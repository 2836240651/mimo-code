import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAgentTurn } from '../agent-loop.js'
import {
  applyContextCollapseIfNeeded,
  createContextCollapseState,
  type ContextCollapseState,
} from '../compact/context-collapse.js'
import {
  appendProjectMemory,
  renderMemoryReport,
  discoverInstructionFiles,
} from '../memory.js'
import {
  appendContextCollapseSpan,
  appendSnipBoundary,
  clearSession,
  forkSession,
  listSessions,
  loadContextCollapseState,
  loadSession,
  loadTranscript,
  renameSession,
  saveSession,
  type SessionMeta,
} from '../session.js'
import {
  createContentReplacementState,
  type ContentReplacementState,
} from '../utils/tool-result-storage.js'
import { summarizeMcpServers } from '../mcp-status.js'
import { computeContextStats } from '../utils/token-estimator.js'
import type {
  PermissionPromptResult,
  PermissionRequest,
} from '../permissions.js'
import { createAgentRuntime } from '../runtime/agent-runtime.js'
import type { ChatMessage, CompressionResult } from '../types.js'
import type { SnipCompactResult } from '../compact/snipCompact.js'
import type { ContextCollapseResult } from '../compact/context-collapse.js'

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

type SessionState = {
  id: string
  messages: ChatMessage[]
  alreadySavedCount: number
  contentReplacementState: ContentReplacementState
  contextCollapseState: ContextCollapseState
  busy: boolean
  updatedAt: number
  systemPromptUpdatedAt: number
}

type WebSessionMeta = SessionMeta & {
  busy: boolean
  pendingPermission: boolean
}

type PendingPermissionPayload = {
  requestId: string
  request: PermissionRequest
}

type PendingPermission = {
  sessionId: string
  request: PermissionRequest
  resolve: (result: PermissionPromptResult) => void
}

type Client = {
  sessionId: string
  response: http.ServerResponse
}

export type WebServerHandle = {
  port: number
  url: string
  close: () => Promise<void>
}

type WebServerOptions = {
  cwd?: string
  host?: string
  port?: number
  staticDir?: string
}

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

function sendJson(response: http.ServerResponse, statusCode: number, data: unknown): void {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(data))
}

function sendText(response: http.ServerResponse, statusCode: number, text: string): void {
  response.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
  })
  response.end(text)
}

async function readJsonBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body.')
  }
  return parsed as Record<string, unknown>
}

function safeStaticPath(staticDir: string, pathname: string): string | null {
  const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1))
  const resolved = path.resolve(staticDir, relative)
  const root = path.resolve(staticDir)
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    return null
  }
  return resolved
}

async function serveStatic(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  staticDir: string,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  let filePath = safeStaticPath(staticDir, url.pathname)
  if (!filePath) {
    sendText(response, 403, 'Forbidden')
    return
  }

  try {
    const info = await stat(filePath)
    if (info.isDirectory()) {
      filePath = path.join(filePath, 'index.html')
    }
  } catch {
    filePath = path.join(staticDir, 'index.html')
  }

  try {
    const ext = path.extname(filePath)
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    })
    createReadStream(filePath).pipe(response)
  } catch {
    sendText(response, 404, 'Not found')
  }
}

export async function startWebServer(options: WebServerOptions = {}): Promise<WebServerHandle> {
  const cwd = options.cwd ?? process.cwd()
  const host = options.host ?? '127.0.0.1'
  const clients = new Set<Client>()
  const sessions = new Map<string, SessionState>()
  const pendingPermissions = new Map<string, PendingPermission>()
  let activePermissionSessionId: string | null = null

  const emit = (sessionId: string, event: WebEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const client of clients) {
      if (client.sessionId === sessionId) {
        client.response.write(payload)
      }
    }
  }

  const agentRuntime = await createAgentRuntime({
    cwd,
    permissionPrompt: request =>
      new Promise(resolve => {
        const sessionId = activePermissionSessionId
        if (!sessionId) {
          resolve({ decision: 'deny_once' })
          return
        }
        const requestId = crypto.randomUUID()
        pendingPermissions.set(requestId, { sessionId, request, resolve })
        emit(sessionId, { type: 'permission_request', requestId, request })
      }),
  })

  const createSessionState = async (sessionId?: string): Promise<SessionState> => {
    const id = sessionId ?? crypto.randomUUID().slice(0, 8)
    const loadedMessages = sessionId ? await loadSession(cwd, sessionId) : null
    const loadedCollapseState = sessionId ? await loadContextCollapseState(cwd, sessionId) : null
    const systemPromptUpdatedAt = Date.now()
    const state: SessionState = {
      id,
      messages: [
        agentRuntime.messages[0]!,
        ...(loadedMessages ?? []),
      ],
      alreadySavedCount: loadedMessages?.length ?? 0,
      contentReplacementState: createContentReplacementState(),
      contextCollapseState: loadedCollapseState ?? createContextCollapseState(),
      busy: false,
      updatedAt: sessionId && loadedMessages ? 0 : Date.now(),
      systemPromptUpdatedAt,
    }
    sessions.set(id, state)
    return state
  }

  const getSessionState = async (sessionId: string): Promise<SessionState> => {
    return sessions.get(sessionId) ?? createSessionState(sessionId)
  }

  const titleFromMessages = (messages: ChatMessage[]): string | undefined => {
    const firstUser = messages.find(message => message.role === 'user')
    if (!firstUser?.content.trim()) return undefined
    return firstUser.content.trim().slice(0, 60)
  }

  const stateToSessionMeta = (state: SessionState, persisted?: SessionMeta): WebSessionMeta => ({
    id: state.id,
    title: persisted?.title ?? titleFromMessages(state.messages),
    messageCount: Math.max(0, state.messages.length - 1),
    updatedAt: Math.max(persisted?.updatedAt ?? 0, state.updatedAt),
    busy: state.busy,
    pendingPermission: pendingPermissionForSession(state.id) !== null,
  })

  const listSessionPayload = async (): Promise<WebSessionMeta[]> => {
    const persisted = await listSessions(cwd)
    const byId = new Map<string, WebSessionMeta>(
      persisted.map(session => [session.id, { ...session, busy: false, pendingPermission: false }]),
    )
    for (const state of sessions.values()) {
      byId.set(state.id, stateToSessionMeta(state, byId.get(state.id)))
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  const pendingPermissionForSession = (sessionId: string): PendingPermissionPayload | null => {
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.sessionId === sessionId) {
        return { requestId, request: pending.request }
      }
    }
    return null
  }

  const syncSessionSystemPrompt = (state: SessionState): void => {
    state.messages[0] = agentRuntime.messages[0]!
    state.systemPromptUpdatedAt = Date.now()
  }

  const syncAllSessionSystemPrompts = (): void => {
    for (const state of sessions.values()) {
      syncSessionSystemPrompt(state)
    }
  }

  const systemPromptDigest = (state: SessionState): string => (
    crypto
      .createHash('sha256')
      .update(state.messages[0]?.role === 'system' ? state.messages[0].content : '')
      .digest('hex')
      .slice(0, 16)
  )

  const statusPayload = async (state?: SessionState) => {
    const mcpStatus = summarizeMcpServers(agentRuntime.tools.getMcpServers())
    const memoryFiles = await discoverInstructionFiles(cwd)
    const tools = agentRuntime.tools.list().map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
    const context = agentRuntime.runtime?.model && state
      ? computeContextStats(state.messages, agentRuntime.runtime.model)
      : null
    return {
      cwd,
      model: agentRuntime.runtime?.model ?? null,
      runtimeSource: agentRuntime.runtime?.sourceSummary ?? null,
      permissions: agentRuntime.permissions.getSummary(),
      tools,
      session: state
        ? {
            id: state.id,
            busy: state.busy,
            messageCount: Math.max(0, state.messages.length - 1),
            systemPromptDigest: systemPromptDigest(state),
            systemPromptUpdatedAt: state.systemPromptUpdatedAt,
          }
        : null,
      pendingPermission: state ? pendingPermissionForSession(state.id) : null,
      context,
      skills: agentRuntime.tools.getSkills(),
      mcp: {
        total: mcpStatus.total,
        connected: mcpStatus.connected,
        connecting: mcpStatus.connecting,
        error: mcpStatus.error,
        servers: agentRuntime.tools.getMcpServers(),
      },
      memory: {
        count: memoryFiles.length,
        report: renderMemoryReport(memoryFiles, cwd),
      },
    }
  }

  const appendAssistantMessage = async (
    state: SessionState,
    body: string,
  ): Promise<void> => {
    state.messages = [
      ...state.messages,
      { role: 'assistant', content: body },
    ]
    state.updatedAt = Date.now()
    await saveSession(cwd, state.id, state.messages, state.alreadySavedCount)
    state.alreadySavedCount = state.messages.length - 1
    emit(state.id, { type: 'assistant', body })
  }

  const handleSlashCommand = async (
    state: SessionState,
    input: string,
  ): Promise<boolean> => {
    if (input === '/tools') {
      await appendAssistantMessage(
        state,
        agentRuntime.tools.list().map(tool => `${tool.name}: ${tool.description}`).join('\n'),
      )
      return true
    }

    if (input === '/memory') {
      const memoryFiles = await discoverInstructionFiles(cwd)
      await appendAssistantMessage(state, renderMemoryReport(memoryFiles, cwd))
      return true
    }

    if (input === '/collapse') {
      if (!agentRuntime.runtime?.model) {
        await appendAssistantMessage(state, 'No model configured. Cannot collapse context.')
        return true
      }
      const result = await applyContextCollapseIfNeeded(
        state.messages,
        agentRuntime.runtime.model,
        agentRuntime.model,
        state.contextCollapseState,
        {
          utilizationThreshold: 0,
          reason: 'manual',
        },
      )
      state.contextCollapseState.spans = [...result.state.spans]
      state.contextCollapseState.enabled = result.state.enabled
      state.contextCollapseState.consecutiveFailures = result.state.consecutiveFailures
      if (!result.collapsed) {
        await appendAssistantMessage(
          state,
          result.state.enabled
            ? 'Nothing safe to collapse.'
            : 'Context collapse is disabled after repeated summary failures.',
        )
        return true
      }
      state.messages = result.messages
      for (const span of result.spans) {
        await appendContextCollapseSpan(cwd, state.id, span)
      }
      emit(state.id, {
        type: 'context',
        body: `Context collapse projected ${result.spans.length} span(s).`,
      })
      await appendAssistantMessage(
        state,
        `Context collapse projected ${result.spans.length} span(s). Original transcript is preserved.`,
      )
      return true
    }

    return false
  }

  const runUserTurn = async (state: SessionState, input: string): Promise<void> => {
    if (state.busy) {
      throw new Error('This session is already running.')
    }

    state.busy = true
    state.updatedAt = Date.now()
    emit(state.id, { type: 'user', body: input })
    await agentRuntime.refreshSystemPrompt()
    syncSessionSystemPrompt(state)
    state.messages = [...state.messages, { role: 'user', content: input }]

    const finishTurn = () => {
      state.busy = false
      emit(state.id, { type: 'done' })
    }
    const emitTurnError = (error: unknown) => {
      const body = error instanceof Error ? error.message : String(error)
      state.messages = [
        ...state.messages,
        { role: 'assistant', content: `请求失败: ${body}` },
      ]
      state.updatedAt = Date.now()
      emit(state.id, { type: 'error', body })
    }

    try {
      if (await handleSlashCommand(state, input)) {
        finishTurn()
        return
      }
    } catch (error) {
      emitTurnError(error)
      finishTurn()
      return
    }

    agentRuntime.permissions.beginTurn()
    activePermissionSessionId = state.id
    const finishAgentTurn = () => {
      activePermissionSessionId = null
      agentRuntime.permissions.endTurn()
      finishTurn()
    }
    try {
      state.messages = await runAgentTurn({
        model: agentRuntime.model,
        tools: agentRuntime.tools,
        messages: state.messages,
        cwd,
        permissions: agentRuntime.permissions,
        modelName: agentRuntime.runtime?.model ?? '',
        contentReplacementState: state.contentReplacementState,
        contextCollapseState: state.contextCollapseState,
        onToolStart: (toolName, inputValue) => {
          emit(state.id, { type: 'tool_start', toolName, input: inputValue })
        },
        onToolResult: (toolName, output, isError) => {
          emit(state.id, { type: 'tool_result', toolName, output, isError })
        },
        onAssistantMessage: body => {
          emit(state.id, { type: 'assistant', body })
        },
        onProgressMessage: body => {
          emit(state.id, { type: 'progress', body })
        },
        onAutoCompact: async (result: CompressionResult) => {
          emit(state.id, {
            type: 'context',
            body: `Auto compacted ${result.removedCount} messages.`,
          })
        },
        onSnipCompact: async (result: SnipCompactResult) => {
          if (result.boundaryMessage?.role === 'snip_boundary') {
            await appendSnipBoundary(cwd, state.id, result.boundaryMessage)
          }
          emit(state.id, {
            type: 'context',
            body: `Snipped ${result.removedMessageIds.length} messages.`,
          })
        },
        onContextCollapse: async (result: ContextCollapseResult) => {
          for (const span of result.spans) {
            await appendContextCollapseSpan(cwd, state.id, span)
          }
          emit(state.id, {
            type: 'context',
            body: `Collapsed ${result.spans.length} context span(s).`,
          })
        },
      })
      state.updatedAt = Date.now()
      await saveSession(cwd, state.id, state.messages, state.alreadySavedCount)
      state.alreadySavedCount = state.messages.length - 1
      finishAgentTurn()
    } catch (error) {
      emitTurnError(error)
      finishAgentTurn()
    }
  }

  const handleApi = async (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
  ): Promise<void> => {
    if (request.method === 'GET' && url.pathname === '/api/status') {
      const sessionId = url.searchParams.get('sessionId')
      const state = sessionId ? await getSessionState(sessionId) : undefined
      if (state) {
        syncSessionSystemPrompt(state)
      } else {
        syncAllSessionSystemPrompts()
      }
      sendJson(response, 200, await statusPayload(state))
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/tools') {
      sendJson(response, 200, {
        tools: agentRuntime.tools.list().map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/sessions') {
      sendJson(response, 200, { sessions: await listSessionPayload() })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/sessions') {
      const state = await createSessionState()
      sendJson(response, 201, { sessionId: state.id })
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/refresh') {
      await agentRuntime.refreshCapabilities()
      const sessionId = typeof url.searchParams.get('sessionId') === 'string'
        ? url.searchParams.get('sessionId')
        : null
      const state = sessionId ? await getSessionState(sessionId) : undefined
      if (state) {
        syncSessionSystemPrompt(state)
      } else {
        syncAllSessionSystemPrompts()
      }
      sendJson(response, 200, await statusPayload(state))
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/memory/project') {
      const body = await readJsonBody(request)
      const content = typeof body.content === 'string' ? body.content : ''
      if (!content.trim()) {
        sendJson(response, 400, { error: 'Missing memory content.' })
        return
      }
      const result = await appendProjectMemory(cwd, content)
      await agentRuntime.refreshSystemPrompt()
      syncAllSessionSystemPrompts()
      sendJson(response, 201, {
        ok: true,
        path: result.path,
        status: await statusPayload(),
      })
      return
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname)
    if (sessionMatch) {
      const sessionId = sessionMatch[1]!
      const action = sessionMatch[2]

      if (request.method === 'GET' && action === 'transcript') {
        sendJson(response, 200, {
          transcript: await loadTranscript(cwd, sessionId) ?? [],
        })
        return
      }

      if (request.method === 'GET' && action === 'events') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        response.write(`data: ${JSON.stringify({ type: 'connected', sessionId })}\n\n`)
        const client = { sessionId, response }
        clients.add(client)
        request.on('close', () => {
          clients.delete(client)
        })
        return
      }

      if (request.method === 'POST' && action === 'messages') {
        const body = await readJsonBody(request)
        const input = typeof body.input === 'string' ? body.input.trim() : ''
        if (!input) {
          sendJson(response, 400, { error: 'Missing input.' })
          return
        }
        const state = await getSessionState(sessionId)
        if (state.busy) {
          sendJson(response, 409, { error: 'Session is already running.' })
          return
        }
        void runUserTurn(state, input)
        sendJson(response, 202, { ok: true })
        return
      }

      if (request.method === 'POST' && action === 'fork') {
        const forkedId = await forkSession(cwd, sessionId)
        if (!forkedId) {
          sendJson(response, 404, { error: 'Session not found or empty.' })
          return
        }
        sendJson(response, 201, { sessionId: forkedId })
        return
      }

      if (request.method === 'POST' && action === 'rename') {
        const body = await readJsonBody(request)
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!title) {
          sendJson(response, 400, { error: 'Missing title.' })
          return
        }
        const ok = await renameSession(cwd, sessionId, title)
        sendJson(response, ok ? 200 : 404, ok ? { ok } : { error: 'Session not found.' })
        return
      }

      if (request.method === 'DELETE' && action === undefined) {
        const state = sessions.get(sessionId)
        if (state?.busy) {
          sendJson(response, 409, { error: 'Session is currently running.' })
          return
        }
        sessions.delete(sessionId)
        await clearSession(cwd, sessionId)
        sendJson(response, 200, { ok: true })
        return
      }
    }

    const permissionMatch = /^\/api\/permissions\/([^/]+)$/.exec(url.pathname)
    if (request.method === 'POST' && permissionMatch) {
      const requestId = permissionMatch[1]!
      const pending = pendingPermissions.get(requestId)
      if (!pending) {
        sendJson(response, 404, { error: 'Permission request not found.' })
        return
      }
      const body = await readJsonBody(request)
      const decision = typeof body.decision === 'string' ? body.decision : 'deny_once'
      const feedback = typeof body.feedback === 'string' ? body.feedback : undefined
      pendingPermissions.delete(requestId)
      pending.resolve({ decision: decision as PermissionPromptResult['decision'], feedback })
      emit(pending.sessionId, { type: 'status', body: 'Permission response submitted.' })
      sendJson(response, 200, { ok: true })
      return
    }

    sendJson(response, 404, { error: 'Not found.' })
  }

  const defaultStaticDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../web',
  )
  const staticDir = options.staticDir ?? defaultStaticDir
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? host}`)
    if (url.pathname.startsWith('/api/')) {
      handleApi(request, response, url).catch(error => {
        sendJson(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      return
    }
    serveStatic(request, response, staticDir).catch(error => {
      sendText(response, 500, error instanceof Error ? error.message : String(error))
    })
  })

  await new Promise<void>(resolve => {
    server.listen(options.port ?? 0, host, resolve)
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 0)
  return {
    port,
    url: `http://${host}:${port}`,
    close: async () => {
      for (const client of clients) {
        client.response.end()
      }
      await agentRuntime.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const portArgIndex = process.argv.indexOf('--port')
  const port =
    portArgIndex >= 0 && process.argv[portArgIndex + 1]
      ? Number(process.argv[portArgIndex + 1])
      : undefined
  const staticArgIndex = process.argv.indexOf('--static')
  const staticDir =
    staticArgIndex >= 0 && process.argv[staticArgIndex + 1]
      ? path.resolve(process.argv[staticArgIndex + 1]!)
      : undefined

  const handle = await startWebServer({ port, staticDir })
  const marker = `[minicode-web] ${handle.url}`
  console.log(marker)
}
