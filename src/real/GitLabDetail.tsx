import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  Clock3,
  Code2,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Info,
  ListFilter,
  MessageSquare,
  Plus,
  RefreshCw,
  Reply,
  Send,
  ShieldCheck,
  ThumbsUp,
  Unlink,
  UserCheck,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { api, errorMessage } from '../api'
import type {
  DiffFile,
  DiffLine,
  GitLabDiscussion,
  GitLabDiscussionNote,
  GitLabMr,
  GitLabRiskContext,
  GitLabRiskFinding,
  GitLabRiskRepositoryRefreshResult,
  SafetyLevel,
  User,
} from '../types'
import type { Navigate } from './RealApp'
import GitLabRiskView from './GitLabRiskView'
import {
  Avatar,
  Button,
  EmptyState,
  IconButton,
  LoadingBlock,
  Pill,
  SafetyBadge,
  cn,
  formatDateTime,
  shortSha,
  useNotify,
} from './ui'

type DetailTab = 'risk' | 'diff' | 'overview' | 'discussions'

interface DraftThread {
  filePath: string
  side: 'new' | 'old' | 'context'
  line: number
  oldLine?: number
  lineKind: DiffLine['kind']
}

const COMMENT_CATEGORIES = ['功能安全', '硬件一致性', '实时性风险', '可移植性', '一般意见']
const COMMENT_SEVERITY: Record<string, string> = {
  high: '高风险',
  medium: '中风险',
  normal: '建议',
}

