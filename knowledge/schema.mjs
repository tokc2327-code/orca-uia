import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 4;
export const LATEST_SCHEMA_VERSION = 4;
export const MIGRATION_001_NAME = '001_initial';
export const MIGRATION_002_NAME = '002_cross_session_history';
export const MIGRATION_003_NAME = '003_skill_registry';
export const MIGRATION_004_NAME = '004_refutation_audit';

export const EXPECTED_TABLES = [
  'action_step',
  'capture',
  'claim',
  'claim_evidence',
  'object_observation',
  'observation',
  'schema_migration',
  'ui_object',
];

export const STAGE1_V2_TABLES = [
  'object_identity_match',
  'persistent_entity',
  'persistent_object_link',
  'snapshot_diff_item',
  'snapshot_diff_run',
];

export const EXPECTED_TABLES_V2 = [...EXPECTED_TABLES, ...STAGE1_V2_TABLES].sort();

export const STAGE2_V3_TABLES = [
  'claim_refutation',
  'selector_drift_event',
  'skill_claim_ref',
  'skill_definition',
  'skill_run',
  'skill_state_audit',
];

export const EXPECTED_TABLES_V3 = [...EXPECTED_TABLES_V2, ...STAGE2_V3_TABLES].sort();

export const STAGE2_V4_TABLES = [
  'skill_rederivation_link',
  'skill_refutation_audit',
];

export const EXPECTED_TABLES_V4 = [...EXPECTED_TABLES_V3, ...STAGE2_V4_TABLES].sort();

