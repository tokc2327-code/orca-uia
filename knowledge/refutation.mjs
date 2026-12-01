import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runInTransaction, sha256Hex } from './schema.mjs';
import { canonicalizeValue, computeCanonicalDigest } from './skill-registry.mjs';

export const REFUTATION_POLICY = {
  schema_version: 'uia-skill-refutation-v1',
  version_permission_rule: 'exact_skill_version_only_bound_to_run_and_claim',
  trusted_local_evidence_sources: ['local_sqlite_runtime', 'local_evidence_file'],
  self_reported_external_flags_trusted: false,
  replay_rejection_persistence: {
    persisted: true,
    table: 'skill_refutation_audit',
    outcome_value: 'rejected',
    rejection_code: 'REFUTE_REPLAY_REJECTED',
    mutates_claim_or_skill_status: false,
    rationale:
      'All rejected refutation attempts (including replay, synthetic, tampered, cross-version, missing-record, and untrusted-readback rejections) are persisted as append-only rejected audit rows in skill_refutation_audit for forensic traceability without mutating claim, claim_refutation, skill_definition.status, or skill_state_audit.',
  },
};

export function parseKeyValueReadoutName(name, prefix) {
  if (typeof name !== 'string' || !prefix || !name.startsWith(prefix)) {
    return { trusted: false, reason: 'readout_prefix_mismatch', raw: name ?? null, values: null };
  }
  const body = name.slice(prefix.length).trim();
  if (!body || /MASKED|UNTRUSTED|UNREADABLE|UNKNOWN/i.test(body)) {
    return { trusted: false, reason: 'readout_masked_or_untrusted', raw: name, values: null };
  }
  const values = {};
  const parts = body.split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { trusted: false, reason: 'readout_empty_body', raw: name, values: null };
  }
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      return { trusted: false, reason: `readout_malformed_token:${part}`, raw: name, values: null };
    }
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!/^-?\d+$/.test(rawVal)) {
      return { trusted: false, reason: `readout_non_integer_value:${key}=${rawVal}`, raw: name, values: null };
    }
    values[key] = Number(rawVal);
  }
  return { trusted: true, reason: null, raw: name, values };
}

function matchObservationSelector(row, target) {
  if (!target || typeof target !== 'object') return false;
  if (target.type && row.control_type !== target.type) return false;
  if (target.name !== undefined && target.name !== null && row.name !== target.name) return false;
  if (target.automation_id !== undefined && target.automation_id !== null && row.automation_id !== target.automation_id) {
    return false;
  }
  if (Array.isArray(target.ancestor_path)) {
    if (row.ancestor_path_completeness !== 'complete' || !row.ancestor_path_json) return false;
    let parsedAnc = null;
    try {
      parsedAnc = JSON.parse(row.ancestor_path_json);
    } catch {
      return false;
    }
    if (JSON.stringify(parsedAnc) !== JSON.stringify(target.ancestor_path)) return false;
  }
  return true;
}

function readObservationFieldValue(row, field = 'value') {
  let st = null;
  if (row.state_json) {
    try {
      st = JSON.parse(row.state_json);
    } catch {
      st = null;
    }
  }
  if (field === 'name') return row.name ?? null;
  if (field === 'enabled') return row.enabled === 1 ? true : row.enabled === 0 ? false : null;
  if (field === 'automation_id') return row.automation_id ?? null;
  if (st && typeof st === 'object') {
    if (field in st) return st[field];
    if (Array.isArray(st)) {
      if (field === 'selected') return st.includes('selected') ? true : st.includes('unselected') ? false : null;
      if (field === 'toggle') return st.includes('on') ? 'On' : st.includes('off') ? 'Off' : null;
      return st;
    }
  }
  return null;
}

function extractObservationStateReadoutFromDb(db, captureId, expectedEffect) {
  const target = expectedEffect?.target;
  if (!captureId || !target || typeof target !== 'object') {
    return { trusted: false, reason: 'missing_observation_target_spec', capture_id: captureId ?? null };
  }
  const allRows = db
    .prepare(
      `SELECT ordinal, name, automation_id, control_type, enabled, unreadable, state_json, ancestor_path_json, ancestor_path_completeness
       FROM observation
       WHERE capture_id = ? AND source_kind = 'snapshot_node'
       ORDER BY ordinal ASC`
    )
    .all(captureId);

  const rows = allRows.filter((r) => matchObservationSelector(r, target));
  if (rows.length === 0) {
    return { trusted: false, reason: 'observation_state_target_missing', capture_id: captureId };
  }
  if (rows.length > 1) {
    return { trusted: false, reason: 'observation_state_target_ambiguous', capture_id: captureId, count: rows.length };
  }
  const row = rows[0];
  if (row.unreadable === 1) {
    return { trusted: false, reason: 'observation_state_unreadable', capture_id: captureId, ordinal: row.ordinal };
  }
  const field = expectedEffect.field || 'value';
  const fieldValue = readObservationFieldValue(row, field);

  const distractorValues = {};
  if (Array.isArray(expectedEffect.distractor_targets)) {
    for (let i = 0; i < expectedEffect.distractor_targets.length; i++) {
      const dt = expectedEffect.distractor_targets[i];
      const dRows = allRows.filter((r) => matchObservationSelector(r, dt));
      if (dRows.length !== 1 || dRows[0].unreadable === 1) {
        return {
          trusted: false,
          reason: `distractor_observation_unavailable:index_${i}`,
          capture_id: captureId,
        };
      }
      distractorValues[dt.label || `distractor_${i}`] = readObservationFieldValue(dRows[0], dt.field || field);
    }
  }

  return {
    trusted: true,
    reason: null,
    source: 'sqlite_snapshot_observation_state',
    capture_id: captureId,
    ordinal: row.ordinal,
    automation_id: row.automation_id,
    control_type: row.control_type,
    field,
    field_value: fieldValue,
    distractor_values: distractorValues,
  };
}

export function isJsonFileEffect(expectedEffect) {
  return Boolean(
    expectedEffect &&
      typeof expectedEffect === 'object' &&
      (expectedEffect.kind === 'json_file_readback' ||
        (expectedEffect.kind === 'file_readback' && Array.isArray(expectedEffect.json_assertions)))
  );
}

export function extractJsonFieldByPath(doc, fieldPath) {
  if (typeof fieldPath !== 'string' || !fieldPath.trim()) {
    return { found: false, value: undefined, reason: 'empty_field_path' };
  }
  if (doc === null || typeof doc !== 'object') {
    return { found: false, value: undefined, reason: 'root_not_object_or_array' };
  }
  const trimmed = fieldPath.trim();
  const segments = trimmed.startsWith('/')
    ? trimmed
        .slice(1)
        .split('/')
        .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    : trimmed.split('.');

  let cur = doc;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') {
      return { found: false, value: undefined, reason: `non_object_parent_at:${seg}` };
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) {
        return { found: false, value: undefined, reason: `invalid_array_index:${seg}` };
      }
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) {
        return { found: false, value: undefined, reason: `array_index_out_of_bounds:${seg}` };
      }
      cur = cur[idx];
    } else if (Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = cur[seg];
    } else {
      return { found: false, value: undefined, reason: `missing_key:${seg}` };
    }
  }
  return { found: true, value: cur };
}

