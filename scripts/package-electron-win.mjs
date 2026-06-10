import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'release', 'win-unpacked')
const appDir = path.join(outDir, 'resources', 'app')

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function findElectronDist(searchRoot) {
  const queue = [searchRoot]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) continue
    const electronExe = path.join(current, 'electron.exe')
    if (await exists(electronExe)) {
      return current
    }

    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const next = path.join(current, entry.name)
      if (
        entry.name === 'node_modules' ||
        entry.name === 'electron' ||
        entry.name === 'dist' ||
        queue.length < 200
      ) {
        queue.push(next)
      }
    }
  }
  return null
}

async function resolveElectronDist() {
  const directCandidates = [
    process.env.ELECTRON_DIST,
    path.join(root, 'node_modules', 'electron', 'dist'),
    'D:\\agent\\document_revision_v2\\node_modules\\electron\\dist',
    'D:\\aktongbot\\node_modules\\electron\\dist',
  ].filter(Boolean)

  for (const candidate of directCandidates) {
    if (await exists(path.join(candidate, 'electron.exe'))) {
      return candidate
    }
  }

  for (const searchRoot of ['D:\\agent', 'D:\\aktongbot']) {
    if (await exists(searchRoot)) {
      const found = await findElectronDist(searchRoot)
      if (found) return found
    }
  }

  throw new Error(
    'Electron runtime was not found. Run `node node_modules/electron/install.js` or set ELECTRON_DIST to a directory containing electron.exe.',
  )
}

async function copyRuntimeDependency(name) {
  await cp(
    path.join(root, 'node_modules', name),
    path.join(appDir, 'node_modules', name),
    { recursive: true },
  )
}

await rm(outDir, { recursive: true, force: true })
await mkdir(appDir, { recursive: true })

const electronDist = await resolveElectronDist()
await cp(electronDist, outDir, { recursive: true })
await rm(path.join(outDir, 'electron.exe'), { force: true })
await cp(path.join(electronDist, 'electron.exe'), path.join(outDir, 'MiniCode.exe'))

await cp(path.join(root, 'dist'), path.join(appDir, 'dist'), { recursive: true })
await cp(path.join(root, 'web'), path.join(appDir, 'web'), { recursive: true })

await mkdir(path.join(appDir, 'node_modules'), { recursive: true })
await copyRuntimeDependency('diff')
await copyRuntimeDependency('zod')

await writeFile(
  path.join(appDir, 'package.json'),
  `${JSON.stringify({
    name: 'mini-code',
    version: '0.1.0',
    type: 'module',
    main: 'dist/electron/main.js',
  }, null, 2)}\n`,
  'utf8',
)

console.log(`Packaged Electron app: ${path.join(outDir, 'MiniCode.exe')}`)
