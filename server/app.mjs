import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import {
  audit,
  initDatabase,
  normalizeProjectSettings,
  nowIso,
  parseJson,
  policyRowToJson,
  SAFETY_LEVELS,
  transaction,
  USER_ROLES,
  verifyAuditChain,
} from './db.mjs'
import {
  cloneBareRepository,
  getReviewDiff,
  git,
  HttpError,
  inspectLocalRepository,
  listRepositoryBranches,
  mergeBaseOf,
  refreshRepository,
  resolveCommit,
} from './git.mjs'
import {
  CHECKLIST_TEMPLATE,
  GATE_KINDS,
  GATE_LABELS,
  startGateRun,
} from './gates.mjs'
import {
  artifactsForRun,
  buildReviewTargetContext,
  currentEvidenceRuns,
  findingsForRun,
  latestEvidenceRuns,
  serializeEvidenceFinding,
  subjectDispositionMap,
  upsertDisposition,
} from './evidence-store.mjs'
import { dispositionView } from './evidence.mjs'
import { createGitLabService } from './gitlab.mjs'
import { loadOrCreateSecretKey } from './secrets.mjs'

const COOKIE_NAME = 'stackgate_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const COMMENT_CATEGORIES = ['功能安全', '硬件一致性', '实时性风险', '可移植性']
const COMMENT_SEVERITIES = ['high', 'medium', 'normal']
const REVIEW_ROLE_LABELS = {
  developer: '开发',
  module_owner: '模块负责人',
  fse: '功能安全工程师',
  independent: '独立验证',
  hardware: '硬件工程师',
  admin: '管理员',
}
const loginAttempts = new Map()

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(password, salt, 64).toString('hex')
  return { salt, hash }
}

function verifyPassword(password, salt, expectedHash) {
  const actual = scryptSync(password, salt, 64)
  const expected = Buffer.from(expectedHash, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function parseCookies(header) {
  const cookies = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return cookies
}

function publicUser(row, extra = {}) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    isAdmin: Boolean(row.is_admin),
    roles: parseJson(row.roles_json, []),
    levels: parseJson(row.levels_json, []),
    qualificationExpiry: row.qualification_expiry,
    active: Boolean(row.active),
    createdAt: row.created_at,
    ...extra,
  }
}

function userQualifiedFor(user, level) {
  if (!user.levels?.includes(level)) return false
  if (!user.qualificationExpiry) return false
  return user.qualificationExpiry >= new Date().toISOString().slice(0, 10)
}

function stringValue(value, field, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed.length < min) throw new HttpError(400, `${field} 不能为空`)
  if (trimmed.length > max) throw new HttpError(400, `${field} 不能超过 ${max} 字符`)
  return trimmed
}

function positiveInt(value, field, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new HttpError(400, `${field} 必须是有效非负整数`)
  }
  return number
}

function arrayOfStrings(value, field, allowed = null, max = 50) {
  if (!Array.isArray(value)) throw new HttpError(400, `${field} 必须是数组`)
  const result = Array.from(new Set(value.map((item) => String(item).trim()).filter(Boolean)))
  if (result.length > max) throw new HttpError(400, `${field} 最多 ${max} 项`)
  if (allowed) {
    const invalid = result.filter((item) => !allowed.includes(item))
    if (invalid.length > 0) throw new HttpError(400, `${field} 包含无效值：${invalid.join(', ')}`)
  }
  return result
}

function routePattern(template) {
  const names = []
  const expression = template
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        names.push(part.slice(1))
        return '([^/]+)'
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('/')
  return { regex: new RegExp(`^${expression}$`), names }
}

function addRoute(routes, method, template, handler, options = {}) {
  routes.push({ method, ...routePattern(template), handler, public: Boolean(options.public) })
}

