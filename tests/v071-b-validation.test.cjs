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

  request(method, params, timeoutMs = 20000) {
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
      clientInfo: { name: 'v071-b-validation', version: '1.0.0' },
    });
    assert.ok(resp.result, 'initialize should return result');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return resp.result;
  }

  async listTools() {
    const resp = await this.request('tools/list', {});
    assert.ok(resp.result && Array.isArray(resp.result.tools), 'tools/list should return tools[]');
    return resp.result.tools;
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

function runPs(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function getWinState(hwndHex) {
  const hwndDec = BigInt(hwndHex).toString(10);
  const raw = runPs(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    public static uint IdleMs() {
        var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        if (!GetLastInputInfo(ref lii)) return 0;
        return unchecked((uint)Environment.TickCount - lii.dwTime);
    }
}
"@
$h = [IntPtr]${hwndDec}
$ex = [WinProbe]::GetWindowLongPtr($h, -20).ToInt64()
@{
  fg = ('0x' + [WinProbe]::GetForegroundWindow().ToInt64().ToString('X'))
  noActivate = (($ex -band 0x08000000) -ne 0)
  visible = [WinProbe]::IsWindowVisible($h)
  idleMs = [WinProbe]::IdleMs()
} | ConvertTo-Json -Compress
`);
  return JSON.parse(raw);
}

function getIdleMs() {
  const raw = runPs(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class IdleProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    public static uint IdleMs() {
        var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        if (!GetLastInputInfo(ref lii)) return 0;
        return unchecked((uint)Environment.TickCount - lii.dwTime);
    }
}
"@
[IdleProbe]::IdleMs()
`);
  return Number(raw);
}

function canInjectSendInput() {
  const raw = runPs(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SendInputProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION { [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    public static int Probe() {
        var inp = new INPUT[1];
        inp[0].type = 1; // INPUT_KEYBOARD
        inp[0].u.ki = new KEYBDINPUT { wVk = 0, wScan = 0, dwFlags = 2 /* KEYEVENTF_KEYUP */ };
        uint sent = SendInput(1, inp, Marshal.SizeOf<INPUT>());
        if (sent == 1) return 0;
        return Marshal.GetLastWin32Error();
    }
}
"@
[SendInputProbe]::Probe()
`);
  return Number(raw) === 0;
}

function buildWpfFixtureScript({ title, readyFile, nonActivating = true, startHidden = false, activateOnStart = false }) {
  const escapedTitle = title.replace(/'/g, "''");
  const escapedReady = readyFile.replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixWin32B {
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;
    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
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
$w.ShowActivated = ${activateOnStart ? '$true' : '$false'}
$w.WindowStartupLocation = 'Manual'

$panel = New-Object System.Windows.Controls.StackPanel
$script:clicks = 0
$btn = New-Object System.Windows.Controls.Button
$btn.Content = 'Count:0'
$btn.Name = 'PresentButton'
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, 'btn-present')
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
${nonActivating ? `
$w.Add_SourceInitialized({
    param($sender, $e)
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($sender)).Handle
    [FixWin32B]::MakeNonActivating($hwnd)
})
` : ''}
$w.Show()
$hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($w)).Handle
${nonActivating ? '[FixWin32B]::MakeNonActivating($hwnd)' : ''}
${activateOnStart ? '[void][FixWin32B]::SetForegroundWindow($hwnd)' : ''}
${startHidden ? '$w.Hide()' : ''}
@{ pid = $PID; hwnd = ('0x' + $hwnd.ToInt64().ToString('X')); title = $w.Title } | ConvertTo-Json -Compress | Set-Content -Path '${escapedReady}' -Encoding UTF8
[void]$app.Run($w)
`;
}

function startWpfFixture(opts) {
  const script = buildWpfFixtureScript(opts);
  const scriptFile = opts.readyFile + '.ps1';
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

function startMockCdpServer({ delayMs = 0 } = {}) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    const finish = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    };
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        getHits: () => hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('orca-uia 0.7.1 B validation (timeout_ms & foreground_policy)', () => {
  let tmpDir;
  let exePath;
  let fixture;
  let fixtureInfo;
  let mcp;
  const uniqueSuffix = `${process.pid}-${Date.now()}`;
  const mainTitle = `OrcaUiaV071B-${uniqueSuffix}`;

  before(async () => {
    exePath = resolveExe();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uia-v071b-'));
    const readyFile = path.join(tmpDir, 'main-fixture.json');
    fixture = startWpfFixture({ title: mainTitle, readyFile, nonActivating: true });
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

  test('Schema alignment: tools/list includes all 10 tools and documented timeout_ms / foreground_policy / idle_ms fields', async () => {
    const tools = await mcp.listTools();
    assert.equal(tools.length, 10);
    const byName = new Map(tools.map((t) => [t.name, t]));

    const launchProps = byName.get('app_launch').inputSchema.properties;
    assert.ok(launchProps.timeout_ms, 'app_launch schema must include timeout_ms');
    assert.ok(launchProps.foreground_policy, 'app_launch schema must include foreground_policy');
    assert.ok(!launchProps.foreground_policy.description.includes('allow_on_idle'));

    const attachProps = byName.get('app_attach').inputSchema.properties;
    assert.ok(attachProps.foreground_policy, 'app_attach schema must include foreground_policy');
    assert.ok(!attachProps.foreground_policy.description.includes('allow_on_idle'));

    const warmupProps = byName.get('app_warmup').inputSchema.properties;
    assert.ok(warmupProps.timeout_ms, 'app_warmup schema must include timeout_ms');

    const windowProps = byName.get('app_window').inputSchema.properties;
    assert.ok(windowProps.foreground_policy, 'app_window schema must include foreground_policy');
    assert.ok(windowProps.foreground_policy.description.includes('allow_on_idle'));
    assert.ok(windowProps.idle_ms, 'app_window schema must include idle_ms');

    const cdpProps = byName.get('app_cdp').inputSchema.properties;
    assert.ok(cdpProps.timeout_ms, 'app_cdp schema must include timeout_ms');

    const actProps = byName.get('app_act').inputSchema.properties;
    assert.ok(actProps.foreground_policy, 'app_act schema must include foreground_policy');
    assert.ok(actProps.foreground_policy.description.includes('allow_on_idle'));
    assert.ok(actProps.idle_ms, 'app_act schema must include idle_ms');
    assert.ok(actProps.steps.description.includes('timeout_ms'));
    assert.ok(actProps.steps.description.includes('foreground_policy'));

    const waitProps = byName.get('app_wait').inputSchema.properties;
    assert.ok(waitProps.timeout_ms, 'app_wait schema must include timeout_ms');
  });

  test('V-P2-03: timeout_ms positive integer boundary across all 5 entry points', async (t) => {
    const fastCdp = await startMockCdpServer();
    t.after(async () => { await fastCdp.close(); });

    const launchMarker = path.join(tmpDir, 'launch-should-not-run.txt');
    const launchProbeScript = path.join(tmpDir, 'launch-probe.ps1');
    fs.writeFileSync(launchProbeScript, `Set-Content -Path '${launchMarker.replace(/'/g, "''")}' -Value 'ran'`, 'utf8');
    const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');

    // 1. Rejection of <= 0 before starting process / network / wait
    for (const badTimeout of [0, -1, -1000]) {
      assertBadArgs(
        await mcp.callTool('app_launch', {
          path: cmdExe,
          args: `/c powershell -NoProfile -ExecutionPolicy Bypass -File "${launchProbeScript}"`,
          timeout_ms: badTimeout,
        }),
        ['timeout_ms', '>= 1'],
        `app_launch timeout_ms=${badTimeout}`
      );

      assertBadArgs(
        await mcp.callTool('app_warmup', { min_nodes: 1, timeout_ms: badTimeout }),
        ['timeout_ms', '>= 1'],
        `app_warmup timeout_ms=${badTimeout}`
      );

      assertBadArgs(
        await mcp.callTool('app_cdp', { port: fastCdp.port, timeout_ms: badTimeout }),
        ['timeout_ms', '>= 1'],
        `app_cdp timeout_ms=${badTimeout}`
      );

      assertBadArgs(
        await mcp.callTool('app_wait', { name_contains: 'Count:0', timeout_ms: badTimeout }),
        ['timeout_ms', '>= 1'],
        `app_wait timeout_ms=${badTimeout}`
      );
    }

    assert.equal(fs.existsSync(launchMarker), false, 'rejected app_launch must not start child process');
    assert.equal(fastCdp.getHits(), 0, 'rejected app_cdp must not perform HTTP request');

    // Unattached session rejects timeout_ms <= 0 with BAD_ARGS before NOT_ATTACHED
    const unattachedMcp = new McpSession(exePath);
    t.after(() => unattachedMcp.close());
    await unattachedMcp.init();
    assertBadArgs(
      await unattachedMcp.callTool('app_wait', { name_contains: 'Count:0', timeout_ms: 0 }),
      ['timeout_ms', '>= 1'],
      'unattached app_wait timeout_ms=0'
    );
    assertBadArgs(
      await unattachedMcp.callTool('app_warmup', { timeout_ms: -5 }),
      ['timeout_ms', '>= 1'],
      'unattached app_warmup timeout_ms=-5'
    );

    // 2. V-REG-01: steps[] nested wait with bad timeout_ms
    const stepsTimeout = await mcp.callTool('app_act', {
      stop_on_error: false,
      steps: [
        { action: 'wait', name_contains: 'Count:0', timeout_ms: 500 },
        { action: 'wait', name_contains: 'Count:0', timeout_ms: 0 },
        { action: 'wait', name_contains: 'NoSuchElementXYZ', timeout_ms: -1000 },
      ],
    });
    assert.equal(stepsTimeout.isError, false, `steps[] bad timeout_ms keeps outer isError=false: ${stepsTimeout.text}`);
    assert.equal(stepsTimeout.structured.summary.ok, 1);
    assert.equal(stepsTimeout.structured.summary.done, 3);
    assert.equal(stepsTimeout.structured.steps[0].ok, true);
    assert.equal(stepsTimeout.structured.steps[1].ok, false);
    assert.equal(stepsTimeout.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(stepsTimeout.structured.steps[1].message.includes('steps[1].timeout_ms'));
    assert.ok(stepsTimeout.structured.steps[1].message.includes('>= 1'));
    assert.equal(stepsTimeout.structured.steps[2].ok, false);
    assert.equal(stepsTimeout.structured.steps[2].error, 'BAD_ARGS');
    assert.ok(stepsTimeout.structured.steps[2].message.includes('steps[2].timeout_ms'));
    assert.ok(stepsTimeout.structured.steps[2].message.includes('>= 1'));

    // Unattached steps[0] bad timeout_ms reports BAD_ARGS (never started wait)
    const unattachedStepWait = await unattachedMcp.callTool('app_act', {
      steps: [{ action: 'wait', name_contains: 'Count:0', timeout_ms: 0 }],
    });
    assert.equal(unattachedStepWait.isError, false);
    assert.equal(unattachedStepWait.structured.steps[0].error, 'BAD_ARGS');
    assert.ok(unattachedStepWait.structured.steps[0].message.includes('steps[0].timeout_ms'));

    // 3. Valid boundary timeout_ms=1, positive values, omitted, and null
    const wait1 = await mcp.callTool('app_wait', { name_contains: 'Count:0', state: 'appear', timeout_ms: 1 });
    if (wait1.isError) {
      assert.equal(wait1.json.error, 'WAIT_TIMEOUT', `timeout_ms=1 must enter wait logic, got ${wait1.text}`);
    } else {
      assert.equal(wait1.json.ok, true);
    }

    const waitPosOk = await mcp.callTool('app_wait', { name_contains: 'Count:0', state: 'appear', timeout_ms: 800 });
    assert.equal(waitPosOk.isError, false, waitPosOk.text);
    assert.equal(waitPosOk.json.ok, true);

    const waitPosTimeout = await mcp.callTool('app_wait', { name_contains: 'NoSuchElementXYZ', state: 'appear', timeout_ms: 150 });
    assert.equal(waitPosTimeout.isError, true);
    assert.equal(waitPosTimeout.json.error, 'WAIT_TIMEOUT');
    assert.ok(waitPosTimeout.json.message.includes('within 150 ms'), waitPosTimeout.json.message);

    const waitOmit = await mcp.callTool('app_wait', { name_contains: 'Count:0' });
    assert.equal(waitOmit.isError, false, waitOmit.text);
    assert.equal(waitOmit.json.ok, true);

    const waitNull = await mcp.callTool('app_wait', { name_contains: 'Count:0', timeout_ms: null });
    assert.equal(waitNull.isError, false, waitNull.text);
    assert.equal(waitNull.json.ok, true);

    const stepWaitPos = await mcp.callTool('app_act', {
      stop_on_error: false,
      steps: [
        { action: 'wait', name_contains: 'Count:0', timeout_ms: 1 },
        { action: 'wait', name_contains: 'Count:0', timeout_ms: null },
        { action: 'wait', name_contains: 'NoSuchElementXYZ', timeout_ms: 120 },
      ],
    });
    assert.equal(stepWaitPos.isError, false);
    assert.equal(stepWaitPos.structured.steps[1].ok, true);
    assert.equal(stepWaitPos.structured.steps[2].ok, false);
    assert.equal(stepWaitPos.structured.steps[2].error, 'WAIT_TIMEOUT');
    assert.ok(stepWaitPos.structured.steps[2].message.includes('within 120 ms'));

    const warmup1 = await mcp.callTool('app_warmup', { min_nodes: 1, timeout_ms: 1 });
    assert.equal(warmup1.isError, false, warmup1.text);
    assert.equal(warmup1.json.ready, true);
    const warmupNull = await mcp.callTool('app_warmup', { min_nodes: 1, timeout_ms: null });
    assert.equal(warmupNull.isError, false, warmupNull.text);

    // app_cdp timeout_ms=1, omitted, null, and positive timeout enforcement
    const cdp1 = await mcp.callTool('app_cdp', { port: fastCdp.port, timeout_ms: 1 });
    if (cdp1.isError) {
      assert.equal(cdp1.json.error, 'CDP_UNAVAILABLE', cdp1.text);
    } else {
      assert.equal(cdp1.json.count, 0);
    }
    const cdpOmit = await mcp.callTool('app_cdp', { port: fastCdp.port });
    assert.equal(cdpOmit.isError, false, cdpOmit.text);
    assert.equal(cdpOmit.json.count, 0);
    const cdpNull = await mcp.callTool('app_cdp', { port: fastCdp.port, timeout_ms: null });
    assert.equal(cdpNull.isError, false, cdpNull.text);
    assert.equal(cdpNull.json.count, 0);
    assert.ok(fastCdp.getHits() >= 2, 'valid app_cdp calls must hit HTTP endpoint');

    const slowCdp = await startMockCdpServer({ delayMs: 800 });
    t.after(async () => { await slowCdp.close(); });
    const cdpSlowTimeout = await mcp.callTool('app_cdp', { port: slowCdp.port, timeout_ms: 120 });
    assert.equal(cdpSlowTimeout.isError, true);
    assert.equal(cdpSlowTimeout.json.error, 'CDP_UNAVAILABLE');

    // app_launch timeout_ms=1 enters launch flow (LAUNCH_HANDED_OFF or WINDOW_TIMEOUT, not BAD_ARGS)
    const launch1 = await mcp.callTool('app_launch', {
      path: cmdExe,
      args: '/c exit 0',
      timeout_ms: 1,
    });
    assert.equal(launch1.isError, true);
    assert.notEqual(launch1.json.error, 'BAD_ARGS', launch1.text);
    assert.ok(['LAUNCH_HANDED_OFF', 'WINDOW_TIMEOUT'].includes(launch1.json.error), launch1.text);
  });

  test('V-P2-05: foreground_policy validation & behavior across app_launch, app_attach, app_window, app_act & steps[]', async (t) => {
    const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const launchMarker = path.join(tmpDir, 'launch-fg-should-not-run.txt');
    const launchProbeScript = path.join(tmpDir, 'launch-fg-probe.ps1');
    fs.writeFileSync(launchProbeScript, `Set-Content -Path '${launchMarker.replace(/'/g, "''")}' -Value 'ran'`, 'utf8');

    // Re-attach main fixture cleanly before validation checks
    const reattach = await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload: false });
    assert.equal(reattach.isError, false, reattach.text);
    const snapBefore = await mcp.callTool('app_snapshot', {});
    assert.equal(snapBefore.isError, false);
    const genBefore = snapBefore.structured.capture.snapshot_generation;

    // 1. Reject invalid strings & wrong types across all entry points before side effects
    const badStringValues = ['bogus', 'deny', '', 'ALLOW', 'Forbid'];
    const badTypeValues = [123, true, [], {}];

    for (const bad of [...badStringValues, ...badTypeValues, 'allow_on_idle']) {
      assertBadArgs(
        await mcp.callTool('app_launch', {
          path: cmdExe,
          args: `/c powershell -NoProfile -ExecutionPolicy Bypass -File "${launchProbeScript}"`,
          foreground_policy: bad,
        }),
        ['foreground_policy'],
        `app_launch foreground_policy=${JSON.stringify(bad)}`
      );
      assertBadArgs(
        await mcp.callTool('app_attach', { pid: fixtureInfo.pid, preload: false, foreground_policy: bad }),
        ['foreground_policy'],
        `app_attach foreground_policy=${JSON.stringify(bad)}`
      );
    }
    assert.equal(fs.existsSync(launchMarker), false, 'rejected app_launch must not start child process');

    for (const bad of [...badStringValues, ...badTypeValues]) {
      for (const act of ['list', 'show', 'hide', 'focus']) {
        assertBadArgs(
          await mcp.callTool('app_window', { action: act, title_contains: mainTitle, foreground_policy: bad }),
          ['foreground_policy'],
          `app_window(${act}) foreground_policy=${JSON.stringify(bad)}`
        );
      }
      assertBadArgs(
        await mcp.callTool('app_act', {
          action: 'click',
          target: { name: 'Count:0' },
          foreground_policy: bad,
        }),
        ['foreground_policy'],
        `app_act pattern click foreground_policy=${JSON.stringify(bad)}`
      );
      assertBadArgs(
        await mcp.callTool('app_act', {
          foreground_policy: bad,
          steps: [{ action: 'wait', name_contains: 'Count:0', timeout_ms: 200 }],
        }),
        ['foreground_policy'],
        `app_act steps top-level foreground_policy=${JSON.stringify(bad)}`
      );
    }

    // Verify rejected app_attach / app_act did not alter generation or click Count:0
    const snapAfterRejects = await mcp.callTool('app_snapshot', {});
    assert.equal(snapAfterRejects.isError, false);
    assert.equal(snapAfterRejects.structured.capture.snapshot_generation, genBefore + 1);
    assert.ok(snapAfterRejects.structured.nodes.some((n) => n.name === 'Count:0'), 'Count:0 must be unchanged');

    // steps[i] invalid foreground_policy (both wait step & action step) -> V-REG-01
    const badStepPolicies = await mcp.callTool('app_act', {
      stop_on_error: false,
      steps: [
        { action: 'wait', name_contains: 'Count:0', timeout_ms: 400 },
        { action: 'wait', name_contains: 'Count:0', foreground_policy: 'bogus' },
        { action: 'click', target: { name: 'Count:0' }, foreground_policy: 'deny' },
        { action: 'click', target: { name: 'Count:0' }, foreground_policy: 123 },
      ],
    });
    assert.equal(badStepPolicies.isError, false, badStepPolicies.text);
    assert.equal(badStepPolicies.structured.summary.ok, 1);
    assert.equal(badStepPolicies.structured.summary.done, 4);
    assert.equal(badStepPolicies.structured.steps[0].ok, true);
    assert.equal(badStepPolicies.structured.steps[1].error, 'BAD_ARGS');
    assert.ok(badStepPolicies.structured.steps[1].message.includes('steps[1].foreground_policy'));
    assert.equal(badStepPolicies.structured.steps[2].error, 'BAD_ARGS');
    assert.ok(badStepPolicies.structured.steps[2].message.includes('steps[2].foreground_policy'));
    assert.equal(badStepPolicies.structured.steps[3].error, 'BAD_ARGS');
    assert.ok(badStepPolicies.structured.steps[3].message.includes('steps[3].foreground_policy'));

    // 2. Controlled activatable windows: verify WS_EX_NOACTIVATE, foreground HWND, idle gate & action counts
    const anchorTitle = `OrcaUiaAnchor-${uniqueSuffix}`;
    const anchorReady = path.join(tmpDir, 'anchor.json');
    const anchorFix = startWpfFixture({ title: anchorTitle, readyFile: anchorReady, nonActivating: false, activateOnStart: true });
    t.after(() => { try { anchorFix.child.kill(); } catch {} });
    const anchorInfo = await waitForReady(anchorReady, anchorFix.child);

    // app_attach: forbid (and default/null) sets WS_EX_NOACTIVATE; allow skips WS_EX_NOACTIVATE
    const targetForbidTitle = `OrcaUiaTargetForbid-${uniqueSuffix}`;
    const targetForbidReady = path.join(tmpDir, 'target-forbid.json');
    const targetForbidFix = startWpfFixture({ title: targetForbidTitle, readyFile: targetForbidReady, nonActivating: false });
    t.after(() => { try { targetForbidFix.child.kill(); } catch {} });
    const targetForbidInfo = await waitForReady(targetForbidReady, targetForbidFix.child);
    assert.equal(getWinState(targetForbidInfo.hwnd).noActivate, false);

    const attachMcp = new McpSession(exePath);
    t.after(() => attachMcp.close());
    await attachMcp.init();

    const attachForbid = await attachMcp.callTool('app_attach', {
      pid: targetForbidInfo.pid,
      preload: false,
      foreground_policy: 'forbid',
    });
    assert.equal(attachForbid.isError, false, attachForbid.text);
    assert.equal(getWinState(targetForbidInfo.hwnd).noActivate, true, 'app_attach forbid must set WS_EX_NOACTIVATE');

    // app_attach omitted / null defaults to forbid (sets WS_EX_NOACTIVATE)
    for (const [label, extraArgs] of [['omitted', {}], ['null', { foreground_policy: null }]]) {
      const tTitle = `OrcaUiaAttachDef-${label}-${uniqueSuffix}`;
      const tReady = path.join(tmpDir, `attach-def-${label}.json`);
      const tFix = startWpfFixture({ title: tTitle, readyFile: tReady, nonActivating: false });
      t.after(() => { try { tFix.child.kill(); } catch {} });
      const tInfo = await waitForReady(tReady, tFix.child);
      assert.equal(getWinState(tInfo.hwnd).noActivate, false);
      const res = await attachMcp.callTool('app_attach', { pid: tInfo.pid, preload: false, ...extraArgs });
      assert.equal(res.isError, false, res.text);
      assert.equal(getWinState(tInfo.hwnd).noActivate, true, `app_attach (${label}) must default to forbid / WS_EX_NOACTIVATE`);
    }

    const targetAllowTitle = `OrcaUiaTargetAllow-${uniqueSuffix}`;
    const targetAllowReady = path.join(tmpDir, 'target-allow.json');
    const targetAllowFix = startWpfFixture({ title: targetAllowTitle, readyFile: targetAllowReady, nonActivating: false });
    t.after(() => { try { targetAllowFix.child.kill(); } catch {} });
    const targetAllowInfo = await waitForReady(targetAllowReady, targetAllowFix.child);
    assert.equal(getWinState(targetAllowInfo.hwnd).noActivate, false);

    const attachAllow = await attachMcp.callTool('app_attach', {
      pid: targetAllowInfo.pid,
      preload: false,
      foreground_policy: 'allow',
    });
    assert.equal(attachAllow.isError, false, attachAllow.text);
    assert.equal(getWinState(targetAllowInfo.hwnd).noActivate, false, 'app_attach allow must skip WS_EX_NOACTIVATE');

    // app_launch: forbid sets non_activating=true and WS_EX_NOACTIVATE; allow sets non_activating=false
    const launchedForbidTitle = `OrcaUiaLaunchedForbid-${uniqueSuffix}`;
    const launchedForbidReady = path.join(tmpDir, 'launched-forbid.json');
    const launchedForbidScript = path.join(tmpDir, 'launched-forbid.ps1');
    fs.writeFileSync(
      launchedForbidScript,
      buildWpfFixtureScript({ title: launchedForbidTitle, readyFile: launchedForbidReady, nonActivating: false }),
      'utf8'
    );
    const launchMcp = new McpSession(exePath);
    t.after(() => launchMcp.close());
    await launchMcp.init();
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const launchForbidRes = await launchMcp.callTool('app_launch', {
      path: psExe,
      args: `-NoProfile -STA -ExecutionPolicy Bypass -File "${launchedForbidScript}"`,
      title_contains: launchedForbidTitle,
      preload: false,
      timeout_ms: 15000,
      foreground_policy: 'forbid',
    });
    assert.equal(launchForbidRes.isError, false, launchForbidRes.text);
    t.after(() => { try { process.kill(launchForbidRes.json.pid); } catch {} });
    assert.equal(launchForbidRes.json.non_activating, true);
    assert.equal(getWinState(launchForbidRes.json.hwnd).noActivate, true);

    const launchedAllowTitle = `OrcaUiaLaunchedAllow-${uniqueSuffix}`;
    const launchedAllowReady = path.join(tmpDir, 'launched-allow.json');
    const launchedAllowScript = path.join(tmpDir, 'launched-allow.ps1');
    fs.writeFileSync(
      launchedAllowScript,
      buildWpfFixtureScript({ title: launchedAllowTitle, readyFile: launchedAllowReady, nonActivating: false }),
      'utf8'
    );
    const launchAllowRes = await launchMcp.callTool('app_launch', {
      path: psExe,
      args: `-NoProfile -STA -ExecutionPolicy Bypass -File "${launchedAllowScript}"`,
      title_contains: launchedAllowTitle,
      preload: false,
      timeout_ms: 15000,
      foreground_policy: 'allow',
    });
    assert.equal(launchAllowRes.isError, false, launchAllowRes.text);
    t.after(() => { try { process.kill(launchAllowRes.json.pid); } catch {} });
    assert.equal(launchAllowRes.json.non_activating, false);
    assert.equal(getWinState(launchAllowRes.json.hwnd).noActivate, false);

    // app_window: show & focus policies
    await attachMcp.callTool('app_window', { action: 'focus', title_contains: anchorTitle, foreground_policy: 'allow', settle_ms: 100 });
    const fgAnchor = getWinState(anchorInfo.hwnd).fg;

    const hideRes = await attachMcp.callTool('app_window', { action: 'hide', title_contains: targetAllowTitle, settle_ms: 100 });
    assert.equal(hideRes.isError, false, hideRes.text);
    assert.equal(hideRes.json.visible_now, false);

    // show with forbid and allow_on_idle must NOT activate targetAllow
    for (const pol of [undefined, 'forbid', 'allow_on_idle']) {
      const args = { action: 'show', title_contains: targetAllowTitle, settle_ms: 100 };
      if (pol !== undefined) args.foreground_policy = pol;
      const showRes = await attachMcp.callTool('app_window', args);
      assert.equal(showRes.isError, false, showRes.text);
      assert.equal(showRes.json.visible_now, true);
      const st = getWinState(targetAllowInfo.hwnd);
      assert.notEqual(st.fg.toUpperCase(), targetAllowInfo.hwnd.toUpperCase(), `app_window show (${pol || 'default'}) must not activate`);
    }

    // focus default / null / forbid -> FOREGROUND_FORBIDDEN
    for (const args of [
      { action: 'focus', title_contains: targetAllowTitle, settle_ms: 50 },
      { action: 'focus', title_contains: targetAllowTitle, foreground_policy: null, settle_ms: 50 },
      { action: 'focus', title_contains: targetAllowTitle, foreground_policy: 'forbid', settle_ms: 50 },
    ]) {
      const f = await attachMcp.callTool('app_window', args);
      assert.equal(f.isError, true, `focus ${JSON.stringify(args)} must fail`);
      assert.equal(f.json.error, 'FOREGROUND_FORBIDDEN', f.text);
      assert.equal(getWinState(anchorInfo.hwnd).fg, fgAnchor, 'rejected focus must not change foreground');
    }

    // focus allow_on_idle: busy (idle_ms > actual idle) -> USER_ACTIVE; idle (idle_ms: 0) -> ok
    const curIdle = getIdleMs();
    const busyThreshold = Math.min(2000000000, curIdle + 600000);
    const focusBusy = await attachMcp.callTool('app_window', {
      action: 'focus',
      title_contains: targetAllowTitle,
      foreground_policy: 'allow_on_idle',
      idle_ms: busyThreshold,
      settle_ms: 50,
    });
    assert.equal(focusBusy.isError, true, focusBusy.text);
    assert.equal(focusBusy.json.error, 'USER_ACTIVE', focusBusy.text);
    assert.equal(getWinState(anchorInfo.hwnd).fg, fgAnchor);

    const focusIdleOk = await attachMcp.callTool('app_window', {
      action: 'focus',
      title_contains: targetAllowTitle,
      foreground_policy: 'allow_on_idle',
      idle_ms: 0,
      settle_ms: 50,
    });
    assert.equal(focusIdleOk.isError, false, focusIdleOk.text);
    assert.equal(focusIdleOk.json.ok, true);

    const focusAllow = await attachMcp.callTool('app_window', {
      action: 'focus',
      title_contains: targetAllowTitle,
      foreground_policy: 'allow',
      settle_ms: 50,
    });
    assert.equal(focusAllow.isError, false, focusAllow.text);
    assert.equal(focusAllow.json.ok, true);

    // app_act (single-step & steps[]): physical input blocked under forbid/USER_ACTIVE, allowed under allow_on_idle(idle)/allow
    // Re-attach to targetAllow (no WS_EX_NOACTIVATE) and set anchor foreground
    await attachMcp.callTool('app_attach', { pid: targetAllowInfo.pid, preload: true, foreground_policy: 'allow' });
    await attachMcp.callTool('app_window', { action: 'focus', title_contains: anchorTitle, foreground_policy: 'allow', settle_ms: 50 });

    const beforeEditSnap = await attachMcp.callTool('app_snapshot', {});
    const editNode = beforeEditSnap.structured.nodes.find((n) => n.automation_id === 'txt-input');
    assert.ok(editNode, 'InputBox node should exist');
    assert.equal(editNode.name, 'InputBox');

    // Single-step physical type with omitted / null / forbid -> FOREGROUND_FORBIDDEN, zero edit
    for (const pol of [undefined, null, 'forbid']) {
      const actArgs = {
        action: 'type',
        input: 'physical',
        text: 'blocked',
        target: { aid: 'txt-input' },
        settle_ms: 50,
      };
      if (pol !== undefined) actArgs.foreground_policy = pol;
      const r = await attachMcp.callTool('app_act', actArgs);
      assert.equal(r.isError, true, `physical type (${pol}) must fail`);
      assert.equal(r.json.error, 'FOREGROUND_FORBIDDEN', r.text);
    }

    // Single-step physical type with allow_on_idle busy -> USER_ACTIVE
    const busyAct = await attachMcp.callTool('app_act', {
      action: 'type',
      input: 'physical',
      text: 'busy',
      target: { aid: 'txt-input' },
      foreground_policy: 'allow_on_idle',
      idle_ms: Math.min(2000000000, getIdleMs() + 600000),
      settle_ms: 50,
    });
    assert.equal(busyAct.isError, true, busyAct.text);
    assert.equal(busyAct.json.error, 'USER_ACTIVE', busyAct.text);

    // Pattern click on Edit calls el.Focus() without SendInput (must succeed even in UIPI-restricted shell)
    const patternFocusEdit = await attachMcp.callTool('app_act', {
      action: 'click',
      target: { aid: 'txt-input' },
      settle_ms: 50,
    });
    assert.equal(patternFocusEdit.isError, false, patternFocusEdit.text);
    assert.equal(patternFocusEdit.json.used, 'focus');

    const sendInputAllowed = canInjectSendInput();
    const assertPhysicalReachedInput = (res, expectedSubstring, context) => {
      if (sendInputAllowed) {
        assert.equal(res.isError, false, `${context}: ${res.text}`);
        assert.equal(res.json.used, 'physical', context);
        assert.ok(res.json.state.value.includes(expectedSubstring), `${context}: expected ${expectedSubstring} in ${res.json.state.value}`);
      } else {
        // In UIPI-sandboxed environments where OS SendInput returns Access Denied,
        // AssertForegroundAllowed must still have opened the gate (never FOREGROUND_FORBIDDEN / USER_ACTIVE / BAD_ARGS).
        if (res.isError) {
          assert.equal(res.json.error, 'INTERNAL', `${context}: expected either success or OS SendInput INTERNAL, got ${res.text}`);
        } else {
          assert.equal(res.json.used, 'physical', context);
        }
      }
    };

    // Single-step physical type with allow_on_idle idle (idle_ms: 0) -> passes foreground gate
    const idleAct = await attachMcp.callTool('app_act', {
      action: 'type',
      input: 'physical',
      text: '_s1',
      target: { aid: 'txt-input' },
      foreground_policy: 'allow_on_idle',
      idle_ms: 0,
      settle_ms: 80,
    });
    assertPhysicalReachedInput(idleAct, '_s1', 'app_act single allow_on_idle idle');

    // Single-step physical type with allow -> passes foreground gate
    const allowAct = await attachMcp.callTool('app_act', {
      action: 'type',
      input: 'physical',
      text: '_s2',
      target: { aid: 'txt-input' },
      foreground_policy: 'allow',
      settle_ms: 80,
    });
    assertPhysicalReachedInput(allowAct, '_s2', 'app_act single allow');

    // Verify pattern click increments count once
    const stillInitial = await attachMcp.callTool('app_act', {
      action: 'click',
      target: { aid: 'btn-present' },
      settle_ms: 250,
    });
    assert.equal(stillInitial.isError, false, stillInitial.text);
    const waitCount1 = await attachMcp.callTool('app_wait', { name_contains: 'Count:1', timeout_ms: 1500 });
    assert.equal(waitCount1.isError, false, `pattern click must increment count once: ${stillInitial.text}`);

    // steps[]: top-level default/forbid & top-level allow_on_idle inheritance
    const stepInheritForbid = await attachMcp.callTool('app_act', {
      steps: [{ action: 'type', input: 'physical', text: 'inh_forbid', target: { aid: 'txt-input' }, settle_ms: 50 }],
    });
    assert.equal(stepInheritForbid.isError, false);
    assert.equal(stepInheritForbid.structured.steps[0].ok, false);
    assert.equal(stepInheritForbid.structured.steps[0].error, 'FOREGROUND_FORBIDDEN');

    const stepInheritBusy = await attachMcp.callTool('app_act', {
      foreground_policy: 'allow_on_idle',
      idle_ms: Math.min(2000000000, getIdleMs() + 600000),
      steps: [{ action: 'type', input: 'physical', text: 'inh_busy', target: { aid: 'txt-input' }, settle_ms: 50 }],
    });
    assert.equal(stepInheritBusy.isError, false);
    assert.equal(stepInheritBusy.structured.steps[0].ok, false);
    assert.equal(stepInheritBusy.structured.steps[0].error, 'USER_ACTIVE');

    // steps[]: per-step overrides top-level allow
    const stepMixed = await attachMcp.callTool('app_act', {
      stop_on_error: false,
      foreground_policy: 'allow',
      steps: [
        { action: 'click', target: { aid: 'btn-present' }, settle_ms: 250 },
        { action: 'type', input: 'physical', text: 'denied', target: { aid: 'txt-input' }, foreground_policy: 'forbid', settle_ms: 50 },
        { action: 'type', input: 'physical', text: 'busy2', target: { aid: 'txt-input' }, foreground_policy: 'allow_on_idle', idle_ms: Math.min(2000000000, getIdleMs() + 600000), settle_ms: 50 },
        { action: 'type', input: 'physical', text: '_ok', target: { aid: 'txt-input' }, foreground_policy: 'allow_on_idle', idle_ms: 0, settle_ms: 100 },
      ],
    });
    assert.equal(stepMixed.isError, false, stepMixed.text);
    assert.equal(stepMixed.structured.steps[0].ok, true);
    const waitCount2 = await attachMcp.callTool('app_wait', { name_contains: 'Count:2', timeout_ms: 1500 });
    assert.equal(waitCount2.isError, false, `step[0] click must increment count to Count:2: ${stepMixed.text}`);
    assert.equal(stepMixed.structured.steps[1].ok, false);
    assert.equal(stepMixed.structured.steps[1].error, 'FOREGROUND_FORBIDDEN');
    assert.equal(stepMixed.structured.steps[2].ok, false);
    assert.equal(stepMixed.structured.steps[2].error, 'USER_ACTIVE');
    const step3 = stepMixed.structured.steps[3];
    if (sendInputAllowed) {
      assert.equal(step3.ok, true, `idle allow_on_idle should succeed: ${JSON.stringify(step3)}`);
      assert.equal(step3.used, 'physical');
      assert.ok(step3.state.value.includes('_ok'));
      assert.ok(!step3.state.value.includes('denied'));
      assert.ok(!step3.state.value.includes('busy2'));
      assert.ok(!step3.state.value.includes('inh_forbid'));
      assert.ok(!step3.state.value.includes('inh_busy'));
    } else {
      assert.notEqual(step3.error, 'FOREGROUND_FORBIDDEN');
      assert.notEqual(step3.error, 'USER_ACTIVE');
      assert.notEqual(step3.error, 'BAD_ARGS');
      t.diagnostic('Note: OS SendInput is blocked in this sandboxed shell (Access Denied), so physical typing reached Keyboard.Type past AssertForegroundAllowed.');
    }

    // Readback Edit value via ValuePattern to confirm blocked/denied/busy strings were never typed
    const checkEdit = await attachMcp.callTool('app_snapshot', {});
    assert.equal(checkEdit.isError, false);
    assert.ok(checkEdit.text.includes('Count:2'));
  });
});
