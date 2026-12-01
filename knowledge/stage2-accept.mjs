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
import { linkCaptureCrossSession } from './cross-session.mjs';
import { evaluateDriftRelocation, recordDriftEvent } from './drift.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import {
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import {
  EXPECTED_TABLES,
  EXPECTED_TABLES_V2,
  EXPECTED_TABLES_V3,
  MIGRATION_001_CHECKSUM,
  MIGRATION_002_CHECKSUM,
  MIGRATION_003_CHECKSUM,
  migrateDatabase,
  openKnowledgeDb,
  sha256Hex,
} from './schema.mjs';
import {
  DEFAULT_DEPRECATION_POLICY,
  deprecateSkillVersion,
  deriveRevisedSkillCandidate,
  evaluateAndPromoteSkill,
  loadVerifiedSkill,
  recordSkillRun,
  refuteClaimAndInvalidateSkills,
  registerCandidateSkill,
} from './skill-registry.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

function readFixtureState(proc) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Stage2 fixture get_state timeout'));
      }
    }, 8000);
    let buf = '';
    const onData = (chunk) => {
      buf += String(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!settled && line.startsWith('STATE:')) {
          settled = true;
          clearTimeout(timer);
          proc.stdout.off('data', onData);
          resolve(JSON.parse(line.slice('STATE:'.length)));
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stdin.write('get_state\n', 'utf8');
  });
}

async function launchAndAttachStage2Fixture({
  exePath,
  fixtureScript,
  title,
  variant,
  targetAid,
  rawDir,
  tag,
}) {
  const args = ['-Title', title, '-Variant', variant];
  if (targetAid) args.push('-TargetAid', targetAid);
  const fixture = await startPowershellFixture(fixtureScript, args);
  const client = new McpClient(exePath);
  client.start();
  await client.initialize();
  const attachRes = await client.callTool('app_attach', { pid: fixture.pid, preload_ms: 1200 });
  writeText(path.join(rawDir, `${tag}-attach.json`), attachRes.rawLine + '\n');
  assert(!attachRes.isError, `${tag} app_attach failed: ${attachRes.text}`);

  const snapRes = await client.callTool('app_snapshot', {
    interactive_only: false,
    skip_zero_rect: false,
    max_nodes: 600,
  });
  writeText(path.join(rawDir, `${tag}-snapshot.json`), snapRes.rawLine + '\n');
  assert(!snapRes.isError, `${tag} app_snapshot failed: ${snapRes.text}`);

  return { fixture, client, snapRes };
}

async function cleanupFixtureAndClient(fixture, client) {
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
  if (fixture?.pid) {
    killPidsWindows([fixture.pid]);
  }
  if (fixture?.proc) {
    try {
      fixture.proc.kill('SIGKILL');
    } catch {}
  }
}

