import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
import { linkCaptureCrossSession } from './cross-session.mjs';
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

const MDN_HTML_URL = 'https://developer.mozilla.org/en-US/docs/Web/HTML';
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
public static class ExpWinEnum {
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
[ExpWinEnum]::List() | ConvertTo-Json -Compress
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
public static class WinCloseHelper {
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    public const uint WM_CLOSE = 0x0010;
}
"@
$h = [IntPtr]${hwndDec}
if ([WinCloseHelper]::IsWindow($h)) {
    [void][WinCloseHelper]::PostMessage($h, [WinCloseHelper]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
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

function runIndependentParentChainProbe({ repoRoot, hwndDec, nodes, probeOutDir, tag, maxSamples = 8 }) {
  const probeScript = path.join(repoRoot, 'tests', 'verify-uia-parent-chain.ps1');
  assert(fs.existsSync(probeScript), `Missing probe script: ${probeScript}`);

  // Pick a diverse sample of complete nodes spanning depths (including deep & shallow & non-empty ancestor_path)
  const completeNodes = nodes.filter(
    (n) => n.ancestor_path_completeness === 'complete' && Array.isArray(n.ancestor_path) && n.runtime_id
  );
  const byDepth = new Map();
  for (const n of completeNodes) {
    const arr = byDepth.get(n.depth) || [];
    arr.push(n);
    byDepth.set(n.depth, arr);
  }
  const depths = [...byDepth.keys()].sort((a, b) => b - a); // prioritize deeper paths first!
  const selected = [];
  const pickedIds = new Set();
  let round = 0;
  while (selected.length < maxSamples && depths.length > 0) {
    let addedAny = false;
    for (const d of depths) {
      if (selected.length >= maxSamples) break;
      const bucket = byDepth.get(d);
      if (round < bucket.length) {
        const candidate = bucket[round];
        if (!pickedIds.has(candidate.id)) {
          pickedIds.add(candidate.id);
          selected.push({
            id: candidate.id,
            name: candidate.name ?? null,
            type: candidate.type ?? null,
            automation_id: candidate.automation_id ?? null,
            runtime_id: candidate.runtime_id ?? null,
            depth: candidate.depth,
            ancestor_path: candidate.ancestor_path,
          });
          addedAny = true;
        }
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

function summarizeAncestrySnapshot(snapRes) {
  const s = snapRes.structured;
  const cap = s.capture;
  const anc = s.ancestry || null;
  const nodes = s.nodes || [];
  let complete = 0;
  let partial = 0;
  let unknown = 0;
  const reasons = {};
  for (const n of nodes) {
    if (n.ancestor_path_completeness === 'complete') complete++;
    else if (n.ancestor_path_completeness === 'partial') partial++;
    else unknown++;
    if (n.ancestry_reason) {
      reasons[n.ancestry_reason] = (reasons[n.ancestry_reason] || 0) + 1;
    }
  }
  return {
    capture_id: cap.capture_id,
    snapshot_generation: cap.snapshot_generation,
    window: cap.window,
    emitted_nodes: nodes.length,
    max_depth: cap.counts.max_depth,
    truncated: cap.scope.truncated,
    unreadable: cap.counts.unreadable,
    elapsed_ms: cap.counts.elapsed_ms,
    ancestry_elapsed_ms: cap.counts.ancestry_elapsed_ms ?? null,
    ancestry_json_bytes: cap.counts.ancestry_json_bytes ?? null,
    response_json_bytes: cap.counts.response_json_bytes ?? Buffer.byteLength(JSON.stringify(s), 'utf8'),
    raw_rpc_bytes: Buffer.byteLength(snapRes.rawLine, 'utf8'),
    ancestor_records: anc?.counts?.ancestor_records ?? 0,
    filtered_ancestors: anc?.counts?.filtered_ancestors ?? 0,
    unnamed_ancestors: anc?.counts?.unnamed_ancestors ?? 0,
    offscreen_ancestors: anc?.counts?.offscreen_ancestors ?? 0,
    nodes_complete: complete,
    nodes_partial: partial,
    nodes_unknown: unknown,
    reasons,
    budget: anc?.budget ?? null,
    sample_paths: nodes.slice(0, 6).map((n) => ({
      id: n.id,
      type: n.type,
      name: n.name,
      automation_id: n.automation_id,
      depth: n.depth,
      completeness: n.ancestor_path_completeness,
      reason: n.ancestry_reason ?? null,
      ancestor_refs: n.ancestor_refs ?? [],
      ancestor_path: n.ancestor_path ?? null,
    })),
  };
}

function normalizeNodeForCompatCompare(n) {
  return {
    id: n.id,
    type: n.type,
    name: n.name,
    automation_id: n.automation_id,
    runtime_id: n.runtime_id,
    runtime_id_status: n.runtime_id_status,
    enabled: n.enabled,
    unreadable: n.unreadable,
    depth: n.depth,
    rect: n.rect,
    state: n.state ?? null,
  };
}

function stripSnapshotHeaderElapsed(text) {
  return String(text || '').replace(/elapsed_ms=\d+/, 'elapsed_ms=<X>');
}

function semanticAncestrySignature(snapStructured) {
  const ancMap = new Map((snapStructured.ancestry?.nodes || []).map((a) => [a.ref, a]));
  const items = snapStructured.nodes.map((n) => {
    const chain = (n.ancestor_refs || []).map((ref) => {
      const a = ancMap.get(ref);
      if (!a) return { missing: ref };
      return {
        depth: a.depth,
        is_window_root: a.is_window_root,
        type: a.type,
        type_status: a.type_status,
        name: a.name,
        name_status: a.name_status,
        automation_id: a.automation_id,
        automation_id_status: a.automation_id_status,
        is_offscreen: a.is_offscreen,
        filtered_out: a.filtered_out,
        edge_verified: a.edge_verified,
      };
    });
    return {
      key: JSON.stringify([n.type, n.name, n.automation_id, n.depth, n.ancestor_path]),
      type: n.type,
      name: n.name,
      automation_id: n.automation_id,
      depth: n.depth,
      completeness: n.ancestor_path_completeness,
      reason: n.ancestry_reason,
      ancestor_path: n.ancestor_path,
      chain,
    };
  });
  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return items;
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

export async function runAncestryAcceptance({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'uia-ancestry-v1'),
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
  const receiptDir = path.join(resolvedOut, 'receipts');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');
  for (const d of [rawDir, shotsDir, probesDir, receiptDir, frozenCollectorDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  // Freeze actual Release collector bytes inside outDir so manifest never depends on mutable external paths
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

  const collectorExe = buildInfo.exePath;
  const fixtureScript = path.join(repoRoot, 'tests', 'fixtures', 'ancestry-fixture.ps1');
  assert(fs.existsSync(fixtureScript), `Missing fixture: ${fixtureScript}`);

  const dbPath = path.join(resolvedOut, 'ancestry-accept.sqlite');
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const { db, migrationResult } = openKnowledgeDb(dbPath, {
    migrateIfEmpty: true,
    targetVersion: 3,
  });

  const assertions = [];
  const push = (id, desc, ok, details = {}) => {
    assertions.push({ id, desc, ...details, ok: Boolean(ok) });
    if (!ok) {
      throw new Error(`ANCESTRY_ACCEPT FAILED [${id}]: ${desc} (${JSON.stringify(details)})`);
    }
  };

  const scenario1Report = {};
  const scenario2Report = {};
  const scenario3Report = { edge_mdn: {}, explorer_synth: {} };
  const appKeyFixture = `pwsh.exe:${path.basename(fixtureScript)}`;

  try {
    push(
      'ANC-SCHEMA-COMPAT',
      'Knowledge DB migrates cleanly to existing v3 schema without breaking legacy tables/checksums',
      migrationResult.version === 3 && migrationResult.tables.length === EXPECTED_TABLES_V3.length,
      { version: migrationResult.version, table_count: migrationResult.tables.length }
    );

    // =========================================================================
    // SCENARIO 1: Controlled Real-Machine Tree (DFS vs BFS, Filtered/Unnamed/Offscreen,
    //             Two Same-Name Branches, Reopen Window, Negative Collector & Knowledge Cases)
    // =========================================================================
    let w1Fix = null;
    let w1Client = null;
    let w1DfsSnap = null;
    let w1BfsSnap = null;
    let w1FullSnap = null;
    let w1CaptureId = null;
    let w1DfsRawParsed = null;

    try {
      w1Fix = await startPowershellFixture(fixtureScript, ['-Title', 'OrcaUiaAncestryFixture']);
      w1Client = new McpClient(collectorExe);
      w1Client.start();
      await w1Client.initialize();

      const attachRes = await w1Client.callTool('app_attach', { pid: w1Fix.pid, preload_ms: 1200 });
      writeText(path.join(rawDir, 's1-w1-attach.json'), attachRes.rawLine + '\n');
      assert(!attachRes.isError, `S1 W1 app_attach failed: ${attachRes.text}`);

      const shotW1 = await w1Client.callTool('app_shot', {
        path: path.join(shotsDir, 's1-fixture-w1.png'),
        pid: w1Fix.pid,
      });
      writeText(path.join(rawDir, 's1-w1-shot.json'), shotW1.rawLine + '\n');
      assert(!shotW1.isError && fs.existsSync(path.join(shotsDir, 's1-fixture-w1.png')), 'S1 W1 shot failed');

      // 1a. DFS snapshot with include_ancestry: true (default interactive_only: true)
      w1DfsSnap = await w1Client.callTool('app_snapshot', { include_ancestry: true });
      writeText(path.join(rawDir, 's1-w1-dfs-ancestry.json'), w1DfsSnap.rawLine + '\n');
      assert(!w1DfsSnap.isError, `S1 W1 DFS snapshot failed: ${w1DfsSnap.text}`);
      w1CaptureId = w1DfsSnap.structured.capture.capture_id;
      w1DfsRawParsed = JSON.parse(w1DfsSnap.rawLine);

      // 1b. BFS snapshot on the exact same window with include_ancestry: true
      w1BfsSnap = await w1Client.callTool('app_snapshot', { include_ancestry: true, breadth_first: true });
      writeText(path.join(rawDir, 's1-w1-bfs-ancestry.json'), w1BfsSnap.rawLine + '\n');
      assert(!w1BfsSnap.isError, `S1 W1 BFS snapshot failed: ${w1BfsSnap.text}`);

      // 1c. interactive_only: false with include_ancestry: true
      w1FullSnap = await w1Client.callTool('app_snapshot', { include_ancestry: true, interactive_only: false });
      writeText(path.join(rawDir, 's1-w1-interactive-false-ancestry.json'), w1FullSnap.rawLine + '\n');
      assert(!w1FullSnap.isError, `S1 W1 interactive_only=false failed: ${w1FullSnap.text}`);

      // Verify exact known topology on DFS snapshot
      const dfsNodes = w1DfsSnap.structured.nodes;
      const dfsAncTable = w1DfsSnap.structured.ancestry.nodes;
      const ancByRef = new Map(dfsAncTable.map((a) => [a.ref, a]));

      const rootDirect = dfsNodes.find((n) => n.name === 'RootDirectBtn');
      const sharedNodes = dfsNodes.filter((n) => n.name === 'SharedAction');
      const childUnderOff = dfsNodes.find((n) => n.name === 'ChildUnderOffscreen');
      const dupSiblings = dfsNodes.filter((n) => n.name === 'DuplicateSibling');
      const deepLeaf = dfsNodes.find((n) => n.name === 'DeepLeafBtn');

      const expectedAlphaPath = JSON.stringify([
        ['branchAlphaGroup', 'BranchAlpha', 'Group'],
        [null, '', 'Pane'],
      ]);
      const expectedBetaPath = JSON.stringify([
        ['branchBetaGroup', 'BranchBeta', 'Group'],
        [null, '', 'Pane'],
      ]);
      const expectedOffscreenPath = JSON.stringify([['offscreenAncestorGroup', 'OffscreenAncestor', 'Group']]);
      const expectedDeepPath = JSON.stringify([
        ['deepLevel1', 'DeepLevel1', 'Group'],
        ['deepLevel2', 'DeepLevel2', 'Group'],
        ['deepLevel3', 'DeepLevel3', 'Group'],
      ]);

      const alphaNode = sharedNodes.find((n) => JSON.stringify(n.ancestor_path) === expectedAlphaPath);
      const betaNode = sharedNodes.find((n) => JSON.stringify(n.ancestor_path) === expectedBetaPath);
      const offscreenAncestorEntry = dfsAncTable.find((a) => a.automation_id === 'offscreenAncestorGroup');
      const unnamedPaneEntries = dfsAncTable.filter(
        (a) => a.type === 'Pane' && a.name === '' && a.name_status === 'ok'
      );
      const filteredAncestors = dfsAncTable.filter((a) => a.filtered_out === true);
      const noFilteredHasEn = filteredAncestors.every(
        (a) => a.emitted_id === null && !/^e\d+/.test(a.ref)
      );

      push(
        'S1-KNOWN-TOPOLOGY',
        'Known fixture topology matches named/unnamed/filtered/offscreen ancestors and never assigns eN to filtered ancestors',
        Boolean(rootDirect) &&
          rootDirect.depth === 0 &&
          JSON.stringify(rootDirect.ancestor_path) === '[]' &&
          JSON.stringify(rootDirect.ancestor_refs) === '["a0"]' &&
          rootDirect.ancestor_path_completeness === 'complete' &&
          sharedNodes.length === 2 &&
          Boolean(alphaNode) &&
          Boolean(betaNode) &&
          alphaNode.ancestor_path_completeness === 'complete' &&
          betaNode.ancestor_path_completeness === 'complete' &&
          Boolean(childUnderOff) &&
          JSON.stringify(childUnderOff.ancestor_path) === expectedOffscreenPath &&
          childUnderOff.ancestor_path_completeness === 'complete' &&
          Boolean(offscreenAncestorEntry) &&
          offscreenAncestorEntry.is_offscreen === true &&
          offscreenAncestorEntry.filtered_out === true &&
          offscreenAncestorEntry.emitted_id === null &&
          unnamedPaneEntries.length >= 2 &&
          dupSiblings.length === 2 &&
          JSON.stringify(dupSiblings[0].ancestor_path) === JSON.stringify(dupSiblings[1].ancestor_path) &&
          Boolean(deepLeaf) &&
          JSON.stringify(deepLeaf.ancestor_path) === expectedDeepPath &&
          deepLeaf.ancestor_path_completeness === 'complete' &&
          filteredAncestors.length >= 8 &&
          noFilteredHasEn &&
          ancByRef.get('a0')?.is_window_root === true,
        {
          emitted_nodes: dfsNodes.length,
          ancestor_records: dfsAncTable.length,
          filtered_ancestors: filteredAncestors.length,
          unnamed_panes: unnamedPaneEntries.length,
          offscreen_ancestor_preserved: Boolean(offscreenAncestorEntry?.is_offscreen),
          no_filtered_has_eN: noFilteredHasEn,
        }
      );

      // Verify DFS vs BFS exact ancestry equivalence
      const dfsSig = semanticAncestrySignature(w1DfsSnap.structured);
      const bfsSig = semanticAncestrySignature(w1BfsSnap.structured);
      const dfsBfsMatch = JSON.stringify(dfsSig) === JSON.stringify(bfsSig);
      push(
        'S1-DFS-BFS-CONSISTENT',
        'DFS and BFS produce identical semantic ancestor chains and ancestor_paths on the same window',
        dfsBfsMatch && dfsSig.length === bfsSig.length && dfsSig.length >= 7,
        { dfs_node_count: dfsSig.length, bfs_node_count: bfsSig.length, identical: dfsBfsMatch }
      );

      // Independent UIA parent-chain check on W1 fixture
      const w1Probe = runIndependentParentChainProbe({
        repoRoot,
        hwndDec: w1DfsSnap.structured.capture.window.hwnd_dec,
        nodes: dfsNodes,
        probeOutDir: probesDir,
        tag: 's1-fixture-w1',
        maxSamples: 8,
      });
      push(
        'S1-INDEPENDENT-UIA-PROBE',
        'Independent UIAutomationClient parent-chain walk matches 100% of all independently locatable fixture nodes (>=7)',
        w1Probe.result.found_count >= 7 &&
          w1Probe.result.exact_match_count === w1Probe.result.found_count,
        {
          sampled: w1Probe.result.sampled_count,
          found: w1Probe.result.found_count,
          exact_match: w1Probe.result.exact_match_count,
        }
      );

      // Negative 1: Depth budget exceeded (ancestry_max_depth: 2)
      const depthBudgetSnap = await w1Client.callTool('app_snapshot', {
        include_ancestry: true,
        ancestry_max_depth: 2,
      });
      writeText(path.join(rawDir, 's1-neg-depth-budget.json'), depthBudgetSnap.rawLine + '\n');
      const depthDeepNode = depthBudgetSnap.structured.nodes.find((n) => n.name === 'DeepLeafBtn');
      const depthShallowNode = depthBudgetSnap.structured.nodes.find((n) => n.name === 'RootDirectBtn');
      push(
        'S1-NEG-DEPTH-BUDGET',
        'ancestry_max_depth=2 marks deep leaf partial with ancestry_depth_budget_exceeded while keeping scope.truncated=false and shallow nodes complete',
        !depthBudgetSnap.isError &&
          depthBudgetSnap.structured.capture.scope.truncated === false &&
          depthBudgetSnap.structured.capture.scope.ancestry_depth_budget_exceeded === true &&
          depthShallowNode?.ancestor_path_completeness === 'complete' &&
          depthDeepNode?.ancestor_path_completeness === 'partial' &&
          depthDeepNode?.ancestry_reason === 'ancestry_depth_budget_exceeded',
        {
          scope_truncated: depthBudgetSnap.structured.capture.scope.truncated,
          depth_exceeded: depthBudgetSnap.structured.capture.scope.ancestry_depth_budget_exceeded,
          deep_leaf_comp: depthDeepNode?.ancestor_path_completeness,
          deep_leaf_reason: depthDeepNode?.ancestry_reason,
          shallow_comp: depthShallowNode?.ancestor_path_completeness,
        }
      );

      // Negative 2: Byte budget exceeded (ancestry_max_bytes: 512)
      const byteBudgetSnap = await w1Client.callTool('app_snapshot', {
        include_ancestry: true,
        ancestry_max_bytes: 512,
      });
      writeText(path.join(rawDir, 's1-neg-byte-budget.json'), byteBudgetSnap.rawLine + '\n');
      const byteUnknownNodes = byteBudgetSnap.structured.nodes.filter(
        (n) =>
          n.ancestor_path_completeness === 'unknown' &&
          n.ancestry_reason === 'ancestry_byte_budget_exceeded'
      );
      push(
        'S1-NEG-BYTE-BUDGET',
        'ancestry_max_bytes=512 marks over-budget nodes unknown with ancestry_byte_budget_exceeded without changing emitted node set or scope.truncated',
        !byteBudgetSnap.isError &&
          byteBudgetSnap.structured.nodes.length === dfsNodes.length &&
          byteBudgetSnap.structured.capture.scope.truncated === false &&
          byteBudgetSnap.structured.capture.scope.ancestry_byte_budget_exceeded === true &&
          byteUnknownNodes.length > 0,
        {
          emitted_nodes: byteBudgetSnap.structured.nodes.length,
          expected_nodes: dfsNodes.length,
          unknown_by_byte_budget: byteUnknownNodes.length,
          scope_truncated: byteBudgetSnap.structured.capture.scope.truncated,
        }
      );

      // Negative 3: Non-full-snapshot rejection (since, app_events, app_act)
      const subRes = await w1Client.callTool('app_events', {
        action: 'subscribe',
        window: { pid: w1Fix.pid },
        debounce_ms: 50,
        lease_s: 60,
      });
      assert(!subRes.isError, `Subscribe failed: ${subRes.text}`);
      const subId = subRes.json.subscription_id;
      const cursor = subRes.json.cursor;

      const sinceWithAnc = await w1Client.callTool('app_snapshot', {
        since: cursor,
        include_ancestry: true,
      });
      writeText(path.join(rawDir, 's1-neg-since-ancestry.json'), sinceWithAnc.rawLine + '\n');

      const sinceNormal = await w1Client.callTool('app_snapshot', { since: cursor });
      writeText(path.join(rawDir, 's1-since-normal.json'), sinceNormal.rawLine + '\n');

      const eventsWithAnc = await w1Client.callTool('app_events', {
        action: 'poll',
        since: cursor,
        include_ancestry: true,
      });
      writeText(path.join(rawDir, 's1-neg-events-ancestry.json'), eventsWithAnc.rawLine + '\n');

      const actWithAnc = await w1Client.callTool('app_act', {
        action: 'click',
        target: { type: 'Button', aid: 'rootDirectAid' },
        include_ancestry: true,
      });
      writeText(path.join(rawDir, 's1-neg-act-ancestry.json'), actWithAnc.rawLine + '\n');

      await w1Client.callTool('app_events', { action: 'unsubscribe', subscription_id: subId });

      push(
        'S1-NEG-NON-FULL-SNAPSHOT-REJECT',
        'app_snapshot(since), app_events, and app_act reject include_ancestry=true with BAD_ARGS and mark scope ancestry_included=false',
        sinceWithAnc.isError &&
          sinceWithAnc.json?.error === 'BAD_ARGS' &&
          eventsWithAnc.isError &&
          eventsWithAnc.json?.error === 'BAD_ARGS' &&
          actWithAnc.isError &&
          actWithAnc.json?.error === 'BAD_ARGS' &&
          !sinceNormal.isError &&
          sinceNormal.structured?.capture?.scope?.ancestry_included === false &&
          sinceNormal.structured?.capture?.scope?.ancestry_supported === false,
        {
          since_error: sinceWithAnc.json?.error,
          events_error: eventsWithAnc.json?.error,
          act_error: actWithAnc.json?.error,
          since_scope_ancestry_included: sinceNormal.structured?.capture?.scope?.ancestry_included,
        }
      );

      // Negative 4: Real collector unreadable ancestor name injection
      const unreadClient = new McpClient(collectorExe, {
        env: { ORCA_UIA_TEST_INJECT_ANCESTOR_NAME_FAIL_AID: 'deepLevel2' },
      });
      unreadClient.start();
      let unreadSnap = null;
      try {
        await unreadClient.initialize();
        await unreadClient.callTool('app_attach', { pid: w1Fix.pid, preload_ms: 800 });
        unreadSnap = await unreadClient.callTool('app_snapshot', { include_ancestry: true });
        writeText(path.join(rawDir, 's1-neg-unreadable-ancestor.json'), unreadSnap.rawLine + '\n');
      } finally {
        await unreadClient.close();
      }
      const unreadAnc = unreadSnap.structured.ancestry.nodes.find((a) => a.automation_id === 'deepLevel2');
      const unreadLeaf = unreadSnap.structured.nodes.find((n) => n.name === 'DeepLeafBtn');
      const ingUnread = ingestMcpResponse(db, {
        input: unreadSnap.rawLine,
        applicationKey: appKeyFixture,
        pinned: true,
        receiptDir,
      });
      assert(ingUnread.ok, 'Unreadable snapshot ingest failed');
      const linkUnread = linkCaptureCrossSession(db, { captureId: ingUnread.captureId });
      const unreadMatchRow = db
        .prepare(
          `SELECT o.ancestor_path_completeness, m.match_status, m.match_basis, m.unlinked_reason
           FROM observation o
           JOIN object_identity_match m ON m.capture_id = o.capture_id AND m.ordinal = o.ordinal
           WHERE o.capture_id = ? AND o.name = 'DeepLeafBtn'`
        )
        .get(ingUnread.captureId);

      push(
        'S1-NEG-UNREADABLE-ANCESTOR',
        'Unreadable ancestor name emits name=null, name_status=unreadable, degrades child to partial (ancestor_field_unreadable), and prevents name_ancestor_path binding',
        unreadAnc?.name === null &&
          unreadAnc?.name_status === 'unreadable' &&
          unreadLeaf?.ancestor_path_completeness === 'partial' &&
          unreadLeaf?.ancestry_reason === 'ancestor_field_unreadable' &&
          unreadMatchRow?.ancestor_path_completeness === 'partial' &&
          unreadMatchRow?.match_status !== 'linked',
        { unreadAnc, unreadLeaf: { comp: unreadLeaf?.ancestor_path_completeness, reason: unreadLeaf?.ancestry_reason }, unreadMatchRow, linkUnread }
      );

      // Negative 5: Real collector broken parent chain injection
      const brokenClient = new McpClient(collectorExe, {
        env: { ORCA_UIA_TEST_INJECT_ANCESTOR_BROKEN_AID: 'deepLevel2' },
      });
      brokenClient.start();
      let brokenSnap = null;
      try {
        await brokenClient.initialize();
        await brokenClient.callTool('app_attach', { pid: w1Fix.pid, preload_ms: 800 });
        brokenSnap = await brokenClient.callTool('app_snapshot', { include_ancestry: true });
        writeText(path.join(rawDir, 's1-neg-broken-chain.json'), brokenSnap.rawLine + '\n');
      } finally {
        await brokenClient.close();
      }
      const brokenLeaf = brokenSnap.structured.nodes.find((n) => n.name === 'DeepLeafBtn');
      const ingBroken = ingestMcpResponse(db, {
        input: brokenSnap.rawLine,
        applicationKey: appKeyFixture,
        pinned: true,
        receiptDir,
      });
      assert(ingBroken.ok, 'Broken chain snapshot ingest failed');
      linkCaptureCrossSession(db, { captureId: ingBroken.captureId });
      const brokenMatchRow = db
        .prepare(
          `SELECT o.ancestor_path_completeness, m.match_status, m.unlinked_reason
           FROM observation o
           JOIN object_identity_match m ON m.capture_id = o.capture_id AND m.ordinal = o.ordinal
           WHERE o.capture_id = ? AND o.name = 'DeepLeafBtn'`
        )
        .get(ingBroken.captureId);

      push(
        'S1-NEG-BROKEN-CHAIN',
        'Broken parent edge marks descendant partial with broken_parent_chain and prevents name_ancestor_path binding',
        brokenLeaf?.ancestor_path_completeness === 'partial' &&
          brokenLeaf?.ancestry_reason === 'broken_parent_chain' &&
          brokenMatchRow?.ancestor_path_completeness === 'partial' &&
          brokenMatchRow?.match_status !== 'linked',
        { brokenLeaf: { comp: brokenLeaf?.ancestor_path_completeness, reason: brokenLeaf?.ancestry_reason }, brokenMatchRow }
      );

      // Ingest W1 clean DFS snapshot + depth-budget snapshot into main SQLite
      const ingW1 = ingestMcpResponse(db, {
        input: w1DfsSnap.rawLine,
        applicationKey: appKeyFixture,
        pinned: true,
        receiptDir,
      });
      assert(ingW1.ok, 'S1 W1 DFS ingest failed');
      const linkW1 = linkCaptureCrossSession(db, { captureId: ingW1.captureId });

      const ingDepth = ingestMcpResponse(db, {
        input: depthBudgetSnap.rawLine,
        applicationKey: appKeyFixture,
        pinned: true,
        receiptDir,
      });
      assert(ingDepth.ok, 'S1 depth budget ingest failed');
      linkCaptureCrossSession(db, { captureId: ingDepth.captureId });
      const depthLeafDb = db
        .prepare(
          `SELECT o.ancestor_path_completeness, m.match_status, m.unlinked_reason
           FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='DeepLeafBtn'`
        )
        .get(ingDepth.captureId);
      assert(depthLeafDb?.match_status !== 'linked', 'Depth-budget partial node must not auto-bind');

      scenario1Report.window1 = {
        summary: summarizeAncestrySnapshot(w1DfsSnap),
        bfs_summary: summarizeAncestrySnapshot(w1BfsSnap),
        independent_probe: w1Probe.result,
        cross_session_link: linkW1,
      };
    } finally {
      await cleanupFixture(w1Fix, w1Client);
    }

    await sleep(300);

    // Window 2 (Reopened independent process & HWND)
    let w2Fix = null;
    let w2Client = null;
    let w2CaptureId = null;
    try {
      w2Fix = await startPowershellFixture(fixtureScript, ['-Title', 'OrcaUiaAncestryFixture']);
      w2Client = new McpClient(collectorExe);
      w2Client.start();
      await w2Client.initialize();

      const att2 = await w2Client.callTool('app_attach', { pid: w2Fix.pid, preload_ms: 1200 });
      writeText(path.join(rawDir, 's1-w2-attach.json'), att2.rawLine + '\n');
      assert(!att2.isError, `S1 W2 attach failed: ${att2.text}`);

      const shotW2 = await w2Client.callTool('app_shot', {
        path: path.join(shotsDir, 's1-fixture-w2.png'),
        pid: w2Fix.pid,
      });
      writeText(path.join(rawDir, 's1-w2-shot.json'), shotW2.rawLine + '\n');

      const w2Snap = await w2Client.callTool('app_snapshot', { include_ancestry: true });
      writeText(path.join(rawDir, 's1-w2-dfs-ancestry.json'), w2Snap.rawLine + '\n');
      assert(!w2Snap.isError, `S1 W2 snapshot failed: ${w2Snap.text}`);
      w2CaptureId = w2Snap.structured.capture.capture_id;

      const ingW2 = ingestMcpResponse(db, {
        input: w2Snap.rawLine,
        applicationKey: appKeyFixture,
        pinned: true,
        receiptDir,
      });
      assert(ingW2.ok, 'S1 W2 ingest failed');
      const linkW2 = linkCaptureCrossSession(db, { captureId: w2CaptureId });

      // Query cross-session entity reuse for the two same-name branches + offscreen child + deep leaf + ambiguous rejection!
      const sharedW1 = db
        .prepare(
          `SELECT o.ancestor_path_json, m.entity_id, m.match_status, m.match_basis
           FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='SharedAction' ORDER BY o.ancestor_path_json`
        )
        .all(w1CaptureId);
      const sharedW2 = db
        .prepare(
          `SELECT o.ancestor_path_json, m.entity_id, m.match_status, m.match_basis
           FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='SharedAction' ORDER BY o.ancestor_path_json`
        )
        .all(w2CaptureId);
      const ambigW2 = db
        .prepare(
          `SELECT m.match_status, m.match_basis, m.unlinked_reason, m.candidate_count
           FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='DuplicateSibling'`
        )
        .all(w2CaptureId);
      const offW1 = db
        .prepare(
          `SELECT m.entity_id, m.match_basis FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='ChildUnderOffscreen'`
        )
        .get(w1CaptureId);
      const offW2 = db
        .prepare(
          `SELECT m.entity_id, m.match_basis FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
           WHERE o.capture_id=? AND o.name='ChildUnderOffscreen'`
        )
        .get(w2CaptureId);

      const twoDistinctAndReused =
        sharedW1.length === 2 &&
        sharedW2.length === 2 &&
        sharedW1[0].match_status === 'linked' &&
        sharedW1[1].match_status === 'linked' &&
        sharedW1[0].match_basis === 'name_ancestor_path' &&
        sharedW1[1].match_basis === 'name_ancestor_path' &&
        sharedW1[0].entity_id !== sharedW1[1].entity_id &&
        sharedW1[0].entity_id === sharedW2[0].entity_id &&
        sharedW1[1].entity_id === sharedW2[1].entity_id;

      const ambigRejected =
        ambigW2.length === 2 &&
        ambigW2.every(
          (r) =>
            r.match_status === 'ambiguous' &&
            r.unlinked_reason === 'multiple_candidates_name_ancestor_path' &&
            r.candidate_count === 2
        );

      const offscreenReused =
        Boolean(offW1?.entity_id) &&
        offW1.match_basis === 'name_ancestor_path' &&
        offW1.entity_id === offW2?.entity_id;

      push(
        'S1-REOPEN-DISAMBIGUATION-AND-AMBIGUITY-REJECT',
        'Two same-name branches uniquely disambiguate via complete ancestor_path across reopened windows (distinct entity_ids reused), offscreen child reuses entity_id, and identical siblings are rejected as ambiguous',
        twoDistinctAndReused && ambigRejected && offscreenReused,
        {
          w1_hwnd: scenario1Report.window1.summary.window.hwnd,
          w2_hwnd: w2Snap.structured.capture.window.hwnd,
          shared_w1: sharedW1,
          shared_w2: sharedW2,
          offscreen_child_entity_reused: offscreenReused,
          ambiguous_siblings_w2: ambigW2,
          w2_reused_entity_count: linkW2.reusedEntityCount,
        }
      );

      scenario1Report.window2 = {
        summary: summarizeAncestrySnapshot(w2Snap),
        cross_session_link: linkW2,
        reopen_shared_branch_entities: {
          branch_alpha_entity_id: sharedW1[0]?.entity_id,
          branch_beta_entity_id: sharedW1[1]?.entity_id,
          reused_across_reopen: twoDistinctAndReused,
          ambiguous_siblings_rejected: ambigRejected,
        },
      };
    } finally {
      await cleanupFixture(w2Fix, w2Client);
    }

    // Knowledge-layer tamper/negative verification using cloned real W1 JSON
    const cloneRealWithCap = (newCapId) => {
      const cloned = JSON.parse(JSON.stringify(w1DfsRawParsed));
      const sc = cloned.result.structuredContent;
      sc.capture.capture_id = newCapId;
      sc.ancestry.capture_id = newCapId;
      // Clear runtime_id so intra-window identity exercises Level 3 name_ancestor_path directly!
      for (const n of sc.nodes) {
        n.runtime_id = null;
        n.runtime_id_status = 'missing';
      }
      return cloned;
    };

    // Neg-K1: Cross-capture_id reference
    const tamperCrossCap = cloneRealWithCap('cap_tamper_cross_cap_001');
    tamperCrossCap.result.structuredContent.ancestry.capture_id = 'cap_foreign_other_999';
    const ingCrossCap = ingestMcpResponse(db, {
      input: tamperCrossCap,
      applicationKey: appKeyFixture,
      receiptDir,
    });
    const linkCrossCap = linkCaptureCrossSession(db, { captureId: 'cap_tamper_cross_cap_001' });
    const crossCapNamePathBound = db
      .prepare("SELECT COUNT(*) AS cnt FROM object_observation WHERE capture_id=? AND match_basis='name_ancestor_path'")
      .get('cap_tamper_cross_cap_001').cnt;
    const crossCapCsNamePathLinked = db
      .prepare("SELECT COUNT(*) AS cnt FROM persistent_object_link WHERE capture_id=? AND match_basis='name_ancestor_path'")
      .get('cap_tamper_cross_cap_001').cnt;

    // Neg-K2: Self-loop / cycle in parent_ref
    const tamperCycle = cloneRealWithCap('cap_tamper_cycle_002');
    const alphaRef = tamperCycle.result.structuredContent.ancestry.nodes.find(
      (a) => a.automation_id === 'branchAlphaGroup'
    );
    alphaRef.parent_ref = alphaRef.ref; // self-loop!
    const ingCycle = ingestMcpResponse(db, {
      input: tamperCycle,
      applicationKey: appKeyFixture,
      receiptDir,
    });
    const linkCycle = linkCaptureCrossSession(db, { captureId: 'cap_tamper_cycle_002' });
    const cycleObs = db
      .prepare(
        `SELECT o.ancestor_path_completeness, o.unmatched, o.unmatched_reason, m.match_status, m.unlinked_reason
         FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
         WHERE o.capture_id='cap_tamper_cycle_002' AND o.name='SharedAction'`
      )
      .all();

    // Neg-K3: Claimed complete but incomplete data (root_not_reached + unreadable name)
    const tamperPseudoComplete = cloneRealWithCap('cap_tamper_pseudo_complete_003');
    const scPseudo = tamperPseudoComplete.result.structuredContent;
    const pseudoShared = scPseudo.nodes.filter((n) => n.name === 'SharedAction');
    // First SharedAction: remove window root "a0" from ancestor_refs while still claiming complete!
    pseudoShared[0].ancestor_refs = pseudoShared[0].ancestor_refs.slice(1);
    // Second SharedAction: corrupt its ancestor name to null/unreadable while still claiming complete!
    const betaAnc = scPseudo.ancestry.nodes.find((a) => a.automation_id === 'branchBetaGroup');
    betaAnc.name = null;
    betaAnc.name_status = 'unreadable';
    const ingPseudo = ingestMcpResponse(db, {
      input: tamperPseudoComplete,
      applicationKey: appKeyFixture,
      receiptDir,
    });
    const linkPseudo = linkCaptureCrossSession(db, { captureId: 'cap_tamper_pseudo_complete_003' });
    const pseudoObs = db
      .prepare(
        `SELECT o.ancestor_path_completeness, o.unmatched, o.unmatched_reason, m.match_status, m.unlinked_reason
         FROM observation o JOIN object_identity_match m ON m.capture_id=o.capture_id AND m.ordinal=o.ordinal
         WHERE o.capture_id='cap_tamper_pseudo_complete_003' AND o.name='SharedAction'`
      )
      .all();

    // Neg-K4: Incompatible ancestry schema_version
    const tamperVer = cloneRealWithCap('cap_tamper_schema_ver_004');
    tamperVer.result.structuredContent.ancestry.schema_version = 'uia-ancestry-v99';
    const ingVer = ingestMcpResponse(db, {
      input: tamperVer,
      applicationKey: appKeyFixture,
      receiptDir,
    });
    const verBound = db
      .prepare("SELECT COUNT(*) AS cnt FROM object_observation WHERE capture_id=? AND match_basis='name_ancestor_path'")
      .get('cap_tamper_schema_ver_004').cnt;

    // Pos-K5: Intra-window Level 3 name_ancestor_path unique binding + ambiguity rejection (no runtime_id/automation_id)
    const cleanNoRid = cloneRealWithCap('cap_clean_intra_window_l3_005');
    const ingCleanL3 = ingestMcpResponse(db, {
      input: cleanNoRid,
      applicationKey: appKeyFixture,
      receiptDir,
    });
    const l3SharedBound = db
      .prepare(
        `SELECT o.name, o.ancestor_path_json, oo.object_id, oo.match_basis
         FROM observation o JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal
         WHERE o.capture_id='cap_clean_intra_window_l3_005' AND o.name='SharedAction'`
      )
      .all();
    const l3AmbigObs = db
      .prepare(
        `SELECT match_status, unmatched, unmatched_reason
         FROM observation WHERE capture_id='cap_clean_intra_window_l3_005' AND name='DuplicateSibling'`
      )
      .all();

    push(
      'S1-KNOWLEDGE-INTEGRITY-GUARDS',
      'Knowledge layer rejects cross-capture ref, self-loop cycle, pseudo-complete (root_not_reached / unreadable name), incompatible schema_version, and intra-window ambiguity while binding unique Level 3 name_ancestor_path',
      ingCrossCap.ancestryVerification.rejectedCount === w1DfsRawParsed.result.structuredContent.nodes.length &&
        crossCapNamePathBound === 0 &&
        crossCapCsNamePathLinked === 0 &&
        Boolean(ingCrossCap.ancestryAnomalyReceiptPath) &&
        ingCycle.ancestryVerification.anomalies.some((a) => a.reason === 'cycle_detected') &&
        cycleObs.some((r) => r.ancestor_path_completeness === 'unknown' && r.match_status === 'rejected') &&
        ingPseudo.ancestryVerification.anomalies.some((a) => a.reason === 'root_not_reached') &&
        ingPseudo.ancestryVerification.anomalies.some((a) => a.reason === 'ancestor_field_unreadable') &&
        pseudoObs.every((r) => r.ancestor_path_completeness !== 'complete' && r.match_status !== 'linked') &&
        ingVer.ancestryVerification.tableErrors.some((e) => e.startsWith('unsupported_ancestry_schema_version')) &&
        verBound === 0 &&
        l3SharedBound.length === 2 &&
        l3SharedBound[0].object_id !== l3SharedBound[1].object_id &&
        l3SharedBound.every((r) => r.match_basis === 'name_ancestor_path') &&
        l3AmbigObs.length === 2 &&
        l3AmbigObs.every((r) => r.match_status === 'ambiguous' && r.unmatched_reason === 'multiple_candidates_name_ancestor_path'),
      {
        cross_capture_rejected: ingCrossCap.ancestryVerification.rejectedCount,
        cross_capture_receipt: ingCrossCap.ancestryAnomalyReceiptPath,
        cycle_anomalies: ingCycle.ancestryVerification.anomalies,
        pseudo_complete_anomalies: ingPseudo.ancestryVerification.anomalies,
        schema_ver_errors: ingVer.ancestryVerification.tableErrors,
        intra_window_l3_bound: l3SharedBound.length,
        intra_window_l3_ambiguous_rejected: l3AmbigObs.length,
        link_cross_cap_unlinked: linkCrossCap.unlinkedCount,
        link_cycle_unlinked: linkCycle.unlinkedCount,
        link_pseudo_unlinked: linkPseudo.unlinkedCount,
      }
    );

    scenario1Report.negative_cases = {
      depth_budget_verified: true,
      byte_budget_verified: true,
      non_full_snapshot_rejected: true,
      unreadable_ancestor_verified: true,
      broken_chain_verified: true,
      cross_capture_ref_rejected: true,
      cycle_rejected: true,
      pseudo_complete_rejected: true,
      schema_version_incompatible_rejected: true,
      intra_window_and_cross_session_ambiguity_rejected: true,
    };

    // =========================================================================
    // SCENARIO 2: Default Compatibility & Overhead Comparison (On-Disk Readback)
    // =========================================================================
    let s2Fix = null;
    let s2Client = null;
    try {
      s2Fix = await startPowershellFixture(fixtureScript, ['-Title', 'OrcaUiaAncestryCompatFixture']);
      s2Client = new McpClient(collectorExe);
      s2Client.start();
      await s2Client.initialize();

      const attS2 = await s2Client.callTool('app_attach', { pid: s2Fix.pid, preload_ms: 1200 });
      writeText(path.join(rawDir, 's2-attach.json'), attS2.rawLine + '\n');
      assert(!attS2.isError, `S2 attach failed: ${attS2.text}`);

      const runsOmit = [];
      const runsFalse = [];
      const runsTrue = [];
      for (let r = 1; r <= 3; r++) {
        const resOmit = await s2Client.callTool('app_snapshot', {});
        const pOmit = path.join(rawDir, `s2-r${r}-omit.json`);
        writeText(pOmit, resOmit.rawLine + '\n');
        runsOmit.push({ path: pOmit, res: resOmit });

        const resFalse = await s2Client.callTool('app_snapshot', { include_ancestry: false });
        const pFalse = path.join(rawDir, `s2-r${r}-false.json`);
        writeText(pFalse, resFalse.rawLine + '\n');
        runsFalse.push({ path: pFalse, res: resFalse });

        const resTrue = await s2Client.callTool('app_snapshot', { include_ancestry: true });
        const pTrue = path.join(rawDir, `s2-r${r}-true.json`);
        writeText(pTrue, resTrue.rawLine + '\n');
        runsTrue.push({ path: pTrue, res: resTrue });
      }

      // Real on-disk readback structural comparison (Round 1)
      const diskOmitRaw = fs.readFileSync(runsOmit[0].path, 'utf8');
      const diskFalseRaw = fs.readFileSync(runsFalse[0].path, 'utf8');
      const diskTrueRaw = fs.readFileSync(runsTrue[0].path, 'utf8');

      const diskOmit = JSON.parse(diskOmitRaw);
      const diskFalse = JSON.parse(diskFalseRaw);
      const diskTrue = JSON.parse(diskTrueRaw);

      const scOmit = diskOmit.result.structuredContent;
      const scFalse = diskFalse.result.structuredContent;
      const scTrue = diskTrue.result.structuredContent;

      const omitTextNorm = stripSnapshotHeaderElapsed(diskOmit.result.content[0].text);
      const falseTextNorm = stripSnapshotHeaderElapsed(diskFalse.result.content[0].text);
      const trueTextNorm = stripSnapshotHeaderElapsed(diskTrue.result.content[0].text);

      const omitNodesNorm = scOmit.nodes.map(normalizeNodeForCompatCompare);
      const falseNodesNorm = scFalse.nodes.map(normalizeNodeForCompatCompare);
      const trueNodesNorm = scTrue.nodes.map(normalizeNodeForCompatCompare);

      const omitHasNoAncestry =
        !('ancestry' in scOmit) &&
        scOmit.nodes.every((n) => !('ancestor_refs' in n) && !('parent_ref' in n) && !('ancestor_path' in n));
      const falseHasNoAncestry =
        !('ancestry' in scFalse) &&
        scFalse.nodes.every((n) => !('ancestor_refs' in n) && !('parent_ref' in n) && !('ancestor_path' in n));

      // Verify ID generation scoping still enforced after include_ancestry=true snapshot
      const staleFromOmitQid = scOmit.nodes.find((n) => n.name === 'RootDirectBtn').qualified_id;
      const staleAct = await s2Client.callTool('app_act', { action: 'click', id: staleFromOmitQid });
      writeText(path.join(rawDir, 's2-stale-id-check.json'), staleAct.rawLine + '\n');

      const latestTrueQid = runsTrue[2].res.structured.nodes.find((n) => n.name === 'RootDirectBtn').qualified_id;
      const freshAct = await s2Client.callTool('app_act', { action: 'click', id: latestTrueQid });
      writeText(path.join(rawDir, 's2-fresh-id-check.json'), freshAct.rawLine + '\n');

      // Also verify interactive_only: false omit vs false vs true
      const fullOmit = await s2Client.callTool('app_snapshot', { interactive_only: false });
      const fullFalse = await s2Client.callTool('app_snapshot', { interactive_only: false, include_ancestry: false });
      const fullTrue = await s2Client.callTool('app_snapshot', { interactive_only: false, include_ancestry: true });
      writeText(path.join(rawDir, 's2-full-omit.json'), fullOmit.rawLine + '\n');
      writeText(path.join(rawDir, 's2-full-false.json'), fullFalse.rawLine + '\n');
      writeText(path.join(rawDir, 's2-full-true.json'), fullTrue.rawLine + '\n');

      const summarizeMetrics = (runs) => {
        const items = runs.map(({ path: p }) => {
          const raw = fs.readFileSync(p, 'utf8').trimEnd();
          const obj = JSON.parse(raw);
          const sc = obj.result.structuredContent;
          return {
            nodes: sc.nodes.length,
            rpc_json_bytes: Buffer.byteLength(raw, 'utf8'),
            structured_json_bytes: Buffer.byteLength(JSON.stringify(sc), 'utf8'),
            ancestry_json_bytes: sc.capture.counts.ancestry_json_bytes ?? 0,
            elapsed_ms: sc.capture.counts.elapsed_ms,
            ancestry_elapsed_ms: sc.capture.counts.ancestry_elapsed_ms ?? 0,
          };
        });
        const avg = (k) => Number((items.reduce((s, x) => s + x[k], 0) / items.length).toFixed(2));
        return {
          runs: items,
          nodes: items[0].nodes,
          avg_rpc_json_bytes: avg('rpc_json_bytes'),
          avg_structured_json_bytes: avg('structured_json_bytes'),
          avg_ancestry_json_bytes: avg('ancestry_json_bytes'),
          avg_elapsed_ms: avg('elapsed_ms'),
          avg_ancestry_elapsed_ms: avg('ancestry_elapsed_ms'),
        };
      };

      const mOmit = summarizeMetrics(runsOmit);
      const mFalse = summarizeMetrics(runsFalse);
      const mTrue = summarizeMetrics(runsTrue);

      const exactNodeCompat =
        JSON.stringify(omitNodesNorm) === JSON.stringify(falseNodesNorm) &&
        JSON.stringify(omitNodesNorm) === JSON.stringify(trueNodesNorm);
      const exactTextCompat = omitTextNorm === falseTextNorm && omitTextNorm === trueTextNorm;
      const fullModeCompat =
        JSON.stringify(fullOmit.structured.nodes.map(normalizeNodeForCompatCompare)) ===
          JSON.stringify(fullFalse.structured.nodes.map(normalizeNodeForCompatCompare)) &&
        JSON.stringify(fullOmit.structured.nodes.map(normalizeNodeForCompatCompare)) ===
          JSON.stringify(fullTrue.structured.nodes.map(normalizeNodeForCompatCompare));

      // Also verify legacy snapshot (omitted include_ancestry) still ingests cleanly into SQLite
      const ingLegacyOmit = ingestMcpResponse(db, {
        input: diskOmitRaw,
        applicationKey: appKeyFixture,
        receiptDir,
      });

      push(
        'S2-DEFAULT-COMPAT-AND-OVERHEAD',
        'Omit vs include_ancestry=false vs include_ancestry=true preserve exact text, node set, filtering, and generation-scoped IDs with real on-disk readback',
        omitHasNoAncestry &&
          falseHasNoAncestry &&
          scOmit.capture.effective_params.include_ancestry === false &&
          scFalse.capture.effective_params.include_ancestry === false &&
          scTrue.capture.effective_params.include_ancestry === true &&
          exactNodeCompat &&
          exactTextCompat &&
          fullModeCompat &&
          staleAct.isError &&
          staleAct.json?.error === 'STALE_ID' &&
          !freshAct.isError &&
          freshAct.json?.ok === true &&
          ingLegacyOmit.ok &&
          ingLegacyOmit.ancestryVerification?.mode === 'legacy',
        {
          omit: mOmit,
          false_opt: mFalse,
          true_opt: mTrue,
          overhead_structured_bytes: Number((mTrue.avg_structured_json_bytes - mFalse.avg_structured_json_bytes).toFixed(2)),
          overhead_elapsed_ms: Number((mTrue.avg_elapsed_ms - mFalse.avg_elapsed_ms).toFixed(2)),
        }
      );

      Object.assign(scenario2Report, {
        on_disk_files_verified: [runsOmit[0].path, runsFalse[0].path, runsTrue[0].path],
        omit_vs_false_identical_nodes: true,
        omit_vs_true_identical_emitted_nodes: exactNodeCompat,
        omit_vs_true_identical_text_tree: exactTextCompat,
        interactive_false_compat: fullModeCompat,
        generation_scoping_preserved: {
          stale_id_error: staleAct.json?.error,
          current_qualified_id_ok: freshAct.json?.ok === true,
        },
        legacy_ingest_compat: ingLegacyOmit.ancestryVerification,
        metrics_default_interactive_only: {
          omit: mOmit,
          false: mFalse,
          true: mTrue,
          delta_true_minus_false: {
            structured_json_bytes: Number((mTrue.avg_structured_json_bytes - mFalse.avg_structured_json_bytes).toFixed(2)),
            rpc_json_bytes: Number((mTrue.avg_rpc_json_bytes - mFalse.avg_rpc_json_bytes).toFixed(2)),
            elapsed_ms: Number((mTrue.avg_elapsed_ms - mFalse.avg_elapsed_ms).toFixed(2)),
          },
        },
        metrics_interactive_only_false: {
          omit_nodes: fullOmit.structured.nodes.length,
          false_nodes: fullFalse.structured.nodes.length,
          true_nodes: fullTrue.structured.nodes.length,
          omit_bytes: Buffer.byteLength(fullOmit.rawLine, 'utf8'),
          false_bytes: Buffer.byteLength(fullFalse.rawLine, 'utf8'),
          true_bytes: Buffer.byteLength(fullTrue.rawLine, 'utf8'),
        },
      });
    } finally {
      await cleanupFixture(s2Fix, s2Client);
    }

    // =========================================================================
    // SCENARIO 3A: Real Application #1 — Microsoft Edge on Real MDN Web/HTML
    //              (2 Independent Windows with Separate Temp --user-data-dir)
    // =========================================================================
    const edgeExe = findEdgeExe();
    const edgeWindows = [];
    const edgeCaptureIds = [];

    for (let wIdx = 1; wIdx <= 2; wIdx++) {
      const profileDir = path.join(os.tmpdir(), `orca-uia-ancestry-edge-w${wIdx}-${Date.now()}`);
      fs.mkdirSync(profileDir, { recursive: true });
      const client = new McpClient(collectorExe);
      client.start();
      const pids = [];
      try {
        await client.initialize();
        const launchRes = await client.callTool(
          'app_launch',
          {
            path: edgeExe,
            args: `--user-data-dir="${profileDir}" --no-first-run --no-default-browser-check --disable-features=msEdgeFirstRun --new-window ${MDN_HTML_URL}`,
            timeout_ms: 30000,
          },
          { timeoutMs: 45000 }
        );
        writeText(path.join(rawDir, `s3-edge-w${wIdx}-launch.json`), launchRes.rawLine + '\n');
        assert(!launchRes.isError, `Edge W${wIdx} launch failed: ${launchRes.text}`);
        if (Number.isInteger(launchRes.json?.pid)) pids.push(launchRes.json.pid);
        if (Number.isInteger(launchRes.json?.launcher_pid)) pids.push(launchRes.json.launcher_pid);

        // Wait for MDN page to load
        const waitDeadline = Date.now() + 20000;
        let winListRes = null;
        while (Date.now() < waitDeadline) {
          winListRes = await client.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
          const wins = winListRes.json?.windows || [];
          if (wins.some((w) => /HTML|MDN/i.test(String(w.title || '')))) break;
          await sleep(600);
        }
        await sleep(1200);
        winListRes = await client.callTool('app_window', { action: 'list', pid: launchRes.json.pid });
        writeText(path.join(rawDir, `s3-edge-w${wIdx}-winlist.json`), winListRes.rawLine + '\n');

        const visibleEdgeWins = (winListRes.json?.windows || []).filter((w) => w.visible);
        if (visibleEdgeWins.length > 0 && visibleEdgeWins[0].hwnd !== launchRes.json?.hwnd) {
          const reatt = await client.callTool('app_attach', {
            pid: visibleEdgeWins[0].pid,
            title_contains: visibleEdgeWins[0].title ? visibleEdgeWins[0].title.slice(0, 24) : undefined,
            preload: false,
          });
          writeText(path.join(rawDir, `s3-edge-w${wIdx}-reattach.json`), reatt.rawLine + '\n');
        }

        const warmupRes = await client.callTool('app_warmup', { min_nodes: 80, timeout_ms: 8000 }, { timeoutMs: 25000 });
        writeText(path.join(rawDir, `s3-edge-w${wIdx}-warmup.json`), warmupRes.rawLine + '\n');

        const snapRes = await client.callTool('app_snapshot', { include_ancestry: true, max_nodes: 600 }, { timeoutMs: 45000 });
        writeText(path.join(rawDir, `s3-edge-w${wIdx}-snapshot.json`), snapRes.rawLine + '\n');
        assert(!snapRes.isError, `Edge W${wIdx} snapshot failed: ${snapRes.text}`);

        const capWin = snapRes.structured.capture.window;
        if (Number.isInteger(capWin?.pid)) pids.push(capWin.pid);

        const shotPath = path.join(shotsDir, `s3-edge-mdn-w${wIdx}.png`);
        const shotRes = await client.callTool('app_shot', { path: shotPath, pid: capWin.pid });
        writeText(path.join(rawDir, `s3-edge-w${wIdx}-shot.json`), shotRes.rawLine + '\n');
        assert(!shotRes.isError && fs.existsSync(shotPath), `Edge W${wIdx} shot failed: ${shotRes.text}`);

        const procMeta = getProcessInfoByPid(capWin.pid);
        const probe = runIndependentParentChainProbe({
          repoRoot,
          hwndDec: capWin.hwnd_dec,
          nodes: snapRes.structured.nodes,
          probeOutDir: probesDir,
          tag: `s3-edge-w${wIdx}`,
          maxSamples: 8,
        });

        const ing = ingestMcpResponse(db, {
          input: snapRes.rawLine,
          applicationKey: 'msedge.exe:mdn-web-html',
          pinned: true,
          receiptDir,
        });
        assert(ing.ok, `Edge W${wIdx} ingest failed`);
        const link = linkCaptureCrossSession(db, {
          captureId: ing.captureId,
          contextScopeKey: 'MDN_Web_HTML_MainWindow',
        });
        edgeCaptureIds.push(ing.captureId);

        edgeWindows.push({
          window_index: wIdx,
          target_url: MDN_HTML_URL,
          screenshot_path: shotPath,
          screenshot_sha256: fileSha256(shotPath),
          process_meta: procMeta,
          snapshot_summary: summarizeAncestrySnapshot(snapRes),
          independent_probe: probe.result,
          ingest_ancestry_verification: ing.ancestryVerification,
          cross_session_link: link,
        });
      } finally {
        await client.close();
        killEdgeByUserDataDir(profileDir);
        killPidsWindows(pids);
        await sleep(500);
        try {
          fs.rmSync(profileDir, { recursive: true, force: true });
        } catch {}
      }
      await sleep(400);
    }

    const edgeW1Entities = new Set(
      db
        .prepare("SELECT entity_id FROM persistent_object_link WHERE capture_id=? AND match_basis='name_ancestor_path'")
        .all(edgeCaptureIds[0])
        .map((r) => r.entity_id)
    );
    const edgeW2Entities = new Set(
      db
        .prepare("SELECT entity_id FROM persistent_object_link WHERE capture_id=? AND match_basis='name_ancestor_path'")
        .all(edgeCaptureIds[1])
        .map((r) => r.entity_id)
    );
    const edgeSharedNamePath = [...edgeW1Entities].filter((id) => edgeW2Entities.has(id));
    const edgeAllShared = db
      .prepare(
        `SELECT l1.match_basis, COUNT(DISTINCT l1.entity_id) AS reused_cnt
         FROM persistent_object_link l1
         JOIN persistent_object_link l2 ON l1.entity_id = l2.entity_id
         WHERE l1.capture_id = ? AND l2.capture_id = ?
         GROUP BY l1.match_basis`
      )
      .all(edgeCaptureIds[0], edgeCaptureIds[1]);

    push(
      'S3-EDGE-MDN-TWO-WINDOWS',
      'Edge real MDN Web/HTML ran 2 independent isolated windows with paired screenshots, verified ancestry, independent UIA parent-chain probe, and cross-window entity analysis',
      edgeWindows.length === 2 &&
        edgeWindows[0].snapshot_summary.window.hwnd_dec !== edgeWindows[1].snapshot_summary.window.hwnd_dec &&
        edgeWindows.every(
          (w) =>
            w.snapshot_summary.emitted_nodes > 0 &&
            w.snapshot_summary.nodes_complete > 0 &&
            w.independent_probe.sampled_count > 0 &&
            w.independent_probe.exact_match_count > 0
        ),
      {
        w1_nodes: edgeWindows[0].snapshot_summary.emitted_nodes,
        w2_nodes: edgeWindows[1].snapshot_summary.emitted_nodes,
        w1_complete: edgeWindows[0].snapshot_summary.nodes_complete,
        w2_complete: edgeWindows[1].snapshot_summary.nodes_complete,
        w1_probe_match: `${edgeWindows[0].independent_probe.exact_match_count}/${edgeWindows[0].independent_probe.sampled_count}`,
        w2_probe_match: `${edgeWindows[1].independent_probe.exact_match_count}/${edgeWindows[1].independent_probe.sampled_count}`,
        reused_by_basis: edgeAllShared,
        reused_name_ancestor_path_count: edgeSharedNamePath.length,
      }
    );

    scenario3Report.edge_mdn = {
      url: MDN_HTML_URL,
      windows: edgeWindows,
      reopen_consistency: {
        w1_hwnd: edgeWindows[0].snapshot_summary.window.hwnd,
        w2_hwnd: edgeWindows[1].snapshot_summary.window.hwnd,
        w1_name_ancestor_path_entities: edgeW1Entities.size,
        w2_name_ancestor_path_entities: edgeW2Entities.size,
        reused_name_ancestor_path_entities: edgeSharedNamePath.length,
        reused_by_match_basis: edgeAllShared,
        limitations_observed: [
          'Chromium/Edge exposes deep nested unnamed Group/Pane containers and may truncate total emitted nodes at max_nodes=600 (scope.truncated=true) while still providing complete ancestry for emitted nodes.',
          'Dynamic web page / browser tab titles or locale-dependent chrome labels can alter window titles or ancestor names across browser versions/languages.',
          'Live web content on MDN may vary slightly between independent loads (e.g. banners, sidebar state, lazy-rendered DOM), causing partial entity overlap rather than 100% identity overlap.',
        ],
      },
    };

    // =========================================================================
    // SCENARIO 3B: Real Application #2 — Windows Explorer Synthetic Directory
    //              (2 Independent Explorer Windows, Only Closing Own HWNDs)
    // =========================================================================
    const synthRoot = path.join(os.tmpdir(), `orca-uia-ancestry-exp-${Date.now()}`);
    const synthFolderName = 'OrcaAncestrySynthDir';
    const synthDir = path.join(synthRoot, synthFolderName);
    fs.mkdirSync(path.join(synthDir, 'SubFolderAlpha'), { recursive: true });
    fs.mkdirSync(path.join(synthDir, 'SubFolderBeta'), { recursive: true });
    writeText(path.join(synthDir, 'alpha-doc.txt'), 'Orca UIA ancestry synthetic file alpha\n');
    writeText(path.join(synthDir, 'beta-notes.md'), '# Orca UIA ancestry synthetic file beta\n');
    writeText(path.join(synthDir, 'SubFolderAlpha', 'child-a.txt'), 'nested A\n');
    writeText(path.join(synthDir, 'SubFolderBeta', 'child-b.txt'), 'nested B\n');

    const explorerWindows = [];
    const explorerCaptureIds = [];

    try {
      for (let wIdx = 1; wIdx <= 2; wIdx++) {
        const beforeWins = new Set(listExplorerWindows().map((w) => w.hwnd_dec));
        openExplorerFolder(synthDir);

        let targetWin = null;
        const waitDeadline = Date.now() + 15000;
        while (Date.now() < waitDeadline) {
          const curWins = listExplorerWindows();
          targetWin = curWins.find(
            (w) => !beforeWins.has(w.hwnd_dec) && String(w.title || '').includes(synthFolderName)
          );
          if (targetWin) break;
          await sleep(400);
        }
        assert(targetWin, `Explorer W${wIdx} failed to open synthetic folder ${synthFolderName}`);
        await sleep(1000);

        const client = new McpClient(collectorExe);
        client.start();
        try {
          await client.initialize();
          const attRes = await client.callTool('app_attach', {
            title_contains: synthFolderName,
            preload_ms: 1500,
          });
          writeText(path.join(rawDir, `s3-explorer-w${wIdx}-attach.json`), attRes.rawLine + '\n');
          assert(!attRes.isError, `Explorer W${wIdx} attach failed: ${attRes.text}`);

          const snapRes = await client.callTool('app_snapshot', { include_ancestry: true, max_nodes: 600 }, { timeoutMs: 45000 });
          writeText(path.join(rawDir, `s3-explorer-w${wIdx}-snapshot.json`), snapRes.rawLine + '\n');
          assert(!snapRes.isError, `Explorer W${wIdx} snapshot failed: ${snapRes.text}`);

          const capWin = snapRes.structured.capture.window;
          const shotPath = path.join(shotsDir, `s3-explorer-synth-w${wIdx}.png`);
          const shotRes = await client.callTool('app_shot', {
            path: shotPath,
            title_contains: synthFolderName,
          });
          writeText(path.join(rawDir, `s3-explorer-w${wIdx}-shot.json`), shotRes.rawLine + '\n');
          assert(!shotRes.isError && fs.existsSync(shotPath), `Explorer W${wIdx} shot failed: ${shotRes.text}`);

          const procMeta = getProcessInfoByPid(capWin.pid);
          const probe = runIndependentParentChainProbe({
            repoRoot,
            hwndDec: capWin.hwnd_dec,
            nodes: snapRes.structured.nodes,
            probeOutDir: probesDir,
            tag: `s3-explorer-w${wIdx}`,
            maxSamples: 8,
          });

          const ing = ingestMcpResponse(db, {
            input: snapRes.rawLine,
            applicationKey: 'explorer.exe:synthetic-dir',
            pinned: true,
            receiptDir,
          });
          assert(ing.ok, `Explorer W${wIdx} ingest failed`);
          const link = linkCaptureCrossSession(db, {
            captureId: ing.captureId,
            contextScopeKey: synthFolderName,
          });
          explorerCaptureIds.push(ing.captureId);

          explorerWindows.push({
            window_index: wIdx,
            synthetic_dir: synthDir,
            opened_hwnd: targetWin.hwnd,
            opened_hwnd_dec: targetWin.hwnd_dec,
            screenshot_path: shotPath,
            screenshot_sha256: fileSha256(shotPath),
            process_meta: procMeta,
            snapshot_summary: summarizeAncestrySnapshot(snapRes),
            independent_probe: probe.result,
            ingest_ancestry_verification: ing.ancestryVerification,
            cross_session_link: link,
          });
        } finally {
          await client.close();
          closeWindowByHwnd(targetWin.hwnd_dec);
          const closeDeadline = Date.now() + 8000;
          while (Date.now() < closeDeadline) {
            if (!listExplorerWindows().some((w) => w.hwnd_dec === targetWin.hwnd_dec)) break;
            await sleep(250);
          }
        }
        await sleep(400);
      }
    } finally {
      try {
        fs.rmSync(synthRoot, { recursive: true, force: true });
      } catch {}
    }

    const expW1Entities = new Set(
      db
        .prepare("SELECT entity_id FROM persistent_object_link WHERE capture_id=? AND match_basis='name_ancestor_path'")
        .all(explorerCaptureIds[0])
        .map((r) => r.entity_id)
    );
    const expW2Entities = new Set(
      db
        .prepare("SELECT entity_id FROM persistent_object_link WHERE capture_id=? AND match_basis='name_ancestor_path'")
        .all(explorerCaptureIds[1])
        .map((r) => r.entity_id)
    );
    const expSharedNamePath = [...expW1Entities].filter((id) => expW2Entities.has(id));
    const expAllShared = db
      .prepare(
        `SELECT l1.match_basis, COUNT(DISTINCT l1.entity_id) AS reused_cnt
         FROM persistent_object_link l1
         JOIN persistent_object_link l2 ON l1.entity_id = l2.entity_id
         WHERE l1.capture_id = ? AND l2.capture_id = ?
         GROUP BY l1.match_basis`
      )
      .all(explorerCaptureIds[0], explorerCaptureIds[1]);

    push(
      'S3-EXPLORER-SYNTH-TWO-WINDOWS',
      'Windows Explorer synthetic directory ran 2 independent windows (closing only own HWNDs) with paired screenshots, verified ancestry, independent UIA parent-chain probe, and cross-window entity analysis',
      explorerWindows.length === 2 &&
        explorerWindows[0].snapshot_summary.window.hwnd_dec !== explorerWindows[1].snapshot_summary.window.hwnd_dec &&
        explorerWindows.every(
          (w) =>
            w.snapshot_summary.emitted_nodes > 0 &&
            w.snapshot_summary.nodes_complete > 0 &&
            w.independent_probe.sampled_count > 0 &&
            w.independent_probe.exact_match_count > 0
        ),
      {
        w1_hwnd: explorerWindows[0].snapshot_summary.window.hwnd,
        w2_hwnd: explorerWindows[1].snapshot_summary.window.hwnd,
        w1_nodes: explorerWindows[0].snapshot_summary.emitted_nodes,
        w2_nodes: explorerWindows[1].snapshot_summary.emitted_nodes,
        w1_complete: explorerWindows[0].snapshot_summary.nodes_complete,
        w2_complete: explorerWindows[1].snapshot_summary.nodes_complete,
        w1_probe_match: `${explorerWindows[0].independent_probe.exact_match_count}/${explorerWindows[0].independent_probe.sampled_count}`,
        w2_probe_match: `${explorerWindows[1].independent_probe.exact_match_count}/${explorerWindows[1].independent_probe.sampled_count}`,
        reused_by_basis: expAllShared,
        reused_name_ancestor_path_count: expSharedNamePath.length,
      }
    );

    scenario3Report.explorer_synth = {
      folder_name: synthFolderName,
      windows: explorerWindows,
      reopen_consistency: {
        w1_hwnd: explorerWindows[0].snapshot_summary.window.hwnd,
        w2_hwnd: explorerWindows[1].snapshot_summary.window.hwnd,
        w1_name_ancestor_path_entities: expW1Entities.size,
        w2_name_ancestor_path_entities: expW2Entities.size,
        reused_name_ancestor_path_entities: expSharedNamePath.length,
        reused_by_match_basis: expAllShared,
        limitations_observed: [
          'Windows 11 Explorer mixes WinUI3 XAML Islands (tab bar/command bar/address bar) with legacy DirectUIHWND ShellTabWindowClass (Items View), producing multiple unnamed Pane/ToolBar/Custom wrapper ancestors.',
          'Explorer navigation pane and Items View use UIA virtualization: offscreen/unscrolled items are omitted by exclude_offscreen=true, and localized Windows OS names vary across locales/builds.',
          'Duplicate generic labels in command bars or breadcrumb segments without unique AutomationId/ancestor path remain conservatively unlinked.',
        ],
      },
    };
  } finally {
    db.close();
  }

  // Reopen read-only to collect final DB stats
  const { db: roDb } = openKnowledgeDb(dbPath, { readonly: true });
  let dbStats;
  try {
    const rowCounts = {};
    for (const tbl of EXPECTED_TABLES_V3) {
      rowCounts[tbl] = roDb.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
    }
    const completenessBreakdown = roDb
      .prepare(
        `SELECT c.application_key, o.ancestor_path_completeness, COUNT(*) AS cnt
         FROM observation o JOIN capture c ON c.capture_id = o.capture_id
         GROUP BY c.application_key, o.ancestor_path_completeness
         ORDER BY c.application_key, o.ancestor_path_completeness`
      )
      .all();
    const persistentBasisBreakdown = roDb
      .prepare(
        `SELECT application_key, match_basis, COUNT(*) AS entity_count
         FROM persistent_entity
         GROUP BY application_key, match_basis
         ORDER BY application_key, match_basis`
      )
      .all();
    dbStats = {
      path: dbPath,
      sha256: fileSha256(dbPath),
      size_bytes: fs.statSync(dbPath).size,
      schema_version: LATEST_SCHEMA_VERSION,
      row_counts: rowCounts,
      observation_completeness_by_app: completenessBreakdown,
      persistent_entities_by_app_and_basis: persistentBasisBreakdown,
    };
  } finally {
    roDb.close();
  }

  const evidenceBoundaries = {
    deep_tree_providers: [
      'Chromium/Edge DOM and WinUI3/XAML trees can exceed ancestry_max_depth (default 64) or ancestry_max_bytes (default 524288) on very large pages/views; when exceeded, affected nodes degrade to partial/unknown with explicit ancestry_reason while keeping scope.truncated independent.',
      'Virtualized containers (Explorer Items View, Electron/Chromium virtual lists) only expose realized UIA children; unrealized or offscreen target controls cannot be proven absent via snapshot.',
      'Known existing FindAllDescendants boundary (Preload/Resolve/ResolveSelector/SnapshotNames/app_wait) remains unchanged in 0.7.0; app_snapshot Walk/WalkBfs itself walks level-by-level via FindAllChildren.',
    ],
    cross_version_and_locale: [
      'name_ancestor_path depends on exact NFC-normalized UIA Name and ControlType strings along the ancestor chain; OS/app locale changes (e.g. zh-CN vs en-US Explorer/Edge chrome) or UI version structural refactors change ancestor_path and will not auto-link across locales/versions.',
      'Window-title-derived context_scope_key varies when dynamic titles change (e.g. browser tabs or document titles); callers must supply stable explicit context_scope_key when appropriate.',
    ],
    ambiguous_paths: [
      'Repeated sibling controls sharing identical (name, control_type, ancestor_path) without unique AutomationId (e.g. fixture DuplicateSibling, list/table rows, repeating unnamed generic DOM wrappers) are strictly rejected as ambiguous rather than guessed.',
      'Ancestry evidence is strictly read-only in this milestone; app_act does not accept path selectors yet (deferred to a separate task).',
    ],
  };

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect deterministic list of finalized on-disk artifacts BEFORE freezing SUMMARY.json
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

  for (const sub of ['raw-captures', 'screenshots', 'probes']) {
    const dir = path.join(resolvedOut, sub);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        collectFile(sub, path.join(dir, name));
      }
    }
  }
  const anomalyDir = path.join(receiptDir, 'ancestry-anomalies');
  if (fs.existsSync(anomalyDir)) {
    for (const name of fs.readdirSync(anomalyDir).sort()) {
      collectFile('ancestry_anomaly_receipt', path.join(anomalyDir, name));
    }
  }

  const overallOk = assertions.every((a) => a.ok);
  const summary = {
    schema_version: LATEST_SCHEMA_VERSION,
    ancestry_schema_version: 'uia-ancestry-v1',
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    overall_status: overallOk ? 'pass' : 'fail',
    reproducible_command: 'node knowledge/cli.mjs ancestry-accept',
    baseline,
    collector_build: {
      ...buildInfo,
      frozen_exe_path: frozenExeCopy,
      frozen_exe_sha256: frozenExeSha,
      frozen_dll_path: frozenDllCopy,
      frozen_dll_sha256: frozenDllSha,
    },
    sqlite_database: dbStats,
    scenario_1_controlled_tree: scenario1Report,
    scenario_2_default_compat_and_overhead: scenario2Report,
    scenario_3_real_apps: scenario3Report,
    evidence_boundaries: evidenceBoundaries,
    assertions,
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };

  // Anti-circular rule: write and freeze SUMMARY.json BEFORE writing artifacts-sha256-manifest.txt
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
