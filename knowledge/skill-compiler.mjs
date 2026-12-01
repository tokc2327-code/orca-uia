import path from 'node:path';
import {
  evaluateSemanticEffect,
  extractIndependentReadoutFromDb,
  isJsonFileEffect,
  isRealCollectorCapture,
  parseJsonFileReadout,
} from './refutation.mjs';
import {
  canonicalizeValue,
  computeCanonicalDigest,
  deriveRevisedSkillCandidate,
  registerCandidateSkill,
} from './skill-registry.mjs';

export const GENERIC_SKILL_DSL_VERSION = 'orca-uia-skill-dsl-v1';
export const GENERIC_SKILL_SCHEMA_VERSION = 'orca-uia-generic-skill-v1';

function compileError(code, message, details = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.details = details;
  return err;
}

function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeSelectorFromEvidence(resolved, preObservation) {
  const type = resolved?.control_type || preObservation?.control_type || null;
  if (!type) {
    throw compileError('COMPILE_INSUFFICIENT_SELECTOR', 'Target observation/resolved metadata is missing control_type.');
  }

  const name =
    resolved?.name !== undefined
      ? resolved.name
      : preObservation?.name !== undefined
        ? preObservation.name
        : null;
  const automationId =
    resolved?.automation_id || preObservation?.automation_id || null;

  const ancCompleteness =
    resolved?.ancestor_path_completeness || preObservation?.ancestor_path_completeness || 'unknown';
  let ancestorPath = null;
  if (Array.isArray(resolved?.ancestor_path)) {
    ancestorPath = resolved.ancestor_path;
  } else if (preObservation?.ancestor_path_json) {
    ancestorPath = safeJsonParse(preObservation.ancestor_path_json, null);
  }

  const usedPathBasis = String(resolved?.match_basis || '').startsWith('path_selector');
  if (usedPathBasis && ancCompleteness !== 'complete') {
    throw compileError(
      'COMPILE_INCOMPLETE_PATH',
      `Action used path selector but ancestor_path_completeness is '${ancCompleteness}'.`,
      { match_basis: resolved?.match_basis, completeness: ancCompleteness }
    );
  }

  if (ancCompleteness === 'complete' && Array.isArray(ancestorPath)) {
    return {
      selector_mode: 'path',
      target: {
        type,
        ...(name !== null && name !== undefined ? { name } : {}),
        ...(automationId ? { automation_id: automationId } : {}),
        ancestor_path: ancestorPath,
        completeness: 'complete',
      },
    };
  }

  if (ancCompleteness === 'partial') {
    throw compileError(
      'COMPILE_INCOMPLETE_PATH',
      'Target observation has partial ancestor_path_completeness; partial paths are rejected.',
      { type, name, automation_id: automationId }
    );
  }

  if (automationId) {
    return {
      selector_mode: 'automation_id_type',
      target: {
        type,
        automation_id: automationId,
        ...(name !== null && name !== undefined ? { name } : {}),
      },
    };
  }

  throw compileError(
    'COMPILE_INSUFFICIENT_SELECTOR',
    'Target lacks both a complete ancestor_path and a stable automation_id.',
    { type, name, ancCompleteness }
  );
}

function requiredPatternForStep(actionName, usedStr) {
  const u = String(usedStr || '').toLowerCase();
  if (u === 'invoke' || actionName === 'invoke') return 'InvokePattern';
  if (u === 'range_value') return 'RangeValuePattern';
  if (u === 'value' || u === 'value_append' || actionName === 'set_value' || actionName === 'type') {
    return 'ValuePattern';
  }
  if (u === 'toggle' || actionName === 'toggle') return 'TogglePattern';
  if (u === 'selection') return 'SelectionItemPattern';
  if (u === 'expand') return 'ExpandCollapsePattern';
  return null;
}

function stripEnvironmentFieldsFromEffect(effect, { filePathParam = 'output_file_path', valueParamMap = {} } = {}) {
  if (!effect || typeof effect !== 'object') return null;
  if (effect.kind === 'composite') {
    return {
      kind: 'composite',
      effects: (effect.effects || []).map((e) =>
        stripEnvironmentFieldsFromEffect(e, { filePathParam, valueParamMap })
      ),
    };
  }
  if (isJsonFileEffect(effect)) {
    const assertions = (effect.json_assertions || []).map((a) => {
      const item = { path: String(a.path) };
      if (a.op) item.op = a.op;
      if (a.expected_value_param) {
        item.expected_value_param = a.expected_value_param;
      } else if (a.equals_param) {
        item.equals_param = a.equals_param;
      } else if (a.value_param) {
        item.value_param = a.value_param;
      } else if ('equals' in a) {
        const matchedParam = valueParamMap[String(a.equals)];
        if (matchedParam) item.expected_value_param = matchedParam;
        else item.equals = a.equals;
      } else if ('expected_value' in a) {
        const matchedParam = valueParamMap[String(a.expected_value)];
        if (matchedParam) item.expected_value_param = matchedParam;
        else item.expected_value = a.expected_value;
      } else if ('value' in a) {
        const matchedParam = valueParamMap[String(a.value)];
        if (matchedParam) item.expected_value_param = matchedParam;
        else item.value = a.value;
      }
      if (a.delta_param) item.delta_param = a.delta_param;
      else if (a.delta !== undefined) item.delta = a.delta;
      if (a.unchanged === true) item.unchanged = true;
      if (a.require_changed === true) item.require_changed = true;
      if (a.allow_missing === true) item.allow_missing = true;
      if (a.allow_missing_before === true) item.allow_missing_before = true;
      return canonicalizeValue(item);
    });
    return {
      kind: effect.kind,
      file_path_param: effect.file_path_param || filePathParam,
      json_assertions: assertions,
      missing_is_untrusted: effect.missing_is_untrusted !== false,
    };
  }
  if (effect.kind === 'file_readback') {
    const out = {
      kind: 'file_readback',
      file_path_param: effect.file_path_param || filePathParam,
    };
    if (effect.expected_text_param) {
      out.expected_text_param = effect.expected_text_param;
    } else if (effect.expected_text !== undefined) {
      const matchedParam = valueParamMap[String(effect.expected_text)];
      if (matchedParam) out.expected_text_param = matchedParam;
      else out.expected_text = effect.expected_text;
    }
    if (effect.contains_text_param) {
      out.contains_text_param = effect.contains_text_param;
    } else if (effect.contains_text !== undefined) {
      const matchedParam = valueParamMap[String(effect.contains_text)];
      if (matchedParam) out.contains_text_param = matchedParam;
      else out.contains_text = effect.contains_text;
    }
    if (Number.isInteger(effect.min_bytes)) out.min_bytes = effect.min_bytes;
    if (effect.require_sha256_changed === true) out.require_sha256_changed = true;
    if (effect.missing_is_untrusted === true) out.missing_is_untrusted = true;
    return out;
  }
  if (effect.kind === 'observation_state_delta') {
    const out = {
      kind: 'observation_state_delta',
      target: canonicalizeValue(effect.target),
      field: effect.field || 'value',
    };
    if (effect.expected_value_param) {
      out.expected_value_param = effect.expected_value_param;
    } else if (effect.expected_value !== undefined) {
      const matchedParam = valueParamMap[String(effect.expected_value)];
      if (matchedParam) out.expected_value_param = matchedParam;
      else out.expected_value = effect.expected_value;
    }
    if (effect.require_changed === true) out.require_changed = true;
    if (Array.isArray(effect.distractor_targets)) {
      out.distractor_targets = effect.distractor_targets.map((d) => canonicalizeValue(d));
    }
    return out;
  }
  if (effect.kind === 'snapshot_readout_kv_delta') {
    return {
      kind: 'snapshot_readout_kv_delta',
      ...(effect.readout_aid ? { readout_aid: effect.readout_aid } : {}),
      ...(effect.readout_prefix ? { readout_prefix: effect.readout_prefix } : {}),
      expected_deltas: canonicalizeValue(effect.expected_deltas || {}),
      forbidden_nonzero_deltas: [...(effect.forbidden_nonzero_deltas || [])].sort(),
    };
  }
  return canonicalizeValue(effect);
}

