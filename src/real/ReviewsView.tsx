import {
  ArrowRight,
  Clock3,
  GitCompare,
  FolderGit2,
  GitPullRequest,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import { LEVELS, type Project, type Review, type SafetyLevel, type User } from '../types'
import type { Navigate } from './RealApp'
import {
  Button,
  EmptyState,
  LoadingBlock,
  Modal,
  PageHeading,
  Pill,
  ReviewStatusPill,
  SafetyBadge,
  formatRemaining,
  formatDateTime,
  useNotify,
} from './ui'

export default function ReviewsView({
  currentUser,
  navigate,
}: {
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [reviews, setReviews] = useState<Review[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<'all' | 'mine' | 'pending' | 'blocked' | 'ready'>('all')
  const [safety, setSafety] = useState<'all' | SafetyLevel>('all')
  const [query, setQuery] = useState('')
  const [createOpen, setCreateOpen] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const [reviewData, projectData] = await Promise.all([
        api<{ reviews: Review[] }>('/api/reviews'),
        api<{ projects: Project[] }>('/api/projects'),
      ])
      setReviews(reviewData.reviews)
      setProjects(projectData.projects)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return reviews.filter((review) => {
      if (
        filter === 'mine' &&
        !review.reviewers.some(
          (reviewer) => reviewer.userId === currentUser.id && reviewer.status === 'pending',
        )
      ) {
        return false
      }
      if (filter === 'pending' && review.status !== '待评审') return false
      if (filter === 'blocked' && review.status !== '阻塞') return false
      if (filter === 'ready' && review.status !== '可合并') return false
      if (safety !== 'all' && review.safetyLevel !== safety) return false
      if (
        needle &&
        ![
          review.id,
          `!${review.id}`,
          review.title,
          review.projectName,
          review.author.displayName,
          review.domain,
          review.sourceRef,
          review.targetRef,
          ...review.trace.requirements,
          ...review.trace.testCases,
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      ) {
        return false
      }
      return true
    })
  }, [currentUser.id, filter, query, reviews, safety])

  const counts = {
    all: reviews.length,
    mine: reviews.filter((review) =>
      review.reviewers.some(
        (reviewer) => reviewer.userId === currentUser.id && reviewer.status === 'pending',
      ),
    ).length,
    pending: reviews.filter((review) => review.status === '待评审').length,
    blocked: reviews.filter((review) => review.status === '阻塞').length,
    ready: reviews.filter((review) => review.status === '可合并').length,
  }

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="MERGE REQUESTS · LOCAL GIT"
        title="评审请求"
        description="每个评审都绑定真实的源/目标提交、独立检查清单和实际执行的质量门禁。"
        actions={
          <>
            <Button variant="secondary" icon={RefreshCw} onClick={() => void load()}>
              刷新
            </Button>
            <Button
              variant="primary"
              icon={Plus}
              disabled={projects.length === 0}
              onClick={() => setCreateOpen(true)}
            >
              新建评审
            </Button>
          </>
        }
      />

      {projects.length === 0 && !loading && (
        <section className="surface callout-panel">
          <span className="callout-icon">
            <FolderGit2 size={22} />
          </span>
          <div>
            <strong>先接入一个真实 Git 项目</strong>
            <p>创建评审前需要先配置本地仓库路径或远程 Git 地址，并设置构建、测试等实际命令。</p>
          </div>
          <Button variant="primary" icon={ArrowRight} onClick={() => navigate('projects')}>
            前往项目与门禁
          </Button>
        </section>
      )}

      <section className="surface table-panel">
        <div className="table-toolbar">
          <div className="segmented" role="tablist" aria-label="评审状态筛选">
            {(
              [
                ['all', '全部'],
                ['mine', '待我评审'],
                ['pending', '待评审'],
                ['blocked', '阻塞'],
                ['ready', '可合并'],
              ] as const
            ).map(([value, label]) => (
              <button
                type="button"
                key={value}
                role="tab"
                aria-selected={filter === value}
                className={filter === value ? 'active' : ''}
                onClick={() => setFilter(value)}
              >
                {label}
                <span>{counts[value]}</span>
              </button>
            ))}
          </div>
          <div className="toolbar-controls">
            <label className="search-box">
              <Search size={14} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索标题、分支、需求或测试 ID"
                aria-label="搜索评审"
              />
            </label>
            <select
              value={safety}
              onChange={(event) => setSafety(event.target.value as 'all' | SafetyLevel)}
              aria-label="按安全等级筛选"
            >
              <option value="all">全部安全等级</option>
              {LEVELS.map((level) => (
                <option value={level} key={level}>
                  {level}
                </option>
              ))}
            </select>
          </div>
        </div>
        {loading ? (
          <LoadingBlock />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={GitPullRequest}
            title={reviews.length === 0 ? '尚无评审请求' : '没有符合条件的评审'}
            description={
              reviews.length === 0
                ? '从真实 Git 分支创建第一条评审请求，系统将读取 diff 并生成检查清单。'
                : '调整筛选条件或搜索词后重试。'
            }
            action={
              reviews.length === 0 && projects.length > 0 ? (
                <Button variant="primary" icon={Plus} onClick={() => setCreateOpen(true)}>
                  新建评审
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table review-table">
              <thead>
                <tr>
                  <th>评审请求</th>
                  <th>安全等级 / 项目</th>
                  <th>批准进度</th>
                  <th>门禁</th>
                  <th>追溯</th>
                  <th>SLA</th>
                  <th>状态</th>
                  <th aria-label="打开" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((review) => {
                  const requiredGates = review.gates.filter((gate) => gate.required)
                  const passedGates = requiredGates.filter((gate) => gate.status === 'passed').length
                  const pendingMine = review.reviewers.find(
                    (reviewer) =>
                      reviewer.userId === currentUser.id && reviewer.status === 'pending',
                  )
                  const changedComments = review.stats.openComments
                  return (
                    <tr
                      key={review.id}
                      className="clickable-row"
                      onClick={() => navigate('reviews', review.id)}
                    >
                      <td>
                        <div className="review-title-cell">
                          <code>!{review.id}</code>
                          <div>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation()
                                navigate('reviews', review.id)
                              }}
                            >
                              {review.title}
                            </button>
                            <span>
                              {review.author.displayName} · {review.sourceRef} → {review.targetRef}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="stacked-cell">
                          <SafetyBadge level={review.safetyLevel} compact />
                          <span>{review.projectName}</span>
                          <small>{review.domain}</small>
                        </div>
                      </td>
                      <td>
                        <div className="progress-cell">
                          <strong>
                            {review.approvals}/{review.requiredApprovals}
                          </strong>
                          <ProgressMini
                            value={
                              review.requiredApprovals
                                ? (review.approvals / review.requiredApprovals) * 100
                                : 100
                            }
                          />
                          <small>
                            {pendingMine ? `待你以${pendingMine.reviewRole}评审` : '批准记录'}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="stacked-cell">
                          <strong className={passedGates < review.requiredGateKinds.length ? 'text-warning' : ''}>
                            {passedGates}/{review.requiredGateKinds.length} 必需通过
                          </strong>
                          <small>
                            {review.findings.filter((finding) => finding.severity === 'blocking' && !finding.exempted).length}{' '}
                            强制发现 · {changedComments} 未解决评论
                          </small>
                        </div>
                      </td>
                      <td>
                        <Pill tone={review.trace.complete ? 'green' : review.trace.required ? 'red' : 'neutral'}>
                          {review.trace.complete ? '已完整' : review.trace.required ? '待补齐' : '不要求'}
                        </Pill>
                      </td>
                      <td>
                        <div className={review.sla.overdue ? 'sla-cell overdue' : 'sla-cell'}>
                          <Clock3 size={13} />
                          <span>
                            <strong>{formatRemaining(review.sla.remainingMs)}</strong>
                            <small>{formatDateTime(review.sla.dueAt)} 截止</small>
                          </span>
                        </div>
                      </td>
                      <td>
                        <ReviewStatusPill status={review.status} />
                      </td>
                      <td>
                        <ArrowRight size={15} className="row-arrow" />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <CreateReviewModal
        open={createOpen}
        projects={projects}
        onClose={() => setCreateOpen(false)}
        onCreated={(review) => {
          setCreateOpen(false)
          notify(`评审 !${review.id} 已创建，已读取真实 Git 提交`, 'success')
          navigate('reviews', review.id)
        }}
      />
    </div>
  )
}

function ProgressMini({ value }: { value: number }) {
  return (
    <span className="mini-progress">
      <i style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </span>
  )
}

function parseTraceInput(raw: string) {
  const links: Array<{ requirementId: string; testIds: string[] }> = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) {
      throw new Error(`追溯行格式错误：“${trimmed}”，应为 需求ID=测试1,测试2`)
    }
    const requirementId = trimmed.slice(0, separator).trim()
    const testIds = trimmed
      .slice(separator + 1)
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
    if (!requirementId || testIds.length === 0) {
      throw new Error(`追溯行缺少需求或测试用例：“${trimmed}”`)
    }
    links.push({ requirementId, testIds })
  }
  return links
}

interface GitBranchOption {
  name: string
  kind: 'local' | 'remote'
  remote: string | null
}

function CreateReviewModal({
  open,
  projects,
  onClose,
  onCreated,
}: {
  open: boolean
  projects: Project[]
  onClose: () => void
  onCreated: (review: Review) => void
}) {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? 0)
  const [branches, setBranches] = useState<GitBranchOption[]>([])
  const [branchesLoading, setBranchesLoading] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [sourceRef, setSourceRef] = useState('')
  const [targetRef, setTargetRef] = useState('')
  const [safetyLevel, setSafetyLevel] = useState<SafetyLevel>('ASIL-D')
  const [domain, setDomain] = useState('')
  const [traceText, setTraceText] = useState('REQ-SAF-001 = TC-UNIT-001')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')

  const project = projects.find((item) => item.id === projectId) ?? projects[0]

  useEffect(() => {
    if (!open) return
    setFormError('')
    setTitle('')
    setDescription('')
    setSafetyLevel('ASIL-D')
    setTraceText('REQ-SAF-001 = TC-UNIT-001')
    setProjectId(projects[0]?.id ?? 0)
  }, [open, projects])

  useEffect(() => {
    if (!open || !project) return
    let cancelled = false
    setBranches([])
    setBranchesLoading(true)
    setSourceRef('')
    setTargetRef('')
    setDomain(project.domain)
    api<{ branches: GitBranchOption[] }>(`/api/projects/${project.id}/refs`)
      .then((data) => {
        if (cancelled) return
        setBranches(data.branches)
        const targetCandidate =
          data.branches.find(
            (branch) => branch.kind === 'local' && branch.name === project.defaultBranch,
          )?.name ??
          data.branches.find((branch) => branch.name === project.defaultBranch)?.name ??
          data.branches.find((branch) => branch.name === `origin/${project.defaultBranch}`)?.name ??
          data.branches.find((branch) => branch.kind === 'local')?.name ??
          data.branches[0]?.name ??
          ''
        const sourceCandidate =
          data.branches.find((branch) => branch.name !== targetCandidate)?.name ?? ''
        setTargetRef(targetCandidate)
        setSourceRef(sourceCandidate)
      })
      .catch((error) => {
        if (!cancelled) setFormError(errorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setBranchesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, project?.id])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setFormError('')
    if (!project) return
    if (!sourceRef || !targetRef) {
      setFormError('请选择源分支和目标分支')
      return
    }
    if (sourceRef === targetRef) {
      setFormError('源分支与目标分支不能相同')
      return
    }
    let traceLinks
    try {
      traceLinks = parseTraceInput(traceText)
    } catch (error) {
      setFormError(errorMessage(error))
      return
    }
    setBusy(true)
    try {
      const response = await api<{ review: Review }>('/api/reviews', {
        method: 'POST',
        json: {
          projectId: project.id,
          title,
          description,
          sourceRef,
          targetRef,
          safetyLevel,
          domain,
          traceLinks,
        },
      })
      onCreated(response.review)
    } catch (error) {
      setFormError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const localBranches = branches.filter((branch) => branch.kind === 'local')
  const remoteBranches = branches.filter((branch) => branch.kind === 'remote')
  const branchPlaceholder = branchesLoading
    ? '正在读取 Git 分支…'
    : branches.length === 0
      ? '仓库中没有可用分支'
      : '请选择分支'
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="从真实 Git 分支创建评审"
      subtitle="源/目标引用会立即解析为提交并锁定合并基，后续推送不会悄悄改变本次评审差异。"
      size="lg"
      footer={
        <>
          <span className="modal-note">
            <ShieldCheck size={14} />
            创建后按策略、资质与当前负载自动指派评审人
          </span>
          <div className="modal-actions">
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button variant="primary" icon={Plus} loading={busy} onClick={(event) => void submit(event as unknown as FormEvent)}>
              解析提交并创建
            </Button>
          </div>
        </>
      }
    >
      <form className="form-stack" onSubmit={submit}>
        <label className="field">
          <span>项目</span>
          <select value={projectId} onChange={(event) => setProjectId(Number(event.target.value))}>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.domain}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>评审标题</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：fix(adc): 修复 DMA 半传输竞态"
            minLength={2}
            required
          />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>源分支（待合入）</span>
            <select
              value={sourceRef}
              onChange={(event) => setSourceRef(event.target.value)}
              disabled={branchesLoading || branches.length === 0}
              required
            >
              <option value="" disabled>
                {branchPlaceholder}
              </option>
              {localBranches.length > 0 && (
                <optgroup label="本地分支">
                  {localBranches.map((branch) => (
                    <option key={`local:${branch.name}`} value={branch.name}>
                      {branch.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {remoteBranches.length > 0 && (
                <optgroup label="远程跟踪分支">
                  {remoteBranches.map((branch) => (
                    <option key={`remote:${branch.name}`} value={branch.name}>
                      {branch.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          <label className="field">
            <span>目标分支（基线）</span>
            <select
              value={targetRef}
              onChange={(event) => setTargetRef(event.target.value)}
              disabled={branchesLoading || branches.length === 0}
              required
            >
              <option value="" disabled>
                {branchPlaceholder}
              </option>
              {localBranches.length > 0 && (
                <optgroup label="本地分支">
                  {localBranches.map((branch) => (
                    <option key={`local:${branch.name}`} value={branch.name}>
                      {branch.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {remoteBranches.length > 0 && (
                <optgroup label="远程跟踪分支">
                  {remoteBranches.map((branch) => (
                    <option key={`remote:${branch.name}`} value={branch.name}>
                      {branch.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        </div>
        <div className="form-grid">
          <label className="field">
            <span>安全等级</span>
            <select
              value={safetyLevel}
              onChange={(event) => setSafetyLevel(event.target.value as SafetyLevel)}
            >
              {LEVELS.map((level) => (
                <option value={level} key={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>代码域</span>
            <input value={domain} onChange={(event) => setDomain(event.target.value)} required />
          </label>
        </div>
        <label className="field">
          <span>变更说明</span>
          <textarea
            rows={3}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="说明设计意图、影响模块和进行过的验证"
          />
        </label>
        <label className="field">
          <span>
            需求与测试追溯映射
            <small>每行格式：需求ID = 测试1, 测试2</small>
          </span>
          <textarea
            rows={4}
            value={traceText}
            onChange={(event) => setTraceText(event.target.value)}
            className="mono-input"
            placeholder={'REQ-SAF-001 = TC-UNIT-001,TC-HIL-002\nREQ-SAF-002 = TC-UNIT-003'}
          />
        </label>
        <div className="info-banner">
          <GitCompare size={16} />
          <span>
            系统将执行 <code>git diff merge-base(source,target) source</code>。若引用的分支不存在、没有共同祖先，或两引用指向同一提交，创建会被拒绝。
          </span>
        </div>
        {formError && (
          <div className="form-error" role="alert">
            {formError}
          </div>
        )}
      </form>
    </Modal>
  )
}
