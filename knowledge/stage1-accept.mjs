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
import { computeSnapshotDiff, evaluateDuplicateSnapshotFolding } from './diff-history.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import {
  getProcessInfoByPid,
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import {
  EXPECTED_TABLES,
  EXPECTED_TABLES_V2,
  MIGRATION_001_CHECKSUM,
  MIGRATION_002_CHECKSUM,
  migrateDatabase,
  openKnowledgeDb,
  sha256Hex,
} from './schema.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

function sendFixtureCommand(proc, cmd) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Fixture command timeout: ${cmd}`));
      }
    }, 8000);
    const onData = (chunk) => {
      const text = String(chunk);
      if (
        !settled &&
        (text.includes('MUTATED:') || text.includes('ADDED:') || text.includes('REMOVED:'))
      ) {
        settled = true;
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        resolve(text.trim());
      }
    };
    proc.stdout.on('data', onData);
    proc.stdin.write(cmd + '\n', 'utf8');
  });
}

function makeSyntheticCapture({
  captureId,
  capturedAt,
  instanceId,
  generation = 1,
  pid = 5100,
  hwndDec = 91000,
  windowTitle = 'SyntheticStage1Window',
  interactiveOnly = false,
  skipZeroRect = false,
  excludeOffscreen = false,
  truncated = false,
  unreadable = 0,
  completeWindowCoverage = true,
  canProveAbsence = null,
  nodes = [],
}) {
  const effectiveCanProve =
    canProveAbsence !== null
      ? canProveAbsence
      : !truncated && unreadable === 0 && !interactiveOnly && !skipZeroRect;
  return {
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [
        {
          type: 'text',
          text: `# nodes=${nodes.length} elapsed_ms=4 truncated=${truncated} unreadable=${unreadable} max_depth=2`,
        },
      ],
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
          window: {
            hwnd: '0x' + hwndDec.toString(16).toUpperCase(),
            hwnd_dec: hwndDec,
            pid,
            title: windowTitle,
          },
          snapshot_generation: generation,
          snapshot_token: `g${generation}:${instanceId}`,
          effective_params: {
            interactive_only: interactiveOnly,
            max_nodes: 600,
            breadth_first: false,
            skip_zero_rect: skipZeroRect,
          },
          counts: {
            nodes: nodes.length,
            emitted: nodes.length,
            unreadable,
            max_depth: 2,
            truncated,
            elapsed_ms: 4,
          },
          scope: {
            mode: 'full_snapshot',
            complete_window_coverage: completeWindowCoverage && !truncated && unreadable === 0,
            traversal: 'depth_first',
            interactive_only: interactiveOnly,
            exclude_offscreen: excludeOffscreen,
            skip_zero_rect: skipZeroRect,
            max_nodes: 600,
            truncated,
            partial: unreadable > 0,
            unreadable_count: unreadable,
            can_prove_absence: effectiveCanProve,
          },
        },
        snapshot_generation: generation,
        snapshot_token: `g${generation}:${instanceId}`,
        nodes,
      },
    },
  };
}

async function captureFixtureSession({
  exePath,
  fixtureScript,
  title,
  variant,
  rawDir,
  tag,
  mutateAfterInit = false,
  captureDuplicate = false,
  captureFilteredAndEvents = false,
}) {
  let fixture = null;
  let client = null;
  const pidsToKill = [];
  const captures = {};

  try {
    fixture = await startPowershellFixture(fixtureScript, ['-Title', title, '-Variant', variant]);
    pidsToKill.push(fixture.pid);
    const verifiedProc = getProcessInfoByPid(fixture.pid);
    const appKey = `pwsh.exe:${path.basename(fixtureScript)}`;

    client = new McpClient(exePath);
    client.start();
    await client.initialize();

    const attachRes = await client.callTool('app_attach', { pid: fixture.pid, preload_ms: 1200 });
    writeText(path.join(rawDir, `${tag}-attach.json`), attachRes.rawLine + '\n');
    assert(!attachRes.isError, `${tag} app_attach failed: ${attachRes.text}`);

    const snapInit = await client.callTool('app_snapshot', {
      interactive_only: false,
      skip_zero_rect: false,
      max_nodes: 600,
    });
    writeText(path.join(rawDir, `${tag}-init-snapshot.json`), snapInit.rawLine + '\n');
    assert(!snapInit.isError, `${tag} init app_snapshot failed: ${snapInit.text}`);
    captures.init = { rawLine: snapInit.rawLine, structured: snapInit.structured, appKey, verifiedProc };

    if (captureDuplicate) {
      await sleep(120);
      const snapDup = await client.callTool('app_snapshot', {
        interactive_only: false,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, `${tag}-dup-snapshot.json`), snapDup.rawLine + '\n');
      assert(!snapDup.isError, `${tag} dup app_snapshot failed: ${snapDup.text}`);
      captures.dup = { rawLine: snapDup.rawLine, structured: snapDup.structured, appKey, verifiedProc };
    }

    if (captureFilteredAndEvents) {
      const snapFiltered = await client.callTool('app_snapshot', {
        interactive_only: true,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, `${tag}-filtered-snapshot.json`), snapFiltered.rawLine + '\n');
      assert(!snapFiltered.isError, `${tag} filtered app_snapshot failed: ${snapFiltered.text}`);
      captures.filtered = { rawLine: snapFiltered.rawLine, structured: snapFiltered.structured, appKey, verifiedProc };

      const subRes = await client.callTool('app_events', {
        action: 'subscribe',
        window: { pid: fixture.pid },
        debounce_ms: 50,
        lease_s: 60,
      });
      writeText(path.join(rawDir, `${tag}-events-subscribe.json`), subRes.rawLine + '\n');
      assert(!subRes.isError, `${tag} app_events subscribe failed: ${subRes.text}`);
      const subId = subRes.json?.subscription_id;
      captures.subscriptionId = subId;
    }

    if (mutateAfterInit) {
      await sendFixtureCommand(fixture.proc, 'mutate_status');
      await sendFixtureCommand(fixture.proc, 'add_dynamic');
      await sendFixtureCommand(fixture.proc, 'remove_vanish');
      await sleep(300);

      const snapMutated = await client.callTool('app_snapshot', {
        interactive_only: false,
        skip_zero_rect: false,
        max_nodes: 600,
      });
      writeText(path.join(rawDir, `${tag}-mutated-snapshot.json`), snapMutated.rawLine + '\n');
      assert(!snapMutated.isError, `${tag} mutated app_snapshot failed: ${snapMutated.text}`);
      captures.mutated = { rawLine: snapMutated.rawLine, structured: snapMutated.structured, appKey, verifiedProc };

      if (captures.subscriptionId) {
        const pollRes = await client.callTool('app_events', {
          action: 'poll',
          subscription_id: captures.subscriptionId,
        });
        writeText(path.join(rawDir, `${tag}-events-poll.json`), pollRes.rawLine + '\n');
        assert(!pollRes.isError, `${tag} app_events poll failed: ${pollRes.text}`);
        captures.eventPage = { rawLine: pollRes.rawLine, structured: pollRes.structured, appKey, verifiedProc };

        const deltaRes = await client.callTool('app_snapshot', {
          since: `${captures.subscriptionId}:0`,
        });
        writeText(path.join(rawDir, `${tag}-snapshot-since.json`), deltaRes.rawLine + '\n');
        assert(!deltaRes.isError, `${tag} app_snapshot since failed: ${deltaRes.text}`);
        captures.eventDelta = { rawLine: deltaRes.rawLine, structured: deltaRes.structured, appKey, verifiedProc };

        await client.callTool('app_events', {
          action: 'unsubscribe',
          subscription_id: captures.subscriptionId,
        });
      }
    }

    return captures;
  } finally {
    if (client) await client.close();
    if (fixture?.proc) {
      try {
        fixture.proc.stdin.write('quit\n');
      } catch {}
    }
    killPidsWindows(pidsToKill);
    if (fixture?.proc) {
      try {
        fixture.proc.kill('SIGKILL');
      } catch {}
    }
  }
}

