import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApplication } from '../app.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-evidence-test-'))
const repoDir = path.join(tempRoot, 'firmware')
const relatedDir = path.join(tempRoot, 'related')

function runGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function initRepo(directory, files) {
  mkdirSync(directory, { recursive: true })
  runGit(['init', '-b', 'main'], directory)
  runGit(['config', 'user.email', 'dev@example.local'], directory)
  runGit(['config', 'user.name', 'Test Developer'], directory)
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(directory, relative)
    if (path.dirname(absolute) !== directory) {
      mkdirSync(path.dirname(absolute), { recursive: true })
    }
    writeFileSync(absolute, content)
  }
  runGit(['add', '.'], directory)
  runGit(['commit', '-m', 'initial'], directory)
  return runGit(['rev-parse', 'HEAD'], directory)
}

const toolFiles = {
  'tools/build.mjs': `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('out', { recursive: true })
writeFileSync('out/firmware.bin', Buffer.from('0123456789'))
`,
  'tools/test.mjs': `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('reports', { recursive: true })
writeFileSync('reports/coverage.json', JSON.stringify({ line: 50, branch: 50, mcdc: 50 }))
`,
  'tools/noop.mjs': `console.log('scan command finished without report')
`,
  'tools/resource-invalid.mjs': `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('reports', { recursive: true })
writeFileSync('reports/resources.json', JSON.stringify({}))
`,
}

const baseSha = initRepo(repoDir, {
  'src/app.c': `#include <stdint.h>

uint32_t add_bounded(uint32_t a, uint32_t b)
{
    return (uint32_t)(a + b);
}
`,
  ...toolFiles,
})
runGit(['checkout', '-b', 'feature/evidence'], repoDir)
writeFileSync(
  path.join(repoDir, 'src', 'app.c'),
  `#include <stdint.h>
#include <stdio.h>

void adc_format(uint32_t value)
{
    char buffer[16];
    sprintf(buffer, "%u", value);
}
`,
)
runGit(['add', '.'], repoDir)
runGit(['commit', '-m', 'feat: add adc formatter'], repoDir)
const headSha = runGit(['rev-parse', 'HEAD'], repoDir)

const relatedSha = initRepo(relatedDir, {
  'consumer.c': 'void consume(void) {}\n',
})

const glUser = { id: 42, username: 'reviewer', name: 'Reviewer', avatar_url: null, web_url: null }
const token = 'glpat-evidence-test-token-1234'
let gitlabBase = ''

function mrDetail() {
  return {
    id: 7077,
    iid: 77,
    project_id: 101,
    title: 'feat: add adc formatter',
    description: 'evidence test MR',
    state: 'opened',
    draft: false,
    web_url: `${gitlabBase}/gc9005/firmware/-/merge_requests/77`,
    author: glUser,
    source_branch: 'feature/evidence',
    target_branch: 'main',
    sha: headSha,
    diff_refs: { base_sha: baseSha, start_sha: baseSha, head_sha: headSha },
    merge_status: 'can_be_merged',
    detailed_merge_status: 'mergeable',
    has_conflicts: false,
    blocking_discussions_resolved: true,
    reviewers: [glUser],
    assignees: [],
    labels: ['ASIL-D'],
    references: { full: 'gc9005/firmware!77' },
    user_notes_count: 0,
    created_at: '2026-12-20T07:30:00.000Z',
    updated_at: '2026-12-20T09:30:00.000Z',
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      resolve(raw ? JSON.parse(raw) : {})
    })
  })
}

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'x-next-page': '',
  })
  res.end(body)
}

