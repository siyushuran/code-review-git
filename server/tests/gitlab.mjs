import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApplication } from '../app.mjs'

const token = 'glpat-test-token-1234567890'
const saToken = 'sa-test-token-1234567890'
const currentGitlabUser = {
  id: 42,
  username: 'linyu',
  name: '林屿',
  avatar_url: null,
  web_url: 'https://gitlab.example.local/linyu',
}
const headSha = '3333333333333333333333333333333333333333'
const baseSha = '1111111111111111111111111111111111111111'
const startSha = '2222222222222222222222222222222222222222'
let gitlabBase = ''
let discussions = [
  {
    id: 'd1',
    individual_note: false,
    notes: [
      {
        id: 1001,
        type: 'DiffNote',
        body: '请确认半传输中断中的状态交接。',
        system: false,
        resolvable: true,
        resolved: false,
        author: { id: 99, username: 'reviewer2', name: '另一位评审人' },
        created_at: '2026-12-20T09:00:00.000Z',
        updated_at: '2026-12-20T09:00:00.000Z',
        position: {
          position_type: 'text',
          base_sha: baseSha,
          start_sha: startSha,
          head_sha: headSha,
          old_path: 'src/adc.c',
          new_path: 'src/adc.c',
          old_line: 1,
          new_line: 1,
        },
      },
    ],
  },
]
let approved = false
let noteSequence = 2000
let discussionSequence = 10
const mutationLog = []

function mr77() {
  return {
    id: 7077,
    iid: 77,
    project_id: 101,
    title: 'fix(adc): 修复半传输中断竞态',
    description: '真实 GitLab MR 适配测试',
    state: 'opened',
    draft: false,
    web_url: `${gitlabBase}/gc9005/firmware/-/merge_requests/77`,
    author: { id: 8, username: 'chenhao', name: '陈昊' },
    source_branch: 'fix/adc-dma-race',
    target_branch: 'release/2.4',
    sha: headSha,
    diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha },
    merge_status: 'can_be_merged',
    detailed_merge_status: 'mergeable',
    has_conflicts: false,
    blocking_discussions_resolved: true,
    reviewers: [currentGitlabUser],
    assignees: [],
    labels: ['ASIL-D', 'hardware::driver'],
    references: { full: 'gc9005/firmware!77' },
    user_notes_count: 2,
    head_pipeline: {
      id: 9001,
      status: 'success',
      ref: 'fix/adc-dma-race',
      sha: headSha,
      web_url: `${gitlabBase}/gc9005/firmware/-/pipelines/9001`,
    },
    created_at: '2026-12-20T07:30:00.000Z',
    updated_at: '2026-12-20T09:30:00.000Z',
  }
}

function mr78() {
  const value = mr77()
  return {
    ...value,
    id: 7078,
    iid: 78,
    title: '另一位同事的 MR，不应同步',
    reviewers: [{ id: 99, username: 'reviewer2', name: '其他评审人' }],
    references: { full: 'gc9005/firmware!78' },
  }
}

function mr79() {
  const value = mr77()
  return {
    ...value,
    id: 7079,
    iid: 79,
    title: '当前用户创建的 MR，没有指定 reviewer 或 assignee',
    author: currentGitlabUser,
    reviewers: [],
    assignees: [],
    references: { full: 'gc9005/firmware!79' },
    updated_at: '2026-12-20T09:20:00.000Z',
  }
}

function mr80() {
  const value = mr77()
  return {
    ...value,
    id: 7080,
    iid: 80,
    title: '其他人的 MR，当前用户可直接合并',
    author: { id: 340, username: 'zhangzhipeng', name: '张智鹏' },
    reviewers: [],
    assignees: [],
    references: { full: 'gc9005/firmware!80' },
    updated_at: '2026-12-20T09:10:00.000Z',
  }
}

function mr81() {
  const value = mr77()
  return {
    ...value,
    id: 7081,
    iid: 81,
    project_id: 202,
    title: '其他项目里当前用户可合并的 MR',
    author: { id: 341, username: 'otheruser', name: '其他作者' },
    reviewers: [],
    assignees: [],
    references: { full: 'other/project!81' },
    updated_at: '2026-12-20T09:05:00.000Z',
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })
}

