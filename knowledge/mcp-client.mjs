import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class McpClient {
  constructor(exePath, { env = {} } = {}) {
    this.exePath = exePath;
    this.env = { ...process.env, ...env };
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = '';
    this.stderrChunks = [];
    this.exited = false;
  }

  start() {
    if (!fs.existsSync(this.exePath)) {
      throw new Error(`orca-uia.exe not found at: ${this.exePath}`);
    }
    this.proc = spawn(this.exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.env,
      windowsHide: true,
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');

    this.proc.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk;
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve({ rawLine: line, parsed: msg });
        }
      }
    });

    this.proc.stderr.on('data', (chunk) => {
      this.stderrChunks.push(chunk);
    });

    this.proc.on('exit', (code, signal) => {
      this.exited = true;
      for (const [, { reject }] of this.pending) {
        reject(
          new Error(
            `MCP server exited (code=${code}, signal=${signal}) stderr=${this.stderrChunks.join('').slice(0, 500)}`
          )
        );
      }
      this.pending.clear();
    });
  }

  sendRpc(method, params, { timeoutMs = 45000 } = {}) {
    if (!this.proc || this.exited) {
      return Promise.reject(new Error('MCP process is not running'));
    }
    const id = this.nextId++;
    const reqObj = { jsonrpc: '2.0', id, method, params };
    const reqLine = JSON.stringify(reqObj);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP RPC timeout after ${timeoutMs}ms for ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve({ request: reqObj, requestLine: reqLine, ...res });
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.proc.stdin.write(reqLine + '\n', 'utf8');
    });
  }

  sendNotification(method, params = undefined) {
    if (!this.proc || this.exited) return;
    const msg = params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method };
    this.proc.stdin.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  async initialize(protocolVersion = '2025-03-26') {
    const res = await this.sendRpc('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'orca-uia-knowledge-layer', version: '1.0' },
    });
    this.sendNotification('notifications/initialized');
    return res;
  }

  async callTool(name, args = {}, { timeoutMs = 45000 } = {}) {
    const res = await this.sendRpc('tools/call', { name, arguments: args }, { timeoutMs });
    const result = res.parsed?.result || null;
    const isError = Boolean(result?.isError || res.parsed?.error);
    const text = result?.content?.[0]?.text ?? '';
    let json = null;
    if (text && (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      ...res,
      result,
      isError,
      text,
      json,
      structured: result?.structuredContent ?? null,
    };
  }

  async close() {
    if (!this.proc) return;
    try {
      this.proc.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      if (this.exited) return resolve();
      const t = setTimeout(() => {
        try {
          this.proc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

export function killPidsWindows(pids) {
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  for (const pid of unique) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
  }
}

export function killEdgeByUserDataDir(userDataDir) {
  if (!userDataDir) return;
  const escaped = path.resolve(userDataDir).replace(/'/g, "''");
  const psScript = `
    $target = '${escaped}'
    Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains($target) } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  `;
  try {
    spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    });
  } catch {}
}

export function getProcessInfoByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const psScript = `
    $p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue
    if ($p) {
      [pscustomobject]@{
        pid = [int]$p.ProcessId
        parent_pid = [int]$p.ParentProcessId
        name = $p.Name
        executable_path = $p.ExecutablePath
        command_line = $p.CommandLine
      } | ConvertTo-Json -Compress
    }
  `;
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  const out = (r.stdout || '').trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

export function startPowershellFixture(scriptPath, args = [], { readyPrefix = 'READY:' } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', scriptPath, ...args], {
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
        reject(new Error(`Fixture ${path.basename(scriptPath)} timed out waiting for ${readyPrefix}. stderr=${errBuf}`));
      }
    }, 25000);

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
        if (!settled && line.startsWith(readyPrefix)) {
          settled = true;
          clearTimeout(timer);
          const payloadStr = line.slice(readyPrefix.length).trim();
          let payload = { raw: payloadStr };
          if (payloadStr.startsWith('{')) {
            try {
              payload = JSON.parse(payloadStr);
            } catch {}
          }
          resolve({ proc, payload, pid: payload.pid || proc.pid });
        }
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Fixture ${path.basename(scriptPath)} exited (${code}) before ${readyPrefix}: ${errBuf}`));
      }
    });
  });
}