export default function GitLabDetail({
  mrId,
  currentUser,
  navigate,
}: {
  mrId: number
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [mr, setMr] = useState<GitLabMr | null>(null)
  const [loading, setLoading] = useState(true)
  const [risk, setRisk] = useState<GitLabRiskContext | null>(null)
  const [riskLoading, setRiskLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [tab, setTab] = useState<DetailTab>('risk')
  const [selectedPath, setSelectedPath] = useState('')

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const data = await api<{ mr: GitLabMr }>(`/api/gitlab/mrs/${mrId}`)
        setMr(data.mr)
        setError('')
      } catch (loadError) {
        setError(errorMessage(loadError))
        if (!silent) notify(errorMessage(loadError), 'danger')
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [mrId, notify],
  )

  useEffect(() => {
    void load()
  }, [load])

  const loadRisk = useCallback(
    async (silent = false) => {
      if (!silent) setRiskLoading(true)
      try {
        const data = await api<GitLabRiskContext>(`/api/gitlab/mrs/${mrId}/risk`)
        setRisk(data)
      } catch (loadError) {
        if (!silent) setActionError(errorMessage(loadError))
      } finally {
        if (!silent) setRiskLoading(false)
      }
    },
    [mrId],
  )

  useEffect(() => {
    if (tab === 'risk') void loadRisk(Boolean(risk))
  }, [tab, mrId, loadRisk])

  const evidenceRunning = Boolean(
    risk?.evidence?.kinds?.some((item) => item.status === 'running'),
  )
  useEffect(() => {
    if (tab !== 'risk' || !evidenceRunning) return
    const timer = window.setInterval(() => {
      void loadRisk(true)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [tab, evidenceRunning, loadRisk])

  useEffect(() => {
    if (!mr) return
    if (!mr.diff.files.some((file) => file.path === selectedPath)) {
      setSelectedPath(mr.diff.files[0]?.path ?? '')
    }
  }, [mr?.headSha, mr?.diff.files, selectedPath])

  const mutate = async (
    key: string,
    path: string,
    body: unknown,
    successMessage: string,
  ): Promise<GitLabMr | null> => {
    setBusy(key)
    setActionError('')
    try {
      const data = await api<{ mr: GitLabMr }>(`/api/gitlab/mrs/${mrId}${path}`, {
        method: 'POST',
        json: body,
      })
      setMr(data.mr)
      notify(successMessage)
      return data.mr
    } catch (mutationError) {
      const message = errorMessage(mutationError)
      setActionError(message)
      notify(message, 'danger')
      return null
    } finally {
      setBusy('')
    }
  }

  const sync = async () => {
    setBusy('sync')
    setActionError('')
    try {
      const data = await api<{ mr: GitLabMr }>(`/api/gitlab/mrs/${mrId}/sync`, {
        method: 'POST',
      })
      setMr(data.mr)
      notify('已从 GitLab 同步最新 MR、diff 与 discussions')
      await loadRisk(true)
    } catch (syncError) {
      const message = errorMessage(syncError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const toggleApproval = async () => {
    if (!mr) return
    if (
      mr.userApproved &&
      !window.confirm('撤销本 MR 在 GitLab 上的 Approve？其他用户的批准不会受影响。')
    ) {
      return
    }
    await mutate(
      'approve',
      '/approval',
      { approved: !mr.userApproved },
      mr.userApproved
        ? '已在 GitLab 撤销你的批准'
        : '已在 GitLab 提交批准（Approved）',
    )
  }

  const confirmProjects = async (
    projects: Array<{ projectId: number; revision: string }>,
  ) => {
    setBusy('risk-mapping')
    setActionError('')
    try {
      const data = await api<GitLabRiskContext>(`/api/gitlab/mrs/${mrId}/projects`, {
        method: 'PUT',
        json: { projects },
      })
      setRisk(data)
      notify('本地项目映射已确认')
    } catch (mappingError) {
      const message = errorMessage(mappingError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const analyzeRisk = async () => {
    setBusy('risk-analyze')
    setActionError('')
    try {
      const data = await api<GitLabRiskContext>(`/api/gitlab/mrs/${mrId}/risk/analyze`, {
        method: 'POST',
      })
      setRisk(data)
      notify('已按当前提交生成确定性风险档案')
    } catch (analysisError) {
      const message = errorMessage(analysisError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const refreshRiskRepositories = async () => {
    setBusy('risk-refresh-repositories')
    setActionError('')
    try {
      const data = await api<GitLabRiskRepositoryRefreshResult>(
        `/api/gitlab/mrs/${mrId}/risk/refresh-repositories`,
        { method: 'POST' },
      )
      setRisk(data.risk)
      const stillMissing = (data.risk.analysis?.repositories || []).some(
        (item) => !item.commitPresent,
      )
      notify(
        stillMissing
          ? '已刷新本地仓库并重新分析，但仍缺少 MR 提交；请确认提交已推送到远端，或手动拉取后再试'
          : '已刷新本地仓库并重新分析当前提交',
        stillMissing ? 'warning' : 'success',
      )
    } catch (refreshError) {
      const message = errorMessage(refreshError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const disposeFinding = async (
    analysisId: number,
    finding: GitLabRiskFinding,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => {
    setBusy(`risk-disposition:${finding.fingerprint}`)
    setActionError('')
    try {
      const data = await api<GitLabRiskContext>(
        `/api/gitlab/mrs/${mrId}/risk/analyses/${analysisId}/findings/${finding.fingerprint}/disposition`,
        {
          method: 'POST',
          json: { status, note },
        },
      )
      setRisk(data)
      notify(
        status === 'confirmed'
          ? '已记录为需要关注'
          : status === 'dismissed'
            ? '已记录为无需处理'
            : status === 'fixed'
              ? '已标记为修复'
              : '已重新打开处置',
      )
    } catch (dispositionError) {
      const message = errorMessage(dispositionError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const runEvidence = async (kind: string) => {
    setBusy(`evidence:${kind}`)
    setActionError('')
    try {
      const data = await api<{ evidence: GitLabRiskContext['evidence'] }>(
        `/api/gitlab/mrs/${mrId}/evidence/${kind}/run`,
        { method: 'POST' },
      )
      setRisk((current) => (current ? { ...current, evidence: data.evidence } : current))
      notify('门禁证据已开始执行；完成后自动刷新结果')
    } catch (evidenceError) {
      const message = errorMessage(evidenceError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const disposeEvidenceFinding = async (
    fingerprint: string,
    status: 'confirmed' | 'dismissed' | 'fixed' | 'reopened',
    note: string,
  ) => {
    setBusy(`evidence-disposition:${fingerprint}`)
    setActionError('')
    try {
      const data = await api<{ evidence: GitLabRiskContext['evidence'] }>(
        `/api/gitlab/mrs/${mrId}/evidence/findings/${fingerprint}/disposition`,
        { method: 'POST', json: { status, note } },
      )
      setRisk((current) => (current ? { ...current, evidence: data.evidence } : current))
      notify('已保存门禁发现的处置')
    } catch (evidenceError) {
      const message = errorMessage(evidenceError)
      setActionError(message)
      notify(message, 'danger')
    } finally {
      setBusy('')
    }
  }

  if (loading && !mr) return <LoadingBlock label="正在读取 GitLab MR 与 Diff…" />
  if (!mr) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="无法读取 GitLab MR"
        description={error || '请确认连接仍有效，或回到 GitLab 队列重新同步。'}
        action={
          <Button variant="primary" onClick={() => navigate('gitlab')}>
            返回 GitLab 队列
          </Button>
        }
      />
    )
  }

  const unresolved = mr.discussions.filter(
    (discussion) => discussion.resolvable && !discussion.resolved,
  ).length

  const onThreadResolved = async (discussion: GitLabDiscussion, resolved: boolean) => {
    await mutate(
      `resolve-${discussion.id}`,
      '/resolve',
      { discussionId: discussion.id, resolved },
      resolved ? 'Discussion 已在 GitLab 标记为已解决' : 'Discussion 已在 GitLab 重新打开',
    )
  }

  const onThreadReply = async (discussion: GitLabDiscussion, body: string) => {
    return mutate(
      `reply-${discussion.id}`,
      '/replies',
      { discussionId: discussion.id, body },
      '回复已发布到 GitLab discussion',
    )
  }

  return (
    <div className="page-stack detail-page gitlab-detail-page">
      <div className="detail-topline">
        <button type="button" className="back-link" onClick={() => navigate('gitlab')}>
          <ArrowLeft size={15} /> GitLab 评审
        </button>
        <span>
          {mr.projectPath} / !{mr.iid}
        </span>
        <span className="gitlab-connection-badge">
          <GitMerge size={12} />
          {mr.connectionName || new URL(mr.baseUrl).hostname}
        </span>
      </div>

      <header className="surface detail-header gitlab-detail-header">
        <div className="detail-heading">
          <div className="detail-title-line">
            <Pill tone={mr.state === 'opened' ? 'teal' : 'neutral'}>
              {mr.state === 'opened' ? '开放中' : mr.state}
            </Pill>
            {mr.draft && <Pill tone="neutral">Draft</Pill>}
            {mr.safetyLevel && <SafetyBadge level={mr.safetyLevel} />}
            <code className="gitlab-iid">!{mr.iid}</code>
            {mr.userApproved && <Pill tone="green">你已批准</Pill>}
            {mr.userCanApprove && !mr.userApproved && <Pill tone="amber">待你批准</Pill>}
            {mr.hasConflicts && (
              <Pill tone="red">
                <AlertTriangle size={11} /> 存在冲突
              </Pill>
            )}
          </div>
          <h1>{mr.title}</h1>
          <div className="detail-meta">
            <span>
              <Avatar name={mr.author.name || mr.author.username} size={21} />
              {mr.author.name || mr.author.username} @{mr.author.username}
            </span>
            <span className="mono branch-line">
              <GitBranch size={13} />
              {mr.sourceBranch}
              <ArrowRight size={12} />
              {mr.targetBranch}
            </span>
            <span>
              <GitCommitHorizontal size={13} />
              <code title={mr.headSha}>{shortSha(mr.headSha, 10)}</code>
            </span>
            <span>GitLab 更新 {formatDateTime(mr.updatedAtGitlab)}</span>
          </div>
        </div>
        <div className="detail-actions">
          <Button
            variant="secondary"
            icon={RefreshCw}
            loading={busy === 'sync'}
            onClick={() => void sync()}
          >
            同步
          </Button>
          <a className="btn btn-secondary" href={mr.webUrl} target="_blank" rel="noreferrer">
            <ExternalLink size={15} />
            <span>在 GitLab 打开</span>
          </a>
          <Button
            variant={mr.userApproved ? 'soft' : 'primary'}
            icon={mr.userApproved ? Unlink : ThumbsUp}
            loading={busy === 'approve'}
            disabled={!mr.userApproved && !mr.userCanApprove}
            onClick={() => void toggleApproval()}
            title={
              !mr.userApproved && !mr.userCanApprove
                ? 'GitLab 未将当前用户标记为可批准（可能缺少权限或受审批规则限制）'
                : mr.userApproved
                  ? '在 GitLab 撤销当前用户的批准'
                  : '调用 GitLab Approve API'
            }
          >
            {mr.userApproved ? '撤销 GitLab 批准' : '在 GitLab 批准'}
          </Button>
        </div>
      </header>

      {actionError && (
        <div className="inline-warning" role="alert">
          <AlertTriangle size={15} />
          <span>{actionError}</span>
          <IconButton label="关闭错误提示" onClick={() => setActionError('')}>
            <X size={14} />
          </IconButton>
        </div>
      )}

      <section className="detail-status-strip surface gitlab-status-strip">
        <div className="status-metric">
          <span className="status-icon tone-teal">
            <FileCode2 size={17} />
          </span>
          <div>
            <small>真实 Diff</small>
            <strong>
              {mr.diff.files.length} 文件 · +{mr.diff.totalAdditions}/−{mr.diff.totalDeletions}
            </strong>
          </div>
        </div>
        <div className="status-metric">
          <span className={unresolved ? 'status-icon tone-red' : 'status-icon tone-green'}>
            <MessageSquare size={17} />
          </span>
          <div>
            <small>未解决 discussions</small>
            <strong>{unresolved}</strong>
          </div>
        </div>
        <div className="status-metric">
          <span className={mr.userApproved ? 'status-icon tone-green' : 'status-icon tone-amber'}>
            <ShieldCheck size={17} />
          </span>
          <div>
            <small>GitLab 批准</small>
            <strong>
              {mr.approvalsRequired !== null
                ? `${mr.approvedBy.length}/${mr.approvalsRequired}`
                : mr.approvedBy.length || (mr.userApproved ? 1 : 0)}
              {mr.approvalsLeft !== null ? ` · 剩余 ${mr.approvalsLeft}` : ''}
            </strong>
          </div>
        </div>
        <div className="status-metric">
          <span
            className={cn(
              'status-icon',
              mr.pipeline?.status === 'success'
                ? 'tone-green'
                : mr.pipeline && ['failed', 'canceled'].includes(mr.pipeline.status || '')
                  ? 'tone-red'
                  : 'tone-steel',
            )}
          >
            <GitMerge size={17} />
          </span>
          <div>
            <small>流水线 / 合并状态</small>
            <strong>
              {mr.pipeline?.status || '无流水线'} · {mr.detailedMergeStatus || mr.mergeStatus || '未知'}
            </strong>
          </div>
        </div>
        <div className="status-sla">
          <Clock3 size={16} />
          <div>
            <small>本地缓存同步</small>
            <strong>{formatDateTime(mr.syncedAt)}</strong>
          </div>
        </div>
      </section>

      <nav className="detail-tabs" role="tablist" aria-label="GitLab MR 详情">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'risk'}
          className={tab === 'risk' ? 'active' : ''}
          onClick={() => setTab('risk')}
        >
          <AlertTriangle size={15} /> 风险分析
          {risk?.analysis?.fresh && (
            <span className="tab-count">
              {risk.analysis.summary.highFindings + risk.analysis.summary.mediumFindings}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'diff'}
          className={tab === 'diff' ? 'active' : ''}
          onClick={() => setTab('diff')}
        >
          <Code2 size={15} /> 代码变更 <span className="tab-count">{mr.diff.files.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'discussions'}
          className={tab === 'discussions' ? 'active' : ''}
          onClick={() => setTab('discussions')}
        >
          <MessageSquare size={15} /> 讨论 <span className="tab-count">{mr.discussions.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'overview'}
          className={tab === 'overview' ? 'active' : ''}
          onClick={() => setTab('overview')}
        >
          <Info size={15} /> 概览与批准
        </button>
      </nav>

      {tab === 'risk' && (
        <GitLabRiskView
          mr={mr}
          risk={risk}
          loading={riskLoading}
          busy={busy}
          onReload={() => void loadRisk()}
          onConfirmProjects={confirmProjects}
          onAnalyze={analyzeRisk}
          canRefreshRepositories={currentUser.isAdmin}
          onRefreshRepositories={refreshRiskRepositories}
          onDisposition={disposeFinding}
          onRunEvidence={runEvidence}
          onEvidenceDisposition={disposeEvidenceFinding}
          onOpenInDiff={(path) => {
            setSelectedPath(path)
            setTab('diff')
          }}
          onOpenProjects={() => navigate('projects')}
        />
      )}
      {tab === 'diff' && (
        <GitLabDiff
          mr={mr}
          selectedPath={selectedPath}
          setSelectedPath={setSelectedPath}
          busy={busy}
          onThreadReply={onThreadReply}
          onThreadResolved={onThreadResolved}
          onCreateDiscussion={(draft, body) => {
            return mutate(
              'new-thread',
              '/discussions',
              {
                body,
                filePath: draft.filePath,
                side: draft.side,
                line: draft.line,
                oldLine: draft.oldLine,
              },
              '行级评论已作为真实 Discussion 发布到 GitLab',
            )
          }}
        />
      )}
      {tab === 'discussions' && (
        <GitLabDiscussions
          mr={mr}
          busy={busy}
          onThreadReply={onThreadReply}
          onThreadResolved={onThreadResolved}
          onOpenInDiff={(discussion) => {
            if (discussion.filePath) setSelectedPath(discussion.filePath)
            setTab('diff')
          }}
          onAddNote={(body) =>
            mutate('note', '/notes', { body }, 'MR 总评已发表到 GitLab Notes').then(Boolean)
          }
        />
      )}
      {tab === 'overview' && <GitLabOverview mr={mr} />}
    </div>
  )
}

function GitLabDiff({
  mr,
  selectedPath,
  setSelectedPath,
  busy,
  onThreadReply,
  onThreadResolved,
  onCreateDiscussion,
}: {
  mr: GitLabMr
  selectedPath: string
  setSelectedPath: (path: string) => void
  busy: string
  onThreadReply: (discussion: GitLabDiscussion, body: string) => Promise<GitLabMr | null>
  onThreadResolved: (discussion: GitLabDiscussion, resolved: boolean) => Promise<void>
  onCreateDiscussion: (draft: DraftThread, body: string) => Promise<GitLabMr | null>
}) {
  const viewedKey = `stackgate.gitlab-viewed.${mr.id}.${mr.headSha}`
  const [viewedFiles, setViewedFiles] = useState<string[]>(() => {
    try {
      return JSON.parse(window.localStorage.getItem(viewedKey) || '[]')
    } catch {
      return []
    }
  })
  const [draft, setDraft] = useState<DraftThread | null>(null)
  const [category, setCategory] = useState('一般意见')
  const [severity, setSeverity] = useState('normal')
  const [commentBody, setCommentBody] = useState('')
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [fileQuery, setFileQuery] = useState('')

  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(viewedKey) || '[]')
      setViewedFiles(Array.isArray(stored) ? stored : [])
    } catch {
      setViewedFiles([])
    }
  }, [viewedKey])

  const updateViewed = (path: string, viewed: boolean) => {
    setViewedFiles((current) => {
      const next = viewed
        ? Array.from(new Set([...current, path]))
        : current.filter((item) => item !== path)
      try {
        window.localStorage.setItem(viewedKey, JSON.stringify(next))
      } catch {
        // 本地浏览器禁用存储时仍保留本次会话已读进度
      }
      return next
    })
  }

  const selectedFile =
    mr.diff.files.find((file) => file.path === selectedPath) ?? mr.diff.files[0]
  const visibleFiles = mr.diff.files.filter((file) =>
    file.path.toLowerCase().includes(fileQuery.trim().toLowerCase()),
  )
  const diffDiscussions = mr.discussions.filter((discussion) => Boolean(discussion.position))
  const threadMatches = (discussion: GitLabDiscussion, file: DiffFile, line: DiffLine) => {
    const position = discussion.position
    if (!position) return false
    const pathMatches =
      (position.new_path && position.new_path === (file.newPath || file.path)) ||
      (position.old_path && position.old_path === (file.oldPath || file.path))
    if (!pathMatches) return false
    const sameNew =
      position.new_line !== null &&
      position.new_line !== undefined &&
      line.new !== null &&
      Number(position.new_line) === line.new
    const sameOld =
      position.old_line !== null &&
      position.old_line !== undefined &&
      line.old !== null &&
      Number(position.old_line) === line.old
    if (position.new_line !== null && position.new_line !== undefined && position.old_line !== null && position.old_line !== undefined) {
      return line.kind === 'context' ? sameNew && sameOld : sameNew
    }
    if (position.new_line !== null && position.new_line !== undefined) return sameNew
    if (position.old_line !== null && position.old_line !== undefined) return sameOld
    return false
  }
  const located = new Set<string>()
  for (const file of mr.diff.files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        for (const discussion of diffDiscussions) {
          if (threadMatches(discussion, file, line)) located.add(discussion.id)
        }
      }
    }
  }
  const unlocatedCount = diffDiscussions.filter((discussion) => !located.has(discussion.id)).length

  const submitThread = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft || !commentBody.trim()) return
    const severityText = COMMENT_SEVERITY[severity] || '建议'
    const prefix =
      category === '一般意见' && severity === 'normal'
        ? ''
        : `**${category} · ${severityText}**\n\n`
    const updated = await onCreateDiscussion(draft, `${prefix}${commentBody.trim()}`)
    if (updated) {
      setDraft(null)
      setCommentBody('')
    }
  }

  return (
    <div className="diff-shell surface">
      <div className="diff-toolbar">
        <div className="diff-ref-line">
          <span className="mono">{mr.sourceBranch}</span>
          <ArrowRight size={13} />
          <span className="mono">{mr.targetBranch}</span>
          <span className="diff-add">+{mr.diff.totalAdditions}</span>
          <span className="diff-del">−{mr.diff.totalDeletions}</span>
        </div>
        <div className="diff-progress">
          <span>本地已读 {viewedFiles.length}/{mr.diff.files.length}</span>
          <span> · 行级评论写回 GitLab DiffNotes</span>
          {unlocatedCount > 0 && (
            <span className="muted"> · {unlocatedCount} 条讨论可能已 outdated，见“讨论”页签</span>
          )}
        </div>
      </div>
      {mr.diff.files.length === 0 ? (
        <EmptyState
          icon={FileCode2}
          title="GitLab 未返回文件差异"
          description="该 MR 可能只包含空提交、二进制变更或 diff 已被清理。点击“同步”重试，或在 GitLab 查看。"
          action={
            <a className="btn btn-secondary" href={mr.webUrl} target="_blank" rel="noreferrer">
              在 GitLab 查看
            </a>
          }
        />
      ) : (
        <div className="diff-layout">
          <aside className="diff-files">
            <div className="diff-files-head">变更文件 · {mr.diff.files.length}</div>
            <label className="diff-file-search">
              <input
                value={fileQuery}
                onChange={(event) => setFileQuery(event.target.value)}
                placeholder="筛选文件路径"
                aria-label="筛选 GitLab MR 文件"
              />
            </label>
            <div className="diff-file-list gitlab-file-list">
              {visibleFiles.map((file) => {
                const threads = mr.discussions.filter(
                  (discussion) =>
                    discussion.position &&
                    ((discussion.position.new_path &&
                      discussion.position.new_path === (file.newPath || file.path)) ||
                      (discussion.position.old_path &&
                        discussion.position.old_path === (file.oldPath || file.path))),
                )
                const unresolved = threads.filter(
                  (discussion) => discussion.resolvable && !discussion.resolved,
                ).length
                return (
                  <button
                    type="button"
                    key={file.path}
                    className={cn('diff-file-item', selectedFile?.path === file.path && 'active')}
                  onClick={() => setSelectedPath(file.path)}
                    title={file.path}
                  >
                    <span className={cn('file-glyph', `glyph-${file.status}`)}>
                      {file.glyph || 'M'}
                    </span>
                    <span>
                      <strong>{file.path.split('/').pop()}</strong>
                      <small>{file.path}</small>
                      <em>
                        <i className="diff-add">+{file.additions}</i>{' '}
                        <i className="diff-del">−{file.deletions}</i>
                      </em>
                    </span>
                    {unresolved > 0 && <b title={`${unresolved} 条未解决讨论`}>{unresolved}</b>}
                    {viewedFiles.includes(file.path) && <Check size={13} className="file-check" />}
                  </button>
                )
              })}
              {visibleFiles.length === 0 && <small>没有匹配的文件</small>}
            </div>
          </aside>
          <section className="diff-main">
            {selectedFile ? (
              <>
                <header className="diff-file-head gitlab-diff-file-head">
                  <div>
                    <span className={cn('file-glyph', `glyph-${selectedFile.status}`)}>
                      {selectedFile.glyph || 'M'}
                    </span>
                    <code>{selectedFile.path}</code>
                    <span className="layer-tag">{selectedFile.language}</span>
                    {selectedFile.status === 'renamed' && selectedFile.oldPath && (
                      <small>原路径：{selectedFile.oldPath}</small>
                    )}
                  </div>
                  <Button
                    variant={viewedFiles.includes(selectedFile.path) ? 'soft' : 'secondary'}
                    size="sm"
                    icon={Check}
                    onClick={() =>
                      updateViewed(selectedFile.path, !viewedFiles.includes(selectedFile.path))
                    }
                  >
                    {viewedFiles.includes(selectedFile.path) ? '本地已读' : '标记本地已读'}
                  </Button>
                </header>
                {selectedFile.binary ? (
                  <div className="diff-empty">
                    二进制 / 生成文件，GitLab 未提供文本行。请在 GitLab 或构建产物中核对。
                  </div>
                ) : selectedFile.hunks.length === 0 ? (
                  <div className="diff-empty">该文件没有可显示的文本 hunk。</div>
                ) : (
                  <div className="diff-viewport">
                    <div className="diff-lines">
                      {selectedFile.hunks.map((hunk, hunkIndex) => {
                        const hunkKey = `${selectedFile.path}:${hunkIndex}`
                        const isCollapsed = collapsed.includes(hunkKey)
                        return (
                          <div key={hunkKey}>
                            <div className={cn('diff-hunk-line', isCollapsed && 'collapsed')}>
                              <IconButton
                                label={isCollapsed ? '展开代码段' : '折叠代码段'}
                                onClick={() =>
                                  setCollapsed((current) =>
                                    current.includes(hunkKey)
                                      ? current.filter((item) => item !== hunkKey)
                                      : [...current, hunkKey],
                                  )
                                }
                              >
                                <ChevronDown size={14} />
                              </IconButton>
                              <code>{hunk.header}</code>
                              {hunk.section && <span>{hunk.section}</span>}
                              {isCollapsed && <em>已折叠 {hunk.lines.length} 行</em>}
                            </div>
                            {!isCollapsed &&
                              hunk.lines.map((line, lineIndex) => {
                                const threads = diffDiscussions.filter((discussion) =>
                                  threadMatches(discussion, selectedFile, line),
                                )
                                const side: DraftThread['side'] =
                                  line.kind === 'add'
                                    ? 'new'
                                    : line.kind === 'del'
                                      ? 'old'
                                      : 'context'
                                const anchorLine =
                                  side === 'old' ? line.old! : line.new!
                                const isDraft =
                                  draft?.filePath === selectedFile.path &&
                                  draft.side === side &&
                                  draft.line === anchorLine
                                return (
                                  <div
                                    key={`${hunkKey}-${lineIndex}`}
                                    className="diff-block"
                                    data-side={side}
                                  >
                                    <div className={`diff-line line-${line.kind}`}>
                                      <span className="diff-no">{line.old ?? ''}</span>
                                      <span className="diff-no">
                                        <button
                                          type="button"
                                          className="line-comment-trigger"
                                          aria-label={`在 ${selectedFile.path}:${anchorLine} 添加 GitLab 评论`}
                                          title="在 GitLab 对应行创建 Discussion"
                                          onClick={() => {
                                            setDraft({
                                              filePath: selectedFile.path,
                                              side,
                                              line: anchorLine,
                                              oldLine: side === 'context' ? line.old! : undefined,
                                              lineKind: line.kind,
                                            })
                                            setCategory('一般意见')
                                            setSeverity('normal')
                                            setCommentBody('')
                                          }}
                                        >
                                          <Plus size={12} />
                                        </button>
                                        {line.new ?? ''}
                                      </span>
                                      <span className="diff-sign">
                                        {line.kind === 'add'
                                          ? '+'
                                          : line.kind === 'del'
                                            ? '−'
                                            : ' '}
                                      </span>
                                      <code className="diff-code">
                                        {highlightGitLabCode(line.code)}
                                      </code>
                                      {threads.length > 0 && (
                                        <span className="thread-count">{threads.length}</span>
                                      )}
                                    </div>
                                    {threads.map((discussion) => (
                                      <GitLabThread
                                        key={discussion.id}
                                        discussion={discussion}
                                        busy={busy}
                                        onReply={onThreadReply}
                                        onResolved={onThreadResolved}
                                      />
                                    ))}
                                    {isDraft && (
                                      <form className="comment-composer gitlab-composer" onSubmit={submitThread}>
                                        <div className="comment-composer-head">
                                          <strong>在 GitLab 创建行级 Discussion</strong>
                                          <code>
                                            {selectedFile.path}:{anchorLine} ·{' '}
                                            {side === 'new'
                                              ? '新增行'
                                              : side === 'old'
                                                ? '删除行'
                                                : '上下文行'}
                                          </code>
                                        </div>
                                        <div className="comment-composer-row">
                                          <select
                                            value={category}
                                            onChange={(event) => setCategory(event.target.value)}
                                            aria-label="评论标签"
                                          >
                                            {COMMENT_CATEGORIES.map((item) => (
                                              <option key={item}>{item}</option>
                                            ))}
                                          </select>
                                          <select
                                            value={severity}
                                            onChange={(event) => setSeverity(event.target.value)}
                                            aria-label="严重程度"
                                          >
                                            <option value="high">高风险</option>
                                            <option value="medium">中风险</option>
                                            <option value="normal">建议</option>
                                          </select>
                                        </div>
                                        <textarea
                                          rows={3}
                                          value={commentBody}
                                          onChange={(event) => setCommentBody(event.target.value)}
                                          placeholder="描述问题、风险与建议验证方式；将发送到 GitLab"
                                          autoFocus
                                          required
                                        />
                                        <div className="comment-composer-actions">
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => setDraft(null)}
                                          >
                                            取消
                                          </Button>
                                          <Button
                                            variant="primary"
                                            size="sm"
                                            icon={Send}
                                            type="submit"
                                            loading={busy === 'new-thread'}
                                            disabled={!commentBody.trim()}
                                          >
                                            发布到 GitLab
                                          </Button>
                                        </div>
                                      </form>
                                    )}
                                  </div>
                                )
                              })}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="diff-empty">请选择文件。</div>
            )}
          </section>
        </div>
      )}
      <div className="gitlab-diff-foot">
        <ShieldCheck size={13} />
        读取 GitLab diff_refs：base {shortSha(mr.baseSha, 10)} · start {shortSha(mr.startSha, 10)} · head{' '}
        {shortSha(mr.headSha, 10)}。行级评论使用这些 SHA 绑定到当前版本。
      </div>
    </div>
  )
}

function GitLabThread({
  discussion,
  busy,
  onReply,
  onResolved,
}: {
  discussion: GitLabDiscussion
  busy: string
  onReply: (discussion: GitLabDiscussion, body: string) => Promise<GitLabMr | null>
  onResolved: (discussion: GitLabDiscussion, resolved: boolean) => Promise<void>
}) {
  const [replyOpen, setReplyOpen] = useState(false)
  const [replyText, setReplyText] = useState('')
  const notes = discussion.notes.filter((note) => !note.system)
  const root = notes[0]
  const replies = notes.slice(1)
  if (!root) return null
  const submitReply = async (event: FormEvent) => {
    event.preventDefault()
    if (!replyText.trim()) return
    const updated = await onReply(discussion, replyText.trim())
    if (updated) {
      setReplyText('')
      setReplyOpen(false)
    }
  }
  return (
    <div
      className={cn(
        'review-thread gitlab-thread',
        discussion.resolved && 'resolved',
        !discussion.resolved && discussion.resolvable && 'pending-verification',
      )}
      data-discussion-id={discussion.id}
    >
      <div className="thread-head">
        <Avatar name={root.author.name || root.author.username} size={25} />
        <strong>{root.author.name || root.author.username}</strong>
        <span className="muted">@{root.author.username}</span>
        {root.type === 'DiffNote' && <span className="category-chip">DiffNote</span>}
        {discussion.resolved && <Pill tone="green">已在 GitLab 解决</Pill>}
        {!discussion.resolved && discussion.resolvable && <Pill tone="amber">未解决</Pill>}
        <time>{formatDateTime(root.createdAt)}</time>
      </div>
      <p className="gitlab-note-body">{root.body}</p>
      {replies.map((reply) => (
        <div className="thread-reply" key={reply.id}>
          <Avatar name={reply.author.name || reply.author.username} size={21} />
          <div>
            <strong>{reply.author.name || reply.author.username}</strong>
            <time>{formatDateTime(reply.createdAt)}</time>
            <p className="gitlab-note-body">{reply.body}</p>
          </div>
        </div>
      ))}
      <div className="thread-actions">
        <button type="button" onClick={() => setReplyOpen((value) => !value)}>
          <Reply size={12} /> 回复
        </button>
        {discussion.resolvable && (
          <button
            type="button"
            disabled={busy === `resolve-${discussion.id}`}
            onClick={() => void onResolved(discussion, !discussion.resolved)}
          >
            {discussion.resolved ? <RefreshCw size={12} /> : <CheckCircle2 size={12} />}
            {discussion.resolved ? '重新打开' : '解决 Discussion'}
          </button>
        )}
        <span className="thread-id">{discussion.id}</span>
      </div>
      {replyOpen && (
        <form className="reply-form" onSubmit={submitReply}>
          <textarea
            rows={2}
            value={replyText}
            onChange={(event) => setReplyText(event.target.value)}
            placeholder="回复到 GitLab Discussion"
            autoFocus
          />
          <div>
            <Button variant="ghost" size="sm" onClick={() => setReplyOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              type="submit"
              loading={busy === `reply-${discussion.id}`}
              disabled={!replyText.trim()}
            >
              发送到 GitLab
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

function GitLabDiscussions({
  mr,
  busy,
  onThreadReply,
  onThreadResolved,
  onOpenInDiff,
  onAddNote,
}: {
  mr: GitLabMr
  busy: string
  onThreadReply: (discussion: GitLabDiscussion, body: string) => Promise<GitLabMr | null>
  onThreadResolved: (discussion: GitLabDiscussion, resolved: boolean) => Promise<void>
  onOpenInDiff: (discussion: GitLabDiscussion) => void
  onAddNote: (body: string) => Promise<boolean>
}) {
  const [filter, setFilter] = useState<'all' | 'unresolved' | 'resolved' | 'general'>('all')
  const [noteKind, setNoteKind] = useState('general')
  const [noteBody, setNoteBody] = useState('')
  const discussions = mr.discussions
  const unresolved = discussions.filter(
    (discussion) => discussion.resolvable && !discussion.resolved,
  ).length
  const visible = discussions.filter((discussion) => {
    if (filter === 'unresolved') return discussion.resolvable && !discussion.resolved
    if (filter === 'resolved') return discussion.resolvable && discussion.resolved
    if (filter === 'general') return !discussion.position
    return true
  })
  const submitNote = async (event: FormEvent) => {
    event.preventDefault()
    if (!noteBody.trim()) return
    const prefix =
      noteKind === 'changes'
        ? '**变更请求（Changes requested）**\n\n'
        : noteKind === 'summary'
          ? '**评审总结（Review summary）**\n\n'
          : ''
    const ok = await onAddNote(`${prefix}${noteBody.trim()}`)
    if (ok) setNoteBody('')
  }
  return (
    <div className="gitlab-discussions-layout">
      <section className="surface panel">
        <header className="panel-head">
          <div>
            <span className="eyebrow">WRITE TO GITLAB NOTES</span>
            <h2>发表 MR 总评</h2>
            <p>
              GitLab 标准 API 没有独立的 Request Changes 动作；需要修改时可在 GitLab
              发表带“变更请求”标记的总评并暂不 Approve，催办与合入规则仍由 GitLab 控制。
            </p>
          </div>
        </header>
        <form className="gitlab-general-note" onSubmit={submitNote}>
          <select
            value={noteKind}
            onChange={(event) => setNoteKind(event.target.value)}
            aria-label="总评类型"
          >
            <option value="general">普通评论</option>
            <option value="changes">变更请求（Changes requested）</option>
            <option value="summary">评审总结（Review summary）</option>
          </select>
          <textarea
            rows={3}
            value={noteBody}
            onChange={(event) => setNoteBody(event.target.value)}
            placeholder="输入将作为 GitLab Note 发布的评审意见"
            required
          />
          <Button
            variant="primary"
            icon={Send}
            type="submit"
            loading={busy === 'note'}
            disabled={!noteBody.trim()}
          >
            发表到 GitLab
          </Button>
        </form>
      </section>
      <section className="surface panel discussions-panel">
        <header className="panel-head">
          <div>
            <span className="eyebrow">GITLAB DISCUSSIONS</span>
            <h2>真实 Discussions</h2>
            <p>
              共 {discussions.length} 条，其中 {unresolved} 条可解决 Discussion 未关闭。
              回复与解决操作直接写回 GitLab。
            </p>
          </div>
          <div className="segmented">
            {(
              [
                ['all', '全部', discussions.length],
                ['unresolved', '未解决', unresolved],
                [
                  'resolved',
                  '已解决',
                  discussions.filter((discussion) => discussion.resolvable && discussion.resolved)
                    .length,
                ],
                ['general', '总评', discussions.filter((discussion) => !discussion.position).length],
              ] as const
            ).map(([value, label, count]) => (
              <button
                type="button"
                key={value}
                className={filter === value ? 'active' : ''}
                onClick={() => setFilter(value)}
              >
                {label} <span>{count}</span>
              </button>
            ))}
          </div>
        </header>
        {visible.length === 0 ? (
          <EmptyState
            icon={MessageSquare}
            title="没有符合条件的讨论"
            description="切换筛选，或在代码变更页签中对某一行发表首条评论。"
          />
        ) : (
          <div className="gitlab-discussion-list">
            {visible.map((discussion) => (
              <div className="gitlab-discussion-entry" key={discussion.id}>
                {discussion.position && (
                  <div className="discussion-location">
                    <code>
                      {discussion.position.new_path || discussion.position.old_path}
                      {discussion.line ? `:${discussion.line}` : ''}
                    </code>
                    <button type="button" className="link-btn" onClick={() => onOpenInDiff(discussion)}>
                      在 Diff 中查看 <ArrowRight size={12} />
                    </button>
                  </div>
                )}
                <GitLabThread
                  discussion={discussion}
                  busy={busy}
                  onReply={onThreadReply}
                  onResolved={onThreadResolved}
                />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function GitLabOverview({ mr }: { mr: GitLabMr }) {
  return (
    <div className="overview-grid">
      <div className="page-stack">
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">GITLAB MR</span>
              <h2>MR 描述与标签</h2>
            </div>
            <a className="link-btn" href={mr.webUrl} target="_blank" rel="noreferrer">
              在 GitLab 打开 <ExternalLink size={12} />
            </a>
          </header>
          <div className="gitlab-description">
            {mr.description.trim() ? mr.description : <span className="muted">作者未填写描述。</span>}
          </div>
          <div className="gitlab-labels">
            {mr.labels.length === 0 ? (
              <span className="muted">无标签</span>
            ) : (
              mr.labels.map((label) => <span key={label.name}>{label.name}</span>)
            )}
          </div>
        </section>

        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">GITLAB APPROVALS</span>
              <h2>批准状态</h2>
            </div>
            <Pill tone={mr.userApproved ? 'green' : mr.userCanApprove ? 'amber' : 'neutral'}>
              {mr.userApproved
                ? '你已批准'
                : mr.userCanApprove
                  ? '你可以批准'
                  : '当前不可批准'}
            </Pill>
          </header>
          <div className="approval-overview-grid">
            <div>
              <span>已批准用户</span>
              <strong>{mr.approvedBy.length}</strong>
            </div>
            <div>
              <span>要求批准数</span>
              <strong>{mr.approvalsRequired ?? '—'}</strong>
            </div>
            <div>
              <span>剩余批准数</span>
              <strong>{mr.approvalsLeft ?? '—'}</strong>
            </div>
            <div>
              <span>当前用户</span>
              <strong>{mr.userApproved ? '已批准' : mr.userCanApprove ? '可批准' : '不满足条件'}</strong>
            </div>
          </div>
          <div className="user-list">
            {mr.approvedBy.length === 0 && (
              <span className="muted">GitLab 当前没有返回已批准用户。</span>
            )}
            {mr.approvedBy.map((user) => (
              <div className="user-list-row" key={user.id}>
                <Avatar name={user.name || user.username} size={28} />
                <div>
                  <strong>{user.name || user.username}</strong>
                  <small>@{user.username}</small>
                </div>
                <Pill tone="green">
                  <CheckCircle2 size={11} /> 已批准
                </Pill>
              </div>
            ))}
          </div>
          {!mr.userApproved && !mr.userCanApprove && (
            <div className="info-banner">
              <Info size={15} />
              <span>
                GitLab 的 approvals 接口当前未将你标记为可批准；可能原因包括令牌权限、项目成员角色、
                审批规则或 GitLab 版本未开放 approvals API。评论与 discussion 不受该按钮限制。
              </span>
            </div>
          )}
        </section>

        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">PEOPLE</span>
              <h2>作者、评审人与指派人</h2>
            </div>
          </header>
          <div className="people-groups">
            <PeopleGroup label="作者" users={[mr.author]} />
            <PeopleGroup label="评审人" users={mr.reviewers} />
            <PeopleGroup label="指派人" users={mr.assignees} />
          </div>
        </section>
      </div>
      <aside className="page-stack">
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">MERGEABILITY</span>
              <h2>GitLab 合并状态</h2>
            </div>
          </header>
          <dl className="kv-list">
            <div>
              <dt>状态</dt>
              <dd>{mr.detailedMergeStatus || mr.mergeStatus || '未知'}</dd>
            </div>
            <div>
              <dt>冲突</dt>
              <dd className={mr.hasConflicts ? 'text-danger' : 'text-success'}>
                {mr.hasConflicts ? '存在冲突' : '无冲突'}
              </dd>
            </div>
            <div>
              <dt>阻塞讨论</dt>
              <dd>
                {mr.blockingDiscussionsResolved === null
                  ? 'GitLab 未返回'
                  : mr.blockingDiscussionsResolved
                    ? '已全部解决'
                    : '尚未全部解决'}
              </dd>
            </div>
            <div>
              <dt>Draft</dt>
              <dd>{mr.draft ? '是' : '否'}</dd>
            </div>
            <div>
              <dt>Head SHA</dt>
              <dd className="mono">{mr.headSha}</dd>
            </div>
            <div>
              <dt>Base SHA</dt>
              <dd className="mono">{mr.baseSha || '—'}</dd>
            </div>
            <div>
              <dt>Start SHA</dt>
              <dd className="mono">{mr.startSha || '—'}</dd>
            </div>
          </dl>
        </section>
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">PIPELINE</span>
              <h2>最近流水线</h2>
            </div>
          </header>
          {mr.pipeline ? (
            <dl className="kv-list">
              <div>
                <dt>状态</dt>
                <dd>
                  <Pill
                    tone={
                      mr.pipeline.status === 'success'
                        ? 'green'
                        : ['failed', 'canceled'].includes(mr.pipeline.status || '')
                          ? 'red'
                          : 'amber'
                    }
                  >
                    {mr.pipeline.status || '未知'}
                  </Pill>
                </dd>
              </div>
              <div>
                <dt>Pipeline ID</dt>
                <dd className="mono">{mr.pipeline.id ?? '—'}</dd>
              </div>
              <div>
                <dt>Ref</dt>
                <dd className="mono">{mr.pipeline.ref || '—'}</dd>
              </div>
              {mr.pipeline.webUrl && (
                <div>
                  <dt>链接</dt>
                  <dd>
                    <a className="link-btn" href={mr.pipeline.webUrl} target="_blank" rel="noreferrer">
                      在 GitLab 查看流水线 <ExternalLink size={11} />
                    </a>
                  </dd>
                </div>
              )}
            </dl>
          ) : (
            <span className="muted">MR 没有关联流水线，或 GitLab 未返回 head_pipeline。</span>
          )}
        </section>
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">LOCAL REVIEW</span>
              <h2>本地补充</h2>
            </div>
          </header>
          <div className="info-banner">
            <GitMerge size={15} />
            <span>
              本地已读进度保存在当前浏览器；评论、解决、批准等写操作均直接调用 GitLab，不写入本地演示数据。
              代码检查清单、门禁命令和 FSE 豁免属于本地项目模式，不会自动替代 GitLab 的审批规则。
            </span>
          </div>
        </section>
      </aside>
    </div>
  )
}

function PeopleGroup({ label, users }: { label: string; users: GitLabMr['reviewers'] }) {
  return (
    <div>
      <span className="people-label">{label}</span>
      <div className="people-list">
        {users.length === 0 ? (
          <small className="muted">无</small>
        ) : (
          users.map((user) => (
            <span className="people-chip" key={user.id}>
              <Avatar name={user.name || user.username} size={22} />
              {user.name || user.username}
              <small>@{user.username}</small>
            </span>
          ))
        )}
      </div>
    </div>
  )
}

const GL_HIGHLIGHT_RE =
  /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#\s*(?:include|define|if|endif|ifdef|ifndef)\b|\b(?:static|volatile|const|inline|void|return|if|else|for|while|switch|case|default|break|typedef|struct|enum|do|sizeof|class|namespace|public|private|protected|template|new|delete|nullptr|auto|constexpr)\b|\b(?:uint8_t|uint16_t|uint32_t|uint64_t|int8_t|int16_t|int32_t|size_t|bool)\b|\b(?:0x[0-9A-Fa-f]+|\d+[uUlL]*)\b|\b[A-Za-z_]\w*(?=\s*\()|\b[A-Z][A-Z0-9_]{2,}\b)/g

function highlightGitLabCode(line: string): ReactNode {
  const nodes: ReactNode[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  GL_HIGHLIGHT_RE.lastIndex = 0
  while ((match = GL_HIGHLIGHT_RE.exec(line))) {
    if (match.index > cursor) nodes.push(line.slice(cursor, match.index))
    const token = match[0]
    const className = token.startsWith('//') || token.startsWith('/*')
      ? 'tok-comment'
      : token.startsWith('#')
        ? 'tok-pre'
        : token.startsWith('"') || token.startsWith("'")
          ? 'tok-string'
          : /^\d|^0x/.test(token)
            ? 'tok-number'
            : /^(uint|int|size_t|bool)/.test(token)
              ? 'tok-type'
              : /^[A-Z][A-Z0-9_]+$/.test(token)
                ? 'tok-macro'
                : /^(static|volatile|const|inline|void|return|if|else|for|while|switch|case|default|break|typedef|struct|enum|do|sizeof|class|namespace|public|private|protected|template|new|delete|nullptr|auto|constexpr)$/.test(token)
                  ? 'tok-keyword'
                  : 'tok-function'
    nodes.push(
      <span className={className} key={`${match.index}-${token}`}>
        {token}
      </span>,
    )
    cursor = match.index + token.length
  }
  if (cursor < line.length) nodes.push(line.slice(cursor))
  return nodes
}