const gitlab = createServer(async (req, res) => {
  const authHeader = req.headers['private-token']
  const bearer = req.headers.authorization
  if (authHeader !== token && bearer !== `Bearer ${token}`) {
    send(res, 401, { message: '401 Unauthorized' })
    return
  }
  const url = new URL(req.url, gitlabBase)
  const pathname = url.pathname
  const method = req.method
  await readBody(req)
  if (method === 'GET' && pathname === '/api/v4/user') {
    send(res, 200, glUser)
    return
  }
  if (method === 'GET' && pathname === '/api/v4/merge_requests') {
    const scope = url.searchParams.get('scope')
    if (scope === 'assigned_to_me' || scope === 'created_by_me') send(res, 200, [])
    else send(res, 200, [mrDetail()])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101') {
    send(res, 200, { id: 101, path_with_namespace: 'gc9005/firmware' })
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77') {
    send(res, 200, mrDetail())
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/approvals') {
    send(res, 200, {
      approvals_required: 1,
      approvals_left: 1,
      approved_by: [],
      user_can_approve: true,
      user_has_approved: false,
    })
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/diffs') {
    send(res, 200, [
      {
        old_path: 'src/app.c',
        new_path: 'src/app.c',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
        generated_file: false,
        diff: `@@ -1,6 +1,11 @@
 #include <stdint.h>
+#include <stdio.h>
 
-uint32_t add_bounded(uint32_t a, uint32_t b)
-{
-    return (uint32_t)(a + b);
-}
+void adc_format(uint32_t value)
+{
+    char buffer[16];
+    sprintf(buffer, "%u", value);
+}
`,
      },
    ])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/discussions') {
    send(res, 200, [])
    return
  }
  send(res, 404, { message: `unhandled ${method} ${pathname}` })
})

await new Promise((resolve) => gitlab.listen(0, '127.0.0.1', resolve))
gitlabBase = `http://127.0.0.1:${gitlab.address().port}`

