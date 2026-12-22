import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createApplication } from '../server/app.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-real-ui-'))
const repoDir = path.join(tempRoot, 'firmware')
const dataDir = path.join(tempRoot, 'data')
mkdirSync(path.join(repoDir, 'src'), { recursive: true })
mkdirSync(path.join(repoDir, 'tests'), { recursive: true })
mkdirSync(path.join(root, 'artifacts'), { recursive: true })

function git(args) {
  const result = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout)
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

const app = createApplication({ dataRoot: dataDir, staticDir: path.join(root, 'dist') })
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${app.server.address().port}`

const browser = await chromium.launch({
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  headless: true,
})
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  acceptDownloads: true,
})
const page = await context.newPage()
const errors = []
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text()}`)
})
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))

const shot = async (name, targetPage = page) => {
  await targetPage.screenshot({ path: path.join(root, 'artifacts', `${name}.png`), fullPage: true })
}

async function waitFor(predicate, timeout = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = await predicate()
    if (value) return value
    await page.waitForTimeout(120)
  }
  throw new Error('waitFor timeout')
}

async function apiThroughPage(method, url, json) {
  return page.evaluate(
    async ({ method, url, json }) => {
      const response = await fetch(url, {
        method,
        headers: json ? { 'Content-Type': 'application/json' } : {},
        body: json ? JSON.stringify(json) : undefined,
      })
      const data = await response.json().catch(() => ({}))
      return { status: response.status, data }
    },
    { method, url, json },
  )
}

async function login(username, password) {
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('heading', { name: '评审工作台' }).waitFor()
}

async function logout() {
  await page.getByRole('button', { name: '退出登录' }).click()
  await page.getByRole('heading', { name: '登录 StackGate' }).waitFor()
}

async function openReview() {
  await page.goto(`${base}/#/reviews/1`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'fix(app): harden bounded add helper' }).waitFor()
}

