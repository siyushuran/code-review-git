import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createApplication } from '../server/app.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const artifacts = path.join(root, 'artifacts')
mkdirSync(artifacts, { recursive: true })
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-gitlab-ui-'))
const repoDir = path.join(tempRoot, 'firmware')
mkdirSync(path.join(repoDir, 'drivers', 'adc'), { recursive: true })
writeFileSync(
  path.join(repoDir, 'drivers', 'adc', 'adc_dma.c'),
  'void adc_dma_half_irq(void) {}\n',
)
for (const args of [
  ['init', '-b', 'main'],
  ['config', 'user.email', 'ui@example.local'],
  ['config', 'user.name', 'UI Test'],
  ['add', '.'],
  ['commit', '-m', 'fix: initialize ADC DMA fixture'],
]) {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
}
const token = 'glpat-ui-test-token-123456'
const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const baseSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const startSha = 'cccccccccccccccccccccccccccccccccccccccc'
const me = { id: 42, username: 'linyu', name: '林屿', avatar_url: null }
let site = ''
let approved = false
let sequence = 100
const mutations = []
const discussions = [
  {
    id: 'existing-thread',
    individual_note: false,
    notes: [
      {
        id: 1,
        type: 'DiffNote',
        body: '已有讨论：这里需要确认中断状态与缓冲区的交接顺序。',
        system: false,
        resolvable: true,
        resolved: false,
        author: { id: 99, username: 'reviewer2', name: '赵岚' },
        created_at: '2026-12-20T09:00:00.000Z',
        updated_at: '2026-12-20T09:00:00.000Z',
        position: {
          position_type: 'text',
          base_sha: baseSha,
          start_sha: startSha,
          head_sha: headSha,
          old_path: 'drivers/adc/adc_dma.c',
          new_path: 'drivers/adc/adc_dma.c',
          old_line: 1,
          new_line: 1,
        },
      },
    ],
  },
]

function mr(overrides = {}) {
  return {
    id: 7700,
    iid: 77,
    project_id: 101,
    title: 'fix(adc): 消除 DMA 半传输中断中的缓冲区竞态',
    description:
      '将 DMA 半传输中断改为双缓冲状态交接，并补充边界校验。\n\n- 影响 ADC 采样与过流监控\n- 需要功能安全评审',
    state: 'opened',
    draft: false,
    web_url: `${site}/gc9005/firmware/-/merge_requests/77`,
    author: { id: 8, username: 'chenhao', name: '陈昊' },
    source_branch: 'fix/adc-dma-race',
    target_branch: 'release/2.4',
    sha: headSha,
    diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha },
    merge_status: 'can_be_merged',
    detailed_merge_status: 'mergeable',
    has_conflicts: false,
    blocking_discussions_resolved: true,
    reviewers: [me],
    assignees: [me],
    labels: ['ASIL-D', 'safety::review', 'ADC'],
    references: { full: 'gc9005/firmware!77' },
    user_notes_count: 1,
    head_pipeline: {
      id: 9901,
      status: 'success',
      ref: 'fix/adc-dma-race',
      sha: headSha,
      web_url: `${site}/gc9005/firmware/-/pipelines/9901`,
    },
    created_at: '2026-12-20T07:30:00.000Z',
    updated_at: '2026-12-20T09:30:00.000Z',
    ...overrides,
  }
}