export const MIGRATION_001_SQL = `
CREATE TABLE schema_migration (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE capture (
  capture_id TEXT PRIMARY KEY,
  captured_at TEXT,
  tool TEXT NOT NULL,
  purpose TEXT NOT NULL,
  baseline_capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  subscription_id TEXT,
  cursor_in TEXT,
  cursor_out TEXT,
  collector_name TEXT NOT NULL,
  collector_instance_id TEXT NOT NULL,
  collector_version TEXT NOT NULL,
  collector_build TEXT,
  build_fingerprint_json TEXT NOT NULL,
  source_sha256 TEXT,
  git_head TEXT,
  git_dirty INTEGER CHECK (git_dirty IS NULL OR git_dirty IN (0, 1)),
  protocol_version TEXT NOT NULL,
  window_hwnd_hex TEXT,
  window_hwnd_dec INTEGER,
  window_pid INTEGER,
  window_title TEXT,
  application_key TEXT,
  window_context_key TEXT,
  generation INTEGER,
  snapshot_token TEXT,
  effective_params_json TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  elapsed_ms INTEGER,
  raw_response_json TEXT,
  raw_response_sha256 TEXT NOT NULL,
  raw_pruned_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  ingested_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_capture_captured_at ON capture(captured_at);
CREATE INDEX idx_capture_baseline ON capture(baseline_capture_id);
CREATE INDEX idx_capture_context_gen ON capture(collector_instance_id, window_pid, window_hwnd_dec, generation);

CREATE TABLE observation (
  capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ordinal INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  json_pointer TEXT NOT NULL,
  ephemeral_id TEXT,
  qualified_id TEXT,
  generation INTEGER,
  capture_generation INTEGER,
  generation_conflict INTEGER NOT NULL DEFAULT 0 CHECK (generation_conflict IN (0, 1)),
  generation_conflict_reason TEXT,
  runtime_id TEXT,
  runtime_id_status TEXT,
  automation_id TEXT,
  name TEXT,
  control_type TEXT,
  depth INTEGER,
  enabled INTEGER CHECK (enabled IS NULL OR enabled IN (0, 1)),
  unreadable INTEGER NOT NULL DEFAULT 0 CHECK (unreadable IN (0, 1)),
  rect_json TEXT,
  state_json TEXT,
  ancestor_path_json TEXT,
  ancestor_path_completeness TEXT NOT NULL CHECK (ancestor_path_completeness IN ('complete', 'partial', 'unknown')),
  match_status TEXT NOT NULL,
  unmatched INTEGER NOT NULL DEFAULT 0 CHECK (unmatched IN (0, 1)),
  unmatched_reason TEXT,
  alignment_basis TEXT,
  candidate_match_basis TEXT NOT NULL,
  raw_item_sha256 TEXT NOT NULL,
  PRIMARY KEY (capture_id, ordinal)
) STRICT;

CREATE INDEX idx_observation_runtime ON observation(runtime_id);
CREATE INDEX idx_observation_aid_type ON observation(automation_id, control_type);

CREATE TABLE ui_object (
  object_id TEXT PRIMARY KEY,
  key_version TEXT NOT NULL DEFAULT 'uia-object-v1',
  application_key TEXT NOT NULL,
  window_context_key TEXT NOT NULL,
  collector_instance_id TEXT NOT NULL,
  window_pid INTEGER NOT NULL,
  window_hwnd_dec INTEGER NOT NULL,
  match_basis TEXT NOT NULL CHECK (match_basis IN ('runtime_id', 'automation_id_type', 'name_ancestor_path')),
  level_keys_json TEXT NOT NULL,
  canonical_input_json TEXT NOT NULL,
  control_type TEXT,
  automation_id TEXT,
  name TEXT,
  runtime_id TEXT,
  generation INTEGER,
  first_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_ui_object_ctx ON ui_object(application_key, window_context_key, match_basis);

CREATE TABLE object_observation (
  capture_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  object_id TEXT NOT NULL REFERENCES ui_object(object_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  candidate_count INTEGER NOT NULL CHECK (candidate_count >= 1),
  match_basis TEXT NOT NULL CHECK (match_basis IN ('runtime_id', 'automation_id_type', 'name_ancestor_path')),
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (capture_id, ordinal),
  FOREIGN KEY (capture_id, ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_object_observation_obj ON object_observation(object_id);

CREATE TABLE action_step (
  request_key TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  tool TEXT NOT NULL DEFAULT 'app_act',
  action TEXT NOT NULL,
  input_mode TEXT,
  used TEXT,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  is_error INTEGER NOT NULL DEFAULT 0 CHECK (is_error IN (0, 1)),
  error_code TEXT,
  error_message TEXT,
  error_hint TEXT,
  resolved_json TEXT,
  resolve_failure_json TEXT,
  action_match_basis TEXT,
  candidate_count INTEGER,
  field_status_json TEXT,
  outcomes_json TEXT,
  readback_json TEXT,
  state_json TEXT,
  changed_json TEXT,
  warning TEXT,
  elapsed_ms INTEGER,
  raw_step_json TEXT NOT NULL,
  raw_response_json TEXT NOT NULL,
  raw_response_sha256 TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  PRIMARY KEY (request_key, step_index)
) STRICT;

CREATE INDEX idx_action_step_capture ON action_step(capture_id);

CREATE TABLE claim (
  claim_id TEXT PRIMARY KEY,
  claim_type TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  statement TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'verified', 'rejected', 'inconclusive')),
  confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)),
  verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
  judged_by TEXT NOT NULL,
  judged_at TEXT NOT NULL,
  verification_notes TEXT
) STRICT;

CREATE TABLE claim_evidence (
  claim_id TEXT NOT NULL REFERENCES claim(claim_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  evidence_index INTEGER NOT NULL,
  target_table TEXT NOT NULL CHECK (target_table IN ('capture', 'observation', 'action_step', 'object_observation')),
  capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  observation_ordinal INTEGER,
  action_request_key TEXT,
  action_step_index INTEGER,
  source_row_key TEXT NOT NULL,
  json_pointer TEXT NOT NULL,
  value_excerpt TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL,
  PRIMARY KEY (claim_id, evidence_index),
  FOREIGN KEY (capture_id, observation_ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (action_request_key, action_step_index) REFERENCES action_step(request_key, step_index) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CHECK (
    (target_table = 'capture' AND capture_id IS NOT NULL AND observation_ordinal IS NULL AND action_request_key IS NULL AND action_step_index IS NULL) OR
    (target_table IN ('observation', 'object_observation') AND capture_id IS NOT NULL AND observation_ordinal IS NOT NULL AND action_request_key IS NULL AND action_step_index IS NULL) OR
    (target_table = 'action_step' AND action_request_key IS NOT NULL AND action_step_index IS NOT NULL AND capture_id IS NULL AND observation_ordinal IS NULL)
  )
) STRICT;

CREATE INDEX idx_claim_evidence_capture ON claim_evidence(capture_id);
CREATE INDEX idx_claim_evidence_action ON claim_evidence(action_request_key, action_step_index);
`.trim();

