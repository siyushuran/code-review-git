import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  initDatabase,
  normalizeProjectSettings,
  nowIso,
  parseJson,
  policyRowToJson,
  verifyAuditChain,
} from '../db.mjs'
import { reviewTargetContext } from '../evidence.mjs'
import {
  reopenFixedDispositions,
  serializeEvidenceRun,
  upsertDisposition,
} from '../evidence-store.mjs'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'stackgate-migration-test-'))
const dbPath = path.join(tempRoot, 'stackgate.db')

try {
  const legacyDispositionDb = new DatabaseSync(dbPath)
  try {
    legacyDispositionDb.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY);
      CREATE TABLE finding_dispositions (
        subject_kind TEXT NOT NULL,
        subject_id INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        decided_by INTEGER REFERENCES users(id),
        decided_at TEXT NOT NULL,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (subject_kind, subject_id, fingerprint)
      );
      INSERT INTO finding_dispositions (
        subject_kind, subject_id, fingerprint, status, note, decided_at,
        created_at, updated_at
      ) VALUES ('legacy-seed', 0, 'legacy-fingerprint', 'confirmed', '保留旧记录',
        '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z',
        '2026-12-20T00:00:00.000Z');
      DROP TABLE users;
    `)
  } finally {
    legacyDispositionDb.close()
  }
  let db = initDatabase(dbPath)
  const upgradedDispositionColumns = new Set(
    db
      .prepare('PRAGMA table_info(finding_dispositions)')
      .all()
      .map((column) => column.name),
  )
  for (const column of [
    'evidence_run_id',
    'evidence_context_hash',
    'evidence_source_commit',
    'evidence_snippet_sha256',
    'evidence_source_status',
  ]) {
    assert.ok(upgradedDispositionColumns.has(column), `缺少迁移列 ${column}`)
  }
  const preservedDisposition = db
    .prepare(
      `
      SELECT * FROM finding_dispositions
      WHERE subject_kind = 'legacy-seed' AND fingerprint = 'legacy-fingerprint'
    `,
    )
    .get()
  assert.equal(preservedDisposition.note, '保留旧记录')
  assert.equal(preservedDisposition.evidence_run_id, null)
  assert.equal(preservedDisposition.evidence_context_hash, '')
  upsertDisposition(db, {
    subjectKind: 'probe',
    subjectId: 1,
    fingerprint: 'provenance-probe',
    status: 'fixed',
    actorId: null,
    evidence: {
      runId: 77,
      contextHash: 'context-probe',
      sourceCommit: 'source-commit-probe',
      snippetSha256: 'snippet-probe',
      sourceStatus: 'available',
    },
  })
  upsertDisposition(db, {
    subjectKind: 'probe',
    subjectId: 1,
    fingerprint: 'provenance-probe',
    status: 'confirmed',
    actorId: null,
  })
  let provenance = db
    .prepare(
      `
      SELECT * FROM finding_dispositions
      WHERE subject_kind = 'probe' AND subject_id = 1 AND fingerprint = 'provenance-probe'
    `,
    )
    .get()
  assert.equal(provenance.evidence_run_id, 77)
  assert.equal(provenance.evidence_context_hash, 'context-probe')
  assert.equal(provenance.evidence_source_commit, 'source-commit-probe')
  assert.equal(provenance.evidence_snippet_sha256, 'snippet-probe')
  upsertDisposition(db, {
    subjectKind: 'probe',
    subjectId: 1,
    fingerprint: 'provenance-probe',
    status: 'fixed',
    actorId: null,
  })
  assert.equal(
    reopenFixedDispositions(db, {
      subjectKind: 'probe',
      subjectId: 1,
      fingerprints: ['provenance-probe'],
    }),
    1,
  )
  provenance = db
    .prepare(
      `
      SELECT * FROM finding_dispositions
      WHERE subject_kind = 'probe' AND subject_id = 1 AND fingerprint = 'provenance-probe'
    `,
    )
    .get()
  assert.equal(provenance.status, 'reopened')
  assert.equal(provenance.evidence_run_id, null)
  assert.equal(provenance.evidence_context_hash, '')
  const timestamp = nowIso()
  const user = db
    .prepare(
      `
      INSERT INTO users (
        username, display_name, password_salt, password_hash, is_admin,
        roles_json, levels_json, qualification_expiry, active, created_at
      ) VALUES ('legacy', 'Legacy User', 'salt', 'hash', 1, '["admin"]', '["ASIL-D"]', '2028-12-31', 1, ?)
    `,
    )
    .run(timestamp)
  const project = db
    .prepare(
      `
      INSERT INTO projects (
        name, location, is_remote_clone, default_branch, domain, settings_json,
        created_at, updated_at
      ) VALUES ('Legacy Project', ?, 0, 'main', '硬件驱动层', ?, ?, ?)
    `,
    )
    .run(
      tempRoot,
      JSON.stringify({
        requiredGates: ['static', 'build'],
        build: { command: 'legacy-build-command', timeoutSec: 60 },
      }),
      timestamp,
      timestamp,
    )
  const review = db
    .prepare(
      `
      INSERT INTO reviews (
        project_id, title, description, source_ref, target_ref, source_commit,
        target_commit, merge_base, safety_level, domain, author_id, created_at, updated_at
      ) VALUES (?, 'Legacy Review', '', 'feature', 'main', 'source-sha',
        'target-sha', 'base-sha', 'ASIL-D', '硬件驱动层', ?, ?, ?)
    `,
    )
    .run(Number(project.lastInsertRowid), Number(user.lastInsertRowid), timestamp, timestamp)
  const reviewId = Number(review.lastInsertRowid)
  db.prepare(
    `
    INSERT INTO gate_runs (
      review_id, kind, status, summary, output, details_json, started_at, finished_at, duration_ms
    ) VALUES (?, 'build', 'passed', 'legacy passed', '', '{}', ?, ?, 10)
  `,
  ).run(reviewId, timestamp, timestamp)
  db.close()

  db = initDatabase(dbPath)
  const migratedRun = db
    .prepare(
      `
      SELECT er.*, gt.context_hash AS target_context_hash, gt.context_json AS target_context_json
      FROM evidence_runs er JOIN gate_targets gt ON gt.id = er.target_id
      WHERE er.subject_kind = 'review' AND er.subject_id = ?
    `,
    )
    .get(reviewId)
  assert.ok(migratedRun, 'legacy gate run should be migrated')
  assert.match(migratedRun.target_context_hash, /^legacy:/)
  const legacyContext = JSON.parse(migratedRun.target_context_json)
  assert.equal(legacyContext.legacy, true)

  const reviewRow = db
    .prepare(
      `
      SELECT r.*, p.settings_json AS project_settings_json
      FROM reviews r JOIN projects p ON p.id = r.project_id
      WHERE r.id = ?
    `,
    )
    .get(reviewId)
  const policyRow = db
    .prepare('SELECT * FROM policies WHERE level = ?')
    .get(reviewRow.safety_level)
  const currentContext = reviewTargetContext({
    subjectId: reviewId,
    projectId: reviewRow.project_id,
    sourceCommit: reviewRow.source_commit,
    baseCommit: reviewRow.merge_base,
    targetCommit: reviewRow.target_commit,
    sourceRef: reviewRow.source_ref,
    targetRef: reviewRow.target_ref,
    policyLevel: reviewRow.safety_level,
    policy: policyRowToJson(policyRow),
    settings: normalizeProjectSettings(parseJson(reviewRow.project_settings_json, {})),
  })
  assert.notEqual(migratedRun.target_context_hash, currentContext.contextHash)
  const migratedView = serializeEvidenceRun(db, migratedRun, {
    currentContextHash: currentContext.contextHash,
    dispositions: new Map(),
  })
  assert.equal(migratedView.fresh, false)
  assert.equal(migratedView.status, 'stale')

  const running = db
    .prepare(
      `
      INSERT INTO evidence_runs (
        target_id, subject_kind, subject_id, gate_kind, status, summary, started_at
      ) VALUES (?, 'review', ?, 'static', 'running', '正在执行', ?)
    `,
    )
    .run(migratedRun.target_id, reviewId, timestamp)
  const runningId = Number(running.lastInsertRowid)
  const runningRow = db
    .prepare(
      `
      SELECT er.*, gt.context_hash AS target_context_hash, gt.context_json AS target_context_json
      FROM evidence_runs er JOIN gate_targets gt ON gt.id = er.target_id
      WHERE er.id = ?
    `,
    )
    .get(runningId)
  const runningView = serializeEvidenceRun(db, runningRow, {
    currentContextHash: currentContext.contextHash,
    dispositions: new Map(),
  })
  assert.equal(runningView.fresh, false)
  assert.equal(runningView.status, 'running')
  db.close()

  db = initDatabase(dbPath)
  const recovered = db
    .prepare('SELECT * FROM evidence_runs WHERE id = ?')
    .get(runningId)
  assert.equal(recovered.status, 'failed')
  assert.match(recovered.summary, /运行中断/)
  assert.ok(recovered.finished_at)
  const recoveryAudit = db
    .prepare("SELECT * FROM audit_log WHERE action = 'evidence.static.failed'")
    .all()
  assert.ok(
    recoveryAudit.some(
      (event) => JSON.parse(event.detail_json).recovered === true,
    ),
  )
  assert.equal(verifyAuditChain(db).valid, true)
  db.close()

  console.log(JSON.stringify({ ok: true, legacyRunId: migratedRun.id, recoveredRunId: runningId }))
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
