using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;

namespace OrcaUia;

public partial class Engine
{
    internal const string AncestrySchemaVersion = "uia-ancestry-v1";
    internal const int DefaultAncestryMaxDepth = 64;
    internal const int MinAncestryMaxDepth = 0;
    internal const int MaxAncestryMaxDepth = 256;
    internal const int DefaultAncestryMaxBytes = 524288;
    internal const int MinAncestryMaxBytes = 256;
    internal const int MaxAncestryMaxBytes = 4194304;

    internal sealed class AncestryRecord
    {
        public AncestryRecord? Parent { get; init; }
        public int Depth { get; init; }
        public bool IsWindowRoot { get; init; }
        public long? WindowHwndDec { get; init; }
        public int? WindowPid { get; init; }
        public string? Type { get; init; }
        public string TypeStatus { get; init; } = "unreadable";
        public string? Name { get; init; }
        public string NameStatus { get; init; } = "unreadable";
        public string? AutoId { get; init; }
        public string AutoIdStatus { get; init; } = "missing";
        public bool? IsOffscreen { get; init; }
        public string IsOffscreenStatus { get; init; } = "ok";
        public bool FilteredOut { get; set; }
        public List<string> FilterReasons { get; init; } = new();
        public string? EmittedId { get; set; }
        public bool EdgeVerified { get; init; } = true;
        public string? AssignedRef { get; set; }

        public bool IsReadableForComplete =>
            TypeStatus == "ok"
            && !string.IsNullOrEmpty(Type)
            && !string.Equals(Type, "Unknown", StringComparison.Ordinal)
            && NameStatus == "ok"
            && Name is not null
            && AutoIdStatus != "unreadable";
    }

    internal sealed class EmittedAncestryBinding
    {
        public required JsonObject NodeObj { get; init; }
        public required AncestryRecord? DirectParent { get; init; }
        public required int Depth { get; init; }
        public required bool ParentChainBroken { get; init; }
    }

    internal sealed class AncestryCollector
    {
        public AncestryRecord Root { get; }
        public int MaxDepth { get; }
        public int MaxBytes { get; }
        public bool InteractiveOnly { get; }
        public string? InjectNameFailAid { get; }
        public string? InjectBrokenAid { get; }
        public List<EmittedAncestryBinding> Bindings { get; } = new();
        public Stopwatch Timer { get; } = Stopwatch.StartNew();

        public AncestryCollector(
            AncestryRecord root,
            int maxDepth,
            int maxBytes,
            bool interactiveOnly)
        {
            Root = root;
            MaxDepth = maxDepth;
            MaxBytes = maxBytes;
            InteractiveOnly = interactiveOnly;
            InjectNameFailAid = Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_ANCESTOR_NAME_FAIL_AID");
            InjectBrokenAid = Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_ANCESTOR_BROKEN_AID");
            Timer.Stop();
        }

