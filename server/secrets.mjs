import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

function decodeKey(value) {
  const trimmed = value.trim()
  const buffer = /^[0-9a-f]{64}$/i.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64')
  if (buffer.length !== 32) {
    throw new Error('STACKGATE_SECRET_KEY 必须是 32 字节密钥（64 位十六进制或 base64）')
  }
  return buffer
}

export function loadOrCreateSecretKey(dataRoot) {
  if (process.env.STACKGATE_SECRET_KEY) {
    return decodeKey(process.env.STACKGATE_SECRET_KEY)
  }
  const keyPath = path.join(path.resolve(dataRoot), '.secret.key')
  if (existsSync(keyPath)) {
    return decodeKey(readFileSync(keyPath, 'utf8'))
  }
  mkdirSync(path.dirname(keyPath), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(keyPath, 0o600)
  } catch {
    // Windows 上由所在目录 ACL 控制访问权限
  }
  return key
}

export function encryptSecret(value, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  return {
    cipher: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  }
}

export function decryptSecret(record, key) {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(record.iv, 'base64'),
  )
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
  return Buffer.concat([
    decipher.update(Buffer.from(record.cipher, 'base64')),
    decipher.final(),
  ]).toString('utf8')
}
