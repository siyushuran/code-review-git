import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, globSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { normalizeProjectSettings, nowIso, parseJson } from './db.mjs'
import { EVIDENCE_KINDS, EVIDENCE_LABELS } from './evidence.mjs'
import {
  addEvidenceArtifacts,
  addEvidenceFindings,
  buildReviewTargetContext,
  completeEvidenceRun,
  countUnresolvedBlockingForRun,
  createEvidenceRun,
  ensureGateTarget,
  hasRunningEvidence,
} from './evidence-store.mjs'
import {
  getReviewDiff,
  HttpError,
  isPathInside,
  runProcess,
  withCheckout,
} from './git.mjs'

export const GATE_KINDS = EVIDENCE_KINDS

export const GATE_LABELS = EVIDENCE_LABELS

const BUILTIN_RULES = [
  {
    id: 'SG-UNSAFE-API',
    category: '缓冲区安全',
    severity: 'blocking',
    pattern: /\b(?:gets|strcpy|strcat|sprintf|vsprintf)\s*\(/,
    message: '使用了无边界保证的字符串 API，请改用带长度边界的实现或补充可证明安全的封装。',
  },
  {
    id: 'SG-DYNAMIC-MEMORY',
    category: '资源与内存',
    severity: 'blocking',
    pattern: /\b(?:malloc|calloc|realloc|free)\s*\(/,
    message: '安全关键嵌入式代码中发现动态内存调用；如项目允许动态分配，请在项目设置中显式开启。',
  },
  {
    id: 'SG-PENDING-MARKER',
    category: '可维护性',
    severity: 'advisory',
    pattern: /\b(?:TODO|FIXME|XXX)\b/,
    message: '变更中仍包含待办标记，请在合并前确认是否闭环。',
  },
]

export const CHECKLIST_TEMPLATE = [
  ['CK-01', '基础规范', '使用定长类型与明确宽度整数', '新增代码使用 stdint.h 定长类型，避免依赖平台相关宽度。', 1],
  ['CK-02', '基础规范', '全局变量保持最小作用域', '新增全局状态使用 static 或限制在模块内部。', 0],
  ['CK-03', '基础规范', '函数圈复杂度受控', '人工确认复杂分支已拆分，且与项目复杂度阈值一致。', 0],
  ['CK-04', '基础规范', '关键逻辑具备充分注释', '硬件时序、状态迁移、清中断顺序具备说明。', 0],
  ['CK-05', '硬件驱动', '寄存器操作顺序符合芯片手册', '核对参考手册中的读改写、保留位和清除顺序。', 1],
  ['CK-06', '硬件驱动', '中断标志仅清除本次已确认位', '不得误清其他通道或复用中断源标志。', 1],
  ['CK-07', '硬件驱动', '中断路径长度与关中断时长可控', 'ISR 尽量短，关闭中断时间满足系统实时性预算。', 0],
  ['CK-08', '硬件驱动', '时钟、引脚与外设配置和硬件设计一致', '对照原理图、BOM 与引脚复用表完成核对。', 1],
  ['CK-09', '实时内存', '不存在无超时边界的等待循环', '轮询硬件或队列时必须存在超时、取消或错误退出。', 1],
  ['CK-10', '实时内存', '最大栈使用量处于芯片与线程预算内', '结合编译器栈分析、worst-case 调用链或实测确认。', 1],
  ['CK-11', '实时内存', '动态内存策略符合项目要求', '安全关键项目默认禁用 malloc/free；豁免必须有明确理由。', 1],
  ['CK-12', '实时内存', '数组、指针和长度入参完成边界校验', '确认所有外部输入及跨模块调用的长度边界。', 1],
  ['CK-13', '功能安全', '安全变量具备写保护、冗余校验或一致状态机', '共享状态、双缓冲、握手标志避免竞态与静默损坏。', 1],
  ['CK-14', '功能安全', '错误分支进入已定义的安全状态', '超时、校验失败、硬件异常路径可预测并可恢复或安全停机。', 1],
  ['CK-15', '功能安全', '不存在死代码或未调用安全函数', '新增与删除代码对控制流和链接结果的影响已确认。', 0],
]

function truncate(value, limit = 120_000) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}\n… 输出已截断` : text
}

function normalizeSarifPath(uri) {
  let value = String(uri ?? '').replace(/\\/g, '/')
  if (value.startsWith('file://')) {
    try {
      value = decodeURIComponent(new URL(value).pathname)
    } catch {
      value = value.replace(/^file:\/\//, '')
    }
  }
  value = value.replace(/^\.\//, '').replace(/^\/+/, '')
  const marker = value.indexOf('src/')
  if (marker > 0) value = value.slice(marker)
  return value
}

function parseSarif(raw, fallbackTool) {
  const document = JSON.parse(raw)
  const findings = []
  let tool = null
  for (const run of Array.isArray(document.runs) ? document.runs : []) {
    const driverName = run.tool?.driver?.name || fallbackTool
    if (!tool) tool = driverName
    for (const result of Array.isArray(run.results) ? run.results : []) {
      const location = result.locations?.[0]?.physicalLocation
      const uri = location?.artifactLocation?.uri
      if (!uri) continue
      const filePath = normalizeSarifPath(uri)
      const line = Math.max(1, Number(location?.region?.startLine) || 1)
      const ruleId = String(result.ruleId || result.rule?.id || 'SARIF')
      const message = String(
        result.message?.text || result.message?.markdown || result.message || ruleId,
      )
      const level = String(result.level || result.kind || 'warning').toLowerCase()
      findings.push({
        filePath,
        line,
        ruleId,
        category: '外部规范扫描',
        severity: level === 'error' || level === 'critical' ? 'blocking' : 'advisory',
        message,
        tool: driverName,
      })
    }
  }
  return { findings, tool: tool || fallbackTool }
}

function parseCoverage(raw, extension) {
  const text = raw.trim()
  if (text.startsWith('{')) {
    const data = JSON.parse(text)
    const numeric = (value) => (Number.isFinite(Number(value)) ? Number(value) : null)
    return {
      line: numeric(data.line ?? data.lineRate),
      branch: numeric(data.branch ?? data.branchRate),
      mcdc: numeric(data.mcdc ?? data.mcdcRate),
    }
  }
  if (extension.toLowerCase() === '.xml' || text.startsWith('<')) {
    const tag = /<coverage\b([^>]*)>/i.exec(text)?.[1] ?? ''
    const attr = (name) => {
      const value = new RegExp(`${name}="([^"]+)"`, 'i').exec(tag)?.[1]
      return value === undefined ? null : Number(value)
    }
    const lineRate = attr('line-rate')
    const branchRate = attr('branch-rate')
    return {
      line: lineRate === null ? null : lineRate * 100,
      branch: branchRate === null ? null : branchRate * 100,
      mcdc: null,
    }
  }
  return { line: null, branch: null, mcdc: null }
}

