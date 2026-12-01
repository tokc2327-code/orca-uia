# orca-uia Knowledge Layer (v1)

Local SQLite (`node:sqlite`, Node.js 24+) knowledge-layer storage, deterministic UI object identity, evidence-backed claims, 90-day retention pruning, and acceptance runners built on `orca-uia 0.7.0`.

## Dependency Boundaries (Inside vs Outside Single-File Package)

- **Inside `dist/win-x64/orca-uia.exe` (self-contained single file)**: .NET 8 Windows runtime, `FlaUI.Core` 5.0.0, `FlaUI.UIA3` 5.0.0, UIA3 COM interop, and extracted native libraries (`IncludeNativeLibrariesForSelfExtract=true`). The MCP server binary itself runs standalone without a preinstalled .NET SDK/runtime.
- **Outside `orca-uia.exe` (required by `knowledge/*.mjs`)**:
  - **Node.js 24+** (uses built-in `node:sqlite` `DatabaseSync` and ESM; older Node versions without `node:sqlite` cannot run `knowledge/cli.mjs`).
  - **External `orca-uia.exe` collector** for live capture/execution commands (`run-skill`, `*-accept`). Resolved in order: `--exe <path>` > `ORCA_UIA_EXE` env var > `dist/win-x64/orca-uia.exe` > `./orca-uia.exe` > `src/bin/Release/net8.0-windows/orca-uia.exe` (only the last fallback invokes `dotnet build` when `--skip-build` is not set).
  - **Windows `pwsh` (PowerShell 7+) & `taskkill`** for controlled UI fixtures and process cleanup in `*-accept` suites.

## Single-Command Acceptance (Reproducible from Clean Clone or Release Build)

```sh
node knowledge/cli.mjs accept
```

Optional flags:
- `--cases V-K1,V-K2,V-K3,V-K4` — select subset of cases
- `--out-dir <path>` — output directory (default: `evidence/knowledge-layer-v1`)
- `--exe <path>` — override `orca-uia.exe` path (also respects `ORCA_UIA_EXE`; default discovery checks `dist/win-x64/orca-uia.exe`, `./orca-uia.exe`, then `src/bin/Release/net8.0-windows/orca-uia.exe`)
- `--skip-build` — reuse existing binary without invoking `dotnet build`

Outputs in `<out-dir>`:
- `knowledge-layer.sqlite` — main SQLite DB (`V-K2`/`V-K3`/`V-K4`)
- `vk1-schema-tests.sqlite`, `vk4-prune-test.sqlite` — dedicated verification DBs
- `SUMMARY.json` — machine-readable acceptance report (frozen before manifest hashing; records manifest `path` and `entry_count` only, without circular manifest `sha256`)
- `artifacts-sha256-manifest.txt` — complete SHA-256 manifest of sources, Release collector, SQLite DBs, raw captures, and final `SUMMARY.json` (verified entry-by-entry on disk at the end of `accept`)
- `raw-captures/` — archived raw MCP JSON-RPC responses
- `diagnostics/` — separate non-baseline Edge diagnostic & deep-tree HTML fixture reports
- `query-examples.json` / `.md` — 3 executable SQL query examples with live DB results
- `coverage-and-limitations.json` / `.md` — 0.7.0 + Knowledge Layer v1 coverage and limitations

## CLI Subcommands

```sh
node knowledge/cli.mjs migrate --db <path> [--version 1|2|3|4]
node knowledge/cli.mjs ingest --db <path> --input <mcp_response.json> [--kind auto|capture|event_page|event_delta|action] [--request-key <key>] [--application-key <app>] [--baseline-capture-id <id>] [--pinned]
node knowledge/cli.mjs link --db <path> --capture-id <id> [--context-scope-key <key>]
node knowledge/cli.mjs diff --db <path> --before <captureId> --after <captureId> [--context-scope-key <key>]
node knowledge/cli.mjs fold --db <path> --captures <id1,id2,...> [--context-scope-key <key>]
node knowledge/cli.mjs claim --db <path> --input <claim.json>
node knowledge/cli.mjs refute --db <path> --input <refutation_evidence.json> [--actor <name>] [--source <source>]
node knowledge/cli.mjs compile-skill --db <path> (--input <jsonPath> | --skill-id <id> [--version <v>] [--claim-ids <id1,id2>] [--request-keys <k1,k2>] [--application-key <app>])
node knowledge/cli.mjs compile --db <path> ... (alias for compile-skill)
node knowledge/cli.mjs run-skill --db <path> --skill-id <id> [--version <v>] [--pid <pid>|--title-contains <str>] [--exe <path>] [--params <jsonOrPath>] [--allow-candidate] [--dry-run] [--replay] [--replay-source-run <id>] [--simulate-infra-error <kind>] [--simulate-precheck-error <kind>]
node knowledge/cli.mjs prune --db <path> [--now-utc <iso8601>] [--apply]
node knowledge/cli.mjs stats --db <path>
node knowledge/cli.mjs verify-manifest [--manifest] <path>
node knowledge/cli.mjs stage1-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs stage2-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs ancestry-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs path-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs refute-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs skill-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs step-readback-accept [--out-dir <dir>] [--exe <path>] [--skip-build]
node knowledge/cli.mjs skill-experiment [--out-dir <dir>] [--exe <path>] [--skip-build]
```

