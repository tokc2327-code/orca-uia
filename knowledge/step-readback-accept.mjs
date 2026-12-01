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
  parseJsonFileReadout,
} from './refutation.mjs';
import {
  EXPECTED_TABLES_V4,
  LATEST_SCHEMA_VERSION,
  openKnowledgeDb,
} from './schema.mjs';
import { compileSkillFromDb } from './skill-compiler.mjs';
import {
  evaluateAndPromoteSkill,
  loadVerifiedSkill,
} from './skill-registry.mjs';
import { executeVerifiedSkill } from './skill-runner.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`STEP_READBACK_ACCEPT_FAILED: ${message}`);
  }
}

function buildPathFromNode(snapStructured, node) {
  const cap = snapStructured.capture;
  return {
    segments: node.ancestor_path,
    target: {
      type: node.type,
      ...(node.name !== null && node.name !== undefined ? { name: node.name } : {}),
      ...(node.automation_id ? { automation_id: node.automation_id } : {}),
    },
    completeness: node.ancestor_path_completeness,
    snapshot_generation: cap.snapshot_generation,
    collector_instance_id: cap.collector.instance_id,
    window_hwnd: cap.window.hwnd,
    capture_id: cap.capture_id,
  };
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

function freezeCollectorBinaries(buildInfo, frozenCollectorDir) {
  const srcDir = path.dirname(buildInfo.exePath);
  const copied = [];
  if (buildInfo.dllPath && fs.existsSync(buildInfo.dllPath)) {
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!['.exe', '.dll', '.json', '.pdb'].includes(ext)) continue;
      const srcFile = path.join(srcDir, ent.name);
      const dstFile = path.join(frozenCollectorDir, ent.name);
      fs.copyFileSync(srcFile, dstFile);
      copied.push({ name: ent.name, path: dstFile, sha256: fileSha256(dstFile) });
    }
  } else {
    const exeName = path.basename(buildInfo.exePath);
    const dstExe = path.join(frozenCollectorDir, exeName);
    fs.copyFileSync(buildInfo.exePath, dstExe);
    copied.push({ name: exeName, path: dstExe, sha256: fileSha256(dstExe) });
  }
  const frozenExePath = path.join(frozenCollectorDir, path.basename(buildInfo.exePath));
  const frozenDllPath =
    buildInfo.dllPath && fs.existsSync(buildInfo.dllPath)
      ? path.join(frozenCollectorDir, path.basename(buildInfo.dllPath))
      : null;
  assert(fs.existsSync(frozenExePath), 'Frozen exe missing after copy');
  assert(fileSha256(frozenExePath) === buildInfo.exeSha256, 'Frozen exe SHA-256 mismatch');
  if (frozenDllPath) {
    assert(fs.existsSync(frozenDllPath), 'Frozen dll missing after copy');
    assert(fileSha256(frozenDllPath) === buildInfo.dllSha256, 'Frozen dll SHA-256 mismatch');
  }
  return {
    frozenCollectorDir,
    frozenExePath,
    frozenExeSha256: buildInfo.exeSha256,
    frozenDllPath,
    frozenDllSha256: frozenDllPath ? buildInfo.dllSha256 : null,
    copiedFiles: copied,
  };
}

function makeStepJsonEffects(stateFile) {
  return [
    {
      kind: 'json_file_readback',
      file_path: stateFile,
      file_path_param: 'state_file_path',
      missing_is_untrusted: true,
      json_assertions: [
        { path: 'step1_done', op: 'equals', equals: true },
        { path: 'counter', op: 'delta', delta: 1 },
        { path: 'step2_done', op: 'unchanged' },
        { path: 'step3_done', op: 'unchanged' },
        { path: 'distractor', op: 'unchanged' },
      ],
    },
    {
      kind: 'json_file_readback',
      file_path: stateFile,
      file_path_param: 'state_file_path',
      missing_is_untrusted: true,
      json_assertions: [
        { path: 'step2_done', op: 'equals', equals: true },
        { path: 'counter', op: 'delta', delta: 2 },
        { path: 'step1_done', op: 'unchanged' },
        { path: 'step3_done', op: 'unchanged' },
        { path: 'distractor', op: 'unchanged' },
      ],
    },
    {
      kind: 'json_file_readback',
      file_path: stateFile,
      file_path_param: 'state_file_path',
      missing_is_untrusted: true,
      json_assertions: [
        { path: 'step3_done', op: 'equals', equals: true },
        { path: 'counter', op: 'delta', delta: 5 },
        { path: 'step1_done', op: 'unchanged' },
        { path: 'step2_done', op: 'unchanged' },
        { path: 'distractor', op: 'unchanged' },
      ],
    },
  ];
}

