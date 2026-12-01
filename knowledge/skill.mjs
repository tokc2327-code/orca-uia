import { spawn, spawnSync } from 'node:child_process';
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
import { createClaim, queryClaimWithEvidence } from './claims.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import { getProcessInfoByPid, killPidsWindows, McpClient } from './mcp-client.mjs';
import { EXPECTED_TABLES, openKnowledgeDb } from './schema.mjs';

export const POINTER_SKILL_ID = 'win32.mouse_properties.pointer_speed';
export const POINTER_SKILL_VERSION = '0.1.0-candidate.1';
export const POINTER_APP_KEY = 'rundll32.exe:main.cpl,,2';

const WIN32_PS_HELPER = `
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class OrcaSkillWin32 {
  public const uint SPI_GETMOUSESPEED = 0x0070;
  public const uint SPI_SETMOUSESPEED = 0x0071;
  public const uint SPIF_UPDATEINIFILE = 0x01;
  public const uint SPIF_SENDCHANGE = 0x02;
  public const uint TBM_GETPOS = 0x0400;
  public const uint TBM_GETRANGEMIN = 0x0401;
  public const uint TBM_GETRANGEMAX = 0x0402;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, ref int pvParam, uint fWinIni);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, uint pvParam, uint fWinIni);

  [DllImport("user32.dll")]
  private static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  public static int GetMouseSpeed() {
    int speed = 0;
    if (!SystemParametersInfo(SPI_GETMOUSESPEED, 0, ref speed, 0)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    return speed;
  }

  public static void SetMouseSpeed(int speed) {
    if (speed < 1 || speed > 20) {
      throw new ArgumentOutOfRangeException("speed", "Mouse speed must be 1..20");
    }
    if (!SystemParametersInfo(SPI_SETMOUSESPEED, 0, (uint)speed, SPIF_UPDATEINIFILE | SPIF_SENDCHANGE)) {
      throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }

  public static int GetTrackBarPos(IntPtr hwnd) {
    return SendMessage(hwnd, TBM_GETPOS, IntPtr.Zero, IntPtr.Zero).ToInt32();
  }

  public static int GetTrackBarMin(IntPtr hwnd) {
    return SendMessage(hwnd, TBM_GETRANGEMIN, IntPtr.Zero, IntPtr.Zero).ToInt32();
  }

  public static int GetTrackBarMax(IntPtr hwnd) {
    return SendMessage(hwnd, TBM_GETRANGEMAX, IntPtr.Zero, IntPtr.Zero).ToInt32();
  }
}
"@
`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION_FAILED: ${message}`);
  }
}

function runPwshJson(bodyScript) {
  const full = `${WIN32_PS_HELPER}\n${bodyScript}`;
  const res = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', full], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  if (res.status !== 0) {
    throw new Error(`PowerShell Win32 helper failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  const out = (res.stdout || '').trim();
  return out ? JSON.parse(out) : null;
}

export function readOsPointerSpeed() {
  const data = runPwshJson(`
    $spi = [OrcaSkillWin32]::GetMouseSpeed()
    $reg = [string](Get-ItemProperty -Path 'HKCU:\\Control Panel\\Mouse' -Name 'MouseSensitivity' -ErrorAction SilentlyContinue).MouseSensitivity
    [pscustomobject]@{
      spi_mouse_speed = $spi
      registry_mouse_sensitivity = $reg
    } | ConvertTo-Json -Compress
  `);
  if (!data || !Number.isInteger(data.spi_mouse_speed) || data.spi_mouse_speed < 1 || data.spi_mouse_speed > 20) {
    throw new Error(`INVALID_SPI_MOUSESPEED: ${JSON.stringify(data)}`);
  }
  return data;
}

export function writeOsPointerSpeed(speed) {
  if (!Number.isInteger(speed) || speed < 1 || speed > 20) {
    throw new Error(`INVALID_TARGET_SPI_SPEED: ${speed}`);
  }
  return runPwshJson(`
    [OrcaSkillWin32]::SetMouseSpeed(${speed})
    Start-Sleep -Milliseconds 150
    $spi = [OrcaSkillWin32]::GetMouseSpeed()
    $reg = [string](Get-ItemProperty -Path 'HKCU:\\Control Panel\\Mouse' -Name 'MouseSensitivity' -ErrorAction SilentlyContinue).MouseSensitivity
    [pscustomobject]@{
      spi_mouse_speed = $spi
      registry_mouse_sensitivity = $reg
    } | ConvertTo-Json -Compress
  `);
}

export function readTrackBarTruth(runtimeId) {
  const m = /^42\.(\d+)$/.exec(String(runtimeId || ''));
  if (!m) {
    throw new Error(`UNEXPECTED_TRACKBAR_RUNTIME_ID: ${runtimeId}`);
  }
  const hwndDec = m[1];
  return runPwshJson(`
    $h = [IntPtr][int64]${hwndDec}
    [pscustomobject]@{
      hwnd_dec = ${hwndDec}
      min = [OrcaSkillWin32]::GetTrackBarMin($h)
      max = [OrcaSkillWin32]::GetTrackBarMax($h)
      pos = [OrcaSkillWin32]::GetTrackBarPos($h)
    } | ConvertTo-Json -Compress
  `);
}

function restorePointerSpeedSync(origSpeed) {
  const before = readOsPointerSpeed();
  if (before.spi_mouse_speed !== origSpeed || before.registry_mouse_sensitivity !== String(origSpeed)) {
    writeOsPointerSpeed(origSpeed);
  }
  const after = readOsPointerSpeed();
  const ok = after.spi_mouse_speed === origSpeed && after.registry_mouse_sensitivity === String(origSpeed);
  return {
    before_restore: before,
    after_restore: after,
    restore_verified: ok,
  };
}

function parseQualifiedId(qid) {
  if (typeof qid !== 'string') return null;
  const m = /^([a-zA-Z0-9_]+)@g(\d+):(.+)$/.exec(qid);
  if (!m) return null;
  return { ephemeralId: m[1], generation: Number(m[2]), collectorInstanceId: m[3] };
}

/**
 * Launch a controlled self-owned main.cpl window (tab 2 for Pointer Options, or tab 0 for Buttons).
 */
async function launchMainCpl(client, managedPids, cplArg = 'main.cpl,,2') {
  const proc = spawn('rundll32.exe', ['shell32.dll,Control_RunDLL', cplArg], {
    detached: false,
    windowsHide: false,
  });
  managedPids.add(proc.pid);

  let attach = null;
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    attach = await client.callTool('app_attach', { pid: proc.pid, preload: true });
    if (!attach.isError) break;
  }
  if (!attach || attach.isError) {
    throw new Error(`Failed to attach ${cplArg} (pid=${proc.pid}): ${attach?.text || 'no response'}`);
  }
  return { proc, pid: proc.pid, attach };
}

async function waitForWindowExit(proc, pid, managedPids, timeoutMs = 3500) {
  const deadline = Date.now() + timeoutMs;
  let exitedCleanly = proc.exitCode !== null;
  while (!exitedCleanly && Date.now() < deadline) {
    await sleep(100);
    if (proc.exitCode !== null) {
      exitedCleanly = true;
      break;
    }
    const info = getProcessInfoByPid(pid);
    if (!info) {
      exitedCleanly = true;
      break;
    }
  }
  if (!exitedCleanly) {
    killPidsWindows([pid]);
    await sleep(150);
  }
  managedPids.delete(pid);
  const aliveAfter = Boolean(getProcessInfoByPid(pid));
  return {
    exited_cleanly: exitedCleanly,
    pid_alive_after: aliveAfter,
  };
}

/**
 * Choose an adjacent distinguishable TrackBar notch inside [min, max].
 */
function chooseAdjacentNotch(tbmTruth) {
  const { min, max, pos } = tbmTruth;
  assert(Number.isInteger(min) && Number.isInteger(max) && max > min, `Invalid trackbar range: ${JSON.stringify(tbmTruth)}`);
  assert(Number.isInteger(pos) && pos >= min && pos <= max, `Invalid trackbar pos: ${JSON.stringify(tbmTruth)}`);
  const targetNotch = pos > min ? pos - 1 : pos + 1;
  const targetPercent = Math.round(((targetNotch - min) * 100) / (max - min));
  return { targetNotch, targetPercent };
}

/**
 * Compile SQLite claims and evidence into a readable, versioned candidate Skill artifact.
 */
