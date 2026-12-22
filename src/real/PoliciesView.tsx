import { Edit3, GitBranch, Save, ShieldCheck } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import { LEVELS, ROLE_LABELS, type Policy, type SafetyLevel, type User } from '../types'
import {
  Button,
  LoadingBlock,
  Modal,
  PageHeading,
  Pill,
  SafetyBadge,
  useNotify,
} from './ui'

const REVIEW_ROLES = ['developer', 'module_owner', 'fse', 'independent', 'hardware']

export default function PoliciesView({ currentUser }: { currentUser: User }) {
  const notify = useNotify()
  const [policies, setPolicies] = useState<Policy[]>([])
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState<Policy | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const data = await api<{ policies: Policy[] }>('/api/policies')
      setPolicies(
        [...data.policies].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level)),
      )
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
        eyebrow="SAFETY POLICY · SERVER ENFORCED"
        title="安全策略"
        description="这里保存的策略不是展示文案：服务器创建评审、校验批准、计算 SLA 与判断覆盖率门禁时会实时读取。"
      />

      <div className="info-banner">
        <ShieldCheck size={16} />
        <span>
          策略修改只影响之后的批准/门禁计算，不会改写已落库的历史决定；每次修改均写入哈希链审计日志。
          已有评审会按新策略重新计算有效性与阻塞项。
        </span>
      </div>

      <section className="surface table-panel">
        {loading ? (
          <LoadingBlock />
        ) : (
          <div className="table-scroll">
            <table className="data-table policy-table">
              <thead>
                <tr>
                  <th>安全等级</th>
                  <th>最少批准</th>
                  <th>必选角色</th>
                  <th>资质校验</th>
                  <th>追溯</th>
                  <th>覆盖率要求</th>
                  <th>响应 / 总 SLA</th>
                  <th>规则配置</th>
                  {currentUser.isAdmin && <th aria-label="编辑" />}
                </tr>
              </thead>
              <tbody>
                {policies.map((policy) => (
                  <tr key={policy.level}>
                    <td>
                      <div className="stacked-cell">
                        <SafetyBadge level={policy.level} />
                        <small>{policy.label}</small>
                      </div>
                    </td>
                    <td>
                      <strong>{policy.minApprovers} 人</strong>
                      <small className="block muted">有效独立批准</small>
                    </td>
                    <td>
                      {policy.requiredRoles.length === 0 ? (
                        <span className="muted">无需人工批准</span>
                      ) : (
                        <div className="role-list">
                          {policy.requiredRoles.map((role) => (
                            <span className="role-chip" key={role}>
                              {ROLE_LABELS[role] || role}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      <Pill tone={policy.requireQualification ? 'green' : 'neutral'}>
                        {policy.requireQualification ? '强制' : '不强制'}
                      </Pill>
                    </td>
                    <td>
                      <Pill tone={policy.requireTrace ? 'green' : 'neutral'}>
                        {policy.requireTrace ? '强制' : '可选'}
                      </Pill>
                    </td>
                    <td>
                      <div className="coverage-policy-cell">
                        {policy.lineCoverage > 0 && <span>行 ≥ {policy.lineCoverage}%</span>}
                        {policy.branchCoverage > 0 && <span>分支 ≥ {policy.branchCoverage}%</span>}
                        {policy.mcdcCoverage > 0 && <span>MC/DC ≥ {policy.mcdcCoverage}%</span>}
                        {policy.lineCoverage === 0 &&
                          policy.branchCoverage === 0 &&
                          policy.mcdcCoverage === 0 && <small>无覆盖率要求</small>}
                      </div>
                    </td>
                    <td>
                      <strong>
                        {policy.slaResponseHours}h / {policy.slaTotalHours}h
                      </strong>
                    </td>
                    <td className="policy-profile">{policy.ruleProfile}</td>
                    {currentUser.isAdmin && (
                      <td>
                        <Button variant="ghost" size="sm" icon={Edit3} onClick={() => setEditing(policy)}>
                          编辑
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <PolicyModal
        policy={editing}
        onClose={() => setEditing(null)}
        onSaved={(next) => {
          setPolicies((current) => current.map((item) => (item.level === next.level ? next : item)))
          setEditing(null)
          notify(`${next.level} 策略已保存并立即参与服务器校验`)
        }}
      />
    </div>
  )
}

function PolicyModal({
  policy,
  onClose,
  onSaved,
}: {
  policy: Policy | null
  onClose: () => void
  onSaved: (policy: Policy) => void
}) {
  const [draft, setDraft] = useState<Policy | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setDraft(policy ? JSON.parse(JSON.stringify(policy)) : null)
    setError('')
  }, [policy])

  if (!policy || !draft) return null

  const toggleRole = (role: string) => {
    setDraft({
      ...draft,
      requiredRoles: draft.requiredRoles.includes(role)
        ? draft.requiredRoles.filter((item) => item !== role)
        : [...draft.requiredRoles, role],
    })
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const data = await api<{ policy: Policy }>(`/api/policies/${draft.level}`, {
        method: 'PUT',
        json: {
          label: draft.label,
          minApprovers: draft.minApprovers,
          requiredRoles: draft.requiredRoles,
          requireQualification: draft.requireQualification,
          requireTrace: draft.requireTrace,
          lineCoverage: draft.lineCoverage,
          branchCoverage: draft.branchCoverage,
          mcdcCoverage: draft.mcdcCoverage,
          slaResponseHours: draft.slaResponseHours,
          slaTotalHours: draft.slaTotalHours,
          ruleProfile: draft.ruleProfile,
        },
      })
      onSaved(data.policy)
    } catch (submitError) {
      setError(errorMessage(submitError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={Boolean(policy)}
      onClose={onClose}
      title={`编辑策略 · ${policy.level}`}
      subtitle={policy.label}
      size="lg"
      footer={
        <div className="modal-actions full-right">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" icon={Save} type="submit" form="policy-form" loading={busy}>
            保存并生效
          </Button>
        </div>
      }
    >
      <form id="policy-form" className="form-stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field">
            <span>等级定位</span>
            <input
              value={draft.label}
              onChange={(event) => setDraft({ ...draft, label: event.target.value })}
              required
            />
          </label>
          <label className="field">
            <span>最少批准人数</span>
            <input
              type="number"
              min={0}
              max={20}
              value={draft.minApprovers}
              onChange={(event) =>
                setDraft({ ...draft, minApprovers: Number(event.target.value) || 0 })
              }
            />
          </label>
        </div>
        <fieldset className="choice-fieldset">
          <legend>必选评审角色（每种角色至少一名有效批准人）</legend>
          <div className="checkbox-chip-grid roles">
            {REVIEW_ROLES.map((role) => (
              <label key={role} className={draft.requiredRoles.includes(role) ? 'checked' : ''}>
                <input
                  type="checkbox"
                  checked={draft.requiredRoles.includes(role)}
                  onChange={() => toggleRole(role)}
                />
                {ROLE_LABELS[role]}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="toggle-row">
          <label>
            <input
              type="checkbox"
              checked={draft.requireQualification}
              onChange={(event) =>
                setDraft({ ...draft, requireQualification: event.target.checked })
              }
            />
            <span>
              <strong>强制资质与有效期校验</strong>
              <small>关闭后批准与豁免不再校验等级资质，建议仅用于非安全或过渡阶段。</small>
            </span>
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.requireTrace}
              onChange={(event) => setDraft({ ...draft, requireTrace: event.target.checked })}
            />
            <span>
              <strong>强制需求—测试追溯</strong>
              <small>每条需求必须绑定至少一个测试用例，否则阻止合并。</small>
            </span>
          </label>
        </div>
        <fieldset className="choice-fieldset">
          <legend>覆盖率阈值（0 表示不要求）</legend>
          <div className="form-grid three">
            {(
              [
                ['lineCoverage', '行覆盖率 %'],
                ['branchCoverage', '分支覆盖率 %'],
                ['mcdcCoverage', 'MC/DC %'],
              ] as const
            ).map(([key, label]) => (
              <label className="field" key={key}>
                <span>{label}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={0.1}
                  value={draft[key]}
                  onChange={(event) =>
                    setDraft({ ...draft, [key]: Number(event.target.value) || 0 })
                  }
                />
              </label>
            ))}
          </div>
        </fieldset>
        <div className="form-grid">
          <label className="field">
            <span>响应 SLA（小时）</span>
            <input
              type="number"
              min={1}
              value={draft.slaResponseHours}
              onChange={(event) =>
                setDraft({ ...draft, slaResponseHours: Number(event.target.value) || 1 })
              }
            />
          </label>
          <label className="field">
            <span>总 SLA（小时）</span>
            <input
              type="number"
              min={1}
              value={draft.slaTotalHours}
              onChange={(event) =>
                setDraft({ ...draft, slaTotalHours: Number(event.target.value) || 1 })
              }
            />
          </label>
        </div>
        <label className="field">
          <span>规则集 / 工具配置说明</span>
          <input
            value={draft.ruleProfile}
            onChange={(event) => setDraft({ ...draft, ruleProfile: event.target.value })}
            placeholder="MISRA C:2012 + 内部嵌入式规则"
          />
          <small>策略变更会重新计算现有评审的阻塞项，但不会伪造任何工具结果。</small>
        </label>
        {error && <div className="form-error">{error}</div>}
        <div className="info-banner">
          <GitBranch size={16} />
          <span>
            参考：{draft.level} 当前要求 {draft.requiredRoles.length} 种评审角色与最少{' '}
            {draft.minApprovers} 人批准。
          </span>
        </div>
      </form>
    </Modal>
  )
}
