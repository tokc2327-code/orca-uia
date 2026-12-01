import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ingestMcpResponse } from './ingest.mjs';
import { McpClient } from './mcp-client.mjs';
import {
  evaluateSemanticEffect,
  extractIndependentReadoutFromDb,
  isJsonFileEffect,
  verifyAndSubmitSkillRefutation,
} from './refutation.mjs';
import { loadSkillForExecution, recordSkillRun } from './skill-registry.mjs';
import { writeText } from './acceptance.mjs';

function makeRunId(prefix = 'run') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function validateParameters(parameterDefs, params) {
  if (!parameterDefs || typeof parameterDefs !== 'object') return { ok: true };
  for (const [name, spec] of Object.entries(parameterDefs)) {
    const val = params?.[name];
    if (spec.required && (val === undefined || val === null || val === '')) {
      return { ok: false, error: 'INVALID_PARAMS', message: `Missing required parameter '${name}'.` };
    }
    if (val === undefined || val === null) continue;
    const c = spec.constraints || {};
    if (spec.type === 'number' || spec.type === 'integer') {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}' must be numeric, got '${val}'.` };
      }
      if (spec.type === 'integer' && !Number.isInteger(num)) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}' must be an integer, got '${val}'.` };
      }
      if (typeof c.min === 'number' && num < c.min) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}'=${num} < min(${c.min}).` };
      }
      if (typeof c.max === 'number' && num > c.max) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}'=${num} > max(${c.max}).` };
      }
    } else if (spec.type === 'string') {
      const s = String(val);
      if (typeof c.min_length === 'number' && s.length < c.min_length) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}' length < ${c.min_length}.` };
      }
      if (Array.isArray(c.enum) && !c.enum.includes(s)) {
        return { ok: false, error: 'INVALID_PARAMS', message: `Parameter '${name}'='${s}' not in enum [${c.enum.join(', ')}].` };
      }
    }
  }
  return { ok: true };
}

function validatePathSelectorSpec(selector) {
  if (!selector || typeof selector !== 'object') {
    return { ok: false, error: 'PATH_INCOMPLETE', message: 'Missing selector object.' };
  }
  if (selector.completeness !== undefined && selector.completeness !== 'complete') {
    return {
      ok: false,
      error: 'PATH_INCOMPLETE',
      message: `Path completeness is '${selector.completeness}', expected 'complete'.`,
    };
  }
  if (!Array.isArray(selector.ancestor_path)) {
    return { ok: false, error: 'PATH_INCOMPLETE', message: 'Path selector missing ancestor_path array.' };
  }
  for (let i = 0; i < selector.ancestor_path.length; i++) {
    const seg = selector.ancestor_path[i];
    if (!Array.isArray(seg) || seg.length !== 3 || seg[1] === null || seg[1] === undefined || !seg[2] || seg[2] === 'Unknown') {
      return {
        ok: false,
        error: 'PATH_INCOMPLETE',
        message: `Path segment at index ${i} is incomplete or invalid: ${JSON.stringify(seg)}.`,
      };
    }
  }
  if (!selector.type || selector.type === 'Unknown') {
    return { ok: false, error: 'PATH_INCOMPLETE', message: 'Path target missing valid ControlType.' };
  }
  return { ok: true };
}

function locateInSnapshotNodes(nodes, selector) {
  if (!Array.isArray(nodes) || !selector) return [];
  const isPathMode = selector.selector_mode === 'path' || Array.isArray(selector.ancestor_path);
  return nodes.filter((n) => {
    if (selector.type && n.type !== selector.type) return false;
    if (selector.name !== undefined && selector.name !== null && n.name !== selector.name) return false;
    if (selector.automation_id !== undefined && selector.automation_id !== null && n.automation_id !== selector.automation_id) {
      return false;
    }
    if (isPathMode) {
      if (n.ancestor_path_completeness !== 'complete' || !Array.isArray(n.ancestor_path)) return false;
      if (JSON.stringify(n.ancestor_path) !== JSON.stringify(selector.ancestor_path)) return false;
    }
    return true;
  });
}

function resolveEffectWithParams(effect, params) {
  if (!effect || typeof effect !== 'object') return effect;
  if (effect.kind === 'composite') {
    return {
      ...effect,
      effects: (effect.effects || []).map((e) => resolveEffectWithParams(e, params)),
    };
  }
  if (isJsonFileEffect(effect)) {
    const out = { ...effect };
    if (effect.file_path_param && params?.[effect.file_path_param] !== undefined) {
      out.resolved_file_path = String(params[effect.file_path_param]);
    }
    if (Array.isArray(effect.json_assertions)) {
      out.json_assertions = effect.json_assertions.map((a) => {
        if (!a || typeof a !== 'object') return a;
        const copy = { ...a };
        if (a.expected_value_param && params?.[a.expected_value_param] !== undefined) {
          copy.expected_value = params[a.expected_value_param];
        } else if (a.equals_param && params?.[a.equals_param] !== undefined) {
          copy.equals = params[a.equals_param];
        } else if (a.value_param && params?.[a.value_param] !== undefined) {
          copy.value = params[a.value_param];
        }
        if (a.delta_param && params?.[a.delta_param] !== undefined) {
          copy.delta = Number(params[a.delta_param]);
        }
        return copy;
      });
    }
    return out;
  }
  if (effect.kind === 'file_readback') {
    const out = { ...effect };
    if (effect.file_path_param && params?.[effect.file_path_param] !== undefined) {
      out.resolved_file_path = String(params[effect.file_path_param]);
    }
    if (effect.expected_text_param && params?.[effect.expected_text_param] !== undefined) {
      out.expected_text = String(params[effect.expected_text_param]);
    }
    if (effect.contains_text_param && params?.[effect.contains_text_param] !== undefined) {
      out.contains_text = String(params[effect.contains_text_param]);
    }
    return out;
  }
  if (effect.kind === 'observation_state_delta') {
    const out = { ...effect };
    if (effect.expected_value_param && params?.[effect.expected_value_param] !== undefined) {
      out.expected_value = String(params[effect.expected_value_param]);
    }
    return out;
  }
  return effect;
}

function resolveBindingValue(binding, params, stepContext) {
  if (!binding || typeof binding !== 'object') return undefined;
  if (binding.kind === 'literal') return binding.value;
  if (binding.kind === 'param') return params?.[binding.param];
  if (binding.kind === 'step_output') return stepContext?.[binding.from_step]?.[binding.field || 'value'];
  return undefined;
}

function buildActArgsForSelector(actionName, selector, capture, { text = undefined, unit = undefined } = {}) {
  const actArgs = { action: actionName };
  if (text !== undefined && text !== null) {
    actArgs.text = String(text);
  }
  if (unit && (actionName === 'set_value' || actionName === 'type')) {
    actArgs.unit = unit;
  }
  const usePath = (selector?.selector_mode === 'path' || Array.isArray(selector?.ancestor_path)) && Array.isArray(selector?.ancestor_path);
  if (usePath) {
    actArgs.path = {
      segments: selector.ancestor_path,
      target: {
        type: selector.type,
        ...(selector.name !== undefined && selector.name !== null ? { name: selector.name } : {}),
        ...(selector.automation_id !== undefined && selector.automation_id !== null
          ? { automation_id: selector.automation_id }
          : {}),
      },
      completeness: 'complete',
      snapshot_generation: capture.snapshot_generation,
      collector_instance_id: capture.collector.instance_id,
      window_hwnd: capture.window.hwnd,
      capture_id: capture.capture_id,
    };
  } else {
    actArgs.target = {
      ...(selector?.type ? { type: selector.type } : {}),
      ...(selector?.name !== undefined && selector?.name !== null ? { name: selector.name } : {}),
      ...(selector?.automation_id ? { aid: selector.automation_id } : {}),
    };
  }
  return actArgs;
}

