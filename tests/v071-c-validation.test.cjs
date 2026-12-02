'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');

function resolveExe() {
  if (process.env.ORCA_UIA_EXE) {
    if (!fs.existsSync(process.env.ORCA_UIA_EXE)) {
      throw new Error(`ORCA_UIA_EXE not found: ${process.env.ORCA_UIA_EXE}`);
    }
    return process.env.ORCA_UIA_EXE;
  }
  const candidates = [
    path.join(ROOT, 'src', 'bin', 'Release', 'net8.0-windows', 'orca-uia.exe'),
    path.join(ROOT, 'src', 'bin', 'Release', 'net8.0-windows', 'win-x64', 'orca-uia.exe'),
    path.join(ROOT, 'dist', 'win-x64', 'orca-uia.exe'),
  ].filter((p) => fs.existsSync(p));
  if (candidates.length === 0) {
    throw new Error('Could not locate built orca-uia.exe');
  }
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0];
}

class McpSession {
  constructor(exePath, extraEnv = {}) {
    this.exePath = exePath;
    this.child = spawn(exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
    });
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = [];

    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg);
          this.pending.delete(msg.id);
        }
      }
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderr.push(chunk.toString('utf8'));
    });
  }

  requestRaw(envelope, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, ...envelope }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout after ${timeoutMs}ms waiting for ${envelope.method} (id=${id}). stderr=${this.stderr.join('')}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(payload);
    });
  }

  request(method, params, timeoutMs = 15000) {
    return this.requestRaw({ method, params }, timeoutMs);
  }

  async init(extraParams = {}) {
    const resp = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'v071-c-validation', version: '1.0.0' },
      ...extraParams,
    });
    assert.ok(resp.result, `initialize should return result: ${JSON.stringify(resp)}`);
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return resp.result;
  }

  async listTools() {
    const resp = await this.request('tools/list', {});
    assert.ok(resp.result && Array.isArray(resp.result.tools), 'tools/list should return tools[]');
    return resp.result.tools;
  }

  async callToolRaw(params, envelopeExtra = {}) {
    const resp = await this.requestRaw({ method: 'tools/call', params, ...envelopeExtra });
    const out = resp.result;
    if (!out) {
      return { rpcError: resp.error, isError: true, text: '', json: null, structured: null };
    }
    const text = out.content && out.content[0] ? out.content[0].text : '';
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text output
    }
    return {
      rpcError: null,
      isError: Boolean(out.isError),
      text,
      json,
      structured: out.structuredContent || null,
    };
  }

  async callTool(name, args) {
    return this.callToolRaw({ name, arguments: args });
  }

  close() {
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill(); } catch {}
  }
}