export function parseJsonFileReadout(
  rawContent,
  {
    filePath = null,
    captureId = null,
    stepIndex = null,
    phase = null,
    exists = true,
    sizeBytes = null,
    sha256 = null,
    expectedEffect = null,
    readAt = new Date().toISOString(),
  } = {}
) {
  const baseMeta = {
    source: 'external_json_file_readback',
    capture_id: captureId ?? null,
    file_path: filePath ?? null,
    step_index: stepIndex ?? null,
    phase: phase ?? null,
    read_at: readAt,
  };

  if (!exists) {
    return {
      ...baseMeta,
      trusted: false,
      exists: false,
      reason: 'json_file_missing',
      size_bytes: 0,
      sha256: null,
      raw_content: null,
      parsed_json: null,
      extracted_fields: null,
    };
  }

  if (typeof rawContent !== 'string') {
    return {
      ...baseMeta,
      trusted: false,
      exists: true,
      reason: 'json_file_unreadable',
      size_bytes: sizeBytes ?? 0,
      sha256: sha256 ?? null,
      raw_content: null,
      parsed_json: null,
      extracted_fields: null,
    };
  }

  const buf = Buffer.from(rawContent, 'utf8');
  const computedSha = sha256 || sha256Hex(buf);
  const computedBytes = Number.isInteger(sizeBytes) ? sizeBytes : buf.length;

  let parsed = null;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    return {
      ...baseMeta,
      trusted: false,
      exists: true,
      reason: `json_file_invalid_json:${err.message}`,
      size_bytes: computedBytes,
      sha256: computedSha,
      raw_content: rawContent,
      parsed_json: null,
      extracted_fields: null,
    };
  }

  if (parsed === null || typeof parsed !== 'object') {
    return {
      ...baseMeta,
      trusted: false,
      exists: true,
      reason: 'json_file_root_not_object_or_array',
      size_bytes: computedBytes,
      sha256: computedSha,
      raw_content: rawContent,
      parsed_json: null,
      extracted_fields: null,
    };
  }

  const extractedFields = {};
  const assertions = Array.isArray(expectedEffect?.json_assertions) ? expectedEffect.json_assertions : [];
  for (const a of assertions) {
    if (a && typeof a.path === 'string') {
      extractedFields[a.path] = extractJsonFieldByPath(parsed, a.path);
    }
  }

  return {
    ...baseMeta,
    trusted: true,
    exists: true,
    reason: null,
    size_bytes: computedBytes,
    sha256: computedSha,
    raw_content: rawContent,
    parsed_json: parsed,
    extracted_fields: extractedFields,
  };
}

export function extractIndependentReadoutFromDb(db, captureId, expectedEffect, meta = {}) {
  if (!captureId || !expectedEffect || typeof expectedEffect !== 'object') {
    return { trusted: false, reason: 'unsupported_or_missing_expected_effect', capture_id: captureId ?? null };
  }

  if (expectedEffect.kind === 'observation_state_delta') {
    return extractObservationStateReadoutFromDb(db, captureId, expectedEffect);
  }

  if (expectedEffect.kind === 'composite') {
    const subs = Array.isArray(expectedEffect.effects) ? expectedEffect.effects : [];
    if (subs.length === 0) {
      return { trusted: false, reason: 'empty_composite_expected_effect', capture_id: captureId };
    }
    const items = subs.map((sub) => extractIndependentReadoutFromDb(db, captureId, sub, meta));
    const firstUntrusted = items.find((x) => !x.trusted);
    return {
      trusted: !firstUntrusted,
      reason: firstUntrusted ? firstUntrusted.reason : null,
      source: 'composite_readout',
      capture_id: captureId,
      items,
    };
  }

  if (isJsonFileEffect(expectedEffect)) {
    const filePath = expectedEffect.resolved_file_path || expectedEffect.file_path || null;
    if (!filePath) {
      return { trusted: false, reason: 'json_file_readback_path_missing', capture_id: captureId };
    }
    const absPath = path.resolve(filePath);
    const readAt = new Date().toISOString();
    if (!fs.existsSync(absPath)) {
      return parseJsonFileReadout(null, {
        filePath: absPath,
        captureId,
        stepIndex: meta.stepIndex ?? null,
        phase: meta.phase ?? null,
        exists: false,
        expectedEffect,
        readAt,
      });
    }
    try {
      const buf = fs.readFileSync(absPath);
      return parseJsonFileReadout(buf.toString('utf8'), {
        filePath: absPath,
        captureId,
        stepIndex: meta.stepIndex ?? null,
        phase: meta.phase ?? null,
        exists: true,
        sizeBytes: buf.length,
        sha256: sha256Hex(buf),
        expectedEffect,
        readAt,
      });
    } catch (err) {
      return {
        trusted: false,
        exists: true,
        reason: `json_file_unreadable:${err.message}`,
        source: 'external_json_file_readback',
        file_path: absPath,
        capture_id: captureId,
        step_index: meta.stepIndex ?? null,
        phase: meta.phase ?? null,
        read_at: readAt,
      };
    }
  }

  if (expectedEffect.kind === 'file_readback') {
    const filePath = expectedEffect.resolved_file_path || expectedEffect.file_path || null;
    if (!filePath) {
      return { trusted: false, reason: 'file_readback_path_missing', capture_id: captureId };
    }
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      return {
        trusted: true,
        exists: false,
        file_path: absPath,
        content: null,
        size_bytes: 0,
        sha256: null,
        source: 'external_file_readback',
        capture_id: captureId,
      };
    }
    try {
      const buf = fs.readFileSync(absPath);
      return {
        trusted: true,
        exists: true,
        file_path: absPath,
        content: buf.toString('utf8'),
        size_bytes: buf.length,
        sha256: sha256Hex(buf),
        source: 'external_file_readback',
        capture_id: captureId,
      };
    } catch (err) {
      return {
        trusted: false,
        reason: `file_readback_unreadable:${err.message}`,
        file_path: absPath,
        capture_id: captureId,
      };
    }
  }

  if (expectedEffect.kind !== 'snapshot_readout_kv_delta') {
    return { trusted: false, reason: `unsupported_expected_effect_kind:${String(expectedEffect.kind)}`, capture_id: captureId ?? null };
  }

  const readoutAid = expectedEffect.readout_aid;
  const readoutPrefix = expectedEffect.readout_prefix;
  const rows = db
    .prepare(
      `SELECT ordinal, name, automation_id, control_type, unreadable, state_json
       FROM observation
       WHERE capture_id = ? AND source_kind = 'snapshot_node'
         AND (automation_id = ? OR name LIKE ?)
       ORDER BY ordinal ASC`
    )
    .all(captureId, readoutAid || '', `${readoutPrefix || ''}%`);

  if (rows.length === 0) {
    return { trusted: false, reason: 'readout_observation_missing', capture_id: captureId };
  }
  if (rows.length > 1) {
    return { trusted: false, reason: 'readout_observation_ambiguous', capture_id: captureId, count: rows.length };
  }
  const row = rows[0];
  if (row.unreadable === 1) {
    return { trusted: false, reason: 'readout_observation_unreadable', capture_id: captureId, ordinal: row.ordinal };
  }
  const parsed = parseKeyValueReadoutName(row.name, readoutPrefix);
  if (!parsed.trusted) {
    return {
      trusted: false,
      reason: parsed.reason,
      capture_id: captureId,
      ordinal: row.ordinal,
      raw_name: row.name,
    };
  }
  return {
    trusted: true,
    reason: null,
    source: 'sqlite_snapshot_observation',
    capture_id: captureId,
    ordinal: row.ordinal,
    automation_id: row.automation_id,
    control_type: row.control_type,
    raw_name: row.name,
    values: parsed.values,
  };
}

function resolveEffectParam(spec, fieldKey, paramKey, params) {
  if (paramKey && spec && spec[paramKey] && params && params[spec[paramKey]] !== undefined) {
    return params[spec[paramKey]];
  }
  return spec?.[fieldKey];
}

