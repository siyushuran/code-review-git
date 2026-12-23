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
const featureSource = `static int sensor_value = 0;

void update_sensor(int input)
{
    sensor_value = input;
    if (sensor_value > 100) {
        sensor_value = 100;
    }
}
`
const mrDiff = `@@ -3,4 +3,7 @@
 void update_sensor(int input)
 {
     sensor_value = input;
+    if (sensor_value > 100) {
+        sensor_value = 100;
+    }
 }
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
  git(['add', '.'], authorDir)
  git(['commit', '-m', 'feat: initialize sensor update'], authorDir)
  const baseSha = git(['rev-parse', 'HEAD'], authorDir)
  git(['remote', 'add', 'origin', remoteDir], authorDir)
  git(['push', '-u', 'origin', 'main'], authorDir)

  mkdirSync(path.dirname(localDir), { recursive: true })
  git(['clone', remoteDir, localDir], tempRoot)

  git(['checkout', '-b', 'feature'], authorDir)
  writeFileSync(path.join(authorDir, sourcePath), featureSource)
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
  assert.match(before.data.analysis.files[0].contextError, /未找到该文件当前版本/)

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
  assert.equal(refreshed.data.risk.analysis.files[0].contextError, '')
  assert.equal(refreshed.data.risk.analysis.files[0].contextRepository.id, projectId)
  assert.ok(
    refreshed.data.risk.analysis.files[0].changedFunctions.some(
      (item) => item.name === 'update_sensor',
    ),
  )
  assert.equal(
    spawnSync('git', ['cat-file', '-e', `${headSha}^{commit}`], { cwd: localDir }).status,
    0,
  )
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