function runtimeDescriptor() {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  }
}

function bufferSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function commandEnvironment(target, checkout, run) {
  const sgDir = path.join(checkout, '.stackgate')
  mkdirSync(sgDir, { recursive: true })
  const env = {
    STACKGATE_TARGET_KIND: target.subject_kind,
    STACKGATE_TARGET_ID: String(target.subject_id),
    STACKGATE_SUBJECT_KIND: target.subject_kind,
    STACKGATE_SUBJECT_ID: String(target.subject_id),
    STACKGATE_TARGET_CONTEXT: target.context_hash,
    STACKGATE_SOURCE_REF: target.source_ref,
    STACKGATE_TARGET_REF: target.target_ref,
    STACKGATE_SOURCE_COMMIT: target.source_commit,
    STACKGATE_BASE_COMMIT: target.base_commit,
    STACKGATE_WORKDIR: checkout,
    STACKGATE_RUN_ID: String(run.id),
    STACKGATE_OUTPUT_DIR: sgDir,
  }
  if (target.subject_kind === 'review') {
    env.STACKGATE_REVIEW_ID = String(target.subject_id)
  }
  return { env, sgDir }
}

async function runConfiguredCommand(config, target, checkout, run, defaultTimeout = 300) {
  const { env, sgDir } = commandEnvironment(target, checkout, run)
  const timeoutSec = Math.max(10, Number(config.timeoutSec) || defaultTimeout)
  const result = await runProcess(config.command, [], {
    cwd: checkout,
    shell: true,
    env,
    timeoutMs: timeoutSec * 1000,
    maxOutputBytes: 5 * 1024 * 1024,
  })
  const output = [
    `$ ${config.command}`,
    result.stdout,
    result.stderr,
    result.timedOut ? `[超时] 超过 ${timeoutSec} 秒，进程已终止` : '',
    result.overflow ? '[输出已截断]' : '',
  ]
    .filter(Boolean)
    .join('\n')
  return {
    ...result,
    output,
    checkout,
    sgDir,
    environment: {
      runtime: runtimeDescriptor(),
      shell: true,
      timeoutSec,
      command: config.command,
      workdir: 'isolated-checkout',
      outputDir: '.stackgate',
    },
  }
}

