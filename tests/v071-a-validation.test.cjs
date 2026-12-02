'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');

function resolveExe() {
  const candidates = [
    process.env.ORCA_UIA_EXE,
    path.join(ROOT, 'dist', 'win-x64', 'orca-uia.exe'),
    path.join(ROOT, 'src', 'bin', 'Release', 'net8.0-windows', 'win-x64', 'orca-uia.exe'),
    path.join(ROOT, 'src', 'bin', 'Release', 'net8.0-windows', 'orca-uia.exe'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Could not locate built orca-uia.exe; checked: ' + candidates.join(', '));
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

  request(method, params, timeoutMs = 15000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout after ${timeoutMs}ms waiting for ${method} (id=${id}). stderr=${this.stderr.join('')}`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(payload);
    });
  }

  async init() {
    const resp = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'v071-a-validation', version: '1.0.0' },
    });
    assert.ok(resp.result, 'initialize should return result');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return resp.result;
  }

  async callToolRaw(params) {
    const resp = await this.request('tools/call', params);
    const out = resp.result;
    if (!out) {
      return { rpcError: resp.error, isError: true, text: '', json: null, structured: null };
    }
    const text = out.content && out.content[0] ? out.content[0].text : '';
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text snapshot / multi-step output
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
    try {
      this.child.stdin.end();
    } catch {}
    try {
      this.child.kill();
    } catch {}
  }
}

function getForegroundHwndHex() {
  const ps = 'Add-Type -Namespace W -Name FG -MemberDefinition \'[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();\'; "0x" + [W.FG]::GetForegroundWindow().ToInt64().ToString("X")';
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function startWpfFixture({ title, count = 1, readyFile }) {
  const escapedTitle = title.replace(/'/g, "''");
  const escapedReady = readyFile.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixWin32 {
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
$windows = @()
for ($i = 0; $i -lt ${count}; $i++) {
    $w = New-Object System.Windows.Window
    $w.Title = if (${count} -eq 1) { '${escapedTitle}' } else { '${escapedTitle}-' + $i }
    $w.Width = 320
    $w.Height = 220
    $w.Left = 40 + ($i % 5) * 10
    $w.Top = 40 + ($i % 5) * 10
    $w.ShowActivated = $false
    $w.WindowStartupLocation = 'Manual'
    $panel = New-Object System.Windows.Controls.StackPanel
    if ($i -eq 0) {
        $btn = New-Object System.Windows.Controls.Button
        $btn.Content = 'PresentButton'
        $btn.Name = 'PresentButton'
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, 'btn-present')
        $clicks = 0
        $btn.Add_Click({ $script:clicks++ }.GetNewClosure())
        $panel.Children.Add($btn) | Out-Null

        $tb = New-Object System.Windows.Controls.TextBox
        $tb.Name = 'InputBox'
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($tb, 'txt-input')
        [System.Windows.Automation.AutomationProperties]::SetName($tb, 'InputBox')
        $tb.Text = 'initial'
        $panel.Children.Add($tb) | Out-Null
    }
    $w.Content = $panel
    $w.Add_SourceInitialized({
        param($sender, $e)
        $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($sender)).Handle
        [FixWin32]::MakeNonActivating($hwnd)
    })
    $w.Show()
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($w)).Handle
    [FixWin32]::MakeNonActivating($hwnd)
    $windows += $w
}
$firstHwnd = (New-Object System.Windows.Interop.WindowInteropHelper($windows[0])).Handle.ToInt64()
@{ pid = $PID; hwnd = ('0x' + $firstHwnd.ToString('X')); title = $windows[0].Title } | ConvertTo-Json -Compress | Set-Content -Path '${escapedReady}' -Encoding UTF8
[void]$app.Run($windows[0])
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

describe('orca-uia 0.7.1 A validation', () => {
  let tmpDir;
  let exePath;
  let fixture;
  let fixtureInfo;
  let mcp;
  const uniqueSuffix = `${process.pid}-${Date.now()}`;
  const mainTitle = `OrcaUiaV071A-${uniqueSuffix}`;

  before(async () => {
    exePath = resolveExe();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uia-v071a-'));
    const readyFile = path.join(tmpDir, 'fixture.json');
    fixture = startWpfFixture({ title: mainTitle, count: 1, readyFile });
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

  test('V-BASE-01: app_wait state validation & null/omitted compatibility', async () => {
    const presentAppear = await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: 'appear', timeout_ms: 800 });
    assert.equal(presentAppear.isError, false, presentAppear.text);
    assert.equal(presentAppear.json.ok, true);
    assert.equal(presentAppear.json.state, 'appear');

    const absentAppear = await mcp.callTool('app_wait', { name_contains: 'NoSuchElementXYZ', state: 'appear', timeout_ms: 250 });
    assert.equal(absentAppear.isError, true);
    assert.equal(absentAppear.json.error, 'WAIT_TIMEOUT');

    const presentGone = await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: 'gone', timeout_ms: 250 });
    assert.equal(presentGone.isError, true);
    assert.equal(presentGone.json.error, 'WAIT_TIMEOUT');

    const absentGone = await mcp.callTool('app_wait', { name_contains: 'NoSuchElementXYZ', state: 'gone', timeout_ms: 800 });
    assert.equal(absentGone.isError, false, absentGone.text);
    assert.equal(absentGone.json.ok, true);
    assert.equal(absentGone.json.state, 'gone');

    for (const badState of ['enabled', 'exists', 'APPEAR', 'GONE', 'hidden', 'true', '']) {
      const r = await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: badState, timeout_ms: 200 });
      assertBadArgs(r, ['state'], `app_wait state=${JSON.stringify(badState)}`);
    }

    const omittedState = await mcp.callTool('app_wait', { name_contains: 'PresentButton', timeout_ms: 800 });
    assert.equal(omittedState.isError, false, omittedState.text);
    assert.equal(omittedState.json.state, 'appear');

    const explicitNullState = await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: null, timeout_ms: null });
    assert.equal(explicitNullState.isError, false, explicitNullState.text);
    assert.equal(explicitNullState.json.ok, true);
    assert.equal(explicitNullState.json.state, 'appear');
  });

  test('V-BASE-02: app_window list count / returned / truncated across 0, <20, ==20, >20', async (t) => {
    const zero = await mcp.callTool('app_window', { action: 'list', title_contains: `__NO_WINDOW_${uniqueSuffix}__` });
    assert.equal(zero.isError, false, zero.text);
    assert.equal(zero.json.count, 0);
    assert.equal(zero.json.returned, 0);
    assert.equal(zero.json.truncated, false);
    assert.equal(zero.json.windows.length, 0);

    const lt20 = await mcp.callTool('app_window', { action: 'list', title_contains: mainTitle });
    assert.equal(lt20.isError, false, lt20.text);
    assert.equal(lt20.json.count, 1);
    assert.equal(lt20.json.returned, 1);
    assert.equal(lt20.json.truncated, false);
    assert.equal(lt20.json.windows.length, 1);

    const batchPrefix20 = `OrcaUiaBatch20-${uniqueSuffix}`;
    const ready20 = path.join(tmpDir, 'batch20.json');
    const fix20 = startWpfFixture({ title: batchPrefix20, count: 20, readyFile: ready20 });
    t.after(() => { try { fix20.child.kill(); } catch {} });
    await waitForReady(ready20, fix20.child);

    const eq20 = await mcp.callTool('app_window', { action: 'list', title_contains: batchPrefix20 });
    assert.equal(eq20.isError, false, eq20.text);
    assert.equal(eq20.json.count, 20);
    assert.equal(eq20.json.returned, 20);
    assert.equal(eq20.json.truncated, false);
    assert.equal(eq20.json.windows.length, 20);

    const batchPrefix21 = `OrcaUiaBatch21-${uniqueSuffix}`;
    const ready21 = path.join(tmpDir, 'batch21.json');
    const fix21 = startWpfFixture({ title: batchPrefix21, count: 21, readyFile: ready21 });
    t.after(() => { try { fix21.child.kill(); } catch {} });
    await waitForReady(ready21, fix21.child);

    const gt20 = await mcp.callTool('app_window', { action: 'list', title_contains: batchPrefix21 });
    assert.equal(gt20.isError, false, gt20.text);
    assert.equal(gt20.json.count, 21);
    assert.equal(gt20.json.returned, 20);
    assert.equal(gt20.json.truncated, true);
    assert.equal(gt20.json.windows.length, 20);
  });

  test('V-P1-01: empty filter rejection with zero side-effects', async () => {
    const fgBefore = getForegroundHwndHex();
    const snapBefore = await mcp.callTool('app_snapshot', {});
    assert.equal(snapBefore.isError, false, snapBefore.text);
    const attachedHwndBefore = snapBefore.structured.capture.window.hwnd;
    const attachedPidBefore = snapBefore.structured.capture.window.pid;
    const btnNode = snapBefore.structured.nodes.find((n) => n.name === 'PresentButton');
    assert.ok(btnNode && btnNode.qualified_id, 'PresentButton should have qualified_id');

    const shotRejectPath = path.join(tmpDir, 'should-not-exist.png');
    assert.equal(fs.existsSync(shotRejectPath), false);

    assertBadArgs(await mcp.callTool('app_wait', { name_contains: '' }), ['name_contains'], 'app_wait empty name_contains');
    assertBadArgs(await mcp.callTool('app_attach', { title_contains: '' }), ['title_contains'], 'app_attach empty title_contains');
    assertBadArgs(await mcp.callTool('app_window', { action: 'list', title_contains: '' }), ['title_contains'], 'app_window list empty title_contains');
    assertBadArgs(await mcp.callTool('app_window', { action: 'focus', title_contains: '', foreground_policy: 'allow' }), ['title_contains'], 'app_window focus empty title_contains');
    assertBadArgs(await mcp.callTool('app_window', { action: 'list', class_contains: '' }), ['class_contains'], 'app_window empty class_contains');
    assertBadArgs(await mcp.callTool('app_shot', { path: shotRejectPath, title_contains: '' }), ['title_contains'], 'app_shot empty title_contains');
    assertBadArgs(await mcp.callTool('app_cdp', { title_contains: '' }), ['title_contains'], 'app_cdp empty title_contains');
    assertBadArgs(await mcp.callTool('app_cdp', { url_contains: '' }), ['url_contains'], 'app_cdp empty url_contains');
    assertBadArgs(
      await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid, title_contains: '' } }),
      ['window.title_contains'],
      'app_events empty window.title_contains'
    );
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', name_contains: '' }), ['name_contains'], 'app_act empty name_contains');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', target: { name_contains: '' } }), ['target.name_contains'], 'app_act empty target.name_contains');

    // Verify zero side effects: no screenshot file written, foreground unchanged, attached target & generation intact
    assert.equal(fs.existsSync(shotRejectPath), false, 'rejected app_shot must not create file');
    assert.equal(getForegroundHwndHex(), fgBefore, 'rejected calls must not change foreground window');

    const actAfterRejects = await mcp.callTool('app_act', { action: 'click', id: btnNode.qualified_id });
    assert.equal(actAfterRejects.isError, false, `attached generation should stay intact: ${actAfterRejects.text}`);

    const snapAfter = await mcp.callTool('app_snapshot', {});
    assert.equal(snapAfter.isError, false);
    assert.equal(snapAfter.structured.capture.window.hwnd, attachedHwndBefore);
    assert.equal(snapAfter.structured.capture.window.pid, attachedPidBefore);

    // Valid non-empty substrings and omitted filters still succeed
    const okWait = await mcp.callTool('app_wait', { name_contains: 'Present', timeout_ms: 800 });
    assert.equal(okWait.isError, false, okWait.text);
    const okWinOmit = await mcp.callTool('app_window', { action: 'list' });
    assert.equal(okWinOmit.isError, false, okWinOmit.text);
    const okWinFilter = await mcp.callTool('app_window', { action: 'list', title_contains: 'V071A' });
    assert.equal(okWinFilter.isError, false, okWinFilter.text);
    assert.equal(okWinFilter.json.count, 1);

    const okAttach = await mcp.callTool('app_attach', { title_contains: mainTitle, preload: false });
    assert.equal(okAttach.isError, false, okAttach.text);
    const okAttachPid = await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload: false });
    assert.equal(okAttachPid.isError, false, okAttachPid.text);

    const shotOkPath = path.join(tmpDir, 'ok-shot.png');
    const okShot = await mcp.callTool('app_shot', { path: shotOkPath, title_contains: mainTitle });
    assert.equal(okShot.isError, false, okShot.text);
    assert.equal(okShot.json.ok, true);
    assert.equal(fs.existsSync(shotOkPath), true, 'valid app_shot should create PNG');
  });

  test('V-P1-02: proposal bad types, all 10 tools, arguments non-object, null vs omitted, steps[], and INTERNAL boundary', async () => {
    // 1. All 7 exact proposal bad values
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: 1 }), ['state', 'string'], 'proposal state=1');
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: true }), ['state', 'string'], 'proposal state=true');
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', state: ['appear'] }), ['state', 'string'], 'proposal state=["appear"]');
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', timeout_ms: '500' }), ['timeout_ms', 'integer'], 'proposal timeout_ms="500"');
    assertBadArgs(await mcp.callTool('app_snapshot', { max_nodes: 'abc' }), ['max_nodes', 'integer'], 'proposal max_nodes="abc"');
    assertBadArgs(await mcp.callTool('app_attach', { pid: 'x' }), ['pid', 'integer'], 'proposal pid="x"');
    assertBadArgs(await mcp.callTool('app_act', { action: 1, target: { name: 'PresentButton' } }), ['action', 'string'], 'proposal action=1');

    // 2. Integer float / overflow / boolean / array / object across all 10 tools
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', timeout_ms: 1.5 }), ['timeout_ms', 'integer'], 'float timeout_ms');
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 'PresentButton', timeout_ms: 999999999999 }), ['timeout_ms', 'integer'], 'overflow timeout_ms');
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: 123 }), ['name_contains', 'string'], 'int name_contains');

    assertBadArgs(await mcp.callTool('app_launch', { path: 123 }), ['path', 'string'], 'app_launch path=123');
    assertBadArgs(await mcp.callTool('app_launch', { path: 'notepad.exe', force_accessibility: 'yes' }), ['force_accessibility', 'boolean'], 'app_launch force_accessibility="yes"');
    assertBadArgs(await mcp.callTool('app_launch', { path: 'notepad.exe', preload: 1 }), ['preload', 'boolean'], 'app_launch preload=1');
    assertBadArgs(await mcp.callTool('app_launch', { path: 'notepad.exe', timeout_ms: '500' }), ['timeout_ms', 'integer'], 'app_launch timeout_ms="500"');

    assertBadArgs(await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload: 'true' }), ['preload', 'boolean'], 'app_attach preload="true"');
    assertBadArgs(await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload_ms: false }), ['preload_ms', 'integer'], 'app_attach preload_ms=false');
    assertBadArgs(await mcp.callTool('app_attach', { pid: fixtureInfo.pid, foreground_policy: 123 }), ['foreground_policy', 'string'], 'app_attach foreground_policy=123');

    assertBadArgs(await mcp.callTool('app_warmup', { min_nodes: '200' }), ['min_nodes', 'integer'], 'app_warmup min_nodes="200"');
    assertBadArgs(await mcp.callTool('app_warmup', { timeout_ms: [] }), ['timeout_ms', 'integer'], 'app_warmup timeout_ms=[]');

    assertBadArgs(await mcp.callTool('app_window', { action: 1 }), ['action', 'string'], 'app_window action=1');
    assertBadArgs(await mcp.callTool('app_window', { pid: 1.5 }), ['pid', 'integer'], 'app_window pid=1.5');
    assertBadArgs(await mcp.callTool('app_window', { settle_ms: '400' }), ['settle_ms', 'integer'], 'app_window settle_ms="400"');
    assertBadArgs(await mcp.callTool('app_window', { foreground_policy: true }), ['foreground_policy', 'string'], 'app_window foreground_policy=true');

    assertBadArgs(await mcp.callTool('app_cdp', { port: '9222' }), ['port', 'integer'], 'app_cdp port="9222"');
    assertBadArgs(await mcp.callTool('app_cdp', { clear_first: 'false' }), ['clear_first', 'boolean'], 'app_cdp clear_first="false"');
    assertBadArgs(await mcp.callTool('app_cdp', { timeout_ms: {} }), ['timeout_ms', 'integer'], 'app_cdp timeout_ms={}');
    assertBadArgs(await mcp.callTool('app_cdp', { action: [] }), ['action', 'string'], 'app_cdp action=[]');

    assertBadArgs(await mcp.callTool('app_snapshot', { interactive_only: 'true' }), ['interactive_only', 'boolean'], 'app_snapshot interactive_only="true"');
    assertBadArgs(await mcp.callTool('app_snapshot', { breadth_first: 1 }), ['breadth_first', 'boolean'], 'app_snapshot breadth_first=1');
    assertBadArgs(await mcp.callTool('app_snapshot', { skip_zero_rect: [] }), ['skip_zero_rect', 'boolean'], 'app_snapshot skip_zero_rect=[]');
    assertBadArgs(await mcp.callTool('app_snapshot', { include_ancestry: 'yes' }), ['include_ancestry', 'boolean'], 'app_snapshot include_ancestry="yes"');
    assertBadArgs(await mcp.callTool('app_snapshot', { ancestry_max_depth: '64' }), ['ancestry_max_depth', 'integer'], 'app_snapshot ancestry_max_depth="64"');
    assertBadArgs(await mcp.callTool('app_snapshot', { since: 123 }), ['since', 'string'], 'app_snapshot since=123');
    assertBadArgs(await mcp.callTool('app_snapshot', { format: 99 }), ['format', 'string'], 'app_snapshot format=99');

    assertBadArgs(await mcp.callTool('app_events', { action: 1 }), ['action', 'string'], 'app_events action=1');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', kinds: 'focus' }), ['kinds', 'array'], 'app_events kinds="focus"');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', kinds: [123] }), ['kinds[0]', 'string'], 'app_events kinds[0]=123');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', kinds: [null] }), ['kinds[0]', 'string'], 'app_events kinds[0]=null');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', window: 'bad' }), ['window', 'object'], 'app_events window="bad"');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', window: { pid: 'x' } }), ['window.pid', 'integer'], 'app_events window.pid="x"');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid }, debounce_ms: '80' }), ['debounce_ms', 'integer'], 'app_events debounce_ms="80"');
    assertBadArgs(await mcp.callTool('app_events', { action: 'subscribe', window: { pid: fixtureInfo.pid }, lease_s: true }), ['lease_s', 'integer'], 'app_events lease_s=true');
    assertBadArgs(await mcp.callTool('app_events', { action: 'poll', limit: '64' }), ['limit', 'integer'], 'app_events limit="64"');
    assertBadArgs(await mcp.callTool('app_events', { action: 'poll', max_bytes: false }), ['max_bytes', 'integer'], 'app_events max_bytes=false');
    assertBadArgs(await mcp.callTool('app_events', { action: 'status', subscription_id: 123 }), ['subscription_id', 'string'], 'app_events subscription_id=123');

    assertBadArgs(await mcp.callTool('app_act', { action: 'click', target: 'bad' }), ['target', 'object'], 'app_act target="bad"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', target: { name: 'PresentButton', index: '0' } }), ['target.index', 'integer'], 'app_act target.index="0"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', target: { type: 123 } }), ['target.type', 'string'], 'app_act target.type=123');
    assertBadArgs(await mcp.callTool('app_act', { steps: 'bad' }), ['steps', 'array'], 'app_act steps="bad"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', changes: 'true', target: { name: 'PresentButton' } }), ['changes', 'boolean'], 'app_act changes="true"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', stop_on_error: 0, target: { name: 'PresentButton' } }), ['stop_on_error', 'boolean'], 'app_act stop_on_error=0');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', settle_ms: '150', target: { name: 'PresentButton' } }), ['settle_ms', 'integer'], 'app_act settle_ms="150"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', idle_ms: '3000', target: { name: 'PresentButton' } }), ['idle_ms', 'integer'], 'app_act idle_ms="3000"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', id: 'e1', require_generation: 'yes' }), ['require_generation', 'boolean'], 'app_act require_generation="yes"');
    assertBadArgs(await mcp.callTool('app_act', { action: 'click', path: 'bad' }), ['path', 'object'], 'app_act path="bad"');
    assertBadArgs(
      await mcp.callTool('app_act', {
        action: 'click',
        path: { segments: [], target: { type: 123 }, completeness: 'complete', snapshot_generation: 1 },
      }),
      ['path.target.type', 'string'],
      'app_act path.target.type=123'
    );

    assertBadArgs(await mcp.callTool('app_shot', { path: 123 }), ['path', 'string'], 'app_shot path=123');
    assertBadArgs(await mcp.callTool('app_shot', { path: '' }), ['path'], 'app_shot path=""');
    assertBadArgs(await mcp.callTool('app_shot', { path: path.join(tmpDir, 'x.png'), pid: 'x' }), ['pid', 'integer'], 'app_shot pid="x"');

    // 3. Non-object params.arguments vs omitted params.arguments
    for (const badArgs of [[], 123, 'bad', true, null]) {
      assertBadArgs(
        await mcp.callToolRaw({ name: 'app_window', arguments: badArgs }),
        ['arguments', 'object'],
        `tools/call arguments=${JSON.stringify(badArgs)}`
      );
    }
    const omittedArgsRes = await mcp.callToolRaw({ name: 'app_window' });
    assert.equal(omittedArgsRes.isError, false, `omitted arguments should default to {}: ${omittedArgsRes.text}`);

    // 4. Subsequent valid calls in the SAME session still succeed
    const validAfter = await mcp.callTool('app_window', { action: 'list', title_contains: mainTitle });
    assert.equal(validAfter.isError, false);
    assert.equal(validAfter.json.count, 1);

    // 5. Explicit null vs omitted vs required null
    const nullAct = await mcp.callTool('app_act', {
      action: 'click',
      target: { type: 'Button', name: 'PresentButton', index: null },
      text: null,
      input: null,
    });
    assert.equal(nullAct.isError, false, `optional null on app_act should succeed: ${nullAct.text}`);
    assertBadArgs(await mcp.callTool('app_wait', { name_contains: null }), ['name_contains'], 'app_wait required name_contains=null');

    // 6. V-REG-01: steps[] preserves prior step results and reports per-step BAD_ARGS with outer isError=false
    const stepsBadAction = await mcp.callTool('app_act', {
      steps: [
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
        { action: 1 },
      ],
    });
    assert.equal(stepsBadAction.isError, false, `steps[] bad step must keep outer isError=false: ${stepsBadAction.text}`);
    assert.equal(stepsBadAction.structured.summary.ok, 1);
    assert.equal(stepsBadAction.structured.summary.done, 2);
    assert.equal(stepsBadAction.structured.steps[0].ok, true);
    assert.equal(stepsBadAction.structured.steps[1].ok, false);
    assert.equal(stepsBadAction.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(stepsBadAction.structured.steps[1].message.includes('steps[1].action'), stepsBadAction.structured.steps[1].message);

    const stepsEmptyFilter = await mcp.callTool('app_act', {
      steps: [
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
        { action: 'wait', name_contains: '' },
      ],
    });
    assert.equal(stepsEmptyFilter.isError, false);
    assert.equal(stepsEmptyFilter.structured.steps[0].ok, true);
    assert.equal(stepsEmptyFilter.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(stepsEmptyFilter.structured.steps[1].message.includes('steps[1].name_contains'), stepsEmptyFilter.structured.steps[1].message);

    const stepsNonObject = await mcp.callTool('app_act', {
      steps: [
        { action: 'wait', name_contains: 'PresentButton', timeout_ms: 500 },
        123,
      ],
    });
    assert.equal(stepsNonObject.isError, false);
    assert.equal(stepsNonObject.structured.steps[0].ok, true);
    assert.equal(stepsNonObject.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(stepsNonObject.structured.steps[1].message.includes('steps[1]'), stepsNonObject.structured.steps[1].message);

    // 7. Genuine uncaught internal exception still goes through INTERNAL error boundary
    const internalMcp = new McpSession(exePath, { ORCA_UIA_TEST_INJECT_INTERNAL_ERROR: 'app_window' });
    try {
      await internalMcp.init();
      const internalRes = await internalMcp.callTool('app_window', { action: 'list' });
      assert.equal(internalRes.isError, true);
      assert.equal(internalRes.json.error, 'INTERNAL');
      assert.ok(internalRes.json.message.includes('Injected internal fault'), internalRes.text);
      const stillWorks = await internalMcp.callTool('app_wait', { name_contains: 'Missing', state: 'gone', timeout_ms: 100 });
      // Note: not attached in internalMcp, should cleanly return NOT_ATTACHED (not INTERNAL)
      assert.equal(stillWorks.isError, true);
      assert.equal(stillWorks.json.error, 'NOT_ATTACHED');
    } finally {
      internalMcp.close();
    }
  });
});
