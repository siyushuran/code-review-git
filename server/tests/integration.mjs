import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApplication } from '../app.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-test-'))
const repoDir = path.join(tempRoot, 'firmware')
const dataDir = path.join(tempRoot, 'server-data')
mkdirSync(path.join(repoDir, 'src'), { recursive: true })
mkdirSync(path.join(repoDir, 'tests'), { recursive: true })
mkdirSync(path.join(repoDir, 'tools'), { recursive: true })

function git(args, cwd = repoDir) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

writeFileSync(
  path.join(repoDir, 'src', 'app.c'),
  `#include <stdint.h>

uint32_t add_bounded(uint32_t a, uint32_t b)
{
    return (uint32_t)(a + b);
}
`,
)
writeFileSync(
  path.join(repoDir, 'tests', 'test_app.c'),
  `#include <stdint.h>
extern uint32_t add_bounded(uint32_t a, uint32_t b);
int main(void)
{
    return add_bounded(2U, 3U) == 5U ? 0 : 1;
}
`,
)
writeFileSync(
  path.join(repoDir, 'tools', 'write-evidence.mjs'),
  `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('reports', { recursive: true })
const baselineResults = [{
  ruleId: 'EXT-LEGACY-BLOCK',
  level: 'error',
  message: { text: '历史代码中的强制问题，本次不应阻断。' },
  locations: [{ physicalLocation: { artifactLocation: { uri: 'src/app.c' }, region: { startLine: 6 } } }]
}, {
  ruleId: 'EXT-RULE-1',
  level: 'warning',
  message: { text: '确认长度范围与调用方约束一致。' },
  locations: [{ physicalLocation: { artifactLocation: { uri: 'src/app.c' }, region: { startLine: 6 } } }]
}, {
  ruleId: 'EXT-ABS-URI',
  level: 'warning',
  message: { text: '确认绝对路径被归一化到评审工作区。' },
  locations: [{ physicalLocation: { artifactLocation: { uri: 'file://HOST/' + process.cwd().replace(/\\\\/g, '/') + '/src/app.c' }, region: { startLine: 6 } } }]
}]
const results = process.env.STACKGATE_SCAN_MODE === 'baseline'
  ? baselineResults
  : [
      ...baselineResults,
      {
        ruleId: 'EXT-NEW-ADVISORY',
        level: 'warning',
        message: { text: '本次变更新引入的建议项。' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'src/app.c' }, region: { startLine: 8 } } }]
      }
    ]
writeFileSync('reports/scan.sarif', JSON.stringify({
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'Fixture SARIF Scanner' } },
    results
  }]
}))
writeFileSync('reports/resources.json', JSON.stringify({
  flashBytes: 1024, ramBytes: 512, stackBytes: 256, heapBytes: 0
}))
`,
)
git(['init', '-b', 'main'])
git(['config', 'user.email', 'dev@example.local'])
git(['config', 'user.name', 'Test Developer'])
git(['add', '.'])
git(['commit', '-m', 'initial firmware'])
git(['checkout', '-b', 'feature/safety-fix'])
writeFileSync(
  path.join(repoDir, 'src', 'app.c'),
  `#include <stdint.h>
#include <stdlib.h>

uint32_t add_bounded(uint32_t a, uint32_t b)
{
    // TODO: add range diagnostics before production
    return (uint32_t)(a + b);
}

void *alloc_tmp_buffer(void)
{
    return malloc(16U);
}
`,
)
git(['add', '.'])
git(['commit', '-m', 'add bounded helper and diagnostic marker'])

const app = createApplication({ dataRoot: dataDir })
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const port = app.server.address().port
const base = `http://127.0.0.1:${port}`

