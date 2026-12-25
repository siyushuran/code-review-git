export type SafetyLevel =
  | 'ASIL-D'
  | 'ASIL-C'
  | 'ASIL-B'
  | 'ASIL-A'
  | 'SIL-4'
  | 'SIL-3'
  | 'SIL-2'
  | 'SIL-1'
  | 'QA'

export interface User {
  id: number
  username: string
  displayName: string
  isAdmin: boolean
  roles: string[]
  levels: SafetyLevel[]
  qualificationExpiry: string | null
  active: boolean
  createdAt: string
  load?: number
  approvals?: number
}

export interface AuthStatus {
  initialized: boolean
  user: User | null
  safetyLevels: SafetyLevel[]
  userRoles: string[]
}

export interface Policy {
  level: SafetyLevel
  label: string
  minApprovers: number
  requiredRoles: string[]
  requireQualification: boolean
  requireTrace: boolean
  lineCoverage: number
  branchCoverage: number
  mcdcCoverage: number
  slaResponseHours: number
  slaTotalHours: number
  ruleProfile: string
  refDrift?: {
    sourceDrifted: boolean
    targetDrifted: boolean
    sourceCurrent: string | null
    targetCurrent: string | null
    sourceError: string | null
    targetError: string | null
  }
}

export interface GateSettings {
  command: string
  timeoutSec: number
  artifacts?: string[]
  sarifPath?: string
  coveragePath?: string
  metricsPath?: string
  flashBudgetBytes?: number | null
  ramBudgetBytes?: number | null
  stackBudgetBytes?: number | null
}

export interface ProjectSettings {
  requiredGates: string[]
  allowDynamicMemory: boolean
  disabledRules: string[]
  build: GateSettings
  scan: GateSettings
  test: GateSettings
  resource: GateSettings
}

export interface Project {
  id: number
  name: string
  location: string
  isRemoteClone: boolean
  defaultBranch: string
  domain: string
  settings: ProjectSettings
  reviewCount: number
  createdAt: string
  updatedAt: string
}

export interface Reviewer {
  userId: number
  username: string
  displayName: string
  roles: string[]
  levels: SafetyLevel[]
  qualificationExpiry: string | null
  qualified: boolean
  reviewRole: string
  status: 'pending' | 'approved' | 'changes_requested' | 'rejected'
  note: string
  decidedAt: string | null
  assignedAt: string
}

export interface ChecklistItem {
  itemId: string
  title: string
  detail: string
  category: string
  keyItem: boolean
  status: 'pending' | 'pass' | 'risk'
  updatedBy: number | null
  updatedAt: string | null
}

export interface TraceLink {
  requirementId: string
  testCaseId: string
  createdAt: string
}

export interface Finding {
  id: number
  reviewId: number
  filePath: string
  line: number
  ruleId: string
  category: string
  severity: 'blocking' | 'advisory'
  message: string
  tool: string
  fingerprint: string
  exempted: boolean
  exemption: {
    reason: string
    expiresAt: string
    approverId: number
  } | null
  disposition?: GitLabRiskDisposition | null
}

export interface GateArtifact {
  id: number
  gateRunId: number
  kind: string
  fileName: string
  originalPath: string
  sha256: string
  size: number
  createdAt: string
  downloadUrl: string
}

export interface GateRun {
  id: number
  kind: string
  label: string
  status:
    | 'running'
    | 'passed'
    | 'failed'
    | 'not_configured'
    | 'missing_report'
    | 'missing_metrics'
    | 'stale'
  recordedStatus: string
  fresh?: boolean
  targetId?: number
  targetContextHash?: string
  summary: string
  output: string
  details: Record<string, unknown>
  producer?: string
  toolVersion?: string
  command?: string
  environmentDigest?: string
  rawReportPath?: string
  rawReportSha256?: string
  sourceCommit?: string
  baseCommit?: string
  policyLevel?: string
  policyVersion?: string
  engineVersion?: string
  staticRulesVersion?: string
  invokedBy: number | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  required: boolean
  artifacts: GateArtifact[]
  findings?: Finding[]
}

export interface GateKind {
  kind: string
  label: string
  required: boolean
  configured: boolean
}

