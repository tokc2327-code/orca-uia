import { runInTransaction, sha256Hex } from './schema.mjs';

export function canonicalizeValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  const out = {};
  for (const key of Object.keys(val).sort()) {
    if (val[key] !== undefined) {
      out[key] = canonicalizeValue(val[key]);
    }
  }
  return out;
}

export function computeCanonicalDigest(obj) {
  const canonicalJson = JSON.stringify(canonicalizeValue(obj));
  return sha256Hex(Buffer.from(canonicalJson, 'utf8'));
}

export const DEFAULT_DEPRECATION_POLICY = {
  refuted_claim_action: 'needs_revision_and_block_load',
  auto_deprecate_on_claim_refutation: false,
  deprecation_trigger: 'explicit_retirement_after_verified_replacement',
  preserves_audit_history: true,
};

function checkClaimsValidForSkill(db, claimIds) {
  if (!Array.isArray(claimIds) || claimIds.length === 0) {
    throw new Error('SKILL_REQUIRES_CLAIMS: At least one verified claim_id is required');
  }
  const uniqueIds = [...new Set(claimIds)];
  const claimStmt = db.prepare('SELECT * FROM claim WHERE claim_id = ?');
  const refutStmt = db.prepare('SELECT * FROM claim_refutation WHERE claim_id = ?');
  const invalid = [];

  for (const cid of uniqueIds) {
    const c = claimStmt.get(cid);
    const r = refutStmt.get(cid);
    if (!c) {
      invalid.push({ claim_id: cid, reason: 'claim_not_found' });
    } else if (r || c.status === 'rejected') {
      invalid.push({ claim_id: cid, reason: 'claim_refuted_or_rejected', status: c.status });
    } else if (c.status !== 'verified' || c.verified !== 1) {
      invalid.push({ claim_id: cid, reason: 'claim_not_verified', status: c.status, verified: c.verified });
    }
  }

  if (invalid.length > 0) {
    const hasRefuted = invalid.some((x) => x.reason === 'claim_refuted_or_rejected');
    const code = hasRefuted ? 'SKILL_CLAIM_REFUTED' : 'SKILL_CLAIM_NOT_VERIFIED';
    const err = new Error(`${code}: ${JSON.stringify(invalid)}`);
    err.code = code;
    throw err;
  }
  return uniqueIds;
}

