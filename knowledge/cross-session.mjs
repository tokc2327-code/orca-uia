import {
  isAncestorPathReadable,
  isReadableControlType,
  nfc,
  normalizeAncestorPath,
  verifyAndComputeAncestryForNodes,
} from './identity.mjs';
import { runInTransaction, sha256Hex } from './schema.mjs';

export function computePersistentEntityId({ applicationKey, contextScopeKey, matchBasis, levelKeys }) {
  const appKeyNfc = nfc(applicationKey);
  const ctxKeyNfc = nfc(contextScopeKey);
  if (!appKeyNfc) throw new Error('applicationKey is required for computePersistentEntityId');
  if (!ctxKeyNfc) throw new Error('contextScopeKey is required for computePersistentEntityId');
  if (matchBasis !== 'automation_id_type' && matchBasis !== 'name_ancestor_path') {
    throw new Error(`INVALID_PERSISTENT_MATCH_BASIS: ${matchBasis} is not permitted for cross-session identity`);
  }
  const payload = ['uia-persistent-v1', appKeyNfc, ctxKeyNfc, matchBasis, levelKeys];
  const canonicalInputJson = JSON.stringify(payload);
  const entityId = sha256Hex(Buffer.from(canonicalInputJson, 'utf8'));
  return { entityId, canonicalInputJson };
}

export function resolveContextScopeKey(captureRow, contextScopeKeyOverride = null) {
  if (typeof contextScopeKeyOverride === 'string' && contextScopeKeyOverride.trim().length > 0) {
    return {
      contextScopeKey: nfc(contextScopeKeyOverride.trim()),
      provenance: 'explicit_context_scope',
    };
  }
  if (typeof captureRow?.window_title === 'string' && captureRow.window_title.trim().length > 0) {
    return {
      contextScopeKey: nfc(captureRow.window_title.trim()),
      provenance: 'verified_window_title',
    };
  }
  return {
    contextScopeKey: null,
    provenance: 'missing',
  };
}

function parseAncestorPathSafe(jsonStr) {
  if (!jsonStr) return null;
  try {
    const parsed = JSON.parse(jsonStr);
    return normalizeAncestorPath(parsed);
  } catch {
    return null;
  }
}

