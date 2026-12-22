import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApplication } from './app.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.PORT || process.env.STACKGATE_PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
const app = createApplication({
  dataRoot: process.env.STACKGATE_DATA_DIR || path.join(root, 'data'),
  dbPath: process.env.STACKGATE_DB || undefined,
  staticDir: path.join(root, 'dist'),
})

app.server.listen(port, host, () => {
  console.log(`StackGate API ready: http://${host}:${port}`)
  console.log(`SQLite: ${app.dbPath}`)
})

function shutdown() {
  app.server.close(() => {
    app.close()
    process.exit(0)
  })
  setTimeout(() => process.exit(1), 3000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