export function registerCandidateSkill(
  db,
  {
    skillId,
    version,
    ruleSummary,
    ruleSpec,
    envSpec,
    claimIds,
    derivedFromVersion = null,
    supersedesVersion = null,
    deprecationPolicy = DEFAULT_DEPRECATION_POLICY,
    actor = 'skill-registry',
    nowUtc = new Date().toISOString(),
  }
) {
  if (!skillId || !version || !ruleSummary || !ruleSpec || !envSpec) {
    throw new Error('SKILL_INVALID_ARGS: skillId, version, ruleSummary, ruleSpec, envSpec are required');
  }

  const ruleDigest = computeCanonicalDigest({ rule_summary: ruleSummary, rule_spec: ruleSpec });
  const envFingerprint = computeCanonicalDigest(envSpec);
  const ruleSpecJson = JSON.stringify(canonicalizeValue(ruleSpec));
  const envSpecJson = JSON.stringify(canonicalizeValue(envSpec));
  const policyJson = JSON.stringify(canonicalizeValue(deprecationPolicy || DEFAULT_DEPRECATION_POLICY));

  return runInTransaction(db, () => {
    const uniqueClaims = checkClaimsValidForSkill(db, claimIds);
    const existing = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, version);

    if (existing) {
      if (existing.rule_digest !== ruleDigest) {
        const err = new Error(
          `SKILL_RULE_CONFLICT: (${skillId}, ${version}) already registered with rule_digest=${existing.rule_digest}, incoming=${ruleDigest}`
        );
        err.code = 'SKILL_RULE_CONFLICT';
        throw err;
      }
      if (existing.env_fingerprint !== envFingerprint) {
        const err = new Error(
          `SKILL_ENV_CONFLICT: (${skillId}, ${version}) already registered with env_fingerprint=${existing.env_fingerprint}, incoming=${envFingerprint}`
        );
        err.code = 'SKILL_ENV_CONFLICT';
        throw err;
      }
      const existingClaims = db
        .prepare('SELECT claim_id FROM skill_claim_ref WHERE skill_id = ? AND version = ? ORDER BY claim_id')
        .all(skillId, version)
        .map((r) => r.claim_id);
      if (JSON.stringify(existingClaims) !== JSON.stringify([...uniqueClaims].sort())) {
        const err = new Error(
          `SKILL_RULE_CONFLICT: (${skillId}, ${version}) claim_refs mismatch`
        );
        err.code = 'SKILL_RULE_CONFLICT';
        throw err;
      }
      return {
        status: 'idempotent_noop',
        skillId,
        version,
        skillStatus: existing.status,
        ruleDigest,
        envFingerprint,
      };
    }

    db.prepare(`
      INSERT INTO skill_definition (
        skill_id, version, rule_summary, rule_digest, rule_spec_json, status,
        env_fingerprint, env_spec_json, derived_from_version, supersedes_version,
        deprecation_policy_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      skillId,
      version,
      ruleSummary,
      ruleDigest,
      ruleSpecJson,
      envFingerprint,
      envSpecJson,
      derivedFromVersion,
      supersedesVersion,
      policyJson,
      nowUtc,
      nowUtc
    );

    const insRef = db.prepare(`
      INSERT INTO skill_claim_ref (skill_id, version, claim_id, ref_role, added_at)
      VALUES (?, ?, ?, 'supporting', ?)
    `);
    for (const cid of uniqueClaims) {
      insRef.run(skillId, version, cid, nowUtc);
    }

    db.prepare(`
      INSERT INTO skill_state_audit (
        skill_id, version, from_status, to_status, trigger_kind, reason,
        evidence_json, actor, transitioned_at
      ) VALUES (?, ?, NULL, 'candidate', ?, ?, ?, ?, ?)
    `).run(
      skillId,
      version,
      derivedFromVersion ? 'rederive_candidate' : 'register_candidate',
      derivedFromVersion
        ? `Re-derived new candidate version from ${derivedFromVersion}`
        : 'Initial candidate registration',
      JSON.stringify({ rule_digest: ruleDigest, env_fingerprint: envFingerprint, claim_ids: uniqueClaims }),
      actor,
      nowUtc
    );

    return {
      status: 'registered',
      skillId,
      version,
      skillStatus: 'candidate',
      ruleDigest,
      envFingerprint,
      claimIds: uniqueClaims,
    };
  });
}

export function recordSkillRun(
  db,
  {
    runId,
    skillId,
    version,
    runAt = new Date().toISOString(),
    dbPath,
    captureId,
    postCaptureId = null,
    envFingerprint,
    windowPid,
    windowHwndDec,
    collectorInstanceId,
    actionRequestKey = null,
    actionStepIndex = null,
    isDryRun = false,
    isReplay = false,
    readbackOk = false,
    readbackEvidence = {},
    runSucceeded = false,
    receiptPayload = null,
    nowUtc = new Date().toISOString(),
  }
) {
  if (!runId || !skillId || !version || !dbPath || !captureId || !envFingerprint || !collectorInstanceId) {
    throw new Error('SKILL_RUN_INVALID_ARGS: runId, skillId, version, dbPath, captureId, envFingerprint, collectorInstanceId are required');
  }

  return runInTransaction(db, () => {
    const skill = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, version);
    if (!skill) {
      throw new Error(`SKILL_NOT_FOUND: ${skillId}@${version}`);
    }

    const existingRun = db.prepare('SELECT run_id FROM skill_run WHERE run_id = ?').get(runId);
    if (existingRun) {
      const err = new Error(`SKILL_DUPLICATE_RUN_ID: run_id=${runId} already exists`);
      err.code = 'SKILL_DUPLICATE_RUN_ID';
      throw err;
    }

    const cap = db.prepare('SELECT capture_id FROM capture WHERE capture_id = ?').get(captureId);
    if (!cap) {
      throw new Error(`CAPTURE_NOT_FOUND: ${captureId}`);
    }

    const receiptSha256 = sha256Hex(
      Buffer.from(
        JSON.stringify(
          receiptPayload !== null
            ? receiptPayload
            : { captureId, postCaptureId, windowPid, windowHwndDec, readbackEvidence, runSucceeded }
        ),
        'utf8'
      )
    );

    // Determine whether this run qualifies toward the 2-run promotion requirement
    let countsForPromotion = 1;
    let disqualificationReason = null;

    if (skill.status === 'needs_revision' || skill.status === 'deprecated') {
      countsForPromotion = 0;
      disqualificationReason = `skill_status_blocked:${skill.status}`;
    } else if (isDryRun) {
      countsForPromotion = 0;
      disqualificationReason = 'dry_run_not_counted';
    } else if (isReplay) {
      countsForPromotion = 0;
      disqualificationReason = 'replay_not_counted';
    } else if (envFingerprint !== skill.env_fingerprint) {
      countsForPromotion = 0;
      disqualificationReason = 'cross_env_fingerprint_mismatch';
    } else if (!runSucceeded) {
      countsForPromotion = 0;
      disqualificationReason = 'run_failed';
    } else if (!readbackOk) {
      countsForPromotion = 0;
      disqualificationReason = 'independent_readback_failed';
    } else {
      // Check referenced claims are still verified and not refuted
      const badClaims = db
        .prepare(`
          SELECT r.claim_id, c.status, c.verified, cr.claim_id AS refuted_id
          FROM skill_claim_ref r
          JOIN claim c ON c.claim_id = r.claim_id
          LEFT JOIN claim_refutation cr ON cr.claim_id = r.claim_id
          WHERE r.skill_id = ? AND r.version = ?
            AND (cr.claim_id IS NOT NULL OR c.status != 'verified' OR c.verified != 1)
        `)
        .all(skillId, version);
      if (badClaims.length > 0) {
        countsForPromotion = 0;
        disqualificationReason = `referenced_claim_invalid:${badClaims.map((x) => x.claim_id).join(',')}`;
      } else {
        // Check duplicate capture_id, receipt_sha256, or same process/window among already-qualifying runs
        const priorQualifying = db
          .prepare(`
            SELECT run_id, capture_id, window_pid, window_hwnd_dec, receipt_sha256
            FROM skill_run
            WHERE skill_id = ? AND version = ? AND counts_for_promotion = 1
          `)
          .all(skillId, version);

        if (priorQualifying.some((p) => p.capture_id === captureId)) {
          countsForPromotion = 0;
          disqualificationReason = 'duplicate_capture_id_receipt';
        } else if (priorQualifying.some((p) => p.receipt_sha256 === receiptSha256)) {
          countsForPromotion = 0;
          disqualificationReason = 'duplicate_receipt_sha256';
        } else if (priorQualifying.some((p) => p.window_pid === windowPid || p.window_hwnd_dec === windowHwndDec)) {
          countsForPromotion = 0;
          disqualificationReason = 'same_process_or_window_not_distinct';
        }
      }
    }

    db.prepare(`
      INSERT INTO skill_run (
        run_id, skill_id, version, run_at, db_path, capture_id, post_capture_id,
        env_fingerprint, window_pid, window_hwnd_dec, collector_instance_id,
        action_request_key, action_step_index, is_dry_run, is_replay,
        readback_ok, readback_evidence_json, run_succeeded, receipt_sha256,
        counts_for_promotion, disqualification_reason, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      skillId,
      version,
      runAt,
      dbPath,
      captureId,
      postCaptureId,
      envFingerprint,
      windowPid,
      windowHwndDec,
      collectorInstanceId,
      actionRequestKey,
      actionStepIndex,
      isDryRun ? 1 : 0,
      isReplay ? 1 : 0,
      readbackOk ? 1 : 0,
      JSON.stringify(readbackEvidence || {}),
      runSucceeded ? 1 : 0,
      receiptSha256,
      countsForPromotion,
      disqualificationReason,
      nowUtc
    );

    return {
      runId,
      skillId,
      version,
      countsForPromotion: countsForPromotion === 1,
      disqualificationReason,
      receiptSha256,
    };
  });
}