function changedLinesFromDiff(diff) {
  const result = new Map()
  for (const file of diff.files || []) {
    if (file.status === 'deleted' || file.binary) continue
    const lines = []
    for (const hunk of file.hunks || []) {
      for (const line of hunk.lines || []) {
        if (line.kind === 'add' && line.new !== null) {
          lines.push({ line: line.new, code: line.code })
        }
      }
    }
    result.set(file.path, lines)
  }
  return result
}

function parseSarifPathInside(checkout, configuredPath) {
  if (!configuredPath) return null
  const target = path.resolve(checkout, configuredPath)
  if (!isPathInside(checkout, target)) {
    throw new HttpError(400, 'SARIF 路径必须位于评审工作区内')
  }
  return target
}

function collectArtifacts(db, artifactRoot, run, checkout, patterns) {
  const matches = new Set()
  for (const pattern of patterns) {
    let found = []
    try {
      found = globSync(pattern, { cwd: checkout })
    } catch {
      found = []
    }
    for (const relative of found) {
      const absolute = path.resolve(checkout, relative)
      if (isPathInside(checkout, absolute) && existsSync(absolute) && statSync(absolute).isFile()) {
        matches.add(path.relative(checkout, absolute).replace(/\\/g, '/'))
      }
    }
  }
  const sorted = Array.from(matches).slice(0, 50)
  const relativeDir = path.join(`${run.subject_kind}-${run.subject_id}`, String(run.id))
  const targetDir = path.join(artifactRoot, relativeDir)
  mkdirSync(targetDir, { recursive: true })
  const prepared = []
  sorted.forEach((relativePath, index) => {
    const source = path.resolve(checkout, relativePath)
    const buffered = readFileSync(source)
    const uniqueName = `${String(index + 1).padStart(2, '0')}-${path.basename(relativePath)}`
    const storedRelative = path.join(relativeDir, uniqueName).replace(/\\/g, '/')
    copyFileSync(source, path.join(artifactRoot, storedRelative))
    prepared.push({
      fileName: path.basename(relativePath),
      originalPath: relativePath,
      storedPath: storedRelative,
      sha256: createHash('sha256').update(buffered).digest('hex'),
      size: buffered.length,
    })
  })
  return addEvidenceArtifacts(db, run, prepared)
}

async function executeStatic(db, target, settings, diff, run) {
  const disabled = new Set(settings.disabledRules)
  const findings = []
  const changedLines = changedLinesFromDiff(diff)
  for (const [filePath, lines] of changedLines) {
    for (const line of lines) {
      for (const rule of BUILTIN_RULES) {
        if (disabled.has(rule.id)) continue
        if (!rule.pattern.test(line.code)) continue
        const severity =
          rule.id === 'SG-DYNAMIC-MEMORY' && settings.allowDynamicMemory
            ? 'advisory'
            : rule.severity
        findings.push({
          filePath,
          line: line.line,
          ruleId: rule.id,
          category: rule.category,
          severity,
          message:
            rule.id === 'SG-DYNAMIC-MEMORY' && settings.allowDynamicMemory
              ? '项目设置允许动态分配，但请确认最大堆占用、失败路径与释放路径。'
              : rule.message,
          tool: 'StackGate 内置规则',
        })
      }
    }
  }
  const inserted = addEvidenceFindings(db, run, findings)
  const blocking = findings.filter((finding) => finding.severity === 'blocking').length
  const advisory = findings.filter((finding) => finding.severity === 'advisory').length
  const unresolved = countUnresolvedBlockingForRun(db, run.id)
  const text = `扫描变更行 ${Array.from(changedLines.values()).reduce((sum, rows) => sum + rows.length, 0)} 行；强制 ${blocking} 项，建议 ${advisory} 项。`
  return {
    status: unresolved > 0 ? 'failed' : 'passed',
    summary:
      unresolved > 0
        ? `${unresolved} 项强制规则发现待处理`
        : blocking > 0
          ? `通过 · ${blocking} 项强制发现已获有效豁免`
          : `通过 · ${advisory} 项建议`,
    output: text,
    details: {
      blocking,
      unresolvedBlocking: unresolved,
      advisory,
      findings: findings.length,
      changedFiles: changedLines.size,
      reopened: inserted.reopened,
    },
    producer: 'StackGate 内置规则',
    toolVersion: 'builtin-rules-v1',
    command: '',
    environment: {
      runtime: runtimeDescriptor(),
      mode: 'builtin',
      rules: BUILTIN_RULES.map((rule) => rule.id),
    },
  }
}