        public AncestryRecord RecordChild(AncestryRecord? parent, Row row)
        {
            Timer.Start();
            try
            {
                bool autoIdFailed = row.AutoIdFailed;
                string? aid = (!autoIdFailed && !string.IsNullOrEmpty(row.AutoId)) ? row.AutoId : null;
                string aidStatus = autoIdFailed ? "unreadable" : (aid != null ? "ok" : "missing");

                bool injectNameFail = !string.IsNullOrEmpty(InjectNameFailAid)
                    && !string.IsNullOrEmpty(aid)
                    && string.Equals(aid, InjectNameFailAid, StringComparison.Ordinal);

                bool injectBroken = !string.IsNullOrEmpty(InjectBrokenAid)
                    && !string.IsNullOrEmpty(aid)
                    && string.Equals(aid, InjectBrokenAid, StringComparison.Ordinal);

                bool nameFailed = row.NameFailed || injectNameFail;
                string? nameVal = nameFailed ? null : (row.Name ?? "");
                string nameStatus = nameFailed ? "unreadable" : "ok";

                bool typeOk = !row.TypeFailed && row.Type != ControlType.Unknown;
                string? typeVal = typeOk ? row.Type.ToString() : null;
                string typeStatus = typeOk ? "ok" : "unreadable";

                bool? offscreenVal = row.OffscreenFailed ? null : row.Offscreen;
                string offscreenStatus = row.OffscreenFailed ? "unreadable" : "ok";

                var reasons = new List<string>();
                if (!row.Show)
                {
                    if (!row.ShowBase)
                        reasons.Add(InteractiveOnly ? "non_interactive" : "unnamed_non_interactive");
                    if (row.Offscreen)
                        reasons.Add("offscreen");
                    if (row.ZeroRectSkipped)
                        reasons.Add("zero_rect");
                }

                return new AncestryRecord
                {
                    Parent = injectBroken ? null : parent,
                    Depth = row.Depth,
                    IsWindowRoot = false,
                    Type = typeVal,
                    TypeStatus = typeStatus,
                    Name = nameVal,
                    NameStatus = nameStatus,
                    AutoId = aid,
                    AutoIdStatus = aidStatus,
                    IsOffscreen = offscreenVal,
                    IsOffscreenStatus = offscreenStatus,
                    FilteredOut = !row.Show,
                    FilterReasons = reasons,
                    EmittedId = null,
                    EdgeVerified = !injectBroken && parent != null
                };
            }
            finally
            {
                Timer.Stop();
            }
        }

        public void RecordEmitted(JsonObject nodeObj, AncestryRecord record, string emittedId)
        {
            Timer.Start();
            try
            {
                record.EmittedId = emittedId;
                record.FilteredOut = false;
                record.FilterReasons.Clear();
                Bindings.Add(new EmittedAncestryBinding
                {
                    NodeObj = nodeObj,
                    DirectParent = record.Parent,
                    Depth = record.Depth,
                    ParentChainBroken = !record.EdgeVerified || record.Parent == null
                });
            }
            finally
            {
                Timer.Stop();
            }
        }
    }

    static int ResolveAncestryBudgetParam(JsonObject a, string key, string envKey, int fallback, int low, int high)
    {
        if (a[key] is not null)
        {
            int val;
            try { val = a[key]!.GetValue<int>(); }
            catch
            {
                throw new ToolError("BAD_ARGS", $"The {key} parameter must be an integer.", $"Set {key} to an integer from {low} through {high}.");
            }
            if (val < low || val > high)
                throw new ToolError("BAD_ARGS", $"The {key} value {val} is outside the allowed range {low}..{high}.", $"Set {key} to an integer from {low} through {high}.");
            return val;
        }
        if (Environment.GetEnvironmentVariable(envKey) is string envRaw && int.TryParse(envRaw, out int envVal))
        {
            return Math.Clamp(envVal, low, high);
        }
        return fallback;
    }

    static bool ParseOptionalBoolArg(JsonObject a, string key, bool fallback = false)
    {
        if (!a.ContainsKey(key) || a[key] is null) return fallback;
        try { return a[key]!.GetValue<bool>(); }
        catch
        {
            throw new ToolError("BAD_ARGS", $"The {key} parameter must be a boolean.", $"Pass {key}: true or {key}: false.");
        }
    }

