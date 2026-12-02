using System.Globalization;
using System.Text.Json.Nodes;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;

namespace OrcaUia;

public partial class Engine
{
    internal const string PathSelectorSchemaVersion = "uia-path-selector-v1";
    internal const int DefaultPathMaxDepth = 64;
    internal const int MinPathMaxDepth = 0;
    internal const int MaxPathMaxDepth = 256;
    internal const int DefaultPathMaxNodes = 2000;
    internal const int MinPathMaxNodes = 1;
    internal const int MaxPathMaxNodes = 10000;

    static readonly HashSet<string> AllowedPathKeys = new(StringComparer.Ordinal)
    {
        "segments",
        "target",
        "completeness",
        "snapshot_generation",
        "collector_instance_id",
        "window_hwnd",
        "window_hwnd_dec",
        "capture_id",
        "max_depth",
        "max_nodes"
    };

    static readonly HashSet<string> AllowedPathTargetKeys = new(StringComparer.Ordinal)
    {
        "type",
        "name",
        "automation_id",
        "aid"
    };

    static readonly string[] OrdinarySelectorKeys =
    [
        "type", "name", "name_contains", "aid", "automation_id", "anchor", "index"
    ];

    sealed record PathSegmentSpec(string? AutoId, string Name, ControlType Type, string RawType);

    sealed record PathTargetSpec(ControlType Type, string RawType, string? Name, string? AutoId);

    sealed record ParsedPathSpec(
        List<PathSegmentSpec> Segments,
        PathTargetSpec Target,
        long SnapshotGeneration,
        string? CollectorInstanceId,
        long? WindowHwndDec,
        string? CaptureId,
        int MaxDepth,
        int MaxNodes,
        JsonArray RequestedSegmentsJson);

    ToolError PathError(
        string code,
        string message,
        string? hint,
        int? candidateCount,
        string matchBasis,
        string reason,
        JsonObject? extra = null)
    {
        var failureExtra = new JsonObject
        {
            ["reason"] = reason,
            ["path_schema_version"] = PathSelectorSchemaVersion
        };
        if (extra != null)
        {
            foreach (var kv in extra)
            {
                if (!failureExtra.ContainsKey(kv.Key))
                    failureExtra[kv.Key] = kv.Value?.DeepClone();
            }
        }
        return ResolutionError(code, message, hint, candidateCount, matchBasis, failureExtra);
    }

