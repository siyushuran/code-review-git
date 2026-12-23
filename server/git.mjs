import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message)
    this.statusCode = statusCode
  }
}

export function runProcess(command, args = [], options = {}) {
  const {
    cwd,
    env = {},
    timeoutMs = 30_000,
    shell = false,
    maxOutputBytes = 20 * 1024 * 1024,
  } = options
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(command, args, {
      cwd,
      shell,
      windowsHide: true,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let stdoutSize = 0
    let stderrSize = 0
    let timedOut = false
    let overflow = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const collect = (target, chunk, stream) => {
      const current = stream === 'stdout' ? stdoutSize : stderrSize
      if (current >= maxOutputBytes) {
        overflow = true
        return
      }
      const buffer = Buffer.from(chunk)
      const remaining = maxOutputBytes - current
      const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer
      target.push(slice)
      if (stream === 'stdout') stdoutSize += slice.length
      else stderrSize += slice.length
    }

    child.stdout?.on('data', (chunk) => collect(stdout, chunk, 'stdout'))
    child.stderr?.on('data', (chunk) => collect(stderr, chunk, 'stderr'))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({
        code: 127,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: `${Buffer.concat(stderr).toString('utf8')}${error.message}`,
        timedOut,
        overflow,
        durationMs: Date.now() - started,
      })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
        overflow,
        durationMs: Date.now() - started,
      })
    })
  })
}

export async function git(location, args, timeoutMs = 30_000) {
  return runProcess('git', ['-C', location, ...args], { timeoutMs })
}

function ensureGitSuccess(result, context) {
  if (result.code !== 0) {
    const message = (result.stderr || result.stdout || 'Git 操作失败').trim()
    throw new HttpError(400, `${context}: ${message}`)
  }
  return result.stdout.trim()
}

export async function inspectLocalRepository(location) {
  if (typeof location !== 'string' || !location.trim()) {
    throw new HttpError(400, '仓库路径不能为空')
  }
  const absolute = path.resolve(location.trim())
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
    throw new HttpError(400, `仓库目录不存在：${absolute}`)
  }
  const check = await git(absolute, ['rev-parse', '--git-dir'])
  if (check.code !== 0) {
    throw new HttpError(400, `不是有效的 Git 仓库：${absolute}`)
  }
  let defaultBranch = ''
  for (const candidate of ['main', 'master']) {
    const exists = await git(absolute, ['rev-parse', '--verify', `refs/heads/${candidate}`])
    if (exists.code === 0) {
      defaultBranch = candidate
      break
    }
  }
  if (!defaultBranch) {
    const branchResult = await git(absolute, ['symbolic-ref', '--short', 'HEAD'])
    defaultBranch = branchResult.code === 0 ? branchResult.stdout.trim() : 'main'
  }
  return { location: absolute, defaultBranch }
}

export async function cloneBareRepository(url, targetLocation) {
  if (typeof url !== 'string' || !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(url.trim())) {
    throw new HttpError(400, '远程仓库地址仅支持 http(s)、ssh 或 git@ 形式')
  }
  await mkdir(path.dirname(targetLocation), { recursive: true })
  if (existsSync(targetLocation)) {
    throw new HttpError(409, '目标镜像目录已存在')
  }
  const result = await runProcess('git', ['clone', '--bare', url.trim(), targetLocation], {
    timeoutMs: 120_000,
  })
  if (result.code !== 0) {
    throw new HttpError(400, `克隆仓库失败：${(result.stderr || result.stdout).trim()}`)
  }
  const branchResult = await git(targetLocation, ['symbolic-ref', '--short', 'HEAD'])
  return {
    location: targetLocation,
    defaultBranch: branchResult.code === 0 ? branchResult.stdout.trim() : 'main',
  }
}

