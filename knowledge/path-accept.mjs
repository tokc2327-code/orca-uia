import { spawnSync } from 'node:child_process';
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
import { ingestMcpResponse } from './ingest.mjs';
import {
  getProcessInfoByPid,
  killEdgeByUserDataDir,
  killPidsWindows,
  McpClient,
  startPowershellFixture,
} from './mcp-client.mjs';
import {
  EXPECTED_TABLES_V3,
  LATEST_SCHEMA_VERSION,
  openKnowledgeDb,
} from './schema.mjs';

const EDGE_EXE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function findEdgeExe() {
  for (const p of EDGE_EXE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`msedge.exe not found in candidates: ${EDGE_EXE_CANDIDATES.join(', ')}`);
}

function listExplorerWindows() {
  const ps = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class PathExpWinEnum {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
    public static List<object> List() {
        var res = new List<object>();
        EnumWindows((h, _) => {
            if (!IsWindowVisible(h)) return true;
            var cls = new StringBuilder(128);
            GetClassName(h, cls, 128);
            if (cls.ToString() != "CabinetWClass") return true;
            var title = new StringBuilder(512);
            GetWindowText(h, title, 512);
            GetWindowThreadProcessId(h, out uint pid);
            res.Add(new { hwnd_dec = h.ToInt64(), hwnd = "0x" + h.ToInt64().ToString("X"), pid = (int)pid, title = title.ToString() });
            return true;
        }, IntPtr.Zero);
        return res;
    }
}
"@
[PathExpWinEnum]::List() | ConvertTo-Json -Compress
`;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  const out = (r.stdout || '').trim();
  if (!out || out === 'null') return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function closeWindowByHwnd(hwndDec) {
  if (!Number.isInteger(hwndDec) || hwndDec === 0) return;
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PathWinCloseHelper {
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    public const uint WM_CLOSE = 0x0010;
}
"@
$h = [IntPtr]${hwndDec}
if ([PathWinCloseHelper]::IsWindow($h)) {
    [void][PathWinCloseHelper]::PostMessage($h, [PathWinCloseHelper]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
}
`;
  spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
}

