import { AlertTriangle, Cpu, KeyRound, LogIn, ShieldCheck, UserPlus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import type { User } from '../types'
import { Button } from './ui'

export default function AuthView({
  initialized,
  onAuthenticated,
}: {
  initialized: boolean
  onAuthenticated: (user: User) => void
}) {
  const [username, setUsername] = useState(initialized ? '' : 'admin')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const isRegistering = initialized && mode === 'register'
  const needsAccountDetails = !initialized || isRegistering

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (needsAccountDetails && password !== confirmPassword) {
      setError('两次输入的密码不一致')
      return
    }
    if (password.length < 8) {
      setError('密码至少需要 8 个字符')
      return
    }
    setBusy(true)
    try {
      const response = !initialized
        ? await api<{ user: User }>('/api/auth/setup', {
            method: 'POST',
            json: { username, displayName, password },
          })
        : await api<{ user: User }>(isRegistering ? '/api/auth/register' : '/api/auth/login', {
            method: 'POST',
            json: { username, ...(isRegistering ? { displayName } : {}), password },
          })
      onAuthenticated(response.user)
    } catch (submitError) {
      setError(errorMessage(submitError))
    } finally {
      setBusy(false)
    }
  }

  const switchMode = () => {
    const next = mode === 'login' ? 'register' : 'login'
    setMode(next)
    setUsername('')
    setDisplayName('')
    setPassword('')
    setConfirmPassword('')
    setError('')
  }

  return (
    <div className="auth-layout">
      <section className="auth-intro">
        <div className="auth-brand">
          <span className="brand-mark">
            <Cpu size={22} />
          </span>
          <div>
            <strong>栈衡 StackGate</strong>
            <span>EMBEDDED REVIEW PLATFORM</span>
          </div>
        </div>
        <div className="auth-intro-copy">
          <span className="eyebrow">LOCAL-FIRST · EMBEDDED QUALITY</span>
          <h1>用真实 Git 差异、真实命令结果和可验证审计链路完成嵌入式代码评审。</h1>
          <p>
            本机服务直接连接 Git 仓库，在临时检出中执行项目配置的构建、扫描、测试与资源分析命令。
            未配置或未运行的门禁不会被标记为通过。
          </p>
        </div>
        <div className="auth-feature-grid">
          <div>
            <ShieldCheck size={18} />
            <strong>资质与角色门禁</strong>
            <span>按 ASIL / SIL 等级校验批准人资质，阻止作者自批。</span>
          </div>
          <div>
            <KeyRound size={18} />
            <strong>本地账户与权限</strong>
            <span>密码使用 scrypt 哈希，会话 Cookie 仅服务端可读。</span>
          </div>
          <div>
            <Cpu size={18} />
            <strong>真实工具链执行</strong>
            <span>命令退出码、SARIF、覆盖率、资源 JSON 与产物哈希全部入库。</span>
          </div>
        </div>
        <div className="auth-boundary">
          <AlertTriangle size={15} />
          <span>
            这是可本地独立运行的 MVP，不伪造 GitLab、DOORS、Polyspace 等外部服务结果；接入方式见 README。
          </span>
        </div>
      </section>

      <section className="auth-card-wrap">
        <form className="auth-card" onSubmit={submit}>
          <span className="eyebrow">
            {!initialized ? 'FIRST-RUN SETUP' : isRegistering ? 'CREATE ACCOUNT' : 'SIGN IN'}
          </span>
          <h2>
            {!initialized ? '创建首个管理员账户' : isRegistering ? '注册 StackGate' : '登录 StackGate'}
          </h2>
          <p>
            {!initialized
              ? '首个账户将成为功能安全管理员，具备全部角色与安全等级资质。'
              : isRegistering
                ? '注册后立即登录。新账户默认只有开发角色，管理员可再分配其他角色和资质。'
                : '使用本地账户登录。还没有账户时可以直接注册。'}
          </p>
          <label className="field">
            <span>用户名</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              pattern="[A-Za-z0-9_.\-]+"
              minLength={3}
              required
              autoFocus
            />
          </label>
          {needsAccountDetails && (
            <label className="field">
              <span>姓名</span>
              <input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="例如：林屿"
                required
              />
            </label>
          )}
          <label className="field">
            <span>密码</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={needsAccountDetails ? 'new-password' : 'current-password'}
              minLength={8}
              required
            />
          </label>
          {needsAccountDetails && (
            <label className="field">
              <span>确认密码</span>
              <input
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                minLength={8}
                required
              />
            </label>
          )}
          {error && (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              {error}
            </div>
          )}
          <Button
            variant="primary"
            icon={needsAccountDetails ? UserPlus : LogIn}
            loading={busy}
            type="submit"
            className="auth-submit"
          >
            {!initialized ? '初始化并进入系统' : isRegistering ? '注册并进入系统' : '登录'}
          </Button>
          {initialized && (
            <button type="button" className="auth-switch" onClick={switchMode}>
              {isRegistering ? '已有账户？返回登录' : '没有账户？立即注册'}
            </button>
          )}
        </form>
      </section>
    </div>
  )
}
