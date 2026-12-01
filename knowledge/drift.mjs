import { nfc } from './identity.mjs';
import { runInTransaction, sha256Hex } from './schema.mjs';

function parseJsonSafe(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function nearestNamedAncestorFromPath(ancestorPathJson) {
  const arr = parseJsonSafe(ancestorPathJson, null);
  if (!Array.isArray(arr) || arr.length === 0) return null;
  for (let i = arr.length - 1; i >= 0; i--) {
    const seg = arr[i];
    if (Array.isArray(seg) && typeof seg[1] === 'string' && seg[1].trim().length > 0) {
      return nfc(seg[1]);
    }
  }
  return null;
}

function matchObservationBySelector(obsRows, selector) {
  if (!selector || typeof selector !== 'object') return [];
  const type = selector.type ? nfc(selector.type) : null;
  const name = selector.name !== undefined && selector.name !== null ? nfc(selector.name) : null;
  const aid = selector.aid !== undefined && selector.aid !== null ? nfc(selector.aid) : null;
  const anchor = selector.anchor !== undefined && selector.anchor !== null ? nfc(selector.anchor) : null;

  let hits = obsRows.filter((obs) => {
    if (type && nfc(obs.control_type) !== type) return false;
    if (name !== null && nfc(obs.name) !== name) return false;
    if (aid !== null && nfc(obs.automation_id) !== aid) return false;
    return true;
  });

  if (anchor !== null) {
    hits = hits.filter((obs) => nearestNamedAncestorFromPath(obs.ancestor_path_json) === anchor);
  }
  return hits;
}

/**
 * Evaluate selector drift between an old capture and a new process/window capture
 * before allowing any live app_act execution.
 */
export function evaluateDriftRelocation(
  db,
  {
    oldCaptureId,
    newCaptureId,
    oldSelector,
    backupSelector,
    requireNewProcessAndWindow = true,
  }
) {
  const oldCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(oldCaptureId);
  const newCap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(newCaptureId);
  if (!oldCap) throw new Error(`CAPTURE_NOT_FOUND: oldCaptureId=${oldCaptureId}`);
  if (!newCap) throw new Error(`CAPTURE_NOT_FOUND: newCaptureId=${newCaptureId}`);

  if (oldCaptureId === newCaptureId) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_replay',
      isGenuineDrift: false,
      reason: 'identical_capture_id_replay',
      candidateCount: 0,
      candidates: [],
      migrationBasis: { old_capture_id: oldCaptureId, new_capture_id: newCaptureId },
    };
  }

  const sameProcessAndWindow =
    oldCap.window_pid === newCap.window_pid && oldCap.window_hwnd_dec === newCap.window_hwnd_dec;
  if (requireNewProcessAndWindow && sameProcessAndWindow) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_replay',
      isGenuineDrift: false,
      reason: 'same_pid_and_hwnd_not_new_process_window',
      candidateCount: 0,
      candidates: [],
      migrationBasis: {
        old_pid: oldCap.window_pid,
        new_pid: newCap.window_pid,
        old_hwnd: oldCap.window_hwnd_dec,
        new_hwnd: newCap.window_hwnd_dec,
      },
    };
  }

  const oldObsRows = db
    .prepare('SELECT * FROM observation WHERE capture_id = ? ORDER BY ordinal ASC')
    .all(oldCaptureId);
  const newObsRows = db
    .prepare('SELECT * FROM observation WHERE capture_id = ? ORDER BY ordinal ASC')
    .all(newCaptureId);

  const oldMatchesInOld = matchObservationBySelector(oldObsRows, oldSelector);
  const oldMatchesInNew = matchObservationBySelector(newObsRows, oldSelector);

  if (oldMatchesInNew.length > 0) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_replay',
      isGenuineDrift: false,
      reason: 'old_selector_still_present_not_drifted',
      candidateCount: oldMatchesInNew.length,
      candidates: oldMatchesInNew.map((o) => ({ ordinal: o.ordinal, automation_id: o.automation_id, name: o.name })),
      migrationBasis: {
        old_selector: oldSelector,
        old_matches_in_new_count: oldMatchesInNew.length,
      },
    };
  }

  // Backup evidence sufficiency check: must provide verifiable non-empty locator fields
  const hasBackupFields =
    backupSelector &&
    typeof backupSelector === 'object' &&
    Boolean(backupSelector.type) &&
    Boolean(backupSelector.name) &&
    (Boolean(backupSelector.anchor) || backupSelector.allowUnanchoredIfUnique === true);

  if (!hasBackupFields) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_insufficient_backup',
      isGenuineDrift: true,
      reason: 'backup_evidence_missing_or_insufficient',
      candidateCount: 0,
      candidates: [],
      migrationBasis: {
        old_selector: oldSelector,
        backup_selector: backupSelector || null,
        requires: ['type', 'name', 'anchor'],
      },
    };
  }

  const backupHits = matchObservationBySelector(newObsRows, backupSelector);
  if (backupHits.length === 0) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_not_found',
      isGenuineDrift: true,
      reason: 'backup_selector_zero_matches',
      candidateCount: 0,
      candidates: [],
      migrationBasis: {
        old_selector: oldSelector,
        backup_selector: backupSelector,
      },
    };
  }

  if (backupHits.length > 1) {
    return {
      ok: false,
      canExecute: false,
      driftStatus: 'rejected_ambiguous',
      isGenuineDrift: true,
      reason: 'backup_selector_ambiguous_multiple_candidates',
      candidateCount: backupHits.length,
      candidates: backupHits.map((o) => ({
        ordinal: o.ordinal,
        automation_id: o.automation_id,
        name: o.name,
        nearest_named_ancestor: nearestNamedAncestorFromPath(o.ancestor_path_json),
      })),
      migrationBasis: {
        old_selector: oldSelector,
        backup_selector: backupSelector,
        candidate_count: backupHits.length,
      },
    };
  }

  const targetObs = backupHits[0];
  const oldBaselineObs = oldMatchesInOld[0] || null;
  const nearestAnc = nearestNamedAncestorFromPath(targetObs.ancestor_path_json);

  const liveSelectorForAct = {
    type: targetObs.control_type,
    name: targetObs.name,
    ...(backupSelector.anchor ? { anchor: backupSelector.anchor } : {}),
  };

  return {
    ok: true,
    canExecute: true,
    driftStatus: 'relocated_verified',
    isGenuineDrift: true,
    reason: 'unique_backup_evidence_relocated_across_new_process_window',
    candidateCount: 1,
    targetObservation: {
      capture_id: targetObs.capture_id,
      ordinal: targetObs.ordinal,
      qualified_id: targetObs.qualified_id,
      control_type: targetObs.control_type,
      name: targetObs.name,
      automation_id: targetObs.automation_id,
      nearest_named_ancestor: nearestAnc,
      ancestor_path: parseJsonSafe(targetObs.ancestor_path_json, null),
      ancestor_path_completeness: targetObs.ancestor_path_completeness,
    },
    liveSelectorForAct,
    migrationBasis: {
      old_capture_id: oldCaptureId,
      old_pid: oldCap.window_pid,
      old_hwnd: oldCap.window_hwnd_dec,
      old_automation_id: oldBaselineObs?.automation_id || oldSelector?.aid || null,
      new_capture_id: newCaptureId,
      new_pid: newCap.window_pid,
      new_hwnd: newCap.window_hwnd_dec,
      new_automation_id: targetObs.automation_id || null,
      drift_confirmed: (oldBaselineObs?.automation_id || oldSelector?.aid) !== targetObs.automation_id,
      backup_match_basis: backupSelector.anchor ? 'type+name+anchor' : 'type+name',
      candidate_count: 1,
      nearest_named_ancestor: nearestAnc,
      path_selector_070_gap: 'orca-uia 0.7.0 lacks structural path selector; relocated via audited anchor + type + name',
    },
  };
}

