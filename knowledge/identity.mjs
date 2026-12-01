import { sha256Hex } from './schema.mjs';

export function nfc(value) {
  if (value === null || value === undefined) return null;
  return String(value).normalize('NFC');
}

export function canonicalDecIntString(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) return null;
    return String(num);
  }
  return null;
}

export function normalizeRuntimeId(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    const nums = [];
    for (const part of value) {
      const s = canonicalDecIntString(part);
      if (s === null) return null;
      nums.push(s);
    }
    return nums.join('.');
  }
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    return nfc(value);
  }
  return null;
}

export function computeWindowContextKey({ collector_instance_id, pid, hwnd_dec }) {
  const inst = nfc(collector_instance_id);
  if (!inst) return null;
  const pidStr = canonicalDecIntString(pid);
  const hwndStr = canonicalDecIntString(hwnd_dec);
  if (pidStr === null || Number(pidStr) <= 0) return null;
  if (hwndStr === null || Number(hwndStr) === 0) return null;
  return [inst, pidStr, hwndStr];
}

export function isReadableControlType(ct) {
  return typeof ct === 'string' && ct.length > 0 && ct !== '?' && ct !== 'Unknown';
}

export function normalizeAncestorPath(rawPath) {
  if (!Array.isArray(rawPath)) return null;
  const out = [];
  for (const seg of rawPath) {
    if (!Array.isArray(seg) || seg.length !== 3) return null;
    const [aid, name, ct] = seg;
    if (!isReadableControlType(ct)) return null;
    if (aid !== null && aid !== undefined && typeof aid !== 'string') return null;
    if (name !== null && name !== undefined && typeof name !== 'string') return null;
    out.push([
      aid === undefined || aid === null || aid === '' ? null : nfc(aid),
      name === undefined || name === null ? null : nfc(name),
      nfc(ct),
    ]);
  }
  return out;
}

export function computeObjectId({ applicationKey, windowContextKey, matchBasis, levelKeys }) {
  const appKeyNfc = nfc(applicationKey);
  if (!appKeyNfc) throw new Error('applicationKey is required for computeObjectId');
  if (!Array.isArray(windowContextKey) || windowContextKey.length !== 3) {
    throw new Error('windowContextKey must be a 3-element array [collector_instance_id, pid, hwnd_dec]');
  }
  const payload = ['uia-object-v1', appKeyNfc, windowContextKey, matchBasis, levelKeys];
  const canonicalInputJson = JSON.stringify(payload);
  const objectId = sha256Hex(Buffer.from(canonicalInputJson, 'utf8'));
  return { objectId, canonicalInputJson };
}

export const SUPPORTED_ANCESTRY_SCHEMA_VERSION = 'uia-ancestry-v1';

const EXECUTABLE_ID_RE = /^e\d+(?:@|$)/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function isAncestorPathReadable(pathArr) {
  if (!Array.isArray(pathArr)) return false;
  for (const seg of pathArr) {
    if (!Array.isArray(seg) || seg.length !== 3) return false;
    const [aid, name, ct] = seg;
    if (aid !== null && typeof aid !== 'string') return false;
    if (typeof name !== 'string') return false; // "" (confirmed unnamed) is readable; null is unreadable
    if (!isReadableControlType(ct)) return false;
  }
  return true;
}

