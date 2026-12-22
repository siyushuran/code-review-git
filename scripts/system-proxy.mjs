import { execFileSync } from 'node:child_process'

const INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

function readWindowsInternetSettings() {
  try {
    const output = execFileSync(
      'reg',
      ['query', INTERNET_SETTINGS_KEY],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 },
    )
    const values = {}
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s+(\S+)\s+REG_(?:DWORD|SZ)\s+(.+?)\s*$/.exec(line)
      if (match) values[match[1]] = match[2]
    }
    return values
  } catch {
    return {}
  }
}

function proxyUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`)
    return ['http:', 'https:'].includes(url.protocol) ? url.toString().replace(/\/$/, '') : null
  } catch {
    return null
  }
}

function parseProxyServer(raw) {
  const parts = String(raw || '')
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean)
  const perProtocol = new Map()
  for (const part of parts) {
    const separator = part.indexOf('=')
    if (separator > 0) {
      perProtocol.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1))
    }
  }
  if (perProtocol.size === 0) {
    const shared = proxyUrl(parts[0])
    return shared ? { http: shared, https: shared } : null
  }
  const http = proxyUrl(perProtocol.get('http') || perProtocol.get('https'))
  const https = proxyUrl(perProtocol.get('https') || perProtocol.get('http'))
  return http || https ? { http, https } : null
}

function noProxyEntries(raw) {
  const entries = ['localhost', '127.0.0.1', '::1']
  for (const token of String(raw || '').split(/[;,\s]+/)) {
    const value = token.trim().toLowerCase()
    if (!value || value === '<local>' || entries.includes(value)) continue
    if (value === '*') return ['*']
    if (value.startsWith('*')) {
      entries.push(`.${value.replace(/^\*+\.?/, '')}`)
      continue
    }
    if (value.includes('*')) continue
    entries.push(value)
  }
  return entries
}

export function applySystemProxyEnv(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return { enabled: false }
  const settings = readWindowsInternetSettings()
  if (String(settings.ProxyEnable || '').toLowerCase() !== '0x1') {
    return { enabled: false }
  }
  const proxy = parseProxyServer(settings.ProxyServer)
  if (!proxy) return { enabled: false }
  if (!env.HTTP_PROXY && !env.http_proxy && proxy.http) env.HTTP_PROXY = proxy.http
  if (!env.HTTPS_PROXY && !env.https_proxy && proxy.https) env.HTTPS_PROXY = proxy.https
  const existingNoProxy = env.NO_PROXY || env.no_proxy || ''
  const combinedNoProxy = [existingNoProxy, ...noProxyEntries(settings.ProxyOverride)]
    .filter(Boolean)
    .join(',')
  env.NO_PROXY = combinedNoProxy
  env.no_proxy = combinedNoProxy
  env.NODE_USE_ENV_PROXY = '1'
  return { enabled: true }
}