export function compilePointerSkillFromDb(db, { dbPath, collectorMeta }) {
  const claimRows = db.prepare('SELECT * FROM claim ORDER BY judged_at ASC, claim_id ASC').all();
  assert(claimRows.length >= 2, `Expected at least 2 SQLite claims before compiling Skill, found ${claimRows.length}`);

  const claimRefs = claimRows.map((c) => {
    const full = queryClaimWithEvidence(db, c.claim_id);
    return {
      claim_id: full.claim.claim_id,
      claim_type: full.claim.claim_type,
      subject_key: full.claim.subject_key,
      statement: full.claim.statement,
      status: full.claim.status,
      confirmed: full.claim.confirmed === 1,
      verified: full.claim.verified === 1,
      judged_by: full.claim.judged_by,
      judged_at: full.claim.judged_at,
      evidence_count: full.evidence.length,
      evidence_refs: full.evidence.map((ev) => ({
        target_table: ev.target_table,
        source_row_key: ev.source_row_key,
        json_pointer: ev.json_pointer,
        evidence_sha256: ev.evidence_sha256,
      })),
    };
  });

  const sliderObservations = db
    .prepare(`
      SELECT o.capture_id, c.window_hwnd_hex, c.window_pid, c.generation, o.runtime_id,
             o.automation_id, o.control_type, o.name, o.ancestor_path_completeness
      FROM observation o
      JOIN capture c ON c.capture_id = o.capture_id
      WHERE o.automation_id = '101' AND o.control_type = 'Slider' AND c.purpose = 'full_snapshot'
      ORDER BY c.captured_at ASC
    `)
    .all();
  assert(sliderObservations.length >= 2, `Expected >=2 slider observations across snapshots, got ${sliderObservations.length}`);

  const allPathUnknown = sliderObservations.every((o) => o.ancestor_path_completeness !== 'complete');

  const skill = {
    schema: 'orca-uia-skill/1',
    skill_id: POINTER_SKILL_ID,
    version: POINTER_SKILL_VERSION,
    status: 'candidate',
    status_disclaimer:
      'Candidate Skill verified only on Win32 main.cpl,,2 under controlled self-opened windows; formal Skill promotion and broader surface coverage require separate evaluation.',
    compiled_at_utc: new Date().toISOString(),
    compiled_from_db: {
      path: dbPath,
      sha256: fileSha256(dbPath),
    },
    collector_compatibility: {
      name: collectorMeta.name || 'orca-uia',
      version: collectorMeta.version || '0.7.0',
      git_head: collectorMeta.git_head || null,
      exe_sha256: collectorMeta.exeSha256 || null,
    },
    claim_refs: claimRefs,
    target_surface: {
      surface_id: 'win32_main_cpl_2',
      launch_command: 'rundll32.exe shell32.dll,Control_RunDLL main.cpl,,2',
      window_title_examples: ['鼠标 属性', 'Mouse Properties'],
      untested_surfaces: ['ms-settings:mousetouchpad'],
    },
    selectors: {
      path_selector: {
        available: false,
        status: 'unavailable',
        reason:
          'orca-uia 0.7.0 app_act does not implement a path selector, and default app_snapshot (interactive_only=true, exclude_offscreen=true) yields non-complete ancestor_path_completeness for depth>0 controls.',
        observed_ancestor_completeness: [...new Set(sliderObservations.map((o) => o.ancestor_path_completeness))],
        all_non_complete: allPathUnknown,
      },
      cross_window_rules: {
        slider: {
          role: 'pointer_speed_slider',
          primary_basis: 'automation_id_type',
          match: {
            control_type: 'Slider',
            automation_id: '101',
          },
          require_unique: true,
          require_enabled: true,
          scope_clues_not_for_cross_window_match: ['hwnd', 'pid', 'runtime_id', 'ephemeral_id', 'qualified_id'],
          observed_samples: sliderObservations,
        },
        ok_button: {
          role: 'commit_button',
          primary_basis: 'automation_id_type',
          match: {
            control_type: 'Button',
            automation_id: '1',
          },
          require_unique: true,
          require_enabled: true,
        },
        cancel_button: {
          role: 'cancel_button',
          primary_basis: 'automation_id_type',
          match: {
            control_type: 'Button',
            automation_id: '2',
          },
          require_unique: true,
          require_enabled: true,
        },
      },
    },
    parameters: {
      speed_percent: {
        type: 'number',
        unit: 'percent',
        min: 0,
        max: 100,
        step_hint: 10,
        description: 'Primary app_act set_value unit on main.cpl,,2 RangeValuePattern (0..100 scale, e.g. 90% -> notch 9 -> SPI 18).',
      },
      speed_notch: {
        type: 'integer',
        unit: 'win32_trackbar_native',
        min: 0,
        max: 10,
        description: 'Underlying Win32 msctls_trackbar32 TBM_GETPOS scale (0..10), converted to percent for RangeValuePattern.',
      },
      os_spi_speed: {
        min: 1,
        max: 20,
        api: 'SystemParametersInfo(SPI_GETMOUSESPEED / SPI_SETMOUSESPEED)',
        registry_path: 'HKCU\\Control Panel\\Mouse\\MouseSensitivity',
      },
    },
    execution_policy: {
      require_live_resnapshot: true,
      require_unique_candidate_count: 1,
      require_qualified_id_for_action: true,
      forbid_bare_ephemeral_id: true,
      forbid_stale_generation: true,
      require_pre_write_original_capture: true,
      require_independent_readback: true,
      require_restore_to_original_in_finally: true,
    },
  };

  const md = [
    `# Candidate Skill: ${POINTER_SKILL_ID} (${POINTER_SKILL_VERSION})`,
    '',
    `- **Status**: \`${skill.status}\` (${skill.status_disclaimer})`,
    `- **Compiled At (UTC)**: \`${skill.compiled_at_utc}\``,
    `- **Source SQLite**: \`${skill.compiled_from_db.path}\` (sha256: \`${skill.compiled_from_db.sha256}\`)`,
    `- **Collector**: \`${skill.collector_compatibility.name} ${skill.collector_compatibility.version}\` (exe sha256: \`${skill.collector_compatibility.exe_sha256}\`)`,
    '',
    '## Cross-Window Locators & Path Selector Availability',
    '',
    `- **path_selector.available**: \`${skill.selectors.path_selector.available}\` — ${skill.selectors.path_selector.reason}`,
    `- **slider**: \`automation_id_type\` (\`control_type="Slider"\`, \`automation_id="101"\`, \`require_unique=true\`)`,
    `- **ok_button**: \`automation_id_type\` (\`control_type="Button"\`, \`automation_id="1"\`, \`require_unique=true\`)`,
    `- **cancel_button**: \`automation_id_type\` (\`control_type="Button"\`, \`automation_id="2"\`, \`require_unique=true\`)`,
    '- **Scope-Only Clues (Never Reused Across Windows)**: `hwnd`, `pid`, `runtime_id`, `ephemeral_id`, `qualified_id`.',
    '',
    '## Parameter Bounds',
    '',
    `- \`speed_percent\` (\`unit=percent\`, primary ` + '`app_act`' + ` scale): number \`${skill.parameters.speed_percent.min}..${skill.parameters.speed_percent.max}\``,
    `- \`speed_notch\` (\`unit=win32_trackbar_native\`): integer \`${skill.parameters.speed_notch.min}..${skill.parameters.speed_notch.max}\``,
    `- \`os_spi_speed\`: \`${skill.parameters.os_spi_speed.min}..${skill.parameters.os_spi_speed.max}\` (\`${skill.parameters.os_spi_speed.registry_path}\`)`,
    '',
    '## Backing SQLite Claims',
    '',
    ...claimRefs.map(
      (c) =>
        `- **${c.claim_id}** (\`${c.claim_type}\`, status=\`${c.status}\`, verified=${c.verified}, evidence=${c.evidence_count}): ${c.statement}`
    ),
    '',
  ].join('\n');

  return { skill, markdown: md };
}

/**
 * Relocate a Skill target rule inside a fresh snapshot's structuredContent.
 * Enforces unique candidate_count === 1, current-generation qualified_id, and rejects unavailable path mode.
 */
export function relocateSkillTarget(skillArtifact, snapshotStructured, targetKey, { mode = 'auto' } = {}) {
  if (!skillArtifact || skillArtifact.schema !== 'orca-uia-skill/1') {
    return { ok: false, action_eligible: false, error_code: 'INVALID_SKILL_ARTIFACT', candidate_count: 0 };
  }
  if (mode === 'path') {
    const pathCfg = skillArtifact.selectors?.path_selector;
    if (!pathCfg || pathCfg.available !== true) {
      return {
        ok: false,
        action_eligible: false,
        error_code: 'PATH_SELECTOR_UNAVAILABLE',
        reason: pathCfg?.reason || 'path selector is unavailable',
        candidate_count: 0,
      };
    }
  }

  const rule = skillArtifact.selectors?.cross_window_rules?.[targetKey];
  if (!rule) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'UNKNOWN_SKILL_TARGET',
      reason: `No rule for targetKey=${targetKey}`,
      candidate_count: 0,
    };
  }

  const capture = snapshotStructured?.capture;
  const nodes = Array.isArray(snapshotStructured?.nodes) ? snapshotStructured.nodes : null;
  if (!capture || !nodes || !Number.isInteger(capture.snapshot_generation) || capture.snapshot_generation <= 0) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'INVALID_SNAPSHOT',
      reason: 'Snapshot missing valid capture envelope or nodes array',
      candidate_count: 0,
    };
  }

  const matches = nodes.filter(
    (n) => n && n.type === rule.match.control_type && n.automation_id === rule.match.automation_id
  );

  if (matches.length === 0) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'ZERO_MATCH',
      reason: `0 candidates matched ${rule.match.control_type}[aid=${rule.match.automation_id}] in capture ${capture.capture_id}`,
      candidate_count: 0,
      match_basis: rule.primary_basis,
      capture_id: capture.capture_id,
      snapshot_generation: capture.snapshot_generation,
    };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'AMBIGUOUS_MATCH',
      reason: `${matches.length} candidates matched ${rule.match.control_type}[aid=${rule.match.automation_id}]; unique match required`,
      candidate_count: matches.length,
      match_basis: rule.primary_basis,
      capture_id: capture.capture_id,
      snapshot_generation: capture.snapshot_generation,
      candidates: matches.map((m) => ({ id: m.id, qualified_id: m.qualified_id, name: m.name, runtime_id: m.runtime_id })),
    };
  }

  const hit = matches[0];
  const qidParsed = parseQualifiedId(hit.qualified_id);
  const collectorInst = capture.collector?.instance_id || null;
  if (
    !qidParsed ||
    qidParsed.generation !== capture.snapshot_generation ||
    (collectorInst && qidParsed.collectorInstanceId !== collectorInst)
  ) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'STALE_ID',
      reason: `Candidate qualified_id (${hit.qualified_id}) does not match current capture generation=${capture.snapshot_generation} / instance=${collectorInst}`,
      candidate_count: 1,
      match_basis: rule.primary_basis,
      capture_id: capture.capture_id,
      snapshot_generation: capture.snapshot_generation,
    };
  }

  if (rule.require_enabled && hit.enabled === false) {
    return {
      ok: false,
      action_eligible: false,
      error_code: 'TARGET_DISABLED',
      reason: `Candidate ${hit.qualified_id} is disabled`,
      candidate_count: 1,
      match_basis: rule.primary_basis,
      capture_id: capture.capture_id,
      snapshot_generation: capture.snapshot_generation,
    };
  }

  return {
    ok: true,
    action_eligible: true,
    candidate_count: 1,
    match_basis: rule.primary_basis,
    capture_id: capture.capture_id,
    snapshot_generation: capture.snapshot_generation,
    collector_instance_id: collectorInst,
    ephemeral_id: hit.id,
    qualified_id: hit.qualified_id,
    node: hit,
  };
}

