import path from 'node:path'
import {
  audit,
  normalizeProjectSettings,
  nowIso,
  parseJson,
  transaction,
} from './db.mjs'
import { git, HttpError, refreshRepository, resolveCommit } from './git.mjs'
import {
  analyzeGitlabRisk,
  inspectRiskRepositories,
  mappingHash,
  riskDatabaseInput,
  riskDiffFingerprint,
  riskSubjectHash,
  riskSubjectInput,
  scoreProjectSuggestion,
} from './gitlab-risk.mjs'
import { decryptSecret, encryptSecret } from './secrets.mjs'
import { EVIDENCE_KINDS, gitlabTargetContext } from './evidence.mjs'
import {
  EVIDENCE_FINDINGS_EMBEDDED_LIMIT,
  EVIDENCE_FINDINGS_MAX_PAGE_SIZE,
  currentEvidenceFingerprints,
  currentEvidenceRuns,
  deleteSubjectEvidence,
  ensureGateTarget,
  findingsPageForRun,
  getSubjectEvidence,
  reopenFixedDispositions,
  serializeEvidenceFinding,
  subjectDispositionMap,
  upsertDisposition,
} from './evidence-store.mjs'
import { startGateExecution } from './gates.mjs'
import { evidenceSourceForFinding, readRiskFindingSource } from './evidence-source.mjs'

const MAX_SYNC_MRS = 100
const REQUEST_TIMEOUT_MS = 20_000

function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'GitLab 地址不能为空')
  let url
  try {
    url = new URL(raw.trim())
  } catch {
    throw new HttpError(400, 'GitLab 地址不是有效 URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new HttpError(400, 'GitLab 地址仅支持 http:// 或 https://')
  }
  if (url.username || url.password) {
    throw new HttpError(400, '请勿在 URL 中嵌入用户名或密码，令牌通过独立输入框配置')
  }
  url.search = ''
  url.hash = ''
  let pathname = url.pathname.replace(/\/+$/, '')
  if (pathname.endsWith('/api/v4')) pathname = pathname.slice(0, -7)
  return `${url.origin}${pathname}`
}

function normalizeUser(user) {
  if (!user || typeof user !== 'object') return null
  return {
    id: Number(user.id),
    username: user.username || '',
    name: user.name || user.username || '',
    avatarUrl: user.avatar_url || user.avatarUrl || null,
    webUrl: user.web_url || user.webUrl || null,
  }
}

function isCurrentUserRelated(detail, approvals, userId) {
  const id = Number(userId)
  if (!Number.isInteger(id)) return false
  if (Number(detail.author?.id) === id) return true
  const assigned = [
    ...(Array.isArray(detail.assignees) ? detail.assignees : []),
    detail.assignee,
  ].filter(Boolean)
  if (assigned.some((user) => Number(user.id) === id)) return true
  if (
    Array.isArray(detail.reviewers) &&
    detail.reviewers.some((user) => Number(user.id) === id)
  ) {
    return true
  }
  if (approvals?.user_can_approve === true || approvals?.user_has_approved === true) {
    return true
  }
  if (detail.user_can_approve === true || detail.user_has_approved === true) return true
  return false
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return []
  return labels
    .map((label) =>
      typeof label === 'string'
        ? { name: label, color: null, description: null }
        : {
            name: String(label?.name ?? ''),
            color: label?.color ?? null,
            description: label?.description ?? null,
          },
    )
    .filter((label) => label.name)
}

function inferSafetyLevel(labels) {
  const text = labels.map((label) => label.name).join(' ')
  const asil = /\basil[\s:_-]*([A-D])\b/i.exec(text)
  if (asil) return `ASIL-${asil[1].toUpperCase()}`
  const sil = /\bsil[\s:_-]*([1-4])\b/i.exec(text)
  if (sil) return `SIL-${sil[1]}`
  if (/\b(?:qa|non[- ]?safety)\b/i.test(text)) return 'QA'
  return null
}

function normalizePipeline(pipeline) {
  if (!pipeline || typeof pipeline !== 'object') return null
  return {
    id: pipeline.id ?? null,
    status: pipeline.status || null,
    ref: pipeline.ref || null,
    sha: pipeline.sha || null,
    webUrl: pipeline.web_url || pipeline.webUrl || null,
  }
}

function errorFromGitLab(status, payload, fallback) {
  const message =
    typeof payload === 'string'
      ? payload
      : payload?.message
        ? typeof payload.message === 'string'
          ? payload.message
          : JSON.stringify(payload.message)
        : payload?.error || fallback
  if (status === 401) {
    return new HttpError(
      401,
      'GitLab 令牌无效或认证失败，请确认令牌未过期且被实例或网关接受',
    )
  }
  if (status === 403) {
    return new HttpError(403, `GitLab 权限不足：${message}。请为令牌授予 api scope 并确认项目权限`)
  }
  if (status === 404) return new HttpError(404, `GitLab 资源不存在：${message}`)
  if (status === 429) return new HttpError(429, `GitLab 请求过于频繁：${message}`)
  return new HttpError(status >= 400 && status < 500 ? status : 502, `GitLab API 失败：${message}`)
}

function authHeaders(auth) {
  if (!auth || typeof auth.value !== 'string' || !auth.value) {
    throw new HttpError(500, 'GitLab 访问令牌不可用，请重新录入令牌')
  }
  if (auth.scheme === 'bearer') {
    return { Authorization: `Bearer ${auth.value}` }
  }
  return { 'PRIVATE-TOKEN': auth.value }
}

function networkFailure(error) {
  const cause = error?.cause
  const code = cause?.code || error?.code || ''
  const detail = cause?.message || error?.message || String(error)
  const hints = {
    ENOTFOUND: '域名无法解析，请检查地址、DNS 或 VPN',
    ECONNREFUSED: '连接被拒绝，请确认端口、HTTPS、VPN 或本机代理是否可用',
    ETIMEDOUT: '连接超时，请确认内网/VPN 或代理是否可达',
    SELF_SIGNED_CERT_IN_CHAIN: 'TLS 证书不受信任，请为 Node 配置内部 CA',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS 证书不受信任，请为 Node 配置内部 CA',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS 证书链不完整，请为 Node 配置内部 CA',
    CERT_HAS_EXPIRED: 'TLS 证书已过期',
  }
  const hint = hints[code] || '请检查网络、VPN、系统代理和证书'
  return `${hint}${code ? `（${code}：${detail}）` : `（${detail}）`}`
}

async function requestGitLab(baseUrl, auth, endpoint, options = {}) {
  const { method = 'GET', query, body } = options
  const url = new URL(`${baseUrl}/api/v4${endpoint}`)
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value))
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...authHeaders(auth),
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    const reason =
      error.name === 'AbortError'
        ? `请求超时（${REQUEST_TIMEOUT_MS / 1000}s）`
        : networkFailure(error)
    throw new HttpError(502, `无法连接 GitLab：${reason}`)
  }
  clearTimeout(timer)
  const contentType = response.headers.get('content-type') || ''
  let payload
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null)
  } else {
    payload = await response.text().catch(() => '')
  }
  if (!response.ok) {
    throw errorFromGitLab(response.status, payload, response.statusText)
  }
  return { data: payload, headers: response.headers }
}

async function requestPaged(baseUrl, auth, endpoint, query = {}, maxPages = 10) {
  const output = []
  let page = 1
  for (let index = 0; index < maxPages; index += 1) {
    const response = await requestGitLab(baseUrl, auth, endpoint, {
      query: { ...query, per_page: 100, page },
    })
    if (!Array.isArray(response.data)) {
      throw new HttpError(502, `GitLab 分页接口返回了非数组：${endpoint}`)
    }
    output.push(...response.data)
    const next = response.headers.get('x-next-page')
    if (!next) break
    const nextPage = Number(next)
    if (!Number.isInteger(nextPage) || nextPage <= page) break
    page = nextPage
  }
  return output
}

function sanitizeConnection(row) {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    gitlabUserId: row.gitlab_user_id,
    username: row.username,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    lastSyncAt: row.last_sync_at,
    lastSyncError: row.last_sync_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    openMrCount: row.open_mr_count ?? 0,
    pendingApprovalCount: row.pending_approval_count ?? 0,
    authScheme: row.auth_scheme || 'private-token',
    hasWriteToken: Boolean(row.token_cipher),
  }
}

function parsePatch(diff, row) {
  const hunks = []
  let current = null
  let oldLine = 0
  let newLine = 0
  for (const rawLine of String(diff || '').split(/\r?\n/)) {
    if (rawLine.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(rawLine)
      if (!match) continue
      oldLine = Number(match[1])
      newLine = Number(match[2])
      current = {
        header: rawLine,
        section: match[3].trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      }
      hunks.push(current)
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('\\')) continue
    if (rawLine.startsWith('+')) {
      current.lines.push({ kind: 'add', old: null, new: newLine++, code: rawLine.slice(1) })
      continue
    }
    if (rawLine.startsWith('-')) {
      current.lines.push({ kind: 'del', old: oldLine++, new: null, code: rawLine.slice(1) })
      continue
    }
    current.lines.push({
      kind: 'context',
      old: oldLine++,
      new: newLine++,
      code: rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine,
    })
  }
  let additions = 0
  let deletions = 0
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') additions += 1
      if (line.kind === 'del') deletions += 1
    }
  }
  const binary =
    !hunks.length &&
    (!String(diff || '').trim() ||
      /Binary files .* differ/.test(row.diff ?? '') ||
      Boolean(row.generated_file))
  return {
    id: row.id,
    oldPath: row.old_path,
    newPath: row.new_path,
    path: row.new_path || row.old_path,
    status: row.new_file
      ? 'added'
      : row.deleted_file
        ? 'deleted'
        : row.renamed_file
          ? 'renamed'
          : 'modified',
    glyph: row.new_file ? 'A' : row.deleted_file ? 'D' : row.renamed_file ? 'R' : 'M',
    newFile: Boolean(row.new_file),
    renamedFile: Boolean(row.renamed_file),
    deletedFile: Boolean(row.deleted_file),
    generatedFile: Boolean(row.generated_file),
    binary,
    language: languageFor(row.new_path || row.old_path),
    additions,
    deletions,
    hunks,
    rawDiff: row.diff || '',
  }
}

