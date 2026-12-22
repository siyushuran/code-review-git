import { BadgeCheck, Edit3, Plus, ShieldCheck, UserCheck, Users } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import { LEVELS, ROLE_LABELS, type SafetyLevel, type User } from '../types'
import {
  Avatar,
  Button,
  EmptyState,
  LoadingBlock,
  Modal,
  PageHeading,
  Pill,
  RoleLabels,
  formatDateTime,
  useNotify,
} from './ui'

const ALL_ROLES = ['admin', 'developer', 'module_owner', 'fse', 'independent', 'hardware']

interface UserDraft {
  username: string
  displayName: string
  password: string
  roles: string[]
  levels: SafetyLevel[]
  qualificationExpiry: string
  isAdmin: boolean
  active: boolean
}

function blankDraft(): UserDraft {
  return {
    username: '',
    displayName: '',
    password: '',
    roles: ['developer'],
    levels: ['ASIL-C'],
    qualificationExpiry: '',
    isAdmin: false,
    active: true,
  }
}

export default function TeamView({ currentUser }: { currentUser: User }) {
  const notify = useNotify()
  const [users, setUsers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<User | 'new' | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const data = await api<{ users: User[] }>('/api/users')
      setUsers(data.users)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="IDENTITY · ROLES · QUALIFICATION"
        title="团队与资质"
        description="评审批准与豁免由服务器按账户角色、安全等级和资质有效期强制校验。"
        actions={
          currentUser.isAdmin ? (
            <Button variant="primary" icon={Plus} onClick={() => setEditing('new')}>
              添加成员
            </Button>
          ) : undefined
        }
      />

      <section className="surface attention-panel">
        <span className="callout-icon">
          <BadgeCheck size={22} />
        </span>
        <div>
          <strong>写实校验规则</strong>
          <p>
            自动指派只选择具有对应评审角色且资质有效的成员，并按当前待评审负载从低到高选择。
            作者不能批准自己的评审；资质过期后批准将失效并重新进入阻塞项。
          </p>
        </div>
      </section>

      <section className="surface table-panel">
        {loading ? (
          <LoadingBlock />
        ) : users.length === 0 ? (
          <EmptyState icon={Users} title="尚无成员" description="添加第一名评审成员。" />
        ) : (
          <div className="table-scroll">
            <table className="data-table team-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>角色</th>
                  <th>可批准等级</th>
                  <th>资质有效期</th>
                  <th>当前待评负载</th>
                  <th>历史批准</th>
                  <th>状态</th>
                  {currentUser.isAdmin && <th aria-label="编辑" />}
                </tr>
              </thead>
              <tbody>
                {users.map((user) => {
                  const expired =
                    user.qualificationExpiry &&
                    user.qualificationExpiry < new Date().toISOString().slice(0, 10)
                  return (
                    <tr key={user.id}>
                      <td>
                        <div className="person-cell">
                          <Avatar name={user.displayName} size={32} />
                          <div>
                            <strong>{user.displayName}</strong>
                            <small>
                              {user.username} · #{user.id}
                            </small>
                          </div>
                        </div>
                      </td>
                      <td>
                        <RoleLabels roles={user.roles} />
                      </td>
                      <td>
                        <div className="level-chip-list">
                          {user.levels.length === 0 ? (
                            <small>未设置</small>
                          ) : (
                            user.levels.map((level) => (
                              <span key={level} className="level-chip">
                                {level}
                              </span>
                            ))
                          )}
                        </div>
                      </td>
                      <td>
                        {user.qualificationExpiry ? (
                          <span className={expired ? 'text-danger' : ''}>
                            {user.qualificationExpiry}
                            {expired ? '（已过期）' : ''}
                          </span>
                        ) : (
                          <span className="muted">不适用 / 未设置</span>
                        )}
                      </td>
                      <td>
                        <Pill tone={user.load ? 'amber' : 'neutral'}>{user.load || 0} 项待评审</Pill>
                      </td>
                      <td>{user.approvals || 0}</td>
                      <td>
                        <Pill tone={!user.active ? 'neutral' : 'green'}>
                          {user.active ? '启用' : '停用'}
                        </Pill>
                      </td>
                      {currentUser.isAdmin && (
                        <td>
                          <Button variant="ghost" size="sm" icon={Edit3} onClick={() => setEditing(user)}>
                            编辑
                          </Button>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <MemberModal
        target={editing}
        onClose={() => setEditing(null)}
        onSaved={(message) => {
          setEditing(null)
          notify(message)
          void load()
        }}
      />
    </div>
  )
}

function MemberModal({
  target,
  onClose,
  onSaved,
}: {
  target: User | 'new' | null
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const existing = target && target !== 'new' ? target : null
  const [draft, setDraft] = useState<UserDraft>(blankDraft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!target) return
    setError('')
    if (target === 'new') {
      setDraft(blankDraft())
    } else {
      setDraft({
        username: target.username,
        displayName: target.displayName,
        password: '',
        roles: [...target.roles],
        levels: [...target.levels],
        qualificationExpiry: target.qualificationExpiry || '',
        isAdmin: target.isAdmin,
        active: target.active,
      })
    }
  }, [target])

  const toggle = <K extends 'roles' | 'levels'>(key: K, value: UserDraft[K][number]) => {
    setDraft((current) => {
      const values = current[key] as Array<typeof value>
      const next = values.includes(value)
        ? values.filter((item) => item !== value)
        : [...values, value]
      return { ...current, [key]: next }
    })
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!existing && draft.password.length < 8) {
      setError('新成员初始密码至少 8 个字符')
      return
    }
    if (existing && draft.password && draft.password.length < 8) {
      setError('重置密码至少 8 个字符')
      return
    }
    setBusy(true)
    try {
      const body: Record<string, unknown> = {
        displayName: draft.displayName,
        roles: draft.roles,
        levels: draft.levels,
        qualificationExpiry: draft.qualificationExpiry || null,
        isAdmin: draft.isAdmin,
        active: draft.active,
      }
      if (draft.password) body.password = draft.password
      if (existing) {
        await api(`/api/users/${existing.id}`, { method: 'PUT', json: body })
        onSaved(`成员 ${draft.displayName} 已更新`)
      } else {
        await api('/api/users', {
          method: 'POST',
          json: { ...body, username: draft.username, password: draft.password },
        })
        onSaved(`成员 ${draft.displayName} 已创建`)
      }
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
      title={existing ? `编辑成员 · ${existing.displayName}` : '添加团队成员'}
      subtitle="角色决定可指派的评审职责；安全等级与有效期决定能否提交有效批准或豁免。"
      size="lg"
      footer={
        <div className="modal-actions full-right">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" icon={UserCheck} type="submit" form="member-form" loading={busy}>
            {existing ? '保存成员配置' : '创建成员'}
          </Button>
        </div>
      }
    >
      <form id="member-form" className="form-stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field">
            <span>用户名</span>
            <input
              value={draft.username}
              disabled={Boolean(existing)}
              onChange={(event) => setDraft({ ...draft, username: event.target.value })}
              pattern="[A-Za-z0-9_.\-]+"
              minLength={3}
              required
            />
          </label>
          <label className="field">
            <span>显示姓名</span>
            <input
              value={draft.displayName}
              onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
              required
            />
          </label>
        </div>
        <label className="field">
          <span>
            {existing ? '重置密码（留空则不变）' : '初始密码'}
            {!existing && <em>至少 8 个字符</em>}
          </span>
          <input
            type="password"
            value={draft.password}
            onChange={(event) => setDraft({ ...draft, password: event.target.value })}
            autoComplete="new-password"
            minLength={draft.password ? 8 : undefined}
            required={!existing}
          />
        </label>
        <fieldset className="choice-fieldset">
          <legend>系统角色</legend>
          <div className="checkbox-grid two">
            {ALL_ROLES.map((role) => (
              <label className="check-card" key={role}>
                <input
                  type="checkbox"
                  checked={draft.roles.includes(role)}
                  onChange={() => toggle('roles', role)}
                />
                <span>
                  <strong>{ROLE_LABELS[role] || role}</strong>
                  <small>{role === 'admin' ? '可接入项目、配置策略与成员' : '可作为对应评审角色被指派'}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="choice-fieldset">
          <legend>可作为批准人的安全等级</legend>
          <div className="checkbox-chip-grid">
            {LEVELS.map((level) => (
              <label key={level} className={draft.levels.includes(level) ? 'checked' : ''}>
                <input
                  type="checkbox"
                  checked={draft.levels.includes(level)}
                  onChange={() => toggle('levels', level)}
                />
                {level}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="form-grid">
          <label className="field">
            <span>资质有效期</span>
            <input
              type="date"
              value={draft.qualificationExpiry}
              onChange={(event) => setDraft({ ...draft, qualificationExpiry: event.target.value })}
            />
            <small>到期后批准与豁免能力自动失效；留空表示不具备等级资质。</small>
          </label>
          <div className="toggle-field">
            <label>
              <input
                type="checkbox"
                checked={draft.isAdmin}
                onChange={(event) => setDraft({ ...draft, isAdmin: event.target.checked })}
              />
              <span>
                <strong>系统管理员</strong>
                <small>可管理项目、成员、策略，不自动获得未配置的评审资质。</small>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={draft.active}
                onChange={(event) => setDraft({ ...draft, active: event.target.checked })}
              />
              <span>
                <strong>启用账户</strong>
                <small>停用后不能登录或继续收到新指派。</small>
              </span>
            </label>
          </div>
        </div>
        {existing?.createdAt && (
          <span className="muted">
            创建于 {formatDateTime(existing.createdAt)}；更改立即影响后续批准与门禁豁免校验。
          </span>
        )}
        {error && <div className="form-error">{error}</div>}
        <div className="info-banner">
          <ShieldCheck size={16} />
          <span>
            密码使用 Node.js scrypt 加盐哈希保存，API 永远不会返回密码哈希或盐值。
          </span>
        </div>
      </form>
    </Modal>
  )
}