function parseKvCandidatesFromName(name) {
  if (typeof name !== 'string') return null;
  const m = /^([A-Za-z0-9_.-]+:)(.+)$/.exec(name.trim());
  if (!m) return null;
  const prefix = m[1];
  const body = m[2].trim();
  if (!body || /MASKED|UNTRUSTED|UNREADABLE|UNKNOWN/i.test(body)) return null;
  const parts = body.split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const values = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!/^-?\d+$/.test(v)) return null;
    values[k] = Number(v);
  }
  return { prefix, values };
}

function inferEffectFromCaptures(db, preCaptureId, postCaptureId, resolvedTarget, actionStep, rawStep) {
  const preObs = db
    .prepare(
      `SELECT ordinal, name, automation_id, control_type, enabled, unreadable, state_json, ancestor_path_json, ancestor_path_completeness
       FROM observation WHERE capture_id = ? AND source_kind = 'snapshot_node' ORDER BY ordinal ASC`
    )
    .all(preCaptureId);
  const postObs = db
    .prepare(
      `SELECT ordinal, name, automation_id, control_type, enabled, unreadable, state_json, ancestor_path_json, ancestor_path_completeness
       FROM observation WHERE capture_id = ? AND source_kind = 'snapshot_node' ORDER BY ordinal ASC`
    )
    .all(postCaptureId);

  // 1. Try generic key=int readout delta observation
  for (const preRow of preObs) {
    if (preRow.unreadable === 1) continue;
    const preKv = parseKvCandidatesFromName(preRow.name);
    if (!preKv) continue;
    const postMatch = postObs.find(
      (p) =>
        p.unreadable === 0 &&
        ((preRow.automation_id && p.automation_id === preRow.automation_id) ||
          (typeof p.name === 'string' && p.name.startsWith(preKv.prefix)))
    );
    if (!postMatch) continue;
    const postKv = parseKvCandidatesFromName(postMatch.name);
    if (!postKv || postKv.prefix !== preKv.prefix) continue;

    const expectedDeltas = {};
    const forbiddenZero = [];
    for (const k of Object.keys(preKv.values).sort()) {
      if (typeof postKv.values[k] !== 'number') continue;
      const d = postKv.values[k] - preKv.values[k];
      if (d !== 0) expectedDeltas[k] = d;
      else forbiddenZero.push(k);
    }
    if (Object.keys(expectedDeltas).length > 0) {
      return {
        kind: 'snapshot_readout_kv_delta',
        ...(preRow.automation_id ? { readout_aid: preRow.automation_id } : {}),
        readout_prefix: preKv.prefix,
        expected_deltas: expectedDeltas,
        forbidden_nonzero_deltas: forbiddenZero,
      };
    }
  }

  // 2. Try target observation state delta (e.g., set_value / toggle / select)
  const matchPostTarget = postObs.filter((r) => {
    if (resolvedTarget.control_type && r.control_type !== resolvedTarget.control_type) return false;
    if (resolvedTarget.automation_id && r.automation_id !== resolvedTarget.automation_id) return false;
    if (Array.isArray(resolvedTarget.ancestor_path)) {
      const anc = safeJsonParse(r.ancestor_path_json, null);
      if (r.ancestor_path_completeness !== 'complete' || JSON.stringify(anc) !== JSON.stringify(resolvedTarget.ancestor_path)) {
        return false;
      }
    } else if (resolvedTarget.name !== undefined && resolvedTarget.name !== null && r.name !== resolvedTarget.name) {
      return false;
    }
    return true;
  });

  if (matchPostTarget.length === 1) {
    const postRow = matchPostTarget[0];
    const postState = safeJsonParse(postRow.state_json, {});
    const preMatch = preObs.find((r) => {
      if (r.control_type !== postRow.control_type) return false;
      if (postRow.automation_id && r.automation_id === postRow.automation_id) return true;
      if (postRow.ancestor_path_json && r.ancestor_path_json === postRow.ancestor_path_json) return true;
      return false;
    });
    const preState = preMatch ? safeJsonParse(preMatch.state_json, {}) : {};

    if (postState && typeof postState === 'object' && !Array.isArray(postState)) {
      if (postState.value !== undefined && postState.value !== preState?.value) {
        return {
          kind: 'observation_state_delta',
          target: {
            type: postRow.control_type,
            ...(postRow.automation_id ? { automation_id: postRow.automation_id } : {}),
            ...(postRow.ancestor_path_completeness === 'complete' && postRow.ancestor_path_json
              ? { ancestor_path: safeJsonParse(postRow.ancestor_path_json, null) }
              : {}),
          },
          field: 'value',
          expected_value: postState.value,
          require_changed: true,
        };
      }
    }
    if (Array.isArray(postState) && JSON.stringify(postState) !== JSON.stringify(preState)) {
      const hasSelected = postState.includes('selected') || postState.includes('unselected');
      const hasToggle = postState.includes('on') || postState.includes('off');
      if (hasSelected || hasToggle) {
        const field = hasSelected ? 'selected' : 'toggle';
        const expectedVal = hasSelected
          ? postState.includes('selected')
          : postState.includes('on')
            ? 'On'
            : 'Off';
        return {
          kind: 'observation_state_delta',
          target: {
            type: postRow.control_type,
            ...(postRow.name !== null ? { name: postRow.name } : {}),
            ...(postRow.automation_id ? { automation_id: postRow.automation_id } : {}),
            ...(postRow.ancestor_path_completeness === 'complete' && postRow.ancestor_path_json
              ? { ancestor_path: safeJsonParse(postRow.ancestor_path_json, null) }
              : {}),
          },
          field,
          expected_value: expectedVal,
          require_changed: true,
        };
      }
    }
  }

  // 3. Check action_step.readback_json if trusted + verified (for set_value/type)
  const stepRb = safeJsonParse(actionStep.readback_json, null);
  if (stepRb && stepRb.applicable === true && stepRb.verified === true && stepRb.trusted === true) {
    if (rawStep?.text !== undefined && matchPostTarget.length === 1) {
      const postRow = matchPostTarget[0];
      return {
        kind: 'observation_state_delta',
        target: {
          type: postRow.control_type,
          ...(postRow.automation_id ? { automation_id: postRow.automation_id } : {}),
          ...(postRow.ancestor_path_completeness === 'complete' && postRow.ancestor_path_json
            ? { ancestor_path: safeJsonParse(postRow.ancestor_path_json, null) }
            : {}),
        },
        field: 'value',
        expected_value: String(stepRb.value ?? rawStep.text),
      };
    }
  }

  return null;
}