export const MIGRATION_001_CHECKSUM = crypto
  .createHash('sha256')
  .update(MIGRATION_001_SQL, 'utf8')
  .digest('hex');

export const MIGRATION_002_SQL = `
CREATE TABLE persistent_entity (
  entity_id TEXT PRIMARY KEY,
  key_version TEXT NOT NULL DEFAULT 'uia-persistent-v1',
  application_key TEXT NOT NULL,
  context_scope_key TEXT NOT NULL,
  match_basis TEXT NOT NULL CHECK (match_basis IN ('automation_id_type', 'name_ancestor_path')),
  level_keys_json TEXT NOT NULL,
  canonical_input_json TEXT NOT NULL,
  control_type TEXT NOT NULL,
  automation_id TEXT,
  name TEXT,
  ancestor_path_json TEXT,
  first_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_persistent_entity_ctx ON persistent_entity(application_key, context_scope_key, match_basis);
CREATE INDEX idx_persistent_entity_aid ON persistent_entity(application_key, automation_id, control_type);

CREATE TABLE persistent_object_link (
  capture_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  entity_id TEXT NOT NULL REFERENCES persistent_entity(entity_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ui_object_id TEXT REFERENCES ui_object(object_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  match_basis TEXT NOT NULL CHECK (match_basis IN ('automation_id_type', 'name_ancestor_path')),
  candidate_count INTEGER NOT NULL CHECK (candidate_count >= 1),
  evidence_json TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (capture_id, ordinal),
  FOREIGN KEY (capture_id, ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_persistent_object_link_entity ON persistent_object_link(entity_id);
CREATE INDEX idx_persistent_object_link_ui_obj ON persistent_object_link(ui_object_id);

CREATE TABLE object_identity_match (
  capture_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  ui_object_id TEXT REFERENCES ui_object(object_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  entity_id TEXT REFERENCES persistent_entity(entity_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  match_status TEXT NOT NULL CHECK (match_status IN ('linked', 'ambiguous', 'conflict', 'insufficient_evidence', 'rejected', 'not_applicable')),
  match_basis TEXT NOT NULL CHECK (match_basis IN ('automation_id_type', 'name_ancestor_path', 'runtime_id_only_rejected', 'name_only_rejected', 'type_depth', 'none')),
  unlinked_reason TEXT,
  candidate_count INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
  candidates_json TEXT NOT NULL,
  source_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  PRIMARY KEY (capture_id, ordinal),
  FOREIGN KEY (capture_id, ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_object_identity_match_status ON object_identity_match(match_status, unlinked_reason);
CREATE INDEX idx_object_identity_match_entity ON object_identity_match(entity_id);

CREATE TABLE snapshot_diff_run (
  diff_id TEXT PRIMARY KEY,
  before_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  after_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  before_captured_at TEXT NOT NULL,
  after_captured_at TEXT NOT NULL,
  application_key TEXT,
  context_scope_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('computed', 'rejected_scope', 'rejected_context', 'rejected_order', 'rejected_identity_uncertain')),
  can_emit_removed INTEGER NOT NULL CHECK (can_emit_removed IN (0, 1)),
  rejection_reason TEXT,
  scope_comparison_json TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (before_capture_id, after_capture_id)
) STRICT;

CREATE INDEX idx_snapshot_diff_run_caps ON snapshot_diff_run(before_capture_id, after_capture_id);
CREATE INDEX idx_snapshot_diff_run_app ON snapshot_diff_run(application_key, status);

CREATE TABLE snapshot_diff_item (
  diff_id TEXT NOT NULL REFERENCES snapshot_diff_run(diff_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  item_index INTEGER NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('added', 'removed', 'changed', 'uncertain')),
  entity_id TEXT REFERENCES persistent_entity(entity_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  before_capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  before_ordinal INTEGER,
  after_capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  after_ordinal INTEGER,
  identity_basis TEXT,
  field_diffs_json TEXT NOT NULL,
  before_summary_json TEXT,
  after_summary_json TEXT,
  notes TEXT,
  PRIMARY KEY (diff_id, item_index),
  FOREIGN KEY (before_capture_id, before_ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (after_capture_id, after_ordinal) REFERENCES observation(capture_id, ordinal) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_snapshot_diff_item_entity ON snapshot_diff_item(entity_id);
CREATE INDEX idx_snapshot_diff_item_type ON snapshot_diff_item(change_type);
`.trim();

