using System.Collections.Concurrent;
using System.Text;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.EventHandlers;
using FlaUI.UIA3;

namespace OrcaUia;

public partial class Engine
{
    const int MaxSkeletonLines = 30;
    const int MaxDesktopDrainPerTick = 16;
    const int MaxWindowScalarLength = 256;

    readonly DesktopWindowWatcher desktopWatcher = new();

    sealed record DesktopRaw(long Hwnd, int Pid, string? Title, DateTimeOffset Ts, Watch[] Targets);
    sealed record WindowOpenedPayload(WatchedWindow Window, object Change, bool Skip);

    sealed class WatcherSession
    {
        public readonly ManualResetEventSlim Ready = new(false);
        public readonly ManualResetEventSlim Stop = new(false);
        public Exception? StartError;
        public Exception? CleanupError;
        public Thread? Thread;

        public void DisposeSignals()
        {
            Ready.Dispose();
            Stop.Dispose();
        }
    }

    sealed class DesktopWindowWatcher : IDisposable
    {
        readonly object gate = new();
        readonly ConcurrentQueue<DesktopRaw> queue = new();
        readonly Dictionary<Watch, int> subscribers = new();
        WatcherSession? session;
        int queuedCount;
        bool active;
        bool cleanupFailed;

        public bool Active { get { lock (gate) return active; } }
        public int Subscribers { get { lock (gate) return subscribers.Count; } }
        public int RegisteredHandlers { get { lock (gate) return active ? 1 : 0; } }

        public object Status()
        {
            lock (gate)
            {
                return new
                {
                    active,
                    subscribers = subscribers.Count,
                    registered_handlers = active ? 1 : 0
                };
            }
        }

        static int BoundedEnvMs(string name, int fallback)
        {
            if (int.TryParse(Environment.GetEnvironmentVariable(name), out var ms) && ms > 0)
                return ms;
            return fallback;
        }

        static int QueueLimit() => BoundedEnvMs("ORCA_UIA_TEST_DESKTOP_QUEUE_LIMIT", EventQueueLimit);

        public void Acquire(Watch watch, int targetPid)
        {
            bool needStart = false;
            lock (gate)
            {
                if (cleanupFailed)
                {
                    throw new ToolError("EVENTS_CLEANUP_FAILED",
                        "The shared desktop window watcher failed to clean up or timed out previously.",
                        "Stop creating subscriptions and restart the orca-uia server before subscribing again.");
                }
                subscribers[watch] = targetPid;
                if (!active)
                {
                    needStart = true;
                }
            }

            if (!needStart) return;

            var s = new WatcherSession();
            var t = new Thread(() => RunWatcherThread(s))
            {
                IsBackground = true,
                Name = "OrcaUiaDesktopWindowWatcher"
            };
            t.SetApartmentState(ApartmentState.STA);
            s.Thread = t;

            lock (gate)
            {
                session = s;
            }

            t.Start();

            int startTimeoutMs = BoundedEnvMs("ORCA_UIA_TEST_DESKTOP_WATCHER_TIMEOUT_MS", 5000);
            bool readySignaled = s.Ready.Wait(startTimeoutMs);

            if (!readySignaled)
            {
                s.Stop.Set();
                bool joined = t.Join(500);
                lock (gate)
                {
                    subscribers.Remove(watch);
                    active = false;
                    session = null;
                    if (!joined) cleanupFailed = true;
                }
                if (joined) s.DisposeSignals();
                Console.Error.WriteLine($"[orca-uia] desktop window watcher timed out during startup after {startTimeoutMs}ms (joined={joined}).");
                throw new ToolError("EVENTS_WATCHER_FAILED",
                    $"Timed out starting the shared desktop window_opened watcher after {startTimeoutMs}ms.",
                    joined ? "Retry subscribing." : "Stop creating subscriptions and restart the orca-uia server.");
            }

            if (s.StartError != null)
            {
                bool joined = t.Join(3000);
                lock (gate)
                {
                    subscribers.Remove(watch);
                    active = false;
                    session = null;
                    if (!joined) cleanupFailed = true;
                }
                if (joined) s.DisposeSignals();
                Console.Error.WriteLine($"[orca-uia] desktop window watcher failed to start: {s.StartError.Message}");
                throw new ToolError("EVENTS_WATCHER_FAILED",
                    $"Failed to start the shared desktop window_opened watcher: {s.StartError.Message}",
                    "Check desktop UIA availability or retry subscribing.");
            }

            lock (gate)
            {
                active = true;
            }
        }