    AncestryRecord CaptureWindowRootAncestryRecord(AutomationElement rootWin, long hwnd)
    {
        ControlType type = ControlType.Unknown;
        bool typeFailed = false;
        string? name = null;
        bool nameFailed = false;
        string? autoId = null;
        bool autoIdFailed = false;
        bool offscreen = false;
        bool offscreenFailed = false;
        int pid = 0;

        // rootWin was acquired outside any CacheRequest, so read its properties live (activating a CacheRequest
        // without re-fetching rootWin would make FlaUI look up uncached properties and throw).
        try { type = rootWin.Properties.ControlType.ValueOrDefault; } catch { typeFailed = true; }
        try { name = rootWin.Properties.Name.ValueOrDefault; } catch { nameFailed = true; }
        try { autoId = rootWin.Properties.AutomationId.ValueOrDefault; } catch { autoIdFailed = true; }
        try { offscreen = rootWin.Properties.IsOffscreen.ValueOrDefault; } catch { offscreenFailed = true; }
        try { pid = rootWin.Properties.ProcessId.ValueOrDefault; } catch { }

        bool typeOk = !typeFailed && type != ControlType.Unknown;
        string? aid = (!autoIdFailed && !string.IsNullOrEmpty(autoId)) ? autoId : null;
        string aidStatus = autoIdFailed ? "unreadable" : (aid != null ? "ok" : "missing");

        return new AncestryRecord
        {
            Parent = null,
            Depth = -1,
            IsWindowRoot = true,
            WindowHwndDec = hwnd,
            WindowPid = pid,
            Type = typeOk ? type.ToString() : null,
            TypeStatus = typeOk ? "ok" : "unreadable",
            Name = nameFailed ? null : (name ?? ""),
            NameStatus = nameFailed ? "unreadable" : "ok",
            AutoId = aid,
            AutoIdStatus = aidStatus,
            IsOffscreen = offscreenFailed ? null : offscreen,
            IsOffscreenStatus = offscreenFailed ? "unreadable" : "ok",
            FilteredOut = false,
            FilterReasons = new List<string>(),
            EmittedId = null,
            EdgeVerified = true
        };
    }

    static JsonObject SerializeAncestryRecord(AncestryRecord r)
    {
        var o = new JsonObject
        {
            ["ref"] = r.AssignedRef,
            ["parent_ref"] = r.Parent?.AssignedRef,
            ["depth"] = r.Depth,
            ["is_window_root"] = r.IsWindowRoot,
            ["type"] = r.Type,
            ["type_status"] = r.TypeStatus,
            ["name"] = r.Name,
            ["name_status"] = r.NameStatus,
            ["automation_id"] = r.AutoId,
            ["automation_id_status"] = r.AutoIdStatus,
            ["is_offscreen"] = r.IsOffscreen,
            ["is_offscreen_status"] = r.IsOffscreenStatus,
            ["filtered_out"] = r.FilteredOut,
            ["filter_reasons"] = new JsonArray(r.FilterReasons.Select(x => (JsonNode)x).ToArray()),
            ["emitted_id"] = r.EmittedId,
            ["edge_verified"] = r.EdgeVerified
        };
        if (r.IsWindowRoot)
        {
            long hw = r.WindowHwndDec ?? 0;
            o["window_hwnd"] = "0x" + new IntPtr(hw).ToString("X");
            o["window_hwnd_dec"] = hw;
            o["window_pid"] = r.WindowPid ?? 0;
        }
        return o;
    }

