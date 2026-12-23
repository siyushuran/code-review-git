import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApplication } from '../app.mjs'
import { normalizeProjectSettings, nowIso, policyRowToJson } from '../db.mjs'
import {
  compareScanFindings,
  findingCounts,
} from '../evidence.mjs'
import { startGateRun } from '../gates.mjs'
import {
  parseNinjaDepsOutput,
  pathKey,
  selectScanTargets,
} from '../../scripts/scan-parasoft-scope.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-scan-baseline-'))

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function initScenario(name, baselineSpec, sourceSpec) {
  const directory = path.join(tempRoot, name)
  mkdirSync(path.join(directory, 'src'), { recursive: true })
  mkdirSync(path.join(directory, 'tools'), { recursive: true })
  writeFileSync(path.join(directory, 'src', 'app.c'), 'int app_value(void) { return 1; }\n')
  writeFileSync(
    path.join(directory, 'tools', 'scan.mjs'),
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
const spec = JSON.parse(readFileSync('scan-spec.json', 'utf8'))
const mode = process.env.STACKGATE_SCAN_MODE === 'baseline' ? 'baseline' : 'source'
if (mode === 'baseline' && spec.baseline.skipReport) process.exit(0)
mkdirSync('reports', { recursive: true })
writeFileSync('reports/scan.sarif', JSON.stringify({
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'Fixture Differential Scanner' } },
    results: spec[mode].findings,
  }],
}))
`,
  )
  writeFileSync(path.join(directory, 'scan-spec.json'), JSON.stringify(baselineSpec, null, 2))
  git(['init', '-b', 'main'], directory)
  git(['config', 'user.email', 'dev@example.local'], directory)
  git(['config', 'user.name', 'Test Developer'], directory)
  git(['add', '.'], directory)
  git(['commit', '-m', 'baseline'], directory)
  const baseSha = git(['rev-parse', 'HEAD'], directory)
  git(['checkout', '-b', 'feature'], directory)
  writeFileSync(path.join(directory, 'src', 'app.c'), 'int app_value(void) { return 2; }\n')
  writeFileSync(path.join(directory, 'scan-spec.json'), JSON.stringify(sourceSpec, null, 2))
  git(['add', '.'], directory)
  git(['commit', '-m', 'feature'], directory)
  const headSha = git(['rev-parse', 'HEAD'], directory)
  return { directory, baseSha, headSha }
}

function finding(ruleId, level, message, line = 1) {
  return {
    ruleId,
    level,
    message: { text: message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: 'src/app.c' },
          region: { startLine: line },
        },
      },
    ],
  }
}

const sampleDeps = parseNinjaDepsOutput({
  text: [
    'E:/checkout/build/a.o: #deps 2, deps mtime 1 (VALID)',
    '    E:/checkout/src/a.c',
    '    E:/checkout/include/changed.h',
    'E:/checkout/build/b.o: #deps 1, deps mtime 1 (VALID)',
    '    E:/checkout/src/b.c',
  ].join('\n'),
  outputUnits: new Map([
    [pathKey('E:/checkout/build/a.o'), 'src/a.c'],
    [pathKey('E:/checkout/build/b.o'), 'src/b.c'],
  ]),
  root: 'E:/checkout',
})
assert.equal(sampleDeps.dependencies.get(pathKey('src/a.c')).has(pathKey('include/changed.h')), true)
assert.equal(sampleDeps.invalidUnits.length, 0)

const projectUnits = ['src/a.c', 'src/b.c', 'bsw/c.c']
const headerChanged = selectScanTargets({
  changedFiles: [{ path: 'include/changed.h', status: 'modified' }],
  projectUnits,
  dependencies: new Map([
    [pathKey('src/a.c'), new Set([pathKey('include/changed.h')])],
    [pathKey('src/b.c'), new Set([pathKey('src/b.c')])],
    [pathKey('bsw/c.c'), new Set([pathKey('bsw/c.c')])],
  ]),
})
assert.equal(headerChanged.scope, 'impacted-units')
assert.deepEqual(headerChanged.targets, ['src/a.c'])

const fallback = selectScanTargets({
  changedFiles: [{ path: 'include/changed.h', status: 'modified' }],
  projectUnits,
  dependencies: null,
  dependencyReason: 'missing deps',
})
assert.equal(fallback.scope, 'full')
assert.deepEqual(fallback.targets, ['bsw/c.c', 'src/a.c', 'src/b.c'])
assert.equal(fallback.fallbackReason, 'missing deps')

const onlySources = selectScanTargets({
  changedFiles: [
    { path: 'src/b.c', status: 'modified' },
    { path: 'src/removed.c', status: 'deleted' },
  ],
  projectUnits,
})
assert.equal(onlySources.scope, 'changed-units')
assert.deepEqual(onlySources.targets, ['src/b.c'])

const configFallback = selectScanTargets({
  changedFiles: [{ path: 'IAR/M2505.ewp', status: 'modified' }],
  projectUnits,
  forceFullReason: 'project_config_changed',
})
assert.equal(configFallback.scope, 'full')
assert.equal(configFallback.fallbackReason, 'project_config_changed')

const comparison = compareScanFindings({
  subjectKind: 'review',
  subjectId: 1,
  baseline: [
    { filePath: 'src/a.c', line: 2, ruleId: 'R1', severity: 'advisory', message: 'm', tool: 't' },
  ],
  source: [
    { filePath: 'src/a.c', line: 9, ruleId: 'R1', severity: 'blocking', message: 'm', tool: 't' },
  ],
})
assert.deepEqual(comparison.counts.introduced, { total: 1, blocking: 1, advisory: 0 })
assert.deepEqual(comparison.counts.legacy, { total: 0, blocking: 0, advisory: 0 })
assert.deepEqual(findingCounts([]), { total: 0, blocking: 0, advisory: 0 })

const legacyBlock = finding('LEGACY-BLOCK', 'error', '历史强制问题')
const legacyAdvisory = finding('LEGACY-ADVISORY', 'warning', '历史建议')
const newAdvisory = finding('NEW-ADVISORY', 'warning', '本次新增建议', 2)
const newBlocking = finding('NEW-BLOCKING', 'error', '本次新增强制', 2)

const scenarios = {
  legacyPass: initScenario(
    'legacy-pass',
    { baseline: { findings: [legacyBlock, legacyAdvisory] } },
    { source: { findings: [legacyBlock, legacyAdvisory, newAdvisory] } },
  ),
  newBlocking: initScenario(
    'new-blocking',
    { baseline: { findings: [legacyBlock] } },
    { source: { findings: [legacyBlock, newBlocking] } },
  ),
  baselineMissing: initScenario(
    'baseline-missing',
    { baseline: { skipReport: true, findings: [] } },
    { source: { findings: [newAdvisory] } },
  ),
}

const docsRepo = path.join(tempRoot, 'docs-only')
mkdirSync(docsRepo, { recursive: true })
writeFileSync(path.join(docsRepo, 'README.md'), 'base\n')
git(['init', '-b', 'main'], docsRepo)
git(['config', 'user.email', 'dev@example.local'], docsRepo)
git(['config', 'user.name', 'Test Developer'], docsRepo)
git(['add', '.'], docsRepo)
git(['commit', '-m', 'base'], docsRepo)
const docsBase = git(['rev-parse', 'HEAD'], docsRepo)
git(['checkout', '-b', 'feature'], docsRepo)
writeFileSync(path.join(docsRepo, 'README.md'), 'changed\n')
git(['add', '.'], docsRepo)
git(['commit', '-m', 'docs'], docsRepo)
const docsHead = git(['rev-parse', 'HEAD'], docsRepo)

function runMisraScript(mode, planFile) {
  const result = spawnSync(
    process.execPath,
    [path.join(path.resolve('scripts'), 'scan-parasoft-misra.mjs')],
    {
      cwd: docsRepo,
      encoding: 'utf8',
      env: {
        ...process.env,
        STACKGATE_BASE_COMMIT: docsBase,
        STACKGATE_SOURCE_COMMIT: docsHead,
        STACKGATE_SCAN_MODE: mode,
        STACKGATE_SCAN_PLAN: planFile,
      },
    },
  )
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

const docsPlanFile = path.join(tempRoot, 'docs-scan-plan.json')
runMisraScript('source', docsPlanFile)
const docsPlan = JSON.parse(readFileSync(docsPlanFile, 'utf8'))
assert.equal(docsPlan.scope, 'changed-units')
assert.deepEqual(docsPlan.targets, [])
const docsReport = path.join(docsRepo, '.stackgate', 'misra-c-2012', 'report.sarif')
assert.equal(existsSync(docsReport), true)
runMisraScript('baseline', docsPlanFile)
assert.equal(existsSync(docsReport), true)

const app = createApplication({ dataRoot: path.join(tempRoot, 'data') })
const db = app.db
const timestamp = nowIso()
const user = db
  .prepare(
    `
    INSERT INTO users (
      username, display_name, password_salt, password_hash, is_admin,
      roles_json, levels_json, qualification_expiry, active, created_at
    ) VALUES ('tester', 'Tester', 'salt', 'hash', 1, '["admin"]', '["QA"]', '2030-01-01', 1, ?)
  `,
  )
  .run(timestamp)
const actorId = Number(user.lastInsertRowid)
const policyRow = db.prepare('SELECT * FROM policies WHERE level = ?').get('QA')
const policy = policyRowToJson(policyRow)

function insertProject(name, location, scanOverrides = {}) {
  const result = db
    .prepare(
      `
      INSERT INTO projects (
        name, location, is_remote_clone, default_branch, domain, settings_json, created_at, updated_at
      ) VALUES (?, ?, 0, 'main', '硬件驱动层', ?, ?, ?)
    `,
    )
    .run(
      name,
      location,
      JSON.stringify(
        normalizeProjectSettings({
          requiredGates: ['scan'],
          scan: {
            command: 'node tools/scan.mjs',
            timeoutSec: 30,
            sarifPath: 'reports/scan.sarif',
            ...scanOverrides,
          },
        }),
      ),
      timestamp,
      timestamp,
    )
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(result.lastInsertRowid))
}

function insertReview(project, scenario) {
  const result = db
    .prepare(
      `
      INSERT INTO reviews (
        project_id, title, description, source_ref, target_ref, source_commit,
        target_commit, merge_base, safety_level, domain, author_id, created_at, updated_at
      ) VALUES (?, ?, '', 'feature', 'main', ?, ?, ?, 'QA', '硬件驱动层', ?, ?, ?)
    `,
    )
    .run(
      project.id,
      `${path.basename(scenario.directory)} scan`,
      scenario.headSha,
      scenario.baseSha,
      scenario.baseSha,
      actorId,
      timestamp,
      timestamp,
    )
  return db.prepare('SELECT * FROM reviews WHERE id = ?').get(Number(result.lastInsertRowid))
}

async function runScan(project, review) {
  const started = startGateRun({
    db,
    artifactRoot: path.join(tempRoot, 'artifacts'),
    review,
    project,
    policy,
    kind: 'scan',
    actorId,
  })
  const deadline = Date.now() + 30000
  let row
  while (Date.now() < deadline) {
    row = db.prepare('SELECT * FROM evidence_runs WHERE id = ?').get(started.runId)
    if (row && row.status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(row && row.status !== 'running', 'scan gate should finish')
  return {
    row,
    details: JSON.parse(row.details_json),
    findings: db
      .prepare('SELECT * FROM evidence_findings WHERE run_id = ? ORDER BY id')
      .all(row.id),
  }
}

try {
  const passedProject = insertProject('Legacy Pass Firmware', scenarios.legacyPass.directory)
  const passed = await runScan(
    passedProject,
    insertReview(passedProject, scenarios.legacyPass),
  )
  assert.equal(passed.row.status, 'passed', passed.row.summary)
  assert.equal(passed.details.comparison.baseline.blocking, 1)
  assert.equal(passed.details.comparison.source.blocking, 1)
  assert.equal(passed.details.comparison.introduced.blocking, 0)
  assert.equal(passed.details.comparison.introduced.advisory, 1)
  assert.equal(passed.details.comparison.legacy.blocking, 1)
  assert.deepEqual(passed.findings.map((item) => item.rule_id), ['NEW-ADVISORY'])
  assert.match(passed.row.summary, /本次新增建议 1 项/)
  assert.match(passed.row.summary, /存量强制 1 项不阻断/)
  assert.notEqual(
    passed.details.baseline.rawReportSha256,
    passed.row.raw_report_sha256,
  )

  const blockingProject = insertProject('New Blocking Firmware', scenarios.newBlocking.directory)
  const failed = await runScan(
    blockingProject,
    insertReview(blockingProject, scenarios.newBlocking),
  )
  assert.equal(failed.row.status, 'failed', failed.row.summary)
  assert.equal(failed.details.comparison.baseline.blocking, 1)
  assert.equal(failed.details.comparison.source.blocking, 2)
  assert.equal(failed.details.comparison.introduced.blocking, 1)
  assert.equal(failed.details.comparison.legacy.blocking, 1)
  assert.deepEqual(failed.findings.map((item) => item.rule_id), ['NEW-BLOCKING'])
  assert.match(failed.row.summary, /本次外部扫描新增强制 1 项/)

  const missingProject = insertProject('Baseline Missing Firmware', scenarios.baselineMissing.directory)
  const missing = await runScan(
    missingProject,
    insertReview(missingProject, scenarios.baselineMissing),
  )
  assert.equal(missing.row.status, 'missing_report', missing.row.summary)
  assert.match(missing.row.summary, /基线扫描未生成配置的 SARIF 报告/)
  assert.equal(missing.findings.length, 0)

  const unconfiguredProject = insertProject(
    'Unconfigured Firmware',
    scenarios.legacyPass.directory,
    { sarifPath: '' },
  )
  const unconfigured = startGateRun({
    db,
    artifactRoot: path.join(tempRoot, 'artifacts'),
    review: insertReview(unconfiguredProject, scenarios.legacyPass),
    project: unconfiguredProject,
    policy,
    kind: 'scan',
    actorId,
  })
  assert.equal(unconfigured.status, 'not_configured')
  const unconfiguredRow = db
    .prepare('SELECT * FROM evidence_runs WHERE id = ?')
    .get(unconfigured.runId)
  assert.equal(unconfiguredRow.status, 'not_configured')
  assert.equal(JSON.parse(unconfiguredRow.details_json).reason, 'sarif_path_not_configured')

  console.log(
    JSON.stringify({
      ok: true,
      legacyPass: passed.row.id,
      newBlocking: failed.row.id,
      baselineMissing: missing.row.id,
    }),
  )
} finally {
  app.close()
  rmSync(tempRoot, { recursive: true, force: true })
}