export const MIGRATION_002_CHECKSUM = crypto
  .createHash('sha256')
  .update(MIGRATION_002_SQL, 'utf8')
  .digest('hex');

export const MIGRATION_003_SQL = `
CREATE TABLE claim_refutation (
  claim_id TEXT PRIMARY KEY REFERENCES claim(claim_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  reason TEXT NOT NULL,
  refuted_by TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  refuted_at TEXT NOT NULL
) STRICT;

CREATE TABLE skill_definition (
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  rule_summary TEXT NOT NULL,
  rule_digest TEXT NOT NULL,
  rule_spec_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate', 'verified', 'needs_revision', 'deprecated')),
  env_fingerprint TEXT NOT NULL,
  env_spec_json TEXT NOT NULL,
  derived_from_version TEXT,
  supersedes_version TEXT,
  deprecation_policy_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (skill_id, version)
) STRICT;

CREATE INDEX idx_skill_def_status ON skill_definition(skill_id, status);

CREATE TABLE skill_claim_ref (
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  claim_id TEXT NOT NULL REFERENCES claim(claim_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ref_role TEXT NOT NULL DEFAULT 'supporting',
  added_at TEXT NOT NULL,
  PRIMARY KEY (skill_id, version, claim_id),
  FOREIGN KEY (skill_id, version) REFERENCES skill_definition(skill_id, version) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_skill_claim_ref_claim ON skill_claim_ref(claim_id);

CREATE TABLE skill_run (
  run_id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  run_at TEXT NOT NULL,
  db_path TEXT NOT NULL,
  capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  post_capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  env_fingerprint TEXT NOT NULL,
  window_pid INTEGER NOT NULL,
  window_hwnd_dec INTEGER NOT NULL,
  collector_instance_id TEXT NOT NULL,
  action_request_key TEXT,
  action_step_index INTEGER,
  is_dry_run INTEGER NOT NULL DEFAULT 0 CHECK (is_dry_run IN (0, 1)),
  is_replay INTEGER NOT NULL DEFAULT 0 CHECK (is_replay IN (0, 1)),
  readback_ok INTEGER NOT NULL CHECK (readback_ok IN (0, 1)),
  readback_evidence_json TEXT NOT NULL,
  run_succeeded INTEGER NOT NULL CHECK (run_succeeded IN (0, 1)),
  receipt_sha256 TEXT NOT NULL,
  counts_for_promotion INTEGER NOT NULL CHECK (counts_for_promotion IN (0, 1)),
  disqualification_reason TEXT,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY (skill_id, version) REFERENCES skill_definition(skill_id, version) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_skill_run_skill ON skill_run(skill_id, version, counts_for_promotion);
CREATE INDEX idx_skill_run_cap ON skill_run(capture_id);

CREATE TABLE skill_state_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL CHECK (to_status IN ('candidate', 'verified', 'needs_revision', 'deprecated')),
  trigger_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  transitioned_at TEXT NOT NULL,
  FOREIGN KEY (skill_id, version) REFERENCES skill_definition(skill_id, version) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_skill_audit_skill ON skill_state_audit(skill_id, version, audit_id);

CREATE TABLE selector_drift_event (
  drift_id TEXT PRIMARY KEY,
  skill_id TEXT,
  skill_version TEXT,
  old_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  new_capture_id TEXT NOT NULL REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  post_action_capture_id TEXT REFERENCES capture(capture_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  old_selector_json TEXT NOT NULL,
  backup_selector_json TEXT NOT NULL,
  drift_status TEXT NOT NULL CHECK (drift_status IN ('relocated_verified', 'rejected_not_found', 'rejected_ambiguous', 'rejected_stale_id', 'rejected_insufficient_backup', 'rejected_replay')),
  is_genuine_drift INTEGER NOT NULL CHECK (is_genuine_drift IN (0, 1)),
  action_executed INTEGER NOT NULL CHECK (action_executed IN (0, 1)),
  readback_verified INTEGER NOT NULL CHECK (readback_verified IN (0, 1)),
  migration_basis_json TEXT NOT NULL,
  readback_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_selector_drift_caps ON selector_drift_event(old_capture_id, new_capture_id);
`.trim();