export function evaluateSemanticEffect(beforeReadout, afterReadout, expectedEffect, { params = null } = {}) {
  if (!beforeReadout?.trusted || !afterReadout?.trusted) {
    return {
      trusted: false,
      satisfied: false,
      contradicted: false,
      reason: !beforeReadout?.trusted
        ? `before_readout_untrusted:${beforeReadout?.reason || 'unknown'}`
        : `after_readout_untrusted:${afterReadout?.reason || 'unknown'}`,
      deltas: null,
      violations: [],
    };
  }

  if (expectedEffect?.kind === 'composite') {
    const subs = Array.isArray(expectedEffect.effects) ? expectedEffect.effects : [];
    const subResults = subs.map((sub, i) =>
      evaluateSemanticEffect(beforeReadout.items?.[i], afterReadout.items?.[i], sub, { params })
    );
    const untrusted = subResults.find((r) => !r.trusted);
    if (untrusted) {
      return {
        trusted: false,
        satisfied: false,
        contradicted: false,
        reason: untrusted.reason,
        deltas: null,
        violations: [],
        sub_results: subResults,
      };
    }
    const allViolations = subResults.flatMap((r) => r.violations || []);
    const contradicted = allViolations.length > 0;
    return {
      trusted: true,
      satisfied: !contradicted,
      contradicted,
      reason: contradicted ? 'composite_readback_contradicts_expected_semantics' : null,
      deltas: subResults.map((r) => r.deltas),
      violations: allViolations,
      sub_results: subResults,
    };
  }

  if (expectedEffect?.kind === 'observation_state_delta') {
    const violations = [];
    const expectedVal = resolveEffectParam(expectedEffect, 'expected_value', 'expected_value_param', params);
    const actualBefore = beforeReadout.field_value;
    const actualAfter = afterReadout.field_value;
    if (expectedVal !== undefined && String(actualAfter) !== String(expectedVal)) {
      violations.push({
        kind: 'expected_state_value_mismatch',
        field: expectedEffect.field || 'value',
        expected: expectedVal,
        before: actualBefore,
        after: actualAfter,
      });
    } else if (expectedEffect.require_changed === true && JSON.stringify(actualBefore) === JSON.stringify(actualAfter)) {
      violations.push({
        kind: 'expected_state_unchanged',
        field: expectedEffect.field || 'value',
        before: actualBefore,
        after: actualAfter,
      });
    }
    for (const [dKey, afterVal] of Object.entries(afterReadout.distractor_values || {})) {
      const beforeVal = beforeReadout.distractor_values?.[dKey];
      if (JSON.stringify(beforeVal) !== JSON.stringify(afterVal)) {
        violations.push({
          kind: 'distractor_unexpected_mutation',
          distractor: dKey,
          before: beforeVal,
          after: afterVal,
        });
      }
    }
    const contradicted = violations.length > 0;
    return {
      trusted: true,
      satisfied: !contradicted,
      contradicted,
      reason: contradicted ? 'observation_state_contradicts_expected_semantics' : null,
      deltas: { field: expectedEffect.field || 'value', before: actualBefore, after: actualAfter },
      violations,
    };
  }

  if (isJsonFileEffect(expectedEffect)) {
    const assertions = Array.isArray(expectedEffect.json_assertions) ? expectedEffect.json_assertions : [];
    if (assertions.length === 0) {
      return {
        trusted: false,
        satisfied: false,
        contradicted: false,
        reason: 'missing_json_field_assertions',
        deltas: null,
        violations: [],
      };
    }

    const beforeParsed =
      beforeReadout.parsed_json && typeof beforeReadout.parsed_json === 'object'
        ? beforeReadout.parsed_json
        : typeof beforeReadout.raw_content === 'string'
          ? parseJsonFileReadout(beforeReadout.raw_content, {
              filePath: beforeReadout.file_path,
              captureId: beforeReadout.capture_id,
              exists: beforeReadout.exists !== false,
              expectedEffect,
            }).parsed_json
          : null;
    const afterParsed =
      afterReadout.parsed_json && typeof afterReadout.parsed_json === 'object'
        ? afterReadout.parsed_json
        : typeof afterReadout.raw_content === 'string'
          ? parseJsonFileReadout(afterReadout.raw_content, {
              filePath: afterReadout.file_path,
              captureId: afterReadout.capture_id,
              exists: afterReadout.exists !== false,
              expectedEffect,
            }).parsed_json
          : null;

    if (!beforeParsed || !afterParsed) {
      return {
        trusted: false,
        satisfied: false,
        contradicted: false,
        reason: !beforeParsed ? 'before_json_unparsed_or_untrusted' : 'after_json_unparsed_or_untrusted',
        deltas: null,
        violations: [],
      };
    }

    const fieldDeltas = {};
    const violations = [];

    for (const a of assertions) {
      if (!a || typeof a.path !== 'string' || !a.path.trim()) {
        return {
          trusted: false,
          satisfied: false,
          contradicted: false,
          reason: 'invalid_json_assertion_missing_path',
          deltas: null,
          violations: [],
        };
      }
      const fieldPath = a.path.trim();
      const beforeField = extractJsonFieldByPath(beforeParsed, fieldPath);
      const afterField = extractJsonFieldByPath(afterParsed, fieldPath);

      const isDelta = a.op === 'delta' || a.delta !== undefined || a.delta_param !== undefined;
      const isUnchanged = a.op === 'unchanged' || a.unchanged === true;
      const isEquals =
        a.op === 'equals' ||
        'equals' in a ||
        'expected_value' in a ||
        'value' in a ||
        a.expected_value_param !== undefined ||
        a.equals_param !== undefined ||
        a.value_param !== undefined;

      if (!isDelta && !isUnchanged && !isEquals) {
        return {
          trusted: false,
          satisfied: false,
          contradicted: false,
          reason: `unsupported_json_assertion_op:${fieldPath}`,
          deltas: null,
          violations: [],
        };
      }

      if (!afterField.found && a.allow_missing !== true) {
        return {
          trusted: false,
          satisfied: false,
          contradicted: false,
          reason: `json_field_missing_after:${fieldPath}`,
          deltas: null,
          violations: [],
        };
      }
      if (!beforeField.found && (isDelta || isUnchanged || a.allow_missing_before !== true) && a.allow_missing !== true) {
        return {
          trusted: false,
          satisfied: false,
          contradicted: false,
          reason: `json_field_missing_before:${fieldPath}`,
          deltas: null,
          violations: [],
        };
      }

      const bVal = beforeField.found ? beforeField.value : undefined;
      const aVal = afterField.found ? afterField.value : undefined;
      const bCanon = JSON.stringify(canonicalizeValue(bVal));
      const aCanon = JSON.stringify(canonicalizeValue(aVal));

      if (isDelta) {
        const expectedDeltaRaw =
          a.delta_param && params && params[a.delta_param] !== undefined
            ? params[a.delta_param]
            : a.delta;
        const expectedDelta = Number(expectedDeltaRaw);
        if (!Number.isFinite(expectedDelta)) {
          return {
            trusted: false,
            satisfied: false,
            contradicted: false,
            reason: `invalid_expected_delta:${fieldPath}`,
            deltas: null,
            violations: [],
          };
        }
        if (typeof bVal !== 'number' || !Number.isFinite(bVal) || typeof aVal !== 'number' || !Number.isFinite(aVal)) {
          return {
            trusted: false,
            satisfied: false,
            contradicted: false,
            reason: `json_field_non_numeric:${fieldPath}`,
            deltas: null,
            violations: [],
          };
        }
        const actualDelta = aVal - bVal;
        fieldDeltas[fieldPath] = { op: 'delta', before: bVal, after: aVal, delta: actualDelta };
        const matched = Number.isInteger(expectedDelta) && Number.isInteger(actualDelta)
          ? actualDelta === expectedDelta
          : Math.abs(actualDelta - expectedDelta) <= 1e-9;
        if (!matched) {
          violations.push({
            kind: 'json_field_delta_mismatch',
            path: fieldPath,
            expected_delta: expectedDelta,
            actual_delta: actualDelta,
            before: bVal,
            after: aVal,
          });
        }
      } else if (isUnchanged) {
        const unchangedOk = bCanon === aCanon;
        fieldDeltas[fieldPath] = {
          op: 'unchanged',
          before: bVal ?? null,
          after: aVal ?? null,
          ...(typeof bVal === 'number' && typeof aVal === 'number' ? { delta: aVal - bVal } : {}),
          unchanged: unchangedOk,
        };
        if (!unchangedOk) {
          violations.push({
            kind: 'json_field_unexpected_mutation',
            path: fieldPath,
            before: bVal,
            after: aVal,
          });
        }
      } else if (isEquals) {
        let expectedVal;
        if (a.expected_value_param && params && params[a.expected_value_param] !== undefined) {
          expectedVal = params[a.expected_value_param];
        } else if (a.equals_param && params && params[a.equals_param] !== undefined) {
          expectedVal = params[a.equals_param];
        } else if (a.value_param && params && params[a.value_param] !== undefined) {
          expectedVal = params[a.value_param];
        } else if ('equals' in a) {
          expectedVal = a.equals;
        } else if ('expected_value' in a) {
          expectedVal = a.expected_value;
        } else {
          expectedVal = a.value;
        }
        const eCanon = JSON.stringify(canonicalizeValue(expectedVal));
        fieldDeltas[fieldPath] = {
          op: 'equals',
          before: bVal ?? null,
          after: aVal ?? null,
          expected: expectedVal,
          changed: bCanon !== aCanon,
        };
        if (aCanon !== eCanon) {
          violations.push({
            kind: 'json_field_value_mismatch',
            path: fieldPath,
            expected: expectedVal,
            before: bVal,
            after: aVal,
          });
        } else if (a.require_changed === true && bCanon === aCanon) {
          violations.push({
            kind: 'json_field_unchanged_expected_change',
            path: fieldPath,
            before: bVal,
            after: aVal,
          });
        }
      }
    }

    const contradicted = violations.length > 0;
    return {
      trusted: true,
      satisfied: !contradicted,
      contradicted,
      reason: contradicted ? 'json_file_readback_contradicts_expected_semantics' : null,
      deltas: {
        file_path: afterReadout.file_path ?? beforeReadout.file_path ?? null,
        before_sha256: beforeReadout.sha256 ?? null,
        after_sha256: afterReadout.sha256 ?? null,
        before_bytes: beforeReadout.size_bytes ?? null,
        after_bytes: afterReadout.size_bytes ?? null,
        fields: fieldDeltas,
      },
      violations,
    };
  }

  if (expectedEffect?.kind === 'file_readback') {
    if (!afterReadout.exists) {
      if (expectedEffect.missing_is_untrusted === true) {
        return {
          trusted: false,
          satisfied: false,
          contradicted: false,
          reason: 'file_readback_missing_after_action',
          deltas: { before_exists: beforeReadout.exists, after_exists: false },
          violations: [],
        };
      }
      return {
        trusted: true,
        satisfied: false,
        contradicted: true,
        reason: 'file_readback_expected_file_missing',
        deltas: { before_exists: beforeReadout.exists, after_exists: false },
        violations: [{ kind: 'file_missing', file_path: afterReadout.file_path }],
      };
    }
    const violations = [];
    const expectedExact = resolveEffectParam(expectedEffect, 'expected_text', 'expected_text_param', params);
    const expectedContains = resolveEffectParam(expectedEffect, 'contains_text', 'contains_text_param', params);
    if (expectedExact !== undefined && afterReadout.content !== String(expectedExact)) {
      violations.push({
        kind: 'file_exact_text_mismatch',
        expected: String(expectedExact),
        actual: afterReadout.content,
      });
    }
    if (expectedContains !== undefined && !String(afterReadout.content || '').includes(String(expectedContains))) {
      violations.push({
        kind: 'file_contains_text_mismatch',
        expected_substring: String(expectedContains),
        actual: afterReadout.content,
      });
    }
    if (Number.isInteger(expectedEffect.min_bytes) && afterReadout.size_bytes < expectedEffect.min_bytes) {
      violations.push({
        kind: 'file_size_below_minimum',
        min_bytes: expectedEffect.min_bytes,
        actual_bytes: afterReadout.size_bytes,
      });
    }
    if (expectedEffect.require_sha256_changed === true && beforeReadout.exists && beforeReadout.sha256 === afterReadout.sha256) {
      violations.push({
        kind: 'file_unchanged',
        sha256: afterReadout.sha256,
      });
    }
    const contradicted = violations.length > 0;
    return {
      trusted: true,
      satisfied: !contradicted,
      contradicted,
      reason: contradicted ? 'file_readback_contradicts_expected_semantics' : null,
      deltas: {
        before_sha256: beforeReadout.sha256,
        after_sha256: afterReadout.sha256,
        before_bytes: beforeReadout.size_bytes,
        after_bytes: afterReadout.size_bytes,
      },
      violations,
    };
  }

  const expectedDeltas = expectedEffect?.expected_deltas || {};
  const forbiddenZero = Array.isArray(expectedEffect?.forbidden_nonzero_deltas)
    ? expectedEffect.forbidden_nonzero_deltas
    : [];

  const allKeys = new Set([
    ...Object.keys(expectedDeltas),
    ...forbiddenZero,
    ...Object.keys(beforeReadout.values || {}),
    ...Object.keys(afterReadout.values || {}),
  ]);

  const deltas = {};
  for (const k of [...allKeys].sort()) {
    const b = beforeReadout.values?.[k];
    const a = afterReadout.values?.[k];
    if (typeof b === 'number' && typeof a === 'number') {
      deltas[k] = a - b;
    }
  }

  const violations = [];
  for (const [key, expectedDelta] of Object.entries(expectedDeltas)) {
    if (typeof deltas[key] !== 'number') {
      return {
        trusted: false,
        satisfied: false,
        contradicted: false,
        reason: `missing_expected_counter_key:${key}`,
        deltas,
        violations: [],
      };
    }
    if (deltas[key] !== expectedDelta) {
      violations.push({
        kind: 'expected_delta_mismatch',
        key,
        expected_delta: expectedDelta,
        actual_delta: deltas[key],
        before: beforeReadout.values[key],
        after: afterReadout.values[key],
      });
    }
  }

  for (const key of forbiddenZero) {
    if (typeof deltas[key] !== 'number') {
      return {
        trusted: false,
        satisfied: false,
        contradicted: false,
        reason: `missing_forbidden_counter_key:${key}`,
        deltas,
        violations: [],
      };
    }
    if (deltas[key] !== 0) {
      violations.push({
        kind: 'unexpected_side_effect',
        key,
        expected_delta: 0,
        actual_delta: deltas[key],
        before: beforeReadout.values[key],
        after: afterReadout.values[key],
      });
    }
  }

  const contradicted = violations.length > 0;
  return {
    trusted: true,
    satisfied: !contradicted,
    contradicted,
    reason: contradicted ? 'independent_readback_contradicts_expected_semantics' : null,
    deltas,
    violations,
  };
}