export interface Review {
  id: number
  projectId: number
  projectName: string
  projectDomain: string
  title: string
  description: string
  sourceRef: string
  targetRef: string
  sourceCommit: string
  targetCommit: string
  mergeBase: string
  safetyLevel: SafetyLevel
  domain: string
  author: { id: number; username: string; displayName: string }
  createdAt: string
  updatedAt: string
  status: '待评审' | '阻塞' | '可合并'
  mergeable: boolean
  blockers: string[]
  hardFailures: string[]
  priority: string
  policy: Policy
  reviewers: Reviewer[]
  approvals: number
  requiredApprovals: number
  checklist: ChecklistItem[]
  keyChecklistIncomplete: number
  trace: {
    links: TraceLink[]
    requirements: string[]
    testCases: string[]
    complete: boolean
    required: boolean
  }
  gates: GateRun[]
  requiredGateKinds: string[]
  gateKinds: GateKind[]
  findings: Finding[]
  artifacts: GateArtifact[]
  stats: { comments: number; openComments: number; verificationPending: number }
  sla: {
    responseHours: number
    totalHours: number
    firstResponseOverdue: boolean
    overdue: boolean
    remainingMs: number
    dueAt: string
  }
  ruleProfile: string
}

export interface DiffLine {
  kind: 'context' | 'add' | 'del'
  old: number | null
  new: number | null
  code: string
}

export interface DiffHunk {
  header: string
  section: string
  oldStart: number
  newStart: number
  lines: DiffLine[]
}

export interface DiffFile {
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'type-changed'
  glyph: string
  oldPath: string | null
  newPath: string | null
  path: string
  binary: boolean
  language: string
  additions: number
  deletions: number
  hunks: DiffHunk[]
}

export interface ReviewDiff {
  diff: {
    baseCommit: string
    sourceCommit: string
    totalAdditions: number
    totalDeletions: number
    files: DiffFile[]
  }
  reviewedFiles: string[]
  viewedByMe: string[]
}

export interface CommentReply {
  id: number
  body: string
  author: { id: number; username: string; displayName: string }
  createdAt: string
}

export interface ReviewComment {
  id: number
  filePath: string
  lineNew: number | null
  lineOld: number | null
  side: 'new' | 'old'
  category: string
  severity: 'high' | 'medium' | 'normal'
  body: string
  author: { id: number; username: string; displayName: string }
  needsVerification: boolean
  resolved: boolean
  createdAt: string
  updatedAt: string
  replies: CommentReply[]
}

export interface AuditEvent {
  id: number
  ts: string
  actor: string
  actorId: number | null
  action: string
  entityType: string
  entityId: string
  detail: unknown
  prevHash: string
  hash: string
}

export interface ExemptionLedgerItem {
  id: number
  reviewId: number
  reviewTitle: string
  fingerprint: string
  ruleId: string
  filePath: string
  line: number
  reason: string
  approver: string
  approvedAt: string
  expiresAt: string
  active: boolean
}

export interface MetricsResponse {
  summary: {
    totalReviews: number
    openReviews: number
    mergeable: number
    blocked: number
    pending: number
    blockingFindings: number
    advisoryFindings: number
    activeExemptions: number
    gatePassRate: number | null
    avgFirstDecisionHours: number | null
  }
  byStatus: Record<string, number>
  bySafety: Record<string, number>
  byGateKind: Array<{ kind: string; label: string; total: number; passed: number }>
  trend: Array<{ date: string; count: number }>
  latestResource: {
    flashBytes?: number
    ramBytes?: number
    stackBytes?: number
    heapBytes?: number
    at?: string
  } | null
  team: User[]
  policies: Policy[]
}

export interface GitLabConnection {
  id: number
  name: string
  baseUrl: string
  gitlabUserId: number | null
  username: string
  displayName: string
  avatarUrl: string | null
  lastSyncAt: string | null
  lastSyncError: string | null
  createdAt: string
  updatedAt: string
  openMrCount: number
  pendingApprovalCount: number
  authScheme: 'private-token' | 'bearer' | string
  hasWriteToken: boolean
}

export interface GitLabUser {
  id: number
  username: string
  name: string
  avatarUrl?: string | null
  webUrl?: string | null
}

export interface GitLabLabel {
  name: string
  color: string | null
  description: string | null
}

export interface GitLabPipeline {
  id: number | null
  status: string | null
  ref: string | null
  sha: string | null
  webUrl: string | null
}

export interface GitLabMrSummary {
  id: number
  connectionId: number
  connectionName: string
  baseUrl: string
  gitlabUserId: number
  projectId: number
  projectPath: string
  iid: number
  title: string
  description: string
  state: string
  draft: boolean
  webUrl: string
  author: GitLabUser
  sourceBranch: string
  targetBranch: string
  sha: string
  mergeStatus: string | null
  detailedMergeStatus: string | null
  hasConflicts: boolean
  blockingDiscussionsResolved: boolean | null
  reviewers: GitLabUser[]
  assignees: GitLabUser[]
  labels: GitLabLabel[]
  safetyLevel: SafetyLevel | null
  pipeline: GitLabPipeline | null
  approvalsRequired: number | null
  approvalsLeft: number | null
  approvedBy: GitLabUser[]
  userCanApprove: boolean
  userApproved: boolean
  userNotesCount: number
  createdAtGitlab: string | null
  updatedAtGitlab: string | null
  syncedAt: string
  remoteMissing: boolean
  totalDiscussions: number
  unresolvedDiscussions: number
}