        public bool Release(Watch watch, out int cleanupFailures)
        {
            cleanupFailures = 0;
            WatcherSession? toStop = null;
            bool stoppedLast = false;

            lock (gate)
            {
                if (!subscribers.Remove(watch)) return false;
                if (subscribers.Count == 0 && active)
                {
                    active = false;
                    stoppedLast = true;
                    toStop = session;
                    session = null;
                    while (queue.TryDequeue(out _))
                        Interlocked.Decrement(ref queuedCount);
                }
            }

            if (stoppedLast && toStop != null)
            {
                toStop.Stop.Set();
                int cleanupTimeoutMs = BoundedEnvMs("ORCA_UIA_TEST_DESKTOP_CLEANUP_TIMEOUT_MS", 5000);
                bool joined = toStop.Thread?.Join(cleanupTimeoutMs) ?? true;
                if (!joined)
                {
                    // Thread is still alive; never dispose signals it may still touch.
                    cleanupFailures = 1;
                    lock (gate) cleanupFailed = true;
                    Console.Error.WriteLine($"[orca-uia] desktop window watcher thread did not exit within {cleanupTimeoutMs}ms during cleanup.");
                }
                else
                {
                    if (toStop.CleanupError != null)
                    {
                        cleanupFailures = 1;
                        lock (gate) cleanupFailed = true;
                    }
                    toStop.DisposeSignals();
                }
            }

            return stoppedLast;
        }

        public bool TryDequeue(out DesktopRaw? item)
        {
            if (queue.TryDequeue(out item))
            {
                Interlocked.Decrement(ref queuedCount);
                return true;
            }
            return false;
        }

        void RunWatcherThread(WatcherSession s)
        {
            UIA3Automation? watcherAuto = null;
            AutomationElement? desktopRoot = null;
            AutomationEventHandlerBase? handler = null;
            try
            {
                Pump.Drain();
                int delayMs = BoundedEnvMs("ORCA_UIA_TEST_INJECT_DESKTOP_WATCHER_DELAY_MS", 0);
                if (delayMs > 0) Thread.Sleep(delayMs);

                if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_DESKTOP_WATCHER_FAIL") == "1")
                    throw new InvalidOperationException("injected desktop watcher registration failure");

                watcherAuto = new UIA3Automation();
                desktopRoot = watcherAuto.GetDesktop();
                handler = desktopRoot.RegisterAutomationEvent(
                    watcherAuto.EventLibrary.Window.WindowOpenedEvent,
                    TreeScope.Children,
                    (sender, _) => OnWindowOpened(sender));
                Pump.Drain();
            }
            catch (Exception ex)
            {
                s.StartError = ex;
                try
                {
                    if (desktopRoot != null && handler != null)
                        desktopRoot.FrameworkAutomationElement.UnregisterAutomationEventHandler(handler);
                }
                catch { }
                ReleaseElement(desktopRoot);
                try { watcherAuto?.Dispose(); } catch { }
                s.Ready.Set();
                return;
            }

            s.Ready.Set();

            try
            {
                while (!s.Stop.Wait(10))
                {
                    Pump.Drain();
                }
                Pump.Drain();
            }
            catch (Exception ex)
            {
                s.CleanupError = ex;
                Console.Error.WriteLine($"[orca-uia] desktop window watcher pump loop error: {ex.Message}");
            }

            try
            {
                int cleanupDelayMs = BoundedEnvMs("ORCA_UIA_TEST_INJECT_DESKTOP_CLEANUP_DELAY_MS", 0);
                if (cleanupDelayMs > 0) Thread.Sleep(cleanupDelayMs);

                if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_DESKTOP_CLEANUP_FAIL") == "1")
                    throw new InvalidOperationException("injected desktop watcher cleanup failure");
                if (desktopRoot != null && handler != null)
                    desktopRoot.FrameworkAutomationElement.UnregisterAutomationEventHandler(handler);
            }
            catch (Exception ex)
            {
                s.CleanupError ??= ex;
                Console.Error.WriteLine($"[orca-uia] desktop window watcher cleanup failed: {ex.Message}");
            }
            finally
            {
                ReleaseElement(desktopRoot);
                try { watcherAuto?.Dispose(); } catch { }
                try { Pump.Drain(); } catch { }
            }
        }

