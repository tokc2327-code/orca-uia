using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.EventHandlers;
using FlaUI.Core.Identifiers;
using FlaUI.UIA3;

namespace OrcaUia;

public partial class Engine
{
    const int EventQueueLimit = 1024;
    const int JournalLimit = 2048;
    static readonly string[] DefaultEventKinds = ["structure", "property", "appear", "gone", "focus"];
    static readonly string[] EventKinds = ["structure", "property", "appear", "gone", "focus", "window_opened"];
    static readonly HashSet<string> AllowedSnapshotDeltaKeys = new(StringComparer.Ordinal)
    {
        "since", "subscription_id", "limit", "max_bytes", "include_ancestry"
    };
    static readonly HashSet<string> AllowedEventsTopKeys = new(StringComparer.Ordinal)
    {
        "action", "window", "kinds", "debounce_ms", "lease_s", "subscription_id", "since", "limit", "max_bytes", "include_ancestry"
    };
    static readonly HashSet<string> AllowedEventsSubscribeKeys = new(StringComparer.Ordinal)
    {
        "action", "window", "kinds", "debounce_ms", "lease_s", "include_ancestry"
    };
    static readonly HashSet<string> AllowedEventsPollKeys = new(StringComparer.Ordinal)
    {
        "action", "since", "subscription_id", "limit", "max_bytes", "include_ancestry"
    };
    static readonly HashSet<string> AllowedEventsIdActionKeys = new(StringComparer.Ordinal)
    {
        "action", "subscription_id", "include_ancestry"
    };
    static readonly HashSet<string> AllowedEventsWindowKeys = new(StringComparer.Ordinal)
    {
        "pid", "title_contains"
    };
    readonly Dictionary<string, Watch> watches = new();
    readonly Dictionary<string, string> stoppedWatches = new();
    AutomationElement? lastSnapshotWindow;
    long snapshotGeneration;
    readonly object snapshotCtxGate = new();
    long currentWinHwnd;
    long currentSnapshotHwnd;

    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr handle);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);

    sealed record NodeInfo(string? id, string? aid, string? name, string? type, string? runtime_id, long? snapshot, bool unmatched, string alignment = "not_attempted", string? alignment_reason = null, string? alignment_basis = null);
    sealed record WatchedWindow(int pid, string? title, long hwnd);
    sealed record Item(long seq, DateTimeOffset ts, string kind, WatchedWindow window, NodeInfo? node, object? change, string confidence);
    sealed record Raw(AutomationElement sender, string kind, string? property, object? value, DateTimeOffset ts, long EnqueueGeneration, long EnqueueWindowHwnd);
    sealed record Pending(NodeInfo Node, string Kind, string Property, object? Before, object? After, DateTimeOffset Ts, int Count, long EnqueueGeneration, long EnqueueWindowHwnd, bool CrossedGeneration);

    sealed class Watch
    {
        public required string Id;
        public AutomationElement? Root;
        public required AutomationElement?[] Keep;
        public required WatchedWindow Window;
        public required HashSet<string> Kinds;
        public required Func<(long Gen, long Hwnd)> SnapshotCtx;
        public bool HasDesktop;
        public int TargetPid;
        public bool SubtreeDetached;
        public required int DebounceMs;
        public required DateTimeOffset Expires;
        public readonly object InboxGate = new();
        public readonly ConcurrentQueue<Raw> Inbox = new();
        public readonly List<Action> Unregister = [];
        public readonly Queue<Item> Journal = new();
        public readonly Dictionary<(string, string, string), Pending> Pending = new();
        public readonly Dictionary<(string, string), object?> Values = new();
        public Dictionary<string, NodeInfo> Tree = new();
        public volatile bool Active = true;
        public int Queued, RawCount, RawDropped;
        public int Coalesced;
        public long Seq;
        public long Unmatched;
        public long Evicted;
        public DateTimeOffset? FlushAt;
        public Raw? LastStructure;
        public int StructureCount;
        public Raw? LastIdentitySignal;

        public void Push(AutomationElement sender, string kind, string? property = null, object? value = null)
        {
            bool accepted = false;
            var (enqGen, enqHwnd) = SnapshotCtx();
            lock (InboxGate)
            {
                if (Active)
                {
                    Interlocked.Increment(ref RawCount);
                    if (Interlocked.Increment(ref Queued) <= EventQueueLimit)
                    {
                        Inbox.Enqueue(new Raw(sender, kind, property, value, DateTimeOffset.UtcNow, enqGen, enqHwnd));
                        accepted = true;
                    }
                    else
                    {
                        Interlocked.Decrement(ref Queued);
                        Interlocked.Increment(ref RawDropped);
                    }
                }
            }
            if (!accepted) ReleaseElement(sender, Keep);
        }
    }

    static string Cursor(Watch watch, long seq) => $"{watch.Id}:{seq}";

    long AdvanceGeneration(bool clearRecipes = true, bool clearLastSnapshot = false)
    {
        long hw = 0;
        if (win != null)
        {
            try { hw = win.Properties.NativeWindowHandle.ValueOrDefault; } catch { }
        }
        lock (snapshotCtxGate)
        {
            snapshotGeneration++;
            if (clearRecipes)
            {
                recipes.Clear();
                idCounter = 0;
            }
            currentWinHwnd = hw;
            if (clearLastSnapshot)
            {
                lastSnapshotWindow = null;
                currentSnapshotHwnd = 0;
            }
            return snapshotGeneration;
        }
    }

    void MarkSnapshot()
    {
        long hw = 0;
        if (win != null)
        {
            try { hw = win.Properties.NativeWindowHandle.ValueOrDefault; } catch { }
        }
        lock (snapshotCtxGate)
        {
            lastSnapshotWindow = win;
            currentSnapshotHwnd = hw;
        }
    }

    (long Gen, long Hwnd) GetCurrentSnapshotContext()
    {
        lock (snapshotCtxGate) return (snapshotGeneration, currentSnapshotHwnd);
    }

    string SnapshotDelta(JsonObject args) => SnapshotDeltaWithMeta(args).Text;

    ToolOutput SnapshotDeltaWithMeta(JsonObject args)
    {
        if (ParseOptionalBoolArg(args, "include_ancestry", false))
            throw new ToolError("BAD_ARGS",
                "include_ancestry=true is only supported on full app_snapshot and cannot be combined with since.",
                "Omit since to run a full app_snapshot with include_ancestry=true, or set include_ancestry=false when polling event deltas with since.");
        RejectUnknownKeys(args, AllowedSnapshotDeltaKeys);
        EventsTick();
        return PollEventsWithMeta(args, true);
    }

    string Events(JsonObject args) => EventsWithMeta(args).Text;

    ToolOutput EventsWithMeta(JsonObject args)
    {
        if (ParseOptionalBoolArg(args, "include_ancestry", false))
            throw new ToolError("BAD_ARGS",
                "include_ancestry is not supported by app_events.",
                "Call full app_snapshot with include_ancestry=true to collect window-rooted ancestry evidence.");
        RejectUnknownKeys(args, AllowedEventsTopKeys);
        EventsTick();
        var action = RequiredString(args, "action", "Set action to subscribe, poll, unsubscribe, or status.");
        return action switch
        {
            "subscribe" => new ToolOutput(Subscribe(args)),
            "poll" => PollEventsWithMeta(args, false),
            "unsubscribe" => new ToolOutput(Unsubscribe(args)),
            "status" => new ToolOutput(EventStatus(args)),
            _ => throw new ToolError("BAD_ARGS", "The requested app_events action is not supported.", "Set action to subscribe, poll, unsubscribe, or status.")
        };
    }

    string Subscribe(JsonObject args)
    {
        RejectUnknownKeys(args, AllowedEventsSubscribeKeys);
        string[] requested;
        if (OptionalArray(args, "kinds") is JsonArray arr)
        {
            requested = new string[arr.Count];
            for (int i = 0; i < arr.Count; i++)
            {
                var item = arr[i];
                if (item is JsonValue jv && jv.GetValueKind() == JsonValueKind.String && jv.TryGetValue<string>(out var kindStr))
                    requested[i] = kindStr;
                else
                    throw WrongTypeError($"kinds[{i}]", "string", item, "Pass event kind strings such as structure, property, appear, gone, focus, or window_opened.");
            }
        }
        else
        {
            requested = DefaultEventKinds;
        }
        if (requested.Length == 0 || requested.Any(kind => !EventKinds.Contains(kind)))
            throw new ToolError("BAD_ARGS", "The kinds list is empty or contains an unsupported event kind.", "Pass one or more of structure, property, appear, gone, focus, or window_opened in kinds.");

        var filter = OptionalObject(args, "window");
        if (filter is not null) RejectUnknownKeys(filter, AllowedEventsWindowKeys, "window");
        int? pid = filter is not null ? OptionalInt(filter, "pid", "window") : null;
        string? title = filter is not null ? OptionalNonEmptyFilter(filter, "title_contains", "window") : null;

        var debounce = Bounded(args, "debounce_ms", 80, 0, 1000);
        int lease = Bounded(args, "lease_s", 60, 1, 900);

        if (watches.Count >= 4) throw new ToolError("EVENTS_BUSY", "The active subscription limit of four has been reached.", "Call app_events action=\"unsubscribe\" with an existing subscription_id, or wait for a lease to expire.");

        var kindsSet = new HashSet<string>(requested);
        bool hasDesktop = kindsSet.Contains("window_opened");
        bool hasSubtree = kindsSet.Any(k => k != "window_opened");

        WatchedWindow? attached = null;
        if (hasDesktop)
        {
            attached = attachedIdentity ?? throw new ToolError("NOT_ATTACHED",
                "No attached window identity is available for window_opened.",
                "Call app_attach on the target process before subscribing to window_opened.");
        }

        AutomationElement? root = null;
        WatchedWindow watchWindow;
        if (!hasDesktop)
        {
            if (filter is null || (pid is not > 0 && string.IsNullOrWhiteSpace(title)))
                throw new ToolError("BAD_ARGS", "The window selector contains neither pid nor title_contains.", "Pass window.pid or window.title_contains to identify the window.");
            root = FindWatchWindow(pid, title) ?? throw new ToolError("WINDOW_NOT_FOUND", "No top-level window matched the supplied selector.", "Call app_window with action=\"list\" and pass a matching pid or title_contains in window.");
            var handle = new IntPtr(root.Properties.NativeWindowHandle.ValueOrDefault);
            if (handle == IntPtr.Zero)
            {
                ReleaseElement(root, win, lastSnapshotWindow);
                throw new ToolError("WINDOW_NOT_FOUND", "The selected window has no usable HWND.", "Call app_window with action=\"list\" and select a top-level window with a valid handle.");
            }
            watchWindow = new WatchedWindow(root.Properties.ProcessId.ValueOrDefault, root.Properties.Name.ValueOrDefault, handle.ToInt64());
        }
        else if (!hasSubtree)
        {
            if (pid is > 0 && pid.Value != attached!.pid)
                throw new ToolError("BAD_ARGS", $"window.pid {pid.Value} does not match the currently attached PID {attached.pid}.", "Omit window or pass the currently attached window's pid/title_contains.");
            if (!string.IsNullOrWhiteSpace(title) && (attached!.title is null || !attached.title.Contains(title, StringComparison.OrdinalIgnoreCase)))
                throw new ToolError("BAD_ARGS", "window.title_contains does not match the currently attached window.", "Omit window or pass a title_contains matching the currently attached window.");
            watchWindow = attached!;
        }
        else
        {
            if (filter is null || (pid is not > 0 && string.IsNullOrWhiteSpace(title)))
                throw new ToolError("BAD_ARGS", "The window selector contains neither pid nor title_contains.", "Pass window.pid or window.title_contains to identify the window.");
            root = FindWatchWindow(pid, title) ?? throw new ToolError("WINDOW_NOT_FOUND", "No top-level window matched the supplied selector.", "Call app_window with action=\"list\" and pass a matching pid or title_contains in window.");
            var handle = new IntPtr(root.Properties.NativeWindowHandle.ValueOrDefault);
            if (handle == IntPtr.Zero)
            {
                ReleaseElement(root, win, lastSnapshotWindow);
                throw new ToolError("WINDOW_NOT_FOUND", "The selected window has no usable HWND.", "Call app_window with action=\"list\" and select a top-level window with a valid handle.");
            }
            int rootPid = root.Properties.ProcessId.ValueOrDefault;
            if (rootPid != attached!.pid)
            {
                ReleaseElement(root, win, lastSnapshotWindow);
                throw new ToolError("BAD_ARGS", $"The selected window belongs to PID {rootPid}, which does not match the currently attached PID {attached.pid}.", "Select a window belonging to the currently attached process, or call app_attach on the target process first.");
            }
            watchWindow = new WatchedWindow(rootPid, root.Properties.Name.ValueOrDefault, handle.ToInt64());
        }

        var watch = new Watch
        {
            Id = Guid.NewGuid().ToString("N"),
            Root = root,
            Keep = root is null ? [win, lastSnapshotWindow] : [root, win, lastSnapshotWindow],
            Window = watchWindow,
            Kinds = kindsSet,
            SnapshotCtx = GetCurrentSnapshotContext,
            HasDesktop = hasDesktop,
            TargetPid = hasDesktop ? attached!.pid : watchWindow.pid,
            DebounceMs = debounce,
            Expires = DateTimeOffset.UtcNow.AddSeconds(lease)
        };
        try
        {
            int regStep = 0;
            int? failAt = int.TryParse(Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_SUBSCRIBE_FAIL_STEP"), out var f) ? f : null;
            if (root is not null && watch.Kinds.Overlaps(["structure", "appear", "gone"]))
            {
                watch.Tree = EventTree(root);
                var handler = root.RegisterStructureChangedEvent(TreeScope.Subtree, (sender, _, _) => watch.Push(sender, "structure"));
                watch.Unregister.Add(() => root.FrameworkAutomationElement.UnregisterStructureChangedEventHandler(handler));
                if (failAt == ++regStep) throw new InvalidOperationException("injected subscribe failure");
            }
            if (root is not null && watch.Kinds.Overlaps(["property", "focus"]))
            {
                var prop = auto.PropertyLibrary;
                var focus = prop.Element.HasKeyboardFocus;
                var selected = new List<PropertyId>();
                if (watch.Kinds.Contains("property"))
                    selected.AddRange([prop.Element.Name, prop.Element.IsEnabled, prop.Element.IsOffscreen, prop.Value.Value, prop.RangeValue.Value]);
                if (watch.Kinds.Contains("focus")) selected.Add(focus);
                var propertyHandler = root.RegisterPropertyChangedEvent(TreeScope.Subtree,
                    (sender, property, value) => watch.Push(sender, property == focus ? "focus" : "property",
                        property.Name, Scalar(value)), selected.ToArray());
                watch.Unregister.Add(() => root.FrameworkAutomationElement.UnregisterPropertyChangedEventHandler(propertyHandler));
                if (failAt == ++regStep) throw new InvalidOperationException("injected subscribe failure");
                if (watch.Kinds.Contains("property"))
                {
                    var text = root.RegisterAutomationEvent(auto.EventLibrary.Text.TextChangedEvent, TreeScope.Subtree,
                        (sender, _) => watch.Push(sender, "property", "Text"));
                    watch.Unregister.Add(() => root.FrameworkAutomationElement.UnregisterAutomationEventHandler(text));
                    if (failAt == ++regStep) throw new InvalidOperationException("injected subscribe failure");
                }
            }
            if (hasDesktop)
            {
                desktopWatcher.Acquire(watch, watch.TargetPid);
            }
        }
        catch
        {
            DetachEvents(watch, out _);
            throw;
        }
        watches.Add(watch.Id, watch);
        return Json(new { subscription_id = watch.Id, cursor = Cursor(watch, 0), window = watch.Window, kinds = requested,
            debounce_ms = debounce, expires = watch.Expires, registered_handlers = watch.Unregister.Count });
    }

    static int Bounded(JsonObject args, string key, int fallback, int low, int high)
    {
        var num = OptionalIntOrDefault(args, key, fallback);
        if (num < low || num > high) throw new ToolError("BAD_ARGS", $"The {key} value {num} is outside the allowed range {low}..{high}.", $"Set {key} to an integer from {low} through {high}.");
        return num;
    }

    static object? Scalar(object? raw) => raw switch
    {
        string value => value.Length <= 512 ? value : value[..512],
        bool or int or long => raw,
        double value when double.IsFinite(value) => value,
        _ => null
    };

    static bool WindowAlive(Watch watch)
    {
        var handle = new IntPtr(watch.Window.hwnd);
        return IsWindow(handle) && GetWindowThreadProcessId(handle, out var pid) != 0 && pid == (uint)watch.Window.pid;
    }

    Watch GetWatch(string id)
    {
        if (watches.TryGetValue(id, out var item)) return item;
        if (stoppedWatches.TryGetValue(id, out var status))
            throw new ToolError(status, "The subscription is no longer active.", "Call app_events with action=\"subscribe\" and the window selector to create a new subscription.");
        throw new ToolError("EVENTS_UNKNOWN_SUBSCRIPTION", "No active subscription was identified.", "Call app_events with action=\"status\" to inspect subscriptions, or pass a valid subscription_id or cursor.");
    }

    void StopWatch(Watch watch, string reason)
    {
        watches.Remove(watch.Id);
        stoppedWatches[watch.Id] = reason;
        if (stoppedWatches.Count > 64) stoppedWatches.Remove(stoppedWatches.Keys.First());
        int failures = DetachEvents(watch, out _);
        if (failures > 0)
            Console.Error.WriteLine($"[orca-uia] {failures} event handler(s) failed to detach when stopping subscription {watch.Id} ({reason}).");
    }

    AutomationElement? FindWatchWindow(int? pid, string? title)
    {
        if (pid is > 0 && string.IsNullOrWhiteSpace(title))
        {
            IntPtr bestHwnd = IntPtr.Zero, fallbackHwnd = IntPtr.Zero;
            long bestArea = -1, fallbackArea = -1;
            NativeWin.EnumWindows((h, _) =>
            {
                if (!NativeWin.IsWindowVisible(h)) return true;
                NativeWin.GetWindowThreadProcessId(h, out var wpid);
                if (wpid != (uint)pid.Value) return true;
                if (!NativeWin.GetWindowRect(h, out var r)) return true;
                long w = Math.Max(0, r.R - r.L), ht = Math.Max(0, r.B - r.T);
                long area = w * ht;
                if (w >= 80 && ht >= 60 && area > bestArea) { bestArea = area; bestHwnd = h; }
                if (area > fallbackArea) { fallbackArea = area; fallbackHwnd = h; }
                return true;
            }, IntPtr.Zero);
            var targetHwnd = bestHwnd != IntPtr.Zero ? bestHwnd : fallbackHwnd;
            if (targetHwnd != IntPtr.Zero)
            {
                try { return auto.FromHandle(targetHwnd); } catch { /* fall back to FindWindow */ }
            }
        }
        return FindWindow(pid, title);
    }

    static void ReleaseCom(object? comObj)
    {
        if (comObj is null) return;
        try
        {
            if (Marshal.IsComObject(comObj)) Marshal.ReleaseComObject(comObj);
        }
        catch { /* ignore already-released or disconnected COM proxies */ }
    }

    static void ReleaseElement(AutomationElement? el, params AutomationElement?[] keep)
    {
        if (el is null) return;
        foreach (var k in keep)
        {
            if (ReferenceEquals(el, k)) return;
        }
        try
        {
            if (el.FrameworkAutomationElement is UIA3FrameworkAutomationElement uia3)
            {
                var native = uia3.NativeElement;
                if (native is not null && Marshal.IsComObject(native))
                {
                    foreach (var k in keep)
                    {
                        if (k?.FrameworkAutomationElement is UIA3FrameworkAutomationElement kuia3 && ReferenceEquals(native, kuia3.NativeElement))
                            return;
                    }
                    Marshal.ReleaseComObject(native);
                }
            }
        }
        catch { /* ignore already-released or disconnected COM proxies */ }
    }

    void DrainInbox(Watch watch)
    {
        while (watch.Inbox.TryDequeue(out var raw))
        {
            Interlocked.Decrement(ref watch.Queued);
            ReleaseElement(raw.sender, watch.Root, win, lastSnapshotWindow);
        }
    }

    int DetachSubtreeEvents(Watch watch, bool deactivate)
    {
        Action[] removals;
        lock (watch.InboxGate)
        {
            if (deactivate) watch.Active = false;
            removals = watch.Unregister.ToArray();
            watch.Unregister.Clear();
            DrainInbox(watch);
        }
        int failed = 0;
        foreach (var remove in removals)
            try { remove(); } catch { failed++; }
        lock (watch.InboxGate)
        {
            DrainInbox(watch);
        }
        ReleaseElement(watch.LastStructure?.sender, watch.Root, win, lastSnapshotWindow);
        watch.LastStructure = null;
        ReleaseElement(watch.LastIdentitySignal?.sender, watch.Root, win, lastSnapshotWindow);
        watch.LastIdentitySignal = null;
        watch.Tree.Clear();
        watch.Pending.Clear();
        watch.Values.Clear();
        ReleaseElement(watch.Root, win, lastSnapshotWindow);
        watch.Root = null;
        watch.SubtreeDetached = true;
        return failed;
    }

    int DetachEvents(Watch watch, out bool desktopRemoved)
    {
        int failed = DetachSubtreeEvents(watch, deactivate: true);
        watch.Journal.Clear();
        desktopRemoved = false;
        if (watch.HasDesktop)
        {
            desktopRemoved = desktopWatcher.Release(watch, out int desktopFailures);
            failed += desktopFailures;
        }
        return failed;
    }

    string Unsubscribe(JsonObject args)
    {
        RejectUnknownKeys(args, AllowedEventsIdActionKeys);
        var watch = GetWatch(OptionalString(args, "subscription_id") ?? "");
        var count = watch.Unregister.Count;
        watches.Remove(watch.Id);
        stoppedWatches[watch.Id] = "EVENTS_UNSUBSCRIBED";
        if (stoppedWatches.Count > 64) stoppedWatches.Remove(stoppedWatches.Keys.First());
        int failures = DetachEvents(watch, out bool desktopRemoved);
        int removed = count + (desktopRemoved ? 1 : 0);
        if (failures != 0) throw new ToolError("EVENTS_CLEANUP_FAILED", $"{failures} UIA event handlers could not be removed.", "Stop creating subscriptions and restart the orca-uia server before subscribing again.");
        return Json(new { ok = true, subscription_id = watch.Id, removed_handlers = removed, raw_events = watch.RawCount });
    }

    string EventStatus(JsonObject args)
    {
        RejectUnknownKeys(args, AllowedEventsIdActionKeys);
        if (OptionalString(args, "subscription_id") is string id)
            return Json(StatusOf(GetWatch(id)));
        return Json(new { active_subscriptions = watches.Count,
            registered_handlers = watches.Values.Sum(w => w.Unregister.Count) + desktopWatcher.RegisteredHandlers,
            desktop_watcher = desktopWatcher.Status(),
            subscriptions = watches.Values.Select(StatusOf).ToArray() });
    }

    static object StatusOf(Watch watch) => new
    {
        subscription_id = watch.Id, window = watch.Window, cursor = Cursor(watch, watch.Seq), expires = watch.Expires,
        registered_handlers = watch.Unregister.Count, raw_events = watch.RawCount, pending_raw = watch.Queued,
        coalesced = watch.Coalesced, emitted = watch.Seq, unmatched = watch.Unmatched,
        dropped_raw = watch.RawDropped, evicted = watch.Evicted
    };

    string PollEvents(JsonObject args, bool delta) => PollEventsWithMeta(args, delta).Text;

    ToolOutput PollEventsWithMeta(JsonObject args, bool delta)
    {
        if (!delta) RejectUnknownKeys(args, AllowedEventsPollKeys);
        var cursor = OptionalString(args, "since");
        string? id = OptionalString(args, "subscription_id");
        int limit = Bounded(args, "limit", 64, 1, 256);
        int maxBytes = Bounded(args, "max_bytes", 16384, 512, 262144);
        long seq = 0;
        if (cursor is not null)
        {
            var parts = cursor.Split(':');
            if (parts.Length != 2 || !long.TryParse(parts[1], out seq) || seq < 0 || id != null && id != parts[0])
                throw new ToolError("EVENTS_BAD_CURSOR", "The cursor does not belong to this subscription.", "Call app_events action=\"poll\" with the cursor returned for this subscription, or subscribe again.");
            id = parts[0];
        }
        var watch = GetWatch(id ?? "");
        if (seq > watch.Seq) throw new ToolError("EVENTS_BAD_CURSOR", "The cursor sequence is ahead of the event journal.", "Use a cursor returned by this subscription's latest poll response.");
        if (seq < watch.Evicted || watch.RawDropped > 0)
            throw new ToolError("EVENTS_CURSOR_STALE", "Events were lost before the cursor could be read.", "Call app_snapshot to refresh the UI state, then create a new app_events subscription.");

        var capParams = new JsonObject
        {
            ["subscription_id"] = watch.Id,
            ["since"] = cursor,
            ["limit"] = limit,
            ["max_bytes"] = maxBytes
        };
        if (delta)
            capParams["kind_filter"] = new JsonArray("appear", "gone", "property", "window_opened");
        else
            capParams["action"] = "poll";

        var baseCapture = BuildCaptureEnvelope(
            delta ? "app_snapshot.since" : "app_events.poll",
            capParams,
            new JsonObject(),
            new JsonObject(),
            watch.Window);

        var items = new List<Item>();
        long next = seq;
        foreach (var item in watch.Journal)
        {
            if (item.seq <= seq) continue;
            if (delta && item.kind is not ("appear" or "gone" or "property" or "window_opened"))
            {
                next = item.seq;
                continue;
            }
            if (items.Count == limit) break;
            items.Add(item);
            string provisional = EncodePage(items, seq, item.seq, limit, maxBytes, cursor, watch, delta, baseCapture).ToJsonString();
            if (Encoding.UTF8.GetByteCount(provisional) > maxBytes)
            {
                items.RemoveAt(items.Count - 1);
                if (items.Count == 0)
                    throw new ToolError("EVENTS_MAX_BYTES", "The next event exceeds the current max_bytes limit.", "Call app_events action=\"poll\" or app_snapshot with since using the same cursor and a larger max_bytes value, up to 262144.");
                break;
            }
            next = item.seq;
        }
        var page = EncodePage(items, seq, next, limit, maxBytes, cursor, watch, delta, baseCapture);
        return new ToolOutput(page.ToJsonString(), page.DeepClone());
    }

    static JsonObject EncodePage(List<Item> items, long fromSeq, long seq, int limit, int maxBytes, string? sinceCursor, Watch watch, bool delta, JsonObject baseCapture)
    {
        int unmatched = items.Count(item => item.node?.unmatched == true);
        bool hasMore = seq < watch.Seq;
        string nextCursor = Cursor(watch, seq);

        var capture = (JsonObject)baseCapture.DeepClone();
        capture["counts"] = new JsonObject
        {
            ["returned"] = items.Count,
            ["unmatched"] = unmatched,
            ["has_more"] = hasMore,
            ["page_seq_start"] = fromSeq,
            ["page_seq_end"] = seq,
            ["journal_seq_end"] = watch.Seq
        };
        var scope = new JsonObject
        {
            ["mode"] = delta ? "event_delta" : "event_page",
            ["complete_window_coverage"] = false,
            ["can_prove_absence"] = false,
            ["ancestry_included"] = false,
            ["ancestry_supported"] = false,
            ["absence_prohibited_reason"] = delta
                ? "event_delta_only_reflects_filtered_journal_page_not_full_window_scan"
                : "event_page_only_reflects_subscribed_events_within_cursor_window",
            ["pagination"] = new JsonObject
            {
                ["since_cursor"] = sinceCursor,
                ["next_cursor"] = nextCursor,
                ["from_seq"] = fromSeq,
                ["to_seq"] = seq,
                ["limit"] = limit,
                ["max_bytes"] = maxBytes,
                ["has_more"] = hasMore
            }
        };
        if (delta)
        {
            scope["included_kinds"] = new JsonArray("appear", "gone", "property", "window_opened");
            scope["skipped_kinds"] = new JsonArray("structure", "focus");
        }
        else
        {
            scope["subscribed_kinds"] = new JsonArray(watch.Kinds.OrderBy(k => k, StringComparer.Ordinal).Select(k => (JsonNode)k).ToArray());
        }
        capture["scope"] = scope;

        var root = new JsonObject
        {
            [delta ? "changes" : "events"] = JsonSerializer.SerializeToNode(items),
            ["cursor"] = nextCursor,
            ["unmatched"] = unmatched,
            ["has_more"] = hasMore,
            ["capture"] = capture
        };
        return root;
    }

    static string? ApplyEventRuntimeIdTestHook(string? name, string? rid)
    {
        var hook = Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_EVENT_RUNTIME_ID");
        if (string.IsNullOrEmpty(hook) || string.IsNullOrEmpty(name)) return rid;
        foreach (var entry in hook.Split(';', StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = entry.IndexOf('=');
            if (eq <= 0) continue;
            var targetName = entry[..eq];
            var val = entry[(eq + 1)..];
            if (string.Equals(name, targetName, StringComparison.Ordinal))
                return string.Equals(val, "MISSING", StringComparison.OrdinalIgnoreCase) ? null : val;
        }
        return rid;
    }

    static NodeInfo Describe(AutomationElement el)
    {
        try
        {
            var name = el.Properties.Name.ValueOrDefault;
            var rid = ApplyEventRuntimeIdTestHook(name, TryReadRuntimeId(el, out _));
            return new NodeInfo(null, el.Properties.AutomationId.ValueOrDefault, name,
                el.Properties.ControlType.ValueOrDefault.ToString(), rid, null, true, "not_attempted", null, null);
        }
        catch { return new NodeInfo(null, null, null, null, null, null, true, "not_attempted", null, null); }
    }

    Dictionary<string, NodeInfo> EventTree(AutomationElement root)
    {
        var tree = new Dictionary<string, NodeInfo>();
        var todo = new Stack<AutomationElement>();
        todo.Push(root);
        var visited = 0;
        while (todo.Count > 0 && visited++ < 600)
        {
            var node = todo.Pop();
            try
            {
                // RuntimeId must be read outside the legacy property cache.
                var description = Describe(node);
                if (!node.Properties.IsOffscreen.ValueOrDefault && description.runtime_id is string key) tree[key] = description;
                var children = node.FindAllChildren();
                foreach (var child in children)
                {
                    if (todo.Count < 600) todo.Push(child);
                    else ReleaseElement(child, root, win, lastSnapshotWindow);
                }
            }
            catch { /* providers may disappear while traversing */ }
            finally
            {
                if (!ReferenceEquals(node, root)) ReleaseElement(node, root, win, lastSnapshotWindow);
            }
        }
        while (todo.Count > 0)
        {
            var leftover = todo.Pop();
            if (!ReferenceEquals(leftover, root)) ReleaseElement(leftover, root, win, lastSnapshotWindow);
        }
        return tree;
    }

    NodeInfo Align(Watch watch, NodeInfo node, long? enqueueGen, long? enqueueHwnd, bool crossedGeneration = false)
    {
        long currentGen;
        long snapshotHw;
        AutomationElement? snapWin;
        lock (snapshotCtxGate)
        {
            currentGen = snapshotGeneration;
            snapshotHw = currentSnapshotHwnd;
            snapWin = lastSnapshotWindow;
        }

        if (snapWin is null || currentGen <= 0)
            return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "no_snapshot", alignment_basis = null };
        try
        {
            long liveSnapHw = snapshotHw != 0 ? snapshotHw : snapWin.Properties.NativeWindowHandle.ValueOrDefault;
            if (liveSnapHw != watch.Window.hwnd || (enqueueHwnd.HasValue && enqueueHwnd.Value != 0 && enqueueHwnd.Value != liveSnapHw))
                return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "window_mismatch", alignment_basis = null };
        }
        catch
        {
            return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "window_mismatch", alignment_basis = null };
        }
        if (crossedGeneration || !enqueueGen.HasValue || enqueueGen.Value <= 0 || enqueueGen.Value != currentGen)
            return node with { unmatched = true, alignment = "unmatched", alignment_reason = "generation_mismatch", alignment_basis = null };
        if (recipes.Count == 0)
            return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "empty_recipes", alignment_basis = null };

        try
        {
            if (!string.IsNullOrEmpty(node.runtime_id))
            {
                var ridHits = recipes.Where(entry =>
                        entry.Value.Generation == currentGen
                        && entry.Value.WindowHwnd == watch.Window.hwnd
                        && entry.Value.CollectorInstanceId == collectorInstanceId
                        && entry.Value.RuntimeId == node.runtime_id)
                    .Take(2).ToArray();
                if (ridHits.Length > 1)
                    return node with { unmatched = true, alignment = "unmatched", alignment_reason = "runtime_id_duplicate", alignment_basis = "runtime_id" };
                if (ridHits.Length == 1)
                {
                    var rec = ridHits[0].Value;
                    bool attrConflict = (!string.IsNullOrEmpty(node.type) && rec.Type.ToString() != node.type)
                        || (!string.IsNullOrEmpty(node.aid) && !string.IsNullOrEmpty(rec.AutoId) && rec.AutoId != node.aid);
                    if (attrConflict)
                        return node with { unmatched = true, alignment = "unmatched", alignment_reason = "runtime_id_conflict", alignment_basis = "runtime_id" };
                    return node with { id = ridHits[0].Key, snapshot = currentGen, unmatched = false, alignment = "matched", alignment_reason = null, alignment_basis = "runtime_id" };
                }

                // No RuntimeId match in current generation recipes.
                if (!string.IsNullOrEmpty(node.type) && (!string.IsNullOrEmpty(node.aid) || !string.IsNullOrEmpty(node.name)))
                {
                    var weakCheck = recipes.Where(entry => entry.Value.Type.ToString() == node.type
                        && (!string.IsNullOrEmpty(node.aid) ? entry.Value.AutoId == node.aid
                            : !string.IsNullOrEmpty(node.name) && entry.Value.Name == node.name)).Take(2).ToArray();
                    if (weakCheck.Any(entry => !string.IsNullOrEmpty(entry.Value.RuntimeId)))
                        return node with { unmatched = true, alignment = "unmatched", alignment_reason = "runtime_id_conflict", alignment_basis = "runtime_id" };
                    if (weakCheck.Length == 1)
                    {
                        string weakBasis = !string.IsNullOrEmpty(node.aid) ? "weak_aid" : "weak_name";
                        return node with { id = weakCheck[0].Key, snapshot = currentGen, unmatched = false, alignment = "matched", alignment_reason = null, alignment_basis = weakBasis };
                    }
                    if (weakCheck.Length > 1)
                        return node with { unmatched = true, alignment = "unmatched", alignment_reason = "ambiguous", alignment_basis = "weak" };
                }
                return node with { unmatched = true, alignment = "unmatched", alignment_reason = "no_match", alignment_basis = "runtime_id" };
            }

            // RuntimeId is genuinely absent on the event node: fall back to weak matching and mark basis.
            if (string.IsNullOrEmpty(node.type) || (string.IsNullOrEmpty(node.aid) && string.IsNullOrEmpty(node.name)))
                return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "missing_attributes", alignment_basis = null };

            var hits = recipes.Where(entry => entry.Value.Type.ToString() == node.type
                && (!string.IsNullOrEmpty(node.aid) ? entry.Value.AutoId == node.aid
                    : !string.IsNullOrEmpty(node.name) && entry.Value.Name == node.name)).Take(2).ToArray();
            string basis = !string.IsNullOrEmpty(node.aid) ? "weak_aid" : "weak_name";
            return hits.Length switch
            {
                1 => node with { id = hits[0].Key, snapshot = currentGen, unmatched = false, alignment = "matched", alignment_reason = null, alignment_basis = basis },
                0 => node with { unmatched = true, alignment = "unmatched", alignment_reason = "no_match", alignment_basis = basis },
                _ => node with { unmatched = true, alignment = "unmatched", alignment_reason = "ambiguous", alignment_basis = basis }
            };
        }
        catch { return node with { unmatched = true, alignment = "not_attempted", alignment_reason = "align_error", alignment_basis = null }; }
    }

    void Publish(Watch watch, DateTimeOffset ts, string kind, NodeInfo? node, object? change, string confidence, WatchedWindow? itemWindow = null, long? enqueueGen = null, long? enqueueHwnd = null, bool crossedGeneration = false)
    {
        if (!watch.Kinds.Contains(kind)) return;
        if (node is not null)
        {
            node = Align(watch, node, enqueueGen, enqueueHwnd, crossedGeneration);
            if (node.unmatched) watch.Unmatched++;
        }
        if (watch.Journal.Count == JournalLimit) watch.Evicted = watch.Journal.Dequeue().seq;
        watch.Journal.Enqueue(new Item(++watch.Seq, ts, kind, itemWindow ?? watch.Window, node, change, confidence));
    }

    static object? ObservedValue(Raw raw)
    {
        try
        {
            // Unknown password status is treated as sensitive for value/text signals.
            if (raw.property?.Contains("Value", StringComparison.OrdinalIgnoreCase) == true || raw.property == "Text")
            {
                if (raw.sender.Properties.IsPassword.Value) return null;
                if (raw.value is not null) return raw.value;
                if (raw.sender.Patterns.Value.TryGetPattern(out var vp))
                {
                    try { return Scalar(vp.Value.ValueOrDefault); }
                    finally
                    {
                        if (vp is FlaUI.UIA3.Patterns.ValuePattern uiaVp) ReleaseCom(uiaVp.NativePattern);
                    }
                }
                if (raw.property == "Text" && raw.sender.Patterns.Text.TryGetPattern(out var tp))
                {
                    FlaUI.Core.ITextRange? range = null;
                    try
                    {
                        range = tp.DocumentRange;
                        return Scalar(range.GetText(512));
                    }
                    finally
                    {
                        if (range is UIA3TextRange uiaRange) ReleaseCom(uiaRange.NativeRange);
                        if (tp is FlaUI.UIA3.Patterns.TextPattern uiaTp) ReleaseCom(uiaTp.NativePattern);
                    }
                }
            }
            return raw.value;
        }
        catch { return null; }
    }

    void Stage(Watch watch, Raw raw)
    {
        watch.FlushAt ??= raw.ts.AddMilliseconds(watch.DebounceMs);
        if (raw.kind == "structure")
        {
            watch.StructureCount++;
            if (watch.LastStructure is Raw prevStruct && !ReferenceEquals(prevStruct.sender, watch.LastIdentitySignal?.sender))
                ReleaseElement(prevStruct.sender, watch.Root, win, lastSnapshotWindow);
            watch.LastStructure = raw;
            return;
        }
        var node = Describe(raw.sender);
        string property = raw.property ?? "";
        bool keepForIdentity = false;
        if (watch.Kinds.Overlaps(["appear", "gone"]) && property is "Name" or "IsOffscreen")
        {
            if (watch.LastIdentitySignal is Raw prevId && !ReferenceEquals(prevId.sender, watch.LastStructure?.sender))
                ReleaseElement(prevId.sender, watch.Root, win, lastSnapshotWindow);
            watch.LastIdentitySignal = raw;
            keepForIdentity = true;
        }
        if (node.runtime_id is null)
        {
            Publish(watch, raw.ts, raw.kind, node, new { property }, "direct", enqueueGen: raw.EnqueueGeneration, enqueueHwnd: raw.EnqueueWindowHwnd);
            if (!keepForIdentity) ReleaseElement(raw.sender, watch.Root, win, lastSnapshotWindow);
            return;
        }
        var key = (node.runtime_id, raw.kind, property);
        var value = ObservedValue(raw);
        if (!keepForIdentity) ReleaseElement(raw.sender, watch.Root, win, lastSnapshotWindow);
        if (watch.Pending.TryGetValue(key, out var old))
        {
            bool crossed = old.CrossedGeneration || old.EnqueueGeneration != raw.EnqueueGeneration || old.EnqueueWindowHwnd != raw.EnqueueWindowHwnd;
            watch.Pending[key] = old with { After = value, Ts = raw.ts, Count = old.Count + 1, CrossedGeneration = crossed };
            watch.Coalesced++;
            return;
        }
        watch.Values.TryGetValue((node.runtime_id, property), out var before);
        watch.Pending[key] = new Pending(node, raw.kind, property, before, value, raw.ts, 1, raw.EnqueueGeneration, raw.EnqueueWindowHwnd, false);
    }

    void Flush(Watch watch)
    {
        foreach (var item in watch.Pending.Values.OrderBy(item => item.Ts))
        {
            var change = new Dictionary<string, object?> { ["property"] = item.Property };
            if (item.Before is not null) change["before"] = item.Before;
            if (item.After is not null) change["after"] = item.After;
            if (watch.Values.Count >= JournalLimit) watch.Values.Clear();
            if (item.Node.runtime_id is string key) watch.Values[(key, item.Property)] = item.After;
            Publish(watch, item.Ts, item.Kind, item.Node, change, item.Count > 1 ? "merged" : "direct",
                enqueueGen: item.EnqueueGeneration, enqueueHwnd: item.EnqueueWindowHwnd, crossedGeneration: item.CrossedGeneration);
        }
        watch.Pending.Clear();
        if ((watch.LastStructure ?? watch.LastIdentitySignal) is Raw raw && watch.Root is not null)
        {
            var old = watch.Tree;
            var tree = EventTree(watch.Root);
            foreach (var pair in tree.Where(pair => !old.ContainsKey(pair.Key)))
                Publish(watch, raw.ts, "appear", pair.Value, new { after = pair.Value }, "reconciled", enqueueGen: raw.EnqueueGeneration, enqueueHwnd: raw.EnqueueWindowHwnd);
            foreach (var pair in old.Where(pair => !tree.ContainsKey(pair.Key)))
                Publish(watch, raw.ts, "gone", pair.Value, new { before = pair.Value }, "reconciled", enqueueGen: raw.EnqueueGeneration, enqueueHwnd: raw.EnqueueWindowHwnd);
            if (watch.LastStructure is Raw source)
            {
                Publish(watch, source.ts, "structure", Describe(source.sender), new { notifications = watch.StructureCount },
                    watch.StructureCount > 1 ? "merged" : "direct", enqueueGen: source.EnqueueGeneration, enqueueHwnd: source.EnqueueWindowHwnd);
                watch.Coalesced += watch.StructureCount - 1;
            }
            watch.Tree = tree;
            ReleaseElement(watch.LastStructure?.sender, watch.Root, win, lastSnapshotWindow);
            watch.LastStructure = null;
            ReleaseElement(watch.LastIdentitySignal?.sender, watch.Root, win, lastSnapshotWindow);
            watch.LastIdentitySignal = null;
            watch.StructureCount = 0;
        }
        watch.FlushAt = null;
    }

    public void EventsTick()
    {
        if (watches.Count == 0) return;
        var now = DateTimeOffset.UtcNow;
        foreach (var watch in watches.Values.ToArray())
        {
            if (now >= watch.Expires) { StopWatch(watch, "EVENTS_LEASE_EXPIRED"); continue; }
            if (watch.Root is not null && !watch.SubtreeDetached && !WindowAlive(watch))
            {
                if (!watch.HasDesktop) { StopWatch(watch, "EVENTS_TARGET_GONE"); continue; }
                DetachSubtreeEvents(watch, deactivate: false);
            }
            for (int i = 0; i < 32 && watch.Inbox.TryDequeue(out var raw); i++)
            {
                Interlocked.Decrement(ref watch.Queued);
                if (watch.FlushAt is DateTimeOffset due && raw.ts >= due) Flush(watch);
                Stage(watch, raw);
            }
            if (watch.FlushAt is DateTimeOffset deadline && now >= deadline && watch.Inbox.IsEmpty) Flush(watch);
        }
        DrainDesktopEvents();
    }

    void DisposeEvents()
    {
        foreach (var watch in watches.Values.ToArray()) StopWatch(watch, "EVENTS_UNSUBSCRIBED");
        desktopWatcher.Dispose();
    }
}
