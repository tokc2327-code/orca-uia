import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  getProcessInfoByPid,
  killEdgeByUserDataDir,
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import {
  evaluateSemanticEffect,
  extractIndependentReadoutFromDb,
} from './refutation.mjs';
import {
  EXPECTED_TABLES_V4,
  LATEST_SCHEMA_VERSION,
  openKnowledgeDb,
} from './schema.mjs';
import { compileSkillFromDb } from './skill-compiler.mjs';
import {
  computeCanonicalDigest,
  evaluateAndPromoteSkill,
  loadVerifiedSkill,
  recordSkillRun,
} from './skill-registry.mjs';
import { executeVerifiedSkill } from './skill-runner.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`SKILL_ACCEPT_ASSERTION_FAILED: ${message}`);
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

function startExeFixture(exePath, args = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    let errBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {}
        reject(new Error(`WinForms fixture timed out waiting for READY. stderr=${errBuf}`));
      }
    }, 20000);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      errBuf += d;
    });
    proc.stdout.on('data', (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!settled && line.startsWith('READY:')) {
          settled = true;
          clearTimeout(timer);
          const payload = JSON.parse(line.slice('READY:'.length).trim());
          resolve({ proc, payload, pid: payload.pid || proc.pid });
        }
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`WinForms fixture exited (${code}) before READY: ${errBuf}`));
      }
    });
  });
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

