import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  RefreshCw,
  ScrollText,
  ShieldCheck,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, errorMessage } from '../api'
import type { AuditEvent, ExemptionLedgerItem, User } from '../types'
import {
  Button,
  EmptyState,
  LoadingBlock,
  PageHeading,
  Pill,
  formatDateTime,
  useNotify,
} from './ui'

export default function AuditView({ currentUser }: { currentUser: User }) {
  const notify = useNotify()
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [exemptions, setExemptions] = useState<ExemptionLedgerItem[]>([])
  const [chain, setChain] = useState<{ valid: boolean; count: number; brokenAt: number | null } | null>(
    null,
  )
  const [tab, setTab] = useState<'events' | 'exemptions'>('events')
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')

  const load = async () => {
    setLoading(true)
    try {
      const [auditData, exemptionData] = await Promise.all([
        api<{
          events: AuditEvent[]
          chain: { valid: boolean; count: number; brokenAt: number | null }
        }>('/api/audit?limit=500'),
        api<{ exemptions: ExemptionLedgerItem[] }>('/api/exemptions'),
      ])
      setEvents(auditData.events)
      setChain(auditData.chain)
      setExemptions(exemptionData.exemptions)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const needle = query.trim().toLowerCase()
  const filteredEvents = events.filter((event) =>
    !needle
      ? true
      : [event.actor, event.action, event.entityType, event.entityId, JSON.stringify(event.detail)]
          .join(' ')
          .toLowerCase()
          .includes(needle),
  )
  const filteredExemptions = exemptions.filter((item) =>
    !needle
      ? true
      : [item.reviewTitle, item.ruleId, item.filePath, item.reason, item.approver]
          .join(' ')
          .toLowerCase()
          .includes(needle),
  )
  const activeExemptions = exemptions.filter((item) => item.active).length
  const expiringSoon = exemptions.filter(
    (item) =>
      item.active &&
      new Date(item.expiresAt).getTime() - Date.now() < 14 * 86400000,
  ).length

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="AUDIT · HASH CHAIN · EXEMPTIONS"
        title="审计与豁免"
        description="所有会改变评审状态的数据和关键配置修改都追加到数据库哈希链；这里展示真实记录与验链结果。"
        actions={
          <Button variant="secondary" icon={RefreshCw} onClick={() => void load()}>
            刷新并重新验链
          </Button>
        }
      />

      <section className="audit-integrity-grid">
        <article className={chain?.valid === false ? 'surface integrity-card invalid' : 'surface integrity-card'}>
          <span className="integrity-icon">
            {chain?.valid === false ? <AlertTriangle size={23} /> : <ShieldCheck size={23} />}
          </span>
          <div>
            <span className="eyebrow">HASH CHAIN STATUS</span>
            <h2>{chain?.valid === false ? '哈希链校验失败' : '哈希链连续且完整'}</h2>
            <p>
              {chain?.valid === false
                ? `第 ${chain.brokenAt} 条记录的摘要与前序不一致，需要立即调查数据文件。`
                : '逐条重算 SHA-256 并与前序摘要比对。任何补录只能追加新事件，不能覆盖旧记录。'}
            </p>
          </div>
          <div className="integrity-metrics">
            <div>
              <span>事件总数</span>
              <strong>{chain?.count ?? events.length}</strong>
            </div>
            <div>
              <span>当前展示</span>
              <strong>{events.length}</strong>
            </div>
          </div>
        </article>
      </section>

      <div className="tab-toolbar surface">
        <div className="segmented">
          <button
            type="button"
            className={tab === 'events' ? 'active' : ''}
            onClick={() => setTab('events')}
          >
            <ScrollText size={14} /> 审计事件 <span>{events.length}</span>
          </button>
          <button
            type="button"
            className={tab === 'exemptions' ? 'active' : ''}
            onClick={() => setTab('exemptions')}
          >
            <ShieldCheck size={14} /> 偏差与豁免 <span>{exemptions.length}</span>
          </button>
        </div>
        <label className="search-box">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tab === 'events' ? '搜索操作人、动作或对象' : '搜索评审、规则、理由或审批人'}
            aria-label="搜索审计与豁免"
          />
        </label>
      </div>

      {loading ? (
        <LoadingBlock />
      ) : tab === 'events' ? (
        <section className="surface table-panel">
          <header className="panel-head padded">
            <div>
              <span className="eyebrow">APPEND-ONLY EVENT LOG</span>
              <h2>事件记录</h2>
            </div>
            <span className="number-chip">{filteredEvents.length}</span>
          </header>
          {filteredEvents.length === 0 ? (
            <EmptyState
              icon={ScrollText}
              title="暂无匹配事件"
              description={events.length ? '调整搜索词后重试。' : '初始化后，任何操作都会写入审计链。'}
            />
          ) : (
            <div className="table-scroll">
              <table className="data-table audit-global-table">
                <thead>
                  <tr>
                    <th>时间 / ID</th>
                    <th>操作人</th>
                    <th>动作</th>
                    <th>对象</th>
                    <th>详情</th>
                    <th>记录摘要</th>
                    <th>前序摘要</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEvents.map((event) => (
                    <tr key={event.id}>
                      <td>
                        <div className="stacked-cell">
                          <strong>{formatDateTime(event.ts)}</strong>
                          <small>#{event.id}</small>
                        </div>
                      </td>
                      <td>{event.actor}</td>
                      <td>
                        <code>{event.action}</code>
                      </td>
                      <td>
                        {event.entityType} #{event.entityId}
                      </td>
                      <td className="audit-detail">
                        {event.detail ? JSON.stringify(event.detail) : '—'}
                      </td>
                      <td className="mono hash-cell">{event.hash.slice(0, 18)}…</td>
                      <td className="mono hash-cell">{event.prevHash.slice(0, 18)}…</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section className="surface table-panel">
          <header className="panel-head padded">
            <div>
              <span className="eyebrow">EXEMPTION REGISTER</span>
              <h2>规则豁免台账</h2>
              <p>豁免只覆盖对应指纹的强制发现；过期后自动失效并重新阻塞。</p>
            </div>
            <div className="exemption-summary">
              <Pill tone="green">{activeExemptions} 项有效</Pill>
              <Pill tone={expiringSoon ? 'amber' : 'neutral'}>{expiringSoon} 项 14 天内到期</Pill>
              {currentUser.roles.includes('fse') && (
                <span className="subtle-note">你可以在具体评审的门禁页审批新豁免</span>
              )}
            </div>
          </header>
          {filteredExemptions.length === 0 ? (
            <EmptyState
              icon={ShieldCheck}
              title="暂无规则豁免"
              description="当功能安全工程师在某条评审中批准强制发现豁免后，记录会出现在这里。"
            />
          ) : (
            <div className="table-scroll">
              <table className="data-table exemption-global-table">
                <thead>
                  <tr>
                    <th>评审</th>
                    <th>规则 / 位置</th>
                    <th>豁免理由</th>
                    <th>审批人</th>
                    <th>批准时间</th>
                    <th>有效期至</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredExemptions.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <strong>{item.reviewTitle}</strong>
                        <small className="block muted">评审 #{item.reviewId}</small>
                      </td>
                      <td>
                        <code>{item.ruleId}</code>
                        <small className="block muted">
                          {item.filePath}:{item.line}
                        </small>
                      </td>
                      <td className="reason-cell">{item.reason}</td>
                      <td>{item.approver}</td>
                      <td>{formatDateTime(item.approvedAt)}</td>
                      <td>
                        <Pill tone={item.active ? 'green' : 'red'}>
                          {formatDateTime(item.expiresAt)}
                        </Pill>
                      </td>
                      <td>
                        <Pill tone={item.active ? 'green' : 'red'}>
                          {item.active ? '有效' : '已过期'}
                        </Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section className="surface info-panel">
        <div className="info-banner">
          <Clock3 size={16} />
          <span>
            验链接口每次都会读取全部 audit_log 重算摘要；当前时间只作为响应生成时间，不参与记录本身。
          </span>
        </div>
      </section>
    </div>
  )
}
