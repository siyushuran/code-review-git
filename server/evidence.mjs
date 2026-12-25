import { createHash } from 'node:crypto'

export const EVIDENCE_KINDS = ['static', 'scan', 'build', 'test', 'resource']

export const EVIDENCE_LABELS = {
  static: '内部静态规则',
  scan: '外部规范扫描',
  build: '交叉编译 / 构建',
  test: '单元测试与覆盖率',
  resource: '资源占用分析',
}

export const BUILTIN_RULES = [
  {
    id: 'SG-UNSAFE-API',
    category: '缓冲区安全',
    severity: 'blocking',
    pattern: /\b(?:gets|strcpy|strcat|sprintf|vsprintf)\s*\(/,
    message: '使用了无边界保证的字符串 API，请改用带长度边界的实现或补充可证明安全的封装。',
  },
  {
    id: 'SG-DYNAMIC-MEMORY',
    category: '资源与内存',
    severity: 'blocking',
    pattern: /\b(?:malloc|calloc|realloc|free)\s*\(/,
    message: '安全关键嵌入式代码中发现动态内存调用；如项目允许动态分配，请在项目设置中显式开启。',
  },
  {
    id: 'SG-PENDING-MARKER',
    category: '可维护性',
    severity: 'advisory',
    pattern: /\b(?:TODO|FIXME|XXX)\b/,
    message: '变更中仍包含待办标记，请在合并前确认是否闭环。',
  },
]

export const GATE_ENGINE_VERSION = 'gate-engine-v3'

export const STATIC_RULES_VERSION = hashStable({
  version: 'static-rules-v1',
  rules: BUILTIN_RULES.map((rule) => ({
    id: rule.id,
    category: rule.category,
    severity: rule.severity,
    pattern: rule.pattern.source,
    flags: rule.pattern.flags,
    message: rule.message,
  })),
})

export const EVIDENCE_STATUSES = [
  'not_run',
  'not_configured',
  'running',
  'passed',
  'failed',
  'missing_report',
  'missing_metrics',
  'stale',
]

export const FINDING_DISPOSITION_STATUSES = [
  'confirmed',
  'dismissed',
  'fixed',
  'reopened',
  'exempted',
]

export function sha256Text(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item === undefined ? null : item)).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  const text = JSON.stringify(value)
  return text === undefined ? 'null' : text
}

export function hashStable(value) {
  return sha256Text(stableJson(value))
}

export function policyVersion(policy) {
  return hashStable({
    kind: 'policy-v1',
    lineCoverage: Number(policy?.line_coverage ?? policy?.lineCoverage ?? 0),
    branchCoverage: Number(policy?.branch_coverage ?? policy?.branchCoverage ?? 0),
    mcdcCoverage: Number(policy?.mcdc_coverage ?? policy?.mcdcCoverage ?? 0),
    ruleProfile: String(policy?.rule_profile ?? policy?.ruleProfile ?? ''),
  })
}

export function evidencePolicy() {
  return {
    level: 'EVIDENCE',
    lineCoverage: 0,
    branchCoverage: 0,
    mcdcCoverage: 0,
    ruleProfile: '运行时证据模式',
  }
}

export function reviewTargetContext({
  subjectId,
  projectId,
  sourceCommit,
  baseCommit,
  targetCommit,
  sourceRef,
  targetRef,
  policyLevel,
  policy,
  settings,
}) {
  const fields = {
    subjectKind: 'review',
    subjectId: Number(subjectId),
    projectId: Number(projectId),
    sourceCommit: String(sourceCommit || ''),
    baseCommit: String(baseCommit || ''),
    targetCommit: String(targetCommit || ''),
    sourceRef: String(sourceRef || ''),
    targetRef: String(targetRef || ''),
    policyLevel: String(policyLevel || ''),
    policyVersion: policyVersion(policy),
    settingsHash: hashStable(settings || {}),
    engineVersion: GATE_ENGINE_VERSION,
    staticRulesVersion: STATIC_RULES_VERSION,
  }
  return { ...fields, contextHash: hashStable(fields) }
}

export function gitlabTargetContext({
  subjectId,
  primaryProjectId,
  headSha,
  mergeBaseSha,
  baseSha,
  startSha,
  sourceBranch,
  targetBranch,
  policyLevel,
  policy,
  diffHash,
  mappingHash,
  mappings,
  repositories,
  settings,
}) {
  const fields = {
    subjectKind: 'gitlab_mr',
    subjectId: Number(subjectId),
    projectId: Number(primaryProjectId),
    sourceCommit: String(headSha || ''),
    baseCommit: String(mergeBaseSha || baseSha || ''),
    targetCommit: String(mergeBaseSha || baseSha || ''),
    sourceRef: String(sourceBranch || ''),
    targetRef: String(targetBranch || ''),
    mergeBaseSha: String(mergeBaseSha || ''),
    startSha: String(startSha || ''),
    policyLevel: String(policyLevel || 'QA'),
    policyVersion: policyVersion(policy),
    settingsHash: hashStable(settings || {}),
    engineVersion: GATE_ENGINE_VERSION,
    staticRulesVersion: STATIC_RULES_VERSION,
    diffHash: String(diffHash || ''),
    mappingHash: String(mappingHash || ''),
    mappings: [...(mappings || [])]
      .map((item) => ({
        projectId: Number(item.id ?? item.projectId),
        primary: Boolean(item.is_primary ?? item.primary ?? item.isPrimary),
        order: Number(item.sort_order ?? item.sortOrder ?? 0),
        revision: String(item.revision || ''),
      }))
      .sort((left, right) => left.order - right.order || left.projectId - right.projectId),
    repositories: [...(repositories || [])]
      .map((item) => ({
        projectId: Number(item.id ?? item.projectId),
        revision: String(item.revision || ''),
        resolvedRevision: String(item.headSha || item.resolvedRevision || ''),
        readable: Boolean(item.readable),
        commitPresent: Boolean(item.commitPresent),
      }))
      .sort((left, right) => left.projectId - right.projectId),
  }
  return { ...fields, contextHash: hashStable(fields) }
}

