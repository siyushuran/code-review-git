import {
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type { SafetyLevel } from '../types'
import { ROLE_LABELS } from '../types'

export function cn(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(' ')
}

export function Button({
  children,
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  className,
  loading,
  ...props
}: {
  children?: ReactNode
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'soft'
  size?: 'sm' | 'md'
  icon?: LucideIcon
  className?: string
  loading?: boolean
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={cn('btn', `btn-${variant}`, size === 'sm' && 'btn-sm', className)}
      disabled={props.disabled || loading}
      {...props}
    >
      {loading ? <span className="spinner spinner-dark" /> : Icon ? <Icon size={15} /> : null}
      {children && <span>{children}</span>}
    </button>
  )
}

export function IconButton({
  label,
  children,
  className,
  ...props
}: {
  label: string
  children: ReactNode
  className?: string
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'>) {
  return (
    <button
      type="button"
      className={cn('icon-btn', className)}
      aria-label={label}
      title={label}
      {...props}
    >
      {children}
    </button>
  )
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = 'md',
}: {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg'
}) {
  const titleId = useId()
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className={cn('modal', `modal-${size}`)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <IconButton label="关闭弹窗" onClick={onClose}>
            <X size={18} />
          </IconButton>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </section>
    </div>,
    document.body,
  )
}

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  const char = Array.from(name.trim())[0] || '?'
  const palette = ['#0b7668', '#3f617f', '#7c4a5e', '#8a5a16', '#4d665f', '#68527a']
  const code = Array.from(name).reduce((sum, item) => sum + item.codePointAt(0)!, 0)
  return (
    <span
      className="avatar"
      title={name}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(10, Math.round(size * 0.4)),
        background: palette[code % palette.length],
      }}
    >
      {char}
    </span>
  )
}

export function SafetyBadge({ level, compact = false }: { level: SafetyLevel | string; compact?: boolean }) {
  const tone = String(level).startsWith('ASIL')
    ? level === 'ASIL-D'
      ? 'red'
      : level === 'ASIL-C'
        ? 'amber'
        : level === 'ASIL-B'
          ? 'steel'
          : 'green'
    : String(level).startsWith('SIL')
      ? 'teal'
      : 'neutral'
  return (
    <span className={cn('safety-badge', `tone-${tone}`, compact && 'compact')}>{level}</span>
  )
}

export function Pill({
  tone = 'neutral',
  children,
  dot = false,
}: {
  tone?: 'neutral' | 'green' | 'red' | 'amber' | 'teal' | 'steel'
  children: ReactNode
  dot?: boolean
}) {
  return (
    <span className={cn('pill', `pill-${tone}`)}>
      {dot && <i />}
      {children}
    </span>
  )
}

export function ReviewStatusPill({ status }: { status: string }) {
  return (
    <Pill dot tone={status === '可合并' ? 'green' : status === '阻塞' ? 'red' : 'amber'}>
      {status}
    </Pill>
  )
}

export function GateStatusPill({ status }: { status: string }) {
  const map: Record<string, { tone: 'green' | 'red' | 'amber' | 'steel' | 'neutral'; label: string }> = {
    passed: { tone: 'green', label: '通过' },
    failed: { tone: 'red', label: '失败' },
    running: { tone: 'steel', label: '运行中' },
    not_configured: { tone: 'amber', label: '未配置' },
    not_run: { tone: 'neutral', label: '未运行' },
    missing_report: { tone: 'amber', label: '缺少报告' },
    missing_metrics: { tone: 'amber', label: '缺少指标' },
    stale: { tone: 'amber', label: '证据过期' },
  }
  const item = map[status] || { tone: 'neutral' as const, label: status }
  return <Pill tone={item.tone}>{item.label}</Pill>
}

export function RoleLabels({ roles }: { roles: string[] }) {
  return (
    <span className="role-list">
      {roles.map((role) => (
        <span className="role-chip" key={role}>
          {ROLE_LABELS[role] || role}
        </span>
      ))}
    </span>
  )
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon">
        <Icon size={24} />
      </span>
      <strong>{title}</strong>
      <p>{description}</p>
      {action}
    </div>
  )
}

export function LoadingBlock({ label = '正在加载…' }: { label?: string }) {
  return (
    <div className="loading-block" role="status">
      <span className="spinner" />
      {label}
    </div>
  )
}

type ToastTone = 'success' | 'info' | 'warning' | 'danger'
type ToastItem = { id: number; message: string; tone: ToastTone }
type Notify = (message: string, tone?: ToastTone) => void

const ToastContext = createContext<Notify>(() => {})

export function useNotify() {
  return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])
  const notify = useCallback<Notify>((message, tone = 'success') => {
    const id = Date.now() + Math.random()
    setItems((current) => [...current.slice(-3), { id, message, tone }])
    window.setTimeout(() => {
      setItems((current) => current.filter((item) => item.id !== id))
    }, 4500)
  }, [])
  return (
    <ToastContext.Provider value={notify}>
      {children}
      {createPortal(
        <div className="toast-stack" aria-live="polite">
          {items.map((item) => {
            const Icon =
              item.tone === 'success'
                ? CheckCircle2
                : item.tone === 'info'
                  ? Info
                  : AlertTriangle
            return (
              <div className={cn('toast-item', `toast-${item.tone}`)} key={item.id}>
                <Icon size={17} />
                <span>{item.message}</span>
                <IconButton
                  label="关闭通知"
                  onClick={() =>
                    setItems((current) => current.filter((entry) => entry.id !== item.id))
                  }
                >
                  <X size={14} />
                </IconButton>
              </div>
            )
          })}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  )
}

export function formatDateTime(value: string | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function shortSha(value: string | null | undefined, length = 8) {
  return value ? value.slice(0, length) : '—'
}

export function formatBytes(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(2)} MB`
}

export function formatDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${ms} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 60000).toFixed(1)} min`
}

export function formatRemaining(ms: number) {
  const absolute = Math.abs(ms)
  const hours = Math.floor(absolute / 3600000)
  const minutes = Math.floor((absolute % 3600000) / 60000)
  const label = hours > 0 ? `${hours}h ${minutes}m` : `${Math.max(1, minutes)}m`
  return ms < 0 ? `超时 ${label}` : `剩余 ${label}`
}

export function PageHeading({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string
  title: string
  description: string
  actions?: ReactNode
}) {
  return (
    <header className="page-heading">
      <div>
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions && <div className="page-heading-actions">{actions}</div>}
    </header>
  )
}
