import { runInTransaction, sha256Hex } from './schema.mjs';

export function createClaim(
  db,
  {
    claimId,
    claimType,
    subjectKey,
    statement,
    status,
    confirmed,
    verified,
    judgedBy,
    judgedAt = new Date().toISOString(),
    verificationNotes = null,
    evidence,
  }
) {
  if (!claimId || !claimType || !subjectKey || !statement || !judgedBy) {
    throw new Error('CLAIM_INVALID_ARGS: claimId, claimType, subjectKey, statement, judgedBy are required');
  }
  if (!Array.isArray(evidence) || evidence.length < 1) {
    throw new Error('CLAIM_REQUIRES_EVIDENCE: At least 1 claim_evidence entry is required');
  }
  const normalizedStatus = status || (verified ? 'verified' : confirmed ? 'confirmed' : 'inconclusive');
  const isConfirmed = confirmed !== undefined ? (confirmed ? 1 : 0) : normalizedStatus === 'confirmed' || normalizedStatus === 'verified' ? 1 : 0;
  const isVerified = verified !== undefined ? (verified ? 1 : 0) : normalizedStatus === 'verified' ? 1 : 0;

  if (isVerified && normalizedStatus !== 'verified') {
    throw new Error('CLAIM_STATUS_MISMATCH: verified=true requires status="verified"');
  }

  return runInTransaction(db, () => {
    const existing = db.prepare('SELECT claim_id FROM claim WHERE claim_id = ?').get(claimId);
    if (existing) {
      throw new Error(`CLAIM_ALREADY_EXISTS: claim_id=${claimId} already exists`);
    }

    const resolvedEvidence = [];

    for (let i = 0; i < evidence.length; i++) {
      const ev = evidence[i];
      const targetTable = ev.targetTable;
      if (!['capture', 'observation', 'action_step', 'object_observation'].includes(targetTable)) {
        throw new Error(`CLAIM_INVALID_EVIDENCE_TABLE: ${targetTable}`);
      }

      let sourceRowKey = null;
      let defaultHash = null;

      if (targetTable === 'capture') {
        const row = db.prepare('SELECT * FROM capture WHERE capture_id = ?').get(ev.captureId);
        if (!row) throw new Error(`CLAIM_EVIDENCE_NOT_FOUND: capture ${ev.captureId}`);
        sourceRowKey = `capture:${row.capture_id}`;
        defaultHash = row.raw_response_sha256;
        if (claimType === 'absence_check') {
          const scope = JSON.parse(row.scope_json || '{}');
          if (scope.can_prove_absence !== true || scope.complete_window_coverage !== true) {
            throw new Error(
              `CLAIM_ABSENCE_PROHIBITED: Capture ${row.capture_id} cannot prove absence (mode=${scope.mode}, complete=${scope.complete_window_coverage}, can_prove_absence=${scope.can_prove_absence})`
            );
          }
        }
      } else if (targetTable === 'observation' || targetTable === 'object_observation') {
        const row = db
          .prepare('SELECT * FROM observation WHERE capture_id = ? AND ordinal = ?')
          .get(ev.captureId, ev.observationOrdinal);
        if (!row) {
          throw new Error(`CLAIM_EVIDENCE_NOT_FOUND: observation ${ev.captureId}:${ev.observationOrdinal}`);
        }
        if (targetTable === 'object_observation') {
          const oo = db
            .prepare('SELECT * FROM object_observation WHERE capture_id = ? AND ordinal = ?')
            .get(ev.captureId, ev.observationOrdinal);
          if (!oo) {
            throw new Error(`CLAIM_EVIDENCE_NOT_FOUND: object_observation ${ev.captureId}:${ev.observationOrdinal}`);
          }
        }
        if (isVerified && row.generation_conflict === 1) {
          throw new Error(
            `CLAIM_VERIFY_FORBIDDEN_STALE_GENERATION: Cannot mark verified using observation ${row.capture_id}:${row.ordinal} with generation_conflict=1 (${row.generation_conflict_reason})`
          );
        }
        sourceRowKey = `${targetTable}:${row.capture_id}:${row.ordinal}`;
        defaultHash = row.raw_item_sha256;
      } else if (targetTable === 'action_step') {
        const row = db
          .prepare('SELECT * FROM action_step WHERE request_key = ? AND step_index = ?')
          .get(ev.actionRequestKey, ev.actionStepIndex);
        if (!row) {
          throw new Error(`CLAIM_EVIDENCE_NOT_FOUND: action_step ${ev.actionRequestKey}:${ev.actionStepIndex}`);
        }
        if (isVerified) {
          if (row.ok !== 1 || row.is_error === 1 || row.error_code) {
            throw new Error(
              `CLAIM_VERIFY_FORBIDDEN_FAILED_ACTION: Cannot mark verified for failed action_step ${row.request_key}:${row.step_index} (ok=${row.ok}, error_code=${row.error_code})`
            );
          }
          const outcomes = row.outcomes_json ? JSON.parse(row.outcomes_json) : null;
          if (!outcomes || outcomes.action_succeeded !== true) {
            throw new Error(
              `CLAIM_VERIFY_FORBIDDEN_OUTCOME: action_step ${row.request_key}:${row.step_index} outcomes.action_succeeded is not true`
            );
          }
          if (claimType === 'value_verified' || row.action === 'set_value' || row.action === 'type') {
            const rb = row.readback_json ? JSON.parse(row.readback_json) : outcomes.value_readback;
            if (!rb || rb.applicable !== true || rb.verified !== true || rb.trusted !== true) {
              throw new Error(
                `CLAIM_VERIFY_FORBIDDEN_UNTRUSTED_READBACK: Cannot mark value_verified for ${row.request_key}:${row.step_index} without applicable+verified+trusted readback`
              );
            }
          }
        }
        sourceRowKey = `action_step:${row.request_key}:${row.step_index}`;
        defaultHash = row.raw_response_sha256;
      }

      const valueExcerpt =
        typeof ev.valueExcerpt === 'string' ? ev.valueExcerpt : JSON.stringify(ev.valueExcerpt ?? '');
      const evidenceSha256 = ev.evidenceSha256 || defaultHash || sha256Hex(Buffer.from(valueExcerpt, 'utf8'));

      resolvedEvidence.push({
        evidenceIndex: i,
        targetTable,
        captureId: targetTable === 'action_step' ? null : ev.captureId,
        observationOrdinal:
          targetTable === 'observation' || targetTable === 'object_observation' ? ev.observationOrdinal : null,
        actionRequestKey: targetTable === 'action_step' ? ev.actionRequestKey : null,
        actionStepIndex: targetTable === 'action_step' ? ev.actionStepIndex : null,
        sourceRowKey: ev.sourceRowKey || sourceRowKey,
        jsonPointer: ev.jsonPointer || '/',
        valueExcerpt,
        evidenceSha256,
      });
    }

    db.prepare(`
      INSERT INTO claim (
        claim_id, claim_type, subject_key, statement, status, confirmed, verified, judged_by, judged_at, verification_notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      claimId,
      claimType,
      subjectKey,
      statement,
      normalizedStatus,
      isConfirmed,
      isVerified,
      judgedBy,
      judgedAt,
      verificationNotes
    );

    const insEv = db.prepare(`
      INSERT INTO claim_evidence (
        claim_id, evidence_index, target_table, capture_id, observation_ordinal,
        action_request_key, action_step_index, source_row_key, json_pointer, value_excerpt, evidence_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const ev of resolvedEvidence) {
      insEv.run(
        claimId,
        ev.evidenceIndex,
        ev.targetTable,
        ev.captureId,
        ev.observationOrdinal,
        ev.actionRequestKey,
        ev.actionStepIndex,
        ev.sourceRowKey,
        ev.jsonPointer,
        ev.valueExcerpt,
        ev.evidenceSha256
      );
    }

    return {
      claimId,
      status: normalizedStatus,
      confirmed: isConfirmed === 1,
      verified: isVerified === 1,
      evidenceCount: resolvedEvidence.length,
    };
  });
}

export function queryClaimWithEvidence(db, claimId) {
  const claim = db.prepare('SELECT * FROM claim WHERE claim_id = ?').get(claimId);
  if (!claim) return null;
  const evidence = db
    .prepare('SELECT * FROM claim_evidence WHERE claim_id = ? ORDER BY evidence_index ASC')
    .all(claimId);
  return { claim, evidence };
}
