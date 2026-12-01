import { parseIsoTimestampWithTimezoneStrict } from './ingest.mjs';
import { runInTransaction } from './schema.mjs';

export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

function addProtection(map, captureId, reason) {
  if (!captureId) return false;
  let set = map.get(captureId);
  if (!set) {
    set = new Set();
    map.set(captureId, set);
  }
  const sizeBefore = set.size;
  set.add(reason);
  return set.size > sizeBefore || sizeBefore === 0;
}

function computeProtectionSet(db) {
  const protectedMap = new Map();
  const captures = db
    .prepare('SELECT capture_id, baseline_capture_id, pinned FROM capture ORDER BY capture_id ASC')
    .all();
  const captureById = new Map(captures.map((c) => [c.capture_id, c]));

  // 1. Pinned captures
  for (const c of captures) {
    if (c.pinned === 1) {
      addProtection(protectedMap, c.capture_id, 'pinned');
    }
  }

  // 2. Direct claim_evidence references (regardless of claim.status)
  const evRows = db
    .prepare(`
      SELECT ce.target_table, ce.capture_id, ce.observation_ordinal,
             ce.action_request_key, ce.action_step_index,
             a.capture_id AS action_capture_id,
             c.status AS claim_status
      FROM claim_evidence ce
      JOIN claim c ON c.claim_id = ce.claim_id
      LEFT JOIN action_step a
        ON a.request_key = ce.action_request_key AND a.step_index = ce.action_step_index
    `)
    .all();

  for (const r of evRows) {
    if (r.capture_id) {
      addProtection(protectedMap, r.capture_id, `claim_evidence:${r.target_table}(${r.claim_status})`);
    }
    if (r.action_capture_id) {
      addProtection(protectedMap, r.action_capture_id, `claim_evidence:action_step_capture(${r.claim_status})`);
    }
  }

  // Preload graph edges for transitive closure
  const objObsRows = db
    .prepare(`
      SELECT oo.capture_id, oo.object_id, u.first_capture_id
      FROM object_observation oo
      JOIN ui_object u ON u.object_id = oo.object_id
    `)
    .all();

  const byCaptureObjects = new Map();
  const byObjectCaptures = new Map();
  for (const row of objObsRows) {
    if (!byCaptureObjects.has(row.capture_id)) byCaptureObjects.set(row.capture_id, []);
    byCaptureObjects.get(row.capture_id).push(row);

    if (!byObjectCaptures.has(row.object_id)) byObjectCaptures.set(row.object_id, new Set());
    byObjectCaptures.get(row.object_id).add(row.capture_id);
  }

  const actionSteps = db
    .prepare('SELECT request_key, step_index, capture_id FROM action_step WHERE capture_id IS NOT NULL')
    .all();
  const byCaptureActionReqs = new Map();
  const byReqActionCaptures = new Map();
  for (const s of actionSteps) {
    if (!byCaptureActionReqs.has(s.capture_id)) byCaptureActionReqs.set(s.capture_id, new Set());
    byCaptureActionReqs.get(s.capture_id).add(s.request_key);
    if (!byReqActionCaptures.has(s.request_key)) byReqActionCaptures.set(s.request_key, new Set());
    byReqActionCaptures.get(s.request_key).add(s.capture_id);
  }

  // 3. Fixed-point transitive closure over baseline_capture_id, object_observation/ui_object, and action_step batches
  let changed = true;
  while (changed) {
    changed = false;
    for (const cid of [...protectedMap.keys()]) {
      const cap = captureById.get(cid);
      if (cap && cap.baseline_capture_id) {
        if (addProtection(protectedMap, cap.baseline_capture_id, 'transitive_event_baseline')) {
          changed = true;
        }
      }
      const objLinks = byCaptureObjects.get(cid) || [];
      for (const link of objLinks) {
        if (addProtection(protectedMap, link.first_capture_id, 'transitive_object_first_capture')) {
          changed = true;
        }
        const sharedCaptures = byObjectCaptures.get(link.object_id);
        if (sharedCaptures) {
          for (const otherCid of sharedCaptures) {
            if (addProtection(protectedMap, otherCid, 'transitive_object_dependency')) {
              changed = true;
            }
          }
        }
      }
      const reqKeys = byCaptureActionReqs.get(cid);
      if (reqKeys) {
        for (const rk of reqKeys) {
          const peers = byReqActionCaptures.get(rk);
          if (peers) {
            for (const peerCid of peers) {
              if (addProtection(protectedMap, peerCid, 'transitive_action_batch')) {
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  return protectedMap;
}

function evaluatePruneCandidates(db, { nowMs, cutoffMs }) {
  const protectedMap = computeProtectionSet(db);
  const rows = db
    .prepare(`
      SELECT capture_id, captured_at, tool, purpose, pinned, raw_response_sha256,
             raw_pruned_at, LENGTH(CAST(raw_response_json AS BLOB)) AS raw_bytes,
             raw_response_json IS NOT NULL AS has_raw
      FROM capture
      ORDER BY capture_id ASC
    `)
    .all();

  const eligibleCandidates = [];
  const preserved = [];
  let alreadyPruned = 0;
  let unparseableOrMissingTime = 0;
  let withinRetentionWindow = 0;
  let protectedExpired = 0;

  for (const row of rows) {
    if (!row.has_raw) {
      alreadyPruned++;
      preserved.push({
        capture_id: row.capture_id,
        captured_at: row.captured_at,
        captured_at_utc: null,
        raw_response_sha256: row.raw_response_sha256,
        raw_pruned_at: row.raw_pruned_at,
        exclude_reasons: ['already_pruned'],
      });
      continue;
    }

    const capturedAtMs = parseIsoTimestampWithTimezoneStrict(row.captured_at);
    if (capturedAtMs === null) {
      unparseableOrMissingTime++;
      const reasons = ['missing_or_unparseable_captured_at'];
      const prot = protectedMap.get(row.capture_id);
      if (prot) reasons.push(...[...prot].sort());
      preserved.push({
        capture_id: row.capture_id,
        captured_at: row.captured_at,
        captured_at_utc: null,
        raw_response_sha256: row.raw_response_sha256,
        exclude_reasons: reasons,
      });
      continue;
    }

    const capturedAtUtc = new Date(capturedAtMs).toISOString();
    if (capturedAtMs >= cutoffMs) {
      withinRetentionWindow++;
      const reasons = [
        capturedAtMs === cutoffMs ? 'within_90d_retention_window_exact_boundary' : 'within_90d_retention_window',
      ];
      const prot = protectedMap.get(row.capture_id);
      if (prot) reasons.push(...[...prot].sort());
      preserved.push({
        capture_id: row.capture_id,
        captured_at: row.captured_at,
        captured_at_utc: capturedAtUtc,
        raw_response_sha256: row.raw_response_sha256,
        exclude_reasons: reasons,
      });
      continue;
    }

    const prot = protectedMap.get(row.capture_id);
    if (prot && prot.size > 0) {
      protectedExpired++;
      preserved.push({
        capture_id: row.capture_id,
        captured_at: row.captured_at,
        captured_at_utc: capturedAtUtc,
        raw_response_sha256: row.raw_response_sha256,
        exclude_reasons: [...prot].sort(),
      });
      continue;
    }

    eligibleCandidates.push({
      capture_id: row.capture_id,
      captured_at: row.captured_at,
      captured_at_utc: capturedAtUtc,
      tool: row.tool,
      purpose: row.purpose,
      raw_response_sha256: row.raw_response_sha256,
      raw_bytes: row.raw_bytes ?? 0,
    });
  }

  return {
    protectedMap,
    totalCaptures: rows.length,
    alreadyPruned,
    unparseableOrMissingTime,
    withinRetentionWindow,
    protectedExpired,
    eligibleCandidates,
    preserved,
  };
}

export function pruneDatabase(db, { nowUtc = new Date().toISOString(), apply = false } = {}) {
  const nowMs = parseIsoTimestampWithTimezoneStrict(nowUtc);
  if (nowMs === null) {
    throw new Error(`PRUNE_INVALID_NOW_UTC: Invalid UTC/timezone timestamp '${nowUtc}'`);
  }
  const nowUtcIso = new Date(nowMs).toISOString();
  const cutoffMs = nowMs - RETENTION_MS;
  const cutoffUtc = new Date(cutoffMs).toISOString();

  if (!apply) {
    const evalRes = evaluatePruneCandidates(db, { nowMs, cutoffMs });
    return {
      mode: 'dry_run',
      now_utc: nowUtcIso,
      cutoff_utc: cutoffUtc,
      retention_days: RETENTION_DAYS,
      summary: {
        total_captures: evalRes.totalCaptures,
        already_pruned: evalRes.alreadyPruned,
        unparseable_or_missing_time: evalRes.unparseableOrMissingTime,
        within_retention_window: evalRes.withinRetentionWindow,
        protected_expired: evalRes.protectedExpired,
        eligible_candidates: evalRes.eligibleCandidates.length,
        affected_rows: 0,
      },
      eligible_candidates: evalRes.eligibleCandidates,
      preserved: evalRes.preserved,
      applied_deletions: [],
    };
  }

  return runInTransaction(db, () => {
    const evalRes = evaluatePruneCandidates(db, { nowMs, cutoffMs });
    // Re-check dependencies inside the same transaction before clearing raw_response_json
    const recheckProt = computeProtectionSet(db);
    const updateStmt = db.prepare(`
      UPDATE capture
      SET raw_response_json = NULL, raw_pruned_at = ?
      WHERE capture_id = ? AND pinned = 0 AND raw_response_json IS NOT NULL
    `);

    const appliedDeletions = [];
    let affectedRows = 0;

    for (const cand of evalRes.eligibleCandidates) {
      if (recheckProt.has(cand.capture_id)) {
        throw new Error(`PRUNE_DEPENDENCY_RECHECK_FAILED: capture ${cand.capture_id} became protected before commit`);
      }
      const res = updateStmt.run(nowUtcIso, cand.capture_id);
      const changes = Number(res.changes || 0);
      affectedRows += changes;
      appliedDeletions.push({
        capture_id: cand.capture_id,
        raw_response_sha256: cand.raw_response_sha256,
        raw_pruned_at: nowUtcIso,
        rows_updated: changes,
      });
    }

    return {
      mode: 'apply',
      now_utc: nowUtcIso,
      cutoff_utc: cutoffUtc,
      retention_days: RETENTION_DAYS,
      summary: {
        total_captures: evalRes.totalCaptures,
        already_pruned: evalRes.alreadyPruned,
        unparseable_or_missing_time: evalRes.unparseableOrMissingTime,
        within_retention_window: evalRes.withinRetentionWindow,
        protected_expired: evalRes.protectedExpired,
        eligible_candidates: evalRes.eligibleCandidates.length,
        affected_rows: affectedRows,
      },
      eligible_candidates: evalRes.eligibleCandidates,
      preserved: evalRes.preserved,
      applied_deletions: appliedDeletions,
    };
  });
}
