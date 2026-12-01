import { resolveContextScopeKey } from './cross-session.mjs';
import { nfc } from './identity.mjs';
import { parseIsoTimestampWithTimezoneStrict } from './ingest.mjs';
import { runInTransaction, sha256Hex } from './schema.mjs';

function parseJsonSafe(str, fallback = {}) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function scanParamsSubset(ep) {
  return {
    interactive_only: Boolean(ep.interactive_only),
    breadth_first: Boolean(ep.breadth_first),
    skip_zero_rect: Boolean(ep.skip_zero_rect),
    max_nodes: ep.max_nodes ?? null,
  };
}

function diffScanParams(epA, epB) {
  const a = scanParamsSubset(epA);
  const b = scanParamsSubset(epB);
  const mismatched = [];
  for (const k of Object.keys(a)) {
    if (a[k] !== b[k]) mismatched.push(k);
  }
  return { a, b, mismatched };
}

function obsSummary(row) {
  return {
    capture_id: row.capture_id,
    ordinal: row.ordinal,
    entity_id: row.entity_id || null,
    match_status: row.match_status,
    match_basis: row.match_basis,
    control_type: row.control_type,
    automation_id: row.automation_id,
    name: row.name,
    depth: row.depth,
    enabled: row.enabled,
    unreadable: row.unreadable,
    rect_json: row.rect_json,
    state_json: row.state_json,
  };
}

function computeFieldDiffs(beforeRow, afterRow) {
  const fields = [
    ['name', beforeRow.name ?? null, afterRow.name ?? null],
    ['control_type', beforeRow.control_type ?? null, afterRow.control_type ?? null],
    ['automation_id', beforeRow.automation_id ?? null, afterRow.automation_id ?? null],
    ['enabled', beforeRow.enabled ?? null, afterRow.enabled ?? null],
    ['depth', beforeRow.depth ?? null, afterRow.depth ?? null],
    ['unreadable', beforeRow.unreadable ?? 0, afterRow.unreadable ?? 0],
    ['rect', parseJsonSafe(beforeRow.rect_json, null), parseJsonSafe(afterRow.rect_json, null)],
    ['state', parseJsonSafe(beforeRow.state_json, null), parseJsonSafe(afterRow.state_json, null)],
  ];
  const diffs = [];
  for (const [field, bv, av] of fields) {
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      diffs.push({ field, before: bv, after: av });
    }
  }
  return diffs;
}

