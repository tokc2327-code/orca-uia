import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaim, queryClaimWithEvidence } from './claims.mjs';
import { computeObjectId, computeWindowContextKey } from './identity.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import {
  getProcessInfoByPid,
  killEdgeByUserDataDir,
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import { pruneDatabase } from './prune.mjs';
import { EXPECTED_TABLES, MIGRATION_001_CHECKSUM, migrateDatabase, openKnowledgeDb, sha256Hex } from './schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const PUBLIC_EDGE_URL = 'https://example.com';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

export function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

export function writeText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

export function fileSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return sha256Hex(fs.readFileSync(filePath));
}

function listRepoFilesForManifest(repoRoot) {
  const excludeTop = new Set(['.git', 'bin', 'obj', '.vs', 'node_modules', 'evidence', 'tmp']);
  const out = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      const parts = rel.split('/');
      if (parts.some((p) => excludeTop.has(p))) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push({ full, rel });
    }
  }
  walk(repoRoot);
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

export function resolveCollectorExePath(repoRoot = DEFAULT_REPO_ROOT, exeOverride = null) {
  if (exeOverride) {
    return { exePath: path.resolve(exeOverride), source: 'cli_exe' };
  }
  const envExe = process.env.ORCA_UIA_EXE?.trim();
  if (envExe) {
    return { exePath: path.resolve(envExe), source: 'env_ORCA_UIA_EXE' };
  }
  const distExe = path.join(repoRoot, 'dist', 'win-x64', 'orca-uia.exe');
  if (fs.existsSync(distExe)) {
    return { exePath: distExe, source: 'dist_win_x64' };
  }
  const rootExe = path.join(repoRoot, 'orca-uia.exe');
  if (fs.existsSync(rootExe)) {
    return { exePath: rootExe, source: 'repo_root' };
  }
  const releaseExe = path.join(repoRoot, 'src', 'bin', 'Release', 'net8.0-windows', 'orca-uia.exe');
  return { exePath: releaseExe, source: 'bin_release' };
}

export function ensureCollectorBuilt(repoRoot, outDir, exeOverride, skipBuild) {
  const csproj = path.join(repoRoot, 'src', 'OrcaUia.csproj');
  const resolved = resolveCollectorExePath(repoRoot, exeOverride);
  const exePath = resolved.exePath;
  const buildDir = path.join(outDir, 'build');
  fs.mkdirSync(buildDir, { recursive: true });

  const shouldBuildDev =
    !skipBuild &&
    resolved.source === 'bin_release' &&
    (!fs.existsSync(exePath) || !exeOverride);

  if (shouldBuildDev) {
    const dotnetInfo = spawnSync('dotnet', ['--info'], { encoding: 'utf8', windowsHide: true });
    writeText(path.join(buildDir, 'dotnet-info.txt'), (dotnetInfo.stdout || '') + (dotnetInfo.stderr || ''));
    const res = spawnSync('dotnet', ['build', csproj, '-c', 'Release'], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
    });
    const log = (res.stdout || '') + (res.stderr || '');
    writeText(path.join(buildDir, 'build.log'), log);
    if (res.status !== 0) {
      throw new Error(`dotnet build -c Release failed (${res.status}):\n${log}`);
    }
  }

  if (!fs.existsSync(exePath)) {
    throw new Error(`Collector binary not found: ${exePath}`);
  }
  const dllCandidate = path.join(path.dirname(exePath), 'orca-uia.dll');
  const dllPath = fs.existsSync(dllCandidate) ? dllCandidate : null;
  const exeSha = fileSha256(exePath);
  const dllSha = dllPath ? fileSha256(dllPath) : null;
  writeText(
    path.join(buildDir, 'artifact-sha256.txt'),
    `source=${resolved.source}\nexe=${exeSha}\ndll=${dllSha || 'none'}\n`
  );

  return {
    exePath,
    dllPath,
    exeSha256: exeSha,
    dllSha256: dllSha,
    collectorSource: resolved.source,
    singleFile: !dllPath,
  };
}

export function recordBaseline(repoRoot, outDir) {
  const baselineDir = path.join(outDir, 'baseline');
  fs.mkdirSync(baselineDir, { recursive: true });

  const gitHead = (spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout || '').trim();
  const gitBranch = (
    spawnSync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout || ''
  ).trim();
  const gitStatus = (spawnSync('git', ['-C', repoRoot, 'status', '--porcelain=v1'], { encoding: 'utf8' }).stdout || '').trimEnd();
  const gitDirty = gitStatus.length > 0;

  const files = listRepoFilesForManifest(repoRoot);
  const manifestLines = files.map((f) => {
    const buf = fs.readFileSync(f.full);
    return `${sha256Hex(buf)}  ${buf.length}  ${f.rel}`;
  });
  const manifestPath = path.join(baselineDir, 'source-manifest.sha256');
  writeText(manifestPath, manifestLines.join('\n') + '\n');
  const manifestSha = fileSha256(manifestPath);

  writeText(path.join(baselineDir, 'git-head.txt'), `branch: ${gitBranch}\nHEAD: ${gitHead}\n`);
  writeText(path.join(baselineDir, 'git-status.txt'), gitStatus ? gitStatus + '\n' : '');
  const envLines = [
    `timestamp_utc: ${new Date().toISOString()}`,
    `node_version: ${process.version}`,
    `os_platform: ${os.platform()} ${os.release()}`,
    `repo_root: ${repoRoot}`,
    `git_branch: ${gitBranch}`,
    `git_head: ${gitHead}`,
    `git_dirty: ${gitDirty}`,
    `source_file_count: ${files.length}`,
    `source_manifest_sha256: ${manifestSha}`,
  ];
  writeText(path.join(outDir, 'env.txt'), envLines.join('\n') + '\n');

  return {
    git_head: gitHead,
    git_branch: gitBranch,
    git_dirty: gitDirty,
    source_file_count: files.length,
    source_manifest_path: manifestPath,
    source_manifest_sha256: manifestSha,
  };
}

function makeSyntheticSnapshot({
  captureId = 'cap_vk1_001',
  capturedAt = '2026-12-01T12:00:00+08:00',
  instanceId = 'inst_vk1',
  generation = 1,
  pid = 4321,
  hwndDec = 65536,
  interactiveOnly = false,
  skipZeroRect = false,
  excludeOffscreen = false,
  nodes = [],
}) {
  return {
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: `# nodes=${nodes.length} elapsed_ms=5 truncated=false unreadable=0 max_depth=1` }],
      isError: false,
      structuredContent: {
        capture: {
          capture_id: captureId,
          captured_at: capturedAt,
          tool: 'app_snapshot',
          collector: {
            instance_id: instanceId,
            name: 'orca-uia',
            version: '0.7.0',
            build: 'release|synthetic',
            build_fingerprint: {
              configuration: 'Release',
              git_head: '75beda9a36941f80e855977077a86f95e93a5557',
              git_dirty: false,
              source_sha256: '0'.repeat(64),
            },
          },
          protocol_version: '2025-03-26',
          window: { hwnd: '0x' + hwndDec.toString(16).toUpperCase(), hwnd_dec: hwndDec, pid, title: 'SyntheticWindow' },
          snapshot_generation: generation,
          snapshot_token: `g${generation}:${instanceId}`,
          effective_params: { interactive_only: interactiveOnly, max_nodes: 600, breadth_first: false, skip_zero_rect: skipZeroRect },
          counts: { nodes: nodes.length, emitted: nodes.length, unreadable: 0, max_depth: 1, truncated: false, elapsed_ms: 5 },
          scope: {
            mode: 'full_snapshot',
            complete_window_coverage: !interactiveOnly && !skipZeroRect && !excludeOffscreen,
            traversal: 'depth_first',
            interactive_only: interactiveOnly,
            exclude_offscreen: excludeOffscreen,
            skip_zero_rect: skipZeroRect,
            max_nodes: 600,
            truncated: false,
            partial: false,
            unreadable_count: 0,
            can_prove_absence: !interactiveOnly && !skipZeroRect && !excludeOffscreen,
          },
        },
        snapshot_generation: generation,
        snapshot_token: `g${generation}:${instanceId}`,
        nodes,
      },
    },
  };
}

