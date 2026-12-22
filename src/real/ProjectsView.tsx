import {
  Braces,
  CheckCircle2,
  CloudDownload,
  FileCode2,
  FolderGit2,
  FolderPlus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  TerminalSquare,
  Trash2,
} from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import type { GateSettings, Project, ProjectSettings, User } from '../types'
import type { Navigate } from './RealApp'
import {
  Button,
  EmptyState,
  LoadingBlock,
  Modal,
  PageHeading,
  Pill,
  cn,
  useNotify,
} from './ui'

const GATE_LABELS: Record<string, string> = {
  static: '内部静态规则',
  build: '构建 / 交叉编译',
  test: '单元测试与覆盖率',
  scan: '外部规范扫描（SARIF）',
  resource: '资源占用（JSON）',
}

function cloneSettings(settings: ProjectSettings): ProjectSettings {
  return JSON.parse(JSON.stringify(settings)) as ProjectSettings
}

export default function ProjectsView({
  currentUser,
  navigate,
}: {
  currentUser: User
  navigate: Navigate
}) {
  const notify = useNotify()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [addOpen, setAddOpen] = useState(false)
  const [editing, setEditing] = useState<Project | null>(null)
  const [refreshId, setRefreshId] = useState<number | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const data = await api<{ projects: Project[] }>('/api/projects')
      setProjects(data.projects)
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const refresh = async (project: Project) => {
    setRefreshId(project.id)
    try {
      const result = await api<{ output: string }>(`/api/projects/${project.id}/refresh`, {
        method: 'POST',
      })
      notify(result.output || `${project.name} 仓库状态已刷新`)
      await load()
    } catch (error) {
      notify(errorMessage(error), 'danger')
    } finally {
      setRefreshId(null)
    }
  }

  return (
    <div className="page-stack">
      <PageHeading
        eyebrow="REPOSITORIES · REAL COMMANDS"
        title="项目与门禁"
        description="接入本地路径或远程 Git 仓库，并为构建、扫描、测试与资源分析配置真实可执行命令。"
        actions={
          currentUser.isAdmin ? (
            <Button variant="primary" icon={FolderPlus} onClick={() => setAddOpen(true)}>
              接入 Git 项目
            </Button>
          ) : undefined
        }
      />

      {!currentUser.isAdmin && (
        <div className="inline-warning">
          <ShieldCheck size={15} />
          项目接入与命令配置仅管理员可修改；普通成员可创建评审并执行已配置的门禁。
        </div>
      )}

      {loading ? (
        <LoadingBlock />
      ) : projects.length === 0 ? (
        <section className="surface">
          <EmptyState
            icon={FolderGit2}
            title="还没有接入项目"
            description={
              currentUser.isAdmin
                ? '接入一个真实 Git 仓库。系统会校验仓库并读取当前默认分支，不会复制代码到浏览器。'
                : '请让管理员先接入 Git 项目并配置门禁命令。'
            }
            action={
              currentUser.isAdmin ? (
                <Button variant="primary" icon={FolderPlus} onClick={() => setAddOpen(true)}>
                  接入第一个项目
                </Button>
              ) : undefined
            }
          />
        </section>
      ) : (
        <div className="project-grid">
          {projects.map((project) => (
            <article className="surface project-card" key={project.id}>
              <header>
                <span className="project-icon">
                  <FolderGit2 size={21} />
                </span>
                <div>
                  <h2>{project.name}</h2>
                  <p>{project.domain}</p>
                </div>
                <Pill tone={project.isRemoteClone ? 'steel' : 'green'}>
                  {project.isRemoteClone ? '远程镜像' : '本地仓库'}
                </Pill>
              </header>
              <code className="project-path">{project.location}</code>
              <dl className="project-meta">
                <div>
                  <dt>默认分支</dt>
                  <dd>{project.defaultBranch}</dd>
                </div>
                <div>
                  <dt>关联评审</dt>
                  <dd>{project.reviewCount}</dd>
                </div>
                <div>
                  <dt>动态内存策略</dt>
                  <dd>{project.settings.allowDynamicMemory ? '允许并告警' : '强制规则阻断'}</dd>
                </div>
              </dl>
              <div className="project-gate-list">
                {['static', 'build', 'test', 'scan', 'resource'].map((kind) => {
                  const configured =
                    kind === 'static' || Boolean(project.settings[kind as keyof ProjectSettings] && (project.settings[kind as keyof ProjectSettings] as GateSettings).command)
                  const required = project.settings.requiredGates.includes(kind)
                  return (
                    <span
                      key={kind}
                      className={cn(
                        required && 'required',
                        configured ? 'configured' : 'not-configured',
                      )}
                      title={configured ? '已配置命令' : '尚未配置命令'}
                    >
                      {kind === 'static' && <Braces size={12} />}
                      {kind === 'build' && <TerminalSquare size={12} />}
                      {kind === 'test' && <CheckCircle2 size={12} />}
                      {kind === 'scan' && <ShieldCheck size={12} />}
                      {kind === 'resource' && <FileCode2 size={12} />}
                      {GATE_LABELS[kind]}
                      {required ? ' · 必需' : ' · 可选'}
                    </span>
                  )
                })}
              </div>
              <footer>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={Settings2}
                  onClick={() => setEditing(project)}
                >
                  {currentUser.isAdmin ? '配置项目与命令' : '查看命令配置'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={CloudDownload}
                  loading={refreshId === project.id}
                  onClick={() => void refresh(project)}
                >
                  刷新仓库
                </Button>
                <button
                  type="button"
                  className="link-btn project-review-link"
                  onClick={() => navigate('reviews')}
                >
                  创建评审 →
                </button>
              </footer>
            </article>
          ))}
        </div>
      )}

      <section className="surface info-panel">
        <header className="panel-head">
          <div>
            <span className="eyebrow">HOW COMMANDS RUN</span>
            <h2>命令执行与集成约定</h2>
          </div>
        </header>
        <div className="command-doc-grid">
          <div>
            <strong>独立临时检出</strong>
            <p>
              每次门禁运行都会从项目仓库克隆一个指向评审源提交的临时检出，命令不会在您正在编辑的工作目录上执行。
            </p>
          </div>
          <div>
            <strong>外部扫描 SARIF</strong>
            <p>
              配置扫描命令和相对 <code>sarifPath</code>。工具生成 SARIF 2.1 文件后，结果会按规则/文件/行号入库，error 视为强制发现。
            </p>
          </div>
          <div>
            <strong>覆盖率与资源 JSON</strong>
            <p>
              Cobertura XML 或 JSON <code>{'{line, branch, mcdc}'}</code> 用于覆盖率；资源 JSON 使用{' '}
              <code>{'{flashBytes, ramBytes, stackBytes, heapBytes}'}</code>。缺指标不会被当作通过。
            </p>
          </div>
        </div>
      </section>

      <AddProjectModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreated={(project) => {
          setProjects((current) => [project, ...current])
          setAddOpen(false)
          setEditing(project)
          notify('Git 项目已接入，下一步配置真实门禁命令')
        }}
      />
      <ProjectSettingsModal
        project={editing}
        canEdit={currentUser.isAdmin}
        onClose={() => setEditing(null)}
        onSaved={(project) => {
          setProjects((current) => current.map((item) => (item.id === project.id ? project : item)))
          setEditing(project)
          notify('项目命令与门禁配置已保存')
        }}
      />
    </div>
  )
}

function AddProjectModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: (project: Project) => void
}) {
  const [name, setName] = useState('')
  const [domain, setDomain] = useState('硬件驱动层')
  const [sourceType, setSourceType] = useState<'local' | 'remote'>('local')
  const [location, setLocation] = useState('')
  const [defaultBranch, setDefaultBranch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setName('')
    setDomain('硬件驱动层')
    setSourceType('local')
    setLocation('')
    setDefaultBranch('')
    setError('')
  }, [open])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const data = await api<{ project: Project }>('/api/projects', {
        method: 'POST',
        json: {
          name,
          domain,
          defaultBranch: defaultBranch.trim() || undefined,
          ...(sourceType === 'local' ? { localPath: location } : { remoteUrl: location }),
        },
      })
      onCreated(data.project)
    } catch (submitError) {
      setError(errorMessage(submitError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="接入真实 Git 仓库"
      subtitle="本地路径要求后端进程可读；远程地址会由服务器执行 git clone --bare 建立镜像。"
      size="md"
      footer={
        <div className="modal-actions full-right">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" icon={FolderPlus} type="submit" form="add-project-form" loading={busy}>
            校验并接入
          </Button>
        </div>
      }
    >
      <form id="add-project-form" className="form-stack" onSubmit={submit}>
        <label className="field">
          <span>项目名称</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="GC9005 主控固件"
            required
          />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>代码域</span>
            <input value={domain} onChange={(event) => setDomain(event.target.value)} required />
          </label>
          <label className="field">
            <span>默认目标分支（可选）</span>
            <input
              value={defaultBranch}
              onChange={(event) => setDefaultBranch(event.target.value)}
              placeholder="留空自动识别 main / master"
            />
          </label>
        </div>
        <div className="segmented wide">
          <button
            type="button"
            className={sourceType === 'local' ? 'active' : ''}
            onClick={() => setSourceType('local')}
          >
            本地 Git 仓库路径
          </button>
          <button
            type="button"
            className={sourceType === 'remote' ? 'active' : ''}
            onClick={() => setSourceType('remote')}
          >
            远程克隆到服务端
          </button>
        </div>
        <label className="field">
          <span>{sourceType === 'local' ? '本地仓库绝对路径' : 'Git 远程地址'}</span>
          <input
            value={location}
            onChange={(event) => setLocation(event.target.value)}
            placeholder={
              sourceType === 'local'
                ? 'E:\\CodeLib\\D2503\\firmware'
                : 'https://git.example.local/firmware/app.git 或 git@host:app.git'
            }
            className="mono-input"
            required
          />
          <small>
            {sourceType === 'local'
              ? '后端用 git -C 路径 rev-parse 验证，不会向该仓库写入提交。'
              : '支持 http(s)、ssh、git@ 和 file://；克隆可能需要配置本机 SSH key / 凭据。'}
          </small>
        </label>
        {error && <div className="form-error">{error}</div>}
      </form>
    </Modal>
  )
}

function ProjectSettingsModal({
  project,
  canEdit,
  onClose,
  onSaved,
}: {
  project: Project | null
  canEdit: boolean
  onClose: () => void
  onSaved: (project: Project) => void
}) {
  const [name, setName] = useState('')
  const [domain, setDomain] = useState('')
  const [defaultBranch, setDefaultBranch] = useState('')
  const [settings, setSettings] = useState<ProjectSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!project) return
    setName(project.name)
    setDomain(project.domain)
    setDefaultBranch(project.defaultBranch)
    setSettings(cloneSettings(project.settings))
    setError('')
  }, [project])

  if (!project || !settings) return null

  const updateSettings = (updater: (draft: ProjectSettings) => void) => {
    const draft = cloneSettings(settings)
    updater(draft)
    setSettings(draft)
  }
  const updateGate = (kind: 'build' | 'test' | 'scan' | 'resource', patch: Partial<GateSettings>) => {
    updateSettings((draft) => {
      draft[kind] = { ...draft[kind], ...patch }
    })
  }
  const toggleRequired = (kind: string) => {
    updateSettings((draft) => {
      if (kind === 'static') return
      draft.requiredGates = draft.requiredGates.includes(kind)
        ? draft.requiredGates.filter((item) => item !== kind)
        : [...draft.requiredGates, kind]
    })
  }

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!canEdit) return
    setBusy(true)
    setError('')
    try {
      const data = await api<{ project: Project }>(`/api/projects/${project.id}`, {
        method: 'PUT',
        json: { name, domain, defaultBranch, settings },
      })
      onSaved(data.project)
    } catch (saveError) {
      setError(errorMessage(saveError))
    } finally {
      setBusy(false)
    }
  }

  const inputDisabled = !canEdit
  return (
    <Modal
      open={Boolean(project)}
      onClose={onClose}
      title={`项目与门禁 · ${project.name}`}
      subtitle={project.location}
      size="lg"
      footer={
        <>
          <span className="modal-note">
            <ShieldCheck size={14} />
            命令仅在临时检出的评审源提交中运行
          </span>
          <div className="modal-actions">
            <Button variant="ghost" onClick={onClose}>
              关闭
            </Button>
            {canEdit && (
              <Button
                variant="primary"
                type="submit"
                form="project-settings-form"
                loading={busy}
              >
                保存项目与门禁设置
              </Button>
            )}
          </div>
        </>
      }
    >
      <form id="project-settings-form" className="form-stack settings-form" onSubmit={save}>
        <section className="settings-section">
          <h3>项目信息</h3>
          <div className="form-grid three">
            <label className="field">
              <span>项目名称</span>
              <input value={name} disabled={inputDisabled} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="field">
              <span>代码域</span>
              <input value={domain} disabled={inputDisabled} onChange={(e) => setDomain(e.target.value)} />
            </label>
            <label className="field">
              <span>默认目标分支</span>
              <input
                value={defaultBranch}
                disabled={inputDisabled}
                onChange={(e) => setDefaultBranch(e.target.value)}
              />
            </label>
          </div>
        </section>

        <section className="settings-section">
          <h3>必需门禁开关</h3>
          <p className="section-hint">
            内部静态规则始终必需；其他门禁可设为必需或仅保留手动运行结果。
          </p>
          <div className="checkbox-grid">
            {['static', 'build', 'test', 'scan', 'resource'].map((kind) => (
              <label className={cn('check-card', settings.requiredGates.includes(kind) && 'checked')} key={kind}>
                <input
                  type="checkbox"
                  checked={settings.requiredGates.includes(kind)}
                  disabled={inputDisabled || kind === 'static'}
                  onChange={() => toggleRequired(kind)}
                />
                <span>
                  <strong>{GATE_LABELS[kind]}</strong>
                  <small>
                    {kind === 'static'
                      ? '始终运行，检查变更行中的高风险 API/动态内存/TODO'
                      : settings.requiredGates.includes(kind)
                        ? '缺失或失败将阻止合并'
                        : '可手动运行，不阻止合并'}
                  </small>
                </span>
              </label>
            ))}
          </div>
          <div className="inline-check-row">
            <label>
              <input
                type="checkbox"
                checked={settings.allowDynamicMemory}
                disabled={inputDisabled}
                onChange={(event) =>
                  updateSettings((draft) => {
                    draft.allowDynamicMemory = event.target.checked
                  })
                }
              />
              允许动态内存（SG-DYNAMIC-MEMORY 降级为建议项）
            </label>
          </div>
        </section>

        <CommandSection
          title="交叉编译 / 构建门禁"
          hint="退出码必须为 0；可配置产物 glob，通过后复制到服务端归档并计算 SHA-256。"
          icon={TerminalSquare}
          command={settings.build.command}
          timeout={settings.build.timeoutSec}
          disabled={inputDisabled}
          onCommand={(command) => updateGate('build', { command })}
          onTimeout={(timeoutSec) => updateGate('build', { timeoutSec })}
        >
          <label className="field">
            <span>产物路径 / glob（每行一个）</span>
            <textarea
              rows={2}
              className="mono-input"
              disabled={inputDisabled}
              value={(settings.build.artifacts || []).join('\n')}
              onChange={(event) =>
                updateGate('build', {
                  artifacts: event.target.value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
                })
              }
              placeholder={'build/*.elf\nbuild/*.bin\nbuild/*.map'}
            />
          </label>
        </CommandSection>

        <CommandSection
          title="外部规范扫描（SARIF 2.1）"
          hint="例如 Helix QAC、clang-tidy 或 cppcheck 的包装脚本。配置相对工作区的 SARIF 输出路径后，系统解析发现并执行豁免流程。"
          icon={ShieldCheck}
          command={settings.scan.command}
          timeout={settings.scan.timeoutSec}
          disabled={inputDisabled}
          onCommand={(command) => updateGate('scan', { command })}
          onTimeout={(timeoutSec) => updateGate('scan', { timeoutSec })}
        >
          <label className="field">
            <span>SARIF 报告相对路径</span>
            <input
              className="mono-input"
              disabled={inputDisabled}
              value={settings.scan.sarifPath || ''}
              onChange={(event) => updateGate('scan', { sarifPath: event.target.value })}
              placeholder="reports/scan.sarif"
            />
          </label>
        </CommandSection>

        <CommandSection
          title="单元测试与覆盖率"
          hint="测试退出码必须为 0。策略启用覆盖率阈值时，必须找到报告且包含所需指标；支持 Cobertura XML 与 JSON。"
          icon={CheckCircle2}
          command={settings.test.command}
          timeout={settings.test.timeoutSec}
          disabled={inputDisabled}
          onCommand={(command) => updateGate('test', { command })}
          onTimeout={(timeoutSec) => updateGate('test', { timeoutSec })}
        >
          <label className="field">
            <span>覆盖率报告相对路径</span>
            <input
              className="mono-input"
              disabled={inputDisabled}
              value={settings.test.coveragePath || ''}
              onChange={(event) => updateGate('test', { coveragePath: event.target.value })}
              placeholder="reports/coverage.xml 或 reports/coverage.json"
            />
          </label>
        </CommandSection>

        <CommandSection
          title="资源占用分析"
          hint="命令输出 metrics JSON（flashBytes / ramBytes / stackBytes / heapBytes），与预算逐项比较。"
          icon={FileCode2}
          command={settings.resource.command}
          timeout={settings.resource.timeoutSec}
          disabled={inputDisabled}
          onCommand={(command) => updateGate('resource', { command })}
          onTimeout={(timeoutSec) => updateGate('resource', { timeoutSec })}
        >
          <label className="field">
            <span>Metrics JSON 相对路径</span>
            <input
              className="mono-input"
              disabled={inputDisabled}
              value={settings.resource.metricsPath || ''}
              onChange={(event) => updateGate('resource', { metricsPath: event.target.value })}
              placeholder="reports/resources.json"
            />
          </label>
          <div className="form-grid three">
            {(
              [
                ['flashBudgetBytes', 'Flash 预算（bytes）'],
                ['ramBudgetBytes', 'RAM 预算（bytes）'],
                ['stackBudgetBytes', '最大栈预算（bytes）'],
              ] as const
            ).map(([key, label]) => (
              <label className="field" key={key}>
                <span>{label}</span>
                <input
                  type="number"
                  min={0}
                  disabled={inputDisabled}
                  value={settings.resource[key] ?? ''}
                  onChange={(event) =>
                    updateGate('resource', {
                      [key]: event.target.value ? Number(event.target.value) : null,
                    })
                  }
                  placeholder="留空表示不检查"
                />
              </label>
            ))}
          </div>
        </CommandSection>

        <section className="settings-section">
          <h3>禁用内置规则（可选）</h3>
          <label className="field">
            <span>规则 ID 逗号分隔</span>
            <input
              className="mono-input"
              disabled={inputDisabled}
              value={settings.disabledRules.join(', ')}
              onChange={(event) =>
                updateSettings((draft) => {
                  draft.disabledRules = event.target.value.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean)
                })
              }
              placeholder="SG-PENDING-MARKER"
            />
          </label>
        </section>
        {error && <div className="form-error">{error}</div>}
      </form>
    </Modal>
  )
}

function CommandSection({
  title,
  hint,
  icon: Icon,
  command,
  timeout,
  disabled,
  onCommand,
  onTimeout,
  children,
}: {
  title: string
  hint: string
  icon: typeof TerminalSquare
  command: string
  timeout: number
  disabled: boolean
  onCommand: (value: string) => void
  onTimeout: (value: number) => void
  children: React.ReactNode
}) {
  return (
    <section className="settings-section">
      <h3>
        <Icon size={15} /> {title}
      </h3>
      <p className="section-hint">{hint}</p>
      <div className="command-row">
        <label className="field">
          <span>执行命令</span>
          <textarea
            rows={2}
            className="mono-input"
            disabled={disabled}
            value={command}
            onChange={(event) => onCommand(event.target.value)}
            placeholder="留空表示尚未配置"
          />
        </label>
        <label className="field timeout-field">
          <span>超时（秒）</span>
          <input
            type="number"
            min={10}
            max={3600}
            disabled={disabled}
            value={timeout}
            onChange={(event) => onTimeout(Number(event.target.value) || 300)}
          />
        </label>
      </div>
      <div className="form-grid">{children}</div>
    </section>
  )
}
