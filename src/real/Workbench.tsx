import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CircleDot,
  Clock3,
  FolderPlus,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  ListChecks,
  Server,
  ShieldAlert,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, errorMessage } from '../api'
import type {
  AuditEvent,
  GitLabConnection,
  GitLabMrSummary,
  MetricsResponse,
  Review,
  User,
} from '../types'
import { ROLE_LABELS } from '../types'
import type { Navigate } from './RealApp'
import {
  Avatar,
  Button,
  EmptyState,
  LoadingBlock,
  PageHeading,
  ReviewStatusPill,
  SafetyBadge,
  formatDateTime,
  formatRemaining,
  useNotify,
} from './ui'

export default function Workbench({
  currentUser,
  navigate,
}: {
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null)
  const [reviews, setReviews] = useState<Review[]>([])
  const [gitlabMrs, setGitlabMrs] = useState<GitLabMrSummary[]>([])
  const [gitlabConnections, setGitlabConnections] = useState<GitLabConnection[]>([])
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    Promise.all([
      api<MetricsResponse>('/api/metrics'),
      api<{ reviews: Review[] }>('/api/reviews'),
      api<{ events: AuditEvent[] }>('/api/audit?limit=7'),
      api<{ mrs: GitLabMrSummary[] }>('/api/gitlab/mrs').catch(() => ({ mrs: [] })),
      api<{ connections: GitLabConnection[] }>('/api/gitlab/connections').catch(() => ({
        connections: [],
      })),
    ])
      .then(([metricData, reviewData, auditData, gitlabData, connectionData]) => {
        if (cancelled) return
        setMetrics(metricData)
        setReviews(reviewData.reviews)
        setEvents(auditData.events)
        setGitlabMrs(gitlabData.mrs)
        setGitlabConnections(connectionData.connections)
      })
      .catch((error) => notify(errorMessage(error), 'danger'))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [notify])

  if (loading || !metrics) return <LoadingBlock label="正在读取真实评审数据…" />

  const summary = metrics.summary
  const sorted = [...reviews].sort((a, b) => {
    if (a.mergeable !== b.mergeable) return a.mergeable ? 1 : -1
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  })
  const myPending = reviews.filter((review) =>
    review.reviewers.some(
      (reviewer) => reviewer.userId === currentUser.id && reviewer.status === 'pending',
    ),
  )
  const gitlabPending = gitlabMrs.filter(
    (mr) => mr.state === 'opened' && !mr.userApproved,
  )
  const gitlabUnresolved = gitlabMrs.reduce(
    (sum, mr) => sum + (mr.unresolvedDiscussions || 0),
    0,
  )

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="WORKBENCH · REAL DATA"
        title="评审工作台"
        description={`${currentUser.displayName}，优先处理 GitLab 分配给你的 Merge Request，再跟踪本地门禁与审计。`}
        actions={
          <>
            <Button variant="secondary" icon={FolderPlus} onClick={() => navigate('projects')}>
              本地项目与门禁
            </Button>
            <Button variant="primary" icon={GitMerge} onClick={() => navigate('gitlab')}>
              GitLab 评审队列
            </Button>
          </>
        }
      />

      <section className="metric-grid">
        <article className="metric-card surface">
          <span className="metric-icon tone-teal">
            <GitMerge size={18} />
          </span>
          <div>
            <span>GitLab 待我评审</span>
            <strong>{gitlabPending.length}</strong>
            <small>
              {gitlabConnections.length} 个连接 · 共 {gitlabMrs.length} 个开放 MR
            </small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-amber">
            <MessageSquare size={18} />
          </span>
          <div>
            <span>GitLab 未解决讨论</span>
            <strong>{gitlabUnresolved}</strong>
            <small>来自真实 MR discussions</small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-red">
            <ShieldAlert size={18} />
          </span>
          <div>
            <span>本地阻塞 / 待处理</span>
            <strong>
              {summary.blocked}
              <em>/ {summary.pending + myPending.length}</em>
            </strong>
            <small>本地 Git 门禁评审</small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-green">
            <CheckCircle2 size={18} />
          </span>
          <div>
            <span>本地可合并</span>
            <strong>{summary.mergeable}</strong>
            <small>共 {summary.totalReviews} 个本地评审</small>
          </div>
        </article>
      </section>

      <section className="surface panel gitlab-workbench-panel">
        <header className="panel-head">
          <div>
            <span className="eyebrow">GITLAB WORK QUEUE</span>
            <h2>与我相关的 Merge Requests</h2>
            <p>
              {gitlabConnections.length === 0
                ? '连接 GitLab 后，这里列出你创建、请求你评审或分配给你的开放 MR。'
                : `已连接 ${gitlabConnections.map((item) => item.name).join('、')}；点击 MR 直接进入真实 diff 与 GitLab 讨论。`}
            </p>
          </div>
          <button type="button" className="link-btn" onClick={() => navigate('gitlab')}>
            {gitlabConnections.length === 0 ? '连接 GitLab' : '打开 GitLab 队列'}
            <ArrowRight size={13} />
          </button>
        </header>
        {gitlabConnections.length === 0 ? (
          <div className="gitlab-workbench-empty">
            <span className="gitlab-mark">
              <GitMerge size={23} />
            </span>
            <div>
              <strong>从 GitLab 同步你的评审请求</strong>
              <p>
                不需要在本地克隆项目：配置实例地址与访问令牌后，系统会同步 MR 元数据、真实 diff、
                已有 discussions、approvals 和流水线摘要。
              </p>
            </div>
            <Button variant="primary" icon={GitMerge} onClick={() => navigate('gitlab')}>
              配置 GitLab 连接
            </Button>
          </div>
        ) : gitlabPending.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title="当前没有待你批准的 GitLab MR"
            description={
              gitlabMrs.length > 0
                ? `已同步 ${gitlabMrs.length} 个开放 MR，其中你已批准或暂不可批准。`
                : '连接已建立，点击“打开 GitLab 队列”同步开放 MR。'
            }
            action={
              <Button variant="secondary" icon={GitMerge} onClick={() => navigate('gitlab')}>
                打开 GitLab 队列
              </Button>
            }
          />
        ) : (
          <div className="gitlab-workbench-list">
            {gitlabPending.slice(0, 5).map((mr) => (
              <button
                type="button"
                key={mr.id}
                className="gitlab-workbench-row"
                onClick={() => navigate('gitlab', mr.id)}
              >
                <span className="gitlab-mark small">
                  <GitMerge size={16} />
                </span>
                <span className="gitlab-workbench-main">
                  <span className="queue-title">
                    {mr.safetyLevel && <SafetyBadge level={mr.safetyLevel} compact />}
                    <code>!{mr.iid}</code>
                    <strong>{mr.title}</strong>
                  </span>
                  <span className="queue-meta">
                    {mr.projectPath} · {mr.author.name || mr.author.username} · {mr.sourceBranch} →{' '}
                    {mr.targetBranch}
                  </span>
                </span>
                <span className="gitlab-workbench-metric">
                  <strong>
                    {mr.approvedBy.length}/{mr.approvalsRequired ?? '—'}
                  </strong>
                  <small>{mr.userCanApprove ? '待你批准' : '批准进度'}</small>
                </span>
                <span className={mr.unresolvedDiscussions ? 'gitlab-workbench-metric warning' : 'gitlab-workbench-metric'}>
                  <strong>{mr.unresolvedDiscussions}</strong>
                  <small>未解决讨论</small>
                </span>
                <ArrowRight size={15} className="row-arrow" />
              </button>
            ))}
          </div>
        )}
      </section>

      {summary.totalReviews === 0 && gitlabConnections.length > 0 && (
        <section className="surface onboarding-panel">
          <div>
            <span className="eyebrow">OPTIONAL · LOCAL GATE REVIEWS</span>
            <h2>还可选：本地 Git 门禁评审</h2>
            <p>如果需要在本地仓库额外执行构建、扫描、覆盖率与 FSE 审核，再完成下面三步。</p>
          </div>
          <div className="onboarding-steps">
            <button type="button" onClick={() => navigate('team')}>
              <span>01</span>
              <strong>添加评审人</strong>
              <small>配置角色、可批准等级与资质有效期</small>
              <ArrowRight size={15} />
            </button>
            <button type="button" onClick={() => navigate('projects')}>
              <span>02</span>
              <strong>接入 Git 项目</strong>
              <small>填写本地仓库路径，并配置构建/测试/扫描命令</small>
              <ArrowRight size={15} />
            </button>
            <button type="button" onClick={() => navigate('reviews')}>
              <span>03</span>
              <strong>创建并运行评审</strong>
              <small>绑定源分支、目标分支、安全等级与追溯关系</small>
              <ArrowRight size={15} />
            </button>
          </div>
        </section>
      )}

      <div className="workbench-grid">
        <div className="page-stack">
          <section className="surface panel">
            <header className="panel-head">
              <div>
                <span className="eyebrow">REVIEW QUEUE</span>
                <h2>优先处理队列</h2>
              </div>
              <button type="button" className="link-btn" onClick={() => navigate('reviews')}>
                查看全部 <ArrowRight size={13} />
              </button>
            </header>
            {sorted.length === 0 ? (
              <EmptyState
                icon={GitPullRequest}
                title="还没有评审请求"
                description="接入项目并添加评审人后，创建第一条真实分支评审。"
                action={
                  <Button variant="primary" size="sm" onClick={() => navigate('projects')}>
                    先接入项目
                  </Button>
                }
              />
            ) : (
              <div className="queue-list">
                {sorted.slice(0, 6).map((review) => {
                  const mine = review.reviewers.find(
                    (reviewer) => reviewer.userId === currentUser.id && reviewer.status === 'pending',
                  )
                  return (
                    <button
                      type="button"
                      className="queue-row"
                      key={review.id}
                      onClick={() => navigate('reviews', review.id)}
                    >
                      <span className={`priority-bar priority-${review.priority.toLowerCase()}`} />
                      <span className="queue-main">
                        <span className="queue-title">
                          <SafetyBadge level={review.safetyLevel} compact />
                          <code>!{review.id}</code>
                          <strong>{review.title}</strong>
                          {mine && <span className="my-review-tag">待我评审</span>}
                        </span>
                        <span className="queue-meta">
                          {review.projectName} · {review.author.displayName} · {review.domain}
                        </span>
                        <span className="queue-branch">
                          {review.sourceRef} → {review.targetRef}
                        </span>
                      </span>
                      <span className="queue-progress">
                        <strong>
                          {review.approvals}/{review.requiredApprovals || '—'}
                        </strong>
                        <small>批准</small>
                      </span>
                      <span className="queue-progress">
                        <strong>
                          {review.gates.filter((gate) => gate.status === 'passed').length}/
                          {review.requiredGateKinds.length}
                        </strong>
                        <small>必需门禁</small>
                      </span>
                      <span className={review.sla.overdue ? 'queue-sla overdue' : 'queue-sla'}>
                        {review.sla.overdue ? <AlertTriangle size={13} /> : <Clock3 size={13} />}
                        <span>
                          <strong>{formatRemaining(review.sla.remainingMs)}</strong>
                          <small>总 SLA {review.sla.totalHours}h</small>
                        </span>
                      </span>
                      <ReviewStatusPill status={review.status} />
                    </button>
                  )
                })}
              </div>
            )}
          </section>

          <section className="surface panel">
            <header className="panel-head">
              <div>
                <span className="eyebrow">GATE EXECUTION</span>
                <h2>质量门禁执行情况</h2>
                <p>只统计已实际运行结束的门禁，不把未配置项算作通过。</p>
              </div>
              <span className="number-chip">
                {summary.gatePassRate === null ? '—' : `${summary.gatePassRate}%`}
              </span>
            </header>
            <div className="gate-overview-list">
              {metrics.byGateKind.map((gate) => {
                const rate = gate.total ? Math.round((gate.passed / gate.total) * 100) : 0
                return (
                  <div className="gate-overview-row" key={gate.kind}>
                    <div>
                      <strong>{gate.label}</strong>
                      <small>
                        {gate.total
                          ? `${gate.passed} / ${gate.total} 次运行通过`
                          : '尚无执行记录'}
                      </small>
                    </div>
                    <div className="bar-track">
                      <span style={{ width: `${rate}%` }} />
                    </div>
                    <span>{gate.total ? `${rate}%` : '—'}</span>
                  </div>
                )
              })}
            </div>
          </section>
        </div>

        <aside className="page-stack">
          <section className="surface panel">
            <header className="panel-head">
              <div>
                <span className="eyebrow">TEAM LOAD</span>
                <h2>团队评审负载</h2>
              </div>
              <Users size={17} className="subtle-icon" />
            </header>
            <div className="team-load-list">
              {metrics.team.slice(0, 6).map((member) => (
                <div className="team-load-row" key={member.id}>
                  <Avatar name={member.displayName} size={29} />
                  <div>
                    <strong>{member.displayName}</strong>
                    <small>
                      {member.roles.map((role) => ROLE_LABELS[role] || role).join(' · ') ||
                        '未配置角色'}
                    </small>
                  </div>
                  <span className={member.load ? 'load-count active' : 'load-count'}>
                    {member.load || 0} 待评
                  </span>
                </div>
              ))}
            </div>
          </section>

          <section className="surface panel">
            <header className="panel-head">
              <div>
                <span className="eyebrow">AUDIT TRAIL</span>
                <h2>最近审计事件</h2>
              </div>
              <button type="button" className="link-btn" onClick={() => navigate('audit')}>
                审计与豁免
              </button>
            </header>
            {events.length === 0 ? (
              <EmptyState icon={CircleDot} title="暂无事件" description="完成初始化后会产生审计事件。" />
            ) : (
              <div className="activity-list">
                {events.map((event) => (
                  <div className="activity-row" key={event.id}>
                    <span className="activity-icon">
                      {event.action.includes('gate') ? (
                        <Server size={14} />
                      ) : event.action.includes('decision') ? (
                        <ListChecks size={14} />
                      ) : (
                        <Activity size={14} />
                      )}
                    </span>
                    <div>
                      <strong>{event.action}</strong>
                      <small>
                        {event.actor} · {formatDateTime(event.ts)}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="surface panel small-panel">
            <div className="mini-stat-grid">
              <div>
                <span>强制发现</span>
                <strong className={summary.blockingFindings ? 'text-danger' : ''}>
                  {summary.blockingFindings}
                </strong>
              </div>
              <div>
                <span>有效豁免</span>
                <strong>{summary.activeExemptions}</strong>
              </div>
              <div>
                <span>建议项</span>
                <strong>{summary.advisoryFindings}</strong>
              </div>
              <div>
                <span>首次响应</span>
                <strong>
                  {summary.avgFirstDecisionHours === null
                    ? '—'
                    : `${summary.avgFirstDecisionHours}h`}
                </strong>
              </div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  )
}