async function readJsonBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {}
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new HttpError(413, '请求体超过 2 MB 限制')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON')
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function sendText(res, status, body, contentType, extraHeaders = {}) {
  if (res.headersSent) return
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function nowSeconds() {
  return new Date().toISOString().slice(0, 10)
}

function resultJson(value, fallback = null) {
  if (!value) return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function slug(value) {
  return String(value)
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

export function createApplication(options = {}) {
  const dataRoot = path.resolve(options.dataRoot ?? process.env.STACKGATE_DATA_DIR ?? 'data')
  const dbPath = options.dbPath ?? process.env.STACKGATE_DB ?? path.join(dataRoot, 'stackgate.db')
  const artifactRoot = path.resolve(options.artifactRoot ?? path.join(dataRoot, 'artifacts'))
  const repoMirrorRoot = path.resolve(options.repoMirrorRoot ?? path.join(dataRoot, 'repos'))
  const staticDir = options.staticDir ? path.resolve(options.staticDir) : null
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  mkdirSync(repoMirrorRoot, { recursive: true })
  const db = initDatabase(dbPath)
  const gitlabService = createGitLabService({
    db,
    dataRoot,
    artifactRoot,
    secretKey: loadOrCreateSecretKey(dataRoot),
  })
  const routes = []

  function sendArtifactDownload(res, artifact) {
    const absolute = path.resolve(artifactRoot, artifact.stored_path)
    if (!absolute.startsWith(artifactRoot + path.sep) || !existsSync(absolute)) {
      throw new HttpError(404, '归档文件不存在')
    }
    const buffer = readFileSync(absolute)
    const filename = encodeURIComponent(artifact.file_name)
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buffer.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
      'X-Content-SHA256': artifact.sha256,
      'Cache-Control': 'no-store',
    })
    res.end(buffer)
  }

  function currentUser(req) {
    const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME]
    if (!cookie) return null
    const tokenHash = sha256(cookie)
    const row = db
      .prepare(
        `
        SELECT u.*, s.expires_at AS session_expires_at
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
      `,
      )
      .get(tokenHash)
    if (!row) return null
    if (row.session_expires_at < nowIso() || !row.active) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
      return null
    }
    return publicUser(row)
  }

  function createSession(userId, res) {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso())
    const token = randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
    db.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(sha256(token), userId, nowIso(), expiresAt)
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    )
  }

  function getUser(userId) {
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId)
    return row ? publicUser(row) : null
  }

  function requireAdmin(ctx) {
    if (!ctx.user?.isAdmin) throw new HttpError(403, '仅管理员可执行此操作')
  }

  function requireProject(id) {
    const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(id))
    if (!row) throw new HttpError(404, '项目不存在')
    return row
  }

  function serializeProject(row) {
    const reviewCount = db
      .prepare('SELECT COUNT(*) AS count FROM reviews WHERE project_id = ?')
      .get(row.id).count
    return {
      id: row.id,
      name: row.name,
      location: row.location,
      isRemoteClone: Boolean(row.is_remote_clone),
      defaultBranch: row.default_branch,
      domain: row.domain,
      settings: normalizeProjectSettings(parseJson(row.settings_json, {})),
      reviewCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function getPolicy(level) {
    const row = db.prepare('SELECT * FROM policies WHERE level = ?').get(level)
    if (!row) throw new HttpError(400, `未知安全等级：${level}`)
    return policyRowToJson(row)
  }

  function reviewRow(id) {
    const row = db
      .prepare(
        `
        SELECT r.*, p.name AS project_name, p.location AS project_location,
               p.settings_json AS project_settings_json, p.domain AS project_domain,
               u.display_name AS author_name, u.username AS author_username
        FROM reviews r
        JOIN projects p ON p.id = r.project_id
        JOIN users u ON u.id = r.author_id
        WHERE r.id = ?
      `,
      )
      .get(Number(id))
    if (!row) throw new HttpError(404, '评审不存在')
    return row
  }

  function serializeFinding(row, disposition = null) {
    const activeExemption =
      disposition?.status === 'exempted' && !disposition.expired ? disposition : null
    return {
      id: row.id,
      reviewId: row.subject_id,
      filePath: row.file_path,
      line: row.line,
      ruleId: row.rule_id,
      category: row.category,
      severity: row.severity,
      message: row.message,
      tool: row.tool,
      fingerprint: row.fingerprint,
      exempted: Boolean(activeExemption),
      exemption: activeExemption
        ? {
            reason: activeExemption.note,
            expiresAt: activeExemption.expiresAt,
            approverId: activeExemption.decidedBy,
          }
        : null,
      disposition,
    }
  }

  function serializeReview(row) {
    const policy = getPolicy(row.safety_level)
    const settings = normalizeProjectSettings(parseJson(row.project_settings_json, {}))
    const reviewers = db
      .prepare(
        `
        SELECT rr.*, u.username, u.display_name, u.roles_json, u.levels_json,
               u.qualification_expiry, u.active
        FROM review_reviewers rr JOIN users u ON u.id = rr.user_id
        WHERE rr.review_id = ?
        ORDER BY CASE rr.review_role
          WHEN 'fse' THEN 1 WHEN 'independent' THEN 2 WHEN 'module_owner' THEN 3
          WHEN 'hardware' THEN 4 ELSE 5 END, rr.assigned_at
      `,
      )
      .all(row.id)
      .map((item) => {
        const user = publicUser(item)
        return {
          userId: item.user_id,
          username: item.username,
          displayName: item.display_name,
          roles: user.roles,
          levels: user.levels,
          qualificationExpiry: item.qualification_expiry,
          qualified: userQualifiedFor(user, row.safety_level),
          reviewRole: item.review_role,
          status: item.status,
          note: item.note,
          decidedAt: item.decided_at,
          assignedAt: item.assigned_at,
        }
      })
    const checklist = db
      .prepare('SELECT * FROM review_checklists WHERE review_id = ? ORDER BY item_id')
      .all(row.id)
      .map((item) => ({
        itemId: item.item_id,
        title: item.title,
        detail: item.detail,
        category: item.category,
        keyItem: Boolean(item.key_item),
        status: item.status,
        updatedBy: item.updated_by,
        updatedAt: item.updated_at,
      }))
    const traceRows = db
      .prepare('SELECT * FROM review_trace WHERE review_id = ? ORDER BY requirement_id, test_case_id')
      .all(row.id)
    const traceRequirements = Array.from(new Set(traceRows.map((item) => item.requirement_id)))
    const traceLinks = traceRows.map((item) => ({
      requirementId: item.requirement_id,
      testCaseId: item.test_case_id,
      createdAt: item.created_at,
    }))
    const traceTests = Array.from(new Set(traceRows.map((item) => item.test_case_id)))
    const traceComplete =
      traceRequirements.length > 0 && traceRequirements.every((req) => traceLinks.some((link) => link.requirementId === req && link.testCaseId))
    const reviewContext = buildReviewTargetContext({
      review: row,
      project: { id: row.project_id, settings_json: row.project_settings_json },
      policy,
    })
    const latestRuns = latestEvidenceRuns(db, 'review', row.id)
    const dispositions = subjectDispositionMap(db, 'review', row.id)
    const runById = new Map(latestRuns.map((run) => [run.id, run]))
    const rawFindings = latestRuns
      .flatMap((run) => findingsForRun(db, run.id))
      .map((finding) => serializeFinding(finding, dispositions.get(finding.fingerprint) || null))
      .sort(
        (left, right) =>
          (left.severity === 'blocking' ? 0 : 1) - (right.severity === 'blocking' ? 0 : 1) ||
          left.filePath.localeCompare(right.filePath) ||
          left.line - right.line,
      )
    const artifactRows = latestRuns
      .flatMap((run) => artifactsForRun(db, run.id))
      .map((artifact) => ({
        ...artifact,
        kind: runById.get(artifact.gateRunId)?.gate_kind || null,
      }))
      .sort((left, right) => right.id - left.id)
    const runs = latestRuns.map((run) => {
      const details = parseJson(run.details_json, {})
      const fresh = run.target_context_hash === reviewContext.contextHash
      const runFindings = findingsForRun(db, run.id).map((finding) =>
        serializeFinding(finding, dispositions.get(finding.fingerprint) || null),
      )
      const unresolved = runFindings.filter(
        (finding) => finding.severity === 'blocking' && !finding.exempted,
      ).length
      let effectiveStatus = fresh
        ? run.status
        : run.status === 'running'
          ? 'running'
          : 'stale'
      let effectiveSummary = fresh
        ? run.summary
        : run.status === 'running'
          ? '正在执行；输入已变化，完成后该证据将标记为过期'
          : `证据已过期，需重新运行（原状态：${run.status}）`
      if (fresh && run.status === 'passed' && unresolved > 0) {
        effectiveStatus = 'failed'
        effectiveSummary = `${unresolved} 项强制发现尚未豁免或修复`
      }
      return {
        id: run.id,
        runId: run.id,
        targetId: run.target_id,
        targetContextHash: run.target_context_hash,
        kind: run.gate_kind,
        label: GATE_LABELS[run.gate_kind] || run.gate_kind,
        status: effectiveStatus,
        recordedStatus: run.status,
        fresh,
        summary: effectiveSummary,
        output: run.output,
        details,
        producer: run.producer || '',
        toolVersion: run.tool_version || '',
        command: run.command || '',
        environmentDigest: run.environment_digest || '',
        rawReportPath: run.raw_report_path || '',
        rawReportSha256: run.raw_report_sha256 || '',
        sourceCommit: run.target_source_commit || '',
        baseCommit: run.target_base_commit || '',
        policyLevel: run.target_policy_level || '',
        policyVersion: run.target_policy_version || '',
        engineVersion: parseJson(run.target_context_json, {}).engineVersion || '',
        staticRulesVersion: parseJson(run.target_context_json, {}).staticRulesVersion || '',
        invokedBy: run.invoked_by,
        startedAt: run.started_at,
        finishedAt: run.finished_at,
        durationMs: run.duration_ms,
        findings: runFindings,
        artifacts: artifactRows.filter((artifact) => artifact.gateRunId === run.id),
      }
    })
    const findings = rawFindings

    const blockers = []
    const hardFailures = []
    const requiredRoles = policy.requiredRoles
    const validApprovals = reviewers.filter(
      (reviewer) =>
        reviewer.status === 'approved' &&
        reviewer.userId !== row.author_id &&
        (!policy.requireQualification || reviewer.qualified),
    )
    for (const reviewer of reviewers) {
      if (reviewer.status === 'changes_requested') {
        hardFailures.push(`${reviewer.displayName} 要求修改：${reviewer.note || '未填写说明'}`)
      }
      if (reviewer.status === 'rejected') {
        hardFailures.push(`${reviewer.displayName} 退回方案：${reviewer.note || '未填写说明'}`)
      }
      if (reviewer.status === 'approved' && policy.requireQualification && !reviewer.qualified) {
        blockers.push(`${reviewer.displayName} 当前资质已不满足 ${row.safety_level}，其批准无效`)
      }
    }
    for (const role of requiredRoles) {
      const approvedForRole = validApprovals.some((reviewer) => reviewer.reviewRole === role)
      if (!approvedForRole) {
        const assigned = reviewers.some((reviewer) => reviewer.reviewRole === role)
        blockers.push(
          assigned
            ? `${REVIEW_ROLE_LABELS[role] || role} 尚未批准`
            : `${REVIEW_ROLE_LABELS[role] || role} 尚未指派`,
        )
      }
    }
    if (validApprovals.length < policy.minApprovers) {
      blockers.push(`有效批准 ${validApprovals.length}/${policy.minApprovers}`)
    }
    const keyIncomplete = checklist.filter((item) => item.keyItem && item.status !== 'pass')
    if (keyIncomplete.length > 0) {
      const message = `${keyIncomplete.length} 项关键检查项未通过`
      if (keyIncomplete.some((item) => item.status === 'risk')) hardFailures.push(message)
      else blockers.push(message)
    }
    if (policy.requireTrace && !traceComplete) {
      if (traceRequirements.length === 0) blockers.push('尚未建立需求与测试追溯关系')
      else blockers.push('存在未绑定测试用例的需求')
    }
    const requiredGateKinds = new Set(['static', ...settings.requiredGates])
    for (const kind of requiredGateKinds) {
      const run = runs.find((item) => item.kind === kind)
      const label = GATE_LABELS[kind] || kind
      if (!run) {
        blockers.push(`${label} 尚未运行`)
      } else if (run.status === 'stale') {
        blockers.push(`${label} 证据已过期，需重新运行`)
      } else if (run.status === 'not_configured') {
        blockers.push(`${label} 尚未配置命令或报告路径`)
      } else if (run.status === 'running') {
        blockers.push(`${label} 正在运行`)
      } else if (run.status !== 'passed') {
        hardFailures.push(`${label}：${run.summary}`)
      }
    }
    for (const run of runs) {
      if (
        !requiredGateKinds.has(run.kind) &&
        ['failed', 'missing_report', 'missing_metrics'].includes(run.status)
      ) {
        hardFailures.push(`${GATE_LABELS[run.kind] || run.kind}：${run.summary}`)
      }
      if (run.status === 'running') {
        blockers.push(`${GATE_LABELS[run.kind] || run.kind} 正在运行`)
      }
    }
    blockers.unshift(...hardFailures)
    const mergeable = blockers.length === 0
    const status = hardFailures.length > 0 ? '阻塞' : mergeable ? '可合并' : '待评审'

    const createdAt = new Date(row.created_at)
    const dueAt = new Date(createdAt.getTime() + policy.slaTotalHours * 3600 * 1000)
    const remainingMs = dueAt.getTime() - Date.now()
    const firstResponseDue = new Date(
      createdAt.getTime() + policy.slaResponseHours * 3600 * 1000,
    )
    const hasResponse = reviewers.some((reviewer) => reviewer.status !== 'pending')
    const commentCount = db
      .prepare('SELECT COUNT(*) AS count FROM comments WHERE review_id = ?')
      .get(row.id).count
    const openComments = db
      .prepare('SELECT COUNT(*) AS count FROM comments WHERE review_id = ? AND resolved = 0')
      .get(row.id).count
    const verificationPending = db
      .prepare(
        'SELECT COUNT(*) AS count FROM comments WHERE review_id = ? AND resolved = 0 AND needs_verification = 1',
      )
      .get(row.id).count
    const priority =
      row.safety_level === 'ASIL-D' || row.safety_level === 'SIL-4'
        ? 'P0'
        : row.safety_level === 'SIL-3'
          ? 'P1'
          : row.safety_level === 'QA'
            ? 'P3'
            : 'P1'

    return {
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      projectDomain: row.project_domain,
      title: row.title,
      description: row.description,
      sourceRef: row.source_ref,
      targetRef: row.target_ref,
      sourceCommit: row.source_commit,
      targetCommit: row.target_commit,
      mergeBase: row.merge_base,
      safetyLevel: row.safety_level,
      domain: row.domain,
      author: {
        id: row.author_id,
        username: row.author_username,
        displayName: row.author_name,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status,
      mergeable,
      blockers: Array.from(new Set(blockers)),
      hardFailures,
      priority,
      policy,
      reviewers,
      approvals: validApprovals.length,
      requiredApprovals: Math.max(policy.requiredRoles.length, policy.minApprovers),
      checklist,
      keyChecklistIncomplete: keyIncomplete.length,
      trace: {
        links: traceLinks,
        requirements: traceRequirements,
        testCases: traceTests,
        complete: traceComplete,
        required: policy.requireTrace,
      },
      gates: runs.map((run) => ({ ...run, required: requiredGateKinds.has(run.kind) })),
      requiredGateKinds: Array.from(requiredGateKinds),
      gateKinds: GATE_KINDS.map((kind) => ({
        kind,
        label: GATE_LABELS[kind],
        required: requiredGateKinds.has(kind),
        configured: kind === 'static' ? true : Boolean(settings[kind]?.command),
      })),
      findings,
      artifacts: artifactRows,
      stats: {
        comments: commentCount,
        openComments,
        verificationPending,
      },
      sla: {
        responseHours: policy.slaResponseHours,
        totalHours: policy.slaTotalHours,
        firstResponseOverdue: !hasResponse && firstResponseDue.getTime() < Date.now(),
        overdue: remainingMs < 0,
        remainingMs,
        dueAt: dueAt.toISOString(),
      },
      ruleProfile: policy.ruleProfile,
    }
  }

  function userLoad(userId) {
    return db
      .prepare(
        `SELECT COUNT(*) AS count FROM review_reviewers WHERE user_id = ? AND status = 'pending'`,
      )
      .get(userId).count
  }

  function requireReviewRole(ctx, reviewRowValue) {
    const isAuthor = ctx.user.id === reviewRowValue.author_id
    const assigned = db
      .prepare('SELECT 1 FROM review_reviewers WHERE review_id = ? AND user_id = ?')
      .get(reviewRowValue.id, ctx.user.id)
    if (!ctx.user.isAdmin && !isAuthor && !assigned) {
      throw new HttpError(403, '仅管理员、作者或已指派评审人可执行此操作')
    }
  }

  function normalizeTraceLinks(input) {
    if (!Array.isArray(input)) throw new HttpError(400, 'traceLinks 必须是数组')
    const links = []
    const seen = new Set()
    for (const item of input.slice(0, 200)) {
      const requirementId =
        typeof item === 'string' ? item : String(item?.requirementId ?? '')
      const requirement = requirementId.trim().slice(0, 120)
      if (!requirement) continue
      const tests = Array.isArray(item?.testIds) ? item.testIds : Array.isArray(item?.tests) ? item.tests : []
      const normalizedTests = tests
        .map((test) => String(test).trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 50)
      for (const testCase of normalizedTests) {
        const key = `${requirement}\u0000${testCase}`
        if (seen.has(key)) continue
        seen.add(key)
        links.push({ requirementId: requirement, testCaseId: testCase })
      }
    }
    return links
  }

  function autoAssignReviewers(reviewRowValue, policy, authorId) {
    const roles = policy.requiredRoles
    const inserted = []
    const users = db
      .prepare('SELECT * FROM users WHERE active = 1 ORDER BY id')
      .all()
      .map((row) => publicUser(row, { load: userLoad(row.id) }))
    const used = new Set([authorId])
    for (const role of roles) {
      const candidates = users
        .filter(
          (user) =>
            !used.has(user.id) &&
            user.roles.includes(role) &&
            (!policy.requireQualification || userQualifiedFor(user, reviewRowValue.safety_level)),
        )
        .sort((a, b) => a.load - b.load || a.id - b.id)
      const selected = candidates[0]
      if (!selected) continue
      used.add(selected.id)
      db.prepare(
        `
        INSERT INTO review_reviewers (review_id, user_id, review_role, status, assigned_at)
        VALUES (?, ?, ?, 'pending', ?)
      `,
      ).run(reviewRowValue.id, selected.id, role, nowIso())
      inserted.push({ userId: selected.id, role })
    }
    return inserted
  }

  async function loadRefSnapshot(location) {
    const result = await git(location, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)',
      'refs/heads',
      'refs/remotes/origin',
      'refs/tags',
    ])
    if (result.code !== 0) {
      throw new HttpError(400, `读取仓库引用失败：${(result.stderr || result.stdout).trim()}`)
    }
    const snapshot = new Map()
    for (const line of result.stdout.split(/\r?\n/)) {
      const [refName, objectName, peeledName] = line.split('\0')
      if (!refName || !objectName) continue
      snapshot.set(refName, (peeledName || objectName).trim())
    }
    return snapshot
  }

  async function resolveRefFromSnapshot(location, snapshot, ref) {
    const value = String(ref ?? '').trim()
    const candidates = [
      value,
      `refs/heads/${value}`,
      `refs/remotes/origin/${value}`,
      `origin/${value}`,
    ]
    for (const candidate of Array.from(new Set(candidates))) {
      if (snapshot?.has(candidate)) return snapshot.get(candidate)
    }
    return resolveCommit(location, value)
  }

  async function serializeReviewWithRefCheck(row, snapshot = null) {
    const review = serializeReview(row)
    const project = requireProject(row.project_id)
    const activeSnapshot = snapshot ?? (await loadRefSnapshot(project.location))
    const [sourceResult, targetResult] = await Promise.allSettled([
      resolveRefFromSnapshot(project.location, activeSnapshot, row.source_ref),
      resolveRefFromSnapshot(project.location, activeSnapshot, row.target_ref),
    ])
    const sourceCurrent = sourceResult.status === 'fulfilled' ? sourceResult.value : null
    const targetCurrent = targetResult.status === 'fulfilled' ? targetResult.value : null
    const sourceDrifted = sourceCurrent !== row.source_commit
    const targetDrifted = targetCurrent !== row.target_commit
    review.refDrift = {
      sourceDrifted,
      targetDrifted,
      sourceCurrent,
      targetCurrent,
      sourceError:
        sourceResult.status === 'rejected' ? String(sourceResult.reason?.message || sourceResult.reason) : null,
      targetError:
        targetResult.status === 'rejected' ? String(targetResult.reason?.message || targetResult.reason) : null,
    }
    if (sourceDrifted || targetDrifted) {
      if (sourceDrifted) {
        review.blockers.push(
          sourceCurrent
            ? `源引用 ${row.source_ref} 已移动到 ${sourceCurrent.slice(0, 10)}，当前批准仅覆盖旧提交；请重新创建评审`
            : `源引用 ${row.source_ref} 已不可解析，请重新创建评审`,
        )
      }
      if (targetDrifted) {
        review.blockers.push(
          targetCurrent
            ? `目标引用 ${row.target_ref} 已移动到 ${targetCurrent.slice(0, 10)}，请基于最新基线重新创建评审`
            : `目标引用 ${row.target_ref} 已不可解析，请重新创建评审`,
        )
      }
      review.blockers = Array.from(new Set(review.blockers))
      review.mergeable = false
      review.status = '阻塞'
    }
    return review
  }

  async function serializeReviewsWithRefCheck(rows) {
    const snapshots = new Map()
    const projectIds = Array.from(new Set(rows.map((row) => row.project_id)))
    for (const projectId of projectIds) {
      const project = requireProject(projectId)
      try {
        snapshots.set(projectId, await loadRefSnapshot(project.location))
      } catch {
        snapshots.set(projectId, new Map())
      }
    }
    return Promise.all(
      rows.map((row) => serializeReviewWithRefCheck(row, snapshots.get(row.project_id))),
    )
  }

  function createReviewRecord(ctx, body) {
    const project = requireProject(body.projectId)
    const policy = getPolicy(body.safetyLevel)
    const title = stringValue(body.title, '标题', { min: 2, max: 200 })
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 5000) : ''
    const sourceRef = stringValue(body.sourceRef, '源分支/提交', { max: 200 })
    const targetRef = stringValue(body.targetRef || project.default_branch, '目标分支', {
      max: 200,
    })
    const domain =
      typeof body.domain === 'string' && body.domain.trim()
        ? body.domain.trim().slice(0, 100)
        : project.domain
    const traceLinks = normalizeTraceLinks(body.traceLinks ?? [])
    return { project, policy, title, description, sourceRef, targetRef, domain, traceLinks }
  }

  addRoute(routes, 'GET', '/api/gitlab/connections', (ctx) => {
    sendJson(ctx.res, 200, {
      connections: gitlabService.listConnections(ctx.user.id),
    })
  })

  addRoute(routes, 'POST', '/api/gitlab/connections', async (ctx) => {
    const connection = await gitlabService.createConnection(ctx.user.id, await ctx.body())
    sendJson(ctx.res, 201, { connection })
  })

  addRoute(routes, 'PUT', '/api/gitlab/connections/:id', async (ctx) => {
    const connection = await gitlabService.updateConnection(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 200, { connection })
  })

  addRoute(routes, 'DELETE', '/api/gitlab/connections/:id', (ctx) => {
    gitlabService.deleteConnection(ctx.user.id, Number(ctx.params.id))
    sendJson(ctx.res, 200, { ok: true })
  })

  addRoute(routes, 'POST', '/api/gitlab/connections/:id/sync', async (ctx) => {
    const result = await gitlabService.syncConnection(
      ctx.user.id,
      Number(ctx.params.id),
    )
    sendJson(ctx.res, 200, result)
  })

  addRoute(routes, 'GET', '/api/gitlab/mrs', (ctx) => {
    const mrs = gitlabService.listMrs(ctx.user.id, {
      connectionId: ctx.url.searchParams.get('connectionId') || undefined,
      state: ctx.url.searchParams.get('state') || 'opened',
      includeMissing: ctx.url.searchParams.get('includeMissing') === '1',
    })
    sendJson(ctx.res, 200, { mrs })
  })

  addRoute(routes, 'GET', '/api/gitlab/mrs/:id', (ctx) => {
    sendJson(ctx.res, 200, { mr: gitlabService.getMr(ctx.user.id, Number(ctx.params.id)) })
  })

  addRoute(routes, 'GET', '/api/gitlab/mrs/:id/risk', async (ctx) => {
    const risk = await gitlabService.getMrRisk(ctx.user.id, Number(ctx.params.id))
    sendJson(ctx.res, 200, risk)
  })

  addRoute(routes, 'PUT', '/api/gitlab/mrs/:id/projects', async (ctx) => {
    const risk = await gitlabService.confirmMrProjects(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 200, risk)
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/risk/analyze', async (ctx) => {
    const risk = await gitlabService.analyzeMrRisk(ctx.user.id, Number(ctx.params.id))
    sendJson(ctx.res, 200, risk)
  })

  addRoute(routes, 'GET', '/api/gitlab/mrs/:id/evidence', async (ctx) => {
    const result = await gitlabService.getMrEvidence(ctx.user.id, Number(ctx.params.id))
    sendJson(ctx.res, 200, result)
  })

  addRoute(
    routes,
    'GET',
    '/api/gitlab/mrs/:id/evidence/:kind/findings',
    (ctx) => {
      const runId = ctx.url.searchParams.get('runId')
      const offset = ctx.url.searchParams.get('offset')
      const limit = ctx.url.searchParams.get('limit')
      const result = gitlabService.getMrEvidenceFindings(
        ctx.user.id,
        Number(ctx.params.id),
        ctx.params.kind,
        {
          runId: runId === null ? undefined : Number(runId),
          offset: offset === null ? 0 : Number(offset),
          limit: limit === null ? undefined : Number(limit),
        },
      )
      sendJson(ctx.res, 200, result)
    },
  )

  addRoute(
    routes,
    'GET',
    '/api/gitlab/mrs/:id/evidence/artifacts/:artifactId/download',
    (ctx) => {
      const artifact = gitlabService.getMrEvidenceArtifact(
        ctx.user.id,
        Number(ctx.params.id),
        Number(ctx.params.artifactId),
      )
      sendArtifactDownload(ctx.res, artifact)
    },
  )

  addRoute(
    routes,
    'GET',
    '/api/gitlab/mrs/:id/evidence/findings/:findingId/source',
    async (ctx) => {
      const result = await gitlabService.getMrEvidenceFindingSource(
        ctx.user.id,
        Number(ctx.params.id),
        Number(ctx.params.findingId),
      )
      sendJson(ctx.res, 200, result)
    },
  )

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/evidence/:kind/run', async (ctx) => {
    const result = await gitlabService.startMrEvidence(
      ctx.user.id,
      Number(ctx.params.id),
      ctx.params.kind,
    )
    sendJson(ctx.res, 202, result)
  })

  addRoute(
    routes,
    'POST',
    '/api/gitlab/mrs/:id/evidence/findings/:fingerprint/disposition',
    async (ctx) => {
      const result = await gitlabService.decideMrEvidenceFinding(
        ctx.user.id,
        Number(ctx.params.id),
        ctx.params.fingerprint,
        await ctx.body(),
      )
      sendJson(ctx.res, 200, result)
    },
  )

  addRoute(
    routes,
    'POST',
    '/api/gitlab/mrs/:id/risk/refresh-repositories',
    async (ctx) => {
      requireAdmin(ctx)
      const result = await gitlabService.refreshMrRepositories(
        ctx.user.id,
        Number(ctx.params.id),
      )
      sendJson(ctx.res, 200, result)
    },
  )

  addRoute(
    routes,
    'POST',
    '/api/gitlab/mrs/:id/risk/analyses/:analysisId/findings/:fingerprint/disposition',
    async (ctx) => {
      const risk = await gitlabService.decideMrRiskFinding(
        ctx.user.id,
        Number(ctx.params.id),
        Number(ctx.params.analysisId),
        ctx.params.fingerprint,
        await ctx.body(),
      )
      sendJson(ctx.res, 200, risk)
    },
  )

  addRoute(
    routes,
    'GET',
    '/api/gitlab/mrs/:id/risk/analyses/:analysisId/findings/:fingerprint/source',
    async (ctx) => {
      const result = await gitlabService.getMrRiskFindingSource(
        ctx.user.id,
        Number(ctx.params.id),
        Number(ctx.params.analysisId),
        ctx.params.fingerprint,
      )
      sendJson(ctx.res, 200, result)
    },
  )

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/sync', async (ctx) => {
    const mr = await gitlabService.syncMr(ctx.user.id, Number(ctx.params.id))
    sendJson(ctx.res, 200, { mr })
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/discussions', async (ctx) => {
    const mr = await gitlabService.createDiscussion(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 201, { mr })
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/replies', async (ctx) => {
    const mr = await gitlabService.replyDiscussion(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 200, { mr })
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/resolve', async (ctx) => {
    const mr = await gitlabService.resolveDiscussion(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 200, { mr })
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/notes', async (ctx) => {
    const mr = await gitlabService.addNote(
      ctx.user.id,
      Number(ctx.params.id),
      await ctx.body(),
    )
    sendJson(ctx.res, 201, { mr })
  })

  addRoute(routes, 'POST', '/api/gitlab/mrs/:id/approval', async (ctx) => {
    const body = await ctx.body()
    const mr = await gitlabService.approve(
      ctx.user.id,
      Number(ctx.params.id),
      Boolean(body.approved),
    )
    sendJson(ctx.res, 200, { mr })
  })

  addRoute(routes, 'GET', '/api/health', ({ res }) => {
    sendJson(res, 200, { ok: true, time: nowIso(), database: dbPath })
  }, { public: true })

  addRoute(routes, 'GET', '/api/auth/status', ({ res, user }) => {
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
    sendJson(res, 200, {
      initialized: count > 0,
      user: user ?? null,
      safetyLevels: SAFETY_LEVELS,
      userRoles: USER_ROLES,
    })
  }, { public: true })

  addRoute(routes, 'POST', '/api/auth/setup', async (ctx) => {
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
    if (count > 0) throw new HttpError(409, '系统已完成初始化')
    const body = await ctx.body()
    const username = stringValue(body.username, '用户名', { min: 3, max: 40 })
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
      throw new HttpError(400, '用户名仅允许字母、数字、点、下划线和连字符')
    }
    const displayName = stringValue(body.displayName, '姓名', { max: 60 })
    const password = stringValue(body.password, '密码', { min: 8, max: 200 })
    const passwordData = hashPassword(password)
    let userId
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO users (
            username, display_name, password_salt, password_hash, is_admin,
            roles_json, levels_json, qualification_expiry, active, created_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 1, ?)
        `,
        )
        .run(
          username,
          displayName,
          passwordData.salt,
          passwordData.hash,
          JSON.stringify(['admin', 'developer', 'module_owner', 'fse', 'independent', 'hardware']),
          JSON.stringify(SAFETY_LEVELS),
          '2099-12-31',
          nowIso(),
        )
      userId = Number(result.lastInsertRowid)
      audit(db, {
        actorId: userId,
        action: 'system.setup',
        entityType: 'user',
        entityId: userId,
        detail: { username },
      })
    })
    createSession(userId, ctx.res)
    sendJson(ctx.res, 201, { user: getUser(userId) })
  }, { public: true })

  addRoute(routes, 'POST', '/api/auth/register', async (ctx) => {
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
    if (count === 0) throw new HttpError(409, '请先创建管理员账户')
    const body = await ctx.body()
    const username = stringValue(body.username, '用户名', { min: 3, max: 40 })
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
      throw new HttpError(400, '用户名仅允许字母、数字、点、下划线和连字符')
    }
    if (db.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)').get(username)) {
      throw new HttpError(409, '用户名已存在')
    }
    const displayName = stringValue(body.displayName, '姓名', { max: 60 })
    const password = stringValue(body.password, '密码', { min: 8, max: 200 })
    const passwordData = hashPassword(password)
    let userId
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO users (
            username, display_name, password_salt, password_hash, is_admin,
            roles_json, levels_json, qualification_expiry, active, created_at
          ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, 1, ?)
        `,
        )
        .run(
          username,
          displayName,
          passwordData.salt,
          passwordData.hash,
          JSON.stringify(['developer']),
          JSON.stringify([]),
          nowIso(),
        )
      userId = Number(result.lastInsertRowid)
      audit(db, {
        actorId: userId,
        action: 'user.registered',
        entityType: 'user',
        entityId: userId,
        detail: { username, roles: ['developer'] },
      })
    })
    createSession(userId, ctx.res)
    sendJson(ctx.res, 201, { user: getUser(userId) })
  }, { public: true })

  addRoute(routes, 'POST', '/api/auth/login', async (ctx) => {
    const body = await ctx.body()
    const username = String(body.username ?? '').trim()
    const password = String(body.password ?? '')
    const attemptKey = username.toLowerCase()
    const now = Date.now()
    const attempt = loginAttempts.get(attemptKey)
    if (attempt?.lockedUntil > now) {
      throw new HttpError(429, '登录失败次数过多，请 5 分钟后重试')
    }
    const row = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username)
    if (!row || !verifyPassword(password, row.password_salt, row.password_hash)) {
      const failures = (attempt && attempt.lockedUntil <= now ? 0 : attempt?.count ?? 0) + 1
      loginAttempts.set(attemptKey, {
        count: failures,
        lockedUntil: failures >= 5 ? now + 5 * 60 * 1000 : 0,
      })
      throw new HttpError(401, '用户名或密码错误')
    }
    loginAttempts.delete(attemptKey)
    createSession(row.id, ctx.res)
    sendJson(ctx.res, 200, { user: publicUser(row) })
  }, { public: true })

  addRoute(routes, 'POST', '/api/auth/logout', (ctx) => {
    const cookie = parseCookies(ctx.req.headers.cookie)[COOKIE_NAME]
    if (cookie) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(cookie))
    ctx.res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    )
    sendJson(ctx.res, 200, { ok: true })
  }, { public: true })

  addRoute(routes, 'GET', '/api/users', (ctx) => {
    const users = db
      .prepare('SELECT * FROM users ORDER BY id')
      .all()
      .map((row) => publicUser(row, { load: userLoad(row.id) }))
    sendJson(ctx.res, 200, { users })
  })

  addRoute(routes, 'POST', '/api/users', async (ctx) => {
    requireAdmin(ctx)
    const body = await ctx.body()
    const username = stringValue(body.username, '用户名', { min: 3, max: 40 })
    if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
      throw new HttpError(400, '用户名仅允许字母、数字、点、下划线和连字符')
    }
    const displayName = stringValue(body.displayName, '姓名', { max: 60 })
    const password = stringValue(body.password, '初始密码', { min: 8, max: 200 })
    const roles = arrayOfStrings(body.roles ?? [], '角色', USER_ROLES)
    const levels = arrayOfStrings(body.levels ?? [], '可评审等级', SAFETY_LEVELS)
    const expiry =
      typeof body.qualificationExpiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.qualificationExpiry)
        ? body.qualificationExpiry
        : null
    const passwordData = hashPassword(password)
    let userId
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO users (
            username, display_name, password_salt, password_hash, is_admin,
            roles_json, levels_json, qualification_expiry, active, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `,
        )
        .run(
          username,
          displayName,
          passwordData.salt,
          passwordData.hash,
          body.isAdmin ? 1 : 0,
          JSON.stringify(roles),
          JSON.stringify(levels),
          expiry,
          nowIso(),
        )
      userId = Number(result.lastInsertRowid)
      audit(db, {
        actorId: ctx.user.id,
        action: 'user.created',
        entityType: 'user',
        entityId: userId,
        detail: { username, roles, levels, expiry },
      })
    })
    sendJson(ctx.res, 201, { user: getUser(userId) })
  })

  addRoute(routes, 'PUT', '/api/users/:id', async (ctx) => {
    requireAdmin(ctx)
    const id = Number(ctx.params.id)
    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id)
    if (!existing) throw new HttpError(404, '用户不存在')
    const body = await ctx.body()
    const displayName =
      body.displayName !== undefined
        ? stringValue(body.displayName, '姓名', { max: 60 })
        : existing.display_name
    const roles =
      body.roles !== undefined
        ? arrayOfStrings(body.roles, '角色', USER_ROLES)
        : parseJson(existing.roles_json, [])
    const levels =
      body.levels !== undefined
        ? arrayOfStrings(body.levels, '可评审等级', SAFETY_LEVELS)
        : parseJson(existing.levels_json, [])
    const expiry =
      body.qualificationExpiry !== undefined
        ? /^\d{4}-\d{2}-\d{2}$/.test(body.qualificationExpiry)
          ? body.qualificationExpiry
          : null
        : existing.qualification_expiry
    const active = body.active !== undefined ? (body.active ? 1 : 0) : existing.active
    const isAdmin = body.isAdmin !== undefined ? (body.isAdmin ? 1 : 0) : existing.is_admin
    if (existing.is_admin && existing.active && (!isAdmin || !active)) {
      const adminCount = db.prepare('SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND active = 1').get().count
      if (adminCount <= 1) throw new HttpError(400, '至少需要保留一名有效管理员')
    }
    let passwordSalt = existing.password_salt
    let passwordHash = existing.password_hash
    if (body.password !== undefined) {
      const password = stringValue(body.password, '新密码', { min: 8, max: 200 })
      const passwordData = hashPassword(password)
      passwordSalt = passwordData.salt
      passwordHash = passwordData.hash
    }
    transaction(db, () => {
      db.prepare(
        `
        UPDATE users SET display_name = ?, is_admin = ?, roles_json = ?, levels_json = ?,
          qualification_expiry = ?, active = ?, password_salt = ?, password_hash = ? WHERE id = ?
      `,
      ).run(
        displayName,
        isAdmin,
        JSON.stringify(roles),
        JSON.stringify(levels),
        expiry,
        active,
        passwordSalt,
        passwordHash,
        id,
      )
      if (!active || body.password !== undefined) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
      }
      audit(db, {
        actorId: ctx.user.id,
        action: 'user.updated',
        entityType: 'user',
        entityId: id,
        detail: {
          displayName,
          roles,
          levels,
          expiry,
          active: Boolean(active),
          isAdmin: Boolean(isAdmin),
          passwordChanged: body.password !== undefined,
        },
      })
    })
    sendJson(ctx.res, 200, { user: getUser(id) })
  })

  addRoute(routes, 'GET', '/api/policies', (ctx) => {
    const policies = db
      .prepare('SELECT * FROM policies')
      .all()
      .map(policyRowToJson)
      .sort((a, b) => SAFETY_LEVELS.indexOf(a.level) - SAFETY_LEVELS.indexOf(b.level))
    sendJson(ctx.res, 200, { policies, safetyLevels: SAFETY_LEVELS, userRoles: USER_ROLES })
  })

  addRoute(routes, 'PUT', '/api/policies/:level', async (ctx) => {
    requireAdmin(ctx)
    const level = ctx.params.level
    const existing = getPolicy(level)
    const body = await ctx.body()
    const requiredRoles =
      body.requiredRoles !== undefined
        ? arrayOfStrings(
            body.requiredRoles,
            '必选角色',
            USER_ROLES.filter((role) => role !== 'admin'),
          )
        : existing.requiredRoles
    const minApprovers =
      body.minApprovers !== undefined
        ? positiveInt(body.minApprovers, '最少批准人数', 20)
        : existing.minApprovers
    const coverage = (key, label) =>
      body[key] !== undefined
        ? (() => {
            const value = Number(body[key])
            if (!Number.isFinite(value) || value < 0 || value > 100) {
              throw new HttpError(400, `${label}必须在 0–100 之间`)
            }
            return value
          })()
        : existing[key]
    const requiredRolesEffective = requiredRoles
    if (minApprovers !== requiredRolesEffective.length && requiredRolesEffective.length > 0) {
      // 允许 minApprovers 大于角色数（需要额外批准），但不能小于角色数
      if (minApprovers < requiredRolesEffective.length) {
        throw new HttpError(400, '最少批准人数不能小于必选角色数量')
      }
    }
    const update = {
      minApprovers,
      requiredRoles,
      requireQualification:
        body.requireQualification !== undefined
          ? Boolean(body.requireQualification)
          : existing.requireQualification,
      requireTrace:
        body.requireTrace !== undefined ? Boolean(body.requireTrace) : existing.requireTrace,
      lineCoverage: coverage('lineCoverage', '行覆盖率'),
      branchCoverage: coverage('branchCoverage', '分支覆盖率'),
      mcdcCoverage: coverage('mcdcCoverage', 'MC/DC 覆盖率'),
      slaResponseHours:
        body.slaResponseHours !== undefined
          ? positiveInt(body.slaResponseHours, '响应 SLA', 720)
          : existing.slaResponseHours,
      slaTotalHours:
        body.slaTotalHours !== undefined
          ? positiveInt(body.slaTotalHours, '总 SLA', 2000)
          : existing.slaTotalHours,
      ruleProfile:
        body.ruleProfile !== undefined
          ? stringValue(body.ruleProfile, '规则配置', { max: 200 })
          : existing.ruleProfile,
      label:
        body.label !== undefined ? stringValue(body.label, '定位', { max: 100 }) : existing.label,
    }
    transaction(db, () => {
      db.prepare(
        `
        UPDATE policies SET label = ?, min_approvers = ?, required_roles_json = ?,
          require_qualification = ?, require_trace = ?, line_coverage = ?, branch_coverage = ?,
          mcdc_coverage = ?, sla_response_hours = ?, sla_total_hours = ?, rule_profile = ?
        WHERE level = ?
      `,
      ).run(
        update.label,
        update.minApprovers,
        JSON.stringify(update.requiredRoles),
        update.requireQualification ? 1 : 0,
        update.requireTrace ? 1 : 0,
        update.lineCoverage,
        update.branchCoverage,
        update.mcdcCoverage,
        update.slaResponseHours,
        update.slaTotalHours,
        update.ruleProfile,
        level,
      )
      audit(db, {
        actorId: ctx.user.id,
        action: 'policy.updated',
        entityType: 'policy',
        entityId: level,
        detail: update,
      })
    })
    sendJson(ctx.res, 200, { policy: getPolicy(level) })
  })

  addRoute(routes, 'GET', '/api/projects', (ctx) => {
    const projects = db
      .prepare('SELECT * FROM projects ORDER BY id DESC')
      .all()
      .map(serializeProject)
    sendJson(ctx.res, 200, { projects })
  })

  addRoute(routes, 'POST', '/api/projects', async (ctx) => {
    requireAdmin(ctx)
    const body = await ctx.body()
    const name = stringValue(body.name, '项目名称', { max: 100 })
    const domain =
      typeof body.domain === 'string' && body.domain.trim()
        ? body.domain.trim().slice(0, 100)
        : '硬件驱动层'
    const settings = normalizeProjectSettings(body.settings || {})
    let location
    let defaultBranch
    let isRemote = false
    if (typeof body.remoteUrl === 'string' && body.remoteUrl.trim()) {
      const mirrorName = `${slug(name) || 'repo'}-${randomUUID().slice(0, 8)}.git`
      const clone = await cloneBareRepository(
        body.remoteUrl,
        path.join(repoMirrorRoot, mirrorName),
      )
      location = clone.location
      defaultBranch = body.defaultBranch?.trim() || clone.defaultBranch
      isRemote = true
    } else {
      const local = await inspectLocalRepository(body.localPath)
      location = local.location
      defaultBranch = body.defaultBranch?.trim() || local.defaultBranch
    }
    let projectId
    const timestamp = nowIso()
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO projects (
            name, location, is_remote_clone, default_branch, domain, settings_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          name,
          location,
          isRemote ? 1 : 0,
          stringValue(defaultBranch, '默认分支', { max: 200 }),
          domain,
          JSON.stringify(settings),
          timestamp,
          timestamp,
        )
      projectId = Number(result.lastInsertRowid)
      audit(db, {
        actorId: ctx.user.id,
        action: 'project.created',
        entityType: 'project',
        entityId: projectId,
        detail: { name, location, isRemote, defaultBranch, domain },
      })
    })
    const row = requireProject(projectId)
    sendJson(ctx.res, 201, { project: serializeProject(row) })
  })

  addRoute(routes, 'PUT', '/api/projects/:id', async (ctx) => {
    requireAdmin(ctx)
    const project = requireProject(ctx.params.id)
    const body = await ctx.body()
    const name =
      body.name !== undefined ? stringValue(body.name, '项目名称', { max: 100 }) : project.name
    const domain =
      body.domain !== undefined
        ? stringValue(body.domain, '代码域', { max: 100 })
        : project.domain
    const defaultBranch =
      body.defaultBranch !== undefined
        ? stringValue(body.defaultBranch, '默认分支', { max: 200 })
        : project.default_branch
    const settings =
      body.settings !== undefined
        ? normalizeProjectSettings(body.settings)
        : normalizeProjectSettings(parseJson(project.settings_json, {}))
    const updatedAt = nowIso()
    transaction(db, () => {
      db.prepare(
        `
        UPDATE projects SET name = ?, domain = ?, default_branch = ?, settings_json = ?, updated_at = ?
        WHERE id = ?
      `,
      ).run(name, domain, defaultBranch, JSON.stringify(settings), updatedAt, project.id)
      audit(db, {
        actorId: ctx.user.id,
        action: 'project.updated',
        entityType: 'project',
        entityId: project.id,
        detail: { name, domain, defaultBranch, settings },
      })
    })
    sendJson(ctx.res, 200, { project: serializeProject(requireProject(project.id)) })
  })

  addRoute(routes, 'POST', '/api/projects/:id/refresh', async (ctx) => {
    requireAdmin(ctx)
    const project = requireProject(ctx.params.id)
    const result = await refreshRepository(project.location, Boolean(project.is_remote_clone))
    audit(db, {
      actorId: ctx.user.id,
      action: 'project.refreshed',
      entityType: 'project',
      entityId: project.id,
      detail: result,
    })
    sendJson(ctx.res, 200, result)
  })

  addRoute(routes, 'GET', '/api/projects/:id/refs', async (ctx) => {
    const project = requireProject(ctx.params.id)
    const branches = await listRepositoryBranches(project.location)
    sendJson(ctx.res, 200, { branches })
  })

  addRoute(routes, 'GET', '/api/reviews', async (ctx) => {
    const rows = db
      .prepare(
        `
        SELECT r.*, p.name AS project_name, p.location AS project_location,
               p.settings_json AS project_settings_json, p.domain AS project_domain,
               u.display_name AS author_name, u.username AS author_username
        FROM reviews r
        JOIN projects p ON p.id = r.project_id
        JOIN users u ON u.id = r.author_id
        ORDER BY r.id DESC
      `,
      )
      .all()
    sendJson(ctx.res, 200, { reviews: await serializeReviewsWithRefCheck(rows) })
  })

  addRoute(routes, 'POST', '/api/reviews', async (ctx) => {
    const body = await ctx.body()
    const input = createReviewRecord(ctx, body)
    const targetCommit = await resolveCommit(input.project.location, input.targetRef)
    const sourceCommit = await resolveCommit(input.project.location, input.sourceRef)
    if (sourceCommit === targetCommit) {
      throw new HttpError(400, '源引用与目标引用指向同一个提交，没有可评审的差异')
    }
    const mergeBase = await mergeBaseOf(input.project.location, targetCommit, sourceCommit)
    let reviewId
    const timestamp = nowIso()
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO reviews (
            project_id, title, description, source_ref, target_ref, source_commit,
            target_commit, merge_base, safety_level, domain, author_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          input.project.id,
          input.title,
          input.description,
          input.sourceRef,
          input.targetRef,
          sourceCommit,
          targetCommit,
          mergeBase,
          body.safetyLevel,
          input.domain,
          ctx.user.id,
          timestamp,
          timestamp,
        )
      reviewId = Number(result.lastInsertRowid)
      for (const [id, category, title, detail, keyItem] of CHECKLIST_TEMPLATE) {
        db.prepare(
          `
          INSERT INTO review_checklists (
            review_id, item_id, title, detail, key_item, category, status
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending')
        `,
        ).run(reviewId, id, title, detail, keyItem, category)
      }
      const linkInsert = db.prepare(
        'INSERT OR IGNORE INTO review_trace (review_id, requirement_id, test_case_id, created_at) VALUES (?, ?, ?, ?)',
      )
      for (const link of input.traceLinks) {
        linkInsert.run(reviewId, link.requirementId, link.testCaseId, timestamp)
      }
      const rowForAssignment = { id: reviewId, safety_level: body.safetyLevel }
      const assigned = autoAssignReviewers(rowForAssignment, input.policy, ctx.user.id)
      audit(db, {
        actorId: ctx.user.id,
        action: 'review.created',
        entityType: 'review',
        entityId: reviewId,
        detail: {
          title: input.title,
          projectId: input.project.id,
          safetyLevel: body.safetyLevel,
          sourceRef: input.sourceRef,
          targetRef: input.targetRef,
          sourceCommit,
          targetCommit,
          autoAssigned: assigned,
        },
      })
    })
    sendJson(ctx.res, 201, { review: await serializeReviewWithRefCheck(reviewRow(reviewId)) })
  })

  addRoute(routes, 'GET', '/api/reviews/:id', async (ctx) => {
    sendJson(ctx.res, 200, {
      review: await serializeReviewWithRefCheck(reviewRow(ctx.params.id)),
    })
  })

  addRoute(routes, 'GET', '/api/reviews/:id/diff', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const project = requireProject(row.project_id)
    const diff = await getReviewDiff(project.location, row.merge_base, row.source_commit)
    const viewed = db
      .prepare('SELECT file_path FROM viewed_files WHERE review_id = ? AND user_id = ?')
      .all(row.id, ctx.user.id)
      .map((item) => item.file_path)
    sendJson(ctx.res, 200, {
      diff,
      reviewedFiles: viewed.filter((file) => diff.files.some((item) => item.path === file)),
      viewedByMe: viewed,
    })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/viewed', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    requireReviewRole(ctx, row)
    const body = await ctx.body()
    const filePath = stringValue(body.filePath, '文件路径', { max: 1000 })
    if (!filePath || filePath.includes('\0')) throw new HttpError(400, '无效文件路径')
    const viewed = Boolean(body.viewed)
    if (viewed) {
      db.prepare(
        'INSERT OR REPLACE INTO viewed_files (review_id, user_id, file_path, viewed_at) VALUES (?, ?, ?, ?)',
      ).run(row.id, ctx.user.id, filePath, nowIso())
    } else {
      db.prepare('DELETE FROM viewed_files WHERE review_id = ? AND user_id = ? AND file_path = ?').run(
        row.id,
        ctx.user.id,
        filePath,
      )
    }
    sendJson(ctx.res, 200, { filePath, viewed })
  })

  addRoute(routes, 'GET', '/api/reviews/:id/comments', (ctx) => {
    const row = reviewRow(ctx.params.id)
    const comments = db
      .prepare(
        `
        SELECT c.*, u.display_name AS author_name, u.username AS author_username
        FROM comments c JOIN users u ON u.id = c.author_id
        WHERE c.review_id = ? ORDER BY c.file_path, COALESCE(c.line_new, c.line_old), c.id
      `,
      )
      .all(row.id)
      .map((comment) => ({
        id: comment.id,
        filePath: comment.file_path,
        lineNew: comment.line_new,
        lineOld: comment.line_old,
        side: comment.side,
        category: comment.category,
        severity: comment.severity,
        body: comment.body,
        author: {
          id: comment.author_id,
          username: comment.author_username,
          displayName: comment.author_name,
        },
        needsVerification: Boolean(comment.needs_verification),
        resolved: Boolean(comment.resolved),
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
        replies: db
          .prepare(
            `
            SELECT r.*, u.display_name AS author_name, u.username AS author_username
            FROM comment_replies r JOIN users u ON u.id = r.author_id
            WHERE r.comment_id = ? ORDER BY r.id
          `,
          )
          .all(comment.id)
          .map((reply) => ({
            id: reply.id,
            body: reply.body,
            author: {
              id: reply.author_id,
              username: reply.author_username,
              displayName: reply.author_name,
            },
            createdAt: reply.created_at,
          })),
      }))
    sendJson(ctx.res, 200, { comments })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/comments', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const body = await ctx.body()
    const filePath = stringValue(body.filePath, '文件路径', { max: 1000 })
    if (path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) {
      throw new HttpError(400, '文件路径必须是仓库内相对路径')
    }
    const side = body.side === 'old' ? 'old' : 'new'
    const lineValue = Number(side === 'old' ? body.lineOld : body.lineNew)
    if (!Number.isInteger(lineValue) || lineValue < 1) {
      throw new HttpError(400, '评论必须绑定有效行号')
    }
    const category = COMMENT_CATEGORIES.includes(body.category)
      ? body.category
      : (() => {
          throw new HttpError(400, '评论分类无效')
        })()
    const severity = COMMENT_SEVERITIES.includes(body.severity) ? body.severity : 'normal'
    const commentBody = stringValue(body.body, '评论内容', { max: 5000 })
    const timestamp = nowIso()
    let commentId
    transaction(db, () => {
      const result = db
        .prepare(
          `
          INSERT INTO comments (
            review_id, file_path, line_new, line_old, side, category, severity, body,
            author_id, needs_verification, resolved, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
        `,
        )
        .run(
          row.id,
          filePath,
          side === 'new' ? lineValue : null,
          side === 'old' ? lineValue : null,
          side,
          category,
          severity,
          commentBody,
          ctx.user.id,
          timestamp,
          timestamp,
        )
      commentId = Number(result.lastInsertRowid)
      audit(db, {
        actorId: ctx.user.id,
        action: 'comment.created',
        entityType: 'review',
        entityId: row.id,
        detail: { commentId, filePath, line: lineValue, category, severity },
      })
    })
    sendJson(ctx.res, 201, { commentId })
  })

  addRoute(routes, 'POST', '/api/comments/:id/replies', async (ctx) => {
    const commentId = Number(ctx.params.id)
    const comment = db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId)
    if (!comment) throw new HttpError(404, '评论不存在')
    const body = await ctx.body()
    const replyBody = stringValue(body.body, '回复内容', { max: 5000 })
    let replyId
    transaction(db, () => {
      const result = db
        .prepare(
          'INSERT INTO comment_replies (comment_id, author_id, body, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(commentId, ctx.user.id, replyBody, nowIso())
      replyId = Number(result.lastInsertRowid)
      db.prepare('UPDATE comments SET updated_at = ? WHERE id = ?').run(nowIso(), commentId)
      audit(db, {
        actorId: ctx.user.id,
        action: 'comment.replied',
        entityType: 'review',
        entityId: comment.review_id,
        detail: { commentId, replyId },
      })
    })
    sendJson(ctx.res, 201, { replyId })
  })

  addRoute(routes, 'PATCH', '/api/comments/:id', async (ctx) => {
    const commentId = Number(ctx.params.id)
    const comment = db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId)
    if (!comment) throw new HttpError(404, '评论不存在')
    const body = await ctx.body()
    const resolved = body.resolved !== undefined ? Boolean(body.resolved) : Boolean(comment.resolved)
    let needsVerification =
      body.needsVerification !== undefined
        ? Boolean(body.needsVerification)
        : Boolean(comment.needs_verification)
    if (resolved) needsVerification = false
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare(
        'UPDATE comments SET resolved = ?, needs_verification = ?, updated_at = ? WHERE id = ?',
      ).run(resolved ? 1 : 0, needsVerification ? 1 : 0, timestamp, commentId)
      audit(db, {
        actorId: ctx.user.id,
        action: resolved ? 'comment.resolved' : needsVerification ? 'comment.pending_verification' : 'comment.updated',
        entityType: 'review',
        entityId: comment.review_id,
        detail: { commentId, resolved, needsVerification },
      })
    })
    sendJson(ctx.res, 200, { ok: true, resolved, needsVerification })
  })

  addRoute(routes, 'PUT', '/api/reviews/:id/checklist/:itemId', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    requireReviewRole(ctx, row)
    const body = await ctx.body()
    const status = ['pass', 'risk', 'pending'].includes(body.status) ? body.status : null
    if (!status) throw new HttpError(400, '检查项状态无效')
    const item = db
      .prepare('SELECT * FROM review_checklists WHERE review_id = ? AND item_id = ?')
      .get(row.id, ctx.params.itemId)
    if (!item) throw new HttpError(404, '检查项不存在')
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare(
        'UPDATE review_checklists SET status = ?, updated_by = ?, updated_at = ? WHERE review_id = ? AND item_id = ?',
      ).run(status, ctx.user.id, timestamp, row.id, ctx.params.itemId)
      db.prepare('UPDATE reviews SET updated_at = ? WHERE id = ?').run(timestamp, row.id)
      audit(db, {
        actorId: ctx.user.id,
        action: 'checklist.updated',
        entityType: 'review',
        entityId: row.id,
        detail: { itemId: ctx.params.itemId, status },
      })
    })
    sendJson(ctx.res, 200, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/reviewers', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    if (!ctx.user.isAdmin && ctx.user.id !== row.author_id) {
      throw new HttpError(403, '仅管理员或作者可指派评审人')
    }
    const body = await ctx.body()
    const userId = Number(body.userId)
    const reviewRole = stringValue(body.reviewRole, '评审角色', { max: 40 })
    if (!USER_ROLES.includes(reviewRole) || reviewRole === 'admin') {
      throw new HttpError(400, '评审角色无效')
    }
    const userRow = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId)
    if (!userRow) throw new HttpError(404, '评审人不存在或已停用')
    if (userId === row.author_id) throw new HttpError(400, '作者不能作为自己的评审人')
    const user = publicUser(userRow)
    if (!user.roles.includes(reviewRole)) {
      throw new HttpError(400, `${user.displayName} 未登记“${REVIEW_ROLE_LABELS[reviewRole] || reviewRole}”角色`)
    }
    const policy = getPolicy(row.safety_level)
    if (policy.requireQualification && !userQualifiedFor(user, row.safety_level)) {
      throw new HttpError(400, `${user.displayName} 不具备有效的 ${row.safety_level} 评审资质`)
    }
    const existing = db
      .prepare('SELECT * FROM review_reviewers WHERE review_id = ? AND user_id = ?')
      .get(row.id, userId)
    if (existing && existing.status !== 'pending') {
      throw new HttpError(409, '该评审人已提交结论，不能直接改派')
    }
    const timestamp = nowIso()
    transaction(db, () => {
      if (existing) {
        db.prepare(
          `UPDATE review_reviewers SET review_role = ?, assigned_at = ? WHERE review_id = ? AND user_id = ?`,
        ).run(reviewRole, timestamp, row.id, userId)
      } else {
        db.prepare(
          `
          INSERT INTO review_reviewers (review_id, user_id, review_role, status, assigned_at)
          VALUES (?, ?, ?, 'pending', ?)
        `,
        ).run(row.id, userId, reviewRole, timestamp)
      }
      audit(db, {
        actorId: ctx.user.id,
        action: 'reviewer.assigned',
        entityType: 'review',
        entityId: row.id,
        detail: { userId, reviewRole },
      })
    })
    sendJson(ctx.res, 201, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'DELETE', '/api/reviews/:id/reviewers/:userId', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    if (!ctx.user.isAdmin && ctx.user.id !== row.author_id) {
      throw new HttpError(403, '仅管理员或作者可移除评审人')
    }
    const userId = Number(ctx.params.userId)
    const existing = db
      .prepare('SELECT * FROM review_reviewers WHERE review_id = ? AND user_id = ?')
      .get(row.id, userId)
    if (!existing) throw new HttpError(404, '评审指派不存在')
    if (existing.status !== 'pending') throw new HttpError(409, '已提交结论的评审人不能移除')
    transaction(db, () => {
      db.prepare('DELETE FROM review_reviewers WHERE review_id = ? AND user_id = ?').run(
        row.id,
        userId,
      )
      audit(db, {
        actorId: ctx.user.id,
        action: 'reviewer.removed',
        entityType: 'review',
        entityId: row.id,
        detail: { userId, reviewRole: existing.review_role },
      })
    })
    sendJson(ctx.res, 200, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/decision', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const body = await ctx.body()
    const decision = body.decision
    if (!['approve', 'request_changes', 'reject'].includes(decision)) {
      throw new HttpError(400, '评审结论无效')
    }
    const assignment = db
      .prepare('SELECT * FROM review_reviewers WHERE review_id = ? AND user_id = ?')
      .get(row.id, ctx.user.id)
    if (!assignment) throw new HttpError(403, '当前账号未被指派为评审人')
    if (ctx.user.id === row.author_id) throw new HttpError(403, '作者不能批准或退回自己的评审')
    const policy = getPolicy(row.safety_level)
    if (decision === 'approve' && policy.requireQualification && !userQualifiedFor(ctx.user, row.safety_level)) {
      throw new HttpError(403, `当前账号不具备有效的 ${row.safety_level} 评审资质，不能提交批准结论`)
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 5000) : ''
    if (decision !== 'approve' && note.length < 4) {
      throw new HttpError(400, '请求修改或退回方案必须填写至少 4 个字符的原因')
    }
    const status =
      decision === 'approve'
        ? 'approved'
        : decision === 'request_changes'
          ? 'changes_requested'
          : 'rejected'
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare(
        `
        UPDATE review_reviewers SET status = ?, note = ?, decided_at = ?
        WHERE review_id = ? AND user_id = ?
      `,
      ).run(status, note, timestamp, row.id, ctx.user.id)
      db.prepare('UPDATE reviews SET updated_at = ? WHERE id = ?').run(timestamp, row.id)
      audit(db, {
        actorId: ctx.user.id,
        action: `review.decision.${status}`,
        entityType: 'review',
        entityId: row.id,
        detail: { decision, note, reviewRole: assignment.review_role },
      })
    })
    sendJson(ctx.res, 200, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/trace', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    requireReviewRole(ctx, row)
    const body = await ctx.body()
    const requirementId = stringValue(body.requirementId, '需求 ID', { max: 200 })
    const testIds = Array.from(
      new Set(
        (Array.isArray(body.testIds)
          ? body.testIds
          : String(body.testIds || '').split(/[,\s，]+/)
        )
          .map((item) => String(item).trim().slice(0, 120))
          .filter(Boolean),
      ),
    ).slice(0, 50)
    if (testIds.length === 0) throw new HttpError(400, '至少绑定一个测试用例 ID')
    const timestamp = nowIso()
    transaction(db, () => {
      db.prepare('DELETE FROM review_trace WHERE review_id = ? AND requirement_id = ?').run(
        row.id,
        requirementId,
      )
      const insert = db.prepare(
        'INSERT INTO review_trace (review_id, requirement_id, test_case_id, created_at) VALUES (?, ?, ?, ?)',
      )
      for (const testId of testIds) insert.run(row.id, requirementId, testId, timestamp)
      db.prepare('UPDATE reviews SET updated_at = ? WHERE id = ?').run(timestamp, row.id)
      audit(db, {
        actorId: ctx.user.id,
        action: 'trace.updated',
        entityType: 'review',
        entityId: row.id,
        detail: { requirementId, testIds },
      })
    })
    sendJson(ctx.res, 200, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'DELETE', '/api/reviews/:id/trace/:requirementId', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    requireReviewRole(ctx, row)
    const requirementId = decodeURIComponent(ctx.params.requirementId)
    transaction(db, () => {
      db.prepare('DELETE FROM review_trace WHERE review_id = ? AND requirement_id = ?').run(
        row.id,
        requirementId,
      )
      audit(db, {
        actorId: ctx.user.id,
        action: 'trace.removed',
        entityType: 'review',
        entityId: row.id,
        detail: { requirementId },
      })
    })
    sendJson(ctx.res, 200, { review: await serializeReviewWithRefCheck(reviewRow(row.id)) })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/gates/:kind/run', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    requireReviewRole(ctx, row)
    const kind = ctx.params.kind
    const project = requireProject(row.project_id)
    const policy = getPolicy(row.safety_level)
    const run = startGateRun({
      db,
      artifactRoot,
      review: row,
      project,
      policy,
      kind,
      actorId: ctx.user.id,
    })
    sendJson(ctx.res, 202, {
      ...run,
      review: await serializeReviewWithRefCheck(reviewRow(row.id)),
    })
  })

  addRoute(routes, 'POST', '/api/reviews/:id/exemptions', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const body = await ctx.body()
    const project = requireProject(row.project_id)
    const policy = getPolicy(row.safety_level)
    const reviewContext = buildReviewTargetContext({ review: row, project, policy })
    const findingId = Number(body.findingId)
    const finding = db
      .prepare(
        "SELECT * FROM evidence_findings WHERE id = ? AND subject_kind = 'review' AND subject_id = ?",
      )
      .get(findingId, row.id)
    if (!finding) throw new HttpError(404, '扫描发现不存在')
    const activeRuns = currentEvidenceRuns(db, {
      subjectKind: 'review',
      subjectId: row.id,
      currentContextHash: reviewContext.contextHash,
    })
    if (!activeRuns.some((run) => run.id === finding.run_id)) {
      throw new HttpError(409, '该发现不属于当前有效的门禁证据，请重新运行对应门禁后再处置')
    }
    if (finding.severity !== 'blocking') throw new HttpError(400, '仅强制级发现需要申请豁免')
    if (!ctx.user.roles.includes('fse')) {
      throw new HttpError(403, '仅功能安全工程师可批准规则豁免')
    }
    if (ctx.user.id === row.author_id) {
      throw new HttpError(403, '评审作者不能审批本人评审中的规则豁免，请由另一名功能安全工程师审批')
    }
    if (policy.requireQualification && !userQualifiedFor(ctx.user, row.safety_level)) {
      throw new HttpError(403, `当前账号不具备有效的 ${row.safety_level} 资质，不能审批豁免`)
    }
    const reason = stringValue(body.reason, '豁免理由', { min: 8, max: 2000 })
    const days = positiveInt(body.days ?? 90, '有效期', 365)
    if (days < 1) throw new HttpError(400, '豁免有效期至少 1 天')
    const now = new Date()
    const expires = new Date(now.getTime() + days * 24 * 3600 * 1000)
    const timestamp = now.toISOString()
    const expiresAt = expires.toISOString()
    transaction(db, () => {
      upsertDisposition(db, {
        subjectKind: 'review',
        subjectId: row.id,
        fingerprint: finding.fingerprint,
        status: 'exempted',
        note: reason,
        actorId: ctx.user.id,
        expiresAt,
      })
      audit(db, {
        actorId: ctx.user.id,
        action: 'finding.exempted',
        entityType: 'review',
        entityId: row.id,
        detail: {
          findingId,
          fingerprint: finding.fingerprint,
          ruleId: finding.rule_id,
          reason,
          expiresAt,
        },
      })
    })
    sendJson(ctx.res, 201, {
      review: await serializeReviewWithRefCheck(reviewRow(row.id)),
      expiresAt,
    })
  })

  addRoute(routes, 'GET', '/api/exemptions', (ctx) => {
    const rows = db
      .prepare(
        `
        SELECT d.rowid AS id, d.*, r.title AS review_title, u.display_name AS approver_name,
               (SELECT ef.rule_id FROM evidence_findings ef
                 WHERE ef.subject_kind = d.subject_kind AND ef.subject_id = d.subject_id
                   AND ef.fingerprint = d.fingerprint ORDER BY ef.id DESC LIMIT 1) AS rule_id,
               (SELECT ef.file_path FROM evidence_findings ef
                 WHERE ef.subject_kind = d.subject_kind AND ef.subject_id = d.subject_id
                   AND ef.fingerprint = d.fingerprint ORDER BY ef.id DESC LIMIT 1) AS file_path,
               (SELECT ef.line FROM evidence_findings ef
                 WHERE ef.subject_kind = d.subject_kind AND ef.subject_id = d.subject_id
                   AND ef.fingerprint = d.fingerprint ORDER BY ef.id DESC LIMIT 1) AS line
        FROM finding_dispositions d
        JOIN reviews r ON r.id = d.subject_id
        JOIN users u ON u.id = d.decided_by
        WHERE d.subject_kind = 'review' AND d.status = 'exempted'
        ORDER BY d.expires_at ASC
      `,
      )
      .all()
    sendJson(ctx.res, 200, {
      exemptions: rows.map((item) => ({
        id: item.id,
        reviewId: item.subject_id,
        reviewTitle: item.review_title,
        fingerprint: item.fingerprint,
        ruleId: item.rule_id || '',
        filePath: item.file_path || '',
        line: item.line || 0,
        reason: item.note,
        approver: item.approver_name,
        approvedAt: item.decided_at,
        expiresAt: item.expires_at,
        active: item.expires_at >= nowIso(),
      })),
    })
  })

  addRoute(routes, 'GET', '/api/artifacts/:id/download', (ctx) => {
    const artifact = db
      .prepare('SELECT * FROM evidence_artifacts WHERE id = ?')
      .get(Number(ctx.params.id))
    if (!artifact || artifact.subject_kind === 'gitlab_mr') {
      throw new HttpError(404, '产物不存在')
    }
    sendArtifactDownload(ctx.res, artifact)
  })

  addRoute(routes, 'GET', '/api/audit', (ctx) => {
    const reviewId = ctx.url.searchParams.get('reviewId')
    const limit = Math.max(1, Math.min(500, Number(ctx.url.searchParams.get('limit')) || 200))
    const rows = (
      reviewId
        ? db
            .prepare(
              `
              SELECT a.*, u.display_name AS actor_name
              FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
              WHERE a.entity_type = 'review' AND a.entity_id = ?
              ORDER BY a.id DESC LIMIT ?
            `,
            )
            .all(String(reviewId), limit)
        : db
            .prepare(
              `
              SELECT a.*, u.display_name AS actor_name
              FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
              ORDER BY a.id DESC LIMIT ?
            `,
            )
            .all(limit)
    ).map((item) => ({
      id: item.id,
      ts: item.ts,
      actor: item.actor_name || '系统',
      actorId: item.actor_id,
      action: item.action,
      entityType: item.entity_type,
      entityId: item.entity_id,
      detail: parseJson(item.detail_json, null),
      prevHash: item.prev_hash,
      hash: item.hash,
    }))
    sendJson(ctx.res, 200, { events: rows, chain: verifyAuditChain(db) })
  })

  addRoute(routes, 'GET', '/api/reviews/:id/audit', (ctx) => {
    const row = reviewRow(ctx.params.id)
    const rows = db
      .prepare(
        `
        SELECT a.*, u.display_name AS actor_name
        FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.entity_type = 'review' AND a.entity_id = ?
        ORDER BY a.id DESC
      `,
      )
      .all(String(row.id))
      .map((item) => ({
        id: item.id,
        ts: item.ts,
        actor: item.actor_name || '系统',
        action: item.action,
        detail: parseJson(item.detail_json, null),
        prevHash: item.prev_hash,
        hash: item.hash,
      }))
    sendJson(ctx.res, 200, { events: rows })
  })

  addRoute(routes, 'GET', '/api/metrics', async (ctx) => {
    const reviewRows = db
      .prepare(
        `
        SELECT r.*, p.name AS project_name, p.location AS project_location,
               p.settings_json AS project_settings_json, p.domain AS project_domain,
               u.display_name AS author_name, u.username AS author_username
        FROM reviews r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = r.author_id
        ORDER BY r.id DESC
      `,
      )
      .all()
    const reviews = await serializeReviewsWithRefCheck(reviewRows)
    const byStatus = {}
    const bySafety = {}
    const gatePass = {}
    const gateTotal = {}
    for (const review of reviews) {
      byStatus[review.status] = (byStatus[review.status] || 0) + 1
      bySafety[review.safetyLevel] = (bySafety[review.safetyLevel] || 0) + 1
      for (const gate of review.gates) {
        gateTotal[gate.kind] = (gateTotal[gate.kind] || 0) + 1
        if (gate.status === 'passed') gatePass[gate.kind] = (gatePass[gate.kind] || 0) + 1
      }
    }
    const currentFindingRows = db
      .prepare(
        `
        SELECT f.* FROM evidence_findings f
        JOIN evidence_runs er ON er.id = f.run_id
        WHERE er.subject_kind = 'review'
          AND er.id = (
            SELECT MAX(e2.id) FROM evidence_runs e2
            WHERE e2.subject_kind = er.subject_kind
              AND e2.subject_id = er.subject_id
              AND e2.gate_kind = er.gate_kind
          )
      `,
      )
      .all()
    const findings = currentFindingRows
    const exemptions = db
      .prepare(
        "SELECT subject_id AS review_id, fingerprint, expires_at FROM finding_dispositions WHERE subject_kind = 'review' AND status = 'exempted'",
      )
      .all()
    const activeExemptions = exemptions.filter((item) => item.expires_at >= nowIso()).length
    const gateRuns = db
      .prepare("SELECT * FROM evidence_runs WHERE subject_kind = 'review'")
      .all()
    const completedRuns = gateRuns.filter((run) => ['passed', 'failed'].includes(run.status))
    const passedRuns = completedRuns.filter((run) => run.status === 'passed')
    const decisionRows = db
      .prepare(
        "SELECT review_id, MIN(decided_at) AS first_decision FROM review_reviewers WHERE decided_at IS NOT NULL GROUP BY review_id",
      )
      .all()
    const reviewCreated = new Map(reviewRows.map((row) => [row.id, row.created_at]))
    const reviewHours = decisionRows
      .map((row) => {
        const created = reviewCreated.get(row.review_id)
        if (!created) return null
        return Math.max(0, (new Date(row.first_decision).getTime() - new Date(created).getTime()) / 3600000)
      })
      .filter((value) => value !== null)
    const latestResource = db
      .prepare(
        `
        SELECT details_json, finished_at FROM evidence_runs
        WHERE gate_kind = 'resource' AND status = 'passed' AND subject_kind = 'review'
        ORDER BY id DESC LIMIT 1
      `,
      )
      .get()
    const daily = {}
    for (const review of reviews) {
      const day = review.createdAt.slice(0, 10)
      daily[day] = (daily[day] || 0) + 1
    }
    const today = new Date()
    const trend = Array.from({ length: 14 }, (_, index) => {
      const date = new Date(today.getTime() - (13 - index) * 86400000)
      const key = date.toISOString().slice(0, 10)
      return { date: key, count: daily[key] || 0 }
    })
    const team = db
      .prepare('SELECT * FROM users WHERE active = 1 ORDER BY id')
      .all()
      .map((row) => ({
        ...publicUser(row),
        load: userLoad(row.id),
        approvals: db
          .prepare(
            "SELECT COUNT(*) AS count FROM review_reviewers WHERE user_id = ? AND status = 'approved'",
          )
          .get(row.id).count,
      }))
    const gateKinds = GATE_KINDS.map((kind) => ({
      kind,
      label: GATE_LABELS[kind],
      total: gateTotal[kind] || 0,
      passed: gatePass[kind] || 0,
    }))
    sendJson(ctx.res, 200, {
      summary: {
        totalReviews: reviews.length,
        openReviews: reviews.filter((review) => review.status !== '可合并').length,
        mergeable: reviews.filter((review) => review.mergeable).length,
        blocked: reviews.filter((review) => review.status === '阻塞').length,
        pending: reviews.filter((review) => review.status === '待评审').length,
        blockingFindings: findings.filter(
          (finding) =>
            finding.severity === 'blocking' &&
            !exemptions.some(
              (exemption) =>
                exemption.review_id === finding.subject_id &&
                exemption.fingerprint === finding.fingerprint &&
                exemption.expires_at >= nowIso(),
            ),
        ).length,
        advisoryFindings: findings.filter((finding) => finding.severity === 'advisory').length,
        activeExemptions,
        gatePassRate: completedRuns.length
          ? Math.round((passedRuns.length / completedRuns.length) * 100)
          : null,
        avgFirstDecisionHours: reviewHours.length
          ? Number((reviewHours.reduce((sum, value) => sum + value, 0) / reviewHours.length).toFixed(2))
          : null,
      },
      byStatus,
      bySafety,
      byGateKind: gateKinds,
      trend,
      latestResource: latestResource
        ? { ...parseJson(latestResource.details_json, {}).metrics, at: latestResource.finished_at }
        : null,
      team,
      policies: db
        .prepare('SELECT * FROM policies')
        .all()
        .map(policyRowToJson),
    })
  })

  addRoute(routes, 'GET', '/api/reviews/:id/report', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const review = await serializeReviewWithRefCheck(row)
    const lines = [
      `# 代码评审与质量门禁报告 · MR !${review.id}`,
      '',
      `- 项目：${review.projectName}`,
      `- 标题：${review.title}`,
      `- 作者：${review.author.displayName} (${review.author.username})`,
      `- 安全等级：${review.safetyLevel}`,
      `- 代码域：${review.domain}`,
      `- 源引用：${review.sourceRef} @ ${review.sourceCommit}`,
      `- 目标引用：${review.targetRef} @ ${review.targetCommit}`,
      `- 合并基：${review.mergeBase}`,
      `- 创建时间：${review.createdAt}`,
      `- 报告生成时间：${nowIso()}`,
      `- 当前结论：${review.status}`,
      '',
      '## 1. 阻断项',
      '',
      ...(review.blockers.length ? review.blockers.map((item) => `- ${item}`) : ['- 无']),
      '',
      '## 2. 评审人结论',
      '',
      '| 评审人 | 角色 | 状态 | 资质有效 | 说明 | 时间 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...review.reviewers.map(
        (item) =>
          `| ${item.displayName} | ${REVIEW_ROLE_LABELS[item.reviewRole] || item.reviewRole} | ${item.status} | ${item.qualified ? '是' : '否'} | ${String(item.note || '').replace(/\|/g, '\\|')} | ${item.decidedAt || ''} |`,
      ),
      '',
      '## 3. 嵌入式检查清单',
      '',
      '| 项 | 分类 | 关键项 | 状态 | 内容 |',
      '| --- | --- | --- | --- | --- |',
      ...review.checklist.map(
        (item) =>
          `| ${item.itemId} | ${item.category} | ${item.keyItem ? '是' : '否'} | ${item.status} | ${item.title} |`,
      ),
      '',
      '## 4. 需求与测试追溯',
      '',
      review.trace.links.length
        ? '| 需求 ID | 测试用例 ID |'
        : '未建立追溯关系。',
      ...(review.trace.links.length ? ['| --- | --- |'] : []),
      ...review.trace.links.map((link) => `| ${link.requirementId} | ${link.testCaseId} |`),
      '',
      '## 5. 质量门禁与资源证据',
      '',
      '| 门禁 | 必需 | 状态 | 摘要 | 完成时间 |',
      '| --- | --- | --- | --- | --- |',
      ...review.gates.map(
        (gate) =>
          `| ${gate.label} | ${gate.required ? '是' : '否'} | ${gate.status} | ${String(gate.summary).replace(/\|/g, '\\|')} | ${gate.finishedAt || ''} |`,
      ),
      '',
      '## 6. 扫描发现与豁免',
      '',
      '| 工具 | 规则 | 位置 | 级别 | 状态 | 说明 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...review.findings.map(
        (finding) =>
          `| ${finding.tool} | ${finding.ruleId} | ${finding.filePath}:${finding.line} | ${finding.severity} | ${finding.exempted ? `已豁免至 ${finding.exemption?.expiresAt}` : '待处理'} | ${String(finding.message).replace(/\|/g, '\\|')} |`,
      ),
      '',
      '## 7. 构建产物摘要',
      '',
      ...(review.artifacts.length
        ? review.artifacts.map(
            (artifact) =>
              `- ${artifact.fileName} · ${artifact.size} bytes · SHA-256 ${artifact.sha256}`,
          )
        : ['- 暂无归档产物']),
      '',
      '---',
      '本报告由实际数据库记录生成；外部工具结论由配置命令与 SARIF/覆盖率/资源报告决定。',
    ]
    const safeName = encodeURIComponent(`review-${review.id}-report.md`)
    sendText(ctx.res, 200, lines.join('\n'), 'text/markdown; charset=utf-8', {
      'Content-Disposition': `attachment; filename*=UTF-8''${safeName}`,
    })
  })

  addRoute(routes, 'GET', '/api/reviews/:id/trace.csv', async (ctx) => {
    const row = reviewRow(ctx.params.id)
    const review = await serializeReviewWithRefCheck(row)
    const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`
    const csv = [
      ['需求ID', '测试用例ID', '安全等级', 'MR', '代码位置', '状态']
        .map(escape)
        .join(','),
      ...review.trace.links.map((link) =>
        [
          link.requirementId,
          link.testCaseId,
          review.safetyLevel,
          `!${review.id}`,
          `${review.sourceRef} -> ${review.targetRef}`,
          review.trace.complete ? '已关联' : '待补齐',
        ]
          .map(escape)
          .join(','),
      ),
    ].join('\n')
    sendText(ctx.res, 200, '\ufeff' + csv, 'text/csv; charset=utf-8', {
      'Content-Disposition': `attachment; filename*=UTF-8''review-${review.id}-trace.csv`,
    })
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const method = req.method || 'GET'
    if (url.pathname.startsWith('/api/')) {
      try {
        const route = routes.find((item) => {
          if (item.method !== method) return false
          return item.regex.test(url.pathname)
        })
        if (!route) throw new HttpError(404, '接口不存在')
        const match = route.regex.exec(url.pathname)
        const params = {}
        route.names.forEach((name, index) => {
          params[name] = decodeURIComponent(match[index + 1])
        })
        const user = currentUser(req)
        if (!route.public && !user) throw new HttpError(401, '未登录或会话已过期')
        let cachedBody
        const ctx = {
          req,
          res,
          url,
          params,
          user,
          body: async () => {
            if (cachedBody === undefined) cachedBody = await readJsonBody(req)
            return cachedBody
          },
        }
        await route.handler(ctx)
      } catch (error) {
        const status = error instanceof HttpError ? error.statusCode : Number(error.statusCode) || 500
        if (status >= 500) console.error('[api-error]', error)
        sendJson(res, status, { error: error.message || '服务器内部错误' })
      }
      return
    }
    if (staticDir && existsSync(staticDir)) {
      try {
        const requested = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
        let file = path.resolve(staticDir, `.${requested}`)
        if (!file.startsWith(staticDir + path.sep) && file !== staticDir) {
          throw new Error('非法路径')
        }
        if (!existsSync(file) || statSync(file).isDirectory()) {
          file = path.join(staticDir, 'index.html')
        }
        if (existsSync(file)) {
          const extension = path.extname(file).toLowerCase()
          const types = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
            '.woff2': 'font/woff2',
            '.woff': 'font/woff',
            '.json': 'application/json; charset=utf-8',
          }
          const content = readFileSync(file)
          res.writeHead(200, {
            'Content-Type': types[extension] || 'application/octet-stream',
            'Content-Length': content.length,
            'Cache-Control': extension === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
          })
          res.end(content)
          return
        }
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(error.message)
        return
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  return {
    server,
    db,
    dbPath,
    artifactRoot,
    repoMirrorRoot,
    close: () => {
      try {
        db.close()
      } catch {
        // 已关闭时忽略
      }
    },
  }
}
