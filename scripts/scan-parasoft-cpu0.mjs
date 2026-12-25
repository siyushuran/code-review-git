import { spawnSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  SOURCE_EXTENSIONS,
  pathKey,
  repoRelativePath,
  selectScanTargets,
} from './scan-parasoft-scope.mjs'

const SARIF_SCHEMA = 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json'
const CXX_EXTENSIONS = new Set(['.cc', '.cpp', '.cxx'])
const BATCH_SIZE = 40
const BUILD_CONFIG_FILES = new Set(['.cproject', '.project', 'makefile.targets'])
const OPTION_NAMES = {
  '--cpptest-root': 'cpptestRoot',
  '--eclipse': 'eclipse',
  '--toolchain': 'toolchain',
  '--make': 'make',
  '--project-path': 'projectPath',
  '--project-name': 'projectName',
  '--report-dir': 'reportDir',
  '--compiler-family': 'compilerFamily',
}

const defaults = {
  cpptestRoot: 'D:\\cpptest',
  eclipse: 'C:\\RT-ThreadStudio\\eclipsec.exe',
  toolchain:
    'C:\\RT-ThreadStudio\\repo\\Extract\\ToolChain_Support_Packages\\NUCLEI\\RISC-V-GCC-NUCLEI\\2022.05',
  make: 'C:\\mingw64\\bin\\make.exe',
  projectPath: 'cpu0app/GC9005LIB',
  projectName: 'GC9005LIB',
  reportDir: '.stackgate/eclipse-misra',
  compilerFamily: 'gcc_10-64',
}

function parseOptions(argv) {
  const options = { ...defaults }
  for (let index = 2; index < argv.length; index += 2) {
    const name = OPTION_NAMES[argv[index]]
    const value = argv[index + 1]
    if (!name || !value) throw new Error(`参数无效：${argv[index] || ''}`)
    options[name] = value
  }
  return options
}

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function run(command, args, { cwd, env = process.env, timeout = 900_000, capture = true } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 40 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const output = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(
      `${path.basename(command)} 执行失败（退出码 ${result.status ?? 'unknown'}）${
        output ? `：${output.slice(-4000)}` : ''
      }`,
    )
  }
  return capture ? `${result.stdout || ''}${result.stderr || ''}`.trim() : ''
}