        void OnWindowOpened(AutomationElement sender)
        {
            var ts = DateTimeOffset.UtcNow;
            Watch[] candidateTargets;
            lock (gate)
            {
                if (!active || subscribers.Count == 0)
                {
                    ReleaseElement(sender);
                    return;
                }
                candidateTargets = subscribers.Keys.Where(w => w.Active).ToArray();
                if (candidateTargets.Length == 0)
                {
                    ReleaseElement(sender);
                    return;
                }
            }

            long hwnd = 0;
            int uiaPid = 0;
            string? title = null;
            try
            {
                try { hwnd = sender.Properties.NativeWindowHandle.ValueOrDefault; } catch { }
                try { uiaPid = sender.Properties.ProcessId.ValueOrDefault; } catch { }
                try { title = BoundScalar(sender.Properties.Name.ValueOrDefault, MaxWindowScalarLength); } catch { }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[orca-uia] desktop window callback error: {ex.Message}");
            }
            finally
            {
                ReleaseElement(sender);
            }

            if (hwnd == 0) return;

            int pid = 0;
            var handle = new IntPtr(hwnd);
            if (IsWindow(handle) && GetWindowThreadProcessId(handle, out var win32Pid) != 0 && win32Pid > 0)
            {
                pid = (int)win32Pid;
            }
            else if (uiaPid > 0)
            {
                pid = uiaPid;
            }
            if (pid <= 0) return;

            Watch[] matchedTargets;
            lock (gate)
            {
                if (!active || subscribers.Count == 0) return;
                var list = new List<Watch>();
                foreach (var w in candidateTargets)
                {
                    if (w.Active && subscribers.TryGetValue(w, out int targetPid) && targetPid == pid)
                        list.Add(w);
                }
                if (list.Count == 0) return;
                matchedTargets = list.ToArray();

                int limit = QueueLimit();
                foreach (var w in matchedTargets) Interlocked.Increment(ref w.RawCount);

                if (Interlocked.Increment(ref queuedCount) <= limit)
                {
                    queue.Enqueue(new DesktopRaw(hwnd, pid, title, ts, matchedTargets));
                }
                else
                {
                    Interlocked.Decrement(ref queuedCount);
                    foreach (var w in matchedTargets) Interlocked.Increment(ref w.RawDropped);
                }
            }
        }

        public void Dispose()
        {
            Watch[] remaining;
            lock (gate) remaining = subscribers.Keys.ToArray();
            foreach (var w in remaining)
            {
                Release(w, out _);
            }
        }
    }

    void DrainDesktopEvents()
    {
        for (int i = 0; i < MaxDesktopDrainPerTick && desktopWatcher.TryDequeue(out var raw); i++)
        {
            if (raw is null) continue;
            var activeTargets = raw.Targets.Where(w => w.Active && watches.ContainsKey(w.Id)).ToArray();
            if (activeTargets.Length == 0) continue;

            var payload = BuildWindowOpenedPayload(raw);
            if (payload.Skip) continue;

            foreach (var watch in activeTargets)
            {
                Publish(watch, raw.Ts, "window_opened", null, payload.Change, "direct", payload.Window);
            }
        }
    }

    static bool IsWindowAliveForPid(IntPtr handle, int expectedPid)
    {
        return handle != IntPtr.Zero
            && IsWindow(handle)
            && GetWindowThreadProcessId(handle, out var livePid) != 0
            && livePid == (uint)expectedPid;
    }

    static string? BoundScalar(string? value, int maxLen)
    {
        if (value is null) return null;
        return value.Length <= maxLen ? value : value[..maxLen] + "…";
    }

