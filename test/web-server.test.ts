import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

async function readSseEvents(
  response: Response,
  until: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>[]> {
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const events: Record<string, unknown>[] = []
  let buffer = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const chunks = buffer.split('\n\n')
    buffer = chunks.pop() ?? ''
    for (const chunk of chunks) {
      const line = chunk.split('\n').find(part => part.startsWith('data: '))
      if (!line) continue
      const event = JSON.parse(line.slice('data: '.length)) as Record<string, unknown>
      events.push(event)
      if (until(event)) {
        await reader.cancel()
        return events
      }
    }
  }

  return events
}

describe('web server', () => {
  test('creates sessions and streams slash command events', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'minicode-web-cwd-'))
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minicode-web-home-'))
    const previousHome = process.env.MINI_CODE_HOME
    const previousMode = process.env.MINI_CODE_MODEL_MODE
    process.env.MINI_CODE_HOME = home
    process.env.MINI_CODE_MODEL_MODE = 'mock'

    const [{ startWebServer }, { MINI_CODE_PROJECTS_DIR }] = await Promise.all([
      import('../src/web/server.js'),
      import('../src/config.js'),
    ])
    const server = await startWebServer({ cwd, staticDir: cwd })
    try {
      const created = await fetch(`${server.url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(created.status, 201)
      const createdBody = await created.json() as { sessionId: string }
      assert.ok(createdBody.sessionId)

      const listedAfterCreate = await fetch(`${server.url}/api/sessions`)
      const listedAfterCreateBody = await listedAfterCreate.json() as {
        sessions: Array<{ id: string; busy: boolean; pendingPermission: boolean; messageCount: number }>
      }
      const createdMeta = listedAfterCreateBody.sessions.find(session => session.id === createdBody.sessionId)
      assert.equal(createdMeta?.busy, false)
      assert.equal(createdMeta?.pendingPermission, false)
      assert.equal(createdMeta?.messageCount, 0)

      const status = await fetch(`${server.url}/api/status`)
      assert.equal(status.status, 200)
      const statusBody = await status.json() as {
        tools: Array<{ name: string; description: string; inputSchema?: unknown }>
      }
      const readFileStatusTool = statusBody.tools.find(tool => tool.name === 'read_file')
      assert.ok(readFileStatusTool)
      assert.ok(readFileStatusTool.inputSchema)

      const toolsResponse = await fetch(`${server.url}/api/tools`)
      assert.equal(toolsResponse.status, 200)
      const toolsBody = await toolsResponse.json() as {
        tools: Array<{ name: string; inputSchema?: unknown }>
      }
      assert.ok(toolsBody.tools.some(tool => tool.name === 'read_file' && tool.inputSchema))

      const sessionStatus = await fetch(`${server.url}/api/status?sessionId=${createdBody.sessionId}`)
      assert.equal(sessionStatus.status, 200)
      const sessionStatusBody = await sessionStatus.json() as {
        session: {
          id: string
          busy: boolean
          messageCount: number
          systemPromptDigest: string
          systemPromptUpdatedAt: number
        } | null
        context: { totalTokens: number; contextWindow: number; warningLevel: string } | null
      }
      assert.equal(sessionStatusBody.session?.id, createdBody.sessionId)
      assert.equal(sessionStatusBody.session?.busy, false)
      assert.match(sessionStatusBody.session?.systemPromptDigest ?? '', /^[a-f0-9]{16}$/)
      const digestBeforeMemory = sessionStatusBody.session?.systemPromptDigest
      assert.ok(sessionStatusBody.context)
      assert.ok(sessionStatusBody.context.totalTokens > 0)
      assert.ok(sessionStatusBody.context.contextWindow > 0)
      assert.equal(sessionStatusBody.context.warningLevel, 'normal')

      const projectMemoryPath = path.join(cwd, '.mini-code', 'MINI.md')
      fs.mkdirSync(path.dirname(projectMemoryPath), { recursive: true })
      fs.writeFileSync(
        projectMemoryPath,
        '# Project Memory\n\n外部刷新记忆：npm run check\n',
        'utf8',
      )
      const refreshed = await fetch(`${server.url}/api/refresh?sessionId=${createdBody.sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(refreshed.status, 200)
      const refreshedBody = await refreshed.json() as {
        session: { systemPromptDigest: string } | null
        memory: { count: number; report: string }
      }
      assert.notEqual(refreshedBody.session?.systemPromptDigest, digestBeforeMemory)
      assert.equal(refreshedBody.memory.count, 1)
      assert.match(refreshedBody.memory.report, /Memory files loaded: 1/)
      const digestBeforeProjectMemoryAppend = refreshedBody.session?.systemPromptDigest

      const savedMemory = await fetch(`${server.url}/api/memory/project`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '项目验证命令：npm test' }),
      })
      assert.equal(savedMemory.status, 201)
      const savedMemoryBody = await savedMemory.json() as {
        path: string
        status: { memory: { count: number; report: string } }
      }
      assert.equal(savedMemoryBody.status.memory.count, 1)
      assert.match(savedMemoryBody.status.memory.report, /Memory files loaded: 1/)
      assert.match(fs.readFileSync(savedMemoryBody.path, 'utf8'), /项目验证命令/)

      const sessionStatusAfterMemory = await fetch(`${server.url}/api/status?sessionId=${createdBody.sessionId}`)
      const sessionStatusAfterMemoryBody = await sessionStatusAfterMemory.json() as {
        session: { systemPromptDigest: string } | null
      }
      assert.notEqual(
        sessionStatusAfterMemoryBody.session?.systemPromptDigest,
        digestBeforeProjectMemoryAppend,
      )

      const eventsResponse = await fetch(`${server.url}/api/sessions/${createdBody.sessionId}/events`)
      assert.equal(eventsResponse.status, 200)
      const eventsPromise = readSseEvents(
        eventsResponse,
        event => event.type === 'done',
      )

      const sent = await fetch(`${server.url}/api/sessions/${createdBody.sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '/tools' }),
      })
      assert.equal(sent.status, 202)

      const events = await eventsPromise
      assert.ok(events.some(event => event.type === 'assistant'))
      assert.ok(events.some(event => event.type === 'done'))

      const statusAfterSlashDone = await fetch(`${server.url}/api/status?sessionId=${createdBody.sessionId}`)
      const statusAfterSlashDoneBody = await statusAfterSlashDone.json() as {
        session: { busy: boolean } | null
      }
      assert.equal(statusAfterSlashDoneBody.session?.busy, false)

      const deleted = await fetch(`${server.url}/api/sessions/${createdBody.sessionId}`, {
        method: 'DELETE',
      })
      assert.equal(deleted.status, 200)
      const listedAfterDelete = await fetch(`${server.url}/api/sessions`)
      const listedAfterDeleteBody = await listedAfterDelete.json() as {
        sessions: Array<{ id: string }>
      }
      assert.equal(
        listedAfterDeleteBody.sessions.some(session => session.id === createdBody.sessionId),
        false,
      )

      const busyCreated = await fetch(`${server.url}/api/sessions`, { method: 'POST' })
      assert.equal(busyCreated.status, 201)
      const busyCreatedBody = await busyCreated.json() as { sessionId: string }
      const busyEventsResponse = await fetch(`${server.url}/api/sessions/${busyCreatedBody.sessionId}/events`)
      assert.equal(busyEventsResponse.status, 200)
      const permissionEventsPromise = readSseEvents(
        busyEventsResponse,
        event => event.type === 'permission_request',
      )

      const busySent = await fetch(`${server.url}/api/sessions/${busyCreatedBody.sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '/write notes.txt::hello' }),
      })
      assert.equal(busySent.status, 202)

      const permissionEvents = await permissionEventsPromise
      const permissionEvent = permissionEvents.find(event => event.type === 'permission_request')
      const requestId = permissionEvent?.requestId
      assert.equal(typeof requestId, 'string')

      const listedWhileBusy = await fetch(`${server.url}/api/sessions`)
      const listedWhileBusyBody = await listedWhileBusy.json() as {
        sessions: Array<{ id: string; busy: boolean; pendingPermission: boolean }>
      }
      const busyMeta = listedWhileBusyBody.sessions.find(session => session.id === busyCreatedBody.sessionId)
      assert.equal(busyMeta?.busy, true)
      assert.equal(busyMeta?.pendingPermission, true)

      const statusWhileBusy = await fetch(`${server.url}/api/status?sessionId=${busyCreatedBody.sessionId}`)
      const statusWhileBusyBody = await statusWhileBusy.json() as {
        session: { id: string; busy: boolean } | null
        pendingPermission: { requestId: string; request: { summary: string } } | null
      }
      assert.equal(statusWhileBusyBody.session?.busy, true)
      assert.equal(statusWhileBusyBody.pendingPermission?.requestId, requestId)
      assert.match(statusWhileBusyBody.pendingPermission?.request.summary ?? '', /file modification/)

      const duplicateSent = await fetch(`${server.url}/api/sessions/${busyCreatedBody.sessionId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '/tools' }),
      })
      assert.equal(duplicateSent.status, 409)

      const busyDelete = await fetch(`${server.url}/api/sessions/${busyCreatedBody.sessionId}`, {
        method: 'DELETE',
      })
      assert.equal(busyDelete.status, 409)

      const denied = await fetch(`${server.url}/api/permissions/${requestId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'deny_once' }),
      })
      assert.equal(denied.status, 200)

      let deleteAfterDoneStatus = 0
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const deleteAfterDone = await fetch(`${server.url}/api/sessions/${busyCreatedBody.sessionId}`, {
          method: 'DELETE',
        })
        deleteAfterDoneStatus = deleteAfterDone.status
        if (deleteAfterDoneStatus === 200) break
        assert.equal(deleteAfterDone.status, 409)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal(deleteAfterDoneStatus, 200)
    } finally {
      await server.close()
      if (previousHome === undefined) {
        delete process.env.MINI_CODE_HOME
      } else {
        process.env.MINI_CODE_HOME = previousHome
      }
      if (previousMode === undefined) {
        delete process.env.MINI_CODE_MODEL_MODE
      } else {
        process.env.MINI_CODE_MODEL_MODE = previousMode
      }
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.rmSync(home, { recursive: true, force: true })
      const projectDirName = cwd.replace(/[/\\:]+/g, '-').replace(/^-+/, '')
      fs.rmSync(path.join(MINI_CODE_PROJECTS_DIR, projectDirName), {
        recursive: true,
        force: true,
      })
    }
  })
})