export function parseDependencyText(text, { checkout, debugDir, dependencyFile }) {
  const joined = String(text || '').replace(/\\\r?\n/g, ' ')
  const match = /^(.+?\.o):\s*(.+)$/s.exec(joined)
  if (!match) throw new Error(`无法解析 Eclipse 依赖文件：${dependencyFile}`)
  const rawTokens = match[2].match(/(?:\\.|[^\s])+/g) || []
  const tokens = rawTokens.map((token) =>
    token.replace(/\\([ :#\\])/g, '$1').replace(/\\/g, '/'),
  )
  const sourceAbsolute = /^[A-Za-z]:\//.test(tokens[0] || '') || path.isAbsolute(tokens[0] || '')
    ? path.resolve(tokens[0])
    : path.resolve(debugDir, tokens[0])
  const sourcePath = repoRelativePath(checkout, sourceAbsolute)
  if (!sourcePath) return null
  const extension = path.extname(sourcePath).toLowerCase()
  if (!SOURCE_EXTENSIONS.has(extension)) return null
  const targetPath = path.resolve(debugDir, match[1].replace(/\\/g, '/'))
  const objectTarget = path.relative(debugDir, targetPath).replace(/\\/g, '/')
  const dependencies = new Set([pathKey(sourcePath)])
  for (const token of tokens.slice(1)) {
    if (!token) continue
    const absolute = /^[A-Za-z]:\//.test(token) || path.isAbsolute(token)
      ? path.resolve(token)
      : path.resolve(debugDir, token)
    const relative = repoRelativePath(checkout, absolute)
    if (relative) dependencies.add(pathKey(relative))
  }
  return { sourcePath, objectTarget, dependencies }
}

function listDependencyFiles(directory) {
  const files = []
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(absolute)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.d')) files.push(absolute)
    }
  }
  return files.sort()
}

export function collectEclipseUnits({
  checkout,
  debugDir,
}) {
  const unitMap = new Map()
  const objectByKey = new Map()
  const dependencies = new Map()
  for (const dependencyFile of listDependencyFiles(debugDir)) {
    const parsed = parseDependencyText(readFileSync(dependencyFile, 'utf8'), {
      checkout,
      debugDir,
      dependencyFile,
    })
    if (!parsed) continue
    const key = pathKey(parsed.sourcePath)
    if (!unitMap.has(key)) unitMap.set(key, parsed.sourcePath)
    objectByKey.set(key, parsed.objectTarget)
    const current = dependencies.get(key) || new Set()
    for (const dependency of parsed.dependencies) current.add(dependency)
    dependencies.set(key, current)
  }
  const projectUnits = Array.from(unitMap.values()).sort()
  const resources = new Map()
  const resourceOwners = new Map()
  for (const unit of projectUnits) {
    const relative = `${path.basename(path.dirname(unit))}/${path.basename(unit)}`
    const existing = resourceOwners.get(relative)
    if (existing && existing !== unit) {
      throw new Error(`CPU0 扫描资源名冲突：${relative}（${existing} / ${unit}）`)
    }
    resourceOwners.set(relative, unit)
    resources.set(pathKey(unit), relative)
  }
  return { projectUnits, objectByKey, dependencies, resources }
}

function parseGitChanges(checkout, base, source) {
  const result = spawnSync(
    'git',
    ['-C', checkout, 'diff', '--name-status', '-z', '--find-renames', base, source, '--'],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 20 * 1024 * 1024 },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`读取变更文件失败：${(result.stderr || result.stdout || '').trim()}`)
  }
  const tokens = result.stdout.split('\0')
  const files = []
  for (let index = 0; index < tokens.length; ) {
    const code = String(tokens[index++] || '').trim()
    if (!code) continue
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[index++] || ''
      const newPath = tokens[index++] || ''
      files.push({
        path: newPath,
        oldPath,
        status: code.startsWith('R') ? 'renamed' : 'added',
      })
      continue
    }
    const changedPath = tokens[index++] || ''
    files.push({
      path: changedPath,
      oldPath: code.startsWith('A') ? '' : changedPath,
      status: code.startsWith('A')
        ? 'added'
        : code.startsWith('D')
          ? 'deleted'
          : 'modified',
    })
  }
  return files
}

function readChangedFiles(checkout, baseCommit, sourceCommit) {
  const inputFile = String(process.env.STACKGATE_SCAN_INPUT || '').trim()
  if (inputFile && existsSync(inputFile)) {
    const document = JSON.parse(readFileSync(inputFile, 'utf8'))
    if (!document || !Array.isArray(document.files)) {
      throw new Error('扫描变更输入缺少 files 数组')
    }
    return document.files.map((file) => ({
      path: String(file.path || '').replace(/\\/g, '/'),
      oldPath: String(file.oldPath || '').replace(/\\/g, '/'),
      status: String(file.status || 'modified'),
    }))
  }
  if (!baseCommit || !sourceCommit) {
    throw new Error('缺少 STACKGATE_BASE_COMMIT 或 STACKGATE_SOURCE_COMMIT')
  }
  return parseGitChanges(checkout, baseCommit, sourceCommit)
}

function readSourcePlan() {
  const planFile = String(process.env.STACKGATE_SCAN_PLAN || '').trim()
  if (!planFile || !existsSync(planFile)) {
    throw new Error('缺少源扫描计划，无法保持基线扫描范围一致')
  }
  const plan = JSON.parse(readFileSync(planFile, 'utf8'))
  if (!plan || plan.version !== 1 || !Array.isArray(plan.targets)) {
    throw new Error('源扫描计划无效')
  }
  return plan
}

function writeSourcePlan(plan) {
  const planFile = String(process.env.STACKGATE_SCAN_PLAN || '').trim()
  if (!planFile) return
  mkdirSync(path.dirname(planFile), { recursive: true })
  writeFileSync(planFile, JSON.stringify(plan, null, 2))
}

function emptySarif() {
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'C/C++test',
            semanticVersion: '2022.2.0',
            rules: [],
          },
        },
        results: [],
      },
    ],
  }
}

