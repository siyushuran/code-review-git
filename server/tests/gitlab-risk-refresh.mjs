import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApplication } from '../app.mjs'
import { withCheckout } from '../git.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-risk-refresh-test-'))
const remoteDir = path.join(tempRoot, 'remote.git')
const authorDir = path.join(tempRoot, 'author')
const localDir = path.join(tempRoot, 'local')
const sourcePath = path.join('src', 'app.c')
const baseSource = `static int sensor_value = 0;

void update_sensor(int input)
{
    sensor_value = input;
}
`
const startupPath = path.join('src', 'startup.c')
const startupSource = `static int boot_flag = 0;

void boot_init(void)
{
    boot_flag = 1;
}
`
const featureSource = `static int sensor_value = 0;

void update_sensor(int input)
{
    sensor_value = input;
    if (sensor_value > 100) {
        sensor_value = 100;
        return;
    }
}
`
const mrDiff = `@@ -3,4 +3,8 @@
 void update_sensor(int input)
 {
     sensor_value = input;
+    if (sensor_value > 100) {
+        sensor_value = 100;
+        return;
+    }
 }
`
const startupDiff = `@@ -1,6 +0,0 @@
-static int boot_flag = 0;
-
-void boot_init(void)
-{
-    boot_flag = 1;
-}
`

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

async function request(base, method, url, body, cookie) {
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
  return { status: response.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie }
}