/**
 * Guard executed immediately before app_act: rejects stale generation or bare eN.
 */
export function validateExecutionQualification(relocated, currentCapture) {
  if (!relocated || !relocated.ok || !relocated.action_eligible || relocated.candidate_count !== 1) {
    return {
      ok: false,
      error_code: relocated?.error_code || 'NOT_ELIGIBLE',
      reason: relocated?.reason || 'Relocation did not produce a unique eligible target',
    };
  }
  if (/^e\d+$/.test(String(relocated.qualified_id || ''))) {
    return { ok: false, error_code: 'STALE_ID', reason: 'Bare eN ID is forbidden by Skill execution policy' };
  }
  const qParsed = parseQualifiedId(relocated.qualified_id);
  if (
    !qParsed ||
    !currentCapture ||
    qParsed.generation !== currentCapture.snapshot_generation ||
    qParsed.collectorInstanceId !== currentCapture.collector?.instance_id
  ) {
    return {
      ok: false,
      error_code: 'STALE_ID',
      reason: `Target qualified_id=${relocated.qualified_id} is stale relative to active snapshot generation=${currentCapture?.snapshot_generation}`,
    };
  }
  return { ok: true };
}

/**
 * Standard 2: Read generated Skill artifact and validate positive dry-run relocation
 * plus negative rejections: zero-match, multi-match, stale generation (STALE_ID), and path unavailable.
 */
async function runDryRunValidation({ client, managedPids, skillPath, rawDir, reportsDir }) {
  const loadedSkill = JSON.parse(fs.readFileSync(skillPath, 'utf8'));
  const skillSha = fileSha256(skillPath);

  // 1. Live dry-run positive relocation on freshly opened main.cpl,,2 (no write)
  let dryLaunch = null;
  let liveSnap = null;
  let snapGenNext = null;
  let staleMcpRes = null;
  let multiMcpRes = null;

  try {
    dryLaunch = await launchMainCpl(client, managedPids, 'main.cpl,,2');
    liveSnap = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, 'std2-dryrun-maincpl2-snap1.json'), liveSnap.rawLine + '\n');
    assert(!liveSnap.isError && liveSnap.structured?.capture, 'Dry-run snapshot failed');

    const posSlider = relocateSkillTarget(loadedSkill, liveSnap.structured, 'slider');
    const posOkBtn = relocateSkillTarget(loadedSkill, liveSnap.structured, 'ok_button');
    assert(posSlider.ok && posSlider.candidate_count === 1 && posSlider.action_eligible, 'Dry-run slider relocation failed');
    assert(posOkBtn.ok && posOkBtn.candidate_count === 1 && posOkBtn.action_eligible, 'Dry-run ok_button relocation failed');

    // Path selector must report unavailable
    const pathAttempt = relocateSkillTarget(loadedSkill, liveSnap.structured, 'slider', { mode: 'path' });
    assert(!pathAttempt.ok && pathAttempt.error_code === 'PATH_SELECTOR_UNAVAILABLE', 'Expected PATH_SELECTOR_UNAVAILABLE');

    // Multi-match in live 0.7.0 MCP: main.cpl,,2 has 2 Slider controls (aid=101 and aid=104),
    // so omitting aid on type="Slider" triggers real AMBIGUOUS_MATCH without mutating state.
    multiMcpRes = await client.callTool('app_act', {
      action: 'set_value',
      target: { type: 'Slider' },
      text: '90',
      unit: 'percent',
    });
    writeText(path.join(rawDir, 'std2-live-multimatch-reject.json'), multiMcpRes.rawLine + '\n');
    assert(
      multiMcpRes.isError &&
        multiMcpRes.json?.error === 'AMBIGUOUS_MATCH' &&
        multiMcpRes.json?.resolve_failure?.candidate_count >= 2,
      `Expected live AMBIGUOUS_MATCH, got: ${multiMcpRes.text}`
    );

    // Advance snapshot generation to test STALE_ID on real 0.7.0 MCP (click on stale ok_button qualified_id)
    snapGenNext = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, 'std2-dryrun-maincpl2-snap2.json'), snapGenNext.rawLine + '\n');

    const staleSkillCheck = validateExecutionQualification(posOkBtn, snapGenNext.structured.capture);
    assert(!staleSkillCheck.ok && staleSkillCheck.error_code === 'STALE_ID', 'Expected Skill STALE_ID guard rejection');

    staleMcpRes = await client.callTool('app_act', {
      action: 'click',
      id: posOkBtn.qualified_id,
    });
    writeText(path.join(rawDir, 'std2-live-stale-id-reject.json'), staleMcpRes.rawLine + '\n');
    assert(staleMcpRes.isError && staleMcpRes.json?.error === 'STALE_ID', `Expected live STALE_ID, got: ${staleMcpRes.text}`);

    // Close dry-run window cleanly using fresh Cancel button from snapGenNext
    const freshCancel = relocateSkillTarget(loadedSkill, snapGenNext.structured, 'cancel_button');
    assert(freshCancel.ok, 'Fresh cancel_button relocation failed');
    await client.callTool('app_act', { action: 'click', id: freshCancel.qualified_id });
    await waitForWindowExit(dryLaunch.proc, dryLaunch.pid, managedPids);
    dryLaunch = null;
  } finally {
    if (dryLaunch) {
      killPidsWindows([dryLaunch.pid]);
      managedPids.delete(dryLaunch.pid);
    }
  }

  // 2. Zero-match rejection: real main.cpl,,0 (Tab 0 Buttons, no aid=101 Slider) + controlled replay
  let tab0Launch = null;
  let zeroSnap = null;
  let zeroMcpRes = null;
  try {
    tab0Launch = await launchMainCpl(client, managedPids, 'main.cpl,,0');
    zeroSnap = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, 'std2-live-zeromatch-maincpl0-snap.json'), zeroSnap.rawLine + '\n');

    const zeroRelocLive = relocateSkillTarget(loadedSkill, zeroSnap.structured, 'slider');
    assert(!zeroRelocLive.ok && zeroRelocLive.error_code === 'ZERO_MATCH' && zeroRelocLive.candidate_count === 0, 'Expected ZERO_MATCH on main.cpl,,0');

    zeroMcpRes = await client.callTool('app_act', {
      action: 'set_value',
      target: { type: 'Slider', aid: '101' },
      text: '90',
      unit: 'percent',
    });
    writeText(path.join(rawDir, 'std2-live-zeromatch-reject.json'), zeroMcpRes.rawLine + '\n');
    assert(
      zeroMcpRes.isError && zeroMcpRes.json?.error === 'NOT_FOUND' && zeroMcpRes.json?.resolve_failure?.candidate_count === 0,
      `Expected live NOT_FOUND with candidate_count=0, got: ${zeroMcpRes.text}`
    );

    const cancelTab0 = relocateSkillTarget(loadedSkill, zeroSnap.structured, 'cancel_button');
    if (cancelTab0.ok) {
      await client.callTool('app_act', { action: 'click', id: cancelTab0.qualified_id });
      await waitForWindowExit(tab0Launch.proc, tab0Launch.pid, managedPids);
      tab0Launch = null;
    }
  } finally {
    if (tab0Launch) {
      killPidsWindows([tab0Launch.pid]);
      managedPids.delete(tab0Launch.pid);
    }
  }

  // 3. Controlled replay fixtures derived from real liveSnap for zero-match and duplicate-aid multi-match
  const replayZeroStruct = structuredClone(liveSnap.structured);
  replayZeroStruct.nodes = replayZeroStruct.nodes.filter((n) => !(n.type === 'Slider' && n.automation_id === '101'));
  const replayZeroReloc = relocateSkillTarget(loadedSkill, replayZeroStruct, 'slider');
  assert(!replayZeroReloc.ok && replayZeroReloc.error_code === 'ZERO_MATCH' && replayZeroReloc.candidate_count === 0, 'Replay zero-match failed');

  const replayMultiStruct = structuredClone(liveSnap.structured);
  replayMultiStruct.nodes = replayMultiStruct.nodes.map((n) => (n.type === 'Slider' ? { ...n, automation_id: '101' } : n));
  const replayMultiReloc = relocateSkillTarget(loadedSkill, replayMultiStruct, 'slider');
  assert(!replayMultiReloc.ok && replayMultiReloc.error_code === 'AMBIGUOUS_MATCH' && replayMultiReloc.candidate_count >= 2, 'Replay multi-match failed');

  const report = {
    skill_id: loadedSkill.skill_id,
    skill_version: loadedSkill.version,
    skill_sha256: skillSha,
    live_relocation_ok: true,
    zero_match_rejected: true,
    multi_match_rejected: true,
    stale_id_rejected: true,
    path_unavailable_verified: true,
    cases: {
      live_dryrun_relocation: {
        capture_id: liveSnap.structured.capture.capture_id,
        snapshot_generation: liveSnap.structured.capture.snapshot_generation,
        window: liveSnap.structured.capture.window,
        slider: {
          qualified_id: relocateSkillTarget(loadedSkill, liveSnap.structured, 'slider').qualified_id,
          candidate_count: 1,
          match_basis: 'automation_id_type',
          action_eligible: true,
        },
        ok_button: {
          qualified_id: relocateSkillTarget(loadedSkill, liveSnap.structured, 'ok_button').qualified_id,
          candidate_count: 1,
          match_basis: 'automation_id_type',
          action_eligible: true,
        },
      },
      zero_match: {
        live_main_cpl_0: {
          capture_id: zeroSnap.structured.capture.capture_id,
          skill_relocator: relocateSkillTarget(loadedSkill, zeroSnap.structured, 'slider'),
          mcp_app_act_error: zeroMcpRes.json,
        },
        controlled_replay: replayZeroReloc,
      },
      multi_match: {
        live_main_cpl_2_unqualified_slider: {
          mcp_app_act_error: multiMcpRes.json,
        },
        controlled_replay_duplicate_aid: replayMultiReloc,
      },
      stale_generation: {
        old_generation: liveSnap.structured.capture.snapshot_generation,
        new_generation: snapGenNext.structured.capture.snapshot_generation,
        skill_guard_result: validateExecutionQualification(
          relocateSkillTarget(loadedSkill, liveSnap.structured, 'ok_button'),
          snapGenNext.structured.capture
        ),
        mcp_app_act_error: staleMcpRes.json,
      },
      path_selector: relocateSkillTarget(loadedSkill, liveSnap.structured, 'slider', { mode: 'path' }),
    },
  };

  writeJson(path.join(reportsDir, 'dry-run-validation.json'), report);
  return report;
}