function makeRefutationId(prefix = 'refut') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function isLocalTrustedSource(source) {
  if (typeof source !== 'string' || !source.trim()) return false;
  const s = source.trim();
  if (/^https?:\/\//i.test(s) || /^ftp:\/\//i.test(s) || /^external/i.test(s)) return false;
  return (
    s === 'local_sqlite_runtime' ||
    s === 'local_evidence_file' ||
    s.startsWith('local_evidence_file:')
  );
}

function verifyTargetIdentityMatch(resolved, ruleTarget) {
  if (!resolved || typeof resolved !== 'object') {
    return { ok: false, reason: 'missing_resolved_object' };
  }
  if (resolved.candidate_count !== 1) {
    return { ok: false, reason: `non_unique_candidate_count:${String(resolved.candidate_count)}` };
  }
  if (!ruleTarget || typeof ruleTarget !== 'object') {
    return { ok: false, reason: 'skill_missing_rule_target_spec' };
  }
  if (ruleTarget.type && resolved.control_type !== ruleTarget.type) {
    return {
      ok: false,
      reason: `control_type_mismatch:expected=${ruleTarget.type},actual=${String(resolved.control_type)}`,
    };
  }
  if (ruleTarget.name !== undefined && ruleTarget.name !== null && resolved.name !== ruleTarget.name) {
    return {
      ok: false,
      reason: `name_mismatch:expected=${ruleTarget.name},actual=${String(resolved.name)}`,
    };
  }
  if (
    ruleTarget.automation_id !== undefined &&
    ruleTarget.automation_id !== null &&
    resolved.automation_id !== ruleTarget.automation_id
  ) {
    return {
      ok: false,
      reason: `automation_id_mismatch:expected=${ruleTarget.automation_id},actual=${String(resolved.automation_id)}`,
    };
  }
  if (Array.isArray(ruleTarget.ancestor_path)) {
    if (resolved.ancestor_path_completeness !== 'complete' || !Array.isArray(resolved.ancestor_path)) {
      return { ok: false, reason: 'resolved_missing_complete_ancestor_path' };
    }
    const expectedJson = JSON.stringify(ruleTarget.ancestor_path);
    const actualJson = JSON.stringify(resolved.ancestor_path);
    if (expectedJson !== actualJson) {
      return { ok: false, reason: `ancestor_path_mismatch:expected=${expectedJson},actual=${actualJson}` };
    }
  }
  return {
    ok: true,
    identity: {
      control_type: resolved.control_type,
      name: resolved.name,
      automation_id: resolved.automation_id ?? null,
      runtime_id: resolved.runtime_id ?? null,
      ancestor_path: resolved.ancestor_path ?? null,
      match_basis: resolved.match_basis ?? null,
      candidate_count: resolved.candidate_count,
      window: resolved.window ?? null,
    },
  };
}

export function isRealCollectorCapture(captureRow) {
  if (!captureRow) return { ok: false, reason: 'capture_row_missing' };
  if (captureRow.collector_name !== 'orca-uia') {
    return { ok: false, reason: `untrusted_collector_name:${String(captureRow.collector_name)}` };
  }
  const buildLabel = String(captureRow.collector_build || '').toLowerCase();
  if (!buildLabel || buildLabel.includes('synthetic') || buildLabel.includes('mock') || buildLabel.includes('fake')) {
    return { ok: false, reason: `synthetic_collector_build:${String(captureRow.collector_build)}` };
  }
  let fp = null;
  try {
    fp = JSON.parse(captureRow.build_fingerprint_json || 'null');
  } catch {
    return { ok: false, reason: 'invalid_build_fingerprint_json' };
  }
  if (!fp || typeof fp.git_head !== 'string' || !/^[0-9a-f]{40}$/i.test(fp.git_head)) {
    return { ok: false, reason: 'missing_valid_git_head_in_build_fingerprint' };
  }
  if (typeof fp.source_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(fp.source_sha256) || /^0{64}$/.test(fp.source_sha256)) {
    return { ok: false, reason: 'invalid_or_zero_source_sha256_in_build_fingerprint' };
  }
  if (!Number.isInteger(captureRow.window_pid) || captureRow.window_pid <= 0) {
    return { ok: false, reason: 'invalid_capture_window_pid' };
  }
  if (!Number.isInteger(captureRow.window_hwnd_dec) || captureRow.window_hwnd_dec === 0) {
    return { ok: false, reason: 'invalid_capture_window_hwnd' };
  }
  return { ok: true };
}

function reconstructReadoutForRefutation(db, captureId, storedReadout, expectedEffect) {
  if (isJsonFileEffect(expectedEffect)) {
    if (storedReadout && storedReadout.source === 'external_json_file_readback') {
      if (storedReadout.capture_id && storedReadout.capture_id !== captureId) {
        return {
          tampered: true,
          trusted: false,
          reason: `stored_json_readout_capture_mismatch:expected=${captureId},actual=${storedReadout.capture_id}`,
        };
      }
      if (storedReadout.exists === false) {
        return parseJsonFileReadout(null, {
          filePath: storedReadout.file_path ?? null,
          captureId,
          stepIndex: storedReadout.step_index ?? null,
          phase: storedReadout.phase ?? null,
          exists: false,
          expectedEffect,
          readAt: storedReadout.read_at ?? null,
        });
      }
      if (typeof storedReadout.raw_content === 'string') {
        const actualSha = sha256Hex(Buffer.from(storedReadout.raw_content, 'utf8'));
        if (storedReadout.sha256 && actualSha !== storedReadout.sha256) {
          return {
            tampered: true,
            trusted: false,
            reason: `stored_json_file_sha256_mismatch:expected=${storedReadout.sha256},actual=${actualSha}`,
          };
        }
        return parseJsonFileReadout(storedReadout.raw_content, {
          filePath: storedReadout.file_path ?? null,
          captureId,
          stepIndex: storedReadout.step_index ?? null,
          phase: storedReadout.phase ?? null,
          exists: true,
          sizeBytes: Buffer.byteLength(storedReadout.raw_content, 'utf8'),
          sha256: actualSha,
          expectedEffect,
          readAt: storedReadout.read_at ?? null,
        });
      }
      return {
        trusted: false,
        reason: storedReadout.reason || 'stored_json_readout_untrusted',
        capture_id: captureId,
      };
    }
    return extractIndependentReadoutFromDb(db, captureId, expectedEffect);
  }

  if (expectedEffect?.kind === 'composite') {
    const subs = Array.isArray(expectedEffect.effects) ? expectedEffect.effects : [];
    const items = subs.map((sub, i) =>
      reconstructReadoutForRefutation(db, captureId, storedReadout?.items?.[i], sub)
    );
    const tamperedItem = items.find((x) => x?.tampered);
    if (tamperedItem) return tamperedItem;
    const firstUntrusted = items.find((x) => !x?.trusted);
    return {
      trusted: !firstUntrusted,
      reason: firstUntrusted ? firstUntrusted.reason : null,
      source: 'composite_readout',
      capture_id: captureId,
      items,
    };
  }

  return extractIndependentReadoutFromDb(db, captureId, expectedEffect);
}

function ensureRefutationTablesExist(db) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_refutation_audit'")
    .get();
  if (!row) {
    const err = new Error('SCHEMA_V4_REQUIRED: Run migrate --version 4 before submitting refutations');
    err.code = 'SCHEMA_V4_REQUIRED';
    throw err;
  }
}

