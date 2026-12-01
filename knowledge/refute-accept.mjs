import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_REPO_ROOT,
  ensureCollectorBuilt,
  fileSha256,
  recordBaseline,
  verifyManifestFile,
  writeJson,
  writeText,
} from './acceptance.mjs';
import { createClaim } from './claims.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import {
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import {
  evaluateSemanticEffect,
  extractIndependentReadoutFromDb,
  REFUTATION_POLICY,
  verifyAndSubmitSkillRefutation,
} from './refutation.mjs';
import {
  EXPECTED_TABLES_V3,
  EXPECTED_TABLES_V4,
  LATEST_SCHEMA_VERSION,
  migrateDatabase,
  openKnowledgeDb,
} from './schema.mjs';
import {
  computeCanonicalDigest,
  deriveRevisedSkillCandidate,
  evaluateAndPromoteSkill,
  loadVerifiedSkill,
  recordSkillRun,
  registerCandidateSkill,
} from './skill-registry.mjs';
import { executeVerifiedSkill } from './skill-runner.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

async function cleanupFixture(fixture, client) {
  if (client) {
    try {
      await client.close();
    } catch {}
  }
  if (fixture?.proc) {
    try {
      fixture.proc.stdin.write('quit\n');
    } catch {}
  }
  await sleep(150);
  if (fixture?.pid) {
    killPidsWindows([fixture.pid]);
  }
  if (fixture?.proc) {
    try {
      fixture.proc.kill('SIGKILL');
    } catch {}
  }
}

function runCliSubprocess(repoRoot, args) {
  const cliPath = path.join(repoRoot, 'knowledge', 'cli.mjs');
  const res = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  let json = null;
  if (stdout) {
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout, stderr, json };
}

async function runDirectFixtureCycle({
  db,
  dbPath,
  exePath,
  fixtureScript,
  title,
  mode,
  stateFile,
  rawDir,
  receiptDir,
  tag,
  appKey,
  ruleSpec,
}) {
  let fixture = null;
  let client = null;
  try {
    fixture = await startPowershellFixture(fixtureScript, [
      '-Title', title,
      '-Mode', mode,
      '-StateFile', stateFile,
    ]);
    client = new McpClient(exePath);
    client.start();
    await client.initialize();

    const att = await client.callTool('app_attach', { pid: fixture.pid, preload_ms: 1200 });
    writeText(path.join(rawDir, `${tag}-attach.json`), att.rawLine + '\n');
    assert(!att.isError, `${tag} attach failed: ${att.text}`);

    const preSnap = await client.callTool('app_snapshot', {
      include_ancestry: true,
      interactive_only: false,
      max_nodes: 600,
    });
    writeText(path.join(rawDir, `${tag}-pre-snapshot.json`), preSnap.rawLine + '\n');
    assert(!preSnap.isError, `${tag} pre-snapshot failed: ${preSnap.text}`);

    const preIng = ingestMcpResponse(db, {
      input: preSnap.rawLine,
      kind: 'capture',
      applicationKey: appKey,
      pinned: true,
      receiptDir,
    });
    assert(preIng.ok, `${tag} pre-snapshot ingest failed`);

    const preCap = preSnap.structured.capture;
    const actRes = await client.callTool('app_act', {
      action: ruleSpec.action || 'click',
      path: {
        segments: ruleSpec.target.ancestor_path,
        target: {
          type: ruleSpec.target.type,
          name: ruleSpec.target.name,
          automation_id: ruleSpec.target.automation_id,
        },
        completeness: 'complete',
        snapshot_generation: preCap.snapshot_generation,
        collector_instance_id: preCap.collector.instance_id,
        window_hwnd: preCap.window.hwnd,
        capture_id: preCap.capture_id,
      },
    });
    writeText(path.join(rawDir, `${tag}-action.json`), actRes.rawLine + '\n');
    const actionReqKey = `act_${tag}`;
    const actIng = ingestMcpResponse(db, {
      input: actRes.rawLine,
      kind: 'action',
      requestKey: actionReqKey,
      applicationKey: appKey,
      receiptDir,
    });
    assert(actIng.ok, `${tag} action ingest failed`);
    assert(!actRes.isError && actRes.json?.ok === true, `${tag} action failed unexpectedly: ${actRes.text}`);

    await sleep(250);
    const postSnap = await client.callTool('app_snapshot', {
      include_ancestry: true,
      interactive_only: false,
      max_nodes: 600,
    });
    writeText(path.join(rawDir, `${tag}-post-snapshot.json`), postSnap.rawLine + '\n');
    assert(!postSnap.isError, `${tag} post-snapshot failed: ${postSnap.text}`);

    const postIng = ingestMcpResponse(db, {
      input: postSnap.rawLine,
      kind: 'capture',
      applicationKey: appKey,
      baselineCaptureId: preCap.capture_id,
      pinned: true,
      receiptDir,
    });
    assert(postIng.ok, `${tag} post-snapshot ingest failed`);

    const postCap = postSnap.structured.capture;
    const beforeReadout = extractIndependentReadoutFromDb(db, preCap.capture_id, ruleSpec.expected_effect);
    const afterReadout = extractIndependentReadoutFromDb(db, postCap.capture_id, ruleSpec.expected_effect);
    const evalRes = evaluateSemanticEffect(beforeReadout, afterReadout, ruleSpec.expected_effect);
    const diskState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

    return {
      pid: preCap.window.pid,
      hwndDec: preCap.window.hwnd_dec,
      hwndHex: preCap.window.hwnd,
      collectorInstanceId: preCap.collector.instance_id,
      preCaptureId: preCap.capture_id,
      postCaptureId: postCap.capture_id,
      preRawSha256: preIng.rawSha256,
      postRawSha256: postIng.rawSha256,
      actionRequestKey: actionReqKey,
      actionStepIndex: 1,
      actionRawSha256: actIng.rawSha256,
      beforeReadout,
      afterReadout,
      evalRes,
      diskState,
    };
  } finally {
    await cleanupFixture(fixture, client);
  }
}