async function getReview() {
  const result = await apiThroughPage('GET', '/api/reviews/1')
  assert.equal(result.status, 200)
  return result.data.review
}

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
  await shot('real-workbench-empty')

  await page.locator('.nav-item').filter({ hasText: '团队与资质' }).click()
  await page.getByRole('heading', { name: '团队与资质' }).waitFor()
  await page.getByRole('button', { name: '添加成员' }).click()
  const memberModal = page.locator('.modal').filter({ hasText: '添加团队成员' })
  await memberModal.getByLabel('用户名').fill('dev1')
  await memberModal.getByLabel('显示姓名').fill('开发一')
  await memberModal.getByLabel(/初始密码/).fill('ReviewPass123!')
  await memberModal
    .locator('.checkbox-chip-grid label')
    .filter({ hasText: 'ASIL-D' })
    .click()
  await memberModal
    .locator('.checkbox-chip-grid label')
    .filter({ hasText: 'ASIL-C' })
    .click()
  await memberModal.getByLabel('资质有效期').fill('2028-12-31')
  await memberModal.getByRole('button', { name: '创建成员' }).click()
  await page.locator('.team-table').getByText('开发一').waitFor()

  for (const [username, displayName, roles] of [
    ['owner1', '模块负责人', ['module_owner']],
    ['fse1', '安全评审员', ['fse']],
  ]) {
    const result = await apiThroughPage('POST', '/api/users', {
      username,
      displayName,
      password: 'ReviewPass123!',
      roles,
      levels: ['ASIL-D'],
      qualificationExpiry: '2028-12-31',
    })
    assert.equal(result.status, 201, JSON.stringify(result))
  }

  await page.locator('.nav-item').filter({ hasText: '项目与门禁' }).click()
  await page.getByRole('button', { name: '接入 Git 项目' }).click()
  await page.getByLabel('项目名称').fill('GC9005 实测固件')
  await page.getByLabel('代码域').fill('硬件驱动层')
  await page.getByLabel('本地仓库绝对路径').fill(repoDir)
  await page.getByRole('button', { name: '校验并接入' }).click()
  const settingsModal = page.locator('.modal').filter({ hasText: '项目与门禁 · GC9005 实测固件' })
  await settingsModal.waitFor()
  const buildSection = settingsModal.locator('.settings-section').filter({ hasText: '交叉编译 / 构建门禁' })
  await buildSection
    .getByLabel('执行命令')
    .fill('if not exist build mkdir build && gcc -std=c11 -Wall -Werror src/app.c tests/test_app.c -o build\\\\app.exe')
  await buildSection
    .getByLabel('产物路径 / glob（每行一个）')
    .fill('build/*.exe')
  const testSection = settingsModal.locator('.settings-section').filter({ hasText: '单元测试与覆盖率' })
  await testSection
    .getByLabel('执行命令')
    .fill('if not exist reports mkdir reports && gcc -std=c11 -Wall -Werror src/app.c tests/test_app.c -o reports\\\\app-test.exe && reports\\\\app-test.exe && echo {"line":96,"branch":96,"mcdc":96} > reports\\\\coverage.json')
  await testSection.getByLabel('覆盖率报告相对路径').fill('reports/coverage.json')
  await settingsModal.getByRole('button', { name: '保存项目与门禁设置' }).click()
  await page.locator('.toast-item').filter({ hasText: '项目命令与门禁配置已保存' }).waitFor()
  await settingsModal.getByRole('button', { name: '关闭', exact: true }).click()
  await page.locator('.project-card').filter({ hasText: 'GC9005 实测固件' }).waitFor()
  await shot('real-projects')

  await page.locator('.nav-item').filter({ hasText: '评审请求' }).click()
  await page.getByRole('button', { name: '新建评审' }).first().click()
  const createModal = page.locator('.modal').filter({ hasText: '从真实 Git 分支创建评审' })
  await createModal.getByLabel('评审标题').fill('fix(app): harden bounded add helper')
  await page.waitForFunction(() => {
    const selects = document.querySelectorAll('.modal select')
    return Array.from(selects).filter((select) => select.value.length > 0).length >= 4
  })
  assert.equal(await createModal.getByLabel('源分支（待合入）').inputValue(), 'feature/safety-fix')
  assert.equal(await createModal.getByLabel('目标分支（基线）').inputValue(), 'main')
  await createModal.getByLabel(/变更说明/).fill('真实分支：增加边界辅助函数与诊断标记。')
  await createModal.getByRole('button', { name: '解析提交并创建' }).click()
  await page.getByRole('heading', { name: 'fix(app): harden bounded add helper' }).waitFor()
  await page.getByText('代码变更').first().waitFor()
  let review = await getReview()
  assert.equal(review.reviewers.length, 3)
  assert.equal(review.sourceCommit.length, 40)
  await shot('real-detail-overview')

  await page.getByRole('tab', { name: /代码变更/ }).click()
  await page.locator('.diff-file-item').filter({ hasText: 'app.c' }).waitFor()
  await page.locator('.line-add .line-comment-trigger').first().click({ force: true })
  const composer = page.locator('.comment-composer')
  await composer.locator('textarea').fill('请核实动态分配失败路径，并说明后续静态化计划与补偿控制。')
  await composer.getByRole('button', { name: '添加评论' }).click()
  const thread = page.locator('.review-thread').first()
  await thread.waitFor()
  await thread.getByRole('button', { name: /回复/ }).click()
  await thread.locator('.reply-form textarea').fill('已记录，计划用静态缓冲池替换并补失败注入测试。')
  await thread.getByRole('button', { name: '发送回复' }).click()
  await thread.getByText('已记录，计划用静态缓冲池替换并补失败注入测试。').waitFor()
  await thread.getByRole('button', { name: /标记待验证/ }).click()
  await thread.getByText('待验证', { exact: true }).waitFor()
  await thread.getByRole('button', { name: /标记已解决/ }).click()
  await page.locator('.review-thread.resolved').waitFor()
  await page.getByRole('button', { name: '标记已审阅' }).click()
  await page.getByRole('button', { name: '已审阅' }).waitFor()
  await shot('real-detail-diff')

  await page.getByRole('tab', { name: /质量门禁/ }).click()
  const staticCard = page.locator('.gate-card').filter({ hasText: '内部静态规则' })
  await staticCard.getByRole('button', { name: '运行门禁' }).click()
  await waitFor(async () => (await getReview()).gates.find((gate) => gate.kind === 'static')?.status === 'failed')
  await page.getByText('作者需另一名 FSE 审批').waitFor()
  await logout()
  await login('fse1', 'ReviewPass123!')
  await openReview()
  await page.getByRole('tab', { name: /质量门禁/ }).click()
  await page.getByRole('button', { name: '批准豁免' }).click()
  await page.locator('#exemption-form textarea').fill('原型阶段固定大小分配，后续替换为静态缓冲池并保留失败状态测试')
  await page.getByRole('button', { name: '批准并留痕' }).click()
  await page.locator('.modal').filter({ hasText: '批准规则豁免' }).waitFor({ state: 'detached' })
  await logout()
  await login('admin', 'AdminPass123!')
  await openReview()
  await page.getByRole('tab', { name: /质量门禁/ }).click()
  await staticCard.getByRole('button', { name: '重新运行' }).click()
  await waitFor(async () => (await getReview()).gates.find((gate) => gate.kind === 'static')?.status === 'passed')
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('.gate-card')]
    return cards[0]?.textContent?.includes('通过 · 1 项强制发现已获有效豁免')
  })
  for (const [label, kind] of [
    ['交叉编译 / 构建', 'build'],
    ['单元测试与覆盖率', 'test'],
  ]) {
    const card = page.locator('.gate-card').filter({ hasText: label })
    await card.getByRole('button', { name: '运行门禁' }).click()
    await waitFor(async () => {
      const gate = (await getReview()).gates.find((item) => item.kind === kind)
      return gate && ['passed', 'failed'].includes(gate.status) ? gate : null
    })
    const gate = (await getReview()).gates.find((item) => item.kind === kind)
    assert.equal(gate.status, 'passed', JSON.stringify(gate))
  }
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.gate-card')].some(
      (card) => card.textContent?.includes('归档 1 个产物'),
    ),
  )
  await shot('real-detail-gates')

  await page.getByRole('tab', { name: /检查清单/ }).click()
  for (let index = 0; index < 15; index += 1) {
    const row = page.locator('.check-row').nth(index)
    await row.getByRole('button', { name: '通过', exact: true }).click()
    await page.waitForFunction(
      (position) =>
        document.querySelectorAll('.check-row')[position]?.classList.contains('check-pass'),
      index,
    )
  }
  await page.getByText('关键项通过').waitFor()
  await page.getByRole('tab', { name: /概览与结论/ }).click()

  for (const [username, displayName] of [
    ['dev1', '开发一'],
    ['owner1', '模块负责人'],
    ['fse1', '安全评审员'],
  ]) {
    await logout()
    await login(username, 'ReviewPass123!')
    await openReview()
    await page.locator('.decision-panel textarea').fill(`${displayName} 已核对真实代码、门禁与证据`)
    const [decisionResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/reviews/1/decision') &&
          response.request().method() === 'POST',
      ),
      page.getByRole('button', { name: '记录评审结论' }).click(),
    ])
    assert.equal(decisionResponse.status(), 200)
  }
  await page.getByText('可合并', { exact: true }).first().waitFor()
  review = await getReview()
  assert.equal(review.mergeable, true, JSON.stringify(review.blockers))
  assert.equal(review.status, '可合并')
  await shot('real-detail-mergeable')

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出报告' }).click(),
  ])
  assert.equal(download.suggestedFilename(), 'review-1-report.md')
  await download.cancel()

  await page.getByRole('tab', { name: /需求追溯/ }).click()
  await page.getByText('映射完整', { exact: true }).waitFor()
  const [traceDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出 CSV' }).click(),
  ])
  assert.equal(traceDownload.suggestedFilename(), 'review-1-trace.csv')
  await traceDownload.cancel()
  await page.getByRole('tab', { name: /审计记录/ }).click()
  await page.locator('.audit-table tbody tr').first().waitFor()
  await shot('real-detail-audit')

  await page.locator('.nav-item').filter({ hasText: '审计与豁免' }).click()
  await page.getByText('哈希链连续且完整').waitFor()
  await page.getByRole('button', { name: /偏差与豁免/ }).click()
  await page.getByText('原型阶段固定大小分配，后续替换为静态缓冲池并保留失败状态测试').waitFor()
  await shot('real-audit')

  await page.locator('.nav-item').filter({ hasText: '质量洞察' }).click()
  await page.getByRole('heading', { name: '质量洞察' }).waitFor()
  await page.getByText('可合并比例').waitFor()
  await shot('real-insights')

  await page.locator('.nav-item').filter({ hasText: '安全策略' }).click()
  await page.getByRole('heading', { name: '安全策略' }).waitFor()
  await page.locator('.policy-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.policy-table tbody tr').count(), 9)
  await shot('real-policies')

  await page.locator('.nav-item').filter({ hasText: '评审工作台' }).click()
  await page.getByRole('heading', { name: '评审工作台' }).waitFor()
  await page.getByText('fix(app): harden bounded add helper').waitFor()
  const desktopMetrics = await page.evaluate(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }))
  assert.ok(desktopMetrics.scrollWidth <= desktopMetrics.width + 1)
  await shot('real-workbench')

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
  await mobile.goto(base, { waitUntil: 'networkidle' })
  await mobile.getByRole('heading', { name: '评审工作台' }).waitFor()
  let dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
  assert.ok(dims.scrollWidth <= dims.width + 1, JSON.stringify(dims))
  await mobile.screenshot({ path: path.join(root, 'artifacts', 'real-mobile-workbench.png'), fullPage: true })
  await mobile.getByRole('button', { name: '打开主导航' }).click()
  await mobile.locator('.nav-item').filter({ hasText: '评审请求' }).click()
  await mobile.locator('.review-title-cell button').first().click()
  await mobile.getByRole('heading', { name: 'fix(app): harden bounded add helper' }).waitFor()
  dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
  assert.ok(dims.scrollWidth <= dims.width + 1, JSON.stringify(dims))
  for (const tab of [/概览与结论/, /代码变更/, /检查清单/, /质量门禁/, /需求追溯/, /审计记录/]) {
    await mobile.getByRole('tab', { name: tab }).click()
    await mobile.waitForTimeout(120)
    dims = await mobile.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
    assert.ok(dims.scrollWidth <= dims.width + 1, `${tab}: ${JSON.stringify(dims)}`)
  }
  await mobile.screenshot({ path: path.join(root, 'artifacts', 'real-mobile-audit.png'), fullPage: true })
  assert.deepEqual(mobileErrors, [])
  await mobileContext.close()

  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        ok: true,
        reviewId: 1,
        status: review.status,
        findings: review.findings.length,
        artifacts: review.artifacts.length,
        auditEvents: (await apiThroughPage('GET', '/api/reviews/1/audit')).data.events.length,
        screenshots: 10,
      },
      null,
      2,
    ),
  )
} finally {
  await browser.close()
  await new Promise((resolve) => app.server.close(resolve))
  app.close()
  rmSync(tempRoot, { recursive: true, force: true })
}
