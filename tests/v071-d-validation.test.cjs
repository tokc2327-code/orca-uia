'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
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
      clientInfo: { name: 'v071-d-validation', version: '1.0.0' },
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

  async callTool(name, args) {
    const resp = await this.request('tools/call', { name, arguments: args });
    const out = resp.result;
    assert.ok(out, `tools/call should return result: ${JSON.stringify(resp)}`);
    const text = out.content && out.content[0] ? out.content[0].text : '';
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text output
    }
    return {
      isError: Boolean(out.isError),
      text,
      json,
      structured: out.structuredContent || null,
    };
  }

  close() {
    try { this.child.stdin.end(); } catch {}
    try { this.child.kill(); } catch {}
  }
}

function startWindowClassesFixture({ attachableTitle, hiddenPrefix, hiddenCount, readyFile }) {
  const esc = (s) => s.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class FixWin32D {
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public const uint WS_POPUP = 0x80000000;
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;
    public delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct WNDCLASSEX {
        public uint cbSize;
        public uint style;
        public WndProc lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern ushort RegisterClassExW(ref WNDCLASSEX lpwcx);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateWindowExW(
        uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
        int x, int y, int nWidth, int nHeight,
        IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);
    [DllImport("user32.dll")] public static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandleW(string lpModuleName);

    private static WndProc _keepProc;
    public static void MakeNonActivating(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return;
        long ex = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
        SetWindowLongPtr(hwnd, GWL_EXSTYLE, new IntPtr(ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW));
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    public static List<IntPtr> CreateHiddenTopWindows(string className, string titlePrefix, int count) {
        _keepProc = DefWindowProcW;
        var hInst = GetModuleHandleW(null);
        var wc = new WNDCLASSEX {
            cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX)),
            lpfnWndProc = _keepProc,
            hInstance = hInst,
            lpszClassName = className
        };
        RegisterClassExW(ref wc);
        var list = new List<IntPtr>();
        for (int i = 0; i < count; i++) {
            // Note: no WS_VISIBLE flag -> IsWindowVisible is false, so Win32 EnumWindows sees it,
            // while UIA Desktop.FindAllChildren() does NOT expose it.
            var hwnd = CreateWindowExW(
                (uint)(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE),
                className,
                titlePrefix + "-" + i.ToString("D2"),
                WS_POPUP,
                120 + i, 120 + i, 300 + i, 200,
                IntPtr.Zero, IntPtr.Zero, hInst, IntPtr.Zero);
            if (hwnd != IntPtr.Zero) list.Add(hwnd);
        }
        return list;
    }
}
"@

$app = New-Object System.Windows.Application
$w = New-Object System.Windows.Window
$w.Title = '${esc(attachableTitle)}'
$w.Width = 360
$w.Height = 240
$w.Left = 60
$w.Top = 60
$w.ShowActivated = $false
$w.WindowStartupLocation = 'Manual'

$panel = New-Object System.Windows.Controls.StackPanel
$btn = New-Object System.Windows.Controls.Button
$btn.Content = 'AttachableBtn'
$btn.Name = 'AttachableBtn'
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, 'btn-attachable')
[System.Windows.Automation.AutomationProperties]::SetName($btn, 'AttachableBtn')
$panel.Children.Add($btn) | Out-Null
$w.Content = $panel

$w.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($w)
    [FixWin32D]::MakeNonActivating($helper.Handle)
})

$hiddenHandles = [FixWin32D]::CreateHiddenTopWindows('OrcaUiaV071DHiddenClass', '${esc(hiddenPrefix)}', ${hiddenCount})

$w.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($w)
    $payload = @{
        pid = $PID
        attachable_hwnd = ('0x' + $helper.Handle.ToString('X'))
        hidden_hwnds = @($hiddenHandles | ForEach-Object { '0x' + $_.ToString('X') })
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText('${esc(readyFile)}', $payload, [System.Text.UTF8Encoding]::new($false))
})
[void]$app.Run($w)
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('pwsh', ['-NoProfile', '-STA', '-EncodedCommand', encoded], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return child;
}

async function waitForReadyFile(filePath, child, timeoutMs = 15000) {
  const start = Date.now();
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text) return JSON.parse(text);
    }
    if (child.exitCode !== null) {
      throw new Error(`Fixture exited prematurely (${child.exitCode}): ${stderr}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for fixture ready file ${filePath}. stderr=${stderr}`);
}