const app = createApplication({ dataRoot: path.join(tempRoot, 'data') })
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${app.server.address().port}`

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
  const setCookie = response.headers.get('set-cookie')
  return {
    status: response.status,
    data,
    cookie: setCookie ? setCookie.split(';')[0] : cookie,
  }
}

async function waitFor(predicate, timeoutMs = 30000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  throw new Error('waitFor timeout')
}

try {
  const setup = await request('POST', '/api/auth/setup', {
    username: 'admin',
    displayName: 'Admin',
    password: 'AdminPass123!',
  })
  assert.equal(setup.status, 201)
  const cookie = setup.cookie
  const fseCreate = await request(
    'POST',
    '/api/users',
    {
      username: 'fse1',
      displayName: 'Safety Reviewer',
      password: 'ReviewPass123!',
      roles: ['fse'],
      levels: ['QA'],
      qualificationExpiry: '2028-12-31',
    },
    cookie,
  )
  assert.equal(fseCreate.status, 201, JSON.stringify(fseCreate.data))
  const fseLogin = await request('POST', '/api/auth/login', {
    username: 'fse1',
    password: 'ReviewPass123!',
  })
  const fseCookie = fseLogin.cookie
  const otherCreate = await request(
    'POST',
    '/api/users',
    {
      username: 'other1',
      displayName: 'Other User',
      password: 'OtherPass123!',
      roles: ['developer'],
      levels: [],
      qualificationExpiry: '2028-12-31',
    },
    cookie,
  )
  assert.equal(otherCreate.status, 201, JSON.stringify(otherCreate.data))
  const otherLogin = await request('POST', '/api/auth/login', {
    username: 'other1',
    password: 'OtherPass123!',
  })
  const otherCookie = otherLogin.cookie

  const projectResponse = await request(
    'POST',
    '/api/projects',
    {
      name: 'GC9005 Firmware',
      localPath: repoDir,
      domain: '硬件驱动层',
      settings: {
        requiredGates: ['static', 'build', 'test'],
        build: { command: 'node tools/build.mjs', timeoutSec: 60, artifacts: ['out/*.bin'] },
        test: {
          command: 'node tools/test.mjs',
          timeoutSec: 60,
          coveragePath: 'reports/coverage.json',
        },
        scan: {
          command: 'node tools/noop.mjs',
          timeoutSec: 60,
          sarifPath: 'reports/never.sarif',
        },
        resource: {
          command: 'node tools/resource-invalid.mjs',
          timeoutSec: 60,
          metricsPath: 'reports/resources.json',
          flashBudgetBytes: 2048,
        },
      },
    },
    cookie,
  )
  assert.equal(projectResponse.status, 201, JSON.stringify(projectResponse.data))
  const project = projectResponse.data.project

  const reviewResponse = await request(
    'POST',
    '/api/reviews',
    {
      projectId: project.id,
      title: 'evidence lifecycle review',
      description: 'evidence abstraction test',
      sourceRef: 'feature/evidence',
      targetRef: 'main',
      safetyLevel: 'QA',
      domain: '硬件驱动层',
    },
    cookie,
  )
  assert.equal(reviewResponse.status, 201, JSON.stringify(reviewResponse.data))
  const reviewId = reviewResponse.data.review.id

  await request(
    'POST',
    `/api/reviews/${reviewId}/gates/static/run`,
    undefined,
    cookie,
  )
  const staticGateBeforePolicy = await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
    const gate = current.data.review.gates.find((item) => item.kind === 'static')
    return gate && gate.status !== 'running' ? gate : null
  })
  assert.equal(staticGateBeforePolicy.status, 'failed')
  const staticReviewBeforePolicy = (
    await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
  ).data.review
  const staleFindingId = staticReviewBeforePolicy.findings.find(
    (finding) => finding.severity === 'blocking',
  )?.id
  assert.ok(staleFindingId)

  const startBuild = await request(
    'POST',
    `/api/reviews/${reviewId}/gates/build/run`,
    undefined,
    cookie,
  )
  assert.equal(startBuild.status, 202)
  await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
    const gate = current.data.review.gates.find((item) => item.kind === 'build')
    return gate && gate.status === 'passed' ? gate : null
  })
  let review = (await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)).data.review
  let buildGate = review.gates.find((item) => item.kind === 'build')
  assert.equal(buildGate.fresh, true)
  assert.equal(buildGate.producer, '项目构建命令')
  assert.match(buildGate.engineVersion, /^gate-engine-/)
  assert.match(buildGate.staticRulesVersion, /^[a-f0-9]{64}$/)
  assert.match(buildGate.environmentDigest, /^[a-f0-9]{64}$/)
  assert.equal(buildGate.artifacts.length, 1)
  const artifactResponse = await fetch(`${base}${buildGate.artifacts[0].downloadUrl}`, {
    headers: { Cookie: cookie },
  })
  assert.equal(artifactResponse.status, 200)
  assert.ok((await artifactResponse.arrayBuffer()).byteLength > 0)

  assert.ok(
    app.db
      .prepare("SELECT COUNT(*) AS count FROM gate_targets WHERE subject_kind = 'review'")
      .get().count >= 1,
  )
  assert.ok(
    app.db
      .prepare("SELECT COUNT(*) AS count FROM evidence_runs WHERE subject_kind = 'review'")
      .get().count >= 1,
  )

  const policies = (await request('GET', '/api/policies', undefined, cookie)).data.policies
  const qa = policies.find((item) => item.level === 'QA')
  const policyUpdate = await request(
    'PUT',
    '/api/policies/QA',
    { ...qa, lineCoverage: 80, branchCoverage: 0, mcdcCoverage: 0 },
    cookie,
  )
  assert.equal(policyUpdate.status, 200, JSON.stringify(policyUpdate.data))
  review = (await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)).data.review
  buildGate = review.gates.find((item) => item.kind === 'build')
  assert.equal(buildGate.status, 'stale')
  assert.equal(buildGate.fresh, false)
  assert.ok(review.blockers.some((item) => item.includes('证据已过期')))
  const staleExemption = await request(
    'POST',
    `/api/reviews/${reviewId}/exemptions`,
    {
      findingId: staleFindingId,
      reason: '尝试用旧证据申请豁免，应被拒绝',
      days: 30,
    },
    fseCookie,
  )
  assert.equal(staleExemption.status, 409, JSON.stringify(staleExemption.data))
  await request('POST', `/api/reviews/${reviewId}/gates/build/run`, undefined, cookie)
  await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
    const gate = current.data.review.gates.find((item) => item.kind === 'build')
    return gate && gate.status === 'passed' && gate.fresh ? gate : null
  })
  assert.ok(
    app.db
      .prepare("SELECT COUNT(*) AS count FROM gate_targets WHERE subject_kind = 'review'")
      .get().count >= 2,
  )

  await request('POST', `/api/reviews/${reviewId}/gates/scan/run`, undefined, cookie)
  const scanGate = await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
    const gate = current.data.review.gates.find((item) => item.kind === 'scan')
    return gate && gate.status !== 'running' ? gate : null
  })
  assert.equal(scanGate.status, 'missing_report')
  await request('POST', `/api/reviews/${reviewId}/gates/resource/run`, undefined, cookie)
  const resourceGate = await waitFor(async () => {
    const current = await request('GET', `/api/reviews/${reviewId}`, undefined, cookie)
    const gate = current.data.review.gates.find((item) => item.kind === 'resource')
    return gate && gate.status !== 'running' ? gate : null
  })
  assert.equal(resourceGate.status, 'missing_metrics')
  assert.equal(resourceGate.rawReportPath, 'reports/resources.json')
  assert.match(resourceGate.rawReportSha256, /^[a-f0-9]{64}$/)
  assert.equal(scanGate.rawReportPath, '')

  const relatedProjectResponse = await request(
    'POST',
    '/api/projects',
    { name: 'Related Firmware', localPath: relatedDir, domain: '应用层', settings: {} },
    cookie,
  )
  assert.equal(relatedProjectResponse.status, 201)
  const relatedProject = relatedProjectResponse.data.project

  const connectionResponse = await request(
    'POST',
    '/api/gitlab/connections',
    { name: 'Mock GitLab', baseUrl: gitlabBase, token },
    cookie,
  )
  assert.equal(connectionResponse.status, 201, JSON.stringify(connectionResponse.data))
  const connectionId = connectionResponse.data.connection.id
  const syncResponse = await request(
    'POST',
    `/api/gitlab/connections/${connectionId}/sync`,
    undefined,
    cookie,
  )
  assert.equal(syncResponse.status, 200, JSON.stringify(syncResponse.data))
  const mrList = await request('GET', '/api/gitlab/mrs', undefined, cookie)
  assert.equal(mrList.status, 200)
  const mr = mrList.data.mrs.find((item) => item.iid === 77)
  assert.ok(mr)

  const mapResponse = await request(
    'PUT',
    `/api/gitlab/mrs/${mr.id}/projects`,
    { projects: [{ projectId: project.id, revision: '' }] },
    cookie,
  )
  assert.equal(mapResponse.status, 200, JSON.stringify(mapResponse.data))
  assert.equal(mapResponse.data.evidence.kinds.length, 5)
  assert.ok(mapResponse.data.evidence.kinds.every((item) => item.status === 'not_run'))

  await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/static/run`,
    undefined,
    cookie,
  )
  const evidenceStatic = await waitFor(async () => {
    const current = await request('GET', `/api/gitlab/mrs/${mr.id}/evidence`, undefined, cookie)
    const item = current.data.evidence.kinds.find((kind) => kind.kind === 'static')
    return item && item.status === 'failed' && item.fresh ? item : null
  })
  const evidenceFingerprint = evidenceStatic.findings.find(
    (finding) => finding.severity === 'blocking',
  )?.fingerprint
  assert.ok(evidenceFingerprint)

  const staticRun = app.db
    .prepare('SELECT * FROM evidence_runs WHERE id = ?')
    .get(evidenceStatic.runId)
  const insertBulkFinding = app.db.prepare(
    `
    INSERT INTO evidence_findings (
      run_id, target_id, subject_kind, subject_id, file_path, line, rule_id,
      category, severity, message, tool, fingerprint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  )
  for (let index = 0; index < 45; index += 1) {
    insertBulkFinding.run(
      staticRun.id,
      staticRun.target_id,
      staticRun.subject_kind,
      staticRun.subject_id,
      `src/bulk-${String(index).padStart(2, '0')}.c`,
      100 + index,
      `BULK-${index}`,
      '外部规范扫描',
      index % 3 === 0 ? 'blocking' : 'advisory',
      `批量发现 ${index}`,
      'Fixture Scanner',
      `bulk-fingerprint-${index}`,
      staticRun.finished_at || staticRun.started_at,
    )
  }
  const expectedBulkTotal = evidenceStatic.findingsTotal + 45
  const bulkEvidence = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence`,
    undefined,
    cookie,
  )
  assert.equal(bulkEvidence.status, 200)
  assert.ok(Buffer.byteLength(JSON.stringify(bulkEvidence.data)) < 100_000)
  const bulkStatic = bulkEvidence.data.evidence.kinds.find((item) => item.kind === 'static')
  assert.equal(bulkStatic.findings.length, 20)
  assert.equal(bulkStatic.findingsTotal, expectedBulkTotal)
  assert.equal(bulkStatic.findingCounts.total, expectedBulkTotal)
  assert.equal(bulkStatic.findingsWindow.limit, 20)
  assert.equal(bulkStatic.findingsWindow.hasMore, true)

  const firstPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings?runId=${staticRun.id}&offset=0&limit=15`,
    undefined,
    cookie,
  )
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.data))
  assert.equal(firstPage.data.findings.length, 15)
  assert.equal(firstPage.data.findingsTotal, expectedBulkTotal)
  assert.equal(firstPage.data.findingsWindow.offset, 0)
  assert.equal(firstPage.data.findingsWindow.hasMore, true)
  assert.deepEqual(
    firstPage.data.findings.map((finding) => finding.fingerprint),
    bulkStatic.findings.slice(0, 15).map((finding) => finding.fingerprint),
  )
  const secondPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings?runId=${staticRun.id}&offset=15&limit=15`,
    undefined,
    cookie,
  )
  assert.equal(secondPage.status, 200)
  assert.equal(secondPage.data.findings.length, 15)
  assert.equal(secondPage.data.findingsWindow.offset, 15)
  const lastOffset = Math.max(0, expectedBulkTotal - 5)
  const lastPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings?runId=${staticRun.id}&offset=${lastOffset}&limit=15`,
    undefined,
    cookie,
  )
  assert.equal(lastPage.status, 200)
  assert.equal(lastPage.data.findings.length, 5)
  assert.equal(lastPage.data.findingsWindow.hasMore, false)
  const foreignPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings?runId=${staticRun.id}`,
    undefined,
    otherCookie,
  )
  assert.equal(foreignPage.status, 404)
  const invalidRunPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings`,
    undefined,
    cookie,
  )
  assert.equal(invalidRunPage.status, 400)
  const oversizedPage = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/static/findings?runId=${staticRun.id}&limit=101`,
    undefined,
    cookie,
  )
  assert.equal(oversizedPage.status, 400)

  const sourceFinding = evidenceStatic.findings.find(
    (finding) => finding.severity === 'blocking',
  )
  assert.ok(sourceFinding)
  const committedSource = readFileSync(path.join(repoDir, 'src', 'app.c'), 'utf8')
  writeFileSync(
    path.join(repoDir, 'src', 'app.c'),
    `${committedSource}\n/* 工作区后续修改不得进入扫描证据 */\n`,
  )
  let sourceResponse
  try {
    sourceResponse = await request(
      'GET',
      `/api/gitlab/mrs/${mr.id}/evidence/findings/${sourceFinding.id}/source`,
      undefined,
      cookie,
    )
  } finally {
    writeFileSync(path.join(repoDir, 'src', 'app.c'), committedSource)
  }
  assert.equal(sourceResponse.status, 200, JSON.stringify(sourceResponse.data))
  assert.equal(sourceResponse.data.available, true)
  assert.equal(sourceResponse.data.sourceCommit, headSha)
  assert.equal(sourceResponse.data.repositoryName, project.name)
  assert.equal(sourceResponse.data.range.focusLine, sourceFinding.line)
  assert.ok(
    sourceResponse.data.lines.some(
      (line) => line.focus && line.text.includes('sprintf'),
    ),
  )
  assert.match(sourceResponse.data.snippetSha256, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(sourceResponse.data).includes(repoDir))
  assert.ok(
    !sourceResponse.data.lines.some((line) => line.text.includes('工作区后续修改')),
  )

  const missingSourceFinding = bulkStatic.findings.find((finding) =>
    finding.filePath.startsWith('src/bulk-'),
  )
  assert.ok(missingSourceFinding)
  const missingSource = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/${missingSourceFinding.id}/source`,
    undefined,
    cookie,
  )
  assert.equal(missingSource.status, 200)
  assert.equal(missingSource.data.available, false)
  assert.equal(missingSource.data.reason, 'file_unavailable')
  assert.match(missingSource.data.message, /不存在该文件/)
  assert.deepEqual(missingSource.data.lines, [])

  const invalidSourceId = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/not-a-number/source`,
    undefined,
    cookie,
  )
  assert.equal(invalidSourceId.status, 400)
  const foreignSource = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/${sourceFinding.id}/source`,
    undefined,
    otherCookie,
  )
  assert.equal(foreignSource.status, 404)
  const missingSourceId = await request(
    'GET',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/999999999/source`,
    undefined,
    cookie,
  )
  assert.equal(missingSourceId.status, 404)

  const confirmedEvidence = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/${sourceFinding.fingerprint}/disposition`,
    { status: 'confirmed', note: '' },
    cookie,
  )
  assert.equal(confirmedEvidence.status, 200, JSON.stringify(confirmedEvidence.data))
  const confirmedStatic = confirmedEvidence.data.evidence.kinds.find(
    (item) => item.kind === 'static',
  )
  const confirmedFinding = confirmedStatic.findings.find(
    (item) => item.fingerprint === sourceFinding.fingerprint,
  )
  assert.equal(confirmedFinding.disposition.status, 'confirmed')
  assert.equal(confirmedFinding.disposition.evidence.runId, staticRun.id)
  assert.match(confirmedFinding.disposition.evidence.contextHash, /^[a-f0-9]{64}$/)
  assert.equal(confirmedFinding.disposition.evidence.sourceCommit, headSha)
  assert.match(confirmedFinding.disposition.evidence.snippetSha256, /^[a-f0-9]{64}$/)
  assert.equal(confirmedFinding.disposition.evidence.sourceStatus, 'available')

  const unavailableDecision = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/${missingSourceFinding.fingerprint}/disposition`,
    { status: 'confirmed', note: '' },
    cookie,
  )
  assert.equal(unavailableDecision.status, 200, JSON.stringify(unavailableDecision.data))
  const unavailableStatic = unavailableDecision.data.evidence.kinds.find(
    (item) => item.kind === 'static',
  )
  const unavailableFinding = unavailableStatic.findings.find(
    (item) => item.fingerprint === missingSourceFinding.fingerprint,
  )
  assert.equal(unavailableFinding.disposition.evidence.snippetSha256, '')
  assert.equal(unavailableFinding.disposition.evidence.sourceStatus, 'file_unavailable')
  const evidenceDecisionAudit = app.db
    .prepare(
      `
      SELECT detail_json FROM audit_log
      WHERE action = 'gitlab.evidence.finding.confirmed'
      ORDER BY id DESC LIMIT 1
    `,
    )
    .get()
  const evidenceAuditDetail = JSON.parse(evidenceDecisionAudit.detail_json)
  assert.equal(evidenceAuditDetail.findingId, missingSourceFinding.id)
  assert.equal(evidenceAuditDetail.evidence.runId, staticRun.id)
  assert.equal(evidenceAuditDetail.evidence.sourceStatus, 'file_unavailable')

  await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/test/run`,
    undefined,
    cookie,
  )
  const evidenceTest = await waitFor(async () => {
    const current = await request('GET', `/api/gitlab/mrs/${mr.id}/evidence`, undefined, cookie)
    const item = current.data.evidence.kinds.find((kind) => kind.kind === 'test')
    return item && item.status === 'failed' && item.fresh ? item : null
  })
  assert.equal(evidenceTest.policyLevel, 'ASIL-D')
  assert.equal(evidenceTest.details.coverage.line, 50)

  const evidenceStart = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/build/run`,
    undefined,
    cookie,
  )
  assert.equal(evidenceStart.status, 202, JSON.stringify(evidenceStart.data))
  const evidenceBuild = await waitFor(async () => {
    const current = await request('GET', `/api/gitlab/mrs/${mr.id}/evidence`, undefined, cookie)
    const build = current.data.evidence.kinds.find((item) => item.kind === 'build')
    return build && build.status === 'passed' && build.fresh ? build : null
  })
  assert.equal(evidenceBuild.fresh, true)
  assert.equal(evidenceBuild.artifacts.length, 1)
  assert.equal(evidenceBuild.policyLevel, 'ASIL-D')
  const evidenceArtifact = evidenceBuild.artifacts[0]
  assert.match(
    evidenceArtifact.downloadUrl,
    /^\/api\/gitlab\/mrs\/\d+\/evidence\/artifacts\/\d+\/download$/,
  )
  const ownArtifact = await fetch(`${base}${evidenceArtifact.downloadUrl}`, {
    headers: { Cookie: cookie },
  })
  assert.equal(ownArtifact.status, 200)
  const genericArtifact = await fetch(`${base}/api/artifacts/${evidenceArtifact.id}/download`, {
    headers: { Cookie: cookie },
  })
  assert.equal(genericArtifact.status, 404)
  const foreignScopedArtifact = await fetch(`${base}${evidenceArtifact.downloadUrl}`, {
    headers: { Cookie: otherCookie },
  })
  assert.equal(foreignScopedArtifact.status, 404)
  const foreignGenericArtifact = await fetch(
    `${base}/api/artifacts/${evidenceArtifact.id}/download`,
    { headers: { Cookie: otherCookie } },
  )
  assert.equal(foreignGenericArtifact.status, 404)

  const combinedMap = await request(
    'PUT',
    `/api/gitlab/mrs/${mr.id}/projects`,
    {
      projects: [
        { projectId: project.id, revision: '' },
        { projectId: relatedProject.id, revision: relatedSha },
      ],
    },
    cookie,
  )
  assert.equal(combinedMap.status, 200, JSON.stringify(combinedMap.data))
  const staleBuild = combinedMap.data.evidence.kinds.find((item) => item.kind === 'build')
  assert.equal(staleBuild.status, 'stale')
  assert.equal(staleBuild.fresh, false)
  const staleEvidenceDisposition = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/findings/${evidenceFingerprint}/disposition`,
    { status: 'confirmed', note: '' },
    cookie,
  )
  assert.equal(staleEvidenceDisposition.status, 409, JSON.stringify(staleEvidenceDisposition.data))
  assert.ok(
    app.db
      .prepare("SELECT COUNT(*) AS count FROM evidence_runs WHERE subject_kind = 'gitlab_mr'")
      .get().count >= 1,
  )
  const rerun = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/evidence/build/run`,
    undefined,
    cookie,
  )
  assert.equal(rerun.status, 202)
  await waitFor(async () => {
    const current = await request('GET', `/api/gitlab/mrs/${mr.id}/evidence`, undefined, cookie)
    const build = current.data.evidence.kinds.find((item) => item.kind === 'build')
    return build && build.status === 'passed' && build.fresh ? build : null
  })

  const analyze = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/risk/analyze`,
    undefined,
    cookie,
  )
  assert.equal(analyze.status, 200, JSON.stringify(analyze.data))
  const analysis = analyze.data.analysis
  assert.ok(analysis)
  const allFindings = [
    ...(analysis.topFindings || []),
    ...(analysis.files || []).flatMap((file) => file.findings || []),
  ]
  const targetFinding = allFindings.find((item) => item.fingerprint)
  assert.ok(targetFinding, 'risk analysis should produce at least one deterministic finding')
  const fixed = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/risk/analyses/${analysis.id}/findings/${targetFinding.fingerprint}/disposition`,
    { status: 'fixed', note: '已修改' },
    cookie,
  )
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data))
  const fixedFinding = [
    ...(fixed.data.analysis.topFindings || []),
    ...(fixed.data.analysis.files || []).flatMap((file) => file.findings || []),
  ].find((item) => item.fingerprint === targetFinding.fingerprint)
  assert.equal(fixedFinding.disposition.status, 'fixed')
  const reanalyze = await request(
    'POST',
    `/api/gitlab/mrs/${mr.id}/risk/analyze`,
    undefined,
    cookie,
  )
  assert.equal(reanalyze.status, 200, JSON.stringify(reanalyze.data))
  const reopenedFinding = [
    ...(reanalyze.data.analysis.topFindings || []),
    ...(reanalyze.data.analysis.files || []).flatMap((file) => file.findings || []),
  ].find((item) => item.fingerprint === targetFinding.fingerprint)
  assert.equal(reopenedFinding.disposition.status, 'reopened')
  assert.ok(
    app.db
      .prepare(
        "SELECT COUNT(*) AS count FROM finding_dispositions WHERE subject_kind = 'gitlab_mr'",
      )
      .get().count >= 1,
  )

  const audit = await request('GET', '/api/audit', undefined, cookie)
  const chain = await request('GET', '/api/health', undefined, cookie)
  assert.equal(chain.status, 200)
  assert.ok(audit.data.events.some((event) => event.action.startsWith('evidence.')))
  assert.ok(
    app.db
      .prepare(
        "SELECT COUNT(*) AS count FROM audit_log WHERE action LIKE 'gitlab.risk.finding.%'",
      )
      .get().count >= 1,
  )

  console.log(
    JSON.stringify(
      {
        ok: true,
        reviewId,
        gitlabMrId: mr.id,
        statuses: {
          build: 'passed/stale/rerun',
          scan: scanGate.status,
          resource: resourceGate.status,
        },
        unifiedTargets: app.db.prepare('SELECT COUNT(*) AS count FROM gate_targets').get().count,
        unifiedEvidence: app.db.prepare('SELECT COUNT(*) AS count FROM evidence_runs').get().count,
        dispositions: app.db
          .prepare('SELECT COUNT(*) AS count FROM finding_dispositions')
          .get().count,
      },
      null,
      2,
    ),
  )
} finally {
  await new Promise((resolve) => app.server.close(resolve))
  app.close()
  await new Promise((resolve) => gitlab.close(resolve))
  rmSync(tempRoot, { recursive: true, force: true })
}