function languageFor(filePath) {
  const name = path.basename(String(filePath || '')).toLowerCase()
  const ext = path.extname(name)
  if (name === 'makefile' || ext === '.mk') return 'make'
  if (['.c', '.cc', '.cpp', '.cxx'].includes(ext)) return 'c'
  if (['.h', '.hh', '.hpp', '.hxx'].includes(ext)) return 'header'
  if (['.s', '.asm'].includes(ext)) return 'asm'
  if (['.v', '.sv', '.vhd', '.vhdl'].includes(ext)) return 'hdl'
  if (['.md', '.txt'].includes(ext)) return 'text'
  return 'text'
}

function normalizeGitLabNote(note) {
  return {
    id: note.id,
    type: note.type || null,
    body: note.body || '',
    system: Boolean(note.system),
    resolvable: Boolean(note.resolvable),
    resolved: Boolean(note.resolved),
    resolvedBy: normalizeUser(note.resolved_by),
    position: note.position || null,
    author: normalizeUser(note.author),
    createdAt: note.created_at || null,
    updatedAt: note.updated_at || null,
    noteableType: note.noteable_type || null,
    confidential: Boolean(note.confidential),
  }
}

function normalizeDiscussion(discussion) {
  const notes = Array.isArray(discussion.notes)
    ? discussion.notes.map(normalizeGitLabNote)
    : []
  const positionNote = notes.find((note) => note.position)
  const resolvableNote = notes.find((note) => note.resolvable)
  return {
    id: String(discussion.id),
    individualNote: Boolean(discussion.individual_note),
    resolvable: Boolean(resolvableNote),
    resolved: Boolean(resolvableNote?.resolved),
    position: positionNote?.position || null,
    notes,
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

export function createGitLabService({ db, dataRoot, artifactRoot, secretKey }) {
  const activeRiskAnalyses = new Set()
  const evidenceArtifactRoot = path.resolve(artifactRoot ?? path.join(dataRoot, 'artifacts'))

  function getConnectionRow(id, ownerId, includeToken = true) {
    const row = db.prepare('SELECT * FROM gitlab_connections WHERE id = ?').get(Number(id))
    if (!row || row.created_by !== ownerId) throw new HttpError(404, 'GitLab 连接不存在')
    return row
  }

  function tokenFor(row) {
    try {
      return decryptSecret(
        { cipher: row.token_cipher, iv: row.token_iv, tag: row.token_tag },
        secretKey,
      )
    } catch {
      throw new HttpError(500, '无法解密 GitLab 令牌，请检查 STACKGATE_SECRET_KEY 或重新录入令牌')
    }
  }

  function authForConnection(row) {
    return {
      value: tokenFor(row),
      scheme: row.auth_scheme === 'bearer' ? 'bearer' : 'private-token',
    }
  }

  async function fetchGitLabUser(baseUrl, auth) {
    const result = await requestGitLab(baseUrl, auth, '/user')
    const user = normalizeUser(result.data)
    if (!user || !Number.isInteger(user.id)) {
      throw new HttpError(502, 'GitLab /user 未返回有效用户')
    }
    return user
  }

  async function verifyGitLabUser(baseUrl, token) {
    const failures = []
    for (const scheme of ['private-token', 'bearer']) {
      try {
        const user = await fetchGitLabUser(baseUrl, { value: token, scheme })
        return { user, scheme }
      } catch (error) {
        if (error.statusCode !== 401 && error.statusCode !== 403) throw error
        failures.push({ scheme, status: error.statusCode })
      }
    }
    const detail = failures
      .map((item) => `${item.scheme === 'bearer' ? 'Bearer' : 'PRIVATE-TOKEN'} 返回 ${item.status}`)
      .join('，')
    const status = failures.some((item) => item.status === 401) ? 401 : 403
    throw new HttpError(
      status,
      `GitLab 令牌无效或认证失败（${detail}）：请确认令牌具有 api scope 并被实例或网关接受`,
    )
  }

  function connectionSummary(row) {
    const counts = db
      .prepare(
        `
        SELECT
          SUM(CASE WHEN state = 'opened' AND remote_missing = 0 THEN 1 ELSE 0 END) AS open_mr_count,
          SUM(CASE WHEN state = 'opened' AND remote_missing = 0 AND user_approved = 0 THEN 1 ELSE 0 END) AS pending_approval_count
        FROM gitlab_mrs WHERE connection_id = ?
      `,
      )
      .get(row.id)
    return sanitizeConnection({
      ...row,
      open_mr_count: Number(counts.open_mr_count) || 0,
      pending_approval_count: Number(counts.pending_approval_count) || 0,
    })
  }

  async function createConnection(ownerId, body) {
    const baseUrl = normalizeBaseUrl(body.baseUrl)
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (token.length < 8) throw new HttpError(400, '访问令牌不能为空或格式过短')
    const name = String(body.name || '').trim().slice(0, 80) || new URL(baseUrl).hostname
    const { user, scheme } = await verifyGitLabUser(baseUrl, token)
    const existing = db
      .prepare('SELECT * FROM gitlab_connections WHERE base_url = ? AND gitlab_user_id = ?')
      .get(baseUrl, user.id)
    if (existing && existing.created_by !== ownerId) {
      throw new HttpError(409, '该 GitLab 用户已在此工作区绑定连接')
    }
    const encrypted = encryptSecret(token, secretKey)
    const timestamp = nowIso()
    let id
    transaction(db, () => {
      if (existing) {
        id = existing.id
        db.prepare(
          `
          UPDATE gitlab_connections SET name = ?, token_cipher = ?, token_iv = ?, token_tag = ?,
            auth_scheme = ?, username = ?, display_name = ?, avatar_url = ?, last_sync_error = NULL, updated_at = ?
          WHERE id = ?
        `,
        ).run(
          name,
          encrypted.cipher,
          encrypted.iv,
          encrypted.tag,
          scheme,
          user.username,
          user.name,
          user.avatarUrl,
          timestamp,
          id,
        )
      } else {
        const result = db
          .prepare(
            `
            INSERT INTO gitlab_connections (
              name, base_url, token_cipher, token_iv, token_tag, auth_scheme, gitlab_user_id,
              username, display_name, avatar_url, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            name,
            baseUrl,
            encrypted.cipher,
            encrypted.iv,
            encrypted.tag,
            scheme,
            user.id,
            user.username,
            user.name,
            user.avatarUrl,
            ownerId,
            timestamp,
            timestamp,
          )
        id = Number(result.lastInsertRowid)
      }
      audit(db, {
        actorId: ownerId,
        action: existing ? 'gitlab.connection.updated' : 'gitlab.connection.created',
        entityType: 'gitlab_connection',
        entityId: id,
        detail: { baseUrl, gitlabUserId: user.id, username: user.username },
      })
    })
    return connectionSummary(getConnectionRow(id, ownerId))
  }

  async function updateConnection(ownerId, id, body) {
    const row = getConnectionRow(id, ownerId)
    const baseUrl =
      body.baseUrl !== undefined ? normalizeBaseUrl(body.baseUrl) : row.base_url
    const token =
      typeof body.token === 'string' && body.token.trim()
        ? body.token.trim()
        : tokenFor(row)
    if (token.length < 8) throw new HttpError(400, '访问令牌不能为空或格式过短')
    const name = String(body.name ?? row.name).trim().slice(0, 80) || row.name
    const { user, scheme } = await verifyGitLabUser(baseUrl, token)
    const conflict = db
      .prepare(
        'SELECT id FROM gitlab_connections WHERE base_url = ? AND gitlab_user_id = ? AND id <> ?',
      )
      .get(baseUrl, user.id, row.id)
    if (conflict) throw new HttpError(409, '目标 GitLab 账户已被其他连接绑定')
    const encrypted = encryptSecret(token, secretKey)
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare(
        `
        UPDATE gitlab_connections SET name = ?, base_url = ?, token_cipher = ?, token_iv = ?,
          token_tag = ?, auth_scheme = ?, gitlab_user_id = ?, username = ?, display_name = ?, avatar_url = ?,
          updated_at = ? WHERE id = ?
      `,
      ).run(
        name,
        baseUrl,
        encrypted.cipher,
        encrypted.iv,
        encrypted.tag,
        scheme,
        user.id,
        user.username,
        user.name,
        user.avatarUrl,
        timestamp,
        row.id,
      )
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.connection.updated',
        entityType: 'gitlab_connection',
        entityId: row.id,
        detail: { baseUrl, gitlabUserId: user.id, tokenRotated: Boolean(body.token?.trim()) },
      })
    })
    return connectionSummary(getConnectionRow(row.id, ownerId))
  }

  function listConnections(ownerId) {
    return db
      .prepare(
        'SELECT * FROM gitlab_connections WHERE created_by = ? ORDER BY updated_at DESC, id DESC',
      )
      .all(ownerId)
      .map(connectionSummary)
  }

  function confirmedProjectsForMr(mrId) {
    return db
      .prepare(
        `
        SELECT p.id, p.name, p.domain, p.location, p.is_remote_clone, p.settings_json,
               m.is_primary, m.sort_order, m.revision, m.confirmed_at,
               u.display_name AS confirmed_by_name
        FROM gitlab_mr_projects m
        JOIN projects p ON p.id = m.project_id
        LEFT JOIN users u ON u.id = m.confirmed_by
        WHERE m.mr_id = ?
        ORDER BY m.sort_order ASC, m.project_id ASC
      `,
      )
      .all(Number(mrId))
  }

  function serializeProjectMapping(row) {
    return {
      projectId: row.id,
      name: row.name,
      domain: row.domain,
      location: row.location,
      primary: Boolean(row.is_primary),
      sortOrder: row.sort_order,
      revision: row.revision || '',
      confirmedAt: row.confirmed_at,
      confirmedByName: row.confirmed_by_name || '',
    }
  }

  async function projectSuggestions(mr, confirmedIds) {
    const projects = db
      .prepare(
        'SELECT id, name, domain, location, default_branch, settings_json FROM projects ORDER BY id',
      )
      .all()
    const mrText = `${mr.title || ''} ${mr.description || ''}`
    const suggestions = []
    for (const project of projects) {
      const remote = await git(project.location, ['remote', 'get-url', 'origin'])
      const remoteUrl = remote.code === 0 ? remote.stdout.trim() : ''
      const match = scoreProjectSuggestion({
        mrProjectPath: mr.projectPath || mr.project_path,
        mrText,
        project,
        remoteUrl,
      })
      suggestions.push({
        projectId: project.id,
        name: project.name,
        domain: project.domain,
        location: project.location,
        defaultBranch: project.default_branch,
        score: match.score,
        recommended: match.score >= 55,
        reasons: match.reasons,
        selected: confirmedIds.has(project.id),
      })
    }
    return suggestions.sort(
      (left, right) => right.score - left.score || left.name.localeCompare(right.name),
    )
  }

  function decorateFindings(findings, dispositions) {
    return (findings || []).map((finding) => ({
      ...finding,
      disposition: dispositions.get(finding.fingerprint) || null,
    }))
  }

  function serializeRiskAnalysis(row, mrRow, currentSubject) {
    if (!row) return null
    const result = parseJson(row.result_json, {})
    const storedInput = parseJson(row.input_json, {})
    const dispositions = subjectDispositionMap(db, 'gitlab_mr', mrRow.id)
    let fresh = true
    let staleReason = null
    if (row.head_sha !== mrRow.sha) {
      fresh = false
      staleReason = `MR 已从 ${row.head_sha.slice(0, 10)} 更新到 ${String(mrRow.sha).slice(0, 10)}`
    } else if (row.subject_hash !== currentSubject.hash) {
      fresh = false
      if (
        row.diff_hash !== currentSubject.input.diffHash ||
        storedInput.baseSha !== currentSubject.input.baseSha ||
        storedInput.startSha !== currentSubject.input.startSha ||
        storedInput.mergeBaseSha !== currentSubject.input.mergeBaseSha ||
        storedInput.targetBranch !== currentSubject.input.targetBranch
      ) {
        staleReason = 'MR 基线或 Diff 已变化，需要重新分析'
      } else if (row.mapping_hash !== currentSubject.input.mappingHash) {
        staleReason = '本地项目映射或仓库修订已变化，需要重新分析'
      } else if (
        JSON.stringify(storedInput.effectiveSettings) !==
        JSON.stringify(currentSubject.input.effectiveSettings)
      ) {
        staleReason = '项目风险策略已变化，需要重新分析'
      } else if (row.analyzer_version !== currentSubject.input.analyzerVersion) {
        staleReason = '风险规则版本已更新，需要重新分析'
      } else if (
        JSON.stringify(storedInput.repositories) !==
        JSON.stringify(currentSubject.input.repositories)
      ) {
        staleReason = '本地仓库提交或可用状态已变化，需要重新分析'
      } else {
        staleReason = '分析输入已变化，需要重新分析'
      }
    }
    return {
      id: row.id,
      mrId: row.mr_id,
      subjectHash: row.subject_hash,
      headSha: row.head_sha,
      mappingHash: row.mapping_hash,
      diffHash: row.diff_hash,
      analyzerVersion: row.analyzer_version,
      input: storedInput,
      analyzedAt: row.updated_at,
      analyzedBy: row.created_by,
      fresh,
      staleReason,
      ...result,
      topFindings: decorateFindings(result.topFindings, dispositions),
      files: (result.files || []).map((file) => ({
        ...file,
        findings: decorateFindings(file.findings, dispositions),
      })),
    }
  }

  function mrEvidencePolicy(mr) {
    const policyLevel = mr.safetyLevel || 'QA'
    const policy = db.prepare('SELECT * FROM policies WHERE level = ?').get(policyLevel)
    if (!policy) throw new HttpError(400, `MR 安全等级 ${policyLevel} 没有可用策略`)
    return { policyLevel, policy }
  }

  function evidenceTargetContextFor(
    mr,
    mappings,
    repositories,
    policyInfo = null,
  ) {
    if (mappings.length === 0) return null
    const resolvedPolicy = policyInfo || mrEvidencePolicy(mr)
    const primary = mappings.find((item) => item.is_primary) || mappings[0]
    const settings = normalizeProjectSettings(parseJson(primary.settings_json, {}))
    return gitlabTargetContext({
      subjectId: mr.id,
      primaryProjectId: primary.id,
      headSha: mr.sha || mr.headSha,
      mergeBaseSha: mr.mergeBaseSha,
      baseSha: mr.baseSha,
      startSha: mr.startSha,
      sourceBranch: mr.sourceBranch,
      targetBranch: mr.targetBranch,
      policyLevel: resolvedPolicy.policyLevel,
      policy: resolvedPolicy.policy,
      diffHash: riskDiffFingerprint(mr),
      mappingHash: mappingHash(mappings),
      mappings,
      repositories,
      settings,
    })
  }

  function subjectEvidenceFor(mr, mappings, repositories) {
    const context = evidenceTargetContextFor(mr, mappings, repositories)
    return getSubjectEvidence(db, {
      subjectKind: 'gitlab_mr',
      subjectId: mr.id,
      currentContextHash: context?.contextHash || '',
    })
  }

  async function getMrRisk(ownerId, mrId) {
    const row = getOwnedMrRow(ownerId, mrId)
    const mr = getMr(ownerId, row.id)
    const mappings = confirmedProjectsForMr(row.id)
    const confirmedIds = new Set(mappings.map((item) => item.id))
    const repositories = await inspectRiskRepositories(mr, mappings)
    const currentInput = riskSubjectInput({ mr, projects: mappings, repositories })
    const currentSubject = {
      input: currentInput,
      hash: riskSubjectHash(currentInput),
    }
    const analysisRows = db
      .prepare(
        `
        SELECT * FROM gitlab_risk_analyses
        WHERE mr_id = ?
        ORDER BY CASE WHEN subject_hash = ? THEN 0 ELSE 1 END, updated_at DESC, id DESC
        LIMIT 1
      `,
      )
      .all(row.id, currentSubject.hash)
    return {
      mrId: row.id,
      currentHeadSha: mr.sha,
      mapping: {
        confirmed: mappings.length > 0,
        projects: mappings.map(serializeProjectMapping),
      },
      suggestions: await projectSuggestions(mr, confirmedIds),
      analysis: serializeRiskAnalysis(analysisRows[0], mr, currentSubject),
      evidence: subjectEvidenceFor(mr, mappings, repositories),
    }
  }

  async function confirmMrProjects(ownerId, mrId, body) {
    const mr = getOwnedMrRow(ownerId, mrId)
    let requested
    if (Array.isArray(body.projects)) {
      requested = body.projects.map((item, index) => {
        if (!item || typeof item !== 'object') {
          throw new HttpError(400, `projects[${index}] 必须是对象`)
        }
        if (!Number.isInteger(item.projectId) || item.projectId <= 0) {
          throw new HttpError(400, `projects[${index}].projectId 必须是正整数`)
        }
        if (item.revision !== undefined && typeof item.revision !== 'string') {
          throw new HttpError(400, `projects[${index}].revision 必须是字符串`)
        }
        return {
          projectId: item.projectId,
          revision: String(item.revision || '').trim(),
        }
      })
    } else if (Array.isArray(body.projectIds)) {
      requested = body.projectIds.map((projectId, index) => {
        if (!Number.isInteger(projectId) || projectId <= 0) {
          throw new HttpError(400, `projectIds[${index}] 必须是正整数`)
        }
        return { projectId, revision: '' }
      })
    } else {
      throw new HttpError(400, '必须提供 projects 对象数组或 projectIds 数组')
    }
    if (requested.length > 10) throw new HttpError(400, '一个 MR 最多确认 10 个本地项目')
    if (new Set(requested.map((item) => item.projectId)).size !== requested.length) {
      throw new HttpError(400, '本地项目映射包含重复项目')
    }
    const projects = []
    for (let index = 0; index < requested.length; index += 1) {
      const item = requested[index]
      const project = db
        .prepare('SELECT id, name, location FROM projects WHERE id = ?')
        .get(item.projectId)
      if (!project) throw new HttpError(400, `本地项目 ${item.projectId} 不存在`)
      let revision = ''
      if (index === 0) {
        revision = mr.sha || ''
      } else {
        if (!item.revision) {
          throw new HttpError(
            400,
            `关联项目“${project.name}”必须填写用于本次分析的提交 SHA 或本地可解析引用`,
          )
        }
        try {
          revision = await resolveCommit(project.location, item.revision)
        } catch (error) {
          throw new HttpError(
            400,
            `关联项目“${project.name}”无法解析修订 ${item.revision}：${error.message}`,
          )
        }
      }
      projects.push({
        projectId: project.id,
        name: project.name,
        revision,
      })
    }
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare('DELETE FROM gitlab_mr_projects WHERE mr_id = ?').run(mr.id)
      const insert = db.prepare(
        `
        INSERT INTO gitlab_mr_projects (
          mr_id, project_id, is_primary, sort_order, revision, confirmed_by, confirmed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      )
      projects.forEach((project, index) => {
        insert.run(
          mr.id,
          project.projectId,
          index === 0 ? 1 : 0,
          index,
          project.revision,
          ownerId,
          timestamp,
        )
      })
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.mr.projects.confirmed',
        entityType: 'gitlab_mr',
        entityId: mr.id,
        detail: {
          projects: projects.map((project) => ({
            projectId: project.projectId,
            revision: project.revision,
          })),
        },
      })
    })
    return getMrRisk(ownerId, mr.id)
  }

  async function analyzeMrRisk(ownerId, mrId) {
    const mrRow = getOwnedMrRow(ownerId, mrId)
    if (activeRiskAnalyses.has(mrRow.id)) {
      throw new HttpError(409, '该 MR 正在分析，请等待当前分析结束')
    }
    activeRiskAnalyses.add(mrRow.id)
    try {
      const projects = confirmedProjectsForMr(mrRow.id)
      if (projects.length === 0) {
        throw new HttpError(400, '请先确认至少一个本地项目映射，再开始分析')
      }
      if (!mrRow.sha) throw new HttpError(409, 'MR 缺少 head SHA，无法绑定风险分析')
      const mr = getMr(ownerId, mrRow.id)
      const repositories = await inspectRiskRepositories(mr, projects)
      const input = riskSubjectInput({ mr, projects, repositories })
      const subjectHash = riskSubjectHash(input)
      const result = await analyzeGitlabRisk({ mr, projects, repositories })

      const latestMr = getMr(ownerId, mrRow.id)
      const latestProjects = confirmedProjectsForMr(mrRow.id)
      const latestRepositories = await inspectRiskRepositories(latestMr, latestProjects)
      const latestInput = riskSubjectInput({
        mr: latestMr,
        projects: latestProjects,
        repositories: latestRepositories,
      })
      if (riskSubjectHash(latestInput) !== subjectHash) {
        throw new HttpError(409, '分析期间 MR、映射或本地仓库状态已变化，请重新分析')
      }

      const timestamp = nowIso()
      let analysisId = 0
      transaction(db, () => {
        const currentMr = getMr(ownerId, mrRow.id)
        const currentProjects = confirmedProjectsForMr(mrRow.id)
        const currentDatabaseInput = riskDatabaseInput({
          mr: currentMr,
          projects: currentProjects,
        })
        const startedDatabaseInput = riskDatabaseInput({ mr, projects })
        if (JSON.stringify(currentDatabaseInput) !== JSON.stringify(startedDatabaseInput)) {
          throw new HttpError(409, '写入前 MR、Diff、映射或策略已变化，请重新分析')
        }
        db.prepare(
          `
          INSERT INTO gitlab_risk_analyses (
            mr_id, subject_hash, head_sha, diff_hash, mapping_hash,
            analyzer_version, input_json, result_json, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(mr_id, subject_hash) DO UPDATE SET
            head_sha = excluded.head_sha,
            diff_hash = excluded.diff_hash,
            mapping_hash = excluded.mapping_hash,
            analyzer_version = excluded.analyzer_version,
            input_json = excluded.input_json,
            result_json = excluded.result_json,
            created_by = excluded.created_by,
            updated_at = excluded.updated_at
        `,
        ).run(
          mrRow.id,
          subjectHash,
          mr.sha,
          input.diffHash,
          input.mappingHash,
          input.analyzerVersion,
          JSON.stringify(input),
          JSON.stringify(result),
          ownerId,
          timestamp,
          timestamp,
        )
        analysisId = db
          .prepare(
            'SELECT id FROM gitlab_risk_analyses WHERE mr_id = ? AND subject_hash = ?',
          )
          .get(mrRow.id, subjectHash).id
        const fingerprints = [
          ...(result.topFindings || []),
          ...(result.files || []).flatMap((file) => file.findings || []),
        ]
          .map((finding) => finding.fingerprint)
          .filter(Boolean)
        const reopened = reopenFixedDispositions(db, {
          subjectKind: 'gitlab_mr',
          subjectId: mrRow.id,
          fingerprints: new Set(fingerprints),
          timestamp,
        })
        audit(db, {
          actorId: ownerId,
          action: 'gitlab.risk.analyzed',
          entityType: 'gitlab_mr',
          entityId: mrRow.id,
          detail: {
            analysisId,
            subjectHash,
            headSha: mr.sha,
            diffHash: input.diffHash,
            analyzerVersion: input.analyzerVersion,
            projectIds: projects.map((item) => Number(item.id)),
            summary: result.summary,
            reopened,
          },
        })
      })
      return getMrRisk(ownerId, mrRow.id)
    } finally {
      activeRiskAnalyses.delete(mrRow.id)
    }
  }

  async function refreshMrRepositories(ownerId, mrId) {
    const mrRow = getOwnedMrRow(ownerId, mrId)
    if (activeRiskAnalyses.has(mrRow.id)) {
      throw new HttpError(409, '该 MR 正在分析，请等待当前分析结束')
    }
    const projects = confirmedProjectsForMr(mrRow.id)
    if (projects.length === 0) {
      throw new HttpError(400, '请先确认至少一个本地项目映射，再刷新仓库')
    }
    const refresh = []
    for (const project of projects) {
      let result
      try {
        result = await refreshRepository(project.location, Boolean(project.is_remote_clone))
      } catch (error) {
        throw new HttpError(400, `刷新项目“${project.name}”失败：${error.message}`)
      }
      refresh.push({
        projectId: Number(project.id),
        name: project.name,
        refreshed: Boolean(result.refreshed),
        output: result.output || '',
      })
      audit(db, {
        actorId: ownerId,
        action: 'project.refreshed',
        entityType: 'project',
        entityId: project.id,
        detail: { ...result, mrId: mrRow.id },
      })
    }
    const risk = await analyzeMrRisk(ownerId, mrId)
    return { risk, refresh }
  }

  async function decideMrRiskFinding(ownerId, mrId, analysisId, fingerprint, body) {
    const row = getOwnedMrRow(ownerId, mrId)
    const mr = getMr(ownerId, row.id)
    const analysis = db
      .prepare('SELECT * FROM gitlab_risk_analyses WHERE id = ? AND mr_id = ?')
      .get(Number(analysisId), row.id)
    if (!analysis) throw new HttpError(404, '风险分析不存在')
    const mappings = confirmedProjectsForMr(row.id)
    const repositories = await inspectRiskRepositories(mr, mappings)
    const currentSubjectHash = riskSubjectHash(
      riskSubjectInput({ mr, projects: mappings, repositories }),
    )
    if (analysis.subject_hash !== currentSubjectHash) {
      throw new HttpError(409, '该风险分析已过期，请先重新分析当前提交')
    }
    const status = String(body.status || '')
    if (!['confirmed', 'dismissed', 'fixed', 'reopened'].includes(status)) {
      throw new HttpError(400, '处置状态必须为 confirmed、dismissed、fixed 或 reopened')
    }
    const note = String(body.note || '').trim()
    if (note.length > 1000) throw new HttpError(400, '处置说明不能超过 1000 字符')
    if (status === 'dismissed' && !note) {
      throw new HttpError(400, '驳回风险发现时必须填写理由')
    }
    const result = parseJson(analysis.result_json, {})
    const findings = [
      ...(result.topFindings || []),
      ...(result.files || []).flatMap((file) => file.findings || []),
    ]
    if (!findings.some((item) => item.fingerprint === fingerprint)) {
      throw new HttpError(404, '风险发现不存在')
    }
    transaction(db, () => {
      upsertDisposition(db, {
        subjectKind: 'gitlab_mr',
        subjectId: row.id,
        fingerprint,
        status,
        note,
        actorId: ownerId,
      })
      audit(db, {
        actorId: ownerId,
        action: `gitlab.risk.finding.${status}`,
        entityType: 'gitlab_mr',
        entityId: row.id,
        detail: { analysisId: analysis.id, fingerprint, note },
      })
    })
    return getMrRisk(ownerId, row.id)
  }

  async function getMrRiskFindingSource(ownerId, mrId, analysisId, fingerprint) {
    const id = Number(analysisId)
    if (!Number.isInteger(id) || id <= 0) {
      throw new HttpError(400, 'analysisId 必须是正整数')
    }
    const key = String(fingerprint || '').trim()
    if (!/^[0-9a-f]{64}$/i.test(key)) {
      throw new HttpError(400, '风险发现指纹必须是 64 位十六进制摘要')
    }
    const row = getOwnedMrRow(ownerId, mrId)
    const analysis = db
      .prepare('SELECT * FROM gitlab_risk_analyses WHERE id = ? AND mr_id = ?')
      .get(id, row.id)
    if (!analysis) throw new HttpError(404, '风险分析不存在')
    const result = parseJson(analysis.result_json, {})
    const findings = [
      ...(result.files || []).flatMap((file) => file.findings || []),
      ...(result.topFindings || []),
    ]
    const finding = findings.find((item) => item?.fingerprint === key)
    if (!finding) throw new HttpError(404, '风险发现不存在')
    const input = parseJson(analysis.input_json, {})
    const file = (result.files || []).find((item) =>
      (item.findings || []).some((entry) => entry?.fingerprint === key),
    )
    const useRemovedSide =
      Boolean(file?.oldPath) &&
      (file?.status === 'deleted' ||
        (Number(file?.additions || 0) === 0 && Number(file?.deletions || 0) > 0))
    const readFilePath = useRemovedSide ? String(file.oldPath) : finding.filePath
    const readStartSha = useRemovedSide ? String(input.startSha || '').trim() : ''
    const storedRepositories =
      Array.isArray(result.repositories) && result.repositories.length > 0
        ? result.repositories
        : input.repositories || []
    const repositories = storedRepositories
      .map((item) => {
        const projectId = Number(item.id)
        const project =
          Number.isInteger(projectId) && projectId > 0
            ? db.prepare('SELECT name, location FROM projects WHERE id = ?').get(projectId)
            : null
        return {
          id: projectId,
          name: project?.name || item.name || '',
          location: project?.location || item.location || '',
          filePath: readFilePath,
          commit: useRemovedSide
            ? readStartSha
            : item.headSha || item.resolvedRevision || '',
        }
      })
      .filter((item) => item.id > 0 && item.location)
    const source = await readRiskFindingSource({ finding, repositories })
    return {
      analysisId: analysis.id,
      fingerprint: key,
      ...source,
    }
  }

  function deleteConnection(ownerId, id) {
    const row = getConnectionRow(id, ownerId)
    transaction(db, () => {
      const mrIds = db
        .prepare('SELECT id FROM gitlab_mrs WHERE connection_id = ?')
        .all(row.id)
      for (const item of mrIds) {
        deleteSubjectEvidence(db, { subjectKind: 'gitlab_mr', subjectId: item.id })
      }
      db.prepare('DELETE FROM gitlab_connections WHERE id = ?').run(row.id)
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.connection.deleted',
        entityType: 'gitlab_connection',
        entityId: row.id,
        detail: { baseUrl: row.base_url, username: row.username },
      })
    })
  }

  async function syncConnection(ownerId, id) {
    const connection = getConnectionRow(id, ownerId)
    const auth = authForConnection(connection)
    const gitlabUser = await fetchGitLabUser(connection.base_url, auth)
    const collected = new Map()
    const warnings = []
    const addItems = (items) => {
      for (const item of items) {
        if (!item?.id || collected.has(item.id)) continue
        collected.set(item.id, { raw: item })
      }
    }

    let globalListFailed = false
    try {
      addItems(
        await requestPaged(connection.base_url, auth, '/merge_requests', {
          scope: 'all',
          state: 'opened',
          order_by: 'updated_at',
          sort: 'desc',
        }),
      )
    } catch (error) {
      if (error.statusCode !== 403) throw error
      globalListFailed = true
      warnings.push('无法查询全部开放 MR，仅同步指定给我和由我创建的 MR')
    }
    try {
      addItems(
        await requestPaged(connection.base_url, auth, '/merge_requests', {
          scope: 'assigned_to_me',
          state: 'opened',
          order_by: 'updated_at',
          sort: 'desc',
        }),
        'assigned_to_me',
      )
    } catch (error) {
      if (error.statusCode !== 403) throw error
      warnings.push('assigned_to_me 查询返回 403')
    }
    try {
      addItems(
        await requestPaged(connection.base_url, auth, '/merge_requests', {
          scope: 'created_by_me',
          state: 'opened',
          order_by: 'updated_at',
          sort: 'desc',
        }),
        'created_by_me',
      )
    } catch (error) {
      if (error.statusCode !== 403) throw error
      warnings.push('created_by_me 查询返回 403')
    }

    if (collected.size === 0 && globalListFailed) {
      const error = new HttpError(502, `GitLab 同步失败：${warnings.join('；')}`)
      db.prepare(
        'UPDATE gitlab_connections SET last_sync_error = ?, updated_at = ? WHERE id = ?',
      ).run(error.message, nowIso(), connection.id)
      throw error
    }

    const items = Array.from(collected.values())
      .sort(
        (left, right) =>
          new Date(right.raw.updated_at || 0).getTime() -
          new Date(left.raw.updated_at || 0).getTime(),
      )
      .slice(0, MAX_SYNC_MRS)
    let failures = 0
    let skipped = 0
    const syncedIds = await mapLimit(items, 4, async ({ raw }) => {
      try {
        const mrId = await syncMrInternal(
          connection,
          auth,
          raw.project_id,
          raw.iid,
          raw,
          { requireQueueAccess: true },
        )
        if (!mrId) skipped += 1
        return mrId
      } catch (error) {
        failures += 1
        warnings.push(`!${raw.iid}: ${error.message}`)
        return null
      }
    })
    const okIds = syncedIds.filter(Boolean)
    const syncedSet = new Set(okIds)
    const discovered = items.length - skipped
    const known = db
      .prepare(
        "SELECT id FROM gitlab_mrs WHERE connection_id = ? AND state = 'opened' AND remote_missing = 0",
      )
      .all(connection.id)
    const syncTimestamp = nowIso()
    transaction(db, () => {
      for (const row of known) {
        if (!syncedSet.has(row.id)) {
          db.prepare('UPDATE gitlab_mrs SET remote_missing = 1 WHERE id = ?').run(row.id)
        }
      }
      for (const mrId of okIds) {
        db.prepare('UPDATE gitlab_mrs SET remote_missing = 0 WHERE id = ?').run(mrId)
      }
      db.prepare(
        `
        UPDATE gitlab_connections SET gitlab_user_id = ?, username = ?, display_name = ?,
          avatar_url = ?, last_sync_at = ?, last_sync_error = ?, updated_at = ? WHERE id = ?
      `,
      ).run(
        gitlabUser.id,
        gitlabUser.username,
        gitlabUser.name,
        gitlabUser.avatarUrl,
        syncTimestamp,
        warnings.length ? warnings.slice(0, 5).join('；').slice(0, 1000) : null,
        syncTimestamp,
        connection.id,
      )
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.synced',
        entityType: 'gitlab_connection',
        entityId: connection.id,
        detail: {
          candidates: items.length,
          discovered,
          skipped,
          synced: okIds.length,
          failures,
          warnings: warnings.slice(0, 10),
        },
      })
    })
    return {
      connection: connectionSummary(getConnectionRow(connection.id, ownerId)),
      discovered,
      synced: okIds.length,
      failures,
      warnings,
    }
  }

  async function syncMrInternal(
    connection,
    auth,
    projectId,
    iid,
    seedRaw = null,
    options = {},
  ) {
    const base = `/projects/${projectId}/merge_requests/${iid}`
    const detail = (
      await requestGitLab(connection.base_url, auth, base)
    ).data
    if (!detail || typeof detail !== 'object') {
      throw new HttpError(502, `GitLab 未返回 MR !${iid} 详情`)
    }
    const optional = async (endpoint, query, transform = (value) => value) => {
      try {
        const response = await requestGitLab(connection.base_url, auth, endpoint, { query })
        return transform(response.data)
      } catch (error) {
        if (error.statusCode === 401) throw error
        return null
      }
    }
    const [gitlabProject, approvals] = await Promise.all([
      optional(`/projects/${projectId}`),
      optional(`${base}/approvals`),
    ])
    if (
      options.requireQueueAccess &&
      !isCurrentUserRelated(detail, approvals, connection.gitlab_user_id) &&
      detail.user?.can_merge !== true
    ) {
      return null
    }
    let diffs
    try {
      const responses = await requestPaged(connection.base_url, auth, `${base}/diffs`, {}, 10)
      // 该 endpoint 直接返回变更文件数组
      diffs = responses
    } catch (error) {
      if (error.statusCode === 401) throw error
      const changes = await optional(`${base}/changes`, { access_raw_diffs: true })
      if (Array.isArray(changes)) diffs = changes
      else if (Array.isArray(changes?.changes)) diffs = changes.changes
      else throw error
    }
    const discussions = await requestPaged(
      connection.base_url,
      auth,
      `${base}/discussions`,
      {},
      20,
    ).catch((error) => {
      if (error.statusCode === 401) throw error
      return []
    })
    const refs = detail.diff_refs || {}
    const sha = refs.head_sha || detail.sha || seedRaw?.sha || ''
    const mergeBaseSha =
      refs.base_sha || detail.base_sha || seedRaw?.diff_refs?.base_sha || null
    const startSha =
      refs.start_sha || detail.start_sha || seedRaw?.diff_refs?.start_sha || null
    const labels = normalizeLabels(detail.labels || seedRaw?.labels)
    const author = normalizeUser(detail.author || seedRaw?.author)
    const reviewers = (detail.reviewers || seedRaw?.reviewers || [])
      .map(normalizeUser)
      .filter(Boolean)
    const assignees = (detail.assignees || seedRaw?.assignees || [])
      .map(normalizeUser)
      .filter(Boolean)
    const merged = { ...seedRaw, ...detail }
    const approvedByRaw =
      approvals?.approved_by ||
      detail.approved_by ||
      seedRaw?.approved_by ||
      []
    const approvedBy = approvedByRaw
      .map((item) => normalizeUser(item?.user || item))
      .filter((item) => item && Number.isInteger(item.id))
    const approvalsRequired =
      approvals?.approvals_required ??
      detail.approvals_required ??
      seedRaw?.approvals_required ??
      null
    const approvalsLeft =
      approvals?.approvals_left ?? detail.approvals_left ?? seedRaw?.approvals_left ?? null
    const userApproved = Boolean(
      approvals?.user_has_approved ??
        detail.user_has_approved ??
        approvedBy.some((user) => user.id === Number(connection.gitlab_user_id)),
    )
    const userCanApprove = Boolean(
      approvals?.user_can_approve ??
        detail.user_can_approve ??
        seedRaw?.user_can_approve ??
        (detail.state === 'opened' && !userApproved),
    )
    const pipeline = normalizePipeline(detail.head_pipeline || detail.pipeline || seedRaw?.pipeline)
    const webUrl =
      detail.web_url ||
      seedRaw?.web_url ||
      `${connection.base_url}/${detail.references?.full?.split('!')[0] || ''}/-/merge_requests/${iid}`
    const projectPath =
      gitlabProject?.path_with_namespace ||
      detail.references?.full?.split('!')[0] ||
      seedRaw?.references?.full?.split('!')[0] ||
      String(detail.project_id || projectId)
    const normalizedDiscussions = (discussions || []).map(normalizeDiscussion)
    const timestamp = nowIso()
    let rowId
    transaction(db, () => {
      db.prepare(
        `
        INSERT INTO gitlab_mrs (
          connection_id, project_id, project_path, iid, title, description, state, draft,
          web_url, author_json, source_branch, target_branch, sha, merge_base_sha, start_sha,
          merge_status, detailed_merge_status, has_conflicts, blocking_discussions_resolved,
          reviewers_json, assignees_json, labels_json, pipeline_json, approvals_required,
          approvals_left, approved_by_json, user_can_approve, user_approved, user_notes_count,
          created_at_gitlab, updated_at_gitlab, synced_at, remote_missing, raw_json
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, 0, ?
        )
        ON CONFLICT(connection_id, project_id, iid) DO UPDATE SET
          project_path = excluded.project_path, title = excluded.title,
          description = excluded.description, state = excluded.state, draft = excluded.draft,
          web_url = excluded.web_url, author_json = excluded.author_json,
          source_branch = excluded.source_branch, target_branch = excluded.target_branch,
          sha = excluded.sha, merge_base_sha = excluded.merge_base_sha,
          start_sha = excluded.start_sha, merge_status = excluded.merge_status,
          detailed_merge_status = excluded.detailed_merge_status,
          has_conflicts = excluded.has_conflicts,
          blocking_discussions_resolved = excluded.blocking_discussions_resolved,
          reviewers_json = excluded.reviewers_json, assignees_json = excluded.assignees_json,
          labels_json = excluded.labels_json, pipeline_json = excluded.pipeline_json,
          approvals_required = excluded.approvals_required,
          approvals_left = excluded.approvals_left, approved_by_json = excluded.approved_by_json,
          user_can_approve = excluded.user_can_approve, user_approved = excluded.user_approved,
          user_notes_count = excluded.user_notes_count,
          created_at_gitlab = excluded.created_at_gitlab,
          updated_at_gitlab = excluded.updated_at_gitlab, synced_at = excluded.synced_at,
          remote_missing = 0, raw_json = excluded.raw_json
      `,
      ).run(
        connection.id,
        Number(projectId),
        projectPath,
        Number(iid),
        detail.title || seedRaw?.title || `MR !${iid}`,
        detail.description || seedRaw?.description || '',
        detail.state || seedRaw?.state || 'opened',
        detail.draft || detail.work_in_progress ? 1 : 0,
        webUrl,
        JSON.stringify(author || {}),
        detail.source_branch || seedRaw?.source_branch || '',
        detail.target_branch || seedRaw?.target_branch || '',
        sha,
        mergeBaseSha,
        startSha,
        detail.merge_status || seedRaw?.merge_status || null,
        detail.detailed_merge_status || seedRaw?.detailed_merge_status || null,
        detail.has_conflicts || seedRaw?.has_conflicts ? 1 : 0,
        detail.blocking_discussions_resolved === undefined
          ? null
          : detail.blocking_discussions_resolved
            ? 1
            : 0,
        JSON.stringify(reviewers),
        JSON.stringify(assignees),
        JSON.stringify(labels),
        pipeline ? JSON.stringify(pipeline) : null,
        approvalsRequired,
        approvalsLeft,
        JSON.stringify(approvedBy),
        userCanApprove ? 1 : 0,
        userApproved ? 1 : 0,
        Number(detail.user_notes_count ?? seedRaw?.user_notes_count ?? 0),
        detail.created_at || seedRaw?.created_at || null,
        detail.updated_at || seedRaw?.updated_at || null,
        timestamp,
        JSON.stringify(merged),
      )
      rowId = db
        .prepare('SELECT id FROM gitlab_mrs WHERE connection_id = ? AND project_id = ? AND iid = ?')
        .get(connection.id, Number(projectId), Number(iid)).id
      db.prepare('DELETE FROM gitlab_diffs WHERE mr_id = ?').run(rowId)
      const insertDiff = db.prepare(
        `
        INSERT INTO gitlab_diffs (
          mr_id, old_path, new_path, new_file, renamed_file, deleted_file, generated_file,
          a_mode, b_mode, diff, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      for (const file of diffs || []) {
        insertDiff.run(
          rowId,
          String(file.old_path ?? file.new_path ?? ''),
          String(file.new_path ?? file.old_path ?? ''),
          file.new_file ? 1 : 0,
          file.renamed_file ? 1 : 0,
          file.deleted_file ? 1 : 0,
          file.generated_file ? 1 : 0,
          file.a_mode || null,
          file.b_mode || null,
          file.diff || '',
          timestamp,
        )
      }
      db.prepare('DELETE FROM gitlab_discussions WHERE mr_id = ?').run(rowId)
      const insertDiscussion = db.prepare(
        `
        INSERT INTO gitlab_discussions (
          mr_id, discussion_id, individual_note, resolved, resolvable, notes_json,
          position_json, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      for (const discussion of normalizedDiscussions) {
        insertDiscussion.run(
          rowId,
          discussion.id,
          discussion.individualNote ? 1 : 0,
          discussion.resolved ? 1 : 0,
          discussion.resolvable ? 1 : 0,
          JSON.stringify(discussion.notes),
          discussion.position ? JSON.stringify(discussion.position) : null,
          timestamp,
        )
      }
    })
    return rowId
  }

  async function syncMr(ownerId, mrId) {
    const mr = getOwnedMrRow(ownerId, mrId)
    const connection = getConnectionRow(mr.connection_id, ownerId)
    const auth = authForConnection(connection)
    const id = await syncMrInternal(connection, auth, mr.project_id, mr.iid)
    transaction(db, () => {
      db.prepare(
        'UPDATE gitlab_connections SET last_sync_at = ?, last_sync_error = NULL, updated_at = ? WHERE id = ?',
      ).run(nowIso(), nowIso(), connection.id)
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.mr.synced',
        entityType: 'gitlab_mr',
        entityId: id,
        detail: { connectionId: connection.id, projectId: mr.project_id, iid: mr.iid },
      })
    })
    return getMr(ownerId, id)
  }

  function getOwnedMrRow(ownerId, mrId) {
    const row = db
      .prepare(
        `
        SELECT m.*, c.name AS connection_name, c.base_url, c.created_by, c.gitlab_user_id, c.username,
               c.display_name, c.token_cipher, c.token_iv, c.token_tag
        FROM gitlab_mrs m JOIN gitlab_connections c ON c.id = m.connection_id
        WHERE m.id = ? AND c.created_by = ?
      `,
      )
      .get(Number(mrId), ownerId)
    if (!row) throw new HttpError(404, 'GitLab 评审不存在或无权访问')
    return row
  }

  function serializeMrSummary(row, discussionCounts) {
    const labels = parseJson(row.labels_json, [])
    const counts = discussionCounts.get(row.id) || {
      totalDiscussions: 0,
      unresolvedDiscussions: 0,
    }
    return {
      id: row.id,
      connectionId: row.connection_id,
      connectionName: row.connection_name || row.connection?.name || '',
      baseUrl: row.base_url,
      gitlabUserId: row.gitlab_user_id,
      projectId: row.project_id,
      projectPath: row.project_path,
      iid: row.iid,
      title: row.title,
      description: row.description,
      state: row.state,
      draft: Boolean(row.draft),
      webUrl: row.web_url,
      author: parseJson(row.author_json, {}),
      sourceBranch: row.source_branch,
      targetBranch: row.target_branch,
      sha: row.sha,
      mergeStatus: row.merge_status,
      detailedMergeStatus: row.detailed_merge_status,
      hasConflicts: Boolean(row.has_conflicts),
      blockingDiscussionsResolved:
        row.blocking_discussions_resolved === null
          ? null
          : Boolean(row.blocking_discussions_resolved),
      reviewers: parseJson(row.reviewers_json, []),
      assignees: parseJson(row.assignees_json, []),
      labels,
      safetyLevel: inferSafetyLevel(labels),
      pipeline: parseJson(row.pipeline_json, null),
      approvalsRequired: row.approvals_required,
      approvalsLeft: row.approvals_left,
      approvedBy: parseJson(row.approved_by_json, []),
      userCanApprove: Boolean(row.user_can_approve),
      userApproved: Boolean(row.user_approved),
      userNotesCount: row.user_notes_count,
      createdAtGitlab: row.created_at_gitlab,
      updatedAtGitlab: row.updated_at_gitlab,
      syncedAt: row.synced_at,
      remoteMissing: Boolean(row.remote_missing),
      ...counts,
    }
  }

  function listMrs(ownerId, options = {}) {
    const conditions = ['c.created_by = ?']
    const args = [ownerId]
    if (options.connectionId) {
      conditions.push('m.connection_id = ?')
      args.push(Number(options.connectionId))
    }
    if (!options.includeMissing) conditions.push('m.remote_missing = 0')
    if (options.state && options.state !== 'all') {
      conditions.push('m.state = ?')
      args.push(options.state)
    }
    const rows = db
      .prepare(
        `
        SELECT m.*, c.name AS connection_name, c.base_url, c.gitlab_user_id
        FROM gitlab_mrs m JOIN gitlab_connections c ON c.id = m.connection_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY COALESCE(m.updated_at_gitlab, m.synced_at) DESC, m.id DESC
      `,
      )
      .all(...args)
    const counts = new Map()
    if (rows.length > 0) {
      const mrIds = new Set(rows.map((row) => row.id))
      const discussionRows = db
        .prepare(
          `
          SELECT d.mr_id, d.resolved, d.resolvable, d.notes_json
          FROM gitlab_discussions d JOIN gitlab_mrs m ON m.id = d.mr_id
          JOIN gitlab_connections c ON c.id = m.connection_id
          WHERE c.created_by = ?
        `,
        )
        .all(ownerId)
      for (const item of discussionRows) {
        if (!mrIds.has(item.mr_id)) continue
        const notes = parseJson(item.notes_json, [])
        if (!notes.some((note) => !note.system)) continue
        const current = counts.get(item.mr_id) || {
          totalDiscussions: 0,
          unresolvedDiscussions: 0,
        }
        current.totalDiscussions += 1
        if (item.resolvable && !item.resolved) current.unresolvedDiscussions += 1
        counts.set(item.mr_id, current)
      }
    }
    return rows.map((row) => serializeMrSummary(row, counts))
  }

  function getMr(ownerId, mrId) {
    const row = getOwnedMrRow(ownerId, mrId)
    const counts = new Map()
    const summaries = new Map([[row.id, row]])
    const summary = serializeMrSummary(row, counts)
    const diffs = db
      .prepare('SELECT * FROM gitlab_diffs WHERE mr_id = ? ORDER BY id')
      .all(row.id)
      .map((diffRow) => parsePatch(diffRow.diff, diffRow))
    const discussions = db
      .prepare(
        'SELECT * FROM gitlab_discussions WHERE mr_id = ? ORDER BY rowid DESC',
      )
      .all(row.id)
      .map((discussion) => {
        const notes = parseJson(discussion.notes_json, [])
        return {
          id: discussion.discussion_id,
          individualNote: Boolean(discussion.individual_note),
          resolved: Boolean(discussion.resolved),
          resolvable: Boolean(discussion.resolvable),
          position: parseJson(discussion.position_json, null),
          notes: notes.map((note) => ({
            ...note,
            author: note.author,
          })),
          filePath:
            parseJson(discussion.position_json, null)?.new_path ||
            parseJson(discussion.position_json, null)?.old_path ||
            null,
          line:
            parseJson(discussion.position_json, null)?.new_line ??
            parseJson(discussion.position_json, null)?.old_line ??
            null,
        }
      })
      .filter((discussion) => discussion.notes.some((note) => !note.system))
    const totalAdditions = diffs.reduce((sum, file) => sum + file.additions, 0)
    const totalDeletions = diffs.reduce((sum, file) => sum + file.deletions, 0)
    return {
      ...summary,
      ...{
        baseSha: row.merge_base_sha,
        headSha: row.sha,
        startSha: row.start_sha,
        mergeBaseSha: row.merge_base_sha,
        diff: {
          baseCommit: row.merge_base_sha,
          sourceCommit: row.sha,
          totalAdditions,
          totalDeletions,
          files: diffs,
        },
        discussions,
        canWrite: true,
        raw: {
          detailedMergeStatus: row.detailed_merge_status,
          mergeStatus: row.merge_status,
        },
      },
    }
  }

  async function apiForMr(ownerId, mrId) {
    const mr = getOwnedMrRow(ownerId, mrId)
    const connection = getConnectionRow(mr.connection_id, ownerId)
    const auth = authForConnection(connection)
    return { mr, connection, auth }
  }

  async function runMutation(ownerId, mrId, method, endpoint, body, auditAction, detail = {}) {
    const { mr, connection, auth } = await apiForMr(ownerId, mrId)
    const projectId = mr.project_id
    const iid = mr.iid
    const path = `/projects/${projectId}/merge_requests/${iid}${endpoint}`
    await requestGitLab(connection.base_url, auth, path, { method, body })
    const id = await syncMrInternal(connection, auth, projectId, iid)
    transaction(db, () => {
      audit(db, {
        actorId: ownerId,
        action: auditAction,
        entityType: 'gitlab_mr',
        entityId: id,
        detail: {
          connectionId: connection.id,
          projectId,
          iid,
          gitlabDiscussionId: detail.discussionId ?? null,
        },
      })
    })
    return getMr(ownerId, id)
  }

  async function createDiscussion(ownerId, mrId, body) {
    const { mr, connection, auth } = await apiForMr(ownerId, mrId)
    const text = String(body.body ?? '').trim()
    if (!text) throw new HttpError(400, '评论内容不能为空')
    if (text.length > 10000) throw new HttpError(400, '评论内容不能超过 10000 字符')
    const filePath = String(body.filePath ?? '')
    const diff = db
      .prepare(
        'SELECT * FROM gitlab_diffs WHERE mr_id = ? AND (new_path = ? OR old_path = ?) LIMIT 1',
      )
      .get(mr.id, filePath, filePath)
    if (!diff) throw new HttpError(400, '评论文件不在当前 MR 差异中，请先同步最新变更')
    const side = ['new', 'old', 'context'].includes(body.side) ? body.side : 'new'
    const line = Number(body.line)
    const oldLine = Number(body.oldLine)
    if (!Number.isInteger(line) || line < 1) throw new HttpError(400, '必须提供有效行号')
    if (side === 'context' && (!Number.isInteger(oldLine) || oldLine < 1)) {
      throw new HttpError(400, '上下文行需要同时提供 oldLine 与 line')
    }
    if (!mr.merge_base_sha || !mr.sha || !mr.start_sha) {
      throw new HttpError(409, 'MR 缺少 GitLab diff_refs（base/head/start SHA），请同步最新版本后再评论')
    }
    const position = {
      position_type: 'text',
      base_sha: mr.merge_base_sha,
      head_sha: mr.sha,
      start_sha: mr.start_sha,
      old_path: diff.old_path,
      new_path: diff.new_path,
    }
    if (side === 'new') position.new_line = line
    else if (side === 'old') position.old_line = line
    else {
      position.old_line = oldLine
      position.new_line = line
    }
    await requestGitLab(
      connection.base_url,
      auth,
      `/projects/${mr.project_id}/merge_requests/${mr.iid}/discussions`,
      { method: 'POST', body: { body: text, position } },
    )
    const id = await syncMrInternal(connection, auth, mr.project_id, mr.iid)
    transaction(db, () => {
      audit(db, {
        actorId: ownerId,
        action: 'gitlab.discussion.created',
        entityType: 'gitlab_mr',
        entityId: id,
        detail: { projectId: mr.project_id, iid: mr.iid, filePath, line, side },
      })
    })
    return getMr(ownerId, id)
  }

  async function replyDiscussion(ownerId, mrId, body) {
    const discussionId = String(body.discussionId ?? '').trim()
    const text = String(body.body ?? '').trim()
    if (!discussionId) throw new HttpError(400, '缺少 discussionId')
    if (!text || text.length > 10000) throw new HttpError(400, '回复内容必须为 1–10000 字符')
    return runMutation(
      ownerId,
      mrId,
      'POST',
      `/discussions/${encodeURIComponent(discussionId)}/notes`,
      { body: text },
      'gitlab.discussion.replied',
      { discussionId },
    )
  }

  async function resolveDiscussion(ownerId, mrId, body) {
    const discussionId = String(body.discussionId ?? '').trim()
    if (!discussionId) throw new HttpError(400, '缺少 discussionId')
    return runMutation(
      ownerId,
      mrId,
      'PUT',
      `/discussions/${encodeURIComponent(discussionId)}`,
      { resolved: Boolean(body.resolved) },
      body.resolved ? 'gitlab.discussion.resolved' : 'gitlab.discussion.reopened',
      { discussionId },
    )
  }

  async function addNote(ownerId, mrId, body) {
    const text = String(body.body ?? '').trim()
    if (!text || text.length > 10000) throw new HttpError(400, '评论内容必须为 1–10000 字符')
    return runMutation(
      ownerId,
      mrId,
      'POST',
      '/notes',
      { body: text },
      'gitlab.note.created',
    )
  }

  async function approve(ownerId, mrId, approved) {
    const { mr } = await apiForMr(ownerId, mrId)
    if (approved && !mr.sha) throw new HttpError(409, 'MR 缺少 head SHA，无法批准')
    return runMutation(
      ownerId,
      mrId,
      'POST',
      approved ? '/approve' : '/unapprove',
      approved ? { sha: mr.sha } : {},
      approved ? 'gitlab.approved' : 'gitlab.unapproved',
    )
  }

  async function getMrEvidence(ownerId, mrId) {
    const row = getOwnedMrRow(ownerId, mrId)
    const mr = getMr(ownerId, row.id)
    const mappings = confirmedProjectsForMr(row.id)
    const repositories = await inspectRiskRepositories(mr, mappings)
    return {
      mrId: row.id,
      currentHeadSha: mr.sha,
      mapping: {
        confirmed: mappings.length > 0,
        projects: mappings.map(serializeProjectMapping),
      },
      evidence: subjectEvidenceFor(mr, mappings, repositories),
    }
  }

  function getMrEvidenceFindings(ownerId, mrId, kind, options = {}) {
    if (!EVIDENCE_KINDS.includes(kind)) {
      throw new HttpError(400, `未知门禁类型：${kind}`)
    }
    const row = getOwnedMrRow(ownerId, mrId)
    const runId = Number(options.runId)
    if (!Number.isInteger(runId) || runId <= 0) {
      throw new HttpError(400, 'runId 必须是正整数')
    }
    const offset = Number(options.offset ?? 0)
    if (!Number.isInteger(offset) || offset < 0) {
      throw new HttpError(400, 'offset 必须是非负整数')
    }
    const limit = Number(options.limit ?? EVIDENCE_FINDINGS_EMBEDDED_LIMIT)
    if (!Number.isInteger(limit) || limit < 1 || limit > EVIDENCE_FINDINGS_MAX_PAGE_SIZE) {
      throw new HttpError(400, `limit 必须是 1-${EVIDENCE_FINDINGS_MAX_PAGE_SIZE} 的整数`)
    }
    const run = db
      .prepare(
        `
        SELECT * FROM evidence_runs
        WHERE id = ? AND subject_kind = 'gitlab_mr' AND subject_id = ? AND gate_kind = ?
      `,
      )
      .get(runId, row.id, kind)
    if (!run) throw new HttpError(404, '门禁证据运行不存在')
    const page = findingsPageForRun(db, run.id, { offset, limit })
    const dispositions = subjectDispositionMap(db, 'gitlab_mr', row.id)
    return {
      runId: run.id,
      kind,
      targetContextHash: run.target_context_hash || '',
      findings: page.rows.map((finding) =>
        serializeEvidenceFinding(finding, dispositions.get(finding.fingerprint) || null),
      ),
      findingsTotal: page.counts.total,
      findingCounts: page.counts,
      findingsWindow: {
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
      },
    }
  }

  async function getMrEvidenceFindingSource(ownerId, mrId, findingId) {
    const id = Number(findingId)
    if (!Number.isInteger(id) || id <= 0) {
      throw new HttpError(400, 'findingId 必须是正整数')
    }
    const row = getOwnedMrRow(ownerId, mrId)
    const finding = db
      .prepare(
        `
        SELECT f.*,
               gt.project_id AS target_project_id,
               gt.source_commit AS target_source_commit
        FROM evidence_findings f
        JOIN evidence_runs er ON er.id = f.run_id
        JOIN gate_targets gt ON gt.id = er.target_id
        WHERE f.id = ?
          AND f.subject_kind = 'gitlab_mr'
          AND f.subject_id = ?
          AND er.subject_kind = 'gitlab_mr'
          AND er.subject_id = ?
          AND gt.subject_kind = 'gitlab_mr'
          AND gt.subject_id = ?
      `,
      )
      .get(id, row.id, row.id, row.id)
    if (!finding) throw new HttpError(404, '门禁证据发现不存在')
    return evidenceSourceForFinding(db, finding)
  }

  async function startMrEvidence(ownerId, mrId, kind) {
    if (!EVIDENCE_KINDS.includes(kind)) {
      throw new HttpError(400, `未知门禁类型：${kind}`)
    }
    const row = getOwnedMrRow(ownerId, mrId)
    const mr = getMr(ownerId, row.id)
    if (!mr.sha) throw new HttpError(409, 'MR 缺少 head SHA，无法绑定门禁证据')
    const mappings = confirmedProjectsForMr(row.id)
    if (mappings.length === 0) {
      throw new HttpError(400, '请先确认至少一个本地项目映射，再运行门禁取证')
    }
    const repositories = await inspectRiskRepositories(mr, mappings)
    const primary = mappings.find((item) => item.is_primary) || mappings[0]
    const primaryRepository = repositories.find(
      (item) => Number(item.id) === Number(primary.id),
    )
    if (!primaryRepository?.readable) {
      throw new HttpError(409, `主项目“${primary.name}”的本地仓库不可用，无法运行门禁取证`)
    }
    if (!primaryRepository.commitPresent) {
      throw new HttpError(
        409,
        `主项目“${primary.name}”的本地仓库缺少 MR 当前提交，请管理员刷新仓库后重试`,
      )
    }
    const policyInfo = mrEvidencePolicy(mr)
    const context = evidenceTargetContextFor(mr, mappings, repositories, policyInfo)
    const target = ensureGateTarget(db, context)
    const primaryProject = db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(Number(primary.id))
    if (!primaryProject) throw new HttpError(404, '本地主项目不存在')
    const started = startGateExecution({
      db,
      artifactRoot: evidenceArtifactRoot,
      target,
      project: primaryProject,
      policy: policyInfo.policy,
      kind,
      actorId: ownerId,
      diffProvider: async () => ({
        baseCommit: mr.mergeBaseSha || mr.baseSha || '',
        sourceCommit: mr.sha || mr.headSha,
        files: mr.diff?.files || [],
      }),
    })
    return {
      ...started,
      mrId: row.id,
      evidence: subjectEvidenceFor(mr, mappings, repositories),
    }
  }

  function getMrEvidenceArtifact(ownerId, mrId, artifactId) {
    const row = getOwnedMrRow(ownerId, mrId)
    const artifact = db
      .prepare(
        `
        SELECT * FROM evidence_artifacts
        WHERE id = ? AND subject_kind = 'gitlab_mr' AND subject_id = ?
      `,
      )
      .get(Number(artifactId), row.id)
    if (!artifact) throw new HttpError(404, '证据产物不存在')
    return artifact
  }

  async function decideMrEvidenceFinding(ownerId, mrId, fingerprint, body) {
    const row = getOwnedMrRow(ownerId, mrId)
    const exists = db
      .prepare(
        `
        SELECT 1 FROM evidence_findings
        WHERE subject_kind = 'gitlab_mr' AND subject_id = ? AND fingerprint = ?
        LIMIT 1
      `,
      )
      .get(row.id, fingerprint)
    if (!exists) throw new HttpError(404, '门禁证据发现不存在')
    const mr = getMr(ownerId, row.id)
    const mappings = confirmedProjectsForMr(row.id)
    if (mappings.length === 0) {
      throw new HttpError(409, '尚未确认本地项目映射，请重新运行门禁取证后再处置')
    }
    const repositories = await inspectRiskRepositories(mr, mappings)
    const context = evidenceTargetContextFor(mr, mappings, repositories)
    const currentFingerprints = currentEvidenceFingerprints(db, {
      subjectKind: 'gitlab_mr',
      subjectId: row.id,
      currentContextHash: context.contextHash,
    })
    if (!currentFingerprints.has(fingerprint)) {
      throw new HttpError(409, '该证据发现不属于当前有效的门禁证据，请重新运行对应门禁后再处置')
    }
    const currentRunIds = new Set(
      currentEvidenceRuns(db, {
        subjectKind: 'gitlab_mr',
        subjectId: row.id,
        currentContextHash: context.contextHash,
      }).map((item) => item.id),
    )
    const evidenceFinding = db
      .prepare(
        `
        SELECT f.*,
               gt.project_id AS target_project_id,
               gt.source_commit AS target_source_commit,
               gt.context_hash AS target_context_hash
        FROM evidence_findings f
        JOIN evidence_runs er ON er.id = f.run_id
        JOIN gate_targets gt ON gt.id = er.target_id
        WHERE f.subject_kind = 'gitlab_mr' AND f.subject_id = ? AND f.fingerprint = ?
        ORDER BY f.id DESC
      `,
      )
      .all(row.id, fingerprint)
      .find((item) => currentRunIds.has(item.run_id))
    if (!evidenceFinding) {
      throw new HttpError(409, '该证据发现不属于当前有效的门禁证据，请重新运行对应门禁后再处置')
    }
    const source = await evidenceSourceForFinding(db, evidenceFinding)
    const evidenceReference = {
      runId: evidenceFinding.run_id,
      contextHash: evidenceFinding.target_context_hash || '',
      sourceCommit: evidenceFinding.target_source_commit || '',
      snippetSha256: source.snippetSha256 || '',
      sourceStatus: source.available ? 'available' : source.reason || 'unavailable',
    }
    const status = String(body.status || '')
    if (!['confirmed', 'dismissed', 'fixed', 'reopened'].includes(status)) {
      throw new HttpError(400, '处置状态必须为 confirmed、dismissed、fixed 或 reopened')
    }
    const note = String(body.note || '').trim()
    if (note.length > 1000) throw new HttpError(400, '处置说明不能超过 1000 字符')
    if (status === 'dismissed' && !note) {
      throw new HttpError(400, '驳回证据发现时必须填写理由')
    }
    transaction(db, () => {
      upsertDisposition(db, {
        subjectKind: 'gitlab_mr',
        subjectId: row.id,
        fingerprint,
        status,
        note,
        actorId: ownerId,
        evidence: evidenceReference,
      })
      audit(db, {
        actorId: ownerId,
        action: `gitlab.evidence.finding.${status}`,
        entityType: 'gitlab_mr',
        entityId: row.id,
        detail: {
          findingId: evidenceFinding.id,
          fingerprint,
          note,
          evidence: evidenceReference,
        },
      })
    })
    return getMrEvidence(ownerId, row.id)
  }

  return {
    createConnection,
    updateConnection,
    listConnections,
    deleteConnection,
    syncConnection,
    syncMr,
    listMrs,
    getMr,
    getMrRisk,
    confirmMrProjects,
    analyzeMrRisk,
    refreshMrRepositories,
    decideMrRiskFinding,
    getMrRiskFindingSource,
    getMrEvidence,
    getMrEvidenceFindings,
    getMrEvidenceFindingSource,
    startMrEvidence,
    getMrEvidenceArtifact,
    decideMrEvidenceFinding,
    createDiscussion,
    replyDiscussion,
    resolveDiscussion,
    addNote,
    approve,
  }
}
