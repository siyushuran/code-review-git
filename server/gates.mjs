import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, globSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  audit,
  DEFAULT_PROJECT_SETTINGS,
  normalizeProjectSettings,
  nowIso,
  parseJson,
  transaction,
} from './db.mjs'
import {
  getReviewDiff,
  HttpError,
  isPathInside,
  runProcess,
  withCheckout,
} from './git.mjs'

export const GATE_KINDS = ['static', 'scan', 'build', 'test', 'resource']

export const GATE_LABELS = {
  static: '内部静态规则',
  scan: '外部规范扫描',
  build: '交叉编译 / 构建',
  test: '单元测试与覆盖率',
  resource: '资源占用分析',
}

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

function fingerprintOf(reviewId, filePath, line, ruleId, message) {
  return createHash('sha256')
    .update(`${reviewId}|${filePath}|${line}|${ruleId}|${message}`)
    .digest('hex')
}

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

function commandEnvironment(review, checkout, run) {
  const sgDir = path.join(checkout, '.stackgate')
  mkdirSync(sgDir, { recursive: true })
  return {
    env: {
      STACKGATE_REVIEW_ID: String(review.id),
      STACKGATE_SOURCE_REF: review.source_ref,
      STACKGATE_TARGET_REF: review.target_ref,
      STACKGATE_SOURCE_COMMIT: review.source_commit,
      STACKGATE_WORKDIR: checkout,
      STACKGATE_RUN_ID: String(run.id),
    },
    sgDir,
  }
}

async function runConfiguredCommand(config, review, checkout, run, defaultTimeout = 300) {
  const { env, sgDir } = commandEnvironment(review, checkout, run)
  const result = await runProcess(config.command, [], {
    cwd: checkout,
    shell: true,
    env: {
      ...env,
      STACKGATE_OUTPUT_DIR: sgDir,
    },
    timeoutMs: Math.max(10, Number(config.timeoutSec) || defaultTimeout) * 1000,
    maxOutputBytes: 5 * 1024 * 1024,
  })
  const output = [
    `$ ${config.command}`,
    result.stdout,
    result.stderr,
    result.timedOut ? `[超时] 超过 ${config.timeoutSec || defaultTimeout} 秒，进程已终止` : '',
    result.overflow ? '[输出已截断]' : '',
  ]
    .filter(Boolean)
    .join('\n')
  return { ...result, output, checkout, sgDir }
}

function changedLinesFromDiff(diff) {
  const result = new Map()
  for (const file of diff.files) {
    if (file.status === 'deleted' || file.binary) continue
    const lines = []
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'add' && line.new !== null) {
          lines.push({ line: line.new, code: line.code })
        }
      }
    }
    result.set(file.path, lines)
  }
  return result
}

function replaceFindings(db, reviewId, runId, tool, findings) {
  db.prepare('DELETE FROM findings WHERE review_id = ? AND tool = ?').run(reviewId, tool)
  const insert = db.prepare(`
    INSERT INTO findings (
      review_id, run_id, file_path, line, rule_id, category, severity, message, tool, fingerprint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const timestamp = nowIso()
  for (const finding of findings) {
    insert.run(
      reviewId,
      runId,
      finding.filePath,
      finding.line,
      finding.ruleId,
      finding.category,
      finding.severity,
      finding.message,
      finding.tool,
      fingerprintOf(reviewId, finding.filePath, finding.line, finding.ruleId, finding.message),
      timestamp,
    )
  }
}

function unresolvedBlockingCount(db, reviewId, tool, timestamp = nowIso()) {
  return db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM findings f
      WHERE f.review_id = ? AND f.tool = ? AND f.severity = 'blocking'
        AND NOT EXISTS (
          SELECT 1 FROM exemptions e
          WHERE e.review_id = f.review_id
            AND e.fingerprint = f.fingerprint
            AND e.expires_at >= ?
        )
    `,
    )
    .get(reviewId, tool, timestamp).count
}

function parseSarifPathInside(checkout, configuredPath) {
  if (!configuredPath) return null
  const target = path.resolve(checkout, configuredPath)
  if (!isPathInside(checkout, target)) {
    throw new HttpError(400, 'SARIF 路径必须位于评审工作区内')
  }
  return target
}