    static (JsonObject AncestryObj, JsonObject AncestrySummaryCounts, bool DepthExceeded, bool BytesExceeded) FinalizeAncestryPayload(
        AncestryCollector collector,
        string captureId,
        long generation,
        string collectorInstanceId,
        string traversal)
    {
        collector.Timer.Start();
        try
        {
            var tableNodes = new JsonArray();
            var assigned = new HashSet<AncestryRecord>();
            int nextRef = 0;

            string EnsureAssigned(AncestryRecord rec, out int addedBytes, out JsonObject? serialized)
            {
                if (rec.AssignedRef != null)
                {
                    addedBytes = 0;
                    serialized = null;
                    return rec.AssignedRef;
                }
                rec.AssignedRef = "a" + (nextRef++);
                serialized = SerializeAncestryRecord(rec);
                addedBytes = Encoding.UTF8.GetByteCount(serialized.ToJsonString()) + 1;
                assigned.Add(rec);
                return rec.AssignedRef;
            }

            // Estimate fixed envelope overhead for ancestry JSON table
            var envelopeSkeleton = new JsonObject
            {
                ["schema_version"] = AncestrySchemaVersion,
                ["capture_id"] = captureId,
                ["snapshot_generation"] = generation,
                ["collector_instance_id"] = collectorInstanceId,
                ["root_ref"] = "a0",
                ["traversal"] = traversal,
                ["budget"] = new JsonObject
                {
                    ["max_depth"] = collector.MaxDepth,
                    ["max_bytes"] = collector.MaxBytes,
                    ["depth_exceeded"] = false,
                    ["bytes_exceeded"] = false,
                    ["ancestry_json_bytes"] = 0,
                    ["ancestry_elapsed_ms"] = 0
                },
                ["counts"] = new JsonObject
                {
                    ["ancestor_records"] = 0,
                    ["filtered_ancestors"] = 0,
                    ["unnamed_ancestors"] = 0,
                    ["offscreen_ancestors"] = 0,
                    ["nodes_complete"] = 0,
                    ["nodes_partial"] = 0,
                    ["nodes_unknown"] = 0,
                    ["reasons"] = new JsonObject()
                },
                ["nodes"] = new JsonArray()
            };
            int usedBytes = Encoding.UTF8.GetByteCount(envelopeSkeleton.ToJsonString());

            // Always assign root a0 if within byte budget
            bool bytesExceeded = false;
            bool depthExceeded = false;
            int nodesComplete = 0;
            int nodesPartial = 0;
            int nodesUnknown = 0;
            var reasonCounts = new Dictionary<string, int>(StringComparer.Ordinal);
            void BumpReason(string r) => reasonCounts[r] = reasonCounts.GetValueOrDefault(r, 0) + 1;

            string rootRef = "a0";
            {
                collector.Root.AssignedRef = rootRef;
                nextRef = 1;
                var rootJson = SerializeAncestryRecord(collector.Root);
                int rootBytes = Encoding.UTF8.GetByteCount(rootJson.ToJsonString()) + 1;
                if (usedBytes + rootBytes <= collector.MaxBytes)
                {
                    tableNodes.Add(rootJson);
                    assigned.Add(collector.Root);
                    usedBytes += rootBytes;
                }
                else
                {
                    collector.Root.AssignedRef = null;
                    nextRef = 0;
                    bytesExceeded = true;
                }
            }

            int filteredAncestors = 0;
            int unnamedAncestors = 0;
            int offscreenAncestors = 0;

            foreach (var binding in collector.Bindings)
            {
                if (bytesExceeded)
                {
                    binding.NodeObj["parent_ref"] = null;
                    binding.NodeObj["ancestor_refs"] = new JsonArray();
                    binding.NodeObj["ancestor_path"] = null;
                    binding.NodeObj["ancestor_path_completeness"] = "unknown";
                    binding.NodeObj["ancestry_reason"] = "ancestry_byte_budget_exceeded";
                    nodesUnknown++;
                    BumpReason("ancestry_byte_budget_exceeded");
                    continue;
                }

                // Walk from direct parent back to root with cycle protection
                var rev = new List<AncestryRecord>();
                var seen = new HashSet<AncestryRecord>();
                bool cycleDetected = false;
                var cur = binding.DirectParent;
                while (cur != null)
                {
                    if (!seen.Add(cur))
                    {
                        cycleDetected = true;
                        break;
                    }
                    rev.Add(cur);
                    cur = cur.Parent;
                }
                rev.Reverse(); // [root?, depth=0?, ..., directParent]

                bool reachedRoot = rev.Count > 0 && ReferenceEquals(rev[0], collector.Root) && collector.Root.IsWindowRoot;
                bool edgeBroken = binding.ParentChainBroken
                    || !reachedRoot
                    || rev.Any(r => !r.EdgeVerified)
                    || rev.Count != binding.Depth + 1;
                bool nodeDepthExceeded = rev.Count > collector.MaxDepth;

                List<AncestryRecord> usedChain;
                if (cycleDetected)
                {
                    usedChain = new List<AncestryRecord>();
                }
                else if (nodeDepthExceeded)
                {
                    depthExceeded = true;
                    usedChain = collector.MaxDepth > 0 ? rev.Take(collector.MaxDepth).ToList() : new List<AncestryRecord>();
                }
                else
                {
                    usedChain = rev;
                }

                bool rootUnreadable = reachedRoot && !collector.Root.IsReadableForComplete;
                bool ancestorUnreadable = usedChain.Skip(reachedRoot ? 1 : 0).Any(r => !r.IsReadableForComplete);

                string completeness;
                string? reason;
                if (cycleDetected)
                {
                    completeness = "unknown";
                    reason = "cycle_detected";
                }
                else if (edgeBroken)
                {
                    completeness = usedChain.Count > 0 ? "partial" : "unknown";
                    bool hasUnverifiedEdge = binding.ParentChainBroken || rev.Any(r => !r.EdgeVerified);
                    reason = hasUnverifiedEdge ? "broken_parent_chain" : "root_not_reached";
                }
                else if (nodeDepthExceeded)
                {
                    completeness = usedChain.Count > 0 ? "partial" : "unknown";
                    reason = "ancestry_depth_budget_exceeded";
                }
                else if (rootUnreadable)
                {
                    completeness = "partial";
                    reason = "root_field_unreadable";
                }
                else if (ancestorUnreadable)
                {
                    completeness = "partial";
                    reason = "ancestor_field_unreadable";
                }
                else
                {
                    completeness = "complete";
                    reason = null;
                }

                // Dry-run byte budget calculation for any newly added ancestor records + per-node ancestry fields
                int pendingRecordBytes = 0;
                int tempNextRef = nextRef;
                var newlyNeeded = new List<AncestryRecord>();
                var plannedRefs = new List<string>(usedChain.Count);
                foreach (var rec in usedChain)
                {
                    if (rec.AssignedRef != null)
                    {
                        plannedRefs.Add(rec.AssignedRef);
                    }
                    else
                    {
                        newlyNeeded.Add(rec);
                        var provisionalRef = "a" + (tempNextRef++);
                        plannedRefs.Add(provisionalRef);
                    }
                }

                // Estimate newly serialized records accurately (assign all provisional refs first so parent_ref is populated)
                for (int i = 0; i < newlyNeeded.Count; i++)
                    newlyNeeded[i].AssignedRef = "a" + (nextRef + i);

                foreach (var rec in newlyNeeded)
                {
                    var sObj = SerializeAncestryRecord(rec);
                    pendingRecordBytes += Encoding.UTF8.GetByteCount(sObj.ToJsonString()) + 1;
                }

                foreach (var rec in newlyNeeded)
                    rec.AssignedRef = null;

                // Build per-node ancestry JSON fragment to measure its exact byte cost
                string? directParentRef = (!nodeDepthExceeded && !edgeBroken && !cycleDetected && plannedRefs.Count > 0)
                    ? plannedRefs[^1]
                    : (usedChain.Count > 0 && ReferenceEquals(usedChain[^1], binding.DirectParent) ? plannedRefs[^1] : null);

                var refsArr = new JsonArray(plannedRefs.Select(x => (JsonNode)x).ToArray());
                JsonArray? pathArr = null;
                if (completeness != "unknown")
                {
                    pathArr = new JsonArray();
                    foreach (var rec in usedChain)
                    {
                        if (rec.IsWindowRoot) continue;
                        pathArr.Add(new JsonArray(
                            rec.AutoId is null ? null : (JsonNode)rec.AutoId,
                            rec.Name is null ? null : (JsonNode)rec.Name,
                            rec.Type is null ? null : (JsonNode)rec.Type
                        ));
                    }
                }

                var nodeAncPreview = new JsonObject
                {
                    ["parent_ref"] = directParentRef,
                    ["ancestor_refs"] = refsArr.DeepClone(),
                    ["ancestor_path"] = pathArr?.DeepClone(),
                    ["ancestor_path_completeness"] = completeness,
                    ["ancestry_reason"] = reason
                };
                int nodeAncBytes = Encoding.UTF8.GetByteCount(nodeAncPreview.ToJsonString());

                if (usedBytes + pendingRecordBytes + nodeAncBytes > collector.MaxBytes)
                {
                    bytesExceeded = true;
                    binding.NodeObj["parent_ref"] = null;
                    binding.NodeObj["ancestor_refs"] = new JsonArray();
                    binding.NodeObj["ancestor_path"] = null;
                    binding.NodeObj["ancestor_path_completeness"] = "unknown";
                    binding.NodeObj["ancestry_reason"] = "ancestry_byte_budget_exceeded";
                    nodesUnknown++;
                    BumpReason("ancestry_byte_budget_exceeded");
                    continue;
                }

                // Commit newly needed records into tableNodes
                foreach (var rec in newlyNeeded)
                {
                    EnsureAssigned(rec, out int addedBytes, out var serialized);
                    if (serialized != null)
                    {
                        tableNodes.Add(serialized);
                        usedBytes += addedBytes;
                        if (rec.FilteredOut) filteredAncestors++;
                        if (rec.NameStatus == "ok" && rec.Name == "") unnamedAncestors++;
                        if (rec.IsOffscreen == true) offscreenAncestors++;
                    }
                }
                usedBytes += nodeAncBytes;

                binding.NodeObj["parent_ref"] = directParentRef;
                binding.NodeObj["ancestor_refs"] = refsArr;
                binding.NodeObj["ancestor_path"] = pathArr;
                binding.NodeObj["ancestor_path_completeness"] = completeness;
                binding.NodeObj["ancestry_reason"] = reason;

                if (completeness == "complete") nodesComplete++;
                else if (completeness == "partial") nodesPartial++;
                else nodesUnknown++;
                if (reason != null) BumpReason(reason);
            }

            collector.Timer.Stop();
            long ancestryElapsedMs = collector.Timer.ElapsedMilliseconds;

            var reasonsObj = new JsonObject();
            foreach (var kv in reasonCounts.OrderBy(k => k.Key, StringComparer.Ordinal))
                reasonsObj[kv.Key] = kv.Value;

            var budgetObj = new JsonObject
            {
                ["max_depth"] = collector.MaxDepth,
                ["max_bytes"] = collector.MaxBytes,
                ["depth_exceeded"] = depthExceeded,
                ["bytes_exceeded"] = bytesExceeded,
                ["ancestry_json_bytes"] = 0,
                ["ancestry_elapsed_ms"] = ancestryElapsedMs
            };

            var countsObj = new JsonObject
            {
                ["ancestor_records"] = tableNodes.Count,
                ["filtered_ancestors"] = filteredAncestors,
                ["unnamed_ancestors"] = unnamedAncestors,
                ["offscreen_ancestors"] = offscreenAncestors,
                ["nodes_complete"] = nodesComplete,
                ["nodes_partial"] = nodesPartial,
                ["nodes_unknown"] = nodesUnknown,
                ["reasons"] = reasonsObj
            };

            var ancestryObj = new JsonObject
            {
                ["schema_version"] = AncestrySchemaVersion,
                ["capture_id"] = captureId,
                ["snapshot_generation"] = generation,
                ["collector_instance_id"] = collectorInstanceId,
                ["root_ref"] = collector.Root.AssignedRef,
                ["traversal"] = traversal,
                ["budget"] = budgetObj,
                ["counts"] = countsObj,
                ["nodes"] = tableNodes
            };

            // Converge exact UTF-8 byte count of ancestryObj (2 passes max)
            int exactAncestryBytes = Encoding.UTF8.GetByteCount(ancestryObj.ToJsonString());
            budgetObj["ancestry_json_bytes"] = exactAncestryBytes;
            exactAncestryBytes = Encoding.UTF8.GetByteCount(ancestryObj.ToJsonString());
            budgetObj["ancestry_json_bytes"] = exactAncestryBytes;

            var summaryCounts = new JsonObject
            {
                ["ancestry_records"] = tableNodes.Count,
                ["ancestry_complete"] = nodesComplete,
                ["ancestry_partial"] = nodesPartial,
                ["ancestry_unknown"] = nodesUnknown,
                ["ancestry_json_bytes"] = exactAncestryBytes,
                ["ancestry_elapsed_ms"] = ancestryElapsedMs
            };

            return (ancestryObj, summaryCounts, depthExceeded, bytesExceeded);
        }
        finally
        {
            if (collector.Timer.IsRunning) collector.Timer.Stop();
        }
    }
}