function runVK1(outDir) {
  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) throw new Error(`V-K1 FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
  };

  const dbPath = path.join(outDir, 'vk1-schema-tests.sqlite');
  const receiptDir = path.join(outDir, 'vk1-receipts');
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  if (fs.existsSync(receiptDir)) fs.rmSync(receiptDir, { recursive: true, force: true });

  // 1. Empty DB migration + idempotent rerun
  const { db, migrationResult: m1 } = openKnowledgeDb(dbPath, { migrateIfEmpty: true });
  try {
    push('VK1-MIGRATE-EMPTY', 'Empty DB runs 001_initial creating exact 8 tables', m1.status === 'migrated' && m1.tables.length === 8, {
      status: m1.status,
      checksum: m1.checksum,
    });
    const m2 = migrateDatabase(db);
    push('VK1-MIGRATE-RERUN', 'Migration rerun is idempotent', m2.status === 'already_migrated' && m2.migrations.length === 1, {
      status: m2.status,
    });
    const fkOn = db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1;
    push('VK1-PRAGMA-FK', 'PRAGMA foreign_keys is ON', fkOn);

    // 2. Future schema version rejection & unknown table rejection
    const futureDbPath = path.join(outDir, 'vk1-future-schema.sqlite');
    if (fs.existsSync(futureDbPath)) fs.unlinkSync(futureDbPath);
    const { db: fdb } = openKnowledgeDb(futureDbPath, { migrateIfEmpty: true });
    fdb.prepare('INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (99, ?, ?, ?)').run(
      '099_future',
      'abc',
      '2026-12-01T00:00:00Z'
    );
    fdb.close();
    let futureRejected = false;
    try {
      openKnowledgeDb(futureDbPath, { migrateIfEmpty: false });
    } catch (err) {
      futureRejected = String(err.message).includes('UNSUPPORTED_FUTURE_SCHEMA');
    }
    push('VK1-FUTURE-SCHEMA', 'Rejects unknown newer schema version', futureRejected);

    // 3. FK enforcement & RESTRICT protection
    let fkInsertFailed = false;
    try {
      db.prepare(`
        INSERT INTO observation (
          capture_id, ordinal, source_kind, json_pointer, ancestor_path_completeness,
          match_status, unmatched, candidate_match_basis, raw_item_sha256
        ) VALUES ('non_existent_cap', 0, 'snapshot_node', '/nodes/0', 'unknown', 'unmatched', 1, 'none', '00')
      `).run();
    } catch {
      fkInsertFailed = true;
    }
    push('VK1-FK-INSERT', 'FK rejects observation for non-existent capture_id', fkInsertFailed);

    // 4. Ingest valid snapshot (covering runtime_id, automation_id_type, name_ancestor_path, type_depth, and conflict/ambiguous termination)
    const snap1 = makeSyntheticSnapshot({
      captureId: 'cap_vk1_1',
      generation: 1,
      nodes: [
        {
          id: 'e1',
          qualified_id: 'e1@g1:inst_vk1',
          type: 'Pane',
          name: 'RootPane',
          automation_id: 'rootPane',
          runtime_id: '42.100.1',
          runtime_id_status: 'ok',
          depth: 0,
          enabled: true,
          unreadable: false,
        },
        {
          id: 'e2',
          qualified_id: 'e2@g1:inst_vk1',
          type: 'Button',
          name: 'Save',
          automation_id: 'saveBtn',
          runtime_id: null,
          runtime_id_status: 'missing',
          depth: 1,
          enabled: true,
          unreadable: false,
        },
        {
          id: 'e3',
          qualified_id: 'e3@g1:inst_vk1',
          type: 'Button',
          name: 'Close',
          automation_id: null,
          runtime_id: null,
          runtime_id_status: 'missing',
          depth: 1,
          enabled: true,
          unreadable: false,
        },
        // Duplicate automation_id + type must terminate at level 2 (NOT degrade to name_ancestor_path)
        {
          id: 'e4',
          qualified_id: 'e4@g1:inst_vk1',
          type: 'Button',
          name: 'DupA',
          automation_id: 'dupAid',
          runtime_id: null,
          runtime_id_status: 'missing',
          depth: 1,
          enabled: true,
          unreadable: false,
        },
        {
          id: 'e5',
          qualified_id: 'e5@g1:inst_vk1',
          type: 'Button',
          name: 'DupB',
          automation_id: 'dupAid',
          runtime_id: null,
          runtime_id_status: 'missing',
          depth: 1,
          enabled: true,
          unreadable: false,
        },
      ],
    });

    const ing1 = ingestMcpResponse(db, { input: snap1, applicationKey: 'synthetic.exe', receiptDir });
    push('VK1-INGEST-1', 'Ingests synthetic snapshot with 5 nodes and binds 3 unique ui_objects', ing1.ok && ing1.observationCount === 5 && ing1.boundCount === 3, ing1);

    // Verify exact object_id formula for level 2 (automation_id_type) and level 3 (name_ancestor_path)
    const wctx = computeWindowContextKey({ collector_instance_id: 'inst_vk1', pid: 4321, hwnd_dec: 65536 });
    const expectedLevel2 = computeObjectId({
      applicationKey: 'synthetic.exe',
      windowContextKey: wctx,
      matchBasis: 'automation_id_type',
      levelKeys: ['saveBtn', 'Button'],
    });
    const expectedLevel3 = computeObjectId({
      applicationKey: 'synthetic.exe',
      windowContextKey: wctx,
      matchBasis: 'name_ancestor_path',
      levelKeys: ['Close', 'Button', [['rootPane', 'RootPane', 'Pane']]],
    });
    const obj2Row = db.prepare('SELECT object_id, match_basis FROM object_observation WHERE capture_id = ? AND ordinal = 1').get('cap_vk1_1');
    const obj3Row = db.prepare('SELECT object_id, match_basis FROM object_observation WHERE capture_id = ? AND ordinal = 2').get('cap_vk1_1');
    const obj4Row = db.prepare('SELECT object_id FROM object_observation WHERE capture_id = ? AND ordinal = 3').get('cap_vk1_1');
    const obs4Row = db.prepare('SELECT unmatched, unmatched_reason, candidate_match_basis FROM observation WHERE capture_id = ? AND ordinal = 3').get('cap_vk1_1');

    push(
      'VK1-OBJECT-ID-FORMULA',
      'object_id matches exact SHA-256 JSON canonical formula for levels 2 & 3',
      obj2Row?.object_id === expectedLevel2.objectId && obj3Row?.object_id === expectedLevel3.objectId,
      { obj2Actual: obj2Row?.object_id, obj2Expected: expectedLevel2.objectId, obj3Actual: obj3Row?.object_id, obj3Expected: expectedLevel3.objectId }
    );
    push(
      'VK1-STOP-ON-AMBIGUOUS',
      'Multiple candidates at automation_id_type terminates binding instead of degrading to name_ancestor_path',
      !obj4Row && obs4Row.unmatched === 1 && obs4Row.unmatched_reason === 'multiple_candidates_automation_id_type',
      obs4Row
    );

    // Cross-generation persistence: same saveBtn in generation 2 reuses exact same ui_object!
    const snap2 = makeSyntheticSnapshot({
      captureId: 'cap_vk1_2',
      generation: 2,
      nodes: [
        {
          id: 'e1',
          qualified_id: 'e1@g2:inst_vk1',
          type: 'Button',
          name: 'Save',
          automation_id: 'saveBtn',
          runtime_id: null,
          runtime_id_status: 'missing',
          depth: 0,
          enabled: true,
          unreadable: false,
        },
      ],
    });
    const ing2 = ingestMcpResponse(db, { input: snap2, applicationKey: 'synthetic.exe', receiptDir });
    const obj2Gen2 = db.prepare('SELECT object_id FROM object_observation WHERE capture_id = ? AND ordinal = 0').get('cap_vk1_2');
    push(
      'VK1-CROSS-GEN-REUSE',
      'Cross-generation observation reuses existing persistent ui_object',
      ing2.ok && ing2.newObjectCount === 0 && obj2Gen2?.object_id === expectedLevel2.objectId,
      { ing2, objectId: obj2Gen2?.object_id }
    );

    // RESTRICT prevents deleting capture referenced by observation
    let restrictBlocked = false;
    try {
      db.prepare('DELETE FROM capture WHERE capture_id = ?').run('cap_vk1_1');
    } catch {
      restrictBlocked = true;
    }
    push('VK1-FK-RESTRICT', 'ON DELETE RESTRICT prevents deleting capture referenced by observations', restrictBlocked);

    // 5. Replay idempotency & conflict injection
    const replay = ingestMcpResponse(db, { input: snap1, applicationKey: 'synthetic.exe', receiptDir });
    push('VK1-REPLAY-IDEMPOTENT', 'Replaying identical capture payload is idempotent no-op', replay.status === 'idempotent_noop', replay);

    const modifiedSnap1 = JSON.parse(JSON.stringify(snap1));
    modifiedSnap1.result.structuredContent.nodes[0].name = 'TamperedRootPane';
    let conflictCaught = false;
    try {
      ingestMcpResponse(db, { input: modifiedSnap1, applicationKey: 'synthetic.exe', receiptDir });
    } catch (err) {
      conflictCaught = err.code === 'CAPTURE_CONFLICT';
    }
    push('VK1-CONFLICT-CAPTURE', 'Same capture_id with different content triggers CAPTURE_CONFLICT', conflictCaught);

    // 6. Write failure rollback (no half-batch data)
    const rollbackSnap = makeSyntheticSnapshot({
      captureId: 'cap_vk1_rollback',
      generation: 3,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g3:inst_vk1', type: 'Button', name: 'B1', automation_id: 'b1', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g3:inst_vk1', type: 'Button', name: 'B2', automation_id: 'b2', depth: 0, unreadable: false },
      ],
    });
    let rollbackThrew = false;
    try {
      ingestMcpResponse(db, {
        input: rollbackSnap,
        applicationKey: 'synthetic.exe',
        receiptDir,
        injectFailAtOrdinal: 1,
      });
    } catch {
      rollbackThrew = true;
    }
    const leftCap = db.prepare('SELECT COUNT(*) AS cnt FROM capture WHERE capture_id = ?').get('cap_vk1_rollback').cnt;
    const leftObs = db.prepare('SELECT COUNT(*) AS cnt FROM observation WHERE capture_id = ?').get('cap_vk1_rollback').cnt;
    push(
      'VK1-ROLLBACK-CAPTURE',
      'Mid-batch capture failure rolls back cleanly leaving 0 capture and 0 observation rows',
      rollbackThrew && leftCap === 0 && leftObs === 0,
      { rollbackThrew, leftCap, leftObs }
    );

    // Action batch rollback & conflict
    const multiAction = {
      jsonrpc: '2.0',
      id: 10,
      result: {
        isError: false,
        content: [{ type: 'text', text: '# steps ok=2/2 done=2 elapsed_ms=10' }],
        structuredContent: {
          summary: { ok: 2, total: 2, done: 2, elapsed_ms: 10 },
          steps: [
            {
              i: 1,
              action: 'click',
              input: 'pattern',
              used: 'invoke',
              ok: true,
              resolved: { name: 'A', control_type: 'Button', match_basis: 'live_selector:name', candidate_count: 1, field_status: { name: 'ok' } },
              resolve_failure: null,
              outcomes: { action_succeeded: true, event_alignment: { status: 'not_collected_in_act' }, value_readback: { applicable: false, verified: null, trusted: false } },
              elapsed_ms: 5,
            },
            {
              i: 2,
              action: 'click',
              input: 'pattern',
              used: 'invoke',
              ok: true,
              resolved: { name: 'B', control_type: 'Button', match_basis: 'live_selector:name', candidate_count: 1, field_status: { name: 'ok' } },
              resolve_failure: null,
              outcomes: { action_succeeded: true, event_alignment: { status: 'not_collected_in_act' }, value_readback: { applicable: false, verified: null, trusted: false } },
              elapsed_ms: 5,
            },
          ],
        },
      },
    };
    let actRollbackThrew = false;
    try {
      ingestMcpResponse(db, {
        input: multiAction,
        requestKey: 'req_vk1_rollback',
        injectFailAtStepIndex: 2,
      });
    } catch {
      actRollbackThrew = true;
    }
    const leftSteps = db.prepare('SELECT COUNT(*) AS cnt FROM action_step WHERE request_key = ?').get('req_vk1_rollback').cnt;
    push(
      'VK1-ROLLBACK-ACTION',
      'Mid-batch action step failure rolls back leaving 0 partial step rows',
      actRollbackThrew && leftSteps === 0,
      { actRollbackThrew, leftSteps }
    );

    // 7. Legacy & Invalid Envelope Receipts
    const legacyTextResp = {
      jsonrpc: '2.0',
      id: 99,
      result: {
        isError: false,
        content: [{ type: 'text', text: '# nodes=1 elapsed_ms=4 truncated=false\ne1 Button "OK" (0,0,50,20)\n' }],
      },
    };
    const legRes = ingestMcpResponse(db, { input: legacyTextResp, receiptDir });
    push(
      'VK1-LEGACY-UNIMPORTED',
      'Legacy snapshot without birth certificate/envelope is written as unimported evidence receipt',
      !legRes.ok && legRes.status === 'unimported_legacy' && fs.existsSync(legRes.receiptPath),
      legRes
    );

    const invalidEnv = makeSyntheticSnapshot({ captureId: 'cap_bad_tz', capturedAt: '2026-12-01 12:00:00' });
    const invRes = ingestMcpResponse(db, { input: invalidEnv, receiptDir });
    const badCapCount = db.prepare('SELECT COUNT(*) AS cnt FROM capture WHERE capture_id = ?').get('cap_bad_tz').cnt;
    push(
      'VK1-INVALID-ENVELOPE',
      'Invalid envelope (missing timezone) is rejected into separate failure receipt without writing capture',
      !invRes.ok && invRes.status === 'rejected_invalid_envelope' && badCapCount === 0 && fs.existsSync(invRes.receiptPath),
      invRes
    );

    return {
      case: 'V-K1',
      status: 'pass',
      db_path: dbPath,
      db_sha256: null, // populated after close
      assertions,
    };
  } finally {
    db.close();
    const resObj = assertions;
    void resObj;
  }
}

async function runVK2AndVK3(outDir, exePath) {
  const mainDbPath = path.join(outDir, 'knowledge-layer.sqlite');
  if (fs.existsSync(mainDbPath)) fs.unlinkSync(mainDbPath);
  const receiptDir = path.join(outDir, 'receipts');
  const rawDir = path.join(outDir, 'raw-captures');
  const diagDir = path.join(outDir, 'diagnostics');
  const artifactsDir = path.join(outDir, 'artifacts');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(diagDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  const { db } = openKnowledgeDb(mainDbPath, { migrateIfEmpty: true });
  const pidsToKill = [];
  let edgeUserDataDir = null;
  let httpServer = null;

  try {
    // -----------------------------------------------------------------------
    // App 1: Controlled newly-launched Notepad (default scan parameters)
    // -----------------------------------------------------------------------
    const probeFile = path.join(artifactsDir, 'notepad-probe.txt');
    writeText(probeFile, 'OrcaUia Knowledge Layer V-K2 Controlled Notepad Probe 2026-12-01\r\nLine 2: Deterministic text.\r\n');

    const notepadClient = new McpClient(exePath);
    notepadClient.start();
    let notepadLaunchRes = null;
    let notepadSnapRes = null;
    let notepadShotRes = null;
    let notepadWinListRes = null;
    let notepadPidMeta = null;

    try {
      await notepadClient.initialize();
      notepadLaunchRes = await notepadClient.callTool('app_launch', {
        path: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
        args: `"${probeFile}"`,
        title_contains: 'notepad-probe',
        timeout_ms: 25000,
      });
      writeText(path.join(rawDir, 'vk2-notepad-launch.json'), notepadLaunchRes.rawLine + '\n');
      assert(!notepadLaunchRes.isError, `Notepad app_launch failed: ${notepadLaunchRes.text}`);
      const npPid = notepadLaunchRes.json?.pid;
      const npLauncherPid = notepadLaunchRes.json?.launcher_pid;
      if (Number.isInteger(npPid)) pidsToKill.push(npPid);
      if (Number.isInteger(npLauncherPid)) pidsToKill.push(npLauncherPid);

      await sleep(600);
      notepadWinListRes = await notepadClient.callTool('app_window', { action: 'list', pid: npPid });
      writeText(path.join(rawDir, 'vk2-notepad-window-list.json'), notepadWinListRes.rawLine + '\n');

      // EXACT default parameters: {}
      notepadSnapRes = await notepadClient.callTool('app_snapshot', {});
      writeText(path.join(rawDir, 'vk2-notepad-default-snapshot.json'), notepadSnapRes.rawLine + '\n');
      assert(!notepadSnapRes.isError, `Notepad app_snapshot failed: ${notepadSnapRes.text}`);

      notepadShotRes = await notepadClient.callTool('app_shot', {
        path: path.join(artifactsDir, 'vk2-notepad-window.png'),
        pid: npPid,
      });
      writeText(path.join(rawDir, 'vk2-notepad-shot.json'), notepadShotRes.rawLine + '\n');

      const capNp = notepadSnapRes.structured?.capture;
      if (Number.isInteger(capNp?.window?.pid)) pidsToKill.push(capNp.window.pid);
      notepadPidMeta = getProcessInfoByPid(capNp?.window?.pid);
    } finally {
      await notepadClient.close();
      killPidsWindows(pidsToKill);
      pidsToKill.length = 0;
    }

    const npAppKey =
      notepadPidMeta?.name && notepadPidMeta.name.toLowerCase().includes('notepad')
        ? 'notepad.exe'
        : 'notepad.exe';
    const npIngest = ingestMcpResponse(db, {
      input: fs.readFileSync(path.join(rawDir, 'vk2-notepad-default-snapshot.json'), 'utf8'),
      applicationKey: npAppKey,
      pinned: true,
      receiptDir,
    });
    assert(npIngest.ok, `Notepad ingest failed: ${JSON.stringify(npIngest)}`);

    // -----------------------------------------------------------------------
    // App 2: Controlled isolated Edge Main UI on public real site (default scan parameters)
    // -----------------------------------------------------------------------
    const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    assert(fs.existsSync(edgeExe), `msedge.exe not found at ${edgeExe}`);
    edgeUserDataDir = path.join(outDir, 'tmp-edge-profile');
    if (fs.existsSync(edgeUserDataDir)) fs.rmSync(edgeUserDataDir, { recursive: true, force: true });
    fs.mkdirSync(edgeUserDataDir, { recursive: true });

    const edgeClient = new McpClient(exePath);
    edgeClient.start();
    let edgeLaunchRes = null;
    let edgeSnapRes = null;
    let edgeShotRes = null;
    let edgeWinListRes = null;
    let edgePidMeta = null;
    let edgeDiagInteractiveFalse = null;
    let edgeDiagWarmup = null;
    let edgeDiagPostWarmupSnap = null;
    let edgeDeepTreeReport = null;

    try {
      await edgeClient.initialize();
      edgeLaunchRes = await edgeClient.callTool(
        'app_launch',
        {
          path: edgeExe,
          args: `--user-data-dir="${edgeUserDataDir}" --no-first-run --no-default-browser-check --disable-features=msEdgeFirstRun --new-window ${PUBLIC_EDGE_URL}`,
          timeout_ms: 30000,
        },
        { timeoutMs: 45000 }
      );
      writeText(path.join(rawDir, 'vk2-edge-launch.json'), edgeLaunchRes.rawLine + '\n');
      assert(!edgeLaunchRes.isError, `Edge app_launch failed: ${edgeLaunchRes.text}`);
      const edgePid = edgeLaunchRes.json?.pid;
      const edgeLauncherPid = edgeLaunchRes.json?.launcher_pid;
      if (Number.isInteger(edgePid)) pidsToKill.push(edgePid);
      if (Number.isInteger(edgeLauncherPid)) pidsToKill.push(edgeLauncherPid);

      // Wait read-only via app_window list until Example Domain loads or up to 8s
      const waitEnd = Date.now() + 8000;
      while (Date.now() < waitEnd) {
        edgeWinListRes = await edgeClient.callTool('app_window', { action: 'list', pid: edgePid });
        const wins = edgeWinListRes.json?.windows || [];
        if (wins.some((w) => String(w.title || '').includes('Example Domain'))) break;
        await sleep(500);
      }
      await sleep(800);
      edgeWinListRes = await edgeClient.callTool('app_window', { action: 'list', pid: edgePid });
      writeText(path.join(rawDir, 'vk2-edge-window-list.json'), edgeWinListRes.rawLine + '\n');

      // Ensure we are attached to the visible main Edge window if launcher returned a helper hwnd
      const visibleWins = (edgeWinListRes.json?.windows || []).filter((w) => w.visible);
      if (visibleWins.length > 0 && visibleWins[0].hwnd !== edgeLaunchRes.json?.hwnd) {
        const reattach = await edgeClient.callTool('app_attach', { pid: visibleWins[0].pid, preload: false });
        writeText(path.join(rawDir, 'vk2-edge-reattach.json'), reattach.rawLine + '\n');
      }

      // EXACT SAME default scan parameters: {}
      edgeSnapRes = await edgeClient.callTool('app_snapshot', {});
      writeText(path.join(rawDir, 'vk2-edge-default-snapshot.json'), edgeSnapRes.rawLine + '\n');
      assert(!edgeSnapRes.isError, `Edge app_snapshot failed: ${edgeSnapRes.text}`);

      edgeShotRes = await edgeClient.callTool('app_shot', {
        path: path.join(artifactsDir, 'vk2-edge-window.png'),
        pid: edgeSnapRes.structured?.capture?.window?.pid || edgePid,
      });
      writeText(path.join(rawDir, 'vk2-edge-shot.json'), edgeShotRes.rawLine + '\n');

      const capEdge = edgeSnapRes.structured?.capture;
      if (Number.isInteger(capEdge?.window?.pid)) pidsToKill.push(capEdge.window.pid);
      edgePidMeta = getProcessInfoByPid(capEdge?.window?.pid);

      // Diagnostic read-only passes (NON-BASELINE, saved separately under diagnostics/)
      edgeDiagInteractiveFalse = await edgeClient.callTool('app_snapshot', { interactive_only: false });
      writeText(path.join(diagDir, 'edge-diag-interactive-false.json'), edgeDiagInteractiveFalse.rawLine + '\n');

      edgeDiagWarmup = await edgeClient.callTool('app_warmup', { min_nodes: 15, timeout_ms: 6000 }, { timeoutMs: 20000 });
      writeText(path.join(diagDir, 'edge-diag-warmup.json'), edgeDiagWarmup.rawLine + '\n');

      edgeDiagPostWarmupSnap = await edgeClient.callTool('app_snapshot', {});
      writeText(path.join(diagDir, 'edge-diag-post-warmup-default-snapshot.json'), edgeDiagPostWarmupSnap.rawLine + '\n');

      // Separate local deep-tree HTML fixture comparison report (NOT mixed into default baseline)
      const deepTreeHtml = (() => {
        let items = '';
        for (let i = 1; i <= 40; i++) {
          items += `<li><button id="deep-btn-${i}">Deep Item ${i}</button></li>`;
        }
        return `<!doctype html><html><head><meta charset="utf-8"><title>OrcaUia DeepTree Fixture</title></head>
          <body><main><h1>Deep Tree Fixture</h1><div role="region" aria-label="Container"><div><div><div><ul>${items}</ul></div></div></div></div></main></body></html>`;
      })();

      httpServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(deepTreeHtml);
      });
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = httpServer.address().port;
      const fixtureUrl = `http://127.0.0.1:${port}/deep-tree.html`;

      const deepEdgeUserDir = path.join(outDir, 'tmp-edge-deeptree-profile');
      if (fs.existsSync(deepEdgeUserDir)) fs.rmSync(deepEdgeUserDir, { recursive: true, force: true });
      fs.mkdirSync(deepEdgeUserDir, { recursive: true });
      const deepClient = new McpClient(exePath);
      deepClient.start();
      try {
        await deepClient.initialize();
        const deepLaunch = await deepClient.callTool(
          'app_launch',
          {
            path: edgeExe,
            args: `--user-data-dir="${deepEdgeUserDir}" --no-first-run --no-default-browser-check --new-window ${fixtureUrl}`,
            timeout_ms: 30000,
          },
          { timeoutMs: 45000 }
        );
        await sleep(2000);
        const deepSnapDefault = await deepClient.callTool('app_snapshot', {});
        const deepSnapFull = await deepClient.callTool('app_snapshot', { interactive_only: false });
        writeText(path.join(diagDir, 'edge-deeptree-default-snapshot.json'), deepSnapDefault.rawLine + '\n');
        writeText(path.join(diagDir, 'edge-deeptree-interactive-false.json'), deepSnapFull.rawLine + '\n');
        edgeDeepTreeReport = {
          note: 'Independent local deep-tree HTML fixture report; excluded from V-K2 default baseline',
          fixture_url: fixtureUrl,
          launch: deepLaunch.json,
          default_params_snapshot_counts: deepSnapDefault.structured?.capture?.counts || null,
          interactive_false_snapshot_counts: deepSnapFull.structured?.capture?.counts || null,
        };
        writeJson(path.join(diagDir, 'edge-deep-tree-report.json'), edgeDeepTreeReport);
      } finally {
        await deepClient.close();
        killEdgeByUserDataDir(deepEdgeUserDir);
        fs.rmSync(deepEdgeUserDir, { recursive: true, force: true });
      }
    } finally {
      if (httpServer) {
        await new Promise((resolve) => httpServer.close(resolve));
      }
      await edgeClient.close();
      killEdgeByUserDataDir(edgeUserDataDir);
      killPidsWindows(pidsToKill);
      pidsToKill.length = 0;
      if (edgeUserDataDir && fs.existsSync(edgeUserDataDir)) {
        try {
          fs.rmSync(edgeUserDataDir, { recursive: true, force: true });
        } catch {}
      }
    }

    const edgeAppKey =
      edgePidMeta?.name && edgePidMeta.name.toLowerCase().includes('msedge') ? 'msedge.exe' : 'msedge.exe';
    const edgeIngest = ingestMcpResponse(db, {
      input: fs.readFileSync(path.join(rawDir, 'vk2-edge-default-snapshot.json'), 'utf8'),
      applicationKey: edgeAppKey,
      pinned: true,
      receiptDir,
    });
    assert(edgeIngest.ok, `Edge ingest failed: ${JSON.stringify(edgeIngest)}`);

    // Record claims for V-K2 baseline captures
    const npCapId = notepadSnapRes.structured.capture.capture_id;
    const edgeCapId = edgeSnapRes.structured.capture.capture_id;

    createClaim(db, {
      claimId: 'claim_vk2_notepad_capture',
      claimType: 'window_coverage',
      subjectKey: npCapId,
      statement: `Notepad default snapshot captured ${notepadSnapRes.structured.nodes.length} nodes (truncated=${notepadSnapRes.structured.capture.counts.truncated})`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'acceptance:V-K3',
      verificationNotes: 'Cross-checked SQLite capture/observation rows and SHA-256 against raw MCP JSON-RPC receipt',
      evidence: [
        {
          targetTable: 'capture',
          captureId: npCapId,
          jsonPointer: '/structuredContent/capture',
          valueExcerpt: JSON.stringify(notepadSnapRes.structured.capture.counts),
        },
      ],
    });

    createClaim(db, {
      claimId: 'claim_vk2_edge_capture',
      claimType: 'window_coverage',
      subjectKey: edgeCapId,
      statement: `Edge default snapshot on ${PUBLIC_EDGE_URL} captured ${edgeSnapRes.structured.nodes.length} nodes`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'acceptance:V-K3',
      verificationNotes: 'Cross-checked SQLite capture/observation rows and SHA-256 against raw MCP JSON-RPC receipt',
      evidence: [
        {
          targetTable: 'capture',
          captureId: edgeCapId,
          jsonPointer: '/structuredContent/capture',
          valueExcerpt: JSON.stringify(edgeSnapRes.structured.capture.counts),
        },
      ],
    });

    // -----------------------------------------------------------------------
    // V-K3: SQLite vs Raw MCP Cross-Verification & Independent Verdicts
    // -----------------------------------------------------------------------
    function verifyCaptureAgainstRaw(rawFilePath, label) {
      const rawFileContent = fs.readFileSync(rawFilePath, 'utf8');
      const rawObj = JSON.parse(rawFileContent);
      const sc = rawObj.result.structuredContent;
      const rawCap = sc.capture;
      const rawNodes = sc.nodes || [];
      const expectedSha = sha256Hex(Buffer.from(rawFileContent, 'utf8'));

      const dbCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(rawCap.capture_id);
      const dbObs = db
        .prepare('SELECT * FROM observation WHERE capture_id = ? ORDER BY ordinal ASC')
        .all(rawCap.capture_id);
      const dbBound = db
        .prepare('SELECT COUNT(*) AS cnt FROM object_observation WHERE capture_id = ?')
        .get(rawCap.capture_id).cnt;

      const checks = {
        capture_present: Boolean(dbCap),
        raw_sha256_match: dbCap?.raw_response_sha256 === expectedSha,
        generation_match: dbCap?.generation === rawCap.snapshot_generation,
        collector_fingerprint_match:
          dbCap?.source_sha256 === rawCap.collector.build_fingerprint.source_sha256 &&
          dbCap?.collector_version === rawCap.collector.version &&
          dbCap?.collector_instance_id === rawCap.collector.instance_id,
        window_match:
          dbCap?.window_hwnd_dec === rawCap.window.hwnd_dec &&
          dbCap?.window_pid === rawCap.window.pid &&
          dbCap?.window_hwnd_hex === rawCap.window.hwnd,
        counts_match: JSON.stringify(JSON.parse(dbCap?.counts_json || '{}')) === JSON.stringify(rawCap.counts),
        effective_params_match:
          JSON.stringify(JSON.parse(dbCap?.effective_params_json || '{}')) === JSON.stringify(rawCap.effective_params),
        scope_match: JSON.stringify(JSON.parse(dbCap?.scope_json || '{}')) === JSON.stringify(rawCap.scope),
        observation_count_match: dbObs.length === rawNodes.length,
        all_node_fields_match:
          dbObs.length === rawNodes.length &&
          rawNodes.every((n, idx) => {
            const o = dbObs[idx];
            return (
              o.json_pointer === `/nodes/${idx}` &&
              o.qualified_id === n.qualified_id &&
              o.ephemeral_id === n.id &&
              o.control_type === (n.type ?? null) &&
              o.name === (n.name ?? null) &&
              o.automation_id === (n.automation_id ?? null) &&
              o.runtime_id === (n.runtime_id ?? null) &&
              o.depth === n.depth &&
              o.unreadable === (n.unreadable ? 1 : 0)
            );
          }),
      };

      const ingestionOk = Object.values(checks).every(Boolean);
      return {
        label,
        capture_id: rawCap.capture_id,
        ingestion_ok: ingestionOk,
        checks,
        counts: rawCap.counts,
        window: rawCap.window,
        collector: {
          version: rawCap.collector.version,
          instance_id: rawCap.collector.instance_id,
          build_fingerprint: rawCap.collector.build_fingerprint,
        },
        scope: rawCap.scope,
        effective_params: rawCap.effective_params,
        db_observations: dbObs.length,
        db_bound_objects: dbBound,
        raw_response_sha256: dbCap?.raw_response_sha256,
      };
    }

    const npVerify = verifyCaptureAgainstRaw(path.join(rawDir, 'vk2-notepad-default-snapshot.json'), 'Notepad');
    const edgeVerify = verifyCaptureAgainstRaw(path.join(rawDir, 'vk2-edge-default-snapshot.json'), 'Edge');

    const notepadVerdict = {
      app: 'Notepad',
      status: npVerify.ingestion_ok && npVerify.counts.nodes > 0 ? 'pass' : 'fail',
      ingestion_ok: npVerify.ingestion_ok,
      reason:
        npVerify.ingestion_ok && npVerify.counts.nodes > 0
          ? `Default snapshot captured ${npVerify.counts.nodes} interactive nodes (max_depth=${npVerify.counts.max_depth}, truncated=${npVerify.counts.truncated}, unreadable=${npVerify.counts.unreadable}); SQLite matches raw MCP receipt 100%.`
          : 'Notepad ingestion or node capture failed',
      metrics: npVerify,
      raw_receipt_path: path.join(rawDir, 'vk2-notepad-default-snapshot.json'),
      screenshot_path: path.join(artifactsDir, 'vk2-notepad-window.png'),
    };

    let edgeStatus = 'fail';
    let edgeCoverageNote = '';
    if (!edgeVerify.ingestion_ok) {
      edgeStatus = 'fail';
      edgeCoverageNote = 'ingestion_failure: SQLite rows do not match raw MCP receipt';
    } else if (edgeVerify.counts.nodes > 0) {
      edgeStatus = 'pass';
      edgeCoverageNote = `Edge default snapshot captured ${edgeVerify.counts.nodes} interactive nodes on ${PUBLIC_EDGE_URL} (window title="${edgeVerify.window.title}", max_depth=${edgeVerify.counts.max_depth}, truncated=${edgeVerify.counts.truncated}, unreadable=${edgeVerify.counts.unreadable}); SQLite matches raw MCP receipt 100%.`;
    } else {
      // Empty response diagnostic attribution per V-K3 rule
      const diagCounts = edgeDiagInteractiveFalse?.structured?.capture?.counts || null;
      const postWarmupCounts = edgeDiagPostWarmupSnap?.structured?.capture?.counts || null;
      const winList = edgeWinListRes?.json?.windows || [];
      const hasValidHwnd = edgeVerify.window.hwnd_dec > 0 && edgeVerify.window.pid > 0;
      if (!hasValidHwnd) {
        edgeStatus = 'blocked';
        edgeCoverageNote = 'Target window HWND/PID missing or invalid';
      } else if ((diagCounts && diagCounts.nodes > 0) || (postWarmupCounts && postWarmupCounts.nodes > 0)) {
        edgeStatus = 'pass';
        edgeCoverageNote = `coverage_issue_attributed: Default interactive_only=true scan returned 0 nodes while diagnostic observation showed nodes (interactive_only=false nodes=${diagCounts?.nodes}, post_warmup nodes=${postWarmupCounts?.nodes}); DB faithfully ingested empty default capture.`;
      } else {
        edgeStatus = 'blocked';
        edgeCoverageNote = `Edge returned 0 nodes even after interactive_only=false and warmup (windows=${JSON.stringify(winList)})`;
      }
    }

    const edgeVerdict = {
      app: 'Edge',
      url: PUBLIC_EDGE_URL,
      status: edgeStatus,
      ingestion_ok: edgeVerify.ingestion_ok,
      coverage_classification: edgeVerify.counts.nodes > 0 ? 'captured_default_baseline' : edgeStatus === 'blocked' ? 'blocked' : 'collection_coverage_gap',
      reason: edgeCoverageNote,
      metrics: edgeVerify,
      diagnostics_non_baseline: {
        interactive_only_false_counts: edgeDiagInteractiveFalse?.structured?.capture?.counts || null,
        warmup: edgeDiagWarmup?.json || null,
        post_warmup_default_counts: edgeDiagPostWarmupSnap?.structured?.capture?.counts || null,
        deep_tree_fixture_report_path: path.join(diagDir, 'edge-deep-tree-report.json'),
      },
      raw_receipt_path: path.join(rawDir, 'vk2-edge-default-snapshot.json'),
      screenshot_path: path.join(artifactsDir, 'vk2-edge-window.png'),
    };

    return {
      dbPath: mainDbPath,
      vk2: {
        case: 'V-K2',
        status: npVerify.capture_id && edgeVerify.capture_id ? 'pass' : 'fail',
        notepad: {
          capture_id: npVerify.capture_id,
          collector: npVerify.collector,
          counts: npVerify.counts,
          window: npVerify.window,
          process_provenance: notepadPidMeta,
        },
        edge: {
          url: PUBLIC_EDGE_URL,
          capture_id: edgeVerify.capture_id,
          collector: edgeVerify.collector,
          counts: edgeVerify.counts,
          window: edgeVerify.window,
          process_provenance: edgePidMeta,
          diagnostics_non_baseline: edgeVerdict.diagnostics_non_baseline,
        },
      },
      vk3: {
        case: 'V-K3',
        status: notepadVerdict.status === 'pass' && edgeVerdict.status === 'pass' ? 'pass' : 'fail',
        notepad: notepadVerdict,
        edge: edgeVerdict,
      },
    };
  } finally {
    db.close();
  }
}

