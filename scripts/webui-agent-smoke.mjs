import { mkdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const baseUrl = process.argv[2] ?? process.env.MINICODE_WEBUI_URL ?? 'http://127.0.0.1:8787'
const screenshotPath = path.join(root, 'webui-agent-smoke.png')
const chromePath = process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const cdpPort = Number(process.env.MINICODE_SMOKE_CDP_PORT ?? 9231)
const profileDir = path.join(os.tmpdir(), `minicode-webui-smoke-${Date.now()}`)
const prompt = [
  'Use the read_file tool to inspect package.json in the current project.',
  'Then answer with the package name and one short observation about the scripts.',
].join(' ')

if (typeof WebSocket === 'undefined') {
  throw new Error('This smoke test requires a Node.js runtime with global WebSocket support.')
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
      })
      response.on('end', () => {
        if ((response.statusCode ?? 500) >= 400) {
          reject(new Error(`GET ${url} returned ${response.statusCode}: ${body}`))
          return
        }
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('error', reject)
    request.setTimeout(10_000, () => {
      request.destroy(new Error(`GET ${url} timed out`))
    })
  })
}

function requestJson(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
      })
      response.on('end', () => {
        if ((response.statusCode ?? 500) >= 400) {
          reject(new Error(`${method} ${url} returned ${response.statusCode}: ${body}`))
          return
        }
        try {
          resolve(JSON.parse(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('error', reject)
    request.setTimeout(10_000, () => {
      request.destroy(new Error(`${method} ${url} timed out`))
    })
    request.end()
  })
}

async function waitForJson(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await getJson(url)
    } catch (error) {
      lastError = error
      await delay(250)
    }
  }
  throw lastError ?? new Error(`Timed out waiting for ${url}`)
}

class CdpSession {
  constructor(wsUrl) {
    this.nextId = 1
    this.pending = new Map()
    this.socket = new WebSocket(wsUrl)
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true })
      this.socket.addEventListener('error', reject, { once: true })
    })
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (!message.id) return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(new Error(`${message.error.message}: ${message.error.data ?? ''}`))
      } else {
        pending.resolve(message.result)
      }
    })
  }

  send(method, params = {}) {
    const id = this.nextId++
    this.socket.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
  }

  close() {
    this.socket.close()
  }
}

async function evalPage(cdp, expression, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: Math.max(1_000, deadline - Date.now()),
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? 'Runtime.evaluate failed')
      }
      return result.result?.value
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const retryable = /Execution context was destroyed|Cannot find context/i.test(message)
      if (!retryable || Date.now() > deadline) {
        throw error
      }
      await delay(250)
    }
  }
}

async function waitForPage(cdp, expression, timeoutMs = 30_000) {
  const escaped = JSON.stringify(expression)
  return evalPage(cdp, `
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ${timeoutMs};
      const check = () => {
        let value = false;
        try {
          value = Boolean(eval(${escaped}));
        } catch {}
        if (value) {
          resolve(value);
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('Timed out waiting for expression: ' + ${escaped}));
          return;
        }
        setTimeout(check, 250);
      };
      check();
    })
  `, timeoutMs + 5_000)
}

async function startChrome() {
  await mkdir(profileDir, { recursive: true })
  const chrome = spawn(chromePath, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], {
    stdio: 'ignore',
    windowsHide: true,
  })

  await waitForJson(`http://127.0.0.1:${cdpPort}/json/version`, 20_000)
  return chrome
}