export interface GitLabDiscussionNote {
  id: number
  type: string | null
  body: string
  system: boolean
  resolvable: boolean
  resolved: boolean
  resolvedBy: GitLabUser | null
  position: {
    position_type?: string
    new_path?: string
    old_path?: string
    new_line?: number | null
    old_line?: number | null
    head_sha?: string
    base_sha?: string
    start_sha?: string
  } | null
  author: GitLabUser
  createdAt: string | null
  updatedAt: string | null
  noteableType: string | null
  confidential: boolean
}

export interface GitLabDiscussion {
  id: string
  individualNote: boolean
  resolved: boolean
  resolvable: boolean
  position: GitLabDiscussionNote['position']
  notes: GitLabDiscussionNote[]
  filePath: string | null
  line: number | null
}

export interface GitLabMr extends GitLabMrSummary {
  baseSha: string | null
  headSha: string
  startSha: string | null
  mergeBaseSha: string | null
  diff: {
    baseCommit: string | null
    sourceCommit: string
    totalAdditions: number
    totalDeletions: number
    files: DiffFile[]
  }
  discussions: GitLabDiscussion[]
  canWrite: boolean
}

export interface GitLabRiskDisposition {
  status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened' | 'exempted'
  effectiveStatus?: string
  note: string
  decidedAt: string
  decidedBy?: number | null
  decidedByName: string
  expiresAt?: string | null
  expired?: boolean
  evidence?: {
    runId: number
    contextHash: string
    sourceCommit: string
    snippetSha256: string
    sourceStatus: string
  }
}

export type GitLabRiskLevel = 'high' | 'medium' | 'low'

export interface GitLabRiskFinding {
  fingerprint: string
  ruleId: string
  title: string
  category: string
  dimension?: string
  dimensionLabel?: string
  severity: 'high' | 'medium' | 'info'
  confidence: string
  message: string
  reviewQuestion: string
  filePath: string
  line: number
  side: 'new'
  source: string
  disposition: GitLabRiskDisposition | null
}

export interface GitLabRiskDimension {
  id: string
  label: string
  scope: string
  status: 'high' | 'medium' | 'info' | 'none'
  findingCount: number
  highFindings: number
  mediumFindings: number
  infoFindings: number
}

export interface GitLabRiskReference {
  symbol: string
  symbolKind: string
  repositoryId: number
  repositoryName: string
  filePath: string
  line: number
  kind: 'header' | 'call' | 'reference'
  relation: 'same-repository' | 'cross-repository-name-match'
  snippet: string
}

export interface GitLabRiskFile {
  path: string
  oldPath: string
  status: string
  category: string
  categoryKey: string
  riskLevel: GitLabRiskLevel
  additions: number
  deletions: number
  contextRepository: { id: number; name: string } | null
  contextError: string
  changedFunctions: Array<{ name: string; startLine: number; endLine: number }>
  changedSymbols: Array<{ name: string; kind: string; line?: number }>
  touchedCalls: string[]
  references: GitLabRiskReference[]
  referenceSummary: {
    total: number
    files: number
    calls: number
    headers: number
    candidates: number
  }
  referenceScanComplete: boolean
  churn: {
    repositoryId: number
    repositoryName: string
    commits: number
    fixLikeCommits: number
    latestCommitAt: string | null
    recentSubjects: string[]
  } | null
  findings: GitLabRiskFinding[]
}

export interface GitLabRiskAnalysis {
  id: number
  mrId: number
  subjectHash: string
  headSha: string
  mappingHash: string
  diffHash: string
  analyzerVersion: string
  input: Record<string, unknown>
  analyzedAt: string
  analyzedBy: number | null
  fresh: boolean
  staleReason: string | null
  baseSha: string | null
  summary: {
    analyzedFiles: number
    contextFiles: number
    contextAttempts: number
    highRiskFiles: number
    mediumRiskFiles: number
    lowRiskFiles: number
    highFindings: number
    mediumFindings: number
    infoFindings: number
    changedFunctions: number
    crossFileReferences: number
    repositoryWarnings: number
    referenceWarnings: number
  }
  dimensions?: GitLabRiskDimension[]
  topFindings: GitLabRiskFinding[]
  files: GitLabRiskFile[]
  repositories: Array<{
    id: number
    name: string
    location: string
    primary: boolean
    readable: boolean
    commitPresent: boolean
    message: string
    headSha: string
  }>
}

export interface GitLabProjectSuggestion {
  projectId: number
  name: string
  domain: string
  location: string
  defaultBranch: string
  score: number
  recommended: boolean
  reasons: string[]
  selected: boolean
}