export const MIGRATION_003_CHECKSUM = crypto
  .createHash('sha256')
  .update(MIGRATION_003_SQL, 'utf8')
  .digest('hex');

export const MIGRATION_004_SQL = `
CREATE TABLE skill_refutation_audit (
  refutation_id TEXT PRIMARY KEY,
  refutation_key TEXT,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('cli_explicit', 'runtime_auto')),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected')),
  rejection_code TEXT,
  rejection_reason TEXT,
  skill_id TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  claim_id TEXT,
  run_id TEXT,
  capture_id TEXT,
  post_capture_id TEXT,
  action_request_key TEXT,
  action_step_index INTEGER,
  evidence_source TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  target_identity_json TEXT NOT NULL,
  contradiction_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_skill_refut_accepted_key
  ON skill_refutation_audit(refutation_key)
  WHERE outcome = 'accepted' AND refutation_key IS NOT NULL;
CREATE INDEX idx_skill_refut_skill ON skill_refutation_audit(skill_id, skill_version, outcome);
CREATE INDEX idx_skill_refut_claim ON skill_refutation_audit(claim_id, outcome);

CREATE TABLE skill_rederivation_link (
  skill_id TEXT NOT NULL,
  new_version TEXT NOT NULL,
  from_version TEXT NOT NULL,
  refutation_id TEXT NOT NULL REFERENCES skill_refutation_audit(refutation_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (skill_id, new_version, refutation_id),
  FOREIGN KEY (skill_id, new_version) REFERENCES skill_definition(skill_id, version) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (skill_id, from_version) REFERENCES skill_definition(skill_id, version) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT;

CREATE INDEX idx_skill_rederiv_refut ON skill_rederivation_link(refutation_id);
`.trim();

export const MIGRATION_004_CHECKSUM = crypto
  .createHash('sha256')
  .update(MIGRATION_004_SQL, 'utf8')
  .digest('hex');

export function sha256Hex(textOrBuffer) {
  return crypto.createHash('sha256').update(textOrBuffer).digest('hex');
}

export function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if already rolled back.
    }
    throw err;
  }
}

function getUserTables(db) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  return rows.map((r) => r.name);
}

export function expectedTablesForVersion(version) {
  if (version === 1) return EXPECTED_TABLES;
  if (version === 2) return EXPECTED_TABLES_V2;
  if (version === 3) return EXPECTED_TABLES_V3;
  if (version === 4) return EXPECTED_TABLES_V4;
  throw new Error(`UNSUPPORTED_SCHEMA_VERSION: ${version}`);
}

export function checksumForVersion(version) {
  if (version === 1) return MIGRATION_001_CHECKSUM;
  if (version === 2) return MIGRATION_002_CHECKSUM;
  if (version === 3) return MIGRATION_003_CHECKSUM;
  if (version === 4) return MIGRATION_004_CHECKSUM;
  throw new Error(`UNSUPPORTED_SCHEMA_VERSION: ${version}`);
}

export function validateExistingSchema(db) {
  const tables = getUserTables(db);
  if (tables.length === 0) {
    return { empty: true, version: 0, tables: [], appliedMigrations: [] };
  }
  if (!tables.includes('schema_migration')) {
    throw new Error(`UNKNOWN_SCHEMA: Database contains tables (${tables.join(', ')}) without schema_migration`);
  }
  const migrations = db
    .prepare('SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC')
    .all();
  if (migrations.length === 0) {
    throw new Error('UNKNOWN_SCHEMA: schema_migration table is empty on non-empty database');
  }
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i];
    if (m.version > LATEST_SCHEMA_VERSION) {
      throw new Error(
        `UNSUPPORTED_FUTURE_SCHEMA: Database has migration version ${m.version} (${m.name}), max supported is ${LATEST_SCHEMA_VERSION}`
      );
    }
    if (m.version !== i + 1) {
      throw new Error(
        `SCHEMA_VERSION_SEQUENCE_ERROR: Expected migration version ${i + 1}, got ${m.version}`
      );
    }
    const expectedSum = checksumForVersion(m.version);
    if (m.checksum !== expectedSum) {
      throw new Error(
        `SCHEMA_CHECKSUM_MISMATCH: Migration ${m.version} checksum ${m.checksum} does not match expected ${expectedSum}`
      );
    }
  }
  const maxVersion = migrations[migrations.length - 1].version;
  const expectedTables = expectedTablesForVersion(maxVersion);
  const actualSorted = [...tables].sort();
  const expectedSorted = [...expectedTables].sort();
  if (JSON.stringify(actualSorted) !== JSON.stringify(expectedSorted)) {
    throw new Error(
      `UNKNOWN_SCHEMA: Database tables [${actualSorted.join(', ')}] do not match expected v${maxVersion} schema [${expectedSorted.join(', ')}]`
    );
  }
  return { empty: false, version: maxVersion, tables: expectedTables, appliedMigrations: migrations };
}