    static bool TryParseHwndValue(JsonNode? node, out long hwndDec)
    {
        hwndDec = 0;
        if (node == null) return false;
        if (node is JsonValue jv)
        {
            if (jv.TryGetValue<long>(out long num))
            {
                if (num <= 0) return false;
                hwndDec = num;
                return true;
            }
            if (jv.TryGetValue<string>(out string? str) && !string.IsNullOrWhiteSpace(str))
            {
                var t = str.Trim();
                if (t.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                {
                    if (long.TryParse(t[2..], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out long hexVal) && hexVal > 0)
                    {
                        hwndDec = hexVal;
                        return true;
                    }
                    return false;
                }
                if (long.TryParse(t, NumberStyles.Integer, CultureInfo.InvariantCulture, out long decVal) && decVal > 0)
                {
                    hwndDec = decVal;
                    return true;
                }
            }
        }
        return false;
    }

    static bool TryParseStrictInt(JsonNode? node, out int val)
    {
        val = 0;
        if (node is not JsonValue jv) return false;
        if (jv.TryGetValue<int>(out int i))
        {
            val = i;
            return true;
        }
        if (jv.TryGetValue<long>(out long l) && l >= int.MinValue && l <= int.MaxValue)
        {
            val = (int)l;
            return true;
        }
        return false;
    }

    static bool TryParseStrictLong(JsonNode? node, out long val)
    {
        val = 0;
        if (node is not JsonValue jv) return false;
        if (jv.TryGetValue<long>(out long l))
        {
            val = l;
            return true;
        }
        if (jv.TryGetValue<int>(out int i))
        {
            val = i;
            return true;
        }
        return false;
    }

    static bool TryReadStringValue(JsonNode? node, out string? val)
    {
        val = null;
        if (node == null) return true;
        if (node is JsonValue jv && jv.GetValueKind() == System.Text.Json.JsonValueKind.String && jv.TryGetValue<string>(out var s))
        {
            val = s;
            return true;
        }
        return false;
    }

    static bool TryParseControlTypeStrict(string? raw, out ControlType ct)
    {
        ct = ControlType.Unknown;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var trimmed = raw.Trim();
        if (string.Equals(trimmed, "Unknown", StringComparison.OrdinalIgnoreCase) || trimmed == "?")
            return false;
        return Enum.TryParse<ControlType>(trimmed, true, out ct) && ct != ControlType.Unknown;
    }

    void ValidateNoPathMixing(JsonObject a, JsonObject? targetObj, bool topHasPath, bool targetHasPath)
    {
        if (topHasPath && targetHasPath)
            throw PathError("BAD_ARGS",
                "Cannot supply path in both top-level arguments and target.",
                "Pass path either at top-level or inside target, not both.",
                null, "path_selector:validation", "duplicate_path_argument");

        if (topHasPath && a.ContainsKey("target") && a["target"] is not null)
            throw PathError("BAD_ARGS",
                "Cannot mix top-level path with a sibling target selector object.",
                "Put the target filter inside path.target, or pass target: { path: { ... } } alone.",
                null, "path_selector:validation", "mixed_path_and_target");

        if ((a.ContainsKey("id") && a["id"] is not null) || (targetObj != null && targetObj.ContainsKey("id") && targetObj["id"] is not null))
            throw PathError("BAD_ARGS",
                "Cannot mix path selector with snapshot id.",
                "Address the element using either path alone or snapshot id alone.",
                null, "path_selector:validation", "mixed_path_and_id");

        var mixedKeys = new List<string>();
        foreach (var key in OrdinarySelectorKeys)
        {
            if (a.ContainsKey(key) && a[key] is not null) mixedKeys.Add(key);
            if (targetObj != null && targetObj.ContainsKey(key) && targetObj[key] is not null)
                mixedKeys.Add("target." + key);
        }
        if (mixedKeys.Count > 0)
            throw PathError("BAD_ARGS",
                $"Cannot mix path selector with ordinary selector fields: {string.Join(", ", mixedKeys)}.",
                "Specify target attributes strictly inside path.target and omit ordinary selector fields (type/name/name_contains/aid/automation_id/anchor/index).",
                null, "path_selector:validation", "mixed_path_and_selector",
                new JsonObject { ["conflicting_keys"] = new JsonArray(mixedKeys.Select(k => (JsonNode)k).ToArray()) });
    }

    ParsedPathSpec ParseAndValidatePathSpec(JsonObject a, JsonNode? pathNode, string pathPrefix = "path")
    {
        if (pathNode is not JsonObject pathObj)
            throw PathError("BAD_ARGS",
                $"Invalid parameter '{pathPrefix}': expected object, got {DescribeJsonType(pathNode)}.",
                "Pass path as { segments, target, completeness: \"complete\", snapshot_generation, ... }.",
                null, "path_selector:validation", "path_not_object");

        var unknownKeys = pathObj.Select(kv => kv.Key).Where(k => !AllowedPathKeys.Contains(k)).ToList();
        if (unknownKeys.Count > 0)
        {
            var unknownPaths = unknownKeys.Select(k => FormatFieldPath(pathPrefix, k)).ToList();
            var allowedList = string.Join(", ", AllowedPathKeys.OrderBy(k => k, StringComparer.Ordinal));
            throw PathError("BAD_ARGS",
                $"Unknown parameter(s) in {pathPrefix}: {string.Join(", ", unknownPaths)}. Allowed keys for {pathPrefix}: {allowedList}.",
                $"Remove unsupported keys ({string.Join(", ", unknownPaths)}) and use only allowed {pathPrefix} keys: {allowedList}.",
                null, "path_selector:validation", "unknown_path_keys",
                new JsonObject { ["unknown_keys"] = new JsonArray(unknownKeys.Select(k => (JsonNode)k).ToArray()) });
        }

        // Completeness MUST be explicitly "complete"
        if (!pathObj.ContainsKey("completeness") || pathObj["completeness"] is null)
            throw PathError("PATH_INCOMPLETE",
                "The path selector is missing the required completeness=\"complete\" declaration.",
                "Only complete window-rooted ancestor paths from app_snapshot(include_ancestry=true) with completeness=\"complete\" are accepted.",
                null, "path_selector:completeness", "missing_completeness");

        if (!TryReadStringValue(pathObj["completeness"], out var completeness)
            || !string.Equals(completeness, "complete", StringComparison.Ordinal))
            throw PathError("PATH_INCOMPLETE",
                $"Path selector completeness '{pathObj["completeness"]?.ToJsonString()}' is not \"complete\"; partial or unknown chains are rejected.",
                "Re-capture with app_snapshot(include_ancestry=true) and only pass nodes whose ancestor_path_completeness is \"complete\".",
                null, "path_selector:completeness", "completeness_not_complete",
                new JsonObject { ["received_completeness"] = pathObj["completeness"]?.DeepClone() });

        // Segments MUST be a JSON array of 3-tuples [aid|null, name, control_type]
        if (!pathObj.ContainsKey("segments") || pathObj["segments"] is not JsonArray segArr)
            throw PathError("PATH_INCOMPLETE",
                "The path selector is missing a valid segments array.",
                "Pass segments as an array of [automation_id_or_null, name, control_type] tuples (empty [] for depth-0 window children).",
                null, "path_selector:completeness", "missing_or_invalid_segments");

        var parsedSegments = new List<PathSegmentSpec>(segArr.Count);
        var requestedSegmentsJson = new JsonArray();
        for (int i = 0; i < segArr.Count; i++)
        {
            if (segArr[i] is not JsonArray tuple || tuple.Count != 3)
                throw PathError("PATH_INCOMPLETE",
                    $"Path segment at depth {i} must be a 3-element tuple [automation_id, name, control_type].",
                    "Use exact ancestor_path tuples emitted by app_snapshot(include_ancestry=true).",
                    null, "path_selector:completeness", "invalid_segment_tuple",
                    new JsonObject { ["segment_index"] = i });

            // index 0: automation_id (null or string)
            if (!TryReadStringValue(tuple[0], out var segAidRaw))
                throw PathError("PATH_INCOMPLETE",
                    $"Path segment at depth {i} has non-string automation_id.",
                    "Use null or a string for segment[0] (automation_id).",
                    null, "path_selector:completeness", "invalid_segment_automation_id",
                    new JsonObject { ["segment_index"] = i });
            string? segAid = string.IsNullOrEmpty(segAidRaw) ? null : segAidRaw;

            // index 1: name (MUST be a non-null string; "" is valid confirmed unnamed, null is unreadable/incomplete)
            if (tuple[1] is null || !TryReadStringValue(tuple[1], out var segName) || segName is null)
                throw PathError("PATH_INCOMPLETE",
                    $"Path segment at depth {i} has a missing or unreadable name (null); partial/unreadable ancestor chains are rejected.",
                    "Ensure every ancestor segment has a readable string name (\"\" is allowed for confirmed unnamed containers, null is not).",
                    null, "path_selector:completeness", "unreadable_segment_name",
                    new JsonObject { ["segment_index"] = i });

            // index 2: control_type (MUST be a valid non-Unknown ControlType)
            if (tuple[2] is null || !TryReadStringValue(tuple[2], out var segTypeRaw) || !TryParseControlTypeStrict(segTypeRaw, out var segCt))
                throw PathError("PATH_INCOMPLETE",
                    $"Path segment at depth {i} has a missing or invalid control_type '{tuple[2]?.ToJsonString()}'.",
                    "Every ancestor segment must carry a readable UIA ControlType (not null, empty, ?, or Unknown).",
                    null, "path_selector:completeness", "invalid_segment_control_type",
                    new JsonObject { ["segment_index"] = i });

            parsedSegments.Add(new PathSegmentSpec(segAid, segName, segCt, segCt.ToString()));
            requestedSegmentsJson.Add(new JsonArray(
                segAid is null ? null : (JsonNode)segAid,
                (JsonNode)segName,
                (JsonNode)segCt.ToString()
            ));
        }

        // Target MUST be a JSON object with a valid ControlType
        if (!pathObj.ContainsKey("target") || pathObj["target"] is not JsonObject targetObj)
            throw PathError("PATH_INCOMPLETE",
                "The path selector is missing the required target object.",
                "Pass path.target with at least { type: \"<ControlType>\" } and optional name / automation_id.",
                null, "path_selector:completeness", "missing_target");

        var pathTargetPrefix = FormatFieldPath(pathPrefix, "target");
        var unknownTargetKeys = targetObj.Select(kv => kv.Key).Where(k => !AllowedPathTargetKeys.Contains(k)).ToList();
        if (unknownTargetKeys.Count > 0)
        {
            var unknownPaths = unknownTargetKeys.Select(k => FormatFieldPath(pathTargetPrefix, k)).ToList();
            var allowedList = string.Join(", ", AllowedPathTargetKeys.OrderBy(k => k, StringComparer.Ordinal));
            throw PathError("BAD_ARGS",
                $"Unknown parameter(s) in {pathTargetPrefix}: {string.Join(", ", unknownPaths)}. Allowed keys for {pathTargetPrefix}: {allowedList}.",
                $"Remove unsupported keys ({string.Join(", ", unknownPaths)}) and use only allowed {pathTargetPrefix} keys: {allowedList}.",
                null, "path_selector:validation", "unknown_target_keys",
                new JsonObject { ["unknown_keys"] = new JsonArray(unknownTargetKeys.Select(k => (JsonNode)k).ToArray()) });
        }

        if (!targetObj.ContainsKey("type") || targetObj["type"] is null)
            throw PathError("PATH_INCOMPLETE",
                "path.target is missing the required type field.",
                "Specify a valid UIA ControlType in path.target.type (e.g. Button, ListItem, Edit).",
                null, "path_selector:completeness", "missing_target_type");

        if (!TryReadStringValue(targetObj["type"], out var targetTypeRaw))
            throw PathError("BAD_ARGS",
                $"Invalid parameter '{pathPrefix}.target.type': expected string, got {DescribeJsonType(targetObj["type"])}.",
                "Use a valid ControlType string such as Button, Edit, CheckBox, ListItem, TabItem, or Hyperlink.",
                null, "path_selector:validation", "invalid_target_type");

        if (!TryParseControlTypeStrict(targetTypeRaw, out var targetCt))
            throw PathError("BAD_ARGS",
                $"{pathPrefix}.target.type '{targetObj["type"]?.ToJsonString()}' is not a valid UIA ControlType.",
                "Use a valid ControlType such as Button, Edit, CheckBox, ListItem, TabItem, or Hyperlink.",
                null, "path_selector:validation", "invalid_target_type");

        string? targetName = null;
        if (targetObj.ContainsKey("name") && targetObj["name"] is not null)
        {
            if (!TryReadStringValue(targetObj["name"], out targetName))
                throw PathError("BAD_ARGS",
                    $"Invalid parameter '{pathPrefix}.target.name': expected string, got {DescribeJsonType(targetObj["name"])}.",
                    "Pass an exact string in path.target.name, or omit it.",
                    null, "path_selector:validation", "invalid_target_name");
        }

        string? targetAid = null;
        bool hasAutoId = targetObj.ContainsKey("automation_id") && targetObj["automation_id"] is not null;
        bool hasAid = targetObj.ContainsKey("aid") && targetObj["aid"] is not null;
        string? autoIdVal = null;
        string? aidVal = null;
        if (hasAutoId && !TryReadStringValue(targetObj["automation_id"], out autoIdVal))
            throw PathError("BAD_ARGS", $"Invalid parameter '{pathPrefix}.target.automation_id': expected string, got {DescribeJsonType(targetObj["automation_id"])}.", "Pass a string or null for automation_id.", null, "path_selector:validation", "invalid_target_automation_id");
        if (hasAid && !TryReadStringValue(targetObj["aid"], out aidVal))
            throw PathError("BAD_ARGS", $"Invalid parameter '{pathPrefix}.target.aid': expected string, got {DescribeJsonType(targetObj["aid"])}.", "Pass a string or null for aid.", null, "path_selector:validation", "invalid_target_aid");
        if (hasAutoId && hasAid && !string.Equals(autoIdVal, aidVal, StringComparison.Ordinal))
            throw PathError("BAD_ARGS", "Conflicting path.target.automation_id and path.target.aid values.", "Supply only automation_id (or matching values).", null, "path_selector:validation", "conflicting_target_aid");
        var chosenAid = autoIdVal ?? aidVal;
        if (!string.IsNullOrEmpty(chosenAid)) targetAid = chosenAid;

        // Generation validation (required inside path)
        if (!pathObj.ContainsKey("snapshot_generation") || pathObj["snapshot_generation"] is null)
            throw PathError("STALE_ID",
                "The path selector is missing required snapshot_generation.",
                "Capture a fresh app_snapshot(include_ancestry=true) and pass its snapshot_generation in path.snapshot_generation.",
                null, "path_selector:generation", "missing_snapshot_generation");

        if (!TryParseStrictLong(pathObj["snapshot_generation"], out long pathGen) || pathGen <= 0)
            throw PathError("STALE_ID",
                $"Invalid path.snapshot_generation '{pathObj["snapshot_generation"]?.ToJsonString()}'.",
                "Pass a positive integer snapshot_generation from the active window's latest snapshot.",
                null, "path_selector:generation", "invalid_snapshot_generation");

        // Optional collector_instance_id
        string? reqInstanceId = null;
        if (pathObj.ContainsKey("collector_instance_id") && pathObj["collector_instance_id"] is not null)
        {
            if (!TryReadStringValue(pathObj["collector_instance_id"], out reqInstanceId) || string.IsNullOrWhiteSpace(reqInstanceId))
                throw PathError("STALE_ID",
                    "path.collector_instance_id must be a non-empty string when provided.",
                    "Pass collector.instance_id from the active collector instance.",
                    null, "path_selector:generation", "invalid_collector_instance_id");
        }

        // Check if top-level generation/instance args conflict with path
        string[] genKeys = ["generation", "snapshot_generation", "snapshot"];
        string[] instKeys = ["collector_instance_id", "instance_id"];
        bool topGenOk = TryReadLongArg(a, genKeys, out bool topGenPresent, out long? topGenVal);
        if (topGenPresent && (!topGenOk || topGenVal is null or <= 0 || topGenVal.Value != pathGen))
            throw PathError("STALE_ID",
                $"Conflicting top-level snapshot generation and path.snapshot_generation ({pathGen}).",
                "Pass snapshot_generation consistently or only inside path.",
                null, "path_selector:generation", "conflicting_generation");
        bool topInstOk = TryReadStringArg(a, instKeys, out bool topInstPresent, out string? topInstVal);
        if (topInstPresent)
        {
            if (!topInstOk || string.IsNullOrWhiteSpace(topInstVal))
                throw PathError("STALE_ID", "Invalid top-level collector_instance_id.", "Pass a valid collector_instance_id.", null, "path_selector:generation", "invalid_collector_instance_id");
            if (reqInstanceId != null && !string.Equals(reqInstanceId, topInstVal, StringComparison.Ordinal))
                throw PathError("STALE_ID", "Conflicting top-level collector_instance_id and path.collector_instance_id.", "Pass collector_instance_id consistently or only inside path.", null, "path_selector:generation", "conflicting_collector_instance_id");
            reqInstanceId ??= topInstVal;
        }

        // Optional window_hwnd / window_hwnd_dec
        long? reqHwnd = null;
        if (pathObj.ContainsKey("window_hwnd") && pathObj["window_hwnd"] is not null)
        {
            if (!TryParseHwndValue(pathObj["window_hwnd"], out long h))
                throw PathError("BAD_ARGS",
                    $"Invalid path.window_hwnd '{pathObj["window_hwnd"]?.ToJsonString()}'.",
                    "Pass window_hwnd as a hex string (e.g. \"0x1A2B3C\") or positive integer HWND.",
                    null, "path_selector:validation", "invalid_window_hwnd");
            reqHwnd = h;
        }
        if (pathObj.ContainsKey("window_hwnd_dec") && pathObj["window_hwnd_dec"] is not null)
        {
            if (!TryParseHwndValue(pathObj["window_hwnd_dec"], out long hDec))
                throw PathError("BAD_ARGS",
                    $"Invalid path.window_hwnd_dec '{pathObj["window_hwnd_dec"]?.ToJsonString()}'.",
                    "Pass window_hwnd_dec as a positive integer HWND.",
                    null, "path_selector:validation", "invalid_window_hwnd_dec");
            if (reqHwnd.HasValue && reqHwnd.Value != hDec)
                throw PathError("BAD_ARGS",
                    $"Conflicting path.window_hwnd (0x{reqHwnd.Value:X}) and path.window_hwnd_dec (0x{hDec:X}).",
                    "Provide matching window_hwnd and window_hwnd_dec, or omit one.",
                    null, "path_selector:validation", "conflicting_window_hwnd");
            reqHwnd = hDec;
        }

        // Optional capture_id
        string? captureId = null;
        if (pathObj.ContainsKey("capture_id") && pathObj["capture_id"] is not null)
        {
            if (!TryReadStringValue(pathObj["capture_id"], out captureId) || string.IsNullOrWhiteSpace(captureId))
                throw PathError("BAD_ARGS",
                    $"Invalid parameter '{pathPrefix}.capture_id': expected non-empty string, got {DescribeJsonType(pathObj["capture_id"])}.",
                    "Pass capture.capture_id from app_snapshot or omit capture_id.",
                    null, "path_selector:validation", "invalid_capture_id");
        }

        // Optional budgets: max_depth, max_nodes
        int maxDepth = DefaultPathMaxDepth;
        if (pathObj.ContainsKey("max_depth") && pathObj["max_depth"] is not null)
        {
            if (!TryParseStrictInt(pathObj["max_depth"], out maxDepth) || maxDepth < MinPathMaxDepth || maxDepth > MaxPathMaxDepth)
                throw PathError("BAD_ARGS",
                    $"Invalid parameter '{pathPrefix}.max_depth': expected integer in range {MinPathMaxDepth}..{MaxPathMaxDepth}, got {DescribeJsonType(pathObj["max_depth"])}.",
                    $"Set path.max_depth to an integer in {MinPathMaxDepth}..{MaxPathMaxDepth}.",
                    null, "path_selector:validation", "invalid_max_depth");
        }

        int maxNodes = DefaultPathMaxNodes;
        if (pathObj.ContainsKey("max_nodes") && pathObj["max_nodes"] is not null)
        {
            if (!TryParseStrictInt(pathObj["max_nodes"], out maxNodes) || maxNodes < MinPathMaxNodes || maxNodes > MaxPathMaxNodes)
                throw PathError("BAD_ARGS",
                    $"Invalid parameter '{pathPrefix}.max_nodes': expected integer in range {MinPathMaxNodes}..{MaxPathMaxNodes}, got {DescribeJsonType(pathObj["max_nodes"])}.",
                    $"Set path.max_nodes to an integer in {MinPathMaxNodes}..{MaxPathMaxNodes}.",
                    null, "path_selector:validation", "invalid_max_nodes");
        }

        return new ParsedPathSpec(
            parsedSegments,
            new PathTargetSpec(targetCt, targetCt.ToString(), targetName, targetAid),
            pathGen,
            reqInstanceId,
            reqHwnd,
            captureId,
            maxDepth,
            maxNodes,
            requestedSegmentsJson);
    }

    (AutomationElement El, ResolveMeta Meta) ResolvePathWithMeta(JsonObject a, JsonNode? pathNode, string pathPrefix = "path")
    {
        var spec = ParseAndValidatePathSpec(a, pathNode, pathPrefix);

        // Must be attached to a window
        var rootWin = Win();

        // Validate collector instance & snapshot generation BEFORE touching live UIA tree
        long currentGen;
        long expectedAttachedHwnd;
        lock (snapshotCtxGate)
        {
            currentGen = snapshotGeneration;
            expectedAttachedHwnd = currentWinHwnd;
        }

        if (spec.CollectorInstanceId != null && !string.Equals(spec.CollectorInstanceId, collectorInstanceId, StringComparison.Ordinal))
            throw PathError("STALE_ID",
                $"path.collector_instance_id '{spec.CollectorInstanceId}' does not match active collector instance '{collectorInstanceId}'.",
                "Re-capture with app_snapshot(include_ancestry=true) on the active collector instance.",
                null, "path_selector:generation", "collector_instance_mismatch",
                new JsonObject
                {
                    ["requested_collector_instance_id"] = spec.CollectorInstanceId,
                    ["active_collector_instance_id"] = collectorInstanceId
                });

        if (currentGen <= 0 || spec.SnapshotGeneration != currentGen)
            throw PathError("STALE_ID",
                $"path.snapshot_generation {spec.SnapshotGeneration} is stale (current generation is {currentGen}).",
                "Call app_snapshot(include_ancestry=true) to refresh the generation and verify the live path before acting.",
                null, "path_selector:generation", "stale_snapshot_generation",
                new JsonObject
                {
                    ["requested_generation"] = spec.SnapshotGeneration,
                    ["current_generation"] = currentGen
                });

        // Re-verify live attached window (hwnd, pid, Win32 IsWindow & owner PID)
        long liveHwnd;
        int livePid;
        try
        {
            liveHwnd = rootWin.Properties.NativeWindowHandle.ValueOrDefault;
            livePid = rootWin.Properties.ProcessId.ValueOrDefault;
        }
        catch (Exception ex)
        {
            throw PathError("PATH_UNREADABLE_EDGE",
                $"Could not read live window identity before path traversal: {ex.Message}",
                "Re-attach to the target window with app_attach and take a fresh app_snapshot(include_ancestry=true).",
                null, "path_selector:window_verification", "window_root_unreadable");
        }

        bool win32Alive = liveHwnd != 0 && IsWindow(new IntPtr(liveHwnd));
        uint win32Pid = 0;
        if (win32Alive) GetWindowThreadProcessId(new IntPtr(liveHwnd), out win32Pid);

        if (!win32Alive || livePid <= 0 || win32Pid == 0 || (int)win32Pid != livePid)
            throw PathError("WINDOW_MISMATCH",
                $"Attached window handle 0x{liveHwnd:X} (pid {livePid}) is no longer valid or its process ownership changed.",
                "Re-attach to the active target window with app_attach and call app_snapshot(include_ancestry=true).",
                null, "path_selector:window_verification", "attached_window_invalid",
                new JsonObject
                {
                    ["live_window_hwnd"] = "0x" + new IntPtr(liveHwnd).ToString("X"),
                    ["live_window_hwnd_dec"] = liveHwnd,
                    ["live_window_pid"] = livePid,
                    ["win32_is_window"] = win32Alive,
                    ["win32_pid"] = (int)win32Pid
                });

        if (expectedAttachedHwnd != 0 && liveHwnd != expectedAttachedHwnd)
            throw PathError("WINDOW_MISMATCH",
                $"Live attached window HWND 0x{liveHwnd:X} differs from tracked HWND 0x{expectedAttachedHwnd:X}.",
                "Re-attach to the target window with app_attach and take a fresh snapshot.",
                null, "path_selector:window_verification", "attached_hwnd_changed",
                new JsonObject
                {
                    ["expected_window_hwnd"] = "0x" + new IntPtr(expectedAttachedHwnd).ToString("X"),
                    ["actual_window_hwnd"] = "0x" + new IntPtr(liveHwnd).ToString("X")
                });

        if (attachedIdentity != null
            && ((attachedIdentity.hwnd != 0 && liveHwnd != attachedIdentity.hwnd)
                || (attachedIdentity.pid > 0 && livePid != attachedIdentity.pid)))
            throw PathError("WINDOW_MISMATCH",
                $"Live window (0x{liveHwnd:X}, pid {livePid}) does not match attached identity (0x{attachedIdentity.hwnd:X}, pid {attachedIdentity.pid}).",
                "Re-attach to the intended window and refresh the snapshot.",
                null, "path_selector:window_verification", "attached_identity_mismatch",
                new JsonObject
                {
                    ["expected_window_hwnd"] = "0x" + new IntPtr(attachedIdentity.hwnd).ToString("X"),
                    ["actual_window_hwnd"] = "0x" + new IntPtr(liveHwnd).ToString("X"),
                    ["expected_window_pid"] = attachedIdentity.pid,
                    ["actual_window_pid"] = livePid
                });

        if (spec.WindowHwndDec.HasValue && spec.WindowHwndDec.Value != liveHwnd)
            throw PathError("WINDOW_MISMATCH",
                $"path.window_hwnd 0x{spec.WindowHwndDec.Value:X} does not match currently attached window 0x{liveHwnd:X}.",
                "Path selectors are strictly scoped to the currently attached window; attach to the target window and refresh the snapshot.",
                null, "path_selector:window_verification", "window_hwnd_mismatch",
                new JsonObject
                {
                    ["requested_window_hwnd"] = "0x" + new IntPtr(spec.WindowHwndDec.Value).ToString("X"),
                    ["requested_window_hwnd_dec"] = spec.WindowHwndDec.Value,
                    ["actual_window_hwnd"] = "0x" + new IntPtr(liveHwnd).ToString("X"),
                    ["actual_window_hwnd_dec"] = liveHwnd
                });

        // Depth budget check (segments.Count is target depth; direct child of window root is depth 0)
        if (spec.Segments.Count > spec.MaxDepth)
            throw PathError("PATH_BUDGET_EXCEEDED",
                $"Path depth {spec.Segments.Count} exceeds path.max_depth budget {spec.MaxDepth}.",
                $"Increase path.max_depth (up to {MaxPathMaxDepth}) or confirm the path depth from app_snapshot(include_ancestry=true).",
                null, "path_selector:budget", "max_depth_exceeded",
                new JsonObject
                {
                    ["path_depth"] = spec.Segments.Count,
                    ["max_depth"] = spec.MaxDepth,
                    ["visited_nodes"] = 0,
                    ["max_nodes"] = spec.MaxNodes
                });

        // Build canonical match_basis string
        var targetBasisParts = new List<string> { "type" };
        if (spec.Target.Name != null) targetBasisParts.Add("name");
        if (spec.Target.AutoId != null) targetBasisParts.Add("automation_id");
        string matchBasis = spec.Segments.Count > 0
            ? $"path:segments({spec.Segments.Count})+target({string.Join("+", targetBasisParts)})"
            : $"path:root_direct+target({string.Join("+", targetBasisParts)})";

        string? injectUnreadableAid = Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_PATH_UNREADABLE_EDGE_AID");

        int visitedNodes = 0;
        int matchedPrefixDepth = 0;
        var frontier = new List<(AutomationElement El, List<JsonArray> MatchedPath)>
        {
            (rootWin, new List<JsonArray>())
        };

        // Level-by-level ancestor traversal strictly via FindAllChildren (NEVER FindAllDescendants)
        for (int depth = 0; depth < spec.Segments.Count; depth++)
        {
            var seg = spec.Segments[depth];
            var nextFrontier = new List<(AutomationElement El, List<JsonArray> MatchedPath)>();

            foreach (var (parentEl, matchedPath) in frontier)
            {
                using (NewCache(TreeScope.Element).Activate())
                {
                    AutomationElement[] children;
                    try
                    {
                        children = parentEl.FindAllChildren();
                    }
                    catch (Exception ex)
                    {
                        throw PathError("PATH_UNREADABLE_EDGE",
                            $"Live UIA FindAllChildren failed at depth {depth}: {ex.Message}",
                            "Re-snapshot the window with app_snapshot(include_ancestry=true) to verify the live tree is readable.",
                            null, matchBasis, "children_enumeration_failed",
                            new JsonObject
                            {
                                ["failed_depth"] = depth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes
                            });
                    }

                    foreach (var child in children)
                    {
                        visitedNodes++;
                        if (visitedNodes > spec.MaxNodes)
                            throw PathError("PATH_BUDGET_EXCEEDED",
                                $"Live path traversal visited more than path.max_nodes ({spec.MaxNodes}) nodes at depth {depth}.",
                                $"Increase path.max_nodes (up to {MaxPathMaxNodes}) or check whether the container has an unexpectedly wide child list.",
                                null, matchBasis, "max_nodes_exceeded",
                                new JsonObject
                                {
                                    ["failed_depth"] = depth,
                                    ["matched_prefix_depth"] = matchedPrefixDepth,
                                    ["visited_nodes"] = visitedNodes,
                                    ["max_nodes"] = spec.MaxNodes
                                });

                        ControlType ct = ControlType.Unknown;
                        bool typeFailed = false;
                        try { ct = child.Properties.ControlType.ValueOrDefault; }
                        catch { typeFailed = true; }

                        if (typeFailed)
                            throw PathError("PATH_UNREADABLE_EDGE",
                                $"Encountered unreadable ControlType on live child edge at depth {depth}.",
                                "Cannot verify path uniqueness across unreadable live edges; re-snapshot the window and retry.",
                                null, matchBasis, "child_control_type_unreadable",
                                new JsonObject
                                {
                                    ["failed_depth"] = depth,
                                    ["matched_prefix_depth"] = matchedPrefixDepth,
                                    ["visited_nodes"] = visitedNodes
                                });

                        string? rawAid = null;
                        bool aidFailed = false;
                        try { rawAid = child.Properties.AutomationId.ValueOrDefault; }
                        catch { aidFailed = true; }

                        if (!string.IsNullOrEmpty(injectUnreadableAid)
                            && !aidFailed
                            && string.Equals(rawAid, injectUnreadableAid, StringComparison.Ordinal))
                        {
                            throw PathError("PATH_UNREADABLE_EDGE",
                                $"Simulated unreadable live edge at depth {depth} for AutomationId '{rawAid}'.",
                                "Cannot traverse unreadable live UIA edge; re-snapshot with app_snapshot(include_ancestry=true).",
                                null, matchBasis, "injected_unreadable_edge",
                                new JsonObject
                                {
                                    ["failed_depth"] = depth,
                                    ["matched_prefix_depth"] = matchedPrefixDepth,
                                    ["visited_nodes"] = visitedNodes,
                                    ["injected_aid"] = rawAid
                                });
                        }

                        if (ct != seg.Type) continue;

                        if (aidFailed)
                            throw PathError("PATH_UNREADABLE_EDGE",
                                $"Encountered unreadable AutomationId on matching {ct} child at depth {depth}.",
                                "Cannot verify segment identity across unreadable AutomationId; re-snapshot and retry.",
                                null, matchBasis, "child_automation_id_unreadable",
                                new JsonObject
                                {
                                    ["failed_depth"] = depth,
                                    ["matched_prefix_depth"] = matchedPrefixDepth,
                                    ["visited_nodes"] = visitedNodes
                                });

                        string? rawName = null;
                        bool nameFailed = false;
                        try { rawName = child.Properties.Name.ValueOrDefault; }
                        catch { nameFailed = true; }

                        if (nameFailed)
                            throw PathError("PATH_UNREADABLE_EDGE",
                                $"Encountered unreadable Name on matching {ct} child at depth {depth}.",
                                "Cannot verify segment identity across unreadable Name; re-snapshot and retry.",
                                null, matchBasis, "child_name_unreadable",
                                new JsonObject
                                {
                                    ["failed_depth"] = depth,
                                    ["matched_prefix_depth"] = matchedPrefixDepth,
                                    ["visited_nodes"] = visitedNodes
                                });

                        string liveName = rawName ?? "";
                        string? liveAid = string.IsNullOrEmpty(rawAid) ? null : rawAid;

                        if (!string.Equals(liveName, seg.Name, StringComparison.Ordinal)) continue;
                        if (seg.AutoId != null && !string.Equals(liveAid, seg.AutoId, StringComparison.Ordinal)) continue;

                        var nextPath = new List<JsonArray>(matchedPath.Count + 1);
                        foreach (var pSeg in matchedPath) nextPath.Add((JsonArray)pSeg.DeepClone());
                        nextPath.Add(new JsonArray(
                            liveAid is null ? null : (JsonNode)liveAid,
                            (JsonNode)liveName,
                            (JsonNode)ct.ToString()
                        ));
                        nextFrontier.Add((child, nextPath));
                    }
                }
            }

            if (nextFrontier.Count == 0)
            {
                throw PathError("NOT_FOUND",
                    $"No live ancestor matched path segment[{depth}] ([{seg.AutoId ?? "null"}, \"{Trunc(seg.Name)}\", {seg.RawType}]).",
                    "The UI hierarchy may have changed or virtualized/collapsed; call app_snapshot(include_ancestry=true) to refresh the complete path.",
                    0, matchBasis, "segment_not_found",
                    new JsonObject
                    {
                        ["failed_at"] = "segment",
                        ["failed_depth"] = depth,
                        ["matched_prefix_depth"] = matchedPrefixDepth,
                        ["visited_nodes"] = visitedNodes
                    });
            }

            frontier = nextFrontier;
            matchedPrefixDepth = depth + 1;
        }

        // Target level traversal strictly via FindAllChildren
        var matches = new List<(AutomationElement El, List<JsonArray> MatchedPath, string LiveName, string? LiveAid, ControlType LiveType)>();
        int targetDepth = spec.Segments.Count;

        foreach (var (parentEl, matchedPath) in frontier)
        {
            using (NewCache(TreeScope.Element).Activate())
            {
                AutomationElement[] children;
                try
                {
                    children = parentEl.FindAllChildren();
                }
                catch (Exception ex)
                {
                    throw PathError("PATH_UNREADABLE_EDGE",
                        $"Live UIA FindAllChildren failed at target depth {targetDepth}: {ex.Message}",
                        "Re-snapshot the window with app_snapshot(include_ancestry=true) to verify the live tree is readable.",
                        null, matchBasis, "target_children_enumeration_failed",
                        new JsonObject
                        {
                            ["failed_depth"] = targetDepth,
                            ["matched_prefix_depth"] = matchedPrefixDepth,
                            ["visited_nodes"] = visitedNodes
                        });
                }

                foreach (var child in children)
                {
                    visitedNodes++;
                    if (visitedNodes > spec.MaxNodes)
                        throw PathError("PATH_BUDGET_EXCEEDED",
                            $"Live path traversal visited more than path.max_nodes ({spec.MaxNodes}) nodes at target depth {targetDepth}.",
                            $"Increase path.max_nodes (up to {MaxPathMaxNodes}) or narrow the target container.",
                            null, matchBasis, "max_nodes_exceeded",
                            new JsonObject
                            {
                                ["failed_depth"] = targetDepth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes,
                                ["max_nodes"] = spec.MaxNodes
                            });

                    ControlType ct = ControlType.Unknown;
                    bool typeFailed = false;
                    try { ct = child.Properties.ControlType.ValueOrDefault; }
                    catch { typeFailed = true; }

                    if (typeFailed)
                        throw PathError("PATH_UNREADABLE_EDGE",
                            $"Encountered unreadable ControlType on live target-level edge at depth {targetDepth}.",
                            "Cannot prove unique target match across unreadable live edges; re-snapshot and retry.",
                            null, matchBasis, "target_control_type_unreadable",
                            new JsonObject
                            {
                                ["failed_depth"] = targetDepth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes
                            });

                    string? rawAid = null;
                    bool aidFailed = false;
                    try { rawAid = child.Properties.AutomationId.ValueOrDefault; }
                    catch { aidFailed = true; }

                    if (!string.IsNullOrEmpty(injectUnreadableAid)
                        && !aidFailed
                        && string.Equals(rawAid, injectUnreadableAid, StringComparison.Ordinal))
                    {
                        throw PathError("PATH_UNREADABLE_EDGE",
                            $"Simulated unreadable live target-level edge at depth {targetDepth} for AutomationId '{rawAid}'.",
                            "Cannot prove unique target match across unreadable live edge; re-snapshot and retry.",
                            null, matchBasis, "injected_unreadable_edge",
                            new JsonObject
                            {
                                ["failed_depth"] = targetDepth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes,
                                ["injected_aid"] = rawAid
                            });
                    }

                    if (ct != spec.Target.Type) continue;

                    if (aidFailed)
                        throw PathError("PATH_UNREADABLE_EDGE",
                            $"Encountered unreadable AutomationId on matching {ct} target candidate at depth {targetDepth}.",
                            "Cannot verify target candidate across unreadable AutomationId; re-snapshot and retry.",
                            null, matchBasis, "target_automation_id_unreadable",
                            new JsonObject
                            {
                                ["failed_depth"] = targetDepth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes
                            });

                    string? rawName = null;
                    bool nameFailed = false;
                    try { rawName = child.Properties.Name.ValueOrDefault; }
                    catch { nameFailed = true; }

                    if (nameFailed)
                        throw PathError("PATH_UNREADABLE_EDGE",
                            $"Encountered unreadable Name on matching {ct} target candidate at depth {targetDepth}.",
                            "Cannot verify target candidate across unreadable Name; re-snapshot and retry.",
                            null, matchBasis, "target_name_unreadable",
                            new JsonObject
                            {
                                ["failed_depth"] = targetDepth,
                                ["matched_prefix_depth"] = matchedPrefixDepth,
                                ["visited_nodes"] = visitedNodes
                            });

                    string liveName = rawName ?? "";
                    string? liveAid = string.IsNullOrEmpty(rawAid) ? null : rawAid;

                    if (spec.Target.Name != null && !string.Equals(liveName, spec.Target.Name, StringComparison.Ordinal)) continue;
                    if (spec.Target.AutoId != null && !string.Equals(liveAid, spec.Target.AutoId, StringComparison.Ordinal)) continue;

                    matches.Add((child, matchedPath, liveName, liveAid, ct));
                }
            }
        }

        if (matches.Count == 0)
        {
            throw PathError("NOT_FOUND",
                $"No live target matched {Describe(spec.Target.RawType, spec.Target.Name, null, spec.Target.AutoId)} at path depth {targetDepth}.",
                "Call app_snapshot(include_ancestry=true) to confirm the target exists and is not virtualized/hidden.",
                0, matchBasis, "target_not_found",
                new JsonObject
                {
                    ["failed_at"] = "target",
                    ["failed_depth"] = targetDepth,
                    ["matched_prefix_depth"] = matchedPrefixDepth,
                    ["visited_nodes"] = visitedNodes
                });
        }

        if (matches.Count > 1)
        {
            var preview = new JsonArray();
            foreach (var m in matches.Take(6))
            {
                preview.Add(new JsonObject
                {
                    ["type"] = m.LiveType.ToString(),
                    ["name"] = Trunc(m.LiveName),
                    ["automation_id"] = m.LiveAid
                });
            }
            throw PathError("AMBIGUOUS_MATCH",
                $"{matches.Count} live elements match the same complete path and target {Describe(spec.Target.RawType, spec.Target.Name, null, spec.Target.AutoId)}.",
                "Add a unique target.automation_id or target.name, or inspect siblings via app_snapshot(include_ancestry=true); path selectors never guess among identical siblings.",
                matches.Count, matchBasis, "multiple_candidates_same_path",
                new JsonObject
                {
                    ["depth"] = targetDepth,
                    ["visited_nodes"] = visitedNodes,
                    ["candidates_preview"] = preview
                });
        }

        var chosen = matches[0];
        var matchedSegmentsJson = new JsonArray();
        foreach (var segArr in chosen.MatchedPath)
            matchedSegmentsJson.Add(segArr.DeepClone());

        var pathEvidence = new JsonObject
        {
            ["schema_version"] = PathSelectorSchemaVersion,
            ["traversal"] = "find_all_children_level_by_level",
            ["completeness"] = "complete",
            ["depth"] = targetDepth,
            ["visited_nodes"] = visitedNodes,
            ["max_depth"] = spec.MaxDepth,
            ["max_nodes"] = spec.MaxNodes,
            ["snapshot_generation"] = spec.SnapshotGeneration,
            ["collector_instance_id"] = collectorInstanceId,
            ["window_hwnd"] = "0x" + new IntPtr(liveHwnd).ToString("X"),
            ["window_hwnd_dec"] = liveHwnd,
            ["window_pid"] = livePid,
            ["capture_id"] = spec.CaptureId,
            ["requested_segments"] = spec.RequestedSegmentsJson,
            ["matched_segments"] = matchedSegmentsJson.DeepClone(),
            ["requested_target"] = new JsonObject
            {
                ["type"] = spec.Target.RawType,
                ["name"] = spec.Target.Name,
                ["automation_id"] = spec.Target.AutoId
            }
        };

        var meta = new ResolveMeta
        {
            EphemeralId = null,
            QualifiedId = null,
            IdQualification = "path_generation_verified",
            MatchBasis = matchBasis,
            CandidateCount = 1,
            IndexUsed = null,
            IndexBasis = null,
            AutoIdFallback = false,
            ExpectedAutoId = null,
            AncestorPath = matchedSegmentsJson,
            AncestorPathCompleteness = "complete",
            PathEvidence = pathEvidence
        };

        return (chosen.El, meta);
    }
}