async function executeScan(db, target, settings, checkout, run) {
  const result = await runConfiguredCommand(settings.scan, target, checkout, run)
  const sarifPath = parseSarifPathInside(checkout, settings.scan.sarifPath)
  let findings = []
  let tool = '外部扫描工具'
  let parseError = ''
  let missingReport = false
  let rawReportPath = ''
  let rawReportSha256 = ''
  if (sarifPath && existsSync(sarifPath)) {
    const reportBuffer = readFileSync(sarifPath)
    rawReportPath = String(settings.scan.sarifPath || '')
    rawReportSha256 = bufferSha256(reportBuffer)
    try {
      const parsed = parseSarif(reportBuffer.toString('utf8'), tool)
      findings = parsed.findings
      tool = parsed.tool
      addEvidenceFindings(db, run, findings)
    } catch (error) {
      parseError = `SARIF 报告解析失败：${error.message}`
    }
  } else if (sarifPath) {
    missingReport = true
  }
  const unresolved = countUnresolvedBlockingForRun(db, run.id)
  let status = 'passed'
  let summary = `外部扫描通过 · ${findings.length} 条报告`
  if (result.timedOut) {
    status = 'failed'
    summary = '外部扫描超时'
  } else if (result.code !== 0) {
    status = 'failed'
    summary = `外部扫描失败 · 退出码 ${result.code}`
  } else if (parseError) {
    status = 'failed'
    summary = parseError
  } else if (missingReport) {
    status = 'missing_report'
    summary = '命令执行完成，但未找到配置的 SARIF 报告文件。'
  } else if (unresolved > 0) {
    status = 'failed'
    summary = `外部扫描发现 ${unresolved} 项未豁免强制问题`
  }
  return {
    status,
    summary,
    output: truncate(result.output),
    details: {
      exitCode: result.code,
      timedOut: result.timedOut,
      tool,
      findings: findings.length,
      blocking: findings.filter((finding) => finding.severity === 'blocking').length,
      sarifPath: settings.scan.sarifPath || null,
      parseError: parseError || null,
      missingReport,
    },
    producer: tool,
    toolVersion: '',
    command: settings.scan.command,
    environment: result.environment,
    rawReportPath,
    rawReportSha256,
  }
}

async function executeBuild(db, artifactRoot, target, settings, checkout, run) {
  const result = await runConfiguredCommand(settings.build, target, checkout, run)
  const passed = result.code === 0 && !result.timedOut
  const artifacts = passed
    ? collectArtifacts(db, artifactRoot, run, checkout, settings.build.artifacts)
    : []
  return {
    status: passed ? 'passed' : 'failed',
    summary: passed
      ? `构建通过 · 归档 ${artifacts.length} 个产物`
      : result.timedOut
        ? '构建超时'
        : `构建失败 · 退出码 ${result.code}`,
    output: truncate(result.output),
    details: {
      exitCode: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      artifacts,
    },
    producer: '项目构建命令',
    toolVersion: '',
    command: settings.build.command,
    environment: result.environment,
  }
}

function thresholdOf(policy, camelKey, snakeKey) {
  return Number(policy?.[camelKey] ?? policy?.[snakeKey]) || 0
}

