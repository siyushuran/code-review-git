import { spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  HEADER_EXTENSIONS,
  SOURCE_EXTENSIONS,
  parseNinjaDepsOutput,
  pathKey,
  repoRelativePath,
  selectScanTargets,
} from './scan-parasoft-scope.mjs'

const SARIF_SCHEMA = 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json'
const PROJECT_CONFIG_EXTENSIONS = new Set(['.ewp'])
const BATCH_SIZE = 40
const SCAN_PLAN_VERSION = 1

const options = {
  cpptestRoot: 'D:\\cpptest',
  iarbuild: 'D:\\iar\\ewarm-9.70.1\\common\\bin\\iarbuild.exe',
  projectName: 'M2505',
  projectFile: 'IAR\\M2505.ewp',
  compilerFamily: 'iccarm_9_10',
  reportDir: '.stackgate\\misra-c-2012',
}

const optionNames = {
  '--cpptest-root': 'cpptestRoot',
  '--iarbuild': 'iarbuild',
  '--project-name': 'projectName',
  '--project-file': 'projectFile',
  '--compiler-family': 'compilerFamily',
  '--report-dir': 'reportDir',
}

for (let index = 2; index < process.argv.length; index += 2) {
  const key = optionNames[process.argv[index]]
  const value = process.argv[index + 1]
  if (!key || !value) throw new Error(`参数无效：${process.argv[index] || ''}`)
  options[key] = value
}

const checkout = process.cwd()

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function run(command, args, { capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: checkout,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: capture ? 'utf8' : undefined,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = capture ? `${result.stderr || ''}${result.stdout || ''}`.trim() : ''
    throw new Error(
      `${path.basename(command)} 执行失败（退出码 ${result.status ?? 'unknown'}）${detail ? `：${detail}` : ''}`,
    )
  }
  return capture ? result.stdout : ''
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

function bdfTranslationUnits(bdfPath) {
  const files = new Set()
  let workingDir = checkout
  for (const line of readFileSync(bdfPath, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('------- ')) {
      workingDir = checkout
      continue
    }
    if (line.startsWith('working_dir=')) {
      workingDir = line.slice('working_dir='.length)
      continue
    }
    if (!line.startsWith('arg=')) continue
    const argument = line.slice('arg='.length)
    if (!SOURCE_EXTENSIONS.has(path.extname(argument).toLowerCase())) continue
    const absolute = path.resolve(workingDir || checkout, argument)
    const relative = path.relative(checkout, absolute).replace(/\\/g, '/')
    if (relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)) {
      files.add(relative)
    }
  }
  return Array.from(files).sort()
}

function mergeReports(reports) {
  const merged = emptySarif()
  const ruleMap = new Map()
  const results = []
  let version = ''
  for (const report of reports) {
    for (const item of Array.isArray(report.runs) ? report.runs : []) {
      const driver = item.tool?.driver
      if (!version) version = String(driver?.semanticVersion || driver?.version || '')
      for (const rule of Array.isArray(driver?.rules) ? driver.rules : []) {
        if (rule.id && !ruleMap.has(rule.id)) ruleMap.set(rule.id, rule)
      }
      results.push(...(Array.isArray(item.results) ? item.results : []))
    }
  }
  const run = merged.runs[0]
  run.tool.driver.semanticVersion = version || run.tool.driver.semanticVersion
  run.tool.driver.rules = Array.from(ruleMap.values())
  run.results = results
  return merged
}

function repoFile(relative) {
  const normalized = repoRelativePath(checkout, relative)
  if (!normalized) throw new Error(`路径不在评审工作区内：${relative}`)
  return { relative: normalized, absolute: path.resolve(checkout, normalized) }
}