function validateCollectorAncestryTable(ancestry, capture) {
  const errors = [];
  if (!isPlainObject(ancestry)) {
    return { valid: false, errors: ['missing_ancestry_table'], refMap: new Map(), rootEntry: null };
  }
  if (ancestry.schema_version !== SUPPORTED_ANCESTRY_SCHEMA_VERSION) {
    errors.push(`unsupported_ancestry_schema_version:${String(ancestry.schema_version)}`);
  }
  if (capture) {
    if (typeof capture.capture_id === 'string' && ancestry.capture_id !== capture.capture_id) {
      errors.push(`ancestry_capture_id_mismatch:${String(ancestry.capture_id)}!=${capture.capture_id}`);
    }
    if (
      capture.snapshot_generation !== undefined &&
      capture.snapshot_generation !== null &&
      ancestry.snapshot_generation !== capture.snapshot_generation
    ) {
      errors.push(
        `ancestry_generation_mismatch:${String(ancestry.snapshot_generation)}!=${String(capture.snapshot_generation)}`
      );
    }
    const capInst = capture.collector?.instance_id;
    if (typeof capInst === 'string' && ancestry.collector_instance_id !== capInst) {
      errors.push(`ancestry_collector_instance_mismatch:${String(ancestry.collector_instance_id)}!=${capInst}`);
    }
  }
  if (!Array.isArray(ancestry.nodes)) {
    errors.push('ancestry_nodes_not_array');
    return { valid: false, errors, refMap: new Map(), rootEntry: null };
  }

  const refMap = new Map();
  for (let i = 0; i < ancestry.nodes.length; i++) {
    const entry = ancestry.nodes[i];
    if (!isPlainObject(entry) || typeof entry.ref !== 'string' || entry.ref.length === 0) {
      errors.push(`invalid_ancestor_entry_at_${i}`);
      continue;
    }
    if (EXECUTABLE_ID_RE.test(entry.ref)) {
      errors.push(`ancestor_ref_uses_executable_id:${entry.ref}`);
    }
    if (refMap.has(entry.ref)) {
      errors.push(`duplicate_ancestry_ref:${entry.ref}`);
      continue;
    }
    if (entry.filtered_out === true && entry.emitted_id !== null && entry.emitted_id !== undefined) {
      errors.push(`filtered_ancestor_has_executable_id:${entry.ref}:${String(entry.emitted_id)}`);
    }
    if (
      capture &&
      entry.capture_id !== undefined &&
      entry.capture_id !== null &&
      entry.capture_id !== capture.capture_id
    ) {
      errors.push(`cross_capture_ancestor_entry:${entry.ref}`);
    }
    if (
      capture &&
      entry.snapshot_generation !== undefined &&
      entry.snapshot_generation !== null &&
      entry.snapshot_generation !== capture.snapshot_generation
    ) {
      errors.push(`cross_generation_ancestor_entry:${entry.ref}`);
    }
    refMap.set(entry.ref, entry);
  }

  const bytesExceeded = ancestry.budget?.bytes_exceeded === true;
  let rootEntry = null;
  if (typeof ancestry.root_ref === 'string' && ancestry.root_ref.length > 0) {
    rootEntry = refMap.get(ancestry.root_ref) || null;
    if (!rootEntry) {
      errors.push(`missing_root_ref:${ancestry.root_ref}`);
    } else {
      if (rootEntry.is_window_root !== true || rootEntry.parent_ref !== null || rootEntry.depth !== -1) {
        errors.push('invalid_root_entry_metadata');
      }
      if (capture?.window) {
        if (
          Number.isInteger(capture.window.hwnd_dec) &&
          Number.isInteger(rootEntry.window_hwnd_dec) &&
          capture.window.hwnd_dec !== rootEntry.window_hwnd_dec
        ) {
          errors.push(`root_window_hwnd_mismatch:${rootEntry.window_hwnd_dec}!=${capture.window.hwnd_dec}`);
        }
        if (
          Number.isInteger(capture.window.pid) &&
          Number.isInteger(rootEntry.window_pid) &&
          capture.window.pid !== rootEntry.window_pid
        ) {
          errors.push(`root_window_pid_mismatch:${rootEntry.window_pid}!=${capture.window.pid}`);
        }
      }
    }
  } else if (!bytesExceeded) {
    errors.push('missing_root_ref');
  }

  return { valid: errors.length === 0, errors, refMap, rootEntry };
}

function isAncestorEntryReadable(entry) {
  return (
    entry.type_status === 'ok' &&
    isReadableControlType(entry.type) &&
    entry.name_status === 'ok' &&
    typeof entry.name === 'string' &&
    entry.automation_id_status !== 'unreadable'
  );
}

function detectParentPointerCycle(startRef, refMap) {
  const visited = new Set();
  let cur = startRef;
  let steps = 0;
  while (typeof cur === 'string' && cur.length > 0 && steps++ <= refMap.size + 2) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    const entry = refMap.get(cur);
    if (!entry) return false;
    cur = entry.parent_ref;
  }
  return steps > refMap.size + 2;
}