export function stableFindingFingerprint({
  subjectKind,
  subjectId,
  tool,
  ruleId,
  filePath,
  message,
  occurrence = 0,
}) {
  return sha256Text(
    [
      subjectKind,
      Number(subjectId),
      tool || '',
      ruleId || '',
      String(filePath || '').replace(/\\/g, '/'),
      message || '',
      Number(occurrence) || 0,
    ].join('|'),
  )
}

export function findingCounts(findings) {
  const rows = Array.isArray(findings) ? findings : []
  return {
    total: rows.length,
    blocking: rows.filter((finding) => finding.severity === 'blocking').length,
    advisory: rows.filter((finding) => finding.severity !== 'blocking').length,
  }
}

export function fingerprintFindings(findings, { subjectKind, subjectId }) {
  const sorted = [...(findings || [])].sort(
    (left, right) =>
      String(left.filePath || '').localeCompare(String(right.filePath || '')) ||
      Number(left.line || 0) - Number(right.line || 0) ||
      String(left.ruleId || '').localeCompare(String(right.ruleId || '')) ||
      String(left.message || '').localeCompare(String(right.message || '')) ||
      String(left.tool || '').localeCompare(String(right.tool || '')),
  )
  const occurrences = new Map()
  return sorted.map((finding) => {
    const tool = String(finding.tool || '')
    const ruleId = String(finding.ruleId || '')
    const filePath = String(finding.filePath || '').replace(/\\/g, '/')
    const message = String(finding.message || '')
    const key = `${tool}|${ruleId}|${filePath}|${message}`
    const occurrence = occurrences.get(key) || 0
    occurrences.set(key, occurrence + 1)
    return {
      ...finding,
      tool,
      ruleId,
      filePath,
      message,
      fingerprint:
        typeof finding.fingerprint === 'string' && finding.fingerprint
          ? finding.fingerprint
          : stableFindingFingerprint({
              subjectKind,
              subjectId,
              tool,
              ruleId,
              filePath,
              message,
              occurrence,
            }),
    }
  })
}

export function compareScanFindings({
  baseline,
  source,
  subjectKind,
  subjectId,
}) {
  const baselineFindings = fingerprintFindings(baseline, { subjectKind, subjectId })
  const sourceFindings = fingerprintFindings(source, { subjectKind, subjectId })
  const baselineByFingerprint = new Map(
    baselineFindings.map((finding) => [finding.fingerprint, finding]),
  )
  const sourceFingerprints = new Set(
    sourceFindings.map((finding) => finding.fingerprint),
  )
  const introduced = []
  const legacy = []
  for (const finding of sourceFindings) {
    const baselineFinding = baselineByFingerprint.get(finding.fingerprint)
    const escalated =
      finding.severity === 'blocking' && baselineFinding?.severity !== 'blocking'
    if (!baselineFinding || escalated) introduced.push(finding)
    else legacy.push(finding)
  }
  const resolved = baselineFindings.filter(
    (finding) => !sourceFingerprints.has(finding.fingerprint),
  )
  return {
    baselineFindings,
    sourceFindings,
    introduced,
    legacy,
    resolved,
    counts: {
      baseline: findingCounts(baselineFindings),
      source: findingCounts(sourceFindings),
      introduced: findingCounts(introduced),
      legacy: findingCounts(legacy),
      resolved: findingCounts(resolved),
    },
  }
}

export function dispositionView(row, now = new Date().toISOString()) {
  if (!row) return null
  const expiresAt = row.expires_at || null
  const expired = Boolean(expiresAt) && String(expiresAt) < now
  const evidenceRunId = Number(row.evidence_run_id) || 0
  return {
    status: row.status,
    effectiveStatus: expired ? 'expired' : row.status,
    note: row.note || '',
    decidedAt: row.decided_at || row.decidedAt || null,
    decidedBy: row.decided_by ?? row.decidedBy ?? null,
    decidedByName: row.decided_by_name ?? row.decidedByName ?? '',
    expiresAt,
    expired,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
    ...(evidenceRunId
      ? {
          evidence: {
            runId: evidenceRunId,
            contextHash: row.evidence_context_hash || '',
            sourceCommit: row.evidence_source_commit || '',
            snippetSha256: row.evidence_snippet_sha256 || '',
            sourceStatus: row.evidence_source_status || '',
          },
        }
      : {}),
  }
}