export function verifyAndSubmitSkillRefutation(
  db,
  {
    skillId,
    skillVersion,
    claimId,
    runId,
    captureId = null,
    postCaptureId = null,
    actionRequestKey = null,
    actionStepIndex = null,
    evidenceHashes = null,
    claimedContradiction = null,
    reason = 'Verified real-machine semantic contradiction',
    triggerSource = 'cli_explicit',
    evidenceSource = 'local_sqlite_runtime',
    actor = 'refutation-verifier',
    nowUtc = new Date().toISOString(),
  }
) {
  ensureRefutationTablesExist(db);

  const normalizedTrigger = triggerSource === 'runtime_auto' ? 'runtime_auto' : 'cli_explicit';
  const requestPayload = canonicalizeValue({
    skill_id: skillId ?? null,
    skill_version: skillVersion ?? null,
    claim_id: claimId ?? null,
    run_id: runId ?? null,
    capture_id: captureId ?? null,
    post_capture_id: postCaptureId ?? null,
    action_request_key: actionRequestKey ?? null,
    action_step_index: actionStepIndex ?? null,
    evidence_hashes: evidenceHashes ?? null,
    claimed_contradiction: claimedContradiction ?? null,
    reason: reason ?? null,
    evidence_source: evidenceSource ?? null,
  });
  const requestEvidenceSha256 = sha256Hex(Buffer.from(JSON.stringify(requestPayload), 'utf8'));

  const persistRejected = (code, rejectionReason, extra = {}) => {
    const refutationId = makeRefutationId('refut_rej');
    const scopeJson = JSON.stringify({
      skill_id: skillId ?? null,
      skill_version: skillVersion ?? null,
      claim_id: claimId ?? null,
      version_permission_rule: REFUTATION_POLICY.version_permission_rule,
    });
    const resultObj = {
      ok: false,
      accepted: false,
      status: 'rejected',
      code,
      reason: rejectionReason,
      persisted_rejection_audit: true,
      mutated_skill_or_claim: false,
      ...extra,
    };
    runInTransaction(db, () => {
      db.prepare(`
        INSERT INTO skill_refutation_audit (
          refutation_id, refutation_key, trigger_source, outcome, rejection_code, rejection_reason,
          skill_id, skill_version, claim_id, run_id, capture_id, post_capture_id,
          action_request_key, action_step_index, evidence_source, evidence_sha256,
          scope_json, target_identity_json, contradiction_json, result_json, actor, created_at
        ) VALUES (?, NULL, ?, 'rejected', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        refutationId,
        normalizedTrigger,
        code,
        rejectionReason,
        String(skillId || '(missing)'),
        String(skillVersion || '(missing)'),
        claimId ?? null,
        runId ?? null,
        captureId ?? null,
        postCaptureId ?? null,
        actionRequestKey ?? null,
        Number.isInteger(actionStepIndex) ? actionStepIndex : null,
        String(evidenceSource || '(missing)'),
        requestEvidenceSha256,
        scopeJson,
        JSON.stringify(extra.target_identity || {}),
        JSON.stringify(extra.contradiction || {}),
        JSON.stringify(resultObj),
        actor,
        nowUtc
      );
    });
    return {
      ...resultObj,
      refutation_id: refutationId,
      evidence_sha256: requestEvidenceSha256,
    };
  };

  // Gate 1: Required fields & trusted local evidence source
  if (
    !skillId ||
    !skillVersion ||
    !claimId ||
    !runId ||
    !captureId ||
    !actionRequestKey ||
    !Number.isInteger(actionStepIndex)
  ) {
    return persistRejected(
      'REFUTE_BAD_ARGS',
      'Required fields missing: skillId, skillVersion, claimId, runId, captureId, actionRequestKey, and integer actionStepIndex are required.'
    );
  }
  if (!isLocalTrustedSource(evidenceSource)) {
    return persistRejected(
      'REFUTE_UNTRUSTED_SOURCE',
      `Evidence source '${String(evidenceSource)}' is not a trusted local SQLite-backed evidence source.`
    );
  }

  // Gate 2: Skill definition & version permission
  const skill = db
    .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
    .get(skillId, skillVersion);
  if (!skill) {
    return persistRejected('REFUTE_SKILL_NOT_FOUND', `Skill ${skillId}@${skillVersion} does not exist in SQLite.`);
  }
  if (skill.status === 'deprecated') {
    return persistRejected(
      'REFUTE_VERSION_DEPRECATED',
      `Skill ${skillId}@${skillVersion} is already deprecated and cannot be refuted.`
    );
  }

  // Gate 3: Claim existence & binding to this exact Skill version
  const claimRow = db.prepare('SELECT * FROM claim WHERE claim_id = ?').get(claimId);
  if (!claimRow) {
    return persistRejected('REFUTE_CLAIM_NOT_FOUND', `Claim ${claimId} does not exist in SQLite.`);
  }
  const claimRef = db
    .prepare('SELECT * FROM skill_claim_ref WHERE skill_id = ? AND version = ? AND claim_id = ?')
    .get(skillId, skillVersion, claimId);
  if (!claimRef) {
    return persistRejected(
      'REFUTE_CLAIM_NOT_BOUND_TO_SKILL_VERSION',
      `Claim ${claimId} is not referenced by ${skillId}@${skillVersion}.`
    );
  }

  // Gate 4: Recorded real run in SQLite (NEVER trust external JSON alone!)
  const runRow = db.prepare('SELECT rowid AS _rowid, * FROM skill_run WHERE run_id = ?').get(runId);
  if (!runRow) {
    return persistRejected(
      'REFUTE_MISSING_RUN_RECORD',
      `Run ${runId} is not recorded in SQLite skill_run; external JSON cannot self-certify execution.`
    );
  }
  if (runRow.skill_id !== skillId || runRow.version !== skillVersion) {
    return persistRejected(
      'REFUTE_VERSION_SCOPE_MISMATCH',
      `Run ${runId} belongs to ${runRow.skill_id}@${runRow.version}, cannot be used to refute ${skillId}@${skillVersion}.`,
      { run_skill_id: runRow.skill_id, run_skill_version: runRow.version }
    );
  }
  if (runRow.is_dry_run === 1) {
    return persistRejected(
      'REFUTE_SYNTHETIC_OR_DRY_RUN_REJECTED',
      `Run ${runId} is marked is_dry_run=1 in SQLite and cannot refute a Skill.`
    );
  }
  if (runRow.is_replay === 1) {
    return persistRejected(
      'REFUTE_REPLAY_REJECTED',
      `Run ${runId} is marked is_replay=1 in SQLite; replay evidence is rejected and persisted as a rejected audit record.`
    );
  }

  // Detect hidden replay: capture_id or action_step already consumed by an EARLIER non-replay skill_run
  const priorReplayMatch = db
    .prepare(`
      SELECT run_id, capture_id, action_request_key, action_step_index
      FROM skill_run
      WHERE rowid < ?
        AND is_replay = 0
        AND (
          (capture_id = ? AND post_capture_id IS ?)
          OR (action_request_key = ? AND action_step_index = ?)
        )
      LIMIT 1
    `)
    .get(runRow._rowid, captureId, postCaptureId ?? runRow.post_capture_id ?? null, actionRequestKey, actionStepIndex);
  if (priorReplayMatch) {
    return persistRejected(
      'REFUTE_REPLAY_REJECTED',
      `Evidence for run ${runId} replays capture/action already recorded under earlier run ${priorReplayMatch.run_id}.`,
      { replayed_from_run_id: priorReplayMatch.run_id }
    );
  }

  // Cross-check run record links to capture, post_capture, and action_step
  if (runRow.capture_id !== captureId) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Submitted capture_id (${captureId}) does not match recorded run.capture_id (${runRow.capture_id}).`
    );
  }
  const effectivePostCaptureId = postCaptureId ?? runRow.post_capture_id;
  if (postCaptureId !== null && runRow.post_capture_id !== postCaptureId) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Submitted post_capture_id (${postCaptureId}) does not match recorded run.post_capture_id (${String(runRow.post_capture_id)}).`
    );
  }
  if (runRow.action_request_key !== actionRequestKey || runRow.action_step_index !== actionStepIndex) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Submitted action (${actionRequestKey}#${actionStepIndex}) does not match recorded run action (${String(runRow.action_request_key)}#${String(runRow.action_step_index)}).`
    );
  }

  const preCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(captureId);
  if (!preCap) {
    return persistRejected('REFUTE_MISSING_CAPTURE_RECORD', `Capture ${captureId} does not exist in SQLite.`);
  }
  const preRealCheck = isRealCollectorCapture(preCap);
  if (!preRealCheck.ok) {
    return persistRejected(
      'REFUTE_SYNTHETIC_OR_DRY_RUN_REJECTED',
      `Pre-action capture ${captureId} failed real collector authenticity check: ${preRealCheck.reason}.`
    );
  }

  const actionStep = db
    .prepare('SELECT * FROM action_step WHERE request_key = ? AND step_index = ?')
    .get(actionRequestKey, actionStepIndex);
  if (!actionStep) {
    return persistRejected(
      'REFUTE_MISSING_ACTION_RECORD',
      `Action step (${actionRequestKey}, ${actionStepIndex}) does not exist in SQLite.`
    );
  }

  let postCap = null;
  if (effectivePostCaptureId) {
    postCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(effectivePostCaptureId);
    if (!postCap) {
      return persistRejected(
        'REFUTE_MISSING_CAPTURE_RECORD',
        `Post-action capture ${effectivePostCaptureId} does not exist in SQLite.`
      );
    }
    const postRealCheck = isRealCollectorCapture(postCap);
    if (!postRealCheck.ok) {
      return persistRejected(
        'REFUTE_SYNTHETIC_OR_DRY_RUN_REJECTED',
        `Post-action capture ${effectivePostCaptureId} failed real collector authenticity check: ${postRealCheck.reason}.`
      );
    }
    if (
      postCap.collector_instance_id !== preCap.collector_instance_id ||
      postCap.window_pid !== preCap.window_pid ||
      postCap.window_hwnd_dec !== preCap.window_hwnd_dec
    ) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Post-action capture ${effectivePostCaptureId} window/instance does not match pre-action capture ${captureId}.`
      );
    }
  }

  // Gate 5: Hash integrity & tamper cross-verification against authoritative SQLite raw blobs
  if (!preCap.raw_response_json) {
    return persistRejected('REFUTE_EVIDENCE_TAMPERED', `Pre-action capture ${captureId} raw_response_json is missing or pruned.`);
  }
  const recomputedPreCapSha = sha256Hex(Buffer.from(preCap.raw_response_json, 'utf8'));
  if (recomputedPreCapSha !== preCap.raw_response_sha256) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Pre-action capture ${captureId} raw_response_json SHA-256 mismatch against stored raw_response_sha256.`
    );
  }

  const recomputedActionSha = sha256Hex(Buffer.from(actionStep.raw_response_json, 'utf8'));
  if (recomputedActionSha !== actionStep.raw_response_sha256) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Action step (${actionRequestKey}#${actionStepIndex}) raw_response_json SHA-256 mismatch against stored raw_response_sha256.`
    );
  }

  let recomputedPostCapSha = null;
  if (postCap) {
    if (!postCap.raw_response_json) {
      return persistRejected('REFUTE_EVIDENCE_TAMPERED', `Post-action capture ${effectivePostCaptureId} raw_response_json is missing.`);
    }
    recomputedPostCapSha = sha256Hex(Buffer.from(postCap.raw_response_json, 'utf8'));
    if (recomputedPostCapSha !== postCap.raw_response_sha256) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Post-action capture ${effectivePostCaptureId} raw_response_json SHA-256 mismatch against stored raw_response_sha256.`
      );
    }
  }

  if (evidenceHashes && typeof evidenceHashes === 'object') {
    if (
      evidenceHashes.run_receipt_sha256 !== undefined &&
      evidenceHashes.run_receipt_sha256 !== runRow.receipt_sha256
    ) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Submitted run_receipt_sha256 (${String(evidenceHashes.run_receipt_sha256)}) differs from SQLite (${runRow.receipt_sha256}).`
      );
    }
    if (
      evidenceHashes.capture_raw_response_sha256 !== undefined &&
      evidenceHashes.capture_raw_response_sha256 !== preCap.raw_response_sha256
    ) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Submitted capture_raw_response_sha256 differs from SQLite stored hash.`
      );
    }
    if (
      evidenceHashes.action_raw_response_sha256 !== undefined &&
      evidenceHashes.action_raw_response_sha256 !== actionStep.raw_response_sha256
    ) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Submitted action_raw_response_sha256 differs from SQLite stored hash.`
      );
    }
    if (
      evidenceHashes.post_capture_raw_response_sha256 !== undefined &&
      (!postCap || evidenceHashes.post_capture_raw_response_sha256 !== postCap.raw_response_sha256)
    ) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `Submitted post_capture_raw_response_sha256 differs from SQLite stored hash.`
      );
    }
  }

  // Gate 6: Action actually executed & target identity matches Skill rule_spec
  let outcomes = null;
  let resolved = null;
  try {
    outcomes = actionStep.outcomes_json ? JSON.parse(actionStep.outcomes_json) : null;
    resolved = actionStep.resolved_json ? JSON.parse(actionStep.resolved_json) : null;
  } catch {
    return persistRejected('REFUTE_EVIDENCE_TAMPERED', 'Failed to parse action_step outcomes_json or resolved_json.');
  }

  if (actionStep.ok !== 1 || actionStep.is_error !== 0 || outcomes?.action_succeeded !== true) {
    return persistRejected(
      'REFUTE_ACTION_NOT_EXECUTED',
      `Action step (${actionRequestKey}#${actionStepIndex}) did not succeed (ok=${actionStep.ok}, error_code=${String(actionStep.error_code)}); location or execution failures cannot refute Skill semantics.`
    );
  }

  if (
    !resolved ||
    resolved.window?.hwnd_dec !== runRow.window_hwnd_dec ||
    resolved.window?.pid !== runRow.window_pid ||
    resolved.collector_instance_id !== runRow.collector_instance_id
  ) {
    return persistRejected(
      'REFUTE_TARGET_IDENTITY_MISMATCH',
      `Resolved action window/instance does not match recorded skill_run (${runRow.window_hwnd_dec}, pid ${runRow.window_pid}).`
    );
  }

  let ruleSpec = null;
  try {
    ruleSpec = JSON.parse(skill.rule_spec_json);
  } catch {
    return persistRejected('REFUTE_BAD_ARGS', `Invalid rule_spec_json on ${skillId}@${skillVersion}.`);
  }

  let storedRunReadback = null;
  try {
    storedRunReadback = runRow.readback_evidence_json ? JSON.parse(runRow.readback_evidence_json) : null;
  } catch {
    storedRunReadback = null;
  }

  let expectedTarget = ruleSpec.target;
  if (Array.isArray(ruleSpec.steps)) {
    const actSteps = ruleSpec.steps.filter((s) => s && s.op === 'act');
    if (actSteps.length > 0) {
      const dslIdx = storedRunReadback?.dsl_action_step_index;
      const matchedActStep =
        (Number.isInteger(dslIdx) ? actSteps.find((s) => s.action_step_index === dslIdx) : null) ||
        actSteps.find((s) => s.action === actionStep.action && verifyTargetIdentityMatch(resolved, s.selector).ok) ||
        actSteps.find((s) => s.action_step_index === actionStepIndex) ||
        actSteps[actSteps.length - 1];
      if (matchedActStep?.selector) {
        expectedTarget = matchedActStep.selector;
      }
    }
  }

  const targetCheck = verifyTargetIdentityMatch(resolved, expectedTarget);
  if (!targetCheck.ok) {
    return persistRejected(
      'REFUTE_TARGET_IDENTITY_MISMATCH',
      `Resolved target identity does not match Skill ${skillId}@${skillVersion}: ${targetCheck.reason}.`,
      { target_identity: resolved }
    );
  }

  // Gate 7: Independent trusted readback directly from SQLite pre/post capture observations & semantic contradiction
  if (!postCap) {
    return persistRejected(
      'REFUTE_UNTRUSTED_READBACK',
      `Run ${runId} has no recorded post-action capture in SQLite for independent readback verification.`
    );
  }

  const evalParams = storedRunReadback?.params && typeof storedRunReadback.params === 'object' ? storedRunReadback.params : null;
  const effectiveExpectedEffect = storedRunReadback?.resolved_expected_effect || ruleSpec.expected_effect;

  const beforeReadout = reconstructReadoutForRefutation(db, preCap.capture_id, storedRunReadback?.before, effectiveExpectedEffect);
  const afterReadout = reconstructReadoutForRefutation(db, postCap.capture_id, storedRunReadback?.after, effectiveExpectedEffect);
  if (beforeReadout?.tampered || afterReadout?.tampered) {
    return persistRejected(
      'REFUTE_EVIDENCE_TAMPERED',
      `Stored external file readout failed integrity check: ${beforeReadout?.tampered ? beforeReadout.reason : afterReadout.reason}.`,
      { target_identity: targetCheck.identity }
    );
  }
  const evalResult = evaluateSemanticEffect(beforeReadout, afterReadout, effectiveExpectedEffect, { params: evalParams });

  if (!evalResult.trusted) {
    return persistRejected(
      'REFUTE_UNTRUSTED_READBACK',
      `Independent readback from SQLite pre/post observations is untrusted: ${evalResult.reason}.`,
      {
        target_identity: targetCheck.identity,
        contradiction: { before: beforeReadout, after: afterReadout, eval: evalResult },
      }
    );
  }

  // Cross-check stored run readback_evidence_json if it declares untrusted
  if (storedRunReadback && storedRunReadback.trusted === false) {
    return persistRejected(
      'REFUTE_UNTRUSTED_READBACK',
      `Recorded skill_run.readback_evidence_json explicitly marks trusted=false (${String(storedRunReadback.reason || 'untrusted')}).`,
      { target_identity: targetCheck.identity }
    );
  }

  if (!evalResult.contradicted) {
    return persistRejected(
      'REFUTE_NO_SEMANTIC_CONTRADICTION',
      `Independent SQLite readback confirms expected semantic effect was satisfied (deltas=${JSON.stringify(evalResult.deltas)}); no contradiction exists.`,
      {
        target_identity: targetCheck.identity,
        contradiction: { before: beforeReadout, after: afterReadout, eval: evalResult },
      }
    );
  }

  // Cross-check claimedContradiction if supplied externally so tampered claims are rejected!
  if (claimedContradiction && typeof claimedContradiction === 'object') {
    if (claimedContradiction.deltas && JSON.stringify(canonicalizeValue(claimedContradiction.deltas)) !== JSON.stringify(canonicalizeValue(evalResult.deltas))) {
      return persistRejected(
        'REFUTE_EVIDENCE_TAMPERED',
        `External claimed deltas (${JSON.stringify(claimedContradiction.deltas)}) disagree with authoritative SQLite observation deltas (${JSON.stringify(evalResult.deltas)}).`,
        { target_identity: targetCheck.identity }
      );
    }
  }

  // Gate 8: Deterministic refutation key (idempotency) + Transactional state transition
  const contradictionObj = {
    expected_effect: effectiveExpectedEffect,
    before_readout: beforeReadout,
    after_readout: afterReadout,
    deltas: evalResult.deltas,
    violations: evalResult.violations,
    verified_authoritatively_from_sqlite: true,
  };
  const contradictionDigest = computeCanonicalDigest({
    deltas: evalResult.deltas,
    violations: evalResult.violations,
  });

  const refutationKey = computeCanonicalDigest({
    skill_id: skillId,
    skill_version: skillVersion,
    claim_id: claimId,
    run_id: runId,
    capture_id: preCap.capture_id,
    post_capture_id: postCap.capture_id,
    action_request_key: actionRequestKey,
    action_step_index: actionStepIndex,
    contradiction_digest: contradictionDigest,
  });

  const authoritativeHashes = {
    run_receipt_sha256: runRow.receipt_sha256,
    capture_raw_response_sha256: preCap.raw_response_sha256,
    action_raw_response_sha256: actionStep.raw_response_sha256,
    post_capture_raw_response_sha256: postCap.raw_response_sha256,
    request_evidence_sha256: requestEvidenceSha256,
  };
  const authoritativeEvidenceSha256 = computeCanonicalDigest(authoritativeHashes);

  const scopeObj = {
    skill_id: skillId,
    skill_version: skillVersion,
    claim_id: claimId,
    env_fingerprint: skill.env_fingerprint,
    window_pid: runRow.window_pid,
    window_hwnd_dec: runRow.window_hwnd_dec,
    collector_instance_id: runRow.collector_instance_id,
    version_permission_rule: REFUTATION_POLICY.version_permission_rule,
  };

  return runInTransaction(db, () => {
    const existingAccepted = db
      .prepare("SELECT * FROM skill_refutation_audit WHERE refutation_key = ? AND outcome = 'accepted'")
      .get(refutationKey);
    if (existingAccepted) {
      const currentSkill = db
        .prepare('SELECT status FROM skill_definition WHERE skill_id = ? AND version = ?')
        .get(skillId, skillVersion);
      return {
        ok: true,
        accepted: true,
        status: 'idempotent_noop',
        refutation_id: existingAccepted.refutation_id,
        refutation_key: refutationKey,
        skill_id: skillId,
        skill_version: skillVersion,
        skill_status: currentSkill?.status ?? 'needs_revision',
        claim_id: claimId,
        evidence_sha256: existingAccepted.evidence_sha256,
        authoritative_hashes: authoritativeHashes,
        contradiction: contradictionObj,
      };
    }

    const refutationId = makeRefutationId('refut_acc');
    const skillNow = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, skillVersion);
    const fromStatus = skillNow.status;
    const toStatus = fromStatus === 'needs_revision' ? 'needs_revision' : 'needs_revision';

    // Record claim_refutation + mark claim rejected
    const existingClaimRef = db.prepare('SELECT claim_id FROM claim_refutation WHERE claim_id = ?').get(claimId);
    if (!existingClaimRef) {
      db.prepare(`
        INSERT INTO claim_refutation (claim_id, reason, refuted_by, evidence_json, refuted_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        claimId,
        reason,
        actor,
        JSON.stringify({
          refutation_id: refutationId,
          refutation_key: refutationKey,
          skill_id: skillId,
          skill_version: skillVersion,
          run_id: runId,
          authoritative_hashes: authoritativeHashes,
          contradiction: contradictionObj,
        }),
        nowUtc
      );
    }

    db.prepare(`
      UPDATE claim
      SET status = 'rejected', verified = 0,
          verification_notes = COALESCE(verification_notes || ' | ', '') || ?
      WHERE claim_id = ?
    `).run(`REFUTED(${nowUtc}, ${refutationId}): ${reason}`, claimId);

    // Transition ONLY the explicitly scoped (skill_id, skill_version) to needs_revision
    let skillTransitioned = false;
    if (fromStatus === 'candidate' || fromStatus === 'verified') {
      db.prepare(`
        UPDATE skill_definition
        SET status = 'needs_revision', updated_at = ?
        WHERE skill_id = ? AND version = ?
      `).run(nowUtc, skillId, skillVersion);

      db.prepare(`
        INSERT INTO skill_state_audit (
          skill_id, version, from_status, to_status, trigger_kind, reason,
          evidence_json, actor, transitioned_at
        ) VALUES (?, ?, ?, 'needs_revision', ?, ?, ?, ?, ?)
      `).run(
        skillId,
        skillVersion,
        fromStatus,
        normalizedTrigger === 'runtime_auto' ? 'runtime_auto_refuted' : 'explicit_cli_refuted',
        `Verified semantic counterexample (${refutationId}) refuted claim ${claimId}: ${reason}`,
        JSON.stringify({
          refutation_id: refutationId,
          refutation_key: refutationKey,
          trigger_source: normalizedTrigger,
          claim_id: claimId,
          run_id: runId,
          evidence_source: evidenceSource,
          evidence_sha256: authoritativeEvidenceSha256,
          authoritative_hashes: authoritativeHashes,
          contradiction: contradictionObj,
        }),
        actor,
        nowUtc
      );
      skillTransitioned = true;
    }

    const resultSummary = {
      ok: true,
      accepted: true,
      status: 'refuted',
      refutation_id: refutationId,
      refutation_key: refutationKey,
      trigger_source: normalizedTrigger,
      skill_id: skillId,
      skill_version: skillVersion,
      from_status: fromStatus,
      to_status: toStatus,
      skill_transitioned: skillTransitioned,
      claim_id: claimId,
      claim_status: 'rejected',
      authoritative_hashes: authoritativeHashes,
    };

    db.prepare(`
      INSERT INTO skill_refutation_audit (
        refutation_id, refutation_key, trigger_source, outcome, rejection_code, rejection_reason,
        skill_id, skill_version, claim_id, run_id, capture_id, post_capture_id,
        action_request_key, action_step_index, evidence_source, evidence_sha256,
        scope_json, target_identity_json, contradiction_json, result_json, actor, created_at
      ) VALUES (?, ?, ?, 'accepted', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      refutationId,
      refutationKey,
      normalizedTrigger,
      skillId,
      skillVersion,
      claimId,
      runId,
      preCap.capture_id,
      postCap.capture_id,
      actionRequestKey,
      actionStepIndex,
      evidenceSource,
      authoritativeEvidenceSha256,
      JSON.stringify(scopeObj),
      JSON.stringify(targetCheck.identity),
      JSON.stringify(contradictionObj),
      JSON.stringify(resultSummary),
      actor,
      nowUtc
    );

    return {
      ...resultSummary,
      evidence_sha256: authoritativeEvidenceSha256,
      target_identity: targetCheck.identity,
      contradiction: contradictionObj,
    };
  });
}

export function loadLocalRefutationInputFile(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    const err = new Error(`REFUTE_INPUT_FILE_NOT_FOUND: ${abs}`);
    err.code = 'REFUTE_INPUT_FILE_NOT_FOUND';
    throw err;
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = JSON.parse(raw);
  return {
    absPath: abs,
    fileSha256: sha256Hex(Buffer.from(raw, 'utf8')),
    payload: parsed,
  };
}