async function request(method, url, body, cookie) {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status}: ${text}`)
  const setCookie = response.headers.get('set-cookie')
  return { data, response, cookie: setCookie ? setCookie.split(';')[0] : cookie }
}

async function waitFor(predicate, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error('waitFor timeout')
}

try {
  const health = await request('GET', '/api/health')
  assert.equal(health.data.ok, true)

  const status = await request('GET', '/api/auth/status')
  assert.equal(status.data.initialized, false)
  const prematureRegistration = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'earlyuser',
      displayName: 'Early User',
      password: 'RegisterPass123!',
    }),
  })
  assert.equal(prematureRegistration.status, 409)

  const setup = await request('POST', '/api/auth/setup', {
    username: 'admin',
    displayName: 'Admin FSE',
    password: 'AdminPass123!',
  })
  const admin = setup.cookie
  assert.equal(setup.data.user.isAdmin, true)

  const registrationResponse = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'selfregistered',
      displayName: 'Self Registered',
      password: 'RegisterPass123!',
    }),
  })
  assert.equal(registrationResponse.status, 201)
  const registered = await registrationResponse.json()
  assert.equal(registered.user.isAdmin, false)
  assert.deepEqual(registered.user.roles, ['developer'])
  assert.deepEqual(registered.user.levels, [])
  const duplicateRegistrationResponse = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'selfregistered',
      displayName: 'Duplicate',
      password: 'RegisterPass123!',
    }),
  })
  assert.equal(duplicateRegistrationResponse.status, 409)

  const addUser = async (username, displayName, roles, levels) => {
    const result = await request(
      'POST',
      '/api/users',
      {
        username,
        displayName,
        password: 'ReviewPass123!',
        roles,
        levels,
        qualificationExpiry: '2028-12-31',
      },
      admin,
    )
    return result.data.user
  }
  await addUser('dev1', 'Developer One', ['developer'], ['ASIL-D'])
  await addUser('owner1', 'Module Owner', ['module_owner'], ['ASIL-D'])
  await addUser('fse1', 'Safety Reviewer', ['fse'], ['ASIL-D'])

  const policyList = await request('GET', '/api/policies', undefined, admin)
  const asilD = policyList.data.policies.find((policy) => policy.level === 'ASIL-D')
  assert.equal(policyList.data.policies.length, 9)
  const policyUpdate = await request(
    'PUT',
    '/api/policies/ASIL-D',
    {
      label: `${asilD.label}（已验证）`,
      minApprovers: asilD.minApprovers,
      requiredRoles: asilD.requiredRoles,
      requireQualification: asilD.requireQualification,
      requireTrace: asilD.requireTrace,
      lineCoverage: asilD.lineCoverage,
      branchCoverage: asilD.branchCoverage,
      mcdcCoverage: asilD.mcdcCoverage,
      slaResponseHours: asilD.slaResponseHours,
      slaTotalHours: asilD.slaTotalHours,
      ruleProfile: asilD.ruleProfile,
    },
    admin,
  )
  assert.match(policyUpdate.data.policy.label, /已验证/)

  const projectResponse = await request(
    'POST',
    '/api/projects',
    {
      name: 'GC9005 Test Firmware',
      localPath: repoDir,
      domain: '硬件驱动层',
      settings: {
        requiredGates: ['static', 'build', 'test', 'resource'],
        build: {
          command:
            'if not exist build mkdir build && gcc -std=c11 -Wall -Werror -Iinclude src/app.c tests/test_app.c -o build\\\\app.exe',
          timeoutSec: 60,
          artifacts: ['build/*.exe'],
        },
        test: {
          command:
            'if not exist reports mkdir reports && gcc -std=c11 -Wall -Werror src/app.c tests/test_app.c -o reports\\\\app-test.exe && reports\\\\app-test.exe && echo {"line":96,"branch":96,"mcdc":96} > reports\\\\coverage.json',
          timeoutSec: 60,
          coveragePath: 'reports/coverage.json',
        },
        scan: {
          command: 'node tools/write-evidence.mjs',
          timeoutSec: 30,
          sarifPath: 'reports/scan.sarif',
        },
        resource: {
          command: 'node tools/write-evidence.mjs',
          timeoutSec: 30,
          metricsPath: 'reports/resources.json',
          flashBudgetBytes: 2048,
          ramBudgetBytes: 1024,
          stackBudgetBytes: 512,
        },
      },
    },
    admin,
  )
  const project = projectResponse.data.project
  assert.equal(project.defaultBranch, 'main')
  const branchesResponse = await request('GET', `/api/projects/${project.id}/refs`, undefined, admin)
  assert.deepEqual(
    branchesResponse.data.branches
      .filter((branch) => branch.kind === 'local')
      .map((branch) => branch.name)
      .sort(),
    ['feature/safety-fix', 'main'],
  )

  const reviewResponse = await request(
    'POST',
    '/api/reviews',
    {
      projectId: project.id,
      title: 'fix(app): harden bounded add helper',
      description: '真实 Git 分支评审集成测试',
      sourceRef: 'feature/safety-fix',
      targetRef: 'main',
      safetyLevel: 'ASIL-D',
      domain: '硬件驱动层',
      traceLinks: [{ requirementId: 'REQ-SAF-001', testIds: ['TC-APP-001'] }],
    },
    admin,
  )
  let review = reviewResponse.data.review
  assert.equal(review.reviewers.length, 3)
  assert.equal(review.status, '待评审')
  assert.equal(review.trace.complete, true)

  const diff = await request('GET', `/api/reviews/${review.id}/diff`, undefined, admin)
  assert.equal(diff.data.diff.files.length, 1)
  assert.equal(diff.data.diff.files[0].path, 'src/app.c')
  assert.ok(diff.data.diff.files[0].hunks[0].lines.some((line) => line.code.includes('malloc')))

  await request('POST', `/api/reviews/${review.id}/viewed`, {
    filePath: 'src/app.c',
    viewed: true,
  }, admin)
  await request('POST', `/api/reviews/${review.id}/comments`, {
    filePath: 'src/app.c',
    lineNew: 11,
    side: 'new',
    category: '功能安全',
    severity: 'high',
    body: '请确认动态分配失败路径以及最大堆占用。',
  }, admin)
  let comments = await request('GET', `/api/reviews/${review.id}/comments`, undefined, admin)
  assert.equal(comments.data.comments.length, 1)
  const commentId = comments.data.comments[0].id
  await request('POST', `/api/comments/${commentId}/replies`, {
    body: '已记录，计划通过补偿控制与豁免审批处理。',
  }, admin)
  await request('PATCH', `/api/comments/${commentId}`, { needsVerification: true }, admin)

  const staticStart = await request(
    'POST',
    `/api/reviews/${review.id}/gates/static/run`,
    undefined,
    admin,
  )
  await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${review.id}`, undefined, admin)
    const gate = current.data.review.gates.find((item) => item.kind === 'static')
    return gate && gate.status !== 'running' ? gate : null
  })
  review = (await request('GET', `/api/reviews/${review.id}`, undefined, admin)).data.review
  let staticGate = review.gates.find((gate) => gate.kind === 'static')
  assert.equal(staticGate?.status, 'failed')
  const dynamicFinding = review.findings.find((finding) => finding.ruleId === 'SG-DYNAMIC-MEMORY')
  assert.ok(dynamicFinding)
  const advisory = review.findings.find((finding) => finding.ruleId === 'SG-PENDING-MARKER')
  assert.equal(advisory?.severity, 'advisory')

  await assert.rejects(
    request(
      'POST',
      `/api/reviews/${review.id}/exemptions`,
      {
        findingId: dynamicFinding.id,
        reason: '作者本人尝试审批豁免，应由独立 FSE 拒绝',
        days: 30,
      },
      admin,
    ),
    /403/,
  )
  const fseLogin = await request('POST', '/api/auth/login', {
    username: 'fse1',
    password: 'ReviewPass123!',
  })
  const exemption = await request(
    'POST',
    `/api/reviews/${review.id}/exemptions`,
    {
      findingId: dynamicFinding.id,
      reason: '原型阶段固定大小分配，后续替换为静态缓冲池并保留失败状态测试',
      days: 30,
    },
    fseLogin.cookie,
  )
  assert.ok(exemption.data.expiresAt)
  await request('POST', `/api/reviews/${review.id}/gates/static/run`, undefined, admin)
  await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${review.id}`, undefined, admin)
    const gate = current.data.review.gates.find((item) => item.kind === 'static')
    return gate && gate.status === 'passed' ? gate : null
  })

  for (const kind of ['build', 'test', 'resource']) {
    await request('POST', `/api/reviews/${review.id}/gates/${kind}/run`, undefined, admin)
    await waitFor(async () => {
      const current = await request('GET', `/api/reviews/${review.id}`, undefined, admin)
      const gate = current.data.review.gates.find((item) => item.kind === kind)
      return gate && !['running', 'not_configured'].includes(gate.status) ? gate : null
    })
    review = (await request('GET', `/api/reviews/${review.id}`, undefined, admin)).data.review
    const gate = review.gates.find((item) => item.kind === kind)
    assert.equal(gate?.status, 'passed', `${kind} gate should pass: ${JSON.stringify(gate)}`)
  }
  await request('POST', `/api/reviews/${review.id}/gates/scan/run`, undefined, admin)
  await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${review.id}`, undefined, admin)
    const gate = current.data.review.gates.find((item) => item.kind === 'scan')
    return gate && !['running', 'not_configured'].includes(gate.status) ? gate : null
  })
  review = (await request('GET', `/api/reviews/${review.id}`, undefined, admin)).data.review
  const scanGate = review.gates.find((gate) => gate.kind === 'scan')
  assert.equal(scanGate?.status, 'passed', JSON.stringify(scanGate))
  assert.equal(scanGate?.rawReportPath, 'reports/scan.sarif')
  assert.match(scanGate?.rawReportSha256 || '', /^[a-f0-9]{64}$/)
  assert.equal(scanGate?.details?.comparison?.baseline?.blocking, 1)
  assert.equal(scanGate?.details?.comparison?.source?.blocking, 1)
  assert.equal(scanGate?.details?.comparison?.introduced?.blocking, 0)
  assert.equal(scanGate?.details?.comparison?.introduced?.advisory, 1)
  assert.equal(scanGate?.details?.comparison?.legacy?.blocking, 1)
  assert.deepEqual(
    (scanGate?.findings || []).map((finding) => finding.ruleId),
    ['EXT-NEW-ADVISORY'],
  )
  assert.ok(
    review.findings.some(
      (finding) =>
        finding.ruleId === 'EXT-NEW-ADVISORY' &&
        finding.filePath === 'src/app.c' &&
        finding.severity === 'advisory',
    ),
  )
  assert.ok(!review.findings.some((finding) => finding.ruleId === 'EXT-LEGACY-BLOCK'))
  const resourceGate = review.gates.find((gate) => gate.kind === 'resource')
  assert.equal(resourceGate?.details.metrics.flashBytes, 1024)
  assert.equal(review.artifacts.length, 1)
  const artifact = await fetch(`${base}${review.artifacts[0].downloadUrl}`, {
    headers: { Cookie: admin },
  })
  assert.equal(artifact.status, 200)
  assert.ok((await artifact.arrayBuffer()).byteLength > 0)

  for (let index = 1; index <= 15; index += 1) {
    const itemId = `CK-${String(index).padStart(2, '0')}`
    await request(
      'PUT',
      `/api/reviews/${review.id}/checklist/${itemId}`,
      { status: 'pass' },
      admin,
    )
  }

  const sessions = { admin, fse1: fseLogin.cookie }
  for (const username of ['dev1', 'owner1']) {
    const login = await request('POST', '/api/auth/login', {
      username,
      password: 'ReviewPass123!',
    })
    sessions[username] = login.cookie
  }
  for (const username of ['dev1', 'owner1', 'fse1']) {
    await request(
      'POST',
      `/api/reviews/${review.id}/decision`,
      { decision: 'approve', note: `${username} 已核对应关注风险与证据` },
      sessions[username],
    )
  }
  review = (await request('GET', `/api/reviews/${review.id}`, undefined, admin)).data.review
  assert.equal(review.approvals, 3)
  assert.equal(review.mergeable, true, JSON.stringify(review.blockers))
  assert.equal(review.status, '可合并')

  const audit = await request('GET', `/api/reviews/${review.id}/audit`, undefined, admin)
  assert.ok(audit.data.events.length >= 10)
  const chain = await request('GET', '/api/audit', undefined, admin)
  assert.equal(chain.data.chain.valid, true)

  const report = await fetch(`${base}/api/reviews/${review.id}/report`, {
    headers: { Cookie: admin },
  })
  assert.equal(report.status, 200)
  const markdown = await report.text()
  assert.match(markdown, /hardern|harden bounded add helper/i)
  assert.match(markdown, /REQ-SAF-001/)
  assert.match(markdown, /SHA-256/)

  const traceCsv = await fetch(`${base}/api/reviews/${review.id}/trace.csv`, {
    headers: { Cookie: admin },
  })
  assert.match(await traceCsv.text(), /REQ-SAF-001/)

  const metrics = await request('GET', '/api/metrics', undefined, admin)
  assert.equal(metrics.data.summary.totalReviews, 1)
  assert.equal(metrics.data.summary.mergeable, 1)

  writeFileSync(
    path.join(repoDir, 'src', 'app.c'),
    `${readFileSync(path.join(repoDir, 'src', 'app.c'), 'utf8')}\n/* post-review source change */\n`,
  )
  git(['add', '.'])
  git(['commit', '-m', 'move source after approval'])
  const drifted = await request('GET', `/api/reviews/${review.id}`, undefined, admin)
  assert.equal(drifted.data.review.mergeable, false)
  assert.equal(drifted.data.review.status, '阻塞')
  assert.equal(drifted.data.review.refDrift.sourceDrifted, true)
  assert.ok(drifted.data.review.blockers.some((item) => item.includes('请重新创建评审')))

  console.log(JSON.stringify({
    ok: true,
    reviewId: review.id,
    status: review.status,
    files: diff.data.diff.files.length,
    findings: review.findings.length,
    artifacts: review.artifacts.length,
    auditEvents: audit.data.events.length,
  }, null, 2))
} finally {
  await new Promise((resolve) => app.server.close(resolve))
  app.close()
  rmSync(tempRoot, { recursive: true, force: true })
}