function otherMr() {
  return mr({
    id: 7800,
    iid: 78,
    title: '不属于当前用户的其他 MR',
    reviewers: [{ id: 99, username: 'reviewer2', name: '其他评审人' }],
    assignees: [{ id: 99, username: 'reviewer2', name: '其他评审人' }],
  })
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        resolve({})
      }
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
  if (req.headers['private-token'] !== token) {
    send(res, 401, { message: '401 Unauthorized' })
    return
  }
  const url = new URL(req.url, site)
  const method = req.method
  const pathname = url.pathname
  const body = await readBody(req)
  if (method === 'GET' && pathname === '/api/v4/user') return send(res, 200, me)
  if (method === 'GET' && pathname === '/api/v4/merge_requests') {
    if (url.searchParams.get('scope') === 'assigned_to_me') return send(res, 200, [])
    return send(res, 200, [
      mr(),
      otherMr(),
    ])
  }
  if (pathname === '/api/v4/projects/101/merge_requests/77') {
    if (method === 'GET') return send(res, 200, mr())
  }
  if (pathname === '/api/v4/projects/101/merge_requests/78') {
    if (method === 'GET') return send(res, 200, otherMr())
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/approvals') {
    return send(res, 200, {
      approvals_required: 2,
      approvals_left: approved ? 0 : 1,
      approved_by: approved
        ? [{ user: { id: 99, username: 'reviewer2', name: '其他评审人' } }, { user: me }]
        : [{ user: { id: 99, username: 'reviewer2', name: '其他评审人' } }],
      user_can_approve: !approved,
      user_has_approved: approved,
    })
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/diffs') {
    return send(res, 200, [
      {
        old_path: 'drivers/adc/adc_dma.c',
        new_path: 'drivers/adc/adc_dma.c',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
        generated_file: false,
        diff: '@@ -1,4 +1,8 @@\n #include <stdint.h>\n+void adc_dma_half_irq(void) {\n+    if (sample_count > ADC_MAX_SAMPLES) {\n+        return;\n+    }\n+    sprintf(adc_buffer, "%u", sample_count);\n+}\n uint32_t sample_count;\n void adc_start(void) {\n+    adc_dma_start(sample_count);\n }',
      },
      {
        old_path: 'include/adc_regs.h',
        new_path: 'include/adc_regs.h',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
        generated_file: false,
        diff: '@@ -10,2 +10,3 @@\n #define ADC_MAX_SAMPLES 4096U\n+#define ADC_DMA_HALF_FLAGS DMA_HTIF1\n',
      },
    ])
  }
  if (method === 'GET' && pathname === '/api/v4/projects/101/merge_requests/77/discussions') {
    return send(res, 200, discussions)
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/discussions') {
    mutations.push({ type: 'discussion', body })
    const id = `ui-thread-${++sequence}`
    discussions.push({
      id,
      individual_note: false,
      notes: [
        {
          id: ++sequence,
          type: 'DiffNote',
          body: body.body,
          system: false,
          resolvable: true,
          resolved: false,
          author: me,
          created_at: '2026-12-21T11:00:00.000Z',
          updated_at: '2026-12-21T11:00:00.000Z',
          position: body.position,
        },
      ],
    })
    return send(res, 201, { id })
  }
  const notesMatch = /^\/api\/v4\/projects\/101\/merge_requests\/77\/discussions\/([^/]+)\/notes$/.exec(pathname)
  if (method === 'POST' && notesMatch) {
    mutations.push({ type: 'reply', body })
    const target = discussions.find((item) => item.id === decodeURIComponent(notesMatch[1]))
    const note = {
      id: ++sequence,
      type: 'DiscussionNote',
      body: body.body,
      system: false,
      resolvable: false,
      resolved: false,
      author: me,
      created_at: '2026-12-21T11:01:00.000Z',
      updated_at: '2026-12-21T11:01:00.000Z',
    }
    target.notes.push(note)
    return send(res, 201, note)
  }
  const resolveMatch = /^\/api\/v4\/projects\/101\/merge_requests\/77\/discussions\/([^/]+)$/.exec(pathname)
  if (method === 'PUT' && resolveMatch) {
    mutations.push({ type: 'resolve', body })
    const target = discussions.find((item) => item.id === decodeURIComponent(resolveMatch[1]))
    for (const note of target.notes) if (note.resolvable) note.resolved = Boolean(body.resolved)
    return send(res, 200, target)
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/notes') {
    mutations.push({ type: 'note', body })
    discussions.push({
      id: `note-${++sequence}`,
      individual_note: true,
      notes: [
        {
          id: ++sequence,
          type: null,
          body: body.body,
          system: false,
          resolvable: false,
          resolved: false,
          author: me,
          created_at: '2026-12-21T11:02:00.000Z',
          updated_at: '2026-12-21T11:02:00.000Z',
        },
      ],
    })
    return send(res, 201, discussions.at(-1).notes[0])
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/approve') {
    mutations.push({ type: 'approve', body })
    approved = true
    return send(res, 201, { approved: true })
  }
  if (method === 'POST' && pathname === '/api/v4/projects/101/merge_requests/77/unapprove') {
    mutations.push({ type: 'unapprove', body })
    approved = false
    return send(res, 201, { approved: false })
  }
  send(res, 404, { message: `unhandled ${method} ${pathname}` })
})