function openExplorerFolder(folderPath) {
  const escaped = path.resolve(folderPath).replace(/'/g, "''");
  const ps = `Start-Process -FilePath 'explorer.exe' -ArgumentList '"${escaped}"'`;
  spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
}

function runIndependentParentChainProbe({ repoRoot, hwndDec, nodes, probeOutDir, tag, preferredNodes = [], maxSamples = 8 }) {
  const probeScript = path.join(repoRoot, 'tests', 'verify-uia-parent-chain.ps1');
  assert(fs.existsSync(probeScript), `Missing probe script: ${probeScript}`);

  const selected = [];
  const pickedIds = new Set();
  const addNode = (n) => {
    if (!n || pickedIds.has(n.id) || n.ancestor_path_completeness !== 'complete' || !Array.isArray(n.ancestor_path) || !n.runtime_id) {
      return;
    }
    pickedIds.add(n.id);
    selected.push({
      id: n.id,
      name: n.name ?? null,
      type: n.type ?? null,
      automation_id: n.automation_id ?? null,
      runtime_id: n.runtime_id ?? null,
      depth: n.depth,
      ancestor_path: n.ancestor_path,
    });
  };

  for (const n of preferredNodes) {
    if (selected.length >= maxSamples) break;
    addNode(n);
  }

  const completeNodes = nodes.filter(
    (n) => n.ancestor_path_completeness === 'complete' && Array.isArray(n.ancestor_path) && n.runtime_id
  );
  const byDepth = new Map();
  for (const n of completeNodes) {
    const arr = byDepth.get(n.depth) || [];
    arr.push(n);
    byDepth.set(n.depth, arr);
  }
  const depths = [...byDepth.keys()].sort((a, b) => b - a);
  let round = 0;
  while (selected.length < maxSamples && depths.length > 0) {
    let addedAny = false;
    for (const d of depths) {
      if (selected.length >= maxSamples) break;
      const bucket = byDepth.get(d);
      if (round < bucket.length) {
        const beforeLen = selected.length;
        addNode(bucket[round]);
        if (selected.length > beforeLen) addedAny = true;
      }
    }
    if (!addedAny) break;
    round++;
  }

  const samplePath = path.join(probeOutDir, `${tag}-samples.json`);
  const resultPath = path.join(probeOutDir, `${tag}-independent-probe.json`);
  writeJson(samplePath, selected);

  if (selected.length === 0) {
    const emptyRes = {
      hwnd: hwndDec,
      sampled_count: 0,
      found_count: 0,
      exact_match_count: 0,
      control_view_match_count: 0,
      raw_view_match_count: 0,
      items: [],
      note: 'No complete nodes with runtime_id available to sample',
    };
    writeJson(resultPath, emptyRes);
    return { result: emptyRes, samplePath, resultPath };
  }

  const r = spawnSync(
    'pwsh',
    ['-NoProfile', '-NonInteractive', '-File', probeScript, '-Hwnd', String(hwndDec), '-SamplesJsonPath', samplePath],
    { encoding: 'utf8', windowsHide: true, timeout: 45000 }
  );
  if (r.status !== 0) {
    throw new Error(`Independent UIA probe failed for ${tag} (exit ${r.status}): ${r.stderr || r.stdout}`);
  }
  const parsed = JSON.parse((r.stdout || '').trim());
  writeJson(resultPath, parsed);
  return { result: parsed, samplePath, resultPath };
}

function buildPathFromNode(snapStructured, node, overrides = {}) {
  const cap = snapStructured.capture;
  const target = {
    type: node.type,
    ...(node.name !== null && node.name !== undefined ? { name: node.name } : {}),
  };
  if (overrides.includeTargetAid && node.automation_id) {
    target.automation_id = node.automation_id;
  }
  const base = {
    segments: node.ancestor_path,
    target,
    completeness: node.ancestor_path_completeness,
    snapshot_generation: cap.snapshot_generation,
    collector_instance_id: cap.collector.instance_id,
    window_hwnd: cap.window.hwnd,
    capture_id: cap.capture_id,
  };
  return { ...base, ...overrides.pathOverrides };
}

function createControlledEdgeHtml(htmlPath) {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OrcaUia Edge Path Fixture</title>
  <style>
    body { font-family: Segoe UI, sans-serif; padding: 16px; }
    section { border: 1px solid #888; padding: 10px; margin: 10px 0; }
    button { padding: 6px 12px; margin: 4px; }
    input { width: 420px; padding: 4px; }
  </style>
</head>
<body>
  <h1>OrcaUia Edge Path Fixture</h1>
  <div>
    <label for="edge-counters">Counters:</label>
    <input id="edge-counters" type="text" readonly aria-label="EdgeCounterReadback:alpha=0;beta=0;dup1=0;dup2=0" value="alpha=0;beta=0;dup1=0;dup2=0" />
  </div>
  <section role="region" aria-label="EdgeAlphaRegion">
    <h2>Edge Alpha Region</h2>
    <button type="button" onclick="bump('alpha')">EdgeSharedTrigger</button>
  </section>
  <section role="region" aria-label="EdgeBetaRegion">
    <h2>Edge Beta Region</h2>
    <button type="button" onclick="bump('beta')">EdgeSharedTrigger</button>
  </section>
  <section role="region" aria-label="EdgeAmbiguousRegion">
    <h2>Edge Ambiguous Region</h2>
    <button type="button" onclick="bump('dup1')">EdgeDupBtn</button>
    <button type="button" onclick="bump('dup2')">EdgeDupBtn</button>
  </section>
  <script>
    const state = { alpha: 0, beta: 0, dup1: 0, dup2: 0 };
    function bump(k) {
      state[k] += 1;
      const summary = 'alpha=' + state.alpha + ';beta=' + state.beta + ';dup1=' + state.dup1 + ';dup2=' + state.dup2;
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

export async function runPathAcceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'path-selector-v1'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const startedAt = new Date().toISOString();

  const rawDir = path.join(resolvedOut, 'raw-captures');
  const shotsDir = path.join(resolvedOut, 'screenshots');
  const probesDir = path.join(resolvedOut, 'probes');
  const countsDir = path.join(resolvedOut, 'counts');
  const fixturesDir = path.join(resolvedOut, 'fixtures');
  const receiptDir = path.join(resolvedOut, 'receipts');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');
  for (const d of [rawDir, shotsDir, probesDir, countsDir, fixturesDir, receiptDir, frozenCollectorDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  // Freeze actual Release collector binaries inside evidence/path-selector-v1/build/frozen-collector/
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
  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'path-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing fixture: ${fixtureScript}`);

  const dbPath = path.join(resolvedOut, 'path-accept.sqlite');
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const { db, migrationResult } = openKnowledgeDb(dbPath, {
    migrateIfEmpty: true,
    targetVersion: 3,
  });

  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) {
      throw new Error(`PATH_ACCEPT FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
    }
  };

  const ingestAction = (rawLine, requestKey, applicationKey) => {
    const res = ingestMcpResponse(db, {
      input: rawLine,
      kind: 'action',
      requestKey,
      applicationKey,
      receiptDir,
    });
    assert(res.ok, `Action ingest failed for ${requestKey}: ${JSON.stringify(res)}`);
    return res;
  };

  const ingestSnap = (rawLine, applicationKey) => {
    const res = ingestMcpResponse(db, {
      input: rawLine,
      kind: 'capture',
      applicationKey,
      pinned: true,
      receiptDir,
    });
    assert(res.ok, `Snapshot ingest failed for ${applicationKey}: ${JSON.stringify(res)}`);
    return res;
  };

  const appKeyFixture = `pwsh.exe:${path.basename(fixtureScript)}`;
  const fixtureReport = { window1: {}, negative_cases: {}, window2_changed_aid: {} };
  const edgeReport = {};
  const explorerReport = {};

  try {
    push(
      'PATH-SCHEMA-COMPAT',
      'Independent SQLite DB migrates cleanly to v3 schema',
      migrationResult.version === 3 && migrationResult.tables.length === EXPECTED_TABLES_V3.length,
      { version: migrationResult.version, table_count: migrationResult.tables.length }
    );

    // =========================================================================
    // SCENARIO 1: Controlled Real-Machine Fixture (Window 1 & Window 2)
    // =========================================================================
    let w1Fix = null;
    let w1Client = null;
    let w1HwndHex = null;
    let w1VolatileLearnedPath = null;
    const w1CountsFile = path.join(countsDir, 'w1-counts.json');

    try {
      w1Fix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaUiaPathFixtureW1',
        '-VolatileAidSuffix', 'v1',
        '-CountsFile', w1CountsFile,
      ]);
      w1Client = new McpClient(collectorExe);
      w1Client.start();
      await w1Client.initialize();

      // Verify tools/list exposes app_act.path schema
      const toolsListRes = await w1Client.sendRpc('tools/list', {});
      writeText(path.join(rawDir, 's1-tools-list.json'), toolsListRes.rawLine + '\n');
      const appActTool = (toolsListRes.parsed?.result?.tools || []).find((t) => t.name === 'app_act');
      const pathSchema = appActTool?.inputSchema?.properties?.path;
      push(
        'S1-TOOLS-SCHEMA',
        'tools/list exposes structured app_act.path inputSchema with required segments/target/completeness/snapshot_generation',
        Boolean(pathSchema) &&
          pathSchema.type === 'object' &&
          Array.isArray(pathSchema.required) &&
          ['segments', 'target', 'completeness', 'snapshot_generation'].every((k) => pathSchema.required.includes(k)),
        { required: pathSchema?.required || null }
      );

      const att1 = await w1Client.callTool('app_attach', { pid: w1Fix.pid, preload_ms: 1200 });
      writeText(path.join(rawDir, 's1-w1-attach.json'), att1.rawLine + '\n');
      assert(!att1.isError, `W1 attach failed: ${att1.text}`);

      const shotW1 = await w1Client.callTool('app_shot', {
        path: path.join(shotsDir, 's1-fixture-w1.png'),
        pid: w1Fix.pid,
      });
      writeText(path.join(rawDir, 's1-w1-shot.json'), shotW1.rawLine + '\n');
      assert(!shotW1.isError && fs.existsSync(path.join(shotsDir, 's1-fixture-w1.png')), 'W1 shot failed');

      const snapW1 = await w1Client.callTool('app_snapshot', { include_ancestry: true });
      writeText(path.join(rawDir, 's1-w1-snapshot.json'), snapW1.rawLine + '\n');
      assert(!snapW1.isError, `W1 snapshot failed: ${snapW1.text}`);
      ingestSnap(snapW1.rawLine, appKeyFixture);

      const capW1 = snapW1.structured.capture;
      w1HwndHex = capW1.window.hwnd;
      const nodesW1 = snapW1.structured.nodes;

      // Independent UIA parent-chain verification on W1
      const w1Probe = runIndependentParentChainProbe({
        repoRoot,
        hwndDec: capW1.window.hwnd_dec,
        nodes: nodesW1,
        probeOutDir: probesDir,
        tag: 's1-fixture-w1',
        maxSamples: 8,
      });
      push(
        'S1-W1-INDEPENDENT-PROBE',
        'Independent UIA parent-chain probe confirms 100% match against collector ancestor_path on W1 fixture',
        w1Probe.result.found_count >= 7 && w1Probe.result.exact_match_count === w1Probe.result.found_count,
        {
          sampled: w1Probe.result.sampled_count,
          found: w1Probe.result.found_count,
          exact_match: w1Probe.result.exact_match_count,
        }
      );

      const alphaNode = nodesW1.find(
        (n) => n.name === 'SharedAction' && Array.isArray(n.ancestor_path) && n.ancestor_path[0]?.[1] === 'BranchAlpha'
      );
      const betaNode = nodesW1.find(
        (n) => n.name === 'SharedAction' && Array.isArray(n.ancestor_path) && n.ancestor_path[0]?.[1] === 'BranchBeta'
      );
      const rootDirectNode = nodesW1.find((n) => n.name === 'RootDirectBtn');
      const volatileTargetNodeW1 = nodesW1.find(
        (n) => n.name === 'VolatileAction' && Array.isArray(n.ancestor_path) && n.ancestor_path[0]?.[1] === 'VolatileTargetGroup'
      );
      const dupSiblingNode = nodesW1.find((n) => n.name === 'DuplicateSibling');
      const deepLeafNode = nodesW1.find((n) => n.name === 'DeepLeafBtn');
      assert(alphaNode && betaNode && rootDirectNode && volatileTargetNodeW1 && dupSiblingNode && deepLeafNode, 'Missing expected fixture nodes');

      w1VolatileLearnedPath = {
        w1_ancestor_path: volatileTargetNodeW1.ancestor_path,
        w1_automation_id: volatileTargetNodeW1.automation_id,
        target_name: volatileTargetNodeW1.name,
        target_type: volatileTargetNodeW1.type,
      };

      // Baseline check: ordinary selector on SharedAction MUST be AMBIGUOUS_MATCH with 0 clicks
      const ordAmbig = await w1Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', name: 'SharedAction' },
      });
      writeText(path.join(rawDir, 's1-w1-ordinary-shared-ambiguous.json'), ordAmbig.rawLine + '\n');
      ingestAction(ordAmbig.rawLine, 's1_w1_ordinary_shared_ambiguous', appKeyFixture);
      const countsBeforePos1 = readJsonFile(w1CountsFile);
      assert(ordAmbig.isError && ordAmbig.json?.error === 'AMBIGUOUS_MATCH', 'Ordinary SharedAction should be ambiguous');
      assert(countsBeforePos1.total_clicks === 0, 'Expected 0 clicks before Pos1');

      // POSITIVE CASE 1: Same-name BranchAlpha via top-level app_act path
      const alphaPathArg = buildPathFromNode(snapW1.structured, alphaNode);
      const pos1Act = await w1Client.callTool('app_act', {
        action: 'click',
        path: alphaPathArg,
      });
      writeText(path.join(rawDir, 's1-pos1-branch-alpha-path.json'), pos1Act.rawLine + '\n');
      ingestAction(pos1Act.rawLine, 's1_pos1_branch_alpha_path', appKeyFixture);
      const countsAfterPos1 = readJsonFile(w1CountsFile);

      push(
        'S1-POS1-SAME-NAME-BRANCH',
        'app_act path uniquely locates and clicks BranchAlpha SharedAction (count=1) with BranchBeta distractor untouched (count=0)',
        !pos1Act.isError &&
          pos1Act.json?.ok === true &&
          pos1Act.json?.resolved?.candidate_count === 1 &&
          pos1Act.json?.resolved?.match_basis === 'path:segments(2)+target(type+name)' &&
          pos1Act.json?.resolved?.ancestor_path_completeness === 'complete' &&
          JSON.stringify(pos1Act.json?.resolved?.ancestor_path) === JSON.stringify(alphaNode.ancestor_path) &&
          pos1Act.json?.resolved?.path_evidence?.traversal === 'find_all_children_level_by_level' &&
          countsAfterPos1.alpha_shared === 1 &&
          countsAfterPos1.beta_shared === 0 &&
          countsAfterPos1.total_clicks === 1,
        {
          match_basis: pos1Act.json?.resolved?.match_basis,
          candidate_count: pos1Act.json?.resolved?.candidate_count,
          visited_nodes: pos1Act.json?.resolved?.path_evidence?.visited_nodes,
          counts: countsAfterPos1,
        }
      );

      // POSITIVE MULTI-STEP steps[] with path (including target.path form + depth-0 segments:[] + stop_on_error on ambiguous)
      const betaPathArg = buildPathFromNode(snapW1.structured, betaNode);
      const rootDirectPathArg = buildPathFromNode(snapW1.structured, rootDirectNode);
      const dupPathArg = buildPathFromNode(snapW1.structured, dupSiblingNode);
      const multiStepsRes = await w1Client.callTool('app_act', {
        stop_on_error: true,
        changes: false,
        steps: [
          { action: 'click', target: { path: betaPathArg } },
          { action: 'click', path: rootDirectPathArg },
          { action: 'click', path: dupPathArg },
        ],
      });
      writeText(path.join(rawDir, 's1-steps-path.json'), multiStepsRes.rawLine + '\n');
      ingestAction(multiStepsRes.rawLine, 's1_steps_path', appKeyFixture);
      const countsAfterSteps = readJsonFile(w1CountsFile);
      const stepsArr = multiStepsRes.structured?.steps || [];
      push(
        'S1-STEPS-PATH-SUPPORT',
        'Multi-step app_act steps[] supports target.path, depth-0 root_direct path, and stops cleanly with zero-action receipt on AMBIGUOUS_MATCH',
        !multiStepsRes.isError &&
          multiStepsRes.structured?.summary?.ok === 2 &&
          multiStepsRes.structured?.summary?.done === 3 &&
          stepsArr[0]?.ok === true &&
          stepsArr[0]?.resolved?.match_basis === 'path:segments(2)+target(type+name)' &&
          stepsArr[1]?.ok === true &&
          stepsArr[1]?.resolved?.match_basis === 'path:root_direct+target(type+name)' &&
          stepsArr[2]?.ok === false &&
          stepsArr[2]?.error === 'AMBIGUOUS_MATCH' &&
          stepsArr[2]?.resolved === null &&
          stepsArr[2]?.resolve_failure?.candidate_count === 2 &&
          countsAfterSteps.alpha_shared === 1 &&
          countsAfterSteps.beta_shared === 1 &&
          countsAfterSteps.root_direct === 1 &&
          countsAfterSteps.dup_sibling_1 === 0 &&
          countsAfterSteps.dup_sibling_2 === 0 &&
          countsAfterSteps.total_clicks === 3,
        { summary: multiStepsRes.structured?.summary, counts: countsAfterSteps }
      );

      // =======================================================================
      // NEGATIVE SUITE ON W1 — Prove ZERO side effects via independent counts
      // =======================================================================
      const countsBeforeNeg = readJsonFile(w1CountsFile);
      const negResults = {};

      const runNeg = async (key, args, expectedError, extraCheck = () => true) => {
        const res = await w1Client.callTool('app_act', args);
        writeText(path.join(rawDir, `s1-neg-${key}.json`), res.rawLine + '\n');
        ingestAction(res.rawLine, `s1_neg_${key}`, appKeyFixture);
        const passed =
          res.isError === true &&
          res.json?.error === expectedError &&
          res.json?.resolved === null &&
          res.json?.resolve_failure?.error === expectedError &&
          res.json?.outcomes?.action_succeeded === false &&
          Boolean(extraCheck(res.json));
        negResults[key] = {
          expected_error: expectedError,
          actual_error: res.json?.error ?? null,
          reason: res.json?.resolve_failure?.reason ?? null,
          candidate_count: res.json?.resolve_failure?.candidate_count ?? null,
          resolved_is_null: res.json?.resolved === null,
          action_succeeded: res.json?.outcomes?.action_succeeded ?? null,
          passed,
        };
        assert(passed, `Negative case ${key} failed: expected ${expectedError}, got ${res.text}`);
      };

      // Neg 1: Same-path ambiguity (AMBIGUOUS_MATCH)
      await runNeg('ambiguous', { action: 'click', path: dupPathArg }, 'AMBIGUOUS_MATCH', (j) => j.resolve_failure?.candidate_count === 2);

      // Neg 2: Missing intermediate ancestor segment (NOT_FOUND)
      await runNeg(
        'missing-ancestor',
        {
          action: 'click',
          path: {
            ...alphaPathArg,
            segments: [alphaNode.ancestor_path[0]], // omitted intermediate Pane ""!
          },
        },
        'NOT_FOUND',
        (j) => j.resolve_failure?.candidate_count === 0
      );

      // Neg 3: Non-existent ancestor name (NOT_FOUND)
      await runNeg(
        'unknown-ancestor',
        {
          action: 'click',
          path: {
            ...alphaPathArg,
            segments: [['noSuchAid', 'NoSuchBranch', 'Group'], [null, '', 'Pane']],
          },
        },
        'NOT_FOUND',
        (j) => j.resolve_failure?.candidate_count === 0 && j.resolve_failure?.failed_depth === 0
      );

      // Neg 4: Partial completeness rejected (PATH_INCOMPLETE)
      await runNeg(
        'partial-completeness',
        { action: 'click', path: { ...alphaPathArg, completeness: 'partial' } },
        'PATH_INCOMPLETE',
        (j) => j.resolve_failure?.reason === 'completeness_not_complete'
      );

      // Neg 5: Unreadable ancestor name null in segment rejected (PATH_INCOMPLETE)
      await runNeg(
        'unreadable-segment-name',
        {
          action: 'click',
          path: {
            ...alphaPathArg,
            segments: [['branchAlphaGroup', null, 'Group'], [null, '', 'Pane']],
          },
        },
        'PATH_INCOMPLETE',
        (j) => j.resolve_failure?.reason === 'unreadable_segment_name'
      );

      // Neg 6: Missing target.type rejected (PATH_INCOMPLETE)
      await runNeg(
        'missing-target-type',
        {
          action: 'click',
          path: { ...alphaPathArg, target: { name: 'SharedAction' } },
        },
        'PATH_INCOMPLETE',
        (j) => j.resolve_failure?.reason === 'missing_target_type'
      );

      // Neg 7: Cross-window HWND mismatch (WINDOW_MISMATCH)
      await runNeg(
        'cross-window',
        { action: 'click', path: { ...alphaPathArg, window_hwnd: '0xDEAD' } },
        'WINDOW_MISMATCH',
        (j) => j.resolve_failure?.reason === 'window_hwnd_mismatch'
      );

      // Neg 8: Depth budget exceeded (PATH_BUDGET_EXCEEDED)
      const deepLeafPathArg = buildPathFromNode(snapW1.structured, deepLeafNode);
      await runNeg(
        'depth-budget',
        { action: 'click', path: { ...deepLeafPathArg, max_depth: 2 } },
        'PATH_BUDGET_EXCEEDED',
        (j) => j.resolve_failure?.reason === 'max_depth_exceeded'
      );

      // Neg 9: Node budget exceeded (PATH_BUDGET_EXCEEDED)
      await runNeg(
        'node-budget',
        { action: 'click', path: { ...deepLeafPathArg, max_nodes: 1 } },
        'PATH_BUDGET_EXCEEDED',
        (j) => j.resolve_failure?.reason === 'max_nodes_exceeded'
      );

      // Neg 10: Mixing path + id (BAD_ARGS)
      await runNeg(
        'mix-path-id',
        { action: 'click', id: alphaNode.qualified_id, path: alphaPathArg },
        'BAD_ARGS',
        (j) => j.resolve_failure?.reason === 'mixed_path_and_id'
      );

      // Neg 11: Mixing path + ordinary selector fields (BAD_ARGS)
      await runNeg(
        'mix-path-selector',
        { action: 'click', path: alphaPathArg, name: 'SharedAction', index: 0 },
        'BAD_ARGS',
        (j) => j.resolve_failure?.reason === 'mixed_path_and_selector'
      );

      // Neg 12: Duplicate path at top-level and target (BAD_ARGS)
      await runNeg(
        'duplicate-path',
        { action: 'click', path: alphaPathArg, target: { path: alphaPathArg } },
        'BAD_ARGS',
        (j) => j.resolve_failure?.reason === 'duplicate_path_argument'
      );

      // Neg 13: Cross-instance collector_instance_id (STALE_ID)
      await runNeg(
        'cross-instance',
        { action: 'click', path: { ...alphaPathArg, collector_instance_id: 'foreign_instance_999' } },
        'STALE_ID',
        (j) => j.resolve_failure?.reason === 'collector_instance_mismatch'
      );

      // Neg 14: Stale snapshot_generation (advance generation via new snapshot, then replay old gen!)
      const snapW1Second = await w1Client.callTool('app_snapshot', { include_ancestry: true });
      writeText(path.join(rawDir, 's1-w1-snapshot-gen-advance.json'), snapW1Second.rawLine + '\n');
      assert(!snapW1Second.isError && snapW1Second.structured.snapshot_generation > capW1.snapshot_generation, 'Expected gen advance');
      await runNeg(
        'stale-generation',
        { action: 'click', path: alphaPathArg }, // still carries old gen!
        'STALE_ID',
        (j) => j.resolve_failure?.reason === 'stale_snapshot_generation'
      );

      // Neg 15: Unreadable live edge via isolated collector with ORCA_UIA_TEST_INJECT_PATH_UNREADABLE_EDGE_AID=deepLevel2
      const unreadClient = new McpClient(collectorExe, {
        env: { ORCA_UIA_TEST_INJECT_PATH_UNREADABLE_EDGE_AID: 'deepLevel2' },
      });
      unreadClient.start();
      try {
        await unreadClient.initialize();
        const uAtt = await unreadClient.callTool('app_attach', { pid: w1Fix.pid, preload_ms: 800 });
        assert(!uAtt.isError, `Unread client attach failed: ${uAtt.text}`);
        const uSnap = await unreadClient.callTool('app_snapshot', { include_ancestry: true });
        assert(!uSnap.isError, `Unread client snapshot failed: ${uSnap.text}`);
        const uDeep = uSnap.structured.nodes.find((n) => n.name === 'DeepLeafBtn');
        const uDeepPath = buildPathFromNode(uSnap.structured, uDeep);
        const uRes = await unreadClient.callTool('app_act', { action: 'click', path: uDeepPath });
        writeText(path.join(rawDir, 's1-neg-unreadable-edge.json'), uRes.rawLine + '\n');
        ingestAction(uRes.rawLine, 's1_neg_unreadable_edge', appKeyFixture);
        const passed =
          uRes.isError === true &&
          uRes.json?.error === 'PATH_UNREADABLE_EDGE' &&
          uRes.json?.resolved === null &&
          uRes.json?.resolve_failure?.error === 'PATH_UNREADABLE_EDGE' &&
          uRes.json?.outcomes?.action_succeeded === false;
        negResults['unreadable-edge'] = {
          expected_error: 'PATH_UNREADABLE_EDGE',
          actual_error: uRes.json?.error ?? null,
          reason: uRes.json?.resolve_failure?.reason ?? null,
          resolved_is_null: uRes.json?.resolved === null,
          action_succeeded: uRes.json?.outcomes?.action_succeeded ?? null,
          passed,
        };
        assert(passed, `Unreadable edge case failed: ${uRes.text}`);
      } finally {
        await unreadClient.close();
      }

      const countsAfterNeg = readJsonFile(w1CountsFile);
      const zeroSideEffects = JSON.stringify(countsAfterNeg) === JSON.stringify(countsBeforeNeg);
      push(
        'S1-NEG-ALL-ZERO-SIDE-EFFECTS',
        'All 15 negative path cases return exact error codes with resolved=null, resolve_failure, and 0 side effects on independent fixture counters',
        zeroSideEffects && Object.values(negResults).every((r) => r.passed),
        {
          negative_case_count: Object.keys(negResults).length,
          counts_before: countsBeforeNeg,
          counts_after: countsAfterNeg,
          zero_side_effects: zeroSideEffects,
        }
      );

      fixtureReport.window1 = {
        hwnd: w1HwndHex,
        pid: w1Fix.pid,
        screenshot: path.join(shotsDir, 's1-fixture-w1.png'),
        independent_probe: w1Probe.result,
        pos1_same_name_branch: {
          ok: pos1Act.json?.ok === true,
          match_basis: pos1Act.json?.resolved?.match_basis,
          candidate_count: pos1Act.json?.resolved?.candidate_count,
          counts_after_pos1: countsAfterPos1,
        },
        multi_step_summary: multiStepsRes.structured?.summary,
        counts_after_steps: countsAfterSteps,
      };
      fixtureReport.negative_cases = {
        zero_side_effects: zeroSideEffects,
        cases: negResults,
      };
    } finally {
      await cleanupFixture(w1Fix, w1Client);
    }

    await sleep(300);

    // =========================================================================
    // POSITIVE CASE 2: New Process / New Window with Changed AutomationIds
    // =========================================================================
    let w2Fix = null;
    let w2Client = null;
    const w2CountsFile = path.join(countsDir, 'w2-counts.json');
    try {
      w2Fix = await startPowershellFixture(fixtureScript, [
        '-Title', 'OrcaUiaPathFixtureW2',
        '-VolatileAidSuffix', 'v2',
        '-CountsFile', w2CountsFile,
      ]);
      w2Client = new McpClient(collectorExe);
      w2Client.start();
      await w2Client.initialize();

      const att2 = await w2Client.callTool('app_attach', { pid: w2Fix.pid, preload_ms: 1200 });
      writeText(path.join(rawDir, 's1-w2-attach.json'), att2.rawLine + '\n');
      assert(!att2.isError, `W2 attach failed: ${att2.text}`);

      const shotW2 = await w2Client.callTool('app_shot', {
        path: path.join(shotsDir, 's1-fixture-w2.png'),
        pid: w2Fix.pid,
      });
      writeText(path.join(rawDir, 's1-w2-shot.json'), shotW2.rawLine + '\n');

      const snapW2 = await w2Client.callTool('app_snapshot', { include_ancestry: true });
      writeText(path.join(rawDir, 's1-w2-snapshot.json'), snapW2.rawLine + '\n');
      assert(!snapW2.isError, `W2 snapshot failed: ${snapW2.text}`);
      ingestSnap(snapW2.rawLine, appKeyFixture);

      const capW2 = snapW2.structured.capture;
      const nodesW2 = snapW2.structured.nodes;
      assert(capW2.window.hwnd !== w1HwndHex, 'W2 must have a distinct HWND from W1');

      // 1. Old W1 AutomationId fails cleanly on W2 (NOT_FOUND, 0 clicks)
      const oldAidFail = await w2Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', aid: w1VolatileLearnedPath.w1_automation_id },
      });
      writeText(path.join(rawDir, 's1-w2-old-aid-not-found.json'), oldAidFail.rawLine + '\n');
      ingestAction(oldAidFail.rawLine, 's1_w2_old_aid_not_found', appKeyFixture);

      // 2. Ordinary selector by Name+Type fails cleanly on W2 (AMBIGUOUS_MATCH, 0 clicks)
      const ordVolatileAmbig = await w2Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', name: 'VolatileAction' },
      });
      writeText(path.join(rawDir, 's1-w2-ordinary-volatile-ambiguous.json'), ordVolatileAmbig.rawLine + '\n');
      ingestAction(ordVolatileAmbig.rawLine, 's1_w2_ordinary_volatile_ambiguous', appKeyFixture);

      // 3. Reusing W1's window_hwnd on W2 is rejected with WINDOW_MISMATCH (0 clicks)
      const structuralSegmentsNoVolatileAid = w1VolatileLearnedPath.w1_ancestor_path.map(([, nm, ct]) => [null, nm, ct]);
      const crossWinFromW1 = await w2Client.callTool('app_act', {
        action: 'click',
        path: {
          segments: structuralSegmentsNoVolatileAid,
          target: { type: 'Button', name: 'VolatileAction' },
          completeness: 'complete',
          snapshot_generation: capW2.snapshot_generation,
          collector_instance_id: capW2.collector.instance_id,
          window_hwnd: w1HwndHex, // W1's HWND!
        },
      });
      writeText(path.join(rawDir, 's1-w2-cross-window-w1-hwnd.json'), crossWinFromW1.rawLine + '\n');
      ingestAction(crossWinFromW1.rawLine, 's1_w2_cross_window_w1_hwnd', appKeyFixture);

      const countsBeforePos2 = readJsonFile(w2CountsFile);
      assert(countsBeforePos2.total_clicks === 0, 'Expected 0 clicks on W2 before Pos2');

      // 4. POSITIVE CASE 2: Locate changed-AutomationId button via app_act path on W2!
      const pos2Act = await w2Client.callTool('app_act', {
        action: 'click',
        path: {
          segments: structuralSegmentsNoVolatileAid,
          target: { type: 'Button', name: 'VolatileAction' },
          completeness: 'complete',
          snapshot_generation: capW2.snapshot_generation,
          collector_instance_id: capW2.collector.instance_id,
          window_hwnd: capW2.window.hwnd,
          capture_id: capW2.capture_id,
        },
      });
      writeText(path.join(rawDir, 's1-pos2-changed-aid-path.json'), pos2Act.rawLine + '\n');
      ingestAction(pos2Act.rawLine, 's1_pos2_changed_aid_path', appKeyFixture);
      const countsAfterPos2 = readJsonFile(w2CountsFile);

      push(
        'S1-POS2-CHANGED-AID-NEW-WINDOW',
        'After new process/window changes AutomationId (v1->v2), old aid fails (NOT_FOUND), name-only fails (AMBIGUOUS_MATCH), W1 hwnd fails (WINDOW_MISMATCH), and app_act path hits target (count=1) with distractor=0',
        oldAidFail.isError &&
          oldAidFail.json?.error === 'NOT_FOUND' &&
          ordVolatileAmbig.isError &&
          ordVolatileAmbig.json?.error === 'AMBIGUOUS_MATCH' &&
          crossWinFromW1.isError &&
          crossWinFromW1.json?.error === 'WINDOW_MISMATCH' &&
          !pos2Act.isError &&
          pos2Act.json?.ok === true &&
          pos2Act.json?.resolved?.automation_id === 'volatileAction_v2' &&
          pos2Act.json?.resolved?.candidate_count === 1 &&
          pos2Act.json?.resolved?.ancestor_path?.[0]?.[0] === 'volatileTargetGroup_v2' &&
          countsAfterPos2.volatile_target === 1 &&
          countsAfterPos2.volatile_distractor === 0 &&
          countsAfterPos2.total_clicks === 1,
        {
          w1_aid: w1VolatileLearnedPath.w1_automation_id,
          w2_resolved_aid: pos2Act.json?.resolved?.automation_id,
          w2_hwnd: capW2.window.hwnd,
          counts: countsAfterPos2,
        }
      );

      // 5. Backward compatibility check on W2: qualified_id + ordinary selector still work identically to 0.7.0
      const w2RootNode = nodesW2.find((n) => n.name === 'RootDirectBtn');
      const compatIdAct = await w2Client.callTool('app_act', { action: 'click', id: w2RootNode.qualified_id });
      const compatSelAct = await w2Client.callTool('app_act', { action: 'click', target: { type: 'Button', aid: 'rootDirectAid' } });
      writeText(path.join(rawDir, 's1-w2-compat-id.json'), compatIdAct.rawLine + '\n');
      writeText(path.join(rawDir, 's1-w2-compat-selector.json'), compatSelAct.rawLine + '\n');
      ingestAction(compatIdAct.rawLine, 's1_w2_compat_id', appKeyFixture);
      ingestAction(compatSelAct.rawLine, 's1_w2_compat_selector', appKeyFixture);
      const countsAfterCompat = readJsonFile(w2CountsFile);
      push(
        'S1-LEGACY-ID-AND-SELECTOR-COMPAT',
        'Existing 0.7.0 qualified_id and ordinary live selector remain 100% compatible alongside path',
        !compatIdAct.isError &&
          compatIdAct.json?.ok === true &&
          !compatSelAct.isError &&
          compatSelAct.json?.ok === true &&
          countsAfterCompat.root_direct === 2 &&
          countsAfterCompat.volatile_target === 1 &&
          countsAfterCompat.volatile_distractor === 0,
        { counts_after_compat: countsAfterCompat }
      );

      fixtureReport.window2_changed_aid = {
        hwnd: capW2.window.hwnd,
        pid: w2Fix.pid,
        w1_aid: w1VolatileLearnedPath.w1_automation_id,
        w2_aid: pos2Act.json?.resolved?.automation_id,
        old_aid_error: oldAidFail.json?.error,
        ordinary_name_error: ordVolatileAmbig.json?.error,
        cross_window_w1_hwnd_error: crossWinFromW1.json?.error,
        pos2_match_basis: pos2Act.json?.resolved?.match_basis,
        counts_after_pos2: countsAfterPos2,
        counts_after_compat: countsAfterCompat,
      };
    } finally {
      await cleanupFixture(w2Fix, w2Client);
    }

    // =========================================================================
    // SCENARIO 2: Microsoft Edge (Controlled Local HTML Page, Isolated Profile)
    // =========================================================================
    const edgeExe = findEdgeExe();
    const edgeHtmlPath = createControlledEdgeHtml(path.join(fixturesDir, 'edge-path-fixture.html'));
    const edgePageUrl = pathToFileURL(edgeHtmlPath).href;
    const edgeProfileDir = path.join(os.tmpdir(), `orca-uia-path-edge-${Date.now()}`);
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
      writeText(path.join(rawDir, 's2-edge-launch.json'), launchRes.rawLine + '\n');
      assert(!launchRes.isError, `Edge launch failed: ${launchRes.text}`);
      if (Number.isInteger(launchRes.json?.pid)) edgePids.push(launchRes.json.pid);
      if (Number.isInteger(launchRes.json?.launcher_pid)) edgePids.push(launchRes.json.launcher_pid);

      const waitDeadline = Date.now() + 20000;
      let winListRes = null;
      while (Date.now() < waitDeadline) {
        winListRes = await edgeClient.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
        const wins = winListRes.json?.windows || [];
        if (wins.some((w) => /OrcaUia Edge Path Fixture/i.test(String(w.title || '')))) break;
        await sleep(500);
      }
      await sleep(1000);
      winListRes = await edgeClient.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
      writeText(path.join(rawDir, 's2-edge-winlist.json'), winListRes.rawLine + '\n');
      const visibleEdgeWins = (winListRes.json?.windows || []).filter((w) => w.visible);
      if (visibleEdgeWins.length > 0 && visibleEdgeWins[0].hwnd !== launchRes.json?.hwnd) {
        const reatt = await edgeClient.callTool('app_attach', {
          pid: visibleEdgeWins[0].pid,
          title_contains: 'OrcaUia Edge Path Fixture',
          preload: false,
        });
        writeText(path.join(rawDir, 's2-edge-reattach.json'), reatt.rawLine + '\n');
      }

      const warmRes = await edgeClient.callTool('app_warmup', { min_nodes: 40, timeout_ms: 8000 }, { timeoutMs: 25000 });
      writeText(path.join(rawDir, 's2-edge-warmup.json'), warmRes.rawLine + '\n');

      // Retry snapshot briefly until our controlled page buttons materialize in Chromium's AX tree
      let edgeSnapBefore = null;
      let edgeAlphaBtn = null;
      let edgeBetaBtn = null;
      let edgeDupBtn = null;
      for (let attempt = 1; attempt <= 6; attempt++) {
        edgeSnapBefore = await edgeClient.callTool(
          'app_snapshot',
          { include_ancestry: true, max_nodes: 600 },
          { timeoutMs: 45000 }
        );
        if (!edgeSnapBefore.isError) {
          const ns = edgeSnapBefore.structured?.nodes || [];
          edgeAlphaBtn = ns.find(
            (n) =>
              n.type === 'Button' &&
              n.name === 'EdgeSharedTrigger' &&
              n.ancestor_path_completeness === 'complete' &&
              Array.isArray(n.ancestor_path) &&
              n.ancestor_path.some((seg) => seg[1] === 'EdgeAlphaRegion')
          );
          edgeBetaBtn = ns.find(
            (n) =>
              n.type === 'Button' &&
              n.name === 'EdgeSharedTrigger' &&
              n.ancestor_path_completeness === 'complete' &&
              Array.isArray(n.ancestor_path) &&
              n.ancestor_path.some((seg) => seg[1] === 'EdgeBetaRegion')
          );
          edgeDupBtn = ns.find(
            (n) =>
              n.type === 'Button' &&
              n.name === 'EdgeDupBtn' &&
              n.ancestor_path_completeness === 'complete' &&
              Array.isArray(n.ancestor_path) &&
              n.ancestor_path.some((seg) => seg[1] === 'EdgeAmbiguousRegion')
          );
          if (edgeAlphaBtn && edgeBetaBtn && edgeDupBtn) break;
        }
        await sleep(700);
      }

      writeText(path.join(rawDir, 's2-edge-snapshot-before.json'), edgeSnapBefore.rawLine + '\n');
      assert(!edgeSnapBefore.isError && edgeAlphaBtn && edgeBetaBtn && edgeDupBtn, 'Controlled Edge page buttons did not appear in UIA tree');
      ingestSnap(edgeSnapBefore.rawLine, 'msedge.exe:controlled-local-path-fixture');

      const edgeWin = edgeSnapBefore.structured.capture.window;
      if (Number.isInteger(edgeWin?.pid)) edgePids.push(edgeWin.pid);
      const edgeShotBefore = path.join(shotsDir, 's2-edge-before.png');
      const shotEdgeBeforeRes = await edgeClient.callTool('app_shot', { path: edgeShotBefore, pid: edgeWin.pid });
      writeText(path.join(rawDir, 's2-edge-shot-before.json'), shotEdgeBeforeRes.rawLine + '\n');

      // Independent UIA parent-chain probe on Edge
      const edgeProbe = runIndependentParentChainProbe({
        repoRoot,
        hwndDec: edgeWin.hwnd_dec,
        nodes: edgeSnapBefore.structured.nodes,
        preferredNodes: [edgeAlphaBtn, edgeBetaBtn, edgeDupBtn],
        probeOutDir: probesDir,
        tag: 's2-edge-local',
        maxSamples: 8,
      });

      // Negative check 1 on Edge: ordinary selector for EdgeSharedTrigger is AMBIGUOUS_MATCH
      const edgeOrdAmbig = await edgeClient.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', name: 'EdgeSharedTrigger' },
      });
      writeText(path.join(rawDir, 's2-edge-neg-ordinary-ambig.json'), edgeOrdAmbig.rawLine + '\n');
      ingestAction(edgeOrdAmbig.rawLine, 's2_edge_neg_ordinary_ambig', 'msedge.exe:controlled-local-path-fixture');

      // Negative check 2 on Edge: app_act path on EdgeAmbiguousRegion -> EdgeDupBtn is AMBIGUOUS_MATCH
      const edgeDupPath = buildPathFromNode(edgeSnapBefore.structured, edgeDupBtn);
      const edgePathAmbig = await edgeClient.callTool('app_act', {
        action: 'click',
        path: edgeDupPath,
      });
      writeText(path.join(rawDir, 's2-edge-neg-path-ambig.json'), edgePathAmbig.rawLine + '\n');
      ingestAction(edgePathAmbig.rawLine, 's2_edge_neg_path_ambig', 'msedge.exe:controlled-local-path-fixture');

      // Positive on Edge: app_act path clicks EdgeAlphaRegion -> EdgeSharedTrigger
      const edgeAlphaPath = buildPathFromNode(edgeSnapBefore.structured, edgeAlphaBtn);
      const edgePosAct = await edgeClient.callTool('app_act', {
        action: 'click',
        path: edgeAlphaPath,
      });
      writeText(path.join(rawDir, 's2-edge-pos-alpha-path.json'), edgePosAct.rawLine + '\n');
      ingestAction(edgePosAct.rawLine, 's2_edge_pos_alpha_path', 'msedge.exe:controlled-local-path-fixture');

      await sleep(300);
      const edgeSnapAfter = await edgeClient.callTool(
        'app_snapshot',
        { include_ancestry: true, max_nodes: 600 },
        { timeoutMs: 45000 }
      );
      writeText(path.join(rawDir, 's2-edge-snapshot-after.json'), edgeSnapAfter.rawLine + '\n');
      assert(!edgeSnapAfter.isError, `Edge after snapshot failed: ${edgeSnapAfter.text}`);
      ingestSnap(edgeSnapAfter.rawLine, 'msedge.exe:controlled-local-path-fixture');

      const edgeShotAfter = path.join(shotsDir, 's2-edge-after.png');
      const shotEdgeAfterRes = await edgeClient.callTool('app_shot', { path: edgeShotAfter, pid: edgeWin.pid });
      writeText(path.join(rawDir, 's2-edge-shot-after.json'), shotEdgeAfterRes.rawLine + '\n');

      const counterNodeBefore = edgeSnapBefore.structured.nodes.find((n) => String(n.name || '').startsWith('EdgeCounterReadback:'));
      const counterNodeAfter = edgeSnapAfter.structured.nodes.find((n) => String(n.name || '').startsWith('EdgeCounterReadback:'));
      const edgeAlphaProbeItem = edgeProbe.result.items.find((it) => it.id === edgeAlphaBtn.id);

      push(
        'S2-EDGE-CONTROLLED-PAGE-PATH',
        'Edge controlled local page verified parent chain via independent probe, rejected ambiguous path, executed app_act path on EdgeAlphaRegion, and read back alpha=1;beta=0;dup1=0;dup2=0',
        edgeProbe.result.found_count > 0 &&
          edgeProbe.result.exact_match_count === edgeProbe.result.found_count &&
          edgeAlphaProbeItem?.exact_match === true &&
          edgeOrdAmbig.isError &&
          edgeOrdAmbig.json?.error === 'AMBIGUOUS_MATCH' &&
          edgePathAmbig.isError &&
          edgePathAmbig.json?.error === 'AMBIGUOUS_MATCH' &&
          edgePathAmbig.json?.resolved === null &&
          !edgePosAct.isError &&
          edgePosAct.json?.ok === true &&
          edgePosAct.json?.resolved?.candidate_count === 1 &&
          counterNodeBefore?.name === 'EdgeCounterReadback:alpha=0;beta=0;dup1=0;dup2=0' &&
          counterNodeAfter?.name === 'EdgeCounterReadback:alpha=1;beta=0;dup1=0;dup2=0',
        {
          hwnd: edgeWin.hwnd,
          probe_match: `${edgeProbe.result.exact_match_count}/${edgeProbe.result.found_count}`,
          alpha_depth: edgeAlphaBtn.depth,
          visited_nodes: edgePosAct.json?.resolved?.path_evidence?.visited_nodes,
          readback_before: counterNodeBefore?.name ?? null,
          readback_after: counterNodeAfter?.name ?? null,
        }
      );

      Object.assign(edgeReport, {
        status: 'pass',
        html_fixture: edgeHtmlPath,
        window: edgeWin,
        process_meta: getProcessInfoByPid(edgeWin.pid),
        screenshots: { before: edgeShotBefore, after: edgeShotAfter },
        independent_probe: edgeProbe.result,
        alpha_target_depth: edgeAlphaBtn.depth,
        alpha_ancestor_path: edgeAlphaBtn.ancestor_path,
        positive_action: {
          ok: edgePosAct.json?.ok === true,
          used: edgePosAct.json?.used,
          match_basis: edgePosAct.json?.resolved?.match_basis,
          candidate_count: edgePosAct.json?.resolved?.candidate_count,
          visited_nodes: edgePosAct.json?.resolved?.path_evidence?.visited_nodes,
        },
        negative_ambiguous_path: {
          error: edgePathAmbig.json?.error,
          candidate_count: edgePathAmbig.json?.resolve_failure?.candidate_count,
          resolved_is_null: edgePathAmbig.json?.resolved === null,
        },
        independent_readback: {
          before: counterNodeBefore?.name ?? null,
          after: counterNodeAfter?.name ?? null,
        },
      });
    } finally {
      await edgeClient.close();
      killEdgeByUserDataDir(edgeProfileDir);
      killPidsWindows(edgePids);
      await sleep(500);
      try {
        fs.rmSync(edgeProfileDir, { recursive: true, force: true });
      } catch {}
    }

    // =========================================================================
    // SCENARIO 3: Windows Explorer (Isolated Synthetic Dir, Close Own HWND Only)
    // =========================================================================
    const synthRoot = path.join(os.tmpdir(), `orca-uia-path-exp-${Date.now()}`);
    const synthFolderName = 'OrcaPathSynthDir';
    const synthDir = path.join(synthRoot, synthFolderName);
    fs.mkdirSync(path.join(synthDir, 'SubDirAlpha'), { recursive: true });
    fs.mkdirSync(path.join(synthDir, 'SubDirBeta'), { recursive: true });
    writeText(path.join(synthDir, 'AlphaItem.txt'), 'Orca UIA path selector synthetic file alpha\n');
    writeText(path.join(synthDir, 'BetaItem.txt'), 'Orca UIA path selector synthetic file beta\n');

    let expTargetWin = null;
    const expClient = new McpClient(collectorExe);
    try {
      const beforeWins = new Set(listExplorerWindows().map((w) => w.hwnd_dec));
      openExplorerFolder(synthDir);

      const waitDeadline = Date.now() + 15000;
      while (Date.now() < waitDeadline) {
        const curWins = listExplorerWindows();
        expTargetWin = curWins.find(
          (w) => !beforeWins.has(w.hwnd_dec) && String(w.title || '').includes(synthFolderName)
        );
        if (expTargetWin) break;
        await sleep(400);
      }
      assert(expTargetWin, `Explorer failed to open synthetic folder ${synthFolderName}`);
      await sleep(1000);

      expClient.start();
      await expClient.initialize();
      const expAtt = await expClient.callTool('app_attach', {
        title_contains: synthFolderName,
        preload_ms: 1500,
      });
      writeText(path.join(rawDir, 's3-explorer-attach.json'), expAtt.rawLine + '\n');
      assert(!expAtt.isError, `Explorer attach failed: ${expAtt.text}`);

      const expSnapBefore = await expClient.callTool(
        'app_snapshot',
        { include_ancestry: true, max_nodes: 600 },
        { timeoutMs: 45000 }
      );
      writeText(path.join(rawDir, 's3-explorer-snapshot-before.json'), expSnapBefore.rawLine + '\n');
      assert(!expSnapBefore.isError, `Explorer snapshot failed: ${expSnapBefore.text}`);
      ingestSnap(expSnapBefore.rawLine, 'explorer.exe:synthetic-path-dir');

      const expWin = expSnapBefore.structured.capture.window;
      const expShotBefore = path.join(shotsDir, 's3-explorer-before.png');
      const expShotBeforeRes = await expClient.callTool('app_shot', {
        path: expShotBefore,
        title_contains: synthFolderName,
      });
      writeText(path.join(rawDir, 's3-explorer-shot-before.json'), expShotBeforeRes.rawLine + '\n');

      // Find synthetic ListItem (prefer SubDirAlpha or AlphaItem* or BetaItem* with complete ancestor_path)
      const expNodes = expSnapBefore.structured.nodes;
      const synthItemNode =
        expNodes.find(
          (n) =>
            n.type === 'ListItem' &&
            n.ancestor_path_completeness === 'complete' &&
            /^(SubDirAlpha|AlphaItem(\.txt)?)$/i.test(String(n.name || ''))
        ) ||
        expNodes.find(
          (n) =>
            n.type === 'ListItem' &&
            n.ancestor_path_completeness === 'complete' &&
            /^(SubDirBeta|BetaItem(\.txt)?)$/i.test(String(n.name || ''))
        );

      const expProbe = runIndependentParentChainProbe({
        repoRoot,
        hwndDec: expWin.hwnd_dec,
        nodes: expNodes,
        preferredNodes: synthItemNode ? [synthItemNode] : [],
        probeOutDir: probesDir,
        tag: 's3-explorer-synth',
        maxSamples: 8,
      });

      if (!synthItemNode) {
        const blockPath = path.join(rawDir, 's3-explorer-blocked-evidence.json');
        writeJson(blockPath, {
          reason: 'synthetic_list_item_not_visible_in_explorer_snapshot',
          window: expWin,
          emitted_node_count: expNodes.length,
          probe: expProbe.result,
        });
        Object.assign(explorerReport, {
          status: 'blocked_with_evidence',
          blocking_evidence: blockPath,
          window: expWin,
          independent_probe: expProbe.result,
        });
        push(
          'S3-EXPLORER-PROBE-ONLY',
          'Explorer window opened and independent parent-chain probe matched; synthetic item interaction blocked and recorded',
          expProbe.result.found_count > 0 && expProbe.result.exact_match_count > 0,
          { blocking_evidence: blockPath }
        );
      } else {
        // Harmless selection via action="toggle" (uses SelectionItem.Select() without opening or deleting the item!)
        const expItemPath = buildPathFromNode(expSnapBefore.structured, synthItemNode);
        const expActRes = await expClient.callTool('app_act', {
          action: 'toggle',
          path: expItemPath,
        });
        writeText(path.join(rawDir, 's3-explorer-pos-select-path.json'), expActRes.rawLine + '\n');
        ingestAction(expActRes.rawLine, 's3_explorer_pos_select_path', 'explorer.exe:synthetic-path-dir');

        await sleep(300);
        const expSnapAfter = await expClient.callTool(
          'app_snapshot',
          { include_ancestry: true, max_nodes: 600 },
          { timeoutMs: 45000 }
        );
        writeText(path.join(rawDir, 's3-explorer-snapshot-after.json'), expSnapAfter.rawLine + '\n');
        assert(!expSnapAfter.isError, `Explorer after snapshot failed: ${expSnapAfter.text}`);
        ingestSnap(expSnapAfter.rawLine, 'explorer.exe:synthetic-path-dir');

        const expShotAfter = path.join(shotsDir, 's3-explorer-after.png');
        const expShotAfterRes = await expClient.callTool('app_shot', {
          path: expShotAfter,
          title_contains: synthFolderName,
        });
        writeText(path.join(rawDir, 's3-explorer-shot-after.json'), expShotAfterRes.rawLine + '\n');

        // Negative on Explorer: replay pre-action stale generation -> STALE_ID
        const expStaleRes = await expClient.callTool('app_act', {
          action: 'toggle',
          path: expItemPath,
        });
        writeText(path.join(rawDir, 's3-explorer-neg-stale-gen.json'), expStaleRes.rawLine + '\n');
        ingestAction(expStaleRes.rawLine, 's3_explorer_neg_stale_gen', 'explorer.exe:synthetic-path-dir');

        const afterItemNode = expSnapAfter.structured.nodes.find(
          (n) => n.type === 'ListItem' && n.name === synthItemNode.name
        );
        const selectedInPostSnap = Array.isArray(afterItemNode?.state) && afterItemNode.state.includes('selected');
        const selectedInReceipt = expActRes.json?.state?.selected === true;
        const synthItemProbe = expProbe.result.items.find((it) => it.id === synthItemNode.id);

        push(
          'S3-EXPLORER-SYNTH-PATH',
          'Windows Explorer synthetic folder verified parent chain via independent probe, selected controlled ListItem via app_act path (harmless SelectionItem.Select), confirmed selected readback, and rejected stale generation',
          expProbe.result.found_count > 0 &&
            expProbe.result.exact_match_count === expProbe.result.found_count &&
            (!synthItemProbe || synthItemProbe.exact_match === true) &&
            !expActRes.isError &&
            expActRes.json?.ok === true &&
            expActRes.json?.used === 'selection' &&
            expActRes.json?.resolved?.candidate_count === 1 &&
            selectedInReceipt &&
            selectedInPostSnap &&
            expStaleRes.isError &&
            expStaleRes.json?.error === 'STALE_ID' &&
            expStaleRes.json?.resolved === null,
          {
            hwnd: expWin.hwnd,
            item_name: synthItemNode.name,
            item_depth: synthItemNode.depth,
            probe_match: `${expProbe.result.exact_match_count}/${expProbe.result.found_count}`,
            used: expActRes.json?.used,
            visited_nodes: expActRes.json?.resolved?.path_evidence?.visited_nodes,
            selected_in_receipt: selectedInReceipt,
            selected_in_post_snapshot: selectedInPostSnap,
            stale_error: expStaleRes.json?.error,
          }
        );

        Object.assign(explorerReport, {
          status: 'pass',
          synthetic_dir: synthDir,
          opened_hwnd: expTargetWin.hwnd,
          opened_hwnd_dec: expTargetWin.hwnd_dec,
          window: expWin,
          process_meta: getProcessInfoByPid(expWin.pid),
          screenshots: { before: expShotBefore, after: expShotAfter },
          independent_probe: expProbe.result,
          target_item: {
            name: synthItemNode.name,
            type: synthItemNode.type,
            depth: synthItemNode.depth,
            ancestor_path: synthItemNode.ancestor_path,
          },
          positive_action: {
            action: 'toggle',
            used: expActRes.json?.used,
            ok: expActRes.json?.ok === true,
            match_basis: expActRes.json?.resolved?.match_basis,
            candidate_count: expActRes.json?.resolved?.candidate_count,
            visited_nodes: expActRes.json?.resolved?.path_evidence?.visited_nodes,
            state_selected: selectedInReceipt,
          },
          independent_post_snapshot_readback: {
            item_name: afterItemNode?.name ?? null,
            state: afterItemNode?.state ?? null,
            selected: selectedInPostSnap,
          },
          negative_stale_generation: {
            error: expStaleRes.json?.error,
            resolved_is_null: expStaleRes.json?.resolved === null,
          },
        });
      }
    } finally {
      await expClient.close();
      if (expTargetWin) {
        closeWindowByHwnd(expTargetWin.hwnd_dec);
        const closeDeadline = Date.now() + 8000;
        while (Date.now() < closeDeadline) {
          if (!listExplorerWindows().some((w) => w.hwnd_dec === expTargetWin.hwnd_dec)) break;
          await sleep(250);
        }
      }
      try {
        fs.rmSync(synthRoot, { recursive: true, force: true });
      } catch {}
    }
  } finally {
    db.close();
  }

  // Reopen read-only to collect final SQLite stats
  const { db: roDb } = openKnowledgeDb(dbPath, { readonly: true });
  let dbStats;
  try {
    const rowCounts = {};
    for (const tbl of EXPECTED_TABLES_V3) {
      rowCounts[tbl] = roDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
    }
    const actionBreakdown = roDb
      .prepare(
        `SELECT ok, error_code, action_match_basis, COUNT(*) AS cnt
         FROM action_step
         GROUP BY ok, error_code, action_match_basis
         ORDER BY ok DESC, error_code, action_match_basis`
      )
      .all();
    dbStats = {
      path: dbPath,
      sha256: fileSha256(dbPath),
      size_bytes: fs.statSync(dbPath).size,
      schema_version: LATEST_SCHEMA_VERSION,
      row_counts: rowCounts,
      action_step_breakdown: actionBreakdown,
    };
  } finally {
    roDb.close();
  }

  const boundaries = {
    occlusion_and_virtualization: [
      'app_act path walks live UIA FindAllChildren edges rather than screen pixels, so occluded controls that remain present in the live UIA tree can be addressed without foreground takeover.',
      'Virtualized containers (Explorer Items View offscreen rows, Chromium/Electron virtual lists, collapsed/lazy DOM subtrees) do not expose unrealized children in live UIA trees; missing items return NOT_FOUND with zero side effects and cannot prove absence.',
    ],
    window_and_generation_scope: [
      'path selectors are strictly scoped to the active attached window (verified via live HWND/PID/Win32 IsWindow + optional path.window_hwnd) and active snapshot_generation / collector_instance_id.',
      'Reusing a learned structural path on a newly opened window requires attaching to the new window and binding its fresh snapshot_generation and window_hwnd.',
    ],
    path_evidence_and_ambiguity: [
      'Only completeness="complete" window-rooted ancestor chains with readable string names ("" allowed for confirmed unnamed, null rejected) and valid ControlTypes are accepted.',
      'Repeated siblings sharing identical complete ancestor_path and target criteria are strictly rejected as AMBIGUOUS_MATCH (no index bypass permitted with path).',
      'Mixing path with snapshot id or ordinary selector fields (type/name/name_contains/aid/automation_id/anchor/index) is strictly rejected as BAD_ARGS with zero-action receipts.',
    ],
  };

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect finalized on-disk artifacts inside resolvedOut ONLY (no mutable external paths!)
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
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  for (const sub of ['raw-captures', 'screenshots', 'probes', 'counts', 'fixtures']) {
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
    path_selector_schema_version: 'uia-path-selector-v1',
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: overallOk ? 'pass' : 'fail',
    reproducible_command: 'node knowledge/cli.mjs path-accept',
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
    scenario_1_controlled_fixture: fixtureReport,
    scenario_2_edge_local_page: edgeReport,
    scenario_3_explorer_synth_dir: explorerReport,
    boundaries,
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