function findCaptureRow(db, captureId) {
  if (!captureId) return null;
  return db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(captureId);
}

function resolveTraceSteps(db, { claimIds, traces, requestKeys, applicationKey }) {
  const claimEvidenceRows = [];
  for (const cid of claimIds) {
    const rows = db
      .prepare('SELECT * FROM claim_evidence WHERE claim_id = ? ORDER BY evidence_index ASC')
      .all(cid);
    for (const r of rows) claimEvidenceRows.push({ claim_id: cid, ...r });
  }

  if (Array.isArray(traces) && traces.length > 0) {
    return traces.map((t, idx) => ({
      order: idx + 1,
      requestKey: t.requestKey || t.request_key,
      stepIndex: Number.isInteger(t.stepIndex) ? t.stepIndex : Number.isInteger(t.step_index) ? t.step_index : 1,
      preCaptureId: t.preCaptureId || t.pre_capture_id || null,
      postCaptureId: t.postCaptureId || t.post_capture_id || null,
      parameterSlot: t.parameterSlot || t.parameter_slot || null,
      parameterSpec: t.parameterSpec || t.parameter_spec || null,
      expectedEffect: t.expectedEffect || t.expected_effect || null,
      preExternalState: t.preExternalState || t.pre_external_state || null,
      postExternalState: t.postExternalState || t.post_external_state || null,
      claimIds: t.claimIds || t.claim_ids || claimIds,
    }));
  }

  // Discover action_step references from requestKeys or claim_evidence
  const seenKeys = new Set();
  const discovered = [];

  if (Array.isArray(requestKeys) && requestKeys.length > 0) {
    for (const rk of requestKeys) {
      const steps = db
        .prepare('SELECT * FROM action_step WHERE request_key = ? ORDER BY step_index ASC')
        .all(rk);
      for (const st of steps) {
        const k = `${st.request_key}#${st.step_index}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        discovered.push({
          order: discovered.length + 1,
          requestKey: st.request_key,
          stepIndex: st.step_index,
          preCaptureId: null,
          postCaptureId: null,
          claimIds,
        });
      }
    }
  } else {
    for (const ev of claimEvidenceRows) {
      if (ev.target_table === 'action_step') {
        const k = `${ev.action_request_key}#${ev.action_step_index}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        discovered.push({
          order: discovered.length + 1,
          requestKey: ev.action_request_key,
          stepIndex: ev.action_step_index,
          preCaptureId: null,
          postCaptureId: null,
          claimIds: [ev.claim_id],
        });
      }
    }
  }

  if (discovered.length === 0 && applicationKey) {
    // Fallback discovery: look up action_step rows linked to claims or captures for this applicationKey
    const rows = db
      .prepare(
        `SELECT a.request_key, a.step_index
         FROM action_step a
         JOIN claim_evidence ce ON ce.action_request_key = a.request_key AND ce.action_step_index = a.step_index
         WHERE ce.claim_id IN (${claimIds.map(() => '?').join(',')})
         ORDER BY a.ingested_at ASC, a.step_index ASC`
      )
      .all(...claimIds);
    for (const r of rows) {
      const k = `${r.request_key}#${r.step_index}`;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      discovered.push({
        order: discovered.length + 1,
        requestKey: r.request_key,
        stepIndex: r.step_index,
        preCaptureId: null,
        postCaptureId: null,
        claimIds,
      });
    }
  }

  // Enrich pre/post captures from claim_evidence if missing
  const evCaptures = claimEvidenceRows
    .filter((ev) => ev.capture_id)
    .map((ev) => findCaptureRow(db, ev.capture_id))
    .filter(Boolean);

  for (const item of discovered) {
    const stepRow = db
      .prepare('SELECT * FROM action_step WHERE request_key = ? AND step_index = ?')
      .get(item.requestKey, item.stepIndex);
    if (!stepRow) continue;
    const resolved = safeJsonParse(stepRow.resolved_json, {});
    if (!item.preCaptureId && resolved?.path_evidence?.capture_id) {
      item.preCaptureId = resolved.path_evidence.capture_id;
    }
    if (!item.preCaptureId && evCaptures.length > 0) {
      // Find matching full_snapshot capture for the same window/instance
      const matchPre = evCaptures.find(
        (c) =>
          c.purpose === 'full_snapshot' &&
          (!resolved?.window?.pid || c.window_pid === resolved.window.pid) &&
          (!resolved?.window?.hwnd_dec || c.window_hwnd_dec === resolved.window.hwnd_dec) &&
          (!resolved?.snapshot_generation || c.generation === resolved.snapshot_generation)
      ) || evCaptures.find((c) => c.purpose === 'full_snapshot');
      if (matchPre) item.preCaptureId = matchPre.capture_id;
    }
    if (!item.postCaptureId && item.preCaptureId) {
      const postByBaseline = db
        .prepare("SELECT capture_id FROM capture WHERE baseline_capture_id = ? AND purpose = 'full_snapshot' ORDER BY captured_at ASC LIMIT 1")
        .get(item.preCaptureId);
      if (postByBaseline) {
        item.postCaptureId = postByBaseline.capture_id;
      } else {
        const preRow = findCaptureRow(db, item.preCaptureId);
        const matchPost = evCaptures.find(
          (c) =>
            c.capture_id !== item.preCaptureId &&
            c.purpose === 'full_snapshot' &&
            c.window_pid === preRow?.window_pid &&
            c.window_hwnd_dec === preRow?.window_hwnd_dec &&
            String(c.captured_at) >= String(preRow?.captured_at)
        );
        if (matchPost) item.postCaptureId = matchPost.capture_id;
      }
    }
  }

  return discovered;
}

