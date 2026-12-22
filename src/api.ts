export class ApiError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function api<T>(url: string, options: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...init } = options
  const headers = new Headers(init.headers)
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json')
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers,
    body: json !== undefined ? JSON.stringify(json) : init.body,
  })
  const contentType = response.headers.get('content-type') || ''
  const payload = contentType.includes('application/json')
    ? await response.json().catch(() => ({}))
    : await response.text()
  if (!response.ok) {
    const message =
      typeof payload === 'object' && payload && 'error' in payload
        ? String(payload.error)
        : `请求失败 (${response.status})`
    if (
      response.status === 401 &&
      !url.startsWith('/api/auth/login') &&
      !url.startsWith('/api/auth/status')
    ) {
      window.dispatchEvent(new CustomEvent('stackgate:unauthorized'))
    }
    throw new ApiError(response.status, message)
  }
  return payload as T
}

function filenameFromDisposition(header: string | null, fallback: string) {
  if (!header) return fallback
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1])
    } catch {
      return fallback
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  return plain?.[1] || fallback
}

export async function downloadFile(url: string, fallbackName = 'stackgate-download') {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) {
    let message = `下载失败 (${response.status})`
    try {
      const payload = await response.json()
      if (payload?.error) message = payload.error
    } catch {
      // 响应体不是 JSON 时保留状态码错误
    }
    throw new ApiError(response.status, message)
  }
  const blob = await response.blob()
  const fileName = filenameFromDisposition(
    response.headers.get('content-disposition'),
    fallbackName,
  )
  const objectUrl = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(objectUrl)
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
