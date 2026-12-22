import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  ExternalLink,
  GitMerge,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import type {
  GitLabConnection,
  GitLabMrSummary,
  User,
} from '../types'
import type { Navigate } from './RealApp'
import {
  Avatar,
  Button,
  EmptyState,
  IconButton,
  LoadingBlock,
  Modal,
  PageHeading,
  Pill,
  SafetyBadge,
  cn,
  formatDateTime,
  shortSha,
  useNotify,
} from './ui'

type QueueFilter = 'pending' | 'approved' | 'all'

export default function GitLabView({
  currentUser,
  navigate,
}: {
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [connections, setConnections] = useState<GitLabConnection[]>([])
  const [selectedId, setSelectedId] = useState<number | 'all'>('all')
  const [mrs, setMrs] = useState<GitLabMrSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMrs, setLoadingMrs] = useState(false)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [modal, setModal] = useState<GitLabConnection | 'new' | null>(null)
  const [filter, setFilter] = useState<QueueFilter>('pending')
  const [query, setQuery] = useState('')

  const loadConnections = async (select?: number | 'all') => {
    const data = await api<{ connections: GitLabConnection[] }>('/api/gitlab/connections')
    setConnections(data.connections)
    const next =
      select !== undefined
        ? select
        : data.connections.length > 0
          ? data.connections[0].id
          : 'all'
    setSelectedId(next)
    return data.connections
  }

  const loadMrs = async (connectionId: number | 'all' = selectedId) => {
    setLoadingMrs(true)
    try {
      const queryString = connectionId === 'all' ? '' : `?connectionId=${connectionId}`
      const data = await api<{ mrs: GitLabMrSummary[] }>(`/api/gitlab/mrs${queryString}`)
      setMrs(data.mrs)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setLoadingMrs(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    loadConnections()
      .then((items) => {
        if (cancelled) return
        const connectionId = items[0]?.id ?? 'all'
        return loadMrs(connectionId)
      })
      .catch((error) => notify(errorMessage(error), 'danger'))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [])

  const syncConnection = async (connection: GitLabConnection) => {
    setSyncingId(connection.id)
    try {
      const result = await api<{
        discovered: number
        synced: number
        failures: number
        warnings: string[]
      }>(`/api/gitlab/connections/${connection.id}/sync`, { method: 'POST' })
      const tone = result.failures > 0 || result.warnings.length > 0 ? 'warning' : 'success'
      notify(
        `已同步 ${result.synced}/${result.discovered} 个评审请求${result.failures ? `，${result.failures} 个详情失败` : ''}`,
        tone,
      )
      await loadConnections(connection.id)
      setSelectedId(connection.id)
      await loadMrs(connection.id)
    } catch (error) {
      notify(errorMessage(error), 'danger')
      await loadConnections(connection.id).catch(() => {})
    } finally {
      setSyncingId(null)
    }
  }

  const removeConnection = async (connection: GitLabConnection) => {
    if (
      !window.confirm(
        `删除连接“${connection.name}”？本地缓存的该连接 MR、diff 与讨论将一并删除，不会影响 GitLab 上的数据。`,
      )
    ) {
      return
    }
    try {
      await api(`/api/gitlab/connections/${connection.id}`, { method: 'DELETE' })
      notify('GitLab 连接与本地缓存已删除')
      const remaining = await loadConnections()
      await loadMrs(remaining[0]?.id ?? 'all')
    } catch (error) {
      notify(errorMessage(error), 'danger')
    }
  }

  const selectedConnection =
    selectedId === 'all' ? null : connections.find((item) => item.id === selectedId) ?? null

  const counts = {
    pending: mrs.filter((mr) => !mr.userApproved).length,
    approved: mrs.filter((mr) => mr.userApproved).length,
    all: mrs.length,
  }

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return mrs.filter((mr) => {
      if (filter === 'pending' && mr.userApproved) return false
      if (filter === 'approved' && !mr.userApproved) return false
      if (
        needle &&
        ![
          `!${mr.iid}`,
          String(mr.iid),
          mr.title,
          mr.projectPath,
          mr.author.username,
          mr.author.name,
          mr.sourceBranch,
          mr.targetBranch,
          ...mr.labels.map((label) => label.name),
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle)
      ) {
        return false
      }
      return true
    })
  }, [filter, mrs, query])

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="GITLAB · ASSIGNED & REVIEW REQUESTED"
        title="GitLab 评审"
        description="同步与当前用户相关（作者、评审人、指派对象，或关联项目内 GitLab 标记你可合并）的真实 GitLab MR；在 StackGate 查看真实 diff、讨论、流水线并直接向 GitLab 发表评论、解决 discussion、批准或撤销批准。"
        actions={
          <>
            {connections.length > 0 && (
              <Button
                variant="secondary"
                icon={RefreshCw}
                loading={syncingId === (selectedConnection?.id ?? connections[0]?.id)}
                disabled={syncingId !== null}
                onClick={() => {
                  const target = selectedConnection ?? connections[0]
                  if (target) void syncConnection(target)
                }}
              >
                同步当前队列
              </Button>
            )}
            <Button variant="primary" icon={Plus} onClick={() => setModal('new')}>
              连接 GitLab
            </Button>
          </>
        }
      />

      {loading ? (
        <LoadingBlock label="正在读取 GitLab 连接与本地同步缓存…" />
      ) : connections.length === 0 ? (
        <div className="gitlab-empty-grid">
          <section className="surface">
            <EmptyState
              icon={GitMerge}
              title="连接你的 GitLab 实例"
              description="配置实例地址与个人访问令牌后，同步“我创建的”“请求我评审”“分配给我”的开放 MR，以及这些项目内 GitLab 标记你可合并的开放 MR。令牌只保存在本机服务端，使用 AES-256-GCM 加密。"
              action={
                <Button variant="primary" icon={Link2} onClick={() => setModal('new')}>
                  连接 GitLab
                </Button>
              }
            />
          </section>
          <section className="surface panel gitlab-guide">
            <span className="eyebrow">WHAT YOU GET</span>
            <h2>面向 reviewer 的工作流</h2>
            <div className="gitlab-guide-list">
              <div>
                <span>01</span>
                <div>
                  <strong>真实 MR 队列</strong>
                  <small>按你的 GitLab 身份汇总 author、reviewer、assignee，以及这些项目内 GitLab 标记你可合并的 MR。</small>
                </div>
              </div>
              <div>
                <span>02</span>
                <div>
                  <strong>真实 Diff 与讨论</strong>
                  <small>同步 GitLab 返回的变更文件、diff 引用和已有 discussion。</small>
                </div>
              </div>
              <div>
                <span>03</span>
                <div>
                  <strong>写回 GitLab</strong>
                  <small>行级评论发送为真实 DiffNote，回复、解决和批准全部调用 GitLab API。</small>
                </div>
              </div>
            </div>
          </section>
        </div>
      ) : (
        <>
          <section className="surface gitlab-connection-bar">
            <div className="gitlab-connection-select">
              <span className="gitlab-mark">
                <GitMerge size={20} />
              </span>
              {connections.length > 1 ? (
                <select
                  value={selectedId}
                  onChange={(event) => {
                    const value = Number(event.target.value)
                    setSelectedId(value)
                    void loadMrs(value)
                  }}
                  aria-label="选择 GitLab 连接"
                >
                  {connections.map((connection) => (
                    <option value={connection.id} key={connection.id}>
                      {connection.name}
                    </option>
                  ))}
                </select>
              ) : (
                <div>
                  <strong>{connections[0].name}</strong>
                  <small>{connections[0].baseUrl}</small>
                </div>
              )}
              {selectedConnection && (
                <div className="gitlab-identity">
                  <Avatar name={selectedConnection.displayName} size={25} />
                  <span>
                    <strong>@{selectedConnection.username}</strong>
                    <small>{selectedConnection.baseUrl}</small>
                  </span>
                </div>
              )}
            </div>
            <div className="gitlab-connection-stats">
              <div>
                <span>待我批准</span>
                <strong>{selectedConnection ? selectedConnection.pendingApprovalCount : counts.pending}</strong>
              </div>
              <div>
                <span>开放 MR</span>
                <strong>{selectedConnection ? selectedConnection.openMrCount : mrs.length}</strong>
              </div>
              <div>
                <span>最近同步</span>
                <small>
                  {formatDateTime(
                    selectedConnection?.lastSyncAt ??
                      [...connections].sort((a, b) =>
                        (b.lastSyncAt || '').localeCompare(a.lastSyncAt || ''),
                      )[0]?.lastSyncAt,
                  )}
                </small>
              </div>
            </div>
            <div className="gitlab-connection-actions">
              {selectedConnection && (
                <>
                  <IconButton
                    label={`编辑连接 ${selectedConnection.name}`}
                    onClick={() => setModal(selectedConnection)}
                  >
                    <Settings2 size={16} />
                  </IconButton>
                  <IconButton
                    label={`删除连接 ${selectedConnection.name}`}
                    onClick={() => void removeConnection(selectedConnection)}
                  >
                    <Trash2 size={16} />
                  </IconButton>
                </>
              )}
            </div>
          </section>

          {connections.some((connection) => connection.lastSyncError) && (
            <div className="inline-warning">
              <AlertTriangle size={15} />
              <span>
                {connections
                  .filter((connection) => connection.lastSyncError)
                  .map((connection) => `${connection.name}：${connection.lastSyncError}`)
                  .join('；')}
              </span>
            </div>
          )}

          <section className="surface table-panel">
            <div className="table-toolbar">
              <div className="segmented" role="tablist" aria-label="GitLab MR 状态筛选">
                {(
                  [
                    ['pending', '待我批准', counts.pending],
                    ['approved', '我已批准', counts.approved],
                    ['all', '全部开放', counts.all],
                  ] as const
                ).map(([value, label, count]) => (
                  <button
                    type="button"
                    key={value}
                    role="tab"
                    aria-selected={filter === value}
                    className={filter === value ? 'active' : ''}
                    onClick={() => setFilter(value)}
                  >
                    {label} <span>{count}</span>
                  </button>
                ))}
              </div>
              <div className="toolbar-controls">
                <label className="search-box">
                  <Search size={14} />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索标题、项目、分支或标签"
                    aria-label="搜索 GitLab MR"
                  />
                </label>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={RefreshCw}
                  loading={loadingMrs}
                  onClick={() => void loadMrs(selectedId)}
                >
                  重新读取缓存
                </Button>
              </div>
            </div>
            {loadingMrs ? (
              <LoadingBlock label="正在读取已同步 MR…" />
            ) : filtered.length === 0 ? (
              <EmptyState
                icon={GitMerge}
                title={mrs.length === 0 ? '还没有已同步的评审请求' : '没有符合条件的 MR'}
                description={
                  mrs.length === 0
                    ? '点击“同步当前队列”从 GitLab 拉取你创建的、请求你评审的、分配给你的开放 MR，以及这些项目内 GitLab 标记你可合并的开放 MR。'
                    : filter === 'pending'
                      ? '当前没有待你批准的 MR；可切换“我已批准”或“全部开放”。'
                      : '调整筛选或搜索词后重试。'
                }
                action={
                  mrs.length === 0 && selectedConnection ? (
                    <Button
                      variant="primary"
                      icon={RefreshCw}
                      loading={syncingId === selectedConnection.id}
                      onClick={() => void syncConnection(selectedConnection)}
                    >
                      立即同步
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="table-scroll">
                <table className="data-table gitlab-mr-table">
                  <thead>
                    <tr>
                      <th>Merge Request</th>
                      <th>状态 / 标签</th>
                      <th>批准</th>
                      <th>讨论</th>
                      <th>流水线</th>
                      <th>更新时间</th>
                      <th aria-label="打开" />
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((mr) => (
                      <tr
                        key={mr.id}
                        className="clickable-row"
                        onClick={() => navigate('gitlab', mr.id)}
                      >
                        <td>
                          <div className="gitlab-mr-title">
                            <div>
                              <code className="gitlab-iid">!{mr.iid}</code>
                              {mr.draft && <Pill tone="neutral">草稿</Pill>}
                              {mr.safetyLevel && <SafetyBadge level={mr.safetyLevel} compact />}
                              {mr.userApproved && <Pill tone="green">你已批准</Pill>}
                            </div>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation()
                                navigate('gitlab', mr.id)
                              }}
                            >
                              {mr.title}
                            </button>
                            <span>
                              {mr.projectPath} · {mr.author.name} @{mr.author.username}
                            </span>
                            <small>
                              <code>{mr.sourceBranch}</code>
                              <ArrowRight size={11} />
                              <code>{mr.targetBranch}</code>
                            </small>
                          </div>
                        </td>
                        <td>
                          <div className="gitlab-labels">
                            {mr.labels.length === 0 && <span className="muted">无标签</span>}
                            {mr.labels.slice(0, 4).map((label) => (
                              <span key={label.name}>{label.name}</span>
                            ))}
                            {mr.labels.length > 4 && <small>+{mr.labels.length - 4}</small>}
                          </div>
                          <div className="gitlab-merge-state">
                            {mr.hasConflicts && (
                              <Pill tone="red">
                                <AlertTriangle size={11} /> 冲突
                              </Pill>
                            )}
                            {mr.blockingDiscussionsResolved === false && (
                              <Pill tone="amber">阻塞讨论未解决</Pill>
                            )}
                            {mr.detailedMergeStatus && (
                              <span>{mr.detailedMergeStatus}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="gitlab-approval-cell">
                            {mr.approvalsRequired !== null ? (
                              <strong>
                                {mr.approvedBy.length}/{mr.approvalsRequired}
                              </strong>
                            ) : (
                              <strong>{mr.approvedBy.length}</strong>
                            )}
                            <small>
                              {mr.userApproved
                                ? '包含你的批准'
                                : mr.userCanApprove
                                  ? '你可以批准'
                                  : '等待其他批准'}
                            </small>
                            {mr.approvedBy.length > 0 && (
                              <span className="mini-avatars">
                                {mr.approvedBy.slice(0, 4).map((user) => (
                                  <Avatar key={user.id} name={user.name} size={20} />
                                ))}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="gitlab-discussion-cell">
                            <MessageSquare size={14} />
                            <strong>
                              {mr.unresolvedDiscussions}/{mr.totalDiscussions}
                            </strong>
                            <small>未解决 / 全部</small>
                          </div>
                        </td>
                        <td>
                          {mr.pipeline?.status ? (
                            <Pill
                              tone={
                                mr.pipeline.status === 'success'
                                  ? 'green'
                                  : ['failed', 'canceled'].includes(mr.pipeline.status)
                                    ? 'red'
                                    : 'amber'
                              }
                            >
                              {mr.pipeline.status}
                            </Pill>
                          ) : (
                            <span className="muted">无流水线</span>
                          )}
                        </td>
                        <td>
                          <div className="stacked-cell">
                            <strong>{formatDateTime(mr.updatedAtGitlab)}</strong>
                            <small>同步 {formatDateTime(mr.syncedAt)}</small>
                          </div>
                        </td>
                        <td>
                          <ArrowRight size={15} className="row-arrow" />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="surface info-panel">
            <div className="info-banner">
              <ShieldCheck size={16} />
              <span>
                队列包含你创建的（author）、请求你评审的（reviewer）、分配给你的（assignee），以及这些项目内 GitLab 标记你可合并的开放 MR。
                点击 MR 进入真实 diff；评论、回复、解决 discussion 和 Approve/Unapprove 都会直接写回 GitLab 并记录到本地审计链。
              </span>
            </div>
          </section>
        </>
      )}

      <ConnectionModal
        target={modal}
        onClose={() => setModal(null)}
        onSaved={async (connection, isNew) => {
          setModal(null)
          notify(`GitLab 连接“${connection.name}”已${isNew ? '创建' : '保存'}`)
          await loadConnections(connection.id).catch(() => {})
          setSelectedId(connection.id)
          if (isNew) {
            const created = connections.find((item) => item.id === connection.id) ?? connection
            await syncConnection(created)
          } else {
            await loadMrs(connection.id)
          }
        }}
      />
    </div>
  )
}

function ConnectionModal({
  target,
  onClose,
  onSaved,
}: {
  target: GitLabConnection | 'new' | null
  onClose: () => void
  onSaved: (connection: GitLabConnection, isNew: boolean) => void | Promise<void>
}) {
  const existing = target && target !== 'new' ? target : null
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!target) return
    setError('')
    setToken('')
    setName(existing?.name ?? '')
    setBaseUrl(existing?.baseUrl ?? '')
  }, [target])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const path = existing ? `/api/gitlab/connections/${existing.id}` : '/api/gitlab/connections'
      const data = await api<{ connection: GitLabConnection }>(path, {
        method: existing ? 'PUT' : 'POST',
        json: {
          name,
          baseUrl,
          ...(token.trim() || !existing ? { token: token.trim() } : {}),
        },
      })
      await onSaved(data.connection, !existing)
    } catch (submitError) {
      setError(errorMessage(submitError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title={existing ? `配置连接 · ${existing.name}` : '连接 GitLab 实例'}
      subtitle="服务端用该令牌查询 /user 与和你相关的开放 MR，并在你操作时写回评论、discussion 与批准状态。"
      size="md"
      footer={
        <>
          <span className="modal-note">
            <ShieldCheck size={14} />
            令牌不会通过 API 返回给浏览器
          </span>
          <div className="modal-actions">
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              icon={Link2}
              type="submit"
              form="gitlab-connection-form"
              loading={busy}
              disabled={!baseUrl.trim() || (!existing && !token.trim())}
            >
              验证并保存
            </Button>
          </div>
        </>
      }
    >
      <form id="gitlab-connection-form" className="form-stack" onSubmit={submit}>
        <label className="field">
          <span>连接名称</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：公司 GitLab"
            required
          />
        </label>
        <label className="field">
          <span>GitLab 实例地址</span>
          <input
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://gitlab.example.com"
            className="mono-input"
            required
          />
          <small>填写实例根地址；如果位于子路径（如 https://host/gitlab）可保留路径。</small>
        </label>
        <label className="field">
          <span>
            GitLab Access Token（个人 / 项目 / 群组 / 公司签发）
            {!existing && <em>必填</em>}
          </span>
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={
              existing ? '留空则保持当前令牌；输入新令牌可轮换' : 'glpat-… / sa…（原样粘贴）'
            }
            autoComplete="off"
            required={!existing}
          />
          <small>
            支持 GitLab Personal Access Token（默认 <code>glpat-…</code>，实例可自定义 <code>sa…</code>{' '}
            等前缀）以及公司网关签发的访问令牌。需要 <code>api</code> scope（读 MR、diff、discussion、approvals，并写评论/解决/批准）以及对应项目至少
            Reporter/Developer 权限。保存前会自动尝试 <code>PRIVATE-TOKEN</code> 与{' '}
            <code>Authorization: Bearer</code> 并调用 <code>/api/v4/user</code> 验证，无需按前缀选择。
          </small>
        </label>
        <div className="inline-warning">
          <ShieldCheck size={15} />
          <span>
            令牌使用服务端 AES-256-GCM 加密存储，密钥来自 <code>STACKGATE_SECRET_KEY</code> 或
            <code> data/.secret.key</code>。自签证书请将 PEM 放入 <code>data/certs/</code>{' '}
            后重启服务，或通过 <code>NODE_EXTRA_CA_CERTS</code> 指定；不要跳过证书校验。
          </span>
        </div>
        {error && (
          <div className="form-error" role="alert">
            <AlertTriangle size={15} />
            {error}
          </div>
        )}
        <div className="info-banner">
          <UserCheck size={16} />
          <span>
            GitLab 会回复它认为与令牌对应的用户身份。同步只保留 author、reviewer、assignee 与该用户匹配的开放 MR，或这些项目内 GitLab 详情标记当前用户可合并的 MR。
          </span>
        </div>
      </form>
    </Modal>
  )
}