## Step-by-Step Cumulative JSON File Readback & Multi-Step Failure Receipts (`step-readback-accept`)

```sh
node knowledge/cli.mjs step-readback-accept
```

Default output directory: `evidence/step-readback-v1`:
- `step-readback-accept.sqlite` — main isolated v4 SQLite DB (`001`–`004`), reusing v4 schema without destructive table changes (100% backward-compatible with existing `file_readback` whole-file rules, migrations, and historical records)
- `neg-dbs/` — isolated SQLite databases per negative scenario (`neg1-step2-no-change.sqlite`, `neg2a-step2-distractor-field.sqlite`, `neg2b-step2-distractor-target.sqlite`, `neg3a-step2-missing-file.sqlite`, `neg3b-step2-corrupt-json.sqlite`)
- `build/frozen-collector/` — frozen `orca-uia.exe` (single-file release binary, or `orca-uia.exe` + `orca-uia.dll` for dev builds) from clean `HEAD`
- **Structured JSON Readback (`json_file_readback`)**: Supports explicit field-level assertions (`equals`/`value`, numeric `delta`, `unchanged`) evaluated by the exact same `extractIndependentReadoutFromDb` / `parseJsonFileReadout` / `evaluateSemanticEffect` pipeline across `skill-compiler.mjs`, `skill-runner.mjs`, and `refutation.mjs`. Never confirms solely from SHA-256 changes or untrusted readouts (missing file, malformed JSON, missing/non-numeric field).
- **Per-Step Attribution & Failure Receipts (`action_step_receipts`, `confirmed_prior_effects`)**: Captures independent pre-action and post-action readouts immediately before and after each real `app_act` step so Step 2+ baselines strictly equal the pre-Step-k readout. Classifies every action step as `executed_confirmed`, `executed_unknown_effect`, `executed_observed_deviation`, or `not_executed` with blocking reason/error code, preserves prior confirmed effects without blind retry, keeps the Skill `verified` on untrusted/unknown readback, and auto-refutes to `needs_revision` on trusted semantic contradiction.

## Generic Skill Compiler & Multi-Step Executor (`skill-accept`)

```sh
node knowledge/cli.mjs skill-accept
```

Default output directory: `evidence/generic-skill-v1`:
- `skill-accept.sqlite` — isolated v4 SQLite DB (`001`–`004`)
- `build/frozen-collector/` — frozen `orca-uia.exe` (single-file release binary, or `orca-uia.exe` + `orca-uia.dll` + runtime dependencies for dev builds) used for all acceptance runs
- **Evidence-Constrained Compiler (`knowledge/skill-compiler.mjs`)**: Compiles active, unrefuted verified claims (`claim`, `claim_evidence`) and real `action_step` + `capture` + `observation` trajectories into a finite deterministic DSL (`attach` / `locate` / `expect` / `act` / `read_back`) with parameterized slots, `semantic_digest` (stripped of timestamps, local paths, `capture_id`, `pid`/`hwnd`), automatic version bumping on semantic change, strict `candidate`-only registration, and explicit refusal on conflicting demonstrations, missing/zero state change, incomplete paths, or refuted claims.
- **Multi-Step Executor (`knowledge/skill-runner.mjs`)**: Re-validates window, fresh `snapshot_generation`, path completeness, `candidate_count === 1`, and capabilities before each `act` step (emitting `zero-action-rejected` receipts on precheck/location failure), supports multiple action types (`invoke`, `set_value`, `toggle`, `click`, `type`) and independent readbacks (`snapshot_readout_kv_delta`, `observation_state_delta`, `file_readback`, `composite`), and records `side-effect-with-failed-readback` without blind retries when a real side effect is followed by an untrusted/failed readback.

## Skill Refutation CLI & Runtime Auto-Disable (`004_refutation_audit`)

