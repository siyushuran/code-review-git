import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  analyzeGitlabRisk,
  effectiveRiskSettings,
  inspectRiskRepositories,
  mappingHash,
  riskDiffFingerprint,
  riskSubjectHash,
  riskSubjectInput,
  scoreProjectSuggestion,
} from '../gitlab-risk.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-risk-test-'))
const repoDir = path.join(tempRoot, 'firmware')

function git(args, cwd = repoDir) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}

try {
  mkdirSync(path.join(repoDir, 'src'), { recursive: true })
  mkdirSync(path.join(repoDir, 'tests'), { recursive: true })
  mkdirSync(path.join(repoDir, 'include'), { recursive: true })
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'risk@example.local'])
  git(['config', 'user.name', 'Risk Test'])
  writeFileSync(
    path.join(repoDir, 'src', 'dma.c'),
    `#include <stdint.h>
#include <string.h>

static uint32_t adc_buffer[16];

void adc_dma_half_irq(void)
{
    uint32_t state = 0;
    sprintf((char *)adc_buffer, "%u", state);
    memcpy(adc_buffer, adc_buffer, sizeof(adc_buffer));
}
`,
  )
  writeFileSync(
    path.join(repoDir, 'src', 'main.c'),
    `extern void adc_dma_half_irq(void);
int main(void) {
    adc_dma_half_irq();
    return 0;
}
`,
  )
  writeFileSync(
    path.join(repoDir, 'src', 'state_machine.c'),
    `static int state;
void update_state(int next) {
    if (next > 3) return;
    state = next;
}
`,
  )
  writeFileSync(
    path.join(repoDir, 'tests', 'test_dma.c'),
    `extern void adc_dma_half_irq(void);
int main(void) {
    adc_dma_half_irq();
    return 0;
}
`,
  )
  writeFileSync(
    path.join(repoDir, 'src', 'refs.c'),
    Array.from({ length: 30 }, () => 'void adc_dma_half_irq(void);').join('\n') + '\n',
  )
  writeFileSync(
    path.join(repoDir, 'include', 'dma.h'),
    'void adc_dma_half_irq(void);\n',
  )
  git(['add', '.'])
  git(['commit', '-m', 'fix: handle DMA half transfer callback'])
  const headSha = git(['rev-parse', 'HEAD'])
  const relatedDir = path.join(tempRoot, 'related')
  mkdirSync(path.join(relatedDir, 'src'), { recursive: true })
  git(['init', '-b', 'main'], relatedDir)
  git(['config', 'user.email', 'related@example.local'], relatedDir)
  git(['config', 'user.name', 'Related Test'], relatedDir)
  writeFileSync(
    path.join(relatedDir, 'src', 'consumer.c'),
    `void adc_dma_half_irq(void);
void consume_dma(void) {
    adc_dma_half_irq();
    adc_dma_half_irq();
}
`,
  )
  git(['add', '.'], relatedDir)
  git(['commit', '-m', 'feat: consume DMA callback'], relatedDir)
  const relatedRevision = git(['rev-parse', 'HEAD'], relatedDir)
  writeFileSync(path.join(repoDir, 'README.txt'), 'risk fixture\n')
  git(['add', 'README.txt'])
  git(['commit', '-m', 'docs: add fixture note'])
  const mr = {
    headSha,
    baseSha: headSha,
    startSha: headSha,
    diff: {
      files: [
        {
          path: 'src/dma.c',
          oldPath: 'src/dma.c',
          newPath: 'src/dma.c',
          status: 'modified',
          generatedFile: false,
          additions: 5,
          deletions: 1,
          hunks: [
            {
              lines: [
                { kind: 'context', old: 7, new: 7, code: '{' },
                { kind: 'add', old: null, new: 8, code: '    while (!dma_done) {' },
                { kind: 'add', old: null, new: 9, code: '        dma_wait_count++;' },
                { kind: 'context', old: 8, new: 10, code: '    }' },
                {
                  kind: 'add',
                  old: null,
                  new: 11,
                  code: '    sprintf((char *)adc_buffer, "%u", dma_wait_count);',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 12,
                  code: '    memcpy(adc_buffer, adc_buffer, sizeof(adc_buffer));',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 13,
                  code: '    __disable_irq();',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 14,
                  code: '    if (DMA1->ISR & 1U) { dma_state++; }',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 15,
                  code: '    feed_dog();',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 16,
                  code: '    HAL_Delay(1);',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 17,
                  code: '    SCB_CleanDCache();',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 18,
                  code: '    HAL_FLASH_Program(0, 0, 0);',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 19,
                  code: '    xSemaphoreTake(lock, portMAX_DELAY);',
                },
                {
                  kind: 'add',
                  old: null,
                  new: 20,
                  code: '    if (state == 0) return;',
                },
              ],
            },
          ],
        },
      ],
    },
  }
  const primaryProject = {
    id: 7,
    name: 'GC9005 Firmware',
    location: repoDir,
    is_primary: 1,
    sort_order: 0,
    revision: '',
    settings_json: '{"allowDynamicMemory":false}',
  }
  const relatedProject = {
    id: 8,
    name: 'GC9005 Related',
    location: relatedDir,
    is_primary: 0,
    sort_order: 1,
    revision: relatedRevision,
    settings_json: '{"allowDynamicMemory":true}',
  }
  const projects = [primaryProject, relatedProject]
  const repositories = await inspectRiskRepositories(mr, projects)
  const result = await analyzeGitlabRisk({ mr, projects, repositories })
  assert.equal(result.summary.contextFiles, 1)
  assert.equal(result.summary.contextAttempts, 1)
  assert.equal(result.summary.repositoryWarnings, 0)
  assert.equal(repositories.length, 2)
  assert.equal(repositories[0].commitPresent, true)
  assert.equal(repositories[1].commitPresent, true)
  assert.equal(repositories[1].headSha, relatedRevision)
  assert.ok(result.summary.highFindings >= 1)
  assert.equal(result.files[0].contextRepository.id, 7)
  assert.ok(
    result.files[0].changedFunctions.some(
      (item) => item.name === 'adc_dma_half_irq' && item.startLine === 6,
    ),
  )
  assert.ok(
    result.files[0].findings.some((finding) => finding.ruleId === 'SG-GL-UNSAFE-STRING'),
  )
  assert.ok(
    result.files[0].findings.some((finding) => finding.ruleId === 'SG-GL-BOUNDARY-COPY'),
  )
  assert.ok(
    result.files[0].findings.some((finding) => finding.ruleId === 'SG-GL-POLLING-LOOP'),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) =>
        finding.ruleId === 'SG-GL-INTERRUPT-CONTEXT' &&
        finding.dimension === 'concurrency' &&
        finding.dimensionLabel === '中断与并发',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) =>
        finding.ruleId === 'SG-GL-REGISTER-ACCESS' &&
        finding.dimension === 'hardware',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) =>
        finding.ruleId === 'SG-GL-RELIABILITY-PATH' &&
        finding.dimension === 'reliability',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-CONTROL-FLOW-EXIT',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-BLOCKING-WAIT',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-HARDWARE-CONTRACT',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-COMM-PERSISTENCE',
    ),
  )
  assert.ok(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-SYNCHRONIZATION',
    ),
  )
  assert.deepEqual(
    result.dimensions.map((dimension) => dimension.label),
    ['逻辑正确性', '中断与并发', '硬件契约', '时间与资源', '可靠性场景'],
  )
  assert.equal(
    result.dimensions.find((dimension) => dimension.id === 'logic').highFindings > 0,
    true,
  )
  assert.equal(
    result.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-NO-TEST-REFERENCE',
    ),
    false,
  )
  assert.equal(
    result.files[0].references.some(
      (reference) => /(^|\/)tests?\//i.test(reference.filePath) || reference.kind === 'test',
    ),
    false,
  )
  assert.ok(
    result.files[0].references.some(
      (reference) =>
        reference.filePath === 'src/consumer.c' &&
        reference.relation === 'cross-repository-name-match',
    ),
  )
  assert.ok(result.files[0].referenceSummary.candidates >= 1)
  assert.ok(result.files[0].churn.commits >= 1)
  assert.ok(result.files[0].churn.fixLikeCommits >= 1)

  const noReferenceResult = await analyzeGitlabRisk({
    mr: {
      ...mr,
      diff: {
        files: [
          {
            path: 'src/state_machine.c',
            oldPath: 'src/state_machine.c',
            newPath: 'src/state_machine.c',
            status: 'modified',
            generatedFile: false,
            additions: 1,
            deletions: 0,
            hunks: [
              {
                lines: [
                  {
                    kind: 'add',
                    old: null,
                    new: 3,
                    code: '    if (next > 3) return;',
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    projects,
    repositories,
  })
  assert.equal(
    noReferenceResult.files[0].findings.some(
      (finding) => finding.ruleId === 'SG-GL-NO-TEST-REFERENCE',
    ),
    false,
  )
  assert.ok(
    noReferenceResult.files[0].findings.some(
      (finding) =>
        finding.ruleId === 'SG-GL-CONTROL-FLOW-EXIT' &&
        finding.dimension === 'logic',
    ),
  )

  const subjectInput = riskSubjectInput({ mr, projects, repositories })
  const policyChangedInput = riskSubjectInput({
    mr,
    projects: [{ ...primaryProject, settings_json: '{"allowDynamicMemory":true}' }],
    repositories: repositories.slice(0, 1),
  })
  const baselineChangedInput = riskSubjectInput({
    mr: { ...mr, baseSha: 'f'.repeat(40), mergeBaseSha: 'f'.repeat(40) },
    projects,
    repositories,
  })
  assert.notEqual(riskSubjectHash(subjectInput), riskSubjectHash(policyChangedInput))
  assert.notEqual(riskSubjectHash(subjectInput), riskSubjectHash(baselineChangedInput))
  assert.notEqual(riskDiffFingerprint(mr), riskDiffFingerprint({ ...mr, baseSha: 'f'.repeat(40) }))
  assert.equal(effectiveRiskSettings(projects).allowDynamicMemory, false)
  assert.equal(effectiveRiskSettings([relatedProject]).allowDynamicMemory, true)
  assert.notEqual(
    mappingHash([primaryProject, relatedProject]),
    mappingHash([
      primaryProject,
      { ...relatedProject, revision: 'e'.repeat(40) },
    ]),
  )

  const emptyRepo = path.join(tempRoot, 'empty-project')
  mkdirSync(emptyRepo, { recursive: true })
  git(['init', '-b', 'main'], emptyRepo)
  const missingContext = await analyzeGitlabRisk({
    mr: { ...mr, headSha: '1'.repeat(40), baseSha: '1'.repeat(40) },
    projects: [
      {
        ...primaryProject,
        id: 9,
        location: emptyRepo,
      },
    ],
  })
  assert.equal(missingContext.summary.contextFiles, 0)
  assert.equal(missingContext.summary.contextAttempts, 1)
  assert.equal(missingContext.summary.repositoryWarnings, 1)
  assert.equal(missingContext.files[0].contextRepository, null)

  const exact = scoreProjectSuggestion({
    mrProjectPath: 'gc9005/firmware',
    mrText: 'fix DMA callback',
    project: { name: 'GC9005 Firmware' },
    remoteUrl: 'git@gitlab.example.local:gc9005/firmware.git',
  })
  assert.equal(exact.score, 100)
  assert.match(exact.reasons.join(' '), /origin/)

  console.log(
    JSON.stringify({
      ok: true,
      changedFunctions: result.files[0].changedFunctions.length,
      references: result.files[0].references.length,
      findings: result.files[0].findings.length,
    }),
  )
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