function send(res, status, payload, extra = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'x-next-page': '',
    ...extra,
  })
  res.end(body)
}

const gitlab = createServer(async (req, res) => {
  const authenticated =
    req.headers['private-token'] === token ||
    req.headers.authorization === `Bearer ${saToken}`
  if (!authenticated) {
    send(res, 401, { message: '401 Unauthorized' })
    return
  }
  const url = new URL(req.url, gitlabBase)
  const method = req.method
  const pathname = url.pathname
  const body = await readBody(req)

  if (method === 'GET' && pathname === '/api/v4/user') {
    send(res, 200, currentGitlabUser)
    return
  }
  if (method === 'GET' && pathname === '/api/v4/merge_requests') {
    if (url.searchParams.get('scope') === 'assigned_to_me') {
      send(res, 200, [])
    } else if (url.searchParams.get('scope') === 'created_by_me') {
      send(res, 200, [mr79()])
    } else {
      // 故意包含非当前评审人的 MR，服务端客户端必须再过滤一次
      send(res, 200, [mr77(), mr78(), mr80(), mr81()])
    }
    return
  }
  const detailMatch = /^\/api\/v4\/projects\/101\/merge_requests\/(77|78|79|80)$/.exec(pathname)
  if (method === 'GET' && detailMatch) {
    const detail =
      detailMatch[1] === '77'
        ? mr77()
        : detailMatch[1] === '78'
          ? mr78()
          : detailMatch[1] === '79'
            ? mr79()
            : { ...mr80(), user: { can_merge: true } }
    send(res, 200, detail)
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/approvals') {
    send(res, 200, {
      approvals_required: 2,
      approvals_left: approved ? 0 : 1,
      approved_by: approved
        ? [{ user: { id: 99, username: 'reviewer2', name: '另一位评审人' } }, { user: currentGitlabUser }]
        : [{ user: { id: 99, username: 'reviewer2', name: '另一位评审人' } }],
      user_can_approve: !approved,
      user_has_approved: approved,
    })
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/79/approvals') {
    send(res, 200, {
      approvals_required: 1,
      approvals_left: 1,
      approved_by: [],
      user_can_approve: false,
      user_has_approved: false,
    })
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/diffs') {
    send(res, 200, [
      {
        old_path: 'src/adc.c',
        new_path: 'src/adc.c',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
        generated_file: false,
        diff: '@@ -1,3 +1,6 @@\n #include <stdint.h>\n+void adc_reset(void) {\n+    uint32_t state = 0;\n+    sprintf(adc_buffer, "%u", state);\n+}\n int main(void) {\n     return 0;\n }',
      },
      {
        old_path: 'docs/readme.md',
        new_path: 'docs/readme.md',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
        generated_file: false,
        diff: '@@ -1,2 +1,3 @@\n # ADC\n+补充寄存器时序说明。\n',
      },
    ])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/79/diffs') {
    send(res, 200, [])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/80/diffs') {
    send(res, 200, [])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/202/merge_requests/81/diffs') {
    send(res, 200, [])
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/202/merge_requests/81') {
    send(res, 200, { ...mr81(), user: { can_merge: true } })
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/discussions') {
    send(res, 200, discussions)
    return
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/79/discussions') {
    send(res, 200, [])
    return
  }
  if (
    method === 'POST' &&
    pathname === '/api/v4/projects/101/merge_requests/77/discussions'
  ) {
    mutationLog.push({ method, pathname, body })
    const id = `d${discussionSequence++}`
    discussions.push({
      id,
      individual_note: false,
      notes: [
        {
          id: ++noteSequence,
          type: 'DiffNote',
          body: body.body,
          system: false,
          resolvable: true,
          resolved: false,
          author: currentGitlabUser,
          created_at: '2026-12-21T10:00:00.000Z',
          updated_at: '2026-12-21T10:00:00.000Z',
          position: body.position,
        },
      ],
    })
    send(res, 201, { id })
    return
  }
  const noteMatch = /^\/api\/v4\/projects\/101\/merge_requests\/77\/discussions\/([^/]+)\/notes$/.exec(
    pathname,
  )
  if (method === 'POST' && noteMatch) {
    mutationLog.push({ method, pathname, body })
    const target = discussions.find((item) => item.id === decodeURIComponent(noteMatch[1]))
    if (!target) {
      send(res, 404, { message: 'discussion not found' })
      return
    }
    const note = {
      id: ++noteSequence,
      type: 'DiscussionNote',
      body: body.body,
      system: false,
      resolvable: false,
      resolved: false,
      author: currentGitlabUser,
      created_at: '2026-12-21T10:01:00.000Z',
      updated_at: '2026-12-21T10:01:00.000Z',
    }
    target.notes.push(note)
    send(res, 201, note)
    return
  }
  const discussionMatch = /^\/api\/v4\/projects\/101\/merge_requests\/77\/discussions\/([^/]+)$/.exec(
    pathname,
  )
  if (method === 'PUT' && discussionMatch) {
    mutationLog.push({ method, pathname, body })
    const target = discussions.find((item) => item.id === decodeURIComponent(discussionMatch[1]))
    if (!target) {
      send(res, 404, { message: 'discussion not found' })
      return
    }
    for (const note of target.notes) {
      if (note.resolvable) note.resolved = Boolean(body.resolved)
    }
    send(res, 200, target)
    return
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/notes') {
    mutationLog.push({ method, pathname, body })
    discussions.push({
      id: `note-${noteSequence++}`,
      individual_note: true,
      notes: [
        {
          id: ++noteSequence,
          type: null,
          body: body.body,
          system: false,
          resolvable: false,
          resolved: false,
          author: currentGitlabUser,
          created_at: '2026-12-21T10:02:00.000Z',
          updated_at: '2026-12-21T10:02:00.000Z',
        },
      ],
    })
    send(res, 201, discussions.at(-1).notes[0])
    return
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/approve') {
    mutationLog.push({ method, pathname, body })
    approved = true
    send(res, 201, { approved: true })
    return
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/unapprove') {
    mutationLog.push({ method, pathname, body })
    approved = false
    send(res, 201, { approved: false })
    return
  }
  send(res, 404, { message: `unhandled ${method} ${pathname}` })
})

