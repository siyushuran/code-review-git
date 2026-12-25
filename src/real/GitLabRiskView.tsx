import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock3,
  Download,
  FileCode2,
  GitBranch,
  Link2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api, errorMessage } from '../api'
import type {
  EvidenceFinding,
  EvidenceFindingsPage,
  EvidenceSource,
  FindingSource,
  GitLabEvidence,
  GitLabMr,
  GitLabRiskContext,
  GitLabRiskFinding,
  GitLabRiskLevel,
} from '../types'
import { Button, EmptyState, LoadingBlock, Pill, cn, formatDateTime } from './ui'

const RISK_LABEL: Record<GitLabRiskLevel, string> = {
  high: '高风险',
  medium: '需确认',
  low: '低风险',
}

const RISK_TONE: Record<GitLabRiskLevel, 'red' | 'amber' | 'neutral'> = {
  high: 'red',
  medium: 'amber',
  low: 'neutral',
}

const SEVERITY_LABEL: Record<GitLabRiskFinding['severity'], string> = {
  high: '高风险',
  medium: '需确认',
  info: '提示',
}

const SEVERITY_TONE: Record<GitLabRiskFinding['severity'], 'red' | 'amber' | 'steel'> = {
  high: 'red',
  medium: 'amber',
  info: 'steel',
}

const REFERENCE_LABEL: Record<string, string> = {
  header: '头文件',
  call: '调用点',
  reference: '引用',
}