await new Promise((resolve) => gitlab.listen(0, '127.0.0.1', resolve))
site = `http://127.0.0.1:${gitlab.address().port}`
const app = createApplication({
  dataRoot: path.join(tempRoot, 'data'),
  staticDir: path.join(root, 'dist'),
})
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${app.server.address().port}`

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  headless: true,
})
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true })
const page = await context.newPage()
const errors = []
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text())
})
page.on('pageerror', (error) => errors.push(error.message))

const shot = (name) =>
  page.evaluate(() => window.scrollTo(0, 0)).then(() =>
    page.screenshot({ path: path.join(artifacts, `${name}.png`), fullPage: true }),
  )

try {
  await page.goto(base, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: '创建首个管理员账户' }).waitFor()
  await page.getByLabel('用户名').fill('admin')
  await page.getByLabel('姓名').fill('林屿')
  await page.getByLabel('密码', { exact: true }).fill('AdminPass123!')
  await page.getByLabel('确认密码').fill('AdminPass123!')
  await page.getByRole('button', { name: '初始化并进入系统' }).click()
  await page.getByRole('heading', { name: '评审工作台' }).waitFor()
  await page.getByText('与我相关的 Merge Requests').waitFor()
  const projectStatus = await page.evaluate(async (localPath) => {
    const response = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'GC9005 Firmware',
        localPath,
        domain: '硬件驱动层',
      }),
    })
    return { status: response.status, body: await response.json() }
  }, repoDir)
  assert.equal(projectStatus.status, 201, JSON.stringify(projectStatus))
  await shot('real-gitlab-workbench-empty')

  await page.locator('.nav-item').filter({ hasText: 'GitLab 评审' }).click()
  await page.getByRole('heading', { name: 'GitLab 评审' }).waitFor()
  await page.getByText('连接你的 GitLab 实例').waitFor()
  await shot('real-gitlab-empty')
  await page.getByRole('button', { name: '连接 GitLab' }).first().click()
  const modal = page.locator('.modal').filter({ hasText: '连接 GitLab 实例' })
  await modal.getByLabel('连接名称').fill('公司 GitLab')
  await modal.getByLabel('GitLab 实例地址').fill(site)
  await modal.getByLabel(/Access Token/).fill(token)
  await modal.getByRole('button', { name: '验证并保存' }).click()
  await modal.waitFor({ state: 'detached' })
  await page
    .locator('.toast-item')
    .filter({ hasText: '已同步 1/1 个评审请求' })
    .last()
    .waitFor()
  await page.locator('.gitlab-mr-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.gitlab-mr-table tbody tr').count(), 1)
  const rowText = await page.locator('.gitlab-mr-table tbody tr').innerText()
  assert.match(rowText, /消除 DMA 半传输中断/)
  assert.doesNotMatch(rowText, /不属于当前用户/)
  assert.match(rowText, /ASIL-D/)
  await shot('real-gitlab-queue')

  await page.locator('.nav-item').filter({ hasText: '评审工作台' }).click()
  await page.getByRole('heading', { name: '评审工作台' }).waitFor()
  await page
    .locator('.gitlab-workbench-row')
    .filter({ hasText: '消除 DMA 半传输中断中的缓冲区竞态' })
    .waitFor()
  await shot('real-gitlab-workbench')
  await page.locator('.gitlab-workbench-row').first().click()
  await page.getByRole('heading', { name: 'fix(adc): 消除 DMA 半传输中断中的缓冲区竞态' }).waitFor()
  await page.getByText('本地项目映射').waitFor()
  await page.getByText('还没有当前提交的风险分析').waitFor()
  await shot('real-gitlab-detail-risk-empty')
  await page.getByText('自动建议').waitFor()
  await page.getByRole('heading', { name: '运行时门禁证据' }).waitFor()
  assert.equal(await page.locator('.evidence-item').count(), 5)
  assert.match(await page.locator('.gitlab-risk-evidence').innerText(), /0\/5 当前有效/)
  const bulkFindings = Array.from({ length: 45 }, (_, index) => ({
    id: 8000 + index,
    runId: 9001,
    filePath:
      index < 2 ? 'src/bulk-shared.c' : `src/bulk-${String(index).padStart(2, '0')}.c`,
    line: index < 2 ? 101 + index : 100 + index,
    ruleId: `BULK-RULE-${index}`,
    category: '外部规范扫描',
    severity: index % 3 === 0 ? 'blocking' : 'advisory',
    message: `批量发现 ${index}`,
    tool: 'Fixture Scanner',
    fingerprint: `fixture-bulk-${index}`,
    disposition: null,
  }))
  const sourceFindingIds = []
  const riskSourceFingerprints = []
  let riskSourceFocusLine = 0
  const interceptMrApi = async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const riskSourceMatch =
      /\/risk\/analyses\/(\d+)\/findings\/([0-9a-f]+)\/source$/.exec(url.pathname)
    if (request.method() === 'GET' && riskSourceMatch) {
      riskSourceFingerprints.push(riskSourceMatch[2])
      const focusLine = riskSourceFocusLine || 101
      const startLine = Math.floor((focusLine - 1) / 20) * 20 + 1
      const endLine = startLine + 19
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          analysisId: Number(riskSourceMatch[1]),
          fingerprint: riskSourceMatch[2],
          filePath: 'drivers/adc/adc_dma.c',
          line: focusLine,
          sourceCommit: '1234567890abcdef1234567890abcdef12345678',
          repositoryName: 'GC9005 Firmware',
          repositoryId: 1,
          contextLines: 4,
          available: true,
          range: { startLine, endLine, focusLine },
          fileLineCount: 240,
          snippetSha256: 'b'.repeat(64),
          lines: Array.from({ length: 20 }, (_, index) => {
            const line = startLine + index
            return {
              number: line,
              text:
                line === focusLine
                  ? '    sprintf(adc_buffer, "%u", sample_count);'
                  : `fixture risk line ${line}`,
              focus: line === focusLine,
            }
          }),
        }),
      })
      return
    }
    const sourceMatch = /\/evidence\/findings\/(\d+)\/source$/.exec(url.pathname)
    if (request.method() === 'GET' && sourceMatch) {
      const findingId = Number(sourceMatch[1])
      sourceFindingIds.push(findingId)
      const finding = bulkFindings.find((item) => item.id === findingId)
      const startLine =
        Math.floor((Math.max(1, finding?.line || 1) - 1) / 20) * 20 + 1
      const endLine = startLine + 19
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          findingId,
          runId: 9001,
          filePath: finding?.filePath || 'src/bulk-unknown.c',
          line: finding?.line || 1,
          sourceCommit: '1234567890abcdef1234567890abcdef12345678',
          repositoryName: 'GC9005 Firmware',
          contextLines: 4,
          available: true,
          range: {
            startLine,
            endLine,
            focusLine: finding?.line || 1,
          },
          fileLineCount: 240,
          snippetSha256: 'a'.repeat(64),
          lines: Array.from({ length: 20 }, (_, index) => {
            const line = startLine + index
            return {
              number: line,
              text:
                line === 101 || line === 102
                  ? `shared-return-${line};`
                  : `fixture source line ${line}`,
              focus: line === finding?.line,
            }
          }),
        }),
      })
      return
    }
    if (request.method() === 'GET' && /\/evidence\/[^/]+\/findings$/.test(url.pathname)) {
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 20)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          runId: 9001,
          kind: 'scan',
          targetContextHash: 'fixture-context',
          findings: bulkFindings.slice(offset, offset + limit),
          findingsTotal: bulkFindings.length,
          findingCounts: { total: 45, blocking: 15, advisory: 30 },
          findingsWindow: {
            offset,
            limit,
            hasMore: offset + limit < bulkFindings.length,
          },
        }),
      })
      return
    }
    const response = await route.fetch()
    const data = await response.json()
    const scan = data?.evidence?.kinds?.find((item) => item.kind === 'scan')
    if (!scan) return route.fulfill({ response })
    scan.status = 'passed'
    scan.recordedStatus = 'passed'
    scan.fresh = true
    scan.runId = 9001
    scan.summary = '外部扫描通过 · 本次新增建议 1 项（存量强制 12 项不阻断）'
    scan.details = {
      scanScope: {
        scope: 'impacted-units',
        targets: 5,
        projectUnits: 244,
        dependencyGraph: 'ninja-deps',
        fallbackReason: '',
      },
      comparison: {
        baseline: { total: 40, blocking: 12, advisory: 28 },
        source: { total: 41, blocking: 12, advisory: 29 },
        introduced: { total: 1, blocking: 0, advisory: 1 },
        legacy: { total: 40, blocking: 12, advisory: 28 },
        resolved: { total: 0, blocking: 0, advisory: 0 },
      },
    }
    scan.findingsTotal = bulkFindings.length
    scan.findingCounts = { total: 45, blocking: 15, advisory: 30 }
    scan.findingsWindow = { offset: 0, limit: 20, hasMore: true }
    scan.findings = bulkFindings.slice(0, 20)
    scan.artifacts = scan.artifacts || []
    await route.fulfill({ response, body: JSON.stringify(data) })
  }
  await page.route('**/api/gitlab/mrs/**', interceptMrApi)
  await page.getByRole('button', { name: /确认 1 个项目映射/ }).click()
  await page.locator('.toast-item').filter({ hasText: '本地项目映射已确认' }).waitFor()
  await page.getByRole('button', { name: '分析当前提交' }).click()
  await page.getByRole('heading', { name: '当前提交的高风险变更' }).waitFor()
  await page.getByText('嵌入式五维检查').waitFor()
  assert.equal(await page.locator('.gitlab-risk-dimension').count(), 5)
  const dimensionText = (await page.locator('.gitlab-risk-dimension').allTextContents()).join(' ')
  for (const label of [
    '逻辑正确性',
    '中断与并发',
    '硬件契约',
    '时间与资源',
    '可靠性场景',
  ]) {
    assert.match(dimensionText, new RegExp(label))
  }
  await page.getByText('新增无边界字符串 API 调用').first().waitFor()
  assert.match(await page.locator('.gitlab-risk-finding').first().innerText(), /逻辑正确性/)
  await page.getByText(/本地仓库缺少 MR 当前提交/).first().waitFor()
  const refreshRiskButton = page.getByRole('button', { name: '拉取提交并重新分析' })
  await refreshRiskButton.waitFor()
  await refreshRiskButton.click()
  await page
    .locator('.toast-item')
    .filter({ hasText: '仍缺少 MR 提交' })
    .last()
    .waitFor()
  const riskFinding = page.locator('.gitlab-risk-finding').first()
  const riskLocation = await riskFinding.locator('.risk-finding-location').innerText()
  const riskLineMatch = /:\s*(\d+)\s*$/.exec(riskLocation)
  assert.ok(riskLineMatch, `无法从风险位置读取行号：${riskLocation}`)
  riskSourceFocusLine = Number(riskLineMatch[1])
  await riskFinding.getByRole('button', { name: '查看代码' }).click()
  await riskFinding.locator('.evidence-source-line.focus').waitFor()
  assert.match(
    await riskFinding.locator('.evidence-source-line.focus').innerText(),
    /sprintf\(adc_buffer/,
  )
  assert.match(
    await riskFinding.locator('.evidence-source-meta').innerText(),
    /提交\s+1234567890/,
  )
  assert.equal(riskSourceFingerprints.length, 1)
  await shot('real-gitlab-risk-source')
  await riskFinding.getByRole('button', { name: '收起代码' }).click()
  assert.equal(await riskFinding.locator('.evidence-source-line').count(), 0)
  await page.getByRole('button', { name: '确认需要关注' }).first().click()
  await page.getByText('已确认存在风险').first().waitFor()
  const evidenceText = await page.locator('.gitlab-risk-evidence').innerText()
  assert.match(evidenceText, /1\/5 当前有效/)
  assert.match(evidenceText, /本次新增\s+0\s+强制\s+\/\s+1\s+建议/)
  assert.match(evidenceText, /存量\s+12\s+强制\s+\/\s+28\s+建议（不阻断）/)
  assert.match(evidenceText, /范围\s+头文件影响范围\s+·\s+5\s+个翻译单元/)
  assert.match(evidenceText, /发现\s+45\s+项\s+·\s+强制\s+15\s+\/\s+建议\s+30/)
  assert.equal(await page.locator('.evidence-finding').count(), 0)
  await page.getByRole('button', { name: /查看发现（45）/ }).click()
  await page.locator('.evidence-finding').first().waitFor()
  assert.equal(await page.locator('.evidence-finding').count(), 20)
  const firstFinding = page.locator('.evidence-finding').nth(0)
  await firstFinding.getByRole('button', { name: '查看代码' }).click()
  await firstFinding.locator('.evidence-source-line.focus').waitFor()
  assert.match(
    await firstFinding.locator('.evidence-source-line.focus').innerText(),
    /shared-return-101/,
  )
  assert.match(await firstFinding.locator('.evidence-source-meta').innerText(), /提交\s+1234567890/)
  assert.equal(sourceFindingIds.length, 1)
  const secondFinding = page.locator('.evidence-finding').nth(1)
  await secondFinding.getByRole('button', { name: '查看代码' }).click()
  await secondFinding.locator('.evidence-source-line.focus').waitFor()
  assert.match(
    await secondFinding.locator('.evidence-source-line.focus').innerText(),
    /shared-return-102/,
  )
  assert.equal(sourceFindingIds.length, 1)
  await firstFinding.getByRole('button', { name: /展开本块其余/ }).click()
  assert.equal(await firstFinding.locator('.evidence-source-line').count(), 20)
  await shot('real-gitlab-evidence-source')
  await firstFinding.getByRole('button', { name: '收起到发现行上下文' }).click()
  assert.equal(await firstFinding.locator('.evidence-source-line').count(), 5)
  await page.getByText(/第 1 \/ 3 页/).waitFor()
  await page.getByRole('button', { name: /下一页/ }).click()
  await page.getByText(/第 2 \/ 3 页/).waitFor()
  assert.equal(await page.locator('.evidence-finding').count(), 20)
  await page.getByRole('button', { name: /收起发现/ }).click()
  assert.equal(await page.locator('.evidence-finding').count(), 0)
  await shot('real-gitlab-detail-risk')
  await page.unroute('**/api/gitlab/mrs/**', interceptMrApi)
  await page.getByRole('tab', { name: /代码变更/ }).click()
  await page.locator('.gitlab-thread').filter({ hasText: '已有讨论' }).waitFor()
  await page.getByRole('button', { name: '在 GitLab 批准' }).waitFor()
  assert.equal(await page.locator('.diff-file-item').count(), 2)
  await shot('real-gitlab-detail-diff')

  await page.locator('.line-add .line-comment-trigger').first().click({ force: true })
  const composer = page.locator('.gitlab-composer')
  await composer.getByLabel('评论标签').selectOption('功能安全')
  await composer.getByLabel('严重程度').selectOption('high')
  await composer
    .locator('textarea')
    .fill('请确认提前 return 时缓冲区状态是否恢复为 ADC_BUF_FREE。')
  await composer.getByRole('button', { name: '发布到 GitLab' }).click()
  const newThread = page
    .locator('.gitlab-thread')
    .filter({ hasText: '请确认提前 return 时缓冲区状态是否恢复为 ADC_BUF_FREE。' })
  await newThread.waitFor()
  const discussionMutation = mutations.find((item) => item.type === 'discussion')
  assert.equal(discussionMutation.body.position.position_type, 'text')
  assert.equal(discussionMutation.body.position.new_path, 'drivers/adc/adc_dma.c')
  assert.equal(discussionMutation.body.position.new_line, 2)
  assert.equal(discussionMutation.body.position.base_sha, baseSha)
  assert.match(discussionMutation.body.body, /\*\*功能安全 · 高风险\*\*/)

  await newThread.getByRole('button', { name: /回复/ }).click()
  await newThread.locator('.reply-form textarea').fill('作者回复：已调整为先校验再初始化，并补单测。')
  await newThread.getByRole('button', { name: '发送到 GitLab' }).click()
  await newThread
    .locator('.thread-reply')
    .filter({ hasText: '作者回复：已调整为先校验再初始化，并补单测。' })
    .waitFor()
  assert.ok(mutations.some((item) => item.type === 'reply'))

  await newThread.getByRole('button', { name: /解决 Discussion/ }).click()
  await newThread.getByText('已在 GitLab 解决').waitFor()
  assert.ok(mutations.some((item) => item.type === 'resolve' && item.body.resolved === true))
  await shot('real-gitlab-inline-resolved')

  await page.getByRole('tab', { name: /讨论/ }).click()
  await page.getByText('真实 Discussions').waitFor()
  const noteForm = page.locator('.gitlab-general-note')
  await noteForm.getByLabel('总评类型').selectOption('changes')
  await noteForm
    .locator('textarea')
    .fill('请修复异常返回时的缓冲区状态并补充回归测试后再批准。')
  await noteForm.getByRole('button', { name: '发表到 GitLab' }).click()
  await page
    .locator('.gitlab-discussion-entry .gitlab-thread')
    .filter({ hasText: '请修复异常返回时的缓冲区状态并补充回归测试后再批准。' })
    .waitFor()
  assert.ok(mutations.some((item) => item.type === 'note' && item.body.body.includes('变更请求')))
  await shot('real-gitlab-discussions')

  await page.getByRole('button', { name: '在 GitLab 批准' }).click()
  await page.getByRole('button', { name: '撤销 GitLab 批准' }).waitFor()
  const approveMutation = mutations.find((item) => item.type === 'approve')
  assert.equal(approveMutation.body.sha, headSha)
  await page.getByRole('tab', { name: '概览与批准' }).click()
  await page.getByText('你已批准').first().waitFor()
  await shot('real-gitlab-overview')

  await page.getByRole('button', { name: 'GitLab 评审' }).first().click()
  await page.getByRole('heading', { name: 'GitLab 评审' }).waitFor()
  await page.getByRole('tab', { name: /我已批准/ }).click()
  await page.locator('.gitlab-mr-table tbody tr').first().waitFor()
  assert.match(await page.locator('.gitlab-mr-table tbody tr').innerText(), /你已批准/)
  await shot('real-gitlab-queue-approved')

  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  })
  await mobileContext.addCookies(await context.cookies())
  const mobile = await mobileContext.newPage()
  const mobileErrors = []
  mobile.on('console', (message) => {
    if (message.type() === 'error') mobileErrors.push(message.text())
  })
  mobile.on('pageerror', (error) => mobileErrors.push(error.message))
  await mobile.goto(`${base}/#/gitlab`, { waitUntil: 'networkidle' })
  await mobile.getByRole('heading', { name: 'GitLab 评审' }).waitFor()
  let dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
  assert.ok(dims.scrollWidth <= dims.width + 1, JSON.stringify(dims))
  await mobile.getByRole('tab', { name: /我已批准/ }).click()
  await mobile.locator('.gitlab-mr-title button').first().click()
  await mobile.getByRole('heading', { name: 'fix(adc): 消除 DMA 半传输中断中的缓冲区竞态' }).waitFor()
  await mobile.getByRole('heading', { name: '当前提交的高风险变更' }).waitFor()
  await mobile.getByRole('heading', { name: '本地项目映射' }).waitFor()
  dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
  assert.ok(dims.scrollWidth <= dims.width + 1, JSON.stringify(dims))
  await mobile.screenshot({ path: path.join(artifacts, 'real-gitlab-mobile-detail.png'), fullPage: true })
  for (const tab of [/代码变更/, /讨论/, /概览与批准/]) {
    await mobile.getByRole('tab', { name: tab }).click()
    dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
    assert.ok(dims.scrollWidth <= dims.width + 1, `${tab}: ${JSON.stringify(dims)}`)
  }
  assert.deepEqual(mobileErrors, [])
  await mobileContext.close()

  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        ok: true,
        syncedMrs: 1,
        diffFiles: 2,
        inlineDiscussion: discussionMutation.body.position,
        mutations: mutations.map((item) => item.type),
        mobileOverflow: false,
        screenshots: 9,
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
  await new Promise((resolve) => app.server.close(resolve))
  app.close()
  await new Promise((resolve) => gitlab.close(resolve))
  rmSync(tempRoot, { recursive: true, force: true })
}
