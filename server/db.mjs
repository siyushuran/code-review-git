import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { reviewTargetContext } from './evidence.mjs'

export const SAFETY_LEVELS = [
  'ASIL-D',
  'ASIL-C',
  'ASIL-B',
  'ASIL-A',
  'SIL-4',
  'SIL-3',
  'SIL-2',
  'SIL-1',
  'QA',
]

export const USER_ROLES = ['admin', 'developer', 'module_owner', 'fse', 'independent', 'hardware']

export const DEFAULT_POLICIES = [
  {
    level: 'ASIL-D',
    label: '最高安全完整度',
    min_approvers: 3,
    required_roles: ['developer', 'module_owner', 'fse'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 95,
    branch_coverage: 95,
    mcdc_coverage: 95,
    sla_response_hours: 2,
    sla_total_hours: 8,
    rule_profile: 'MISRA C:2012 + 内部嵌入式规则',
  },
  {
    level: 'ASIL-C',
    label: '高安全完整度',
    min_approvers: 2,
    required_roles: ['developer', 'module_owner'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 90,
    branch_coverage: 90,
    mcdc_coverage: 0,
    sla_response_hours: 4,
    sla_total_hours: 16,
    rule_profile: 'MISRA C:2012 + 内部嵌入式规则',
  },
  {
    level: 'ASIL-B',
    label: '中安全完整度',
    min_approvers: 2,
    required_roles: ['developer', 'module_owner'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 80,
    branch_coverage: 80,
    mcdc_coverage: 0,
    sla_response_hours: 8,
    sla_total_hours: 24,
    rule_profile: 'MISRA C:2012 + 内部嵌入式规则',
  },
  {
    level: 'ASIL-A',
    label: '基础安全完整度',
    min_approvers: 1,
    required_roles: ['developer'],
    require_qualification: 0,
    require_trace: 0,
    line_coverage: 80,
    branch_coverage: 0,
    mcdc_coverage: 0,
    sla_response_hours: 12,
    sla_total_hours: 36,
    rule_profile: '内部嵌入式规则',
  },
  {
    level: 'SIL-4',
    label: '最高工业安全完整度',
    min_approvers: 3,
    required_roles: ['module_owner', 'fse', 'independent'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 95,
    branch_coverage: 95,
    mcdc_coverage: 95,
    sla_response_hours: 2,
    sla_total_hours: 12,
    rule_profile: 'IEC 61508 SIL 4 + 内部嵌入式规则',
  },
  {
    level: 'SIL-3',
    label: '高工业安全完整度',
    min_approvers: 3,
    required_roles: ['module_owner', 'fse', 'independent'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 90,
    branch_coverage: 90,
    mcdc_coverage: 90,
    sla_response_hours: 2,
    sla_total_hours: 12,
    rule_profile: 'IEC 61508 SIL 3 + 内部嵌入式规则',
  },
  {
    level: 'SIL-2',
    label: '中工业安全完整度',
    min_approvers: 2,
    required_roles: ['module_owner', 'fse'],
    require_qualification: 1,
    require_trace: 1,
    line_coverage: 90,
    branch_coverage: 90,
    mcdc_coverage: 0,
    sla_response_hours: 4,
    sla_total_hours: 16,
    rule_profile: 'IEC 61508 SIL 2 + 内部嵌入式规则',
  },
  {
    level: 'SIL-1',
    label: '基础工业安全完整度',
    min_approvers: 1,
    required_roles: ['developer'],
    require_qualification: 0,
    require_trace: 0,
    line_coverage: 80,
    branch_coverage: 80,
    mcdc_coverage: 0,
    sla_response_hours: 8,
    sla_total_hours: 24,
    rule_profile: 'IEC 61508 SIL 1 + 内部嵌入式规则',
  },
  {
    level: 'QA',
    label: '非安全级',
    min_approvers: 0,
    required_roles: [],
    require_qualification: 0,
    require_trace: 0,
    line_coverage: 0,
    branch_coverage: 0,
    mcdc_coverage: 0,
    sla_response_hours: 24,
    sla_total_hours: 48,
    rule_profile: '内部嵌入式规则',
  },
]

export const DEFAULT_PROJECT_SETTINGS = {
  requiredGates: ['static', 'build', 'test'],
  allowDynamicMemory: false,
  disabledRules: [],
  build: { command: '', timeoutSec: 300, artifacts: [] },
  scan: { command: '', timeoutSec: 600, sarifPath: '' },
  test: { command: '', timeoutSec: 300, coveragePath: '' },
  resource: {
    command: '',
    timeoutSec: 300,
    metricsPath: '',
    flashBudgetBytes: null,
    ramBudgetBytes: null,
    stackBudgetBytes: null,
  },
}

export function nowIso() {
  return new Date().toISOString()
}

export function parseJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

export function normalizeProjectSettings(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const mergeCommand = (key, defaults, extraKeys) => {
    const item = source[key] && typeof source[key] === 'object' ? source[key] : {}
    const result = {
      ...defaults,
      command: typeof item.command === 'string' ? item.command.trim() : defaults.command,
      timeoutSec: Math.max(10, Math.min(3600, Number(item.timeoutSec) || defaults.timeoutSec)),
    }
    for (const extra of extraKeys) {
      result[extra] = item[extra] ?? defaults[extra]
    }
    return result
  }

  const allowedGateKinds = new Set(['static', 'scan', 'build', 'test', 'resource'])
  const requestedGates = Array.isArray(source.requiredGates)
    ? source.requiredGates.filter((kind) => allowedGateKinds.has(kind))
    : DEFAULT_PROJECT_SETTINGS.requiredGates
  const requiredGates = Array.from(new Set(['static', ...requestedGates]))
  const build = mergeCommand('build', DEFAULT_PROJECT_SETTINGS.build, ['artifacts'])
  build.artifacts = Array.isArray(build.artifacts)
    ? build.artifacts.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 30)
    : []
  const scan = mergeCommand('scan', DEFAULT_PROJECT_SETTINGS.scan, ['sarifPath'])
  const test = mergeCommand('test', DEFAULT_PROJECT_SETTINGS.test, ['coveragePath'])
  const resource = mergeCommand('resource', DEFAULT_PROJECT_SETTINGS.resource, [
    'metricsPath',
    'flashBudgetBytes',
    'ramBudgetBytes',
    'stackBudgetBytes',
  ])
  for (const key of ['flashBudgetBytes', 'ramBudgetBytes', 'stackBudgetBytes']) {
    const value = Number(resource[key])
    resource[key] = Number.isFinite(value) && value > 0 ? Math.round(value) : null
  }
  return {
    requiredGates,
    allowDynamicMemory: Boolean(source.allowDynamicMemory),
    disabledRules: Array.isArray(source.disabledRules)
      ? source.disabledRules.map(String).filter(Boolean).slice(0, 50)
      : [],
    build,
    scan,
    test,
    resource,
  }
}

export function initDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      roles_json TEXT NOT NULL DEFAULT '[]',
      levels_json TEXT NOT NULL DEFAULT '[]',
      qualification_expiry TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      location TEXT NOT NULL,
      is_remote_clone INTEGER NOT NULL DEFAULT 0,
      default_branch TEXT NOT NULL DEFAULT 'main',
      domain TEXT NOT NULL DEFAULT '硬件驱动层',
      settings_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS policies (
      level TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      min_approvers INTEGER NOT NULL,
      required_roles_json TEXT NOT NULL,
      require_qualification INTEGER NOT NULL,
      require_trace INTEGER NOT NULL,
      line_coverage REAL NOT NULL DEFAULT 0,
      branch_coverage REAL NOT NULL DEFAULT 0,
      mcdc_coverage REAL NOT NULL DEFAULT 0,
      sla_response_hours REAL NOT NULL,
      sla_total_hours REAL NOT NULL,
      rule_profile TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_ref TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      source_commit TEXT NOT NULL,
      target_commit TEXT NOT NULL,
      merge_base TEXT NOT NULL,
      safety_level TEXT NOT NULL REFERENCES policies(level),
      domain TEXT NOT NULL,
      author_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS review_reviewers (
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      review_role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT NOT NULL DEFAULT '',
      decided_at TEXT,
      assigned_at TEXT NOT NULL,
      PRIMARY KEY (review_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS review_checklists (
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      key_item INTEGER NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      updated_by INTEGER REFERENCES users(id),
      updated_at TEXT,
      PRIMARY KEY (review_id, item_id)
    );

    CREATE TABLE IF NOT EXISTS review_trace (
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      requirement_id TEXT NOT NULL,
      test_case_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (review_id, requirement_id, test_case_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      line_new INTEGER,
      line_old INTEGER,
      side TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      body TEXT NOT NULL,
      author_id INTEGER NOT NULL REFERENCES users(id),
      needs_verification INTEGER NOT NULL DEFAULT 0,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comment_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      author_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS viewed_files (
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      file_path TEXT NOT NULL,
      viewed_at TEXT NOT NULL,
      PRIMARY KEY (review_id, user_id, file_path)
    );

    CREATE TABLE IF NOT EXISTS findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      run_id INTEGER,
      file_path TEXT NOT NULL,
      line INTEGER NOT NULL,
      rule_id TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      tool TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS exemptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line INTEGER NOT NULL,
      reason TEXT NOT NULL,
      approver_id INTEGER NOT NULL REFERENCES users(id),
      approved_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      UNIQUE (review_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS gate_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      output TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      invoked_by INTEGER REFERENCES users(id),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      gate_run_id INTEGER NOT NULL REFERENCES gate_runs(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      original_path TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gate_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_kind TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_commit TEXT NOT NULL,
      base_commit TEXT NOT NULL DEFAULT '',
      target_commit TEXT NOT NULL DEFAULT '',
      source_ref TEXT NOT NULL DEFAULT '',
      target_ref TEXT NOT NULL DEFAULT '',
      policy_level TEXT NOT NULL DEFAULT '',
      policy_version TEXT NOT NULL DEFAULT '',
      context_hash TEXT NOT NULL,
      context_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (subject_kind, subject_id, context_hash)
    );

    CREATE TABLE IF NOT EXISTS evidence_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id INTEGER NOT NULL REFERENCES gate_targets(id) ON DELETE CASCADE,
      subject_kind TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      gate_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      output TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      producer TEXT NOT NULL DEFAULT '',
      tool_version TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL DEFAULT '',
      environment_json TEXT NOT NULL DEFAULT '{}',
      environment_digest TEXT NOT NULL DEFAULT '',
      raw_report_path TEXT NOT NULL DEFAULT '',
      raw_report_sha256 TEXT NOT NULL DEFAULT '',
      invoked_by INTEGER REFERENCES users(id),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER
    );

    CREATE TABLE IF NOT EXISTS evidence_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER REFERENCES evidence_runs(id) ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES gate_targets(id) ON DELETE CASCADE,
      subject_kind TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      line INTEGER NOT NULL,
      rule_id TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      tool TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS evidence_artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES evidence_runs(id) ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES gate_targets(id) ON DELETE CASCADE,
      subject_kind TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      original_path TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS finding_dispositions (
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
      evidence_run_id INTEGER,
      evidence_context_hash TEXT NOT NULL DEFAULT '',
      evidence_source_commit TEXT NOT NULL DEFAULT '',
      evidence_snippet_sha256 TEXT NOT NULL DEFAULT '',
      evidence_source_status TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (subject_kind, subject_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      actor_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gitlab_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      token_cipher TEXT NOT NULL,
      token_iv TEXT NOT NULL,
      token_tag TEXT NOT NULL,
      auth_scheme TEXT NOT NULL DEFAULT 'private-token',
      gitlab_user_id INTEGER,
      username TEXT,
      display_name TEXT,
      avatar_url TEXT,
      last_sync_at TEXT,
      last_sync_error TEXT,
      created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (base_url, gitlab_user_id)
    );

    CREATE TABLE IF NOT EXISTS gitlab_mrs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      connection_id INTEGER NOT NULL REFERENCES gitlab_connections(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL,
      project_path TEXT NOT NULL,
      iid INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      draft INTEGER NOT NULL DEFAULT 0,
      web_url TEXT NOT NULL,
      author_json TEXT NOT NULL DEFAULT '{}',
      source_branch TEXT NOT NULL,
      target_branch TEXT NOT NULL,
      sha TEXT NOT NULL,
      merge_base_sha TEXT,
      start_sha TEXT,
      merge_status TEXT,
      detailed_merge_status TEXT,
      has_conflicts INTEGER NOT NULL DEFAULT 0,
      blocking_discussions_resolved INTEGER,
      reviewers_json TEXT NOT NULL DEFAULT '[]',
      assignees_json TEXT NOT NULL DEFAULT '[]',
      labels_json TEXT NOT NULL DEFAULT '[]',
      pipeline_json TEXT,
      approvals_required INTEGER,
      approvals_left INTEGER,
      approved_by_json TEXT NOT NULL DEFAULT '[]',
      user_can_approve INTEGER NOT NULL DEFAULT 0,
      user_approved INTEGER NOT NULL DEFAULT 0,
      user_notes_count INTEGER NOT NULL DEFAULT 0,
      created_at_gitlab TEXT,
      updated_at_gitlab TEXT,
      synced_at TEXT NOT NULL,
      remote_missing INTEGER NOT NULL DEFAULT 0,
      raw_json TEXT NOT NULL DEFAULT '{}',
      UNIQUE (connection_id, project_id, iid)
    );

    CREATE TABLE IF NOT EXISTS gitlab_diffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mr_id INTEGER NOT NULL REFERENCES gitlab_mrs(id) ON DELETE CASCADE,
      old_path TEXT NOT NULL,
      new_path TEXT NOT NULL,
      new_file INTEGER NOT NULL DEFAULT 0,
      renamed_file INTEGER NOT NULL DEFAULT 0,
      deleted_file INTEGER NOT NULL DEFAULT 0,
      generated_file INTEGER NOT NULL DEFAULT 0,
      a_mode TEXT,
      b_mode TEXT,
      diff TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gitlab_discussions (
      mr_id INTEGER NOT NULL REFERENCES gitlab_mrs(id) ON DELETE CASCADE,
      discussion_id TEXT NOT NULL,
      individual_note INTEGER NOT NULL DEFAULT 0,
      resolved INTEGER NOT NULL DEFAULT 0,
      resolvable INTEGER NOT NULL DEFAULT 0,
      notes_json TEXT NOT NULL DEFAULT '[]',
      position_json TEXT,
      synced_at TEXT NOT NULL,
      PRIMARY KEY (mr_id, discussion_id)
    );

    CREATE TABLE IF NOT EXISTS gitlab_mr_projects (
      mr_id INTEGER NOT NULL REFERENCES gitlab_mrs(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      is_primary INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      revision TEXT NOT NULL DEFAULT '',
      confirmed_by INTEGER REFERENCES users(id),
      confirmed_at TEXT NOT NULL,
      PRIMARY KEY (mr_id, project_id)
    );

    CREATE TABLE IF NOT EXISTS gitlab_risk_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mr_id INTEGER NOT NULL REFERENCES gitlab_mrs(id) ON DELETE CASCADE,
      subject_hash TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      diff_hash TEXT NOT NULL DEFAULT '',
      mapping_hash TEXT NOT NULL,
      analyzer_version TEXT NOT NULL DEFAULT '',
      input_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (mr_id, subject_hash)
    );

    CREATE TABLE IF NOT EXISTS gitlab_risk_dispositions (
      analysis_id INTEGER NOT NULL REFERENCES gitlab_risk_analyses(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      decided_by INTEGER REFERENCES users(id),
      decided_at TEXT NOT NULL,
      PRIMARY KEY (analysis_id, fingerprint)
    );

    CREATE INDEX IF NOT EXISTS idx_reviews_project ON reviews(project_id);
    CREATE INDEX IF NOT EXISTS idx_comments_review ON comments(review_id);
    CREATE INDEX IF NOT EXISTS idx_findings_review ON findings(review_id);
    CREATE INDEX IF NOT EXISTS idx_gate_runs_review ON gate_runs(review_id, kind, id);
    CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_gitlab_mrs_connection ON gitlab_mrs(connection_id, state);
    CREATE INDEX IF NOT EXISTS idx_gitlab_diffs_mr ON gitlab_diffs(mr_id);
    CREATE INDEX IF NOT EXISTS idx_gitlab_discussions_mr ON gitlab_discussions(mr_id);
    CREATE INDEX IF NOT EXISTS idx_gitlab_mr_projects_mr ON gitlab_mr_projects(mr_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_gitlab_risk_analyses_mr ON gitlab_risk_analyses(mr_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_gitlab_risk_dispositions_analysis ON gitlab_risk_dispositions(analysis_id);
    CREATE INDEX IF NOT EXISTS idx_gate_targets_subject ON gate_targets(subject_kind, subject_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_evidence_runs_subject ON evidence_runs(subject_kind, subject_id, gate_kind, id);
    CREATE INDEX IF NOT EXISTS idx_evidence_runs_target ON evidence_runs(target_id, gate_kind, id);
    CREATE INDEX IF NOT EXISTS idx_evidence_findings_run ON evidence_findings(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_evidence_findings_run_path ON evidence_findings(run_id, file_path, line, id);
    CREATE INDEX IF NOT EXISTS idx_evidence_findings_subject ON evidence_findings(subject_kind, subject_id, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_evidence_artifacts_run ON evidence_artifacts(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_finding_dispositions_subject ON finding_dispositions(subject_kind, subject_id);
  `)
  const connectionColumns = db.prepare('PRAGMA table_info(gitlab_connections)').all()
  if (!connectionColumns.some((column) => column.name === 'auth_scheme')) {
    db.exec(
      "ALTER TABLE gitlab_connections ADD COLUMN auth_scheme TEXT NOT NULL DEFAULT 'private-token'",
    )
  }

  const mappingColumns = db.prepare('PRAGMA table_info(gitlab_mr_projects)').all()
  if (!mappingColumns.some((column) => column.name === 'revision')) {
    db.exec("ALTER TABLE gitlab_mr_projects ADD COLUMN revision TEXT NOT NULL DEFAULT ''")
  }

  const evidenceRunColumns = db.prepare('PRAGMA table_info(evidence_runs)').all()
  if (!evidenceRunColumns.some((column) => column.name === 'raw_report_path')) {
    db.exec("ALTER TABLE evidence_runs ADD COLUMN raw_report_path TEXT NOT NULL DEFAULT ''")
  }
  if (!evidenceRunColumns.some((column) => column.name === 'raw_report_sha256')) {
    db.exec("ALTER TABLE evidence_runs ADD COLUMN raw_report_sha256 TEXT NOT NULL DEFAULT ''")
  }
  const dispositionColumns = db.prepare('PRAGMA table_info(finding_dispositions)').all()
  const dispositionColumnNames = new Set(dispositionColumns.map((column) => column.name))
  if (!dispositionColumnNames.has('evidence_run_id')) {
    db.exec('ALTER TABLE finding_dispositions ADD COLUMN evidence_run_id INTEGER')
  }
  for (const [name, definition] of [
    ['evidence_context_hash', "TEXT NOT NULL DEFAULT ''"],
    ['evidence_source_commit', "TEXT NOT NULL DEFAULT ''"],
    ['evidence_snippet_sha256', "TEXT NOT NULL DEFAULT ''"],
    ['evidence_source_status', "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!dispositionColumnNames.has(name)) {
      db.exec(`ALTER TABLE finding_dispositions ADD COLUMN ${name} ${definition}`)
    }
  }

  const riskColumns = db.prepare('PRAGMA table_info(gitlab_risk_analyses)').all()
  if (!riskColumns.some((column) => column.name === 'subject_hash')) {
    db.exec('PRAGMA foreign_keys = OFF')
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(`
          DROP INDEX IF EXISTS idx_gitlab_risk_analyses_mr;
          DROP INDEX IF EXISTS idx_gitlab_risk_dispositions_analysis;
          ALTER TABLE gitlab_risk_dispositions RENAME TO gitlab_risk_dispositions_legacy;
          ALTER TABLE gitlab_risk_analyses RENAME TO gitlab_risk_analyses_legacy;

          CREATE TABLE gitlab_risk_analyses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mr_id INTEGER NOT NULL REFERENCES gitlab_mrs(id) ON DELETE CASCADE,
            subject_hash TEXT NOT NULL,
            head_sha TEXT NOT NULL,
            diff_hash TEXT NOT NULL DEFAULT '',
            mapping_hash TEXT NOT NULL,
            analyzer_version TEXT NOT NULL DEFAULT '',
            input_json TEXT NOT NULL DEFAULT '{}',
            result_json TEXT NOT NULL,
            created_by INTEGER REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (mr_id, subject_hash)
          );

          INSERT INTO gitlab_risk_analyses (
            id, mr_id, subject_hash, head_sha, diff_hash, mapping_hash,
            analyzer_version, input_json, result_json, created_by, created_at, updated_at
          )
          SELECT id, mr_id, 'legacy:' || id || ':' || mapping_hash, head_sha, '',
                 mapping_hash, 'legacy', '{}', result_json, created_by, created_at, updated_at
          FROM gitlab_risk_analyses_legacy;

          CREATE TABLE gitlab_risk_dispositions (
            analysis_id INTEGER NOT NULL REFERENCES gitlab_risk_analyses(id) ON DELETE CASCADE,
            fingerprint TEXT NOT NULL,
            status TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            decided_by INTEGER REFERENCES users(id),
            decided_at TEXT NOT NULL,
            PRIMARY KEY (analysis_id, fingerprint)
          );

          INSERT INTO gitlab_risk_dispositions (
            analysis_id, fingerprint, status, note, decided_by, decided_at
          )
          SELECT analysis_id, fingerprint, status, note, decided_by, decided_at
          FROM gitlab_risk_dispositions_legacy;

          DROP TABLE gitlab_risk_dispositions_legacy;
          DROP TABLE gitlab_risk_analyses_legacy;
          CREATE INDEX idx_gitlab_risk_analyses_mr
            ON gitlab_risk_analyses(mr_id, updated_at);
          CREATE INDEX idx_gitlab_risk_dispositions_analysis
            ON gitlab_risk_dispositions(analysis_id);
        `)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON')
    }
    const violations = db.prepare('PRAGMA foreign_key_check').all()
    if (violations.length > 0) {
      throw new Error(`风险分析表迁移后存在外键错误：${JSON.stringify(violations.slice(0, 3))}`)
    }
  }

  const policyCount = db.prepare('SELECT COUNT(*) AS count FROM policies').get().count
  if (policyCount === 0) {
    const insert = db.prepare(`
      INSERT INTO policies (
        level, label, min_approvers, required_roles_json, require_qualification,
        require_trace, line_coverage, branch_coverage, mcdc_coverage,
        sla_response_hours, sla_total_hours, rule_profile
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    transaction(db, () => {
      for (const policy of DEFAULT_POLICIES) {
        insert.run(
          policy.level,
          policy.label,
          policy.min_approvers,
          JSON.stringify(policy.required_roles),
          policy.require_qualification,
          policy.require_trace,
          policy.line_coverage,
          policy.branch_coverage,
          policy.mcdc_coverage,
          policy.sla_response_hours,
          policy.sla_total_hours,
          policy.rule_profile,
        )
      }
    })
  }
  migrateLegacyEvidence(db)
  recoverInterruptedEvidenceRuns(db)
  return db
}

function migrateLegacyEvidence(db) {
  const reviewIds = db
    .prepare(
      `
      SELECT DISTINCT id FROM (
        SELECT review_id AS id FROM gate_runs
        UNION SELECT review_id AS id FROM findings
        UNION SELECT review_id AS id FROM artifacts
        UNION SELECT review_id AS id FROM exemptions
      )
      ORDER BY id
    `,
    )
    .all()
  const legacyRiskCount = db
    .prepare('SELECT COUNT(*) AS count FROM gitlab_risk_dispositions')
    .get().count
  if (reviewIds.length === 0 && legacyRiskCount === 0) return

  transaction(db, () => {
    for (const { id: reviewId } of reviewIds) {
      const already = db
        .prepare(
          "SELECT 1 FROM evidence_runs WHERE subject_kind = 'review' AND subject_id = ? LIMIT 1",
        )
        .get(reviewId)
      if (already) continue
      const review = db
        .prepare(
          `
          SELECT r.*, p.settings_json AS project_settings_json
          FROM reviews r JOIN projects p ON p.id = r.project_id
          WHERE r.id = ?
        `,
        )
        .get(reviewId)
      if (!review) continue
      const policyRow = db
        .prepare('SELECT * FROM policies WHERE level = ?')
        .get(review.safety_level)
      const policy = policyRow
        ? policyRowToJson(policyRow)
        : {
            line_coverage: 0,
            branch_coverage: 0,
            mcdc_coverage: 0,
            rule_profile: '',
          }
      const settings = normalizeProjectSettings(
        parseJson(review.project_settings_json, {}),
      )
      const context = reviewTargetContext({
        subjectId: review.id,
        projectId: review.project_id,
        sourceCommit: review.source_commit,
        baseCommit: review.merge_base,
        targetCommit: review.target_commit,
        sourceRef: review.source_ref,
        targetRef: review.target_ref,
        policyLevel: review.safety_level,
        policy,
        settings,
      })
      const legacyContextHash = `legacy:${context.subjectKind}:${context.subjectId}:${context.contextHash}`
      const legacyContext = {
        ...context,
        contextHash: legacyContextHash,
        legacy: true,
        legacyCurrentContextHash: context.contextHash,
      }
      const timestamp = nowIso()
      db.prepare(
        `
        INSERT INTO gate_targets (
          subject_kind, subject_id, project_id, source_commit, base_commit,
          target_commit, source_ref, target_ref, policy_level, policy_version,
          context_hash, context_json, created_at, updated_at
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
        legacyContextHash,
        JSON.stringify(legacyContext),
        timestamp,
        timestamp,
      )
      const target = db
        .prepare(
          `
          SELECT * FROM gate_targets
          WHERE subject_kind = 'review' AND subject_id = ? AND context_hash = ?
        `,
        )
        .get(reviewId, legacyContextHash)
      const runMap = new Map()
      const legacyRuns = db
        .prepare('SELECT * FROM gate_runs WHERE review_id = ? ORDER BY id')
        .all(reviewId)
      for (const run of legacyRuns) {
        const details = parseJson(run.details_json, {})
        const producer =
          run.kind === 'static'
            ? 'StackGate 内置规则'
            : run.kind === 'scan'
              ? String(details.tool || '外部扫描工具')
              : ''
        const idFree = !db.prepare('SELECT 1 FROM evidence_runs WHERE id = ?').get(run.id)
        const insert = idFree
          ? db.prepare(
              `
              INSERT INTO evidence_runs (
                id, target_id, subject_kind, subject_id, gate_kind, status,
                summary, output, details_json, producer, tool_version, command,
                environment_json, environment_digest, invoked_by, started_at,
                finished_at, duration_ms
              ) VALUES (?, ?, 'review', ?, ?, ?, ?, ?, ?, ?, '', '', '{"legacy":true}', '', ?, ?, ?, ?)
            `,
            )
          : db.prepare(
              `
              INSERT INTO evidence_runs (
                target_id, subject_kind, subject_id, gate_kind, status,
                summary, output, details_json, producer, tool_version, command,
                environment_json, environment_digest, invoked_by, started_at,
                finished_at, duration_ms
              ) VALUES (?, 'review', ?, ?, ?, ?, ?, ?, ?, '', '', '{"legacy":true}', '', ?, ?, ?, ?)
            `,
            )
        const params = idFree
          ? [
              run.id,
              target.id,
              reviewId,
              run.kind,
              run.status,
              run.summary,
              run.output,
              run.details_json,
              producer,
              run.invoked_by,
              run.started_at,
              run.finished_at,
              run.duration_ms,
            ]
          : [
              target.id,
              reviewId,
              run.kind,
              run.status,
              run.summary,
              run.output,
              run.details_json,
              producer,
              run.invoked_by,
              run.started_at,
              run.finished_at,
              run.duration_ms,
            ]
        const inserted = insert.run(...params)
        runMap.set(run.id, Number(inserted.lastInsertRowid))
      }

      const legacyFindings = db
        .prepare('SELECT * FROM findings WHERE review_id = ? ORDER BY id')
        .all(reviewId)
      for (const finding of legacyFindings) {
        const runId = finding.run_id === null ? null : runMap.get(finding.run_id) ?? null
        const idFree = !db
          .prepare('SELECT 1 FROM evidence_findings WHERE id = ?')
          .get(finding.id)
        if (idFree) {
          db.prepare(
            `
            INSERT INTO evidence_findings (
              id, run_id, target_id, subject_kind, subject_id, file_path, line,
              rule_id, category, severity, message, tool, fingerprint, created_at
            ) VALUES (?, ?, ?, 'review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          ).run(
            finding.id,
            runId,
            target.id,
            reviewId,
            finding.file_path,
            finding.line,
            finding.rule_id,
            finding.category,
            finding.severity,
            finding.message,
            finding.tool,
            finding.fingerprint,
            finding.created_at,
          )
        } else {
          db.prepare(
            `
            INSERT INTO evidence_findings (
              run_id, target_id, subject_kind, subject_id, file_path, line,
              rule_id, category, severity, message, tool, fingerprint, created_at
            ) VALUES (?, ?, 'review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          ).run(
            runId,
            target.id,
            reviewId,
            finding.file_path,
            finding.line,
            finding.rule_id,
            finding.category,
            finding.severity,
            finding.message,
            finding.tool,
            finding.fingerprint,
            finding.created_at,
          )
        }
      }

      const legacyArtifacts = db
        .prepare('SELECT * FROM artifacts WHERE review_id = ? ORDER BY id')
        .all(reviewId)
      for (const artifact of legacyArtifacts) {
        const runId = runMap.get(artifact.gate_run_id)
        if (!runId) continue
        const idFree = !db
          .prepare('SELECT 1 FROM evidence_artifacts WHERE id = ?')
          .get(artifact.id)
        const insert = idFree
          ? db.prepare(
              `
              INSERT INTO evidence_artifacts (
                id, run_id, target_id, subject_kind, subject_id, file_name,
                original_path, stored_path, sha256, size, created_at
              ) VALUES (?, ?, ?, 'review', ?, ?, ?, ?, ?, ?, ?)
            `,
            )
          : db.prepare(
              `
              INSERT INTO evidence_artifacts (
                run_id, target_id, subject_kind, subject_id, file_name,
                original_path, stored_path, sha256, size, created_at
              ) VALUES (?, ?, 'review', ?, ?, ?, ?, ?, ?, ?)
            `,
            )
        const params = idFree
          ? [
              artifact.id,
              runId,
              target.id,
              reviewId,
              artifact.file_name,
              artifact.original_path,
              artifact.stored_path,
              artifact.sha256,
              artifact.size,
              artifact.created_at,
            ]
          : [
              runId,
              target.id,
              reviewId,
              artifact.file_name,
              artifact.original_path,
              artifact.stored_path,
              artifact.sha256,
              artifact.size,
              artifact.created_at,
            ]
        insert.run(...params)
      }

      const legacyExemptions = db
        .prepare('SELECT * FROM exemptions WHERE review_id = ?')
        .all(reviewId)
      for (const exemption of legacyExemptions) {
        db.prepare(
          `
          INSERT INTO finding_dispositions (
            subject_kind, subject_id, fingerprint, status, note, decided_by,
            decided_at, expires_at, created_at, updated_at
          ) VALUES ('review', ?, ?, 'exempted', ?, ?, ?, ?, ?, ?)
          ON CONFLICT(subject_kind, subject_id, fingerprint) DO NOTHING
        `,
        ).run(
          reviewId,
          exemption.fingerprint,
          exemption.reason,
          exemption.approver_id,
          exemption.approved_at,
          exemption.expires_at,
          exemption.approved_at,
          exemption.approved_at,
        )
      }
    }

    const riskRows = db
      .prepare(
        `
        SELECT d.fingerprint, d.status, d.note, d.decided_by, d.decided_at,
               a.mr_id
        FROM gitlab_risk_dispositions d
        JOIN gitlab_risk_analyses a ON a.id = d.analysis_id
        ORDER BY d.decided_at ASC, a.updated_at ASC
      `,
      )
      .all()
    for (const row of riskRows) {
      const existing = db
        .prepare(
          `
          SELECT updated_at FROM finding_dispositions
          WHERE subject_kind = 'gitlab_mr' AND subject_id = ? AND fingerprint = ?
        `,
        )
        .get(row.mr_id, row.fingerprint)
      if (existing && existing.updated_at >= row.decided_at) continue
      db.prepare(
        `
        INSERT INTO finding_dispositions (
          subject_kind, subject_id, fingerprint, status, note, decided_by,
          decided_at, expires_at, created_at, updated_at
        ) VALUES ('gitlab_mr', ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(subject_kind, subject_id, fingerprint) DO UPDATE SET
          status = excluded.status,
          note = excluded.note,
          decided_by = excluded.decided_by,
          decided_at = excluded.decided_at,
          updated_at = excluded.updated_at
      `,
      ).run(
        row.mr_id,
        row.fingerprint,
        row.status,
        row.note,
        row.decided_by,
        row.decided_at,
        row.decided_at,
        row.decided_at,
      )
    }
  })
}

function recoverInterruptedEvidenceRuns(db) {
  const rows = db
    .prepare(
      `
      SELECT id, target_id, subject_kind, subject_id, gate_kind, started_at
      FROM evidence_runs
      WHERE status = 'running'
    `,
    )
    .all()
  if (rows.length === 0) return
  const timestamp = nowIso()
  transaction(db, () => {
    const update = db.prepare(
      `
      UPDATE evidence_runs
      SET status = 'failed', summary = ?, output = ?, finished_at = ?, duration_ms = ?
      WHERE id = ? AND status = 'running'
    `,
    )
    for (const row of rows) {
      const startedAtMs = new Date(row.started_at).getTime()
      const durationMs = Number.isFinite(startedAtMs)
        ? Math.max(0, new Date(timestamp).getTime() - startedAtMs)
        : null
      update.run(
        '服务重启，运行中断，请重新运行',
        '服务重启导致门禁运行中断。',
        timestamp,
        durationMs,
        row.id,
      )
      audit(db, {
        actorId: null,
        action: `evidence.${row.gate_kind}.failed`,
        entityType: row.subject_kind,
        entityId: row.subject_id,
        detail: {
          runId: row.id,
          targetId: row.target_id,
          reason: 'process_restart',
          recovered: true,
        },
      })
    }
  })
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function audit(db, { actorId = null, action, entityType, entityId, detail = null }) {
  const previous = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get()
  const ts = nowIso()
  const prevHash = previous?.hash ?? '0'.repeat(64)
  const detailJson = JSON.stringify(detail ?? null)
  const hash = createHash('sha256')
    .update(JSON.stringify([ts, actorId, action, entityType, String(entityId), detailJson, prevHash]))
    .digest('hex')
  db.prepare(`
    INSERT INTO audit_log (ts, actor_id, action, entity_type, entity_id, detail_json, prev_hash, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ts, actorId, action, entityType, String(entityId), detailJson, prevHash, hash)
  return { ts, hash }
}

export function verifyAuditChain(db) {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all()
  let previous = '0'.repeat(64)
  for (const row of rows) {
    const expected = createHash('sha256')
      .update(
        JSON.stringify([
          row.ts,
          row.actor_id,
          row.action,
          row.entity_type,
          row.entity_id,
          row.detail_json,
          previous,
        ]),
      )
      .digest('hex')
    if (row.prev_hash !== previous || row.hash !== expected) {
      return { valid: false, count: rows.length, brokenAt: row.id }
    }
    previous = row.hash
  }
  return { valid: true, count: rows.length, brokenAt: null }
}

export function policyRowToJson(row) {
  return {
    level: row.level,
    label: row.label,
    minApprovers: row.min_approvers,
    requiredRoles: parseJson(row.required_roles_json, []),
    requireQualification: Boolean(row.require_qualification),
    requireTrace: Boolean(row.require_trace),
    lineCoverage: row.line_coverage,
    branchCoverage: row.branch_coverage,
    mcdcCoverage: row.mcdc_coverage,
    slaResponseHours: row.sla_response_hours,
    slaTotalHours: row.sla_total_hours,
    ruleProfile: row.rule_profile,
  }
}