export async function runStepReadbackAcceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'step-readback-v1'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  if (fs.existsSync(resolvedOut)) {
    fs.rmSync(resolvedOut, { recursive: true, force: true });
  }
  fs.mkdirSync(resolvedOut, { recursive: true });
  const startedAt = new Date().toISOString();

  const rawDir = path.join(resolvedOut, 'raw-captures');
  const statesDir = path.join(resolvedOut, 'states');
  const truthDir = path.join(resolvedOut, 'truth-logs');
  const receiptDir = path.join(resolvedOut, 'receipts');
  const machineReceiptsDir = path.join(resolvedOut, 'machine-receipts');
  const cliInputsDir = path.join(resolvedOut, 'cli-inputs');
  const negDbsDir = path.join(resolvedOut, 'neg-dbs');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');

  for (const d of [rawDir, statesDir, truthDir, receiptDir, machineReceiptsDir, cliInputsDir, negDbsDir, frozenCollectorDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);
  const frozenInfo = freezeCollectorBinaries(buildInfo, frozenCollectorDir);
  const collectorExe = frozenInfo.frozenExePath;

  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'step-readback-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing controlled fixture: ${fixtureScript}`);

  const dbPath = path.join(resolvedOut, 'step-readback-accept.sqlite');
  const { db } = openKnowledgeDb(dbPath, {
    migrateIfEmpty: true,
    targetVersion: LATEST_SCHEMA_VERSION,
  });

  const assertions = [];
  const push = (group, id, desc, statusOrBool, details = {}) => {
    const status = typeof statusOrBool === 'boolean' ? (statusOrBool ? 'pass' : 'fail') : statusOrBool;
    assertions.push({ group, id, desc, status, ok: status === 'pass', ...details });
    if (status === 'fail') {
      throw new Error(`STEP_READBACK_ACCEPT FAILED [${group}/${id}]: ${desc} (${JSON.stringify(details)})`);
    }
  };

  const appKey = `pwsh.exe:${path.basename(fixtureScript)}`;
  const skillId = 'generic.wpf.three_step_cumulative_json';
  const summaryReport = {
    unit_evaluator: {},
    compilation: {},
    positive_3step_cumulative: {},
    negative_cases: {},
    static_no_hardcoding_check: {},
    schema_compatibility: {
      schema_version: LATEST_SCHEMA_VERSION,
      breaking_schema_changes: false,
      note: 'Reuses v4 SQLite schema losslessly without destructive table modifications; old whole-file rules, migrations 001-004, and historical records remain 100% compatible.',
    },
  };

  async function collectThreeStepDemoTrace({ tag, claimPrefix, step2GroupName = 'PrimaryFlowGroup', suffix = 'v1' }) {
    const stateFile = path.join(statesDir, `${tag}-state.json`);
    const truthFile = path.join(truthDir, `${tag}-truth.json`);
    const stepEffects = makeStepJsonEffects(stateFile);
    let fix = null;
    let client = null;
    try {
      fix = await startPowershellFixture(fixtureScript, [
        '-Title', `OrcaStepRb_${tag}`,
        '-Mode', 'Normal',
        '-StateFile', stateFile,
        '-TruthLogFile', truthFile,
        '-VolatileAidSuffix', suffix,
      ]);
      client = new McpClient(collectorExe);
      client.start();
      await client.initialize();
      const att = await client.callTool('app_attach', { pid: fix.pid, preload_ms: 1200 });
      assert(!att.isError, `${tag} attach failed`);

      const stepNames = ['Step1Apply', 'Step2Apply', 'Step3Apply'];
      const stepGroups = ['PrimaryFlowGroup', step2GroupName, 'PrimaryFlowGroup'];
      let currentSnap = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-s0-pre.json`), currentSnap.rawLine + '\n');
      assert(!currentSnap.isError, `${tag} initial snapshot failed`);
      ingestMcpResponse(db, { input: currentSnap.rawLine, kind: 'capture', applicationKey: appKey, pinned: true, receiptDir });

      const traces = [];
      const claimIds = [];

      for (let i = 0; i < 3; i++) {
        const preSnap = currentSnap;
        const preCapId = preSnap.structured.capture.capture_id;
        const eff = stepEffects[i];
        const preExternal = extractIndependentReadoutFromDb(db, preCapId, eff, { stepIndex: i + 1, phase: 'pre' });
        assert(preExternal.trusted, `${tag} step ${i + 1} preExternal untrusted: ${preExternal.reason}`);

        const btn = preSnap.structured.nodes.find(
          (n) =>
            n.type === 'Button' &&
            n.name === stepNames[i] &&
            n.ancestor_path_completeness === 'complete' &&
            Array.isArray(n.ancestor_path) &&
            n.ancestor_path.some((seg) => seg[1] === stepGroups[i])
        );
        assert(btn, `${tag} ${stepGroups[i]} ${stepNames[i]} not found`);

        const act = await client.callTool('app_act', {
          action: 'invoke',
          path: buildPathFromNode(preSnap.structured, btn),
        });
        writeText(path.join(rawDir, `${tag}-s${i + 1}-act.json`), act.rawLine + '\n');
        const rk = `${tag}_req_s${i + 1}`;
        ingestMcpResponse(db, { input: act.rawLine, kind: 'action', requestKey: rk, applicationKey: appKey, receiptDir });
        assert(!act.isError && act.json?.ok === true, `${tag} s${i + 1} act failed: ${act.text}`);

        await sleep(220);
        const postSnap = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
        writeText(path.join(rawDir, `${tag}-s${i + 1}-post.json`), postSnap.rawLine + '\n');
        ingestMcpResponse(db, {
          input: postSnap.rawLine,
          kind: 'capture',
          applicationKey: appKey,
          baselineCaptureId: preCapId,
          pinned: true,
          receiptDir,
        });
        const postCapId = postSnap.structured.capture.capture_id;
        const postExternal = extractIndependentReadoutFromDb(db, postCapId, eff, { stepIndex: i + 1, phase: 'post' });
        assert(postExternal.trusted, `${tag} step ${i + 1} postExternal untrusted: ${postExternal.reason}`);

        const cid = `${claimPrefix}_s${i + 1}`;
        claimIds.push(cid);
        createClaim(db, {
          claimId: cid,
          claimType: 'action_effect_verified',
          subjectKey: `${appKey}:${stepGroups[i]}:${stepNames[i]}`,
          statement: `invoke ${stepNames[i]} under ${stepGroups[i]} mutates cumulative JSON state (${tag})`,
          status: 'verified',
          confirmed: true,
          verified: true,
          judgedBy: 'step-readback-accept',
          evidence: [
            { targetTable: 'capture', captureId: preCapId, valueExcerpt: `pre_s${i + 1}` },
            { targetTable: 'action_step', actionRequestKey: rk, actionStepIndex: 1, valueExcerpt: `invoke_s${i + 1}` },
            { targetTable: 'capture', captureId: postCapId, valueExcerpt: `post_s${i + 1}` },
          ],
        });

        traces.push({
          requestKey: rk,
          stepIndex: 1,
          preCaptureId: preCapId,
          postCaptureId: postCapId,
          expectedEffect: eff,
          preExternalState: preExternal,
          postExternalState: postExternal,
          claimIds: [cid],
        });
        currentSnap = postSnap;
      }

      return { claimIds, traces, stateFile, truthFile };
    } finally {
      await cleanupFixture(fix, client);
    }
  }

  let preNegDbBackupPath = null;
  try {
    // =========================================================================
    // 1. Unit / Parity Checks for Structured JSON Evaluator & Anti-SHA256-Only
    // =========================================================================
    const validEff = {
      kind: 'json_file_readback',
      file_path_param: 'state_file_path',
      json_assertions: [
        { path: 'step2_done', op: 'equals', equals: true },
        { path: 'counter', op: 'delta', delta: 2 },
        { path: 'distractor', op: 'unchanged' },
      ],
    };
    const rBefore = parseJsonFileReadout(
      JSON.stringify({ step1_done: true, step2_done: false, counter: 1, distractor: 0, audit_seq: 1 }),
      { captureId: 'cap_u1', stepIndex: 2, phase: 'pre', expectedEffect: validEff }
    );
    const rAfterOk = parseJsonFileReadout(
      JSON.stringify({ step1_done: true, step2_done: true, counter: 3, distractor: 0, audit_seq: 2 }),
      { captureId: 'cap_u2', stepIndex: 2, phase: 'post', expectedEffect: validEff }
    );
    const evalPass = evaluateSemanticEffect(rBefore, rAfterOk, validEff);

    // SHA-256 changed ONLY (audit_seq changed, no assertions OR counter unchanged) must NEVER confirm
    const rAfterShaOnly = parseJsonFileReadout(
      JSON.stringify({ step1_done: true, step2_done: false, counter: 1, distractor: 0, audit_seq: 999 }),
      { captureId: 'cap_u3', stepIndex: 2, phase: 'post', expectedEffect: validEff }
    );
    const evalShaChangedNoFieldDelta = evaluateSemanticEffect(rBefore, rAfterShaOnly, validEff);
    const evalEmptyAssertions = evaluateSemanticEffect(rBefore, rAfterOk, {
      kind: 'json_file_readback',
      json_assertions: [],
    });

    // Untrusted variants: missing file, invalid JSON, missing field, non-numeric delta
    const rMissing = parseJsonFileReadout(null, { exists: false, captureId: 'cap_m', expectedEffect: validEff });
    const evalMissing = evaluateSemanticEffect(rBefore, rMissing, validEff);
    const rCorrupt = parseJsonFileReadout('{corrupt:', { exists: true, captureId: 'cap_c', expectedEffect: validEff });
    const evalCorrupt = evaluateSemanticEffect(rBefore, rCorrupt, validEff);
    const rMissingField = parseJsonFileReadout(
      JSON.stringify({ step2_done: true, distractor: 0 }),
      { exists: true, captureId: 'cap_mf', expectedEffect: validEff }
    );
    const evalMissingField = evaluateSemanticEffect(rBefore, rMissingField, validEff);
    const rNonNumeric = parseJsonFileReadout(
      JSON.stringify({ step2_done: true, counter: 'two', distractor: 0 }),
      { exists: true, captureId: 'cap_nn', expectedEffect: validEff }
    );
    const evalNonNumeric = evaluateSemanticEffect(rBefore, rNonNumeric, validEff);

    // Whole-file backward compatibility check
    const plainBefore = { trusted: true, exists: true, content: 'old', size_bytes: 3, sha256: 'a' };
    const plainAfter = { trusted: true, exists: true, content: 'new_value', size_bytes: 9, sha256: 'b' };
    const evalPlainOk = evaluateSemanticEffect(plainBefore, plainAfter, {
      kind: 'file_readback',
      expected_text: 'new_value',
      min_bytes: 5,
      require_sha256_changed: true,
    });

    push(
      'UNIT',
      'SR-UNIT-JSON-EVALUATOR',
      'Structured JSON evaluator enforces equals/delta/unchanged, rejects sha256-only and untrusted readouts, and preserves legacy file_readback semantics',
      evalPass.trusted === true &&
        evalPass.satisfied === true &&
        rBefore.sha256 !== rAfterShaOnly.sha256 &&
        evalShaChangedNoFieldDelta.satisfied === false &&
        evalShaChangedNoFieldDelta.contradicted === true &&
        evalEmptyAssertions.trusted === false &&
        evalEmptyAssertions.satisfied === false &&
        evalMissing.trusted === false &&
        evalCorrupt.trusted === false &&
        evalMissingField.trusted === false &&
        evalNonNumeric.trusted === false &&
        evalPlainOk.trusted === true &&
        evalPlainOk.satisfied === true,
      {
        evalPass_deltas: evalPass.deltas?.fields,
        sha_only_contradicted: evalShaChangedNoFieldDelta.contradicted,
        empty_assertions_reason: evalEmptyAssertions.reason,
        missing_reason: evalMissing.reason,
        corrupt_reason: evalCorrupt.reason,
        missing_field_reason: evalMissingField.reason,
        non_numeric_reason: evalNonNumeric.reason,
      }
    );
    summaryReport.unit_evaluator = {
      pass_fields: evalPass.deltas?.fields,
      anti_sha256_only_verified: true,
      untrusted_reasons: [evalEmptyAssertions.reason, evalMissing.reason, evalCorrupt.reason, evalMissingField.reason, evalNonNumeric.reason],
      whole_file_compat_ok: evalPlainOk.satisfied,
    };

    // =========================================================================
    // 2. Compile 3-Step Cumulative JSON Skill From Two Live Demonstrations
    // =========================================================================
    const demo1 = await collectThreeStepDemoTrace({ tag: 'sr_demo1', claimPrefix: 'claim_sr_d1', suffix: 'd1' });
    const demo2 = await collectThreeStepDemoTrace({ tag: 'sr_demo2', claimPrefix: 'claim_sr_d2', suffix: 'd2' });

    const compileSpecPath = path.join(cliInputsDir, 'sr-compile-spec.json');
    writeJson(compileSpecPath, {
      skillId,
      claimIds: demo1.claimIds,
      traces: demo1.traces,
    });
    const cliCompile = runCliSubprocess(repoRoot, ['compile-skill', '--db', dbPath, '--input', compileSpecPath]);
    assert(cliCompile.status === 0 && cliCompile.json?.ok === true, `CLI compile-skill failed: ${cliCompile.stderr || cliCompile.stdout}`);

    const compiledDemo2 = compileSkillFromDb(db, {
      skillId: `${skillId}_dupcheck`,
      claimIds: demo2.claimIds,
      traces: demo2.traces,
      ruleSummary: cliCompile.json.rule_summary,
      register: false,
    });

    // Negative compile: corrupt JSON external readout must be rejected
    let corruptCompileErr = null;
    try {
      const badTraces = JSON.parse(JSON.stringify(demo1.traces));
      badTraces[1].postExternalState = { exists: true, raw_content: '{corrupt', file_path: demo1.stateFile };
      compileSkillFromDb(db, {
        skillId: `${skillId}_corrupt_neg`,
        claimIds: demo1.claimIds,
        traces: badTraces,
        register: false,
      });
    } catch (err) {
      corruptCompileErr = err.code || err.message;
    }

    const compiledSteps = cliCompile.json.rule_spec.steps;
    const actCountCompiled = compiledSteps.filter((s) => s.op === 'act').length;
    const rbCountCompiled = compiledSteps.filter((s) => s.op === 'read_back').length;

    push(
      'COMPILE',
      'SR-COMPILE-MULTIDEMO',
      'Compiler produces deterministic 3-step cumulative JSON DSL with identical semantic_digest across demos, strips file paths, and rejects untrusted compile readouts',
      cliCompile.json.status === 'candidate' &&
        cliCompile.json.semantic_digest === compiledDemo2.semantic_digest &&
        actCountCompiled === 3 &&
        rbCountCompiled === 3 &&
        !JSON.stringify(cliCompile.json.rule_spec.steps).includes(demo1.stateFile) &&
        corruptCompileErr === 'COMPILE_MISSING_STATE_CHANGE',
      {
        skill_id: skillId,
        version: cliCompile.json.version,
        semantic_digest: cliCompile.json.semantic_digest,
        act_steps: actCountCompiled,
        read_back_steps: rbCountCompiled,
        corruptCompileErr,
      }
    );
    summaryReport.compilation = {
      skill_id: skillId,
      version: cliCompile.json.version,
      semantic_digest: cliCompile.json.semantic_digest,
      demo2_semantic_digest: compiledDemo2.semantic_digest,
      corrupt_compile_rejected: corruptCompileErr,
    };

    // =========================================================================
    // 3. Promote Skill Across 2 Fresh Windows & Run 3-Step Positive Case via CLI
    // =========================================================================
    const runCandidateLive = async (runTag) => {
      const stFile = path.join(statesDir, `${runTag}-state.json`);
      const trFile = path.join(truthDir, `${runTag}-truth.json`);
      let f = null;
      try {
        f = await startPowershellFixture(fixtureScript, [
          '-Title', `OrcaStepRb_${runTag}`,
          '-Mode', 'Normal',
          '-StateFile', stFile,
          '-TruthLogFile', trFile,
          '-VolatileAidSuffix', runTag,
        ]);
        const r = await executeVerifiedSkill(db, {
          dbPath,
          exePath: collectorExe,
          skillId,
          version: '0.1.0',
          targetPid: f.pid,
          allowCandidate: true,
          params: { state_file_path: stFile },
          receiptDir,
          rawOutDir: rawDir,
          rawPrefix: runTag,
        });
        return { r, stFile, trFile };
      } finally {
        await cleanupFixture(f, null);
      }
    };

    const prom1 = await runCandidateLive('sr_prom1');
    assert(prom1.r.ok, `prom1 failed: ${JSON.stringify(prom1.r)}`);
    const prom2 = await runCandidateLive('sr_prom2');
    assert(prom2.r.ok, `prom2 failed: ${JSON.stringify(prom2.r)}`);
    const promoteRes = evaluateAndPromoteSkill(db, {
      skillId,
      version: '0.1.0',
      actor: 'step-readback-accept-promotion',
    });
    assert(promoteRes.promoted, `promote failed: ${JSON.stringify(promoteRes)}`);

    // Snapshot clean verified DB BEFORE negative scenarios (close, copy, reopen)
    db.close();
    preNegDbBackupPath = path.join(negDbsDir, 'base-verified-snapshot.sqlite');
    fs.copyFileSync(dbPath, preNegDbBackupPath);

    // Reopen main DB for Positive CLI Run
    const { db: mainDb } = openKnowledgeDb(dbPath, { migrateIfEmpty: false });
    try {
      const posStateFile = path.join(statesDir, 'sr_pos_cli-state.json');
      const posTruthFile = path.join(truthDir, 'sr_pos_cli-truth.json');
      const posParamsPath = path.join(cliInputsDir, 'sr-pos-params.json');
      writeJson(posParamsPath, { state_file_path: posStateFile });

      let posFix = null;
      let posCli = null;
      try {
        posFix = await startPowershellFixture(fixtureScript, [
          '-Title', 'OrcaStepRb_PosCli',
          '-Mode', 'Normal',
          '-StateFile', posStateFile,
          '-TruthLogFile', posTruthFile,
          '-VolatileAidSuffix', 'pos3',
        ]);
        posCli = runCliSubprocess(repoRoot, [
          'run-skill',
          '--db', dbPath,
          '--skill-id', skillId,
          '--version', '0.1.0',
          '--pid', String(posFix.pid),
          '--exe', collectorExe,
          '--params', posParamsPath,
          '--raw-out-dir', rawDir,
          '--raw-prefix', 'sr-pos-cli',
        ]);
      } finally {
        await cleanupFixture(posFix, null);
      }

      assert(posCli.status === 0 && posCli.json?.ok === true, `posCli failed: ${posCli.stderr || posCli.stdout}`);
      writeJson(path.join(machineReceiptsDir, 'pos-3step-receipt.json'), posCli.json);

      const posTruth = JSON.parse(fs.readFileSync(posTruthFile, 'utf8'));
      const posDiskState = JSON.parse(fs.readFileSync(posStateFile, 'utf8'));
      const recs = posCli.json.action_step_receipts;
      assert(Array.isArray(recs) && recs.length === 3, 'Expected 3 action_step_receipts');
      const [s1, s2, s3] = recs;

      // Verify Step 2 baseline strictly equals Step 2 pre-action independent readout (= Step 1 post readout, NOT initial 0!)
      const step2BaselineOk =
        s2.before_readout?.parsed_json?.counter === 1 &&
        s2.before_readout?.parsed_json?.step1_done === true &&
        s2.before_readout?.parsed_json?.step2_done === false &&
        s2.before_readout?.sha256 === s1.after_readout?.sha256 &&
        s2.after_readout?.parsed_json?.counter === 3 &&
        s2.deltas?.fields?.counter?.delta === 2;

      const step3BaselineOk =
        s3.before_readout?.parsed_json?.counter === 3 &&
        s3.before_readout?.sha256 === s2.after_readout?.sha256 &&
        s3.after_readout?.parsed_json?.counter === 8 &&
        s3.deltas?.fields?.counter?.delta === 5;

      const truthMatched =
        posTruth.events.length === 3 &&
        posTruth.events[0].before.counter === s1.before_readout.parsed_json.counter &&
        posTruth.events[0].after.counter === s1.after_readout.parsed_json.counter &&
        posTruth.events[1].before.counter === s2.before_readout.parsed_json.counter &&
        posTruth.events[1].after.counter === s2.after_readout.parsed_json.counter &&
        posTruth.events[2].before.counter === s3.before_readout.parsed_json.counter &&
        posTruth.events[2].after.counter === s3.after_readout.parsed_json.counter &&
        posDiskState.counter === 8 &&
        posDiskState.distractor === 0;

      push(
        'POSITIVE',
        'SR-POS-3STEP-CUMULATIVE',
        '3-step cumulative JSON execution verifies Step 1/2/3 equals/delta/unchanged, proves Step 2 baseline === pre-Step-2 readout, and matches external truth log',
        posCli.json.executed_action_count === 3 &&
          posCli.json.confirmed_action_count === 3 &&
          posCli.json.not_executed_action_count === 0 &&
          posCli.json.blind_retry_attempted === false &&
          s1.status === 'executed_confirmed' &&
          s2.status === 'executed_confirmed' &&
          s3.status === 'executed_confirmed' &&
          step2BaselineOk &&
          step3BaselineOk &&
          truthMatched,
        {
          run_id: posCli.json.run_id,
          step1_counter: `${s1.before_readout.parsed_json.counter}->${s1.after_readout.parsed_json.counter} (delta=${s1.deltas.fields.counter.delta})`,
          step2_counter: `${s2.before_readout.parsed_json.counter}->${s2.after_readout.parsed_json.counter} (delta=${s2.deltas.fields.counter.delta})`,
          step3_counter: `${s3.before_readout.parsed_json.counter}->${s3.after_readout.parsed_json.counter} (delta=${s3.deltas.fields.counter.delta})`,
          step2_baseline_sha_matches_step1_post: s2.before_readout?.sha256 === s1.after_readout?.sha256,
          final_disk_state: posDiskState,
        }
      );

      summaryReport.positive_3step_cumulative = {
        run_id: posCli.json.run_id,
        receipt_path: path.join(machineReceiptsDir, 'pos-3step-receipt.json'),
        step1_counter: { before: s1.before_readout.parsed_json.counter, after: s1.after_readout.parsed_json.counter, delta: s1.deltas.fields.counter.delta },
        step2_counter: { before: s2.before_readout.parsed_json.counter, after: s2.after_readout.parsed_json.counter, delta: s2.deltas.fields.counter.delta },
        step3_counter: { before: s3.before_readout.parsed_json.counter, after: s3.after_readout.parsed_json.counter, delta: s3.deltas.fields.counter.delta },
        step2_pre_sha256: s2.before_readout.sha256,
        step1_post_sha256: s1.after_readout.sha256,
        distractor_final: posDiskState.distractor,
        truth_events_count: posTruth.events.length,
      };
    } finally {
      mainDb.close();
    }

    // =========================================================================
    // 4. Isolated Negative Scenarios (Separate SQLite DB & Live Fixture Each!)
    // =========================================================================
    async function runIsolatedNegativeScenario({ negName, mode, targetSkillId = skillId, customSetup = null }) {
      const negDbPath = path.join(negDbsDir, `${negName}.sqlite`);
      fs.copyFileSync(preNegDbBackupPath, negDbPath);
      const { db: negDb } = openKnowledgeDb(negDbPath, { migrateIfEmpty: false });
      const stFile = path.join(statesDir, `${negName}-state.json`);
      const trFile = path.join(truthDir, `${negName}-truth.json`);
      let fix = null;
      try {
        let effectiveSkillId = targetSkillId;
        if (customSetup) {
          effectiveSkillId = await customSetup(negDb, negDbPath);
        }
        fix = await startPowershellFixture(fixtureScript, [
          '-Title', `OrcaStepRb_${negName}`,
          '-Mode', mode,
          '-StateFile', stFile,
          '-TruthLogFile', trFile,
          '-VolatileAidSuffix', negName,
        ]);
        const res = await executeVerifiedSkill(negDb, {
          dbPath: negDbPath,
          exePath: collectorExe,
          skillId: effectiveSkillId,
          version: '0.1.0',
          targetPid: fix.pid,
          params: { state_file_path: stFile },
          receiptDir,
          rawOutDir: rawDir,
          rawPrefix: negName,
        });
        const receiptOutPath = path.join(machineReceiptsDir, `${negName}-receipt.json`);
        writeJson(receiptOutPath, res);
        const skillRow = negDb
          .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
          .get(effectiveSkillId, '0.1.0');
        const truth = fs.existsSync(trFile) ? JSON.parse(fs.readFileSync(trFile, 'utf8')) : null;
        const diskExists = fs.existsSync(stFile);
        const diskRaw = diskExists ? fs.readFileSync(stFile, 'utf8') : null;
        return { res, negDbPath, receiptOutPath, skillStatusAfter: skillRow?.status, truth, diskExists, diskRaw, effectiveSkillId };
      } finally {
        await cleanupFixture(fix, null);
        negDb.close();
      }
    }

    // Negative 1: Step 1 changed, Step 2 no change while delta=2 & step2_done=true required
    const neg1 = await runIsolatedNegativeScenario({ negName: 'neg1-step2-no-change', mode: 'Step2NoChange' });
    const neg1Recs = neg1.res.action_step_receipts;
    const neg1FollowupBlocked = runCliSubprocess(repoRoot, [
      'run-skill', '--db', neg1.negDbPath, '--skill-id', skillId, '--version', '0.1.0', '--pid', '999999',
    ]);
    const neg1Disk = JSON.parse(neg1.diskRaw);
    push(
      'NEGATIVE',
      'SR-NEG1-STEP2-NO-CHANGE',
      'Step 1 confirmed effect preserved, Step 2 zero-change caught as trusted contradiction, Step 3 not executed, no blind retry, skill auto-refuted to needs_revision & blocked',
      neg1.res.ok === false &&
        neg1.res.status === 'auto_refuted_needs_revision' &&
        neg1.res.error === 'SEMANTIC_CONTRADICTION' &&
        neg1.res.auto_refuted === true &&
        neg1.res.blind_retry_attempted === false &&
        neg1.res.executed_action_count === 2 &&
        neg1.res.confirmed_action_count === 1 &&
        neg1.res.not_executed_action_count === 1 &&
        neg1Recs[0].status === 'executed_confirmed' &&
        neg1Recs[1].status === 'executed_observed_deviation' &&
        neg1Recs[1].deltas?.fields?.counter?.delta === 0 &&
        neg1Recs[2].status === 'not_executed' &&
        neg1Recs[2].executed === false &&
        neg1.truth.events.length === 2 &&
        neg1Disk.step1_done === true &&
        neg1Disk.counter === 1 &&
        neg1Disk.step3_done === false &&
        neg1.skillStatusAfter === 'needs_revision' &&
        neg1FollowupBlocked.status === 1 &&
        String(neg1FollowupBlocked.stderr || neg1FollowupBlocked.stdout).includes('SKILL_LOAD_BLOCKED'),
      {
        db_path: neg1.negDbPath,
        run_id: neg1.res.run_id,
        error: neg1.res.error,
        step1_status: neg1Recs[0].status,
        step2_status: neg1Recs[1].status,
        step3_status: neg1Recs[2].status,
        skill_status_after: neg1.skillStatusAfter,
        refutation_id: neg1.res.refutation?.refutation_id,
      }
    );

    // Negative 2a: Step 2 mutates distractor field while Step 2 fields appear updated
    const neg2a = await runIsolatedNegativeScenario({ negName: 'neg2a-step2-distractor-field', mode: 'Step2MutateDistractor' });
    const neg2aRecs = neg2a.res.action_step_receipts;
    const neg2aDisk = JSON.parse(neg2a.diskRaw);
    push(
      'NEGATIVE',
      'SR-NEG2A-DISTRACTOR-FIELD-MUTATED',
      'Step 2 mutation of distractor field caught by unchanged assertion, Step 1 preserved, Step 3 not executed, no blind retry, skill auto-refuted',
      neg2a.res.ok === false &&
        neg2a.res.status === 'auto_refuted_needs_revision' &&
        neg2a.res.error === 'SEMANTIC_CONTRADICTION' &&
        neg2a.res.auto_refuted === true &&
        neg2a.res.blind_retry_attempted === false &&
        neg2aRecs[0].status === 'executed_confirmed' &&
        neg2aRecs[1].status === 'executed_observed_deviation' &&
        neg2aRecs[1].violations.some((v) => v.kind === 'json_field_unexpected_mutation' && v.path === 'distractor') &&
        neg2aRecs[2].status === 'not_executed' &&
        neg2a.truth.events.length === 2 &&
        neg2aDisk.step1_done === true &&
        neg2aDisk.distractor === 10 &&
        neg2aDisk.step3_done === false &&
        neg2a.skillStatusAfter === 'needs_revision',
      {
        db_path: neg2a.negDbPath,
        run_id: neg2a.res.run_id,
        violations: neg2aRecs[1].violations,
        skill_status_after: neg2a.skillStatusAfter,
      }
    );

    // Negative 2b: Step 2 targets DistractorFlowGroup button instead of PrimaryFlowGroup
    const distTargetSkillId = 'generic.wpf.three_step_distractor_target_neg';
    const neg2b = await runIsolatedNegativeScenario({
      negName: 'neg2b-step2-distractor-target',
      mode: 'Normal',
      targetSkillId: distTargetSkillId,
      customSetup: async (negDb, negDbPath) => {
        // Re-collect a demo where Step 2 clicked DistractorFlowGroup, compile & promote it in isolated DB
        // To compile a candidate that expects Primary semantics but resolves Step 2 to DistractorFlowGroup:
        // Use demo1's compiled rule_spec structure and swap Step 2's selector to DistractorFlowGroup's Step2Apply
        const demoRow = negDb
          .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
          .get(skillId, '0.1.0');
        const baseSpec = JSON.parse(demoRow.rule_spec_json);
        const tamperedSpec = JSON.parse(JSON.stringify(baseSpec));
        // Replace Step 2 locate & act selector PrimaryFlowGroup -> DistractorFlowGroup
        for (const st of tamperedSpec.steps) {
          if (st.target_ref === 'target_2' && st.selector) {
            delete st.selector.automation_id;
            if (Array.isArray(st.selector.ancestor_path)) {
              st.selector.ancestor_path = st.selector.ancestor_path.map((seg) =>
                seg[1] === 'PrimaryFlowGroup'
                  ? ['distractorFlowGroup_neg2b-step2-distractor-target', 'DistractorFlowGroup', 'Group']
                  : seg
              );
            }
          }
        }
        const now = new Date().toISOString();
        negDb.prepare(`
          INSERT INTO skill_definition (
            skill_id, version, rule_summary, rule_digest, rule_spec_json, status,
            env_fingerprint, env_spec_json, derived_from_version, supersedes_version,
            deprecation_policy_json, created_at, updated_at
          ) VALUES (?, '0.1.0', ?, ?, ?, 'verified', ?, ?, NULL, NULL, ?, ?, ?)
        `).run(
          distTargetSkillId,
          'Faulty skill targeting DistractorFlowGroup on Step 2',
          demoRow.rule_digest + '_dist',
          JSON.stringify(tamperedSpec),
          demoRow.env_fingerprint,
          demoRow.env_spec_json,
          demoRow.deprecation_policy_json,
          now,
          now
        );
        for (const cid of demo1.claimIds) {
          negDb.prepare(`
            INSERT INTO skill_claim_ref (skill_id, version, claim_id, ref_role, added_at)
            VALUES (?, '0.1.0', ?, 'supporting', ?)
          `).run(distTargetSkillId, cid, now);
        }
        return distTargetSkillId;
      },
    });
    const neg2bRecs = neg2b.res.action_step_receipts;
    const neg2bDisk = JSON.parse(neg2b.diskRaw);
    push(
      'NEGATIVE',
      'SR-NEG2B-DISTRACTOR-TARGET-HIT',
      'Step 2 hitting DistractorFlowGroup target caught by step-2 readback (counter unchanged & distractor mutated), Step 1 preserved, Step 3 not executed, auto-refuted',
      neg2b.res.ok === false &&
        neg2b.res.status === 'auto_refuted_needs_revision' &&
        neg2b.res.error === 'SEMANTIC_CONTRADICTION' &&
        neg2b.res.auto_refuted === true &&
        neg2b.res.blind_retry_attempted === false &&
        neg2bRecs[0].status === 'executed_confirmed' &&
        neg2bRecs[1].status === 'executed_observed_deviation' &&
        neg2bRecs[2].status === 'not_executed' &&
        neg2b.truth.events.length === 2 &&
        neg2b.truth.events[1].action === 'Distractor.Step2Apply' &&
        neg2bDisk.step1_done === true &&
        neg2bDisk.counter === 1 &&
        neg2bDisk.distractor === 100 &&
        neg2bDisk.step3_done === false &&
        neg2b.skillStatusAfter === 'needs_revision',
      {
        db_path: neg2b.negDbPath,
        run_id: neg2b.res.run_id,
        truth_step2_action: neg2b.truth.events[1].action,
        violations: neg2bRecs[1].violations,
        skill_status_after: neg2b.skillStatusAfter,
      }
    );

    // Negative 3a: Step 2 missing state file -> executed_unknown_effect, Step 1 preserved, Step 3 not executed, Skill stays verified!
    const neg3a = await runIsolatedNegativeScenario({ negName: 'neg3a-step2-missing-file', mode: 'Step2MissingFile' });
    const neg3aRecs = neg3a.res.action_step_receipts;
    // Verify Skill STILL loads and runs cleanly on a fresh Normal window!
    let neg3aFollowupFix = null;
    let neg3aFollowupRes = null;
    const { db: neg3aDb } = openKnowledgeDb(neg3a.negDbPath, { migrateIfEmpty: false });
    try {
      const loadedOk = loadVerifiedSkill(neg3aDb, { skillId, version: '0.1.0' });
      assert(loadedOk.status === 'verified', 'neg3a skill must stay verified');
      const stOk = path.join(statesDir, 'neg3a-followup-normal-state.json');
      const trOk = path.join(truthDir, 'neg3a-followup-normal-truth.json');
      neg3aFollowupFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaStepRb_neg3a_followup',
        '-Mode', 'Normal',
        '-StateFile', stOk,
        '-TruthLogFile', trOk,
        '-VolatileAidSuffix', 'neg3a_ok',
      ]);
      neg3aFollowupRes = await executeVerifiedSkill(neg3aDb, {
        dbPath: neg3a.negDbPath,
        exePath: collectorExe,
        skillId,
        version: '0.1.0',
        targetPid: neg3aFollowupFix.pid,
        params: { state_file_path: stOk },
        receiptDir,
        rawOutDir: rawDir,
        rawPrefix: 'neg3a-followup',
      });
    } finally {
      await cleanupFixture(neg3aFollowupFix, null);
      neg3aDb.close();
    }
    push(
      'NEGATIVE',
      'SR-NEG3A-MISSING-FILE-NO-DISABLE',
      'Step 2 missing file yields executed_unknown_effect, preserves Step 1 confirmed effect, skips Step 3, zero blind retry, leaves Skill verified & runnable',
      neg3a.res.ok === false &&
        neg3a.res.status === 'untrusted_readback_failed' &&
        neg3a.res.error === 'UNTRUSTED_READBACK' &&
        neg3a.res.auto_refuted === false &&
        neg3a.res.blind_retry_attempted === false &&
        neg3aRecs[0].status === 'executed_confirmed' &&
        neg3aRecs[1].status === 'executed_unknown_effect' &&
        neg3aRecs[2].status === 'not_executed' &&
        neg3a.res.confirmed_action_count === 1 &&
        neg3a.truth.events.length === 2 &&
        neg3a.diskExists === false &&
        neg3a.skillStatusAfter === 'verified' &&
        neg3aFollowupRes?.ok === true,
      {
        db_path: neg3a.negDbPath,
        run_id: neg3a.res.run_id,
        readback_reason: neg3aRecs[1].readback_reason,
        skill_status_after: neg3a.skillStatusAfter,
        followup_run_ok: neg3aFollowupRes?.ok,
      }
    );

    // Negative 3b: Step 2 corrupt JSON -> executed_unknown_effect, Step 1 preserved, Step 3 not executed, Skill stays verified!
    const neg3b = await runIsolatedNegativeScenario({ negName: 'neg3b-step2-corrupt-json', mode: 'Step2CorruptJson' });
    const neg3bRecs = neg3b.res.action_step_receipts;
    let neg3bFollowupFix = null;
    let neg3bFollowupRes = null;
    const { db: neg3bDb } = openKnowledgeDb(neg3b.negDbPath, { migrateIfEmpty: false });
    try {
      const loadedOk = loadVerifiedSkill(neg3bDb, { skillId, version: '0.1.0' });
      assert(loadedOk.status === 'verified', 'neg3b skill must stay verified');
      const stOk = path.join(statesDir, 'neg3b-followup-normal-state.json');
      const trOk = path.join(truthDir, 'neg3b-followup-normal-truth.json');
      neg3bFollowupFix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaStepRb_neg3b_followup',
        '-Mode', 'Normal',
        '-StateFile', stOk,
        '-TruthLogFile', trOk,
        '-VolatileAidSuffix', 'neg3b_ok',
      ]);
      neg3bFollowupRes = await executeVerifiedSkill(neg3bDb, {
        dbPath: neg3b.negDbPath,
        exePath: collectorExe,
        skillId,
        version: '0.1.0',
        targetPid: neg3bFollowupFix.pid,
        params: { state_file_path: stOk },
        receiptDir,
        rawOutDir: rawDir,
        rawPrefix: 'neg3b-followup',
      });
    } finally {
      await cleanupFixture(neg3bFollowupFix, null);
      neg3bDb.close();
    }
    push(
      'NEGATIVE',
      'SR-NEG3B-CORRUPT-JSON-NO-DISABLE',
      'Step 2 corrupt JSON yields executed_unknown_effect, preserves Step 1 confirmed effect, skips Step 3, zero blind retry, leaves Skill verified & runnable',
      neg3b.res.ok === false &&
        neg3b.res.status === 'untrusted_readback_failed' &&
        neg3b.res.error === 'UNTRUSTED_READBACK' &&
        neg3b.res.auto_refuted === false &&
        neg3b.res.blind_retry_attempted === false &&
        neg3bRecs[0].status === 'executed_confirmed' &&
        neg3bRecs[1].status === 'executed_unknown_effect' &&
        neg3bRecs[2].status === 'not_executed' &&
        neg3b.res.confirmed_action_count === 1 &&
        neg3b.truth.events.length === 2 &&
        neg3b.diskRaw === '{corrupted_json_step2:' &&
        neg3b.skillStatusAfter === 'verified' &&
        neg3bFollowupRes?.ok === true,
      {
        db_path: neg3b.negDbPath,
        run_id: neg3b.res.run_id,
        readback_reason: neg3bRecs[1].readback_reason,
        skill_status_after: neg3b.skillStatusAfter,
        followup_run_ok: neg3bFollowupRes?.ok,
      }
    );

    summaryReport.negative_cases = {
      neg1_step2_no_change: {
        db: neg1.negDbPath,
        receipt: neg1.receiptOutPath,
        status: neg1.res.status,
        error: neg1.res.error,
        auto_refuted: neg1.res.auto_refuted,
        skill_status_after: neg1.skillStatusAfter,
        step_statuses: neg1Recs.map((r) => r.status),
      },
      neg2a_distractor_field_mutated: {
        db: neg2a.negDbPath,
        receipt: neg2a.receiptOutPath,
        status: neg2a.res.status,
        error: neg2a.res.error,
        auto_refuted: neg2a.res.auto_refuted,
        skill_status_after: neg2a.skillStatusAfter,
        step_statuses: neg2aRecs.map((r) => r.status),
      },
      neg2b_distractor_target_hit: {
        db: neg2b.negDbPath,
        receipt: neg2b.receiptOutPath,
        status: neg2b.res.status,
        error: neg2b.res.error,
        auto_refuted: neg2b.res.auto_refuted,
        skill_status_after: neg2b.skillStatusAfter,
        step_statuses: neg2bRecs.map((r) => r.status),
      },
      neg3a_missing_file: {
        db: neg3a.negDbPath,
        receipt: neg3a.receiptOutPath,
        status: neg3a.res.status,
        error: neg3a.res.error,
        auto_refuted: neg3a.res.auto_refuted,
        skill_status_after: neg3a.skillStatusAfter,
        followup_run_ok: neg3aFollowupRes?.ok,
        step_statuses: neg3aRecs.map((r) => r.status),
      },
      neg3b_corrupt_json: {
        db: neg3b.negDbPath,
        receipt: neg3b.receiptOutPath,
        status: neg3b.res.status,
        error: neg3b.res.error,
        auto_refuted: neg3b.res.auto_refuted,
        skill_status_after: neg3b.skillStatusAfter,
        followup_run_ok: neg3bFollowupRes?.ok,
        step_statuses: neg3bRecs.map((r) => r.status),
      },
    };

    // =========================================================================
    // 5. Static No-Hardcoding Check Across Compiler, Runner & Refutation
    // =========================================================================
    const compilerSrc = fs.readFileSync(path.join(repoRoot, 'knowledge', 'skill-compiler.mjs'), 'utf8');
    const runnerSrc = fs.readFileSync(path.join(repoRoot, 'knowledge', 'skill-runner.mjs'), 'utf8');
    const refutSrc = fs.readFileSync(path.join(repoRoot, 'knowledge', 'refutation.mjs'), 'utf8');
    const forbiddenLiterals = [
      'main.cpl',
      'rundll32',
      'genericReadbackBox',
      'wfReadbackBox',
      'commitEntry',
      'wfApplyBtn',
      'applySemanticAction',
      'semanticReadbackBox',
      'generic-skill-fixture',
      'orca-winforms-fixture',
      'step-readback-fixture',
      'stepReadbackBox',
      'step1Apply',
      'step2Apply',
      'step3Apply',
      'PrimaryFlowGroup',
      'DistractorFlowGroup',
    ];
    const foundHardcoded = [];
    for (const lit of forbiddenLiterals) {
      if (compilerSrc.includes(lit)) foundHardcoded.push(`compiler:${lit}`);
      if (runnerSrc.includes(lit)) foundHardcoded.push(`runner:${lit}`);
      if (refutSrc.includes(lit)) foundHardcoded.push(`refutation:${lit}`);
    }
    push(
      'STATIC',
      'SR-STATIC-NO-HARDCODING',
      'Compiler, runner, and refutation contain zero hardcoded app names or AutomationIds',
      foundHardcoded.length === 0,
      { scanned_literals: forbiddenLiterals.length, violations: foundHardcoded }
    );
    summaryReport.static_no_hardcoding_check = {
      scanned_literals: forbiddenLiterals,
      violations: foundHardcoded,
    };
  } finally {
    try {
      db.close();
    } catch {}
  }

  // Gather final DB stats
  const { db: roDb } = openKnowledgeDb(dbPath, { readonly: true });
  let dbStats = null;
  try {
    const rowCounts = {};
    for (const tbl of EXPECTED_TABLES_V4) {
      rowCounts[tbl] = roDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
    }
    dbStats = {
      path: dbPath,
      sha256: fileSha256(dbPath),
      size_bytes: fs.statSync(dbPath).size,
      schema_version: LATEST_SCHEMA_VERSION,
      row_counts: rowCounts,
    };
  } finally {
    roDb.close();
  }

  const counts = {
    pass: assertions.filter((a) => a.status === 'pass').length,
    fail: assertions.filter((a) => a.status === 'fail').length,
    blocked: assertions.filter((a) => a.status === 'blocked').length,
    total: assertions.length,
  };
  const overallOk = counts.fail === 0 && counts.pass > 0;

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect ONLY files strictly inside resolvedOut (zero external references!)
  const candidateFiles = [];
  const collectFile = (label, fpath) => {
    if (fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
      const rel = path.relative(resolvedOut, fpath).replace(/\\/g, '/');
      assert(!rel.startsWith('..') && !path.isAbsolute(rel), `External path reference forbidden: ${fpath}`);
      candidateFiles.push({ label, fpath });
    }
  };
  collectFile('env_txt', path.join(resolvedOut, 'env.txt'));
  collectFile('baseline_git_head', path.join(resolvedOut, 'baseline', 'git-head.txt'));
  collectFile('baseline_git_status', path.join(resolvedOut, 'baseline', 'git-status.txt'));
  collectFile('baseline_source_manifest', path.join(resolvedOut, 'baseline', 'source-manifest.sha256'));
  collectFile('build_log', path.join(resolvedOut, 'build', 'build.log'));
  collectFile('build_dotnet_info', path.join(resolvedOut, 'build', 'dotnet-info.txt'));
  collectFile('build_artifact_sha256', path.join(resolvedOut, 'build', 'artifact-sha256.txt'));
  for (const fc of frozenInfo.copiedFiles) {
    collectFile(`frozen_collector_${fc.name}`, fc.path);
  }
  collectFile('sqlite_db', dbPath);
  for (const sub of ['neg-dbs', 'raw-captures', 'states', 'truth-logs', 'receipts', 'machine-receipts', 'cli-inputs']) {
    const dir = path.join(resolvedOut, sub);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        collectFile(sub, path.join(dir, name));
      }
    }
  }
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  const summary = {
    schema_version: LATEST_SCHEMA_VERSION,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: overallOk ? 'pass' : 'fail',
    reproducible_command: 'node knowledge/cli.mjs step-readback-accept',
    baseline,
    collector_build: {
      ...buildInfo,
      frozen_collector_dir: frozenInfo.frozenCollectorDir,
      frozen_exe_path: frozenInfo.frozenExePath,
      frozen_exe_sha256: frozenInfo.frozenExeSha256,
      frozen_dll_path: frozenInfo.frozenDllPath,
      frozen_dll_sha256: frozenInfo.frozenDllSha256,
    },
    sqlite_database: dbStats,
    counts,
    assertions,
    report: summaryReport,
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };

  // Anti-circular order: write SUMMARY.json BEFORE generating artifacts-sha256-manifest.txt
  writeJson(summaryPath, summary);

  const manifestLines = candidateFiles.map(({ label, fpath }) => {
    const stat = fs.statSync(fpath);
    const rel = path.relative(resolvedOut, fpath).replace(/\\/g, '/');
    return `${fileSha256(fpath)}  ${stat.size}  ${label}  ${rel}`;
  });
  writeText(artifactsManifestPath, manifestLines.join('\n') + '\n');

  const manifestVerification = verifyManifestFile(artifactsManifestPath);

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