function findEdgeExe() {
  const candidates = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LocalAppData && path.join(process.env.LocalAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createControlledEdgeHtml(htmlPath) {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OrcaUia Edge Skill Precheck</title>
</head>
<body>
  <h1>OrcaUia Edge Skill Precheck</h1>
  <input id="edge-counters" type="text" readonly aria-label="EdgeCounterReadback:alpha=0;beta=0" value="alpha=0;beta=0" />
  <section role="region" aria-label="EdgeAlphaRegion">
    <button type="button" onclick="bump('alpha')">EdgeSharedTrigger</button>
  </section>
  <section role="region" aria-label="EdgeBetaRegion">
    <button type="button" onclick="bump('beta')">EdgeSharedTrigger</button>
  </section>
  <script>
    const state = { alpha: 0, beta: 0 };
    function bump(k) {
      state[k] += 1;
      const summary = 'alpha=' + state.alpha + ';beta=' + state.beta;
      const inp = document.getElementById('edge-counters');
      inp.value = summary;
      inp.setAttribute('aria-label', 'EdgeCounterReadback:' + summary);
    }
  </script>
</body>
</html>
`;
  writeText(htmlPath, html);
  return htmlPath;
}

function runIndependentParentChainProbe({ repoRoot, hwndDec, nodes, preferredNodes = [], probeOutDir, tag, maxSamples = 6 }) {
  const probeScript = path.join(repoRoot, 'tests', 'verify-uia-parent-chain.ps1');
  if (!fs.existsSync(probeScript)) {
    return { skipped: true, reason: 'probe_script_missing' };
  }
  const selected = [];
  const seen = new Set();
  const addNode = (n) => {
    if (!n || !n.id || seen.has(n.id)) return;
    if (n.ancestor_path_completeness !== 'complete' || !Array.isArray(n.ancestor_path) || !n.runtime_id) return;
    seen.add(n.id);
    selected.push({
      id: n.id,
      type: n.type,
      name: n.name ?? null,
      automation_id: n.automation_id ?? null,
      depth: n.depth,
      runtime_id: n.runtime_id ?? null,
      ancestor_path: n.ancestor_path,
      ancestor_path_completeness: n.ancestor_path_completeness,
    });
  };
  for (const n of preferredNodes) {
    if (selected.length >= maxSamples) break;
    addNode(n);
  }
  for (const n of nodes || []) {
    if (selected.length >= maxSamples) break;
    if (n.depth >= 1) addNode(n);
  }
  const samplePath = path.join(probeOutDir, `${tag}-samples.json`);
  const resultPath = path.join(probeOutDir, `${tag}-probe.json`);
  writeJson(samplePath, selected);
  if (selected.length === 0) {
    const emptyRes = {
      hwnd: hwndDec,
      sampled_count: 0,
      found_count: 0,
      exact_match_count: 0,
      items: [],
      note: 'No complete nodes with runtime_id available to sample',
    };
    writeJson(resultPath, emptyRes);
    return { error: false, samplePath, resultPath, result: emptyRes };
  }
  const res = spawnSync(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-File', probeScript, '-Hwnd', String(hwndDec), '-SamplesJsonPath', samplePath],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 45000 }
  );
  if (res.status !== 0) {
    return { error: true, status: res.status, stderr: res.stderr || res.stdout };
  }
  const parsed = JSON.parse((res.stdout || '').trim());
  writeJson(resultPath, parsed);
  return { error: false, samplePath, resultPath, result: parsed };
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

export async function runSkillAcceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'generic-skill-v1'),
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
  const sandboxDir = path.join(resolvedOut, 'sandbox-outputs');
  const shotsDir = path.join(resolvedOut, 'screenshots');
  const probesDir = path.join(resolvedOut, 'probes');
  const fixturesDir = path.join(resolvedOut, 'fixtures');
  const receiptDir = path.join(resolvedOut, 'receipts');
  const cliInputsDir = path.join(resolvedOut, 'cli-inputs');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');

  for (const d of [rawDir, statesDir, sandboxDir, shotsDir, probesDir, fixturesDir, receiptDir, cliInputsDir, frozenCollectorDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);
  const frozenInfo = freezeCollectorBinaries(buildInfo, frozenCollectorDir);
  // IMPORTANT: execute all tests using ONLY the frozen collector binary inside build/frozen-collector/!
  const collectorExe = frozenInfo.frozenExePath;

  // Build WinForms App Context 2 fixture into outDir/fixtures/winforms-app
  const wfProj = path.join(repoRoot, 'tests', 'fixtures', 'winforms-fixture', 'WinFormsSkillFixture.csproj');
  const wfOutDir = path.join(fixturesDir, 'winforms-app');
  assert(fs.existsSync(wfProj), `Missing WinForms fixture project: ${wfProj}`);
  const wfBuildRes = spawnSync(
    'dotnet',
    ['build', wfProj, '-c', 'Release', '-o', wfOutDir],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 60000 }
  );
  assert(wfBuildRes.status === 0, `WinForms fixture build failed: ${wfBuildRes.stderr || wfBuildRes.stdout}`);
  const wfExePath = path.join(wfOutDir, 'orca-winforms-fixture.exe');
  assert(fs.existsSync(wfExePath), `WinForms fixture exe missing: ${wfExePath}`);

  const wpfFixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'generic-skill-fixture.ps1');
  assert(fs.existsSync(wpfFixtureScript), `Missing WPF fixture script: ${wpfFixtureScript}`);

  const dbPath = path.join(resolvedOut, 'skill-accept.sqlite');
  const { db, migrationResult: dbMig } = openKnowledgeDb(dbPath, {
    migrateIfEmpty: true,
    targetVersion: LATEST_SCHEMA_VERSION,
  });

  const assertions = [];
  const push = (group, id, desc, statusOrBool, details = {}) => {
    const status = typeof statusOrBool === 'boolean' ? (statusOrBool ? 'pass' : 'fail') : statusOrBool;
    assertions.push({ group, id, desc, status, ok: status === 'pass', ...details });
    if (status === 'fail') {
      throw new Error(`SKILL_ACCEPT FAILED [${group}/${id}]: ${desc} (${JSON.stringify(details)})`);
    }
  };

  const wpfAppKey = `pwsh.exe:${path.basename(wpfFixtureScript)}`;
  const wfAppKey = `orca-winforms-fixture.exe:settings-panel`;

  // Helper to collect a 2-step WPF demonstration (set_value + invoke) into SQLite
  async function collectWpfDemoTrace({ tag, mode = 'Normal', payloadText, suffix = 'v1', claimPrefix }) {
    const stateFile = path.join(statesDir, `${tag}-state.json`);
    const outFile = path.join(sandboxDir, `${tag}-output.txt`);
    let fix = null;
    let client = null;
    try {
      fix = await startPowershellFixture(wpfFixtureScript, [
        '-Title', `OrcaGenericWpf_${tag}`,
        '-Mode', mode,
        '-StateFile', stateFile,
        '-OutputFile', outFile,
        '-VolatileAidSuffix', suffix,
      ]);
      client = new McpClient(collectorExe);
      client.start();
      await client.initialize();
      const att = await client.callTool('app_attach', { pid: fix.pid, preload_ms: 1200 });
      assert(!att.isError, `${tag} attach failed`);

      // Step 1: pre-snapshot -> set_value on PrimaryWorkGroup -> EntryInput -> post-snapshot
      const pre1 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-s1-pre.json`), pre1.rawLine + '\n');
      assert(!pre1.isError, `${tag} pre1 failed`);
      ingestMcpResponse(db, { input: pre1.rawLine, kind: 'capture', applicationKey: wpfAppKey, pinned: true, receiptDir });

      const editNode = pre1.structured.nodes.find(
        (n) =>
          n.type === 'Edit' &&
          n.name === 'EntryInput' &&
          n.ancestor_path_completeness === 'complete' &&
          Array.isArray(n.ancestor_path) &&
          n.ancestor_path.some((seg) => seg[1] === 'PrimaryWorkGroup')
      );
      assert(editNode, `${tag} PrimaryWorkGroup EntryInput node not found`);

      const act1 = await client.callTool('app_act', {
        action: 'set_value',
        text: payloadText,
        path: buildPathFromNode(pre1.structured, editNode),
      });
      writeText(path.join(rawDir, `${tag}-s1-act.json`), act1.rawLine + '\n');
      const rk1 = `${tag}_req_s1`;
      ingestMcpResponse(db, { input: act1.rawLine, kind: 'action', requestKey: rk1, applicationKey: wpfAppKey, receiptDir });
      assert(!act1.isError && act1.json?.ok === true, `${tag} s1 act failed: ${act1.text}`);

      await sleep(200);
      const post1 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-s1-post.json`), post1.rawLine + '\n');
      ingestMcpResponse(db, {
        input: post1.rawLine,
        kind: 'capture',
        applicationKey: wpfAppKey,
        baselineCaptureId: pre1.structured.capture.capture_id,
        pinned: true,
        receiptDir,
      });

      // Step 2: invoke CommitEntry under PrimaryWorkGroup -> post2
      const btnNode = post1.structured.nodes.find(
        (n) =>
          n.type === 'Button' &&
          n.name === 'CommitEntry' &&
          n.ancestor_path_completeness === 'complete' &&
          Array.isArray(n.ancestor_path) &&
          n.ancestor_path.some((seg) => seg[1] === 'PrimaryWorkGroup')
      );
      assert(btnNode, `${tag} PrimaryWorkGroup CommitEntry node not found`);

      const act2 = await client.callTool('app_act', {
        action: 'invoke',
        path: buildPathFromNode(post1.structured, btnNode),
      });
      writeText(path.join(rawDir, `${tag}-s2-act.json`), act2.rawLine + '\n');
      const rk2 = `${tag}_req_s2`;
      ingestMcpResponse(db, { input: act2.rawLine, kind: 'action', requestKey: rk2, applicationKey: wpfAppKey, receiptDir });
      assert(!act2.isError && act2.json?.ok === true, `${tag} s2 act failed: ${act2.text}`);

      await sleep(250);
      const post2 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-s2-post.json`), post2.rawLine + '\n');
      ingestMcpResponse(db, {
        input: post2.rawLine,
        kind: 'capture',
        applicationKey: wpfAppKey,
        baselineCaptureId: post1.structured.capture.capture_id,
        pinned: true,
        receiptDir,
      });

      const c1 = `${claimPrefix}_s1`;
      const c2 = `${claimPrefix}_s2`;
      createClaim(db, {
        claimId: c1,
        claimType: 'value_verified',
        subjectKey: `${wpfAppKey}:entry_input`,
        statement: `set_value writes entry text into PrimaryWorkGroup EntryInput (${tag})`,
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'skill-accept',
        evidence: [
          { targetTable: 'capture', captureId: pre1.structured.capture.capture_id, valueExcerpt: 'pre' },
          { targetTable: 'action_step', actionRequestKey: rk1, actionStepIndex: 1, valueExcerpt: 'set_value ok' },
          { targetTable: 'capture', captureId: post1.structured.capture.capture_id, valueExcerpt: 'post1' },
        ],
      });
      createClaim(db, {
        claimId: c2,
        claimType: 'action_effect_verified',
        subjectKey: `${wpfAppKey}:commit_entry`,
        statement: `invoke CommitEntry increments applied and persists output file (${tag})`,
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'skill-accept',
        evidence: [
          { targetTable: 'capture', captureId: post1.structured.capture.capture_id, valueExcerpt: 'pre2' },
          { targetTable: 'action_step', actionRequestKey: rk2, actionStepIndex: 1, valueExcerpt: 'invoke ok' },
          { targetTable: 'capture', captureId: post2.structured.capture.capture_id, valueExcerpt: 'post2' },
        ],
      });

      return {
        claimIds: [c1, c2],
        outFile,
        stateFile,
        traces: [
          {
            requestKey: rk1,
            stepIndex: 1,
            preCaptureId: pre1.structured.capture.capture_id,
            postCaptureId: post1.structured.capture.capture_id,
            parameterSlot: 'entry_text',
            claimIds: [c1],
          },
          {
            requestKey: rk2,
            stepIndex: 1,
            preCaptureId: post1.structured.capture.capture_id,
            postCaptureId: post2.structured.capture.capture_id,
            claimIds: [c2],
            expectedEffect: {
              kind: 'composite',
              effects: [
                {
                  kind: 'snapshot_readout_kv_delta',
                  readout_aid: 'genericReadbackBox',
                  readout_prefix: 'GenericReadback:',
                  expected_deltas: { applied: 1, file_writes: mode === 'SemanticDrift' ? 0 : 1 },
                  forbidden_nonzero_deltas: ['distractor'],
                },
                ...(mode === 'Normal'
                  ? [
                      {
                        kind: 'file_readback',
                        file_path: outFile,
                        file_path_param: 'output_file_path',
                        expected_text: payloadText,
                        expected_text_param: 'entry_text',
                        min_bytes: 1,
                        require_sha256_changed: true,
                        missing_is_untrusted: true,
                      },
                    ]
                  : []),
              ],
            },
          },
        ],
      };
    } finally {
      await cleanupFixture(fix, client);
    }
  }

  // Helper to collect WinForms App Context 2 demonstration (toggle + invoke)
  async function collectWinFormsDemoTrace({ tag, claimPrefix }) {
    const stateFile = path.join(statesDir, `${tag}-wf-state.json`);
    const outFile = path.join(sandboxDir, `${tag}-wf-output.txt`);
    let fix = null;
    let client = null;
    try {
      fix = await startExeFixture(wfExePath, [
        '--title', `OrcaWinForms_${tag}`,
        '--mode', 'Normal',
        '--state-file', stateFile,
        '--output-file', outFile,
      ]);
      client = new McpClient(collectorExe);
      client.start();
      await client.initialize();
      const att = await client.callTool('app_attach', { pid: fix.pid, preload_ms: 1200 });
      assert(!att.isError, `${tag} WinForms attach failed`);

      const pre1 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-wf-s1-pre.json`), pre1.rawLine + '\n');
      ingestMcpResponse(db, { input: pre1.rawLine, kind: 'capture', applicationKey: wfAppKey, pinned: true, receiptDir });

      const chkNode = pre1.structured.nodes.find(
        (n) => n.type === 'CheckBox' && n.name === 'EnableFeatureToggle' && n.ancestor_path_completeness === 'complete'
      );
      assert(chkNode, `${tag} WinForms CheckBox not found`);

      const act1 = await client.callTool('app_act', { action: 'toggle', path: buildPathFromNode(pre1.structured, chkNode) });
      writeText(path.join(rawDir, `${tag}-wf-s1-act.json`), act1.rawLine + '\n');
      const rk1 = `${tag}_wf_s1`;
      ingestMcpResponse(db, { input: act1.rawLine, kind: 'action', requestKey: rk1, applicationKey: wfAppKey, receiptDir });
      assert(!act1.isError && act1.json?.ok === true, `${tag} WinForms toggle failed`);

      await sleep(200);
      const post1 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-wf-s1-post.json`), post1.rawLine + '\n');
      ingestMcpResponse(db, {
        input: post1.rawLine,
        kind: 'capture',
        applicationKey: wfAppKey,
        baselineCaptureId: pre1.structured.capture.capture_id,
        pinned: true,
        receiptDir,
      });

      const applyBtn = post1.structured.nodes.find(
        (n) =>
          n.type === 'Button' &&
          n.name === 'ApplyConfig' &&
          n.ancestor_path_completeness === 'complete' &&
          Array.isArray(n.ancestor_path) &&
          n.ancestor_path.some((seg) => seg[1] === 'PrimaryPanel' || seg[0] === 'wfPrimaryPanel')
      );
      assert(applyBtn, `${tag} WinForms PrimaryPanel ApplyConfig button not found`);

      const act2 = await client.callTool('app_act', { action: 'invoke', path: buildPathFromNode(post1.structured, applyBtn) });
      writeText(path.join(rawDir, `${tag}-wf-s2-act.json`), act2.rawLine + '\n');
      const rk2 = `${tag}_wf_s2`;
      ingestMcpResponse(db, { input: act2.rawLine, kind: 'action', requestKey: rk2, applicationKey: wfAppKey, receiptDir });
      assert(!act2.isError && act2.json?.ok === true, `${tag} WinForms invoke failed`);

      await sleep(250);
      const post2 = await client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false, max_nodes: 600 });
      writeText(path.join(rawDir, `${tag}-wf-s2-post.json`), post2.rawLine + '\n');
      ingestMcpResponse(db, {
        input: post2.rawLine,
        kind: 'capture',
        applicationKey: wfAppKey,
        baselineCaptureId: post1.structured.capture.capture_id,
        pinned: true,
        receiptDir,
      });

      const c1 = `${claimPrefix}_wf_s1`;
      const c2 = `${claimPrefix}_wf_s2`;
      createClaim(db, {
        claimId: c1,
        claimType: 'action_effect_verified',
        subjectKey: `${wfAppKey}:toggle_feature`,
        statement: `toggle EnableFeatureToggle flips CheckBox on (${tag})`,
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'skill-accept',
        evidence: [
          { targetTable: 'capture', captureId: pre1.structured.capture.capture_id, valueExcerpt: 'pre' },
          { targetTable: 'action_step', actionRequestKey: rk1, actionStepIndex: 1, valueExcerpt: 'toggle ok' },
          { targetTable: 'capture', captureId: post1.structured.capture.capture_id, valueExcerpt: 'post1' },
        ],
      });
      createClaim(db, {
        claimId: c2,
        claimType: 'action_effect_verified',
        subjectKey: `${wfAppKey}:apply_config`,
        statement: `invoke ApplyConfig increments applied and writes config file (${tag})`,
        status: 'verified',
        confirmed: true,
        verified: true,
        judgedBy: 'skill-accept',
        evidence: [
          { targetTable: 'capture', captureId: post1.structured.capture.capture_id, valueExcerpt: 'pre2' },
          { targetTable: 'action_step', actionRequestKey: rk2, actionStepIndex: 1, valueExcerpt: 'invoke ok' },
          { targetTable: 'capture', captureId: post2.structured.capture.capture_id, valueExcerpt: 'post2' },
        ],
      });

      return {
        claimIds: [c1, c2],
        traces: [
          {
            requestKey: rk1,
            stepIndex: 1,
            preCaptureId: pre1.structured.capture.capture_id,
            postCaptureId: post1.structured.capture.capture_id,
            claimIds: [c1],
          },
          {
            requestKey: rk2,
            stepIndex: 1,
            preCaptureId: post1.structured.capture.capture_id,
            postCaptureId: post2.structured.capture.capture_id,
            claimIds: [c2],
            expectedEffect: {
              kind: 'composite',
              effects: [
                {
                  kind: 'snapshot_readout_kv_delta',
                  readout_aid: 'wfReadbackBox',
                  readout_prefix: 'WfReadback:',
                  expected_deltas: { applied: 1 },
                  forbidden_nonzero_deltas: ['distractor'],
                },
                {
                  kind: 'file_readback',
                  file_path: outFile,
                  file_path_param: 'wf_output_file',
                  contains_text: 'checked=True',
                  min_bytes: 10,
                },
              ],
            },
          },
        ],
      };
    } finally {
      await cleanupFixture(fix, client);
    }
  }

  let edgeReport = { status: 'not_run' };
  const summaryReport = {
    vg1_compilation: {},
    vg3_execution_and_truth: {},
    vg4_lifecycle_and_negative: {},
    vg5_edge_precheck: {},
    static_no_hardcoding_check: {},
  };

  try {
    // =========================================================================
    // V-G1: Generic Evidence Compilation, Determinism, Multi-App, Multi-Step & Refusals
    // =========================================================================
    const wpfDemo1 = await collectWpfDemoTrace({
      tag: 'vg1_wpf_demo1',
      payloadText: 'train_payload_1',
      suffix: 'd1',
      claimPrefix: 'claim_wpf_d1',
    });
    const wpfDemo2 = await collectWpfDemoTrace({
      tag: 'vg1_wpf_demo2',
      payloadText: 'train_payload_2',
      suffix: 'd2',
      claimPrefix: 'claim_wpf_d2',
    });

    // Compile via actual CLI `node knowledge/cli.mjs compile-skill`!
    const wpfCompileSpecPath = path.join(cliInputsDir, 'wpf-compile-spec.json');
    writeJson(wpfCompileSpecPath, {
      skillId: 'generic.wpf.entry_commit',
      claimIds: wpfDemo1.claimIds,
      traces: wpfDemo1.traces,
    });
    const cliCompileWpf = runCliSubprocess(repoRoot, [
      'compile-skill',
      '--db', dbPath,
      '--input', wpfCompileSpecPath,
    ]);
    assert(cliCompileWpf.status === 0 && cliCompileWpf.json?.ok === true, `CLI compile-skill failed: ${cliCompileWpf.stderr || cliCompileWpf.stdout}`);

    // Compile again from Demo 2 (different captures, different timestamps, different temp file path, different payload literal) -> SAME semantic_digest!
    const wpfCompiledDemo2 = compileSkillFromDb(db, {
      skillId: 'generic.wpf.entry_commit_dupcheck',
      claimIds: wpfDemo2.claimIds,
      traces: wpfDemo2.traces,
      ruleSummary: cliCompileWpf.json.rule_summary,
      register: false,
    });

    // Compile semantic variant (changed expected_deltas) -> DIFFERENT semantic_digest & registers new version 0.2.0!
    const variantTraces = JSON.parse(JSON.stringify(wpfDemo1.traces));
    variantTraces[1].expectedEffect.effects[0].expected_deltas = { applied: 1, file_writes: 1 };
    variantTraces[1].expectedEffect.effects[0].forbidden_nonzero_deltas = [];
    const wpfVariantCompiled = compileSkillFromDb(db, {
      skillId: 'generic.wpf.entry_commit',
      claimIds: wpfDemo1.claimIds,
      traces: variantTraces,
      ruleSummary: 'Variant rule without distractor forbidden delta',
    });

    const wpfDefRow = db.prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?').get('generic.wpf.entry_commit', '0.1.0');
    const wpfVarRow = db.prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?').get('generic.wpf.entry_commit', wpfVariantCompiled.version);

    push(
      'V-G1',
      'VG1-COMPILE-WPF-MULTISTEP-DETERMINISM',
      'Single compiler entrypoint compiles multi-step set_value+invoke DSL with provenance, identical semantic_digest across distinct captures/paths/timestamps, version bump on semantic change, and candidate-only status',
      cliCompileWpf.json.status === 'candidate' &&
        wpfDefRow?.status === 'candidate' &&
        wpfVarRow?.status === 'candidate' &&
        cliCompileWpf.json.semantic_digest === wpfCompiledDemo2.semantic_digest &&
        wpfVariantCompiled.semantic_digest !== cliCompileWpf.json.semantic_digest &&
        wpfVariantCompiled.version !== cliCompileWpf.json.version &&
        cliCompileWpf.json.rule_spec.steps.some((s) => s.op === 'act' && s.action === 'set_value') &&
        cliCompileWpf.json.rule_spec.steps.some((s) => s.op === 'act' && s.action === 'invoke') &&
        cliCompileWpf.json.rule_spec.steps.every((s) => s.op === 'attach' || (Array.isArray(s.source_refs) && s.source_refs.length > 0)) &&
        !JSON.stringify(cliCompileWpf.json.rule_spec.expected_effect).includes(wpfDemo1.outFile),
      {
        semantic_digest_demo1: cliCompileWpf.json.semantic_digest,
        semantic_digest_demo2: wpfCompiledDemo2.semantic_digest,
        variant_digest: wpfVariantCompiled.semantic_digest,
        variant_version: wpfVariantCompiled.version,
        steps_count: cliCompileWpf.json.rule_spec.steps.length,
      }
    );

    // App Context 2: WinForms (toggle + invoke) via exact same compiler!
    const wfDemo = await collectWinFormsDemoTrace({ tag: 'vg1_wf_demo1', claimPrefix: 'claim_wf_d1' });
    const wfCompiled = compileSkillFromDb(db, {
      skillId: 'generic.winforms.toggle_apply',
      claimIds: wfDemo.claimIds,
      traces: wfDemo.traces,
    });
    const wfDefRow = db.prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?').get('generic.winforms.toggle_apply', wfCompiled.version);

    push(
      'V-G1',
      'VG1-COMPILE-WINFORMS-MULTIAPP',
      'Exact same compiler compiles WinForms toggle+invoke multi-step Skill with candidate status and distinct application_key',
      wfCompiled.status === 'candidate' &&
        wfDefRow?.status === 'candidate' &&
        wfCompiled.rule_spec.application_key === wfAppKey &&
        wfCompiled.rule_spec.steps.some((s) => s.op === 'act' && s.action === 'toggle') &&
        wfCompiled.rule_spec.steps.some((s) => s.op === 'act' && s.action === 'invoke'),
      {
        winforms_skill: wfCompiled.skill_id,
        winforms_version: wfCompiled.version,
        winforms_semantic_digest: wfCompiled.semantic_digest,
      }
    );

    // Negative Compilation Cases:
    // 1. Conflicting evidence (Normal vs SemanticDrift demonstrations)
    const wpfDriftDemo = await collectWpfDemoTrace({
      tag: 'vg1_wpf_drift_neg',
      mode: 'SemanticDrift',
      payloadText: 'drift_payload',
      suffix: 'd3',
      claimPrefix: 'claim_wpf_drift',
    });
    let conflictErr = null;
    try {
      compileSkillFromDb(db, {
        skillId: 'generic.wpf.conflict_neg',
        claimIds: [...wpfDemo1.claimIds, ...wpfDriftDemo.claimIds],
        demonstrations: [
          { claimIds: wpfDemo1.claimIds, traces: wpfDemo1.traces },
          { claimIds: wpfDriftDemo.claimIds, traces: wpfDriftDemo.traces },
        ],
      });
    } catch (err) {
      conflictErr = err.code || err.message;
    }

    // 2. Missing state change (postCapture === preCapture so zero state delta)
    let missingDeltaErr = null;
    try {
      compileSkillFromDb(db, {
        skillId: 'generic.wpf.nodelta_neg',
        claimIds: [wpfDemo1.claimIds[1]],
        traces: [
          {
            requestKey: wpfDemo1.traces[1].requestKey,
            stepIndex: 1,
            preCaptureId: wpfDemo1.traces[1].preCaptureId,
            postCaptureId: wpfDemo1.traces[1].preCaptureId, // identical snapshot -> zero state change!
          },
        ],
      });
    } catch (err) {
      missingDeltaErr = err.code || err.message;
    }

    // 3. Refuted claim rejection
    createClaim(db, {
      claimId: 'claim_refuted_for_compile_test',
      claimType: 'action_effect_verified',
      subjectKey: 'test:refuted',
      statement: 'Refuted claim must not compile',
      status: 'rejected',
      confirmed: false,
      verified: false,
      judgedBy: 'skill-accept',
      evidence: [{ targetTable: 'capture', captureId: wpfDemo1.traces[0].preCaptureId, valueExcerpt: 'cap' }],
    });
    let refutedCompileErr = null;
    try {
      compileSkillFromDb(db, {
        skillId: 'generic.wpf.refuted_neg',
        claimIds: ['claim_refuted_for_compile_test'],
        traces: wpfDemo1.traces,
      });
    } catch (err) {
      refutedCompileErr = err.code || err.message;
    }

    push(
      'V-G1',
      'VG1-COMPILE-NEGATIVE-REFUSALS',
      'Compiler rejects conflicting demonstrations, missing/zero independent state change, and refuted/rejected claims',
      conflictErr === 'COMPILE_CONFLICTING_EVIDENCE' &&
        missingDeltaErr === 'COMPILE_MISSING_STATE_CHANGE' &&
        refutedCompileErr === 'COMPILE_REFUTED_EVIDENCE',
      { conflictErr, missingDeltaErr, refutedCompileErr }
    );

    summaryReport.vg1_compilation = {
      wpf_skill_version: cliCompileWpf.json.version,
      wpf_semantic_digest: cliCompileWpf.json.semantic_digest,
      wpf_variant_version: wpfVariantCompiled.version,
      wpf_variant_semantic_digest: wpfVariantCompiled.semantic_digest,
      winforms_skill_version: wfCompiled.version,
      winforms_semantic_digest: wfCompiled.semantic_digest,
      refusals: { conflictErr, missingDeltaErr, refutedCompileErr },
    };

    // =========================================================================
    // V-G4 (Part 1) & V-G3: Promotion Across 2 Distinct Processes/Windows & Live Multi-Step Execution
    // =========================================================================
    // Confirm candidate cannot be loaded/executed without --allow-candidate
    let candidateLoadBlocked = null;
    try {
      loadVerifiedSkill(db, { skillId: 'generic.wpf.entry_commit', version: '0.1.0' });
    } catch (err) {
      candidateLoadBlocked = err.code;
    }
    const cliCandidateBlocked = runCliSubprocess(repoRoot, [
      'run-skill',
      '--db', dbPath,
      '--skill-id', 'generic.wpf.entry_commit',
      '--version', '0.1.0',
      '--pid', '999999',
    ]);

    // Dry-run does not count toward promotion
    let dryFix = null;
    let dryRes = null;
    try {
      dryFix = await startPowershellFixture(wpfFixtureScript, [
        '-Title', 'OrcaWpfDryRun',
        '-Mode', 'Normal',
        '-StateFile', path.join(statesDir, 'wpf-dry-run.json'),
        '-OutputFile', path.join(sandboxDir, 'wpf-dry-run.txt'),
      ]);
      dryRes = await executeVerifiedSkill(db, {
        dbPath,
        exePath: collectorExe,
        skillId: 'generic.wpf.entry_commit',
        version: '0.1.0',
        targetPid: dryFix.pid,
        allowCandidate: true,
        isDryRun: true,
        params: {
          entry_text: 'dry_run_never_written',
          output_file_path: path.join(sandboxDir, 'wpf-dry-run.txt'),
        },
        rawOutDir: rawDir,
        rawPrefix: 'vg4-wpf-dry',
      });
    } finally {
      await cleanupFixture(dryFix, null);
    }
    assert(!fs.existsSync(path.join(sandboxDir, 'wpf-dry-run.txt')), 'Dry-run wrote output file unexpectedly');

    // Run 1 & Run 2 on two independent WPF fixture processes/windows for promotion
    const runWpfCandidate = async (runTag, payloadStr) => {
      const stFile = path.join(statesDir, `${runTag}-state.json`);
      const outFile = path.join(sandboxDir, `${runTag}-output.txt`);
      let f = null;
      try {
        f = await startPowershellFixture(wpfFixtureScript, [
          '-Title', `OrcaWpf_${runTag}`,
          '-Mode', 'Normal',
          '-StateFile', stFile,
          '-OutputFile', outFile,
          '-VolatileAidSuffix', runTag,
        ]);
        const r = await executeVerifiedSkill(db, {
          dbPath,
          exePath: collectorExe,
          skillId: 'generic.wpf.entry_commit',
          version: '0.1.0',
          targetPid: f.pid,
          allowCandidate: true,
          params: { entry_text: payloadStr, output_file_path: outFile },
          receiptDir,
          rawOutDir: rawDir,
          rawPrefix: runTag,
        });
        const diskFileText = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
        const diskState = JSON.parse(fs.readFileSync(stFile, 'utf8'));
        return { r, diskFileText, diskState, outFile };
      } finally {
        await cleanupFixture(f, null);
      }
    };

    const wpfProm1 = await runWpfCandidate('vg4_wpf_prom1', 'promoted_payload_alpha');
    assert(wpfProm1.r.ok, `wpfProm1 failed: ${JSON.stringify(wpfProm1.r)}`);
    const wpfProm2 = await runWpfCandidate('vg4_wpf_prom2', 'promoted_payload_beta');
    assert(wpfProm2.r.ok, `wpfProm2 failed: ${JSON.stringify(wpfProm2.r)}`);
    const wpfPromoteRes = evaluateAndPromoteSkill(db, {
      skillId: 'generic.wpf.entry_commit',
      version: '0.1.0',
      actor: 'skill-accept-promotion',
    });
    assert(wpfPromoteRes.promoted, `wpfPromoteRes failed: ${JSON.stringify(wpfPromoteRes)}`);

    // Also promote WinForms Skill across 2 independent WinForms processes/windows
    const runWfCandidate = async (runTag) => {
      const stFile = path.join(statesDir, `${runTag}-wf-state.json`);
      const outFile = path.join(sandboxDir, `${runTag}-wf-output.txt`);
      let f = null;
      try {
        f = await startExeFixture(wfExePath, [
          '--title', `OrcaWinForms_${runTag}`,
          '--mode', 'Normal',
          '--state-file', stFile,
          '--output-file', outFile,
        ]);
        const r = await executeVerifiedSkill(db, {
          dbPath,
          exePath: collectorExe,
          skillId: 'generic.winforms.toggle_apply',
          version: wfCompiled.version,
          targetPid: f.pid,
          allowCandidate: true,
          params: { wf_output_file: outFile },
          receiptDir,
          rawOutDir: rawDir,
          rawPrefix: runTag,
        });
        const diskFileText = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
        const diskState = JSON.parse(fs.readFileSync(stFile, 'utf8'));
        return { r, diskFileText, diskState };
      } finally {
        await cleanupFixture(f, null);
      }
    };
    const wfProm1 = await runWfCandidate('vg4_wf_prom1');
    assert(wfProm1.r.ok, `wfProm1 failed: ${JSON.stringify(wfProm1.r)}`);
    const wfProm2 = await runWfCandidate('vg4_wf_prom2');
    assert(wfProm2.r.ok, `wfProm2 failed: ${JSON.stringify(wfProm2.r)}`);
    const wfPromoteRes = evaluateAndPromoteSkill(db, {
      skillId: 'generic.winforms.toggle_apply',
      version: wfCompiled.version,
      actor: 'skill-accept-promotion',
    });
    assert(wfPromoteRes.promoted, `wfPromoteRes failed: ${JSON.stringify(wfPromoteRes)}`);

    // Run verified WPF skill via actual CLI `run-skill` in a 3rd fresh process!
    let wpfCliFix = null;
    let cliVerifiedRun = null;
    const wpfCliOutFile = path.join(sandboxDir, 'vg3-cli-verified-output.txt');
    const wpfCliStateFile = path.join(statesDir, 'vg3-cli-verified-state.json');
    try {
      wpfCliFix = await startPowershellFixture(wpfFixtureScript, [
        '-Title', 'OrcaWpfCliVerified',
        '-Mode', 'Normal',
        '-StateFile', wpfCliStateFile,
        '-OutputFile', wpfCliOutFile,
        '-VolatileAidSuffix', 'cli3',
      ]);
      const cliParamsPath = path.join(cliInputsDir, 'vg3-cli-params.json');
      writeJson(cliParamsPath, {
        entry_text: 'cli_verified_payload_gamma',
        output_file_path: wpfCliOutFile,
      });
      cliVerifiedRun = runCliSubprocess(repoRoot, [
        'run-skill',
        '--db', dbPath,
        '--skill-id', 'generic.wpf.entry_commit',
        '--version', '0.1.0',
        '--pid', String(wpfCliFix.pid),
        '--exe', collectorExe,
        '--params', cliParamsPath,
        '--raw-out-dir', rawDir,
        '--raw-prefix', 'vg3-wpf-cli',
      ]);
    } finally {
      await cleanupFixture(wpfCliFix, null);
    }
    const wpfCliDiskText = fs.existsSync(wpfCliOutFile) ? fs.readFileSync(wpfCliOutFile, 'utf8') : null;
    const wpfCliDiskState = JSON.parse(fs.readFileSync(wpfCliStateFile, 'utf8'));

    // Sensitivity check: deliberately tamper expected file text and confirm evaluator catches it!
    const sensitivityBefore = { trusted: true, exists: true, content: '', size_bytes: 0, sha256: 'a' };
    const sensitivityAfter = { trusted: true, exists: true, content: 'wrong_tampered_value', size_bytes: 20, sha256: 'b' };
    const sensitivityCheck = evaluateSemanticEffect(
      sensitivityBefore,
      sensitivityAfter,
      { kind: 'file_readback', expected_text: 'cli_verified_payload_gamma' }
    );

    push(
      'V-G3',
      'VG3-MULTIAPP-MULTISTEP-VERIFIED-EXECUTION',
      'Both WPF (set_value+invoke) and WinForms (toggle+invoke) verified skills execute across fresh processes/windows with external file + state readback, zero distractor side effects, and sensitivity check catches tampered output',
      candidateLoadBlocked === 'SKILL_LOAD_BLOCKED' &&
        cliCandidateBlocked.status === 1 &&
        dryRes.ok === true &&
        dryRes.zero_action === true &&
        wpfProm1.r.ok &&
        wpfProm1.diskFileText === 'promoted_payload_alpha' &&
        wpfProm1.diskState.distractor === 0 &&
        wpfProm2.r.ok &&
        wpfProm2.diskFileText === 'promoted_payload_beta' &&
        wpfProm2.diskState.distractor === 0 &&
        wpfPromoteRes.promoted === true &&
        wfProm1.r.ok &&
        wfProm1.diskState.distractor === 0 &&
        wfProm2.r.ok &&
        wfProm2.diskState.distractor === 0 &&
        wfPromoteRes.promoted === true &&
        cliVerifiedRun.status === 0 &&
        cliVerifiedRun.json?.ok === true &&
        cliVerifiedRun.json?.executed_action_count === 2 &&
        wpfCliDiskText === 'cli_verified_payload_gamma' &&
        wpfCliDiskState.distractor === 0 &&
        sensitivityCheck.trusted === true &&
        sensitivityCheck.contradicted === true,
      {
        wpf_promoted: wpfPromoteRes.promoted,
        wf_promoted: wfPromoteRes.promoted,
        cli_run_id: cliVerifiedRun.json?.run_id,
        cli_disk_text: wpfCliDiskText,
        sensitivity_violations: sensitivityCheck.violations,
      }
    );

    // =========================================================================
    // V-G3 / V-G4 Negative Execution Checks: Zero-Action Rejects & Side-Effect-With-Failed-Readback
    // =========================================================================
    const runNegativeWpf = async (tag, mode, opts = {}) => {
      const stFile = path.join(statesDir, `${tag}-state.json`);
      const outFile = path.join(sandboxDir, `${tag}-output.txt`);
      let f = null;
      try {
        f = await startPowershellFixture(wpfFixtureScript, [
          '-Title', `OrcaWpfNeg_${tag}`,
          '-Mode', mode,
          '-StateFile', stFile,
          '-OutputFile', outFile,
        ]);
        const r = await executeVerifiedSkill(db, {
          dbPath,
          exePath: collectorExe,
          skillId: 'generic.wpf.entry_commit',
          version: '0.1.0',
          targetPid: f.pid,
          params: { entry_text: `neg_${tag}`, output_file_path: outFile },
          rawOutDir: rawDir,
          rawPrefix: tag,
          ...opts,
        });
        const diskState = JSON.parse(fs.readFileSync(stFile, 'utf8'));
        return { r, diskState, outFile };
      } finally {
        await cleanupFixture(f, null);
      }
    };

    const zeroMatchNeg = await runNegativeWpf('neg_missing', 'MissingTarget');
    const ambigMatchNeg = await runNegativeWpf('neg_ambig', 'AmbiguousTarget');
    const disabledNeg = await runNegativeWpf('neg_disabled', 'DisabledTarget');
    const staleGenNeg = await runNegativeWpf('neg_stale_gen', 'Normal', { simulatePrecheckError: 'stale_generation' });
    const partialPathNeg = await runNegativeWpf('neg_partial_path', 'Normal', { simulatePrecheckError: 'partial_path' });
    const scopeMismatchNeg = await executeVerifiedSkill(db, {
      dbPath,
      exePath: collectorExe,
      skillId: 'generic.wpf.entry_commit',
      version: '0.1.0',
      targetPid: 999999,
      applicationKey: 'wrong.exe:other-app',
      params: { entry_text: 'x', output_file_path: path.join(sandboxDir, 'never.txt') },
    });

    // Real side-effect with failed readback (UntrustedReadback -> MASKED_UNTRUSTED) & NO blind retry!
    const sideEffectFailedRb = await runNegativeWpf('neg_untrusted_rb', 'UntrustedReadback');

    push(
      'V-G3',
      'VG3-ZERO-ACTION-AND-FAILED-READBACK',
      'Zero/ambiguous/disabled/stale-generation/partial-path/scope-mismatch return zero-action-rejected receipts; side-effect with untrusted readback records side-effect-with-failed-readback with blind_retry_attempted=false',
      zeroMatchNeg.r.zero_action === true &&
        zeroMatchNeg.r.error === 'NOT_FOUND' &&
        zeroMatchNeg.r.receipt_kind === 'zero-action-rejected' &&
        ambigMatchNeg.r.zero_action === true &&
        ambigMatchNeg.r.error === 'AMBIGUOUS_MATCH' &&
        ambigMatchNeg.r.receipt_kind === 'zero-action-rejected' &&
        disabledNeg.r.zero_action === true &&
        disabledNeg.r.receipt_kind === 'zero-action-rejected' &&
        staleGenNeg.r.zero_action === true &&
        staleGenNeg.r.error === 'STALE_ID' &&
        partialPathNeg.r.zero_action === true &&
        partialPathNeg.r.error === 'PATH_INCOMPLETE' &&
        scopeMismatchNeg.zero_action === true &&
        scopeMismatchNeg.error === 'SCOPE_MISMATCH' &&
        sideEffectFailedRb.r.ok === false &&
        sideEffectFailedRb.r.status === 'untrusted_readback_failed' &&
        sideEffectFailedRb.r.receipt_kind === 'side-effect-with-failed-readback' &&
        sideEffectFailedRb.r.side_effect_occurred === true &&
        sideEffectFailedRb.r.blind_retry_attempted === false &&
        sideEffectFailedRb.r.executed_action_count === 2 &&
        sideEffectFailedRb.diskState.applied === 1 &&
        sideEffectFailedRb.diskState.file_writes === 1 &&
        sideEffectFailedRb.r.auto_refuted === false,
      {
        zero_match_error: zeroMatchNeg.r.error,
        ambig_error: ambigMatchNeg.r.error,
        stale_error: staleGenNeg.r.error,
        partial_error: partialPathNeg.r.error,
        scope_error: scopeMismatchNeg.error,
        failed_rb_kind: sideEffectFailedRb.r.receipt_kind,
        failed_rb_applied_count: sideEffectFailedRb.diskState.applied,
      }
    );

    // V-G4: Semantic drift counterexample auto-refutes verified skill -> subsequent run-skill blocked!
    const driftRefuteRes = await runNegativeWpf('neg_semantic_drift', 'SemanticDrift');
    const blockedAfterRefute = runCliSubprocess(repoRoot, [
      'run-skill',
      '--db', dbPath,
      '--skill-id', 'generic.wpf.entry_commit',
      '--version', '0.1.0',
      '--pid', '999999',
    ]);
    const wpfAfterRefuteRow = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get('generic.wpf.entry_commit', '0.1.0');

    push(
      'V-G4',
      'VG4-LIFECYCLE-PROMOTE-AND-REFUTE-BLOCK',
      'Candidate stays blocked until 2 distinct real runs promote it, then semantic counterexample auto-refutes to needs_revision and blocks subsequent execution',
      driftRefuteRes.r.ok === false &&
        driftRefuteRes.r.status === 'auto_refuted_needs_revision' &&
        driftRefuteRes.r.auto_refuted === true &&
        wpfAfterRefuteRow?.status === 'needs_revision' &&
        blockedAfterRefute.status === 1 &&
        String(blockedAfterRefute.stderr || blockedAfterRefute.stdout).includes('SKILL_LOAD_BLOCKED'),
      {
        refutation_id: driftRefuteRes.r.refutation?.refutation_id,
        status_after_refute: wpfAfterRefuteRow?.status,
      }
    );

    summaryReport.vg3_execution_and_truth = {
      wpf_cli_verified_run_id: cliVerifiedRun.json?.run_id,
      wpf_cli_disk_text: wpfCliDiskText,
      zero_action_cases: {
        missing: zeroMatchNeg.r.error,
        ambiguous: ambigMatchNeg.r.error,
        disabled: disabledNeg.r.error,
        stale_generation: staleGenNeg.r.error,
        partial_path: partialPathNeg.r.error,
        scope_mismatch: scopeMismatchNeg.error,
      },
      side_effect_with_failed_readback: {
        receipt_kind: sideEffectFailedRb.r.receipt_kind,
        blind_retry_attempted: sideEffectFailedRb.r.blind_retry_attempted,
        fixture_applied_count: sideEffectFailedRb.diskState.applied,
      },
    };
    summaryReport.vg4_lifecycle_and_negative = {
      candidate_blocked_by_default: candidateLoadBlocked,
      dry_run_zero_action: dryRes.zero_action,
      wpf_promotion: wpfPromoteRes,
      winforms_promotion: wfPromoteRes,
      semantic_drift_auto_refutation: {
        refutation_id: driftRefuteRes.r.refutation?.refutation_id,
        skill_status_after: wpfAfterRefuteRow?.status,
        subsequent_run_blocked: blockedAfterRefute.status === 1,
      },
    };

    // =========================================================================
    // Static Check: Zero Hardcoded App Names / AutomationIds in Compiler & Runner
    // =========================================================================
    const compilerSrc = fs.readFileSync(path.join(repoRoot, 'knowledge', 'skill-compiler.mjs'), 'utf8');
    const runnerSrc = fs.readFileSync(path.join(repoRoot, 'knowledge', 'skill-runner.mjs'), 'utf8');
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
    ];
    const foundHardcoded = [];
    for (const lit of forbiddenLiterals) {
      if (compilerSrc.includes(lit)) foundHardcoded.push(`compiler:${lit}`);
      if (runnerSrc.includes(lit)) foundHardcoded.push(`runner:${lit}`);
    }
    push(
      'V-G1',
      'VG1-STATIC-NO-HARDCODING',
      'Compiler and runner contain zero hardcoded application names or AutomationIds',
      foundHardcoded.length === 0,
      { scanned_literals: forbiddenLiterals.length, violations: foundHardcoded }
    );
    summaryReport.static_no_hardcoding_check = {
      scanned_literals: forbiddenLiterals,
      violations: foundHardcoded,
    };

    // =========================================================================
    // V-G5: Edge Visibility Pre-Check (Honest pass / fail / blocked with paired evidence)
    // =========================================================================
    const edgeExe = findEdgeExe();
    if (!edgeExe) {
      edgeReport = { status: 'blocked', reason: 'msedge_exe_not_found' };
      push('V-G5', 'VG5-EDGE-PRECHECK', 'Edge executable not found; marked blocked honestly', 'blocked', edgeReport);
    } else {
      const edgeHtmlPath = createControlledEdgeHtml(path.join(fixturesDir, 'edge-skill-precheck.html'));
      const edgePageUrl = pathToFileURL(edgeHtmlPath).href;
      const edgeProfileDir = path.join(os.tmpdir(), `orca-uia-g5-edge-${Date.now()}`);
      fs.mkdirSync(edgeProfileDir, { recursive: true });
      const edgeClient = new McpClient(collectorExe);
      edgeClient.start();
      const edgePids = [];
      try {
        await edgeClient.initialize();
        const launchRes = await edgeClient.callTool(
          'app_launch',
          {
            path: edgeExe,
            args: `--user-data-dir="${edgeProfileDir}" --no-first-run --no-default-browser-check --disable-features=msEdgeFirstRun --new-window "${edgePageUrl}"`,
            timeout_ms: 30000,
          },
          { timeoutMs: 45000 }
        );
        writeText(path.join(rawDir, 'vg5-edge-launch.json'), launchRes.rawLine + '\n');
        if (Number.isInteger(launchRes.json?.pid)) edgePids.push(launchRes.json.pid);
        if (Number.isInteger(launchRes.json?.launcher_pid)) edgePids.push(launchRes.json.launcher_pid);

        if (launchRes.isError) {
          edgeReport = { status: 'blocked', reason: `edge_launch_error:${launchRes.json?.error || launchRes.text}` };
          push('V-G5', 'VG5-EDGE-PRECHECK', 'Edge launch blocked in environment', 'blocked', edgeReport);
        } else {
          const deadline = Date.now() + 12000;
          while (Date.now() < deadline) {
            const wl = await edgeClient.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
            if ((wl.json?.windows || []).some((w) => /OrcaUia Edge Skill Precheck/i.test(String(w.title || '')))) break;
            await sleep(400);
          }
          await sleep(1000);
          const wl2 = await edgeClient.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
          const vis = (wl2.json?.windows || []).filter((w) => w.visible);
          if (vis.length > 0 && vis[0].hwnd !== launchRes.json?.hwnd) {
            await edgeClient.callTool('app_attach', { pid: vis[0].pid, title_contains: 'OrcaUia Edge Skill Precheck', preload: false });
          }
          await edgeClient.callTool('app_warmup', { min_nodes: 30, timeout_ms: 6000 }, { timeoutMs: 20000 });

          let edgeSnap = null;
          let edgeAlphaBtn = null;
          for (let attempt = 1; attempt <= 4; attempt++) {
            edgeSnap = await edgeClient.callTool('app_snapshot', { include_ancestry: true, max_nodes: 600 }, { timeoutMs: 30000 });
            if (!edgeSnap.isError) {
              edgeAlphaBtn = (edgeSnap.structured?.nodes || []).find(
                (n) =>
                  n.type === 'Button' &&
                  n.name === 'EdgeSharedTrigger' &&
                  n.ancestor_path_completeness === 'complete' &&
                  Array.isArray(n.ancestor_path) &&
                  n.ancestor_path.some((seg) => seg[1] === 'EdgeAlphaRegion')
              );
              if (edgeAlphaBtn) break;
            }
            await sleep(500);
          }
          if (edgeSnap?.rawLine) writeText(path.join(rawDir, 'vg5-edge-snapshot.json'), edgeSnap.rawLine + '\n');

          const edgeWin = edgeSnap?.structured?.capture?.window;
          if (Number.isInteger(edgeWin?.pid)) edgePids.push(edgeWin.pid);
          const edgeShotPath = path.join(shotsDir, 'vg5-edge-window.png');
          if (edgeWin?.pid) {
            const shotRes = await edgeClient.callTool('app_shot', { path: edgeShotPath, pid: edgeWin.pid });
            writeText(path.join(rawDir, 'vg5-edge-shot.json'), shotRes.rawLine + '\n');
          }

          const edgeProbe = edgeWin?.hwnd_dec
            ? runIndependentParentChainProbe({
                repoRoot,
                hwndDec: edgeWin.hwnd_dec,
                nodes: edgeSnap?.structured?.nodes || [],
                preferredNodes: edgeAlphaBtn ? [edgeAlphaBtn] : [],
                probeOutDir: probesDir,
                tag: 'vg5-edge-probe',
                maxSamples: 6,
              })
            : { skipped: true };

          if (!edgeAlphaBtn) {
            edgeReport = {
              status: 'blocked',
              reason: 'web_dom_controls_not_exposed_in_uia_only_browser_shell_visible',
              window: edgeWin || null,
              emitted_nodes: edgeSnap?.structured?.nodes?.length ?? 0,
              screenshot: fs.existsSync(edgeShotPath) ? edgeShotPath : null,
              probe: edgeProbe.result || edgeProbe,
            };
            push('V-G5', 'VG5-EDGE-PRECHECK', 'Edge pre-check found browser shell without exposed web DOM controls; marked blocked honestly', 'blocked', edgeReport);
          } else {
            const edgeAct = await edgeClient.callTool('app_act', {
              action: 'invoke',
              path: buildPathFromNode(edgeSnap.structured, edgeAlphaBtn),
            });
            writeText(path.join(rawDir, 'vg5-edge-act.json'), edgeAct.rawLine + '\n');
            await sleep(300);
            const edgePost = await edgeClient.callTool('app_snapshot', { include_ancestry: true, max_nodes: 600 }, { timeoutMs: 30000 });
            writeText(path.join(rawDir, 'vg5-edge-post-snapshot.json'), edgePost.rawLine + '\n');
            const counterAfter = (edgePost.structured?.nodes || []).find((n) => String(n.name || '').startsWith('EdgeCounterReadback:'));
            const okEdge = !edgeAct.isError && edgeAct.json?.ok === true && counterAfter?.name === 'EdgeCounterReadback:alpha=1;beta=0';
            edgeReport = {
              status: okEdge ? 'pass' : 'fail',
              window: edgeWin,
              screenshot: fs.existsSync(edgeShotPath) ? edgeShotPath : null,
              probe: edgeProbe.result || edgeProbe,
              readback_after: counterAfter?.name ?? null,
            };
            push(
              'V-G5',
              'VG5-EDGE-PRECHECK',
              'Edge web DOM controls exposed in UIA; controlled path invoke action succeeded with alpha=1;beta=0 readback',
              okEdge ? 'pass' : 'fail',
              edgeReport
            );
          }
        }
      } finally {
        await edgeClient.close();
        killEdgeByUserDataDir(edgeProfileDir);
        killPidsWindows(edgePids);
        await sleep(300);
        try {
          fs.rmSync(edgeProfileDir, { recursive: true, force: true });
        } catch {}
      }
    }
    summaryReport.vg5_edge_precheck = edgeReport;
  } finally {
    db.close();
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

  // Collect all final files for manifest (excluding tmp/obj/manifest itself)
  const candidateFiles = [];
  const collectFile = (label, fpath) => {
    if (fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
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
  for (const sub of ['raw-captures', 'states', 'sandbox-outputs', 'screenshots', 'probes', 'cli-inputs']) {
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
    reproducible_command: 'node knowledge/cli.mjs skill-accept',
    cli_entrypoints: {
      compile: 'node knowledge/cli.mjs compile-skill --db <path> --input <jsonPath>',
      compile_alias: 'node knowledge/cli.mjs compile --db <path> --input <jsonPath>',
      run: 'node knowledge/cli.mjs run-skill --db <path> --skill-id <id> [--version <v>] [--params <jsonOrPath>] [--allow-candidate] --pid <pid> --exe <path>',
      accept: 'node knowledge/cli.mjs skill-accept',
      verify_manifest: 'node knowledge/cli.mjs verify-manifest --manifest <path>',
    },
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

  // Anti-circular rule: freeze SUMMARY.json BEFORE writing artifacts-sha256-manifest.txt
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