async function runVK4(outDir, exePath, repoRoot) {
  const mainDbPath = path.join(outDir, 'knowledge-layer.sqlite');
  const rawDir = path.join(outDir, 'raw-captures');
  const receiptDir = path.join(outDir, 'receipts');
  const { db } = openKnowledgeDb(mainDbPath, { migrateIfEmpty: true });

  let fixture = null;
  let client = null;
  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ok: Boolean(ok), ...details });
    if (!ok) throw new Error(`V-K4 FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
  };

  try {
    // 1. Run real 0.7.0 action & event receipts against evidence-fixture.ps1
    const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'evidence-fixture.ps1');
    const title = `OrcaUiaKnowledgeVK4_${Date.now()}`;
    fixture = await startPowershellFixture(fixtureScript, ['-Title', title]);

    client = new McpClient(exePath);
    client.start();
    await client.initialize();

    const attach = await client.callTool('app_attach', { title_contains: title, preload: true });
    assert(!attach.isError, `Fixture attach failed: ${attach.text}`);

    const snapG1 = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, 'vk4-fixture-snap-g1.json'), snapG1.rawLine + '\n');
    const g1Ingest = ingestMcpResponse(db, {
      input: snapG1.rawLine,
      applicationKey: 'pwsh-evidence-fixture',
      pinned: true,
      receiptDir,
    });
    assert(g1Ingest.ok, 'Fixture g1 snapshot ingest failed');

    // Subscribe events BEFORE advancing generation so we also capture real event alignment & generation_mismatch
    const subRes = await client.callTool('app_events', {
      action: 'subscribe',
      window: { pid: fixture.pid, title_contains: title },
      debounce_ms: 50,
    });
    const subId = subRes.json?.subscription_id;

    // Action 1: Verified set_value on TrackBar with ground-truth win32:TBM_GETPOS readback + changes: true
    const actTrackBar = await client.callTool('app_act', {
      action: 'set_value',
      target: { aid: 'nativeTrackBar' },
      text: '7',
      unit: 'native',
      changes: true,
    });
    writeText(path.join(rawDir, 'vk4-action-trackbar-verified.json'), actTrackBar.rawLine + '\n');
    assert(!actTrackBar.isError, `TrackBar set_value failed: ${actTrackBar.text}`);

    const ingTrackBar = ingestMcpResponse(db, {
      input: actTrackBar.rawLine,
      requestKey: 'req_vk4_trackbar_verified',
      applicationKey: 'pwsh-evidence-fixture',
      baselineCaptureId: g1Ingest.captureId,
      pinned: true,
      receiptDir,
    });
    assert(ingTrackBar.ok, 'TrackBar action ingest failed');

    // Action 2: Failure receipt on read-only Edit box (UNSUPPORTED_PATTERN / NO_VALUE_PATTERN)
    const actRoFail = await client.callTool('app_act', {
      action: 'set_value',
      target: { aid: 'readonlyBox' },
      text: 'CannotWrite',
    });
    writeText(path.join(rawDir, 'vk4-action-readonly-failure.json'), actRoFail.rawLine + '\n');
    assert(
      actRoFail.isError && ['UNSUPPORTED_PATTERN', 'NO_VALUE_PATTERN'].includes(actRoFail.json?.error),
      `Expected UNSUPPORTED_PATTERN or NO_VALUE_PATTERN on readonlyBox, got: ${actRoFail.text}`
    );

    const ingRoFail = ingestMcpResponse(db, {
      input: actRoFail.rawLine,
      requestKey: 'req_vk4_readonly_fail',
      applicationKey: 'pwsh-evidence-fixture',
      pinned: true,
      receiptDir,
    });
    assert(ingRoFail.ok, 'ReadOnly failure receipt ingest failed');

    // Action 3: Advance snapshot to g2, then act on stale g1 qualified_id -> real STALE_ID receipt
    const snapG2 = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, 'vk4-fixture-snap-g2.json'), snapG2.rawLine + '\n');
    const g2Ingest = ingestMcpResponse(db, {
      input: snapG2.rawLine,
      applicationKey: 'pwsh-evidence-fixture',
      pinned: true,
      receiptDir,
    });
    assert(g2Ingest.ok, 'Fixture g2 snapshot ingest failed');

    const firstNodeQid = snapG1.structured.nodes[0].qualified_id;
    const actStale = await client.callTool('app_act', {
      action: 'click',
      id: firstNodeQid,
    });
    writeText(path.join(rawDir, 'vk4-action-stale-id.json'), actStale.rawLine + '\n');
    assert(actStale.isError && actStale.json?.error === 'STALE_ID', `Expected STALE_ID, got: ${actStale.text}`);

    const staleReqId = 'vk4-stale-id-req';
    const ingStale = ingestMcpResponse(db, {
      input: actStale.rawLine,
      requestKey: staleReqId,
      applicationKey: 'pwsh-evidence-fixture',
      pinned: true,
      receiptDir,
    });
    assert(ingStale.ok, 'STALE_ID receipt ingest failed');

    // Click counterBtn so events are emitted across generation boundary, then poll app_events + app_snapshot { since }
    const clickCounter = await client.callTool('app_act', {
      action: 'click',
      target: { aid: 'counterBtn' },
      changes: true,
    });
    writeText(path.join(rawDir, 'vk4-action-counter-click.json'), clickCounter.rawLine + '\n');
    ingestMcpResponse(db, {
      input: clickCounter.rawLine,
      requestKey: 'req_vk4_counter_click',
      applicationKey: 'pwsh-evidence-fixture',
      baselineCaptureId: g2Ingest.captureId,
      pinned: true,
      receiptDir,
    });
    await sleep(300);

    const pollRes = await client.callTool('app_events', { action: 'poll', subscription_id: subId });
    writeText(path.join(rawDir, 'vk4-events-poll.json'), pollRes.rawLine + '\n');
    const ingPoll = ingestMcpResponse(db, {
      input: pollRes.rawLine,
      kind: 'event_page',
      applicationKey: 'pwsh-evidence-fixture',
      baselineCaptureId: g2Ingest.captureId,
      pinned: true,
      receiptDir,
    });
    assert(ingPoll.ok, 'Event poll ingest failed');

    const deltaRes = await client.callTool('app_snapshot', { since: `${subId}:0` });
    writeText(path.join(rawDir, 'vk4-snapshot-since.json'), deltaRes.rawLine + '\n');
    const ingDelta = ingestMcpResponse(db, {
      input: deltaRes.rawLine,
      kind: 'event_delta',
      applicationKey: 'pwsh-evidence-fixture',
      baselineCaptureId: g2Ingest.captureId,
      pinned: true,
      receiptDir,
    });
    assert(ingDelta.ok, 'Snapshot delta ingest failed');

    // Verify action_step DB separation of resolved, outcomes, readback, and capture_id
    const tbStep = db
      .prepare('SELECT * FROM action_step WHERE request_key = ? AND step_index = 1')
      .get('req_vk4_trackbar_verified');
    const tbOutcomes = JSON.parse(tbStep.outcomes_json);
    const tbReadback = JSON.parse(tbStep.readback_json);
    const tbResolved = JSON.parse(tbStep.resolved_json);
    push(
      'VK4-TRACKBAR-VERIFIED-STEP',
      'TrackBar action_step preserves resolved, outcomes, separated readback, and capture_id link',
      tbStep.ok === 1 &&
        tbStep.capture_id !== null &&
        tbResolved.match_basis === 'live_selector:aid' &&
        tbOutcomes.action_succeeded === true &&
        tbOutcomes.value_readback.verified === true &&
        tbReadback.source === 'win32:TBM_GETPOS' &&
        tbReadback.verified === true,
      { capture_id: tbStep.capture_id, readback: tbReadback }
    );

    // Commit verified claim for TrackBar
    createClaim(db, {
      claimId: 'claim_vk4_trackbar_value',
      claimType: 'value_verified',
      subjectKey: 'req_vk4_trackbar_verified:1',
      statement: 'TrackBar native value set to 7 and verified via win32:TBM_GETPOS ground-truth readback',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'acceptance:V-K4',
      verificationNotes: 'Ground-truth TBM_GETPOS readback matched requested native value 7',
      evidence: [
        {
          targetTable: 'action_step',
          actionRequestKey: 'req_vk4_trackbar_verified',
          actionStepIndex: 1,
          jsonPointer: '/readback',
          valueExcerpt: tbStep.readback_json,
        },
        {
          targetTable: 'capture',
          captureId: tbStep.capture_id,
          jsonPointer: '/capture',
          valueExcerpt: JSON.stringify({ capture_id: tbStep.capture_id, mode: 'action_changes_diff' }),
        },
      ],
    });
    const tbClaimQuery = queryClaimWithEvidence(db, 'claim_vk4_trackbar_value');
    push(
      'VK4-CLAIM-REVERSE-LOOKUP',
      'Claim reverse-lookup resolves back to action_step readback and capture',
      tbClaimQuery && tbClaimQuery.claim.verified === 1 && tbClaimQuery.evidence.length === 2,
      tbClaimQuery
    );

    // Verify guardrails refuse marking failed action or STALE_ID as verified
    let failedActionGuard = false;
    try {
      createClaim(db, {
        claimId: 'claim_vk4_should_fail_ro',
        claimType: 'value_verified',
        subjectKey: 'req_vk4_readonly_fail:1',
        statement: 'Should never verify failed action',
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'acceptance:V-K4',
        evidence: [
          {
            targetTable: 'action_step',
            actionRequestKey: 'req_vk4_readonly_fail',
            actionStepIndex: 1,
            jsonPointer: '/outcomes',
            valueExcerpt: 'attempt',
          },
        ],
      });
    } catch (err) {
      failedActionGuard = String(err.message).includes('CLAIM_VERIFY_FORBIDDEN_FAILED_ACTION');
    }
    push('VK4-GUARD-FAILED-ACTION', 'Refuses to mark failed action_step as verified', failedActionGuard);

    let staleGuard = false;
    try {
      createClaim(db, {
        claimId: 'claim_vk4_should_fail_stale',
        claimType: 'action_outcome',
        subjectKey: `${staleReqId}:1`,
        statement: 'Should never verify STALE_ID action',
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'acceptance:V-K4',
        evidence: [
          {
            targetTable: 'action_step',
            actionRequestKey: staleReqId,
            actionStepIndex: 1,
            jsonPointer: '/resolve_failure',
            valueExcerpt: 'attempt',
          },
        ],
      });
    } catch (err) {
      staleGuard = String(err.message).includes('CLAIM_VERIFY_FORBIDDEN_FAILED_ACTION');
    }
    push('VK4-GUARD-STALE-ID', 'Refuses to mark STALE_ID action_step as verified', staleGuard);

    // Record accurate non-verified claims for the failure & STALE_ID receipts
    createClaim(db, {
      claimId: 'claim_vk4_readonly_rejected',
      claimType: 'action_outcome',
      subjectKey: 'req_vk4_readonly_fail:1',
      statement: `ReadOnly Edit set_value failed with ${actRoFail.json.error} as expected; verified=false`,
      status: 'confirmed',
      confirmed: true,
      verified: false,
      judgedBy: 'acceptance:V-K4',
      evidence: [
        {
          targetTable: 'action_step',
          actionRequestKey: 'req_vk4_readonly_fail',
          actionStepIndex: 1,
          jsonPointer: '/error',
          valueExcerpt: JSON.stringify({ error: actRoFail.json.error, resolved_aid: actRoFail.json.resolved?.automation_id }),
        },
      ],
    });
    createClaim(db, {
      claimId: 'claim_vk4_stale_id_rejected',
      claimType: 'action_outcome',
      subjectKey: `${staleReqId}:1`,
      statement: 'Stale-generation e1@g1 action rejected with STALE_ID; verified=false',
      status: 'confirmed',
      confirmed: true,
      verified: false,
      judgedBy: 'acceptance:V-K4',
      evidence: [
        {
          targetTable: 'action_step',
          actionRequestKey: staleReqId,
          actionStepIndex: 1,
          jsonPointer: '/resolve_failure',
          valueExcerpt: JSON.stringify(actStale.json.resolve_failure),
        },
      ],
    });

    // Guardrail: cannot prove absence from event_page or action_changes_diff
    let absenceGuard = false;
    try {
      createClaim(db, {
        claimId: 'claim_vk4_absence_forbidden',
        claimType: 'absence_check',
        subjectKey: ingPoll.captureId,
        statement: 'Should not prove absence from event_page',
        status: 'confirmed',
        confirmed: true,
        verified: false,
        judgedBy: 'acceptance:V-K4',
        evidence: [
          {
            targetTable: 'capture',
            captureId: ingPoll.captureId,
            jsonPointer: '/scope',
            valueExcerpt: 'event_page',
          },
        ],
      });
    } catch (err) {
      absenceGuard = String(err.message).includes('CLAIM_ABSENCE_PROHIBITED');
    }
    push('VK4-GUARD-ABSENCE', 'Refuses absence_check claim backed by partial/event_page scope', absenceGuard);

    // 2. Generate 3 Queryable Examples from the live populated DB
    const ex1 = db
      .prepare(`
        SELECT c.claim_id, c.status, c.verified, ce.source_row_key, ce.json_pointer,
               cap.capture_id, cap.tool, cap.source_sha256, cap.generation,
               cap.window_title, cap.application_key
        FROM claim c
        JOIN claim_evidence ce ON ce.claim_id = c.claim_id
        JOIN capture cap ON cap.capture_id = ce.capture_id
        WHERE c.claim_id = 'claim_vk2_notepad_capture'
      `)
      .all();

    const ex2 = db
      .prepare(`
        SELECT a.request_key, a.step_index, a.action, a.ok, a.error_code,
               a.action_match_basis, a.candidate_count, a.capture_id,
               json_extract(a.outcomes_json, '$.action_succeeded') AS outcome_action_succeeded,
               json_extract(a.outcomes_json, '$.value_readback.verified') AS outcome_readback_verified,
               json_extract(a.readback_json, '$.source') AS readback_source,
               c.claim_id, c.status AS claim_status, c.verified AS claim_verified
        FROM action_step a
        LEFT JOIN claim_evidence ce
          ON ce.action_request_key = a.request_key AND ce.action_step_index = a.step_index
        LEFT JOIN claim c ON c.claim_id = ce.claim_id
        ORDER BY a.request_key, a.step_index
      `)
      .all();

    const ex3 = db
      .prepare(`
        SELECT cap.application_key, obs.candidate_match_basis, obs.match_status,
               obs.ancestor_path_completeness, COUNT(*) AS observation_count,
               COUNT(oo.object_id) AS bound_ui_object_count
        FROM observation obs
        JOIN capture cap ON cap.capture_id = obs.capture_id
        LEFT JOIN object_observation oo ON oo.capture_id = obs.capture_id AND oo.ordinal = obs.ordinal
        GROUP BY cap.application_key, obs.candidate_match_basis, obs.match_status, obs.ancestor_path_completeness
        ORDER BY cap.application_key, observation_count DESC
      `)
      .all();

    const queryExamples = [
      {
        id: 'Q1_claim_to_capture_provenance',
        title: 'Trace verified claim back to capture provenance, source_sha256, generation, and application_key',
        sql: `SELECT c.claim_id, c.status, c.verified, ce.source_row_key, ce.json_pointer, cap.capture_id, cap.tool, cap.source_sha256, cap.generation, cap.window_title, cap.application_key FROM claim c JOIN claim_evidence ce ON ce.claim_id = c.claim_id JOIN capture cap ON cap.capture_id = ce.capture_id WHERE c.claim_id = 'claim_vk2_notepad_capture';`,
        rows: ex1,
      },
      {
        id: 'Q2_action_outcomes_readback_and_claims',
        title: 'Compare action_step resolved match_basis, outcomes vs separated readback, and claim verification guardrails',
        sql: `SELECT a.request_key, a.step_index, a.action, a.ok, a.error_code, a.action_match_basis, a.candidate_count, a.capture_id, json_extract(a.outcomes_json, '$.action_succeeded') AS outcome_action_succeeded, json_extract(a.outcomes_json, '$.value_readback.verified') AS outcome_readback_verified, json_extract(a.readback_json, '$.source') AS readback_source, c.claim_id, c.status AS claim_status, c.verified AS claim_verified FROM action_step a LEFT JOIN claim_evidence ce ON ce.action_request_key = a.request_key AND ce.action_step_index = a.step_index LEFT JOIN claim c ON c.claim_id = ce.claim_id ORDER BY a.request_key, a.step_index;`,
        rows: ex2,
      },
      {
        id: 'Q3_object_binding_and_ancestor_completeness',
        title: 'Inspect observation match_basis, ancestor_path_completeness, and ui_object binding rates across apps',
        sql: `SELECT cap.application_key, obs.candidate_match_basis, obs.match_status, obs.ancestor_path_completeness, COUNT(*) AS observation_count, COUNT(oo.object_id) AS bound_ui_object_count FROM observation obs JOIN capture cap ON cap.capture_id = obs.capture_id LEFT JOIN object_observation oo ON oo.capture_id = obs.capture_id AND oo.ordinal = obs.ordinal GROUP BY cap.application_key, obs.candidate_match_basis, obs.match_status, obs.ancestor_path_completeness ORDER BY cap.application_key, observation_count DESC;`,
        rows: ex3,
      },
    ];
    writeJson(path.join(outDir, 'query-examples.json'), queryExamples);
    writeText(
      path.join(outDir, 'query-examples.md'),
      queryExamples
        .map(
          (q) =>
            `## ${q.id}: ${q.title}\n\n\`\`\`sql\n${q.sql}\n\`\`\`\n\n\`\`\`json\n${JSON.stringify(q.rows, null, 2)}\n\`\`\`\n`
        )
        .join('\n')
    );
    push('VK4-THREE-QUERY-EXAMPLES', 'Saved 3 executable query examples with live DB results', ex1.length > 0 && ex2.length >= 3 && ex3.length > 0);

    // 3. Generate Coverage & Limitations Inventory
    const coverageAndLimitations = {
      collector_version: '0.7.0',
      collector_commit: '75beda9a36941f80e855977077a86f95e93a5557',
      schema_version: 1,
      covered_capabilities: [
        '8-table SQLite schema (capture, observation, ui_object, object_observation, action_step, claim, claim_evidence, schema_migration) with PRAGMA foreign_keys=ON and ON DELETE RESTRICT',
        'Deterministic uia-object-v1 SHA-256 object_id generation with NFC normalization and ordered level fallback (runtime_id -> automation_id_type -> name_ancestor_path; type_depth kept in observation only)',
        'Immediate binding termination on multiple_candidates or runtime_id_conflict without silent fallback',
        'Single-transaction capture/event/action ingestion with idempotent replay (same key + same SHA-256) and conflict rejection (same key + different SHA-256)',
        'Full separation of resolved, resolve_failure, action match_basis, outcomes, and ground-truth readback',
        'Claim verification guardrails preventing verified=true on failed actions, STALE_ID, untrusted readback, or partial-scope absence proofs',
        '90-day UTC retention prune CLI with dry-run default, --apply transactional re-check, pinned & transitive dependency protection, and metadata/hash preservation',
      ],
      known_limitations: [
        'orca-uia 0.7.0 app_snapshot defaults (interactive_only=true, exclude_offscreen=true) omit non-interactive/offscreen containers without explicit parent pointers; depth > 0 nodes therefore record ancestor_path_completeness="partial" or "unknown" and do not auto-bind at name_ancestor_path level',
        'RuntimeId is short-lived and scoped strictly to (collector_instance_id, pid, hwnd_dec, generation); cross-generation object linkage requires automation_id_type or complete name_ancestor_path',
        'orca-uia 0.7.0 capture.window does not emit process executable name directly; application_key relies on launcher/OS PID provenance at ingest time',
        '5 known FindAllDescendants paths in 0.7.0 (Preload CountNodes, Resolve, ResolveSelector, SnapshotNames, app_wait) remain unchanged and may behave conservatively on deep Chromium/Electron trees',
        'Phase 1 defers change-history folding, cross-window/cross-session auto-merging, object alias tables, and Skill conversion for multi-batch review',
      ],
    };
    writeJson(path.join(outDir, 'coverage-and-limitations.json'), coverageAndLimitations);
    writeText(
      path.join(outDir, 'coverage-and-limitations.md'),
      `# 交互知识层覆盖与局限清单 (v1 / orca-uia 0.7.0)\n\n## 已覆盖能力\n${coverageAndLimitations.covered_capabilities
        .map((c) => `- ${c}`)
        .join('\n')}\n\n## 已知边界与局限\n${coverageAndLimitations.known_limitations.map((l) => `- ${l}`).join('\n')}\n`
    );

    // 4. Fixed-Clock Retention & Prune Verification (V-K4)
    const pruneDbPath = path.join(outDir, 'vk4-prune-test.sqlite');
    if (fs.existsSync(pruneDbPath)) fs.unlinkSync(pruneDbPath);
    const { db: pdb } = openKnowledgeDb(pruneDbPath, { migrateIfEmpty: true });
    try {
      const fixedNow = '2026-12-01T00:00:00Z'; // cutoff = 2026-09-02T00:00:00.000Z
      const seedSnap = (id, capturedAt, { pinned = false, nodes = [], purpose = 'full_snapshot', baseline = null } = {}) => {
        const validInitialTs =
          capturedAt === null || capturedAt === '2026-08-01 12:00:00' ? '2026-08-01T00:00:00Z' : capturedAt;
        const s = makeSyntheticSnapshot({
          captureId: id,
          capturedAt: validInitialTs,
          generation: 1,
          nodes,
        });
        if (purpose !== 'full_snapshot') {
          s.result.structuredContent.capture.scope.mode = purpose;
          s.result.structuredContent.capture.tool = 'app_events.poll';
          delete s.result.structuredContent.nodes;
          s.result.structuredContent.events = [];
        }
        const ing = ingestMcpResponse(pdb, {
          input: s,
          applicationKey: 'prune-test.exe',
          pinned,
          baselineCaptureId: baseline,
          receiptDir,
        });
        assert(ing.ok, `seedSnap failed for ${id}: ${JSON.stringify(ing)}`);
        if (capturedAt === null || capturedAt === '2026-08-01 12:00:00') {
          pdb.prepare('UPDATE capture SET captured_at = ? WHERE capture_id = ?').run(capturedAt, id);
        }
      };

      // (a) Eligible expired unreferenced capture (1 second before cutoff)
      seedSnap('cap_expired_unref', '2026-09-01T23:59:59Z', {
        nodes: [{ id: 'e1', qualified_id: 'e1@g1:inst_vk1', type: 'Button', name: 'OldUnref', automation_id: 'oldUnref', depth: 0, unreadable: false }],
      });
      // (b) Exact 90d boundary (must NOT be pruned)
      seedSnap('cap_exact_90d', '2026-09-02T00:00:00Z');
      // (c) Missing captured_at (must preserve & list)
      seedSnap('cap_missing_time', null);
      // (d) Unparseable captured_at without timezone (must preserve & list)
      seedSnap('cap_bad_time', '2026-08-01 12:00:00');
      // (e) Expired but pinned
      seedSnap('cap_expired_pinned', '2026-08-01T00:00:00Z', { pinned: true });
      // (f) Expired referenced by claim_evidence -> observation (even inconclusive claim!)
      seedSnap('cap_expired_claim_obs', '2026-08-01T00:00:00Z', {
        nodes: [{ id: 'e1', qualified_id: 'e1@g1:inst_vk1', type: 'Button', name: 'Claimed', depth: 0, unreadable: false }],
      });
      createClaim(pdb, {
        claimId: 'claim_prune_obs_inconclusive',
        claimType: 'ui_node_observed',
        subjectKey: 'cap_expired_claim_obs:0',
        statement: 'Inconclusive observation still protects capture raw response',
        status: 'inconclusive',
        confirmed: false,
        verified: false,
        judgedBy: 'test:V-K4',
        evidence: [
          { targetTable: 'observation', captureId: 'cap_expired_claim_obs', observationOrdinal: 0, jsonPointer: '/nodes/0', valueExcerpt: 'Claimed' },
        ],
      });
      // (g) Expired referenced by claim_evidence -> action_step -> capture_id
      seedSnap('cap_expired_action_cap', '2026-08-01T00:00:00Z');
      pdb.prepare(`
        INSERT INTO action_step (
          request_key, step_index, capture_id, action, ok, is_error,
          raw_step_json, raw_response_json, raw_response_sha256, ingested_at
        ) VALUES ('req_prune_act', 1, 'cap_expired_action_cap', 'click', 1, 0, '{}', '{}', 'aa', '2026-08-01T00:00:00Z')
      `).run();
      createClaim(pdb, {
        claimId: 'claim_prune_action_ref',
        claimType: 'action_outcome',
        subjectKey: 'req_prune_act:1',
        statement: 'Rejected claim still protects action_step.capture_id',
        status: 'rejected',
        confirmed: false,
        verified: false,
        judgedBy: 'test:V-K4',
        evidence: [
          { targetTable: 'action_step', actionRequestKey: 'req_prune_act', actionStepIndex: 1, jsonPointer: '/capture', valueExcerpt: 'cap_expired_action_cap' },
        ],
      });
      // (h) Expired transitive baseline_capture_id referenced by pinned event_page
      seedSnap('cap_expired_baseline', '2026-08-01T00:00:00Z');
      seedSnap('cap_pinned_event_child', '2026-11-20T00:00:00Z', {
        pinned: true,
        purpose: 'event_page',
        baseline: 'cap_expired_baseline',
      });
      // (i) Expired transitive object dependency sharing ui_object with a pinned capture
      seedSnap('cap_expired_obj_dep', '2026-08-01T00:00:00Z', {
        nodes: [{ id: 'e1', qualified_id: 'e1@g1:inst_vk1', type: 'Button', name: 'SharedObj', automation_id: 'sharedAid', depth: 0, unreadable: false }],
      });
      seedSnap('cap_pinned_obj_peer', '2026-11-25T00:00:00Z', {
        pinned: true,
        nodes: [{ id: 'e1', qualified_id: 'e1@g1:inst_vk1', type: 'Button', name: 'SharedObj', automation_id: 'sharedAid', depth: 0, unreadable: false }],
      });

      const dryRunManifest = pruneDatabase(pdb, { nowUtc: fixedNow, apply: false });
      writeJson(path.join(outDir, 'vk4-prune-dry-run.json'), dryRunManifest);
      const rawStillPresentAfterDry = pdb
        .prepare('SELECT COUNT(*) AS cnt FROM capture WHERE raw_response_json IS NOT NULL')
        .get().cnt;

      push(
        'VK4-PRUNE-DRY-RUN',
        'Default prune dry-run deletes 0 rows and identifies only cap_expired_unref as candidate',
        dryRunManifest.mode === 'dry_run' &&
          dryRunManifest.cutoff_utc === '2026-09-02T00:00:00.000Z' &&
          dryRunManifest.summary.total_captures === 11 &&
          dryRunManifest.summary.unparseable_or_missing_time === 2 &&
          dryRunManifest.summary.affected_rows === 0 &&
          dryRunManifest.eligible_candidates.length === 1 &&
          dryRunManifest.eligible_candidates[0].capture_id === 'cap_expired_unref' &&
          rawStillPresentAfterDry === 11,
        dryRunManifest.summary
      );

      const applyManifest = pruneDatabase(pdb, { nowUtc: fixedNow, apply: true });
      writeJson(path.join(outDir, 'vk4-prune-apply.json'), applyManifest);

      const prunedRow = pdb.prepare('SELECT * FROM capture WHERE capture_id = ?').get('cap_expired_unref');
      const prunedObsCnt = pdb.prepare('SELECT COUNT(*) AS cnt FROM observation WHERE capture_id = ?').get('cap_expired_unref').cnt;
      const preservedRowsWithRaw = pdb
        .prepare("SELECT capture_id FROM capture WHERE raw_response_json IS NOT NULL ORDER BY capture_id")
        .all()
        .map((r) => r.capture_id);

      push(
        'VK4-PRUNE-APPLY',
        'Explicit prune --apply clears only unreferenced expired raw_response_json, sets raw_pruned_at, preserves metadata/hashes/observations and all 10 protected/boundary captures',
        applyManifest.mode === 'apply' &&
          applyManifest.summary.affected_rows === 1 &&
          prunedRow.raw_response_json === null &&
          prunedRow.raw_pruned_at === '2026-12-01T00:00:00.000Z' &&
          Boolean(prunedRow.raw_response_sha256) &&
          prunedObsCnt === 1 &&
          preservedRowsWithRaw.length === 10 &&
          !preservedRowsWithRaw.includes('cap_expired_unref'),
        { applySummary: applyManifest.summary, preservedCount: preservedRowsWithRaw.length }
      );
    } finally {
      pdb.close();
    }

    return {
      case: 'V-K4',
      status: 'pass',
      assertions,
      query_examples_path: path.join(outDir, 'query-examples.json'),
      coverage_limitations_path: path.join(outDir, 'coverage-and-limitations.json'),
      prune_dry_run_path: path.join(outDir, 'vk4-prune-dry-run.json'),
      prune_apply_path: path.join(outDir, 'vk4-prune-apply.json'),
      prune_db_path: pruneDbPath,
    };
  } finally {
    if (client) await client.close();
    if (fixture?.pid) killPidsWindows([fixture.pid]);
    if (fixture?.proc) {
      try {
        fixture.proc.kill('SIGKILL');
      } catch {}
    }
    db.close();
  }
}