export function prepareBdfForProject({
  bdfFile,
  projectDir,
  outputFile,
}) {
  const raw = readFileSync(bdfFile, 'utf8')
  const parts = raw.split(/(?=^------- cpptestscan )/m).filter((part) => part.trim())
  if (parts.length === 0) throw new Error('cpptesttrace 未生成有效 BDF')
  const blocks = []
  for (const part of parts) {
    const lines = part.trimEnd().split(/\r?\n/)
    const workIndex = lines.findIndex((line) => line.startsWith('working_dir='))
    const argIndices = []
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].startsWith('arg=')) argIndices.push(index)
    }
    if (workIndex < 0 || argIndices.length === 0) throw new Error('BDF 编译单元缺少 working_dir 或参数')
    const originalWorkingDir = lines[workIndex].slice('working_dir='.length)
    const sourceIndex = argIndices[argIndices.length - 1]
    const sourceArg = lines[sourceIndex].slice('arg='.length)
    const sourceAbsolute = path.resolve(originalWorkingDir, sourceArg)
    const relative = path.relative(projectDir, sourceAbsolute).replace(/\\/g, '/')
    if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
      throw new Error(`扫描源文件不在 CPU0 工程目录内：${sourceArg}`)
    }
    lines[workIndex] = `working_dir=${projectDir}`
    lines[sourceIndex] = `arg=${relative}`
    blocks.push(lines.join('\n'))
  }
  writeFileSync(outputFile, `${blocks.join('\n')}\n`)
}

function makeEnvironment(options, shimDir) {
  const pathParts = [
    shimDir,
    path.join(options.toolchain, 'bin'),
    path.dirname(options.make),
    process.env.PATH || '',
  ]
  return {
    ...process.env,
    PATH: pathParts.filter(Boolean).join(path.delimiter),
    GCC_EXEC_PREFIX: `${path.join(options.toolchain, 'lib', 'gcc')}${path.sep}`,
  }
}

function ensureCompilerShim(options, shimDir) {
  mkdirSync(shimDir, { recursive: true })
  for (const [alias, source] of [
    ['gcc.exe', 'riscv-nuclei-elf-gcc.exe'],
    ['g++.exe', 'riscv-nuclei-elf-g++.exe'],
  ]) {
    const sourcePath = path.join(options.toolchain, 'bin', source)
    const targetPath = path.join(shimDir, alias)
    if (!existsSync(sourcePath)) throw new Error(`RISC-V 工具链文件不存在：${sourcePath}`)
    if (!existsSync(targetPath)) linkSync(sourcePath, targetPath)
  }
}

function mergeReports(reports) {
  const merged = emptySarif()
  const ruleMap = new Map()
  const results = []
  for (const report of reports) {
    for (const run of Array.isArray(report.runs) ? report.runs : []) {
      for (const rule of Array.isArray(run.tool?.driver?.rules) ? run.tool.driver.rules : []) {
        if (rule.id && !ruleMap.has(rule.id)) ruleMap.set(rule.id, rule)
      }
      results.push(...(Array.isArray(run.results) ? run.results : []))
    }
  }
  merged.runs[0].tool.driver.rules = Array.from(ruleMap.values())
  merged.runs[0].results = results
  return merged
}

