import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyLocalCaEnv } from './local-ca.mjs'
import { applySystemProxyEnv } from './system-proxy.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const env = { ...process.env }
applySystemProxyEnv(env)
applyLocalCaEnv(env, root)

const child = spawn(
  process.execPath,
  [
    '--use-env-proxy',
    '--use-system-ca',
    '--disable-warning=ExperimentalWarning',
    'server/index.mjs',
  ],
  { cwd: root, stdio: 'inherit', env },
)

function shutdown(signal) {
  if (!child.killed) child.kill(signal)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
child.on('exit', (code) => process.exit(code ?? 0))
child.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
