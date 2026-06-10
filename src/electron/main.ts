import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startWebServer, type WebServerHandle } from '../web/server.js'

let mainWindow: BrowserWindow | null = null
let webServer: WebServerHandle | null = null

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
}

async function closeWebServer(): Promise<void> {
  const server = webServer
  webServer = null
  if (server) {
    await server.close()
  }
}

async function createWindow(): Promise<void> {
  const isDev = !app.isPackaged || process.env.MINICODE_ELECTRON_DEV === '1'
  const staticDir = path.join(repoRoot(), 'web')
  await closeWebServer()
  webServer = await startWebServer({
    port: isDev ? 8787 : undefined,
    staticDir,
  })

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'MiniCode',
    backgroundColor: '#fbf8f2',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  const devUrl = process.env.MINICODE_VITE_URL ?? 'http://127.0.0.1:5173'
  await mainWindow.loadURL(isDev ? devUrl : webServer.url)
  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(() => {
  void createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', event => {
  if (!webServer) return
  event.preventDefault()
  closeWebServer().finally(() => app.exit())
})
