import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export function applyLocalCaEnv(env, root) {
  if (env.NODE_EXTRA_CA_CERTS) return env.NODE_EXTRA_CA_CERTS
  const dataRoot = env.STACKGATE_DATA_DIR
    ? path.resolve(root, env.STACKGATE_DATA_DIR)
    : path.join(root, 'data')
  const certDir = path.join(dataRoot, 'certs')
  if (!existsSync(certDir)) return null

  const certificates = readdirSync(certDir)
    .filter((name) => !name.startsWith('.') && /\.(?:pem|crt)$/i.test(name))
    .sort()
    .map((name) => path.join(certDir, name))
    .map((filePath) => readFileSync(filePath, 'utf8'))
    .filter((content) => content.includes('-----BEGIN CERTIFICATE-----'))
  if (certificates.length === 0) return null

  const bundlePath = path.join(certDir, '.stackgate-ca-bundle.pem')
  const bundle = `${certificates.map((content) => content.trim()).join('\n')}\n`
  mkdirSync(certDir, { recursive: true })
  if (!existsSync(bundlePath) || readFileSync(bundlePath, 'utf8') !== bundle) {
    writeFileSync(bundlePath, bundle, { encoding: 'utf8', mode: 0o600 })
  }
  env.NODE_EXTRA_CA_CERTS = bundlePath
  return bundlePath
}
