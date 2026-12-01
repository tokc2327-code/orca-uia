#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_REPO_ROOT, resolveCollectorExePath, runAcceptance, verifyManifestFile } from './acceptance.mjs';
import { createClaim } from './claims.mjs';
import { linkCaptureCrossSession } from './cross-session.mjs';
import { computeSnapshotDiff, evaluateDuplicateSnapshotFolding } from './diff-history.mjs';
import { ingestMcpResponse } from './ingest.mjs';
import { pruneDatabase } from './prune.mjs';
import { EXPECTED_TABLES, LATEST_SCHEMA_VERSION, openKnowledgeDb } from './schema.mjs';
import { runAncestryAcceptance } from './ancestry-accept.mjs';
import { runPathAcceptance } from './path-accept.mjs';
import { runRefuteAcceptance } from './refute-accept.mjs';
import { loadLocalRefutationInputFile, verifyAndSubmitSkillRefutation } from './refutation.mjs';
import { runSkillExperiment } from './skill.mjs';
import { runSkillAcceptance } from './skill-accept.mjs';
import { compileSkillFromDb } from './skill-compiler.mjs';
import { executeVerifiedSkill } from './skill-runner.mjs';
import { runStage1Acceptance } from './stage1-accept.mjs';
import { runStage2Acceptance } from './stage2-accept.mjs';
import { runStepReadbackAcceptance } from './step-readback-accept.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function usage() {
  console.log(`Usage:
  node knowledge/cli.mjs migrate --db <path> [--version 1|2|3|4]
  node knowledge/cli.mjs ingest --db <path> --input <jsonPath> [--kind auto|capture|event_page|event_delta|action] [--request-key <key>] [--application-key <app>] [--baseline-capture-id <id>] [--pinned] [--receipt-dir <dir>]
  node knowledge/cli.mjs link --db <path> --capture-id <id> [--context-scope-key <key>]
  node knowledge/cli.mjs diff --db <path> --before <captureId> --after <captureId> [--context-scope-key <key>]
  node knowledge/cli.mjs fold --db <path> --captures <id1,id2,...> [--context-scope-key <key>]
  node knowledge/cli.mjs claim --db <path> --input <claimJsonPath>
  node knowledge/cli.mjs refute --db <path> --input <evidenceJsonPath> [--actor <name>] [--source <source>]
  node knowledge/cli.mjs compile-skill --db <path> (--input <jsonPath> | --skill-id <id> [--version <v>] [--claim-ids <id1,id2>] [--request-keys <k1,k2>] [--application-key <app>])
  node knowledge/cli.mjs compile --db <path> ... (alias for compile-skill)
  node knowledge/cli.mjs run-skill --db <path> --skill-id <id> [--version <v>] [--pid <pid>|--title-contains <str>] [--exe <path>] [--params <jsonOrPath>] [--allow-candidate] [--dry-run] [--replay] [--replay-source-run <id>] [--simulate-infra-error <kind>] [--simulate-precheck-error <kind>] [--raw-out-dir <dir>] [--raw-prefix <prefix>]
  node knowledge/cli.mjs prune --db <path> [--now-utc <iso>] [--apply]
  node knowledge/cli.mjs stats --db <path>
  node knowledge/cli.mjs verify-manifest [--manifest] <path>
  node knowledge/cli.mjs accept [--cases V-K1,V-K2,V-K3,V-K4] [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs stage1-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs stage2-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs ancestry-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs path-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs refute-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs skill-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs step-readback-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
  node knowledge/cli.mjs skill-experiment [--out-dir <dir>] [--exe <path>] [--skip-build]

Collector resolution order (for run-skill and *-accept):
  --exe <path> > ORCA_UIA_EXE > dist/win-x64/orca-uia.exe > ./orca-uia.exe > src/bin/Release/net8.0-windows/orca-uia.exe`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if (!cmd || flags.help || flags.h) {
    usage();
    process.exit(cmd ? 0 : 2);
  }

  if (cmd === 'migrate') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    const targetVersion =
      flags.version !== undefined ? Number(flags.version) : LATEST_SCHEMA_VERSION;
    const { db, dbPath, migrationResult } = openKnowledgeDb(flags.db, {
      migrateIfEmpty: true,
      targetVersion,
    });
    db.close();
    console.log(JSON.stringify({ db_path: dbPath, ...migrationResult }, null, 2));
    return;
  }

  if (cmd === 'ingest') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags.input || typeof flags.input !== 'string') throw new Error('--input <jsonPath> is required');
    const rawText = fs.readFileSync(path.resolve(flags.input), 'utf8');
    const receiptDir =
      typeof flags['receipt-dir'] === 'string'
        ? path.resolve(flags['receipt-dir'])
        : path.join(path.dirname(path.resolve(flags.db)), 'receipts');
    const { db } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      const res = ingestMcpResponse(db, {
        input: rawText,
        rawText,
        kind: typeof flags.kind === 'string' ? flags.kind : 'auto',
        requestKey: typeof flags['request-key'] === 'string' ? flags['request-key'] : null,
        applicationKey: typeof flags['application-key'] === 'string' ? flags['application-key'] : null,
        baselineCaptureId: typeof flags['baseline-capture-id'] === 'string' ? flags['baseline-capture-id'] : null,
        pinned: Boolean(flags.pinned),
        receiptDir,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) {
        process.exitCode = 1;
      }
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'claim') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags.input || typeof flags.input !== 'string') throw new Error('--input <claimJsonPath> is required');
    const claimSpec = JSON.parse(fs.readFileSync(path.resolve(flags.input), 'utf8'));
    const { db } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      const res = createClaim(db, claimSpec);
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'prune') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    const apply = Boolean(flags.apply);
    const nowUtc = typeof flags['now-utc'] === 'string' ? flags['now-utc'] : new Date().toISOString();
    const { db } = openKnowledgeDb(flags.db, { migrateIfEmpty: false, readonly: !apply });
    try {
      const manifest = pruneDatabase(db, { nowUtc, apply });
      console.log(JSON.stringify(manifest, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'stats') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    const { db, dbPath, migrationResult } = openKnowledgeDb(flags.db, { readonly: true });
    try {
      const counts = {};
      for (const tbl of migrationResult.tables || EXPECTED_TABLES) {
        counts[tbl] = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get().cnt;
      }
      console.log(
        JSON.stringify(
          { db_path: dbPath, schema_version: migrationResult.version, row_counts: counts },
          null,
          2
        )
      );
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'link') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags['capture-id'] || typeof flags['capture-id'] !== 'string') {
      throw new Error('--capture-id <id> is required');
    }
    const { db, migrationResult } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      if (migrationResult.version < 2) {
        throw new Error('SCHEMA_V2_REQUIRED: Run migrate --version 2 first');
      }
      const res = linkCaptureCrossSession(db, {
        captureId: flags['capture-id'],
        contextScopeKey: typeof flags['context-scope-key'] === 'string' ? flags['context-scope-key'] : null,
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'diff') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags.before || typeof flags.before !== 'string') throw new Error('--before <captureId> is required');
    if (!flags.after || typeof flags.after !== 'string') throw new Error('--after <captureId> is required');
    const { db, migrationResult } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      if (migrationResult.version < 2) {
        throw new Error('SCHEMA_V2_REQUIRED: Run migrate --version 2 first');
      }
      const res = computeSnapshotDiff(db, {
        beforeCaptureId: flags.before,
        afterCaptureId: flags.after,
        contextScopeKey: typeof flags['context-scope-key'] === 'string' ? flags['context-scope-key'] : null,
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'fold') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags.captures || typeof flags.captures !== 'string') {
      throw new Error('--captures <id1,id2,...> is required');
    }
    const captureIds = flags.captures.split(',').map((s) => s.trim()).filter(Boolean);
    const { db } = openKnowledgeDb(flags.db, { readonly: true });
    try {
      const res = evaluateDuplicateSnapshotFolding(db, {
        captureIds,
        contextScopeKey: typeof flags['context-scope-key'] === 'string' ? flags['context-scope-key'] : null,
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'stage1-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'stage1-history');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runStage1Acceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          main_database: summary.main_database,
          upgrade_database: summary.upgrade_database,
          rollback_database: summary.rollback_database,
          results: summary.results,
          folding_evaluation: {
            raw_capture_count: summary.folding_evaluation.raw_capture_count,
            folded_group_count: summary.folding_evaluation.folded_group_count,
            folded_duplicate_count: summary.folding_evaluation.folded_duplicate_count,
            raw_preservation_verified: summary.folding_evaluation.raw_preservation_verified,
          },
          assertions_passed: summary.assertions.filter((a) => a.ok).length,
          assertions_total: summary.assertions.length,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'stage2-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'stage2-drift-registry');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runStage2Acceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          main_database: summary.main_database,
          upgrade_database: summary.upgrade_database,
          rollback_database: summary.rollback_database,
          results: summary.results,
          assertions_passed: summary.assertions.filter((a) => a.ok).length,
          assertions_total: summary.assertions.length,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'ancestry-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'uia-ancestry-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runAncestryAcceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          summary_sha256: manifestVerification.summary_entry?.actual_sha256,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          frozen_collector_exe: summary.collector_build.frozen_exe_path,
          frozen_collector_exe_sha256: summary.collector_build.frozen_exe_sha256,
          frozen_collector_dll: summary.collector_build.frozen_dll_path,
          frozen_collector_dll_sha256: summary.collector_build.frozen_dll_sha256,
          sqlite_database: {
            path: summary.sqlite_database.path,
            sha256: summary.sqlite_database.sha256,
            size_bytes: summary.sqlite_database.size_bytes,
            row_counts: summary.sqlite_database.row_counts,
          },
          assertions_passed: summary.assertions.filter((a) => a.ok).length,
          assertions_total: summary.assertions.length,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'path-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'path-selector-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runPathAcceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          summary_sha256: manifestVerification.summary_entry?.actual_sha256,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          frozen_collector_exe: summary.collector_build.frozen_exe_path,
          frozen_collector_exe_sha256: summary.collector_build.frozen_exe_sha256,
          frozen_collector_dll: summary.collector_build.frozen_dll_path,
          frozen_collector_dll_sha256: summary.collector_build.frozen_dll_sha256,
          sqlite_database: {
            path: summary.sqlite_database.path,
            sha256: summary.sqlite_database.sha256,
            size_bytes: summary.sqlite_database.size_bytes,
            row_counts: summary.sqlite_database.row_counts,
          },
          assertions_passed: summary.assertions.filter((a) => a.ok).length,
          assertions_total: summary.assertions.length,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'refute') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    let payload = {};
    let evidenceSource = typeof flags.source === 'string' ? flags.source : 'local_sqlite_runtime';
    if (typeof flags.input === 'string') {
      const loaded = loadLocalRefutationInputFile(flags.input);
      payload = loaded.payload || {};
      if (typeof flags.source !== 'string') {
        evidenceSource = `local_evidence_file:${loaded.absPath}`;
      }
    }
    const { db } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      const res = verifyAndSubmitSkillRefutation(db, {
        skillId: typeof flags['skill-id'] === 'string' ? flags['skill-id'] : payload.skill_id,
        skillVersion: typeof flags.version === 'string' ? flags.version : payload.skill_version,
        claimId: typeof flags['claim-id'] === 'string' ? flags['claim-id'] : payload.claim_id,
        runId: typeof flags['run-id'] === 'string' ? flags['run-id'] : payload.run_id,
        captureId: typeof flags['capture-id'] === 'string' ? flags['capture-id'] : payload.capture_id ?? null,
        postCaptureId:
          typeof flags['post-capture-id'] === 'string'
            ? flags['post-capture-id']
            : payload.post_capture_id ?? null,
        actionRequestKey:
          typeof flags['action-request-key'] === 'string'
            ? flags['action-request-key']
            : payload.action_request_key ?? null,
        actionStepIndex:
          flags['action-step-index'] !== undefined
            ? Number(flags['action-step-index'])
            : payload.action_step_index ?? null,
        evidenceHashes: payload.evidence_hashes ?? null,
        claimedContradiction: payload.claimed_contradiction ?? null,
        reason: typeof flags.reason === 'string' ? flags.reason : payload.reason || 'Explicit CLI refutation',
        triggerSource: 'cli_explicit',
        evidenceSource,
        actor: typeof flags.actor === 'string' ? flags.actor : 'cli-refute',
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.accepted) {
        process.exitCode = 1;
      }
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'compile-skill' || cmd === 'compile') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    let compileInput = {};
    if (typeof flags.input === 'string') {
      compileInput = JSON.parse(fs.readFileSync(path.resolve(flags.input), 'utf8'));
    }
    const skillId = typeof flags['skill-id'] === 'string' ? flags['skill-id'] : compileInput.skillId || compileInput.skill_id;
    const version = typeof flags.version === 'string' ? flags.version : compileInput.version ?? null;
    const claimIds =
      typeof flags['claim-ids'] === 'string'
        ? flags['claim-ids'].split(',').map((s) => s.trim()).filter(Boolean)
        : compileInput.claimIds || compileInput.claim_ids || null;
    const requestKeys =
      typeof flags['request-keys'] === 'string'
        ? flags['request-keys'].split(',').map((s) => s.trim()).filter(Boolean)
        : compileInput.requestKeys || compileInput.request_keys || null;
    const applicationKey =
      typeof flags['application-key'] === 'string'
        ? flags['application-key']
        : compileInput.applicationKey || compileInput.application_key || null;
    const { db } = openKnowledgeDb(flags.db, { migrateIfEmpty: false });
    try {
      const res = compileSkillFromDb(db, {
        ...compileInput,
        skillId,
        version,
        claimIds,
        requestKeys,
        applicationKey,
        actor: typeof flags.actor === 'string' ? flags.actor : compileInput.actor || 'cli-compile-skill',
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'run-skill') {
    if (!flags.db || typeof flags.db !== 'string') throw new Error('--db <path> is required');
    if (!flags['skill-id'] || typeof flags['skill-id'] !== 'string') {
      throw new Error('--skill-id <id> is required');
    }
    const dbPathResolved = path.resolve(flags.db);
    const exePath = resolveCollectorExePath(
      DEFAULT_REPO_ROOT,
      typeof flags.exe === 'string' ? flags.exe : null
    ).exePath;
    let params = {};
    if (typeof flags.params === 'string') {
      const t = flags.params.trim();
      if (t.startsWith('{')) {
        params = JSON.parse(t);
      } else {
        params = JSON.parse(fs.readFileSync(path.resolve(t), 'utf8'));
      }
    }
    const { db } = openKnowledgeDb(dbPathResolved, { migrateIfEmpty: false });
    try {
      const res = await executeVerifiedSkill(db, {
        dbPath: dbPathResolved,
        exePath,
        skillId: flags['skill-id'],
        version: typeof flags.version === 'string' ? flags.version : null,
        targetPid: flags.pid !== undefined ? Number(flags.pid) : null,
        targetTitleContains: typeof flags['title-contains'] === 'string' ? flags['title-contains'] : null,
        applicationKey: typeof flags['application-key'] === 'string' ? flags['application-key'] : null,
        claimId: typeof flags['claim-id'] === 'string' ? flags['claim-id'] : null,
        actor: typeof flags.actor === 'string' ? flags.actor : 'cli-run-skill',
        receiptDir:
          typeof flags['receipt-dir'] === 'string'
            ? path.resolve(flags['receipt-dir'])
            : path.join(path.dirname(dbPathResolved), 'receipts'),
        rawOutDir: typeof flags['raw-out-dir'] === 'string' ? path.resolve(flags['raw-out-dir']) : null,
        rawPrefix: typeof flags['raw-prefix'] === 'string' ? flags['raw-prefix'] : 'run-skill',
        isDryRun: Boolean(flags['dry-run']),
        isReplay: Boolean(flags.replay),
        allowCandidate: Boolean(flags['allow-candidate']),
        params,
        replaySourceRunId:
          typeof flags['replay-source-run'] === 'string' ? flags['replay-source-run'] : null,
        simulateInfraError:
          typeof flags['simulate-infra-error'] === 'string' ? flags['simulate-infra-error'] : null,
        simulatePrecheckError:
          typeof flags['simulate-precheck-error'] === 'string' ? flags['simulate-precheck-error'] : null,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) {
        process.exitCode = 1;
      }
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'refute-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'refute-runtime-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runRefuteAcceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          summary_sha256: manifestVerification.summary_entry?.actual_sha256,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          frozen_collector_exe: summary.collector_build.frozen_exe_path,
          frozen_collector_exe_sha256: summary.collector_build.frozen_exe_sha256,
          frozen_collector_dll: summary.collector_build.frozen_dll_path,
          frozen_collector_dll_sha256: summary.collector_build.frozen_dll_sha256,
          sqlite_database: {
            path: summary.sqlite_database.path,
            sha256: summary.sqlite_database.sha256,
            size_bytes: summary.sqlite_database.size_bytes,
            schema_version: summary.sqlite_database.schema_version,
            row_counts: summary.sqlite_database.row_counts,
            refutation_audit_summary: summary.sqlite_database.refutation_audit_summary,
          },
          replay_rejection_persisted: summary.policy_and_conclusions.replay_rejection_persistence.persisted,
          assertions_passed: summary.assertions.filter((a) => a.ok).length,
          assertions_total: summary.assertions.length,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'skill-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'generic-skill-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runSkillAcceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          summary_sha256: manifestVerification.summary_entry?.actual_sha256,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          frozen_collector_exe: summary.collector_build.frozen_exe_path,
          frozen_collector_exe_sha256: summary.collector_build.frozen_exe_sha256,
          frozen_collector_dll: summary.collector_build.frozen_dll_path,
          frozen_collector_dll_sha256: summary.collector_build.frozen_dll_sha256,
          sqlite_database: {
            path: summary.sqlite_database.path,
            sha256: summary.sqlite_database.sha256,
            size_bytes: summary.sqlite_database.size_bytes,
            schema_version: summary.sqlite_database.schema_version,
            row_counts: summary.sqlite_database.row_counts,
          },
          counts: summary.counts,
          vg5_edge_status: summary.report.vg5_edge_precheck?.status ?? 'not_run',
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'step-readback-accept') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'step-readback-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } =
      await runStepReadbackAcceptance({
        outDir,
        exePath,
        skipBuild,
      });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          summary_sha256: manifestVerification.summary_entry?.actual_sha256,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          frozen_collector_exe: summary.collector_build.frozen_exe_path,
          frozen_collector_exe_sha256: summary.collector_build.frozen_exe_sha256,
          frozen_collector_dll: summary.collector_build.frozen_dll_path,
          frozen_collector_dll_sha256: summary.collector_build.frozen_dll_sha256,
          sqlite_database: {
            path: summary.sqlite_database.path,
            sha256: summary.sqlite_database.sha256,
            size_bytes: summary.sqlite_database.size_bytes,
            schema_version: summary.sqlite_database.schema_version,
            row_counts: summary.sqlite_database.row_counts,
          },
          counts: summary.counts,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'verify-manifest') {
    const manifestArg = typeof flags.manifest === 'string' ? flags.manifest : positionals[1];
    if (!manifestArg || typeof manifestArg !== 'string') throw new Error('--manifest <path> is required');
    const res = verifyManifestFile(manifestArg);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'accept') {
    const cases =
      typeof flags.cases === 'string'
        ? flags.cases.split(',').map((s) => s.trim()).filter(Boolean)
        : ['V-K1', 'V-K2', 'V-K3', 'V-K4'];
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'knowledge-layer-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } = await runAcceptance({
      cases,
      outDir,
      exePath,
      skipBuild,
    });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          main_db: summary.main_database,
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
          cases: Object.fromEntries(
            Object.entries(summary.cases).map(([k, v]) => [k, { status: v.status, error: v.error || undefined }])
          ),
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'skill-experiment') {
    const outDir =
      typeof flags['out-dir'] === 'string'
        ? path.resolve(flags['out-dir'])
        : path.join(DEFAULT_REPO_ROOT, 'evidence', 'pointer-skill-v1');
    const exePath = typeof flags.exe === 'string' ? path.resolve(flags.exe) : null;
    const skipBuild = Boolean(flags['skip-build']);

    const { overallOk, summaryPath, summary, artifactsManifest, manifestVerification } = await runSkillExperiment({
      outDir,
      exePath,
      skipBuild,
    });
    console.log(
      JSON.stringify(
        {
          overall_status: summary.overall_status,
          summary_path: summaryPath,
          git_head: summary.baseline.git_head,
          git_dirty: summary.baseline.git_dirty,
          collector_exe_sha256: summary.collector_build.exeSha256,
          sqlite_database: summary.sqlite_database,
          candidate_skill: summary.candidate_skill,
          dry_run: {
            live_relocation_ok: summary.standard_2_dry_run.live_relocation_ok,
            zero_match_rejected: summary.standard_2_dry_run.zero_match_rejected,
            multi_match_rejected: summary.standard_2_dry_run.multi_match_rejected,
            stale_id_rejected: summary.standard_2_dry_run.stale_id_rejected,
            path_unavailable_verified: summary.standard_2_dry_run.path_unavailable_verified,
          },
          reuse_rounds: summary.standard_3_and_4_reuse.rounds.map((r) => ({
            run_id: r.run_id,
            skill_version: r.skill_version,
            capture_id: r.capture_id,
            snapshot_generation: r.snapshot_generation,
            hwnd: r.window.hwnd,
            match_basis: r.relocation.match_basis,
            pre_spi: r.pre_write.spi_mouse_speed,
            target_notch: r.write.target_native_notch,
            target_percent: r.write.target_percent,
            applied_percent: r.write.applied_value,
            post_set_trackbar_pos: r.write.post_set_trackbar_pos,
            readback_spi: r.independent_readback.spi_mouse_speed,
            restored_spi: r.restore.readback_spi_after_restore,
            restore_verified: r.restore.restore_verified,
          })),
          artifacts_sha256_manifest: artifactsManifest,
          manifest_verification: {
            ok: manifestVerification.ok,
            all_matched: manifestVerification.all_matched,
            entry_count: manifestVerification.entry_count,
            summary_entry: manifestVerification.summary_entry,
          },
        },
        null,
        2
      )
    );
    if (!overallOk) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message, code: err.code || undefined }));
  process.exit(1);
});