function runAnalysisBatches({
  targets,
  options,
  resources,
  env,
  bdfFile,
  runDir,
  workspaceDir,
}) {
  const cTargets = targets.filter((unit) => !CXX_EXTENSIONS.has(path.extname(unit).toLowerCase()))
  const cxxTargets = targets.filter((unit) => CXX_EXTENSIONS.has(path.extname(unit).toLowerCase()))
  const batches = []
  for (const [language, units, config] of [
    ['c', cTargets, 'builtin://MISRA C 2012'],
    ['cxx', cxxTargets, 'builtin://MISRA C++ 2008'],
  ]) {
    for (let offset = 0; offset < units.length; offset += BATCH_SIZE) {
      batches.push({
        language,
        units: units.slice(offset, offset + BATCH_SIZE),
        config,
        index: batches.length + 1,
      })
    }
  }
  const reports = []
  const cpptestcli = path.join(options.cpptestRoot, 'cpptestcli.exe')
  for (const batch of batches) {
    const batchDir = path.join(runDir, `batch-${batch.index}`)
    mkdirSync(batchDir, { recursive: true })
    const args = [
      '-data',
      workspaceDir,
      '-bdf',
      bdfFile,
      '-config',
      batch.config,
      '-property',
      `bdf.import.compiler.family=${options.compilerFamily}`,
      '-property',
      'report.format=sarif',
      '-report',
      batchDir,
    ]
    for (const unit of batch.units) {
      const key = pathKey(unit)
      const relative = resources.get(key)
      if (!relative) throw new Error(`缺少 CPU0 扫描资源映射：${unit}`)
      args.push('-resource', `/${options.projectName}/${relative}`)
    }
    run(cpptestcli, args, { cwd: batchDir, env })
    const problemFile = readdirSync(batchDir).find((name) => name.startsWith('c++test_') && name.endsWith('.txt'))
    if (problemFile) {
      const detail = readFileSync(path.join(batchDir, problemFile), 'utf8').trim().slice(0, 1000)
      throw new Error(`Parasoft 未能完整分析 CPU0 批次 ${batch.index}：${detail}`)
    }
    const reportFile = path.join(batchDir, 'report.sarif')
    if (!existsSync(reportFile)) {
      throw new Error(`Parasoft 未生成 CPU0 SARIF 报告：${reportFile}`)
    }
    const report = JSON.parse(readFileSync(reportFile, 'utf8'))
    if (!report.runs?.[0]?.tool?.driver?.name) {
      throw new Error(`Parasoft CPU0 SARIF 报告缺少工具身份：${reportFile}`)
    }
    reports.push(report)
  }
  return mergeReports(reports)
}