export async function refreshRepository(location, isRemoteClone) {
  if (!isRemoteClone) {
    const check = await git(location, ['rev-parse', '--is-inside-work-tree'])
    if (check.code !== 0) throw new HttpError(400, '本地仓库不可用')
    const remotes = await git(location, ['remote'])
    if (remotes.code !== 0 || !remotes.stdout.trim()) {
      return { refreshed: true, output: '本地仓库未配置 remote，已重新校验仓库状态' }
    }
    const fetch = await git(location, ['fetch', '--all', '--prune', '--quiet'], 120_000)
    if (fetch.code !== 0) {
      throw new HttpError(400, `拉取远端引用失败：${(fetch.stderr || fetch.stdout).trim()}`)
    }
    return { refreshed: true, output: `已拉取全部 remote 引用（${remotes.stdout.trim().split(/\r?\n/).join(', ')}）` }
  }
  const result = await git(
    location,
    ['fetch', '--prune', 'origin', '+refs/heads/*:refs/heads/*'],
    120_000,
  )
  if (result.code !== 0) {
    throw new HttpError(400, `拉取失败：${(result.stderr || result.stdout).trim()}`)
  }
  return { refreshed: true, output: (result.stderr || result.stdout).trim() || '已更新' }
}

export async function listRepositoryBranches(location) {
  const result = await git(location, [
    'for-each-ref',
    '--format=%(refname)%00%(symref)',
    'refs/heads',
    'refs/remotes',
  ])
  if (result.code !== 0) {
    throw new HttpError(400, `读取 Git 分支失败: ${(result.stderr || result.stdout).trim()}`)
  }

  const branches = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const [fullName, symref] = line.split('\0')
    if (!fullName || symref) continue
    if (fullName.startsWith('refs/heads/')) {
      branches.push({
        name: fullName.slice('refs/heads/'.length),
        kind: 'local',
        remote: null,
      })
      continue
    }
    if (fullName.startsWith('refs/remotes/')) {
      const name = fullName.slice('refs/remotes/'.length)
      const separator = name.indexOf('/')
      if (separator < 1 || separator === name.length - 1) continue
      branches.push({
        name,
        kind: 'remote',
        remote: name.slice(0, separator),
      })
    }
  }
  return branches.slice(0, 200)
}

export async function resolveCommit(location, ref) {
  const value = String(ref ?? '').trim()
  if (!value) throw new HttpError(400, 'Git 引用不能为空')
  const candidates = [
    value,
    `refs/heads/${value}`,
    `refs/remotes/origin/${value}`,
    `origin/${value}`,
  ]
  for (const candidate of Array.from(new Set(candidates))) {
    const result = await git(location, ['rev-parse', '--verify', `${candidate}^{commit}`])
    if (result.code === 0) return result.stdout.trim()
  }
  throw new HttpError(400, `无法解析 Git 引用：${value}`)
}

export async function mergeBaseOf(location, targetCommit, sourceCommit) {
  const result = await git(location, ['merge-base', targetCommit, sourceCommit])
  if (result.code !== 0) {
    throw new HttpError(400, '源分支与目标分支没有共同祖先，无法生成评审差异')
  }
  return result.stdout.trim()
}

function languageFor(filePath) {
  const name = path.basename(filePath).toLowerCase()
  const extension = path.extname(filePath).toLowerCase()
  if (name === 'makefile' || extension === '.mk') return 'make'
  if (['.c', '.cc', '.cpp', '.cxx'].includes(extension)) return 'c'
  if (['.h', '.hh', '.hpp', '.hxx'].includes(extension)) return 'header'
  if (['.s', '.asm'].includes(extension)) return 'asm'
  if (['.v', '.sv', '.vhd', '.vhdl'].includes(extension)) return 'hdl'
  if (['.md', '.txt'].includes(extension)) return 'text'
  return 'text'
}

