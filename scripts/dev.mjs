import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyLocalCaEnv } from './local-ca.mjs'
import { applySystemProxyEnv } from './system-proxy.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const serverEnv = { ...process.env, NODE_ENV: 'development' }
applySystemProxyEnv(serverEnv)
applyLocalCaEnv(serverEnv, root)
let stopping = false

const children = [
  spawn(
    process.execPath,
    [
      '--use-env-proxy',
      '--use-system-ca',
      '--disable-warning=ExperimentalWarning',
      'server/index.mjs',
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: serverEnv,
    },
  ),
  spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', '5173'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'development' },
  }),
]

function shutdown(code = 0) {
  if (stopping) return
  stopping = true
  for (const child of children) {
    if (!child.killed) child.kill()
  }
  setTimeout(() => process.exit(code), 300).unref()
}

for (const child of children) {
  child.on('exit', (code) => {
    if (!stopping) shutdown(code ?? 1)
  })
  child.on('error', (error) => {
    console.error(error)
    shutdown(1)
  })
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