export interface GitLabRiskContext {
  mrId: number
  currentHeadSha: string
  mapping: {
    confirmed: boolean
    projects: Array<{
      projectId: number
      name: string
      domain: string
      location: string
      primary: boolean
      sortOrder: number
      revision: string
      confirmedAt: string
      confirmedByName: string
    }>
  }
  suggestions: GitLabProjectSuggestion[]
  analysis: GitLabRiskAnalysis | null
  evidence: GitLabEvidence
}

export type EvidenceStatus =
  | 'not_run'
  | 'not_configured'
  | 'running'
  | 'passed'
  | 'failed'
  | 'missing_report'
  | 'missing_metrics'
  | 'stale'

export interface EvidenceFinding {
  id: number
  runId: number
  filePath: string
  line: number
  ruleId: string
  category: string
  severity: 'blocking' | 'advisory' | string
  message: string
  tool: string
  fingerprint: string
  disposition?: GitLabRiskDisposition | null
}

export interface EvidenceSourceLine {
  number: number
  text: string
  focus: boolean
}

export interface FindingSource {
  filePath: string
  line: number
  sourceCommit: string
  repositoryName: string
  contextLines: number
  available: boolean
  reason?: string
  message?: string
  fileLineCount?: number
  snippetSha256?: string
  range: {
    startLine: number
    endLine: number
    focusLine: number
  } | null
  lines: EvidenceSourceLine[]
}

export interface EvidenceSource extends FindingSource {
  findingId: number
  runId: number
}

export interface RiskFindingSource extends FindingSource {
  analysisId: number
  fingerprint: string
  repositoryId: number
}

export interface EvidenceFindingCounts {
  total: number
  blocking: number
  advisory: number
}

export interface EvidenceFindingsWindow {
  offset: number
  limit: number
  hasMore: boolean
}

export interface EvidenceFindingsPage {
  runId: number
  kind: string
  targetContextHash: string
  findings: EvidenceFinding[]
  findingsTotal: number
  findingCounts: EvidenceFindingCounts
  findingsWindow: EvidenceFindingsWindow
}

export interface EvidenceScanScope {
  scope: 'changed-units' | 'impacted-units' | 'full' | 'tool-defined' | string
  targets: number | null
  projectUnits: number | null
  dependencyGraph: string
  fallbackReason: string
  outsideScopeSources?: string[]
}

export interface EvidenceScanComparison {
  baseline: EvidenceFindingCounts
  source: EvidenceFindingCounts
  introduced: EvidenceFindingCounts
  legacy: EvidenceFindingCounts
  resolved: EvidenceFindingCounts
}

export interface EvidenceRunDetails {
  scanScope?: EvidenceScanScope
  comparison?: EvidenceScanComparison
  baseline?: {
    exitCode?: number
    timedOut?: boolean
    rawReportPath?: string
    rawReportSha256?: string
    parseError?: string | null
    missingReport?: boolean
    error?: string
  }
  [key: string]: unknown
}

export interface EvidenceRun {
  kind: string
  label: string
  status: EvidenceStatus
  recordedStatus: string
  fresh: boolean
  summary: string
  runId: number | null
  targetId?: number
  targetContextHash?: string
  sourceCommit?: string
  baseCommit?: string
  policyLevel?: string
  policyVersion?: string
  engineVersion?: string
  staticRulesVersion?: string
  output?: string
  details?: EvidenceRunDetails
  producer?: string
  toolVersion?: string
  command?: string
  environmentDigest?: string
  rawReportPath?: string
  rawReportSha256?: string
  invokedBy?: number | null
  startedAt?: string
  finishedAt?: string | null
  durationMs?: number | null
  findingsTotal: number
  findingCounts: EvidenceFindingCounts
  findingsWindow: EvidenceFindingsWindow
  findings: EvidenceFinding[]
  artifacts: GateArtifact[]
}

export interface GitLabEvidence {
  currentContextHash: string
  latestTargetId: number | null
  kinds: EvidenceRun[]
}

export interface GitLabRiskRepositoryRefresh {
  projectId: number
  name: string
  refreshed: boolean
  output: string
}

export interface GitLabRiskRepositoryRefreshResult {
  risk: GitLabRiskContext
  refresh: GitLabRiskRepositoryRefresh[]
}

export const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  developer: '开发',
  module_owner: '模块负责人',
  fse: '功能安全工程师',
  independent: '独立验证',
  hardware: '硬件工程师',
}

export const LEVELS: SafetyLevel[] = [
  'ASIL-D',
  'ASIL-C',
  'ASIL-B',
  'ASIL-A',
  'SIL-4',
  'SIL-3',
  'SIL-2',
  'SIL-1',
  'QA',
]

export const ASSIGNABLE_ROLES = ['developer', 'module_owner', 'fse', 'independent', 'hardware']
