import {
  audit,
  normalizeProjectSettings,
  nowIso,
  parseJson,
  transaction,
} from './db.mjs'
import {
  EVIDENCE_KINDS,
  EVIDENCE_LABELS,
  dispositionView,
  fingerprintFindings,
  hashStable,
  reviewTargetContext,
  stableJson,
} from './evidence.mjs'

function artifactDownloadUrl(subjectKind, subjectId, artifactId) {
  if (subjectKind === 'gitlab_mr') {
    return `/api/gitlab/mrs/${Number(subjectId)}/evidence/artifacts/${Number(artifactId)}/download`
  }
  return `/api/artifacts/${Number(artifactId)}/download`
}

function reviewSettings(project) {
  if (project?.settings && typeof project.settings === 'object') {
    return normalizeProjectSettings(project.settings)
  }
  return normalizeProjectSettings(
    parseJson(project?.settings_json ?? project?.project_settings_json, {}),
  )
}

export function buildReviewTargetContext({ review, project, policy }) {
  const settings = reviewSettings(project)
  const source = review || {}
  return reviewTargetContext({
    subjectId: Number(source.id),
    projectId: Number(source.project_id ?? source.projectId ?? project.id),
    sourceCommit: source.source_commit ?? source.sourceCommit,
    baseCommit: source.merge_base ?? source.mergeBase,
    targetCommit: source.target_commit ?? source.targetCommit,
    sourceRef: source.source_ref ?? source.sourceRef,
    targetRef: source.target_ref ?? source.targetRef,
    policyLevel: source.safety_level ?? source.safetyLevel,
    policy,
    settings,
  })
}

export function ensureGateTarget(db, context) {
  const timestamp = nowIso()
  db.prepare(
    `
    INSERT INTO gate_targets (
      subject_kind, subject_id, project_id, source_commit, base_commit, target_commit,
      source_ref, target_ref, policy_level, policy_version, context_hash, context_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject_kind, subject_id, context_hash) DO NOTHING
  `,
  ).run(
    context.subjectKind,
    context.subjectId,
    context.projectId,
    context.sourceCommit,
    context.baseCommit,
    context.targetCommit,
    context.sourceRef,
    context.targetRef,
    context.policyLevel,
    context.policyVersion,
    context.contextHash,
    stableJson(context),
    timestamp,
    timestamp,
  )
  return db
    .prepare(
      `
      SELECT * FROM gate_targets
      WHERE subject_kind = ? AND subject_id = ? AND context_hash = ?
    `,
    )
    .get(context.subjectKind, context.subjectId, context.contextHash)
}

export function createEvidenceRun(
  db,
  { target, gateKind, status = 'running', summary = '', invokedBy = null, startedAt = nowIso() },
) {
  const result = db
    .prepare(
      `
      INSERT INTO evidence_runs (
        target_id, subject_kind, subject_id, gate_kind, status, summary, output,
        details_json, producer, tool_version, command, environment_json,
        environment_digest, invoked_by, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', '{}', '', '', '', '{}', '', ?, ?)
    `,
    )
    .run(
      target.id,
      target.subject_kind,
      target.subject_id,
      gateKind,
      status,
      summary,
      invokedBy,
      startedAt,
    )
  return db.prepare('SELECT * FROM evidence_runs WHERE id = ?').get(Number(result.lastInsertRowid))
}