export function evaluateAndPromoteSkill(
  db,
  { skillId, version, actor = 'promotion-gate', nowUtc = new Date().toISOString() }
) {
  return runInTransaction(db, () => {
    const skill = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, version);
    if (!skill) {
      throw new Error(`SKILL_NOT_FOUND: ${skillId}@${version}`);
    }

    if (skill.status !== 'candidate') {
      return {
        promoted: false,
        skillId,
        version,
        status: skill.status,
        qualifyingRunCount: 0,
        reason: `status_not_candidate:${skill.status}`,
      };
    }

    const badClaims = db
      .prepare(`
        SELECT r.claim_id, c.status, c.verified, cr.claim_id AS refuted_id
        FROM skill_claim_ref r
        JOIN claim c ON c.claim_id = r.claim_id
        LEFT JOIN claim_refutation cr ON cr.claim_id = r.claim_id
        WHERE r.skill_id = ? AND r.version = ?
          AND (cr.claim_id IS NOT NULL OR c.status != 'verified' OR c.verified != 1)
      `)
      .all(skillId, version);

    if (badClaims.length > 0) {
      return {
        promoted: false,
        skillId,
        version,
        status: skill.status,
        qualifyingRunCount: 0,
        reason: `referenced_claim_invalid:${badClaims.map((x) => x.claim_id).join(',')}`,
      };
    }

    const runs = db
      .prepare(`
        SELECT *
        FROM skill_run
        WHERE skill_id = ? AND version = ?
          AND counts_for_promotion = 1
          AND is_dry_run = 0
          AND is_replay = 0
          AND run_succeeded = 1
          AND readback_ok = 1
          AND env_fingerprint = ?
        ORDER BY run_at ASC, run_id ASC
      `)
      .all(skillId, version, skill.env_fingerprint);

    const distinctRuns = [];
    const seenCaps = new Set();
    const seenPids = new Set();
    const seenHwnds = new Set();
    for (const r of runs) {
      if (seenCaps.has(r.capture_id) || seenPids.has(r.window_pid) || seenHwnds.has(r.window_hwnd_dec)) {
        continue;
      }
      seenCaps.add(r.capture_id);
      seenPids.add(r.window_pid);
      seenHwnds.add(r.window_hwnd_dec);
      distinctRuns.push(r);
    }

    if (distinctRuns.length < 2) {
      return {
        promoted: false,
        skillId,
        version,
        status: skill.status,
        qualifyingRunCount: distinctRuns.length,
        qualifyingRunIds: distinctRuns.map((r) => r.run_id),
        reason: 'insufficient_distinct_qualifying_runs_need_2',
      };
    }

    db.prepare(`
      UPDATE skill_definition
      SET status = 'verified', updated_at = ?
      WHERE skill_id = ? AND version = ?
    `).run(nowUtc, skillId, version);

    db.prepare(`
      INSERT INTO skill_state_audit (
        skill_id, version, from_status, to_status, trigger_kind, reason,
        evidence_json, actor, transitioned_at
      ) VALUES (?, ?, 'candidate', 'verified', 'promotion_gate', ?, ?, ?, ?)
    `).run(
      skillId,
      version,
      `Promoted to verified after ${distinctRuns.length} distinct real runs across new processes and windows`,
      JSON.stringify({
        env_fingerprint: skill.env_fingerprint,
        qualifying_runs: distinctRuns.map((r) => ({
          run_id: r.run_id,
          capture_id: r.capture_id,
          window_pid: r.window_pid,
          window_hwnd_dec: r.window_hwnd_dec,
          run_at: r.run_at,
        })),
      }),
      actor,
      nowUtc
    );

    return {
      promoted: true,
      skillId,
      version,
      status: 'verified',
      qualifyingRunCount: distinctRuns.length,
      qualifyingRunIds: distinctRuns.map((r) => r.run_id),
    };
  });
}