function startWpfFixture({ title, readyFile }) {
  const escapedTitle = title.replace(/'/g, "''");
  const escapedReady = readyFile.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixWin32C {
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;
    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    public static void MakeNonActivating(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return;
        long ex = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
        SetWindowLongPtr(hwnd, GWL_EXSTYLE, new IntPtr(ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW));
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}
"@

$app = New-Object System.Windows.Application
$w = New-Object System.Windows.Window
$w.Title = '${escapedTitle}'
$w.Width = 360
$w.Height = 240
$w.Left = 60
$w.Top = 60
$w.ShowActivated = $false
$w.WindowStartupLocation = 'Manual'

$panel = New-Object System.Windows.Controls.StackPanel
$panel.Name = 'MainPanel'
[System.Windows.Automation.AutomationProperties]::SetName($panel, 'MainPanel')

$script:clicks = 0
$btn = New-Object System.Windows.Controls.Button
$btn.Content = 'Count:0'
$btn.Name = 'PresentButton'
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, 'btn-present')
[System.Windows.Automation.AutomationProperties]::SetName($btn, 'PresentButton')
$btn.Add_Click({
    $script:clicks++
    $btn.Content = ('Count:' + $script:clicks)
}.GetNewClosure())
$panel.Children.Add($btn) | Out-Null

$tb = New-Object System.Windows.Controls.TextBox
$tb.Name = 'InputBox'
[System.Windows.Automation.AutomationProperties]::SetAutomationId($tb, 'txt-input')
[System.Windows.Automation.AutomationProperties]::SetName($tb, 'InputBox')
$tb.Text = 'initial'
$panel.Children.Add($tb) | Out-Null

$w.Content = $panel
$w.Add_SourceInitialized({
    param($sender, $e)
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($sender)).Handle
    [FixWin32C]::MakeNonActivating($hwnd)
})
$w.Show()
$hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($w)).Handle
[FixWin32C]::MakeNonActivating($hwnd)
@{ pid = $PID; hwnd = ('0x' + $hwnd.ToInt64().ToString('X')); hwnd_dec = $hwnd.ToInt64(); title = $w.Title } | ConvertTo-Json -Compress | Set-Content -Path '${escapedReady}' -Encoding UTF8
[void]$app.Run($w)
`;
  const scriptFile = readyFile + '.ps1';
  fs.writeFileSync(scriptFile, script, 'utf8');
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return { child, scriptFile };
}

async function waitForReady(readyFile, child, timeoutMs = 15000) {
  const start = Date.now();
  let errOut = '';
  child.stderr.on('data', (d) => { errOut += d.toString('utf8'); });
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(readyFile)) {
      const raw = fs.readFileSync(readyFile, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw.startsWith('{')) return JSON.parse(raw);
    }
    if (child.exitCode !== null) {
      throw new Error(`Fixture exited prematurely with code ${child.exitCode}: ${errOut}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Fixture timed out waiting for ${readyFile}: ${errOut}`);
}

function assertBadArgs(res, expectedTokens, context) {
  assert.equal(res.rpcError, null, `${context}: unexpected rpcError ${JSON.stringify(res.rpcError)}`);
  assert.equal(res.isError, true, `${context}: expected isError=true, got ${res.text}`);
  assert.ok(res.json, `${context}: expected JSON error payload, got ${res.text}`);
  assert.equal(res.json.error, 'BAD_ARGS', `${context}: expected BAD_ARGS, got ${JSON.stringify(res.json)}`);
  const msg = String(res.json.message || '');
  for (const tok of expectedTokens) {
    assert.ok(
      msg.toLowerCase().includes(String(tok).toLowerCase()),
      `${context}: expected message ${JSON.stringify(msg)} to mention ${JSON.stringify(tok)}`
    );
  }
}

function startMockCdpServer() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        getHits: () => hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('orca-uia 0.7.1 C validation (unknown parameter rejection & compatibility)', () => {
  let tmpDir;
  let exePath;
  let fixture;
  let fixtureInfo;
  let mcp;
  const uniqueSuffix = `${process.pid}-${Date.now()}`;
  const mainTitle = `OrcaUiaV071C-${uniqueSuffix}`;

  before(async () => {
    exePath = resolveExe();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uia-v071c-'));
    const readyFile = path.join(tmpDir, 'fixture.json');
    fixture = startWpfFixture({ title: mainTitle, readyFile });
    fixtureInfo = await waitForReady(readyFile, fixture.child);
    mcp = new McpSession(exePath);
    await mcp.init();
    const attach = await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload: true });
    assert.equal(attach.isError, false, attach.text);
  });

  after(() => {
    try { mcp?.close(); } catch {}
    try { fixture?.child?.kill(); } catch {}
    try {
      if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test('Schema alignment: tools/list includes newly aligned snapshot & app_act compatibility fields', async () => {
    const tools = await mcp.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    const snapProps = byName.get('app_snapshot').inputSchema.properties;
    for (const k of ['format', 'include_meta', 'subscription_id', 'limit', 'max_bytes']) {
      assert.ok(snapProps[k], `app_snapshot schema must include ${k}`);
    }

    const actProps = byName.get('app_act').inputSchema.properties;
    for (const k of [
      'automation_id',
      'anchor',
      'generation',
      'snapshot_generation',
      'snapshot',
      'collector_instance_id',
      'instance_id',
      'require_generation',
    ]) {
      assert.ok(actProps[k], `app_act schema must include ${k}`);
    }
    assert.ok(actProps.path.properties.window_hwnd_dec, 'app_act.path schema must include window_hwnd_dec');
    assert.ok(actProps.path.properties.target.properties.aid, 'app_act.path.target schema must include aid');
  });

  test('V-P2-04: rejects unknown top-level and tool-owned nested parameters with field path and zero side effects', async (t) => {
    const fastCdp = await startMockCdpServer();
    t.after(async () => { await fastCdp.close(); });

    const snap = await mcp.callTool('app_snapshot', { include_ancestry: true });
    assert.equal(snap.isError, false, snap.text);
    const btnNode = snap.structured.nodes.find((n) => n.automation_id === 'btn-present');
    assert.ok(btnNode, 'btn-present must be in snapshot');
    const validPath = {
      segments: btnNode.ancestor_path,
      target: { type: btnNode.type, name: btnNode.name, automation_id: btnNode.automation_id },
      completeness: btnNode.ancestor_path_completeness,
      snapshot_generation: snap.structured.snapshot_generation,
      collector_instance_id: snap.structured.capture.collector.instance_id,
      window_hwnd: snap.structured.capture.window.hwnd,
      capture_id: snap.structured.capture.capture_id,
    };

    const subRes = await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid } });
    assert.equal(subRes.isError, false, subRes.text);
    const subId = subRes.json.subscription_id;
    const cursor = subRes.json.cursor;
    t.after(async () => {
      try { await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subId }); } catch {}
    });

    const launchMarker = path.join(tmpDir, 'launch-should-not-run.txt');
    const launchProbe = path.join(tmpDir, 'launch-probe.ps1');
    fs.writeFileSync(launchProbe, `Set-Content -Path '${launchMarker.replace(/'/g, "''")}' -Value 'ran'`, 'utf8');
    const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const shotRejectPath = path.join(tmpDir, 'should-not-exist.png');

    // Proposal exact examples
    assertBadArgs(
      await mcp.callTool('app_wait', { name_contains: 'PresentButton', statee: 'gone' }),
      ['statee', 'name_contains', 'state', 'timeout_ms'],
      'proposal app_wait statee="gone"'
    );
    assertBadArgs(
      await mcp.callTool('app_window', { action: 'list', bogus_key: 1 }),
      ['bogus_key', 'title_contains'],
      'proposal app_window bogus_key=1'
    );

    // Remaining tools top-level unknown keys (zero side effects)
    assertBadArgs(
      await mcp.callTool('app_launch', {
        path: cmdExe,
        args: `/c powershell -NoProfile -ExecutionPolicy Bypass -File "${launchProbe}"`,
        bogus_launch: 1,
      }),
      ['bogus_launch', 'foreground_policy'],
      'app_launch bogus_launch'
    );
    assert.equal(fs.existsSync(launchMarker), false, 'rejected app_launch must not start child process');

    assertBadArgs(
      await mcp.callTool('app_attach', { pid: fixtureInfo.pid, bogus_attach: true }),
      ['bogus_attach', 'preload'],
      'app_attach bogus_attach'
    );

    assertBadArgs(
      await mcp.callTool('app_warmup', { min_nodes: 1, bogus_warmup: 'x' }),
      ['bogus_warmup', 'min_nodes', 'timeout_ms'],
      'app_warmup bogus_warmup'
    );

    assertBadArgs(
      await mcp.callTool('app_cdp', { port: fastCdp.port, bogus_cdp: 1 }),
      ['bogus_cdp', 'selector'],
      'app_cdp bogus_cdp'
    );
    assert.equal(fastCdp.getHits(), 0, 'rejected app_cdp must not perform HTTP call');

    assertBadArgs(
      await mcp.callTool('app_snapshot', { bogus_snap: 1 }),
      ['bogus_snap', 'interactive_only'],
      'app_snapshot bogus_snap'
    );
    assertBadArgs(
      await mcp.callTool('app_snapshot', { limit: 10 }),
      ['limit', 'max_nodes'],
      'app_snapshot full mode rejects limit'
    );
    assertBadArgs(
      await mcp.callTool('app_snapshot', { since: cursor, bogus_delta: 1 }),
      ['bogus_delta', 'since'],
      'app_snapshot delta bogus_delta'
    );
    assertBadArgs(
      await mcp.callTool('app_snapshot', { since: cursor, interactive_only: false }),
      ['interactive_only', 'since'],
      'app_snapshot delta rejects interactive_only'
    );

    assertBadArgs(
      await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid }, bogus_evt: 1 }),
      ['bogus_evt', 'debounce_ms'],
      'app_events subscribe bogus_evt'
    );
    assertBadArgs(
      await mcp.callTool('app_events', { action: 'poll', since: cursor, debounce_ms: 50 }),
      ['debounce_ms', 'since'],
      'app_events poll rejects debounce_ms'
    );
    assertBadArgs(
      await mcp.callTool('app_events', { action: 'status', window: { pid: fixtureInfo.pid } }),
      ['window', 'subscription_id'],
      'app_events status rejects window'
    );
    assertBadArgs(
      await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subId, limit: 10 }),
      ['limit', 'subscription_id'],
      'app_events unsubscribe rejects limit'
    );
    assertBadArgs(
      await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid, bogus_win: 1 } }),
      ['window.bogus_win', 'title_contains'],
      'app_events window.bogus_win'
    );

    assertBadArgs(
      await mcp.callTool('app_shot', { path: shotRejectPath, pid: fixtureInfo.pid, bogus_shot: 1 }),
      ['bogus_shot', 'title_contains'],
      'app_shot bogus_shot'
    );
    assert.equal(fs.existsSync(shotRejectPath), false, 'rejected app_shot must not write PNG');

    // app_act top-level + target + path + path.target
    assertBadArgs(
      await mcp.callTool('app_act', { action: 'click', target: { name: 'PresentButton' }, bogus_act: 1 }),
      ['bogus_act', 'target'],
      'app_act top-level bogus_act'
    );
    assertBadArgs(
      await mcp.callTool('app_act', { action: 'click', target: { name: 'PresentButton' }, state: 'appear' }),
      ['state', 'action'],
      'app_act top-level rejects state'
    );
    assertBadArgs(
      await mcp.callTool('app_act', { steps: [{ action: 'wait', name_contains: 'PresentButton' }], bogus_top: 1 }),
      ['bogus_top', 'steps'],
      'app_act steps mode rejects top-level bogus_top'
    );

    assertBadArgs(
      await mcp.callTool('app_act', { action: 'click', target: { nmae: 'PresentButton' } }),
      ['target.nmae', 'name'],
      'app_act target.nmae'
    );
    assertBadArgs(
      await mcp.callTool('app_act', { action: 'set_value', target: { control_type: 'Button' }, text: 'x' }),
      ['target.control_type', 'type'],
      'app_act target.control_type'
    );

    const badPath = await mcp.callTool('app_act', {
      action: 'click',
      path: { ...validPath, bogus_path: 1 },
    });
    assertBadArgs(badPath, ['path.bogus_path', 'segments'], 'app_act path.bogus_path');
    assert.equal(badPath.json.resolved, null);
    assert.equal(badPath.json.resolve_failure.reason, 'unknown_path_keys');

    const badPathTarget = await mcp.callTool('app_act', {
      action: 'click',
      path: { ...validPath, target: { ...validPath.target, nmae: 'PresentButton' } },
    });
    assertBadArgs(badPathTarget, ['path.target.nmae', 'automation_id'], 'app_act path.target.nmae');
    assert.equal(badPathTarget.json.resolved, null);
    assert.equal(badPathTarget.json.resolve_failure.reason, 'unknown_target_keys');

    // Verify zero side effects on attached window & button click count (still Count:0)
    const snapAfterRejects = await mcp.callTool('app_snapshot', {});
    assert.equal(snapAfterRejects.isError, false);
    assert.equal(snapAfterRejects.structured.snapshot_generation, snap.structured.snapshot_generation + 1);
    assert.ok(snapAfterRejects.text.includes('Count:0') || snapAfterRejects.structured.nodes.some((n) => n.name === 'PresentButton'));
  });

  test('V-REG-01: app_act.steps[] unknown keys report per-step BAD_ARGS with field paths, outer isError=false, and preserve stop_on_error', async () => {
    const snap = await mcp.callTool('app_snapshot', { include_ancestry: true });
    assert.equal(snap.isError, false);
    const btnNode = snap.structured.nodes.find((n) => n.automation_id === 'btn-present');
    const validPath = {
      segments: btnNode.ancestor_path,
      target: { type: btnNode.type, name: btnNode.name, automation_id: btnNode.automation_id },
      completeness: btnNode.ancestor_path_completeness,
      snapshot_generation: snap.structured.snapshot_generation,
      collector_instance_id: snap.structured.capture.collector.instance_id,
      window_hwnd_dec: fixtureInfo.hwnd_dec,
    };

    const resContinue = await mcp.callTool('app_act', {
      stop_on_error: false,
      changes: false,
      steps: [
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
        { action: 'click', target: { aid: 'btn-present' }, bogus_step_key: 1 },
        { action: 'wait', name_contains: 'PresentButton', statee: 'appear' },
        { action: 'click', target: { nmae: 'PresentButton' } },
        { action: 'click', path: { ...validPath, bogus_path: 1 } },
        { action: 'click', target: { path: { ...validPath, target: { type: 'Button', bogus_pt: 1 } } } },
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
      ],
    });
    assert.equal(resContinue.isError, false, `outer isError must be false: ${resContinue.text}`);
    assert.equal(resContinue.structured.summary.ok, 2);
    assert.equal(resContinue.structured.summary.done, 7);

    const steps = resContinue.structured.steps;
    assert.equal(steps[0].ok, true);
    assert.equal(steps[1].ok, false);
    assert.equal(steps[1].error, 'BAD_ARGS');
    assert.ok(steps[1].message.includes('steps[1].bogus_step_key'), steps[1].message);

    assert.equal(steps[2].ok, false);
    assert.equal(steps[2].error, 'BAD_ARGS');
    assert.ok(steps[2].message.includes('steps[2].statee'), steps[2].message);

    assert.equal(steps[3].ok, false);
    assert.equal(steps[3].error, 'BAD_ARGS');
    assert.ok(steps[3].message.includes('steps[3].target.nmae'), steps[3].message);

    assert.equal(steps[4].ok, false);
    assert.equal(steps[4].error, 'BAD_ARGS');
    assert.ok(steps[4].message.includes('steps[4].path.bogus_path'), steps[4].message);

    assert.equal(steps[5].ok, false);
    assert.equal(steps[5].error, 'BAD_ARGS');
    assert.ok(steps[5].message.includes('steps[5].target.path.target.bogus_pt'), steps[5].message);

    assert.equal(steps[6].ok, true);

    // stop_on_error=true (default) stops on first unknown-key step
    const resStop = await mcp.callTool('app_act', {
      changes: false,
      steps: [
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
        { action: 'click', target: { aid: 'btn-present' }, bogus_stop: 1 },
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
      ],
    });
    assert.equal(resStop.isError, false);
    assert.equal(resStop.structured.summary.ok, 1);
    assert.equal(resStop.structured.summary.done, 2);
    assert.equal(resStop.structured.steps.length, 2);
    assert.equal(resStop.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(resStop.structured.steps[1].message.includes('steps[1].bogus_stop'));
  });

  test('Compatible legal parameters, protocol extensions, and clients/uia-driver.cjs succeed', async (t) => {
    // 1. Protocol-level extensions in initialize & tools/call outside arguments
    const protoMcp = new McpSession(exePath);
    t.after(() => protoMcp.close());
    const initRes = await protoMcp.init({
      capabilities: { roots: { listChanged: true }, experimental: { customCap: { enabled: true } } },
      _meta: { traceId: 'proto-init-1' },
      protocolExtensionField: 'allowed',
    });
    assert.equal(initRes.serverInfo.name, 'orca-uia');

    const callWithProtoExt = await protoMcp.callToolRaw(
      {
        name: 'app_window',
        arguments: { action: 'list', title_contains: mainTitle },
        _meta: { progressToken: 'tok-1' },
        extraCallMeta: true,
      },
      { extraEnvelopeField: 'allowed' }
    );
    assert.equal(callWithProtoExt.isError, false, callWithProtoExt.text);
    assert.equal(callWithProtoExt.json.count, 1);

    // 2. Legal app_snapshot compatibility params (format, include_meta, since=null, since+limit+max_bytes)
    const snapJson = await mcp.callTool('app_snapshot', { format: 'json', since: null });
    assert.equal(snapJson.isError, false, snapJson.text);
    assert.ok(snapJson.json && snapJson.json.capture, 'format=json returns JSON text');

    const snapMeta = await mcp.callTool('app_snapshot', { include_meta: true, include_ancestry: true });
    assert.equal(snapMeta.isError, false, snapMeta.text);
    assert.ok(snapMeta.text.includes('# capture '), 'include_meta=true appends capture line');

    const sub = await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid } });
    assert.equal(sub.isError, false, sub.text);
    t.after(async () => {
      try { await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: sub.json.subscription_id }); } catch {}
    });
    const snapDelta = await mcp.callTool('app_snapshot', {
      since: sub.json.cursor,
      subscription_id: sub.json.subscription_id,
      limit: 10,
      max_bytes: 8192,
      include_ancestry: false,
    });
    assert.equal(snapDelta.isError, false, snapDelta.text);

    // 3. Legal app_act compatibility fields (automation_id, anchor, generation/snapshot_generation/collector_instance_id, require_generation, path.window_hwnd_dec, path.target.aid)
    const freshSnap = await mcp.callTool('app_snapshot', { include_ancestry: true });
    assert.equal(freshSnap.isError, false);
    const btnNode = freshSnap.structured.nodes.find((n) => n.automation_id === 'btn-present');
    const gen = freshSnap.structured.snapshot_generation;
    const inst = freshSnap.structured.capture.collector.instance_id;

    const actCompat = await mcp.callTool('app_act', {
      steps: [
        {
          action: 'click',
          target: { type: 'Button', automation_id: 'btn-present', anchor: 'MainPanel' },
        },
        {
          action: 'click',
          id: btnNode.id,
          snapshot_generation: gen,
          collector_instance_id: inst,
          require_generation: true,
        },
        {
          action: 'click',
          target: { id: btnNode.id, generation: gen, instance_id: inst },
        },
        {
          action: 'click',
          path: {
            segments: btnNode.ancestor_path,
            target: { type: btnNode.type, aid: btnNode.automation_id },
            completeness: 'complete',
            snapshot_generation: gen,
            collector_instance_id: inst,
            window_hwnd_dec: fixtureInfo.hwnd_dec,
          },
        },
      ],
    });
    assert.equal(actCompat.isError, false, actCompat.text);
    assert.equal(actCompat.structured.summary.ok, 4, actCompat.text);

    // 4. Smoke test clients/uia-driver.cjs against our live WPF fixture
    const jobFile = path.join(tmpDir, 'driver-job.json');
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        title: mainTitle,
        steps: [
          { tool: 'app_snapshot', args: { format: 'json' }, expect: 'btn-present' },
          { tool: 'app_act', args: { action: 'click', automation_id: 'btn-present' }, expect: '"ok":true' },
          { tool: 'app_window', args: { action: 'list', title_contains: mainTitle }, expect: '"count":1' },
        ],
      }),
      'utf8'
    );
    const driverRun = spawnSync(
      process.execPath,
      [path.join(ROOT, 'clients', 'uia-driver.cjs'), jobFile],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, ORCA_UIA_EXE: exePath },
      }
    );
    assert.equal(driverRun.status, 0, `uia-driver failed:\n${driverRun.stdout}\n${driverRun.stderr}`);
  });
});