export function linkCaptureCrossSession(
  db,
  {
    captureId,
    contextScopeKey = null,
    nowUtc = new Date().toISOString(),
    injectFailAtOrdinal = null,
  }
) {
  if (!captureId) {
    throw new Error('LINK_INVALID_ARGS: captureId is required');
  }

  return runInTransaction(db, () => {
    const cap = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(captureId);
    if (!cap) {
      throw new Error(`CAPTURE_NOT_FOUND: ${captureId}`);
    }

    const appKey = cap.application_key ? nfc(cap.application_key) : null;
    const { contextScopeKey: resolvedCtx, provenance: ctxProvenance } = resolveContextScopeKey(cap, contextScopeKey);

    const observations = db
      .prepare(`
        SELECT o.*, oo.object_id AS ui_object_id, oo.match_basis AS ui_object_match_basis
        FROM observation o
        LEFT JOIN object_observation oo
          ON oo.capture_id = o.capture_id AND oo.ordinal = o.ordinal
        WHERE o.capture_id = ?
        ORDER BY o.ordinal ASC
      `)
      .all(captureId);

    const existingMatches = db
      .prepare('SELECT * FROM object_identity_match WHERE capture_id = ? ORDER BY ordinal ASC')
      .all(captureId);

    if (existingMatches.length > 0) {
      let existingCtx = null;
      let existingApp = null;
      try {
        const src = JSON.parse(existingMatches[0].source_json || '{}');
        existingCtx = src.context_scope_key ?? null;
        existingApp = src.application_key ?? null;
      } catch {}
      if (existingMatches.length === observations.length && existingCtx === resolvedCtx && existingApp === appKey) {
        const linkedCnt = existingMatches.filter((m) => m.match_status === 'linked').length;
        return {
          status: 'idempotent_noop',
          captureId,
          applicationKey: appKey,
          contextScopeKey: resolvedCtx,
          evaluatedCount: existingMatches.length,
          linkedCount: linkedCnt,
          unlinkedCount: existingMatches.length - linkedCnt,
          newEntityCount: 0,
          reusedEntityCount: 0,
        };
      }
      const err = new Error(
        `CROSS_SESSION_LINK_CONFLICT: capture ${captureId} already evaluated with app=${existingApp}, ctx=${existingCtx}; incoming app=${appKey}, ctx=${resolvedCtx}`
      );
      err.code = 'CROSS_SESSION_LINK_CONFLICT';
      throw err;
    }

    // Re-verify collector ancestry table from raw_response_json when present so tampered DB rows cannot bypass verification.
    let rawAncestryByOrdinal = null;
    if (typeof cap.raw_response_json === 'string' && cap.raw_response_json.length > 0) {
      try {
        const parsedRaw = JSON.parse(cap.raw_response_json);
        const payload =
          parsedRaw?.result?.structuredContent ||
          parsedRaw?.structuredContent ||
          parsedRaw;
        if (payload && Array.isArray(payload.nodes) && (payload.ancestry || payload.capture?.effective_params?.include_ancestry === true)) {
          rawAncestryByOrdinal = verifyAndComputeAncestryForNodes(payload.nodes, {
            ancestry: payload.ancestry ?? null,
            capture: payload.capture ?? null,
            scope: payload.capture?.scope || {},
            effectiveParams: payload.capture?.effective_params || {},
          });
        }
      } catch {
        rawAncestryByOrdinal = null;
      }
    }

    const parsedObs = observations.map((obs) => {
      let ancestorPath = parseAncestorPathSafe(obs.ancestor_path_json);
      let effectiveCompleteness = obs.ancestor_path_completeness;
      let ancestryIntegrityReason = null;

      const rawAnc = rawAncestryByOrdinal?.results?.[obs.ordinal] || null;
      if (rawAnc) {
        if (rawAnc.completeness !== 'complete') {
          effectiveCompleteness = rawAnc.completeness;
          if (rawAnc.rejected) {
            ancestorPath = null;
            ancestryIntegrityReason = rawAnc.ancestryReason || 'ancestry_verification_failed';
          } else {
            ancestryIntegrityReason = rawAnc.ancestryReason || null;
          }
        } else if (
          effectiveCompleteness === 'complete' &&
          JSON.stringify(ancestorPath) !== JSON.stringify(rawAnc.ancestorPath)
        ) {
          effectiveCompleteness = 'unknown';
          ancestorPath = null;
          ancestryIntegrityReason = 'db_ancestor_path_mismatch_with_raw_ancestry';
        }
      }

      if (effectiveCompleteness === 'complete') {
        const readablePath = Array.isArray(ancestorPath) && isAncestorPathReadable(ancestorPath);
        const depthOk = obs.depth === null || obs.depth === undefined || (Array.isArray(ancestorPath) && ancestorPath.length === obs.depth);
        const rejectedAtIngest = typeof obs.unmatched_reason === 'string' && obs.unmatched_reason.startsWith('ancestry_rejected:');
        if (!readablePath || !depthOk || rejectedAtIngest) {
          effectiveCompleteness = 'unknown';
          ancestorPath = null;
          ancestryIntegrityReason = rejectedAtIngest
            ? obs.unmatched_reason
            : !readablePath
              ? 'ancestor_path_unreadable_segment'
              : 'ancestor_path_depth_mismatch';
        }
      }

      const aidReadable = typeof obs.automation_id === 'string' && obs.automation_id.length > 0;
      const ctReadable = isReadableControlType(obs.control_type);
      const nameReadable = typeof obs.name === 'string' && obs.name.length > 0;
      const ridReadable =
        typeof obs.runtime_id === 'string' &&
        obs.runtime_id.length > 0 &&
        obs.runtime_id_status !== 'unreadable';
      return {
        ...obs,
        ancestorPath,
        ancestor_path_completeness: effectiveCompleteness,
        ancestryIntegrityReason,
        rawAncestry: rawAnc,
        aidReadable,
        ctReadable,
        nameReadable,
        ridReadable,
      };
    });

    const aidTypeGroups = new Map();
    const namePathGroups = new Map();
    for (const obs of parsedObs) {
      if (obs.aidReadable && obs.ctReadable) {
        const key = JSON.stringify([nfc(obs.automation_id), nfc(obs.control_type)]);
        const arr = aidTypeGroups.get(key) || [];
        arr.push(obs);
        aidTypeGroups.set(key, arr);
      }
      if (
        obs.nameReadable &&
        obs.ctReadable &&
        obs.ancestor_path_completeness === 'complete' &&
        Array.isArray(obs.ancestorPath)
      ) {
        const key = JSON.stringify([nfc(obs.name), nfc(obs.control_type), obs.ancestorPath]);
        const arr = namePathGroups.get(key) || [];
        arr.push(obs);
        namePathGroups.set(key, arr);
      }
    }

    const existingEntityStmt = db.prepare('SELECT * FROM persistent_entity WHERE entity_id = ?');
    const sameNameEntityStmt =
      appKey && resolvedCtx
        ? db.prepare(`
            SELECT entity_id, match_basis, automation_id, name, control_type, ancestor_path_json, first_capture_id
            FROM persistent_entity
            WHERE application_key = ? AND context_scope_key = ? AND name = ? AND control_type = ?
          `)
        : null;
    const crossSessionRidStmt = db.prepare(`
      SELECT o.capture_id, o.ordinal, o.automation_id, o.name, o.control_type, o.runtime_id,
             c.collector_instance_id, c.generation, c.window_pid, c.window_hwnd_dec
      FROM observation o
      JOIN capture c ON c.capture_id = o.capture_id
      WHERE o.runtime_id = ?
        AND o.capture_id != ?
        AND (
          c.collector_instance_id != ?
          OR IFNULL(c.window_pid, -1) != IFNULL(?, -1)
          OR IFNULL(c.window_hwnd_dec, -1) != IFNULL(?, -1)
          OR IFNULL(c.generation, -1) != IFNULL(?, -1)
        )
    `);

    const insEntityStmt = db.prepare(`
      INSERT INTO persistent_entity (
        entity_id, key_version, application_key, context_scope_key, match_basis,
        level_keys_json, canonical_input_json, control_type, automation_id, name,
        ancestor_path_json, first_capture_id, created_at
      ) VALUES (?, 'uia-persistent-v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insLinkStmt = db.prepare(`
      INSERT INTO persistent_object_link (
        capture_id, ordinal, entity_id, ui_object_id, match_basis,
        candidate_count, evidence_json, linked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insMatchStmt = db.prepare(`
      INSERT INTO object_identity_match (
        capture_id, ordinal, ui_object_id, entity_id, match_status, match_basis,
        unlinked_reason, candidate_count, candidates_json, source_json, evidence_json, evaluated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let linkedCount = 0;
    let unlinkedCount = 0;
    let newEntityCount = 0;
    let reusedEntityCount = 0;
    const createdEntitiesInTx = new Set();

    for (let idx = 0; idx < parsedObs.length; idx++) {
      if (injectFailAtOrdinal !== null && idx === injectFailAtOrdinal) {
        throw new Error(`INJECTED_CROSS_SESSION_LINK_FAILURE at ordinal ${idx}`);
      }
      const obs = parsedObs[idx];
      const sourceObj = {
        capture_id: cap.capture_id,
        ordinal: obs.ordinal,
        collector_instance_id: cap.collector_instance_id,
        generation: cap.generation,
        window_pid: cap.window_pid,
        window_hwnd_dec: cap.window_hwnd_dec,
        window_title: cap.window_title,
        application_key: appKey,
        context_scope_key: resolvedCtx,
        context_provenance: ctxProvenance,
        ui_object_id: obs.ui_object_id || null,
        ui_object_match_basis: obs.ui_object_match_basis || null,
        observation_source_kind: obs.source_kind,
      };

      const writeOutcome = ({
        entityId = null,
        matchStatus,
        matchBasis,
        unlinkedReason = null,
        candidateCount = 0,
        candidates = [],
        evidence = {},
      }) => {
        if (matchStatus === 'linked' && entityId) {
          insLinkStmt.run(
            cap.capture_id,
            obs.ordinal,
            entityId,
            obs.ui_object_id || null,
            matchBasis,
            candidateCount,
            JSON.stringify(evidence),
            nowUtc
          );
          linkedCount++;
        } else {
          unlinkedCount++;
        }
        insMatchStmt.run(
          cap.capture_id,
          obs.ordinal,
          obs.ui_object_id || null,
          entityId,
          matchStatus,
          matchBasis,
          unlinkedReason,
          candidateCount,
          JSON.stringify(candidates),
          JSON.stringify(sourceObj),
          JSON.stringify(evidence),
          nowUtc
        );
      };

      if (cap.purpose !== 'full_snapshot' || obs.source_kind !== 'snapshot_node') {
        writeOutcome({
          matchStatus: 'not_applicable',
          matchBasis: 'none',
          unlinkedReason: 'non_full_snapshot_scope',
          evidence: { purpose: cap.purpose, source_kind: obs.source_kind },
        });
        continue;
      }

      if (!appKey) {
        writeOutcome({
          matchStatus: 'insufficient_evidence',
          matchBasis: 'none',
          unlinkedReason: 'missing_application_context',
          evidence: { reason: 'application_key is required for cross-session matching' },
        });
        continue;
      }

      if (!resolvedCtx) {
        writeOutcome({
          matchStatus: 'insufficient_evidence',
          matchBasis: 'none',
          unlinkedReason: 'missing_context_scope',
          evidence: { reason: 'context_scope_key or window_title is required for cross-session matching' },
        });
        continue;
      }

      if (obs.generation_conflict === 1) {
        writeOutcome({
          matchStatus: 'conflict',
          matchBasis: 'none',
          unlinkedReason: obs.generation_conflict_reason || 'generation_conflict',
          evidence: { generation_conflict: true, reason: obs.generation_conflict_reason },
        });
        continue;
      }

      // Note: Same-name entities in same (app, ctx) used to record rejected same-name-different-identity candidates.
      const sameNamePeers =
        obs.nameReadable && obs.ctReadable && sameNameEntityStmt
          ? sameNameEntityStmt.all(appKey, resolvedCtx, nfc(obs.name), nfc(obs.control_type))
          : [];

      // Level CS-1: Unique (automation_id, control_type) within verified (application_key, context_scope_key)
      if (obs.aidReadable) {
        if (!obs.ctReadable) {
          writeOutcome({
            matchStatus: 'insufficient_evidence',
            matchBasis: 'none',
            unlinkedReason: 'control_type_unreadable_for_automation_id',
            evidence: { automation_id: obs.automation_id, control_type: obs.control_type },
          });
          continue;
        }
        const key = JSON.stringify([nfc(obs.automation_id), nfc(obs.control_type)]);
        const siblings = aidTypeGroups.get(key) || [];
        if (siblings.length > 1) {
          writeOutcome({
            matchStatus: 'ambiguous',
            matchBasis: 'automation_id_type',
            unlinkedReason: 'multiple_candidates_automation_id_type',
            candidateCount: siblings.length,
            candidates: siblings.map((s) => ({
              ordinal: s.ordinal,
              automation_id: s.automation_id,
              name: s.name,
              control_type: s.control_type,
              rejection_reason: 'multiple_candidates_in_capture',
            })),
            evidence: { rule: 'cs_level_1_automation_id_type', sibling_count: siblings.length },
          });
          continue;
        }

        const levelKeys = [nfc(obs.automation_id), nfc(obs.control_type)];
        const { entityId, canonicalInputJson } = computePersistentEntityId({
          applicationKey: appKey,
          contextScopeKey: resolvedCtx,
          matchBasis: 'automation_id_type',
          levelKeys,
        });
        const existingEntity = existingEntityStmt.get(entityId);
        const existedBefore = Boolean(existingEntity) || createdEntitiesInTx.has(entityId);
        if (!existedBefore) {
          insEntityStmt.run(
            entityId,
            appKey,
            resolvedCtx,
            'automation_id_type',
            JSON.stringify(levelKeys),
            canonicalInputJson,
            nfc(obs.control_type),
            nfc(obs.automation_id),
            obs.nameReadable ? nfc(obs.name) : null,
            obs.ancestorPath ? JSON.stringify(obs.ancestorPath) : null,
            cap.capture_id,
            nowUtc
          );
          createdEntitiesInTx.add(entityId);
          newEntityCount++;
        } else {
          reusedEntityCount++;
        }

        const rejectedSameNamePeers = sameNamePeers
          .filter((p) => p.entity_id !== entityId)
          .map((p) => ({
            entity_id: p.entity_id,
            match_basis: p.match_basis,
            automation_id: p.automation_id,
            name: p.name,
            control_type: p.control_type,
            first_capture_id: p.first_capture_id,
            status: 'rejected_candidate',
            rejection_reason:
              p.automation_id && p.automation_id !== nfc(obs.automation_id)
                ? 'same_name_different_automation_id'
                : 'same_name_different_identity',
          }));

        const candidates = [
          {
            entity_id: entityId,
            match_basis: 'automation_id_type',
            automation_id: nfc(obs.automation_id),
            name: obs.nameReadable ? nfc(obs.name) : null,
            control_type: nfc(obs.control_type),
            status: 'selected',
          },
          ...rejectedSameNamePeers,
        ];

        writeOutcome({
          entityId,
          matchStatus: 'linked',
          matchBasis: 'automation_id_type',
          candidateCount: 1,
          candidates,
          evidence: {
            rule: 'cs_level_1_automation_id_type',
            application_key: appKey,
            context_scope_key: resolvedCtx,
            automation_id: nfc(obs.automation_id),
            control_type: nfc(obs.control_type),
            existing_entity_reused: existedBefore,
            first_capture_id: existingEntity ? existingEntity.first_capture_id : cap.capture_id,
            rejected_same_name_count: rejectedSameNamePeers.length,
          },
        });
        continue;
      }

      // Level CS-2: Unique (name, control_type, complete ancestor_path) within verified (application_key, context_scope_key)
      if (
        obs.nameReadable &&
        obs.ctReadable &&
        obs.ancestor_path_completeness === 'complete' &&
        Array.isArray(obs.ancestorPath)
      ) {
        const key = JSON.stringify([nfc(obs.name), nfc(obs.control_type), obs.ancestorPath]);
        const siblings = namePathGroups.get(key) || [];
        if (siblings.length > 1) {
          writeOutcome({
            matchStatus: 'ambiguous',
            matchBasis: 'name_ancestor_path',
            unlinkedReason: 'multiple_candidates_name_ancestor_path',
            candidateCount: siblings.length,
            candidates: siblings.map((s) => ({
              ordinal: s.ordinal,
              name: s.name,
              control_type: s.control_type,
              ancestor_path: s.ancestorPath,
              rejection_reason: 'multiple_candidates_in_capture',
            })),
            evidence: { rule: 'cs_level_2_name_ancestor_path', sibling_count: siblings.length },
          });
          continue;
        }

        const levelKeys = [nfc(obs.name), nfc(obs.control_type), obs.ancestorPath];
        const { entityId, canonicalInputJson } = computePersistentEntityId({
          applicationKey: appKey,
          contextScopeKey: resolvedCtx,
          matchBasis: 'name_ancestor_path',
          levelKeys,
        });
        const existingEntity = existingEntityStmt.get(entityId);
        const existedBefore = Boolean(existingEntity) || createdEntitiesInTx.has(entityId);
        if (!existedBefore) {
          insEntityStmt.run(
            entityId,
            appKey,
            resolvedCtx,
            'name_ancestor_path',
            JSON.stringify(levelKeys),
            canonicalInputJson,
            nfc(obs.control_type),
            null,
            nfc(obs.name),
            JSON.stringify(obs.ancestorPath),
            cap.capture_id,
            nowUtc
          );
          createdEntitiesInTx.add(entityId);
          newEntityCount++;
        } else {
          reusedEntityCount++;
        }

        const rejectedSameNamePeers = sameNamePeers
          .filter((p) => p.entity_id !== entityId)
          .map((p) => ({
            entity_id: p.entity_id,
            match_basis: p.match_basis,
            automation_id: p.automation_id,
            name: p.name,
            control_type: p.control_type,
            ancestor_path_json: p.ancestor_path_json,
            first_capture_id: p.first_capture_id,
            status: 'rejected_candidate',
            rejection_reason: p.automation_id
              ? 'same_name_other_has_automation_id'
              : 'same_name_different_ancestor_path',
          }));

        const candidates = [
          {
            entity_id: entityId,
            match_basis: 'name_ancestor_path',
            name: nfc(obs.name),
            control_type: nfc(obs.control_type),
            ancestor_path: obs.ancestorPath,
            status: 'selected',
          },
          ...rejectedSameNamePeers,
        ];

        writeOutcome({
          entityId,
          matchStatus: 'linked',
          matchBasis: 'name_ancestor_path',
          candidateCount: 1,
          candidates,
          evidence: {
            rule: 'cs_level_2_name_ancestor_path',
            application_key: appKey,
            context_scope_key: resolvedCtx,
            name: nfc(obs.name),
            control_type: nfc(obs.control_type),
            ancestor_path_completeness: obs.ancestor_path_completeness,
            existing_entity_reused: existedBefore,
            first_capture_id: existingEntity ? existingEntity.first_capture_id : cap.capture_id,
            rejected_same_name_count: rejectedSameNamePeers.length,
          },
        });
        continue;
      }

      // Level CS-3: Rejection / Insufficient Evidence checks
      // 3a. Ancestry integrity rejection (e.g. cycle, cross-capture ref, claimed complete with missing/unreadable data)
      if (obs.rawAncestry?.rejected || (obs.ancestryIntegrityReason && obs.ancestor_path_completeness !== 'complete' && obs.rawAncestry === null && !obs.ridReadable)) {
        writeOutcome({
          matchStatus: 'rejected',
          matchBasis: 'none',
          unlinkedReason: `ancestry_rejected:${obs.ancestryIntegrityReason || obs.rawAncestry?.ancestryReason || 'ancestry_integrity_failed'}`,
          candidateCount: 0,
          candidates: [],
          evidence: {
            rule: 'cs_reject_invalid_ancestry',
            ancestor_path_completeness: obs.ancestor_path_completeness,
            ancestry_reason: obs.ancestryIntegrityReason || obs.rawAncestry?.ancestryReason || null,
            anomalies: obs.rawAncestry?.anomalies || [],
          },
        });
        continue;
      }

      // 3b. RuntimeId present without cross-session basis -> explicitly refuse RuntimeId-only matching
      if (obs.ridReadable) {
        const crossRidPeers = crossSessionRidStmt.all(
          obs.runtime_id,
          cap.capture_id,
          cap.collector_instance_id,
          cap.window_pid,
          cap.window_hwnd_dec,
          cap.generation
        );
        const candidates = crossRidPeers.map((p) => ({
          capture_id: p.capture_id,
          ordinal: p.ordinal,
          collector_instance_id: p.collector_instance_id,
          generation: p.generation,
          window_pid: p.window_pid,
          window_hwnd_dec: p.window_hwnd_dec,
          runtime_id: p.runtime_id,
          name: p.name,
          control_type: p.control_type,
          status: 'rejected_candidate',
          rejection_reason: 'runtime_id_not_valid_across_sessions',
        }));
        writeOutcome({
          matchStatus: 'rejected',
          matchBasis: 'runtime_id_only_rejected',
          unlinkedReason: 'runtime_id_cross_session_forbidden',
          candidateCount: candidates.length,
          candidates,
          evidence: {
            rule: 'cs_reject_runtime_id_cross_session',
            runtime_id: obs.runtime_id,
            ancestor_path_completeness: obs.ancestor_path_completeness,
            ancestry_reason: obs.ancestryIntegrityReason || null,
            cross_session_runtime_id_collisions: candidates.length,
          },
        });
        continue;
      }

      // 3c. Same-name without verifiable identity (missing AutomationId & incomplete ancestor_path)
      if (obs.nameReadable && obs.ctReadable && sameNamePeers.length > 0) {
        const candidates = sameNamePeers.map((p) => ({
          entity_id: p.entity_id,
          match_basis: p.match_basis,
          automation_id: p.automation_id,
          name: p.name,
          control_type: p.control_type,
          status: 'rejected_candidate',
          rejection_reason: 'same_name_without_verifiable_identity',
        }));
        writeOutcome({
          matchStatus: 'rejected',
          matchBasis: 'name_only_rejected',
          unlinkedReason: `same_name_without_verifiable_identity:ancestor_path_${obs.ancestor_path_completeness}`,
          candidateCount: candidates.length,
          candidates,
          evidence: {
            rule: 'cs_reject_name_only',
            name: nfc(obs.name),
            control_type: nfc(obs.control_type),
            ancestor_path_completeness: obs.ancestor_path_completeness,
            ancestry_reason: obs.ancestryIntegrityReason || null,
          },
        });
        continue;
      }

      // 3d. Generic insufficient evidence
      let reason = 'insufficient_evidence';
      if (!obs.ctReadable) {
        reason = 'control_type_unreadable';
      } else if (obs.ancestor_path_completeness !== 'complete') {
        reason = obs.ancestryIntegrityReason
          ? `incomplete_ancestor_path_${obs.ancestor_path_completeness}:${obs.ancestryIntegrityReason}`
          : `incomplete_ancestor_path_${obs.ancestor_path_completeness}`;
      } else if (!obs.nameReadable) {
        reason = 'missing_name_and_automation_id';
      }
      writeOutcome({
        matchStatus: 'insufficient_evidence',
        matchBasis: obs.ctReadable && obs.depth !== null ? 'type_depth' : 'none',
        unlinkedReason: reason,
        candidateCount: 0,
        candidates: [],
        evidence: {
          control_type: obs.control_type,
          depth: obs.depth,
          ancestor_path_completeness: obs.ancestor_path_completeness,
          ancestry_reason: obs.ancestryIntegrityReason || null,
        },
      });
    }

    return {
      status: 'linked',
      captureId: cap.capture_id,
      applicationKey: appKey,
      contextScopeKey: resolvedCtx,
      evaluatedCount: parsedObs.length,
      linkedCount,
      unlinkedCount,
      newEntityCount,
      reusedEntityCount,
    };
  });
}
