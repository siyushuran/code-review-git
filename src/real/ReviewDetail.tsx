import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Braces,
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  Clock3,
  Code2,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  GitBranch,
  Info,
  ListChecks,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Reply,
  Send,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, downloadFile, errorMessage } from '../api'
import {
  ASSIGNABLE_ROLES,
  ROLE_LABELS,
  type AuditEvent,
  type CommentReply,
  type Finding,
  type GateRun,
  type Review,
  type ReviewComment,
  type ReviewDiff,
  type User,
} from '../types'
import type { Navigate } from './RealApp'
import {
  Avatar,
  Button,
  EmptyState,
  GateStatusPill,
  IconButton,
  LoadingBlock,
  Modal,
  Pill,
  ReviewStatusPill,
  SafetyBadge,
  cn,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRemaining,
  shortSha,
  useNotify,
} from './ui'

type TabId = 'overview' | 'diff' | 'checklist' | 'gates' | 'trace' | 'audit'

const TABS: Array<{ id: TabId; label: string; icon: typeof FileText }> = [
  { id: 'overview', label: '概览与结论', icon: FileText },
  { id: 'diff', label: '代码变更', icon: Code2 },
  { id: 'checklist', label: '检查清单', icon: ListChecks },
  { id: 'gates', label: '质量门禁', icon: ShieldCheck },
  { id: 'trace', label: '需求追溯', icon: GitBranch },
  { id: 'audit', label: '审计记录', icon: Clock3 },
]

export default function ReviewDetail({
  reviewId,
  currentUser,
  navigate,
}: {
  reviewId: number
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [review, setReview] = useState<Review | null>(null)
  const [users, setUsers] = useState<User[]>([])
  const [tab, setTab] = useState<TabId>('overview')
  const [loading, setLoading] = useState(true)
  const [tabError, setTabError] = useState('')
  const [diff, setDiff] = useState<ReviewDiff | null>(null)
  const [comments, setComments] = useState<ReviewComment[]>([])
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [diffLoading, setDiffLoading] = useState(false)
  const runningRef = useRef(false)

  const loadReview = useCallback(
    async (silent = false) => {
      if (runningRef.current) return
      runningRef.current = true
      if (!silent) setLoading(true)
      try {
        const data = await api<{ review: Review }>(`/api/reviews/${reviewId}`)
        setReview(data.review)
      } catch (error) {
        notify(errorMessage(error), 'danger')
        setTabError(errorMessage(error))
      } finally {
        runningRef.current = false
        if (!silent) setLoading(false)
      }
    },
    [notify, reviewId],
  )

  useEffect(() => {
    void loadReview()
    api<{ users: User[] }>('/api/users')
      .then((data) => setUsers(data.users))
      .catch(() => setUsers([]))
  }, [loadReview])

  const hasRunningGate = Boolean(review?.gates.some((gate) => gate.status === 'running'))
  useEffect(() => {
    if (!hasRunningGate) return
    const timer = window.setInterval(() => void loadReview(true), 1200)
    return () => window.clearInterval(timer)
  }, [hasRunningGate, loadReview])

  const loadComments = useCallback(async () => {
    const data = await api<{ comments: ReviewComment[] }>(`/api/reviews/${reviewId}/comments`)
    setComments(data.comments)
  }, [reviewId])

  const loadDiff = useCallback(async () => {
    setDiffLoading(true)
    try {
      const data = await api<ReviewDiff>(`/api/reviews/${reviewId}/diff`)
      setDiff(data)
      await loadComments()
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setDiffLoading(false)
    }
  }, [loadComments, notify, reviewId])

  useEffect(() => {
    setTabError('')
    if (tab === 'diff') void loadDiff()
    if (tab === 'audit') {
      api<{ events: AuditEvent[] }>(`/api/reviews/${reviewId}/audit`)
        .then((data) => setEvents(data.events))
        .catch((error) => notify(errorMessage(error), 'danger'))
    }
  }, [loadDiff, notify, reviewId, tab])

  const updateReview = (next: Review) => {
    setReview(next)
  }

  if (loading && !review) return <LoadingBlock label="正在读取评审与门禁状态…" />
  if (!review) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="无法读取评审"
        description={tabError || '评审不存在或已被删除。'}
        action={
          <Button variant="primary" onClick={() => navigate('reviews')}>
            返回评审列表
          </Button>
        }
      />
    )
  }

  const requiredGates = review.gates.filter((gate) => gate.required)
  const passedGates = requiredGates.filter((gate) => gate.status === 'passed').length
  const checklistPassed = review.checklist.filter((item) => item.status === 'pass').length
  const keyPassed = review.checklist.filter((item) => item.keyItem && item.status === 'pass').length
  const keyCount = review.checklist.filter((item) => item.keyItem).length
  const myAssignment = review.reviewers.find((reviewer) => reviewer.userId === currentUser.id)
  const canAssign = currentUser.isAdmin || review.author.id === currentUser.id

  return (
    <div className="page-stack detail-page">
      <div className="detail-topline">
        <button type="button" className="back-link" onClick={() => navigate('reviews')}>
          <ArrowLeft size={15} /> 评审请求
        </button>
        <span>
          {review.projectName} / 评审 !{review.id}
        </span>
      </div>

      <header className="surface detail-header">
        <div className="detail-heading">
          <div className="detail-title-line">
            <ReviewStatusPill status={review.status} />
            <SafetyBadge level={review.safetyLevel} />
            <code>MR !{review.id}</code>
            <span className={`priority-chip priority-${review.priority.toLowerCase()}`}>
              {review.priority}
            </span>
          </div>
          <h1>{review.title}</h1>
          <div className="detail-meta">
            <span>
              <Avatar name={review.author.displayName} size={21} />
              {review.author.displayName}
            </span>
            <span>创建于 {formatDateTime(review.createdAt)}</span>
            <span className="mono branch-line">
              <GitBranch size={13} />
              {review.sourceRef} @ {shortSha(review.sourceCommit)}
              <ArrowRight size={12} />
              {review.targetRef} @ {shortSha(review.targetCommit)}
            </span>
            <span>{review.domain}</span>
          </div>
          {review.description && <p className="detail-description">{review.description}</p>}
        </div>
        <div className="detail-actions">
          <Button
            variant="secondary"
            icon={Download}
            onClick={() =>
              downloadFile(`/api/reviews/${review.id}/report`, `review-${review.id}-report.md`)
                .then(() => notify('Markdown 评审报告已生成并下载'))
                .catch((error) => notify(errorMessage(error), 'danger'))
            }
          >
            导出报告
          </Button>
          <Button variant="secondary" icon={RefreshCw} onClick={() => void loadReview()}>
            刷新
          </Button>
        </div>
      </header>

      <section className="detail-status-strip surface">
        <div className="status-metric">
          <span className="status-icon tone-amber">
            <ListChecks size={17} />
          </span>
          <div>
            <small>有效批准</small>
            <strong>
              {review.approvals} / {review.requiredApprovals}
            </strong>
          </div>
        </div>
        <div className="status-metric">
          <span className={passedGates === review.requiredGateKinds.length ? 'status-icon tone-green' : 'status-icon tone-amber'}>
            <ShieldCheck size={17} />
          </span>
          <div>
            <small>必需质量门禁</small>
            <strong>
              {passedGates} / {review.requiredGateKinds.length}
            </strong>
          </div>
        </div>
        <div className="status-metric">
          <span className={keyPassed === keyCount ? 'status-icon tone-green' : 'status-icon tone-amber'}>
            <CheckCircle2 size={17} />
          </span>
          <div>
            <small>关键检查项</small>
            <strong>
              {keyPassed} / {keyCount}
            </strong>
          </div>
        </div>
        <div className="status-metric">
          <span className={review.trace.complete ? 'status-icon tone-green' : review.trace.required ? 'status-icon tone-red' : 'status-icon tone-steel'}>
            <GitBranch size={17} />
          </span>
          <div>
            <small>需求追溯</small>
            <strong>
              {review.trace.complete ? '完整' : review.trace.required ? '待补齐' : '策略不要求'}
            </strong>
          </div>
        </div>
        <div className={cn('status-sla', review.sla.overdue && 'overdue')}>
          <Clock3 size={16} />
          <div>
            <small>总 SLA · {review.sla.totalHours}h</small>
            <strong>{formatRemaining(review.sla.remainingMs)}</strong>
          </div>
        </div>
      </section>

      {review.blockers.length > 0 && (
        <section className="blocker-panel" aria-label="合并阻塞项">
          <div className="blocker-title">
            <AlertTriangle size={17} />
            <strong>当前有 {review.blockers.length} 项阻止合并</strong>
          </div>
          <div className="blocker-list">
            {review.blockers.map((blocker) => (
              <span key={blocker}>
                <X size={12} /> {blocker}
              </span>
            ))}
          </div>
        </section>
      )}

      <nav className="detail-tabs" role="tablist" aria-label="评审详情">
        {TABS.map((item) => {
          const Icon = item.icon
          let count: string | number | null = null
          if (item.id === 'checklist') count = `${checklistPassed}/${review.checklist.length}`
          if (item.id === 'gates') count = `${passedGates}/${review.requiredGateKinds.length}`
          if (item.id === 'overview') count = `${review.approvals}/${review.requiredApprovals}`
          if (item.id === 'diff') count = review.stats.comments || null
          return (
            <button
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              key={item.id}
              className={cn(tab === item.id && 'active')}
              onClick={() => setTab(item.id)}
            >
              <Icon size={15} />
              {item.label}
              {count !== null && <span className="tab-count">{count}</span>}
            </button>
          )
        })}
      </nav>

      {tab === 'overview' && (
        <OverviewTab
          review={review}
          users={users}
          currentUser={currentUser}
          canAssign={canAssign}
          onReviewUpdated={updateReview}
          onError={(message) => notify(message, 'danger')}
          notifyMessage={(message) => notify(message)}
          navigate={navigate}
        />
      )}

      {tab === 'diff' &&
        (diffLoading && !diff ? (
          <LoadingBlock label="正在解析真实 Git diff…" />
        ) : diff ? (
          <DiffTab
            review={review}
            diff={diff}
            comments={comments}
            currentUser={currentUser}
            onDiffChanged={setDiff}
            onCommentsChanged={setComments}
            reloadComments={loadComments}
          />
        ) : (
          <EmptyState icon={Code2} title="无法读取差异" description={tabError || '请重试。'} />
        ))}

      {tab === 'checklist' && (
        <ChecklistTab review={review} onUpdated={updateReview} onError={(m) => notify(m, 'danger')} />
      )}

      {tab === 'gates' && (
        <GatesTab
          review={review}
          currentUser={currentUser}
          onUpdated={updateReview}
          onNotify={notify}
          navigate={navigate}
        />
      )}

      {tab === 'trace' && (
        <TraceTab review={review} onUpdated={updateReview} onError={(m) => notify(m, 'danger')} />
      )}

      {tab === 'audit' && (
        <AuditTab reviewId={review.id} events={events} />
      )}
    </div>
  )
}