/**
 * Execute one controlled live pointer-speed write + independent readback + restore + DB ingest round
 * using an already-compiled candidate Skill JSON loaded from disk.
 */
async function executePointerReuseRound({
  runId,
  skillPath,
  expectedSkillSha,
  client,
  db,
  managedPids,
  rawDir,
  receiptDir,
  guardState,
}) {
  const skill = JSON.parse(fs.readFileSync(skillPath, 'utf8'));
  const actualSkillSha = fileSha256(skillPath);
  assert(actualSkillSha === expectedSkillSha, `Candidate Skill SHA changed unexpectedly: ${actualSkillSha} != ${expectedSkillSha}`);
  assert(skill.selectors?.path_selector?.available === false, 'Skill path_selector must be explicitly marked unavailable');

  // 1. Pre-write OS baseline capture
  const preOs = readOsPointerSpeed();
  guardState.origSpiSpeed = preOs.spi_mouse_speed;

  let launch = null;
  let roundRestore = null;
  try {
    // 2. Open fresh main.cpl,,2 window and capture fresh snapshot
    launch = await launchMainCpl(client, managedPids, 'main.cpl,,2');
    const snapRes = await client.callTool('app_snapshot', {});
    writeText(path.join(rawDir, `${runId}-snapshot.json`), snapRes.rawLine + '\n');
    assert(!snapRes.isError && snapRes.structured?.capture, `${runId}: app_snapshot failed`);

    const cap = snapRes.structured.capture;
    const ingSnap = ingestMcpResponse(db, {
      input: snapRes.rawLine,
      applicationKey: POINTER_APP_KEY,
      pinned: true,
      receiptDir,
    });
    assert(ingSnap.ok, `${runId}: snapshot ingest failed`);

    // 3. Relocate slider and OK button using candidate Skill artifact (must be candidate_count === 1)
    const relocSlider = relocateSkillTarget(skill, snapRes.structured, 'slider');
    const relocOk = relocateSkillTarget(skill, snapRes.structured, 'ok_button');
    assert(relocSlider.ok && relocSlider.candidate_count === 1, `${runId}: slider relocation failed: ${JSON.stringify(relocSlider)}`);
    assert(relocOk.ok && relocOk.candidate_count === 1, `${runId}: ok_button relocation failed: ${JSON.stringify(relocOk)}`);

    const sliderQualCheck = validateExecutionQualification(relocSlider, cap);
    const okQualCheck = validateExecutionQualification(relocOk, cap);
    assert(sliderQualCheck.ok && okQualCheck.ok, `${runId}: execution qualification check failed`);

    // 4. Read TrackBar ground truth before write & choose adjacent target notch
    const preTbm = readTrackBarTruth(relocSlider.node.runtime_id);
    const { targetNotch, targetPercent } = chooseAdjacentNotch(preTbm);
    assert(
      targetNotch >= skill.parameters.speed_notch.min &&
        targetNotch <= skill.parameters.speed_notch.max &&
        targetPercent >= skill.parameters.speed_percent.min &&
        targetPercent <= skill.parameters.speed_percent.max,
      `${runId}: targetNotch=${targetNotch} / targetPercent=${targetPercent} outside Skill parameter bounds`
    );

    // 5. Execute app_act set_value using current-generation qualified_id and unit=percent (RangeValuePattern 0..100)
    guardState.pointerWriteAttempted = true;
    const setActRes = await client.callTool('app_act', {
      action: 'set_value',
      id: relocSlider.qualified_id,
      text: String(targetPercent),
      unit: 'percent',
      changes: true,
    });
    writeText(path.join(rawDir, `${runId}-act-set-value.json`), setActRes.rawLine + '\n');
    const postSetTbm = readTrackBarTruth(relocSlider.node.runtime_id);
    assert(
      !setActRes.isError &&
        setActRes.json?.ok === true &&
        setActRes.json?.applied_verified === true &&
        setActRes.json?.readback?.applicable === true &&
        setActRes.json?.readback?.verified === true &&
        setActRes.json?.readback?.trusted === true &&
        Number(setActRes.json?.applied) === targetPercent &&
        postSetTbm.pos === targetNotch,
      `${runId}: app_act set_value verification failed (postSetTbm=${JSON.stringify(postSetTbm)}): ${setActRes.text}`
    );

    const setReqKey = `req_${runId}_set_value`;
    const ingSet = ingestMcpResponse(db, {
      input: setActRes.rawLine,
      requestKey: setReqKey,
      applicationKey: POINTER_APP_KEY,
      baselineCaptureId: cap.capture_id,
      pinned: true,
      receiptDir,
    });
    assert(ingSet.ok, `${runId}: set_value ingest failed`);

    // 6. Click OK (aid=1) to commit to OS & close window
    const okActRes = await client.callTool('app_act', {
      action: 'click',
      id: relocOk.qualified_id,
    });
    writeText(path.join(rawDir, `${runId}-act-click-ok.json`), okActRes.rawLine + '\n');
    assert(!okActRes.isError && okActRes.json?.ok === true, `${runId}: clicking OK failed: ${okActRes.text}`);

    const okReqKey = `req_${runId}_click_ok`;
    const ingOk = ingestMcpResponse(db, {
      input: okActRes.rawLine,
      requestKey: okReqKey,
      applicationKey: POINTER_APP_KEY,
      baselineCaptureId: cap.capture_id,
      pinned: true,
      receiptDir,
    });
    assert(ingOk.ok, `${runId}: click OK ingest failed`);

    const procCleanup = await waitForWindowExit(launch.proc, launch.pid, managedPids);
    launch = null;
    await sleep(200);

    // 7. Independent OS readback (SPI_GETMOUSESPEED + HKCU MouseSensitivity)
    const postWriteOs = readOsPointerSpeed();
    const changedFromOriginal = postWriteOs.spi_mouse_speed !== preOs.spi_mouse_speed;
    assert(
      changedFromOriginal &&
        postWriteOs.spi_mouse_speed >= 1 &&
        postWriteOs.spi_mouse_speed <= 20 &&
        postWriteOs.registry_mouse_sensitivity === String(postWriteOs.spi_mouse_speed),
      `${runId}: independent OS readback mismatch: orig=${JSON.stringify(preOs)}, post=${JSON.stringify(postWriteOs)}`
    );

    // 8. Normal-path restore to original SPI_GETMOUSESPEED & independent verification
    roundRestore = restorePointerSpeedSync(preOs.spi_mouse_speed);
    assert(roundRestore.restore_verified, `${runId}: normal-path restore verification failed: ${JSON.stringify(roundRestore)}`);
    guardState.pointerWriteAttempted = false;

    // 9. Record verified claims in SQLite for this reuse round
    createClaim(db, {
      claimId: `claim_${runId}_value_verified`,
      claimType: 'value_verified',
      subjectKey: `${setReqKey}:1`,
      statement: `${runId} relocated main.cpl,,2 slider via ${relocSlider.match_basis} (cap=${cap.capture_id}, gen=${cap.snapshot_generation}) and set notch ${preTbm.pos}->${targetNotch} (OS SPI ${preOs.spi_mouse_speed}->${postWriteOs.spi_mouse_speed}, restored=${roundRestore.after_restore.spi_mouse_speed})`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: `skill-experiment:${runId}`,
      verificationNotes: `Readback ${setActRes.json.readback.source}=${setActRes.json.readback.value}; independent SPI=${postWriteOs.spi_mouse_speed}; restored=${roundRestore.after_restore.spi_mouse_speed}`,
      evidence: [
        {
          targetTable: 'capture',
          captureId: cap.capture_id,
          jsonPointer: '/structuredContent/capture',
          valueExcerpt: JSON.stringify({ capture_id: cap.capture_id, window: cap.window, generation: cap.snapshot_generation }),
        },
        {
          targetTable: 'action_step',
          actionRequestKey: setReqKey,
          actionStepIndex: 1,
          jsonPointer: '/readback',
          valueExcerpt: JSON.stringify(setActRes.json.readback),
        },
      ],
    });

    createClaim(db, {
      claimId: `claim_${runId}_click_ok_outcome`,
      claimType: 'action_outcome',
      subjectKey: `${okReqKey}:1`,
      statement: `${runId} committed pointer speed via OK button (aid=1) and closed main.cpl,,2.`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: `skill-experiment:${runId}`,
      verificationNotes: `Click OK succeeded; independent SPI readback=${postWriteOs.spi_mouse_speed}`,
      evidence: [
        {
          targetTable: 'action_step',
          actionRequestKey: okReqKey,
          actionStepIndex: 1,
          jsonPointer: '/outcomes',
          valueExcerpt: JSON.stringify(okActRes.json.outcomes),
        },
      ],
    });

    return {
      run_id: runId,
      skill_id: skill.skill_id,
      skill_version: skill.version,
      skill_sha256: actualSkillSha,
      capture_id: cap.capture_id,
      snapshot_generation: cap.snapshot_generation,
      collector_instance_id: cap.collector.instance_id,
      window: cap.window,
      relocation: {
        match_basis: relocSlider.match_basis,
        candidate_count: relocSlider.candidate_count,
        qualified_id: relocSlider.qualified_id,
        target_automation_id: relocSlider.node.automation_id,
        target_control_type: relocSlider.node.type,
        path_selector_available: skill.selectors.path_selector.available,
      },
      pre_write: {
        spi_mouse_speed: preOs.spi_mouse_speed,
        registry_mouse_sensitivity: preOs.registry_mouse_sensitivity,
        trackbar_min: preTbm.min,
        trackbar_max: preTbm.max,
        trackbar_pos: preTbm.pos,
      },
      write: {
        target_native_notch: targetNotch,
        target_percent: targetPercent,
        post_set_trackbar_pos: postSetTbm.pos,
        app_act_ok: setActRes.json.ok,
        applied_value: setActRes.json.applied,
        resolved: setActRes.json.resolved,
        readback: setActRes.json.readback,
        commit_ok: okActRes.json.ok,
      },
      independent_readback: {
        spi_mouse_speed: postWriteOs.spi_mouse_speed,
        registry_mouse_sensitivity: postWriteOs.registry_mouse_sensitivity,
        changed_from_original: changedFromOriginal,
      },
      restore: {
        restored_to_spi: preOs.spi_mouse_speed,
        readback_spi_after_restore: roundRestore.after_restore.spi_mouse_speed,
        readback_reg_after_restore: roundRestore.after_restore.registry_mouse_sensitivity,
        restore_verified: roundRestore.restore_verified,
      },
      process_cleanup: procCleanup,
    };
  } finally {
    if (launch) {
      killPidsWindows([launch.pid]);
      managedPids.delete(launch.pid);
    }
    if (guardState.pointerWriteAttempted && guardState.origSpiSpeed !== null) {
      const fin = restorePointerSpeedSync(guardState.origSpiSpeed);
      if (!fin.restore_verified) {
        throw new Error(`FINALLY_POINTER_RESTORE_FAILED (${runId}): ${JSON.stringify(fin)}`);
      }
      guardState.pointerWriteAttempted = false;
    }
  }
}