describe('orca-uia 0.7.1 D validation (app_window vs app_attach boundary & hints)', () => {
  let tmpDir;
  let fixtureChild;
  let fixtureInfo;
  let exePath;
  const runId = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const attachableTitle = `V071-D-Attachable-${runId}`;
  const hiddenPrefix = `V071-D-HiddenOnly-${runId}`;
  const hiddenCount = 21;

  before(async () => {
    exePath = resolveExe();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uia-v071-d-'));
    const readyFile = path.join(tmpDir, 'ready.json');
    fixtureChild = startWindowClassesFixture({
      attachableTitle,
      hiddenPrefix,
      hiddenCount,
      readyFile,
    });
    fixtureInfo = await waitForReadyFile(readyFile, fixtureChild);
    assert.equal(fixtureInfo.hidden_hwnds.length, hiddenCount);
  });

  after(() => {
    try { fixtureChild && fixtureChild.kill(); } catch {}
    try { tmpDir && fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  test('initialize reports 0.7.1 and tools/list reflects app_window vs app_attach boundary', async () => {
    const mcp = new McpSession(exePath);
    try {
      const init = await mcp.init();
      assert.equal(init.serverInfo.name, 'orca-uia');
      assert.equal(init.serverInfo.version, '0.7.1');

      const tools = await mcp.listTools();
      const attachTool = tools.find((t) => t.name === 'app_attach');
      const windowTool = tools.find((t) => t.name === 'app_window');
      assert.ok(attachTool && windowTool);
      assert.match(attachTool.description, /narrower than app_window/i);
      assert.match(windowTool.description, /EnumWindows/i);
      assert.match(windowTool.description, /returned/i);
    } finally {
      mcp.close();
    }
  });

  test('V-P3-06: normal attachable window succeeds while enumerable-but-unattachable window yields clear WINDOW_NOT_FOUND hint', async () => {
    const mcp = new McpSession(exePath);
    try {
      await mcp.init();

      // 1. Both classes are listed by app_window
      const listAttachable = await mcp.callTool('app_window', {
        action: 'list',
        pid: fixtureInfo.pid,
        title_contains: attachableTitle,
      });
      assert.equal(listAttachable.isError, false);
      assert.equal(listAttachable.json.count, 1);
      assert.equal(listAttachable.json.returned, 1);
      assert.equal(listAttachable.json.truncated, false);
      assert.equal(listAttachable.json.windows.length, 1);
      assert.equal(listAttachable.json.windows[0].visible, true);
      assert.deepEqual(
        Object.keys(listAttachable.json).sort(),
        ['count', 'returned', 'truncated', 'windows']
      );
      assert.deepEqual(
        Object.keys(listAttachable.json.windows[0]).sort(),
        ['hwnd', 'klass', 'pid', 'rect', 'title', 'visible']
      );

      // Verify pagination/truncation semantics on hidden windows (> 20)
      const listHidden = await mcp.callTool('app_window', {
        action: 'list',
        pid: fixtureInfo.pid,
        title_contains: hiddenPrefix,
      });
      assert.equal(listHidden.isError, false);
      assert.equal(listHidden.json.count, hiddenCount);
      assert.equal(listHidden.json.returned, 20);
      assert.equal(listHidden.json.truncated, true);
      assert.equal(listHidden.json.windows.length, 20);
      assert.ok(listHidden.json.windows.every((w) => w.visible === false));

      // Verify 0-match app_window list
      const listZero = await mcp.callTool('app_window', {
        action: 'list',
        title_contains: `NoSuchWindow-${runId}`,
      });
      assert.equal(listZero.isError, false);
      assert.equal(listZero.json.count, 0);
      assert.equal(listZero.json.returned, 0);
      assert.equal(listZero.json.truncated, false);
      assert.equal(listZero.json.windows.length, 0);

      // 2. Class 1: Normal attachable window attaches cleanly and snapshots
      const attachOk = await mcp.callTool('app_attach', {
        pid: fixtureInfo.pid,
        title_contains: attachableTitle,
        preload: true,
      });
      assert.equal(attachOk.isError, false, `Expected attach to succeed: ${attachOk.text}`);
      assert.equal(attachOk.json.pid, fixtureInfo.pid);
      assert.equal(attachOk.json.attached, attachableTitle);

      const snap = await mcp.callTool('app_snapshot', { interactive_only: true });
      assert.equal(snap.isError, false);
      assert.match(snap.text, /AttachableBtn/);

      // 3. Class 2: Hidden window enumerated by app_window fails app_attach with clear scope/hint
      const targetHiddenTitle = `${hiddenPrefix}-20`;
      const attachHidden = await mcp.callTool('app_attach', {
        pid: fixtureInfo.pid,
        title_contains: targetHiddenTitle,
      });
      assert.equal(attachHidden.isError, true);
      assert.equal(attachHidden.json.error, 'WINDOW_NOT_FOUND');
      assert.match(attachHidden.json.message, /app_window/i);
      assert.match(attachHidden.json.message, /broader|not guarantee/i);
      assert.match(attachHidden.json.hint, /EnumWindows/i);
      assert.match(attachHidden.json.hint, /not guarantee app_attach/i);
      assert.match(attachHidden.json.hint, /UIA desktop direct children/i);
      assert.match(attachHidden.json.hint, /visible:false/i);
      assert.match(attachHidden.json.hint, /action="show"/i);

      // 4. Showing one hidden window via app_window makes it attachable
      const showRes = await mcp.callTool('app_window', {
        action: 'show',
        pid: fixtureInfo.pid,
        title_contains: targetHiddenTitle,
        settle_ms: 100,
      });
      assert.equal(showRes.isError, false);
      assert.equal(showRes.json.was_visible, false);
      assert.equal(showRes.json.visible_now, true);

      const attachAfterShow = await mcp.callTool('app_attach', {
        pid: fixtureInfo.pid,
        title_contains: targetHiddenTitle,
        preload: false,
      });
      assert.equal(attachAfterShow.isError, false, `Expected attach after show to succeed: ${attachAfterShow.text}`);
      assert.equal(attachAfterShow.json.pid, fixtureInfo.pid);
      assert.equal(attachAfterShow.json.attached, targetHiddenTitle);
    } finally {
      mcp.close();
    }
  });
});