async function executeTest(db, target, policy, settings, checkout, run) {
  const result = await runConfiguredCommand(settings.test, target, checkout, run)
  const thresholds = {
    line: thresholdOf(policy, 'lineCoverage', 'line_coverage'),
    branch: thresholdOf(policy, 'branchCoverage', 'branch_coverage'),
    mcdc: thresholdOf(policy, 'mcdcCoverage', 'mcdc_coverage'),
  }
  const needsCoverage = thresholds.line > 0 || thresholds.branch > 0 || thresholds.mcdc > 0
  const baseDetails = {
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    thresholds,
  }
  const meta = {
    producer: '项目测试命令',
    toolVersion: '',
    command: settings.test.command,
    environment: result.environment,
  }
  let rawReportPath = ''
  let rawReportSha256 = ''
  if (result.timedOut || result.code !== 0) {
    return {
      status: 'failed',
      summary: result.timedOut ? '测试超时' : `测试失败 · 退出码 ${result.code}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: null,
        thresholdFailures: [],
      },
      ...meta,
    }
  }
  if (!needsCoverage) {
    return {
      status: 'passed',
      summary: '测试通过',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: null,
        thresholdFailures: [],
      },
      ...meta,
    }
  }
  if (!settings.test.coveragePath) {
    return {
      status: 'not_configured',
      summary: '策略要求覆盖率，但项目未配置覆盖率报告路径',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: '策略要求覆盖率，但项目未配置覆盖率报告路径',
        thresholdFailures: [],
      },
      ...meta,
    }
  }
  const coverageFile = path.resolve(checkout, settings.test.coveragePath)
  if (!isPathInside(checkout, coverageFile)) {
    return {
      status: 'failed',
      summary: '覆盖率报告路径必须位于评审工作区内',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: '覆盖率报告路径必须位于评审工作区内',
        thresholdFailures: [],
      },
      ...meta,
    }
  }
  if (!existsSync(coverageFile)) {
    return {
      status: 'missing_report',
      summary: `未找到覆盖率报告：${settings.test.coveragePath}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: `未找到覆盖率报告：${settings.test.coveragePath}`,
        thresholdFailures: [],
      },
      ...meta,
    }
  }
  let coverage
  const coverageBuffer = readFileSync(coverageFile)
  rawReportPath = String(settings.test.coveragePath || '')
  rawReportSha256 = bufferSha256(coverageBuffer)
  try {
    coverage = parseCoverage(coverageBuffer.toString('utf8'), path.extname(coverageFile))
  } catch (error) {
    return {
      status: 'failed',
      summary: `覆盖率报告解析失败：${error.message}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage: null,
        coverageError: `覆盖率报告解析失败：${error.message}`,
        thresholdFailures: [],
      },
      ...meta,
      rawReportPath,
      rawReportSha256,
    }
  }
  const missing = []
  for (const [key, threshold] of Object.entries(thresholds)) {
    if (threshold > 0 && (coverage[key] === null || !Number.isFinite(coverage[key]))) {
      missing.push(key)
    }
  }
  if (missing.length > 0) {
    return {
      status: 'missing_metrics',
      summary: `覆盖率报告缺少指标：${missing.join(', ')}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        coverage,
        coverageError: `覆盖率报告缺少指标：${missing.join(', ')}`,
        thresholdFailures: [],
      },
      ...meta,
      rawReportPath,
      rawReportSha256,
    }
  }
  const thresholdFailures = Object.entries(thresholds)
    .filter(([key, threshold]) => threshold > 0 && coverage[key] < threshold)
    .map(([key, threshold]) => `${key} ${coverage[key].toFixed(1)}% < ${threshold}%`)
  const coverageSummary = ` · 行 ${coverage.line ?? '—'}% / 分支 ${coverage.branch ?? '—'}% / MC-DC ${coverage.mcdc ?? '—'}%`
  return {
    status: thresholdFailures.length > 0 ? 'failed' : 'passed',
    summary:
      thresholdFailures.length > 0
        ? `覆盖率未达策略：${thresholdFailures.join('；')}`
        : `测试通过${coverageSummary}`,
    output: truncate(result.output),
    details: {
      ...baseDetails,
      coverage,
      coverageError: null,
      thresholdFailures,
    },
    ...meta,
    rawReportPath,
    rawReportSha256,
  }
}