export function migrateDatabase(
  db,
  {
    nowUtc = new Date().toISOString(),
    targetVersion = 1,
    injectFailInMigration002 = false,
    injectFailInMigration003 = false,
    injectFailInMigration004 = false,
  } = {}
) {
  if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion > LATEST_SCHEMA_VERSION) {
    throw new Error(`INVALID_TARGET_SCHEMA_VERSION: ${targetVersion}`);
  }
  const state = validateExistingSchema(db);
  if (!state.empty && state.version > targetVersion) {
    throw new Error(
      `UNSUPPORTED_SCHEMA_DOWNGRADE: Database is at version ${state.version}, cannot downgrade to ${targetVersion}`
    );
  }
  if (!state.empty && state.version === targetVersion) {
    return {
      status: 'already_migrated',
      version: state.version,
      checksum: checksumForVersion(state.version),
      tables: state.tables,
      migrations: state.appliedMigrations,
    };
  }
  return runInTransaction(db, () => {
    if (state.version < 1 && targetVersion >= 1) {
      db.exec(MIGRATION_001_SQL);
      db.prepare('INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        1,
        MIGRATION_001_NAME,
        MIGRATION_001_CHECKSUM,
        nowUtc
      );
    }
    if (state.version < 2 && targetVersion >= 2) {
      db.exec(MIGRATION_002_SQL);
      if (injectFailInMigration002) {
        throw new Error('INJECTED_MIGRATION_002_FAILURE');
      }
      db.prepare('INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        2,
        MIGRATION_002_NAME,
        MIGRATION_002_CHECKSUM,
        nowUtc
      );
    }
    if (state.version < 3 && targetVersion >= 3) {
      db.exec(MIGRATION_003_SQL);
      if (injectFailInMigration003) {
        throw new Error('INJECTED_MIGRATION_003_FAILURE');
      }
      db.prepare('INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        3,
        MIGRATION_003_NAME,
        MIGRATION_003_CHECKSUM,
        nowUtc
      );
    }
    if (state.version < 4 && targetVersion >= 4) {
      db.exec(MIGRATION_004_SQL);
      if (injectFailInMigration004) {
        throw new Error('INJECTED_MIGRATION_004_FAILURE');
      }
      db.prepare('INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        4,
        MIGRATION_004_NAME,
        MIGRATION_004_CHECKSUM,
        nowUtc
      );
    }
    const migrations = db
      .prepare('SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC')
      .all();
    return {
      status: 'migrated',
      version: targetVersion,
      checksum: checksumForVersion(targetVersion),
      tables: expectedTablesForVersion(targetVersion),
      migrations,
    };
  });
}

export function openKnowledgeDb(
  dbPath,
  { migrateIfEmpty = false, readonly = false, targetVersion = 1 } = {}
) {
  const resolved = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (!readonly && resolved !== ':memory:') {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new DatabaseSync(resolved, { readOnly: readonly });
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!readonly && resolved !== ':memory:') {
    db.exec('PRAGMA journal_mode = DELETE;');
  }
  let migrationResult = null;
  if (migrateIfEmpty && !readonly) {
    migrationResult = migrateDatabase(db, { targetVersion });
  } else {
    const state = validateExistingSchema(db);
    if (state.empty) {
      throw new Error('UNMIGRATED_DATABASE: Database is empty; run migrate first');
    }
    migrationResult = {
      status: 'validated',
      version: state.version,
      checksum: checksumForVersion(state.version),
      tables: state.tables,
      migrations: state.appliedMigrations,
    };
  }
  return { db, dbPath: resolved, migrationResult };
}