export function verifyAndComputeAncestryForNodes(
  nodes,
  { ancestry = null, capture = null, scope = {}, effectiveParams = {} } = {}
) {
  const hasCollectorAncestry =
    ancestry !== null && ancestry !== undefined ||
    effectiveParams.include_ancestry === true ||
    scope.ancestry_included === true ||
    nodes.some((n) => n && (Array.isArray(n.ancestor_refs) || 'parent_ref' in n));

  const anomalies = [];

  if (hasCollectorAncestry) {
    const tableCheck = validateCollectorAncestryTable(ancestry, capture);
    const results = [];
    let completeCount = 0;
    let partialCount = 0;
    let unknownCount = 0;
    let rejectedCount = 0;

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i] || {};
      const claimedCompleteness = typeof node.ancestor_path_completeness === 'string' ? node.ancestor_path_completeness : 'unknown';
      const collectorReason = typeof node.ancestry_reason === 'string' && node.ancestry_reason.length > 0 ? node.ancestry_reason : null;
      const nodeDepth = typeof node.depth === 'number' && Number.isInteger(node.depth) && node.depth >= 0 ? node.depth : null;

      const rejectNode = (reason, enforced = 'unknown', extra = {}) => {
        rejectedCount++;
        unknownCount += enforced === 'unknown' ? 1 : 0;
        partialCount += enforced === 'partial' ? 1 : 0;
        const anomaly = {
          ordinal: i,
          node_id: node.id || null,
          claimed_completeness: claimedCompleteness,
          enforced_completeness: enforced,
          reason,
          ...extra,
        };
        anomalies.push(anomaly);
        results.push({
          ancestorPath: null,
          completeness: enforced,
          ancestryReason: reason,
          verified: false,
          rejected: true,
          source: 'collector_ancestry_v1',
          ancestorRefs: Array.isArray(node.ancestor_refs) ? node.ancestor_refs : [],
          parentRef: node.parent_ref ?? null,
          anomalies: [anomaly],
        });
      };

      if (!tableCheck.valid) {
        rejectNode(tableCheck.errors[0], 'unknown', { table_errors: tableCheck.errors });
        continue;
      }

      if (
        capture &&
        node.ancestry_capture_id !== undefined &&
        node.ancestry_capture_id !== null &&
        node.ancestry_capture_id !== capture.capture_id
      ) {
        rejectNode('cross_capture_ref', 'unknown', {
          node_ancestry_capture_id: node.ancestry_capture_id,
          capture_id: capture.capture_id,
        });
        continue;
      }

      if (
        capture &&
        node.ancestry_snapshot_generation !== undefined &&
        node.ancestry_snapshot_generation !== null &&
        node.ancestry_snapshot_generation !== capture.snapshot_generation
      ) {
        rejectNode('cross_generation_ref', 'unknown');
        continue;
      }

      const refs = Array.isArray(node.ancestor_refs) ? node.ancestor_refs : null;
      if (refs === null) {
        if (claimedCompleteness === 'complete') {
          rejectNode('missing_ancestor_refs', 'unknown');
        } else {
          unknownCount++;
          results.push({
            ancestorPath: null,
            completeness: 'unknown',
            ancestryReason: collectorReason || 'missing_ancestor_refs',
            verified: false,
            rejected: false,
            source: 'collector_ancestry_v1',
            ancestorRefs: [],
            parentRef: null,
            anomalies: [],
          });
        }
        continue;
      }

      // Check for cycles, dangling refs, and cross-capture refs on all provided refs (even if collector said partial)
      const seenRefs = new Set();
      let structuralError = null;
      const entries = [];
      for (const ref of refs) {
        if (typeof ref !== 'string' || ref.length === 0) {
          structuralError = 'invalid_ancestor_ref';
          break;
        }
        if (seenRefs.has(ref)) {
          structuralError = 'cycle_detected';
          break;
        }
        seenRefs.add(ref);
        const entry = tableCheck.refMap.get(ref);
        if (!entry) {
          structuralError = ref.includes('cap_') ? 'cross_capture_ref' : 'dangling_ancestor_ref';
          break;
        }
        if (detectParentPointerCycle(ref, tableCheck.refMap)) {
          structuralError = 'cycle_detected';
          break;
        }
        entries.push(entry);
      }

      if (!structuralError && typeof node.parent_ref === 'string' && node.parent_ref.length > 0) {
        if (!tableCheck.refMap.has(node.parent_ref)) {
          structuralError = node.parent_ref.includes('cap_') ? 'cross_capture_ref' : 'dangling_parent_ref';
        } else if (detectParentPointerCycle(node.parent_ref, tableCheck.refMap)) {
          structuralError = 'cycle_detected';
        }
      }

      if (structuralError) {
        rejectNode(structuralError, 'unknown');
        continue;
      }

      // If collector itself declared partial/unknown (e.g., budget exceeded, unreadable, broken edge):
      // never upgrade to complete; keep conservative and preserve valid partial path for inspection if safe.
      if (claimedCompleteness !== 'complete') {
        const finalComp = claimedCompleteness === 'partial' ? 'partial' : 'unknown';
        let safePartialPath = null;
        if (finalComp === 'partial' && Array.isArray(node.ancestor_path)) {
          safePartialPath = normalizeAncestorPath(node.ancestor_path);
        }
        if (finalComp === 'partial') partialCount++;
        else unknownCount++;
        results.push({
          ancestorPath: safePartialPath,
          completeness: finalComp,
          ancestryReason: collectorReason || `collector_${finalComp}`,
          verified: true,
          rejected: false,
          source: 'collector_ancestry_v1',
          ancestorRefs: refs,
          parentRef: node.parent_ref ?? null,
          anomalies: [],
        });
        continue;
      }

      // Collector claims 'complete' -> enforce EVERY integrity invariant strictly!
      if (collectorReason !== null) {
        rejectNode(`claimed_complete_with_reason:${collectorReason}`, 'unknown');
        continue;
      }
      if (entries.length === 0 || refs[0] !== ancestry.root_ref || entries[0].is_window_root !== true) {
        rejectNode('root_not_reached', 'unknown');
        continue;
      }
      if (nodeDepth === null || entries.length !== nodeDepth + 1) {
        rejectNode('depth_chain_mismatch', 'unknown', {
          declared_depth: nodeDepth,
          chain_length: entries.length,
        });
        continue;
      }
      if (node.parent_ref !== refs[refs.length - 1]) {
        rejectNode('parent_ref_mismatch', 'unknown', {
          parent_ref: node.parent_ref ?? null,
          last_ancestor_ref: refs[refs.length - 1],
        });
        continue;
      }

      let chainError = null;
      for (let k = 1; k < entries.length; k++) {
        const prev = entries[k - 1];
        const cur = entries[k];
        if (cur.parent_ref !== prev.ref || cur.depth !== prev.depth + 1 || cur.edge_verified !== true) {
          chainError = 'broken_parent_chain';
          break;
        }
      }
      if (chainError) {
        rejectNode(chainError, 'unknown');
        continue;
      }

      if (!isAncestorEntryReadable(entries[0])) {
        rejectNode('root_field_unreadable', 'partial');
        continue;
      }
      let unreadableAncestorIdx = -1;
      for (let k = 1; k < entries.length; k++) {
        if (!isAncestorEntryReadable(entries[k])) {
          unreadableAncestorIdx = k;
          break;
        }
      }
      if (unreadableAncestorIdx >= 0) {
        rejectNode('ancestor_field_unreadable', 'partial', {
          unreadable_ref: entries[unreadableAncestorIdx].ref,
        });
        continue;
      }

      const derivedPath = entries.slice(1).map((e) => [
        e.automation_id === undefined || e.automation_id === null || e.automation_id === ''
          ? null
          : nfc(e.automation_id),
        nfc(e.name),
        nfc(e.type),
      ]);

      if (node.ancestor_path !== undefined && node.ancestor_path !== null) {
        const normalizedDeclared = normalizeAncestorPath(node.ancestor_path);
        if (
          !normalizedDeclared ||
          !isAncestorPathReadable(normalizedDeclared) ||
          JSON.stringify(normalizedDeclared) !== JSON.stringify(derivedPath)
        ) {
          rejectNode('ancestor_path_table_mismatch', 'unknown');
          continue;
        }
      }

      completeCount++;
      results.push({
        ancestorPath: derivedPath,
        completeness: 'complete',
        ancestryReason: null,
        verified: true,
        rejected: false,
        source: 'collector_ancestry_v1',
        ancestorRefs: refs,
        parentRef: node.parent_ref,
        anomalies: [],
      });
    }

    return {
      results,
      summary: {
        mode: 'collector_ancestry_v1',
        checkedCount: nodes.length,
        completeCount,
        partialCount,
        unknownCount,
        rejectedCount,
        tableValid: tableCheck.valid,
        tableErrors: tableCheck.errors,
        anomalies,
      },
    };
  }

  // Legacy path (historical responses without include_ancestry / ancestry table)
  const isDfs = scope.traversal === 'depth_first' || effectiveParams.breadth_first === false;
  const isUnfiltered =
    scope.interactive_only === false &&
    effectiveParams.skip_zero_rect === false &&
    scope.exclude_offscreen === false;

  const stack = [];
  const results = [];
  let completeCount = 0;
  let partialCount = 0;
  let unknownCount = 0;
  let rejectedCount = 0;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] || {};
    const depth = typeof node.depth === 'number' && Number.isInteger(node.depth) && node.depth >= 0 ? node.depth : null;

    if (Array.isArray(node.ancestor_path) && typeof node.ancestor_path_completeness === 'string') {
      const normalized = normalizeAncestorPath(node.ancestor_path);
      if (node.ancestor_path_completeness === 'complete') {
        const readable = normalized !== null && isAncestorPathReadable(normalized);
        const depthMatches = depth === null || (normalized !== null && normalized.length === depth);
        const hasReason = typeof node.ancestry_reason === 'string' && node.ancestry_reason.length > 0;
        if (!readable || !depthMatches || hasReason) {
          rejectedCount++;
          unknownCount++;
          const reason = !readable
            ? 'claimed_complete_unreadable_segment'
            : !depthMatches
              ? 'claimed_complete_depth_mismatch'
              : 'claimed_complete_with_reason';
          const anomaly = {
            ordinal: i,
            node_id: node.id || null,
            claimed_completeness: 'complete',
            enforced_completeness: 'unknown',
            reason,
          };
          anomalies.push(anomaly);
          results.push({
            ancestorPath: null,
            completeness: 'unknown',
            ancestryReason: reason,
            verified: false,
            rejected: true,
            source: 'legacy_node_ancestor_path',
            ancestorRefs: [],
            parentRef: null,
            anomalies: [anomaly],
          });
          continue;
        }
        completeCount++;
        results.push({
          ancestorPath: normalized,
          completeness: 'complete',
          ancestryReason: null,
          verified: true,
          rejected: false,
          source: 'legacy_node_ancestor_path',
          ancestorRefs: [],
          parentRef: null,
          anomalies: [],
        });
        continue;
      }
      const comp = normalized ? 'partial' : 'unknown';
      if (comp === 'partial') partialCount++;
      else unknownCount++;
      results.push({
        ancestorPath: normalized,
        completeness: comp,
        ancestryReason: typeof node.ancestry_reason === 'string' ? node.ancestry_reason : null,
        verified: true,
        rejected: false,
        source: 'legacy_node_ancestor_path',
        ancestorRefs: [],
        parentRef: null,
        anomalies: [],
      });
      continue;
    }

    if (!isDfs || depth === null) {
      unknownCount++;
      results.push({
        ancestorPath: null,
        completeness: 'unknown',
        ancestryReason: null,
        verified: false,
        rejected: false,
        source: 'legacy_dfs_inference',
        ancestorRefs: [],
        parentRef: null,
        anomalies: [],
      });
      continue;
    }

    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }

    if (depth === 0) {
      completeCount++;
      results.push({
        ancestorPath: [],
        completeness: 'complete',
        ancestryReason: null,
        verified: true,
        rejected: false,
        source: 'legacy_dfs_inference',
        ancestorRefs: [],
        parentRef: null,
        anomalies: [],
      });
    } else if (stack.length === 0) {
      unknownCount++;
      results.push({
        ancestorPath: null,
        completeness: 'unknown',
        ancestryReason: null,
        verified: false,
        rejected: false,
        source: 'legacy_dfs_inference',
        ancestorRefs: [],
        parentRef: null,
        anomalies: [],
      });
    } else {
      const contiguousDepth =
        stack.length === depth && stack.every((entry, idx) => entry.depth === idx);
      const allReadable = stack.every((entry) => entry.readableForPath);
      const pathArr = allReadable ? stack.map((entry) => entry.segment) : null;
      if (isUnfiltered && contiguousDepth && allReadable) {
        completeCount++;
        results.push({
          ancestorPath: pathArr,
          completeness: 'complete',
          ancestryReason: null,
          verified: true,
          rejected: false,
          source: 'legacy_dfs_inference',
          ancestorRefs: [],
          parentRef: null,
          anomalies: [],
        });
      } else {
        const comp = pathArr ? 'partial' : 'unknown';
        if (comp === 'partial') partialCount++;
        else unknownCount++;
        results.push({
          ancestorPath: pathArr,
          completeness: comp,
          ancestryReason: null,
          verified: false,
          rejected: false,
          source: 'legacy_dfs_inference',
          ancestorRefs: [],
          parentRef: null,
          anomalies: [],
        });
      }
    }

    const ct = isReadableControlType(node.type) ? nfc(node.type) : null;
    const aid = typeof node.automation_id === 'string' && node.automation_id.length > 0 ? nfc(node.automation_id) : null;
    const nm = typeof node.name === 'string' ? nfc(node.name) : null;
    const readableForPath = ct !== null && node.name !== undefined && !(node.unreadable && node.name === null);
    stack.push({
      depth,
      readableForPath,
      segment: ct !== null ? [aid, nm, ct] : null,
    });
  }

  return {
    results,
    summary: {
      mode: 'legacy',
      checkedCount: nodes.length,
      completeCount,
      partialCount,
      unknownCount,
      rejectedCount,
      tableValid: true,
      tableErrors: [],
      anomalies,
    },
  };
}

