import { git } from './git.mjs'
import { sha256Text } from './evidence.mjs'

const MAX_SOURCE_BYTES = 1024 * 1024
const SOURCE_BLOCK_SIZE = 20
const SOURCE_CONTEXT_LINES = 4
const RETRYABLE_REASONS = new Set([
  'repository_unavailable',
  'commit_unavailable',
  'file_unavailable',
])

function unavailable(reason, message, extra = {}) {
  return {
    available: false,
    reason,
    message,
    range: null,
    lines: [],
    ...extra,
  }
}

function normalizeRepositoryPath(value) {
  const filePath = String(value || '').replace(/\\/g, '/')
  if (
    !filePath ||
    filePath.startsWith('/') ||
    /^[A-Za-z]:\//.test(filePath) ||
    filePath.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return ''
  }
  return filePath
}

function splitSourceLines(source) {
  const normalized = String(source || '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

async function readSourceSnapshot({
  filePath: rawFilePath,
  line: rawLine,
  repository,
  sourceCommit,
  contextLines = SOURCE_CONTEXT_LINES,
}) {
  const filePath = normalizeRepositoryPath(rawFilePath)
  const commit = String(sourceCommit || '').trim()
  const focusLine = Math.max(1, Number(rawLine) || 1)
  const base = {
    filePath: rawFilePath,
    line: focusLine,
    sourceCommit: commit,
    repositoryName: repository?.name || '',
    contextLines,
  }
  if (!repository?.location) {
    return unavailable('repository_unavailable', '本地仓库当前不可用，无法读取该发现的代码证据。', base)
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
    return unavailable('commit_unavailable', '该发现未绑定可解析的完整提交，无法读取代码快照。', base)
  }
  if (!filePath) {
    return unavailable('file_unavailable', '发现中的文件路径不是仓库内的有效相对路径。', base)
  }

  const repositoryCheck = await git(repository.location, ['rev-parse', '--git-dir'])
  if (repositoryCheck.code !== 0) {
    return unavailable('repository_unavailable', '本地仓库当前不可用，无法读取该发现的代码证据。', base)
  }

  const commitCheck = await git(repository.location, [
    'rev-parse',
    '--verify',
    '--quiet',
    `${commit}^{commit}`,
  ])
  if (commitCheck.timedOut) {
    return unavailable('timeout', '读取代码证据超时，请稍后重试。', base)
  }
  if (commitCheck.code !== 0) {
    return unavailable('commit_unavailable', '扫描绑定的提交不在本地仓库中，无法读取当时的代码快照。', base)
  }

  const objectSpec = `${commit}:${filePath}`
  const typeCheck = await git(repository.location, ['cat-file', '-t', objectSpec])
  if (typeCheck.timedOut) {
    return unavailable('timeout', '读取代码证据超时，请稍后重试。', base)
  }
  if (typeCheck.code !== 0 || typeCheck.stdout.trim() !== 'blob') {
    return unavailable('file_unavailable', '扫描绑定的提交中不存在该文件，无法读取代码证据。', base)
  }
  const sizeCheck = await git(repository.location, ['cat-file', '-s', objectSpec])
  if (sizeCheck.timedOut) {
    return unavailable('timeout', '读取代码证据超时，请稍后重试。', base)
  }
  if (sizeCheck.code !== 0) {
    return unavailable('file_unavailable', '扫描绑定的提交中不存在该文件，无法读取代码证据。', base)
  }
  const sourceBytes = Number(sizeCheck.stdout.trim())
  if (!Number.isInteger(sourceBytes) || sourceBytes < 0) {
    return unavailable('read_failed', '无法确认源文件大小，未能读取代码证据。', base)
  }
  if (sourceBytes > MAX_SOURCE_BYTES) {
    return unavailable(
      'file_too_large',
      `源文件超过 ${MAX_SOURCE_BYTES} 字节，为避免页面放大不内嵌代码片段。`,
      base,
    )
  }

  const sourceResult = await git(repository.location, ['show', objectSpec], 20_000)
  if (sourceResult.timedOut) {
    return unavailable('timeout', '读取代码证据超时，请稍后重试。', base)
  }
  if (sourceResult.code !== 0 || sourceResult.overflow) {
    return unavailable('read_failed', '读取 Git 快照失败，请稍后重试。', base)
  }
  if (sourceResult.stdout.includes('\0')) {
    return unavailable('binary_file', '该文件包含二进制内容，不提供代码片段。', base)
  }

  const sourceLines = splitSourceLines(sourceResult.stdout)
  if (sourceLines.length === 0 || focusLine > sourceLines.length) {
    return unavailable(
      'line_out_of_range',
      `发现行 ${focusLine} 超出源文件范围（共 ${sourceLines.length} 行），请检查扫描报告。`,
      { ...base, fileLineCount: sourceLines.length },
    )
  }

  const blockStartLine = Math.floor((focusLine - 1) / SOURCE_BLOCK_SIZE) * SOURCE_BLOCK_SIZE + 1
  const blockEndLine = Math.min(sourceLines.length, blockStartLine + SOURCE_BLOCK_SIZE - 1)
  const lines = sourceLines
    .slice(blockStartLine - 1, blockEndLine)
    .map((text, index) => ({
      number: blockStartLine + index,
      text,
      focus: blockStartLine + index === focusLine,
    }))
  return {
    ...base,
    available: true,
    range: {
      startLine: blockStartLine,
      endLine: blockEndLine,
      focusLine,
    },
    fileLineCount: sourceLines.length,
    snippetSha256: sha256Text(lines.map((item) => item.text).join('\n')),
    lines,
  }
}

export async function readEvidenceSource({ finding, repository, sourceCommit }) {
  const snapshot = await readSourceSnapshot({
    filePath: finding.file_path,
    line: finding.line,
    repository,
    sourceCommit,
  })
  return {
    findingId: finding.id,
    runId: finding.run_id,
    ...snapshot,
  }
}

export async function readRiskFindingSource({ finding, repositories }) {
  const candidates = Array.isArray(repositories) ? repositories : []
  let primaryFailure = null
  for (const repository of candidates) {
    const snapshot = await readSourceSnapshot({
      filePath: repository.filePath || finding.filePath,
      line: finding.line,
      repository,
      sourceCommit: repository.commit,
    })
    const result = {
      ...snapshot,
      repositoryId: Number(repository.id) || 0,
      repositoryName: repository.name || snapshot.repositoryName,
    }
    if (result.available) return result
    if (!primaryFailure) primaryFailure = result
    if (!RETRYABLE_REASONS.has(result.reason)) return result
  }
  return (
    primaryFailure ||
    unavailable('repository_unavailable', '该风险分析未记录可读取的本地仓库提交，无法读取代码证据。', {
      filePath: finding.filePath,
      line: Math.max(1, Number(finding.line) || 1),
      sourceCommit: '',
      repositoryName: '',
      contextLines: SOURCE_CONTEXT_LINES,
    })
  )
}

export async function evidenceSourceForFinding(db, finding) {
  const repository = db
    .prepare('SELECT id, name, location FROM projects WHERE id = ?')
    .get(Number(finding.target_project_id))
  return readEvidenceSource({
    finding,
    repository,
    sourceCommit: finding.target_source_commit,
  })
}