    WindowOpenedPayload BuildWindowOpenedPayload(DesktopRaw raw)
    {
        var handle = new IntPtr(raw.Hwnd);
        string? initialTitle = BoundScalar(raw.Title, MaxWindowScalarLength);
        if (!IsWindowAliveForPid(handle, raw.Pid))
        {
            return new WindowOpenedPayload(
                new WatchedWindow(raw.Pid, initialTitle, raw.Hwnd),
                new
                {
                    class_name = (string?)null,
                    rect = (int[]?)null,
                    visual_state = "unknown",
                    minimized = (bool?)null,
                    snapshot = (string?)null,
                    snapshot_error = "window_unavailable"
                },
                false);
        }

        AutomationElement? el = null;
        string? title = initialTitle;
        string? className = null;
        int[]? rect = null;
        string visualState = "unknown";
        bool? minimized = null;
        string? snapshot = null;
        string? snapshotError = null;

        try
        {
            el = auto.FromHandle(handle);

            try
            {
                if (el.Properties.Name.TryGetValue(out var n) && n is not null)
                    title = BoundScalar(n, MaxWindowScalarLength);
            }
            catch { }

            try
            {
                if (el.Properties.ClassName.TryGetValue(out var cn) && !string.IsNullOrEmpty(cn))
                    className = BoundScalar(cn, MaxWindowScalarLength);
            }
            catch { }

            try
            {
                var r = el.BoundingRectangle;
                rect = [r.X, r.Y, r.Width, r.Height];
            }
            catch { }

            if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_WINDOW_VISUAL_STATE_FAIL") != "1")
            {
                try
                {
                    if (el.Patterns.Window.TryGetPattern(out var wp))
                    {
                        try
                        {
                            var vs = wp.WindowVisualState.Value;
                            if (vs == WindowVisualState.Minimized)
                            {
                                visualState = "minimized";
                                minimized = true;
                            }
                            else if (vs == WindowVisualState.Normal || vs == WindowVisualState.Maximized)
                            {
                                visualState = "not_minimized";
                                minimized = false;
                            }
                        }
                        finally
                        {
                            if (wp is FlaUI.UIA3.Patterns.WindowPattern uiaWp) ReleaseCom(uiaWp.NativePattern);
                        }
                    }
                }
                catch { }
            }

            // Close/recycle race takes precedence over IsOffscreen filtering.
            if (!IsWindowAliveForPid(handle, raw.Pid))
            {
                return new WindowOpenedPayload(
                    new WatchedWindow(raw.Pid, initialTitle, raw.Hwnd),
                    new
                    {
                        class_name = (string?)null,
                        rect = (int[]?)null,
                        visual_state = "unknown",
                        minimized = (bool?)null,
                        snapshot = (string?)null,
                        snapshot_error = "window_unavailable"
                    },
                    false);
            }

            if (visualState != "minimized")
            {
                try
                {
                    if (el.Properties.IsOffscreen.TryGetValue(out var isOffscreen) && isOffscreen)
                    {
                        return new WindowOpenedPayload(new WatchedWindow(raw.Pid, title, raw.Hwnd), new { }, true);
                    }
                }
                catch { }

                if (!IsWindowAliveForPid(handle, raw.Pid))
                {
                    snapshotError = "window_unavailable";
                }
                else
                {
                    try
                    {
                        if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_WINDOW_SCAN_FAIL") == "1")
                            throw new InvalidOperationException("injected window skeleton scan failure");

                        snapshot = BuildLightSkeleton(el, title);
                        if (!IsWindowAliveForPid(handle, raw.Pid))
                        {
                            snapshot = null;
                            snapshotError = "window_unavailable";
                        }
                    }
                    catch
                    {
                        snapshot = null;
                        snapshotError = IsWindowAliveForPid(handle, raw.Pid) ? "scan_failed" : "window_unavailable";
                    }
                }
            }
        }
        catch
        {
            if (!IsWindowAliveForPid(handle, raw.Pid))
            {
                return new WindowOpenedPayload(
                    new WatchedWindow(raw.Pid, initialTitle, raw.Hwnd),
                    new
                    {
                        class_name = (string?)null,
                        rect = (int[]?)null,
                        visual_state = "unknown",
                        minimized = (bool?)null,
                        snapshot = (string?)null,
                        snapshot_error = "window_unavailable"
                    },
                    false);
            }
            if (snapshot is null && visualState != "minimized")
            {
                snapshotError = "scan_failed";
            }
        }
        finally
        {
            ReleaseElement(el, win, lastSnapshotWindow);
        }

        return new WindowOpenedPayload(
            new WatchedWindow(raw.Pid, title, raw.Hwnd),
            new
            {
                class_name = className,
                rect,
                visual_state = visualState,
                minimized,
                snapshot,
                snapshot_error = snapshotError
            },
            false);
    }

    string BuildLightSkeleton(AutomationElement root, string? fallbackTitle)
    {
        var sb = new StringBuilder();
        string rootType = "Window";
        try { rootType = root.Properties.ControlType.ValueOrDefault.ToString(); } catch { }
        string rootName = fallbackTitle ?? "";
        try
        {
            if (root.Properties.Name.TryGetValue(out var n) && n is not null) rootName = n;
        }
        catch { }

        sb.Append(rootType).Append(" \"").Append(EscapeSkeleton(rootName)).Append('"');
        int lines = 1;

        using (NewCache(TreeScope.Element).Activate())
        {
            var children = root.FindAllChildren();
            try
            {
                foreach (var child in children)
                {
                    if (lines >= MaxSkeletonLines) break;
                    string cType = "?";
                    try { cType = child.Properties.ControlType.ValueOrDefault.ToString(); } catch { }
                    string cName = "";
                    try { cName = child.Properties.Name.ValueOrDefault ?? ""; } catch { }
                    bool cEnabled = true;
                    try { cEnabled = child.Properties.IsEnabled.ValueOrDefault; } catch { }

                    sb.Append('\n')
                      .Append(' ')
                      .Append(cType)
                      .Append(" \"")
                      .Append(EscapeSkeleton(cName))
                      .Append('"')
                      .Append(cEnabled ? "" : " (disabled)");
                    lines++;
                }
            }
            finally
            {
                foreach (var child in children)
                    ReleaseElement(child, root, win, lastSnapshotWindow);
            }
        }

        return sb.ToString();
    }

    static string EscapeSkeleton(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var sb = new StringBuilder(Math.Min(s.Length, 80));
        int count = 0;
        foreach (char c in s)
        {
            if (count >= 80) { sb.Append('…'); break; }
            switch (c)
            {
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                case '"': sb.Append("\\\""); break;
                default:
                    if (char.IsControl(c)) sb.Append(' ');
                    else sb.Append(c);
                    break;
            }
            count++;
        }
        return sb.ToString();
    }
}