function collectArtifacts(db, artifactRoot, review, runId, checkout, patterns) {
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
  const relativeDir = path.join(String(review.id), String(runId))
  const targetDir = path.join(artifactRoot, relativeDir)
  mkdirSync(targetDir, { recursive: true })
  const inserted = []
  sorted.forEach((relativePath, index) => {
    const source = path.resolve(checkout, relativePath)
    const buffered = readFileSync(source)
    const uniqueName = `${String(index + 1).padStart(2, '0')}-${path.basename(relativePath)}`
    const storedRelative = path.join(relativeDir, uniqueName)
    copyFileSync(source, path.join(artifactRoot, storedRelative))
    const sha256 = createHash('sha256').update(buffered).digest('hex')
    const result = db
      .prepare(
        `
        INSERT INTO artifacts (
          review_id, gate_run_id, file_name, original_path, stored_path, sha256, size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        review.id,
        runId,
        path.basename(relativePath),
        relativePath,
        storedRelative.replace(/\\/g, '/'),
        sha256,
        buffered.length,
        nowIso(),
      )
    inserted.push({
      id: Number(result.lastInsertRowid),
      fileName: path.basename(relativePath),
      originalPath: relativePath,
      sha256,
      size: buffered.length,
    })
  })
  return inserted
}

async function executeStatic(db, review, diff, run) {
  const settings = normalizeProjectSettings(parseJson(review.project_settings_json, {}))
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
  replaceFindings(db, review.id, run.id, 'StackGate 内置规则', findings)
  const blocking = findings.filter((finding) => finding.severity === 'blocking').length
  const unresolved = unresolvedBlockingCount(db, review.id, 'StackGate 内置规则')
  const advisory = findings.filter((finding) => finding.severity === 'advisory').length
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
    },
  }
}

async function executeScan(db, review, settings, checkout, run, base) {
  db.prepare(
    `DELETE FROM findings WHERE review_id = ? AND tool <> 'StackGate 内置规则'`,
  ).run(review.id)
  const sarifPath = parseSarifPathInside(checkout, settings.scan.sarifPath)
  const result = await runConfiguredCommand(settings.scan, review, checkout, run)
  let findings = []
  let tool = '外部扫描工具'
  let parseWarning = ''
  if (sarifPath && existsSync(sarifPath)) {
    const parsed = parseSarif(readFileSync(sarifPath, 'utf8'), tool)
    findings = parsed.findings
    tool = parsed.tool
    replaceFindings(db, review.id, run.id, tool, findings)
  } else if (sarifPath) {
    parseWarning = '命令执行完成，但未找到配置的 SARIF 报告文件。'
  }
  const commandOk = result.code === 0 && !result.timedOut && !parseWarning
  const unexemptBlocking = sarifPath ? unresolvedBlockingCount(db, review.id, tool) : 0
  const passed = commandOk && unexemptBlocking === 0
  return {
    ...base,
    status: passed ? 'passed' : 'failed',
    summary: passed
      ? `外部扫描通过 · ${findings.length} 条报告`
      : result.timedOut
        ? '外部扫描超时'
        : parseWarning || `命令退出码 ${result.code} · ${unexemptBlocking} 项强制发现`,
    output: truncate(`${result.output}${parseWarning ? `\n${parseWarning}` : ''}`),
    details: {
      exitCode: result.code,
      timedOut: result.timedOut,
      tool,
      findings: findings.length,
      blocking: findings.filter((finding) => finding.severity === 'blocking').length,
      sarifPath: settings.scan.sarifPath || null,
    },
  }
}

async function executeBuild(db, artifactRoot, review, settings, checkout, run, base) {
  const result = await runConfiguredCommand(settings.build, review, checkout, run)
  const artifacts =
    result.code === 0
      ? collectArtifacts(
          db,
          artifactRoot,
          review,
          run.id,
          checkout,
          settings.build.artifacts,
        )
      : []
  const passed = result.code === 0 && !result.timedOut
  return {
    ...base,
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
  }
}

async function executeTest(db, review, policy, settings, checkout, run, base) {
  const result = await runConfiguredCommand(settings.test, review, checkout, run)
  const thresholds = {
    line: Number(policy.line_coverage) || 0,
    branch: Number(policy.branch_coverage) || 0,
    mcdc: Number(policy.mcdc_coverage) || 0,
  }
  const needsCoverage = thresholds.line > 0 || thresholds.branch > 0 || thresholds.mcdc > 0
  let coverage = null
  let coverageError = ''
  if (needsCoverage) {
    if (!settings.test.coveragePath) {
      coverageError = '策略要求覆盖率，但项目未配置覆盖率报告路径'
    } else {
      const coverageFile = path.resolve(checkout, settings.test.coveragePath)
      if (!isPathInside(checkout, coverageFile)) {
        coverageError = '覆盖率报告路径必须位于评审工作区内'
      } else if (!existsSync(coverageFile)) {
        coverageError = `未找到覆盖率报告：${settings.test.coveragePath}`
      } else {
        try {
          coverage = parseCoverage(
            readFileSync(coverageFile, 'utf8'),
            path.extname(coverageFile),
          )
          const missing = []
          for (const [key, threshold] of Object.entries(thresholds)) {
            if (threshold > 0 && (coverage[key] === null || !Number.isFinite(coverage[key]))) {
              missing.push(key)
            }
          }
          if (missing.length > 0) coverageError = `覆盖率报告缺少指标：${missing.join(', ')}`
        } catch (error) {
          coverageError = `覆盖率报告解析失败：${error.message}`
        }
      }
    }
  }
  const thresholdFailures =
    coverage && !coverageError
      ? Object.entries(thresholds)
          .filter(([key, threshold]) => threshold > 0 && coverage[key] < threshold)
          .map(([key, threshold]) => `${key} ${coverage[key].toFixed(1)}% < ${threshold}%`)
      : []
  const passed =
    result.code === 0 && !result.timedOut && !coverageError && thresholdFailures.length === 0
  const coverageSummary = coverage
    ? ` · 行 ${coverage.line ?? '—'}% / 分支 ${coverage.branch ?? '—'}% / MC-DC ${coverage.mcdc ?? '—'}%`
    : ''
  return {
    ...base,
    status: passed ? 'passed' : 'failed',
    summary: passed
      ? `测试通过${coverageSummary}`
      : result.timedOut
        ? '测试超时'
        : coverageError || thresholdFailures.join('；') || `测试失败 · 退出码 ${result.code}`,
    output: truncate(result.output),
    details: {
      exitCode: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      thresholds,
      coverage,
      coverageError: coverageError || null,
      thresholdFailures,
      coveragePath: settings.test.coveragePath || null,
    },
  }
}

async function executeResource(review, settings, checkout, run, base) {
  const result = await runConfiguredCommand(settings.resource, review, checkout, run)
  const config = settings.resource
  let metrics = null
  let metricsError = ''
  const hasBudget = config.flashBudgetBytes || config.ramBudgetBytes || config.stackBudgetBytes
  if (hasBudget || config.metricsPath) {
    if (!config.metricsPath) {
      metricsError = '已配置资源预算，但未配置 metrics JSON 路径'
    } else {
      const metricsFile = path.resolve(checkout, config.metricsPath)
      if (!isPathInside(checkout, metricsFile)) {
        metricsError = '资源报告路径必须位于评审工作区内'
      } else if (!existsSync(metricsFile)) {
        metricsError = `未找到资源报告：${config.metricsPath}`
      } else {
        try {
          const parsed = JSON.parse(readFileSync(metricsFile, 'utf8'))
          metrics = {
            flashBytes: Number(parsed.flashBytes),
            ramBytes: Number(parsed.ramBytes),
            stackBytes: Number(parsed.stackBytes),
            heapBytes: parsed.heapBytes === undefined ? null : Number(parsed.heapBytes),
          }
          if (
            !Number.isFinite(metrics.flashBytes) ||
            !Number.isFinite(metrics.ramBytes) ||
            !Number.isFinite(metrics.stackBytes) ||
            metrics.flashBytes < 0 ||
            metrics.ramBytes < 0 ||
            metrics.stackBytes < 0 ||
            (metrics.heapBytes !== null && (!Number.isFinite(metrics.heapBytes) || metrics.heapBytes < 0))
          ) {
            metricsError = '资源 JSON 必须包含非负数值字段 flashBytes、ramBytes、stackBytes、heapBytes'
          }
        } catch (error) {
          metricsError = `资源报告解析失败：${error.message}`
        }
      }
    }
  }
  const violations = []
  if (metrics && !metricsError) {
    if (config.flashBudgetBytes && metrics.flashBytes > config.flashBudgetBytes) {
      violations.push(`Flash ${metrics.flashBytes} > ${config.flashBudgetBytes}`)
    }
    if (config.ramBudgetBytes && metrics.ramBytes > config.ramBudgetBytes) {
      violations.push(`RAM ${metrics.ramBytes} > ${config.ramBudgetBytes}`)
    }
    if (config.stackBudgetBytes && metrics.stackBytes > config.stackBudgetBytes) {
      violations.push(`Stack ${metrics.stackBytes} > ${config.stackBudgetBytes}`)
    }
  }
  const passed = result.code === 0 && !result.timedOut && !metricsError && violations.length === 0
  return {
    ...base,
    status: passed ? 'passed' : 'failed',
    summary: passed
      ? metrics
        ? `资源预算内 · Flash ${metrics.flashBytes} B / RAM ${metrics.ramBytes} B / Stack ${metrics.stackBytes} B`
        : '资源分析命令执行通过'
      : result.timedOut
        ? '资源分析超时'
        : metricsError || violations.join('；') || `资源分析失败 · 退出码 ${result.code}`,
    output: truncate(result.output),
    details: {
      exitCode: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      metrics,
      metricsError: metricsError || null,
      violations,
      budgets: {
        flashBytes: config.flashBudgetBytes,
        ramBytes: config.ramBudgetBytes,
        stackBytes: config.stackBudgetBytes,
      },
    },
  }
}

async function finalizeRun(db, review, run, actorId, result) {
  const finishedAt = nowIso()
  const durationMs = result.durationMs ?? Date.now() - run.startedAtMs
  transaction(db, () => {
    db.prepare(
      `
      UPDATE gate_runs
      SET status = ?, summary = ?, output = ?, details_json = ?, finished_at = ?, duration_ms = ?
      WHERE id = ?
    `,
    ).run(
      result.status,
      truncate(result.summary, 500),
      truncate(result.output),
      JSON.stringify(result.details ?? {}),
      finishedAt,
      durationMs,
      run.id,
    )
    audit(db, {
      actorId,
      action: `gate.${run.kind}.${result.status}`,
      entityType: 'review',
      entityId: review.id,
      detail: { runId: run.id, kind: run.kind, summary: result.summary },
    })
  })
}

export function startGateRun({ db, artifactRoot, review, project, policy, kind, actorId }) {
  if (!GATE_KINDS.includes(kind)) {
    throw new HttpError(400, `未知门禁类型：${kind}`)
  }
  const running = db
    .prepare(
      `SELECT id FROM gate_runs WHERE review_id = ? AND kind = ? AND status = 'running' LIMIT 1`,
    )
    .get(review.id, kind)
  if (running) throw new HttpError(409, '该门禁正在运行，请等待当前任务结束')

  const settings = normalizeProjectSettings(parseJson(project.settings_json, {}))
  const commandKey = kind === 'static' ? null : kind
  const command =
    commandKey && settings[commandKey] && typeof settings[commandKey].command === 'string'
      ? settings[commandKey].command.trim()
      : ''
  const startedAt = nowIso()
  const insert = db
    .prepare(
      `
      INSERT INTO gate_runs (
        review_id, kind, status, summary, output, details_json, invoked_by, started_at
      ) VALUES (?, ?, ?, ?, '', '{}', ?, ?)
    `,
    )
    .run(
      review.id,
      kind,
      kind !== 'static' && !command ? 'not_configured' : 'running',
      kind !== 'static' && !command ? '尚未在项目设置中配置命令' : '正在执行',
      actorId,
      startedAt,
    )
  const runId = Number(insert.lastInsertRowid)
  if (kind !== 'static' && !command) {
    db.prepare('UPDATE gate_runs SET finished_at = ?, duration_ms = 0 WHERE id = ?').run(
      nowIso(),
      runId,
    )
    return { runId, status: 'not_configured' }
  }

  const run = { id: runId, kind, startedAtMs: Date.now() }
  setImmediate(async () => {
    let result
    try {
      result = await withCheckout(project.location, review.source_commit, async (checkout) => {
        const diff = await getReviewDiff(project.location, review.merge_base, review.source_commit)
        const base = { durationMs: null }
        if (kind === 'static') return executeStatic(db, { ...review, project_settings_json: project.settings_json }, diff, run)
        if (kind === 'scan') {
          return executeScan(db, review, settings, checkout, run, base)
        }
        if (kind === 'build') {
          return executeBuild(db, artifactRoot, review, settings, checkout, run, base)
        }
        if (kind === 'test') {
          return executeTest(db, review, policy, settings, checkout, run, base)
        }
        return executeResource(review, settings, checkout, run, base)
      })
    } catch (error) {
      result = {
        status: 'failed',
        summary: `门禁执行异常：${error.message}`,
        output: error.stack || error.message,
        details: { error: error.message },
      }
    }
    await finalizeRun(db, review, run, actorId, result)
  })
  return { runId, status: 'running' }
}