async function executeResource(db, target, settings, checkout, run) {
  const result = await runConfiguredCommand(settings.resource, target, checkout, run)
  const config = settings.resource
  const hasBudget = Boolean(
    config.flashBudgetBytes || config.ramBudgetBytes || config.stackBudgetBytes,
  )
  const baseDetails = {
    exitCode: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    budgets: {
      flashBytes: config.flashBudgetBytes,
      ramBytes: config.ramBudgetBytes,
      stackBytes: config.stackBudgetBytes,
    },
  }
  const meta = {
    producer: '项目资源分析命令',
    toolVersion: '',
    command: settings.resource.command,
    environment: result.environment,
  }
  let rawReportPath = ''
  let rawReportSha256 = ''
  if (result.timedOut || result.code !== 0) {
    return {
      status: 'failed',
      summary: result.timedOut ? '资源分析超时' : `资源分析失败 · 退出码 ${result.code}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: null,
        violations: [],
      },
      ...meta,
    }
  }
  if (!hasBudget && !config.metricsPath) {
    return {
      status: 'passed',
      summary: '资源分析命令执行通过',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: null,
        violations: [],
      },
      ...meta,
    }
  }
  if (!config.metricsPath) {
    return {
      status: 'not_configured',
      summary: '已配置资源预算，但未配置 metrics JSON 路径',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: '已配置资源预算，但未配置 metrics JSON 路径',
        violations: [],
      },
      ...meta,
    }
  }
  const metricsFile = path.resolve(checkout, config.metricsPath)
  if (!isPathInside(checkout, metricsFile)) {
    return {
      status: 'failed',
      summary: '资源报告路径必须位于评审工作区内',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: '资源报告路径必须位于评审工作区内',
        violations: [],
      },
      ...meta,
    }
  }
  if (!existsSync(metricsFile)) {
    return {
      status: 'missing_report',
      summary: `未找到资源报告：${config.metricsPath}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: `未找到资源报告：${config.metricsPath}`,
        violations: [],
      },
      ...meta,
    }
  }
  let parsed
  const metricsBuffer = readFileSync(metricsFile)
  rawReportPath = String(config.metricsPath || '')
  rawReportSha256 = bufferSha256(metricsBuffer)
  try {
    parsed = JSON.parse(metricsBuffer.toString('utf8'))
  } catch (error) {
    return {
      status: 'failed',
      summary: `资源报告解析失败：${error.message}`,
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: `资源报告解析失败：${error.message}`,
        violations: [],
      },
      ...meta,
      rawReportPath,
      rawReportSha256,
    }
  }
  const metrics = {
    flashBytes: Number(parsed.flashBytes),
    ramBytes: Number(parsed.ramBytes),
    stackBytes: Number(parsed.stackBytes),
    heapBytes: parsed.heapBytes === undefined ? null : Number(parsed.heapBytes),
  }
  const invalidMetrics =
    !Number.isFinite(metrics.flashBytes) ||
    !Number.isFinite(metrics.ramBytes) ||
    !Number.isFinite(metrics.stackBytes) ||
    metrics.flashBytes < 0 ||
    metrics.ramBytes < 0 ||
    metrics.stackBytes < 0 ||
    (metrics.heapBytes !== null && (!Number.isFinite(metrics.heapBytes) || metrics.heapBytes < 0))
  if (invalidMetrics) {
    return {
      status: 'missing_metrics',
      summary: '资源 JSON 缺少或包含无效字段 flashBytes、ramBytes、stackBytes、heapBytes',
      output: truncate(result.output),
      details: {
        ...baseDetails,
        metrics: null,
        metricsError: '资源 JSON 必须包含非负数值字段 flashBytes、ramBytes、stackBytes、heapBytes',
        violations: [],
      },
      ...meta,
      rawReportPath,
      rawReportSha256,
    }
  }
  const violations = []
  if (config.flashBudgetBytes && metrics.flashBytes > config.flashBudgetBytes) {
    violations.push(`Flash ${metrics.flashBytes} > ${config.flashBudgetBytes}`)
  }
  if (config.ramBudgetBytes && metrics.ramBytes > config.ramBudgetBytes) {
    violations.push(`RAM ${metrics.ramBytes} > ${config.ramBudgetBytes}`)
  }
  if (config.stackBudgetBytes && metrics.stackBytes > config.stackBudgetBytes) {
    violations.push(`Stack ${metrics.stackBytes} > ${config.stackBudgetBytes}`)
  }
  return {
    status: violations.length > 0 ? 'failed' : 'passed',
    summary:
      violations.length > 0
        ? `资源超出预算：${violations.join('；')}`
        : `资源预算内 · Flash ${metrics.flashBytes} B / RAM ${metrics.ramBytes} B / Stack ${metrics.stackBytes} B`,
    output: truncate(result.output),
    details: {
      ...baseDetails,
      metrics,
      metricsError: null,
      violations,
    },
    ...meta,
    rawReportPath,
    rawReportSha256,
  }
}