function parseGitChanges(base, source) {
  const output = run(
    'git',
    ['diff', '--name-status', '-z', '--find-renames', base, source, '--'],
    { capture: true },
  )
  const tokens = output.split('\0')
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
    const filePath = tokens[index++] || ''
    files.push({
      path: filePath,
      oldPath: code.startsWith('D') ? filePath : '',
      status: code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified',
    })
  }
  return files
}

function readChangedFiles(base, source) {
  const inputFile = String(process.env.STACKGATE_SCAN_INPUT || '').trim()
  if (inputFile && existsSync(inputFile)) {
    const document = JSON.parse(readFileSync(inputFile, 'utf8'))
    if (!document || !Array.isArray(document.files)) {
      throw new Error('扫描变更输入缺少 files 数组')
    }
    return document.files.map((file) => ({
      path: String(file.path || ''),
      oldPath: String(file.oldPath || ''),
      status: String(file.status || 'modified'),
    }))
  }
  if (!base || !source) {
    throw new Error('缺少 STACKGATE_BASE_COMMIT 或 STACKGATE_SOURCE_COMMIT')
  }
  return parseGitChanges(base, source)
}

function readScanPlan() {
  const planFile = String(process.env.STACKGATE_SCAN_PLAN || '').trim()
  if (!planFile || !existsSync(planFile)) {
    throw new Error('缺少源扫描计划，无法保持基线扫描范围一致')
  }
  const plan = JSON.parse(readFileSync(planFile, 'utf8'))
  if (!plan || plan.version !== SCAN_PLAN_VERSION || !Array.isArray(plan.targets)) {
    throw new Error('源扫描计划无效')
  }
  return plan
}

function writeScanPlan(plan) {
  const planFile = String(process.env.STACKGATE_SCAN_PLAN || '').trim()
  if (!planFile) return
  mkdirSync(path.dirname(planFile), { recursive: true })
  writeFileSync(planFile, JSON.stringify(plan, null, 2))
}

function escapeNinjaPath(value) {
  return String(value || '')
    .replace(/\$/g, '$$$$')
    .replace(/ /g, '$ ')
    .replace(/:/g, '$:')
}