function OverviewTab({
  review,
  users,
  currentUser,
  canAssign,
  onReviewUpdated,
  onError,
  notifyMessage,
  navigate,
}: {
  review: Review
  users: User[]
  currentUser: User
  canAssign: boolean
  onReviewUpdated: (review: Review) => void
  onError: (message: string) => void
  notifyMessage: (message: string) => void
  navigate: Navigate
}) {
  const [assignRole, setAssignRole] = useState('developer')
  const [assignUser, setAssignUser] = useState('')
  const [decision, setDecision] = useState<'approve' | 'request_changes' | 'reject'>('approve')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const myAssignment = review.reviewers.find((reviewer) => reviewer.userId === currentUser.id)
  const availableUsers = users.filter(
    (user) =>
      user.active &&
      user.id !== review.author.id &&
      !review.reviewers.some((reviewer) => reviewer.userId === user.id) &&
      user.roles.includes(assignRole),
  )

  useEffect(() => {
    if (!availableUsers.some((user) => String(user.id) === assignUser)) {
      setAssignUser(availableUsers[0] ? String(availableUsers[0].id) : '')
    }
  }, [assignRole, users, review.reviewers])

  const assign = async () => {
    if (!assignUser) return
    setBusy('assign')
    try {
      const data = await api<{ review: Review }>(`/api/reviews/${review.id}/reviewers`, {
        method: 'POST',
        json: { userId: Number(assignUser), reviewRole: assignRole },
      })
      onReviewUpdated(data.review)
      notifyMessage('评审人已指派并写入审计记录')
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setBusy('')
    }
  }

  const removeReviewer = async (userId: number) => {
    setBusy(`remove-${userId}`)
    try {
      const data = await api<{ review: Review }>(
        `/api/reviews/${review.id}/reviewers/${userId}`,
        { method: 'DELETE' },
      )
      onReviewUpdated(data.review)
      notifyMessage('待评审指派已移除')
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setBusy('')
    }
  }

  const submitDecision = async (event: FormEvent) => {
    event.preventDefault()
    setDecisionError('')
    if (decision !== 'approve' && note.trim().length < 4) {
      setDecisionError('请求修改或退回方案时必须填写原因')
      return
    }
    setBusy('decision')
    try {
      const data = await api<{ review: Review }>(`/api/reviews/${review.id}/decision`, {
        method: 'POST',
        json: { decision, note: note.trim() },
      })
      onReviewUpdated(data.review)
      setNote('')
      notifyMessage(
        decision === 'approve'
          ? '批准结论已记录并通过服务器角色/资质校验'
          : decision === 'request_changes'
            ? '已提交修改请求，评审转为阻塞'
            : '已退回当前方案',
      )
    } catch (error) {
      setDecisionError(errorMessage(error))
    } finally {
      setBusy('')
    }
  }

  const requiredCoverage = [
    review.policy.lineCoverage > 0 && `行 ${review.policy.lineCoverage}%`,
    review.policy.branchCoverage > 0 && `分支 ${review.policy.branchCoverage}%`,
    review.policy.mcdcCoverage > 0 && `MC/DC ${review.policy.mcdcCoverage}%`,
  ].filter(Boolean)

  return (
    <div className="overview-grid">
      <div className="page-stack">
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">REVIEW POLICY</span>
              <h2>分级评审策略</h2>
            </div>
            <SafetyBadge level={review.safetyLevel} />
          </header>
          <div className="policy-detail-grid">
            <div>
              <span>必选评审角色</span>
              <strong>
                {review.policy.requiredRoles.length
                  ? review.policy.requiredRoles.map((role) => ROLE_LABELS[role] || role).join(' + ')
                  : '无需人工批准'}
              </strong>
              <small>最少 {review.policy.minApprovers} 个独立有效批准</small>
            </div>
            <div>
              <span>资质校验</span>
              <strong>{review.policy.requireQualification ? '强制校验' : '不强制'}</strong>
              <small>批准时按等级与资质有效期实时验证</small>
            </div>
            <div>
              <span>覆盖率要求</span>
              <strong>{requiredCoverage.length ? requiredCoverage.join(' · ') : '不要求覆盖率'}</strong>
              <small>由覆盖率报告真实数值判定</small>
            </div>
            <div>
              <span>追溯与 SLA</span>
              <strong>
                {review.policy.requireTrace ? '强制追溯' : '追溯可选'} · {review.policy.slaTotalHours}h
              </strong>
              <small>首次响应 SLA {review.policy.slaResponseHours}h</small>
            </div>
          </div>
          <div className="policy-rule-line">
            <Braces size={14} /> 规则配置：{review.policy.ruleProfile}
          </div>
        </section>

        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">REVIEWERS</span>
              <h2>评审人指派与结论</h2>
              <p>批准必须来自被指派、非作者且满足当前策略资质的独立账户。</p>
            </div>
            <span className="number-chip">
              {review.approvals}/{review.requiredApprovals} 有效批准
            </span>
          </header>
          <div className="reviewer-list">
            {review.reviewers.length === 0 && (
              <div className="inline-warning">
                <AlertTriangle size={15} />
                当前没有评审人。请在下方手动指派，或确认团队中存在匹配角色且具备资质的用户。
              </div>
            )}
            {review.reviewers.map((reviewer) => (
              <div className="reviewer-row" key={reviewer.userId}>
                <Avatar name={reviewer.displayName} size={34} />
                <div className="reviewer-main">
                  <div>
                    <strong>{reviewer.displayName}</strong>
                    <span className="role-chip">{ROLE_LABELS[reviewer.reviewRole] || reviewer.reviewRole}</span>
                    {reviewer.userId === currentUser.id && <span className="you-chip">你</span>}
                  </div>
                  <small>
                    {reviewer.username} · 资质至 {reviewer.qualificationExpiry || '未设置'} ·{' '}
                    {reviewer.qualified ? '当前等级有效' : '当前等级无效'}
                  </small>
                  {reviewer.note && (
                    <p>
                      {reviewer.status === 'approved'
                        ? '批准意见'
                        : reviewer.status === 'changes_requested'
                          ? '修改要求'
                          : reviewer.status === 'rejected'
                            ? '退回原因'
                            : '说明'}
                      ：{reviewer.note}
                    </p>
                  )}
                </div>
                <ReviewerDecisionBadge status={reviewer.status} />
                {reviewer.decidedAt && <time>{formatDateTime(reviewer.decidedAt)}</time>}
                {canAssign && reviewer.status === 'pending' && (
                  <IconButton
                    label="移除待评审指派"
                    disabled={busy === `remove-${reviewer.userId}`}
                    onClick={() => void removeReviewer(reviewer.userId)}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                )}
              </div>
            ))}
          </div>

          {canAssign && (
            <div className="assign-row">
              <div>
                <strong>手动指派评审人</strong>
                <small>只列出具有所选角色且尚未指派的启用用户。</small>
              </div>
              <select value={assignRole} onChange={(event) => setAssignRole(event.target.value)}>
                {ASSIGNABLE_ROLES.map((role) => (
                  <option value={role} key={role}>
                    {ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
              <select
                value={assignUser}
                onChange={(event) => setAssignUser(event.target.value)}
                aria-label="选择评审人"
              >
                {availableUsers.length === 0 && <option value="">没有匹配用户</option>}
                {availableUsers.map((user) => (
                  <option value={user.id} key={user.id}>
                    {user.displayName}（{user.username}）
                  </option>
                ))}
              </select>
              <Button
                variant="secondary"
                icon={UserPlus}
                loading={busy === 'assign'}
                disabled={!assignUser}
                onClick={() => void assign()}
              >
                指派
              </Button>
            </div>
          )}
        </section>

        {myAssignment && (
          <form className="surface panel decision-panel" onSubmit={submitDecision}>
            <header className="panel-head">
              <div>
                <span className="eyebrow">MY DECISION</span>
                <h2>提交我的评审结论</h2>
                <p>
                  当前身份：{myAssignment.displayName} · {ROLE_LABELS[myAssignment.reviewRole]}。
                  结论会永久写入审计日志，可在推送新提交前重新提交。
                </p>
              </div>
              {myAssignment.status !== 'pending' && (
                <ReviewerDecisionBadge status={myAssignment.status} />
              )}
            </header>
            <div className="decision-options">
              {(
                [
                  ['approve', '批准', CheckCircle2, '代码满足我的评审职责；不代表门禁已全部通过。'],
                  ['request_changes', '请求修改', MessageSquare, '作者需要整改并重新提交后再批准。'],
                  ['reject', '退回方案', XCircle, '设计或安全影响不成立，关闭当前方案。'],
                ] as const
              ).map(([value, label, Icon, hint]) => (
                <button
                  type="button"
                  key={value}
                  className={cn('decision-option', decision === value && 'active')}
                  onClick={() => setDecision(value)}
                  aria-pressed={decision === value}
                >
                  <Icon size={18} />
                  <span>
                    <strong>{label}</strong>
                    <small>{hint}</small>
                  </span>
                </button>
              ))}
            </div>
            {decision === 'approve' &&
              review.policy.requireQualification &&
              !myAssignment.qualified && (
                <div className="form-error">
                  当前账户不具备 {review.safetyLevel} 的有效资质，服务器会拒绝批准。
                </div>
              )}
            <label className="field">
              <span>
                评审意见
                {decision !== 'approve' && <em>请求修改/退回时必填</em>}
              </span>
              <textarea
                rows={3}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="记录已确认范围、遗留风险或必须整改的内容"
              />
            </label>
            {decisionError && <div className="form-error">{decisionError}</div>}
            <div className="decision-submit">
              <Button
                variant="primary"
                icon={Send}
                type="submit"
                loading={busy === 'decision'}
                disabled={
                  decision === 'approve' &&
                  review.policy.requireQualification &&
                  !myAssignment.qualified
                }
              >
                记录评审结论
              </Button>
            </div>
          </form>
        )}
      </div>

      <aside className="page-stack">
        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">BLOCKERS</span>
              <h2>合并前置条件</h2>
            </div>
            <span className="number-chip">{review.blockers.length}</span>
          </header>
          <div className="condition-list">
            {review.blockers.length === 0 ? (
              <div className="condition-row passed">
                <CheckCircle2 size={15} />
                <span>全部批准、检查项、门禁与追溯已满足，可进入 Git 合并流程。</span>
              </div>
            ) : (
              review.blockers.map((blocker) => (
                <div className="condition-row" key={blocker}>
                  <Circle size={12} />
                  <span>{blocker}</span>
                </div>
              ))
            )}
          </div>
          {review.mergeable && (
            <div className="success-banner">
              <CheckCircle2 size={16} />
              本平台不会自动改写目标分支；请在代码托管系统或本地仓库完成最终合并。
            </div>
          )}
        </section>

        <section className="surface panel">
          <header className="panel-head">
            <div>
              <span className="eyebrow">TRACEABILITY</span>
              <h2>绑定范围</h2>
            </div>
          </header>
          <dl className="kv-list">
            <div>
              <dt>项目</dt>
              <dd>{review.projectName}</dd>
            </div>
            <div>
              <dt>合并基</dt>
              <dd className="mono">{shortSha(review.mergeBase, 12)}</dd>
            </div>
            <div>
              <dt>源提交</dt>
              <dd className="mono">{review.sourceCommit}</dd>
            </div>
            <div>
              <dt>目标提交</dt>
              <dd className="mono">{review.targetCommit}</dd>
            </div>
            <div>
              <dt>需求 / 测试</dt>
              <dd>
                {review.trace.requirements.length} 条需求 · {review.trace.testCases.length} 条测试
              </dd>
            </div>
          </dl>
          <button type="button" className="link-btn" onClick={() => navigate('projects')}>
            查看项目与命令配置 <ArrowRight size={13} />
          </button>
        </section>
      </aside>
    </div>
  )
}

function ReviewerDecisionBadge({ status }: { status: string }) {
  const map: Record<string, { tone: 'green' | 'red' | 'amber' | 'neutral'; label: string }> = {
    pending: { tone: 'amber', label: '待评审' },
    approved: { tone: 'green', label: '已批准' },
    changes_requested: { tone: 'red', label: '请求修改' },
    rejected: { tone: 'red', label: '已退回' },
  }
  const item = map[status] || map.pending
  return <Pill tone={item.tone}>{item.label}</Pill>
}

function DiffTab({
  review,
  diff,
  comments,
  currentUser,
  onDiffChanged,
  onCommentsChanged,
  reloadComments,
}: {
  review: Review
  diff: ReviewDiff
  comments: ReviewComment[]
  currentUser: User
  onDiffChanged: (diff: ReviewDiff) => void
  onCommentsChanged: (comments: ReviewComment[]) => void
  reloadComments: () => Promise<void>
}) {
  const notify = useNotify()
  const [selectedPath, setSelectedPath] = useState(diff.diff.files[0]?.path ?? '')
  const [draft, setDraft] = useState<{
    filePath: string
    line: number
    side: 'new' | 'old'
  } | null>(null)
  const [category, setCategory] = useState('功能安全')
  const [severity, setSeverity] = useState('high')
  const [commentBody, setCommentBody] = useState('')
  const [collapsedHunks, setCollapsedHunks] = useState<string[]>([])
  const [viewBusy, setViewBusy] = useState(false)
  const [commentBusy, setCommentBusy] = useState(false)

  useEffect(() => {
    if (!diff.diff.files.some((file) => file.path === selectedPath)) {
      setSelectedPath(diff.diff.files[0]?.path ?? '')
    }
  }, [diff.diff.files, selectedPath])

  const selectedFile = diff.diff.files.find((file) => file.path === selectedPath)
  const viewed = selectedFile ? diff.viewedByMe.includes(selectedFile.path) : false

  const toggleViewed = async () => {
    if (!selectedFile) return
    setViewBusy(true)
    try {
      await api(`/api/reviews/${review.id}/viewed`, {
        method: 'POST',
        json: { filePath: selectedFile.path, viewed: !viewed },
      })
      const nextFiles = !viewed
        ? [...diff.viewedByMe, selectedFile.path]
        : diff.viewedByMe.filter((item) => item !== selectedFile.path)
      onDiffChanged({ ...diff, viewedByMe: nextFiles })
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setViewBusy(false)
    }
  }

  const openDraft = (filePath: string, line: number, side: 'new' | 'old') => {
    setDraft({ filePath, line, side })
    setCategory('功能安全')
    setSeverity('high')
    setCommentBody('')
  }

  const submitComment = async (event: FormEvent) => {
    event.preventDefault()
    if (!draft || !commentBody.trim()) return
    setCommentBusy(true)
    try {
      await api(`/api/reviews/${review.id}/comments`, {
        method: 'POST',
        json: {
          filePath: draft.filePath,
          lineNew: draft.side === 'new' ? draft.line : undefined,
          lineOld: draft.side === 'old' ? draft.line : undefined,
          side: draft.side,
          category,
          severity,
          body: commentBody.trim(),
        },
      })
      await reloadComments()
      setDraft(null)
      setCommentBody('')
      notify('评审意见已保存到数据库并写入审计链')
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setCommentBusy(false)
    }
  }

  const updateComment = async (
    comment: ReviewComment,
    patch: { resolved?: boolean; needsVerification?: boolean },
  ) => {
    try {
      await api(`/api/comments/${comment.id}`, { method: 'PATCH', json: patch })
      await reloadComments()
    } catch (error) {
      notify(errorMessage(error), 'danger')
    }
  }

  const replyComment = async (commentId: number, body: string) => {
    await api(`/api/comments/${commentId}/replies`, { method: 'POST', json: { body } })
    await reloadComments()
  }

  const commentsFor = (filePath: string, line: { new: number | null; old: number | null }) =>
    comments.filter(
      (comment) =>
        comment.filePath === filePath &&
        ((comment.side === 'new' && comment.lineNew === line.new) ||
          (comment.side === 'old' && comment.lineOld === line.old)),
    )

  return (
    <div className="diff-shell surface">
      <div className="diff-toolbar">
        <div className="diff-ref-line">
          <span className="mono">{review.sourceRef}</span>
          <ArrowRight size={13} />
          <span className="mono">{review.targetRef}</span>
          <span className="diff-add">+{diff.diff.totalAdditions}</span>
          <span className="diff-del">−{diff.diff.totalDeletions}</span>
        </div>
        <div className="diff-progress">
          <span>
            当前账号已审阅 {diff.viewedByMe.length}/{diff.diff.files.length} 个文件
          </span>
        </div>
      </div>
      <div className="diff-layout">
        <aside className="diff-files">
          <div className="diff-files-head">变更文件 · {diff.diff.files.length}</div>
          <div className="diff-file-list">
            {diff.diff.files.length === 0 && <small>没有文件级差异</small>}
            {diff.diff.files.map((file) => {
              const threadCount = comments.filter(
                (comment) => comment.filePath === file.path && !comment.resolved,
              ).length
              return (
                <button
                  type="button"
                  key={file.path}
                  className={cn('diff-file-item', selectedPath === file.path && 'active')}
                  onClick={() => setSelectedPath(file.path)}
                  title={file.path}
                >
                  <span className={`file-glyph glyph-${file.status}`}>{file.glyph || 'M'}</span>
                  <span>
                    <strong>{file.path.split('/').pop()}</strong>
                    <small>{file.path}</small>
                    <em>
                      <i className="diff-add">+{file.additions}</i>{' '}
                      <i className="diff-del">−{file.deletions}</i>
                    </em>
                  </span>
                  {threadCount > 0 && <b title={`${threadCount} 条未解决评论`}>{threadCount}</b>}
                  {diff.viewedByMe.includes(file.path) && <Check size={13} className="file-check" />}
                </button>
              )
            })}
          </div>
        </aside>

        <section className="diff-main">
          {selectedFile ? (
            <>
              <header className="diff-file-head">
                <div>
                  <span className={`file-glyph glyph-${selectedFile.status}`}>
                    {selectedFile.glyph || 'M'}
                  </span>
                  <code>{selectedFile.path}</code>
                  <span className="layer-tag">{selectedFile.language}</span>
                  {selectedFile.oldPath && selectedFile.oldPath !== selectedFile.path && (
                    <small>原路径：{selectedFile.oldPath}</small>
                  )}
                </div>
                <Button
                  variant={viewed ? 'soft' : 'secondary'}
                  size="sm"
                  icon={Check}
                  loading={viewBusy}
                  onClick={() => void toggleViewed()}
                >
                  {viewed ? '已审阅' : '标记已审阅'}
                </Button>
              </header>
              {selectedFile.binary ? (
                <div className="diff-empty">
                  二进制文件发生变更，无法逐行显示。请构建后下载产物进行二进制/映射比对。
                </div>
              ) : selectedFile.hunks.length === 0 ? (
                <div className="diff-empty">该文件没有文本内容变更。</div>
              ) : (
                <div className="diff-viewport">
                  <div className="diff-lines">
                    {selectedFile.hunks.map((hunk, hunkIndex) => {
                      const hunkKey = `${selectedFile.path}:${hunkIndex}`
                      const collapsed = collapsedHunks.includes(hunkKey)
                      return (
                        <div key={hunkKey}>
                          <div className={cn('diff-hunk-line', collapsed && 'collapsed')}>
                            <IconButton
                              label={collapsed ? '展开代码段' : '折叠代码段'}
                              onClick={() =>
                                setCollapsedHunks((current) =>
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
                            {collapsed && (
                              <em>已折叠 {hunk.lines.length} 行</em>
                            )}
                          </div>
                          {!collapsed &&
                            hunk.lines.map((line, lineIndex) => {
                              const anchorSide: 'new' | 'old' = line.new !== null ? 'new' : 'old'
                              const anchorLine = anchorSide === 'new' ? line.new! : line.old!
                              const threads = commentsFor(selectedFile.path, {
                                new: line.new,
                                old: line.old,
                              })
                              const isDraft =
                                draft?.filePath === selectedFile.path &&
                                draft.side === anchorSide &&
                                draft.line === anchorLine
                              return (
                                <div key={`${hunkKey}-${lineIndex}`} className="diff-block">
                                  <div className={`diff-line line-${line.kind}`}>
                                    <span className="diff-no">{line.old ?? ''}</span>
                                    <span className="diff-no">
                                      <button
                                        type="button"
                                        className="line-comment-trigger"
                                        aria-label={`在 ${selectedFile.path}:${anchorLine} 添加评论`}
                                        title="添加行级评审意见"
                                        onClick={() =>
                                          openDraft(selectedFile.path, anchorLine, anchorSide)
                                        }
                                      >
                                        <Plus size={12} />
                                      </button>
                                      {line.new ?? ''}
                                    </span>
                                    <span className="diff-sign">
                                      {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                                    </span>
                                    <code className="diff-code">{highlightCode(line.code)}</code>
                                    {threads.length > 0 && (
                                      <span className="thread-count" title="讨论数量">
                                        {threads.length}
                                      </span>
                                    )}
                                  </div>
                                  {threads.map((comment) => (
                                    <CommentThread
                                      key={comment.id}
                                      comment={comment}
                                      currentUserId={currentUser.id}
                                      onPatch={(patch) => updateComment(comment, patch)}
                                      onReply={(body) => replyComment(comment.id, body)}
                                    />
                                  ))}
                                  {isDraft && (
                                    <form className="comment-composer" onSubmit={submitComment}>
                                      <div className="comment-composer-head">
                                        <strong>添加评审意见</strong>
                                        <code>
                                          {selectedFile.path}:{anchorLine} ·{' '}
                                          {anchorSide === 'new' ? '变更后' : '变更前'}
                                        </code>
                                      </div>
                                      <div className="comment-composer-row">
                                        <select
                                          value={category}
                                          onChange={(event) => setCategory(event.target.value)}
                                          aria-label="意见分类"
                                        >
                                          <option>功能安全</option>
                                          <option>硬件一致性</option>
                                          <option>实时性风险</option>
                                          <option>可移植性</option>
                                        </select>
                                        <select
                                          value={severity}
                                          onChange={(event) => setSeverity(event.target.value)}
                                          aria-label="风险等级"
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
                                        placeholder="描述问题、风险与建议的验证方式"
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
                                          loading={commentBusy}
                                          disabled={!commentBody.trim()}
                                        >
                                          添加评论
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
            <div className="diff-empty">没有可显示的变更文件。</div>
          )}
        </section>
      </div>
    </div>
  )
}

function CommentThread({
  comment,
  currentUserId,
  onPatch,
  onReply,
}: {
  comment: ReviewComment
  currentUserId: number
  onPatch: (patch: { resolved?: boolean; needsVerification?: boolean }) => Promise<void>
  onReply: (body: string) => Promise<void>
}) {
  const notify = useNotify()
  const [replyOpen, setReplyOpen] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [busy, setBusy] = useState(false)

  const sendReply = async (event: FormEvent) => {
    event.preventDefault()
    if (!replyText.trim()) return
    setBusy(true)
    try {
      await onReply(replyText.trim())
      setReplyText('')
      setReplyOpen(false)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={cn(
        'review-thread',
        comment.resolved && 'resolved',
        !comment.resolved && comment.needsVerification && 'pending-verification',
      )}
    >
      <div className="thread-head">
        <Avatar name={comment.author.displayName} size={25} />
        <strong>{comment.author.displayName}</strong>
        {comment.author.id === currentUserId && <span className="you-chip">你</span>}
        <span className="category-chip">{comment.category}</span>
        <span className={`severity-chip severity-${comment.severity}`}>
          {comment.severity === 'high' ? '高风险' : comment.severity === 'medium' ? '中风险' : '建议'}
        </span>
        {comment.resolved && <Pill tone="green">已解决</Pill>}
        {!comment.resolved && comment.needsVerification && <Pill tone="steel">待验证</Pill>}
        <time>{formatDateTime(comment.createdAt)}</time>
      </div>
      <p>{comment.body}</p>
      {comment.replies.map((reply) => (
        <div className="thread-reply" key={reply.id}>
          <Avatar name={reply.author.displayName} size={21} />
          <div>
            <strong>{reply.author.displayName}</strong>
            <time>{formatDateTime(reply.createdAt)}</time>
            <p>{reply.body}</p>
          </div>
        </div>
      ))}
      <div className="thread-actions">
        <button type="button" onClick={() => setReplyOpen((value) => !value)}>
          <Reply size={12} /> 回复
        </button>
        {!comment.resolved && (
          <>
            <button
              type="button"
              onClick={() => void onPatch({ needsVerification: !comment.needsVerification })}
            >
              <Clock3 size={12} /> {comment.needsVerification ? '取消待验证' : '标记待验证'}
            </button>
            <button type="button" onClick={() => void onPatch({ resolved: true })}>
              <CheckCircle2 size={12} /> 标记已解决
            </button>
          </>
        )}
        {comment.resolved && (
          <button type="button" onClick={() => void onPatch({ resolved: false })}>
            <RefreshCw size={12} /> 重新打开
          </button>
        )}
      </div>
      {replyOpen && (
        <form className="reply-form" onSubmit={sendReply}>
          <textarea
            rows={2}
            value={replyText}
            onChange={(event) => setReplyText(event.target.value)}
            placeholder="回复讨论或补充验证证据"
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
              loading={busy}
              disabled={!replyText.trim()}
            >
              发送回复
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}

const HIGHLIGHT_RE =
  /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#\s*(?:include|define|if|endif|ifdef|ifndef)\b|\b(?:static|volatile|const|inline|void|return|if|else|for|while|switch|case|default|break|typedef|struct|enum|do|sizeof|class|namespace|public|private|protected|template|new|delete|nullptr|auto|constexpr)\b|\b(?:uint8_t|uint16_t|uint32_t|int8_t|int16_t|int32_t|size_t|bool)\b|\b(?:0x[0-9A-Fa-f]+|\d+[uUlL]*)\b|\b[A-Za-z_]\w*(?=\s*\()|\b[A-Z][A-Z0-9_]{2,}\b)/g

function highlightCode(line: string): ReactNode {
  const nodes: ReactNode[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  HIGHLIGHT_RE.lastIndex = 0
  while ((match = HIGHLIGHT_RE.exec(line))) {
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

function ChecklistTab({
  review,
  onUpdated,
  onError,
}: {
  review: Review
  onUpdated: (review: Review) => void
  onError: (message: string) => void
}) {
  const notify = useNotify()
  const [busy, setBusy] = useState('')
  const [filter, setFilter] = useState<'all' | 'open' | 'key'>('all')
  const categories = Array.from(new Set(review.checklist.map((item) => item.category)))
  const passed = review.checklist.filter((item) => item.status === 'pass').length
  const keyCount = review.checklist.filter((item) => item.keyItem).length
  const keyPassed = review.checklist.filter((item) => item.keyItem && item.status === 'pass').length
  const visible = review.checklist.filter((item) => {
    if (filter === 'open') return item.status !== 'pass'
    if (filter === 'key') return item.keyItem
    return true
  })

  const update = async (itemId: string, status: 'pass' | 'risk' | 'pending') => {
    setBusy(itemId)
    try {
      const data = await api<{ review: Review }>(
        `/api/reviews/${review.id}/checklist/${itemId}`,
        { method: 'PUT', json: { status } },
      )
      onUpdated(data.review)
      notify(`${itemId} 已更新为${status === 'pass' ? '通过' : status === 'risk' ? '风险' : '待验证'}`)
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="checklist-layout">
      <section className="surface checklist-summary">
        <div>
          <span className="eyebrow">EMBEDDED CHECKLIST</span>
          <h2>嵌入式评审检查清单</h2>
          <p>
            每个检查项都按本评审持久化，关键项未通过会进入合并阻塞列表。检查人应基于代码与测试证据确认。
          </p>
        </div>
        <div className="checklist-stats">
          <div>
            <strong>
              {passed}/{review.checklist.length}
            </strong>
            <span>总体通过</span>
          </div>
          <div>
            <strong className={keyPassed === keyCount ? 'text-success' : 'text-warning'}>
              {keyPassed}/{keyCount}
            </strong>
            <span>关键项通过</span>
          </div>
          <div>
            <strong className="text-danger">
              {review.checklist.filter((item) => item.status === 'risk').length}
            </strong>
            <span>风险项</span>
          </div>
        </div>
      </section>
      <div className="checklist-toolbar">
        <div className="segmented">
          {(
            [
              ['all', '全部', review.checklist.length],
              ['open', '未通过', review.checklist.length - passed],
              ['key', '关键项', keyCount],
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
        <span className="muted">
          关键项若不通过，即使所有质量门禁通过也不可进入合并。
        </span>
      </div>
      {review.keyChecklistIncomplete > 0 && (
        <div className="inline-warning">
          <AlertTriangle size={15} />
          仍有 {review.keyChecklistIncomplete} 项关键检查项未通过。
        </div>
      )}
      <div className="checklist-groups">
        {categories.map((category) => {
          const items = visible.filter((item) => item.category === category)
          if (items.length === 0) return null
          const all = review.checklist.filter((item) => item.category === category)
          return (
            <section className="surface checklist-group" key={category}>
              <header>
                <div>
                  <h3>{category}</h3>
                  <span>
                    {all.filter((item) => item.status === 'pass').length}/{all.length} 已通过
                  </span>
                </div>
              </header>
              {items.map((item) => (
                <div className={cn('check-row', `check-${item.status}`)} key={item.itemId}>
                  <div className="check-index">
                    {item.status === 'pass' ? (
                      <CheckCircle2 size={18} />
                    ) : item.status === 'risk' ? (
                      <AlertCircle size={18} />
                    ) : (
                      <Circle size={18} />
                    )}
                  </div>
                  <div className="check-copy">
                    <div>
                      <strong>{item.title}</strong>
                      {item.keyItem && <span className="key-tag">关键项</span>}
                      <code>{item.itemId}</code>
                    </div>
                    <p>{item.detail}</p>
                    {item.updatedAt && (
                      <small>
                        最近更新：{formatDateTime(item.updatedAt)} · 用户 #{item.updatedBy}
                      </small>
                    )}
                  </div>
                  <div className="check-actions">
                    <button
                      type="button"
                      className={cn(item.status === 'pass' && 'pass')}
                      onClick={() => void update(item.itemId, item.status === 'pass' ? 'pending' : 'pass')}
                      disabled={busy === item.itemId}
                      title="标记通过"
                    >
                      <Check size={14} /> 通过
                    </button>
                    <button
                      type="button"
                      className={cn(item.status === 'risk' && 'risk')}
                      onClick={() => void update(item.itemId, item.status === 'risk' ? 'pending' : 'risk')}
                      disabled={busy === item.itemId}
                      title="标记风险"
                    >
                      <AlertTriangle size={14} /> 风险
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )
        })}
      </div>
    </div>
  )
}

function GatesTab({
  review,
  currentUser,
  onUpdated,
  onNotify,
  navigate,
}: {
  review: Review
  currentUser: User
  onUpdated: (review: Review) => void
  onNotify: (message: string, tone?: 'success' | 'info' | 'warning' | 'danger') => void
  navigate: Navigate
}) {
  const [runningKind, setRunningKind] = useState('')
  const [exemptionFinding, setExemptionFinding] = useState<Finding | null>(null)
  const [exemptionReason, setExemptionReason] = useState('')
  const [exemptionDays, setExemptionDays] = useState(30)
  const [exemptionBusy, setExemptionBusy] = useState(false)
  const [expanded, setExpanded] = useState<string[]>(() => {
    const first = review.gates[0]?.kind
    return first ? [first] : []
  })

  const runGate = async (kind: string) => {
    setRunningKind(kind)
    try {
      const data = await api<{ review: Review }>(`/api/reviews/${review.id}/gates/${kind}/run`, {
        method: 'POST',
      })
      onUpdated(data.review)
      onNotify(`${review.gateKinds.find((item) => item.kind === kind)?.label || kind} 已开始执行`, 'info')
      setExpanded((current) => (current.includes(kind) ? current : [...current, kind]))
    } catch (error) {
      onNotify(errorMessage(error), 'danger')
    } finally {
      setRunningKind('')
    }
  }

  const submitExemption = async (event: FormEvent) => {
    event.preventDefault()
    if (!exemptionFinding || exemptionReason.trim().length < 8) return
    setExemptionBusy(true)
    try {
      const data = await api<{ review: Review; expiresAt: string }>(
        `/api/reviews/${review.id}/exemptions`,
        {
          method: 'POST',
          json: {
            findingId: exemptionFinding.id,
            reason: exemptionReason.trim(),
            days: exemptionDays,
          },
        },
      )
      onUpdated(data.review)
      setExemptionFinding(null)
      setExemptionReason('')
      onNotify(`豁免已批准并留痕，有效期至 ${data.expiresAt.slice(0, 10)}`)
    } catch (error) {
      onNotify(errorMessage(error), 'danger')
    } finally {
      setExemptionBusy(false)
    }
  }

  return (
    <div className="gates-layout">
      <section className="surface gates-overview">
        <div>
          <span className="eyebrow">REAL GATE EXECUTION</span>
          <h2>在独立临时检出中执行项目命令</h2>
          <p>
            命令、退出码、标准输出/错误、SARIF、覆盖率、资源 JSON 与产物哈希全部写入数据库。
            未配置或未运行的必需门禁会阻止合并。
          </p>
        </div>
        <div className="gate-overview-stats">
          <div>
            <strong>
              {review.requiredGateKinds.filter((kind) => review.gates.some((gate) => gate.kind === kind && gate.status === 'passed')).length}
              /{review.requiredGateKinds.length}
            </strong>
            <span>必需门禁通过</span>
          </div>
          <div>
            <strong className={review.findings.some((item) => item.severity === 'blocking' && !item.exempted) ? 'text-danger' : ''}>
              {review.findings.filter((item) => item.severity === 'blocking' && !item.exempted).length}
            </strong>
            <span>未处理强制发现</span>
          </div>
          <div>
            <strong>{review.artifacts.length}</strong>
            <span>已归档产物</span>
          </div>
        </div>
      </section>

      <div className="gate-cards">
        {review.gateKinds.map((kind) => {
          const gate = review.gates.find((item) => item.kind === kind.kind)
          const isOpen = expanded.includes(kind.kind)
          const details = (gate?.details || {}) as Record<string, any>
          const coverage = details.coverage as
            | { line: number | null; branch: number | null; mcdc: number | null }
            | undefined
          return (
            <article className="surface gate-card" key={kind.kind}>
              <header className="gate-card-head">
                <div
                  className={cn(
                    'gate-status-mark',
                    gate?.status === 'passed' && 'passed',
                    gate?.status === 'failed' && 'failed',
                  )}
                >
                  {gate?.status === 'passed' ? (
                    <CheckCircle2 size={19} />
                  ) : gate?.status === 'failed' ? (
                    <AlertCircle size={19} />
                  ) : gate?.status === 'running' ? (
                    <span className="spinner" />
                  ) : (
                    <Circle size={18} />
                  )}
                </div>
                <div className="gate-card-title">
                  <div>
                    <strong>{kind.label}</strong>
                    {kind.required && <span className="required-tag">必需</span>}
                    {gate && <GateStatusPill status={gate.status} />}
                  </div>
                  <span>
                    {gate
                      ? gate.summary
                      : kind.kind === 'static'
                        ? '内置规则尚未运行'
                        : kind.configured
                          ? '命令已配置，尚未运行'
                          : '尚未配置项目命令'}
                  </span>
                </div>
                <div className="gate-card-actions">
                  {kind.kind !== 'static' && !kind.configured ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={ExternalLink}
                      onClick={() => navigate('projects')}
                    >
                      去项目设置
                    </Button>
                  ) : (
                    <Button
                      variant={gate?.status === 'passed' ? 'secondary' : 'primary'}
                      size="sm"
                      icon={gate?.status === 'running' ? RefreshCw : Play}
                      loading={runningKind === kind.kind || gate?.status === 'running'}
                      disabled={gate?.status === 'running' || Boolean(runningKind)}
                      onClick={() => void runGate(kind.kind)}
                    >
                      {gate ? '重新运行' : '运行门禁'}
                    </Button>
                  )}
                  {gate && (
                    <IconButton
                      label={isOpen ? '收起门禁详情' : '展开门禁详情'}
                      onClick={() =>
                        setExpanded((current) =>
                          current.includes(kind.kind)
                            ? current.filter((item) => item !== kind.kind)
                            : [...current, kind.kind],
                        )
                      }
                    >
                      <ChevronDown size={17} className={isOpen ? 'rotated' : ''} />
                    </IconButton>
                  )}
                </div>
              </header>
              {gate && isOpen && (
                <div className="gate-card-body">
                  <div className="gate-meta-row">
                    <span>
                      开始：{formatDateTime(gate.startedAt)}
                    </span>
                    <span>耗时：{formatDuration(gate.durationMs ?? undefined)}</span>
                    {gate.finishedAt && <span>完成：{formatDateTime(gate.finishedAt)}</span>}
                  </div>
                  {coverage && (
                    <div className="coverage-row">
                      <div>
                        <span>行覆盖</span>
                        <strong>{coverage.line === null ? '—' : `${coverage.line.toFixed(1)}%`}</strong>
                      </div>
                      <div>
                        <span>分支覆盖</span>
                        <strong>{coverage.branch === null ? '—' : `${coverage.branch.toFixed(1)}%`}</strong>
                      </div>
                      <div>
                        <span>MC/DC</span>
                        <strong>{coverage.mcdc === null ? '—' : `${coverage.mcdc.toFixed(1)}%`}</strong>
                      </div>
                      <small>
                        阈值：行 {review.policy.lineCoverage}% · 分支 {review.policy.branchCoverage}% ·
                        MC/DC {review.policy.mcdcCoverage}%
                      </small>
                    </div>
                  )}
                  {details.metrics && (
                    <div className="resource-metrics">
                      {['flashBytes', 'ramBytes', 'stackBytes', 'heapBytes'].map((key) =>
                        details.metrics[key] !== null && details.metrics[key] !== undefined ? (
                          <div key={key}>
                            <span>
                              {key === 'flashBytes'
                                ? 'Flash'
                                : key === 'ramBytes'
                                  ? 'RAM'
                                  : key === 'stackBytes'
                                    ? '最大栈'
                                    : '堆'}
                            </span>
                            <strong>{formatBytes(details.metrics[key])}</strong>
                          </div>
                        ) : null,
                      )}
                    </div>
                  )}
                  {gate.artifacts.length > 0 && (
                    <div className="artifact-list">
                      <strong>归档产物</strong>
                      {gate.artifacts.map((artifact) => (
                        <div className="artifact-row" key={artifact.id}>
                          <FileCode2 size={15} />
                          <div>
                            <span>{artifact.originalPath}</span>
                            <small>
                              {formatBytes(artifact.size)} · sha256 {artifact.sha256.slice(0, 16)}…
                            </small>
                          </div>
                          <IconButton
                            label={`下载 ${artifact.fileName}`}
                            onClick={() =>
                              downloadFile(artifact.downloadUrl, artifact.fileName).catch((error) =>
                                onNotify(errorMessage(error), 'danger'),
                              )
                            }
                          >
                            <Download size={15} />
                          </IconButton>
                        </div>
                      ))}
                    </div>
                  )}
                  {gate.output && (
                    <details className="gate-output">
                      <summary>命令输出</summary>
                      <pre>{gate.output}</pre>
                    </details>
                  )}
                </div>
              )}
            </article>
          )
        })}
      </div>

      <section className="surface panel findings-panel">
        <header className="panel-head">
          <div>
            <span className="eyebrow">FINDINGS</span>
            <h2>扫描发现与豁免台账</h2>
            <p>
              内置规则和外部 SARIF 结果统一按指纹关联豁免。豁免需要当前用户具备 FSE 角色与对应等级有效资质。
            </p>
          </div>
          <span className="number-chip">{review.findings.length}</span>
        </header>
        {review.findings.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title="当前没有扫描发现"
            description="运行内部静态规则或配置外部扫描命令并生成 SARIF 报告后，结果会显示在这里。"
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table findings-table">
              <thead>
                <tr>
                  <th>级别</th>
                  <th>工具 / 规则</th>
                  <th>位置</th>
                  <th>说明</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {review.findings.map((finding) => (
                  <tr key={finding.id}>
                    <td>
                      <Pill tone={finding.severity === 'blocking' ? 'red' : 'amber'}>
                        {finding.severity === 'blocking' ? '强制' : '建议'}
                      </Pill>
                    </td>
                    <td>
                      <strong className="mono">{finding.ruleId}</strong>
                      <small className="block muted">{finding.tool}</small>
                    </td>
                    <td>
                      <code>
                        {finding.filePath}:{finding.line}
                      </code>
                    </td>
                    <td className="finding-message">{finding.message}</td>
                    <td>
                      {finding.exempted ? (
                        <div className="stacked-cell">
                          <Pill tone="amber">已豁免</Pill>
                          <small>有效至 {formatDateTime(finding.exemption?.expiresAt)}</small>
                        </div>
                      ) : (
                        <Pill tone={finding.severity === 'blocking' ? 'red' : 'neutral'}>待处理</Pill>
                      )}
                    </td>
                    <td>
                      {finding.severity === 'blocking' &&
                        !finding.exempted &&
                        currentUser.roles.includes('fse') &&
                        currentUser.id !== review.author.id && (
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={ShieldCheck}
                            onClick={() => {
                              setExemptionFinding(finding)
                              setExemptionReason('')
                              setExemptionDays(30)
                            }}
                          >
                            批准豁免
                          </Button>
                        )}
                      {finding.severity === 'blocking' &&
                        !finding.exempted &&
                        (currentUser.id === review.author.id ||
                          !currentUser.roles.includes('fse')) && (
                          <small>
                            {currentUser.id === review.author.id
                              ? '作者需另一名 FSE 审批'
                              : '待 FSE 审批'}
                          </small>
                        )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Modal
        open={exemptionFinding !== null}
        onClose={() => setExemptionFinding(null)}
        title="批准规则豁免"
        subtitle={
          exemptionFinding
            ? `${exemptionFinding.ruleId} · ${exemptionFinding.filePath}:${exemptionFinding.line}`
            : ''
        }
        size="md"
        footer={
          <>
            <span className="modal-note">
              <ShieldCheck size={14} />
              审批人、理由、有效期与发现指纹将永久留痕
            </span>
            <div className="modal-actions">
              <Button variant="ghost" onClick={() => setExemptionFinding(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                icon={ShieldCheck}
                type="submit"
                form="exemption-form"
                loading={exemptionBusy}
                disabled={exemptionReason.trim().length < 8}
              >
                批准并留痕
              </Button>
            </div>
          </>
        }
      >
        <form id="exemption-form" className="form-stack" onSubmit={submitExemption}>
          <div className="info-banner warning">
            <AlertTriangle size={16} />
            <span>{exemptionFinding?.message}</span>
          </div>
          <label className="field">
            <span>豁免理由与补偿控制（至少 8 个字符）</span>
            <textarea
              rows={4}
              value={exemptionReason}
              onChange={(event) => setExemptionReason(event.target.value)}
              placeholder="说明为何当前风险可接受、采取了哪些补偿控制，以及何时复审"
              required
            />
          </label>
          <label className="field">
            <span>有效期</span>
            <select
              value={exemptionDays}
              onChange={(event) => setExemptionDays(Number(event.target.value))}
            >
              <option value={7}>7 天</option>
              <option value={30}>30 天</option>
              <option value={90}>90 天</option>
              <option value={180}>180 天</option>
              <option value={365}>365 天</option>
            </select>
          </label>
        </form>
      </Modal>
    </div>
  )
}

function TraceTab({
  review,
  onUpdated,
  onError,
}: {
  review: Review
  onUpdated: (review: Review) => void
  onError: (message: string) => void
}) {
  const notify = useNotify()
  const [requirementId, setRequirementId] = useState('')
  const [testIds, setTestIds] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!requirementId.trim() || !testIds.trim()) return
    setBusy(true)
    try {
      const data = await api<{ review: Review }>(`/api/reviews/${review.id}/trace`, {
        method: 'POST',
        json: { requirementId: requirementId.trim(), testIds },
      })
      onUpdated(data.review)
      setRequirementId('')
      setTestIds('')
      notify('需求与测试用例映射已保存')
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (requirementIdValue: string) => {
    try {
      const data = await api<{ review: Review }>(
        `/api/reviews/${review.id}/trace/${encodeURIComponent(requirementIdValue)}`,
        { method: 'DELETE' },
      )
      onUpdated(data.review)
      notify(`已移除需求 ${requirementIdValue} 的追溯关系`)
    } catch (error) {
      onError(errorMessage(error))
    }
  }

  const grouped = review.trace.requirements.map((req) => ({
    req,
    tests: review.trace.links.filter((link) => link.requirementId === req).map((link) => link.testCaseId),
  }))

  return (
    <div className="trace-layout">
      <section className="surface trace-summary">
        <div>
          <span className="eyebrow">REQUIREMENT ↔ TEST TRACE</span>
          <h2>需求与测试证据</h2>
          <p>
            {review.trace.required
              ? `${review.safetyLevel} 策略要求每一条需求至少关联一个测试用例，才能进入可合并状态。`
              : '当前安全等级不强制追溯；添加映射后仍会用于审计报告。'}
          </p>
        </div>
        <div className="trace-actions">
          <Pill tone={review.trace.complete ? 'green' : review.trace.required ? 'red' : 'neutral'}>
            {review.trace.complete ? '映射完整' : review.trace.required ? '映射未完整' : '可选'}
          </Pill>
          <Button
            variant="secondary"
            icon={Download}
            onClick={() =>
              downloadFile(`/api/reviews/${review.id}/trace.csv`, `review-${review.id}-trace.csv`)
                .then(() => notify('追溯矩阵 CSV 已下载'))
                .catch((error) => notify(errorMessage(error), 'danger'))
            }
          >
            导出 CSV
          </Button>
        </div>
      </section>

      <form className="surface trace-form" onSubmit={submit}>
        <div className="field">
          <span>需求 ID</span>
          <input
            value={requirementId}
            onChange={(event) => setRequirementId(event.target.value)}
            placeholder="REQ-SAF-001"
            required
          />
        </div>
        <div className="field">
          <span>测试用例 ID（逗号分隔）</span>
          <input
            value={testIds}
            onChange={(event) => setTestIds(event.target.value)}
            placeholder="TC-UNIT-001, TC-HIL-002"
            required
          />
        </div>
        <Button variant="primary" icon={Plus} type="submit" loading={busy}>
          保存映射
        </Button>
      </form>

      <div className="surface table-panel">
        {grouped.length === 0 ? (
          <EmptyState
            icon={GitBranch}
            title="尚未建立追溯映射"
            description="用上方表单为需求绑定实际测试用例 ID。映射会进入追溯 CSV 与合规报告。"
          />
        ) : (
          <table className="data-table trace-table">
            <thead>
              <tr>
                <th>需求 ID</th>
                <th>关联测试用例</th>
                <th>完整度</th>
                <th aria-label="操作" />
              </tr>
            </thead>
            <tbody>
              {grouped.map((item) => (
                <tr key={item.req}>
                  <td>
                    <code className="cell-strong">{item.req}</code>
                  </td>
                  <td>
                    <div className="test-chip-list">
                      {item.tests.map((test) => (
                        <span key={test}>{test}</span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <Pill tone={item.tests.length ? 'green' : 'red'}>
                      {item.tests.length ? `${item.tests.length} 条测试` : '未绑定'}
                    </Pill>
                  </td>
                  <td>
                    <IconButton
                      label={`移除需求 ${item.req} 的追溯关系`}
                      onClick={() => void remove(item.req)}
                    >
                      <Trash2 size={15} />
                    </IconButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

function AuditTab({ reviewId, events }: { reviewId: number; events: AuditEvent[] }) {
  return (
    <section className="surface table-panel">
      <header className="panel-head padded">
        <div>
          <span className="eyebrow">REVIEW AUDIT TRAIL</span>
          <h2>评审审计记录</h2>
          <p>
            当前评审 !{reviewId} 的所有变更、评论、门禁、批准与豁免均带哈希链摘要。
          </p>
        </div>
        <span className="number-chip">{events.length}</span>
      </header>
      {events.length === 0 ? (
        <EmptyState icon={Clock3} title="暂无审计事件" description="刷新或执行操作后会产生记录。" />
      ) : (
        <div className="table-scroll">
          <table className="data-table audit-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作人</th>
                <th>动作</th>
                <th>详情</th>
                <th>记录摘要</th>
                <th>前序摘要</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td className="nowrap">{formatDateTime(event.ts)}</td>
                  <td>{event.actor}</td>
                  <td>
                    <code>{event.action}</code>
                  </td>
                  <td className="audit-detail">
                    {event.detail ? JSON.stringify(event.detail) : '—'}
                  </td>
                  <td className="mono hash-cell">{event.hash.slice(0, 16)}…</td>
                  <td className="mono hash-cell">{event.prevHash.slice(0, 16)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