```sh
node knowledge/cli.mjs refute-accept
```

Default output directory: `evidence/refute-runtime-v1`:
- `refute-accept.sqlite` — isolated v4 SQLite DB (`001`–`003` + `004_refutation_audit`: `skill_refutation_audit`, `skill_rederivation_link`)
- `refute-v3-to-v4-upgrade.sqlite` & `refute-v4-rollback.sqlite` — verify lossless `v3 -> v4` upgrade and atomic rollback on migration `004` failure
- **Shared Verifier (`knowledge/refutation.mjs`)**: Both explicit `node knowledge/cli.mjs refute` (`trigger_source="cli_explicit"`) and product runtime `node knowledge/cli.mjs run-skill` (`executeVerifiedSkill`, `trigger_source="runtime_auto"`) execute the exact same verification gates against authoritative SQLite records (`skill_definition`, `skill_claim_ref`, `claim`, `skill_run`, `capture`, `observation`, `action_step`) and recomputed SHA-256 hashes — external JSON self-reported flags are never trusted.
- **Version Permission & Trusted Local Sources**: Only the exact `(skill_id, skill_version)` bound to both the recorded real `skill_run` and `skill_claim_ref` may be refuted (`REFUTE_VERSION_SCOPE_MISMATCH` / `REFUTE_CLAIM_NOT_BOUND_TO_SKILL_VERSION` otherwise; deprecated versions return `REFUTE_VERSION_DEPRECATED`). Only local SQLite-backed sources (`local_sqlite_runtime`, `local_evidence_file`) are accepted; remote URLs return `REFUTE_UNTRUSTED_SOURCE`.
- **Replay Rejection Persistence Conclusion**: **YES (persisted as rejected audit only)** — replay rejections (`REFUTE_REPLAY_REJECTED`) and all other rejected refutation attempts are persisted as append-only `outcome='rejected'` rows in `skill_refutation_audit` (preserving source, `evidence_sha256`, scope, rejection code, actor, and timestamp) without mutating `claim`, `claim_refutation`, `skill_definition.status`, or `skill_state_audit`.
- **Runtime Auto-Disable vs Non-Refuting Failures**: Only a trusted real execution with unique target hit, succeeded action, and independent SQLite readback contradicting `rule_spec.expected_effect` triggers automatic refutation and transitions the Skill from `verified` to `needs_revision` (blocking subsequent loads/runs). Location failures (`NOT_FOUND`/`AMBIGUOUS_MATCH`/`STALE_ID`/`WINDOW_MISMATCH`), transient timeout/infra errors, untrusted readback, and replay/dry-run record failed runs only and leave the Skill `verified`.
- **Recovery & Re-derivation Link**: `deriveRevisedSkillCandidate` links newly derived candidates (e.g. `0.2.0-candidate.1`) to the refuted version's accepted `refutation_id` via `skill_rederivation_link`.

## Stage 2: Selector Drift & Skill Registry / Promotion (`003_skill_registry`)

```sh
node knowledge/cli.mjs stage2-accept
```

Default output directory: `evidence/stage2-drift-registry`:
- `stage2.sqlite` — isolated v3 SQLite DB (`001` + `002` + `003_skill_registry`: `skill_definition`, `skill_claim_ref`, `skill_run`, `skill_state_audit`, `selector_drift_event`, `claim_refutation`)
- `stage2-v2-to-v3-upgrade.sqlite` — verifies `002 -> 003` upgrade preserves existing data
- `stage2-rollback-tests.sqlite` — verifies transactional rollback on `003` migration failure
- `SUMMARY.json`, `artifacts-sha256-manifest.txt`, `query-examples.json`, `coverage-and-limitations.json`, and `raw-captures/`

## Stage 1: Cross-Session Object Linking & Snapshot Diff History (`002_cross_session_history`)

```sh
node knowledge/cli.mjs stage1-accept
```

Default output directory: `evidence/stage1-history`:
- `stage1.sqlite` — isolated v2 SQLite DB (`001_initial` + `002_cross_session_history`: `persistent_entity`, `persistent_object_link`, `object_identity_match`, `snapshot_diff_run`, `snapshot_diff_item`)
- `stage1-v1-to-v2-upgrade.sqlite` — verifies `001 -> 002` upgrade preserves all v1 rows and supports retroactive cross-session linking
- `stage1-rollback-tests.sqlite` — verifies transactional rollback on `002` migration, cross-session linking, and diff computation failures
- `SUMMARY.json`, `artifacts-sha256-manifest.txt`, `query-examples.json`, `coverage-and-limitations.json`, and `raw-captures/`