function loadNinjaDependencies(projectUnits, iarbuild, projectFile) {
  const projectDir = path.dirname(projectFile)
  let ninjaDepsFiles = []
  try {
    ninjaDepsFiles = globSync('**/.ninja_deps', { cwd: projectDir })
      .map((relative) => path.resolve(projectDir, relative))
      .filter((file) => isInside(checkout, file))
      .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)
  } catch {
    ninjaDepsFiles = []
  }
  if (ninjaDepsFiles.length === 0) {
    return {
      dependencies: null,
      reason: '未找到 IAR 构建生成的 .ninja_deps',
    }
  }
  const buildDir = path.dirname(ninjaDepsFiles[0])
  const ninja = path.join(
    path.dirname(iarbuild),
    process.platform === 'win32' ? 'ninja.exe' : 'ninja',
  )
  if (!existsSync(ninja)) {
    return { dependencies: null, reason: `Ninja 工具不存在：${ninja}` }
  }
  const compileFile = path.join(outputRoot, 'compile_commands.json')
  try {
    run(
      iarbuild,
      [projectFile, '-compdb', 'Debug', '-output', compileFile],
      { capture: true },
    )
  } catch (error) {
    return { dependencies: null, reason: `生成编译数据库失败：${error.message}` }
  }
  if (!existsSync(compileFile)) {
    return { dependencies: null, reason: 'IAR 未生成 compile_commands.json' }
  }
  let compileEntries
  try {
    compileEntries = JSON.parse(readFileSync(compileFile, 'utf8'))
  } catch (error) {
    return { dependencies: null, reason: `compile_commands.json 解析失败：${error.message}` }
  }
  if (!Array.isArray(compileEntries)) {
    return { dependencies: null, reason: 'compile_commands.json 结构无效' }
  }
  const unitByKey = new Map(projectUnits.map((unit) => [pathKey(unit), unit]))
  const outputUnits = new Map()
  const entryByUnit = new Map()
  for (const entry of compileEntries) {
    if (!entry || typeof entry !== 'object') continue
    const relative = repoRelativePath(checkout, entry.file)
    const unit = relative ? unitByKey.get(pathKey(relative)) : undefined
    if (!unit || entryByUnit.has(pathKey(unit)) || !entry.output) continue
    const output = String(entry.output).replace(/\\/g, '/')
    outputUnits.set(pathKey(output), unit)
    entryByUnit.set(pathKey(unit), { unit, output })
  }
  const missingEntries = projectUnits.filter((unit) => !entryByUnit.has(pathKey(unit)))
  if (missingEntries.length > 0) {
    return {
      dependencies: null,
      reason: `compile_commands.json 缺少 ${missingEntries.length} 个 BDF 翻译单元`,
    }
  }
  const entries = Array.from(entryByUnit.values())
  const probeFile = path.join(outputRoot, 'ninja-probe.ninja')
  writeFileSync(
    probeFile,
    `${entries.map(({ output }) => `build ${escapeNinjaPath(output)}: phony`).join('\n')}\n`,
  )
  const dependencies = new Map()
  const seen = new Set()
  for (let offset = 0; offset < entries.length; offset += BATCH_SIZE) {
    const batch = entries.slice(offset, offset + BATCH_SIZE).map((entry) => entry.output)
    let output
    try {
      output = run(
        ninja,
        ['-C', buildDir, '-f', probeFile, '-t', 'deps', ...batch],
        { capture: true },
      )
    } catch (error) {
      return { dependencies: null, reason: `读取 Ninja 依赖失败：${error.message}` }
    }
    const parsed = parseNinjaDepsOutput({
      text: output,
      outputUnits,
      root: checkout,
    })
    if (parsed.invalidUnits.length > 0) {
      return {
        dependencies: null,
        reason: `Ninja 依赖记录不完整或已过期（${parsed.invalidUnits.length} 个翻译单元）`,
      }
    }
    for (const [key, values] of parsed.dependencies) dependencies.set(key, values)
    for (const key of parsed.seenUnits) seen.add(key)
  }
  const missingDependencies = entries.filter((entry) => !seen.has(pathKey(entry.unit)))
  if (missingDependencies.length > 0) {
    return {
      dependencies: null,
      reason: `Ninja 缺少 ${missingDependencies.length} 个翻译单元的依赖记录`,
    }
  }
  return { dependencies, reason: '' }
}

const baseCommit = String(process.env.STACKGATE_BASE_COMMIT || '').trim()
const sourceCommit = String(process.env.STACKGATE_SOURCE_COMMIT || '').trim()
const scanMode = process.env.STACKGATE_SCAN_MODE === 'baseline' ? 'baseline' : 'source'

const reportDir = path.resolve(checkout, options.reportDir)
if (!isInside(checkout, reportDir)) throw new Error('MISRA SARIF 输出目录必须位于评审工作区内')
mkdirSync(reportDir, { recursive: true })
const finalReport = path.join(reportDir, 'report.sarif')

