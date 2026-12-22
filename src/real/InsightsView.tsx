import {
  Activity,
  BarChart3,
  Clock3,
  Database,
  Gauge,
  ShieldAlert,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, errorMessage } from '../api'
import type { MetricsResponse } from '../types'
import {
  Avatar,
  EmptyState,
  LoadingBlock,
  PageHeading,
  Pill,
  formatBytes,
  formatDateTime,
  useNotify,
} from './ui'

export default function InsightsView() {
  const notify = useNotify()
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    api<MetricsResponse>('/api/metrics')
      .then(setMetrics)
      .catch((error) => notify(errorMessage(error), 'danger'))
      .finally(() => setLoading(false))
  }, [notify])

  if (loading || !metrics) return <LoadingBlock label="正在聚合数据库中的真实质量数据…" />
  const { summary, trend, bySafety, byStatus, byGateKind, team, latestResource } = metrics
  const maxTrend = Math.max(1, ...trend.map((item) => item.count))
  const statusEntries = Object.entries(byStatus)
  const safetyEntries = Object.entries(bySafety)
  const safetyMax = Math.max(1, ...safetyEntries.map(([, count]) => count))
  const statusTotal = Math.max(1, statusEntries.reduce((sum, [, count]) => sum + count, 0))

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="METRICS · COMPUTED FROM DATABASE"
        title="质量洞察"
        description="以下指标全部从当前 SQLite 的评审、评审人、门禁运行、扫描发现和豁免记录实时计算。"
      />

      <section className="metric-grid">
        <article className="metric-card surface">
          <span className="metric-icon tone-teal">
            <BarChart3 size={18} />
          </span>
          <div>
            <span>评审总数</span>
            <strong>{summary.totalReviews}</strong>
            <small>{summary.openReviews} 项尚未可合并</small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-green">
            <ShieldCheck size={18} />
          </span>
          <div>
            <span>可合并比例</span>
            <strong>
              {summary.totalReviews
                ? Math.round((summary.mergeable / summary.totalReviews) * 100)
                : 0}
              %
            </strong>
            <small>{summary.mergeable} / {summary.totalReviews} 项满足全部前置条件</small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-amber">
            <Clock3 size={18} />
          </span>
          <div>
            <span>首次评审响应</span>
            <strong>
              {summary.avgFirstDecisionHours === null
                ? '—'
                : `${summary.avgFirstDecisionHours}h`}
            </strong>
            <small>从创建到首条实际决定</small>
          </div>
        </article>
        <article className="metric-card surface">
          <span className="metric-icon tone-red">
            <ShieldAlert size={18} />
          </span>
          <div>
            <span>未处理强制发现</span>
            <strong>{summary.blockingFindings}</strong>
            <small>{summary.activeExemptions} 项有效豁免 · {summary.advisoryFindings} 项建议</small>
          </div>
        </article>
      </section>

      {summary.totalReviews === 0 ? (
        <section className="surface">
          <EmptyState
            icon={Database}
            title="暂无质量数据"
            description="创建并运行第一条真实评审后，这里会开始显示门禁通过率、处理时效与资源证据。"
          />
        </section>
      ) : (
        <>
          <div className="insights-grid">
            <section className="surface panel">
              <header className="panel-head">
                <div>
                  <span className="eyebrow">14-DAY CREATED</span>
                  <h2>评审创建趋势</h2>
                  <p>按 UTC 日期统计实际写入的评审请求</p>
                </div>
                <Activity size={18} className="subtle-icon" />
              </header>
              <div className="trend-chart" aria-label="最近 14 天评审创建数量">
                {trend.map((item) => (
                  <div className="trend-column" key={item.date} title={`${item.date}：${item.count} 项`}>
                    <span className="trend-value">{item.count || ''}</span>
                    <div>
                      <i style={{ height: `${Math.max(item.count ? 8 : 2, (item.count / maxTrend) * 100)}%` }} />
                    </div>
                    <small>{item.date.slice(5)}</small>
                  </div>
                ))}
              </div>
            </section>
            <section className="surface panel">
              <header className="panel-head">
                <div>
                  <span className="eyebrow">GATE KINDS</span>
                  <h2>门禁通过情况</h2>
                  <p>只统计实际执行结束的 passed / failed 结果</p>
                </div>
                <span className="number-chip">
                  {summary.gatePassRate === null ? '—' : `${summary.gatePassRate}%`}
                </span>
              </header>
              <div className="gate-overview-list">
                {byGateKind.map((gate) => {
                  const rate = gate.total ? Math.round((gate.passed / gate.total) * 100) : 0
                  return (
                    <div className="gate-overview-row" key={gate.kind}>
                      <div>
                        <strong>{gate.label}</strong>
                        <small>{gate.total ? `${gate.passed}/${gate.total} 次通过` : '尚无结果'}</small>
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

          <div className="insights-grid">
            <section className="surface panel">
              <header className="panel-head">
                <div>
                  <span className="eyebrow">SAFETY DISTRIBUTION</span>
                  <h2>安全等级分布</h2>
                </div>
              </header>
              <div className="distribution-list">
                {safetyEntries.map(([level, count]) => (
                  <div className="distribution-row" key={level}>
                    <span>{level}</span>
                    <div className="bar-track">
                      <i style={{ width: `${(count / safetyMax) * 100}%` }} />
                    </div>
                    <strong>{count}</strong>
                  </div>
                ))}
              </div>
              <div className="status-mix">
                {statusEntries.length === 0 ? (
                  <span className="muted">暂无状态</span>
                ) : (
                  statusEntries.map(([status, count]) => (
                    <div key={status} style={{ width: `${(count / statusTotal) * 100}%` }}>
                      <span
                        className={
                          status === '可合并'
                            ? 'mergeable'
                            : status === '阻塞'
                              ? 'blocked'
                              : 'pending'
                        }
                      />
                      <small>
                        {status} {count}
                      </small>
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="surface panel">
              <header className="panel-head">
                <div>
                  <span className="eyebrow">RESOURCE EVIDENCE</span>
                  <h2>最近一次资源分析</h2>
                  <p>来自真实通过的资源门禁 metrics JSON</p>
                </div>
                <Gauge size={18} className="subtle-icon" />
              </header>
              {latestResource ? (
                <div className="resource-snapshot-grid">
                  <div>
                    <span>Flash</span>
                    <strong>{formatBytes(latestResource.flashBytes)}</strong>
                  </div>
                  <div>
                    <span>RAM</span>
                    <strong>{formatBytes(latestResource.ramBytes)}</strong>
                  </div>
                  <div>
                    <span>最大栈</span>
                    <strong>{formatBytes(latestResource.stackBytes)}</strong>
                  </div>
                  <div>
                    <span>堆占用</span>
                    <strong>{formatBytes(latestResource.heapBytes)}</strong>
                  </div>
                  <small>记录时间：{formatDateTime(latestResource.at)}</small>
                </div>
              ) : (
                <EmptyState
                  icon={Gauge}
                  title="尚无资源分析证据"
                  description="在项目中配置资源命令、metrics JSON 与预算后运行资源门禁，结果会汇总到这里。"
                />
              )}
            </section>
          </div>

          <section className="surface table-panel">
            <header className="panel-head padded">
              <div>
                <span className="eyebrow">TEAM CAPACITY</span>
                <h2>团队负载与批准记录</h2>
                <p>当前待评审负载来自 review_reviewers，历史批准只统计状态为 approved 的真实决定。</p>
              </div>
              <Users size={18} className="subtle-icon" />
            </header>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>成员</th>
                    <th>角色</th>
                    <th>可批准等级</th>
                    <th>当前待评审</th>
                    <th>历史批准</th>
                    <th>账户状态</th>
                  </tr>
                </thead>
                <tbody>
                  {team.map((member) => (
                    <tr key={member.id}>
                      <td>
                        <div className="person-cell">
                          <Avatar name={member.displayName} size={30} />
                          <div>
                            <strong>{member.displayName}</strong>
                            <small>{member.username}</small>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="role-list">
                          {member.roles.map((role) => (
                            <span className="role-chip" key={role}>
                              {role}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td>{member.levels.join(' · ') || '—'}</td>
                      <td>
                        <Pill tone={member.load ? 'amber' : 'neutral'}>{member.load || 0}</Pill>
                      </td>
                      <td>{member.approvals || 0}</td>
                      <td>
                        <Pill tone={member.active ? 'green' : 'neutral'}>
                          {member.active ? '启用' : '停用'}
                        </Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  )
}
