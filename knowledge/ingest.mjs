import fs from 'node:fs';
import path from 'node:path';
import { runInTransaction, sha256Hex } from './schema.mjs';
import {
  computeWindowContextKey,
  isReadableControlType,
  nfc,
  normalizeRuntimeId,
  resolveCaptureObjectBindings,
  verifyAndComputeAncestryForNodes,
} from './identity.mjs';

export function parseIsoTimestampWithTimezoneStrict(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Require explicit ISO date + time + timezone offset (Z or ±HH:MM or ±HHMM)
  const isoTzRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
  if (!isoTzRe.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

export function unwrapMcpResponse(input, rawTextOverride = null) {
  const rawText = rawTextOverride !== null ? rawTextOverride : typeof input === 'string' ? input : JSON.stringify(input);
  const rawSha256 = sha256Hex(Buffer.from(rawText, 'utf8'));
  const parsed = typeof input === 'string' ? JSON.parse(input) : input;

  let rpcEnvelope = null;
  let mcpResult = null;
  let payload = null;
  let isError = false;
  let textContent = null;

  if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && ('result' in parsed || 'error' in parsed)) {
    rpcEnvelope = parsed;
    if (parsed.error) {
      return {
        rawText,
        rawSha256,
        isRpcError: true,
        rpcError: parsed.error,
        isError: true,
        mcpResult: null,
        payload: parsed.error,
        textContent: JSON.stringify(parsed.error),
      };
    }
    mcpResult = parsed.result;
  } else if (parsed && typeof parsed === 'object' && ('content' in parsed || 'structuredContent' in parsed || 'isError' in parsed)) {
    mcpResult = parsed;
  } else {
    payload = parsed;
  }

  if (mcpResult) {
    isError = Boolean(mcpResult.isError);
    if (Array.isArray(mcpResult.content) && mcpResult.content[0] && typeof mcpResult.content[0].text === 'string') {
      textContent = mcpResult.content[0].text;
    }
    if (mcpResult.structuredContent && typeof mcpResult.structuredContent === 'object') {
      payload = mcpResult.structuredContent;
    } else if (textContent) {
      const t = textContent.trimStart();
      if (t.startsWith('{') || t.startsWith('[')) {
        try {
          payload = JSON.parse(textContent);
        } catch {
          payload = { text: textContent };
        }
      } else {
        payload = { text: textContent };
      }
    }
  }

  return {
    rawText,
    rawSha256,
    isRpcError: false,
    rpcError: null,
    isError,
    mcpResult,
    payload,
    textContent,
    rpcEnvelope,
  };
}

function writeReceipt(receiptDir, subdir, prefix, rawSha256, bodyObj) {
  if (!receiptDir) return null;
  const dir = path.join(receiptDir, subdir);
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${prefix}-${rawSha256.slice(0, 12)}.json`;
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, JSON.stringify(bodyObj, null, 2) + '\n', 'utf8');
  return fullPath;
}

export function validateCaptureEnvelope(capture, { requireGeneration = false } = {}) {
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) {
    return { ok: false, kind: 'invalid_envelope', reason: 'missing_capture_object', missingFields: ['capture'] };
  }

  // Legacy response missing birth certificate (build_fingerprint) or required generation
  if (!capture.collector || typeof capture.collector !== 'object' || !capture.collector.build_fingerprint) {
    return {
      ok: false,
      kind: 'unimported_legacy',
      reason: 'missing_build_fingerprint',
      missingFields: ['collector.build_fingerprint'],
    };
  }

  const scopeMode = capture.scope && typeof capture.scope === 'object' ? capture.scope.mode : null;
  const isFullSnapshot = scopeMode === 'full_snapshot' || capture.tool === 'app_snapshot';
  if (isFullSnapshot && (capture.snapshot_generation === null || capture.snapshot_generation === undefined)) {
    return {
      ok: false,
      kind: 'unimported_legacy',
      reason: 'missing_snapshot_generation',
      missingFields: ['snapshot_generation'],
    };
  }

  const missing = [];
  if (typeof capture.capture_id !== 'string' || !capture.capture_id) missing.push('capture_id');
  if (parseIsoTimestampWithTimezoneStrict(capture.captured_at) === null) missing.push('captured_at(with_timezone)');
  if (typeof capture.tool !== 'string' || !capture.tool) missing.push('tool');
  if (typeof capture.collector.instance_id !== 'string' || !capture.collector.instance_id) missing.push('collector.instance_id');
  if (typeof capture.collector.name !== 'string' || !capture.collector.name) missing.push('collector.name');
  if (typeof capture.collector.version !== 'string' || !capture.collector.version) missing.push('collector.version');
  if (typeof capture.protocol_version !== 'string' || !capture.protocol_version) missing.push('protocol_version');
  if (!capture.effective_params || typeof capture.effective_params !== 'object') missing.push('effective_params');
  if (!capture.counts || typeof capture.counts !== 'object') missing.push('counts');
  if (!capture.scope || typeof capture.scope !== 'object') missing.push('scope');

  if (requireGeneration || isFullSnapshot) {
    if (!Number.isInteger(capture.snapshot_generation) || capture.snapshot_generation <= 0) {
      missing.push('snapshot_generation(positive_integer)');
    }
  } else if (capture.snapshot_generation !== null && capture.snapshot_generation !== undefined) {
    if (!Number.isInteger(capture.snapshot_generation) || capture.snapshot_generation < 0) {
      missing.push('snapshot_generation(integer_or_null)');
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      kind: 'invalid_envelope',
      reason: 'invalid_capture_envelope_fields',
      missingFields: missing,
    };
  }

  return { ok: true };
}

function parseQualifiedId(qualifiedId) {
  if (typeof qualifiedId !== 'string') return null;
  const m = /^([a-zA-Z0-9_]+)@g(\d+):(.+)$/.exec(qualifiedId);
  if (!m) return null;
  return { ephemeralId: m[1], generation: Number(m[2]), collectorInstanceId: m[3] };
}

function buildActionChangeObservations(changed, captureGen) {
  if (!changed || typeof changed !== 'object') return [];
  const items = [];
  const categories = [
    ['added', '/changed/added'],
    ['removed', '/changed/removed'],
    ['enabled_changed', '/changed/enabled_changed'],
  ];
  for (const [key, basePtr] of categories) {
    const arr = Array.isArray(changed[key]) ? changed[key] : [];
    for (let i = 0; i < arr.length; i++) {
      const entry = String(arr[i]);
      const sepIdx = entry.indexOf('|');
      const controlType = sepIdx >= 0 ? entry.slice(0, sepIdx) : null;
      const name = sepIdx >= 0 ? entry.slice(sepIdx + 1) : entry;
      items.push({
        sourceKind: 'action_change',
        jsonPointer: `${basePtr}/${i}`,
        ephemeralId: null,
        qualifiedId: null,
        generation: captureGen,
        captureGeneration: captureGen,
        generationConflict: 0,
        generationConflictReason: null,
        runtimeIdNorm: null,
        runtimeIdReadable: false,
        runtimeIdStatus: null,
        automationId: null,
        automationIdReadable: false,
        name,
        nameReadable: typeof name === 'string',
        controlType,
        controlTypeReadable: isReadableControlType(controlType),
        depth: null,
        enabled: null,
        unreadable: 0,
        rectJson: null,
        stateJson: JSON.stringify({ change_kind: key, raw: entry }),
        ancestorPath: null,
        ancestorPathCompleteness: 'unknown',
        eventMatchStatus: 'not_attempted',
        unmatched: 1,
        unmatchedReason: 'action_changes_diff_summary_only',
        alignmentBasis: null,
        rawItemSha256: sha256Hex(Buffer.from(JSON.stringify({ key, entry }), 'utf8')),
      });
    }
  }
  return items;
}

export function ingestCaptureEnvelopeTx(
  db,
  {
    capture,
    nodes = null,
    ancestry = null,
    events = null,
    changes = null,
    changedSummary = null,
    rawText,
    rawSha256,
    applicationKey = null,
    baselineCaptureId = null,
    pinned = false,
    receiptDir = null,
    nowUtc = new Date().toISOString(),
    injectFailAtOrdinal = null,
  }
) {
  const captureId = capture.capture_id;
  const existing = db
    .prepare('SELECT capture_id, raw_response_sha256, raw_pruned_at FROM capture WHERE capture_id = ?')
    .get(captureId);
  if (existing) {
    if (existing.raw_response_sha256 === rawSha256) {
      return { status: 'idempotent_noop', captureId, rawSha256 };
    }
    const err = new Error(
      `CAPTURE_CONFLICT: capture_id=${captureId} already exists with sha256=${existing.raw_response_sha256}, incoming sha256=${rawSha256}`
    );
    err.code = 'CAPTURE_CONFLICT';
    err.existingSha256 = existing.raw_response_sha256;
    err.incomingSha256 = rawSha256;
    throw err;
  }

  if (baselineCaptureId) {
    const baseRow = db
      .prepare('SELECT capture_id, captured_at FROM capture WHERE capture_id = ?')
      .get(baselineCaptureId);
    if (baseRow) {
      const baseMs = parseIsoTimestampWithTimezoneStrict(baseRow.captured_at);
      const curMs = parseIsoTimestampWithTimezoneStrict(capture.captured_at);
      if (baseMs !== null && curMs !== null && curMs < baseMs) {
        const err = new Error(
          `OUT_OF_ORDER_TIMESTAMP: capture ${captureId} (${capture.captured_at}) precedes baseline ${baselineCaptureId} (${baseRow.captured_at})`
        );
        err.code = 'OUT_OF_ORDER_TIMESTAMP';
        throw err;
      }
    }
  }

  const scope = capture.scope || {};
  const counts = capture.counts || {};
  const effectiveParams = capture.effective_params || {};
  const collector = capture.collector || {};
  const fp = collector.build_fingerprint || {};
  const win = capture.window || {};

  const purpose = scope.mode || (capture.tool === 'app_snapshot' ? 'full_snapshot' : capture.tool);
  const captureGen =
    capture.snapshot_generation === null || capture.snapshot_generation === undefined
      ? null
      : Number(capture.snapshot_generation);

  const windowPid = Number.isInteger(win.pid) ? win.pid : win.pid != null ? Number(win.pid) : null;
  const windowHwndDec =
    Number.isInteger(win.hwnd_dec) ? win.hwnd_dec : win.hwnd_dec != null ? Number(win.hwnd_dec) : null;
  const collectorInstanceId = collector.instance_id;
  const windowContextKey = computeWindowContextKey({
    collector_instance_id: collectorInstanceId,
    pid: windowPid,
    hwnd_dec: windowHwndDec,
  });

  const resolvedAppKey = nfc(
    applicationKey ||
      capture.application_key ||
      (win && typeof win.application_key === 'string' ? win.application_key : null)
  );

  const gitDirty =
    fp.git_dirty === true ? 1 : fp.git_dirty === false ? 0 : null;
  const elapsedMs =
    typeof counts.elapsed_ms === 'number'
      ? Math.trunc(counts.elapsed_ms)
      : typeof capture.elapsed_ms === 'number'
        ? Math.trunc(capture.elapsed_ms)
        : null;

  const pagination = scope.pagination && typeof scope.pagination === 'object' ? scope.pagination : {};
  const subscriptionId = effectiveParams.subscription_id || null;
  const cursorIn = effectiveParams.since || pagination.since_cursor || null;
  const cursorOut = pagination.next_cursor || null;

  db.prepare(`
    INSERT INTO capture (
      capture_id, captured_at, tool, purpose, baseline_capture_id,
      subscription_id, cursor_in, cursor_out,
      collector_name, collector_instance_id, collector_version, collector_build,
      build_fingerprint_json, source_sha256, git_head, git_dirty, protocol_version,
      window_hwnd_hex, window_hwnd_dec, window_pid, window_title,
      application_key, window_context_key, generation, snapshot_token,
      effective_params_json, counts_json, scope_json, elapsed_ms,
      raw_response_json, raw_response_sha256, raw_pruned_at, pinned, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    captureId,
    capture.captured_at,
    capture.tool,
    purpose,
    baselineCaptureId || null,
    subscriptionId,
    cursorIn,
    cursorOut,
    collector.name,
    collectorInstanceId,
    collector.version,
    collector.build || null,
    JSON.stringify(fp),
    fp.source_sha256 || null,
    fp.git_head || null,
    gitDirty,
    capture.protocol_version,
    win.hwnd || null,
    windowHwndDec,
    windowPid,
    win.title ?? null,
    resolvedAppKey,
    windowContextKey ? JSON.stringify(windowContextKey) : null,
    captureGen,
    capture.snapshot_token || null,
    JSON.stringify(effectiveParams),
    JSON.stringify(counts),
    JSON.stringify(scope),
    elapsedMs,
    rawText,
    rawSha256,
    pinned ? 1 : 0,
    nowUtc
  );

  // Build observation records
  let prepared = [];
  let ancestryVerification = null;
  if (Array.isArray(nodes)) {
    const ancOutcome = verifyAndComputeAncestryForNodes(nodes, {
      ancestry,
      capture,
      scope,
      effectiveParams,
    });
    const ancestorInfos = ancOutcome.results;
    ancestryVerification = ancOutcome.summary;
    prepared = nodes.map((n, i) => {
      const qParsed = parseQualifiedId(n.qualified_id);
      let genConflict = 0;
      let genConflictReason = null;
      if (qParsed) {
        if (captureGen !== null && qParsed.generation !== captureGen) {
          genConflict = 1;
          genConflictReason = `qualified_id_generation_mismatch:${qParsed.generation}!=${captureGen}`;
        } else if (qParsed.collectorInstanceId !== collectorInstanceId) {
          genConflict = 1;
          genConflictReason = `qualified_id_instance_mismatch:${qParsed.collectorInstanceId}!=${collectorInstanceId}`;
        }
      }
      const ridNorm = normalizeRuntimeId(n.runtime_id);
      const ridStatus = n.runtime_id_status || (ridNorm ? 'ok' : 'missing');
      const ridReadable = ridNorm !== null && ridStatus !== 'unreadable';
      const aidReadable = typeof n.automation_id === 'string' && n.automation_id.length > 0;
      const nameReadable = typeof n.name === 'string';
      const ctReadable = isReadableControlType(n.type);
      const anc = ancestorInfos[i];
      return {
        sourceKind: 'snapshot_node',
        jsonPointer: `/nodes/${i}`,
        ephemeralId: n.id || null,
        qualifiedId: n.qualified_id || null,
        generation: qParsed ? qParsed.generation : captureGen,
        captureGeneration: captureGen,
        generationConflict: genConflict,
        generationConflictReason: genConflictReason,
        runtimeIdNorm: ridNorm,
        runtimeIdReadable: ridReadable,
        runtimeIdStatus: ridStatus,
        automationId: aidReadable ? n.automation_id : null,
        automationIdReadable: aidReadable,
        name: nameReadable ? n.name : null,
        nameReadable,
        controlType: ctReadable ? n.type : n.type ?? null,
        controlTypeReadable: ctReadable,
        depth: typeof n.depth === 'number' ? n.depth : null,
        enabled: n.enabled === true ? 1 : n.enabled === false ? 0 : null,
        unreadable: n.unreadable ? 1 : 0,
        rectJson: n.rect ? JSON.stringify(n.rect) : null,
        stateJson: n.state ? JSON.stringify(n.state) : null,
        ancestorPath: anc.ancestorPath,
        ancestorPathCompleteness: anc.completeness,
        ancestryReason: anc.ancestryReason || null,
        ancestryRejected: Boolean(anc.rejected),
        ancestrySource: anc.source || null,
        ancestorRefs: anc.ancestorRefs || [],
        parentRef: anc.parentRef ?? null,
        ancestryAnomalies: anc.anomalies || [],
        rawItemSha256: sha256Hex(Buffer.from(JSON.stringify(n), 'utf8')),
      };
    });
  } else if (Array.isArray(events) || Array.isArray(changes)) {
    const arr = Array.isArray(events) ? events : changes;
    const basePtr = Array.isArray(events) ? '/events' : '/changes';
    prepared = arr.map((ev, i) => {
      const node = ev.node || null;
      const nodeSnap = node && node.snapshot !== null && node.snapshot !== undefined ? Number(node.snapshot) : null;
      const isGenMismatch =
        node?.alignment_reason === 'generation_mismatch' ||
        (nodeSnap !== null && captureGen !== null && nodeSnap !== captureGen);
      const ridNorm = node ? normalizeRuntimeId(node.runtime_id) : null;
      const ct = node ? node.type ?? null : ev.kind === 'window_opened' ? 'Window' : null;
      const nm = node ? node.name ?? null : ev.window?.title ?? null;
      const aid = node && typeof node.aid === 'string' && node.aid.length > 0 ? node.aid : null;
      return {
        sourceKind: 'event',
        jsonPointer: `${basePtr}/${i}`,
        ephemeralId: node?.id || null,
        qualifiedId: node?.id && nodeSnap ? `${node.id}@g${nodeSnap}:${collectorInstanceId}` : null,
        generation: nodeSnap,
        captureGeneration: captureGen,
        generationConflict: isGenMismatch ? 1 : 0,
        generationConflictReason: isGenMismatch ? node?.alignment_reason || 'generation_mismatch' : null,
        runtimeIdNorm: ridNorm,
        runtimeIdReadable: ridNorm !== null,
        runtimeIdStatus: ridNorm ? 'ok' : node ? 'missing' : null,
        automationId: aid,
        automationIdReadable: aid !== null,
        name: nm,
        nameReadable: typeof nm === 'string',
        controlType: ct,
        controlTypeReadable: isReadableControlType(ct),
        depth: null,
        enabled: null,
        unreadable: 0,
        rectJson: ev.change?.rect ? JSON.stringify(ev.change.rect) : null,
        stateJson: JSON.stringify({ kind: ev.kind, seq: ev.seq, ts: ev.ts, confidence: ev.confidence, change: ev.change ?? null }),
        ancestorPath: null,
        ancestorPathCompleteness: 'unknown',
        eventMatchStatus: node ? node.alignment || (node.unmatched ? 'unmatched' : 'matched') : 'not_applicable',
        unmatched: node ? (node.unmatched ? 1 : 0) : 0,
        unmatchedReason: node ? node.alignment_reason ?? null : null,
        alignmentBasis: node ? node.alignment_basis ?? null : null,
        rawItemSha256: sha256Hex(Buffer.from(JSON.stringify(ev), 'utf8')),
      };
    });
  } else if (changedSummary) {
    prepared = buildActionChangeObservations(changedSummary, captureGen);
  }

  const { windowContextJson, results: bindings } = resolveCaptureObjectBindings(
    db,
    {
      captureId,
      collectorInstanceId,
      windowPid,
      windowHwndDec,
      applicationKey: resolvedAppKey,
      windowContextKey,
      generation: captureGen,
      purpose,
    },
    prepared
  );

  const insertObsStmt = db.prepare(`
    INSERT INTO observation (
      capture_id, ordinal, source_kind, json_pointer, ephemeral_id, qualified_id,
      generation, capture_generation, generation_conflict, generation_conflict_reason,
      runtime_id, runtime_id_status, automation_id, name, control_type, depth, enabled,
      unreadable, rect_json, state_json, ancestor_path_json, ancestor_path_completeness,
      match_status, unmatched, unmatched_reason, alignment_basis, candidate_match_basis, raw_item_sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertObjStmt = db.prepare(`
    INSERT INTO ui_object (
      object_id, key_version, application_key, window_context_key,
      collector_instance_id, window_pid, window_hwnd_dec, match_basis,
      level_keys_json, canonical_input_json, control_type, automation_id,
      name, runtime_id, generation, first_capture_id, created_at
    ) VALUES (?, 'uia-object-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertObjObsStmt = db.prepare(`
    INSERT INTO object_observation (
      capture_id, ordinal, object_id, candidate_count, match_basis, evidence_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const createdObjectIds = new Set();
  let boundCount = 0;
  let newObjectCount = 0;

  for (let i = 0; i < prepared.length; i++) {
    if (injectFailAtOrdinal !== null && i === injectFailAtOrdinal) {
      throw new Error(`INJECTED_TX_FAILURE at observation ordinal ${i}`);
    }
    const obs = prepared[i];
    const b = bindings[i];
    insertObsStmt.run(
      captureId,
      i,
      obs.sourceKind,
      obs.jsonPointer,
      obs.ephemeralId,
      obs.qualifiedId,
      obs.generation,
      obs.captureGeneration,
      obs.generationConflict,
      obs.generationConflictReason,
      obs.runtimeIdNorm,
      obs.runtimeIdStatus,
      obs.automationId,
      obs.name,
      obs.controlType,
      obs.depth,
      obs.enabled,
      obs.unreadable,
      obs.rectJson,
      obs.stateJson,
      obs.ancestorPath ? JSON.stringify(obs.ancestorPath) : null,
      obs.ancestorPathCompleteness,
      b.matchStatus,
      b.unmatched,
      b.unmatchedReason,
      obs.alignmentBasis || null,
      b.candidateMatchBasis,
      obs.rawItemSha256
    );

    if (b.bind) {
      boundCount++;
      if (!b.bind.existing && !createdObjectIds.has(b.bind.objectId)) {
        insertObjStmt.run(
          b.bind.objectId,
          resolvedAppKey,
          windowContextJson,
          collectorInstanceId,
          windowPid,
          windowHwndDec,
          b.bind.matchBasis,
          b.bind.levelKeysJson,
          b.bind.canonicalInputJson,
          obs.controlType,
          obs.automationId,
          obs.name,
          obs.runtimeIdNorm,
          captureGen,
          captureId,
          nowUtc
        );
        createdObjectIds.add(b.bind.objectId);
        newObjectCount++;
      }
      insertObjObsStmt.run(
        captureId,
        i,
        b.bind.objectId,
        b.bind.candidateCount,
        b.bind.matchBasis,
        JSON.stringify(b.bind.evidence),
        nowUtc
      );
    }
  }

  let ancestryAnomalyReceiptPath = null;
  if (ancestryVerification && ancestryVerification.anomalies.length > 0 && receiptDir) {
    ancestryAnomalyReceiptPath = writeReceipt(receiptDir, 'ancestry-anomalies', 'ancestry-anomaly', rawSha256, {
      capture_id: captureId,
      snapshot_generation: captureGen,
      raw_sha256: rawSha256,
      created_at: nowUtc,
      summary: ancestryVerification,
    });
  }

  return {
    status: 'ingested',
    captureId,
    purpose,
    rawSha256,
    observationCount: prepared.length,
    boundCount,
    newObjectCount,
    ancestryVerification,
    ancestryAnomalyReceiptPath,
  };
}

function isActionPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (Array.isArray(payload.steps)) return true;
  if ('action' in payload || 'resolved' in payload || 'resolve_failure' in payload || 'outcomes' in payload) return true;
  if (typeof payload.error === 'string' && ('outcomes' in payload || 'resolve_failure' in payload || 'resolved' in payload)) return true;
  return false;
}

export function ingestMcpResponse(
  db,
  {
    input,
    rawText = null,
    kind = 'auto',
    requestKey = null,
    applicationKey = null,
    baselineCaptureId = null,
    pinned = false,
    receiptDir = null,
    nowUtc = new Date().toISOString(),
    injectFailAtOrdinal = null,
    injectFailAtStepIndex = null,
  }
) {
  const unwrapped = unwrapMcpResponse(input, rawText);
  const payload = unwrapped.payload;

  // Detect kind automatically if requested
  let effectiveKind = kind;
  if (effectiveKind === 'auto') {
    if (payload && typeof payload === 'object' && payload.capture && (Array.isArray(payload.nodes) || Array.isArray(payload.events) || Array.isArray(payload.changes))) {
      if (Array.isArray(payload.nodes)) effectiveKind = 'capture';
      else if (Array.isArray(payload.events)) effectiveKind = 'event_page';
      else effectiveKind = 'event_delta';
    } else if (isActionPayload(payload)) {
      effectiveKind = 'action';
    } else if (payload && typeof payload === 'object' && payload.capture) {
      effectiveKind = 'capture';
    } else {
      // Legacy text-only app_snapshot or unknown structure without capture envelope
      const isLegacySnapshotText =
        typeof payload?.text === 'string' && /^#\s*nodes=\d+/.test(payload.text.trimStart());
      const receiptKind = isLegacySnapshotText ? 'unimported_legacy' : 'invalid_envelope';
      const subdir = isLegacySnapshotText ? 'unimported-evidence' : 'failure-receipts';
      const reason = isLegacySnapshotText ? 'legacy_text_without_capture_envelope' : 'missing_capture_envelope';
      const receiptPath = writeReceipt(receiptDir, subdir, receiptKind, unwrapped.rawSha256, {
        status: receiptKind,
        reason,
        raw_sha256: unwrapped.rawSha256,
        created_at: nowUtc,
        raw_excerpt: unwrapped.rawText.slice(0, 2000),
      });
      return {
        ok: false,
        status: receiptKind,
        reason,
        receiptPath,
        rawSha256: unwrapped.rawSha256,
      };
    }
  }

  if (effectiveKind === 'capture' || effectiveKind === 'event_page' || effectiveKind === 'event_delta') {
    const capture = payload?.capture;
    const validation = validateCaptureEnvelope(capture, {
      requireGeneration: effectiveKind === 'capture' && (capture?.scope?.mode === 'full_snapshot' || capture?.tool === 'app_snapshot'),
    });
    if (!validation.ok) {
      const subdir = validation.kind === 'unimported_legacy' ? 'unimported-evidence' : 'failure-receipts';
      const receiptPath = writeReceipt(receiptDir, subdir, validation.kind, unwrapped.rawSha256, {
        status: validation.kind,
        reason: validation.reason,
        missing_fields: validation.missingFields,
        raw_sha256: unwrapped.rawSha256,
        created_at: nowUtc,
        raw_excerpt: unwrapped.rawText.slice(0, 2000),
      });
      return {
        ok: false,
        status: validation.kind === 'unimported_legacy' ? 'unimported_legacy' : 'rejected_invalid_envelope',
        reason: validation.reason,
        missingFields: validation.missingFields,
        receiptPath,
        rawSha256: unwrapped.rawSha256,
      };
    }

    const res = runInTransaction(db, () =>
      ingestCaptureEnvelopeTx(db, {
        capture,
        nodes: Array.isArray(payload.nodes) ? payload.nodes : null,
        ancestry: payload.ancestry ?? null,
        events: Array.isArray(payload.events) ? payload.events : null,
        changes: Array.isArray(payload.changes) ? payload.changes : null,
        rawText: unwrapped.rawText,
        rawSha256: unwrapped.rawSha256,
        applicationKey,
        baselineCaptureId,
        pinned,
        receiptDir,
        nowUtc,
        injectFailAtOrdinal,
      })
    );
    return { ok: true, ...res };
  }

  // Action ingestion (single-step, multi-step, or action failure receipt)
  const reqKey = requestKey || `req_${unwrapped.rawSha256.slice(0, 16)}`;
  const steps = Array.isArray(payload.steps) ? payload.steps : [payload];

  const res = runInTransaction(db, () => {
    const existing = db
      .prepare('SELECT step_index, raw_response_sha256 FROM action_step WHERE request_key = ? ORDER BY step_index')
      .all(reqKey);
    if (existing.length > 0) {
      if (existing.every((r) => r.raw_response_sha256 === unwrapped.rawSha256)) {
        return {
          status: 'idempotent_noop',
          requestKey: reqKey,
          stepCount: existing.length,
          rawSha256: unwrapped.rawSha256,
        };
      }
      const err = new Error(
        `ACTION_CONFLICT: request_key=${reqKey} already exists with sha256=${existing[0].raw_response_sha256}, incoming sha256=${unwrapped.rawSha256}`
      );
      err.code = 'ACTION_CONFLICT';
      err.existingSha256 = existing[0].raw_response_sha256;
      err.incomingSha256 = unwrapped.rawSha256;
      throw err;
    }

    const insertStepStmt = db.prepare(`
      INSERT INTO action_step (
        request_key, step_index, capture_id, tool, action, input_mode, used,
        ok, is_error, error_code, error_message, error_hint,
        resolved_json, resolve_failure_json, action_match_basis, candidate_count,
        field_status_json, outcomes_json, readback_json, state_json, changed_json,
        warning, elapsed_ms, raw_step_json, raw_response_json, raw_response_sha256, ingested_at
      ) VALUES (?, ?, ?, 'app_act', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const stepResults = [];
    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx] || {};
      const stepIndex = Number.isInteger(step.i) ? step.i : idx + 1;
      if (injectFailAtStepIndex !== null && stepIndex === injectFailAtStepIndex) {
        throw new Error(`INJECTED_ACTION_TX_FAILURE at step_index ${stepIndex}`);
      }

      let stepCaptureId = null;
      if (step.capture && typeof step.capture === 'object') {
        const capVal = validateCaptureEnvelope(step.capture, { requireGeneration: false });
        if (!capVal.ok) {
          throw new Error(`INVALID_ACTION_CAPTURE_ENVELOPE: ${capVal.reason} (${capVal.missingFields.join(', ')})`);
        }
        const capRaw = JSON.stringify(step);
        const capRes = ingestCaptureEnvelopeTx(db, {
          capture: step.capture,
          changedSummary: step.changed || null,
          rawText: capRaw,
          rawSha256: sha256Hex(Buffer.from(capRaw, 'utf8')),
          applicationKey,
          baselineCaptureId,
          pinned,
          nowUtc,
        });
        stepCaptureId = capRes.captureId;
      }

      const resolved = step.resolved ?? null;
      const resolveFailure = step.resolve_failure ?? null;
      const actionMatchBasis =
        (resolved && typeof resolved.match_basis === 'string' ? resolved.match_basis : null) ??
        (resolveFailure && typeof resolveFailure.match_basis === 'string' ? resolveFailure.match_basis : null);
      const candidateCount =
        resolved && typeof resolved.candidate_count === 'number'
          ? resolved.candidate_count
          : resolveFailure && typeof resolveFailure.candidate_count === 'number'
            ? resolveFailure.candidate_count
            : step.candidate_count !== null && step.candidate_count !== undefined
              ? Number(step.candidate_count)
              : null;
      const fieldStatus = resolved && resolved.field_status ? resolved.field_status : null;
      const outcomes = step.outcomes ?? null;
      const readback = step.readback ?? null;
      const isStepError = Boolean(step.error) || (!Array.isArray(payload.steps) && unwrapped.isError);
      const okFlag = step.ok === true && !isStepError ? 1 : 0;
      const actionName = step.action || (isStepError ? 'unknown' : 'unknown');

      insertStepStmt.run(
        reqKey,
        stepIndex,
        stepCaptureId,
        actionName,
        step.input ?? null,
        step.used ?? null,
        okFlag,
        isStepError ? 1 : 0,
        step.error ?? null,
        step.message ?? null,
        step.hint ?? null,
        resolved ? JSON.stringify(resolved) : null,
        resolveFailure ? JSON.stringify(resolveFailure) : null,
        actionMatchBasis,
        Number.isInteger(candidateCount) ? candidateCount : null,
        fieldStatus ? JSON.stringify(fieldStatus) : null,
        outcomes ? JSON.stringify(outcomes) : null,
        readback ? JSON.stringify(readback) : null,
        step.state ? JSON.stringify(step.state) : null,
        step.changed ? JSON.stringify(step.changed) : null,
        step.warning ?? null,
        typeof step.elapsed_ms === 'number' ? Math.trunc(step.elapsed_ms) : null,
        JSON.stringify(step),
        unwrapped.rawText,
        unwrapped.rawSha256,
        nowUtc
      );
      stepResults.push({ stepIndex, action: actionName, ok: okFlag === 1, captureId: stepCaptureId });
    }

    return {
      status: 'ingested',
      requestKey: reqKey,
      stepCount: steps.length,
      steps: stepResults,
      rawSha256: unwrapped.rawSha256,
    };
  });

  return { ok: true, ...res };
}