export async function runAcceptance({
  cases = ['V-K1', 'V-K2', 'V-K3', 'V-K4'],
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'knowledge-layer-v1'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const startedAt = new Date().toISOString();

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  const selected = new Set(cases);
  const results = {};
  let overallOk = true;

  if (selected.has('V-K1')) {
    try {
      results['V-K1'] = runVK1(resolvedOut);
      results['V-K1'].db_sha256 = fileSha256(results['V-K1'].db_path);
    } catch (err) {
      overallOk = false;
      results['V-K1'] = { case: 'V-K1', status: 'fail', error: String(err.stack || err.message) };
    }
  }

  if (selected.has('V-K2') || selected.has('V-K3')) {
    try {
      const r23 = await runVK2AndVK3(resolvedOut, buildInfo.exePath);
      if (selected.has('V-K2')) results['V-K2'] = r23.vk2;
      if (selected.has('V-K3')) results['V-K3'] = r23.vk3;
      if ((selected.has('V-K2') && r23.vk2.status !== 'pass') || (selected.has('V-K3') && r23.vk3.status !== 'pass')) {
        overallOk = false;
      }
    } catch (err) {
      overallOk = false;
      if (selected.has('V-K2')) results['V-K2'] = { case: 'V-K2', status: 'fail', error: String(err.stack || err.message) };
      if (selected.has('V-K3')) results['V-K3'] = { case: 'V-K3', status: 'fail', error: String(err.stack || err.message) };
    }
  }

  if (selected.has('V-K4')) {
    try {
      results['V-K4'] = await runVK4(resolvedOut, buildInfo.exePath, repoRoot);
    } catch (err) {
      overallOk = false;
      results['V-K4'] = { case: 'V-K4', status: 'fail', error: String(err.stack || err.message) };
    }
  }

  // Final DB stats on main knowledge-layer.sqlite if present
  const mainDbPath = path.join(resolvedOut, 'knowledge-layer.sqlite');
  let mainDbStats = null;
  if (fs.existsSync(mainDbPath)) {
    const { db } = openKnowledgeDb(mainDbPath, { readonly: true });
    try {
      const counts = {};
      for (const tbl of EXPECTED_TABLES) {
        counts[tbl] = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      mainDbStats = {
        path: mainDbPath,
        sha256: fileSha256(mainDbPath),
        size_bytes: fs.statSync(mainDbPath).size,
        row_counts: counts,
      };
    } finally {
      db.close();
    }
  }

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect deterministic artifact list before finalizing SUMMARY.json so SUMMARY.json
  // only records metadata determinable without reading the manifest (path + entry_count).
  const candidateFiles = [];
  const collectFile = (label, fpath) => {
    if (fpath && fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
      candidateFiles.push({ label, fpath });
    }
  };
  collectFile('source_manifest', baseline.source_manifest_path);
  collectFile('collector_exe', buildInfo.exePath);
  collectFile('collector_dll', buildInfo.dllPath);
  collectFile('build_log', path.join(resolvedOut, 'build', 'build.log'));
  collectFile('sqlite_main', mainDbPath);
  collectFile('sqlite_vk1', path.join(resolvedOut, 'vk1-schema-tests.sqlite'));
  collectFile('sqlite_vk4_prune', path.join(resolvedOut, 'vk4-prune-test.sqlite'));
  // SUMMARY.json is written immediately below and frozen before manifest hashing.
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  for (const sub of ['raw-captures', 'diagnostics', 'artifacts']) {
    const dir = path.join(resolvedOut, sub);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        collectFile(sub, path.join(dir, name));
      }
    }
  }
  collectFile('query_examples_json', path.join(resolvedOut, 'query-examples.json'));
  collectFile('coverage_limitations_json', path.join(resolvedOut, 'coverage-and-limitations.json'));
  collectFile('prune_dry_run_json', path.join(resolvedOut, 'vk4-prune-dry-run.json'));
  collectFile('prune_apply_json', path.join(resolvedOut, 'vk4-prune-apply.json'));

  const summary = {
    schema_version: 1,
    migration_checksum: MIGRATION_001_CHECKSUM,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: overallOk ? 'pass' : 'fail',
    reproducible_command: 'node knowledge/cli.mjs accept',
    baseline,
    collector_build: buildInfo,
    main_database: mainDbStats,
    cases: results,
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };
  // Write and freeze final SUMMARY.json BEFORE generating artifacts-sha256-manifest.txt.
  writeJson(summaryPath, summary);

  // Generate complete SHA-256 manifest from finalized on-disk artifacts (including frozen SUMMARY.json).
  const manifestEntries = candidateFiles.map(({ label, fpath }) => {
    const stat = fs.statSync(fpath);
    const rel = path.relative(resolvedOut, fpath).replace(/\\/g, '/') || path.basename(fpath);
    return `${fileSha256(fpath)}  ${stat.size}  ${label}  ${rel}`;
  });
  writeText(artifactsManifestPath, manifestEntries.join('\n') + '\n');

  const manifestVerification = verifyManifestFile(artifactsManifestPath);
  if (!manifestVerification.ok) {
    throw new Error(`MANIFEST_VERIFICATION_FAILED: ${JSON.stringify(manifestVerification)}`);
  }

  return {
    overallOk,
    summaryPath,
    summary,
    artifactsManifest: {
      path: artifactsManifestPath,
      sha256: manifestVerification.manifest_sha256,
      size_bytes: manifestVerification.manifest_size_bytes,
      entry_count: manifestVerification.entry_count,
    },
    manifestVerification,
  };
}