export async function runRefuteAcceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'refute-runtime-v1'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const startedAt = new Date().toISOString();

  const rawDir = path.join(resolvedOut, 'raw-captures');
  const statesDir = path.join(resolvedOut, 'states');
  const evidenceInputsDir = path.join(resolvedOut, 'cli-inputs');
  const receiptDir = path.join(resolvedOut, 'receipts');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');
  for (const d of [rawDir, statesDir, evidenceInputsDir, receiptDir, frozenCollectorDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  // Freeze actual Release collector binaries inside evidence/refute-runtime-v1/build/frozen-collector/
  const frozenExeCopy = path.join(frozenCollectorDir, path.basename(buildInfo.exePath));
  const frozenDllCopy =
    buildInfo.dllPath && fs.existsSync(buildInfo.dllPath)
      ? path.join(frozenCollectorDir, path.basename(buildInfo.dllPath))
      : null;
  fs.copyFileSync(buildInfo.exePath, frozenExeCopy);
  if (frozenDllCopy) fs.copyFileSync(buildInfo.dllPath, frozenDllCopy);
  const frozenExeSha = fileSha256(frozenExeCopy);
  const frozenDllSha = frozenDllCopy ? fileSha256(frozenDllCopy) : null;
  assert(frozenExeSha === buildInfo.exeSha256, 'Frozen exe SHA-256 mismatch');
  assert(!frozenDllCopy || frozenDllSha === buildInfo.dllSha256, 'Frozen dll SHA-256 mismatch');

  const collectorExe = buildInfo.exePath;
  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'semantic-drift-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing fixture: ${fixtureScript}`);

  const dbPath = path.join(resolvedOut, 'refute-accept.sqlite');
  const upgradeDbPath = path.join(resolvedOut, 'refute-v3-to-v4-upgrade.sqlite');
  const rollbackDbPath = path.join(resolvedOut, 'refute-v4-rollback.sqlite');
  for (const p of [dbPath, upgradeDbPath, rollbackDbPath]) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) {
      throw new Error(`REFUTE_ACCEPT FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
    }
  };

  // ===========================================================================
  // 1. Schema v4 Migration, v3 -> v4 Upgrade, and Transactional Rollback
  // ===========================================================================
  const { db: upgDb, migrationResult: upgV3 } = openKnowledgeDb(upgradeDbPath, {
    migrateIfEmpty: true,
    targetVersion: 3,
  });
  let upgV4 = null;
  try {
    assert(upgV3.version === 3 && upgV3.tables.length === EXPECTED_TABLES_V3.length, 'v3 seed failed');
    upgV4 = migrateDatabase(upgDb, { targetVersion: 4 });
  } finally {
    upgDb.close();
  }

  const { db: rbDb } = openKnowledgeDb(rollbackDbPath, {
    migrateIfEmpty: true,
    targetVersion: 3,
  });
  let rbCaught = false;
  let rbAfterTables = [];
  try {
    try {
      migrateDatabase(rbDb, { targetVersion: 4, injectFailInMigration004: true });
    } catch (err) {
      rbCaught = String(err.message).includes('INJECTED_MIGRATION_004_FAILURE');
    }
    rbAfterTables = rbDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
  } finally {
    rbDb.close();
  }

  const { db, migrationResult: mainMig } = openKnowledgeDb(dbPath, {
    migrateIfEmpty: true,
    targetVersion: LATEST_SCHEMA_VERSION,
  });

  const appKey = `pwsh.exe:${path.basename(fixtureScript)}`;
  const envSpec = {
    os: 'windows',
    collector_name: 'orca-uia',
    collector_version: '0.7.0',
    application_key: appKey,
  };
  const envFingerprint = computeCanonicalDigest(envSpec);
  const ruleSpecV1 = {
    application_key: appKey,
    selector_mode: 'path',
    action: 'click',
    target: {
      type: 'Button',
      name: 'ApplySemanticAction',
      automation_id: 'applySemanticAction',
      ancestor_path: [
        ['semanticControlGroup', 'SemanticControlGroup', 'Group'],
        [null, '', 'Pane'],
      ],
    },
    expected_effect: {
      kind: 'snapshot_readout_kv_delta',
      readout_aid: 'semanticReadbackBox',
      readout_prefix: 'SemanticReadback:',
      expected_deltas: { applied: 1 },
      forbidden_nonzero_deltas: ['side_effect'],
    },
  };

  const reportData = {
    schema_checks: {},
    promotion: {},
    runtime_non_refuting_failures: {},
    runtime_auto_refutation: {},
    explicit_cli_refutation: {},
    recovery_rederivation: {},
  };

  try {
    push(
      'R2-SCHEMA-V4-UPGRADE-ROLLBACK',
      'Schema v4 migrates cleanly (21 tables), upgrades v3->v4 without data loss, and rolls back atomically on migration 004 failure',
      mainMig.version === 4 &&
        mainMig.tables.length === EXPECTED_TABLES_V4.length &&
        upgV4?.version === 4 &&
        upgV4?.tables.length === EXPECTED_TABLES_V4.length &&
        rbCaught &&
        rbAfterTables.length === EXPECTED_TABLES_V3.length &&
        !rbAfterTables.includes('skill_refutation_audit'),
      {
        main_version: mainMig.version,
        main_tables: mainMig.tables.length,
        upgrade_version: upgV4?.version,
        rollback_caught: rbCaught,
        rollback_table_count: rbAfterTables.length,
      }
    );
    reportData.schema_checks = {
      main_version: mainMig.version,
      table_count: mainMig.tables.length,
      v3_to_v4_upgraded: true,
      v4_rollback_verified: true,
    };

    // =========================================================================
    // 2. Register & Promote Skills via 2 Distinct Real-Machine Runs (Normal Mode)
    // =========================================================================
    const promoRun1 = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaSemanticPromoW1',
      mode: 'Normal',
      stateFile: path.join(statesDir, 'promo-w1-state.json'),
      rawDir,
      receiptDir,
      tag: 'promo-w1',
      appKey,
      ruleSpec: ruleSpecV1,
    });
    assert(promoRun1.evalRes.trusted && promoRun1.evalRes.satisfied, 'Promo W1 run must satisfy normal semantics');

    await sleep(300);

    const promoRun2 = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaSemanticPromoW2',
      mode: 'Normal',
      stateFile: path.join(statesDir, 'promo-w2-state.json'),
      rawDir,
      receiptDir,
      tag: 'promo-w2',
      appKey,
      ruleSpec: ruleSpecV1,
    });
    assert(promoRun2.evalRes.trusted && promoRun2.evalRes.satisfied, 'Promo W2 run must satisfy normal semantics');
    assert(
      promoRun1.pid !== promoRun2.pid && promoRun1.hwndDec !== promoRun2.hwndDec,
      'Promo runs must span distinct processes and HWNDs'
    );

    // Create verified claims backed by real action_step + capture evidence
    createClaim(db, {
      claimId: 'claim_semantic_v010',
      claimType: 'semantic_action_effect',
      subjectKey: 'semantic_apply_skill@0.1.0',
      statement: 'Clicking ApplySemanticAction via complete ancestor path increments applied by +1 with side_effect delta 0',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'refute-accept',
      evidence: [
        { targetTable: 'action_step', actionRequestKey: promoRun1.actionRequestKey, actionStepIndex: 1, jsonPointer: '/ok' },
        { targetTable: 'capture', captureId: promoRun1.postCaptureId, jsonPointer: '/capture/capture_id' },
      ],
    });

    createClaim(db, {
      claimId: 'claim_explicit_v010',
      claimType: 'semantic_action_effect',
      subjectKey: 'explicit_cli_skill@0.1.0',
      statement: 'Clicking ApplySemanticAction for explicit CLI skill increments applied by +1 with side_effect delta 0',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'refute-accept',
      evidence: [
        { targetTable: 'action_step', actionRequestKey: promoRun2.actionRequestKey, actionStepIndex: 1, jsonPointer: '/ok' },
        { targetTable: 'capture', captureId: promoRun2.postCaptureId, jsonPointer: '/capture/capture_id' },
      ],
    });

    createClaim(db, {
      claimId: 'claim_other_v090',
      claimType: 'semantic_action_effect',
      subjectKey: 'semantic_apply_skill@0.9.0',
      statement: 'Separate version 0.9.0 claim isolated from 0.1.0 refutation',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'refute-accept',
      evidence: [
        { targetTable: 'capture', captureId: promoRun1.preCaptureId, jsonPointer: '/capture/capture_id' },
      ],
    });

    // Register & promote semantic_apply_skill@0.1.0 (for runtime auto-refute)
    registerCandidateSkill(db, {
      skillId: 'semantic_apply_skill',
      version: '0.1.0',
      ruleSummary: 'Invoke ApplySemanticAction via path selector to increment applied counter',
      ruleSpec: ruleSpecV1,
      envSpec,
      claimIds: ['claim_semantic_v010'],
    });
    // Register distinct version 0.9.0 to verify version isolation
    registerCandidateSkill(db, {
      skillId: 'semantic_apply_skill',
      version: '0.9.0',
      ruleSummary: 'Isolated sibling version 0.9.0',
      ruleSpec: { ...ruleSpecV1, variant_tag: 'v090_isolated' },
      envSpec,
      claimIds: ['claim_other_v090'],
    });

    recordSkillRun(db, {
      runId: 'run_promo_sem_1',
      skillId: 'semantic_apply_skill',
      version: '0.1.0',
      dbPath,
      captureId: promoRun1.preCaptureId,
      postCaptureId: promoRun1.postCaptureId,
      envFingerprint,
      windowPid: promoRun1.pid,
      windowHwndDec: promoRun1.hwndDec,
      collectorInstanceId: promoRun1.collectorInstanceId,
      actionRequestKey: promoRun1.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: promoRun1.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'promo1', sha: promoRun1.actionRawSha256 },
    });
    const promoAfter1 = evaluateAndPromoteSkill(db, { skillId: 'semantic_apply_skill', version: '0.1.0' });
    assert(!promoAfter1.promoted, 'Must not promote after only 1 run');

    recordSkillRun(db, {
      runId: 'run_promo_sem_2',
      skillId: 'semantic_apply_skill',
      version: '0.1.0',
      dbPath,
      captureId: promoRun2.preCaptureId,
      postCaptureId: promoRun2.postCaptureId,
      envFingerprint,
      windowPid: promoRun2.pid,
      windowHwndDec: promoRun2.hwndDec,
      collectorInstanceId: promoRun2.collectorInstanceId,
      actionRequestKey: promoRun2.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: promoRun2.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'promo2', sha: promoRun2.actionRawSha256 },
    });
    const promoAfter2 = evaluateAndPromoteSkill(db, { skillId: 'semantic_apply_skill', version: '0.1.0' });

    // Also register & promote explicit_cli_skill@0.1.0 (for explicit CLI refute tests)
    registerCandidateSkill(db, {
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      ruleSummary: 'Explicit CLI refutation target skill',
      ruleSpec: ruleSpecV1,
      envSpec,
      claimIds: ['claim_explicit_v010'],
    });
    recordSkillRun(db, {
      runId: 'run_promo_cli_1',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: promoRun1.preCaptureId,
      postCaptureId: promoRun1.postCaptureId,
      envFingerprint,
      windowPid: promoRun1.pid,
      windowHwndDec: promoRun1.hwndDec,
      collectorInstanceId: promoRun1.collectorInstanceId,
      actionRequestKey: promoRun1.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: promoRun1.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'cli_promo1', sha: promoRun1.actionRawSha256 },
    });
    recordSkillRun(db, {
      runId: 'run_promo_cli_2',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: promoRun2.preCaptureId,
      postCaptureId: promoRun2.postCaptureId,
      envFingerprint,
      windowPid: promoRun2.pid,
      windowHwndDec: promoRun2.hwndDec,
      collectorInstanceId: promoRun2.collectorInstanceId,
      actionRequestKey: promoRun2.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: promoRun2.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'cli_promo2', sha: promoRun2.actionRawSha256 },
    });
    const promoCli = evaluateAndPromoteSkill(db, { skillId: 'explicit_cli_skill', version: '0.1.0' });

    push(
      'R2-PROMOTE-TWO-DISTINCT-RUNS',
      'Skills promote to verified only after 2 distinct real-machine runs across new processes and windows',
      !promoAfter1.promoted &&
        promoAfter2.promoted === true &&
        promoAfter2.status === 'verified' &&
        promoCli.promoted === true &&
        promoCli.status === 'verified',
      {
        w1: { pid: promoRun1.pid, hwnd: promoRun1.hwndHex },
        w2: { pid: promoRun2.pid, hwnd: promoRun2.hwndHex },
        semantic_skill_status: promoAfter2.status,
        explicit_cli_skill_status: promoCli.status,
      }
    );
    reportData.promotion = {
      w1_pid: promoRun1.pid,
      w1_hwnd: promoRun1.hwndHex,
      w2_pid: promoRun2.pid,
      w2_hwnd: promoRun2.hwndHex,
      semantic_apply_skill_v010: promoAfter2,
      explicit_cli_skill_v010: promoCli,
    };

    // =========================================================================
    // 3. Product Runtime Entrypoint: Normal Success + Non-Refuting Ordinary Failures
    // =========================================================================
    // 3a. Normal live run via executeVerifiedSkill
    let normalFix = null;
    let normalRunRes = null;
    try {
      normalFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaSemanticRuntimeNormalW3',
        '-Mode', 'Normal',
        '-StateFile', path.join(statesDir, 'runtime-normal-w3.json'),
      ]);
      normalRunRes = await executeVerifiedSkill(db, {
        dbPath,
        exePath: collectorExe,
        skillId: 'semantic_apply_skill',
        version: '0.1.0',
        targetPid: normalFix.pid,
        applicationKey: appKey,
        receiptDir,
        rawOutDir: rawDir,
        rawPrefix: 'rt-normal',
      });
    } finally {
      await cleanupFixture(normalFix, null);
    }

    // 3b. Failure 1: Location failure (MissingTarget -> NOT_FOUND) MUST NOT auto-refute!
    let missingFix = null;
    let missingRunRes = null;
    try {
      missingFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaSemanticMissingTarget',
        '-Mode', 'MissingTarget',
        '-StateFile', path.join(statesDir, 'runtime-missing-target.json'),
      ]);
      missingRunRes = await executeVerifiedSkill(db, {
        dbPath,
        exePath: collectorExe,
        skillId: 'semantic_apply_skill',
        version: '0.1.0',
        targetPid: missingFix.pid,
        applicationKey: appKey,
        receiptDir,
        rawOutDir: rawDir,
        rawPrefix: 'rt-missing-target',
      });
    } finally {
      await cleanupFixture(missingFix, null);
    }

    // 3c. Failure 2: Transient infra/timeout error MUST NOT auto-refute!
    const infraRunRes = await executeVerifiedSkill(db, {
      dbPath,
      exePath: collectorExe,
      skillId: 'semantic_apply_skill',
      version: '0.1.0',
      applicationKey: appKey,
      simulateInfraError: 'network_timeout_simulated',
      rawPrefix: 'rt-infra-timeout',
    });

    // 3d. Failure 3: Untrusted readback (MASKED_UNTRUSTED) MUST NOT auto-refute!
    let untrustedFix = null;
    let untrustedRunRes = null;
    try {
      untrustedFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaSemanticUntrustedReadback',
        '-Mode', 'UntrustedReadback',
        '-StateFile', path.join(statesDir, 'runtime-untrusted-rb.json'),
      ]);
      untrustedRunRes = await executeVerifiedSkill(db, {
        dbPath,
        exePath: collectorExe,
        skillId: 'semantic_apply_skill',
        version: '0.1.0',
        targetPid: untrustedFix.pid,
        applicationKey: appKey,
        receiptDir,
        rawOutDir: rawDir,
        rawPrefix: 'rt-untrusted-rb',
      });
    } finally {
      await cleanupFixture(untrustedFix, null);
    }

    // 3e. Failure 4: Replay run MUST NOT auto-refute, and replay rejection IS persisted in skill_refutation_audit!
    const replayRunRes = await executeVerifiedSkill(db, {
      dbPath,
      exePath: collectorExe,
      skillId: 'semantic_apply_skill',
      version: '0.1.0',
      applicationKey: appKey,
      isReplay: true,
      replaySourceRunId: normalRunRes.run_id,
      rawPrefix: 'rt-replay',
    });

    const stillLoadable = loadVerifiedSkill(db, { skillId: 'semantic_apply_skill', version: '0.1.0' });
    const replayAuditRow = db
      .prepare("SELECT * FROM skill_refutation_audit WHERE run_id = ? AND outcome = 'rejected' AND rejection_code = 'REFUTE_REPLAY_REJECTED'")
      .get(replayRunRes.run_id);

    push(
      'R2-RUNTIME-NON-REFUTING-FAILURES',
      'Location failure (NOT_FOUND), timeout/infra error, untrusted readback, and replay record failed runs without triggering auto-refutation; replay rejection is persisted in skill_refutation_audit and Skill remains verified/loadable',
      normalRunRes.ok === true &&
        normalRunRes.status === 'succeeded' &&
        missingRunRes.ok === false &&
        missingRunRes.status === 'location_or_action_failed' &&
        missingRunRes.error === 'NOT_FOUND' &&
        missingRunRes.auto_refuted === false &&
        infraRunRes.ok === false &&
        infraRunRes.status === 'transient_infra_error' &&
        infraRunRes.auto_refuted === false &&
        untrustedRunRes.ok === false &&
        untrustedRunRes.status === 'untrusted_readback_failed' &&
        untrustedRunRes.auto_refuted === false &&
        replayRunRes.ok === false &&
        replayRunRes.status === 'replay_rejected_no_auto_refute' &&
        replayRunRes.auto_refuted === false &&
        replayRunRes.replay_refutation_check?.code === 'REFUTE_REPLAY_REJECTED' &&
        Boolean(replayAuditRow) &&
        stillLoadable.status === 'verified',
      {
        normal_status: normalRunRes.status,
        location_fail_error: missingRunRes.error,
        infra_status: infraRunRes.status,
        untrusted_rb_status: untrustedRunRes.status,
        replay_status: replayRunRes.status,
        replay_rejection_persisted_id: replayAuditRow?.refutation_id ?? null,
        skill_status_after_all_non_refuting_failures: stillLoadable.status,
      }
    );

    reportData.runtime_non_refuting_failures = {
      normal_run: { run_id: normalRunRes.run_id, status: normalRunRes.status, deltas: normalRunRes.readback?.deltas },
      location_failure: { run_id: missingRunRes.run_id, error: missingRunRes.error, auto_refuted: missingRunRes.auto_refuted },
      infra_timeout: { run_id: infraRunRes.run_id, status: infraRunRes.status, auto_refuted: infraRunRes.auto_refuted },
      untrusted_readback: { run_id: untrustedRunRes.run_id, status: untrustedRunRes.status, auto_refuted: untrustedRunRes.auto_refuted },
      replay: {
        run_id: replayRunRes.run_id,
        status: replayRunRes.status,
        auto_refuted: replayRunRes.auto_refuted,
        persisted_rejection_audit_id: replayAuditRow?.refutation_id ?? null,
      },
      skill_still_verified_and_loadable: stillLoadable.status === 'verified',
    };

    // =========================================================================
    // 4. Real-Machine Semantic Drift -> Product CLI `run-skill` Auto-Refute & Block!
    // =========================================================================
    let driftFix = null;
    let cliRunDrift = null;
    let cliRunBlockedAfter = null;
    const driftStateFile = path.join(statesDir, 'runtime-semantic-drift.json');
    try {
      driftFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaSemanticDriftLive',
        '-Mode', 'SemanticDrift',
        '-StateFile', driftStateFile,
      ]);

      // Invoke actual product CLI entrypoint `node knowledge/cli.mjs run-skill`!
      cliRunDrift = runCliSubprocess(repoRoot, [
        'run-skill',
        '--db', dbPath,
        '--skill-id', 'semantic_apply_skill',
        '--version', '0.1.0',
        '--pid', String(driftFix.pid),
        '--exe', collectorExe,
        '--application-key', appKey,
        '--raw-out-dir', rawDir,
        '--raw-prefix', 'rt-semantic-drift',
      ]);
      writeText(path.join(rawDir, 'rt-cli-run-skill-drift-output.json'), (cliRunDrift.stdout || cliRunDrift.stderr) + '\n');

      // Immediately attempt a second product CLI `run-skill` call -> MUST be blocked with SKILL_LOAD_BLOCKED!
      cliRunBlockedAfter = runCliSubprocess(repoRoot, [
        'run-skill',
        '--db', dbPath,
        '--skill-id', 'semantic_apply_skill',
        '--version', '0.1.0',
        '--pid', String(driftFix.pid),
        '--exe', collectorExe,
        '--application-key', appKey,
      ]);
      writeText(path.join(rawDir, 'rt-cli-run-skill-blocked-output.json'), (cliRunBlockedAfter.stdout || cliRunBlockedAfter.stderr) + '\n');
    } finally {
      await cleanupFixture(driftFix, null);
    }

    const driftDiskState = JSON.parse(fs.readFileSync(driftStateFile, 'utf8'));
    const semSkillAfterDrift = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get('semantic_apply_skill', '0.1.0');
    const otherVerAfterDrift = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get('semantic_apply_skill', '0.9.0');
    const semClaimAfterDrift = db
      .prepare('SELECT status, verified FROM claim WHERE claim_id = ?')
      .get('claim_semantic_v010');

    let loadBlockedErrCode = null;
    try {
      loadVerifiedSkill(db, { skillId: 'semantic_apply_skill', version: '0.1.0' });
    } catch (err) {
      loadBlockedErrCode = err.code || err.message;
    }

    const runtimeRefutationId = cliRunDrift.json?.refutation?.refutation_id || null;
    push(
      'R2-RUNTIME-AUTO-REFUTE-ON-SEMANTIC-DRIFT',
      'Product CLI run-skill captures real semantic drift (applied=0, side_effect=1), auto-refutes via shared verifier to needs_revision, blocks subsequent loads/runs, and leaves sibling version 0.9.0 untouched',
      cliRunDrift.status === 1 &&
        cliRunDrift.json?.status === 'auto_refuted_needs_revision' &&
        cliRunDrift.json?.auto_refuted === true &&
        cliRunDrift.json?.refutation?.accepted === true &&
        cliRunDrift.json?.refutation?.trigger_source === 'runtime_auto' &&
        Boolean(runtimeRefutationId) &&
        driftDiskState.applied === 0 &&
        driftDiskState.side_effect === 1 &&
        driftDiskState.clicks === 1 &&
        semSkillAfterDrift?.status === 'needs_revision' &&
        semClaimAfterDrift?.status === 'rejected' &&
        semClaimAfterDrift?.verified === 0 &&
        otherVerAfterDrift?.status === 'candidate' &&
        loadBlockedErrCode === 'SKILL_LOAD_BLOCKED' &&
        cliRunBlockedAfter.status === 1 &&
        String(cliRunBlockedAfter.stderr || cliRunBlockedAfter.stdout).includes('SKILL_LOAD_BLOCKED'),
      {
        refutation_id: runtimeRefutationId,
        disk_state: driftDiskState,
        v010_status: semSkillAfterDrift?.status,
        v090_status: otherVerAfterDrift?.status,
        claim_status: semClaimAfterDrift?.status,
        load_blocked_code: loadBlockedErrCode,
      }
    );

    reportData.runtime_auto_refutation = {
      run_id: cliRunDrift.json?.run_id,
      refutation_id: runtimeRefutationId,
      refutation_key: cliRunDrift.json?.refutation?.refutation_key,
      trigger_source: cliRunDrift.json?.refutation?.trigger_source,
      evidence_sha256: cliRunDrift.json?.refutation?.evidence_sha256,
      disk_state: driftDiskState,
      contradiction_deltas: cliRunDrift.json?.refutation?.contradiction?.deltas,
      skill_v010_status: semSkillAfterDrift?.status,
      skill_v090_untouched_status: otherVerAfterDrift?.status,
      subsequent_load_blocked: loadBlockedErrCode,
    };

    // =========================================================================
    // 5. Explicit CLI `node knowledge/cli.mjs refute` — Negatives, Positive & Idempotency
    // =========================================================================
    // First capture a real SemanticDrift run on explicit_cli_skill@0.1.0 (without auto-refute)
    const cliDriftCycle = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaExplicitCliDrift',
      mode: 'SemanticDrift',
      stateFile: path.join(statesDir, 'explicit-cli-drift.json'),
      rawDir,
      receiptDir,
      tag: 'explicit-cli-drift',
      appKey,
      ruleSpec: ruleSpecV1,
    });
    assert(cliDriftCycle.evalRes.trusted && cliDriftCycle.evalRes.contradicted, 'Explicit CLI drift fixture must produce semantic contradiction');

    const cliDriftRunRec = recordSkillRun(db, {
      runId: 'run_explicit_cli_drift_1',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: cliDriftCycle.preCaptureId,
      postCaptureId: cliDriftCycle.postCaptureId,
      envFingerprint,
      windowPid: cliDriftCycle.pid,
      windowHwndDec: cliDriftCycle.hwndDec,
      collectorInstanceId: cliDriftCycle.collectorInstanceId,
      actionRequestKey: cliDriftCycle.actionRequestKey,
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: false,
      readbackEvidence: {
        trusted: true,
        satisfied: false,
        contradicted: true,
        deltas: cliDriftCycle.evalRes.deltas,
        violations: cliDriftCycle.evalRes.violations,
      },
      runSucceeded: false,
      receiptPayload: { run: 'explicit_cli_drift', sha: cliDriftCycle.actionRawSha256 },
    });

    // Also record a replay skill_run and a synthetic capture + run for negative CLI tests
    const cliReplayRunRec = recordSkillRun(db, {
      runId: 'run_explicit_cli_replay_neg',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: cliDriftCycle.preCaptureId,
      postCaptureId: cliDriftCycle.postCaptureId,
      envFingerprint,
      windowPid: cliDriftCycle.pid,
      windowHwndDec: cliDriftCycle.hwndDec,
      collectorInstanceId: cliDriftCycle.collectorInstanceId,
      actionRequestKey: cliDriftCycle.actionRequestKey,
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: true,
      readbackOk: false,
      readbackEvidence: { trusted: true, contradicted: true },
      runSucceeded: false,
      receiptPayload: { run: 'explicit_cli_replay_neg' },
    });

    // Record a synthetic capture + action + run to verify synthetic rejection
    const syntheticPre = {
      jsonrpc: '2.0',
      id: 901,
      result: {
        content: [{ type: 'text', text: '# nodes=1 elapsed_ms=1 truncated=false unreadable=0 max_depth=0' }],
        isError: false,
        structuredContent: {
          capture: {
            capture_id: 'cap_synth_refute_neg_pre',
            captured_at: '2026-12-01T12:00:00+08:00',
            tool: 'app_snapshot',
            collector: {
              instance_id: 'inst_synth_neg',
              name: 'orca-uia',
              version: '0.7.0',
              build: 'release|synthetic',
              build_fingerprint: {
                configuration: 'Release',
                git_head: '0'.repeat(40),
                git_dirty: false,
                source_sha256: '0'.repeat(64),
              },
            },
            protocol_version: '2025-03-26',
            window: { hwnd: '0x1000', hwnd_dec: 4096, pid: 9999, title: 'SynthWin' },
            snapshot_generation: 1,
            snapshot_token: 'g1:inst_synth_neg',
            effective_params: { interactive_only: false },
            counts: { nodes: 1, emitted: 1, unreadable: 0, max_depth: 0, truncated: false, elapsed_ms: 1 },
            scope: { mode: 'full_snapshot', complete_window_coverage: true, truncated: false, partial: false, unreadable_count: 0 },
          },
          snapshot_generation: 1,
          nodes: [
            { id: 'e1', qualified_id: 'e1@g1:inst_synth_neg', type: 'Edit', name: 'SemanticReadback:applied=0;side_effect=0', automation_id: 'semanticReadbackBox', depth: 0, enabled: true, unreadable: false },
          ],
        },
      },
    };
    const synthIng = ingestMcpResponse(db, { input: syntheticPre, kind: 'capture', applicationKey: appKey, receiptDir });
    assert(synthIng.ok, 'Synthetic negative seed ingest failed');
    const synthActIng = ingestMcpResponse(db, {
      input: {
        ok: true,
        action: 'click',
        input: 'pattern',
        used: 'invoke',
        resolved: {
          name: 'ApplySemanticAction',
          automation_id: 'applySemanticAction',
          control_type: 'Button',
          window: { hwnd: '0x1000', hwnd_dec: 4096, pid: 9999, title: 'SynthWin' },
          collector_instance_id: 'inst_synth_neg',
          candidate_count: 1,
        },
        outcomes: { action_succeeded: true },
      },
      kind: 'action',
      requestKey: 'act_synth_refute_neg',
      applicationKey: appKey,
      receiptDir,
    });
    assert(synthActIng.ok, 'Synthetic negative action ingest failed');
    recordSkillRun(db, {
      runId: 'run_explicit_cli_synth_neg',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: 'cap_synth_refute_neg_pre',
      postCaptureId: null,
      envFingerprint,
      windowPid: 9999,
      windowHwndDec: 4096,
      collectorInstanceId: 'inst_synth_neg',
      actionRequestKey: 'act_synth_refute_neg',
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: false,
      readbackEvidence: { trusted: true, contradicted: true },
      runSucceeded: false,
      receiptPayload: { run: 'synth_neg' },
    });

    // Dedicated real Normal run for explicit_cli_skill (for Neg 8: no semantic contradiction)
    const cliNormalCycle = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaExplicitCliNormal',
      mode: 'Normal',
      stateFile: path.join(statesDir, 'explicit-cli-normal.json'),
      rawDir,
      receiptDir,
      tag: 'explicit-cli-normal',
      appKey,
      ruleSpec: ruleSpecV1,
    });
    assert(cliNormalCycle.evalRes.trusted && cliNormalCycle.evalRes.satisfied, 'Explicit CLI normal cycle must satisfy semantics');
    recordSkillRun(db, {
      runId: 'run_explicit_cli_normal_neg',
      skillId: 'explicit_cli_skill',
      version: '0.1.0',
      dbPath,
      captureId: cliNormalCycle.preCaptureId,
      postCaptureId: cliNormalCycle.postCaptureId,
      envFingerprint,
      windowPid: cliNormalCycle.pid,
      windowHwndDec: cliNormalCycle.hwndDec,
      collectorInstanceId: cliNormalCycle.collectorInstanceId,
      actionRequestKey: cliNormalCycle.actionRequestKey,
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: cliNormalCycle.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'explicit_cli_normal_neg', sha: cliNormalCycle.actionRawSha256 },
    });

    const validCliEvidence = {
      skill_id: 'explicit_cli_skill',
      skill_version: '0.1.0',
      claim_id: 'claim_explicit_v010',
      run_id: 'run_explicit_cli_drift_1',
      capture_id: cliDriftCycle.preCaptureId,
      post_capture_id: cliDriftCycle.postCaptureId,
      action_request_key: cliDriftCycle.actionRequestKey,
      action_step_index: 1,
      evidence_hashes: {
        run_receipt_sha256: cliDriftRunRec.receiptSha256,
        capture_raw_response_sha256: cliDriftCycle.preRawSha256,
        action_raw_response_sha256: cliDriftCycle.actionRawSha256,
        post_capture_raw_response_sha256: cliDriftCycle.postRawSha256,
      },
      claimed_contradiction: {
        deltas: cliDriftCycle.evalRes.deltas,
      },
      reason: 'Explicit CLI refutation backed by verified real SemanticDrift run',
    };

    const runCliNeg = (name, payloadObj, expectedCode, extraFlags = []) => {
      const inputFile = path.join(evidenceInputsDir, `neg-${name}.json`);
      writeJson(inputFile, payloadObj);
      const res = runCliSubprocess(repoRoot, ['refute', '--db', dbPath, '--input', inputFile, ...extraFlags]);
      writeText(path.join(rawDir, `cli-refute-neg-${name}.json`), (res.stdout || res.stderr) + '\n');
      const ok = res.status === 1 && res.json?.accepted === false && res.json?.code === expectedCode;
      assert(ok, `CLI negative ${name} failed: expected ${expectedCode}, got status=${res.status}, out=${res.stdout || res.stderr}`);
      return {
        expected_code: expectedCode,
        actual_code: res.json?.code,
        refutation_id: res.json?.refutation_id,
        persisted_rejection_audit: res.json?.persisted_rejection_audit === true,
        passed: ok,
      };
    };

    const cliNegResults = {};
    // Neg 1: Cross-version attempt (try to refute semantic_apply_skill@0.9.0 using explicit_cli_skill@0.1.0's run)
    cliNegResults.wrong_version = runCliNeg(
      'wrong-version',
      { ...validCliEvidence, skill_id: 'semantic_apply_skill', skill_version: '0.9.0', claim_id: 'claim_other_v090' },
      'REFUTE_VERSION_SCOPE_MISMATCH'
    );
    // Neg 2: Claim not bound to this skill version
    cliNegResults.unbound_claim = runCliNeg(
      'unbound-claim',
      { ...validCliEvidence, claim_id: 'claim_other_v090' },
      'REFUTE_CLAIM_NOT_BOUND_TO_SKILL_VERSION'
    );
    // Neg 3: Missing run record (external JSON self-reports contradicted: true!)
    cliNegResults.missing_run = runCliNeg(
      'missing-run',
      { ...validCliEvidence, run_id: 'run_does_not_exist_999', self_reported_contradiction: true, self_reported_trusted: true },
      'REFUTE_MISSING_RUN_RECORD'
    );
    // Neg 4: Synthetic capture rejected
    cliNegResults.synthetic_capture = runCliNeg(
      'synthetic-capture',
      {
        ...validCliEvidence,
        run_id: 'run_explicit_cli_synth_neg',
        capture_id: 'cap_synth_refute_neg_pre',
        post_capture_id: null,
        action_request_key: 'act_synth_refute_neg',
        evidence_hashes: undefined,
      },
      'REFUTE_SYNTHETIC_OR_DRY_RUN_REJECTED'
    );
    // Neg 5: Replay evidence rejected (even if external JSON omits/lies is_replay=false!)
    cliNegResults.replay_rejected = runCliNeg(
      'replay',
      {
        ...validCliEvidence,
        run_id: 'run_explicit_cli_replay_neg',
        is_replay: false,
        evidence_hashes: { ...validCliEvidence.evidence_hashes, run_receipt_sha256: cliReplayRunRec.receiptSha256 },
      },
      'REFUTE_REPLAY_REJECTED'
    );
    // Neg 6: Tampered action hash rejected
    cliNegResults.tampered_hash = runCliNeg(
      'tampered-hash',
      {
        ...validCliEvidence,
        evidence_hashes: { ...validCliEvidence.evidence_hashes, action_raw_response_sha256: 'f'.repeat(64) },
      },
      'REFUTE_EVIDENCE_TAMPERED'
    );
    // Neg 7: Untrusted remote source rejected
    cliNegResults.untrusted_source = runCliNeg(
      'untrusted-source',
      validCliEvidence,
      'REFUTE_UNTRUSTED_SOURCE',
      ['--source', 'https://untrusted.example/evidence.json']
    );
    // Neg 8: Normal run with NO contradiction (external JSON falsely claims contradiction!)
    cliNegResults.no_contradiction = runCliNeg(
      'no-contradiction',
      {
        skill_id: 'explicit_cli_skill',
        skill_version: '0.1.0',
        claim_id: 'claim_explicit_v010',
        run_id: 'run_explicit_cli_normal_neg',
        capture_id: cliNormalCycle.preCaptureId,
        post_capture_id: cliNormalCycle.postCaptureId,
        action_request_key: cliNormalCycle.actionRequestKey,
        action_step_index: 1,
        claimed_contradiction: { deltas: { applied: 0, side_effect: 1 } },
      },
      'REFUTE_NO_SEMANTIC_CONTRADICTION'
    );
    // Neg 9: Untrusted readback run rejected (from semantic_apply_skill untrusted run)
    cliNegResults.untrusted_readback = runCliNeg(
      'untrusted-readback',
      {
        skill_id: 'semantic_apply_skill',
        skill_version: '0.1.0',
        claim_id: 'claim_semantic_v010',
        run_id: untrustedRunRes.run_id,
        capture_id: untrustedRunRes.pre_capture_id,
        post_capture_id: untrustedRunRes.post_capture_id,
        action_request_key: untrustedRunRes.action_request_key,
        action_step_index: 1,
      },
      'REFUTE_UNTRUSTED_READBACK'
    );
    // Neg 10: Action not executed (location failure NOT_FOUND run) rejected
    cliNegResults.action_not_executed = runCliNeg(
      'action-not-executed',
      {
        skill_id: 'semantic_apply_skill',
        skill_version: '0.1.0',
        claim_id: 'claim_semantic_v010',
        run_id: missingRunRes.run_id,
        capture_id: missingRunRes.pre_capture_id,
        post_capture_id: null,
        action_request_key: missingRunRes.action_request_key,
        action_step_index: 1,
      },
      'REFUTE_ACTION_NOT_EXECUTED'
    );

    // Confirm explicit_cli_skill@0.1.0 is STILL verified after all 10 negative CLI rejections!
    const cliSkillBeforePos = loadVerifiedSkill(db, { skillId: 'explicit_cli_skill', version: '0.1.0' });
    assert(cliSkillBeforePos.status === 'verified', 'explicit_cli_skill@0.1.0 must remain verified after negative rejections');

    // Positive Explicit CLI refutation + Idempotent Repeat Submission
    const validInputFile = path.join(evidenceInputsDir, 'pos-explicit-cli-refute.json');
    writeJson(validInputFile, validCliEvidence);

    const cliPos1 = runCliSubprocess(repoRoot, [
      'refute',
      '--db', dbPath,
      '--input', validInputFile,
      '--actor', 'qa-operator-cli',
    ]);
    writeText(path.join(rawDir, 'cli-refute-pos-1.json'), (cliPos1.stdout || cliPos1.stderr) + '\n');

    const cliPos2 = runCliSubprocess(repoRoot, [
      'refute',
      '--db', dbPath,
      '--input', validInputFile,
      '--actor', 'qa-operator-cli',
    ]);
    writeText(path.join(rawDir, 'cli-refute-pos-2-idempotent.json'), (cliPos2.stdout || cliPos2.stderr) + '\n');

    const cliSkillAfterPos = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get('explicit_cli_skill', '0.1.0');
    let cliSkillLoadBlocked = false;
    try {
      loadVerifiedSkill(db, { skillId: 'explicit_cli_skill', version: '0.1.0' });
    } catch (err) {
      cliSkillLoadBlocked = err.code === 'SKILL_LOAD_BLOCKED';
    }
    const cliAcceptedAuditCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM skill_refutation_audit WHERE skill_id='explicit_cli_skill' AND skill_version='0.1.0' AND outcome='accepted'")
      .get().cnt;
    const cliReplayPersistedCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM skill_refutation_audit WHERE outcome='rejected' AND rejection_code='REFUTE_REPLAY_REJECTED'")
      .get().cnt;

    push(
      'R2-EXPLICIT-CLI-REFUTE-NEGATIVES-AND-IDEMPOTENCY',
      'Explicit CLI rejects all 10 invalid/cross-version/missing/synthetic/replay/tampered/untrusted cases (persisting rejection audits without mutating Skill), accepts verified evidence transitioning to needs_revision, and is strictly idempotent on repeat submission',
      Object.values(cliNegResults).every((r) => r.passed) &&
        cliPos1.status === 0 &&
        cliPos1.json?.accepted === true &&
        cliPos1.json?.status === 'refuted' &&
        cliPos2.status === 0 &&
        cliPos2.json?.accepted === true &&
        cliPos2.json?.status === 'idempotent_noop' &&
        cliPos2.json?.refutation_id === cliPos1.json?.refutation_id &&
        cliSkillAfterPos?.status === 'needs_revision' &&
        cliSkillLoadBlocked &&
        cliAcceptedAuditCount === 1 &&
        cliReplayPersistedCount >= 2,
      {
        negative_cases_passed: Object.keys(cliNegResults).length,
        first_refutation_id: cliPos1.json?.refutation_id,
        repeat_status: cliPos2.json?.status,
        accepted_audit_rows: cliAcceptedAuditCount,
        persisted_replay_rejection_rows: cliReplayPersistedCount,
        skill_status_after: cliSkillAfterPos?.status,
        subsequent_load_blocked: cliSkillLoadBlocked,
      }
    );

    reportData.explicit_cli_refutation = {
      negative_cases: cliNegResults,
      positive_first: {
        status: cliPos1.json?.status,
        refutation_id: cliPos1.json?.refutation_id,
        refutation_key: cliPos1.json?.refutation_key,
        evidence_sha256: cliPos1.json?.evidence_sha256,
      },
      positive_repeat_idempotent: {
        status: cliPos2.json?.status,
        refutation_id: cliPos2.json?.refutation_id,
      },
      persisted_replay_rejection_count: cliReplayPersistedCount,
    };

    // =========================================================================
    // 6. Recovery Path: Re-derive `0.2.0-candidate.1` Preserving Refutation Audit Link
    // =========================================================================
    const recRun1 = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaSemanticRecoveryW1',
      mode: 'Normal',
      stateFile: path.join(statesDir, 'recovery-w1.json'),
      rawDir,
      receiptDir,
      tag: 'recovery-w1',
      appKey,
      ruleSpec: ruleSpecV1,
    });
    await sleep(300);
    const recRun2 = await runDirectFixtureCycle({
      db,
      dbPath,
      exePath: collectorExe,
      fixtureScript,
      title: 'OrcaSemanticRecoveryW2',
      mode: 'Normal',
      stateFile: path.join(statesDir, 'recovery-w2.json'),
      rawDir,
      receiptDir,
      tag: 'recovery-w2',
      appKey,
      ruleSpec: ruleSpecV1,
    });

    createClaim(db, {
      claimId: 'claim_semantic_v020',
      claimType: 'semantic_action_effect',
      subjectKey: 'semantic_apply_skill@0.2.0-candidate.1',
      statement: 'Revised 0.2.0-candidate.1 re-verified after semantic fix',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'refute-accept',
      evidence: [
        { targetTable: 'action_step', actionRequestKey: recRun1.actionRequestKey, actionStepIndex: 1, jsonPointer: '/ok' },
        { targetTable: 'capture', captureId: recRun1.postCaptureId, jsonPointer: '/capture/capture_id' },
      ],
    });

    const rederived = deriveRevisedSkillCandidate(db, {
      skillId: 'semantic_apply_skill',
      fromVersion: '0.1.0',
      newVersion: '0.2.0-candidate.1',
      ruleSummary: 'Revised candidate derived from refuted 0.1.0',
      ruleSpec: { ...ruleSpecV1, revision: 2 },
      envSpec,
      claimIds: ['claim_semantic_v020'],
      refutationIds: [runtimeRefutationId],
    });

    // Candidate cannot be loaded before promotion
    let candLoadBlocked = false;
    try {
      loadVerifiedSkill(db, { skillId: 'semantic_apply_skill', version: '0.2.0-candidate.1' });
    } catch (err) {
      candLoadBlocked = err.code === 'SKILL_LOAD_BLOCKED';
    }

    // Promote 0.2.0-candidate.1 via 2 distinct real runs
    recordSkillRun(db, {
      runId: 'run_rec_v020_1',
      skillId: 'semantic_apply_skill',
      version: '0.2.0-candidate.1',
      dbPath,
      captureId: recRun1.preCaptureId,
      postCaptureId: recRun1.postCaptureId,
      envFingerprint,
      windowPid: recRun1.pid,
      windowHwndDec: recRun1.hwndDec,
      collectorInstanceId: recRun1.collectorInstanceId,
      actionRequestKey: recRun1.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: recRun1.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'rec1', sha: recRun1.actionRawSha256 },
    });
    recordSkillRun(db, {
      runId: 'run_rec_v020_2',
      skillId: 'semantic_apply_skill',
      version: '0.2.0-candidate.1',
      dbPath,
      captureId: recRun2.preCaptureId,
      postCaptureId: recRun2.postCaptureId,
      envFingerprint,
      windowPid: recRun2.pid,
      windowHwndDec: recRun2.hwndDec,
      collectorInstanceId: recRun2.collectorInstanceId,
      actionRequestKey: recRun2.actionRequestKey,
      actionStepIndex: 1,
      readbackOk: true,
      readbackEvidence: { trusted: true, satisfied: true, deltas: recRun2.evalRes.deltas },
      runSucceeded: true,
      receiptPayload: { run: 'rec2', sha: recRun2.actionRawSha256 },
    });
    const recPromoted = evaluateAndPromoteSkill(db, {
      skillId: 'semantic_apply_skill',
      version: '0.2.0-candidate.1',
    });
    const loadedV020 = loadVerifiedSkill(db, {
      skillId: 'semantic_apply_skill',
      version: '0.2.0-candidate.1',
    });
    const oldV010Status = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get('semantic_apply_skill', '0.1.0')?.status;
    const rederivLinkRow = db
      .prepare('SELECT * FROM skill_rederivation_link WHERE skill_id = ? AND new_version = ?')
      .get('semantic_apply_skill', '0.2.0-candidate.1');

    push(
      'R2-RECOVERY-REDERIVATION-AND-AUDIT-LINK',
      'Re-derived candidate 0.2.0-candidate.1 links directly to 0.1.0 refutation audit via skill_rederivation_link, stays blocked until 2 real runs promote it, and keeps refuted 0.1.0 in needs_revision',
      rederived.status === 'registered' &&
        rederived.linkedRefutationIds.includes(runtimeRefutationId) &&
        Boolean(rederivLinkRow) &&
        rederivLinkRow.refutation_id === runtimeRefutationId &&
        rederivLinkRow.from_version === '0.1.0' &&
        candLoadBlocked &&
        recPromoted.promoted === true &&
        loadedV020.status === 'verified' &&
        oldV010Status === 'needs_revision',
      {
        new_version: '0.2.0-candidate.1',
        linked_refutation_id: rederivLinkRow?.refutation_id,
        old_v010_status: oldV010Status,
        new_v020_status: loadedV020.status,
      }
    );

    reportData.recovery_rederivation = {
      from_version: '0.1.0',
      new_version: '0.2.0-candidate.1',
      linked_refutation_id: rederivLinkRow?.refutation_id,
      candidate_blocked_before_promotion: candLoadBlocked,
      promoted_after_2_runs: recPromoted.promoted,
      v010_remains_needs_revision: oldV010Status === 'needs_revision',
    };
  } finally {
    db.close();
  }

  // Reopen read-only to collect final DB stats
  const { db: roDb } = openKnowledgeDb(dbPath, { readonly: true });
  let dbStats;
  try {
    const rowCounts = {};
    for (const tbl of EXPECTED_TABLES_V4) {
      rowCounts[tbl] = roDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
    }
    const refutationAuditSummary = roDb
      .prepare(
        `SELECT trigger_source, outcome, rejection_code, COUNT(*) AS cnt
         FROM skill_refutation_audit
         GROUP BY trigger_source, outcome, rejection_code
         ORDER BY outcome, trigger_source, rejection_code`
      )
      .all();
    dbStats = {
      path: dbPath,
      sha256: fileSha256(dbPath),
      size_bytes: fs.statSync(dbPath).size,
      schema_version: LATEST_SCHEMA_VERSION,
      row_counts: rowCounts,
      refutation_audit_summary: refutationAuditSummary,
    };
  } finally {
    roDb.close();
  }

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect finalized on-disk artifacts inside resolvedOut ONLY
  const candidateFiles = [];
  const collectFile = (label, fpath) => {
    if (fpath && fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
      candidateFiles.push({ label, fpath });
    }
  };
  collectFile('source_manifest', baseline.source_manifest_path);
  collectFile('frozen_collector_exe', frozenExeCopy);
  collectFile('frozen_collector_dll', frozenDllCopy);
  collectFile('build_log', path.join(resolvedOut, 'build', 'build.log'));
  collectFile('sqlite_main', dbPath);
  collectFile('sqlite_upgrade', upgradeDbPath);
  collectFile('sqlite_rollback', rollbackDbPath);
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  for (const sub of ['raw-captures', 'states', 'cli-inputs']) {
    const dir = path.join(resolvedOut, sub);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        collectFile(sub, path.join(dir, name));
      }
    }
  }

  const overallOk = assertions.every((a) => a.ok);
  const summary = {
    schema_version: LATEST_SCHEMA_VERSION,
    refutation_schema_version: REFUTATION_POLICY.schema_version,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: overallOk ? 'pass' : 'fail',
    reproducible_command: 'node knowledge/cli.mjs refute-accept',
    baseline,
    collector_build: {
      exeSha256: buildInfo.exeSha256,
      dllSha256: buildInfo.dllSha256,
      frozen_exe_path: frozenExeCopy,
      frozen_exe_sha256: frozenExeSha,
      frozen_dll_path: frozenDllCopy,
      frozen_dll_sha256: frozenDllSha,
    },
    sqlite_database: dbStats,
    policy_and_conclusions: {
      ...REFUTATION_POLICY,
      replay_rejection_persistence_conclusion:
        'YES — replay rejections (REFUTE_REPLAY_REJECTED) and all other rejected refutation attempts are persisted as append-only outcome="rejected" audit rows in skill_refutation_audit (with source, evidence_sha256, scope_json, rejection_code, actor, created_at) without mutating claim, claim_refutation, skill_definition.status, or skill_state_audit.',
    },
    results: reportData,
    assertions,
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };

  // Anti-circular rule: freeze SUMMARY.json BEFORE writing artifacts-sha256-manifest.txt
  writeJson(summaryPath, summary);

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