async function main() {
  const options = parseOptions(process.argv)
  const checkout = process.cwd()
  const projectDir = path.resolve(checkout, options.projectPath)
  const debugDir = path.join(projectDir, 'Debug')
  const outputRoot = path.resolve(checkout, '.stackgate', 'eclipse-misra-run')
  const reportDir = path.resolve(checkout, options.reportDir)
  const finalReport = path.join(reportDir, 'report.sarif')
  if (!isInside(checkout, projectDir)) throw new Error('CPU0 工程目录必须位于评审工作区内')
  if (!isInside(checkout, reportDir)) throw new Error('CPU0 SARIF 输出目录必须位于评审工作区内')
  for (const [label, target] of [
    ['Eclipse', options.eclipse],
    ['RISC-V 工具链', options.toolchain],
    ['Make', options.make],
    ['C/C++test', path.join(options.cpptestRoot, 'cpptestcli.exe')],
    ['cpptesttrace', path.join(options.cpptestRoot, 'bin', 'cpptesttrace.exe')],
  ]) {
    if (!existsSync(target)) throw new Error(`${label}不存在：${target}`)
  }
  mkdirSync(outputRoot, { recursive: true })
  mkdirSync(reportDir, { recursive: true })

  const buildEnv = makeEnvironment(options, path.join(options.toolchain, 'bin'))
  const workspaceDir = mkdtempSync(path.join(outputRoot, 'eclipse-workspace-'))
  const buildOutput = run(
    options.eclipse,
    [
      '-nosplash',
      '-application',
      'org.eclipse.cdt.managedbuilder.core.headlessbuild',
      '-data',
      workspaceDir,
      '-import',
      projectDir,
      '-build',
      `${options.projectName}/Debug`,
    ],
    { cwd: projectDir, env: buildEnv },
  )
  if (!existsSync(path.join(debugDir, 'makefile'))) {
    throw new Error(`Eclipse 未生成 CPU0 构建文件：${buildOutput.slice(-1000)}`)
  }
  if (!existsSync(path.join(debugDir, `${options.projectName}.elf`))) {
    throw new Error(`Eclipse 未生成 CPU0 ELF：${buildOutput.slice(-1000)}`)
  }

  const units = collectEclipseUnits({ checkout, debugDir })
  const mode = process.env.STACKGATE_SCAN_MODE === 'baseline' ? 'baseline' : 'source'
  let targets
  if (mode === 'baseline') {
    const sourcePlan = readSourcePlan()
    targets = sourcePlan.targets
      .map((unit) => units.projectUnits.find((item) => pathKey(item) === pathKey(unit)))
      .filter(Boolean)
  } else {
    const changedFiles = readChangedFiles(
      checkout,
      String(process.env.STACKGATE_BASE_COMMIT || '').trim(),
      String(process.env.STACKGATE_SOURCE_COMMIT || '').trim(),
    )
    const projectRelative = path.relative(checkout, projectDir).replace(/\\/g, '/')
    const forceFullReason = changedFiles.some((file) => {
      const normalized = String(file.path || '').replace(/\\/g, '/')
      return Array.from(BUILD_CONFIG_FILES).some(
        (name) => normalized === `${projectRelative}/${name}`,
      )
    })
      ? 'project_config_changed'
      : ''
    const selection = selectScanTargets({
      changedFiles,
      projectUnits: units.projectUnits,
      dependencies: units.dependencies,
      dependencyReason: 'Eclipse .d 依赖记录不完整',
      forceFullReason,
    })
    targets = selection.targets
    writeSourcePlan({
      version: 1,
      mode: 'source',
      projectPath: projectRelative,
      scope: selection.scope,
      targets,
      projectUnits: units.projectUnits.length,
      dependencyGraph: 'eclipse-d',
      fallbackReason: selection.fallbackReason,
      changedFiles: changedFiles.length,
      changedHeaders: selection.changedHeaders,
      changedSources: selection.changedSources,
      outsideScopeSources: selection.missingChangedSources,
      baseCommit: String(process.env.STACKGATE_BASE_COMMIT || ''),
      sourceCommit: String(process.env.STACKGATE_SOURCE_COMMIT || ''),
    })
  }

  if (targets.length === 0) {
    writeFileSync(finalReport, JSON.stringify(emptySarif()))
    console.log(`Parasoft ${options.projectName} 当前变更无待扫描翻译单元`)
    return
  }

  const runDir = mkdtempSync(path.join(outputRoot, 'analysis-'))
  const rawBdf = path.join(runDir, 'cpptest.bdf')
  const normalizedBdf = path.join(runDir, 'cpu0.bdf')
  const shimDir = path.join(runDir, 'bin')
  ensureCompilerShim(options, shimDir)
  const analysisEnv = makeEnvironment(options, shimDir)
  const cpptesttrace = path.join(options.cpptestRoot, 'bin', 'cpptesttrace.exe')
  const objectTargets = targets.map((unit) => {
    const objectTarget = units.objectByKey.get(pathKey(unit))
    if (!objectTarget) throw new Error(`CPU0 翻译单元缺少目标文件映射：${unit}`)
    return objectTarget
  })
  run(
    cpptesttrace,
    [
      `--cpptesttraceProjectName=${options.projectName}`,
      `--cpptesttraceOutputFile=${rawBdf}`,
      `--cpptesttraceWorkingDir=${debugDir}`,
      '--cpptesttraceTraceCommand=riscv-nuclei-elf-gcc(?:-[0-9.]+)?(?:\\.exe)?$|riscv-nuclei-elf-g\\+\\+(?:-[0-9.]+)?(?:\\.exe)?$',
      options.make,
      '-B',
      ...objectTargets,
    ],
    { cwd: debugDir, env: analysisEnv },
  )
  if (!existsSync(rawBdf)) throw new Error('cpptesttrace 未生成 CPU0 BDF')
  prepareBdfForProject({ bdfFile: rawBdf, projectDir, outputFile: normalizedBdf })
  const report = runAnalysisBatches({
    targets,
    options,
    resources: units.resources,
    env: analysisEnv,
    bdfFile: normalizedBdf,
    runDir,
    workspaceDir: path.join(runDir, 'workspace'),
  })
  writeFileSync(finalReport, JSON.stringify(report))
  console.log(
    `Parasoft CPU0 扫描完成 · ${targets.length} 个翻译单元 · ${report.runs[0].results.length} 条发现`,
  )
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (invokedAsScript) {
  main().catch((error) => {
    console.error(`[CPU0 外部扫描] ${error.message}`)
    process.exit(1)
  })
}