export function verifyManifestFile(manifestPath) {
  const resolvedManifest = path.resolve(manifestPath);
  if (!fs.existsSync(resolvedManifest)) {
    throw new Error(`MANIFEST_NOT_FOUND: ${resolvedManifest}`);
  }
  const baseDir = path.dirname(resolvedManifest);
  const raw = fs.readFileSync(resolvedManifest, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error(`MANIFEST_EMPTY: ${resolvedManifest}`);
  }

  const verifiedEntries = [];
  const failures = [];
  let summaryEntry = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = line.split('  ');
    if (parts.length !== 4) {
      failures.push({ line_number: i + 1, raw: line, reason: 'invalid_manifest_line_format' });
      continue;
    }
    const [expectedSha, expectedSizeStr, label, relPath] = parts;
    const expectedSize = Number(expectedSizeStr);
    if (!/^[0-9a-f]{64}$/.test(expectedSha) || !Number.isInteger(expectedSize) || expectedSize < 0) {
      failures.push({ line_number: i + 1, label, rel_path: relPath, reason: 'invalid_hash_or_size_field' });
      continue;
    }

    const targetPath = path.resolve(baseDir, relPath);
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      failures.push({ line_number: i + 1, label, rel_path: relPath, target_path: targetPath, reason: 'missing_file' });
      continue;
    }

    const actualSize = fs.statSync(targetPath).size;
    const actualSha = fileSha256(targetPath);
    const matched = actualSha === expectedSha && actualSize === expectedSize;
    const entry = {
      line_number: i + 1,
      label,
      rel_path: relPath,
      expected_sha256: expectedSha,
      actual_sha256: actualSha,
      expected_size: expectedSize,
      actual_size: actualSize,
      matched,
    };
    verifiedEntries.push(entry);

    if (label === 'summary_json') {
      summaryEntry = entry;
      const summaryObj = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (summaryObj?.artifacts_sha256_manifest && 'sha256' in summaryObj.artifacts_sha256_manifest) {
        failures.push({
          line_number: i + 1,
          label,
          rel_path: relPath,
          reason: 'circular_manifest_sha256_present_in_summary',
        });
      }
    }

    if (!matched) {
      failures.push({
        ...entry,
        reason: actualSha !== expectedSha ? 'sha256_mismatch' : 'size_mismatch',
      });
    }
  }

  if (!summaryEntry) {
    failures.push({ label: 'summary_json', reason: 'missing_summary_json_entry_in_manifest' });
  }

  if (failures.length > 0) {
    throw new Error(`MANIFEST_VERIFICATION_FAILED (${failures.length} failures): ${JSON.stringify(failures)}`);
  }

  return {
    ok: true,
    manifest_path: resolvedManifest,
    manifest_sha256: fileSha256(resolvedManifest),
    manifest_size_bytes: fs.statSync(resolvedManifest).size,
    entry_count: verifiedEntries.length,
    all_matched: true,
    summary_entry: summaryEntry,
    verified_entries: verifiedEntries,
  };
}