function checkCapabilityReady(node, expectStep) {
  if (expectStep.require_enabled !== false && node.enabled === false) {
    return { ok: false, error: 'ELEMENT_DISABLED', message: 'Target element is disabled.' };
  }
  const reqPat = expectStep.required_pattern;
  if (reqPat === 'ValuePattern' || reqPat === 'RangeValuePattern') {
    const stateTags = Array.isArray(node.state) ? node.state : [];
    if (stateTags.includes('readonly') || stateTags.includes('read_only')) {
      return { ok: false, error: 'CAPABILITY_UNSATISFIED', message: `Target is read-only; cannot satisfy ${reqPat}.` };
    }
  }
  if (reqPat === 'InvokePattern' && node.type && !['Button', 'MenuItem', 'Hyperlink', 'SplitButton', 'ListItem', 'TabItem'].includes(node.type)) {
    // Only reject if explicitly non-invocable read-only display type like Text/Image
    if (['Text', 'Image', 'Pane', 'Group'].includes(node.type)) {
      return { ok: false, error: 'CAPABILITY_UNSATISFIED', message: `ControlType '${node.type}' does not satisfy ${reqPat}.` };
    }
  }
  return { ok: true };
}

export async function executeVerifiedSkill(
  db,
  {
    dbPath,
    exePath,
    skillId,
    version = null,
    targetPid = null,
    targetTitleContains = null,
    applicationKey = null,
    claimId = null,
    actor = 'skill-runtime-runner',
    receiptDir = null,
    rawOutDir = null,
    rawPrefix = 'run',
    isDryRun = false,
    isReplay = false,
    replaySourceRunId = null,
    simulateInfraError = null,
    simulatePrecheckError = null,
    allowCandidate = false,
    params = {},
    settleMs = 250,
    nowUtc = new Date().toISOString(),
  }
) {
  if (!dbPath || !skillId) {
    throw new Error('RUN_SKILL_INVALID_ARGS: dbPath and skillId are required');
  }

  // 1. Product gate: loadSkillForExecution strictly blocks needs_revision / deprecated / refuted claims
  // (and blocks candidate unless allowCandidate === true).
  const loaded = loadSkillForExecution(db, { skillId, version, allowCandidate });
  const effectiveVersion = loaded.version;
  const ruleSpec = loaded.rule_spec;
  const effectiveClaimId =
    claimId || (loaded.claim_refs && loaded.claim_refs[0]?.claim_id) || null;
  const runId = makeRunId(rawPrefix.replace(/[^a-zA-Z0-9_]/g, '_'));
  const appKey = applicationKey || ruleSpec.application_key || 'orca-uia:skill-runtime';

  const saveRaw = (suffix, rawLine) => {
    if (!rawOutDir || !rawLine) return null;
    const p = path.join(rawOutDir, `${rawPrefix}-${suffix}.json`);
    writeText(p, rawLine + '\n');
    return p;
  };

  // Scope check before touching any live window
  if (applicationKey && ruleSpec.application_key && applicationKey !== ruleSpec.application_key) {
    return {
      ok: false,
      status: 'scope_mismatch_rejected',
      error: 'SCOPE_MISMATCH',
      message: `Requested applicationKey '${applicationKey}' does not match skill scope '${ruleSpec.application_key}'.`,
      receipt_kind: 'zero-action-rejected',
      zero_action: true,
      executed_action_count: 0,
      side_effect_occurred: false,
      blind_retry_attempted: false,
      auto_refuted: false,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: loaded.status,
    };
  }

  // Parameter validation before touching any live window
  const paramCheck = validateParameters(ruleSpec.parameters, params);
  if (!paramCheck.ok) {
    return {
      ok: false,
      status: 'invalid_params_rejected',
      error: paramCheck.error,
      message: paramCheck.message,
      receipt_kind: 'zero-action-rejected',
      zero_action: true,
      executed_action_count: 0,
      side_effect_occurred: false,
      blind_retry_attempted: false,
      auto_refuted: false,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: loaded.status,
    };
  }

  // Handle explicit replay mode (must NEVER trigger auto-refutation; logs replay failure and records replay rejection if verified)
  if (isReplay) {
    let sourceRun = null;
    if (replaySourceRunId) {
      sourceRun = db.prepare('SELECT * FROM skill_run WHERE run_id = ?').get(replaySourceRunId);
    } else {
      sourceRun = db
        .prepare(
          `SELECT * FROM skill_run
           WHERE skill_id = ? AND version = ?
           ORDER BY recorded_at DESC LIMIT 1`
        )
        .get(skillId, effectiveVersion);
    }
    if (!sourceRun) {
      return {
        ok: false,
        status: 'replay_blocked_no_source_run',
        receipt_kind: 'zero-action-rejected',
        zero_action: true,
        executed_action_count: 0,
        side_effect_occurred: false,
        blind_retry_attempted: false,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    const replayRec = recordSkillRun(db, {
      runId,
      skillId,
      version: effectiveVersion,
      runAt: nowUtc,
      dbPath,
      captureId: sourceRun.capture_id,
      postCaptureId: sourceRun.post_capture_id,
      envFingerprint: loaded.env_fingerprint,
      windowPid: sourceRun.window_pid,
      windowHwndDec: sourceRun.window_hwnd_dec,
      collectorInstanceId: sourceRun.collector_instance_id,
      actionRequestKey: sourceRun.action_request_key,
      actionStepIndex: sourceRun.action_step_index,
      isDryRun: false,
      isReplay: true,
      readbackOk: false,
      readbackEvidence: {
        trusted: false,
        reason: 'replay_run_not_eligible_for_auto_refutation',
        replayed_from_run_id: sourceRun.run_id,
      },
      runSucceeded: false,
      receiptPayload: { replay_of: sourceRun.run_id, run_id: runId },
      nowUtc,
    });

    let replayRefutationCheck = null;
    if (effectiveClaimId && sourceRun.action_request_key && Number.isInteger(sourceRun.action_step_index)) {
      replayRefutationCheck = verifyAndSubmitSkillRefutation(db, {
        skillId,
        skillVersion: effectiveVersion,
        claimId: effectiveClaimId,
        runId,
        captureId: sourceRun.capture_id,
        postCaptureId: sourceRun.post_capture_id,
        actionRequestKey: sourceRun.action_request_key,
        actionStepIndex: sourceRun.action_step_index,
        reason: 'Replay attempt evaluated by shared runtime verifier',
        triggerSource: 'runtime_auto',
        evidenceSource: 'local_sqlite_runtime',
        actor,
        nowUtc,
      });
    }

    const skillAfter = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, effectiveVersion);

    return {
      ok: false,
      status: 'replay_rejected_no_auto_refute',
      receipt_kind: 'zero-action-rejected',
      zero_action: true,
      executed_action_count: 0,
      side_effect_occurred: false,
      blind_retry_attempted: false,
      run_id: runId,
      recorded_run: replayRec,
      auto_refuted: false,
      replay_refutation_check: replayRefutationCheck,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: skillAfter.status,
    };
  }

  // Handle transient infrastructure/network/timeout error before touching live UIA
  if (simulateInfraError) {
    const latestCap = db
      .prepare('SELECT capture_id, window_pid, window_hwnd_dec, collector_instance_id FROM capture ORDER BY ingested_at DESC LIMIT 1')
      .get();
    let recordedRun = null;
    if (latestCap) {
      recordedRun = recordSkillRun(db, {
        runId,
        skillId,
        version: effectiveVersion,
        runAt: nowUtc,
        dbPath,
        captureId: latestCap.capture_id,
        postCaptureId: null,
        envFingerprint: loaded.env_fingerprint,
        windowPid: latestCap.window_pid || 0,
        windowHwndDec: latestCap.window_hwnd_dec || 0,
        collectorInstanceId: latestCap.collector_instance_id || 'infra_unavailable',
        isDryRun,
        isReplay: false,
        readbackOk: false,
        readbackEvidence: {
          trusted: false,
          reason: `transient_infra_error:${simulateInfraError}`,
        },
        runSucceeded: false,
        receiptPayload: { run_id: runId, infra_error: simulateInfraError },
        nowUtc,
      });
    }
    const skillAfter = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, effectiveVersion);
    return {
      ok: false,
      status: 'transient_infra_error',
      error: String(simulateInfraError),
      receipt_kind: 'zero-action-rejected',
      zero_action: true,
      executed_action_count: 0,
      side_effect_occurred: false,
      blind_retry_attempted: false,
      run_id: runId,
      recorded_run: recordedRun,
      auto_refuted: false,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: skillAfter.status,
    };
  }

  if (!exePath) {
    throw new Error('RUN_SKILL_INVALID_ARGS: exePath is required for live execution');
  }
  if (!targetPid && !targetTitleContains) {
    throw new Error('RUN_SKILL_INVALID_ARGS: targetPid or targetTitleContains is required');
  }

  const client = new McpClient(exePath);
  client.start();
  try {
    await client.initialize();
    const attachArgs = { preload_ms: 1200 };
    if (targetPid) attachArgs.pid = targetPid;
    if (targetTitleContains) attachArgs.title_contains = targetTitleContains;
    const attRes = await client.callTool('app_attach', attachArgs);
    saveRaw('attach', attRes.rawLine);
    if (attRes.isError) {
      return {
        ok: false,
        status: 'attach_failed',
        error: attRes.json?.error || 'ATTACH_FAILED',
        message: attRes.text,
        receipt_kind: 'zero-action-rejected',
        zero_action: true,
        executed_action_count: 0,
        side_effect_occurred: false,
        blind_retry_attempted: false,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    // 2. Pre-action full snapshot with include_ancestry=true
    const takeAndIngestSnapshot = async (tag, baselineCaptureId = null) => {
      const snap = await client.callTool('app_snapshot', {
        include_ancestry: true,
        interactive_only: false,
        max_nodes: 600,
      });
      const rawPath = saveRaw(tag, snap.rawLine);
      if (snap.isError) {
        return { ok: false, snap, rawPath, captureId: null, capture: null, nodes: [] };
      }
      const ing = ingestMcpResponse(db, {
        input: snap.rawLine,
        kind: 'capture',
        applicationKey: appKey,
        baselineCaptureId,
        pinned: true,
        receiptDir,
        nowUtc,
      });
      if (!ing.ok) {
        throw new Error(`SNAPSHOT_INGEST_FAILED(${tag}): ${JSON.stringify(ing)}`);
      }
      return {
        ok: true,
        snap,
        rawPath,
        ing,
        captureId: snap.structured.capture.capture_id,
        capture: snap.structured.capture,
        nodes: snap.structured.nodes || [],
      };
    };

    const preSnapInfo = await takeAndIngestSnapshot('pre-snapshot');
    if (!preSnapInfo.ok) {
      return {
        ok: false,
        status: 'pre_snapshot_failed',
        error: preSnapInfo.snap.json?.error || 'SNAPSHOT_FAILED',
        receipt_kind: 'zero-action-rejected',
        zero_action: true,
        executed_action_count: 0,
        side_effect_occurred: false,
        blind_retry_attempted: false,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    const preCap = preSnapInfo.capture;
    const preCaptureId = preSnapInfo.captureId;

    // If multi-step DSL is present, execute generic multi-step pipeline!
    if (Array.isArray(ruleSpec.steps) && ruleSpec.steps.length > 0) {
      return await executeMultiStepDsl({
        db,
        dbPath,
        client,
        loaded,
        ruleSpec,
        skillId,
        effectiveVersion,
        effectiveClaimId,
        appKey,
        runId,
        params,
        isDryRun,
        simulatePrecheckError,
        settleMs,
        nowUtc,
        actor,
        receiptDir,
        saveRaw,
        takeAndIngestSnapshot,
        initialSnapInfo: preSnapInfo,
      });
    }

    // Legacy single-step execution path (100% compatible with existing refute-accept.mjs!)
    if (isDryRun) {
      const dryRec = recordSkillRun(db, {
        runId,
        skillId,
        version: effectiveVersion,
        runAt: nowUtc,
        dbPath,
        captureId: preCaptureId,
        postCaptureId: null,
        envFingerprint: loaded.env_fingerprint,
        windowPid: preCap.window.pid,
        windowHwndDec: preCap.window.hwnd_dec,
        collectorInstanceId: preCap.collector.instance_id,
        isDryRun: true,
        isReplay: false,
        readbackOk: false,
        readbackEvidence: { trusted: false, reason: 'dry_run_no_action_executed' },
        runSucceeded: false,
        receiptPayload: { run_id: runId, dry_run: true, pre_capture_id: preCaptureId },
        nowUtc,
      });
      return {
        ok: true,
        status: 'dry_run_completed',
        receipt_kind: 'zero-action-rejected',
        zero_action: true,
        executed_action_count: 0,
        side_effect_occurred: false,
        blind_retry_attempted: false,
        run_id: runId,
        pre_capture_id: preCaptureId,
        recorded_run: dryRec,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    const actionName = ruleSpec.action || 'click';
    const actArgs = buildActArgsForSelector(
      actionName,
      { selector_mode: ruleSpec.selector_mode, ...ruleSpec.target },
      preCap,
      { text: params?.value ?? params?.text, unit: params?.unit }
    );

    const actRes = await client.callTool('app_act', actArgs);
    const actRawPath = saveRaw('action', actRes.rawLine);
    const actionReqKey = `act_${runId}`;
    const actIng = ingestMcpResponse(db, {
      input: actRes.rawLine,
      kind: 'action',
      requestKey: actionReqKey,
      applicationKey: appKey,
      receiptDir,
      nowUtc,
    });
    if (!actIng.ok) {
      throw new Error(`ACTION_INGEST_FAILED: ${JSON.stringify(actIng)}`);
    }

    if (actRes.isError || actRes.json?.ok !== true) {
      const errCode = actRes.json?.error || 'ACTION_FAILED';
      const failedRunRec = recordSkillRun(db, {
        runId,
        skillId,
        version: effectiveVersion,
        runAt: nowUtc,
        dbPath,
        captureId: preCaptureId,
        postCaptureId: null,
        envFingerprint: loaded.env_fingerprint,
        windowPid: preCap.window.pid,
        windowHwndDec: preCap.window.hwnd_dec,
        collectorInstanceId: preCap.collector.instance_id,
        actionRequestKey: actionReqKey,
        actionStepIndex: 1,
        isDryRun: false,
        isReplay: false,
        readbackOk: false,
        readbackEvidence: {
          trusted: false,
          reason: `action_or_location_failed:${errCode}`,
        },
        runSucceeded: false,
        receiptPayload: {
          run_id: runId,
          pre_capture_id: preCaptureId,
          action_request_key: actionReqKey,
          action_error: errCode,
        },
        nowUtc,
      });

      const skillAfter = db
        .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
        .get(skillId, effectiveVersion);

      return {
        ok: false,
        status: 'location_or_action_failed',
        error: errCode,
        receipt_kind: 'zero-action-rejected',
        zero_action: true,
        executed_action_count: 0,
        side_effect_occurred: false,
        blind_retry_attempted: false,
        run_id: runId,
        pre_capture_id: preCaptureId,
        action_request_key: actionReqKey,
        action_step_index: 1,
        raw_paths: { pre_snapshot: preSnapInfo.rawPath, action: actRawPath },
        recorded_run: failedRunRec,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: skillAfter.status,
      };
    }

    await sleep(settleMs);

    const postSnapInfo = await takeAndIngestSnapshot('post-snapshot', preCaptureId);
    if (!postSnapInfo.ok) {
      const failedRunRec = recordSkillRun(db, {
        runId,
        skillId,
        version: effectiveVersion,
        runAt: nowUtc,
        dbPath,
        captureId: preCaptureId,
        postCaptureId: null,
        envFingerprint: loaded.env_fingerprint,
        windowPid: preCap.window.pid,
        windowHwndDec: preCap.window.hwnd_dec,
        collectorInstanceId: preCap.collector.instance_id,
        actionRequestKey: actionReqKey,
        actionStepIndex: 1,
        isDryRun: false,
        isReplay: false,
        readbackOk: false,
        readbackEvidence: { trusted: false, reason: 'post_snapshot_failed' },
        runSucceeded: false,
        receiptPayload: { run_id: runId, pre_capture_id: preCaptureId, post_snapshot_error: postSnapInfo.snap.text },
        nowUtc,
      });
      return {
        ok: false,
        status: 'untrusted_readback_failed',
        receipt_kind: 'side-effect-with-failed-readback',
        zero_action: false,
        executed_action_count: 1,
        side_effect_occurred: true,
        blind_retry_attempted: false,
        run_id: runId,
        recorded_run: failedRunRec,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    const postCaptureId = postSnapInfo.captureId;
    const resolvedEffect = resolveEffectWithParams(ruleSpec.expected_effect, params);
    const beforeReadout = extractIndependentReadoutFromDb(db, preCaptureId, resolvedEffect);
    const afterReadout = extractIndependentReadoutFromDb(db, postCaptureId, resolvedEffect);
    const evalResult = evaluateSemanticEffect(beforeReadout, afterReadout, resolvedEffect, { params });

    const readbackEvidence = {
      source: 'sqlite_snapshot_observation',
      trusted: evalResult.trusted,
      satisfied: evalResult.satisfied,
      contradicted: evalResult.contradicted,
      reason: evalResult.reason,
      before: beforeReadout,
      after: afterReadout,
      deltas: evalResult.deltas,
      violations: evalResult.violations,
      params,
      resolved_expected_effect: resolvedEffect,
    };

    const runRec = recordSkillRun(db, {
      runId,
      skillId,
      version: effectiveVersion,
      runAt: nowUtc,
      dbPath,
      captureId: preCaptureId,
      postCaptureId,
      envFingerprint: loaded.env_fingerprint,
      windowPid: preCap.window.pid,
      windowHwndDec: preCap.window.hwnd_dec,
      collectorInstanceId: preCap.collector.instance_id,
      actionRequestKey: actionReqKey,
      actionStepIndex: 1,
      isDryRun: false,
      isReplay: false,
      readbackOk: evalResult.trusted && evalResult.satisfied,
      readbackEvidence,
      runSucceeded: evalResult.trusted && evalResult.satisfied,
      receiptPayload: {
        run_id: runId,
        pre_capture_id: preCaptureId,
        post_capture_id: postCaptureId,
        action_request_key: actionReqKey,
        action_raw_sha256: actIng.rawSha256,
        deltas: evalResult.deltas,
      },
      nowUtc,
    });

    if (!evalResult.trusted) {
      const skillAfter = db
        .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
        .get(skillId, effectiveVersion);
      return {
        ok: false,
        status: 'untrusted_readback_failed',
        receipt_kind: 'side-effect-with-failed-readback',
        zero_action: false,
        executed_action_count: 1,
        side_effect_occurred: true,
        blind_retry_attempted: false,
        run_id: runId,
        pre_capture_id: preCaptureId,
        post_capture_id: postCaptureId,
        action_request_key: actionReqKey,
        action_step_index: 1,
        readback: readbackEvidence,
        raw_paths: { pre_snapshot: preSnapInfo.rawPath, action: actRawPath, post_snapshot: postSnapInfo.rawPath },
        recorded_run: runRec,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: skillAfter.status,
      };
    }

    if (evalResult.satisfied) {
      return {
        ok: true,
        status: 'succeeded',
        receipt_kind: 'verified-success',
        zero_action: false,
        executed_action_count: 1,
        side_effect_occurred: true,
        blind_retry_attempted: false,
        run_id: runId,
        pre_capture_id: preCaptureId,
        post_capture_id: postCaptureId,
        action_request_key: actionReqKey,
        action_step_index: 1,
        readback: readbackEvidence,
        raw_paths: { pre_snapshot: preSnapInfo.rawPath, action: actRawPath, post_snapshot: postSnapInfo.rawPath },
        recorded_run: runRec,
        auto_refuted: false,
        skill_id: skillId,
        skill_version: effectiveVersion,
        skill_status: loaded.status,
      };
    }

    const refutation = verifyAndSubmitSkillRefutation(db, {
      skillId,
      skillVersion: effectiveVersion,
      claimId: effectiveClaimId,
      runId,
      captureId: preCaptureId,
      postCaptureId,
      actionRequestKey: actionReqKey,
      actionStepIndex: 1,
      evidenceHashes: {
        run_receipt_sha256: runRec.receiptSha256,
        capture_raw_response_sha256: preSnapInfo.ing.rawSha256,
        action_raw_response_sha256: actIng.rawSha256,
        post_capture_raw_response_sha256: postSnapInfo.ing.rawSha256,
      },
      reason: `Runtime automatic refutation: independent readback contradicted expected semantics (${JSON.stringify(evalResult.violations)})`,
      triggerSource: 'runtime_auto',
      evidenceSource: 'local_sqlite_runtime',
      actor,
      nowUtc,
    });

    const skillAfter = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, effectiveVersion);

    return {
      ok: false,
      status: refutation.accepted ? 'auto_refuted_needs_revision' : 'refutation_rejected',
      receipt_kind: 'side-effect-with-failed-readback',
      zero_action: false,
      executed_action_count: 1,
      side_effect_occurred: true,
      blind_retry_attempted: false,
      run_id: runId,
      pre_capture_id: preCaptureId,
      post_capture_id: postCaptureId,
      action_request_key: actionReqKey,
      action_step_index: 1,
      readback: readbackEvidence,
      raw_paths: { pre_snapshot: preSnapInfo.rawPath, action: actRawPath, post_snapshot: postSnapInfo.rawPath },
      recorded_run: runRec,
      auto_refuted: Boolean(refutation.accepted),
      refutation,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: skillAfter.status,
    };
  } finally {
    await client.close();
  }
}

async function executeMultiStepDsl({
  db,
  dbPath,
  client,
  loaded,
  ruleSpec,
  skillId,
  effectiveVersion,
  effectiveClaimId,
  appKey,
  runId,
  params,
  isDryRun,
  simulatePrecheckError,
  settleMs,
  nowUtc,
  actor,
  receiptDir,
  saveRaw,
  takeAndIngestSnapshot,
  initialSnapInfo,
}) {
  const firstSnapInfo = initialSnapInfo;
  let currentSnapInfo = initialSnapInfo;
  let needRefreshBeforeLocate = false;
  const locatedTargets = {};
  const stepContext = {};
  const stepReceipts = [];
  const sideEffectSteps = [];
  const stepPreExternalReadouts = {};

  // Build ordered per-action-step receipt records (all start as not_executed until executed)
  const actDslSteps = ruleSpec.steps.filter((s) => s.op === 'act');
  const actionStepRecords = actDslSteps.map((s, idx) => ({
    action_step_index: s.action_step_index || idx + 1,
    dsl_act_step_index: s.step_index,
    target_ref: s.target_ref,
    action: s.action,
    status: 'not_executed',
    executed: false,
    confirmed: false,
    side_effect_possible: false,
    blocked_reason: null,
    error_code: null,
    request_key: null,
    pre_capture_id: null,
    post_capture_id: null,
    before_readout: null,
    after_readout: null,
    deltas: null,
    violations: [],
    readback_trusted: null,
    readback_satisfied: null,
    readback_contradicted: null,
    readback_reason: null,
  }));
  const actionRecordByStepIdx = new Map(actionStepRecords.map((r) => [r.action_step_index, r]));
  const actionRecordByTargetRef = new Map(actionStepRecords.map((r) => [r.target_ref, r]));

  const findFollowingReadBackSteps = (actDslStepIndex) => {
    const pos = ruleSpec.steps.findIndex((s) => s.step_index === actDslStepIndex);
    if (pos < 0) return [];
    const out = [];
    for (let j = pos + 1; j < ruleSpec.steps.length; j++) {
      const s = ruleSpec.steps[j];
      if (s.op === 'act') break;
      if (s.op === 'read_back') out.push(s);
    }
    return out;
  };

  const finalizeRemainingNotExecuted = (failedDslStepIndex, failedActionStepIdx, errorCode, reason) => {
    const seenDslIndices = new Set(stepReceipts.map((r) => r.step_index));
    for (const st of ruleSpec.steps) {
      if (st.step_index > failedDslStepIndex && !seenDslIndices.has(st.step_index)) {
        stepReceipts.push({
          step_index: st.step_index,
          op: st.op,
          ...(st.target_ref ? { target_ref: st.target_ref } : {}),
          ...(st.action ? { action: st.action } : {}),
          ...(st.action_step_index ? { action_step_index: st.action_step_index } : {}),
          ok: false,
          executed: false,
          status: 'not_executed',
          error: 'BLOCKED_BY_PRIOR_STEP',
          blocked_by_step: failedDslStepIndex,
          blocked_by_action_step: failedActionStepIdx ?? null,
          blocked_reason: reason,
        });
      }
    }
    for (const rec of actionStepRecords) {
      if (rec.status === 'not_executed' && !rec.error_code) {
        rec.error_code = 'BLOCKED_BY_PRIOR_STEP';
        rec.blocked_reason = failedActionStepIdx
          ? `blocked_by_action_step_${failedActionStepIdx}:${errorCode}:${reason}`
          : `blocked_by_dsl_step_${failedDslStepIndex}:${errorCode}:${reason}`;
      }
    }
  };

  const buildConfirmedPriorEffects = () =>
    actionStepRecords
      .filter((r) => r.status === 'executed_confirmed')
      .map((r) => ({
        action_step_index: r.action_step_index,
        target_ref: r.target_ref,
        action: r.action,
        request_key: r.request_key,
        pre_capture_id: r.pre_capture_id,
        post_capture_id: r.post_capture_id,
        deltas: r.deltas,
        before_readout: r.before_readout,
        after_readout: r.after_readout,
      }));

  let lastActionReqKey = null;
  let lastActionStepIdx = null;
  let lastDslActionStepIdx = null;
  let lastActionPreSnap = initialSnapInfo;
  let lastActionPostSnap = null;
  let lastActionIng = null;

  const failZeroActionOnStep = (step, errorCode, message, extra = {}) => {
    const targetRec = step?.action_step_index
      ? actionRecordByStepIdx.get(step.action_step_index)
      : step?.target_ref
        ? actionRecordByTargetRef.get(step.target_ref)
        : null;
    if (targetRec && targetRec.status === 'not_executed') {
      targetRec.error_code = errorCode;
      targetRec.blocked_reason = message;
    }
    finalizeRemainingNotExecuted(
      step?.step_index ?? 0,
      targetRec?.action_step_index ?? null,
      errorCode,
      message
    );
    const confirmedPrior = buildConfirmedPriorEffects();
    const receiptKind = sideEffectSteps.length > 0 ? 'side-effect-with-failed-readback' : 'zero-action-rejected';
    const recordedRun = recordSkillRun(db, {
      runId,
      skillId,
      version: effectiveVersion,
      runAt: nowUtc,
      dbPath,
      captureId: initialSnapInfo.captureId,
      postCaptureId: lastActionPostSnap?.captureId || null,
      envFingerprint: loaded.env_fingerprint,
      windowPid: initialSnapInfo.capture.window.pid,
      windowHwndDec: initialSnapInfo.capture.window.hwnd_dec,
      collectorInstanceId: initialSnapInfo.capture.collector.instance_id,
      actionRequestKey: lastActionReqKey,
      actionStepIndex: lastActionStepIdx,
      isDryRun: false,
      isReplay: false,
      readbackOk: false,
      readbackEvidence: {
        trusted: false,
        reason: `precheck_or_location_failed:${errorCode}`,
        step_receipts: stepReceipts,
        action_step_receipts: actionStepRecords,
        confirmed_prior_effects: confirmedPrior,
        params,
      },
      runSucceeded: false,
      receiptPayload: {
        run_id: runId,
        failed_step: step?.step_index ?? null,
        error: errorCode,
        step_receipts: stepReceipts,
        action_step_receipts: actionStepRecords,
        confirmed_prior_effects: confirmedPrior,
      },
      nowUtc,
    });
    const skillAfter = db
      .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, effectiveVersion);
    return {
      ok: false,
      status: 'location_or_action_failed',
      error: errorCode,
      message,
      receipt_kind: receiptKind,
      zero_action: sideEffectSteps.length === 0,
      executed_action_count: sideEffectSteps.length,
      confirmed_action_count: confirmedPrior.length,
      not_executed_action_count: actionStepRecords.filter((r) => r.status === 'not_executed').length,
      side_effect_occurred: sideEffectSteps.length > 0,
      side_effect_steps: sideEffectSteps,
      blind_retry_attempted: false,
      run_id: runId,
      pre_capture_id: initialSnapInfo.captureId,
      post_capture_id: lastActionPostSnap?.captureId || null,
      step_receipts: stepReceipts,
      action_step_receipts: actionStepRecords,
      confirmed_prior_effects: confirmedPrior,
      recorded_run: recordedRun,
      auto_refuted: false,
      skill_id: skillId,
      skill_version: effectiveVersion,
      skill_status: skillAfter.status,
      ...extra,
    };
  };

  for (const step of ruleSpec.steps) {
    if (step.op === 'attach') {
      stepReceipts.push({
        step_index: step.step_index,
        op: 'attach',
        ok: true,
        window_hwnd: currentSnapInfo.capture.window.hwnd,
        window_pid: currentSnapInfo.capture.window.pid,
        snapshot_generation: currentSnapInfo.capture.snapshot_generation,
      });
      continue;
    }

    if (step.op === 'locate') {
      if (needRefreshBeforeLocate) {
        const refreshed = await takeAndIngestSnapshot(`step-${step.step_index}-pre-snapshot`, currentSnapInfo.captureId);
        if (!refreshed.ok) {
          stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'SNAPSHOT_FAILED', zero_action_for_step: true });
          return failZeroActionOnStep(step, 'SNAPSHOT_FAILED', 'Failed to refresh snapshot before locate step.');
        }
        currentSnapInfo = refreshed;
        needRefreshBeforeLocate = false;
      }

      if (simulatePrecheckError === 'stale_generation') {
        stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'STALE_ID', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'STALE_ID', 'Simulated stale snapshot_generation rejected before action.');
      }
      if (simulatePrecheckError === 'partial_path') {
        stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'PATH_INCOMPLETE', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'PATH_INCOMPLETE', 'Partial ancestor path rejected before action.');
      }

      if (step.selector?.selector_mode === 'path') {
        const pVal = validatePathSelectorSpec(step.selector);
        if (!pVal.ok) {
          stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: pVal.error, zero_action_for_step: true });
          return failZeroActionOnStep(step, pVal.error, pVal.message);
        }
      }

      if (!Number.isInteger(currentSnapInfo.capture.snapshot_generation) || currentSnapInfo.capture.snapshot_generation <= 0) {
        stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'STALE_ID', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'STALE_ID', 'Missing positive snapshot_generation.');
      }

      const matches = locateInSnapshotNodes(currentSnapInfo.nodes, step.selector);
      if (matches.length === 0) {
        stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'NOT_FOUND', candidate_count: 0, zero_action_for_step: true });
        return failZeroActionOnStep(step, 'NOT_FOUND', `Zero matches for target '${step.target_ref}' in live snapshot.`);
      }
      if (matches.length !== 1) {
        stepReceipts.push({ step_index: step.step_index, op: 'locate', ok: false, error: 'AMBIGUOUS_MATCH', candidate_count: matches.length, zero_action_for_step: true });
        return failZeroActionOnStep(step, 'AMBIGUOUS_MATCH', `Expected unique match (candidate_count===1) for '${step.target_ref}', found ${matches.length}.`, { candidate_count: matches.length });
      }

      const matchedNode = matches[0];
      locatedTargets[step.target_ref] = {
        node: matchedNode,
        snapInfo: currentSnapInfo,
        selector: step.selector,
      };
      stepReceipts.push({
        step_index: step.step_index,
        op: 'locate',
        ok: true,
        target_ref: step.target_ref,
        candidate_count: 1,
        snapshot_generation: currentSnapInfo.capture.snapshot_generation,
        capture_id: currentSnapInfo.captureId,
      });
      continue;
    }

    if (step.op === 'expect') {
      const loc = locatedTargets[step.target_ref];
      if (!loc) {
        stepReceipts.push({ step_index: step.step_index, op: 'expect', ok: false, error: 'TARGET_NOT_LOCATED', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'TARGET_NOT_LOCATED', `Target '${step.target_ref}' not located before expect.`);
      }
      if (simulatePrecheckError === 'capability_mismatch') {
        stepReceipts.push({ step_index: step.step_index, op: 'expect', ok: false, error: 'CAPABILITY_UNSATISFIED', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'CAPABILITY_UNSATISFIED', 'Precondition capability check failed before action.');
      }
      const capCheck = checkCapabilityReady(loc.node, step);
      if (!capCheck.ok) {
        stepReceipts.push({ step_index: step.step_index, op: 'expect', ok: false, error: capCheck.error, zero_action_for_step: true });
        return failZeroActionOnStep(step, capCheck.error, capCheck.message);
      }
      stepReceipts.push({
        step_index: step.step_index,
        op: 'expect',
        ok: true,
        target_ref: step.target_ref,
        required_pattern: step.required_pattern || null,
      });
      continue;
    }

    if (step.op === 'act') {
      const actStepIdx = step.action_step_index || sideEffectSteps.length + 1;
      const actRec = actionRecordByStepIdx.get(actStepIdx) || null;
      if (isDryRun) {
        if (actRec) {
          actRec.error_code = 'DRY_RUN';
          actRec.blocked_reason = 'dry_run_no_action_executed';
        }
        finalizeRemainingNotExecuted(step.step_index, actStepIdx, 'DRY_RUN', 'dry_run_no_action_executed');
        const dryRec = recordSkillRun(db, {
          runId,
          skillId,
          version: effectiveVersion,
          runAt: nowUtc,
          dbPath,
          captureId: initialSnapInfo.captureId,
          postCaptureId: null,
          envFingerprint: loaded.env_fingerprint,
          windowPid: initialSnapInfo.capture.window.pid,
          windowHwndDec: initialSnapInfo.capture.window.hwnd_dec,
          collectorInstanceId: initialSnapInfo.capture.collector.instance_id,
          isDryRun: true,
          isReplay: false,
          readbackOk: false,
          readbackEvidence: {
            trusted: false,
            reason: 'dry_run_no_action_executed',
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
          },
          runSucceeded: false,
          receiptPayload: {
            run_id: runId,
            dry_run: true,
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
          },
          nowUtc,
        });
        return {
          ok: true,
          status: 'dry_run_completed',
          receipt_kind: 'zero-action-rejected',
          zero_action: true,
          executed_action_count: 0,
          confirmed_action_count: 0,
          not_executed_action_count: actionStepRecords.length,
          side_effect_occurred: false,
          blind_retry_attempted: false,
          run_id: runId,
          pre_capture_id: initialSnapInfo.captureId,
          step_receipts: stepReceipts,
          action_step_receipts: actionStepRecords,
          confirmed_prior_effects: [],
          recorded_run: dryRec,
          auto_refuted: false,
          skill_id: skillId,
          skill_version: effectiveVersion,
          skill_status: loaded.status,
        };
      }

      const loc = locatedTargets[step.target_ref];
      if (!loc || loc.snapInfo.captureId !== currentSnapInfo.captureId) {
        stepReceipts.push({ step_index: step.step_index, op: 'act', ok: false, error: 'STALE_ID', zero_action_for_step: true });
        return failZeroActionOnStep(step, 'STALE_ID', `Pre-action snapshot for '${step.target_ref}' is missing or stale.`);
      }

      const resolvedText = step.input_binding ? resolveBindingValue(step.input_binding, params, stepContext) : undefined;
      const actArgs = buildActArgsForSelector(
        step.action,
        { selector_mode: step.selector_mode || 'path', ...step.selector },
        currentSnapInfo.capture,
        { text: resolvedText, unit: step.input_binding?.unit }
      );

      // Capture independent pre-action readouts IMMEDIATELY BEFORE this step's real app_act!
      const followingReadBacks = findFollowingReadBackSteps(step.step_index);
      for (const rbStep of followingReadBacks) {
        if (rbStep.expected_effect) {
          const resolvedEff = resolveEffectWithParams(rbStep.expected_effect, params);
          stepPreExternalReadouts[rbStep.step_index] = extractIndependentReadoutFromDb(
            db,
            currentSnapInfo.captureId,
            resolvedEff,
            { stepIndex: actStepIdx, phase: 'pre' }
          );
        }
      }

      const reqKey = `act_${runId}_s${actStepIdx}`;
      const actRes = await client.callTool('app_act', actArgs);
      saveRaw(`step-${actStepIdx}-action`, actRes.rawLine);

      const actIng = ingestMcpResponse(db, {
        input: actRes.rawLine,
        kind: 'action',
        requestKey: reqKey,
        applicationKey: appKey,
        receiptDir,
        nowUtc,
      });
      if (!actIng.ok) {
        throw new Error(`ACTION_INGEST_FAILED(step=${actStepIdx}): ${JSON.stringify(actIng)}`);
      }

      lastActionReqKey = reqKey;
      lastActionStepIdx = actIng.steps?.[0]?.stepIndex ?? 1;
      lastDslActionStepIdx = actStepIdx;
      lastActionPreSnap = currentSnapInfo;
      lastActionIng = actIng;

      if (actRes.isError || actRes.json?.ok !== true) {
        const errCode = actRes.json?.error || 'ACTION_FAILED';
        stepReceipts.push({
          step_index: step.step_index,
          op: 'act',
          action: step.action,
          ok: false,
          error: errCode,
          request_key: reqKey,
          zero_action_for_step: true,
        });
        return failZeroActionOnStep(step, errCode, actRes.json?.message || `app_act failed with ${errCode}`);
      }

      sideEffectSteps.push({
        step_index: step.step_index,
        action_step_index: actStepIdx,
        action: step.action,
        request_key: reqKey,
        used: actRes.json?.used || null,
        readback: actRes.json?.readback || null,
      });
      stepContext[`step_${actStepIdx}`] = {
        value: actRes.json?.state?.value ?? resolvedText ?? null,
        applied: actRes.json?.applied ?? null,
      };
      if (actRec) {
        actRec.executed = true;
        actRec.side_effect_possible = true;
        actRec.request_key = reqKey;
        actRec.pre_capture_id = lastActionPreSnap.captureId;
        if (followingReadBacks.length > 0 && stepPreExternalReadouts[followingReadBacks[0].step_index]) {
          actRec.before_readout = stepPreExternalReadouts[followingReadBacks[0].step_index];
        }
      }

      await sleep(settleMs);
      const postSnapInfo = await takeAndIngestSnapshot(`step-${actStepIdx}-post-snapshot`, currentSnapInfo.captureId);
      if (!postSnapInfo.ok) {
        stepReceipts.push({
          step_index: step.step_index,
          op: 'act',
          action: step.action,
          ok: true,
          side_effect_occurred: true,
          post_snapshot_failed: true,
        });
        if (actRec) {
          actRec.status = 'executed_unknown_effect';
          actRec.confirmed = false;
          actRec.error_code = 'POST_SNAPSHOT_FAILED';
          actRec.blocked_reason = 'post_snapshot_failed';
          actRec.readback_trusted = false;
          actRec.readback_reason = 'post_snapshot_failed';
        }
        finalizeRemainingNotExecuted(step.step_index, actStepIdx, 'POST_SNAPSHOT_FAILED', 'post_snapshot_failed');
        const confirmedPrior = buildConfirmedPriorEffects();
        const failedRunRec = recordSkillRun(db, {
          runId,
          skillId,
          version: effectiveVersion,
          runAt: nowUtc,
          dbPath,
          captureId: initialSnapInfo.captureId,
          postCaptureId: null,
          envFingerprint: loaded.env_fingerprint,
          windowPid: initialSnapInfo.capture.window.pid,
          windowHwndDec: initialSnapInfo.capture.window.hwnd_dec,
          collectorInstanceId: initialSnapInfo.capture.collector.instance_id,
          actionRequestKey: reqKey,
          actionStepIndex: actStepIdx,
          isDryRun: false,
          isReplay: false,
          readbackOk: false,
          readbackEvidence: {
            trusted: false,
            reason: 'post_snapshot_failed',
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
            confirmed_prior_effects: confirmedPrior,
          },
          runSucceeded: false,
          receiptPayload: {
            run_id: runId,
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
            confirmed_prior_effects: confirmedPrior,
          },
          nowUtc,
        });
        return {
          ok: false,
          status: 'untrusted_readback_failed',
          error: 'POST_SNAPSHOT_FAILED',
          receipt_kind: 'side-effect-with-failed-readback',
          zero_action: false,
          executed_action_count: sideEffectSteps.length,
          confirmed_action_count: confirmedPrior.length,
          not_executed_action_count: actionStepRecords.filter((r) => r.status === 'not_executed').length,
          side_effect_occurred: true,
          side_effect_steps: sideEffectSteps,
          blind_retry_attempted: false,
          run_id: runId,
          step_receipts: stepReceipts,
          action_step_receipts: actionStepRecords,
          confirmed_prior_effects: confirmedPrior,
          recorded_run: failedRunRec,
          auto_refuted: false,
          skill_id: skillId,
          skill_version: effectiveVersion,
          skill_status: loaded.status,
        };
      }

      lastActionPostSnap = postSnapInfo;
      currentSnapInfo = postSnapInfo;
      needRefreshBeforeLocate = false; // postSnapInfo IS already fresh!
      if (actRec) {
        actRec.post_capture_id = postSnapInfo.captureId;
        if (followingReadBacks.length === 0) {
          actRec.status = 'executed_confirmed';
          actRec.confirmed = true;
          actRec.readback_trusted = true;
          actRec.readback_satisfied = true;
          actRec.readback_contradicted = false;
        }
      }
      stepReceipts.push({
        step_index: step.step_index,
        op: 'act',
        action: step.action,
        ok: true,
        request_key: reqKey,
        action_step_index: actStepIdx,
        used: actRes.json?.used || null,
        candidate_count: actRes.json?.resolved?.candidate_count ?? null,
        pre_capture_id: lastActionPreSnap.captureId,
        post_capture_id: postSnapInfo.captureId,
      });
      continue;
    }

    if (step.op === 'read_back') {
      const resolvedEffect = resolveEffectWithParams(step.expected_effect, params);
      const actRec = actionRecordByStepIdx.get(lastDslActionStepIdx) || null;
      const beforeRb =
        stepPreExternalReadouts[step.step_index] ??
        extractIndependentReadoutFromDb(db, lastActionPreSnap.captureId, resolvedEffect, {
          stepIndex: lastDslActionStepIdx,
          phase: 'pre',
        });
      const afterRb = extractIndependentReadoutFromDb(db, currentSnapInfo.captureId, resolvedEffect, {
        stepIndex: lastDslActionStepIdx,
        phase: 'post',
      });
      const evalResult = evaluateSemanticEffect(beforeRb, afterRb, resolvedEffect, { params });

      if (actRec) {
        actRec.before_readout = beforeRb;
        actRec.after_readout = afterRb;
        actRec.deltas = evalResult.deltas;
        actRec.violations = evalResult.violations;
        actRec.readback_trusted = evalResult.trusted;
        actRec.readback_satisfied = evalResult.satisfied;
        actRec.readback_contradicted = evalResult.contradicted;
        actRec.readback_reason = evalResult.reason;
        if (evalResult.trusted && evalResult.satisfied) {
          actRec.status = 'executed_confirmed';
          actRec.confirmed = true;
          actRec.error_code = null;
          actRec.blocked_reason = null;
        } else if (!evalResult.trusted) {
          actRec.status = 'executed_unknown_effect';
          actRec.confirmed = false;
          actRec.error_code = 'UNTRUSTED_READBACK';
          actRec.blocked_reason = evalResult.reason;
        } else {
          actRec.status = 'executed_observed_deviation';
          actRec.confirmed = false;
          actRec.error_code = 'SEMANTIC_CONTRADICTION';
          actRec.blocked_reason = evalResult.reason;
        }
      }

      stepReceipts.push({
        step_index: step.step_index,
        op: 'read_back',
        action_step_index: lastDslActionStepIdx,
        pre_capture_id: lastActionPreSnap.captureId,
        post_capture_id: currentSnapInfo.captureId,
        trusted: evalResult.trusted,
        satisfied: evalResult.satisfied,
        contradicted: evalResult.contradicted,
        reason: evalResult.reason,
        deltas: evalResult.deltas,
        violations: evalResult.violations,
      });

      if (!evalResult.trusted || !evalResult.satisfied) {
        const failErrCode = !evalResult.trusted ? 'UNTRUSTED_READBACK' : 'SEMANTIC_CONTRADICTION';
        finalizeRemainingNotExecuted(step.step_index, lastDslActionStepIdx, failErrCode, evalResult.reason);
        const confirmedPrior = buildConfirmedPriorEffects();
        const readbackEvidence = {
          source: 'multi_step_independent_readback',
          trusted: evalResult.trusted,
          satisfied: evalResult.satisfied,
          contradicted: evalResult.contradicted,
          reason: evalResult.reason,
          before: beforeRb,
          after: afterRb,
          deltas: evalResult.deltas,
          violations: evalResult.violations,
          params,
          dsl_action_step_index: lastDslActionStepIdx,
          resolved_expected_effect: resolvedEffect,
          step_receipts: stepReceipts,
          action_step_receipts: actionStepRecords,
          confirmed_prior_effects: confirmedPrior,
        };
        const runRec = recordSkillRun(db, {
          runId,
          skillId,
          version: effectiveVersion,
          runAt: nowUtc,
          dbPath,
          captureId: lastActionPreSnap.captureId,
          postCaptureId: currentSnapInfo.captureId,
          envFingerprint: loaded.env_fingerprint,
          windowPid: initialSnapInfo.capture.window.pid,
          windowHwndDec: initialSnapInfo.capture.window.hwnd_dec,
          collectorInstanceId: initialSnapInfo.capture.collector.instance_id,
          actionRequestKey: lastActionReqKey,
          actionStepIndex: lastActionStepIdx,
          isDryRun: false,
          isReplay: false,
          readbackOk: false,
          readbackEvidence,
          runSucceeded: false,
          receiptPayload: {
            run_id: runId,
            receipt_kind: 'side-effect-with-failed-readback',
            side_effect_occurred: true,
            blind_retry_attempted: false,
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
            confirmed_prior_effects: confirmedPrior,
          },
          nowUtc,
        });

        if (!evalResult.trusted) {
          const skillAfter = db
            .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
            .get(skillId, effectiveVersion);
          return {
            ok: false,
            status: 'untrusted_readback_failed',
            error: 'UNTRUSTED_READBACK',
            receipt_kind: 'side-effect-with-failed-readback',
            zero_action: false,
            executed_action_count: sideEffectSteps.length,
            confirmed_action_count: confirmedPrior.length,
            not_executed_action_count: actionStepRecords.filter((r) => r.status === 'not_executed').length,
            side_effect_occurred: true,
            side_effect_steps: sideEffectSteps,
            blind_retry_attempted: false,
            run_id: runId,
            pre_capture_id: lastActionPreSnap.captureId,
            post_capture_id: currentSnapInfo.captureId,
            action_request_key: lastActionReqKey,
            action_step_index: lastActionStepIdx,
            readback: readbackEvidence,
            step_receipts: stepReceipts,
            action_step_receipts: actionStepRecords,
            confirmed_prior_effects: confirmedPrior,
            recorded_run: runRec,
            auto_refuted: false,
            skill_id: skillId,
            skill_version: effectiveVersion,
            skill_status: skillAfter.status,
          };
        }

        // Trusted readback contradicted expected semantics -> auto-refute via shared verifier!
        const refutation = verifyAndSubmitSkillRefutation(db, {
          skillId,
          skillVersion: effectiveVersion,
          claimId: effectiveClaimId,
          runId,
          captureId: lastActionPreSnap.captureId,
          postCaptureId: currentSnapInfo.captureId,
          actionRequestKey: lastActionReqKey,
          actionStepIndex: lastActionStepIdx,
          evidenceHashes: {
            run_receipt_sha256: runRec.receiptSha256,
            capture_raw_response_sha256: lastActionPreSnap.ing.rawSha256,
            action_raw_response_sha256: lastActionIng.rawSha256,
            post_capture_raw_response_sha256: currentSnapInfo.ing.rawSha256,
          },
          reason: `Runtime automatic refutation: multi-step readback contradicted expected semantics (${JSON.stringify(evalResult.violations)})`,
          triggerSource: 'runtime_auto',
          evidenceSource: 'local_sqlite_runtime',
          actor,
          nowUtc,
        });
        const skillAfter = db
          .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
          .get(skillId, effectiveVersion);
        return {
          ok: false,
          status: refutation.accepted ? 'auto_refuted_needs_revision' : 'refutation_rejected',
          error: 'SEMANTIC_CONTRADICTION',
          receipt_kind: 'side-effect-with-failed-readback',
          zero_action: false,
          executed_action_count: sideEffectSteps.length,
          confirmed_action_count: confirmedPrior.length,
          not_executed_action_count: actionStepRecords.filter((r) => r.status === 'not_executed').length,
          side_effect_occurred: true,
          side_effect_steps: sideEffectSteps,
          blind_retry_attempted: false,
          run_id: runId,
          pre_capture_id: lastActionPreSnap.captureId,
          post_capture_id: currentSnapInfo.captureId,
          action_request_key: lastActionReqKey,
          action_step_index: lastActionStepIdx,
          readback: readbackEvidence,
          step_receipts: stepReceipts,
          action_step_receipts: actionStepRecords,
          confirmed_prior_effects: confirmedPrior,
          recorded_run: runRec,
          auto_refuted: Boolean(refutation.accepted),
          refutation,
          skill_id: skillId,
          skill_version: effectiveVersion,
          skill_status: skillAfter.status,
        };
      }
    }
  }

  // All DSL steps succeeded and verified!
  const confirmedPrior = buildConfirmedPriorEffects();
  const finalReadbackStep = [...stepReceipts].reverse().find((r) => r.op === 'read_back');
  const readbackEvidence = {
    source: 'multi_step_independent_readback',
    trusted: true,
    satisfied: true,
    contradicted: false,
    deltas: finalReadbackStep?.deltas ?? null,
    params,
    dsl_action_step_index: lastDslActionStepIdx,
    step_receipts: stepReceipts,
    action_step_receipts: actionStepRecords,
    confirmed_prior_effects: confirmedPrior,
  };
  const runRec = recordSkillRun(db, {
    runId,
    skillId,
    version: effectiveVersion,
    runAt: nowUtc,
    dbPath,
    captureId: lastActionPreSnap.captureId,
    postCaptureId: currentSnapInfo.captureId,
    envFingerprint: loaded.env_fingerprint,
    windowPid: initialSnapInfo.capture.window.pid,
    windowHwndDec: initialSnapInfo.capture.window.hwnd_dec,
    collectorInstanceId: initialSnapInfo.capture.collector.instance_id,
    actionRequestKey: lastActionReqKey,
    actionStepIndex: lastActionStepIdx,
    isDryRun: false,
    isReplay: false,
    readbackOk: true,
    readbackEvidence,
    runSucceeded: true,
    receiptPayload: {
      run_id: runId,
      receipt_kind: 'verified-success',
      executed_action_count: sideEffectSteps.length,
      step_receipts: stepReceipts,
      action_step_receipts: actionStepRecords,
      confirmed_prior_effects: confirmedPrior,
    },
    nowUtc,
  });

  return {
    ok: true,
    status: 'succeeded',
    receipt_kind: 'verified-success',
    zero_action: false,
    executed_action_count: sideEffectSteps.length,
    confirmed_action_count: confirmedPrior.length,
    not_executed_action_count: 0,
    side_effect_occurred: true,
    side_effect_steps: sideEffectSteps,
    blind_retry_attempted: false,
    run_id: runId,
    pre_capture_id: initialSnapInfo.captureId,
    post_capture_id: currentSnapInfo.captureId,
    action_request_key: lastActionReqKey,
    action_step_index: lastActionStepIdx,
    readback: readbackEvidence,
    step_receipts: stepReceipts,
    action_step_receipts: actionStepRecords,
    confirmed_prior_effects: confirmedPrior,
    recorded_run: runRec,
    auto_refuted: false,
    skill_id: skillId,
    skill_version: effectiveVersion,
    skill_status: loaded.status,
  };
}