export function computeAncestorPathsForNodes(nodes, opts = {}) {
  return verifyAndComputeAncestryForNodes(nodes, opts).results;
}

/**
 * Evaluate strict ordered match_basis binding for observations in a single capture.
 * Enforces:
 *   1. runtime_id (scoped to collector_instance_id + pid + hwnd_dec + generation)
 *   2. automation_id_type (scoped to application_key + window_context_key)
 *   3. name_ancestor_path (scoped to application_key + window_context_key, requires complete ancestor_path)
 *   4. type_depth (candidate hint only; never creates ui_object)
 * Stops immediately when multiple candidates or an identity conflict occur at any level.
 */
export function resolveCaptureObjectBindings(db, captureMeta, preparedObservations) {
  const {
    captureId,
    collectorInstanceId,
    windowPid,
    windowHwndDec,
    applicationKey,
    windowContextKey,
    generation,
    purpose,
  } = captureMeta;

  const canBindObjects =
    purpose === 'full_snapshot' &&
    Boolean(applicationKey) &&
    Array.isArray(windowContextKey);

  const windowContextJson = windowContextKey ? JSON.stringify(windowContextKey) : null;

  // Build intra-capture candidate counts for runtime_id, (automation_id, control_type), and (name, control_type, ancestor_path).
  const ridGroups = new Map();
  const aidTypeGroups = new Map();
  const namePathGroups = new Map();

  for (const obs of preparedObservations) {
    if (obs.runtimeIdReadable) {
      const list = ridGroups.get(obs.runtimeIdNorm) || [];
      list.push(obs);
      ridGroups.set(obs.runtimeIdNorm, list);
    }
    if (obs.automationIdReadable && obs.controlTypeReadable) {
      const key = JSON.stringify([nfc(obs.automationId), nfc(obs.controlType)]);
      const list = aidTypeGroups.get(key) || [];
      list.push(obs);
      aidTypeGroups.set(key, list);
    }
    if (
      obs.nameReadable &&
      typeof obs.name === 'string' &&
      obs.name.length > 0 &&
      obs.controlTypeReadable &&
      obs.ancestorPathCompleteness === 'complete' &&
      Array.isArray(obs.ancestorPath) &&
      isAncestorPathReadable(obs.ancestorPath)
    ) {
      const key = JSON.stringify([nfc(obs.name), nfc(obs.controlType), obs.ancestorPath]);
      const list = namePathGroups.get(key) || [];
      list.push(obs);
      namePathGroups.set(key, list);
    }
  }

  // Existing DB observations in the same (collector_instance_id, pid, hwnd_dec, generation) for RuntimeId conflict checks.
  const existingRidStmt =
    generation !== null && windowContextKey
      ? db.prepare(`
          SELECT o.control_type, o.automation_id, o.name, o.capture_id
          FROM observation o
          JOIN capture c ON c.capture_id = o.capture_id
          WHERE c.collector_instance_id = ?
            AND c.window_pid = ?
            AND c.window_hwnd_dec = ?
            AND c.generation = ?
            AND o.runtime_id = ?
        `)
      : null;

  // Existing ui_object lookup by object_id
  const existingObjStmt = db.prepare('SELECT * FROM ui_object WHERE object_id = ?');

  const results = [];
  for (const obs of preparedObservations) {
    if (obs.sourceKind === 'event' || obs.sourceKind === 'action_change') {
      // Event / action_change observations keep their collector alignment status without minting new ui_objects.
      results.push({
        bind: null,
        matchStatus: obs.eventMatchStatus || (obs.unmatched ? 'unmatched' : 'matched'),
        unmatched: obs.unmatched ? 1 : 0,
        unmatchedReason: obs.unmatchedReason || null,
        candidateMatchBasis: obs.alignmentBasis || (obs.controlTypeReadable && obs.depth !== null ? 'type_depth' : 'none'),
      });
      continue;
    }

    if (!canBindObjects) {
      const reason = !applicationKey
        ? 'missing_application_context'
        : !windowContextKey
          ? 'missing_window_context'
          : 'non_full_snapshot_scope';
      results.push({
        bind: null,
        matchStatus: 'unmatched',
        unmatched: 1,
        unmatchedReason: reason,
        candidateMatchBasis: obs.controlTypeReadable && obs.depth !== null ? 'type_depth' : 'none',
      });
      continue;
    }

    if (obs.generationConflict) {
      results.push({
        bind: null,
        matchStatus: 'conflict',
        unmatched: 1,
        unmatchedReason: obs.generationConflictReason || 'generation_conflict',
        candidateMatchBasis: 'none',
      });
      continue;
    }

    // Level 1: runtime_id (requires valid generation, readable runtime_id, unique & consistent in generation scope)
    if (obs.runtimeIdReadable) {
      if (generation === null || !Number.isInteger(generation) || generation <= 0) {
        // Generation unknown disables generation-dependent runtime_id binding; allow fallback to level 2/3 if present.
      } else {
        const siblings = ridGroups.get(obs.runtimeIdNorm) || [];
        if (siblings.length > 1) {
          results.push({
            bind: null,
            matchStatus: 'ambiguous',
            unmatched: 1,
            unmatchedReason: 'runtime_id_duplicate',
            candidateMatchBasis: 'runtime_id',
          });
          continue;
        }
        // Check consistency against any prior observation in the same generation scope
        const priorRows = existingRidStmt
          ? existingRidStmt.all(collectorInstanceId, windowPid, windowHwndDec, generation, obs.runtimeIdNorm)
          : [];
        const hasPriorConflict = priorRows.some((r) => {
          const ctConflict = obs.controlTypeReadable && isReadableControlType(r.control_type) && r.control_type !== obs.controlType;
          const aidConflict =
            obs.automationIdReadable &&
            typeof r.automation_id === 'string' &&
            r.automation_id.length > 0 &&
            r.automation_id !== obs.automationId;
          return ctConflict || aidConflict;
        });
        if (hasPriorConflict) {
          results.push({
            bind: null,
            matchStatus: 'conflict',
            unmatched: 1,
            unmatchedReason: 'runtime_id_conflict',
            candidateMatchBasis: 'runtime_id',
          });
          continue;
        }

        const levelKeys = [String(generation), nfc(obs.runtimeIdNorm)];
        const { objectId, canonicalInputJson } = computeObjectId({
          applicationKey,
          windowContextKey,
          matchBasis: 'runtime_id',
          levelKeys,
        });
        const existingObj = existingObjStmt.get(objectId);
        results.push({
          bind: {
            objectId,
            existing: Boolean(existingObj),
            matchBasis: 'runtime_id',
            levelKeysJson: JSON.stringify(levelKeys),
            canonicalInputJson,
            candidateCount: 1,
            evidence: {
              rule: 'level_1_runtime_id',
              application_key: nfc(applicationKey),
              window_context_key: windowContextKey,
              generation,
              runtime_id: obs.runtimeIdNorm,
              control_type: obs.controlType,
              automation_id: obs.automationId,
              existing_object_reused: Boolean(existingObj),
            },
          },
          matchStatus: 'matched',
          unmatched: 0,
          unmatchedReason: null,
          candidateMatchBasis: 'runtime_id',
        });
        continue;
      }
    }

    // Level 2: automation_id_type
    if (obs.automationIdReadable) {
      if (!obs.controlTypeReadable) {
        results.push({
          bind: null,
          matchStatus: 'insufficient_evidence',
          unmatched: 1,
          unmatchedReason: 'control_type_unreadable_for_automation_id',
          candidateMatchBasis: 'none',
        });
        continue;
      }
      const key = JSON.stringify([nfc(obs.automationId), nfc(obs.controlType)]);
      const siblings = aidTypeGroups.get(key) || [];
      if (siblings.length > 1) {
        results.push({
          bind: null,
          matchStatus: 'ambiguous',
          unmatched: 1,
          unmatchedReason: 'multiple_candidates_automation_id_type',
          candidateMatchBasis: 'automation_id_type',
        });
        continue;
      }
      const levelKeys = [nfc(obs.automationId), nfc(obs.controlType)];
      const { objectId, canonicalInputJson } = computeObjectId({
        applicationKey,
        windowContextKey,
        matchBasis: 'automation_id_type',
        levelKeys,
      });
      const existingObj = existingObjStmt.get(objectId);
      results.push({
        bind: {
          objectId,
          existing: Boolean(existingObj),
          matchBasis: 'automation_id_type',
          levelKeysJson: JSON.stringify(levelKeys),
          canonicalInputJson,
          candidateCount: 1,
          evidence: {
            rule: 'level_2_automation_id_type',
            application_key: nfc(applicationKey),
            window_context_key: windowContextKey,
            automation_id: nfc(obs.automationId),
            control_type: nfc(obs.controlType),
            existing_object_reused: Boolean(existingObj),
          },
        },
        matchStatus: 'matched',
        unmatched: 0,
        unmatchedReason: null,
        candidateMatchBasis: 'automation_id_type',
      });
      continue;
    }

    // Level 3: name_ancestor_path
    if (
      obs.nameReadable &&
      typeof obs.name === 'string' &&
      obs.name.length > 0 &&
      obs.controlTypeReadable &&
      obs.ancestorPathCompleteness === 'complete' &&
      Array.isArray(obs.ancestorPath) &&
      isAncestorPathReadable(obs.ancestorPath)
    ) {
      const key = JSON.stringify([nfc(obs.name), nfc(obs.controlType), obs.ancestorPath]);
      const siblings = namePathGroups.get(key) || [];
      if (siblings.length > 1) {
        results.push({
          bind: null,
          matchStatus: 'ambiguous',
          unmatched: 1,
          unmatchedReason: 'multiple_candidates_name_ancestor_path',
          candidateMatchBasis: 'name_ancestor_path',
        });
        continue;
      }
      const levelKeys = [nfc(obs.name), nfc(obs.controlType), obs.ancestorPath];
      const { objectId, canonicalInputJson } = computeObjectId({
        applicationKey,
        windowContextKey,
        matchBasis: 'name_ancestor_path',
        levelKeys,
      });
      const existingObj = existingObjStmt.get(objectId);
      results.push({
        bind: {
          objectId,
          existing: Boolean(existingObj),
          matchBasis: 'name_ancestor_path',
          levelKeysJson: JSON.stringify(levelKeys),
          canonicalInputJson,
          candidateCount: 1,
          evidence: {
            rule: 'level_3_name_ancestor_path',
            application_key: nfc(applicationKey),
            window_context_key: windowContextKey,
            name: nfc(obs.name),
            control_type: nfc(obs.controlType),
            ancestor_path_completeness: obs.ancestorPathCompleteness,
            ancestry_source: obs.ancestrySource || 'legacy_dfs_inference',
            ancestor_refs: Array.isArray(obs.ancestorRefs) ? obs.ancestorRefs : undefined,
            parent_ref: obs.parentRef ?? undefined,
            existing_object_reused: Boolean(existingObj),
          },
        },
        matchStatus: 'matched',
        unmatched: 0,
        unmatchedReason: null,
        candidateMatchBasis: 'name_ancestor_path',
      });
      continue;
    }

    // Level 4: type_depth or insufficient evidence (stay in observation only)
    let reason = 'insufficient_evidence';
    if (obs.ancestryRejected && obs.ancestryReason) {
      reason = `ancestry_rejected:${obs.ancestryReason}`;
    } else if (obs.controlTypeReadable && obs.depth !== null) {
      if (obs.ancestorPathCompleteness !== 'complete') {
        reason = obs.ancestryReason
          ? `type_depth_only_ancestor_path_${obs.ancestorPathCompleteness}:${obs.ancestryReason}`
          : `type_depth_only_ancestor_path_${obs.ancestorPathCompleteness}`;
      } else if (!obs.nameReadable || !obs.name) {
        reason = 'type_depth_only_missing_name';
      } else {
        reason = 'type_depth_only';
      }
    } else if (!obs.controlTypeReadable) {
      reason = 'control_type_unreadable';
    }
    results.push({
      bind: null,
      matchStatus: obs.ancestryRejected ? 'rejected' : 'insufficient_evidence',
      unmatched: 1,
      unmatchedReason: reason,
      candidateMatchBasis: obs.controlTypeReadable && obs.depth !== null ? 'type_depth' : 'none',
    });
  }

  return { windowContextJson, results };
}