export function completeEvidenceRun(
  db,
  {
    run,
    result,
    producer,
    toolVersion,
    command,
    environment,
    rawReportPath = '',
    rawReportSha256 = '',
  },
) {
  const finishedAt = nowIso()
  const durationMs = Math.max(
    0,
    Number(result.durationMs) || Date.now() - new Date(run.started_at).getTime(),
  )
  const environmentJson = stableJson(environment ?? {})
  const environmentDigest = hashStable(environment ?? {})
  transaction(db, () => {
    db.prepare(
      `
      UPDATE evidence_runs
      SET status = ?, summary = ?, output = ?, details_json = ?,
          producer = ?, tool_version = ?, command = ?, environment_json = ?,
          environment_digest = ?, raw_report_path = ?, raw_report_sha256 = ?,
          finished_at = ?, duration_ms = ?
      WHERE id = ?
    `,
    ).run(
      result.status,
      result.summary || '',
      result.output || '',
      JSON.stringify(result.details ?? {}),
      producer || '',
      toolVersion || '',
      command || '',
      environmentJson,
      environmentDigest,
      rawReportPath || '',
      rawReportSha256 || '',
      finishedAt,
      durationMs,
      run.id,
    )
    audit(db, {
      actorId: run.invoked_by ?? null,
      action: `evidence.${run.gate_kind}.${result.status}`,
      entityType: run.subject_kind,
      entityId: run.subject_id,
      detail: {
        runId: run.id,
        targetId: run.target_id,
        kind: run.gate_kind,
        status: result.status,
        summary: result.summary || '',
        producer: producer || '',
        environmentDigest,
        rawReportPath: rawReportPath || '',
        rawReportSha256: rawReportSha256 || '',
      },
    })
  })
  return db.prepare('SELECT * FROM evidence_runs WHERE id = ?').get(run.id)
}

export function reopenFixedDispositions(
  db,
  { subjectKind, subjectId, fingerprints, timestamp = nowIso() },
) {
  const update = db.prepare(
    `
    UPDATE finding_dispositions
    SET status = 'reopened',
        evidence_run_id = NULL,
        evidence_context_hash = '',
        evidence_source_commit = '',
        evidence_snippet_sha256 = '',
        evidence_source_status = '',
        updated_at = ?
    WHERE subject_kind = ? AND subject_id = ? AND fingerprint = ? AND status = 'fixed'
  `,
  )
  let reopened = 0
  for (const fingerprint of fingerprints) {
    reopened += Number(update.run(timestamp, subjectKind, subjectId, fingerprint).changes || 0)
  }
  return reopened
}