export function recordDriftEvent(
  db,
  {
    driftId = null,
    skillId = null,
    skillVersion = null,
    oldCaptureId,
    newCaptureId,
    postActionCaptureId = null,
    oldSelector,
    backupSelector,
    driftStatus,
    isGenuineDrift,
    actionExecuted,
    readbackVerified,
    migrationBasis,
    readback = {},
    createdAt = new Date().toISOString(),
  }
) {
  const resolvedDriftId =
    driftId ||
    `drift_${sha256Hex(
      Buffer.from(
        JSON.stringify({ oldCaptureId, newCaptureId, driftStatus, oldSelector, backupSelector, createdAt }),
        'utf8'
      )
    ).slice(0, 16)}`;

  return runInTransaction(db, () => {
    db.prepare(`
      INSERT INTO selector_drift_event (
        drift_id, skill_id, skill_version, old_capture_id, new_capture_id,
        post_action_capture_id, old_selector_json, backup_selector_json,
        drift_status, is_genuine_drift, action_executed, readback_verified,
        migration_basis_json, readback_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      resolvedDriftId,
      skillId,
      skillVersion,
      oldCaptureId,
      newCaptureId,
      postActionCaptureId,
      JSON.stringify(oldSelector || {}),
      JSON.stringify(backupSelector || {}),
      driftStatus,
      isGenuineDrift ? 1 : 0,
      actionExecuted ? 1 : 0,
      readbackVerified ? 1 : 0,
      JSON.stringify(migrationBasis || {}),
      JSON.stringify(readback || {}),
      createdAt
    );
    return { driftId: resolvedDriftId, driftStatus };
  });
}