/**
 * Single-command reproducible entry for the Pointer Speed Skill closed-loop experiment (#20).
 */
export async function runSkillExperiment({
  outDir = path.join(DEFAULT_REPO_ROOT, 'evidence', 'pointer-skill-v1'),
  exePath = null,
  skipBuild = false,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const rawDir = path.join(resolvedOut, 'raw-captures');
  const receiptDir = path.join(resolvedOut, 'receipts');
  const skillDir = path.join(resolvedOut, 'candidate-skill');
  const reportsDir = path.join(resolvedOut, 'reports');
  const frozenCollectorDir = path.join(resolvedOut, 'build', 'frozen-collector');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.mkdirSync(frozenCollectorDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const baseline = recordBaseline(repoRoot, resolvedOut);
  const buildInfo = ensureCollectorBuilt(repoRoot, resolvedOut, exePath, skipBuild);

  // Freeze Release collector binary copy inside outDir so manifest verification never depends on mutable external paths
  const frozenExeCopy = path.join(frozenCollectorDir, path.basename(buildInfo.exePath));
  const frozenDllCopy = buildInfo.dllPath && fs.existsSync(buildInfo.dllPath)
    ? path.join(frozenCollectorDir, path.basename(buildInfo.dllPath))
    : null;
  fs.copyFileSync(buildInfo.exePath, frozenExeCopy);
  if (frozenDllCopy) fs.copyFileSync(buildInfo.dllPath, frozenDllCopy);

  const dbPath = path.join(resolvedOut, 'pointer-skill.sqlite');
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const { db } = openKnowledgeDb(dbPath, { migrateIfEmpty: true });

  const managedPids = new Set();
  const guardState = {
    origSpiSpeed: null,
    pointerWriteAttempted: false,
    finallyChecked: false,
    finallyRestoreOk: null,
    finallyObservedSpi: null,
  };

  let client = null;
  let signalAborted = false;

  const emergencyCleanupSync = (sigName = null) => {
    if (managedPids.size > 0) {
      killPidsWindows([...managedPids]);
      managedPids.clear();
    }
    if (guardState.origSpiSpeed !== null && guardState.pointerWriteAttempted) {
      const fin = restorePointerSpeedSync(guardState.origSpiSpeed);
      guardState.finallyChecked = true;
      guardState.finallyRestoreOk = fin.restore_verified;
      guardState.finallyObservedSpi = fin.after_restore.spi_mouse_speed;
      if (!fin.restore_verified && !sigName) {
        throw new Error(`CRITICAL_POINTER_RESTORE_FAILED: ${JSON.stringify(fin)}`);
      }
      guardState.pointerWriteAttempted = false;
    }
  };

  const onSigInt = () => {
    signalAborted = true;
    try { emergencyCleanupSync('SIGINT'); } catch {}
    process.exit(130);
  };
  const onSigTerm = () => {
    signalAborted = true;
    try { emergencyCleanupSync('SIGTERM'); } catch {}
    process.exit(143);
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  let std1Report = null;
  let skillJsonPath = null;
  let skillMdPath = null;
  let compiledSkill = null;
  let std2Report = null;
  let round1 = null;
  let round2 = null;

  try {
    client = new McpClient(buildInfo.exePath);
    client.start();
    await client.initialize();

    // =========================================================================
    // Standard 1: Real 0.7.0 Captures & Action Receipts -> Independent SQLite
    // =========================================================================
    const preD1Os = readOsPointerSpeed();
    guardState.origSpiSpeed = preD1Os.spi_mouse_speed;

    let d1Launch = null;
    let d1Cap = null;
    let d1SetAct = null;
    let d1OkAct = null;
    let d1PostOs = null;
    let d1Restore = null;
    let d1Tbm = null;
    let d1Target = null;
    try {
      d1Launch = await launchMainCpl(client, managedPids, 'main.cpl,,2');
      const d1Snap = await client.callTool('app_snapshot', {});
      writeText(path.join(rawDir, 'std1-d1-snapshot.json'), d1Snap.rawLine + '\n');
      assert(!d1Snap.isError && d1Snap.structured?.capture, 'D1 snapshot failed');
      d1Cap = d1Snap.structured.capture;
      assert(ingestMcpResponse(db, { input: d1Snap.rawLine, applicationKey: POINTER_APP_KEY, pinned: true, receiptDir }).ok, 'D1 snap ingest failed');

      const d1Slider = d1Snap.structured.nodes.find((n) => n.automation_id === '101' && n.type === 'Slider');
      const d1OkBtn = d1Snap.structured.nodes.find((n) => n.automation_id === '1' && n.type === 'Button');
      assert(d1Slider && d1OkBtn, 'D1 slider or OK button missing');

      d1Tbm = readTrackBarTruth(d1Slider.runtime_id);
      d1Target = chooseAdjacentNotch(d1Tbm);

      guardState.pointerWriteAttempted = true;
      d1SetAct = await client.callTool('app_act', {
        action: 'set_value',
        id: d1Slider.qualified_id,
        text: String(d1Target.targetPercent),
        unit: 'percent',
        changes: true,
      });
      writeText(path.join(rawDir, 'std1-d1-act-set-value.json'), d1SetAct.rawLine + '\n');
      const d1PostTbm = readTrackBarTruth(d1Slider.runtime_id);
      assert(
        !d1SetAct.isError &&
          d1SetAct.json?.ok === true &&
          d1SetAct.json?.readback?.verified === true &&
          d1PostTbm.pos === d1Target.targetNotch,
        `D1 set_value failed (tbm=${JSON.stringify(d1PostTbm)}): ${d1SetAct.text}`
      );
      assert(
        ingestMcpResponse(db, {
          input: d1SetAct.rawLine,
          requestKey: 'd1-set',
          applicationKey: POINTER_APP_KEY,
          baselineCaptureId: d1Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok,
        'D1 set_value ingest failed'
      );

      d1OkAct = await client.callTool('app_act', { action: 'click', id: d1OkBtn.qualified_id });
      writeText(path.join(rawDir, 'std1-d1-act-click-ok.json'), d1OkAct.rawLine + '\n');
      assert(!d1OkAct.isError && d1OkAct.json?.ok === true, 'D1 click OK failed');
      assert(
        ingestMcpResponse(db, {
          input: d1OkAct.rawLine,
          requestKey: 'd1-ok',
          applicationKey: POINTER_APP_KEY,
          baselineCaptureId: d1Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok,
        'D1 click OK ingest failed'
      );

      await waitForWindowExit(d1Launch.proc, d1Launch.pid, managedPids);
      d1Launch = null;
      await sleep(200);

      d1PostOs = readOsPointerSpeed();
      assert(d1PostOs.spi_mouse_speed !== preD1Os.spi_mouse_speed, 'D1 SPI speed did not change');
      d1Restore = restorePointerSpeedSync(preD1Os.spi_mouse_speed);
      assert(d1Restore.restore_verified, 'D1 pointer speed restore verification failed');
      guardState.pointerWriteAttempted = false;
    } finally {
      if (d1Launch) {
        killPidsWindows([d1Launch.pid]);
        managedPids.delete(d1Launch.pid);
      }
      if (guardState.pointerWriteAttempted) {
        const fin = restorePointerSpeedSync(preD1Os.spi_mouse_speed);
        assert(fin.restore_verified, 'D1 finally restore failed');
        guardState.pointerWriteAttempted = false;
      }
    }

    // D2: Second independent main.cpl,,2 window capture + safe Cancel action receipt
    let d2Launch = null;
    let d2Cap = null;
    let d2CancelAct = null;
    try {
      d2Launch = await launchMainCpl(client, managedPids, 'main.cpl,,2');
      const d2Snap = await client.callTool('app_snapshot', {});
      writeText(path.join(rawDir, 'std1-d2-snapshot.json'), d2Snap.rawLine + '\n');
      assert(!d2Snap.isError && d2Snap.structured?.capture, 'D2 snapshot failed');
      d2Cap = d2Snap.structured.capture;
      assert(ingestMcpResponse(db, { input: d2Snap.rawLine, applicationKey: POINTER_APP_KEY, pinned: true, receiptDir }).ok, 'D2 snap ingest failed');

      const d2CancelBtn = d2Snap.structured.nodes.find((n) => n.automation_id === '2' && n.type === 'Button');
      assert(d2CancelBtn, 'D2 cancel button missing');
      d2CancelAct = await client.callTool('app_act', { action: 'click', id: d2CancelBtn.qualified_id });
      writeText(path.join(rawDir, 'std1-d2-act-cancel.json'), d2CancelAct.rawLine + '\n');
      assert(!d2CancelAct.isError && d2CancelAct.json?.ok === true, 'D2 click cancel failed');
      assert(
        ingestMcpResponse(db, {
          input: d2CancelAct.rawLine,
          requestKey: 'd2-cancel',
          applicationKey: POINTER_APP_KEY,
          baselineCaptureId: d2Cap.capture_id,
          pinned: true,
          receiptDir,
        }).ok,
        'D2 click cancel ingest failed'
      );

      await waitForWindowExit(d2Launch.proc, d2Launch.pid, managedPids);
      d2Launch = null;
    } finally {
      if (d2Launch) {
        killPidsWindows([d2Launch.pid]);
        managedPids.delete(d2Launch.pid);
      }
    }

    assert(d1Cap.window.hwnd_dec !== d2Cap.window.hwnd_dec, 'D1 and D2 must have distinct HWNDs');
    assert(d1Cap.capture_id !== d2Cap.capture_id, 'D1 and D2 must have distinct capture_ids');
    assert(d1Cap.snapshot_generation !== d2Cap.snapshot_generation, 'D1 and D2 must have distinct generations');

    const d1SliderObs = db
      .prepare('SELECT o.*, oo.object_id, oo.match_basis AS oo_basis FROM observation o LEFT JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal WHERE o.capture_id=? AND o.automation_id=? AND o.control_type=?')
      .get(d1Cap.capture_id, '101', 'Slider');
    const d2SliderObs = db
      .prepare('SELECT o.*, oo.object_id, oo.match_basis AS oo_basis FROM observation o LEFT JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal WHERE o.capture_id=? AND o.automation_id=? AND o.control_type=?')
      .get(d2Cap.capture_id, '101', 'Slider');
    const d1OkObs = db
      .prepare('SELECT o.*, oo.object_id FROM observation o LEFT JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal WHERE o.capture_id=? AND o.automation_id=? AND o.control_type=?')
      .get(d1Cap.capture_id, '1', 'Button');
    const d2OkObs = db
      .prepare('SELECT o.*, oo.object_id FROM observation o LEFT JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal WHERE o.capture_id=? AND o.automation_id=? AND o.control_type=?')
      .get(d2Cap.capture_id, '1', 'Button');
    const d2CancelObs = db
      .prepare('SELECT o.*, oo.object_id FROM observation o LEFT JOIN object_observation oo ON oo.capture_id=o.capture_id AND oo.ordinal=o.ordinal WHERE o.capture_id=? AND o.automation_id=? AND o.control_type=?')
      .get(d2Cap.capture_id, '2', 'Button');

    assert(d1SliderObs && d2SliderObs && d1SliderObs.runtime_id !== d2SliderObs.runtime_id, 'Expected distinct window-scoped RuntimeIds for slider across D1 and D2');

    // Create SQLite Claims backed by D1 and D2 evidence
    createClaim(db, {
      claimId: 'claim_std1_slider_cross_window_locator',
      claimType: 'cross_window_locator',
      subjectKey: `${POINTER_APP_KEY}:Slider:aid=101`,
      statement: `Slider (automation_id="101", control_type="Slider") is invariant across distinct main.cpl,,2 windows (${d1Cap.window.hwnd} vs ${d2Cap.window.hwnd}), whereas HWND, RuntimeId (${d1SliderObs.runtime_id} vs ${d2SliderObs.runtime_id}), and uia-object-v1 object_id are window/generation-scoped; ancestor_path_completeness=${d1SliderObs.ancestor_path_completeness} precludes path selector.`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'skill-experiment:std1',
      verificationNotes: 'Verified across two independent main.cpl,,2 windows in SQLite observation/object_observation',
      evidence: [
        {
          targetTable: 'object_observation',
          captureId: d1Cap.capture_id,
          observationOrdinal: d1SliderObs.ordinal,
          jsonPointer: d1SliderObs.json_pointer,
          valueExcerpt: JSON.stringify({ hwnd: d1Cap.window.hwnd, runtime_id: d1SliderObs.runtime_id, automation_id: '101', object_id: d1SliderObs.object_id, ancestor_path_completeness: d1SliderObs.ancestor_path_completeness }),
        },
        {
          targetTable: 'object_observation',
          captureId: d2Cap.capture_id,
          observationOrdinal: d2SliderObs.ordinal,
          jsonPointer: d2SliderObs.json_pointer,
          valueExcerpt: JSON.stringify({ hwnd: d2Cap.window.hwnd, runtime_id: d2SliderObs.runtime_id, automation_id: '101', object_id: d2SliderObs.object_id, ancestor_path_completeness: d2SliderObs.ancestor_path_completeness }),
        },
      ],
    });

    createClaim(db, {
      claimId: 'claim_std1_ok_button_cross_window_locator',
      claimType: 'cross_window_locator',
      subjectKey: `${POINTER_APP_KEY}:Button:aid=1`,
      statement: 'Commit Button (automation_id="1", control_type="Button") is invariant across distinct main.cpl,,2 windows.',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'skill-experiment:std1',
      verificationNotes: 'Verified across D1 and D2 snapshots',
      evidence: [
        { targetTable: 'observation', captureId: d1Cap.capture_id, observationOrdinal: d1OkObs.ordinal, jsonPointer: d1OkObs.json_pointer, valueExcerpt: JSON.stringify({ aid: '1', type: 'Button', name: d1OkObs.name }) },
        { targetTable: 'observation', captureId: d2Cap.capture_id, observationOrdinal: d2OkObs.ordinal, jsonPointer: d2OkObs.json_pointer, valueExcerpt: JSON.stringify({ aid: '1', type: 'Button', name: d2OkObs.name }) },
      ],
    });

    createClaim(db, {
      claimId: 'claim_std1_d1_set_value_verified',
      claimType: 'value_verified',
      subjectKey: 'd1-set:1',
      statement: `D1 set_value on Slider aid=101 moved TrackBar ${d1Tbm.pos}->${d1Target.targetNotch} with trusted ${d1SetAct.json.readback.source} readback and OS SPI ${preD1Os.spi_mouse_speed}->${d1PostOs.spi_mouse_speed} (restored=${d1Restore.after_restore.spi_mouse_speed}).`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'skill-experiment:std1',
      verificationNotes: 'Verified via 0.7.0 readback + SPI_GETMOUSESPEED + restore confirmation',
      evidence: [
        { targetTable: 'capture', captureId: d1Cap.capture_id, jsonPointer: '/structuredContent/capture', valueExcerpt: JSON.stringify({ capture_id: d1Cap.capture_id, window: d1Cap.window }) },
        { targetTable: 'action_step', actionRequestKey: 'd1-set', actionStepIndex: 1, jsonPointer: '/readback', valueExcerpt: JSON.stringify(d1SetAct.json.readback) },
      ],
    });

    createClaim(db, {
      claimId: 'claim_std1_d1_click_ok_action',
      claimType: 'action_outcome',
      subjectKey: 'd1-ok:1',
      statement: `D1 OK button (automation_id="1", control_type="Button") committed TrackBar change and closed main.cpl,,2.`,
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'skill-experiment:std1',
      verificationNotes: 'Verified via action_step outcomes.action_succeeded=true and SPI_GETMOUSESPEED change',
      evidence: [
        { targetTable: 'action_step', actionRequestKey: 'd1-ok', actionStepIndex: 1, jsonPointer: '/outcomes', valueExcerpt: JSON.stringify(d1OkAct.json.outcomes) },
      ],
    });

    createClaim(db, {
      claimId: 'claim_std1_d2_cancel_action',
      claimType: 'action_outcome',
      subjectKey: 'd2-cancel:1',
      statement: 'D2 Cancel button (automation_id="2", control_type="Button") closed second main.cpl,,2 window cleanly without mutating OS pointer speed.',
      status: 'verified',
      confirmed: true,
      verified: true,
      judgedBy: 'skill-experiment:std1',
      verificationNotes: 'Verified via action_step outcomes.action_succeeded=true',
      evidence: [
        { targetTable: 'observation', captureId: d2Cap.capture_id, observationOrdinal: d2CancelObs.ordinal, jsonPointer: d2CancelObs.json_pointer, valueExcerpt: JSON.stringify({ aid: '2', type: 'Button', name: d2CancelObs.name }) },
        { targetTable: 'action_step', actionRequestKey: 'd2-cancel', actionStepIndex: 1, jsonPointer: '/outcomes', valueExcerpt: JSON.stringify(d2CancelAct.json.outcomes) },
      ],
    });

    std1Report = {
      captures: [
        { label: 'D1', capture_id: d1Cap.capture_id, snapshot_generation: d1Cap.snapshot_generation, window: d1Cap.window, slider_runtime_id: d1SliderObs.runtime_id, slider_object_id: d1SliderObs.object_id },
        { label: 'D2', capture_id: d2Cap.capture_id, snapshot_generation: d2Cap.snapshot_generation, window: d2Cap.window, slider_runtime_id: d2SliderObs.runtime_id, slider_object_id: d2SliderObs.object_id },
      ],
      actions: [
        { request_key: 'd1-set', action: 'set_value', target_notch: d1Target.targetNotch, readback: d1SetAct.json.readback, os_spi_after_ok: d1PostOs.spi_mouse_speed, restored_spi: d1Restore.after_restore.spi_mouse_speed },
        { request_key: 'd1-ok', action: 'click', ok: d1OkAct.json.ok },
        { request_key: 'd2-cancel', action: 'click', ok: d2CancelAct.json.ok },
      ],
      cross_window_locator_analysis: {
        invariant_keys: ['automation_id_type (Slider aid=101)', 'automation_id_type (Button aid=1)', 'automation_id_type (Button aid=2)'],
        window_scoped_clues: {
          hwnd_changed: d1Cap.window.hwnd_dec !== d2Cap.window.hwnd_dec,
          pid_changed: d1Cap.window.pid !== d2Cap.window.pid,
          runtime_id_changed: d1SliderObs.runtime_id !== d2SliderObs.runtime_id,
          ui_object_id_changed_due_to_window_context_key: d1SliderObs.object_id !== d2SliderObs.object_id,
        },
        limitations: [
          'uia-object-v1 scopes ui_object by window_context_key=[collector_instance_id, pid, hwnd_dec], so opening a new window mints a new object_id rather than merging automatically.',
          'Default interactive_only=true snapshots skip non-interactive ancestors, leaving ancestor_path_completeness=unknown and disabling name_ancestor_path / path selectors.',
        ],
      },
      claims_created: db.prepare('SELECT claim_id, claim_type, status, verified FROM claim ORDER BY claim_id').all(),
    };

    // =========================================================================
    // Standard 2: Compile Candidate Skill Artifact & Run Dry-Run / Rejection Tests
    // =========================================================================
    compiledSkill = compilePointerSkillFromDb(db, {
      dbPath,
      collectorMeta: {
        name: d1Cap.collector.name,
        version: d1Cap.collector.version,
        git_head: d1Cap.collector.build_fingerprint?.git_head,
        exeSha256: buildInfo.exeSha256,
      },
    });
    skillJsonPath = path.join(skillDir, 'win32-pointer-speed-v1.json');
    skillMdPath = path.join(skillDir, 'win32-pointer-speed-v1.md');
    writeJson(skillJsonPath, compiledSkill.skill);
    writeText(skillMdPath, compiledSkill.markdown);
    const compiledSkillSha = fileSha256(skillJsonPath);

    std2Report = await runDryRunValidation({
      client,
      managedPids,
      skillPath: skillJsonPath,
      rawDir,
      reportsDir,
    });

    // =========================================================================
    // Standard 3 & 4: Two-Round Live Reuse Reading the Same Candidate Skill
    // =========================================================================
    round1 = await executePointerReuseRound({
      runId: 'round_1',
      skillPath: skillJsonPath,
      expectedSkillSha: compiledSkillSha,
      client,
      db,
      managedPids,
      rawDir,
      receiptDir,
      guardState,
    });

    round2 = await executePointerReuseRound({
      runId: 'round_2',
      skillPath: skillJsonPath,
      expectedSkillSha: compiledSkillSha,
      client,
      db,
      managedPids,
      rawDir,
      receiptDir,
      guardState,
    });

    assert(round1.window.hwnd_dec !== round2.window.hwnd_dec, 'Round 1 and Round 2 must use distinct HWNDs');
    assert(round1.window.pid !== round2.window.pid, 'Round 1 and Round 2 must use distinct PIDs');
    assert(round1.capture_id !== round2.capture_id, 'Round 1 and Round 2 must have distinct capture_ids');
    assert(round1.snapshot_generation !== round2.snapshot_generation, 'Round 1 and Round 2 must have distinct snapshot_generations');
    assert(round1.skill_sha256 === round2.skill_sha256, 'Round 1 and Round 2 must execute the exact same candidate Skill artifact');
    assert(round1.restore.restore_verified && round2.restore.restore_verified, 'Both rounds must verify OS restore');
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    if (client) {
      try { await client.close(); } catch {}
    }
    emergencyCleanupSync(signalAborted ? 'SIGNAL' : null);
    if (!guardState.finallyChecked && guardState.origSpiSpeed !== null) {
      const finalCheck = readOsPointerSpeed();
      guardState.finallyChecked = true;
      guardState.finallyObservedSpi = finalCheck.spi_mouse_speed;
      guardState.finallyRestoreOk =
        finalCheck.spi_mouse_speed === guardState.origSpiSpeed &&
        finalCheck.registry_mouse_sensitivity === String(guardState.origSpiSpeed);
      if (!guardState.finallyRestoreOk) {
        const recovered = restorePointerSpeedSync(guardState.origSpiSpeed);
        guardState.finallyObservedSpi = recovered.after_restore.spi_mouse_speed;
        guardState.finallyRestoreOk = recovered.restore_verified;
        if (!recovered.restore_verified) {
          throw new Error(`FINAL_SPI_VERIFY_FAILED: expected=${guardState.origSpiSpeed}, got=${JSON.stringify(recovered)}`);
        }
      }
    }
  }

  // Final SQLite assertions & counts
  const sqliteCounts = {};
  for (const tbl of EXPECTED_TABLES) {
    sqliteCounts[tbl] = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
  }
  const sqliteAssertions = {
    claims: db.prepare('SELECT claim_id, claim_type, status, confirmed, verified, judged_by FROM claim ORDER BY judged_at, claim_id').all(),
    distinct_full_snapshot_windows: db
      .prepare("SELECT capture_id, window_hwnd_hex, window_pid, generation, snapshot_token FROM capture WHERE purpose='full_snapshot' ORDER BY captured_at ASC")
      .all(),
    action_steps: db
      .prepare('SELECT request_key, step_index, action, ok, action_match_basis, candidate_count FROM action_step ORDER BY ingested_at, request_key')
      .all(),
  };
  writeJson(path.join(reportsDir, 'sqlite-assertions.json'), sqliteAssertions);

  const reuseRoundsReport = {
    scope_disclaimer:
      'Two-round success confirms repeatability ONLY on the tested Win32 main.cpl,,2 interface; formal Skill status and broader promotion remain pending future evaluation.',
    rounds: [round1, round2],
    cross_round_comparison: {
      distinct_hwnd: round1.window.hwnd_dec !== round2.window.hwnd_dec,
      distinct_pid: round1.window.pid !== round2.window.pid,
      distinct_capture_id: round1.capture_id !== round2.capture_id,
      distinct_generation: round1.snapshot_generation !== round2.snapshot_generation,
      same_skill_version: round1.skill_version === round2.skill_version,
      same_skill_sha256: round1.skill_sha256 === round2.skill_sha256,
      both_restored_to_original: round1.restore.restore_verified && round2.restore.restore_verified,
      finally_guard: {
        checked: guardState.finallyChecked,
        restore_ok: guardState.finallyRestoreOk,
        observed_spi: guardState.finallyObservedSpi,
        expected_original_spi: guardState.origSpiSpeed,
      },
    },
  };
  writeJson(path.join(reportsDir, 'reuse-rounds.json'), reuseRoundsReport);

  // Standard 5: Coverage, Untested Boundaries & §2.6 Design Gap Report
  const coverageAndGapReport = {
    experiment_scope: 'Win32 main.cpl,,2 Pointer Options TrackBar (msctls_trackbar32, aid=101) candidate Skill closed-loop verification',
    tested_capabilities: [
      'Two discovery captures + action receipts and two live reuse rounds on independent self-opened main.cpl,,2 windows using fixed orca-uia 0.7.0',
      'SQLite claim & claim_evidence compilation into versioned candidate Skill artifact (win32-pointer-speed-v1.json / .md)',
      'Cross-window target relocation via automation_id_type with strict candidate_count === 1 and current-generation qualified_id gating',
      'Explicit dry-run & live MCP rejection proofs for ZERO_MATCH/NOT_FOUND, AMBIGUOUS_MATCH, STALE_ID, and unavailable path selector',
      'Live set_value with win32:TBM_GETPOS ground-truth readback, independent SPI_GETMOUSESPEED + HKCU MouseSensitivity readback, and normal + finally/signal restore',
    ],
    untested_boundaries: {
      modern_windows_settings: {
        surface: 'ms-settings:mousetouchpad',
        status: 'untested / blocked_in_win32_sandbox',
        detail:
          'Modern UWP/WinUI Windows Settings (ms-settings:mousetouchpad) was NOT tested in this experiment. As observed in #13/#14 V-E1, inside sandboxed Win32 desktops ms-settings activates on WinSta0\\Default and is invisible to EnumWindows/UIA; XAML slider control structure, AutomationId stability, and RangeValuePattern behavior on modern Settings remain unverified.',
      },
      selector_drift: {
        status: 'untested',
        detail:
          'Cross-window relocation assumes control_type="Slider" and automation_id="101" remain stable across Windows builds and locales. Layout changes, AutomationId renumbering, or fallback to localized Name ("快" vs "Fast") under StrictAutoIdByDefault=false were not exercised.',
      },
      cross_session_identity: {
        status: 'scoped_to_window_context_only',
        detail:
          'Knowledge Layer v1 (uia-object-v1) computes ui_object.object_id using window_context_key=[collector_instance_id, pid, hwnd_dec]. Therefore, every new main.cpl,,2 window or collector restart mints a distinct ui_object row in SQLite; cross-window and cross-session object equivalence is carried by the Skill rule (automation_id_type) rather than automatic SQLite ui_object merging.',
      },
    },
    gaps_vs_original_section_2_6_design: [
      'No path selector in orca-uia 0.7.0: app_act does not accept structural path selectors, and default interactive_only=true snapshots yield ancestor_path_completeness="unknown" for depth>0 controls; path_selector is explicitly marked available=false.',
      'No automatic cross-window / cross-session ui_object alias table or merging: Skill compilation queries invariant automation_id_type observations across captures instead of relying on ui_object.object_id.',
      'No modern Settings (ms-settings:mousetouchpad) adapter or multi-surface fallback dispatch: candidate Skill is bound strictly to Win32 main.cpl,,2.',
      'No formal Skill registry, multi-batch stability gate, or promotion workflow: artifact remains status="candidate" pending broader surface and drift testing.',
    ],
  };
  writeJson(path.join(reportsDir, 'coverage-and-gap-report.json'), coverageAndGapReport);
  writeText(
    path.join(reportsDir, 'coverage-and-gap-report.md'),
    [
      '# 指针速度候选 Skill 覆盖边界与 §2.6 设计差距报告',
      '',
      '## 已实测能力',
      ...coverageAndGapReport.tested_capabilities.map((x) => `- ${x}`),
      '',
      '## 未实测与受阻边界',
      `- **现代 Windows 设置 (\`ms-settings:mousetouchpad\`)**: ${coverageAndGapReport.untested_boundaries.modern_windows_settings.detail}`,
      `- **选择器漂移**: ${coverageAndGapReport.untested_boundaries.selector_drift.detail}`,
      `- **跨会话身份**: ${coverageAndGapReport.untested_boundaries.cross_session_identity.detail}`,
      '',
      '## 与原始 §2.6 设计差距',
      ...coverageAndGapReport.gaps_vs_original_section_2_6_design.map((x) => `- ${x}`),
      '',
    ].join('\n')
  );

  db.close();

  const summaryPath = path.join(resolvedOut, 'SUMMARY.json');
  const artifactsManifestPath = path.join(resolvedOut, 'artifacts-sha256-manifest.txt');

  // Collect deterministic artifact list BEFORE finalizing SUMMARY.json (no circular manifest sha256 inside SUMMARY.json)
  const candidateFiles = [];
  const collectFile = (label, fpath) => {
    if (fpath && fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
      candidateFiles.push({ label, fpath });
    }
  };
  collectFile('source_manifest', baseline.source_manifest_path);
  collectFile('frozen_collector_exe', frozenExeCopy);
  collectFile('frozen_collector_dll', frozenDllCopy);
  collectFile('artifact_sha256_txt', path.join(resolvedOut, 'build', 'artifact-sha256.txt'));
  collectFile('build_log', path.join(resolvedOut, 'build', 'build.log'));
  collectFile('sqlite_pointer_skill', dbPath);
  collectFile('candidate_skill_json', skillJsonPath);
  collectFile('candidate_skill_md', skillMdPath);
  candidateFiles.push({ label: 'summary_json', fpath: summaryPath });

  for (const sub of ['raw-captures', 'reports']) {
    const dir = path.join(resolvedOut, sub);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).sort()) {
        collectFile(sub, path.join(dir, name));
      }
    }
  }

  const summary = {
    schema_version: 1,
    experiment: 'pointer-speed-skill-closed-loop',
    overall_status: 'pass',
    reproducible_command: 'node knowledge/cli.mjs skill-experiment',
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    baseline,
    collector_build: {
      ...buildInfo,
      frozen_copy_exe: frozenExeCopy,
      frozen_copy_dll: frozenDllCopy,
    },
    sqlite_database: {
      path: dbPath,
      sha256: fileSha256(dbPath),
      size_bytes: fs.statSync(dbPath).size,
      row_counts: sqliteCounts,
    },
    candidate_skill: {
      skill_id: compiledSkill.skill.skill_id,
      version: compiledSkill.skill.version,
      status: compiledSkill.skill.status,
      json_path: skillJsonPath,
      json_sha256: fileSha256(skillJsonPath),
      md_path: skillMdPath,
      md_sha256: fileSha256(skillMdPath),
      path_selector_available: false,
      claim_ids: compiledSkill.skill.claim_refs.map((c) => c.claim_id),
    },
    standard_1_discovery: std1Report,
    standard_2_dry_run: std2Report,
    standard_3_and_4_reuse: reuseRoundsReport,
    standard_5_coverage_and_gaps: {
      report_json_path: path.join(reportsDir, 'coverage-and-gap-report.json'),
      report_md_path: path.join(reportsDir, 'coverage-and-gap-report.md'),
      ...coverageAndGapReport,
    },
    artifacts_sha256_manifest: {
      path: artifactsManifestPath,
      entry_count: candidateFiles.length,
    },
  };

  // Write and freeze SUMMARY.json BEFORE generating artifacts-sha256-manifest.txt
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
      all_matched: manifestVerification.all_matched,
    },
    manifestVerification,
  };
}