function parseNameStatus(output) {
  const tokens = output.split('\0')
  const records = []
  let index = 0
  while (index < tokens.length) {
    const code = tokens[index++]
    if (!code) continue
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[index++]
      const newPath = tokens[index++]
      records.push({
        status: code.startsWith('R') ? 'renamed' : 'added',
        glyph: code[0],
        oldPath,
        newPath,
        path: newPath || oldPath,
      })
    } else {
      const filePath = tokens[index++]
      const status =
        code.startsWith('A')
          ? 'added'
          : code.startsWith('D')
            ? 'deleted'
            : code.startsWith('T')
              ? 'type-changed'
              : 'modified'
      records.push({
        status,
        glyph: code[0],
        oldPath: code.startsWith('A') ? null : filePath,
        newPath: code.startsWith('D') ? null : filePath,
        path: filePath,
      })
    }
  }
  return records
}

function parseUnifiedDiff(output) {
  const hunks = []
  let current = null
  let oldLine = 0
  let newLine = 0
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(rawLine)
      if (!match) continue
      oldLine = Number(match[1])
      newLine = Number(match[2])
      current = {
        header: rawLine,
        section: match[3].trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      }
      hunks.push(current)
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('\\')) continue
    if (rawLine.startsWith('+')) {
      current.lines.push({ kind: 'add', old: null, new: newLine++, code: rawLine.slice(1) })
      continue
    }
    if (rawLine.startsWith('-')) {
      current.lines.push({ kind: 'del', old: oldLine++, new: null, code: rawLine.slice(1) })
      continue
    }
    current.lines.push({
      kind: 'context',
      old: oldLine++,
      new: newLine++,
      code: rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine,
    })
  }
  return hunks
}

export async function getReviewDiff(location, baseCommit, sourceCommit) {
  const recordsResult = await git(location, [
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    baseCommit,
    sourceCommit,
    '--',
  ])
  const records = parseNameStatus(ensureGitSuccess(recordsResult, '读取变更文件失败'))
  const files = []
  let totalAdditions = 0
  let totalDeletions = 0

  for (const record of records) {
    const pathArgs = Array.from(new Set([record.oldPath, record.newPath].filter(Boolean)))
    const diffResult = await git(
      location,
      [
        'diff',
        '--no-ext-diff',
        '--no-color',
        '--unified=3',
        baseCommit,
        sourceCommit,
        '--',
        ...pathArgs,
      ],
      60_000,
    )
    ensureGitSuccess(diffResult, `读取 ${record.path} 差异失败`)
    const binary = /^Binary files .* differ$/m.test(diffResult.stdout)
    const hunks = binary ? [] : parseUnifiedDiff(diffResult.stdout)
    let additions = 0
    let deletions = 0
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'add') additions += 1
        if (line.kind === 'del') deletions += 1
      }
    }
    totalAdditions += additions
    totalDeletions += deletions
    files.push({
      ...record,
      binary,
      language: languageFor(record.path),
      additions,
      deletions,
      hunks,
    })
  }

  return {
    baseCommit,
    sourceCommit,
    totalAdditions,
    totalDeletions,
    files,
  }
}

export async function withCheckout(location, commit, callback) {
  const commitId = String(commit ?? '').trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitId)) {
    throw new HttpError(400, '检出提交无效：需要完整的提交 SHA')
  }
  const root = path.join(os.tmpdir(), 'stackgate-checkouts')
  await mkdir(root, { recursive: true })
  const directory = path.join(root, `sg-${randomUUID()}`)
  try {
    const clone = await runProcess(
      'git',
      ['clone', '--quiet', '--no-checkout', '--no-local', location, directory],
      { timeoutMs: 120_000 },
    )
    if (clone.code !== 0) {
      throw new HttpError(500, `创建临时检出失败：${(clone.stderr || clone.stdout).trim()}`)
    }
    const present = await git(directory, ['cat-file', '-e', `${commitId}^{commit}`])
    if (present.code !== 0) {
      const fetched = await git(
        directory,
        ['fetch', '--quiet', '--no-tags', 'origin', commitId],
        120_000,
      )
      ensureGitSuccess(fetched, '补齐待检提交失败')
    }
    const checkout = await git(directory, ['checkout', '--quiet', '--detach', commitId], 120_000)
    ensureGitSuccess(checkout, '检出提交失败')
    return await callback(directory)
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

export function isPathInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}