let app
try {
  mkdirSync(remoteDir, { recursive: true })
  git(['init', '--bare'], remoteDir)
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remoteDir)

  mkdirSync(authorDir, { recursive: true })
  git(['init', '-b', 'main'], authorDir)
  git(['config', 'user.email', 'risk-refresh@example.local'], authorDir)
  git(['config', 'user.name', 'Risk Refresh Test'], authorDir)
  mkdirSync(path.join(authorDir, 'src'), { recursive: true })
  writeFileSync(path.join(authorDir, sourcePath), baseSource)
  writeFileSync(path.join(authorDir, startupPath), startupSource)
  git(['add', '.'], authorDir)
  git(['commit', '-m', 'feat: initialize sensor update'], authorDir)
  const baseSha = git(['rev-parse', 'HEAD'], authorDir)
  git(['remote', 'add', 'origin', remoteDir], authorDir)
  git(['push', '-u', 'origin', 'main'], authorDir)

  mkdirSync(path.dirname(localDir), { recursive: true })
  git(['clone', remoteDir, localDir], tempRoot)

  git(['checkout', '-b', 'feature'], authorDir)
  writeFileSync(path.join(authorDir, sourcePath), featureSource)
  git(['rm', 'src/startup.c'], authorDir)
  git(['commit', '-am', 'feat: clamp sensor update'], authorDir)
  const headSha = git(['rev-parse', 'HEAD'], authorDir)
  git(['push', 'origin', 'feature'], authorDir)
  assert.notEqual(
    spawnSync('git', ['cat-file', '-e', `${headSha}^{commit}`], { cwd: localDir }).status,
    0,
  )

  app = createApplication({ dataRoot: path.join(tempRoot, 'data') })
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${app.server.address().port}`

  const setup = await request(base, 'POST', '/api/auth/setup', {
    username: 'admin',
    displayName: '管理员',
    password: 'AdminPass123!',
  })
  assert.equal(setup.status, 201, JSON.stringify(setup.data))
  const { cookie } = setup

  const createdProject = await request(
    base,
    'POST',
    '/api/projects',
    { name: 'Refresh Firmware', localPath: localDir, domain: '硬件驱动层' },
    cookie,
  )
  assert.equal(createdProject.status, 201, JSON.stringify(createdProject.data))
  const projectId = createdProject.data.project.id

  const now = new Date().toISOString()
  const connection = app.db
    .prepare(
      `INSERT INTO gitlab_connections (
        name, base_url, token_cipher, token_iv, token_tag, auth_scheme,
        gitlab_user_id, username, display_name, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'Local Fixture',
      'http://127.0.0.1:9',
      'cipher',
      'iv',
      'tag',
      'private-token',
      42,
      'fixture',
      'Fixture User',
      setup.data.user.id,
      now,
      now,
    )
  const connectionId = Number(connection.lastInsertRowid)
  const mr = app.db
    .prepare(
      `INSERT INTO gitlab_mrs (
        connection_id, project_id, project_path, iid, title, description, state,
        web_url, author_json, source_branch, target_branch, sha,
        merge_base_sha, start_sha, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      connectionId,
      101,
      'gc9005/firmware',
      1,
      'feat: clamp sensor update',
      '',
      'opened',
      'http://127.0.0.1:9/gc9005/firmware/-/merge_requests/1',
      '{}',
      'feature',
      'main',
      headSha,
      baseSha,
      baseSha,
      now,
    )
  const mrId = Number(mr.lastInsertRowid)
  app.db
    .prepare(
      `INSERT INTO gitlab_diffs (mr_id, old_path, new_path, diff, synced_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(mrId, 'src/app.c', 'src/app.c', mrDiff, now)
  app.db
    .prepare(
      `INSERT INTO gitlab_diffs (
        mr_id, old_path, new_path, diff, deleted_file, synced_at
      ) VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(mrId, 'src/startup.c', 'src/startup.c', startupDiff, now)

  const mapping = await request(
    base,
    'PUT',
    `/api/gitlab/mrs/${mrId}/projects`,
    { projectIds: [projectId] },
    cookie,
  )
  assert.equal(mapping.status, 200, JSON.stringify(mapping.data))
  assert.equal(mapping.data.mapping.confirmed, true)

  const before = await request(base, 'POST', `/api/gitlab/mrs/${mrId}/risk/analyze`, {}, cookie)
  assert.equal(before.status, 200, JSON.stringify(before.data))
  assert.equal(before.data.analysis.fresh, true)
  assert.equal(before.data.analysis.summary.repositoryWarnings, 1)
  assert.equal(before.data.analysis.summary.contextFiles, 0)
  const beforeAppFile = before.data.analysis.files.find(
    (item) => item.path === 'src/app.c',
  )
  assert.ok(beforeAppFile)
  assert.match(beforeAppFile.contextError, /未找到该文件当前版本/)
  const beforeFinding = before.data.analysis.topFindings.find(
    (item) => item.ruleId === 'SG-GL-CONTROL-FLOW-EXIT',
  )
  assert.ok(beforeFinding)
  const unavailableSource = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${before.data.analysis.id}/findings/${beforeFinding.fingerprint}/source`,
    undefined,
    cookie,
  )
  assert.equal(unavailableSource.status, 200, JSON.stringify(unavailableSource.data))
  assert.equal(unavailableSource.data.available, false)
  assert.equal(unavailableSource.data.reason, 'commit_unavailable')
  assert.deepEqual(unavailableSource.data.lines, [])

  const developer = await request(
    base,
    'POST',
    '/api/users',
    {
      username: 'dev1',
      displayName: '普通开发',
      password: 'ReviewPass123!',
      roles: ['developer'],
      levels: ['ASIL-D'],
      qualificationExpiry: '2028-12-31',
    },
    cookie,
  )
  assert.equal(developer.status, 201, JSON.stringify(developer.data))
  const developerLogin = await request(base, 'POST', '/api/auth/login', {
    username: 'dev1',
    password: 'ReviewPass123!',
  })
  const forbidden = await request(
    base,
    'POST',
    `/api/gitlab/mrs/${mrId}/risk/refresh-repositories`,
    {},
    developerLogin.cookie,
  )
  assert.equal(forbidden.status, 403)

  const refreshed = await request(
    base,
    'POST',
    `/api/gitlab/mrs/${mrId}/risk/refresh-repositories`,
    {},
    cookie,
  )
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data))
  assert.equal(refreshed.data.refresh.length, 1)
  assert.match(refreshed.data.refresh[0].output, /origin/)
  assert.equal(refreshed.data.risk.analysis.fresh, true)
  assert.equal(refreshed.data.risk.analysis.summary.repositoryWarnings, 0)
  assert.equal(refreshed.data.risk.analysis.summary.contextFiles, 1)
  const refreshedAppFile = refreshed.data.risk.analysis.files.find(
    (item) => item.path === 'src/app.c',
  )
  assert.ok(refreshedAppFile)
  assert.equal(refreshedAppFile.contextError, '')
  assert.equal(refreshedAppFile.contextRepository.id, projectId)
  assert.ok(
    refreshedAppFile.changedFunctions.some(
      (item) => item.name === 'update_sensor',
    ),
  )
  assert.equal(
    spawnSync('git', ['cat-file', '-e', `${headSha}^{commit}`], { cwd: localDir }).status,
    0,
  )
  const analysis = refreshed.data.risk.analysis
  const sourceFinding = analysis.topFindings.find(
    (item) => item.ruleId === 'SG-GL-CONTROL-FLOW-EXIT',
  )
  assert.ok(sourceFinding)
  const source = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/${sourceFinding.fingerprint}/source`,
    undefined,
    cookie,
  )
  assert.equal(source.status, 200, JSON.stringify(source.data))
  assert.equal(source.data.available, true)
  assert.equal(source.data.sourceCommit, headSha)
  assert.equal(source.data.repositoryName, 'Refresh Firmware')
  assert.equal(source.data.range.focusLine, sourceFinding.line)
  assert.ok(
    source.data.lines.some(
      (line) => line.focus && line.text.includes('return;'),
    ),
  )
  assert.match(source.data.snippetSha256, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(source.data).includes(localDir))
  const removedFinding = analysis.topFindings.find(
    (item) => item.ruleId === 'SG-GL-BOOT-LAYOUT-CHANGE',
  )
  assert.ok(removedFinding)
  assert.equal(removedFinding.filePath, 'src/startup.c')
  const removedSource = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/${removedFinding.fingerprint}/source`,
    undefined,
    cookie,
  )
  assert.equal(removedSource.status, 200, JSON.stringify(removedSource.data))
  assert.equal(removedSource.data.available, true)
  assert.equal(removedSource.data.sourceCommit, baseSha)
  assert.equal(removedSource.data.filePath, 'src/startup.c')
  assert.equal(removedSource.data.range.focusLine, removedFinding.line)
  assert.ok(
    removedSource.data.lines.some(
      (line) => line.focus && line.text.includes('boot_flag = 0'),
    ),
  )
  const committedSource = readFileSync(path.join(localDir, sourcePath), 'utf8')
  writeFileSync(
    path.join(localDir, sourcePath),
    `${committedSource}\n/* 工作区后续修改不得进入风险代码证据 */\n`,
  )
  try {
    const committedRequest = await request(
      base,
      'GET',
      `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/${sourceFinding.fingerprint}/source`,
      undefined,
      cookie,
    )
    assert.equal(committedRequest.status, 200)
    assert.ok(
      !committedRequest.data.lines.some((line) =>
        line.text.includes('工作区后续修改'),
      ),
    )
  } finally {
    writeFileSync(path.join(localDir, sourcePath), committedSource)
  }
  const invalidAnalysis = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/not-a-number/findings/${sourceFinding.fingerprint}/source`,
    undefined,
    cookie,
  )
  assert.equal(invalidAnalysis.status, 400)
  const invalidFingerprint = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/not-a-fingerprint/source`,
    undefined,
    cookie,
  )
  assert.equal(invalidFingerprint.status, 400)
  const missingFinding = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/${'0'.repeat(64)}/source`,
    undefined,
    cookie,
  )
  assert.equal(missingFinding.status, 404)
  const missingAnalysis = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/999999999/findings/${sourceFinding.fingerprint}/source`,
    undefined,
    cookie,
  )
  assert.equal(missingAnalysis.status, 404)
  const foreignSource = await request(
    base,
    'GET',
    `/api/gitlab/mrs/${mrId}/risk/analyses/${analysis.id}/findings/${sourceFinding.fingerprint}/source`,
    undefined,
    developerLogin.cookie,
  )
  assert.equal(foreignSource.status, 404)
  const checkedOutSource = await withCheckout(localDir, headSha, async (checkout) =>
    readFileSync(path.join(checkout, sourcePath), 'utf8'),
  )
  assert.equal(checkedOutSource, featureSource)

  console.log(
    JSON.stringify({
      ok: true,
      beforeWarnings: before.data.analysis.summary.repositoryWarnings,
      afterWarnings: refreshed.data.risk.analysis.summary.repositoryWarnings,
      contextFiles: refreshed.data.risk.analysis.summary.contextFiles,
      changedFunctions: refreshed.data.risk.analysis.summary.changedFunctions,
    }),
  )
} finally {
  if (app) {
    await new Promise((resolve) => app.server.close(resolve))
    app.close()
  }
  rmSync(tempRoot, { recursive: true, force: true })
}