export function startGateExecution({
  db,
  artifactRoot,
  target,
  project,
  policy,
  kind,
  actorId,
  diffProvider,
}) {
  if (!GATE_KINDS.includes(kind)) {
    throw new HttpError(400, `未知门禁类型：${kind}`)
  }
  if (
    hasRunningEvidence(db, {
      subjectKind: target.subject_kind,
      subjectId: target.subject_id,
      gateKind: kind,
    })
  ) {
    throw new HttpError(409, '该门禁正在运行，请等待当前任务结束')
  }
  const settings = normalizeProjectSettings(parseJson(project.settings_json, {}))
  const commandKey = kind === 'static' ? null : kind
  const command =
    commandKey && settings[commandKey] && typeof settings[commandKey].command === 'string'
      ? settings[commandKey].command.trim()
      : ''
  const startedAt = nowIso()
  const initialStatus = kind !== 'static' && !command ? 'not_configured' : 'running'
  const initialSummary =
    initialStatus === 'not_configured' ? '尚未在项目设置中配置命令' : '正在执行'
  const run = createEvidenceRun(db, {
    target,
    gateKind: kind,
    status: initialStatus,
    summary: initialSummary,
    invokedBy: actorId,
    startedAt,
  })
  if (initialStatus === 'not_configured') {
    completeEvidenceRun(db, {
      run,
      result: {
        status: 'not_configured',
        summary: initialSummary,
        output: '',
        details: { reason: 'command_not_configured' },
      },
      producer: '',
      toolVersion: '',
      command: '',
      environment: {
        runtime: runtimeDescriptor(),
        mode: kind,
        configured: false,
      },
    })
    return { runId: run.id, status: 'not_configured', targetId: target.id }
  }

  setImmediate(async () => {
    let raw
    try {
      raw = await withCheckout(project.location, target.source_commit, async (checkout) => {
        if (kind === 'static') {
          const diff = await diffProvider({ checkout })
          return executeStatic(db, target, settings, diff, run)
        }
        if (kind === 'scan') {
          return executeScan(db, target, settings, checkout, run)
        }
        if (kind === 'build') {
          return executeBuild(db, artifactRoot, target, settings, checkout, run)
        }
        if (kind === 'test') {
          return executeTest(db, target, policy, settings, checkout, run)
        }
        return executeResource(db, target, settings, checkout, run)
      })
    } catch (error) {
      raw = {
        status: 'failed',
        summary: `门禁执行异常：${error.message}`,
        output: error.stack || error.message,
        details: { error: error.message },
        producer: '',
        toolVersion: '',
        command,
        environment: {
          runtime: runtimeDescriptor(),
          mode: kind,
          configured: true,
        },
      }
    }
    const {
      producer,
      toolVersion,
      command: runCommand,
      environment,
      rawReportPath,
      rawReportSha256,
      ...result
    } = raw
    try {
      completeEvidenceRun(db, {
        run,
        result,
        producer,
        toolVersion,
        command: runCommand ?? command,
        environment,
        rawReportPath,
        rawReportSha256,
      })
    } catch (error) {
      console.error(`记录门禁证据失败：${error.stack || error.message}`)
    }
  })
  return { runId: run.id, status: 'running', targetId: target.id }
}

export function startGateRun({ db, artifactRoot, review, project, policy, kind, actorId }) {
  if (!GATE_KINDS.includes(kind)) {
    throw new HttpError(400, `未知门禁类型：${kind}`)
  }
  const context = buildReviewTargetContext({ review, project, policy })
  const target = ensureGateTarget(db, context)
  return startGateExecution({
    db,
    artifactRoot,
    target,
    project,
    policy,
    kind,
    actorId,
    diffProvider: async () =>
      getReviewDiff(
        project.location,
        review.merge_base ?? review.mergeBase,
        review.source_commit ?? review.sourceCommit,
      ),
  })
}