function nextAutoVersion(existingRows) {
  if (!existingRows || existingRows.length === 0) return '0.1.0';
  let maxMinor = 0;
  for (const r of existingRows) {
    const m = /^0\.(\d+)\.0$/.exec(String(r.version || ''));
    if (m) {
      const n = Number(m[1]);
      if (n > maxMinor) maxMinor = n;
    }
  }
  return `0.${maxMinor + 1}.0`;
}

export function compileSkillFromDb(
  db,
  {
    skillId,
    version = null,
    ruleSummary = null,
    claimIds = null,
    requestKeys = null,
    traces = null,
    demonstrations = null,
    applicationKey = null,
    expectedEffect = null,
    parameterSpecs = null,
    derivedFromVersion = null,
    refutationIds = [],
    register = true,
    actor = 'generic-skill-compiler',
    nowUtc = new Date().toISOString(),
  }
) {
  if (!skillId || typeof skillId !== 'string') {
    throw compileError('COMPILE_INVALID_ARGS', 'skillId is required for compilation.');
  }

  // 1. Discover or load claims; reject missing, unverified, or refuted claims
  let resolvedClaimIds = Array.isArray(claimIds) ? [...new Set(claimIds.filter(Boolean))] : [];
  if (resolvedClaimIds.length === 0) {
    if (Array.isArray(demonstrations) && demonstrations.length > 0) {
      const set = new Set();
      for (const d of demonstrations) {
        for (const c of d.claimIds || d.claim_ids || []) set.add(c);
      }
      resolvedClaimIds = [...set];
    }
  }
  if (resolvedClaimIds.length === 0 && Array.isArray(requestKeys) && requestKeys.length > 0) {
    const ph = requestKeys.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT DISTINCT claim_id FROM claim_evidence WHERE action_request_key IN (${ph})`)
      .all(...requestKeys);
    resolvedClaimIds = rows.map((r) => r.claim_id);
  }
  if (resolvedClaimIds.length === 0 && applicationKey) {
    const rows = db
      .prepare(
        `SELECT DISTINCT ce.claim_id
         FROM claim_evidence ce
         JOIN capture c ON c.capture_id = ce.capture_id
         JOIN claim cl ON cl.claim_id = ce.claim_id
         LEFT JOIN claim_refutation cr ON cr.claim_id = cl.claim_id
         WHERE c.application_key = ? AND cl.status = 'verified' AND cl.verified = 1 AND cr.claim_id IS NULL
         ORDER BY ce.claim_id ASC`
      )
      .all(applicationKey);
    resolvedClaimIds = rows.map((r) => r.claim_id);
  }

  if (resolvedClaimIds.length === 0) {
    throw compileError(
      'COMPILE_MISSING_EVIDENCE',
      'No verified, unrefuted claims found or supplied for compilation.'
    );
  }

  const claimRows = [];
  for (const cid of resolvedClaimIds) {
    const c = db.prepare('SELECT * FROM claim WHERE claim_id = ?').get(cid);
    if (!c) {
      throw compileError('COMPILE_MISSING_EVIDENCE', `Referenced claim '${cid}' does not exist.`);
    }
    const refut = db.prepare('SELECT * FROM claim_refutation WHERE claim_id = ?').get(cid);
    const auditRefut = db
      .prepare("SELECT refutation_id FROM skill_refutation_audit WHERE claim_id = ? AND outcome = 'accepted' LIMIT 1")
      .get(cid);
    if (refut || auditRefut || c.status === 'rejected') {
      throw compileError(
        'COMPILE_REFUTED_EVIDENCE',
        `Claim '${cid}' is refuted/rejected and cannot be compiled into a Skill.`,
        { claim_id: cid }
      );
    }
    if (c.status !== 'verified' || c.verified !== 1) {
      throw compileError(
        'COMPILE_UNVERIFIED_CLAIM',
        `Claim '${cid}' is not verified (status=${c.status}, verified=${c.verified}).`,
        { claim_id: cid }
      );
    }
    if (c.claim_type === 'contradiction' || c.claim_type === 'refutation') {
      throw compileError(
        'COMPILE_CONFLICTING_EVIDENCE',
        `Claim '${cid}' has contradictory claim_type '${c.claim_type}'.`,
        { claim_id: cid }
      );
    }
    claimRows.push(c);
  }

  // Support compiling either a single multi-step trace list OR comparing multiple demonstrations for conflict/generalization
  const demoSets =
    Array.isArray(demonstrations) && demonstrations.length > 0
      ? demonstrations
      : [{ traces: resolveTraceSteps(db, { claimIds: resolvedClaimIds, traces, requestKeys, applicationKey }), expectedEffect }];

  if (!demoSets[0]?.traces || demoSets[0].traces.length === 0) {
    throw compileError(
      'COMPILE_MISSING_EVIDENCE',
      'No real action_step trajectory found in evidence for compilation.'
    );
  }

  // Helper to compile one demonstration trajectory into normalized step specs + observed deltas
  const compileOneDemonstration = (demoTraces, demoExpectedEffect) => {
    const compiledSteps = [];
    const seenAppKeys = new Set();
    let collectorMeta = null;
    const stepSummaries = [];
    const valueParamMap = {};
    const parameters = {};
    const requiredCapabilities = new Set();

    for (let i = 0; i < demoTraces.length; i++) {
      const tr = demoTraces[i];
      const reqKey = tr.requestKey || tr.request_key;
      const stepIdx = Number.isInteger(tr.stepIndex) ? tr.stepIndex : Number.isInteger(tr.step_index) ? tr.step_index : 1;
      const stepRow = db
        .prepare('SELECT * FROM action_step WHERE request_key = ? AND step_index = ?')
        .get(reqKey, stepIdx);

      if (!stepRow) {
        throw compileError(
          'COMPILE_MISSING_EVIDENCE',
          `Referenced action_step (${reqKey}#${stepIdx}) does not exist.`
        );
      }
      if (stepRow.ok !== 1 || stepRow.is_error === 1 || stepRow.error_code) {
        throw compileError(
          'COMPILE_FAILED_ACTION_STEP',
          `Action step (${reqKey}#${stepIdx}) did not succeed (ok=${stepRow.ok}, error=${stepRow.error_code}).`
        );
      }
      const outcomes = safeJsonParse(stepRow.outcomes_json, null);
      if (!outcomes || outcomes.action_succeeded !== true) {
        throw compileError(
          'COMPILE_FAILED_ACTION_STEP',
          `Action step (${reqKey}#${stepIdx}) outcomes.action_succeeded is not true.`
        );
      }
      const stepReadback = safeJsonParse(stepRow.readback_json, null);
      if (stepReadback && stepReadback.applicable === true && stepReadback.verified === false) {
        throw compileError(
          'COMPILE_CONFLICTING_EVIDENCE',
          `Action step (${reqKey}#${stepIdx}) readback reported verified=false.`
        );
      }

      const resolved = safeJsonParse(stepRow.resolved_json, null);
      if (!resolved || resolved.candidate_count !== 1) {
        throw compileError(
          'COMPILE_NON_UNIQUE_TARGET',
          `Action step (${reqKey}#${stepIdx}) requires candidate_count === 1, got ${resolved?.candidate_count}.`
        );
      }

      const preCapId = tr.preCaptureId || tr.pre_capture_id || resolved?.path_evidence?.capture_id || null;
      const postCapId = tr.postCaptureId || tr.post_capture_id || null;
      if (!preCapId || !postCapId) {
        throw compileError(
          'COMPILE_MISSING_EVIDENCE',
          `Action step (${reqKey}#${stepIdx}) requires both preCaptureId and postCaptureId for before/after state verification.`
        );
      }
      const preCap = findCaptureRow(db, preCapId);
      const postCap = findCaptureRow(db, postCapId);
      const preReal = isRealCollectorCapture(preCap);
      if (!preReal.ok) {
        throw compileError('COMPILE_UNTRUSTED_CAPTURE', `Pre-capture ${preCapId} failed authenticity: ${preReal.reason}`);
      }
      const postReal = isRealCollectorCapture(postCap);
      if (!postReal.ok) {
        throw compileError('COMPILE_UNTRUSTED_CAPTURE', `Post-capture ${postCapId} failed authenticity: ${postReal.reason}`);
      }
      if (
        preCap.collector_instance_id !== postCap.collector_instance_id ||
        preCap.window_pid !== postCap.window_pid ||
        preCap.window_hwnd_dec !== postCap.window_hwnd_dec
      ) {
        throw compileError(
          'COMPILE_CONFLICTING_EVIDENCE',
          `Pre-capture ${preCapId} and post-capture ${postCapId} belong to different window/collector instances.`
        );
      }

      const stepAppKey = applicationKey || preCap.application_key || postCap.application_key;
      if (!stepAppKey) {
        throw compileError('COMPILE_MISSING_EVIDENCE', `Pre-capture ${preCapId} has no application_key.`);
      }
      seenAppKeys.add(stepAppKey);
      if (!collectorMeta) {
        collectorMeta = {
          collector_name: preCap.collector_name,
          collector_version: preCap.collector_version,
        };
      }

      // Cross-check target observation in preCap
      const preObsRows = db
        .prepare(
          `SELECT ordinal, name, automation_id, control_type, enabled, ancestor_path_json, ancestor_path_completeness
           FROM observation WHERE capture_id = ? AND source_kind = 'snapshot_node' ORDER BY ordinal ASC`
        )
        .all(preCapId);
      const preObs = preObsRows.find((r) => {
        if (r.control_type !== resolved.control_type) return false;
        if (resolved.automation_id && r.automation_id === resolved.automation_id) return true;
        if (Array.isArray(resolved.ancestor_path)) {
          const anc = safeJsonParse(r.ancestor_path_json, null);
          return r.ancestor_path_completeness === 'complete' && JSON.stringify(anc) === JSON.stringify(resolved.ancestor_path);
        }
        return resolved.name !== undefined && r.name === resolved.name;
      });

      const { selector_mode, target } = normalizeSelectorFromEvidence(resolved, preObs);
      const rawStep = safeJsonParse(stepRow.raw_step_json, {});
      const pat = requiredPatternForStep(stepRow.action, stepRow.used);
      if (pat) requiredCapabilities.add(pat);

      // Parameter slot binding for value/text actions
      let inputBinding = null;
      if (stepRow.action === 'set_value' || stepRow.action === 'type' || stepRow.action === 'press') {
        const rawText = rawStep?.text !== undefined ? rawStep.text : stepReadback?.requested;
        if (rawText === undefined || rawText === null) {
          throw compileError(
            'COMPILE_MISSING_EVIDENCE',
            `Value-writing action '${stepRow.action}' (${reqKey}#${stepIdx}) lacks recorded text/requested value.`
          );
        }
        const customParamSpec =
          tr.parameterSpec ||
          (tr.parameterSlot && parameterSpecs?.[tr.parameterSlot]) ||
          (parameterSpecs && Object.values(parameterSpecs).find((p) => p.step_index === i + 1)) ||
          null;
        const paramName =
          tr.parameterSlot ||
          customParamSpec?.name ||
          (parameterSpecs
            ? Object.keys(parameterSpecs).find((k) => parameterSpecs[k]?.step_index === i + 1)
            : null) ||
          `step_${i + 1}_value`;

        const unit = rawStep?.unit || stepReadback?.unit || customParamSpec?.unit || 'auto';
        const isNumeric = stepReadback?.native_min !== undefined && stepReadback?.native_max !== undefined;
        const pSpec = {
          type: customParamSpec?.type || (isNumeric ? 'number' : 'string'),
          required: true,
          unit: unit === 'auto' ? (isNumeric ? 'native' : 'text') : unit,
          constraints: customParamSpec?.constraints || (isNumeric
            ? unit === 'percent'
              ? { min: 0, max: 100 }
              : { min: stepReadback.native_min, max: stepReadback.native_max }
            : { min_length: 1 }),
          derived_from: [
            {
              request_key: reqKey,
              step_index: stepIdx,
              pre_capture_id: preCapId,
              post_capture_id: postCapId,
            },
          ],
        };
        parameters[paramName] = pSpec;
        valueParamMap[String(rawText)] = paramName;
        inputBinding = {
          kind: 'param',
          param: paramName,
          unit,
        };
      }

      // Validate or infer step expected_effect
      let stepEffect = tr.expectedEffect || tr.expected_effect || null;
      if (!stepEffect && i === demoTraces.length - 1 && demoExpectedEffect) {
        stepEffect = demoExpectedEffect;
      }
      if (!stepEffect) {
        stepEffect = inferEffectFromCaptures(db, preCapId, postCapId, resolved, stepRow, rawStep);
      }

      let stepEffectResult = null;
      if (stepEffect) {
        const checkEffectForCompile =
          stepEffect.kind === 'file_readback' && !tr.preExternalState && stepEffect.require_sha256_changed
            ? { ...stepEffect, require_sha256_changed: false }
            : stepEffect.kind === 'composite' && !tr.preExternalState
              ? {
                  ...stepEffect,
                  effects: (stepEffect.effects || []).map((e) =>
                    e.kind === 'file_readback' && e.require_sha256_changed
                      ? { ...e, require_sha256_changed: false }
                      : e
                  ),
                }
              : stepEffect;
        const normalizeCompileExternalState = (ext, capId, phase) => {
          if (!ext) return null;
          if (isJsonFileEffect(checkEffectForCompile)) {
            if (typeof ext === 'string') {
              return parseJsonFileReadout(ext, { captureId: capId, stepIndex: stepIdx, phase, exists: true, expectedEffect: checkEffectForCompile });
            }
            if (typeof ext.raw_content === 'string' || typeof ext.content === 'string') {
              return parseJsonFileReadout(ext.raw_content ?? ext.content, {
                filePath: ext.file_path ?? null,
                captureId: capId,
                stepIndex: stepIdx,
                phase,
                exists: ext.exists !== false,
                sizeBytes: ext.size_bytes ?? null,
                sha256: ext.sha256 ?? null,
                expectedEffect: checkEffectForCompile,
              });
            }
          }
          return ext;
        };
        const preExt = tr.preExternalState || tr.pre_external_state || null;
        const postExt = tr.postExternalState || tr.post_external_state || null;
        const beforeRb =
          normalizeCompileExternalState(preExt, preCapId, 'pre') ||
          extractIndependentReadoutFromDb(db, preCapId, checkEffectForCompile, { stepIndex: stepIdx, phase: 'pre' });
        const afterRb =
          normalizeCompileExternalState(postExt, postCapId, 'post') ||
          extractIndependentReadoutFromDb(db, postCapId, checkEffectForCompile, { stepIndex: stepIdx, phase: 'post' });
        stepEffectResult = evaluateSemanticEffect(beforeRb, afterRb, checkEffectForCompile);
        if (!stepEffectResult.trusted) {
          throw compileError(
            'COMPILE_MISSING_STATE_CHANGE',
            `Independent readback on (${reqKey}#${stepIdx}) is untrusted: ${stepEffectResult.reason}`,
            { request_key: reqKey, step_index: stepIdx, readback: stepEffectResult }
          );
        }
        if (!stepEffectResult.satisfied) {
          throw compileError(
            'COMPILE_CONFLICTING_EVIDENCE',
            `Expected effect contradicts observed SQLite evidence on (${reqKey}#${stepIdx}): ${JSON.stringify(stepEffectResult.violations)}`,
            { request_key: reqKey, step_index: stepIdx, violations: stepEffectResult.violations }
          );
        }
      }

      stepSummaries.push({
        order: i + 1,
        request_key: reqKey,
        step_index: stepIdx,
        pre_capture_id: preCapId,
        post_capture_id: postCapId,
        action: stepRow.action,
        used: stepRow.used,
        selector_mode,
        target,
        required_pattern: pat,
        input_binding: inputBinding,
        raw_text: rawStep?.text ?? stepReadback?.requested ?? null,
        step_effect: stepEffect,
        step_effect_result: stepEffectResult,
        claim_ids: tr.claimIds || resolvedClaimIds,
        pre_obs_ordinal: preObs?.ordinal ?? null,
      });
    }

    if (seenAppKeys.size !== 1) {
      throw compileError(
        'COMPILE_CONFLICTING_EVIDENCE',
        `Conflicting application_key values across traces: ${[...seenAppKeys].join(', ')}`
      );
    }

    // Require at least one verified independent state change across the demonstration
    const verifiedEffects = stepSummaries.filter((s) => s.step_effect && s.step_effect_result?.satisfied);
    if (verifiedEffects.length === 0) {
      throw compileError(
        'COMPILE_MISSING_STATE_CHANGE',
        'No verifiable independent before/after state change was observed across the action trajectory.'
      );
    }

    const appKey = [...seenAppKeys][0];
    const finalEffectRaw =
      demoExpectedEffect ||
      stepSummaries[stepSummaries.length - 1].step_effect ||
      verifiedEffects[verifiedEffects.length - 1].step_effect;
    const strippedFinalEffect = stripEnvironmentFieldsFromEffect(finalEffectRaw, { valueParamMap });

    // Build deterministic DSL steps: attach -> (locate -> expect -> act -> read_back)*
    compiledSteps.push({
      step_index: 1,
      op: 'attach',
      application_key: appKey,
      window_match: { mode: 'pid_or_title', require_same_app: true },
      source_refs: stepSummaries.map((s) => ({
        capture_id: s.pre_capture_id,
        claim_ids: s.claim_ids,
      })),
    });

    let dslIdx = 2;
    for (let i = 0; i < stepSummaries.length; i++) {
      const s = stepSummaries[i];
      const targetRef = `target_${i + 1}`;
      const stepSourceRefs = [
        ...(s.claim_ids || []).map((cid) => ({ claim_id: cid })),
        {
          request_key: s.request_key,
          step_index: s.step_index,
          pre_capture_id: s.pre_capture_id,
          post_capture_id: s.post_capture_id,
          ...(s.pre_obs_ordinal !== null ? { observation_ordinal: s.pre_obs_ordinal } : {}),
        },
      ];

      compiledSteps.push({
        step_index: dslIdx++,
        op: 'locate',
        target_ref: targetRef,
        selector: { selector_mode: s.selector_mode, ...s.target },
        require_unique: true,
        source_refs: stepSourceRefs,
      });

      compiledSteps.push({
        step_index: dslIdx++,
        op: 'expect',
        check_kind: 'element_ready',
        target_ref: targetRef,
        require_enabled: true,
        ...(s.required_pattern ? { required_pattern: s.required_pattern } : {}),
        source_refs: stepSourceRefs,
      });

      compiledSteps.push({
        step_index: dslIdx++,
        op: 'act',
        action: s.action,
        action_step_index: i + 1,
        target_ref: targetRef,
        selector: s.target,
        selector_mode: s.selector_mode,
        ...(s.input_binding ? { input_binding: s.input_binding } : {}),
        source_refs: stepSourceRefs,
      });

      if (s.step_effect) {
        compiledSteps.push({
          step_index: dslIdx++,
          op: 'read_back',
          target_ref: targetRef,
          expected_effect: stripEnvironmentFieldsFromEffect(s.step_effect, { valueParamMap }),
          source_refs: stepSourceRefs,
        });
      }
    }

    return {
      appKey,
      collectorMeta,
      parameters,
      requiredCapabilities: [...requiredCapabilities].sort(),
      stepSummaries,
      compiledSteps,
      finalEffect: strippedFinalEffect,
    };
  };

  const compiledDemos = demoSets.map((d) =>
    compileOneDemonstration(
      d.traces || resolveTraceSteps(db, { claimIds: d.claimIds || resolvedClaimIds, requestKeys: d.requestKeys, applicationKey }),
      d.expectedEffect ?? d.expected_effect ?? expectedEffect
    )
  );

  // If multiple demonstrations were provided, verify semantic consistency (conflict detection!)
  const primary = compiledDemos[0];
  if (compiledDemos.length > 1) {
    const stripForCompare = (d) =>
      computeCanonicalDigest({
        appKey: d.appKey,
        actions: d.stepSummaries.map((s) => ({
          action: s.action,
          selector_mode: s.selector_mode,
          target: s.target,
        })),
        finalEffect: d.finalEffect,
      });
    const baseSig = stripForCompare(primary);
    for (let i = 1; i < compiledDemos.length; i++) {
      const sig = stripForCompare(compiledDemos[i]);
      if (sig !== baseSig) {
        throw compileError(
          'COMPILE_CONFLICTING_EVIDENCE',
          `Demonstration #${i + 1} conflicts with demonstration #1 (different action, target, or observed state effect).`,
          { demo_0_effect: primary.finalEffect, demo_i_effect: compiledDemos[i].finalEffect }
        );
      }
    }
  }

  // Strip provenance/source_refs/timestamps/file paths/capture_ids for deterministic semantic_digest
  const semanticSteps = primary.compiledSteps.map((st) => {
    const copy = { ...st };
    delete copy.source_refs;
    return copy;
  });
  const semanticParams = {};
  for (const [pName, pSpec] of Object.entries(primary.parameters)) {
    semanticParams[pName] = {
      type: pSpec.type,
      required: pSpec.required,
      unit: pSpec.unit,
      constraints: pSpec.constraints,
    };
  }

  const effectiveRuleSummary =
    ruleSummary ||
    `Execute ${primary.stepSummaries.map((s) => `${s.action}(${s.target.type})`).join(' -> ')} on ${primary.appKey}`;

  const canonicalSemanticCore = {
    dsl_version: GENERIC_SKILL_DSL_VERSION,
    schema_version: GENERIC_SKILL_SCHEMA_VERSION,
    application_key: primary.appKey,
    rule_summary: effectiveRuleSummary,
    parameters: semanticParams,
    preconditions: {
      require_attached_window: true,
      require_fresh_generation: true,
      require_unique_target: true,
      require_complete_path: primary.stepSummaries.some((s) => s.selector_mode === 'path'),
      required_application_key: primary.appKey,
      required_capabilities: primary.requiredCapabilities,
    },
    steps: semanticSteps,
    expected_effect: primary.finalEffect,
  };
  const semanticDigest = computeCanonicalDigest(canonicalSemanticCore);

  const lastAct = primary.stepSummaries[primary.stepSummaries.length - 1];
  const ruleSpec = {
    dsl_version: GENERIC_SKILL_DSL_VERSION,
    schema_version: GENERIC_SKILL_SCHEMA_VERSION,
    semantic_digest: semanticDigest,
    application_key: primary.appKey,
    selector_mode: lastAct.selector_mode,
    action: primary.stepSummaries.length === 1 ? lastAct.action : 'multi_step',
    target: lastAct.target,
    expected_effect: primary.finalEffect,
    parameters: primary.parameters,
    preconditions: canonicalSemanticCore.preconditions,
    steps: primary.compiledSteps,
    provenance: {
      claim_ids: [...resolvedClaimIds].sort(),
      step_traces: primary.stepSummaries.map((s) => ({
        request_key: s.request_key,
        step_index: s.step_index,
        pre_capture_id: s.pre_capture_id,
        post_capture_id: s.post_capture_id,
      })),
    },
  };

  const envSpec = {
    os: 'windows',
    collector_name: primary.collectorMeta.collector_name,
    collector_version: primary.collectorMeta.collector_version,
    application_key: primary.appKey,
  };
  const envFingerprint = computeCanonicalDigest(envSpec);

  // Version & registration management:
  // - Never auto-promote (strictly candidate)
  // - Same semantic_digest on existing version -> reuse/idempotent if identical
  // - Semantic change -> register new version!
  const existingVersions = db
    .prepare('SELECT version, rule_digest, rule_spec_json, status, env_fingerprint FROM skill_definition WHERE skill_id = ? ORDER BY created_at ASC, version ASC')
    .all(skillId);

  let chosenVersion = version;
  let registration = null;
  let semanticChanged = false;

  if (!chosenVersion) {
    const sameSemanticRow = existingVersions.find((row) => {
      const spec = safeJsonParse(row.rule_spec_json, null);
      return spec?.semantic_digest === semanticDigest && row.env_fingerprint === envFingerprint;
    });

    if (sameSemanticRow) {
      chosenVersion = sameSemanticRow.version;
      const existingClaims = db
        .prepare('SELECT claim_id FROM skill_claim_ref WHERE skill_id = ? AND version = ? ORDER BY claim_id')
        .all(skillId, chosenVersion)
        .map((r) => r.claim_id);
      const sameRuleDigest =
        sameSemanticRow.rule_digest ===
        computeCanonicalDigest({ rule_summary: effectiveRuleSummary, rule_spec: ruleSpec });
      const sameClaims = JSON.stringify(existingClaims) === JSON.stringify([...resolvedClaimIds].sort());

      if (register && sameRuleDigest && sameClaims) {
        registration = registerCandidateSkill(db, {
          skillId,
          version: chosenVersion,
          ruleSummary: effectiveRuleSummary,
          ruleSpec,
          envSpec,
          claimIds: resolvedClaimIds,
          actor,
          nowUtc,
        });
      } else {
        registration = {
          status: 'semantic_unchanged_reused',
          skillId,
          version: chosenVersion,
          skillStatus: sameSemanticRow.status,
          ruleDigest: sameSemanticRow.rule_digest,
          envFingerprint: sameSemanticRow.env_fingerprint,
        };
      }
    } else {
      semanticChanged = existingVersions.length > 0;
      chosenVersion = nextAutoVersion(existingVersions);
    }
  } else {
    const exactRow = existingVersions.find((r) => r.version === chosenVersion);
    if (exactRow) {
      const existingSpec = safeJsonParse(exactRow.rule_spec_json, null);
      semanticChanged = existingSpec?.semantic_digest !== semanticDigest;
    } else if (existingVersions.length > 0) {
      const latestSpec = safeJsonParse(existingVersions[existingVersions.length - 1].rule_spec_json, null);
      semanticChanged = latestSpec?.semantic_digest !== semanticDigest;
    }
  }

  if (register && !registration) {
    if (derivedFromVersion) {
      registration = deriveRevisedSkillCandidate(db, {
        skillId,
        fromVersion: derivedFromVersion,
        newVersion: chosenVersion,
        ruleSummary: effectiveRuleSummary,
        ruleSpec,
        envSpec,
        claimIds: resolvedClaimIds,
        refutationIds,
        actor,
        nowUtc,
      });
    } else {
      registration = registerCandidateSkill(db, {
        skillId,
        version: chosenVersion,
        ruleSummary: effectiveRuleSummary,
        ruleSpec,
        envSpec,
        claimIds: resolvedClaimIds,
        actor,
        nowUtc,
      });
    }
  }

  return {
    ok: true,
    skill_id: skillId,
    version: chosenVersion,
    status: registration?.skillStatus || 'candidate',
    semantic_digest: semanticDigest,
    semantic_changed: semanticChanged,
    rule_summary: effectiveRuleSummary,
    rule_digest: registration?.ruleDigest || computeCanonicalDigest({ rule_summary: effectiveRuleSummary, rule_spec: ruleSpec }),
    env_fingerprint: envFingerprint,
    env_spec: envSpec,
    rule_spec: ruleSpec,
    registration,
  };
}