async function stopChrome(chrome, cdp) {
  try {
    await cdp?.send('Browser.close')
  } catch {
    chrome.kill()
  }

  await new Promise(resolve => {
    if (chrome.exitCode !== null || chrome.killed) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      chrome.kill()
      resolve()
    }, 5_000)
    chrome.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function main() {
  await waitForJson(`${baseUrl}/api/status`, 20_000)
  const chrome = await startChrome()
  let cdp
  try {
    const target = await requestJson(`http://127.0.0.1:${cdpPort}/json/new`, 'PUT')
    cdp = new CdpSession(target.webSocketDebuggerUrl)
    await cdp.open()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Page.bringToFront')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await cdp.send('Page.navigate', { url: baseUrl })

    await waitForPage(cdp, `document.querySelector('textarea[placeholder*="输入任务"]')`, 30_000)
    const sessionBefore = await evalPage(cdp, `
      (() => ({
        activeLabel: document.querySelector('.session-item.active span')?.innerText ?? '',
        blockCount: document.querySelectorAll('.block').length,
      }))()
    `)
    await evalPage(cdp, `
      (() => {
        const button = [...document.querySelectorAll('button')]
          .find(node => node.innerText.trim() === '新会话');
        if (!button) throw new Error('New session button not found.');
        button.click();
      })()
    `)
    await evalPage(cdp, `
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 30000;
        const beforeLabel = ${JSON.stringify(sessionBefore.activeLabel)};
        const check = () => {
          const activeLabel = document.querySelector('.session-item.active span')?.innerText ?? '';
          const blockCount = document.querySelectorAll('.block').length;
          const textarea = document.querySelector('textarea[placeholder*="输入任务"]');
          if (textarea && blockCount === 0 && activeLabel && activeLabel !== beforeLabel) {
            resolve({ activeLabel, blockCount });
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('Timed out waiting for a fresh WebUI session.'));
            return;
          }
          setTimeout(check, 250);
        };
        check();
      })
    `)
    const beforeSend = await evalPage(cdp, `
      (() => ({
        blockCount: document.querySelectorAll('.block').length,
        toolCount: document.querySelectorAll('.block.tool').length,
        assistantCount: document.querySelectorAll('.block.assistant').length,
        userCount: document.querySelectorAll('.block.user').length,
      }))()
    `)
    await evalPage(cdp, `
      (() => {
        const textarea = document.querySelector('textarea[placeholder*="输入任务"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(textarea, ${JSON.stringify(prompt)});
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `)
    await waitForPage(cdp, `!document.querySelector('button.send')?.disabled`, 10_000)
    await evalPage(cdp, `document.querySelector('button.send').click()`)

    await evalPage(cdp, `
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 90000;
        const before = ${JSON.stringify(beforeSend)};
        const approveIfLocalRead = () => {
          const modal = document.querySelector('.approval');
          if (!modal) return;
          const text = modal.innerText || '';
          if (!/read|package\\.json|读取/i.test(text)) return;
          const choices = [...modal.querySelectorAll('button')];
          const allow = choices.find(button => /allow|approve|yes|允许|批准|同意/i.test(button.innerText));
          allow?.click();
        };
        const check = () => {
          approveIfLocalRead();
          const userBlocks = [...document.querySelectorAll('.block.user pre')];
          const toolBlocks = [...document.querySelectorAll('.block.tool')];
          const assistantBlocks = [...document.querySelectorAll('.block.assistant pre')];
          const userVisible = userBlocks.length > before.userCount &&
            userBlocks.some(node => node.innerText.includes(${JSON.stringify(prompt)}));
          const toolVisible = toolBlocks.length > before.toolCount &&
            toolBlocks.some(node => /read_file/i.test(node.innerText));
          const assistantVisible = assistantBlocks.length > before.assistantCount &&
            assistantBlocks.some(node => node.innerText.trim().length > 0);
          const busy = document.querySelector('button.send')?.innerText.includes('运行中');
          if (userVisible && toolVisible && assistantVisible && !busy) {
            resolve({ userVisible, toolVisible, assistantVisible });
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('Timed out waiting for new user, assistant, and tool transcript output.'));
            return;
          }
          setTimeout(check, 500);
        };
        check();
      })
    `, 95_000)

    const summary = await evalPage(cdp, `
      (() => {
        const text = document.body.innerText;
        const userBlocks = [...document.querySelectorAll('.block.user pre')].map(node => node.innerText);
        const toolBlocks = [...document.querySelectorAll('.block.tool')].map(node => node.innerText);
        const assistantBlocks = [...document.querySelectorAll('.block.assistant pre')].map(node => node.innerText);
        return {
          title: document.title,
          url: location.href,
          freshSession: true,
          userVisible: userBlocks.some(text => text.includes(${JSON.stringify(prompt)})),
          toolVisible: toolBlocks.some(text => /read_file/i.test(text)),
          assistantVisible: assistantBlocks.some(text => text.trim().length > 0),
          packageNameVisible: /mini-code/.test(text),
          toolPreview: toolBlocks.at(-1)?.slice(0, 500) ?? '',
          assistantPreview: assistantBlocks.at(-1)?.slice(0, 500) ?? '',
        };
      })()
    `)

    const screenshot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    })
    await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'))
    const cleanup = await evalPage(cdp, `
      new Promise((resolve, reject) => {
        const beforeCount = document.querySelectorAll('.session-item').length;
        const activeBefore = document.querySelector('.session-item.active span')?.innerText ?? '';
        window.confirm = () => true;
        const deleteButton = [...document.querySelectorAll('button')]
          .find(node => node.innerText.trim() === '删除');
        if (!deleteButton) {
          reject(new Error('Delete button not found.'));
          return;
        }
        if (deleteButton.disabled) {
          reject(new Error('Delete button is disabled after smoke turn completed.'));
          return;
        }
        deleteButton.click();
        const deadline = Date.now() + 30000;
        const check = () => {
          const afterCount = document.querySelectorAll('.session-item').length;
          const activeAfter = document.querySelector('.session-item.active span')?.innerText ?? '';
          if (afterCount < beforeCount || activeAfter !== activeBefore) {
            resolve({
              deletedViaWebUi: true,
              beforeCount,
              afterCount,
              activeBefore,
              activeAfter,
            });
            return;
          }
          if (Date.now() > deadline) {
            reject(new Error('Timed out waiting for WebUI session deletion cleanup.'));
            return;
          }
          setTimeout(check, 250);
        };
        check();
      })
    `)
    console.log(JSON.stringify({ ok: true, screenshot: screenshotPath, ...summary, cleanup }, null, 2))
  } finally {
    await stopChrome(chrome, cdp)
    cdp?.close()
    await rm(profileDir, { recursive: true, force: true }).catch(error => {
      console.error(`Warning: could not remove temporary Chrome profile ${profileDir}: ${error.message}`)
    })
  }
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: error.message, screenshot: screenshotPath }, null, 2))
  process.exitCode = 1
})