let changedFiles = []
let headerChanged = false
let changedSources = []
if (scanMode === 'source') {
  changedFiles = readChangedFiles(baseCommit, sourceCommit)
  headerChanged = changedFiles.some(
    (file) =>
      HEADER_EXTENSIONS.has(path.extname(file.path).toLowerCase()) ||
      HEADER_EXTENSIONS.has(path.extname(file.oldPath || '').toLowerCase()),
  )
  const projectConfigChanged = changedFiles.some(
    (file) =>
      file.status !== 'deleted' &&
      PROJECT_CONFIG_EXTENSIONS.has(path.extname(file.path).toLowerCase()),
  )
  changedSources = changedFiles
    .filter(
      (file) =>
        file.status !== 'deleted' &&
        SOURCE_EXTENSIONS.has(path.extname(file.path).toLowerCase()) &&
        existsSync(repoFile(file.path).absolute),
    )
    .map((file) => repoFile(file.path).relative)
    .sort()
  if (!headerChanged && !projectConfigChanged && changedSources.length === 0) {
    writeScanPlan({
      version: SCAN_PLAN_VERSION,
      mode: 'source',
      baseCommit,
      sourceCommit,
      scope: 'changed-units',
      fallbackReason: '',
      dependencyGraph: 'not-required',
      changedFiles: changedFiles.length,
      changedHeaders: [],
      changedSources: [],
      projectUnits: null,
      targets: [],
    })
    writeFileSync(finalReport, JSON.stringify(emptySarif()))
    console.log('MISRA C:2012 无待扫描的 C/C++ 翻译单元，已写入空 SARIF 报告')
    process.exit(0)
  }
} else {
  const sourcePlan = readScanPlan()
  const requested = Array.from(
    new Set(sourcePlan.targets.map((target) => repoFile(target).relative)),
  )
  const existing = requested.filter((target) => existsSync(repoFile(target).absolute))
  if (existing.length === 0) {
    writeFileSync(finalReport, JSON.stringify(emptySarif()))
    console.log('MISRA C:2012 基线不存在待扫描翻译单元，已写入空 SARIF 报告')
    process.exit(0)
  }
}

const cpptestcli = path.resolve(options.cpptestRoot, 'cpptestcli.exe')
const traceCandidate = path.resolve(options.cpptestRoot, 'bin', 'cpptesttrace.exe')
const cpptesttrace = existsSync(traceCandidate)
  ? traceCandidate
  : path.resolve(options.cpptestRoot, 'cpptesttrace.exe')
const iarbuild = path.resolve(options.iarbuild)
const projectFile = path.resolve(checkout, options.projectFile)
if (!isInside(checkout, projectFile)) throw new Error('IAR 工程文件必须位于评审工作区内')
for (const [label, file] of [
  ['C/C++test CLI', cpptestcli],
  ['C/C++test Trace', cpptesttrace],
  ['IAR 构建工具', iarbuild],
  ['IAR 工程文件', projectFile],
]) {
  if (!existsSync(file)) throw new Error(`${label}不存在：${file}`)
}

run('git', ['submodule', 'update', '--init', '--recursive'])

const outputRoot = path.join(checkout, '.stackgate')
const bdf = path.join(outputRoot, `${options.projectName}_CPPTEST.bdf`)
run(cpptesttrace, [
  `--cpptesttraceProjectName=${options.projectName}`,
  '--cpptesttraceResponseFileOption=-f',
  `--cpptesttraceOutputFile=${bdf}`,
  iarbuild,
  options.projectFile,
  '-build',
  'Debug',
])
if (!existsSync(bdf)) throw new Error('C/C++test 未生成 BDF 工程文件')