export function addEvidenceFindings(db, run, findings) {
  db.prepare('DELETE FROM evidence_findings WHERE run_id = ?').run(run.id)
  const fingerprinted = fingerprintFindings(findings, {
    subjectKind: run.subject_kind,
    subjectId: run.subject_id,
  })
  const fingerprints = new Set(fingerprinted.map((finding) => finding.fingerprint))
  const insert = db.prepare(
    `
    INSERT INTO evidence_findings (
      run_id, target_id, subject_kind, subject_id, file_path, line, rule_id,
      category, severity, message, tool, fingerprint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  )
  const timestamp = nowIso()
  for (const finding of fingerprinted) {
    insert.run(
      run.id,
      run.target_id,
      run.subject_kind,
      run.subject_id,
      finding.filePath,
      Math.max(1, Number(finding.line) || 1),
      finding.ruleId,
      finding.category || '',
      finding.severity || 'advisory',
      finding.message || '',
      finding.tool || '',
      finding.fingerprint,
      timestamp,
    )
  }
  const reopened = reopenFixedDispositions(db, {
    subjectKind: run.subject_kind,
    subjectId: run.subject_id,
    fingerprints,
    timestamp,
  })
  return { count: fingerprinted.length, reopened }
}

export function countUnresolvedBlockingForRun(db, runId, timestamp = nowIso()) {
  return db
    .prepare(
      `
      SELECT COUNT(*) AS count
      FROM evidence_findings f
      WHERE f.run_id = ? AND f.severity = 'blocking'
        AND NOT EXISTS (
          SELECT 1 FROM finding_dispositions d
          WHERE d.subject_kind = f.subject_kind
            AND d.subject_id = f.subject_id
            AND d.fingerprint = f.fingerprint
            AND d.status = 'exempted'
            AND d.expires_at IS NOT NULL
            AND d.expires_at >= ?
        )
    `,
    )
    .get(runId, timestamp).count
}

export function addEvidenceArtifacts(db, run, artifacts) {
  const insert = db.prepare(
    `
    INSERT INTO evidence_artifacts (
      run_id, target_id, subject_kind, subject_id, file_name, original_path,
      stored_path, sha256, size, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  )
  const timestamp = nowIso()
  return (artifacts || []).map((artifact) => {
    const result = insert.run(
      run.id,
      run.target_id,
      run.subject_kind,
      run.subject_id,
      artifact.fileName,
      artifact.originalPath,
      artifact.storedPath,
      artifact.sha256,
      artifact.size,
      timestamp,
    )
    return {
      id: Number(result.lastInsertRowid),
      gateRunId: run.id,
      kind: run.gate_kind,
      fileName: artifact.fileName,
      originalPath: artifact.originalPath,
      sha256: artifact.sha256,
      size: artifact.size,
      createdAt: timestamp,
      downloadUrl: artifactDownloadUrl(
        run.subject_kind,
        run.subject_id,
        Number(result.lastInsertRowid),
      ),
    }
  })
}

export function hasRunningEvidence(db, { subjectKind, subjectId, gateKind }) {
  return Boolean(
    db
      .prepare(
        `
        SELECT id FROM evidence_runs
        WHERE subject_kind = ? AND subject_id = ? AND gate_kind = ? AND status = 'running'
        LIMIT 1
      `,
      )
      .get(subjectKind, subjectId, gateKind),
  )
}

export function latestEvidenceRuns(db, subjectKind, subjectId) {
  return db
    .prepare(
      `
      SELECT er.*, gt.context_hash AS target_context_hash,
             gt.source_commit AS target_source_commit,
             gt.base_commit AS target_base_commit,
             gt.policy_level AS target_policy_level,
             gt.policy_version AS target_policy_version,
             gt.context_json AS target_context_json
      FROM evidence_runs er
      JOIN gate_targets gt ON gt.id = er.target_id
      WHERE er.subject_kind = ? AND er.subject_id = ?
        AND er.id = (
          SELECT MAX(e2.id) FROM evidence_runs e2
          WHERE e2.subject_kind = er.subject_kind
            AND e2.subject_id = er.subject_id
            AND e2.gate_kind = er.gate_kind
        )
      ORDER BY er.gate_kind
    `,
    )
    .all(subjectKind, subjectId)
}

export function currentEvidenceRuns(
  db,
  { subjectKind, subjectId, currentContextHash },
) {
  return latestEvidenceRuns(db, subjectKind, subjectId).filter(
    (row) => row.target_context_hash === currentContextHash && row.status !== 'running',
  )
}

export function currentEvidenceFingerprints(
  db,
  { subjectKind, subjectId, currentContextHash },
) {
  const fingerprints = new Set()
  for (const run of currentEvidenceRuns(db, {
    subjectKind,
    subjectId,
    currentContextHash,
  })) {
    for (const finding of findingsForRun(db, run.id)) {
      fingerprints.add(finding.fingerprint)
    }
  }
  return fingerprints
}

export function subjectDispositionMap(db, subjectKind, subjectId, now = nowIso()) {
  const rows = db
    .prepare(
      `
      SELECT d.*, u.display_name AS decided_by_name
      FROM finding_dispositions d
      LEFT JOIN users u ON u.id = d.decided_by
      WHERE d.subject_kind = ? AND d.subject_id = ?
    `,
    )
    .all(subjectKind, subjectId)
  return new Map(
    rows.map((row) => [
      row.fingerprint,
      {
        ...dispositionView(row, now),
        fingerprint: row.fingerprint,
      },
    ]),
  )
}

export function upsertDisposition(
  db,
  {
    subjectKind,
    subjectId,
    fingerprint,
    status,
    note = '',
    actorId,
    expiresAt = null,
    evidence = null,
  },
) {
  const timestamp = nowIso()
  const requestedEvidenceRunId = Number(evidence?.runId)
  const evidenceRunId =
    Number.isInteger(requestedEvidenceRunId) && requestedEvidenceRunId > 0
      ? requestedEvidenceRunId
      : null
  db.prepare(
    `
    INSERT INTO finding_dispositions (
      subject_kind, subject_id, fingerprint, status, note, decided_by, decided_at,
      expires_at, created_at, updated_at, evidence_run_id, evidence_context_hash,
      evidence_source_commit, evidence_snippet_sha256, evidence_source_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(subject_kind, subject_id, fingerprint) DO UPDATE SET
      status = excluded.status,
      note = excluded.note,
      decided_by = excluded.decided_by,
      decided_at = excluded.decided_at,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at,
      evidence_run_id = COALESCE(
        excluded.evidence_run_id,
        finding_dispositions.evidence_run_id
      ),
      evidence_context_hash = CASE
        WHEN excluded.evidence_run_id IS NULL THEN finding_dispositions.evidence_context_hash
        ELSE excluded.evidence_context_hash
      END,
      evidence_source_commit = CASE
        WHEN excluded.evidence_run_id IS NULL THEN finding_dispositions.evidence_source_commit
        ELSE excluded.evidence_source_commit
      END,
      evidence_snippet_sha256 = CASE
        WHEN excluded.evidence_run_id IS NULL THEN finding_dispositions.evidence_snippet_sha256
        ELSE excluded.evidence_snippet_sha256
      END,
      evidence_source_status = CASE
        WHEN excluded.evidence_run_id IS NULL THEN finding_dispositions.evidence_source_status
        ELSE excluded.evidence_source_status
      END
  `,
  ).run(
    subjectKind,
    subjectId,
    fingerprint,
    status,
    note,
    actorId ?? null,
    timestamp,
    expiresAt,
    timestamp,
    timestamp,
    evidenceRunId,
    String(evidence?.contextHash || ''),
    String(evidence?.sourceCommit || ''),
    String(evidence?.snippetSha256 || ''),
    String(evidence?.sourceStatus || ''),
  )
  return subjectDispositionMap(db, subjectKind, subjectId).get(fingerprint) || null
}

export function findingsForRun(db, runId) {
  return db
    .prepare('SELECT * FROM evidence_findings WHERE run_id = ? ORDER BY file_path, line, id')
    .all(runId)
}

export const EVIDENCE_FINDINGS_EMBEDDED_LIMIT = 20
export const EVIDENCE_FINDINGS_MAX_PAGE_SIZE = 100

export function evidenceFindingCounts(db, runId) {
  return db
    .prepare(
      `
      SELECT COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN severity = 'blocking' THEN 1 ELSE 0 END), 0) AS blocking,
             COALESCE(SUM(CASE WHEN severity != 'blocking' THEN 1 ELSE 0 END), 0) AS advisory
      FROM evidence_findings
      WHERE run_id = ?
    `,
    )
    .get(runId)
}

export function findingsPageForRun(
  db,
  runId,
  { offset = 0, limit = EVIDENCE_FINDINGS_EMBEDDED_LIMIT } = {},
) {
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
  const safeLimit = Math.max(
    1,
    Math.min(
      EVIDENCE_FINDINGS_MAX_PAGE_SIZE,
      Math.trunc(Number(limit) || EVIDENCE_FINDINGS_EMBEDDED_LIMIT),
    ),
  )
  const counts = evidenceFindingCounts(db, runId)
  const rows = db
    .prepare(
      `
      SELECT * FROM evidence_findings
      WHERE run_id = ?
      ORDER BY file_path, line, id
      LIMIT ? OFFSET ?
    `,
    )
    .all(runId, safeLimit, safeOffset)
  return {
    rows,
    counts,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: safeOffset + rows.length < counts.total,
  }
}

export function serializeEvidenceFinding(row, disposition = null) {
  return {
    id: row.id,
    runId: row.run_id,
    targetId: row.target_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    filePath: row.file_path,
    line: row.line,
    ruleId: row.rule_id,
    category: row.category,
    severity: row.severity,
    message: row.message,
    tool: row.tool,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
    disposition: disposition || null,
  }
}

export function artifactsForRun(db, runId) {
  return db
    .prepare('SELECT * FROM evidence_artifacts WHERE run_id = ? ORDER BY id')
    .all(runId)
    .map((row) => ({
      id: row.id,
      gateRunId: row.run_id,
      kind: null,
      fileName: row.file_name,
      originalPath: row.original_path,
      sha256: row.sha256,
      size: row.size,
      createdAt: row.created_at,
      downloadUrl: artifactDownloadUrl(row.subject_kind, row.subject_id, row.id),
    }))
}

export function serializeEvidenceRun(
  db,
  row,
  {
    currentContextHash,
    dispositions,
    includeDetails = true,
    findingsLimit = EVIDENCE_FINDINGS_EMBEDDED_LIMIT,
  },
) {
  const fresh = Boolean(currentContextHash) && row.target_context_hash === currentContextHash
  const status =
    row.status === 'not_run'
      ? 'not_run'
      : fresh
        ? row.status
        : row.status === 'running'
          ? 'running'
          : 'stale'
  const details = parseJson(row.details_json, {})
  const targetContext = parseJson(row.target_context_json, {})
  const findingPage = findingsPageForRun(db, row.id, { limit: findingsLimit })
  return {
    id: row.id,
    runId: row.id,
    targetId: row.target_id,
    targetContextHash: row.target_context_hash || '',
    sourceCommit: row.target_source_commit || '',
    baseCommit: row.target_base_commit || '',
    policyLevel: row.target_policy_level || '',
    policyVersion: row.target_policy_version || '',
    engineVersion: targetContext.engineVersion || '',
    staticRulesVersion: targetContext.staticRulesVersion || '',
    kind: row.gate_kind,
    label: EVIDENCE_LABELS[row.gate_kind] || row.gate_kind,
    status,
    recordedStatus: row.status,
    fresh,
    summary: row.summary,
    output: row.output,
    details: includeDetails ? details : undefined,
    producer: row.producer || '',
    toolVersion: row.tool_version || '',
    command: row.command || '',
    environmentDigest: row.environment_digest || '',
    rawReportPath: row.raw_report_path || '',
    rawReportSha256: row.raw_report_sha256 || '',
    invokedBy: row.invoked_by,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    findingsTotal: findingPage.counts.total,
    findingCounts: findingPage.counts,
    findingsWindow: {
      offset: findingPage.offset,
      limit: findingPage.limit,
      hasMore: findingPage.hasMore,
    },
    findings: findingPage.rows.map((finding) =>
      serializeEvidenceFinding(finding, dispositions?.get(finding.fingerprint) || null),
    ),
    artifacts: artifactsForRun(db, row.id).map((artifact) => ({
      ...artifact,
      kind: row.gate_kind,
    })),
  }
}

export function getSubjectEvidence(db, { subjectKind, subjectId, currentContextHash }) {
  const rows = latestEvidenceRuns(db, subjectKind, subjectId)
  const byKind = new Map(rows.map((row) => [row.gate_kind, row]))
  const dispositions = subjectDispositionMap(db, subjectKind, subjectId)
  const kinds = EVIDENCE_KINDS.map((kind) => {
    const row = byKind.get(kind)
    if (!row) {
      return {
        kind,
        label: EVIDENCE_LABELS[kind],
        status: 'not_run',
        recordedStatus: 'not_run',
        fresh: false,
        summary: '尚未运行',
        runId: null,
        findingsTotal: 0,
        findingCounts: { total: 0, blocking: 0, advisory: 0 },
        findingsWindow: { offset: 0, limit: 0, hasMore: false },
        findings: [],
        artifacts: [],
      }
    }
    const serialized = serializeEvidenceRun(db, row, { currentContextHash, dispositions })
    return { ...serialized, required: undefined }
  })
  return {
    currentContextHash,
    latestTargetId: rows[0]?.target_id ?? null,
    kinds,
  }
}

export function deleteSubjectEvidence(db, { subjectKind, subjectId }) {
  db.prepare('DELETE FROM gate_targets WHERE subject_kind = ? AND subject_id = ?').run(
    subjectKind,
    subjectId,
  )
  db.prepare('DELETE FROM finding_dispositions WHERE subject_kind = ? AND subject_id = ?').run(
    subjectKind,
    subjectId,
  )
}
