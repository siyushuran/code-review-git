import {
  Activity,
  BarChart3,
  BookOpen,
  Cpu,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  LibraryBig,
  LogOut,
  Menu,
  ScrollText,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { api, errorMessage } from '../api'
import type { AuthStatus, User } from '../types'
import AuthView from './AuthView'
import AuditView from './AuditView'
import InsightsView from './InsightsView'
import GitLabDetail from './GitLabDetail'
import GitLabView from './GitLabView'
import PoliciesView from './PoliciesView'
import ProjectsView from './ProjectsView'
import ReviewsView from './ReviewsView'
import ReviewDetail from './ReviewDetail'
import TeamView from './TeamView'
import Workbench from './Workbench'
import { Avatar, Button, IconButton, LoadingBlock, ToastProvider, cn, useNotify } from './ui'

export type PageId =
  | 'workbench'
  | 'gitlab'
  | 'reviews'
  | 'projects'
  | 'team'
  | 'policies'
  | 'audit'
  | 'insights'

interface RouteState {
  page: PageId
  reviewId?: number
}

const NAV: Array<{ id: PageId; label: string; icon: typeof Activity }> = [
  { id: 'workbench', label: '评审工作台', icon: Activity },
  { id: 'gitlab', label: 'GitLab 评审', icon: GitMerge },
  { id: 'reviews', label: '评审请求', icon: GitPullRequest },
  { id: 'projects', label: '项目与门禁', icon: FolderGit2 },
  { id: 'team', label: '团队与资质', icon: Users },
  { id: 'policies', label: '安全策略', icon: ShieldCheck },
  { id: 'audit', label: '审计与豁免', icon: ScrollText },
  { id: 'insights', label: '质量洞察', icon: BarChart3 },
]

const PAGE_TITLES: Record<PageId, string> = {
  workbench: '评审工作台',
  gitlab: 'GitLab 评审',
  reviews: '评审请求',
  projects: '项目与门禁',
  team: '团队与资质',
  policies: '安全策略',
  audit: '审计与豁免',
  insights: '质量洞察',
}

function parseRoute(): RouteState {
  const hash = window.location.hash.replace(/^#\/?/, '')
  const [pagePart, idPart] = hash.split('/')
  if (pagePart === 'reviews' && idPart && /^\d+$/.test(idPart)) {
    return { page: 'reviews', reviewId: Number(idPart) }
  }
  if (pagePart === 'gitlab' && idPart && /^\d+$/.test(idPart)) {
    return { page: 'gitlab', reviewId: Number(idPart) }
  }
  if (NAV.some((item) => item.id === pagePart)) {
    return { page: pagePart as PageId }
  }
  return { page: 'workbench' }
}

function navigate(page: PageId, reviewId?: number) {
  window.location.hash = reviewId ? `#/${page}/${reviewId}` : `#/${page}`
}

export default function RealApp() {
  const [status, setStatus] = useState<AuthStatus | null>(null)
  const [startupError, setStartupError] = useState('')

  const loadStatus = async () => {
    try {
      const result = await api<AuthStatus>('/api/auth/status')
      setStatus(result)
      setStartupError('')
    } catch (error) {
      setStartupError(errorMessage(error))
    }
  }

  useEffect(() => {
    void loadStatus()
    const unauthorized = () => {
      setStatus((current) => (current ? { ...current, user: null } : current))
    }
    window.addEventListener('stackgate:unauthorized', unauthorized)
    return () => window.removeEventListener('stackgate:unauthorized', unauthorized)
  }, [])

  if (!status) {
    return (
      <div className="startup-screen">
        {startupError ? (
          <div className="fatal-card">
            <strong>无法连接后端服务</strong>
            <p>{startupError}</p>
            <Button variant="primary" onClick={() => void loadStatus()}>
              重试连接
            </Button>
            <code>请确认已通过 npm run dev 或 npm start 启动服务</code>
          </div>
        ) : (
          <LoadingBlock label="正在连接 StackGate 本地服务…" />
        )}
      </div>
    )
  }

  return (
    <ToastProvider>
      {!status.user ? (
        <AuthView
          initialized={status.initialized}
          onAuthenticated={(user) => {
            navigate('workbench')
            void loadStatus().then(() => setStatus((current) => (current ? { ...current, user } : current)))
          }}
        />
      ) : (
        <Shell user={status.user} onLoggedOut={() => setStatus({ ...status, user: null })} />
      )}
    </ToastProvider>
  )
}

function Shell({ user, onLoggedOut }: { user: User; onLoggedOut: () => void }) {
  const notify = useNotify()
  const [route, setRoute] = useState<RouteState>(() => parseRoute())
  const [mobileOpen, setMobileOpen] = useState(false)

  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute())
      setMobileOpen(false)
      window.scrollTo({ top: 0 })
    }
    window.addEventListener('hashchange', onChange)
    if (!window.location.hash) window.history.replaceState(null, '', '#/workbench')
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  const go = (page: PageId, reviewId?: number) => {
    navigate(page, reviewId)
    setMobileOpen(false)
  }

  const logout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' })
      notify('已安全退出', 'info')
      onLoggedOut()
      navigate('workbench')
    } catch (error) {
      notify(errorMessage(error), 'danger')
    }
  }

  const page = (() => {
    if (route.page === 'reviews' && route.reviewId) {
      return (
        <ReviewDetail
          key={route.reviewId}
          reviewId={route.reviewId}
          currentUser={user}
          navigate={go}
        />
      )
    }
    if (route.page === 'gitlab' && route.reviewId) {
      return (
        <GitLabDetail
          key={`gitlab-${route.reviewId}`}
          mrId={route.reviewId}
          currentUser={user}
          navigate={go}
        />
      )
    }
    const shared = { currentUser: user, navigate: go }
    const views: Record<PageId, ReactNode> = {
      workbench: <Workbench {...shared} />,
      gitlab: <GitLabView currentUser={user} navigate={go} />,
      reviews: <ReviewsView {...shared} />,
      projects: <ProjectsView {...shared} />,
      team: <TeamView currentUser={user} />,
      policies: <PoliciesView currentUser={user} />,
      audit: <AuditView currentUser={user} />,
      insights: <InsightsView />,
    }
    return views[route.page]
  })()

  return (
    <div className="app-frame">
      <aside className={cn('sidebar', mobileOpen && 'open')}>
        <button type="button" className="brand" onClick={() => go('workbench')}>
          <span className="brand-mark">
            <Cpu size={20} />
          </span>
          <span>
            <strong>栈衡</strong>
            <small>STACKGATE</small>
          </span>
        </button>
        <div className="workspace-card">
          <span className="workspace-icon">G9</span>
          <div>
            <strong>本地工作区</strong>
            <small>SQLite · GitLab / Git 数据</small>
          </div>
          <span className="live-dot" title="本地 API 已连接" />
        </div>
        <button
          type="button"
          className="sidebar-close"
          aria-label="关闭导航"
          onClick={() => setMobileOpen(false)}
        >
          <X size={18} />
        </button>
        <nav className="nav-list" aria-label="主导航">
          <span className="nav-caption">评审与治理</span>
          {NAV.slice(0, 7).map((item) => {
            const Icon = item.icon
            const active =
              route.page === item.id ||
              (route.page === 'reviews' && item.id === 'reviews' && Boolean(route.reviewId))
            return (
              <button
                type="button"
                key={item.id}
                className={cn('nav-item', active && 'active')}
                aria-current={active ? 'page' : undefined}
                onClick={() => go(item.id)}
              >
                <Icon size={17} />
                <span>{item.label}</span>
              </button>
            )
          })}
          <span className="nav-caption nav-caption-spaced">分析与文档</span>
          {NAV.slice(7).map((item) => {
            const Icon = item.icon
            return (
              <button
                type="button"
                key={item.id}
                className={cn('nav-item', route.page === item.id && 'active')}
                onClick={() => go(item.id)}
              >
                <Icon size={17} />
                <span>{item.label}</span>
              </button>
            )
          })}
        </nav>
        <div className="sidebar-foot">
          <div className="server-card">
            <span className="live-dot" />
            <div>
              <strong>后端服务在线</strong>
              <small>数据仅在当前机器/内网保存</small>
            </div>
          </div>
          <div className="user-card">
            <Avatar name={user.displayName} size={34} />
            <div>
              <strong>{user.displayName}</strong>
              <small>{user.isAdmin ? '系统管理员' : user.username}</small>
            </div>
            <IconButton label="退出登录" onClick={() => void logout()}>
              <LogOut size={16} />
            </IconButton>
          </div>
        </div>
      </aside>
      {mobileOpen && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="关闭导航遮罩"
          onClick={() => setMobileOpen(false)}
        />
      )}
      <div className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <IconButton
              label="打开主导航"
              className="mobile-menu-btn"
              onClick={() => setMobileOpen(true)}
            >
              <Menu size={19} />
            </IconButton>
            <div className="breadcrumb">
              <span>本地工作区</span>
              <i>/</i>
              <button
                type="button"
                onClick={() => go(route.page === 'gitlab' ? 'gitlab' : 'reviews')}
              >
                {route.page === 'gitlab' ? 'GitLab 评审' : '评审请求'}
              </button>
              <i>/</i>
              <strong>
                {route.reviewId ? `!${route.reviewId}` : PAGE_TITLES[route.page]}
              </strong>
            </div>
          </div>
          <div className="topbar-right">
            <span className="local-mode-pill">
              <LibraryBig size={13} />
              私有部署
            </span>
            <span className="topbar-user">
              <BookOpen size={14} />
              {user.displayName}
            </span>
          </div>
        </header>
        <main className="page-area">{page}</main>
      </div>
    </div>
  )
}

export type Navigate = (page: PageId, reviewId?: number) => void
