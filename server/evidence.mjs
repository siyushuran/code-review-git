import { createHash } from 'node:crypto'

export const EVIDENCE_KINDS = ['static', 'scan', 'build', 'test', 'resource']

export const EVIDENCE_LABELS = {
  static: '内部静态规则',
  scan: '外部规范扫描',
  build: '交叉编译 / 构建',
  test: '单元测试与覆盖率',
  resource: '资源占用分析',
}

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
    policyLevel: 'EVIDENCE',
    policyVersion: sha256Text('gitlab-evidence-v1'),
    settingsHash: hashStable(settings || {}),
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

export function dispositionView(row, now = new Date().toISOString()) {
  if (!row) return null
  const expiresAt = row.expires_at || null
  const expired = Boolean(expiresAt) && String(expiresAt) < now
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
  }
}