export function refuteClaimAndInvalidateSkills(
  db,
  {
    claimId,
    reason,
    refutedBy = 'verification-audit',
    evidence = {},
    nowUtc = new Date().toISOString(),
  }
) {
  if (!claimId || !reason) {
    throw new Error('REFUTE_INVALID_ARGS: claimId and reason are required');
  }

  return runInTransaction(db, () => {
    const claimRow = db.prepare('SELECT * FROM claim WHERE claim_id = ?').get(claimId);
    if (!claimRow) {
      throw new Error(`CLAIM_NOT_FOUND: ${claimId}`);
    }

    const existingRef = db.prepare('SELECT * FROM claim_refutation WHERE claim_id = ?').get(claimId);
    if (!existingRef) {
      db.prepare(`
        INSERT INTO claim_refutation (claim_id, reason, refuted_by, evidence_json, refuted_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(claimId, reason, refutedBy, JSON.stringify(evidence || {}), nowUtc);
    }

    db.prepare(`
      UPDATE claim
      SET status = 'rejected', verified = 0,
          verification_notes = COALESCE(verification_notes || ' | ', '') || ?
      WHERE claim_id = ?
    `).run(`REFUTED(${nowUtc}): ${reason}`, claimId);

    const affected = db
      .prepare(`
        SELECT d.skill_id, d.version, d.status
        FROM skill_claim_ref r
        JOIN skill_definition d ON d.skill_id = r.skill_id AND d.version = r.version
        WHERE r.claim_id = ? AND d.status IN ('candidate', 'verified')
      `)
      .all(claimId);

    const updSkill = db.prepare(`
      UPDATE skill_definition
      SET status = 'needs_revision', updated_at = ?
      WHERE skill_id = ? AND version = ?
    `);
    const insAudit = db.prepare(`
      INSERT INTO skill_state_audit (
        skill_id, version, from_status, to_status, trigger_kind, reason,
        evidence_json, actor, transitioned_at
      ) VALUES (?, ?, ?, 'needs_revision', 'claim_refuted', ?, ?, ?, ?)
    `);

    const transitioned = [];
    for (const s of affected) {
      updSkill.run(nowUtc, s.skill_id, s.version);
      insAudit.run(
        s.skill_id,
        s.version,
        s.status,
        `Referenced claim ${claimId} refuted; blocked load and marked needs_revision (${reason})`,
        JSON.stringify({ refuted_claim_id: claimId, refutation_reason: reason, evidence }),
        refutedBy,
        nowUtc
      );
      transitioned.push({
        skill_id: s.skill_id,
        version: s.version,
        from_status: s.status,
        to_status: 'needs_revision',
      });
    }

    return {
      claimId,
      claimStatus: 'rejected',
      refuted: true,
      transitionedSkills: transitioned,
    };
  });
}

export function loadSkillForExecution(db, { skillId, version = null, allowCandidate = false }) {
  if (!skillId) throw new Error('SKILL_LOAD_INVALID_ARGS: skillId is required');

  const allowedStatuses = allowCandidate ? ['verified', 'candidate'] : ['verified'];
  let skill = null;
  if (version) {
    skill = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, version);
    if (!skill) {
      const err = new Error(`SKILL_NOT_FOUND: ${skillId}@${version}`);
      err.code = 'SKILL_NOT_FOUND';
      throw err;
    }
    if (!allowedStatuses.includes(skill.status)) {
      const err = new Error(
        `SKILL_LOAD_BLOCKED: ${skillId}@${version} has status='${skill.status}'; only ${allowedStatuses.map((s) => `'${s}'`).join('/')} skills may be loaded`
      );
      err.code = 'SKILL_LOAD_BLOCKED';
      err.skillStatus = skill.status;
      throw err;
    }
  } else {
    const placeholders = allowedStatuses.map(() => '?').join(', ');
    skill = db
      .prepare(`
        SELECT * FROM skill_definition
        WHERE skill_id = ? AND status IN (${placeholders})
        ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, updated_at DESC, version DESC
        LIMIT 1
      `)
      .get(skillId, ...allowedStatuses);
    if (!skill) {
      const anyRow = db
        .prepare('SELECT version, status FROM skill_definition WHERE skill_id = ? ORDER BY updated_at DESC LIMIT 1')
        .get(skillId);
      const err = new Error(
        anyRow
          ? `SKILL_LOAD_BLOCKED: No loadable (${allowedStatuses.join('/')}) version of ${skillId} (latest ${anyRow.version} is '${anyRow.status}')`
          : `SKILL_NOT_FOUND: ${skillId}`
      );
      err.code = anyRow ? 'SKILL_LOAD_BLOCKED' : 'SKILL_NOT_FOUND';
      throw err;
    }
  }

  // Defense-in-depth: confirm no referenced claim is refuted or unverified
  const invalidClaims = db
    .prepare(`
      SELECT r.claim_id, c.status, c.verified, cr.claim_id AS refuted_id
      FROM skill_claim_ref r
      JOIN claim c ON c.claim_id = r.claim_id
      LEFT JOIN claim_refutation cr ON cr.claim_id = r.claim_id
      WHERE r.skill_id = ? AND r.version = ?
        AND (cr.claim_id IS NOT NULL OR c.status != 'verified' OR c.verified != 1)
    `)
    .all(skill.skill_id, skill.version);

  if (invalidClaims.length > 0) {
    const err = new Error(
      `SKILL_LOAD_BLOCKED_REFUTED_CLAIM: ${skill.skill_id}@${skill.version} references invalid/refuted claims: ${JSON.stringify(invalidClaims)}`
    );
    err.code = 'SKILL_LOAD_BLOCKED_REFUTED_CLAIM';
    throw err;
  }

  const claimRefs = db
    .prepare('SELECT claim_id, ref_role FROM skill_claim_ref WHERE skill_id = ? AND version = ? ORDER BY claim_id')
    .all(skill.skill_id, skill.version);

  return {
    skill_id: skill.skill_id,
    version: skill.version,
    status: skill.status,
    rule_summary: skill.rule_summary,
    rule_digest: skill.rule_digest,
    rule_spec: JSON.parse(skill.rule_spec_json),
    env_fingerprint: skill.env_fingerprint,
    env_spec: JSON.parse(skill.env_spec_json),
    claim_refs: claimRefs,
    deprecation_policy: skill.deprecation_policy_json ? JSON.parse(skill.deprecation_policy_json) : null,
  };
}

export function loadVerifiedSkill(db, { skillId, version = null }) {
  return loadSkillForExecution(db, { skillId, version, allowCandidate: false });
}

export function deriveRevisedSkillCandidate(
  db,
  {
    skillId,
    fromVersion,
    newVersion,
    ruleSummary,
    ruleSpec,
    envSpec,
    claimIds,
    refutationIds = [],
    deprecationPolicy = DEFAULT_DEPRECATION_POLICY,
    actor = 'skill-rederiver',
    nowUtc = new Date().toISOString(),
  }
) {
  if (!newVersion || newVersion === fromVersion) {
    const err = new Error(
      `SKILL_REDERIVE_REQUIRES_NEW_VERSION: Re-derivation from ${fromVersion} must produce a distinct new candidate version`
    );
    err.code = 'SKILL_REDERIVE_REQUIRES_NEW_VERSION';
    throw err;
  }
  const source = db
    .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
    .get(skillId, fromVersion);
  if (!source) {
    throw new Error(`SKILL_SOURCE_VERSION_NOT_FOUND: ${skillId}@${fromVersion}`);
  }

  const reg = registerCandidateSkill(db, {
    skillId,
    version: newVersion,
    ruleSummary,
    ruleSpec,
    envSpec,
    claimIds,
    derivedFromVersion: fromVersion,
    supersedesVersion: fromVersion,
    deprecationPolicy,
    actor,
    nowUtc,
  });

  // Preserve explicit relationship between refutation audit records and the re-derived candidate version (v4+)
  const linkedRefutationIds = [];
  const hasRederivTable = Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_rederivation_link'")
      .get()
  );
  if (hasRederivTable) {
    const idsToLink =
      Array.isArray(refutationIds) && refutationIds.length > 0
        ? [...new Set(refutationIds)]
        : db
            .prepare(
              `SELECT refutation_id FROM skill_refutation_audit
               WHERE skill_id = ? AND skill_version = ? AND outcome = 'accepted'
               ORDER BY created_at ASC, refutation_id ASC`
            )
            .all(skillId, fromVersion)
            .map((r) => r.refutation_id);

    if (idsToLink.length > 0) {
      runInTransaction(db, () => {
        const checkRefut = db.prepare(
          "SELECT refutation_id, skill_id, skill_version, outcome FROM skill_refutation_audit WHERE refutation_id = ?"
        );
        const insLink = db.prepare(`
          INSERT OR IGNORE INTO skill_rederivation_link (
            skill_id, new_version, from_version, refutation_id, linked_at
          ) VALUES (?, ?, ?, ?, ?)
        `);
        for (const rid of idsToLink) {
          const row = checkRefut.get(rid);
          if (!row || row.outcome !== 'accepted' || row.skill_id !== skillId || row.skill_version !== fromVersion) {
            const err = new Error(
              `SKILL_REDERIVE_INVALID_REFUTATION: refutation_id=${rid} is not an accepted refutation of ${skillId}@${fromVersion}`
            );
            err.code = 'SKILL_REDERIVE_INVALID_REFUTATION';
            throw err;
          }
          insLink.run(skillId, newVersion, fromVersion, rid, nowUtc);
          linkedRefutationIds.push(rid);
        }
      });
    }
  }

  return {
    ...reg,
    derivedFromVersion: fromVersion,
    linkedRefutationIds,
  };
}

export function deprecateSkillVersion(
  db,
  {
    skillId,
    version,
    reason,
    supersededByVersion = null,
    actor = 'deprecation-policy',
    nowUtc = new Date().toISOString(),
  }
) {
  return runInTransaction(db, () => {
    const skill = db
      .prepare('SELECT * FROM skill_definition WHERE skill_id = ? AND version = ?')
      .get(skillId, version);
    if (!skill) {
      throw new Error(`SKILL_NOT_FOUND: ${skillId}@${version}`);
    }
    if (skill.status === 'deprecated') {
      return { status: 'already_deprecated', skillId, version };
    }
    db.prepare(`
      UPDATE skill_definition
      SET status = 'deprecated', updated_at = ?
      WHERE skill_id = ? AND version = ?
    `).run(nowUtc, skillId, version);
    db.prepare(`
      INSERT INTO skill_state_audit (
        skill_id, version, from_status, to_status, trigger_kind, reason,
        evidence_json, actor, transitioned_at
      ) VALUES (?, ?, ?, 'deprecated', 'explicit_deprecation', ?, ?, ?, ?)
    `).run(
      skillId,
      version,
      skill.status,
      reason,
      JSON.stringify({ superseded_by_version: supersededByVersion }),
      actor,
      nowUtc
    );
    return {
      status: 'deprecated',
      skillId,
      version,
      fromStatus: skill.status,
      supersededByVersion,
    };
  });
}