export async function runStage2Acceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'stage2-drift-registry'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const startedAt = new Date().toISOString();

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  const rawDir = path.join(resolvedOut, 'raw-captures');
  const receiptDir = path.join(resolvedOut, 'receipts');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(receiptDir, { recursive: true });

  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'stage2-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing fixture script: ${fixtureScript}`);

  const mainDbPath = path.join(resolvedOut, 'stage2.sqlite');
  const upgradeDbPath = path.join(resolvedOut, 'stage2-v2-to-v3-upgrade.sqlite');
  const rollbackDbPath = path.join(resolvedOut, 'stage2-rollback-tests.sqlite');
  for (const p of [mainDbPath, upgradeDbPath, rollbackDbPath]) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) throw new Error(`STAGE2 FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
  };

  const { db, migrationResult: mainMig } = openKnowledgeDb(mainDbPath, {
    migrateIfEmpty: true,
    targetVersion: 3,
  });

  const appKey = `pwsh.exe:${path.basename(fixtureScript)}`;
  let machineResults = {};
  let queryExamples = [];

  try {
    push(
      'S2-SCHEMA-V3',
      'Empty DB migrates cleanly to v3 (19 tables)',
      mainMig.status === 'migrated' &&
        mainMig.version === 3 &&
        mainMig.tables.length === EXPECTED_TABLES_V3.length,
      { version: mainMig.version, table_count: mainMig.tables.length }
    );

    // =========================================================================
    // 1. Selector Drift Live Verification (Window 1 Original -> Window 2 Drifted)
    // =========================================================================
    let w1Fixture = null;
    let w1Client = null;
    let w1Capture = null;
    let w1FirstQid = null;
    try {
      const w1 = await launchAndAttachStage2Fixture({
        exePath: buildInfo.exePath,
        fixtureScript,
        title: 'OrcaUiaStage2Fixture',
        variant: 'Original',
        targetAid: 'driftActionAid_v1',
        rawDir,
        tag: 'w1-original',
      });
      w1Fixture = w1.fixture;
      w1Client = w1.client;
      w1Capture = w1.snapRes.structured.capture;
      const w1TargetNode = w1.snapRes.structured.nodes.find((n) => n.automation_id === 'driftActionAid_v1');
      assert(w1TargetNode, 'W1 original driftActionAid_v1 node missing');
      w1FirstQid = w1TargetNode.qualified_id;

      const ingW1 = ingestMcpResponse(db, {
        input: w1.snapRes.rawLine,
        applicationKey: appKey,
        pinned: true,
        receiptDir,
      });
      assert(ingW1.ok, 'W1 ingest failed');
      linkCaptureCrossSession(db, { captureId: w1Capture.capture_id });
    } finally {
      await cleanupFixtureAndClient(w1Fixture, w1Client);
    }

    await sleep(250);

    // Window 2: Brand new process & window with drifted AutomationId = driftActionAid_v2
    let w2Fixture = null;
    let w2Client = null;
    let w2Cap = null;
    let w2Gen2Cap = null;
    let w2PostCap = null;
    let w2ActRes = null;
    let w2PreState = null;
    let w2PostState = null;
    let driftNegNotFound = null;
    let driftNegAmbig = null;
    let driftNegStale = null;
    let driftNegInsufficient = null;
    let driftPositiveReloc = null;
    let replayEval = null;

    try {
      const w2 = await launchAndAttachStage2Fixture({
        exePath: buildInfo.exePath,
        fixtureScript,
        title: 'OrcaUiaStage2Fixture',
        variant: 'Drifted',
        targetAid: 'driftActionAid_v2',
        rawDir,
        tag: 'w2-drifted',
      });
      w2Fixture = w2.fixture;
      w2Client = w2.client;
      w2Cap = w2.snapRes.structured.capture;
      const w2Gen1ButtonQid = w2.snapRes.structured.nodes.find((n) => n.automation_id === 'driftActionAid_v2')?.qualified_id;
      assert(w2Gen1ButtonQid, 'W2 drifted node missing');

      assert(
        ingestMcpResponse(db, { input: w2.snapRes.rawLine, applicationKey: appKey, pinned: true, receiptDir }).ok,
        'W2 ingest failed'
      );
      linkCaptureCrossSession(db, { captureId: w2Cap.capture_id });

      // Advance generation on W2 so w2Gen1ButtonQid becomes STALE_ID
      const w2SnapGen2 = await w2Client.callTool('app_snapshot', {
        interactive_only: false,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, 'w2-drifted-gen2-snapshot.json'), w2SnapGen2.rawLine + '\n');
      assert(!w2SnapGen2.isError, 'W2 gen2 snapshot failed');
      w2Gen2Cap = w2SnapGen2.structured.capture;
      assert(
        ingestMcpResponse(db, { input: w2SnapGen2.rawLine, applicationKey: appKey, pinned: true, receiptDir }).ok,
        'W2 gen2 ingest failed'
      );
      linkCaptureCrossSession(db, { captureId: w2Gen2Cap.capture_id });

      w2PreState = await readFixtureState(w2Fixture.proc);
      assert(w2PreState.primary_clicks === 0 && w2PreState.secondary_clicks === 0, 'Expected clean 0 initial clicks');

      // Anti-example 0: Replay check (oldCaptureId === newCaptureId) rejected
      replayEval = evaluateDriftRelocation(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w1Capture.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' },
      });
      push(
        'S2-DRIFT-REPLAY-DISTINCTION',
        'Drift evaluator distinguishes genuine cross-process/window drift from replay',
        !replayEval.ok && !replayEval.canExecute && replayEval.driftStatus === 'rejected_replay' && !replayEval.isGenuineDrift,
        replayEval
      );

      // Anti-example 1: Wrong target -> NOT_FOUND / ZERO_MATCH, zero side effects
      const actWrongTarget = await w2Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', aid: 'driftActionAid_v1' },
      });
      writeText(path.join(rawDir, 'w2-neg-not-found.json'), actWrongTarget.rawLine + '\n');
      const stateAfterNeg1 = await readFixtureState(w2Fixture.proc);
      assert(
        ingestMcpResponse(db, {
          input: actWrongTarget.rawLine,
          requestKey: 's2-neg-not-found',
          applicationKey: appKey,
          baselineCaptureId: w2Gen2Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );
      recordDriftEvent(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        driftStatus: 'rejected_not_found',
        isGenuineDrift: true,
        actionExecuted: false,
        readbackVerified: false,
        migrationBasis: { error: actWrongTarget.json?.error, candidate_count: 0 },
        readback: stateAfterNeg1,
      });
      driftNegNotFound = {
        error: actWrongTarget.json?.error,
        candidate_count: actWrongTarget.json?.resolve_failure?.candidate_count ?? 0,
        primary_clicks: stateAfterNeg1.primary_clicks,
        secondary_clicks: stateAfterNeg1.secondary_clicks,
      };
      push(
        'S2-DRIFT-NEG-NOT-FOUND',
        'Old drifted AutomationId / wrong target returns NOT_FOUND with 0 side effects',
        actWrongTarget.isError &&
          actWrongTarget.json?.error === 'NOT_FOUND' &&
          stateAfterNeg1.primary_clicks === 0 &&
          stateAfterNeg1.secondary_clicks === 0,
        driftNegNotFound
      );

      // Anti-example 2: Same-Name Ambiguity -> AMBIGUOUS_MATCH, zero side effects
      const actAmbig = await w2Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', name: 'ApplyDriftAction' },
      });
      writeText(path.join(rawDir, 'w2-neg-ambiguous.json'), actAmbig.rawLine + '\n');
      const stateAfterNeg2 = await readFixtureState(w2Fixture.proc);
      assert(
        ingestMcpResponse(db, {
          input: actAmbig.rawLine,
          requestKey: 's2-neg-ambiguous',
          applicationKey: appKey,
          baselineCaptureId: w2Gen2Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );
      recordDriftEvent(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction' },
        driftStatus: 'rejected_ambiguous',
        isGenuineDrift: true,
        actionExecuted: false,
        readbackVerified: false,
        migrationBasis: {
          error: actAmbig.json?.error,
          candidate_count: actAmbig.json?.resolve_failure?.candidate_count,
        },
        readback: stateAfterNeg2,
      });
      driftNegAmbig = {
        error: actAmbig.json?.error,
        candidate_count: actAmbig.json?.resolve_failure?.candidate_count,
        primary_clicks: stateAfterNeg2.primary_clicks,
        secondary_clicks: stateAfterNeg2.secondary_clicks,
      };
      push(
        'S2-DRIFT-NEG-AMBIGUOUS',
        'Same-Name ambiguous selector without anchor returns AMBIGUOUS_MATCH with 0 side effects',
        actAmbig.isError &&
          actAmbig.json?.error === 'AMBIGUOUS_MATCH' &&
          actAmbig.json?.resolve_failure?.candidate_count === 2 &&
          stateAfterNeg2.primary_clicks === 0 &&
          stateAfterNeg2.secondary_clicks === 0,
        driftNegAmbig
      );

      // Anti-example 3: Stale Generation ID -> STALE_ID, zero side effects
      const actStale = await w2Client.callTool('app_act', {
        action: 'click',
        id: w2Gen1ButtonQid,
      });
      writeText(path.join(rawDir, 'w2-neg-stale-id.json'), actStale.rawLine + '\n');
      const actCrossInstStale = await w2Client.callTool('app_act', {
        action: 'click',
        id: w1FirstQid,
      });
      const stateAfterNeg3 = await readFixtureState(w2Fixture.proc);
      assert(
        ingestMcpResponse(db, {
          input: actStale.rawLine,
          requestKey: 's2-neg-stale-id',
          applicationKey: appKey,
          baselineCaptureId: w2Gen2Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );
      recordDriftEvent(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { id: w2Gen1ButtonQid },
        backupSelector: { id: w1FirstQid },
        driftStatus: 'rejected_stale_id',
        isGenuineDrift: true,
        actionExecuted: false,
        readbackVerified: false,
        migrationBasis: {
          same_window_stale_error: actStale.json?.error,
          cross_instance_stale_error: actCrossInstStale.json?.error,
        },
        readback: stateAfterNeg3,
      });
      driftNegStale = {
        same_window_stale_error: actStale.json?.error,
        cross_instance_stale_error: actCrossInstStale.json?.error,
        primary_clicks: stateAfterNeg3.primary_clicks,
        secondary_clicks: stateAfterNeg3.secondary_clicks,
      };
      push(
        'S2-DRIFT-NEG-STALE-ID',
        'Expired generation ID and cross-instance ID both return STALE_ID with 0 side effects',
        actStale.isError &&
          actStale.json?.error === 'STALE_ID' &&
          actCrossInstStale.isError &&
          actCrossInstStale.json?.error === 'STALE_ID' &&
          stateAfterNeg3.primary_clicks === 0 &&
          stateAfterNeg3.secondary_clicks === 0,
        driftNegStale
      );

      // Anti-example 4: Missing / Non-Unique Backup Evidence -> Pre-action gate rejects, zero side effects
      const missingBackupEval = evaluateDriftRelocation(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction' }, // missing anchor!
      });
      const ambigBackupEval = evaluateDriftRelocation(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'AmbigDriftBtn', anchor: 'PrimaryGroup' },
      });
      const stateAfterNeg4 = await readFixtureState(w2Fixture.proc);
      recordDriftEvent(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'AmbigDriftBtn', anchor: 'PrimaryGroup' },
        driftStatus: 'rejected_insufficient_backup',
        isGenuineDrift: true,
        actionExecuted: false,
        readbackVerified: false,
        migrationBasis: {
          missing_anchor_eval: missingBackupEval.driftStatus,
          ambiguous_anchor_eval: ambigBackupEval.driftStatus,
          ambiguous_candidate_count: ambigBackupEval.candidateCount,
        },
        readback: stateAfterNeg4,
      });
      driftNegInsufficient = {
        missing_anchor_status: missingBackupEval.driftStatus,
        ambiguous_anchor_status: ambigBackupEval.driftStatus,
        ambiguous_candidate_count: ambigBackupEval.candidateCount,
        primary_clicks: stateAfterNeg4.primary_clicks,
        secondary_clicks: stateAfterNeg4.secondary_clicks,
      };
      push(
        'S2-DRIFT-NEG-INSUFFICIENT-BACKUP',
        'Missing or non-unique backup evidence blocks execution before acting with 0 side effects',
        !missingBackupEval.canExecute &&
          missingBackupEval.driftStatus === 'rejected_insufficient_backup' &&
          !ambigBackupEval.canExecute &&
          ambigBackupEval.driftStatus === 'rejected_ambiguous' &&
          ambigBackupEval.candidateCount === 2 &&
          stateAfterNeg4.primary_clicks === 0 &&
          stateAfterNeg4.secondary_clicks === 0,
        driftNegInsufficient
      );

      // Positive Live Drift Relocation + Harmless Action + Independent Readback
      driftPositiveReloc = evaluateDriftRelocation(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' },
      });
      assert(driftPositiveReloc.ok && driftPositiveReloc.canExecute, 'Positive drift relocation failed');

      w2ActRes = await w2Client.callTool('app_act', {
        action: 'click',
        target: driftPositiveReloc.liveSelectorForAct,
        changes: true,
      });
      writeText(path.join(rawDir, 'w2-pos-relocated-click.json'), w2ActRes.rawLine + '\n');
      assert(!w2ActRes.isError && w2ActRes.json?.ok === true, `Relocated click failed: ${w2ActRes.text}`);

      const w2ActIng = ingestMcpResponse(db, {
        input: w2ActRes.rawLine,
        requestKey: 's2-pos-w2-click',
        applicationKey: appKey,
        baselineCaptureId: w2Gen2Cap.capture_id,
        pinned: true,
        receiptDir,
      });
      assert(w2ActIng.ok, 'W2 action ingest failed');

      w2PostState = await readFixtureState(w2Fixture.proc);
      const w2PostSnap = await w2Client.callTool('app_snapshot', {
        interactive_only: false,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, 'w2-pos-post-snapshot.json'), w2PostSnap.rawLine + '\n');
      assert(!w2PostSnap.isError, 'W2 post snapshot failed');
      w2PostCap = w2PostSnap.structured.capture;
      assert(
        ingestMcpResponse(db, {
          input: w2PostSnap.rawLine,
          applicationKey: appKey,
          baselineCaptureId: w2Gen2Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );

      const postPrimaryLabel = w2PostSnap.structured.nodes.find((n) => n.automation_id === 'primaryStatusLabel');
      const postSecondaryLabel = w2PostSnap.structured.nodes.find((n) => n.automation_id === 'secondaryStatusLabel');
      const readbackOk =
        w2PostState.primary_clicks === 1 &&
        w2PostState.secondary_clicks === 0 &&
        postPrimaryLabel?.name === 'PrimaryClicks: 1' &&
        postSecondaryLabel?.name === 'SecondaryClicks: 0';

      recordDriftEvent(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w2Gen2Cap.capture_id,
        postActionCaptureId: w2PostCap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' },
        driftStatus: 'relocated_verified',
        isGenuineDrift: true,
        actionExecuted: true,
        readbackVerified: readbackOk,
        migrationBasis: driftPositiveReloc.migrationBasis,
        readback: {
          fixture_state: w2PostState,
          ui_primary_label: postPrimaryLabel?.name,
          ui_secondary_label: postSecondaryLabel?.name,
          resolved: w2ActRes.json.resolved,
        },
      });

      push(
        'S2-DRIFT-LIVE-POSITIVE',
        'Relocates drifted AutomationId (v1->v2) in new process/window via unique type+name+anchor and verifies independent readback',
        driftPositiveReloc.migrationBasis.old_automation_id === 'driftActionAid_v1' &&
          driftPositiveReloc.migrationBasis.new_automation_id === 'driftActionAid_v2' &&
          w2ActRes.json.resolved?.match_basis === 'live_selector:type+name+anchor' &&
          w2ActRes.json.resolved?.automation_id === 'driftActionAid_v2' &&
          w2ActRes.json.resolved?.candidate_count === 1 &&
          readbackOk,
        {
          old_capture_id: w1Capture.capture_id,
          new_capture_id: w2Gen2Cap.capture_id,
          post_capture_id: w2PostCap.capture_id,
          old_aid: 'driftActionAid_v1',
          new_aid: w2ActRes.json.resolved?.automation_id,
          match_basis: w2ActRes.json.resolved?.match_basis,
          readback: w2PostState,
        }
      );
    } finally {
      await cleanupFixtureAndClient(w2Fixture, w2Client);
    }

    await sleep(250);

    // =========================================================================
    // 2. Third Independent Live Process/Window (for 2nd Qualifying Skill Run)
    // =========================================================================
    let w3Fixture = null;
    let w3Client = null;
    let w3Cap = null;
    let w3PostCap = null;
    let w3ActRes = null;
    let w3PostState = null;

    try {
      const w3 = await launchAndAttachStage2Fixture({
        exePath: buildInfo.exePath,
        fixtureScript,
        title: 'OrcaUiaStage2Fixture',
        variant: 'Drifted',
        targetAid: 'driftActionAid_v3',
        rawDir,
        tag: 'w3-drifted',
      });
      w3Fixture = w3.fixture;
      w3Client = w3.client;
      w3Cap = w3.snapRes.structured.capture;
      assert(
        ingestMcpResponse(db, { input: w3.snapRes.rawLine, applicationKey: appKey, pinned: true, receiptDir }).ok
      );
      linkCaptureCrossSession(db, { captureId: w3Cap.capture_id });

      const w3Reloc = evaluateDriftRelocation(db, {
        oldCaptureId: w1Capture.capture_id,
        newCaptureId: w3Cap.capture_id,
        oldSelector: { type: 'Button', aid: 'driftActionAid_v1' },
        backupSelector: { type: 'Button', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' },
      });
      assert(w3Reloc.ok && w3Reloc.canExecute, 'W3 drift relocation failed');

      w3ActRes = await w3Client.callTool('app_act', {
        action: 'click',
        target: w3Reloc.liveSelectorForAct,
        changes: true,
      });
      writeText(path.join(rawDir, 'w3-pos-relocated-click.json'), w3ActRes.rawLine + '\n');
      assert(!w3ActRes.isError && w3ActRes.json?.ok === true, 'W3 relocated click failed');
      assert(
        ingestMcpResponse(db, {
          input: w3ActRes.rawLine,
          requestKey: 's2-pos-w3-click',
          applicationKey: appKey,
          baselineCaptureId: w3Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );

      w3PostState = await readFixtureState(w3Fixture.proc);
      const w3PostSnap = await w3Client.callTool('app_snapshot', {
        interactive_only: false,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, 'w3-pos-post-snapshot.json'), w3PostSnap.rawLine + '\n');
      assert(!w3PostSnap.isError, 'W3 post snapshot failed');
      w3PostCap = w3PostSnap.structured.capture;
      assert(
        ingestMcpResponse(db, {
          input: w3PostSnap.rawLine,
          applicationKey: appKey,
          baselineCaptureId: w3Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok
      );

      const w3Label = w3PostSnap.structured.nodes.find((n) => n.automation_id === 'primaryStatusLabel');
      assert(
        w3PostState.primary_clicks === 1 &&
          w3PostState.secondary_clicks === 0 &&
          w3Label?.name === 'PrimaryClicks: 1',
        'W3 independent readback failed'
      );
    } finally {
      await cleanupFixtureAndClient(w3Fixture, w3Client);
    }

    // =========================================================================
    // 3. Skill Registry, Conflict, Promotion Gate, Anti-Examples, Refutation & Re-derivation
    // =========================================================================
    // Create verified supporting claims backed by real capture/action_step evidence
    const w2TargetObs = db
      .prepare('SELECT ordinal, json_pointer FROM observation WHERE capture_id = ? AND automation_id = ?')
      .get(w2Gen2Cap.capture_id, 'driftActionAid_v2');

    createClaim(db, {
      claimId: 'claim_s2_drift_relocation',
      claimType: 'selector_drift_relocation',
      subjectKey: `${appKey}:Button:ApplyDriftAction@PrimaryGroup`,
      statement: 'When AutomationId drifts from driftActionAid_v1 across new processes/windows, unique backup locator {type:Button, name:ApplyDriftAction, anchor:PrimaryGroup} relocates unambiguously and succeeds with independent readback.',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'stage2-accept',
      evidence: [
        {
          targetTable: 'observation',
          captureId: w2Gen2Cap.capture_id,
          observationOrdinal: w2TargetObs.ordinal,
          jsonPointer: w2TargetObs.json_pointer,
          valueExcerpt: JSON.stringify({ aid: 'driftActionAid_v2', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' }),
        },
        {
          targetTable: 'action_step',
          actionRequestKey: 's2-pos-w2-click',
          actionStepIndex: 1,
          jsonPointer: '/outcomes',
          valueExcerpt: JSON.stringify(w2ActRes.json.outcomes),
        },
      ],
    });

    createClaim(db, {
      claimId: 'claim_s2_independent_readback_anchor',
      claimType: 'action_outcome',
      subjectKey: 's2-pos-w3-click:1',
      statement: 'Anchored Button ApplyDriftAction inside PrimaryGroup increments PrimaryClicks without touching SecondaryGroup decoy.',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'stage2-accept',
      evidence: [
        {
          targetTable: 'action_step',
          actionRequestKey: 's2-pos-w3-click',
          actionStepIndex: 1,
          jsonPointer: '/resolved',
          valueExcerpt: JSON.stringify(w3ActRes.json.resolved),
        },
        {
          targetTable: 'capture',
          captureId: w3PostCap.capture_id,
          jsonPointer: '/capture',
          valueExcerpt: JSON.stringify({ primary_clicks: w3PostState.primary_clicks, secondary_clicks: w3PostState.secondary_clicks }),
        },
      ],
    });

    const skillId = 'stage2.fixture.apply_drift_action';
    const v1SkillVersion = '0.1.0-candidate.1';
    const envSpecV1 = {
      os: 'windows',
      collector_name: 'orca-uia',
      collector_version: '0.7.0',
      application_key: appKey,
      context_scope: 'OrcaUiaStage2Fixture',
    };
    const ruleSummaryV1 = 'Click Button ApplyDriftAction anchored to PrimaryGroup (drift fallback from driftActionAid_v1)';
    const ruleSpecV1 = {
      action: 'click',
      primary_selector: { type: 'Button', aid: 'driftActionAid_v1' },
      backup_selector: { type: 'Button', name: 'ApplyDriftAction', anchor: 'PrimaryGroup' },
      require_candidate_count: 1,
      independent_readback: 'primaryStatusLabel == PrimaryClicks: +1',
    };

    const reg1 = registerCandidateSkill(db, {
      skillId,
      version: v1SkillVersion,
      ruleSummary: ruleSummaryV1,
      ruleSpec: ruleSpecV1,
      envSpec: envSpecV1,
      claimIds: ['claim_s2_drift_relocation', 'claim_s2_independent_readback_anchor'],
      deprecationPolicy: DEFAULT_DEPRECATION_POLICY,
    });
    const regIdempotent = registerCandidateSkill(db, {
      skillId,
      version: v1SkillVersion,
      ruleSummary: ruleSummaryV1,
      ruleSpec: ruleSpecV1,
      envSpec: envSpecV1,
      claimIds: ['claim_s2_drift_relocation', 'claim_s2_independent_readback_anchor'],
    });

    let ruleConflictThrown = false;
    try {
      registerCandidateSkill(db, {
        skillId,
        version: v1SkillVersion,
        ruleSummary: 'DIFFERENT RULE SUMMARY',
        ruleSpec: { ...ruleSpecV1, action: 'toggle' },
        envSpec: envSpecV1,
        claimIds: ['claim_s2_drift_relocation'],
      });
    } catch (err) {
      ruleConflictThrown = err.code === 'SKILL_RULE_CONFLICT';
    }

    let candidateLoadBlocked = false;
    try {
      loadVerifiedSkill(db, { skillId, version: v1SkillVersion });
    } catch (err) {
      candidateLoadBlocked = err.code === 'SKILL_LOAD_BLOCKED';
    }

    push(
      'S2-SKILL-REGISTER-AND-CONFLICT',
      'Candidate registration is idempotent on identical rule_digest, rejects SKILL_RULE_CONFLICT on different rules, and blocks loading candidate status',
      reg1.status === 'registered' &&
        regIdempotent.status === 'idempotent_noop' &&
        ruleConflictThrown &&
        candidateLoadBlocked,
      {
        rule_digest: reg1.ruleDigest,
        env_fingerprint: reg1.envFingerprint,
        rule_conflict_rejected: ruleConflictThrown,
        candidate_load_blocked: candidateLoadBlocked,
      }
    );

    // Promotion Anti-Examples (ALL must fail to qualify or promote)
    const runDry = recordSkillRun(db, {
      runId: 'run_neg_dry',
      skillId,
      version: v1SkillVersion,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w2Gen2Cap.window.pid,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      isDryRun: true,
      readbackOk: true,
      runSucceeded: true,
    });
    const runReplay = recordSkillRun(db, {
      runId: 'run_neg_replay',
      skillId,
      version: v1SkillVersion,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w2Gen2Cap.window.pid,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      isReplay: true,
      readbackOk: true,
      runSucceeded: true,
    });
    const runCrossEnv = recordSkillRun(db, {
      runId: 'run_neg_cross_env',
      skillId,
      version: v1SkillVersion,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: sha256Hex(Buffer.from('different-os-or-app-env', 'utf8')),
      windowPid: w2Gen2Cap.window.pid,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      readbackOk: true,
      runSucceeded: true,
    });
    const runFailed = recordSkillRun(db, {
      runId: 'run_neg_failed',
      skillId,
      version: v1SkillVersion,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w2Gen2Cap.window.pid,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      readbackOk: false,
      runSucceeded: false,
    });

    // Record Real Qualifying Run #1 (W2)
    const runReal1 = recordSkillRun(db, {
      runId: 'run_real_1_w2',
      skillId,
      version: v1SkillVersion,
      runAt: w2PostCap.captured_at,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w2Gen2Cap.window.pid,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      actionRequestKey: 's2-pos-w2-click',
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: true,
      readbackEvidence: { fixture_state: w2PostState, post_capture_id: w2PostCap.capture_id },
      runSucceeded: true,
    });

    // Duplicate receipt checks: same run_id throws SKILL_DUPLICATE_RUN_ID; same capture_id/pid/hwnd is disqualified
    let dupRunIdRejected = false;
    try {
      recordSkillRun(db, {
        runId: 'run_real_1_w2',
        skillId,
        version: v1SkillVersion,
        dbPath: mainDbPath,
        captureId: w2Gen2Cap.capture_id,
        envFingerprint: reg1.envFingerprint,
        windowPid: w2Gen2Cap.window.pid,
        windowHwndDec: w2Gen2Cap.window.hwnd_dec,
        collectorInstanceId: w2Gen2Cap.collector.instance_id,
        readbackOk: true,
        runSucceeded: true,
      });
    } catch (err) {
      dupRunIdRejected = err.code === 'SKILL_DUPLICATE_RUN_ID';
    }

    const runDupCapture = recordSkillRun(db, {
      runId: 'run_neg_dup_capture',
      skillId,
      version: v1SkillVersion,
      dbPath: mainDbPath,
      captureId: w2Gen2Cap.capture_id,
      postCaptureId: w2PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w2Gen2Cap.window.pid + 99999,
      windowHwndDec: w2Gen2Cap.window.hwnd_dec + 99999,
      collectorInstanceId: w2Gen2Cap.collector.instance_id,
      readbackOk: true,
      runSucceeded: true,
    });

    const promoPremature = evaluateAndPromoteSkill(db, { skillId, version: v1SkillVersion });

    // Refuted-claim run guard on a separate candidate skill
    createClaim(db, {
      claimId: 'claim_s2_to_be_refuted_guard',
      claimType: 'action_outcome',
      subjectKey: 's2-pos-w2-click:1',
      statement: 'Guard claim that will be refuted before promotion',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'stage2-accept',
      evidence: [
        {
          targetTable: 'capture',
          captureId: w2PostCap.capture_id,
          jsonPointer: '/capture',
          valueExcerpt: 'guard',
        },
      ],
    });
    const guardSkillId = 'stage2.fixture.refuted_claim_guard';
    const regGuard = registerCandidateSkill(db, {
      skillId: guardSkillId,
      version: '0.1.0-candidate.1',
      ruleSummary: 'Guard candidate skill for refuted-claim promotion rejection',
      ruleSpec: { action: 'click', target: { aid: 'driftActionAid_v2' } },
      envSpec: envSpecV1,
      claimIds: ['claim_s2_to_be_refuted_guard'],
    });
    refuteClaimAndInvalidateSkills(db, {
      claimId: 'claim_s2_to_be_refuted_guard',
      reason: 'pre_promotion_refutation_test',
      refutedBy: 'stage2-accept',
    });
    const runOnRefuted = recordSkillRun(db, {
      runId: 'run_neg_refuted_claim',
      skillId: guardSkillId,
      version: '0.1.0-candidate.1',
      dbPath: mainDbPath,
      captureId: w3Cap.capture_id,
      envFingerprint: regGuard.envFingerprint,
      windowPid: w3Cap.window.pid,
      windowHwndDec: w3Cap.window.hwnd_dec,
      collectorInstanceId: w3Cap.collector.instance_id,
      readbackOk: true,
      runSucceeded: true,
    });
    const promoRefutedGuard = evaluateAndPromoteSkill(db, {
      skillId: guardSkillId,
      version: '0.1.0-candidate.1',
    });

    push(
      'S2-SKILL-PROMOTE-ANTI-EXAMPLES',
      'Dry-run, replay, cross-env, failed run, duplicate receipt/capture, and refuted-claim runs all fail to promote',
      !runDry.countsForPromotion &&
        !runReplay.countsForPromotion &&
        !runCrossEnv.countsForPromotion &&
        !runFailed.countsForPromotion &&
        dupRunIdRejected &&
        !runDupCapture.countsForPromotion &&
        runReal1.countsForPromotion &&
        !promoPremature.promoted &&
        promoPremature.qualifyingRunCount === 1 &&
        !runOnRefuted.countsForPromotion &&
        !promoRefutedGuard.promoted,
      {
        dry_run_reason: runDry.disqualificationReason,
        replay_reason: runReplay.disqualificationReason,
        cross_env_reason: runCrossEnv.disqualificationReason,
        failed_reason: runFailed.disqualificationReason,
        dup_run_id_rejected: dupRunIdRejected,
        dup_capture_reason: runDupCapture.disqualificationReason,
        premature_promo: promoPremature,
        refuted_claim_run_reason: runOnRefuted.disqualificationReason,
        refuted_promo: promoRefutedGuard,
      }
    );

    // Record Real Qualifying Run #2 (W3: new PID, new HWND, new capture_id) -> Promote!
    const runReal2 = recordSkillRun(db, {
      runId: 'run_real_2_w3',
      skillId,
      version: v1SkillVersion,
      runAt: w3PostCap.captured_at,
      dbPath: mainDbPath,
      captureId: w3Cap.capture_id,
      postCaptureId: w3PostCap.capture_id,
      envFingerprint: reg1.envFingerprint,
      windowPid: w3Cap.window.pid,
      windowHwndDec: w3Cap.window.hwnd_dec,
      collectorInstanceId: w3Cap.collector.instance_id,
      actionRequestKey: 's2-pos-w3-click',
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: true,
      readbackEvidence: { fixture_state: w3PostState, post_capture_id: w3PostCap.capture_id },
      runSucceeded: true,
    });
    const promoSuccess = evaluateAndPromoteSkill(db, { skillId, version: v1SkillVersion });
    const loadedVerified = loadVerifiedSkill(db, { skillId });

    push(
      'S2-SKILL-PROMOTE-VERIFIED',
      '2 distinct real runs across new processes and windows promote Skill to verified and allow loadVerifiedSkill',
      runReal2.countsForPromotion &&
        promoSuccess.promoted &&
        promoSuccess.status === 'verified' &&
        promoSuccess.qualifyingRunCount === 2 &&
        loadedVerified.version === v1SkillVersion &&
        loadedVerified.status === 'verified',
      {
        qualifying_run_ids: promoSuccess.qualifyingRunIds,
        loaded_version: loadedVerified.version,
        loaded_status: loadedVerified.status,
      }
    );

    // Refute claim -> Immediate needs_revision + block load -> Re-derivation creates new candidate version
    const refuteRes = refuteClaimAndInvalidateSkills(db, {
      claimId: 'claim_s2_drift_relocation',
      reason: 'post_promotion_drift_counterexample_simulated',
      refutedBy: 'stage2-accept',
      evidence: { detail: 'Simulated refutation verifying immediate needs_revision transition and load block' },
    });

    let loadBlockedAfterRefute = false;
    try {
      loadVerifiedSkill(db, { skillId });
    } catch (err) {
      loadBlockedAfterRefute = err.code === 'SKILL_LOAD_BLOCKED';
    }

    let sameVersionRederiveBlocked = false;
    try {
      deriveRevisedSkillCandidate(db, {
        skillId,
        fromVersion: v1SkillVersion,
        newVersion: v1SkillVersion,
        ruleSummary: ruleSummaryV1,
        ruleSpec: ruleSpecV1,
        envSpec: envSpecV1,
        claimIds: ['claim_s2_independent_readback_anchor'],
      });
    } catch (err) {
      sameVersionRederiveBlocked = err.code === 'SKILL_REDERIVE_REQUIRES_NEW_VERSION';
    }

    const v2SkillVersion = '0.2.0-candidate.1';
    const rederiveRes = deriveRevisedSkillCandidate(db, {
      skillId,
      fromVersion: v1SkillVersion,
      newVersion: v2SkillVersion,
      ruleSummary: 'Click Button ApplyDriftAction anchored to PrimaryGroup (re-derived post-refutation)',
      ruleSpec: { ...ruleSpecV1, revision: 2 },
      envSpec: envSpecV1,
      claimIds: ['claim_s2_independent_readback_anchor'],
    });

    let loadBlockedOnNewCandidate = false;
    try {
      loadVerifiedSkill(db, { skillId });
    } catch (err) {
      loadBlockedOnNewCandidate = err.code === 'SKILL_LOAD_BLOCKED';
    }

    const v1RowAfterRederive = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, v1SkillVersion);

    // Separate deprecation policy test on an isolated retirement record
    const depSkillId = 'stage2.fixture.deprecation_policy_demo';
    const regDep = registerCandidateSkill(db, {
      skillId: depSkillId,
      version: '0.1.0',
      ruleSummary: 'Demo skill for explicit deprecation policy audit',
      ruleSpec: { action: 'click', target: { aid: 'counterBtn' } },
      envSpec: envSpecV1,
      claimIds: ['claim_s2_independent_readback_anchor'],
    });
    const depRes = deprecateSkillVersion(db, {
      skillId: depSkillId,
      version: '0.1.0',
      reason: 'Superseded by verified replacement under separate deprecation policy',
      supersededByVersion: '0.2.0',
    });
    let deprecatedLoadBlocked = false;
    try {
      loadVerifiedSkill(db, { skillId: depSkillId, version: '0.1.0' });
    } catch (err) {
      deprecatedLoadBlocked = err.code === 'SKILL_LOAD_BLOCKED';
    }

    const auditTrail = db
      .prepare('SELECT audit_id, version, from_status, to_status, trigger_kind FROM skill_state_audit WHERE skill_id = ? ORDER BY audit_id ASC')
      .all(skillId);

    push(
      'S2-SKILL-REFUTE-AND-REDERIVE',
      'Claim refutation immediately transitions Skill to needs_revision, blocks load, requires new candidate version on re-derivation, and separates deprecation policy',
      refuteRes.transitionedSkills.some((t) => t.version === v1SkillVersion && t.to_status === 'needs_revision') &&
        loadBlockedAfterRefute &&
        sameVersionRederiveBlocked &&
        rederiveRes.status === 'registered' &&
        rederiveRes.skillStatus === 'candidate' &&
        v1RowAfterRederive.status === 'needs_revision' &&
        loadBlockedOnNewCandidate &&
        depRes.status === 'deprecated' &&
        deprecatedLoadBlocked &&
        auditTrail.length >= 4,
      {
        refuted_transition: refuteRes.transitionedSkills,
        load_blocked_after_refute: loadBlockedAfterRefute,
        same_version_rederive_blocked: sameVersionRederiveBlocked,
        rederived_version: rederiveRes.version,
        rederived_status: rederiveRes.skillStatus,
        v1_preserved_status: v1RowAfterRederive.status,
        deprecation_demo_status: depRes.status,
        audit_trail: auditTrail,
      }
    );

    // =========================================================================
    // Executable SQL Query Examples
    // =========================================================================
    const q1Sql = `SELECT drift_id, drift_status, is_genuine_drift, action_executed, readback_verified, old_capture_id, new_capture_id, post_action_capture_id, migration_basis_json FROM selector_drift_event ORDER BY created_at, drift_id;`;
    const q1Rows = db.prepare(q1Sql).all();

    const q2Sql = `SELECT d.skill_id, d.version, d.status, d.derived_from_version, d.rule_digest, d.env_fingerprint, COUNT(r.run_id) AS run_count, SUM(CASE WHEN r.counts_for_promotion = 1 THEN 1 ELSE 0 END) AS qualifying_run_count FROM skill_definition d LEFT JOIN skill_run r ON r.skill_id = d.skill_id AND r.version = d.version GROUP BY d.skill_id, d.version ORDER BY d.skill_id, d.version;`;
    const q2Rows = db.prepare(q2Sql).all();

    const q3Sql = `SELECT a.audit_id, a.skill_id, a.version, a.from_status, a.to_status, a.trigger_kind, a.reason, a.transitioned_at FROM skill_state_audit a ORDER BY a.audit_id ASC;`;
    const q3Rows = db.prepare(q3Sql).all();

    const q4Sql = `SELECT r.run_id, r.skill_id, r.version, r.capture_id, r.window_pid, r.window_hwnd_dec, r.is_dry_run, r.is_replay, r.run_succeeded, r.readback_ok, r.counts_for_promotion, r.disqualification_reason FROM skill_run r ORDER BY r.recorded_at, r.run_id;`;
    const q4Rows = db.prepare(q4Sql).all();

    queryExamples = [
      {
        id: 'Q1_selector_drift_events',
        title: 'Inspect live verified selector drift relocation and all 4 rejected anti-examples',
        sql: q1Sql,
        rows: q1Rows,
      },
      {
        id: 'Q2_skill_registry_versions_and_runs',
        title: 'Inspect registered skill versions, rule digests, statuses, and qualifying run counts',
        sql: q2Sql,
        rows: q2Rows,
      },
      {
        id: 'Q3_skill_state_transition_audit',
        title: 'Trace full state transition audit log (candidate -> verified -> needs_revision & re-derivation)',
        sql: q3Sql,
        rows: q3Rows,
      },
      {
        id: 'Q4_skill_run_disqualifications',
        title: 'Inspect qualifying runs vs dry_run/replay/cross_env/failed/duplicate/refuted disqualifications',
        sql: q4Sql,
        rows: q4Rows,
      },
    ];
    writeJson(path.join(resolvedOut, 'query-examples.json'), queryExamples);
    writeText(
      path.join(resolvedOut, 'query-examples.md'),
      queryExamples
        .map(
          (q) =>
            `## ${q.id}: ${q.title}\n\n\`\`\`sql\n${q.sql}\n\`\`\`\n\n\`\`\`json\n${JSON.stringify(q.rows, null, 2)}\n\`\`\`\n`
        )
        .join('\n')
    );

    machineResults = {
      selector_drift: {
        w1_original_capture_id: w1Capture.capture_id,
        w2_drifted_gen2_capture_id: w2Gen2Cap.capture_id,
        w2_post_capture_id: w2PostCap.capture_id,
        w3_drifted_capture_id: w3Cap.capture_id,
        w3_post_capture_id: w3PostCap.capture_id,
        positive_relocation: {
          old_aid: 'driftActionAid_v1',
          new_aid: w2ActRes.json.resolved?.automation_id,
          match_basis: w2ActRes.json.resolved?.match_basis,
          candidate_count: w2ActRes.json.resolved?.candidate_count,
          readback: w2PostState,
        },
        anti_examples_zero_side_effects: {
          not_found: driftNegNotFound,
          ambiguous: driftNegAmbig,
          stale_id: driftNegStale,
          insufficient_backup: driftNegInsufficient,
          replay_distinction: {
            drift_status: replayEval.driftStatus,
            is_genuine_drift: replayEval.isGenuineDrift,
          },
        },
      },
      skill_registry: {
        skill_id: skillId,
        v1_version: v1SkillVersion,
        v2_rederived_version: v2SkillVersion,
        rule_digest: reg1.ruleDigest,
        env_fingerprint: reg1.envFingerprint,
        rule_conflict_rejected: ruleConflictThrown,
        promotion_qualifying_runs: promoSuccess.qualifyingRunIds,
        refuted_claim_id: 'claim_s2_drift_relocation',
        load_blocked_when_candidate: candidateLoadBlocked,
        load_blocked_when_needs_revision: loadBlockedAfterRefute,
        same_version_rederive_rejected: sameVersionRederiveBlocked,
        deprecation_policy_tested: {
          skill_id: depSkillId,
          status: depRes.status,
          load_blocked: deprecatedLoadBlocked,
        },
      },
    };
  } finally {
    db.close();
  }

  // =========================================================================
  // 4. Rollback & v2->v3 Upgrade Verification
  // =========================================================================
  {
    const { db: rdb } = openKnowledgeDb(rollbackDbPath, { migrateIfEmpty: true, targetVersion: 2 });
    try {
      let mig003RolledBack = false;
      try {
        migrateDatabase(rdb, { targetVersion: 3, injectFailInMigration003: true });
      } catch (err) {
        mig003RolledBack = String(err.message).includes('INJECTED_MIGRATION_003_FAILURE');
      }
      const migAfter = migrateDatabase(rdb, { targetVersion: 2 });
      const tablesAfter = rdb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((r) => r.name);
      push(
        'S2-ROLLBACK-003-MIGRATION',
        'Failed 003 migration rolls back cleanly leaving v2 schema (13 tables) intact',
        mig003RolledBack &&
          migAfter.version === 2 &&
          JSON.stringify(tablesAfter) === JSON.stringify([...EXPECTED_TABLES_V2].sort()),
        { mig003_rolled_back: mig003RolledBack, table_count: tablesAfter.length }
      );
    } finally {
      rdb.close();
    }
  }

  {
    const { db: udb } = openKnowledgeDb(upgradeDbPath, { migrateIfEmpty: true, targetVersion: 2 });
    try {
      const capObj = {
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: '# nodes=1 elapsed_ms=1 truncated=false unreadable=0 max_depth=0' }],
          isError: false,
          structuredContent: {
            capture: {
              capture_id: 'cap_v2_pre_upgrade',
              captured_at: '2026-12-01T09:00:00+08:00',
              tool: 'app_snapshot',
              collector: {
                instance_id: 'inst_v2_upg',
                name: 'orca-uia',
                version: '0.7.0',
                build: 'release|synthetic',
                build_fingerprint: { configuration: 'Release', git_head: '75beda9a36941f80e855977077a86f95e93a5557', git_dirty: false, source_sha256: '0'.repeat(64) },
              },
              protocol_version: '2025-03-26',
              window: { hwnd: '0x1234', hwnd_dec: 4660, pid: 1234, title: 'V2UpgradeWin' },
              snapshot_generation: 1,
              snapshot_token: 'g1:inst_v2_upg',
              effective_params: { interactive_only: false, max_nodes: 600, breadth_first: false, skip_zero_rect: false },
              counts: { nodes: 1, emitted: 1, unreadable: 0, max_depth: 0, truncated: false, elapsed_ms: 1 },
              scope: { mode: 'full_snapshot', complete_window_coverage: true, traversal: 'depth_first', interactive_only: false, exclude_offscreen: false, skip_zero_rect: false, max_nodes: 600, truncated: false, partial: false, unreadable_count: 0, can_prove_absence: true },
            },
            snapshot_generation: 1,
            nodes: [{ id: 'e1', qualified_id: 'e1@g1:inst_v2_upg', type: 'Button', name: 'UpgradeBtn', automation_id: 'upgBtn', depth: 0, unreadable: false }],
          },
        },
      };
      ingestMcpResponse(udb, { input: capObj, applicationKey: 'v2-upg-app', receiptDir });
      linkCaptureCrossSession(udb, { captureId: 'cap_v2_pre_upgrade' });
      const preEntities = udb.prepare('SELECT COUNT(*) AS cnt FROM persistent_entity').get().cnt;
      const upg3 = migrateDatabase(udb, { targetVersion: 3 });
      const upg3Rerun = migrateDatabase(udb, { targetVersion: 3 });
      const postEntities = udb.prepare('SELECT COUNT(*) AS cnt FROM persistent_entity').get().cnt;
      push(
        'S2-MIGRATE-002-TO-003',
        'Upgrading existing 002 DB to 003 preserves all v1/v2 data and is idempotent on rerun',
        upg3.status === 'migrated' &&
          upg3.version === 3 &&
          upg3.migrations.length === 3 &&
          upg3Rerun.status === 'already_migrated' &&
          preEntities === 1 &&
          postEntities === 1,
        { migrations: upg3.migrations.length, pre_entities: preEntities, post_entities: postEntities }
      );
    } finally {
      udb.close();
    }
  }

  let mainDbStats = null;
  {
    const { db: ronly } = openKnowledgeDb(mainDbPath, { readonly: true });
    try {
      const counts = {};
      for (const tbl of EXPECTED_TABLES_V3) {
        counts[tbl] = ronly.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      mainDbStats = {
        path: mainDbPath,
        sha256: fileSha256(mainDbPath),
        size_bytes: fs.statSync(mainDbPath).size,
        schema_version: 3,
        row_counts: counts,
      };
    } finally {
      ronly.close();
    }
  }

  const coverageAndGapReport = {
    collector_version: '0.7.0',
    collector_commit: '75beda9a36941f80e855977077a86f95e93a5557',
    schema_version: 3,
    migration_checksums: {
      v1: MIGRATION_001_CHECKSUM,
      v2: MIGRATION_002_CHECKSUM,
      v3: MIGRATION_003_CHECKSUM,
    },
    path_selector_070_gap_and_minimal_suggestion: {
      observed_in_070:
        'src/Engine.cs ResolveTargetWithMeta/ResolveSelectorWithMeta only supports id, type, name, name_contains, aid/automation_id, anchor, and index; structural path selectors are absent. Furthermore, app_snapshot always emits scope.exclude_offscreen=true, causing depth>0 nodes without AutomationId to record ancestor_path_completeness="partial".',
      stage2_workaround_used:
        'Verified unique backup evidence using interactive_only=false snapshots (exposing named GroupBox ancestor PrimaryGroup) combined with orca-uia 0.7.0 live anchor+type+name selector and strict candidate_count===1 pre-action check.',
      minimal_future_collector_change_suggestion:
        'In a future collector release (without touching 0.7.0 src/), add an optional path array/string predicate to ResolveSelectorWithMeta plus an opt-in include_offscreen flag on app_snapshot so ancestor_path_completeness can reach "complete" for depth>0 controls.',
    },
    archived_experiment_20_comparison: {
      source_commit: 'e7ca03e80a58c977fbb52040f4ec0392ded9051d',
      source_module: 'knowledge/skill.mjs',
      archived_skill_id: 'win32.mouse_properties.pointer_speed',
      archived_version: '0.1.0-candidate.1',
      status_in_this_run: 'archived_reference_only_not_reexecuted',
      note: 'Referenced strictly as archived historical provenance; OS pointer speed (SPI_SETMOUSESPEED) was NOT mutated in Stage 2.',
      generalization_boundaries: [
        'Cross-device boundary: DPI scaling, Windows build/locale differences (localized Name vs ControlType labels), and hardware/driver differences are not generalized across machines without re-verifying env_fingerprint.',
        'Cross-application boundary: Win32 main.cpl,,2 TrackBar behavior (TBM_GETPOS) and WinForms GroupBox anchor behavior do not generalize automatically to WPF, Chromium/Electron deep trees (FindAllDescendants limitation), or sandbox-isolated WinUI ms-settings surfaces.',
      ],
    },
    deprecation_policy_note:
      'Refuted claims conservatively transition referencing Skills immediately to needs_revision (blocking loadVerifiedSkill and preserving skill_state_audit) and require re-derivation into a new candidate version; deprecated is reserved for explicit retirement of superseded versions.',
  };
  writeJson(path.join(resolvedOut, 'coverage-and-limitations.json'), coverageAndGapReport);
  writeText(
    path.join(resolvedOut, 'coverage-and-limitations.md'),
    [
      '# Stage 2 Selector Drift & Skill Registry Coverage and Gaps',
      '',
      '## 0.7.0 Missing `path` Selector Gap & Minimal Future Suggestion',
      `- **Observed in 0.7.0**: ${coverageAndGapReport.path_selector_070_gap_and_minimal_suggestion.observed_in_070}`,
      `- **Stage 2 Workaround**: ${coverageAndGapReport.path_selector_070_gap_and_minimal_suggestion.stage2_workaround_used}`,
      `- **Minimal Suggestion**: ${coverageAndGapReport.path_selector_070_gap_and_minimal_suggestion.minimal_future_collector_change_suggestion}`,
      '',
      '## Archived #20 (`e7ca03e8`) Comparison & Generalization Boundaries',
      `- **Archived Source**: \`${coverageAndGapReport.archived_experiment_20_comparison.source_module}\` at \`${coverageAndGapReport.archived_experiment_20_comparison.source_commit}\` (\`${coverageAndGapReport.archived_experiment_20_comparison.archived_skill_id}\`, ${coverageAndGapReport.archived_experiment_20_comparison.status_in_this_run})`,
      ...coverageAndGapReport.archived_experiment_20_comparison.generalization_boundaries.map((b) => `- ${b}`),
      '',
      '## Deprecation Policy',
      `- ${coverageAndGapReport.deprecation_policy_note}`,
      '',
    ].join('\n')
  );

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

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
  collectFile('sqlite_stage2_main', mainDbPath);
  collectFile('sqlite_upgrade_test', upgradeDbPath);
  collectFile('sqlite_rollback_test', rollbackDbPath);
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  if (fs.existsSync(rawDir)) {
    for (const name of fs.readdirSync(rawDir).sort()) {
      collectFile('raw_captures', path.join(rawDir, name));
    }
  }
  collectFile('query_examples_json', path.join(resolvedOut, 'query-examples.json'));
  collectFile('coverage_limitations_json', path.join(resolvedOut, 'coverage-and-limitations.json'));

  const summary = {
    stage: 'stage2_selector_drift_and_skill_registry',
    schema_version: 3,
    migration_001_checksum: MIGRATION_001_CHECKSUM,
    migration_002_checksum: MIGRATION_002_CHECKSUM,
    migration_003_checksum: MIGRATION_003_CHECKSUM,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: 'pass',
    reproducible_command: 'node knowledge/cli.mjs stage2-accept',
    baseline,
    collector_build: buildInfo,
    main_database: mainDbStats,
    upgrade_database: {
      path: upgradeDbPath,
      sha256: fileSha256(upgradeDbPath),
    },
    rollback_database: {
      path: rollbackDbPath,
      sha256: fileSha256(rollbackDbPath),
    },
    results: machineResults,
    coverage_and_gaps: coverageAndGapReport,
    assertions,
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };

  // Freeze SUMMARY.json BEFORE generating artifacts-sha256-manifest.txt (anti-circular rule)
  writeJson(summaryPath, summary);

  const manifestEntries = candidateFiles.map(({ label, fpath }) => {
    const stat = fs.statSync(fpath);
    const rel = path.relative(resolvedOut, fpath).replace(/\\/g, '/') || path.basename(fpath);
    return `${fileSha256(fpath)}  ${stat.size}  ${label}  ${rel}`;
  });
  writeText(artifactsManifestPath, manifestEntries.join('\n') + '\n');

  const manifestVerification = verifyManifestFile(artifactsManifestPath);
  if (!manifestVerification.ok || !manifestVerification.all_matched) {
    throw new Error(`MANIFEST_VERIFICATION_FAILED: ${JSON.stringify(manifestVerification)}`);
  }

  return {
    overallOk: true,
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