export async function runStage1Acceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'stage1-history'),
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

  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'stage1-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing fixture script: ${fixtureScript}`);

  const mainDbPath = path.join(resolvedOut, 'stage1.sqlite');
  const upgradeDbPath = path.join(resolvedOut, 'stage1-v1-to-v2-upgrade.sqlite');
  const rollbackDbPath = path.join(resolvedOut, 'stage1-rollback-tests.sqlite');
  for (const p of [mainDbPath, upgradeDbPath, rollbackDbPath]) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) throw new Error(`STAGE1 FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
  };

  // -------------------------------------------------------------------------
  // 1. Live Multi-Session Captures (Restarting BOTH collector & fixture app)
  // -------------------------------------------------------------------------
  const session1 = await captureFixtureSession({
    exePath: buildInfo.exePath,
    fixtureScript,
    title: 'OrcaUiaStage1Fixture',
    variant: 'A',
    rawDir,
    tag: 's1-live',
    mutateAfterInit: true,
    captureDuplicate: true,
    captureFilteredAndEvents: true,
  });

  // Brief settle before launching Session 2 (brand new app process + collector)
  await sleep(250);

  const session2 = await captureFixtureSession({
    exePath: buildInfo.exePath,
    fixtureScript,
    title: 'OrcaUiaStage1Fixture',
    variant: 'B',
    rawDir,
    tag: 's2-live',
    mutateAfterInit: false,
    captureDuplicate: false,
    captureFilteredAndEvents: false,
  });

  await sleep(200);

  const session3Other = await captureFixtureSession({
    exePath: buildInfo.exePath,
    fixtureScript,
    title: 'OrcaUiaStage1OtherWindow',
    variant: 'OtherWindow',
    rawDir,
    tag: 's3-other-window',
    mutateAfterInit: false,
    captureDuplicate: false,
    captureFilteredAndEvents: false,
  });

  // -------------------------------------------------------------------------
  // 2. Open Stage 1 v2 DB and Ingest + Link + Diff + Folding + Negative Cases
  // -------------------------------------------------------------------------
  const { db, migrationResult: mainMig } = openKnowledgeDb(mainDbPath, {
    migrateIfEmpty: true,
    targetVersion: 2,
  });

  let foldingEvaluation = null;
  let queryExamples = [];
  let caseMachineResults = {};

  try {
    push(
      'S1-SCHEMA-V2',
      'Empty DB migrates cleanly to v2 (13 tables)',
      mainMig.status === 'migrated' &&
        mainMig.version === 2 &&
        mainMig.tables.length === EXPECTED_TABLES_V2.length,
      { version: mainMig.version, table_count: mainMig.tables.length }
    );

    const ingestAndLink = (capBundle, { contextScopeKey = null, baselineCaptureId = null, link = true } = {}) => {
      const ing = ingestMcpResponse(db, {
        input: capBundle.rawLine,
        applicationKey: capBundle.appKey,
        baselineCaptureId,
        pinned: true,
        receiptDir,
      });
      assert(ing.ok, `Ingest failed for ${ing.captureId}: ${JSON.stringify(ing)}`);
      let lnk = null;
      if (link) {
        lnk = linkCaptureCrossSession(db, { captureId: ing.captureId, contextScopeKey });
      }
      return { ing, lnk };
    };

    const s1InitRes = ingestAndLink(session1.init);
    const s1DupRes = ingestAndLink(session1.dup);
    const s1FilteredRes = ingestAndLink(session1.filtered);
    const s1MutatedRes = ingestAndLink(session1.mutated);
    const s1EventPageRes = ingestAndLink(session1.eventPage, {
      baselineCaptureId: s1MutatedRes.ing.captureId,
    });
    const s1EventDeltaRes = ingestAndLink(session1.eventDelta, {
      baselineCaptureId: s1MutatedRes.ing.captureId,
    });
    const s2LiveRes = ingestAndLink(session2.init);
    const s3OtherRes = ingestAndLink(session3Other.init);

    // -----------------------------------------------------------------------
    // Cross-Session Object Linking Verification
    // -----------------------------------------------------------------------
    const s1Cap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(s1InitRes.ing.captureId);
    const s2Cap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(s2LiveRes.ing.captureId);
    const restartedDifferently =
      s1Cap.collector_instance_id !== s2Cap.collector_instance_id &&
      s1Cap.window_pid !== s2Cap.window_pid &&
      s1Cap.window_hwnd_dec !== s2Cap.window_hwnd_dec;
    push(
      'S1-LIVE-RESTART-SEPARATION',
      'Live Session 1 and Session 2 have distinct collector_instance_id, pid, and hwnd_dec',
      restartedDifferently,
      {
        s1: {
          capture_id: s1Cap.capture_id,
          collector_instance_id: s1Cap.collector_instance_id,
          pid: s1Cap.window_pid,
          hwnd_dec: s1Cap.window_hwnd_dec,
        },
        s2: {
          capture_id: s2Cap.capture_id,
          collector_instance_id: s2Cap.collector_instance_id,
          pid: s2Cap.window_pid,
          hwnd_dec: s2Cap.window_hwnd_dec,
        },
      }
    );

    const queryLinkByAid = db.prepare(`
      SELECT pol.capture_id, pol.ordinal, pol.entity_id, pol.ui_object_id, pol.match_basis,
             o.automation_id, o.name, o.control_type, o.runtime_id, o.ephemeral_id, o.qualified_id
      FROM persistent_object_link pol
      JOIN observation o ON o.capture_id = pol.capture_id AND o.ordinal = pol.ordinal
      WHERE pol.capture_id = ? AND o.automation_id = ?
    `);

    const livePositiveObjects = [];
    for (const aid of ['counterBtn', 'statusLabel', 'inputField']) {
      const r1 = queryLinkByAid.get(s1Cap.capture_id, aid);
      const r2 = queryLinkByAid.get(s2Cap.capture_id, aid);
      const linkedSameEntity =
        Boolean(r1 && r2) &&
        r1.entity_id === r2.entity_id &&
        r1.ui_object_id !== r2.ui_object_id &&
        r1.match_basis === 'automation_id_type' &&
        r2.match_basis === 'automation_id_type';
      livePositiveObjects.push({
        automation_id: aid,
        entity_id: r1?.entity_id,
        s1_capture_id: r1?.capture_id,
        s1_ui_object_id: r1?.ui_object_id,
        s1_ephemeral_id: r1?.ephemeral_id,
        s1_runtime_id: r1?.runtime_id,
        s2_capture_id: r2?.capture_id,
        s2_ui_object_id: r2?.ui_object_id,
        s2_ephemeral_id: r2?.ephemeral_id,
        s2_runtime_id: r2?.runtime_id,
        match_basis: r1?.match_basis,
        linked_same_entity: linkedSameEntity,
      });
    }
    push(
      'S1-LINK-LIVE-POSITIVE',
      'Same logical controls link to identical persistent_entity across collector & fixture restart while ui_object remains session-scoped',
      livePositiveObjects.every((x) => x.linked_same_entity),
      { objects: livePositiveObjects }
    );

    // Negative 1 (Live): Same Name ("SharedActionBtn"), Different AutomationId (sharedBtnAidA vs sharedBtnAidB)
    const sharedA = queryLinkByAid.get(s1Cap.capture_id, 'sharedBtnAidA');
    const sharedB = queryLinkByAid.get(s2Cap.capture_id, 'sharedBtnAidB');
    const sharedBMatch = db
      .prepare('SELECT candidates_json FROM object_identity_match WHERE capture_id = ? AND ordinal = ?')
      .get(s2Cap.capture_id, sharedB?.ordinal ?? -1);
    const sharedBCandidates = sharedBMatch ? JSON.parse(sharedBMatch.candidates_json) : [];
    const hasRejectedSameName = sharedBCandidates.some(
      (c) => c.entity_id === sharedA?.entity_id && c.rejection_reason === 'same_name_different_automation_id'
    );
    push(
      'S1-LINK-NEG-SAME-NAME-DIFF-AID',
      'Controls with identical Name but different AutomationId reject cross-session merge and record rejected candidate',
      Boolean(sharedA && sharedB) &&
        sharedA.name === 'SharedActionBtn' &&
        sharedB.name === 'SharedActionBtn' &&
        sharedA.entity_id !== sharedB.entity_id &&
        hasRejectedSameName,
      {
        shared_a_entity: sharedA?.entity_id,
        shared_b_entity: sharedB?.entity_id,
        rejected_candidates: sharedBCandidates.filter((c) => c.status === 'rejected_candidate'),
      }
    );

    // Positive (Synthetic complete ancestor path) + Negative 1b (Same Name, different complete ancestor path / partial path)
    const ancS1 = makeSyntheticCapture({
      captureId: 'cap_syn_anc_s1',
      capturedAt: '2026-12-01T10:00:00+08:00',
      instanceId: 'inst_anc_1',
      generation: 1,
      pid: 7101,
      hwndDec: 81001,
      windowTitle: 'AncestorApp',
      excludeOffscreen: false,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_anc_1', type: 'Pane', name: 'PanelLeft', automation_id: 'panelLeft', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_anc_1', type: 'Button', name: 'Export', automation_id: null, depth: 1, unreadable: false },
      ],
    });
    const ancS2 = makeSyntheticCapture({
      captureId: 'cap_syn_anc_s2',
      capturedAt: '2026-12-01T10:01:00+08:00',
      instanceId: 'inst_anc_2',
      generation: 1,
      pid: 7202,
      hwndDec: 82002,
      windowTitle: 'AncestorApp',
      excludeOffscreen: false,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_anc_2', type: 'Pane', name: 'PanelLeft', automation_id: 'panelLeft', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_anc_2', type: 'Button', name: 'Export', automation_id: null, depth: 1, unreadable: false },
        { id: 'e3', qualified_id: 'e3@g1:inst_anc_2', type: 'Pane', name: 'PanelRight', automation_id: 'panelRight', depth: 0, unreadable: false },
        { id: 'e4', qualified_id: 'e4@g1:inst_anc_2', type: 'Button', name: 'Export', automation_id: null, depth: 1, unreadable: false },
      ],
    });
    const ancPartial = makeSyntheticCapture({
      captureId: 'cap_syn_anc_partial',
      capturedAt: '2026-12-01T10:02:00+08:00',
      instanceId: 'inst_anc_3',
      generation: 1,
      pid: 7303,
      hwndDec: 83003,
      windowTitle: 'AncestorApp',
      excludeOffscreen: true,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_anc_3', type: 'Pane', name: 'PanelLeft', automation_id: 'panelLeft', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_anc_3', type: 'Button', name: 'Export', automation_id: null, depth: 1, unreadable: false },
      ],
    });

    ingestMcpResponse(db, { input: ancS1, applicationKey: 'synthetic-ancestor-app', receiptDir });
    linkCaptureCrossSession(db, { captureId: 'cap_syn_anc_s1' });
    ingestMcpResponse(db, { input: ancS2, applicationKey: 'synthetic-ancestor-app', receiptDir });
    linkCaptureCrossSession(db, { captureId: 'cap_syn_anc_s2' });
    ingestMcpResponse(db, { input: ancPartial, applicationKey: 'synthetic-ancestor-app', receiptDir });
    linkCaptureCrossSession(db, { captureId: 'cap_syn_anc_partial' });

    const ancLeft1 = db.prepare('SELECT * FROM persistent_object_link WHERE capture_id = ? AND ordinal = 1').get('cap_syn_anc_s1');
    const ancLeft2 = db.prepare('SELECT * FROM persistent_object_link WHERE capture_id = ? AND ordinal = 1').get('cap_syn_anc_s2');
    const ancRight2 = db.prepare('SELECT * FROM persistent_object_link WHERE capture_id = ? AND ordinal = 3').get('cap_syn_anc_s2');
    const ancPartialMatch = db.prepare('SELECT * FROM object_identity_match WHERE capture_id = ? AND ordinal = 1').get('cap_syn_anc_partial');

    push(
      'S1-LINK-ANCESTOR-PATH',
      'Complete ancestor path links same object across sessions while different ancestor path stays separate and partial path is rejected',
      Boolean(ancLeft1 && ancLeft2 && ancRight2) &&
        ancLeft1.entity_id === ancLeft2.entity_id &&
        ancLeft1.match_basis === 'name_ancestor_path' &&
        ancRight2.entity_id !== ancLeft1.entity_id &&
        ancPartialMatch.entity_id === null &&
        ancPartialMatch.match_status === 'rejected' &&
        ancPartialMatch.match_basis === 'name_only_rejected',
      {
        left_s1_entity: ancLeft1?.entity_id,
        left_s2_entity: ancLeft2?.entity_id,
        right_s2_entity: ancRight2?.entity_id,
        partial_match_status: ancPartialMatch?.match_status,
        partial_unlinked_reason: ancPartialMatch?.unlinked_reason,
      }
    );

    // Negative 2: Same RuntimeId Across Two Distinct Sessions Must NEVER Match Alone
    const ridS1 = makeSyntheticCapture({
      captureId: 'cap_syn_rid_s1',
      capturedAt: '2026-12-01T10:05:00+08:00',
      instanceId: 'inst_rid_1',
      generation: 1,
      pid: 6101,
      hwndDec: 71001,
      windowTitle: 'RidTestWindow',
      excludeOffscreen: true,
      nodes: [
        {
          id: 'e1',
          qualified_id: 'e1@g1:inst_rid_1',
          type: 'Button',
          name: 'EphemeralOnlyBtn',
          automation_id: null,
          runtime_id: '42.998877.1',
          runtime_id_status: 'ok',
          depth: 1,
          unreadable: false,
        },
        {
          id: 'e2',
          qualified_id: 'e2@g1:inst_rid_1',
          type: 'Button',
          name: 'AnchoredAidBtn',
          automation_id: 'anchoredAid',
          runtime_id: '42.998877.2',
          runtime_id_status: 'ok',
          depth: 1,
          unreadable: false,
        },
      ],
    });
    const ridS2 = makeSyntheticCapture({
      captureId: 'cap_syn_rid_s2',
      capturedAt: '2026-12-01T10:06:00+08:00',
      instanceId: 'inst_rid_2',
      generation: 3,
      pid: 6202,
      hwndDec: 72002,
      windowTitle: 'RidTestWindow',
      excludeOffscreen: true,
      nodes: [
        {
          id: 'e1',
          qualified_id: 'e1@g3:inst_rid_2',
          type: 'Button',
          name: 'EphemeralOnlyBtn',
          automation_id: null,
          runtime_id: '42.998877.1',
          runtime_id_status: 'ok',
          depth: 1,
          unreadable: false,
        },
        {
          id: 'e2',
          qualified_id: 'e2@g3:inst_rid_2',
          type: 'Button',
          name: 'UnanchoredCollisionBtn',
          automation_id: null,
          runtime_id: '42.998877.2',
          runtime_id_status: 'ok',
          depth: 1,
          unreadable: false,
        },
      ],
    });

    ingestMcpResponse(db, { input: ridS1, applicationKey: 'synthetic-rid-app', receiptDir });
    linkCaptureCrossSession(db, { captureId: 'cap_syn_rid_s1' });
    ingestMcpResponse(db, { input: ridS2, applicationKey: 'synthetic-rid-app', receiptDir });
    linkCaptureCrossSession(db, { captureId: 'cap_syn_rid_s2' });

    const ridMatch1 = db.prepare('SELECT * FROM object_identity_match WHERE capture_id = ? AND ordinal = 0').get('cap_syn_rid_s1');
    const ridMatch2 = db.prepare('SELECT * FROM object_identity_match WHERE capture_id = ? AND ordinal = 0').get('cap_syn_rid_s2');
    const ridCollisionMatch = db.prepare('SELECT * FROM object_identity_match WHERE capture_id = ? AND ordinal = 1').get('cap_syn_rid_s2');
    const rid2UiObj1 = db.prepare('SELECT object_id FROM object_observation WHERE capture_id = ? AND ordinal = 0').get('cap_syn_rid_s1');
    const rid2UiObj2 = db.prepare('SELECT object_id FROM object_observation WHERE capture_id = ? AND ordinal = 0').get('cap_syn_rid_s2');
    const rid2Candidates = JSON.parse(ridMatch2.candidates_json);

    push(
      'S1-LINK-NEG-RUNTIME-ID-ONLY',
      'Identical RuntimeId across different sessions never merges into persistent_entity and logs explicit rejection',
      Boolean(rid2UiObj1 && rid2UiObj2) &&
        rid2UiObj1.object_id !== rid2UiObj2.object_id &&
        ridMatch1.entity_id === null &&
        ridMatch2.entity_id === null &&
        ridCollisionMatch.entity_id === null &&
        ridMatch2.match_status === 'rejected' &&
        ridMatch2.match_basis === 'runtime_id_only_rejected' &&
        ridMatch2.unlinked_reason === 'runtime_id_cross_session_forbidden' &&
        rid2Candidates.some(
          (c) => c.capture_id === 'cap_syn_rid_s1' && c.rejection_reason === 'runtime_id_not_valid_across_sessions'
        ),
      {
        s1_ui_object_id: rid2UiObj1?.object_id,
        s2_ui_object_id: rid2UiObj2?.object_id,
        s2_match_status: ridMatch2.match_status,
        s2_unlinked_reason: ridMatch2.unlinked_reason,
        s2_collision_status: ridCollisionMatch.match_status,
        s2_candidates: rid2Candidates,
      }
    );

    // -----------------------------------------------------------------------
    // Snapshot Diff History Positive & Boundary Rejection Tests
    // -----------------------------------------------------------------------
    const liveDiff = computeSnapshotDiff(db, {
      beforeCaptureId: s1InitRes.ing.captureId,
      afterCaptureId: s1MutatedRes.ing.captureId,
    });
    const addedAids = liveDiff.items.filter((i) => i.changeType === 'added').map((i) => i.afterSummary?.automation_id);
    const removedAids = liveDiff.items.filter((i) => i.changeType === 'removed').map((i) => i.beforeSummary?.automation_id);
    const changedItems = liveDiff.items.filter((i) => i.changeType === 'changed');
    const statusLabelChanged = changedItems.find((i) => i.afterSummary?.automation_id === 'statusLabel');
    const counterBtnChanged = changedItems.find((i) => i.afterSummary?.automation_id === 'counterBtn');

    push(
      'S1-DIFF-LIVE-POSITIVE',
      'Full live snapshot diff accurately detects added (dynamicBtn), removed (vanishBtn), and changed (statusLabel.name, counterBtn.enabled)',
      liveDiff.ok &&
        liveDiff.status === 'computed' &&
        liveDiff.canEmitRemoved === true &&
        addedAids.includes('dynamicBtn') &&
        removedAids.includes('vanishBtn') &&
        Boolean(statusLabelChanged?.fieldDiffs.some((d) => d.field === 'name')) &&
        Boolean(counterBtnChanged?.fieldDiffs.some((d) => d.field === 'enabled')),
      {
        diff_id: liveDiff.diffId,
        counts: liveDiff.counts,
        added_aids: addedAids,
        removed_aids: removedAids,
        changed_aids: changedItems.map((c) => ({
          aid: c.afterSummary?.automation_id,
          fields: c.fieldDiffs.map((f) => f.field),
        })),
      }
    );

    // Boundary rejections (NEVER emit removed!)
    const diffNegEventPage = computeSnapshotDiff(db, {
      beforeCaptureId: s1MutatedRes.ing.captureId,
      afterCaptureId: s1EventPageRes.ing.captureId,
    });
    push(
      'S1-DIFF-NEG-EVENT-PAGE',
      'event_page is rejected from diff/removed computation',
      !diffNegEventPage.ok &&
        diffNegEventPage.status === 'rejected_scope' &&
        diffNegEventPage.canEmitRemoved === false &&
        diffNegEventPage.counts.removed === 0,
      { status: diffNegEventPage.status, reason: diffNegEventPage.rejectionReason }
    );

    const diffNegEventDelta = computeSnapshotDiff(db, {
      beforeCaptureId: s1MutatedRes.ing.captureId,
      afterCaptureId: s1EventDeltaRes.ing.captureId,
    });
    push(
      'S1-DIFF-NEG-EVENT-DELTA',
      'event_delta is rejected from diff/removed computation',
      !diffNegEventDelta.ok &&
        diffNegEventDelta.status === 'rejected_scope' &&
        diffNegEventDelta.canEmitRemoved === false &&
        diffNegEventDelta.counts.removed === 0,
      { status: diffNegEventDelta.status, reason: diffNegEventDelta.rejectionReason }
    );

    const diffNegFilteredMismatch = computeSnapshotDiff(db, {
      beforeCaptureId: s1InitRes.ing.captureId,
      afterCaptureId: s1FilteredRes.ing.captureId,
    });
    push(
      'S1-DIFF-NEG-PARAM-MISMATCH',
      'Mismatched interactive_only parameters reject diff and emit 0 removed',
      !diffNegFilteredMismatch.ok &&
        diffNegFilteredMismatch.status === 'rejected_scope' &&
        String(diffNegFilteredMismatch.rejectionReason).includes('effective_params_mismatch') &&
        diffNegFilteredMismatch.canEmitRemoved === false &&
        diffNegFilteredMismatch.counts.removed === 0,
      { status: diffNegFilteredMismatch.status, reason: diffNegFilteredMismatch.rejectionReason }
    );

    const diffNegContextChange = computeSnapshotDiff(db, {
      beforeCaptureId: s1InitRes.ing.captureId,
      afterCaptureId: s3OtherRes.ing.captureId,
    });
    push(
      'S1-DIFF-NEG-CONTEXT-CHANGE',
      'Different window/context rejects diff and emits 0 removed',
      !diffNegContextChange.ok &&
        diffNegContextChange.status === 'rejected_context' &&
        diffNegContextChange.canEmitRemoved === false &&
        diffNegContextChange.counts.removed === 0,
      { status: diffNegContextChange.status, reason: diffNegContextChange.rejectionReason }
    );

    // Synthetic truncated, unreadable, and identity-uncertain diff rejections
    const synBase = makeSyntheticCapture({
      captureId: 'cap_syn_diff_base',
      capturedAt: '2026-12-01T11:00:00+08:00',
      instanceId: 'inst_diff_1',
      windowTitle: 'DiffScopeWindow',
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_diff_1', type: 'Button', name: 'KeepBtn', automation_id: 'keepBtn', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_diff_1', type: 'Button', name: 'TargetBtn', automation_id: 'targetBtn', depth: 0, unreadable: false },
      ],
    });
    const synTrunc = makeSyntheticCapture({
      captureId: 'cap_syn_diff_trunc',
      capturedAt: '2026-12-01T11:01:00+08:00',
      instanceId: 'inst_diff_1',
      windowTitle: 'DiffScopeWindow',
      truncated: true,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_diff_1', type: 'Button', name: 'KeepBtn', automation_id: 'keepBtn', depth: 0, unreadable: false },
      ],
    });
    const synUnread = makeSyntheticCapture({
      captureId: 'cap_syn_diff_unread',
      capturedAt: '2026-12-01T11:02:00+08:00',
      instanceId: 'inst_diff_1',
      windowTitle: 'DiffScopeWindow',
      unreadable: 1,
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_diff_1', type: 'Button', name: 'KeepBtn', automation_id: 'keepBtn', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_diff_1', type: '?', name: '?', automation_id: null, depth: 0, unreadable: true },
      ],
    });
    const synAmbigAfter = makeSyntheticCapture({
      captureId: 'cap_syn_diff_ambig',
      capturedAt: '2026-12-01T11:03:00+08:00',
      instanceId: 'inst_diff_1',
      windowTitle: 'DiffScopeWindow',
      nodes: [
        { id: 'e1', qualified_id: 'e1@g1:inst_diff_1', type: 'Button', name: 'KeepBtn', automation_id: 'keepBtn', depth: 0, unreadable: false },
        { id: 'e2', qualified_id: 'e2@g1:inst_diff_1', type: 'Button', name: 'TargetBtn', automation_id: 'targetBtn', depth: 0, unreadable: false },
        { id: 'e3', qualified_id: 'e3@g1:inst_diff_1', type: 'Button', name: 'TargetBtnClone', automation_id: 'targetBtn', depth: 0, unreadable: false },
      ],
    });

    for (const c of [synBase, synTrunc, synUnread, synAmbigAfter]) {
      const r = ingestMcpResponse(db, { input: c, applicationKey: 'synthetic-diff-app', receiptDir });
      linkCaptureCrossSession(db, { captureId: r.captureId });
    }

    const diffNegTrunc = computeSnapshotDiff(db, {
      beforeCaptureId: 'cap_syn_diff_base',
      afterCaptureId: 'cap_syn_diff_trunc',
    });
    push(
      'S1-DIFF-NEG-TRUNCATED',
      'truncated=true capture rejects diff and emits 0 removed',
      !diffNegTrunc.ok &&
        diffNegTrunc.status === 'rejected_scope' &&
        diffNegTrunc.rejectionReason === 'capture_truncated' &&
        diffNegTrunc.counts.removed === 0,
      { status: diffNegTrunc.status, reason: diffNegTrunc.rejectionReason }
    );

    const diffNegUnread = computeSnapshotDiff(db, {
      beforeCaptureId: 'cap_syn_diff_base',
      afterCaptureId: 'cap_syn_diff_unread',
    });
    push(
      'S1-DIFF-NEG-UNREADABLE',
      'unreadable > 0 capture rejects diff and emits 0 removed',
      !diffNegUnread.ok &&
        diffNegUnread.status === 'rejected_scope' &&
        diffNegUnread.rejectionReason === 'partial_unreadable_nodes' &&
        diffNegUnread.counts.removed === 0,
      { status: diffNegUnread.status, reason: diffNegUnread.rejectionReason }
    );

    const diffNegIdentityUncertain = computeSnapshotDiff(db, {
      beforeCaptureId: 'cap_syn_diff_base',
      afterCaptureId: 'cap_syn_diff_ambig',
    });
    push(
      'S1-DIFF-NEG-IDENTITY-UNCERTAIN',
      'Ambiguous/uncertain identity in after capture suppresses removed and emits uncertain instead',
      diffNegIdentityUncertain.counts.removed === 0 &&
        diffNegIdentityUncertain.items.some((i) => i.changeType === 'uncertain'),
      { counts: diffNegIdentityUncertain.counts }
    );

    // -----------------------------------------------------------------------
    // Robustness: Idempotency, Conflict, Out-of-Order Timestamp
    // -----------------------------------------------------------------------
    const reIngest = ingestMcpResponse(db, {
      input: session1.init.rawLine,
      applicationKey: session1.init.appKey,
      receiptDir,
    });
    const reLink = linkCaptureCrossSession(db, { captureId: s1Cap.capture_id });
    const reDiff = computeSnapshotDiff(db, {
      beforeCaptureId: s1InitRes.ing.captureId,
      afterCaptureId: s1MutatedRes.ing.captureId,
    });
    push(
      'S1-ROBUST-IDEMPOTENT',
      'Re-ingest, re-link, and re-diff are idempotent_noop without duplicates',
      reIngest.status === 'idempotent_noop' &&
        reLink.status === 'idempotent_noop' &&
        reDiff.status === 'idempotent_noop',
      { reIngest: reIngest.status, reLink: reLink.status, reDiff: reDiff.status }
    );

    let captureConflictThrown = false;
    try {
      const tampered = JSON.parse(session1.init.rawLine);
      tampered.result.structuredContent.capture.window.title = 'TamperedTitle';
      ingestMcpResponse(db, {
        input: tampered,
        applicationKey: session1.init.appKey,
        receiptDir,
      });
    } catch (err) {
      captureConflictThrown = err.code === 'CAPTURE_CONFLICT';
    }

    let ingestOrderRejected = false;
    try {
      const earlierEvent = makeSyntheticCapture({
        captureId: 'cap_syn_out_of_order_baseline',
        capturedAt: '2026-12-01T09:00:00+08:00',
        instanceId: 'inst_diff_1',
        windowTitle: 'DiffScopeWindow',
        nodes: [],
      });
      ingestMcpResponse(db, {
        input: earlierEvent,
        applicationKey: 'synthetic-diff-app',
        baselineCaptureId: 'cap_syn_diff_base',
        receiptDir,
      });
    } catch (err) {
      ingestOrderRejected = err.code === 'OUT_OF_ORDER_TIMESTAMP';
    }

    const diffOrderRejected = computeSnapshotDiff(db, {
      beforeCaptureId: s1MutatedRes.ing.captureId,
      afterCaptureId: s1InitRes.ing.captureId,
    });

    push(
      'S1-ROBUST-CONFLICT-AND-ORDER',
      'Same-key conflict and out-of-order timestamps are rejected cleanly',
      captureConflictThrown &&
        ingestOrderRejected &&
        !diffOrderRejected.ok &&
        diffOrderRejected.status === 'rejected_order' &&
        diffOrderRejected.rejectionReason === 'out_of_order_capture_timestamp' &&
        diffOrderRejected.counts.removed === 0,
      {
        capture_conflict_rejected: captureConflictThrown,
        ingest_baseline_order_rejected: ingestOrderRejected,
        diff_order_status: diffOrderRejected.status,
      }
    );

    // -----------------------------------------------------------------------
    // Duplicate Snapshot Folding Evaluation (Non-Destructive)
    // -----------------------------------------------------------------------
    foldingEvaluation = evaluateDuplicateSnapshotFolding(db, {
      captureIds: [s1InitRes.ing.captureId, s1DupRes.ing.captureId, s1MutatedRes.ing.captureId],
    });
    push(
      'S1-FOLDING-EVAL',
      'Duplicate live snapshots fold into summary group while 100% of raw captures and observations remain queryable',
      foldingEvaluation.raw_capture_count === 3 &&
        foldingEvaluation.folded_group_count === 2 &&
        foldingEvaluation.folded_duplicate_count === 1 &&
        foldingEvaluation.raw_preservation_verified === true,
      {
        raw_capture_count: foldingEvaluation.raw_capture_count,
        folded_group_count: foldingEvaluation.folded_group_count,
        folded_duplicate_count: foldingEvaluation.folded_duplicate_count,
        raw_preservation_verified: foldingEvaluation.raw_preservation_verified,
      }
    );

    // -----------------------------------------------------------------------
    // Executable SQL Query Examples against Live stage1.sqlite
    // -----------------------------------------------------------------------
    const q1Sql = `SELECT pe.entity_id, pe.match_basis, pe.automation_id, pe.control_type, pol.capture_id, c.collector_instance_id, c.window_pid, c.window_hwnd_dec, pol.ui_object_id, o.ephemeral_id, o.runtime_id FROM persistent_entity pe JOIN persistent_object_link pol ON pol.entity_id = pe.entity_id JOIN capture c ON c.capture_id = pol.capture_id JOIN observation o ON o.capture_id = pol.capture_id AND o.ordinal = pol.ordinal WHERE pe.application_key = 'pwsh.exe:stage1-fixture.ps1' AND o.automation_id IN ('counterBtn', 'statusLabel', 'inputField') ORDER BY o.automation_id, c.captured_at;`;
    const q1Rows = db.prepare(q1Sql).all();

    const q2Sql = `SELECT m.capture_id, m.ordinal, o.name, o.automation_id, o.runtime_id, m.match_status, m.match_basis, m.unlinked_reason, m.candidate_count, m.candidates_json FROM object_identity_match m JOIN observation o ON o.capture_id = m.capture_id AND o.ordinal = m.ordinal WHERE m.match_status = 'rejected' OR (o.name = 'SharedActionBtn') ORDER BY m.capture_id, m.ordinal;`;
    const q2Rows = db.prepare(q2Sql).all();

    const q3Sql = `SELECT r.diff_id, r.before_capture_id, r.after_capture_id, r.status, r.can_emit_removed, r.rejection_reason, r.counts_json FROM snapshot_diff_run r ORDER BY r.created_at, r.diff_id;`;
    const q3Rows = db.prepare(q3Sql).all();

    const q4Sql = `SELECT di.diff_id, di.item_index, di.change_type, di.entity_id, di.identity_basis, di.field_diffs_json, di.notes FROM snapshot_diff_item di WHERE di.diff_id = '${liveDiff.diffId}' ORDER BY di.item_index;`;
    const q4Rows = db.prepare(q4Sql).all();

    queryExamples = [
      {
        id: 'Q1_cross_session_persistent_entity_links',
        title: 'Trace persistent_entity across restarted collector + fixture sessions back to distinct ui_object and capture provenance',
        sql: q1Sql,
        rows: q1Rows,
      },
      {
        id: 'Q2_rejected_same_name_and_runtime_id_matches',
        title: 'Inspect rejected RuntimeId-only cross-session attempts and same-Name different-identity candidate rejections',
        sql: q2Sql,
        rows: q2Rows,
      },
      {
        id: 'Q3_snapshot_diff_runs_and_scope_guards',
        title: 'Audit all computed and boundary-rejected snapshot_diff_run records with can_emit_removed flags',
        sql: q3Sql,
        rows: q3Rows,
      },
      {
        id: 'Q4_live_snapshot_diff_items',
        title: 'Inspect added, removed, and field-level changed items for the live Stage 1 snapshot diff',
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

    caseMachineResults = {
      live_sessions: {
        s1_init_capture_id: s1InitRes.ing.captureId,
        s1_dup_capture_id: s1DupRes.ing.captureId,
        s1_mutated_capture_id: s1MutatedRes.ing.captureId,
        s1_filtered_capture_id: s1FilteredRes.ing.captureId,
        s1_event_page_capture_id: s1EventPageRes.ing.captureId,
        s1_event_delta_capture_id: s1EventDeltaRes.ing.captureId,
        s2_live_capture_id: s2LiveRes.ing.captureId,
        s3_other_window_capture_id: s3OtherRes.ing.captureId,
      },
      cross_session_linking: {
        live_positive_objects: livePositiveObjects,
        same_name_diff_aid_rejected: {
          shared_a_entity: sharedA?.entity_id,
          shared_b_entity: sharedB?.entity_id,
          rejected_in_candidates: hasRejectedSameName,
        },
        runtime_id_only_rejected: {
          s1_ui_object_id: rid2UiObj1?.object_id,
          s2_ui_object_id: rid2UiObj2?.object_id,
          s1_entity_id: ridMatch1.entity_id,
          s2_entity_id: ridMatch2.entity_id,
          s2_collision_entity_id: ridCollisionMatch.entity_id,
          s2_match_status: ridMatch2.match_status,
          s2_unlinked_reason: ridMatch2.unlinked_reason,
        },
      },
      snapshot_diff_history: {
        live_positive_diff_id: liveDiff.diffId,
        live_positive_counts: liveDiff.counts,
        boundary_rejections: {
          event_page: { status: diffNegEventPage.status, can_emit_removed: diffNegEventPage.canEmitRemoved, removed: diffNegEventPage.counts.removed },
          event_delta: { status: diffNegEventDelta.status, can_emit_removed: diffNegEventDelta.canEmitRemoved, removed: diffNegEventDelta.counts.removed },
          param_mismatch: { status: diffNegFilteredMismatch.status, reason: diffNegFilteredMismatch.rejectionReason, removed: diffNegFilteredMismatch.counts.removed },
          truncated: { status: diffNegTrunc.status, reason: diffNegTrunc.rejectionReason, removed: diffNegTrunc.counts.removed },
          unreadable: { status: diffNegUnread.status, reason: diffNegUnread.rejectionReason, removed: diffNegUnread.counts.removed },
          context_change: { status: diffNegContextChange.status, reason: diffNegContextChange.rejectionReason, removed: diffNegContextChange.counts.removed },
          identity_uncertain: { counts: diffNegIdentityUncertain.counts, removed: diffNegIdentityUncertain.counts.removed },
          out_of_order: { status: diffOrderRejected.status, reason: diffOrderRejected.rejectionReason, removed: diffOrderRejected.counts.removed },
        },
      },
    };
  } finally {
    db.close();
  }

  // -------------------------------------------------------------------------
  // 3. Rollback Verification DB (Migration 002 failure, Linking failure, Diff failure)
  // -------------------------------------------------------------------------
  {
    const { db: rdb } = openKnowledgeDb(rollbackDbPath, { migrateIfEmpty: true, targetVersion: 1 });
    try {
      let mig002RolledBack = false;
      try {
        migrateDatabase(rdb, { targetVersion: 2, injectFailInMigration002: true });
      } catch (err) {
        mig002RolledBack = String(err.message).includes('INJECTED_MIGRATION_002_FAILURE');
      }
      const migStateAfterFail = migrateDatabase(rdb, { targetVersion: 1 });
      const tablesAfterFail = rdb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((r) => r.name);
      assert(
        mig002RolledBack &&
          migStateAfterFail.version === 1 &&
          JSON.stringify(tablesAfterFail) === JSON.stringify([...EXPECTED_TABLES].sort()),
        '002 migration rollback failed'
      );

      // Now complete migration to v2 and test link & diff rollbacks
      migrateDatabase(rdb, { targetVersion: 2 });
      const rbCap1 = makeSyntheticCapture({
        captureId: 'cap_rb_1',
        capturedAt: '2026-12-01T12:00:00+08:00',
        instanceId: 'inst_rb',
        nodes: [
          { id: 'e1', qualified_id: 'e1@g1:inst_rb', type: 'Button', name: 'Btn1', automation_id: 'rbBtn1', depth: 0, unreadable: false },
          { id: 'e2', qualified_id: 'e2@g1:inst_rb', type: 'Button', name: 'Btn2', automation_id: 'rbBtn2', depth: 0, unreadable: false },
        ],
      });
      const rbCap2 = makeSyntheticCapture({
        captureId: 'cap_rb_2',
        capturedAt: '2026-12-01T12:01:00+08:00',
        instanceId: 'inst_rb',
        generation: 2,
        nodes: [
          { id: 'e1', qualified_id: 'e1@g2:inst_rb', type: 'Button', name: 'Btn1Updated', automation_id: 'rbBtn1', depth: 0, unreadable: false },
          { id: 'e2', qualified_id: 'e2@g2:inst_rb', type: 'Button', name: 'Btn3Added', automation_id: 'rbBtn3', depth: 0, unreadable: false },
        ],
      });
      ingestMcpResponse(rdb, { input: rbCap1, applicationKey: 'rb-app', receiptDir });
      ingestMcpResponse(rdb, { input: rbCap2, applicationKey: 'rb-app', receiptDir });

      let linkRolledBack = false;
      try {
        linkCaptureCrossSession(rdb, { captureId: 'cap_rb_1', injectFailAtOrdinal: 1 });
      } catch (err) {
        linkRolledBack = String(err.message).includes('INJECTED_CROSS_SESSION_LINK_FAILURE');
      }
      const leftEntities = rdb.prepare('SELECT COUNT(*) AS cnt FROM persistent_entity').get().cnt;
      const leftLinks = rdb.prepare('SELECT COUNT(*) AS cnt FROM persistent_object_link').get().cnt;
      const leftMatches = rdb.prepare('SELECT COUNT(*) AS cnt FROM object_identity_match').get().cnt;

      // Link cleanly, then inject failure inside diff
      linkCaptureCrossSession(rdb, { captureId: 'cap_rb_1' });
      linkCaptureCrossSession(rdb, { captureId: 'cap_rb_2' });
      let diffRolledBack = false;
      try {
        computeSnapshotDiff(rdb, {
          beforeCaptureId: 'cap_rb_1',
          afterCaptureId: 'cap_rb_2',
          injectFailAtItemIndex: 1,
        });
      } catch (err) {
        diffRolledBack = String(err.message).includes('INJECTED_DIFF_TX_FAILURE');
      }
      const leftDiffRuns = rdb.prepare('SELECT COUNT(*) AS cnt FROM snapshot_diff_run').get().cnt;
      const leftDiffItems = rdb.prepare('SELECT COUNT(*) AS cnt FROM snapshot_diff_item').get().cnt;

      push(
        'S1-ROBUST-ROLLBACK',
        'Failed transactions in 002 migration, cross-session linking, and diff computation roll back with 0 partial dirty rows',
        mig002RolledBack &&
          linkRolledBack &&
          leftEntities === 0 &&
          leftLinks === 0 &&
          leftMatches === 0 &&
          diffRolledBack &&
          leftDiffRuns === 0 &&
          leftDiffItems === 0,
        {
          mig002_rolled_back: mig002RolledBack,
          link_rolled_back: linkRolledBack,
          diff_rolled_back: diffRolledBack,
        }
      );
    } finally {
      rdb.close();
    }
  }

  // -------------------------------------------------------------------------
  // 4. 001 -> 002 Upgrade Migration DB (Preserving Existing v1 Data)
  // -------------------------------------------------------------------------
  {
    const { db: udb, migrationResult: v1Init } = openKnowledgeDb(upgradeDbPath, {
      migrateIfEmpty: true,
      targetVersion: 1,
    });
    try {
      assert(v1Init.version === 1 && v1Init.tables.length === 8, 'Expected initial v1 schema');
      const v1Cap1 = makeSyntheticCapture({
        captureId: 'cap_v1_legacy_1',
        capturedAt: '2026-12-01T08:00:00+08:00',
        instanceId: 'inst_v1_a',
        pid: 3101,
        hwndDec: 41001,
        windowTitle: 'LegacyV1Window',
        nodes: [
          { id: 'e1', qualified_id: 'e1@g1:inst_v1_a', type: 'Button', name: 'LegacySave', automation_id: 'legacySaveBtn', depth: 0, unreadable: false },
        ],
      });
      const v1Cap2 = makeSyntheticCapture({
        captureId: 'cap_v1_legacy_2',
        capturedAt: '2026-12-01T08:05:00+08:00',
        instanceId: 'inst_v1_b',
        pid: 3202,
        hwndDec: 42002,
        windowTitle: 'LegacyV1Window',
        nodes: [
          { id: 'e1', qualified_id: 'e1@g1:inst_v1_b', type: 'Button', name: 'LegacySave', automation_id: 'legacySaveBtn', depth: 0, unreadable: false },
        ],
      });
      ingestMcpResponse(udb, { input: v1Cap1, applicationKey: 'legacy-v1-app', receiptDir });
      ingestMcpResponse(udb, { input: v1Cap2, applicationKey: 'legacy-v1-app', receiptDir });
      createClaim(udb, {
        claimId: 'claim_v1_preserved',
        claimType: 'capture_provenance',
        subjectKey: 'cap_v1_legacy_1',
        statement: 'Pre-upgrade v1 claim',
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'stage1-accept',
        evidence: [{ targetTable: 'capture', captureId: 'cap_v1_legacy_1', jsonPointer: '/capture', valueExcerpt: 'v1' }],
      });

      const preCounts = {};
      for (const tbl of EXPECTED_TABLES) {
        preCounts[tbl] = udb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      const preDigest = sha256Hex(
        Buffer.from(
          JSON.stringify({
            captures: udb.prepare('SELECT capture_id, raw_response_sha256 FROM capture ORDER BY capture_id').all(),
            observations: udb.prepare('SELECT capture_id, ordinal, raw_item_sha256 FROM observation ORDER BY capture_id, ordinal').all(),
            ui_objects: udb.prepare('SELECT object_id FROM ui_object ORDER BY object_id').all(),
            claims: udb.prepare('SELECT claim_id, status FROM claim ORDER BY claim_id').all(),
          }),
          'utf8'
        )
      );

      const upgRes = migrateDatabase(udb, { targetVersion: 2 });
      const upgRerun = migrateDatabase(udb, { targetVersion: 2 });

      const postCounts = {};
      for (const tbl of EXPECTED_TABLES) {
        postCounts[tbl] = udb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      const postDigest = sha256Hex(
        Buffer.from(
          JSON.stringify({
            captures: udb.prepare('SELECT capture_id, raw_response_sha256 FROM capture ORDER BY capture_id').all(),
            observations: udb.prepare('SELECT capture_id, ordinal, raw_item_sha256 FROM observation ORDER BY capture_id, ordinal').all(),
            ui_objects: udb.prepare('SELECT object_id FROM ui_object ORDER BY object_id').all(),
            claims: udb.prepare('SELECT claim_id, status FROM claim ORDER BY claim_id').all(),
          }),
          'utf8'
        )
      );

      // Retroactively link the 2 upgraded v1 captures across sessions
      const retro1 = linkCaptureCrossSession(udb, { captureId: 'cap_v1_legacy_1' });
      const retro2 = linkCaptureCrossSession(udb, { captureId: 'cap_v1_legacy_2' });
      const retroEntities = udb.prepare('SELECT COUNT(*) AS cnt FROM persistent_entity').get().cnt;

      const dataTables = EXPECTED_TABLES.filter((t) => t !== 'schema_migration');
      const dataCountsPreserved = dataTables.every((t) => preCounts[t] === postCounts[t]);

      push(
        'S1-MIGRATE-001-TO-002',
        'Upgrading existing 001 DB to 002 preserves all v1 rows/hashes and supports retroactive cross-session linking',
        upgRes.status === 'migrated' &&
          upgRes.version === 2 &&
          upgRes.migrations.length === 2 &&
          upgRerun.status === 'already_migrated' &&
          postCounts.schema_migration === preCounts.schema_migration + 1 &&
          dataCountsPreserved &&
          preDigest === postDigest &&
          retro1.linkedCount === 1 &&
          retro2.reusedEntityCount === 1 &&
          retroEntities === 1,
        {
          pre_counts: preCounts,
          post_counts: postCounts,
          data_digest_matched: preDigest === postDigest,
          retroactive_entities: retroEntities,
        }
      );
    } finally {
      udb.close();
    }
  }

  // Final read-only DB stats on stage1.sqlite
  let mainDbStats = null;
  {
    const { db: ronly } = openKnowledgeDb(mainDbPath, { readonly: true });
    try {
      const counts = {};
      for (const tbl of EXPECTED_TABLES_V2) {
        counts[tbl] = ronly.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      mainDbStats = {
        path: mainDbPath,
        sha256: fileSha256(mainDbPath),
        size_bytes: fs.statSync(mainDbPath).size,
        schema_version: 2,
        row_counts: counts,
      };
    } finally {
      ronly.close();
    }
  }

  const coverageAndLimitations = {
    collector_version: '0.7.0',
    collector_commit: '75beda9a36941f80e855977077a86f95e93a5557',
    schema_version: 2,
    migration_001_checksum: MIGRATION_001_CHECKSUM,
    migration_002_checksum: MIGRATION_002_CHECKSUM,
    covered_capabilities: [
      '002_cross_session_history SQLite schema extending 001_initial with persistent_entity, persistent_object_link, object_identity_match, snapshot_diff_run, snapshot_diff_item',
      'Clean separation of transient observation / window-scoped ui_object (RuntimeId, qualified_id, eN) from durable cross-session persistent_entity',
      'Cross-session linking across restarted orca-uia.exe collector + restarted test application via verified (application_key, context_scope_key) + unique (automation_id, control_type) or complete (name, control_type, ancestor_path)',
      'Explicit cross-session rejection of same-Name different-identity controls and RuntimeId-only matches with full candidate/source/unlinked_reason audit trail',
      'Snapshot diff history (added, removed, changed, uncertain) gated on equivalent complete full_snapshot coverage, rejecting event_page, event_delta, parameter mismatches, truncation, unreadable nodes, context shifts, out-of-order timestamps, and identity uncertainty without emitting removed',
      'Non-destructive duplicate snapshot folding evaluation (folding_evaluation) preserving 100% of raw captures and observations',
      'Idempotent re-import/re-link/re-diff, conflict & out-of-order rejection, transactional rollback, and 001 -> 002 data-preserving schema upgrade',
    ],
    known_limitations: [
      'orca-uia 0.7.0 app_snapshot always emits scope.exclude_offscreen=true, so depth > 0 nodes without AutomationId on live 0.7.0 captures record ancestor_path_completeness="partial" and conservatively stay unlinked; complete ancestor-path cross-session linking is verified via depth-0/synthetic complete-coverage captures',
      'application_key and context_scope_key require caller/OS-PID provenance because orca-uia 0.7.0 capture.window does not emit executable path directly',
      'Stage 2 (selector drift live verification and Skill registry/promotion/demotion) is deferred to the subsequent commit on top of this fixed Stage 1 commit',
    ],
  };
  writeJson(path.join(resolvedOut, 'coverage-and-limitations.json'), coverageAndLimitations);
  writeText(
    path.join(resolvedOut, 'coverage-and-limitations.md'),
    `# Stage 1 Coverage and Limitations\n\n` +
      `## Covered Capabilities\n\n${coverageAndLimitations.covered_capabilities.map((x) => `- ${x}`).join('\n')}\n\n` +
      `## Known Limitations\n\n${coverageAndLimitations.known_limitations.map((x) => `- ${x}`).join('\n')}\n`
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
  collectFile('sqlite_stage1_main', mainDbPath);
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
    stage: 'stage1_cross_session_history',
    schema_version: 2,
    migration_001_checksum: MIGRATION_001_CHECKSUM,
    migration_002_checksum: MIGRATION_002_CHECKSUM,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: 'pass',
    reproducible_command: 'node knowledge/cli.mjs stage1-accept',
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
    results: caseMachineResults,
    folding_evaluation: foldingEvaluation,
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