const projectUnits = bdfTranslationUnits(bdf)
let targets = []
if (scanMode === 'baseline') {
  const sourcePlan = readScanPlan()
  const unitByKey = new Map(projectUnits.map((unit) => [pathKey(unit), unit]))
  const requested = Array.from(new Set(sourcePlan.targets)).sort()
  targets = requested
    .map((target) => unitByKey.get(pathKey(target)))
    .filter(Boolean)
  targets = Array.from(new Set(targets)).sort()
  if (targets.length === 0) {
    writeFileSync(finalReport, JSON.stringify(emptySarif()))
    console.log('MISRA C:2012 基线构建中无源扫描计划对应的翻译单元，已写入空 SARIF 报告')
    process.exit(0)
  }
  console.log(
    `MISRA C:2012 基线采用与源扫描一致的范围：${targets.length}/${requested.length} 个翻译单元`,
  )
} else {
  const projectUnitSet = new Set(projectUnits.map(pathKey))
  const missingUnits = changedSources.filter((file) => !projectUnitSet.has(pathKey(file)))
  if (missingUnits.length > 0) {
    throw new Error(`变更源文件未包含在 IAR 构建的 BDF 中：${missingUnits.join('、')}`)
  }
  let dependencies = null
  let dependencyReason = ''
  const projectConfigChanged = changedFiles.some(
    (file) =>
      file.status !== 'deleted' &&
      PROJECT_CONFIG_EXTENSIONS.has(path.extname(file.path).toLowerCase()),
  )
  if (headerChanged && !projectConfigChanged) {
    const graph = loadNinjaDependencies(projectUnits, iarbuild, projectFile)
    dependencies = graph.dependencies
    dependencyReason = graph.reason
  }
  const selection = selectScanTargets({
    changedFiles,
    projectUnits,
    dependencies,
    dependencyReason,
    forceFullReason: projectConfigChanged ? 'project_config_changed' : '',
  })
  if (selection.missingChangedSources.length > 0) {
    throw new Error(
      `变更源文件未包含在 IAR 构建的 BDF 中：${selection.missingChangedSources.join('、')}`,
    )
  }
  targets = selection.targets
  writeScanPlan({
    version: SCAN_PLAN_VERSION,
    mode: 'source',
    baseCommit,
    sourceCommit,
    scope: selection.scope,
    fallbackReason: selection.fallbackReason,
    dependencyGraph: dependencies
      ? 'ninja-deps'
      : projectConfigChanged
        ? 'not-required'
        : 'unavailable',
    changedFiles: changedFiles.length,
    changedHeaders: selection.changedHeaders,
    changedSources: selection.changedSources,
    projectUnits: projectUnits.length,
    targets,
  })
  if (targets.length === 0) {
    writeFileSync(finalReport, JSON.stringify(emptySarif()))
    console.log('MISRA C:2012 变更未影响可扫描的 C/C++ 翻译单元，已写入空 SARIF 报告')
    process.exit(0)
  }
  if (selection.scope === 'changed-units') {
    console.log(`MISRA C:2012 仅扫描本次变更的 ${targets.length} 个翻译单元`)
  } else if (selection.scope === 'impacted-units') {
    console.log(`MISRA C:2012 头文件变更通过依赖图命中 ${targets.length} 个翻译单元`)
  } else {
    console.log(
      `MISRA C:2012 头文件变更回退扫描全部 ${targets.length} 个翻译单元（${selection.fallbackReason || '依赖图不可用'}）`,
    )
  }
}

const workspaceDir = path.join(outputRoot, 'cpptest-workspace')
const batchRoot = path.join(outputRoot, 'cpptest-batches')
const reports = []
for (let offset = 0, batch = 1; offset < targets.length; offset += BATCH_SIZE, batch += 1) {
  const batchTargets = targets.slice(offset, offset + BATCH_SIZE)
  const batchDir = path.join(batchRoot, `batch-${batch}`)
  mkdirSync(batchDir, { recursive: true })
  const args = [
    '-data',
    workspaceDir,
    ...(batch === 1 ? ['-bdf', bdf] : []),
    '-config',
    'builtin://MISRA C 2012',
    '-property',
    `bdf.import.compiler.family=${options.compilerFamily}`,
    '-property',
    'report.format=sarif',
    '-report',
    batchDir,
  ]
  for (const file of batchTargets) {
    args.push('-resource', `${options.projectName}/${file.replace(/\\/g, '/')}`)
  }
  run(cpptestcli, args)
  const batchReport = path.join(batchDir, 'report.sarif')
  if (!existsSync(batchReport)) throw new Error(`C/C++test 未生成 SARIF 报告：${batchReport}`)
  reports.push(JSON.parse(readFileSync(batchReport, 'utf8')))
}

const merged = mergeReports(reports)
writeFileSync(finalReport, JSON.stringify(merged))
console.log(`MISRA C:2012 扫描完成 · ${merged.runs[0].results.length} 条发现`)