export function computeSnapshotDiff(
  db,
  {
    beforeCaptureId,
    afterCaptureId,
    contextScopeKey = null,
    nowUtc = new Date().toISOString(),
    injectFailAtItemIndex = null,
  }
) {
  if (!beforeCaptureId || !afterCaptureId) {
    throw new Error('DIFF_INVALID_ARGS: beforeCaptureId and afterCaptureId are required');
  }
  if (beforeCaptureId === afterCaptureId) {
    throw new Error('DIFF_INVALID_ARGS: beforeCaptureId and afterCaptureId must be distinct');
  }

  return runInTransaction(db, () => {
    const existingRun = db
      .prepare('SELECT * FROM snapshot_diff_run WHERE before_capture_id = ? AND after_capture_id = ?')
      .get(beforeCaptureId, afterCaptureId);
    if (existingRun) {
      const existingItems = db
        .prepare('SELECT * FROM snapshot_diff_item WHERE diff_id = ? ORDER BY item_index ASC')
        .all(existingRun.diff_id);
      return {
        ok: existingRun.status === 'computed',
        status: 'idempotent_noop',
        persistedStatus: existingRun.status,
        diffId: existingRun.diff_id,
        canEmitRemoved: existingRun.can_emit_removed === 1,
        rejectionReason: existingRun.rejection_reason,
        counts: parseJsonSafe(existingRun.counts_json, {}),
        items: existingItems,
      };
    }

    const beforeCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(beforeCaptureId);
    if (!beforeCap) throw new Error(`CAPTURE_NOT_FOUND: ${beforeCaptureId}`);
    const afterCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(afterCaptureId);
    if (!afterCap) throw new Error(`CAPTURE_NOT_FOUND: ${afterCaptureId}`);

    const beforeScope = parseJsonSafe(beforeCap.scope_json, {});
    const afterScope = parseJsonSafe(afterCap.scope_json, {});
    const beforeCounts = parseJsonSafe(beforeCap.counts_json, {});
    const afterCounts = parseJsonSafe(afterCap.counts_json, {});
    const beforeEp = parseJsonSafe(beforeCap.effective_params_json, {});
    const afterEp = parseJsonSafe(afterCap.effective_params_json, {});

    const beforeMs = parseIsoTimestampWithTimezoneStrict(beforeCap.captured_at);
    const afterMs = parseIsoTimestampWithTimezoneStrict(afterCap.captured_at);
    const beforeApp = beforeCap.application_key ? nfc(beforeCap.application_key) : null;
    const afterApp = afterCap.application_key ? nfc(afterCap.application_key) : null;
    const beforeCtx = resolveContextScopeKey(beforeCap, contextScopeKey).contextScopeKey;
    const afterCtx = resolveContextScopeKey(afterCap, contextScopeKey).contextScopeKey;

    const paramDiff = diffScanParams(beforeEp, afterEp);
    const unreadableObsCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM observation WHERE capture_id IN (?, ?) AND unreadable = 1')
      .get(beforeCaptureId, afterCaptureId).cnt;

    const scopeComparison = {
      before_purpose: beforeCap.purpose,
      after_purpose: afterCap.purpose,
      before_application_key: beforeApp,
      after_application_key: afterApp,
      before_context_scope_key: beforeCtx,
      after_context_scope_key: afterCtx,
      before_complete_window_coverage: Boolean(beforeScope.complete_window_coverage),
      after_complete_window_coverage: Boolean(afterScope.complete_window_coverage),
      before_can_prove_absence: beforeScope.can_prove_absence ?? null,
      after_can_prove_absence: afterScope.can_prove_absence ?? null,
      before_truncated: Boolean(beforeCounts.truncated || beforeScope.truncated),
      after_truncated: Boolean(afterCounts.truncated || afterScope.truncated),
      before_unreadable: Number(beforeCounts.unreadable ?? beforeScope.unreadable_count ?? 0),
      after_unreadable: Number(afterCounts.unreadable ?? afterScope.unreadable_count ?? 0),
      unreadable_observation_rows: unreadableObsCount,
      before_scan_params: paramDiff.a,
      after_scan_params: paramDiff.b,
      mismatched_scan_params: paramDiff.mismatched,
    };

    let runStatus = 'computed';
    let rejectionReason = null;

    if (beforeMs === null || afterMs === null) {
      runStatus = 'rejected_order';
      rejectionReason = 'invalid_capture_timestamp';
    } else if (afterMs < beforeMs) {
      runStatus = 'rejected_order';
      rejectionReason = 'out_of_order_capture_timestamp';
    } else if (!beforeApp || !afterApp) {
      runStatus = 'rejected_context';
      rejectionReason = 'missing_application_key';
    } else if (beforeApp !== afterApp) {
      runStatus = 'rejected_context';
      rejectionReason = `application_key_mismatch:${beforeApp}!=${afterApp}`;
    } else if (!beforeCtx || !afterCtx) {
      runStatus = 'rejected_context';
      rejectionReason = 'missing_context_scope';
    } else if (beforeCtx !== afterCtx) {
      runStatus = 'rejected_context';
      rejectionReason = `context_scope_mismatch:${beforeCtx}!=${afterCtx}`;
    } else if (beforeCap.purpose !== 'full_snapshot' || afterCap.purpose !== 'full_snapshot') {
      runStatus = 'rejected_scope';
      rejectionReason = `non_full_snapshot_purpose:${beforeCap.purpose}->${afterCap.purpose}`;
    } else if (
      beforeCounts.truncated === true ||
      afterCounts.truncated === true ||
      beforeScope.truncated === true ||
      afterScope.truncated === true
    ) {
      runStatus = 'rejected_scope';
      rejectionReason = 'capture_truncated';
    } else if (
      Number(beforeCounts.unreadable ?? 0) > 0 ||
      Number(afterCounts.unreadable ?? 0) > 0 ||
      Number(beforeScope.unreadable_count ?? 0) > 0 ||
      Number(afterScope.unreadable_count ?? 0) > 0 ||
      beforeScope.partial === true ||
      afterScope.partial === true ||
      unreadableObsCount > 0
    ) {
      runStatus = 'rejected_scope';
      rejectionReason = 'partial_unreadable_nodes';
    } else if (beforeScope.complete_window_coverage !== true || afterScope.complete_window_coverage !== true) {
      runStatus = 'rejected_scope';
      rejectionReason = 'incomplete_window_coverage';
    } else if (paramDiff.mismatched.length > 0) {
      runStatus = 'rejected_scope';
      rejectionReason = `effective_params_mismatch:${paramDiff.mismatched.join(',')}`;
    } else if (
      paramDiff.a.interactive_only === true ||
      paramDiff.a.skip_zero_rect === true ||
      beforeScope.can_prove_absence === false ||
      afterScope.can_prove_absence === false
    ) {
      runStatus = 'rejected_scope';
      rejectionReason = 'filtered_scope_cannot_prove_absence';
    }

    const diffId = `diff_${sha256Hex(Buffer.from(`${beforeCaptureId}|${afterCaptureId}`, 'utf8')).slice(0, 16)}`;

    const insRunStmt = db.prepare(`
      INSERT INTO snapshot_diff_run (
        diff_id, before_capture_id, after_capture_id, before_captured_at, after_captured_at,
        application_key, context_scope_key, status, can_emit_removed, rejection_reason,
        scope_comparison_json, counts_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    if (runStatus !== 'computed') {
      const zeroCounts = { added: 0, removed: 0, changed: 0, uncertain: 0, unchanged: 0 };
      insRunStmt.run(
        diffId,
        beforeCaptureId,
        afterCaptureId,
        beforeCap.captured_at,
        afterCap.captured_at,
        beforeApp,
        beforeCtx,
        runStatus,
        0,
        rejectionReason,
        JSON.stringify(scopeComparison),
        JSON.stringify(zeroCounts),
        nowUtc
      );
      return {
        ok: false,
        status: runStatus,
        diffId,
        canEmitRemoved: false,
        rejectionReason,
        scopeComparison,
        counts: zeroCounts,
        items: [],
      };
    }

    const loadObsStmt = db.prepare(`
      SELECT o.*, m.entity_id, m.match_status, m.match_basis, m.unlinked_reason
      FROM observation o
      LEFT JOIN object_identity_match m
        ON m.capture_id = o.capture_id AND m.ordinal = o.ordinal
      WHERE o.capture_id = ?
      ORDER BY o.ordinal ASC
    `);
    const beforeRows = loadObsStmt.all(beforeCaptureId);
    const afterRows = loadObsStmt.all(afterCaptureId);

    if (
      (beforeRows.length > 0 && beforeRows.some((r) => r.match_status === null)) ||
      (afterRows.length > 0 && afterRows.some((r) => r.match_status === null))
    ) {
      throw new Error(
        `CROSS_SESSION_EVALUATION_REQUIRED: Both ${beforeCaptureId} and ${afterCaptureId} must be evaluated via linkCaptureCrossSession before diff`
      );
    }

    const beforeEntities = new Map();
    const afterEntities = new Map();
    const beforeUnlinked = [];
    const afterUnlinked = [];

    for (const r of beforeRows) {
      if (r.entity_id) beforeEntities.set(r.entity_id, r);
      else beforeUnlinked.push(r);
    }
    for (const r of afterRows) {
      if (r.entity_id) afterEntities.set(r.entity_id, r);
      else afterUnlinked.push(r);
    }

    if ((beforeRows.length > 0 || afterRows.length > 0) && beforeEntities.size === 0 && afterEntities.size === 0) {
      const zeroCounts = { added: 0, removed: 0, changed: 0, uncertain: beforeUnlinked.length + afterUnlinked.length, unchanged: 0 };
      insRunStmt.run(
        diffId,
        beforeCaptureId,
        afterCaptureId,
        beforeCap.captured_at,
        afterCap.captured_at,
        beforeApp,
        beforeCtx,
        'rejected_identity_uncertain',
        0,
        'no_cross_session_linked_identities',
        JSON.stringify(scopeComparison),
        JSON.stringify(zeroCounts),
        nowUtc
      );
      return {
        ok: false,
        status: 'rejected_identity_uncertain',
        diffId,
        canEmitRemoved: false,
        rejectionReason: 'no_cross_session_linked_identities',
        scopeComparison,
        counts: zeroCounts,
        items: [],
      };
    }

    const items = [];
    let addedCount = 0;
    let removedCount = 0;
    let changedCount = 0;
    let uncertainCount = 0;
    let unchangedCount = 0;

    const afterHasSevereUncertainty = afterUnlinked.some(
      (r) =>
        r.match_status === 'ambiguous' ||
        r.match_status === 'conflict' ||
        r.match_status === 'rejected' ||
        r.unreadable === 1 ||
        r.generation_conflict === 1
    );
    const beforeHasSevereUncertainty = beforeUnlinked.some(
      (r) =>
        r.match_status === 'ambiguous' ||
        r.match_status === 'conflict' ||
        r.match_status === 'rejected' ||
        r.unreadable === 1 ||
        r.generation_conflict === 1
    );

    const hasUnlinkedCandidateForRow = (unlinkedList, row) => {
      return unlinkedList.some((u) => {
        if (row.automation_id && u.automation_id && nfc(row.automation_id) === nfc(u.automation_id)) return true;
        if (row.name && u.name && nfc(row.name) === nfc(u.name) && row.control_type === u.control_type) return true;
        return false;
      });
    };

    // 1. Check entities present in before
    for (const [entityId, bRow] of beforeEntities.entries()) {
      const aRow = afterEntities.get(entityId);
      if (aRow) {
        const fieldDiffs = computeFieldDiffs(bRow, aRow);
        if (fieldDiffs.length > 0) {
          changedCount++;
          items.push({
            changeType: 'changed',
            entityId,
            beforeCaptureId,
            beforeOrdinal: bRow.ordinal,
            afterCaptureId,
            afterOrdinal: aRow.ordinal,
            identityBasis: aRow.match_basis,
            fieldDiffs,
            beforeSummary: obsSummary(bRow),
            afterSummary: obsSummary(aRow),
            notes: null,
          });
        } else {
          unchangedCount++;
        }
      } else {
        // Entity missing in after: verify no uncertainty could explain it before reporting removed.
        const blockedByUncertainty =
          afterHasSevereUncertainty || hasUnlinkedCandidateForRow(afterUnlinked, bRow);
        if (blockedByUncertainty) {
          uncertainCount++;
          items.push({
            changeType: 'uncertain',
            entityId,
            beforeCaptureId,
            beforeOrdinal: bRow.ordinal,
            afterCaptureId: null,
            afterOrdinal: null,
            identityBasis: bRow.match_basis,
            fieldDiffs: [],
            beforeSummary: obsSummary(bRow),
            afterSummary: null,
            notes: 'after_capture_has_uncertain_or_unlinked_candidate_blocking_removed',
          });
        } else {
          removedCount++;
          items.push({
            changeType: 'removed',
            entityId,
            beforeCaptureId,
            beforeOrdinal: bRow.ordinal,
            afterCaptureId: null,
            afterOrdinal: null,
            identityBasis: bRow.match_basis,
            fieldDiffs: [],
            beforeSummary: obsSummary(bRow),
            afterSummary: null,
            notes: null,
          });
        }
      }
    }

    // 2. Check entities present in after only
    for (const [entityId, aRow] of afterEntities.entries()) {
      if (beforeEntities.has(entityId)) continue;
      const blockedByBeforeUncertainty =
        beforeHasSevereUncertainty || hasUnlinkedCandidateForRow(beforeUnlinked, aRow);
      if (blockedByBeforeUncertainty) {
        uncertainCount++;
        items.push({
          changeType: 'uncertain',
          entityId,
          beforeCaptureId: null,
          beforeOrdinal: null,
          afterCaptureId,
          afterOrdinal: aRow.ordinal,
          identityBasis: aRow.match_basis,
          fieldDiffs: [],
          beforeSummary: null,
          afterSummary: obsSummary(aRow),
          notes: 'before_capture_had_uncertain_or_unlinked_candidate_blocking_added',
        });
      } else {
        addedCount++;
        items.push({
          changeType: 'added',
          entityId,
          beforeCaptureId: null,
          beforeOrdinal: null,
          afterCaptureId,
          afterOrdinal: aRow.ordinal,
          identityBasis: aRow.match_basis,
          fieldDiffs: [],
          beforeSummary: null,
          afterSummary: obsSummary(aRow),
          notes: null,
        });
      }
    }

    // 3. Unlinked observations in before with uncertain/ambiguous/conflict status -> record uncertain (NEVER removed)
    for (const bU of beforeUnlinked) {
      if (bU.match_status === 'ambiguous' || bU.match_status === 'conflict' || bU.match_status === 'rejected') {
        uncertainCount++;
        items.push({
          changeType: 'uncertain',
          entityId: null,
          beforeCaptureId,
          beforeOrdinal: bU.ordinal,
          afterCaptureId: null,
          afterOrdinal: null,
          identityBasis: bU.match_basis,
          fieldDiffs: [],
          beforeSummary: obsSummary(bU),
          afterSummary: null,
          notes: `unlinked_before_observation:${bU.unlinked_reason || bU.match_status}`,
        });
      }
    }

    const counts = {
      added: addedCount,
      removed: removedCount,
      changed: changedCount,
      uncertain: uncertainCount,
      unchanged: unchangedCount,
      before_linked_count: beforeEntities.size,
      after_linked_count: afterEntities.size,
      before_unlinked_count: beforeUnlinked.length,
      after_unlinked_count: afterUnlinked.length,
    };

    insRunStmt.run(
      diffId,
      beforeCaptureId,
      afterCaptureId,
      beforeCap.captured_at,
      afterCap.captured_at,
      beforeApp,
      beforeCtx,
      'computed',
      1,
      null,
      JSON.stringify(scopeComparison),
      JSON.stringify(counts),
      nowUtc
    );

    const insItemStmt = db.prepare(`
      INSERT INTO snapshot_diff_item (
        diff_id, item_index, change_type, entity_id,
        before_capture_id, before_ordinal, after_capture_id, after_ordinal,
        identity_basis, field_diffs_json, before_summary_json, after_summary_json, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let i = 0; i < items.length; i++) {
      if (injectFailAtItemIndex !== null && i === injectFailAtItemIndex) {
        throw new Error(`INJECTED_DIFF_TX_FAILURE at item_index ${i}`);
      }
      const it = items[i];
      insItemStmt.run(
        diffId,
        i,
        it.changeType,
        it.entityId,
        it.beforeCaptureId,
        it.beforeOrdinal,
        it.afterCaptureId,
        it.afterOrdinal,
        it.identityBasis,
        JSON.stringify(it.fieldDiffs),
        it.beforeSummary ? JSON.stringify(it.beforeSummary) : null,
        it.afterSummary ? JSON.stringify(it.afterSummary) : null,
        it.notes
      );
    }

    return {
      ok: true,
      status: 'computed',
      diffId,
      canEmitRemoved: true,
      rejectionReason: null,
      scopeComparison,
      counts,
      items,
    };
  });
}

/**
 * Evaluate duplicate snapshot folding as a non-destructive analytical summary.
 * Consecutive snapshots with identical normalized durable identity + UI state
 * are grouped without deleting or mutating any raw capture or observation rows.
 */
export function evaluateDuplicateSnapshotFolding(db, { captureIds, contextScopeKey = null }) {
  if (!Array.isArray(captureIds) || captureIds.length === 0) {
    throw new Error('FOLDING_INVALID_ARGS: captureIds non-empty array is required');
  }

  const capStmt = db.prepare('SELECT * FROM capture WHERE capture_id = ?');
  const obsStmt = db.prepare(`
    SELECT o.ordinal, o.control_type, o.automation_id, o.name, o.depth, o.enabled,
           o.unreadable, o.rect_json, o.state_json, m.entity_id, m.match_status
    FROM observation o
    LEFT JOIN object_identity_match m
      ON m.capture_id = o.capture_id AND m.ordinal = o.ordinal
    WHERE o.capture_id = ?
    ORDER BY o.ordinal ASC
  `);

  const snapshots = [];
  for (const cid of captureIds) {
    const cap = capStmt.get(cid);
    if (!cap) throw new Error(`CAPTURE_NOT_FOUND: ${cid}`);
    const rows = obsStmt.all(cid);
    const ep = parseJsonSafe(cap.effective_params_json, {});
    const scanKey = JSON.stringify(scanParamsSubset(ep));
    const appKey = cap.application_key ? nfc(cap.application_key) : null;
    const ctxKey = resolveContextScopeKey(cap, contextScopeKey).contextScopeKey;

    // Normalize observations ignoring volatile session fields (eN, qualified_id, runtime_id, capture_id, generation).
    const normalizedItems = rows.map((r) => ({
      identity_key: r.entity_id ? `ent:${r.entity_id}` : `unlinked:${r.control_type || ''}|${r.automation_id || ''}|${r.name || ''}|${r.depth ?? ''}`,
      control_type: r.control_type ?? null,
      automation_id: r.automation_id ?? null,
      name: r.name ?? null,
      depth: r.depth ?? null,
      enabled: r.enabled ?? null,
      unreadable: r.unreadable ?? 0,
      rect: parseJsonSafe(r.rect_json, null),
      state: parseJsonSafe(r.state_json, null),
    }));
    normalizedItems.sort((a, b) => (a.identity_key < b.identity_key ? -1 : a.identity_key > b.identity_key ? 1 : 0));

    const fingerprintPayload = JSON.stringify({
      application_key: appKey,
      context_scope_key: ctxKey,
      purpose: cap.purpose,
      scan_params: JSON.parse(scanKey),
      items: normalizedItems,
    });
    const stateFingerprint = sha256Hex(Buffer.from(fingerprintPayload, 'utf8'));

    snapshots.push({
      capture_id: cap.capture_id,
      captured_at: cap.captured_at,
      application_key: appKey,
      context_scope_key: ctxKey,
      purpose: cap.purpose,
      scan_key: scanKey,
      observation_count: rows.length,
      state_fingerprint_sha256: stateFingerprint,
      raw_response_sha256: cap.raw_response_sha256,
      has_raw_json: cap.raw_response_json !== null,
    });
  }

  const groups = [];
  for (const snap of snapshots) {
    const prev = groups.length > 0 ? groups[groups.length - 1] : null;
    if (
      prev &&
      prev.application_key === snap.application_key &&
      prev.context_scope_key === snap.context_scope_key &&
      prev.purpose === snap.purpose &&
      prev.scan_key === snap.scan_key &&
      prev.state_fingerprint_sha256 === snap.state_fingerprint_sha256
    ) {
      prev.capture_ids.push(snap.capture_id);
      prev.last_captured_at = snap.captured_at;
      prev.folded_count = prev.capture_ids.length;
    } else {
      groups.push({
        group_index: groups.length,
        representative_capture_id: snap.capture_id,
        capture_ids: [snap.capture_id],
        folded_count: 1,
        first_captured_at: snap.captured_at,
        last_captured_at: snap.captured_at,
        application_key: snap.application_key,
        context_scope_key: snap.context_scope_key,
        purpose: snap.purpose,
        scan_key: snap.scan_key,
        observation_count: snap.observation_count,
        state_fingerprint_sha256: snap.state_fingerprint_sha256,
      });
    }
  }

  // Verify raw capture and observation records remain completely preserved in DB
  const rawPreservationChecks = captureIds.map((cid) => {
    const capRow = db
      .prepare('SELECT capture_id, raw_response_sha256, raw_response_json IS NOT NULL AS has_raw FROM capture WHERE capture_id = ?')
      .get(cid);
    const obsCnt = db.prepare('SELECT COUNT(*) AS cnt FROM observation WHERE capture_id = ?').get(cid).cnt;
    return {
      capture_id: cid,
      capture_present: Boolean(capRow),
      has_raw_response_json: Boolean(capRow?.has_raw),
      raw_response_sha256: capRow?.raw_response_sha256 || null,
      observation_count: obsCnt,
    };
  });

  const rawPreservationVerified = rawPreservationChecks.every(
    (c) => c.capture_present && c.has_raw_response_json && c.observation_count > 0
  );

  return {
    raw_capture_count: snapshots.length,
    folded_group_count: groups.length,
    folded_duplicate_count: snapshots.length - groups.length,
    groups,
    raw_preservation_verified: rawPreservationVerified,
    raw_capture_checks: rawPreservationChecks,
  };
}