await new Promise((resolve) => gitlab.listen(0, '127.0.0.1', resolve))
gitlabBase = `http://127.0.0.1:${gitlab.address().port}`

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-gitlab-test-'))
const localProjectDir = path.join(tempRoot, 'local-project')
const relatedProjectDir = path.join(tempRoot, 'related-project')
mkdirSync(localProjectDir, { recursive: true })
mkdirSync(relatedProjectDir, { recursive: true })
const localGit = spawnSync('git', ['init', '-b', 'main'], {
  cwd: localProjectDir,
  encoding: 'utf8',
})
assert.equal(localGit.status, 0, localGit.stderr || localGit.stdout)
writeFileSync(path.join(relatedProjectDir, 'consumer.c'), 'void consume(void) {}\n')
for (const args of [
  ['init', '-b', 'main'],
  ['config', 'user.email', 'related@example.local'],
  ['config', 'user.name', 'Related Project'],
  ['add', '.'],
  ['commit', '-m', 'feat: add related consumer'],
]) {
  const result = spawnSync('git', args, { cwd: relatedProjectDir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
}
const relatedRevision = spawnSync('git', ['rev-parse', 'HEAD'], {
  cwd: relatedProjectDir,
  encoding: 'utf8',
}).stdout.trim()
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

try {
  const setup = await request('POST', '/api/auth/setup', {
    username: 'admin',
    displayName: '管理员',
    password: 'AdminPass123!',
  })
  assert.equal(setup.status, 201)
  const cookie = setup.cookie

  const noAuth = await request('GET', '/api/gitlab/connections')
  assert.equal(noAuth.status, 401)

  const badToken = await request(
    'POST',
    '/api/gitlab/connections',
    { name: 'bad', baseUrl: gitlabBase, token: 'invalid-token-1234' },
    cookie,
  )
  assert.equal(badToken.status, 401)
  assert.match(badToken.data.error, /令牌无效/)

  const created = await request(
    'POST',
    '/api/gitlab/connections',
    { name: '公司 GitLab', baseUrl: gitlabBase, token },
    cookie,
  )
  assert.equal(created.status, 201, JSON.stringify(created.data))
  assert.equal(created.data.connection.username, 'linyu')
  assert.equal(created.data.connection.authScheme, 'private-token')
  assert.equal(JSON.stringify(created.data).includes(token), false)
  const connectionId = created.data.connection.id

  const stored = app.db
    .prepare('SELECT token_cipher, token_iv, token_tag FROM gitlab_connections WHERE id = ?')
    .get(connectionId)
  assert.notEqual(stored.token_cipher, token)
  assert.equal(stored.token_cipher.includes('glpat'), false)

  const sync = await request('POST', `/api/gitlab/connections/${connectionId}/sync`, {}, cookie)
  assert.equal(sync.status, 200, JSON.stringify(sync.data))
  assert.equal(sync.data.discovered, 4)
  assert.equal(sync.data.synced, 4)
  assert.equal(sync.data.failures, 0)

  const rotated = await request(
    'PUT',
    `/api/gitlab/connections/${connectionId}`,
    { token: saToken },
    cookie,
  )
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data))
  assert.equal(rotated.data.connection.authScheme, 'bearer')
  assert.equal(JSON.stringify(rotated.data).includes(saToken), false)
  const storedBearer = app.db
    .prepare('SELECT token_cipher, auth_scheme FROM gitlab_connections WHERE id = ?')
    .get(connectionId)
  assert.equal(storedBearer.auth_scheme, 'bearer')
  assert.equal(storedBearer.token_cipher.includes('sa-test-token'), false)
  const resync = await request(
    'POST',
    `/api/gitlab/connections/${connectionId}/sync`,
    {},
    cookie,
  )
  assert.equal(resync.status, 200, JSON.stringify(resync.data))
  assert.equal(resync.data.discovered, 4)
  assert.equal(resync.data.synced, 4)

  const listed = await request('GET', '/api/gitlab/mrs', undefined, cookie)
  assert.equal(listed.status, 200)
  assert.equal(listed.data.mrs.length, 4)
  assert.equal(listed.data.mrs.some((mr) => mr.iid === 78), false)
  const otherProjectMergeable = listed.data.mrs.find((mr) => mr.iid === 81)
  assert.ok(otherProjectMergeable)
  assert.equal(otherProjectMergeable.author.username, 'otheruser')
  assert.equal(otherProjectMergeable.reviewers.length, 0)
  const mergeable = listed.data.mrs.find((mr) => mr.iid === 80)
  assert.ok(mergeable)
  assert.equal(mergeable.author.username, 'zhangzhipeng')
  assert.equal(mergeable.reviewers.length, 0)
  const summary = listed.data.mrs.find((mr) => mr.iid === 77)
  assert.ok(summary)
  assert.equal(summary.iid, 77)
  assert.equal(summary.safetyLevel, 'ASIL-D')
  assert.equal(summary.unresolvedDiscussions, 1)
  assert.equal(summary.approvalsRequired, 2)
  assert.equal(summary.approvalsLeft, 1)
  assert.equal(summary.userCanApprove, true)
  assert.equal(summary.userApproved, false)
  const authored = listed.data.mrs.find((mr) => mr.iid === 79)
  assert.ok(authored)
  assert.equal(authored.author.username, currentGitlabUser.username)
  assert.equal(authored.userCanApprove, false)

  const localProject = await request(
    'POST',
    '/api/projects',
    {
      name: 'GC9005 Firmware',
      localPath: localProjectDir,
      domain: '硬件驱动层',
    },
    cookie,
  )
  assert.equal(localProject.status, 201, JSON.stringify(localProject.data))

  const riskBeforeMapping = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(riskBeforeMapping.status, 200)
  assert.equal(riskBeforeMapping.data.mapping.confirmed, false)
  assert.equal(
    riskBeforeMapping.data.suggestions[0].projectId,
    localProject.data.project.id,
  )
  assert.equal(riskBeforeMapping.data.suggestions[0].recommended, true)

  const confirmedMapping = await request(
    'PUT',
    `/api/gitlab/mrs/${summary.id}/projects`,
    { projectIds: [localProject.data.project.id] },
    cookie,
  )
  assert.equal(confirmedMapping.status, 200, JSON.stringify(confirmedMapping.data))
  assert.equal(confirmedMapping.data.mapping.confirmed, true)

  const invalidMapping = await request(
    'PUT',
    `/api/gitlab/mrs/${summary.id}/projects`,
    { projectIds: ['invalid'] },
    cookie,
  )
  assert.equal(invalidMapping.status, 400)
  assert.equal(
    app.db
      .prepare('SELECT COUNT(*) AS count FROM gitlab_mr_projects WHERE mr_id = ?')
      .get(summary.id).count,
    1,
  )
  assert.equal(
    confirmedMapping.data.mapping.projects[0].revision,
    headSha,
  )

  const relatedProject = await request(
    'POST',
    '/api/projects',
    {
      name: 'GC9005 Related',
      localPath: relatedProjectDir,
      domain: '关联仓库',
    },
    cookie,
  )
  assert.equal(relatedProject.status, 201, JSON.stringify(relatedProject.data))
  const missingRelatedRevision = await request(
    'PUT',
    `/api/gitlab/mrs/${summary.id}/projects`,
    {
      projects: [
        { projectId: localProject.data.project.id, revision: '' },
        { projectId: relatedProject.data.project.id, revision: '' },
      ],
    },
    cookie,
  )
  assert.equal(missingRelatedRevision.status, 400)
  assert.match(missingRelatedRevision.data.error, /必须填写/)
  const relatedMapping = await request(
    'PUT',
    `/api/gitlab/mrs/${summary.id}/projects`,
    {
      projects: [
        { projectId: localProject.data.project.id, revision: '' },
        { projectId: relatedProject.data.project.id, revision: 'main' },
      ],
    },
    cookie,
  )
  assert.equal(relatedMapping.status, 200, JSON.stringify(relatedMapping.data))
  assert.equal(relatedMapping.data.mapping.projects[1].revision, relatedRevision)

  const restoredMapping = await request(
    'PUT',
    `/api/gitlab/mrs/${summary.id}/projects`,
    { projectIds: [localProject.data.project.id] },
    cookie,
  )
  assert.equal(restoredMapping.status, 200, JSON.stringify(restoredMapping.data))
  assert.equal(restoredMapping.data.mapping.projects.length, 1)

  const analysisAttempts = await Promise.all([
    request('POST', `/api/gitlab/mrs/${summary.id}/risk/analyze`, {}, cookie),
    request('POST', `/api/gitlab/mrs/${summary.id}/risk/analyze`, {}, cookie),
  ])
  assert.deepEqual(
    analysisAttempts.map((item) => item.status).sort(),
    [200, 409],
  )
  const analyzedRisk = analysisAttempts.find((item) => item.status === 200)
  assert.equal(analyzedRisk.status, 200, JSON.stringify(analyzedRisk.data))
  assert.equal(
    analyzedRisk.data.analysis.fresh,
    true,
    JSON.stringify({
      staleReason: analyzedRisk.data.analysis.staleReason,
      input: analyzedRisk.data.analysis.input,
      subjectHash: analyzedRisk.data.analysis.subjectHash,
      mapping: analyzedRisk.data.mapping,
    }),
  )
  assert.equal(analyzedRisk.data.analysis.summary.repositoryWarnings, 1)
  const unsafeString = analyzedRisk.data.analysis.topFindings.find(
    (finding) => finding.ruleId === 'SG-GL-UNSAFE-STRING',
  )
  assert.ok(unsafeString)

  const dismissed = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/risk/analyses/${analyzedRisk.data.analysis.id}/findings/${unsafeString.fingerprint}/disposition`,
    { status: 'dismissed', note: '示例仓库已证明输入长度有固定上界。' },
    cookie,
  )
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.data))
  const dismissedFinding = dismissed.data.analysis.topFindings.find(
    (finding) => finding.fingerprint === unsafeString.fingerprint,
  )
  assert.equal(dismissedFinding.disposition.status, 'dismissed')

  const savedSettings = app.db
    .prepare('SELECT settings_json FROM projects WHERE id = ?')
    .get(localProject.data.project.id).settings_json
  app.db
    .prepare('UPDATE projects SET settings_json = ? WHERE id = ?')
    .run(
      JSON.stringify({ ...JSON.parse(savedSettings), allowDynamicMemory: true }),
      localProject.data.project.id,
    )
  const policyStale = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(policyStale.data.analysis.fresh, false)
  assert.match(policyStale.data.analysis.staleReason, /策略/)
  app.db
    .prepare('UPDATE projects SET settings_json = ? WHERE id = ?')
    .run(savedSettings, localProject.data.project.id)
  const policyRestored = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(policyRestored.data.analysis.fresh, true)

  app.db
    .prepare('UPDATE gitlab_mrs SET merge_base_sha = ? WHERE id = ?')
    .run('d'.repeat(40), summary.id)
  const baselineStale = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(baselineStale.data.analysis.fresh, false)
  assert.match(baselineStale.data.analysis.staleReason, /基线|Diff/)
  app.db
    .prepare('UPDATE gitlab_mrs SET merge_base_sha = ? WHERE id = ?')
    .run(baseSha, summary.id)

  app.db
    .prepare(
      'UPDATE gitlab_risk_analyses SET analyzer_version = ?, subject_hash = ? WHERE id = ?',
    )
    .run('legacy-analyzer', 'legacy-subject', analyzedRisk.data.analysis.id)
  const analyzerStale = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(analyzerStale.data.analysis.fresh, false)
  assert.match(analyzerStale.data.analysis.staleReason, /规则版本/)
  app.db
    .prepare(
      'UPDATE gitlab_risk_analyses SET analyzer_version = ?, subject_hash = ? WHERE id = ?',
    )
    .run(
      analyzedRisk.data.analysis.analyzerVersion,
      analyzedRisk.data.analysis.subjectHash,
      analyzedRisk.data.analysis.id,
    )

  app.db
    .prepare('UPDATE gitlab_mrs SET sha = ? WHERE id = ?')
    .run('f'.repeat(40), summary.id)
  const staleRisk = await request(
    'GET',
    `/api/gitlab/mrs/${summary.id}/risk`,
    undefined,
    cookie,
  )
  assert.equal(staleRisk.data.analysis.fresh, false)
  app.db
    .prepare('UPDATE gitlab_mrs SET sha = ? WHERE id = ?')
    .run(headSha, summary.id)

  const detail = await request('GET', `/api/gitlab/mrs/${summary.id}`, undefined, cookie)
  assert.equal(detail.status, 200)
  assert.equal(detail.data.mr.diff.files.length, 2)
  assert.equal(detail.data.mr.diff.files[0].oldPath, 'src/adc.c')
  assert.ok(detail.data.mr.diff.files[0].hunks[0].lines.some((line) => line.code.includes('adc_reset')))
  assert.equal(detail.data.mr.discussions.length, 1)
  assert.equal(detail.data.mr.baseSha, baseSha)
  assert.equal(detail.data.mr.headSha, headSha)

  const added = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/discussions`,
    {
      body: '请补充 DMA 半传输状态清理说明。',
      filePath: 'src/adc.c',
      side: 'new',
      line: 2,
    },
    cookie,
  )
  assert.equal(added.status, 201, JSON.stringify(added.data))
  assert.equal(added.data.mr.discussions.length, 2)
  const newDiscussion = added.data.mr.discussions.find(
    (discussion) => discussion.notes[0]?.body === '请补充 DMA 半传输状态清理说明。',
  )
  assert.ok(newDiscussion)
  assert.equal(newDiscussion.position.new_line, 2)
  assert.equal(newDiscussion.position.old_line, undefined)
  const positionMutation = mutationLog.find(
    (item) =>
      item.method === 'POST' &&
      item.pathname.endsWith('/merge_requests/77/discussions'),
  )
  assert.equal(positionMutation.body.position.base_sha, baseSha)
  assert.equal(positionMutation.body.position.head_sha, headSha)
  assert.equal(positionMutation.body.position.start_sha, startSha)
  assert.equal(positionMutation.body.position.new_path, 'src/adc.c')

  const replied = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/replies`,
    { discussionId: newDiscussion.id, body: '已补充失败路径和回归用例。' },
    cookie,
  )
  assert.equal(replied.status, 200, JSON.stringify(replied.data))
  assert.ok(
    replied.data.mr.discussions
      .find((discussion) => discussion.id === newDiscussion.id)
      .notes.some((note) => note.body === '已补充失败路径和回归用例。'),
  )

  const resolved = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/resolve`,
    { discussionId: newDiscussion.id, resolved: true },
    cookie,
  )
  assert.equal(resolved.status, 200)
  assert.equal(
    resolved.data.mr.discussions.find((discussion) => discussion.id === newDiscussion.id).resolved,
    true,
  )

  const note = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/notes`,
    { body: '本次评审已覆盖 ADC 状态机与 DMA 回归。' },
    cookie,
  )
  assert.equal(note.status, 201, JSON.stringify(note.data))
  assert.ok(
    note.data.mr.discussions.some((discussion) =>
      discussion.notes.some((item) => item.body === '本次评审已覆盖 ADC 状态机与 DMA 回归。'),
    ),
  )

  const approval = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/approval`,
    { approved: true },
    cookie,
  )
  assert.equal(approval.status, 200, JSON.stringify(approval.data))
  assert.equal(approval.data.mr.userApproved, true)
  assert.equal(approval.data.mr.userCanApprove, false)
  assert.equal(approval.data.mr.approvalsLeft, 0)
  const approveRequest = mutationLog.find((item) => item.pathname.endsWith('/approve'))
  assert.equal(approveRequest.body.sha, headSha)

  const unapproved = await request(
    'POST',
    `/api/gitlab/mrs/${summary.id}/approval`,
    { approved: false },
    cookie,
  )
  assert.equal(unapproved.status, 200)
  assert.equal(unapproved.data.mr.userApproved, false)

  const nonAdmin = await request(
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
  assert.equal(nonAdmin.status, 201)
  const login = await request('POST', '/api/auth/login', {
    username: 'dev1',
    password: 'ReviewPass123!',
  })
  const duplicateBinding = await request(
    'POST',
    '/api/gitlab/connections',
    { name: 'x', baseUrl: gitlabBase, token },
    login.cookie,
  )
  assert.equal(duplicateBinding.status, 409)
  assert.match(duplicateBinding.data.error, /已在此工作区绑定/)
  const isolated = await request('GET', '/api/gitlab/mrs', undefined, login.cookie)
  assert.equal(isolated.status, 200)
  assert.equal(isolated.data.mrs.length, 0)
  const isolatedConnections = await request(
    'GET',
    '/api/gitlab/connections',
    undefined,
    login.cookie,
  )
  assert.equal(isolatedConnections.data.connections.length, 0)

  console.log(
    JSON.stringify(
      {
        ok: true,
        syncedMrs: sync.data.synced,
        authSchemes: [created.data.connection.authScheme, rotated.data.connection.authScheme],
        files: detail.data.mr.diff.files.length,
        discussionsAfter: approval.data.mr.discussions.length,
        approvalsLeftAfterApprove: approval.data.mr.approvalsLeft,
        mutations: mutationLog.length,
        tokenEncryptedAtRest: true,
        connectionScopedToOwner: true,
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