function sameOrder(left: number[], right: number[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export default function GitLabRiskView({
  mr,
  risk,
  loading,
  busy,
  onReload,
  onConfirmProjects,
  onAnalyze,
  canRefreshRepositories,
  onRefreshRepositories,
  onDisposition,
  onRunEvidence,
  onEvidenceDisposition,
  onOpenInDiff,
  onOpenProjects,
}: {
  mr: GitLabMr
  risk: GitLabRiskContext | null
  loading: boolean
  busy: string
  onReload: () => void
  onConfirmProjects: (
    projects: Array<{ projectId: number; revision: string }>,
  ) => Promise<void>
  onAnalyze: () => Promise<void>
  canRefreshRepositories: boolean
  onRefreshRepositories: () => Promise<void>
  onDisposition: (
    analysisId: number,
    finding: GitLabRiskFinding,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
  onRunEvidence: (kind: string) => Promise<void>
  onEvidenceDisposition: (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
  onOpenInDiff: (path: string) => void
  onOpenProjects: () => void
}) {
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [revisions, setRevisions] = useState<Record<number, string>>({})
  const riskSourceCache = useRef(new Map<string, Promise<FindingSource>>())
  const confirmedIds = risk?.mapping.projects.map((item) => item.projectId) ?? []
  const confirmedRevisionSignature = (risk?.mapping.projects || [])
    .map((item) => `${item.projectId}:${item.primary ? '' : item.revision}`)
    .join('|')
  const recommendedIds = useMemo(
    () =>
      (risk?.suggestions || [])
        .filter((item) => item.recommended)
        .sort((left, right) => right.score - left.score || left.projectId - right.projectId)
        .map((item) => item.projectId),
    [risk?.suggestions],
  )

  useEffect(() => {
    if (!risk) return
    setSelectedIds(
      risk.mapping.confirmed ? confirmedIds : recommendedIds,
    )
    setRevisions(
      Object.fromEntries(
        risk.mapping.projects.map((item) => [
          item.projectId,
          item.primary ? '' : item.revision,
        ]),
      ),
    )
  }, [
    risk?.mrId,
    risk?.currentHeadSha,
    risk?.mapping.confirmed,
    confirmedIds.join(','),
    confirmedRevisionSignature,
    recommendedIds.join(','),
  ])

  if (loading && !risk) {
    return <LoadingBlock label="正在读取本地项目映射与风险分析…" />
  }
  if (!risk) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="无法读取风险分析"
        description="请重新加载，或确认当前 GitLab 连接仍然有效。"
        action={
          <Button variant="secondary" icon={RefreshCw} onClick={onReload}>
            重新加载
          </Button>
        }
      />
    )
  }

  const secondaryMissingRevision = selectedIds
    .slice(1)
    .some((projectId) => !String(revisions[projectId] || '').trim())
  const submittedRevisionSignature = selectedIds
    .map((projectId, index) =>
      `${projectId}:${index === 0 ? '' : String(revisions[projectId] || '').trim()}`,
    )
    .join('|')
  const mappingDirty =
    !risk.mapping.confirmed ||
    !sameOrder(selectedIds, confirmedIds) ||
    submittedRevisionSignature !== confirmedRevisionSignature
  const analysis = risk.analysis
  const analysisCurrent = Boolean(analysis?.fresh && analysis.headSha === mr.headSha)
  const running = busy === 'risk-analyze'
  const savingMapping = busy === 'risk-mapping'
  const refreshingRepositories = busy === 'risk-refresh-repositories'
  const missingRepositories =
    analysis?.repositories.filter((item) => !item.commitPresent) ?? []

  const toggleProject = (projectId: number) => {
    setSelectedIds((current) =>
      current.includes(projectId)
        ? current.filter((item) => item !== projectId)
        : [...current, projectId],
    )
  }

  const loadRiskSource = (analysisId: number, finding: GitLabRiskFinding) => {
    const block = Math.floor(
      (Math.max(1, finding.line) - 1) / EVIDENCE_SOURCE_BLOCK_SIZE,
    )
    const key = `${analysisId}:${finding.filePath}:${block}`
    let pending = riskSourceCache.current.get(key)
    if (!pending) {
      pending = api<FindingSource>(
        `/api/gitlab/mrs/${mr.id}/risk/analyses/${analysisId}/findings/${finding.fingerprint}/source`,
      )
      riskSourceCache.current.set(key, pending)
      void pending.catch(() => {
        riskSourceCache.current.delete(key)
      })
    }
    return pending.then((result) =>
      result.available && result.range
        ? {
            ...result,
            line: finding.line,
            range: { ...result.range, focusLine: finding.line },
            lines: result.lines.map((line) => ({
              ...line,
              focus: line.number === finding.line,
            })),
          }
        : result,
    )
  }

  return (
    <div className="gitlab-risk-layout">
      <main className="gitlab-risk-main">
        {analysis && (
          <>
            {!analysisCurrent && (
              <div className="gitlab-risk-stale" role="alert">
                <AlertTriangle size={16} />
                <div>
                  <strong>这份风险分析已经过期</strong>
                  <span>
                    {analysis.staleReason ||
                      `分析绑定 ${analysis.headSha.slice(0, 10)}，当前 MR 为 ${mr.headSha.slice(0, 10)}`}
                    。历史发现只供对照，不能作为当前提交的评审结论。
                  </span>
                </div>
              </div>
            )}
            <section className="surface gitlab-risk-summary">
              <header className="gitlab-risk-section-head">
                <div>
                  <span className="eyebrow">DETERMINISTIC CHANGE DOSSIER</span>
                  <h2>{analysisCurrent ? '当前提交的高风险变更' : '上一次风险分析'}</h2>
                  <p>
                    绑定 <code>{analysis.headSha.slice(0, 12)}</code> · 分析于{' '}
                    {formatDateTime(analysis.analyzedAt)} · 仅使用 Diff 与本地 Git 只读上下文，未执行构建、测试或 AI。
                  </p>
                </div>
                <Pill tone={analysisCurrent ? 'teal' : 'neutral'}>
                  {analysisCurrent ? '与当前提交一致' : '已过期'}
                </Pill>
              </header>
              <div className="gitlab-risk-metrics">
                <div>
                  <span>风险文件</span>
                  <strong>{analysis.summary.highRiskFiles + analysis.summary.mediumRiskFiles}</strong>
                  <small>
                    高 {analysis.summary.highRiskFiles} · 需确认 {analysis.summary.mediumRiskFiles}
                  </small>
                </div>
                <div>
                  <span>风险发现</span>
                  <strong>{analysis.summary.highFindings}</strong>
                  <small>
                    高 {analysis.summary.highFindings} · 需确认 {analysis.summary.mediumFindings}
                  </small>
                </div>
                <div>
                  <span>修改函数</span>
                  <strong>{analysis.summary.changedFunctions}</strong>
                  <small>
                    成功读取 {analysis.summary.contextFiles}/{analysis.summary.contextAttempts} 个尝试文件
                  </small>
                </div>
                <div>
                  <span>跨文件影响</span>
                  <strong>{analysis.summary.crossFileReferences}</strong>
                  <small>同仓代码引用文件</small>
                </div>
              </div>
              {analysis.dimensions && analysis.dimensions.length > 0 && (
                <div className="gitlab-risk-dimensions">
                  <div className="gitlab-risk-dimensions-head">
                    <strong>嵌入式五维检查</strong>
                    <span>未命中仅表示确定性规则没有产生信号，不代表该维度已经通过。</span>
                  </div>
                  <div className="gitlab-risk-dimension-grid">
                    {analysis.dimensions.map((dimension) => (
                      <div
                        className={`gitlab-risk-dimension signal-${dimension.status}`}
                        key={dimension.id}
                        title={dimension.scope}
                      >
                        <span>{dimension.label}</span>
                        <strong>
                          {dimension.findingCount > 0
                            ? `${dimension.findingCount} 项信号`
                            : '未命中规则'}
                        </strong>
                        <small>
                          {dimension.highFindings > 0
                            ? `高风险 ${dimension.highFindings} · 需确认 ${dimension.mediumFindings}`
                            : dimension.mediumFindings > 0
                              ? `需确认 ${dimension.mediumFindings}`
                              : dimension.infoFindings > 0
                                ? `提示 ${dimension.infoFindings}`
                                : '无确定性信号'}
                        </small>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {missingRepositories.length > 0 && (
                <div className="gitlab-risk-coverage">
                  {missingRepositories.map((item) => (
                    <span key={item.id}>
                      <AlertTriangle size={13} />
                      <strong>{item.name}</strong>：{item.message}
                    </span>
                  ))}
                  {canRefreshRepositories && (
                    <div className="gitlab-risk-coverage-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={RefreshCw}
                        loading={refreshingRepositories}
                        disabled={Boolean(busy) && !refreshingRepositories}
                        onClick={() => void onRefreshRepositories()}
                        title="对已确认的本地仓库执行 git fetch，然后重新分析当前提交"
                      >
                        拉取提交并重新分析
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="surface gitlab-risk-findings">
              <header className="gitlab-risk-section-head compact">
                <div>
                  <span className="eyebrow">REVIEW FOCUS</span>
                  <h2>优先确认这些问题</h2>
                </div>
                <span className="gitlab-risk-count">{analysis.topFindings.length} 项</span>
              </header>
              {analysis.topFindings.length === 0 ? (
                <div className="gitlab-risk-clear">
                  <CheckCircle2 size={20} />
                  <div>
                    <strong>确定性规则没有发现风险信号</strong>
                    <span>这不等同于代码已通过评审；设计、语义和未识别模式仍需人工判断。</span>
                  </div>
                </div>
              ) : (
                <div className="gitlab-risk-finding-list">
                  {analysis.topFindings.map((finding) => (
                    <RiskFindingCard
                      key={`top:${finding.fingerprint}`}
                      finding={finding}
                      current={analysisCurrent}
                      busy={busy}
                      loadSource={(item) => loadRiskSource(analysis.id, item)}
                      onOpen={() => onOpenInDiff(finding.filePath)}
                      onDisposition={(status, note) =>
                        onDisposition(analysis.id, finding, status, note)
                      }
                    />
                  ))}
                </div>
              )}
            </section>

            <section className="surface gitlab-risk-files">
              <header className="gitlab-risk-section-head compact">
                <div>
                  <span className="eyebrow">FILE DOSSIERS</span>
                  <h2>逐文件风险档案</h2>
                </div>
              </header>
              <div className="gitlab-risk-file-list">
                {analysis.files.map((file) => (
                  <details
                    className={cn('gitlab-risk-file', `risk-${file.riskLevel}`)}
                    key={file.path}
                    open={file.riskLevel === 'high'}
                  >
                    <summary>
                      <span className="risk-file-caret">
                        <GitBranch size={14} />
                      </span>
                      <div className="risk-file-main">
                        <strong>{file.path}</strong>
                        <span>
                          {file.category} · +{file.additions}/−{file.deletions}
                          {file.contextRepository ? ` · 上下文来自 ${file.contextRepository.name}` : ''}
                        </span>
                      </div>
                      <span className="risk-file-stats">
                          {file.referenceSummary.files} 个同仓引用文件
                          {file.referenceSummary.candidates > 0
                            ? ` · ${file.referenceSummary.candidates} 个跨仓同名候选`
                            : ''}
                        {file.churn ? ` · ${file.churn.commits} 次近期提交` : ''}
                      </span>
                      <Pill tone={RISK_TONE[file.riskLevel]}>{RISK_LABEL[file.riskLevel]}</Pill>
                    </summary>
                    <div className="gitlab-risk-file-body">
                      {file.contextError && (
                        <div className="gitlab-risk-inline-note">
                          <AlertTriangle size={14} />
                          {file.contextError}
                        </div>
                      )}
                      <div className="gitlab-risk-dossier-grid">
                        <div>
                          <span>修改函数</span>
                          {file.changedFunctions.length > 0 ? (
                            <div className="risk-chip-list">
                              {file.changedFunctions.map((item) => (
                                <code key={`${item.name}:${item.startLine}`}>
                                  {item.name} · L{item.startLine}–{item.endLine}
                                </code>
                              ))}
                            </div>
                          ) : (
                            <small>未解析到函数定义上下文</small>
                          )}
                        </div>
                        <div>
                          <span>修改符号</span>
                          {file.changedSymbols.length > 0 ? (
                            <div className="risk-chip-list">
                              {file.changedSymbols.slice(0, 10).map((item) => (
                                <code key={`${item.kind}:${item.name}`}>
                                  {item.kind} · {item.name}
                                </code>
                              ))}
                            </div>
                          ) : (
                            <small>新增/删除行未声明宏、类型或常量</small>
                          )}
                        </div>
                      </div>
                      {file.findings.length > 0 && (
                        <div className="gitlab-risk-file-findings">
                          {file.findings.map((finding) => (
                            <RiskFindingCard
                              key={`${file.path}:${finding.fingerprint}`}
                              finding={finding}
                              current={analysisCurrent}
                              busy={busy}
                              compact
                              loadSource={(item) => loadRiskSource(analysis.id, item)}
                              onOpen={() => onOpenInDiff(finding.filePath)}
                              onDisposition={(status, note) =>
                                onDisposition(analysis.id, finding, status, note)
                              }
                            />
                          ))}
                        </div>
                      )}
                      {file.references.length > 0 && (
                        <div className="gitlab-risk-references">
                            <h4>同仓引用与跨仓同名候选</h4>
                          <div className="gitlab-risk-reference-list">
                            {file.references.slice(0, 12).map((reference) => (
                              <button
                                key={`${reference.repositoryId}:${reference.filePath}:${reference.line}:${reference.symbol}`}
                                type="button"
                                onClick={() => onOpenInDiff(file.path)}
                                title={reference.snippet}
                              >
                                <span>
                                  {reference.relation === 'cross-repository-name-match'
                                    ? '同名候选'
                                    : REFERENCE_LABEL[reference.kind] || '引用'}
                                </span>
                                <code>
                                  {reference.repositoryName} · {reference.filePath}:{reference.line}
                                </code>
                                <small>{reference.symbol}</small>
                              </button>
                            ))}
                          </div>
                          {file.references.length > 12 && (
                            <small>仅显示前 12 条，共检索到 {file.references.length} 条引用。</small>
                          )}
                        </div>
                      )}
                      {file.churn && file.churn.recentSubjects.length > 0 && (
                        <div className="gitlab-risk-churn">
                          <h4>
                            近期修改
                            <span>
                              {file.churn.commits} 次提交 · {file.churn.fixLikeCommits} 次疑似修复
                            </span>
                          </h4>
                          <ul>
                            {file.churn.recentSubjects.slice(0, 3).map((subject) => (
                              <li key={subject}>{subject}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            </section>
          </>
        )}

        {risk.evidence && (
          <EvidencePanel
            mrId={mr.id}
            evidence={risk.evidence}
            mappingConfirmed={risk.mapping.confirmed && !mappingDirty}
            busy={busy}
            onRunEvidence={onRunEvidence}
            onDisposition={onEvidenceDisposition}
          />
        )}

        {!analysis && (
          <section className="surface gitlab-risk-onboarding">
            <EmptyState
              icon={Search}
              title="还没有当前提交的风险分析"
              description="先在本页确认 MR 对应的本地项目，再由评审者手动分析当前提交。同步 MR 不会自动扫描仓库。"
              action={
                risk.suggestions.length === 0 ? (
                  <Button variant="primary" icon={Link2} onClick={onOpenProjects}>
                    先接入本地 Git 项目
                  </Button>
                ) : undefined
              }
            />
          </section>
        )}
      </main>

      <aside className="gitlab-risk-side">
        <section className="surface gitlab-risk-mapping">
          <header className="gitlab-risk-section-head compact">
            <div>
              <span className="eyebrow">LOCAL PROJECTS</span>
              <h2>本地项目映射</h2>
              <p>系统自动给出建议，只有人工确认后才会读取对应仓库。</p>
            </div>
            <Pill tone={risk.mapping.confirmed && !mappingDirty ? 'green' : 'amber'}>
              {risk.mapping.confirmed && !mappingDirty ? '已确认' : '待确认'}
            </Pill>
          </header>

          {risk.suggestions.length === 0 ? (
            <div className="gitlab-risk-mapping-empty">
              <strong>平台里还没有本地项目</strong>
              <span>先在“项目与门禁”接入至少一个 Git 仓库，再回到这里确认映射。</span>
              <Button variant="secondary" icon={Link2} onClick={onOpenProjects}>
                前往项目与门禁
              </Button>
            </div>
          ) : (
            <>
              <div className="gitlab-risk-project-list">
                {risk.suggestions.map((item) => {
                  const checked = selectedIds.includes(item.projectId)
                  const position = selectedIds.indexOf(item.projectId)
                  return (
                    <div
                      className={cn(
                        'gitlab-risk-project',
                        checked && 'selected',
                        item.recommended && 'recommended',
                      )}
                      key={item.projectId}
                    >
                      <input
                        id={`risk-project-${item.projectId}`}
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProject(item.projectId)}
                      />
                      <label
                        className="risk-project-toggle"
                        htmlFor={`risk-project-${item.projectId}`}
                      >
                        <span className="risk-project-check">
                          {checked ? <Check size={13} /> : <Circle size={13} />}
                        </span>
                        <div className="risk-project-copy">
                          <strong>
                            {item.name}
                            {checked && (
                              <small>
                                {position === 0 ? '主仓库' : `关联仓库 ${position}`}
                              </small>
                            )}
                          </strong>
                          <span>
                            {item.domain} · {item.defaultBranch}
                          </span>
                          <code title={item.location}>{item.location}</code>
                          {item.reasons.length > 0 && (
                            <em>{item.reasons.join('；')}</em>
                          )}
                        </div>
                        {item.recommended && <Pill tone="teal">自动建议</Pill>}
                      </label>
                      {checked && position === 0 && (
                        <div className="risk-project-revision fixed">
                          <span>主仓库修订</span>
                          <code title={mr.headSha}>{mr.headSha || '等待 MR SHA'}</code>
                        </div>
                      )}
                      {checked && position > 0 && (
                        <label className="risk-project-revision">
                          <span>关联仓库修订</span>
                          <input
                            value={revisions[item.projectId] || ''}
                            onChange={(event) =>
                              setRevisions((current) => ({
                                ...current,
                                [item.projectId]: event.target.value,
                              }))
                            }
                            placeholder="提交 SHA 或本地可解析分支/标签"
                          />
                        </label>
                      )}
                    </div>
                  )
                })}
              </div>
              <small className="gitlab-risk-order-note">
                第一项作为主仓库；取消后重新勾选可调整主仓库与关联仓库顺序。
              </small>
              <div className="gitlab-risk-side-actions">
                <Button
                  variant="secondary"
                  icon={CheckCircle2}
                  loading={savingMapping}
                  disabled={
                    (selectedIds.length === 0 && !risk.mapping.confirmed) ||
                    secondaryMissingRevision ||
                    refreshingRepositories
                  }
                  onClick={() =>
                    void onConfirmProjects(
                      selectedIds.map((projectId, index) => ({
                        projectId,
                        revision:
                          index === 0
                            ? ''
                            : String(revisions[projectId] || '').trim(),
                      })),
                    )
                  }
                >
                  {selectedIds.length === 0
                    ? risk.mapping.confirmed
                      ? '清除已确认映射'
                      : '请选择项目映射'
                    : `确认 ${selectedIds.length} 个项目映射`}
                </Button>
                <Button
                  variant="primary"
                  icon={Search}
                  loading={running}
                  disabled={
                    selectedIds.length === 0 ||
                    mappingDirty ||
                    secondaryMissingRevision ||
                    busy === 'risk-mapping' ||
                    refreshingRepositories
                  }
                  onClick={() => void onAnalyze()}
                >
                  {analysis ? '重新分析当前提交' : '分析当前提交'}
                </Button>
              </div>
              {mappingDirty && (
                <div className="gitlab-risk-mapping-hint">
                  <AlertTriangle size={13} />
                  {selectedIds.length === 0
                    ? '请选择 MR 对应的本地项目；第一项作为主仓库，其余作为关联仓库。'
                    : secondaryMissingRevision
                      ? '关联仓库必须填写提交 SHA 或本地可解析引用，第一项主仓库固定使用 MR head SHA。'
                      : '先确认当前映射，才能读取本地仓库上下文。'}
                </div>
              )}
              {risk.mapping.projects.length > 0 && (
                <div className="gitlab-risk-confirmed">
                  <ShieldCheck size={14} />
                  <span>
                    {risk.mapping.projects[0]?.confirmedByName || '评审者'} 于{' '}
                    {formatDateTime(risk.mapping.projects[0]?.confirmedAt)} 确认
                  </span>
                </div>
              )}
            </>
          )}
        </section>
      </aside>
    </div>
  )
}

const DISPOSITION_LABEL: Record<string, string> = {
  confirmed: '已确认存在风险',
  dismissed: '已记录为无需处理',
  fixed: '已标记修复',
  reopened: '修复后再次出现',
  exempted: '已豁免',
}

const EVIDENCE_STATUS_LABEL: Record<string, string> = {
  not_run: '尚未运行',
  not_configured: '未配置',
  running: '执行中',
  passed: '通过',
  failed: '失败',
  missing_report: '缺少报告',
  missing_metrics: '缺少指标',
  stale: '证据已过期',
}

const EVIDENCE_STATUS_TONE: Record<
  string,
  'neutral' | 'green' | 'red' | 'amber' | 'steel'
> = {
  not_run: 'neutral',
  not_configured: 'neutral',
  running: 'steel',
  passed: 'green',
  failed: 'red',
  missing_report: 'amber',
  missing_metrics: 'amber',
  stale: 'amber',
}

const SCAN_SCOPE_LABEL: Record<string, string> = {
  'changed-units': '仅变更翻译单元',
  'impacted-units': '头文件影响范围',
  full: '全量回退',
  'tool-defined': '工具自定义范围',
}

const AUTO_EXPAND_FINDINGS = 6
const EVIDENCE_SOURCE_BLOCK_SIZE = 20

function useFindingSource(loadSource: () => Promise<FindingSource>) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [source, setSource] = useState<FindingSource | null>(null)
  const [expanded, setExpanded] = useState(false)
  const toggle = async () => {
    if (open) {
      setOpen(false)
      return
    }
    setOpen(true)
    setError('')
    if (source) return
    setLoading(true)
    try {
      setSource(await loadSource())
    } catch (loadError) {
      setError(errorMessage(loadError))
    } finally {
      setLoading(false)
    }
  }
  return { open, loading, error, source, expanded, toggle, setExpanded }
}

function FindingSourcePanel({
  open,
  loading,
  error,
  source,
  expanded,
  onToggleExpanded,
}: {
  open: boolean
  loading: boolean
  error: string
  source: FindingSource | null
  expanded: boolean
  onToggleExpanded: () => void
}) {
  if (!open) return null
  const focusLine = source?.range?.focusLine ?? 0
  const defaultSourceLines = source
    ? source.lines.filter(
        (line) =>
          line.number >= focusLine - source.contextLines &&
          line.number <= focusLine + source.contextLines,
      )
    : []
  const sourceLines = expanded && source ? source.lines : defaultSourceLines
  return (
    <div className="evidence-source">
      {loading && (
        <div className="evidence-source-status">正在读取发现所在提交的代码…</div>
      )}
      {error && (
        <div className="evidence-source-unavailable">
          <AlertTriangle size={13} />
          <span>{error}</span>
        </div>
      )}
      {source && !source.available && (
        <div className="evidence-source-unavailable">
          <AlertTriangle size={13} />
          <span>{source.message || '无法读取该发现的代码证据。'}</span>
        </div>
      )}
      {source?.available && source.range && (
        <>
          <div className="evidence-source-meta">
            <span>{source.repositoryName || '本地仓库'}</span>
            <span title={source.sourceCommit}>
              提交 <code>{source.sourceCommit.slice(0, 10)}</code>
            </span>
            <span>
              第 {sourceLines[0]?.number ?? source.range.startLine}–
              {sourceLines[sourceLines.length - 1]?.number ?? source.range.endLine} 行
            </span>
            {source.snippetSha256 && (
              <span title={source.snippetSha256}>
                片段 <code>{source.snippetSha256.slice(0, 8)}</code>
              </span>
            )}
          </div>
          <div
            className="evidence-source-code"
            role="region"
            aria-label={`${source.filePath} 代码片段`}
          >
            {sourceLines.map((line) => (
              <div
                className={cn('evidence-source-line', line.focus && 'focus')}
                key={line.number}
              >
                <span aria-hidden="true">{line.number}</span>
                <code>{line.text || ' '}</code>
              </div>
            ))}
          </div>
          {source.lines.length > defaultSourceLines.length && (
            <button
              type="button"
              className="evidence-source-more"
              onClick={onToggleExpanded}
            >
              {expanded
                ? '收起到发现行上下文'
                : `展开本块其余 ${source.lines.length - sourceLines.length} 行`}
            </button>
          )}
        </>
      )}
    </div>
  )
}

function EvidencePanel({
  mrId,
  evidence,
  mappingConfirmed,
  busy,
  onRunEvidence,
  onDisposition,
}: {
  mrId: number
  evidence: GitLabEvidence
  mappingConfirmed: boolean
  busy: string
  onRunEvidence: (kind: string) => Promise<void>
  onDisposition: (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
}) {
  const activeCount = evidence.kinds.filter((item) => item.fresh && item.status === 'passed').length
  return (
    <section className="surface gitlab-risk-evidence">
      <header className="gitlab-risk-section-head compact">
        <div>
          <span className="eyebrow">GATE EVIDENCE</span>
          <h2>运行时门禁证据</h2>
          <p>
            手动触发项目门禁并绑定当前 MR 提交、映射与策略版本；过期证据只保留追溯，不作为当前通过依据。
          </p>
        </div>
        <span className="gitlab-risk-count">
          {activeCount}/{evidence.kinds.length} 当前有效
        </span>
      </header>
      {!mappingConfirmed && (
        <div className="evidence-hint">
          <AlertTriangle size={13} />
          先确认本地项目映射，才能运行门禁取证。
        </div>
      )}
      <div className="evidence-list">
        {evidence.kinds.map((item) => {
          const running = item.status === 'running'
          const loading = busy === `evidence:${item.kind}`
          const comparison = item.details?.comparison
          const scanScope = item.details?.scanScope
          const disabled =
            !mappingConfirmed ||
            running ||
            (Boolean(busy) && busy !== `evidence:${item.kind}`)
          return (
            <article
              className={cn('evidence-item', `evidence-status-${item.status}`)}
              key={item.kind}
            >
              <div className="evidence-item-head">
                <div className="evidence-item-title">
                  <strong>{item.label}</strong>
                  <Pill tone={EVIDENCE_STATUS_TONE[item.status] || 'neutral'}>
                    {EVIDENCE_STATUS_LABEL[item.status] || item.status}
                  </Pill>
                  {item.runId !== null && <code>#{item.runId}</code>}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={Play}
                  loading={loading || running}
                  disabled={disabled}
                  onClick={() => void onRunEvidence(item.kind)}
                >
                  {running ? '执行中' : item.runId !== null ? '重新运行' : '运行取证'}
                </Button>
              </div>
              <div className="evidence-item-meta">
                <span>{item.summary}</span>
                {item.finishedAt && (
                  <span>
                    <Clock3 size={11} /> {formatDateTime(item.finishedAt)}
                  </span>
                )}
                {item.sourceCommit && (
                  <span title={item.sourceCommit}>
                    提交 <code>{item.sourceCommit.slice(0, 10)}</code>
                  </span>
                )}
                {item.policyVersion && (
                  <span title={item.policyVersion}>
                    策略 {item.policyLevel} · <code>{item.policyVersion.slice(0, 8)}</code>
                  </span>
                )}
                {item.staticRulesVersion && (
                  <span title={`${item.engineVersion || ''} / ${item.staticRulesVersion}`}>
                    规则 <code>{item.staticRulesVersion.slice(0, 8)}</code>
                  </span>
                )}
                {item.producer && <code>{item.producer}</code>}
                {item.environmentDigest && (
                  <code title={item.environmentDigest}>
                    env {item.environmentDigest.slice(0, 12)}
                  </code>
                )}
                {item.rawReportPath && (
                  <span title={item.rawReportSha256 || ''}>
                    报告 <code>{item.rawReportPath}</code>
                  </span>
                )}
              </div>
              {item.kind === 'scan' && comparison && (
                <div className="evidence-comparison">
                  <span
                    className={
                      comparison.introduced.blocking > 0 ? 'comparison-introduced' : undefined
                    }
                  >
                    本次新增 <strong>{comparison.introduced.blocking}</strong> 强制 /{' '}
                    {comparison.introduced.advisory} 建议
                  </span>
                  <span>
                    存量 <strong>{comparison.legacy.blocking}</strong> 强制 /{' '}
                    {comparison.legacy.advisory} 建议（不阻断）
                  </span>
                  {scanScope && (
                    <span
                      title={[
                        scanScope.fallbackReason,
                        scanScope.dependencyGraph,
                        ...(scanScope.outsideScopeSources || []),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    >
                      范围 {SCAN_SCOPE_LABEL[scanScope.scope] || scanScope.scope}
                      {scanScope.targets !== null ? ` · ${scanScope.targets} 个翻译单元` : ''}
                      {(scanScope.outsideScopeSources?.length || 0) > 0
                        ? ` · 未覆盖 ${scanScope.outsideScopeSources?.length || 0} 个变更源文件`
                        : ''}
                    </span>
                  )}
                </div>
              )}
              {item.runId !== null && !item.fresh && item.status !== 'stale' && (
                <div className="evidence-stale-note">
                  输入已变化，旧证据仅保留追溯。
                </div>
              )}
              {item.artifacts.length > 0 && (
                <div className="evidence-artifacts">
                  {item.artifacts.map((artifact) => (
                    <a
                      className="evidence-artifact"
                      key={artifact.id}
                      href={artifact.downloadUrl}
                    >
                      <Download size={12} />
                      {artifact.fileName}
                      <code>{artifact.sha256.slice(0, 10)}</code>
                    </a>
                  ))}
                </div>
              )}
              {(item.findingsTotal ?? item.findings.length) > 0 && (
                <EvidenceFindings
                  key={`${item.kind}:${item.runId ?? ''}:${item.targetContextHash || ''}`}
                  mrId={mrId}
                  item={item}
                  current={item.fresh && item.status !== 'running'}
                  busy={busy}
                  onDisposition={onDisposition}
                />
              )}
            </article>
          )
        })}
      </div>
    </section>
  )
}

function EvidenceFindings({
  mrId,
  item,
  current,
  busy,
  onDisposition,
}: {
  mrId: number
  item: GitLabEvidence['kinds'][number]
  current: boolean
  busy: string
  onDisposition: (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
}) {
  const total = item.findingsTotal ?? item.findings.length
  const limit = item.findingsWindow?.limit || Math.max(1, item.findings.length)
  const pageCount = Math.max(1, Math.ceil(total / limit))
  const [expanded, setExpanded] = useState(total <= AUTO_EXPAND_FINDINGS)
  const [offset, setOffset] = useState(0)
  const [pageFindings, setPageFindings] = useState<EvidenceFinding[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const sourceCache = useRef(new Map<string, Promise<EvidenceSource>>())
  const findings = offset === 0 ? item.findings : pageFindings || []

  const loadPage = async (nextOffset: number) => {
    if (nextOffset === 0) {
      setOffset(0)
      setPageFindings(null)
      setError('')
      return
    }
    if (item.runId === null || loading) return
    setLoading(true)
    setError('')
    try {
      const page = await api<EvidenceFindingsPage>(
        `/api/gitlab/mrs/${mrId}/evidence/${item.kind}/findings?runId=${item.runId}&offset=${nextOffset}&limit=${limit}`,
      )
      setPageFindings(page.findings)
      setOffset(page.findingsWindow.offset)
    } catch (loadError) {
      setError(errorMessage(loadError))
    } finally {
      setLoading(false)
    }
  }

  const applyDisposition = async (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => {
    await onDisposition(fingerprint, status, note)
    if (offset > 0) await loadPage(offset)
  }

  const loadSource = (finding: EvidenceFinding) => {
    const block = Math.floor(
      (Math.max(1, finding.line) - 1) / EVIDENCE_SOURCE_BLOCK_SIZE,
    )
    const key = `${finding.runId}:${finding.filePath}:${block}`
    let pending = sourceCache.current.get(key)
    if (!pending) {
      pending = api<EvidenceSource>(
        `/api/gitlab/mrs/${mrId}/evidence/findings/${finding.id}/source`,
      )
      sourceCache.current.set(key, pending)
      void pending.catch(() => {
        sourceCache.current.delete(key)
      })
    }
    return pending.then((result) =>
      result.available && result.range
        ? {
            ...result,
            findingId: finding.id,
            line: finding.line,
            range: {
              ...result.range,
              focusLine: finding.line,
            },
            lines: result.lines.map((line) => ({
              ...line,
              focus: line.number === finding.line,
            })),
          }
        : result,
    )
  }

  if (total === 0) return null
  const pageNumber = Math.floor(offset / limit) + 1
  const hasNextPage = offset + findings.length < total
  return (
    <div className="evidence-findings">
      <div className="evidence-findings-toolbar">
        <span>
          发现 {total} 项
          {item.findingCounts?.total > 0
            ? ` · 强制 ${item.findingCounts.blocking} / 建议 ${item.findingCounts.advisory}`
            : ''}
        </span>
        {total > AUTO_EXPAND_FINDINGS && (
          <Button variant="ghost" size="sm" onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起发现' : `查看发现（${total}）`}
          </Button>
        )}
      </div>
      {expanded && (
        <>
          {loading && <div className="evidence-findings-status">正在读取…</div>}
          {error && <div className="evidence-findings-status error">{error}</div>}
          <div className="evidence-finding-list">
            {findings.map((finding) => (
              <EvidenceFindingRow
                key={finding.fingerprint}
                finding={finding}
                current={current}
                busy={busy}
                onDisposition={applyDisposition}
                loadSource={loadSource}
              />
            ))}
          </div>
          {pageCount > 1 && (
            <div className="evidence-findings-pager">
              <Button
                variant="ghost"
                size="sm"
                icon={ChevronLeft}
                disabled={loading || offset === 0}
                onClick={() => void loadPage(Math.max(0, offset - limit))}
              >
                上一页
              </Button>
              <span>
                第 {pageNumber} / {pageCount} 页
              </span>
              <Button
                variant="ghost"
                size="sm"
                icon={ChevronRight}
                disabled={loading || !hasNextPage}
                onClick={() => void loadPage(offset + limit)}
              >
                下一页
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function EvidenceFindingRow({
  finding,
  current,
  busy,
  onDisposition,
  loadSource,
}: {
  finding: EvidenceFinding
  current: boolean
  busy: string
  onDisposition: (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
  loadSource: (finding: EvidenceFinding) => Promise<EvidenceSource>
}) {
  const [mode, setMode] = useState<'view' | 'actions' | 'dismiss'>(
    finding.disposition ? 'view' : 'actions',
  )
  const [note, setNote] = useState(finding.disposition?.note || '')
  const {
    open: sourceOpen,
    loading: sourceLoading,
    error: sourceError,
    source,
    expanded: sourceExpanded,
    toggle: toggleSource,
    setExpanded: setSourceExpanded,
  } = useFindingSource(() => loadSource(finding))
  useEffect(() => {
    setMode(finding.disposition ? 'view' : 'actions')
    setNote(finding.disposition?.note || '')
  }, [finding.disposition?.status, finding.disposition?.decidedAt, finding.fingerprint])
  const saving = busy === `evidence-disposition:${finding.fingerprint}`
  const disposition = finding.disposition
  return (
    <div className={cn('evidence-finding', `severity-${finding.severity}`)}>
      <div className="evidence-finding-head">
        <strong>{finding.ruleId}</strong>
        <span>{finding.category}</span>
        <code>
          {finding.filePath}:{finding.line}
        </code>
        <button
          type="button"
          className="evidence-source-toggle"
          aria-expanded={sourceOpen}
          disabled={sourceLoading}
          onClick={() => void toggleSource()}
        >
          <FileCode2 size={12} />
          {sourceLoading ? '读取中…' : sourceOpen ? '收起代码' : '查看代码'}
        </button>
      </div>
      <p>{finding.message}</p>
      <FindingSourcePanel
        open={sourceOpen}
        loading={sourceLoading}
        error={sourceError}
        source={source}
        expanded={sourceExpanded}
        onToggleExpanded={() => setSourceExpanded((value) => !value)}
      />
      {disposition && mode === 'view' && (
        <div className={cn('evidence-disposition', `disposition-${disposition.status}`)}>
          <div className="evidence-disposition-copy">
            <span>
              <Check size={12} /> {DISPOSITION_LABEL[disposition.status] || disposition.status}
              {disposition.note ? ` · ${disposition.note}` : ''}
            </span>
            {disposition.evidence && (
              <small title={disposition.evidence.contextHash}>
                依据运行 #{disposition.evidence.runId} · 提交{' '}
                {disposition.evidence.sourceCommit.slice(0, 10)}
                {disposition.evidence.snippetSha256
                  ? ` · 片段 ${disposition.evidence.snippetSha256.slice(0, 8)}`
                  : ' · 未内嵌代码片段'}
              </small>
            )}
          </div>
          {current && (
            <button type="button" onClick={() => setMode('actions')}>
              修改处置
            </button>
          )}
        </div>
      )}
      {current && mode === 'actions' && (
        <div className="evidence-finding-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={saving}
            onClick={() => void onDisposition(finding.fingerprint, 'confirmed', note)}
          >
            确认需要关注
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => void onDisposition(finding.fingerprint, 'fixed', note)}
          >
            标记已修复
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => setMode('dismiss')}
          >
            无需处理
          </Button>
        </div>
      )}
      {current && mode === 'dismiss' && (
        <div className="evidence-dismiss">
          <textarea
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="说明为什么该证据发现无需处理"
          />
          <div>
            <Button variant="ghost" size="sm" onClick={() => setMode('actions')}>
              取消
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={saving}
              disabled={!note.trim()}
              onClick={() => void onDisposition(finding.fingerprint, 'dismissed', note.trim())}
            >
              保存无需处理
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function RiskFindingCard({
  finding,
  current,
  busy,
  compact = false,
  loadSource,
  onOpen,
  onDisposition,
}: {
  finding: GitLabRiskFinding
  current: boolean
  busy: string
  compact?: boolean
  loadSource: (finding: GitLabRiskFinding) => Promise<FindingSource>
  onOpen: () => void
  onDisposition: (
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => Promise<void>
}) {
  const [mode, setMode] = useState<'view' | 'actions' | 'dismiss'>(
    finding.disposition ? 'view' : 'actions',
  )
  const [note, setNote] = useState(finding.disposition?.note || '')
  const {
    open: sourceOpen,
    loading: sourceLoading,
    error: sourceError,
    source,
    expanded: sourceExpanded,
    toggle: toggleSource,
    setExpanded: setSourceExpanded,
  } = useFindingSource(() => loadSource(finding))

  useEffect(() => {
    if (finding.disposition) {
      setMode('view')
      setNote(finding.disposition.note || '')
    } else {
      setMode('actions')
    }
  }, [finding.disposition?.status, finding.disposition?.decidedAt, finding.fingerprint])

  const deciding = busy === `risk-disposition:${finding.fingerprint}`
  return (
    <article
      className={cn(
        'gitlab-risk-finding',
        `severity-${finding.severity}`,
        compact && 'compact',
        finding.disposition && `disposition-${finding.disposition.status}`,
      )}
    >
      <div className="gitlab-risk-finding-head">
        <span className="risk-finding-severity">
          {finding.severity === 'info' ? <Circle size={13} /> : <AlertTriangle size={13} />}
        </span>
        <div>
          <div className="risk-finding-title">
            <strong>{finding.title}</strong>
            <Pill tone={SEVERITY_TONE[finding.severity]}>
              {SEVERITY_LABEL[finding.severity]}
            </Pill>
            <span className="risk-finding-dimension">
              {finding.dimensionLabel || finding.category}
            </span>
            <span>{finding.confidence}</span>
          </div>
          <div className="risk-finding-location-row">
            <button type="button" className="risk-finding-location" onClick={onOpen}>
              <FileCode2 size={12} />
              {finding.filePath}:{finding.line}
            </button>
            <button
              type="button"
              className="evidence-source-toggle"
              aria-expanded={sourceOpen}
              disabled={sourceLoading}
              onClick={() => void toggleSource()}
            >
              <FileCode2 size={12} />
              {sourceLoading ? '读取中…' : sourceOpen ? '收起代码' : '查看代码'}
            </button>
          </div>
        </div>
      </div>
      <p>{finding.message}</p>
      <div className="gitlab-risk-question">
        <strong>建议核对</strong>
        <span>{finding.reviewQuestion}</span>
      </div>
      <FindingSourcePanel
        open={sourceOpen}
        loading={sourceLoading}
        error={sourceError}
        source={source}
        expanded={sourceExpanded}
        onToggleExpanded={() => setSourceExpanded((value) => !value)}
      />
      {finding.disposition && mode === 'view' && (
        <div className={`risk-disposition ${finding.disposition.status}`}>
          {['confirmed', 'fixed'].includes(finding.disposition.status) ? (
            <CheckCircle2 size={14} />
          ) : (
            <X size={14} />
          )}
          <div>
            <strong>
              {DISPOSITION_LABEL[finding.disposition.status] || finding.disposition.status}
            </strong>
            <span>
              {finding.disposition.decidedByName || '评审者'} ·{' '}
              {formatDateTime(finding.disposition.decidedAt)}
              {finding.disposition.note ? ` · ${finding.disposition.note}` : ''}
            </span>
          </div>
          {current && (
            <button type="button" onClick={() => setMode('actions')}>
              修改处置
            </button>
          )}
        </div>
      )}
      {current && mode === 'actions' && (
        <div className="gitlab-risk-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={deciding}
            onClick={() => void onDisposition('confirmed', note)}
          >
            确认需要关注
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={deciding}
            onClick={() => void onDisposition('fixed', note)}
          >
            标记为已修复
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={deciding}
            onClick={() => setMode('dismiss')}
          >
            记录为无需处理
          </Button>
        </div>
      )}
      {current && mode === 'dismiss' && (
        <div className="gitlab-risk-dismiss">
          <textarea
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="说明为什么该风险不适用，例如已由上层不变量保证缓冲区长度"
            aria-label={`驳回 ${finding.ruleId} 的理由`}
          />
          <div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setNote(finding.disposition?.note || '')
                setMode('actions')
              }}
            >
              取消
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={deciding}
              disabled={!note.trim()}
              onClick={() => void onDisposition('dismissed', note.trim())}
            >
              保存无需处理
            </Button>
          </div>
        </div>
      )}
    </article>
  )
}
