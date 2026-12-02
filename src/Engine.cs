// Core UIA engine. Design rules taken from the 2026-11-22 research report:
//  1. Warm up Chromium/Electron trees: subscribe UIA events + poll node count until stable.
//  2. One CacheRequest per level (cross-process property reads are the slow part).
//  3. Logical ids are snapshot-scoped; every action RE-RESOLVES a recipe (never caches handles).
//  4. Strict resolution: 0 matches -> NOT_FOUND, >1 -> AMBIGUOUS_MATCH (never guess).
//  5. Every action returns post-state so the caller can assert (snapshot -> act -> verify).
//
// NOTE: written against FlaUI 5.0.0 from memory and NOT compiled/tested (the authoring
// sandbox is Linux). Expect to fix a few API-name compile errors on first build.
using System.Diagnostics;
using System.Drawing;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Runtime.InteropServices;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using FlaUI.UIA3;

namespace OrcaUia;

public sealed record ToolOutput(string Text, JsonNode? StructuredContent = null);

public class ToolError : Exception
{
    public string Code { get; }
    public string? Hint { get; }
    public JsonObject? Details { get; }
    public ToolError(string code, string message, string? hint = null, JsonObject? details = null)
        : base(message) { Code = code; Hint = hint; Details = details; }
}

// Win32 access for what UIA cannot reach: hidden windows, and edit controls whose
// ValuePattern silently drops writes.
internal static class NativeWin
{
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;
    // SW_SHOWNOACTIVATE: show, but do not take the keyboard. 5 would be SW_SHOW, 9 SW_RESTORE.
    public const int SW_SHOWNOACTIVATE = 4;
    // Push a window to the bottom of the z-order without moving, resizing or activating it.
    public static void SinkWithoutActivating(IntPtr h) => SetWindowPos(h, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);

    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    // A newly launched app activates itself on its first ShowWindow no matter what STARTUPINFO
    // asked for, so "never steal the foreground" cannot be done at launch. What we can do is
    // give it straight back: the caller's window is put in front again right after the new
    // window appears, so the person loses the keyboard for a blink instead of for good.
    // SetForegroundWindow alone is refused for a background process, hence the AttachThreadInput
    // dance with whoever holds the foreground right now.
    public static void ForceForeground(IntPtr h)
    {
        if (h == IntPtr.Zero) return;
        var fg = GetForegroundWindow();
        if (fg == h) return;
        uint fgThread = GetWindowThreadProcessId(fg, out _);
        uint myThread = GetCurrentThreadId();
        bool attached = fgThread != 0 && fgThread != myThread && AttachThreadInput(fgThread, myThread, true);
        try { SetForegroundWindow(h); }
        finally { if (attached) AttachThreadInput(fgThread, myThread, false); }
    }

    [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int index, IntPtr value);
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_NOACTIVATE = 0x08000000L;

    // WS_EX_NOACTIVATE: a click or a programmatic focus on this window no longer activates it, so
    // the person's foreground window never moves and there is nothing to "give back" (restoring
    // every step made the driven window flicker between front and back).
    public static bool MakeNonActivating(IntPtr h, out bool ok)
    {
        ok = false;
        if (h == IntPtr.Zero) return false;
        try
        {
            var cur = GetWindowLongPtr(h, GWL_EXSTYLE).ToInt64();
            if ((cur & WS_EX_NOACTIVATE) != 0) { ok = true; return true; }
            SetWindowLongPtr(h, GWL_EXSTYLE, new IntPtr(cur | WS_EX_NOACTIVATE));
            var now = GetWindowLongPtr(h, GWL_EXSTYLE).ToInt64();
            ok = (now & WS_EX_NOACTIVATE) != 0;
            return ok;
        }
        catch (Exception) { return false; }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    public const int STARTF_USESHOWWINDOW = 0x1;
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(string app, string cmdLine, IntPtr pa, IntPtr ta, bool inherit,
        uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);

    // Process.Start cannot ask for SW_SHOWNOACTIVATE, so the very first window of a freshly
    // launched app takes the keyboard. CreateProcessW can: the app comes up without activating.
    public static Process StartWithoutActivating(string path, string args)
    {
        var cmdLine = new StringBuilder("\"").Append(path).Append('"');
        if (!string.IsNullOrWhiteSpace(args)) cmdLine.Append(' ').Append(args.Trim());
        var si = new STARTUPINFO
        {
            cb = Marshal.SizeOf<STARTUPINFO>(),
            dwFlags = STARTF_USESHOWWINDOW,
            wShowWindow = (short)SW_SHOWNOACTIVATE
        };
        var dir = Path.GetDirectoryName(path);
        if (!CreateProcessW(null, cmdLine.ToString(), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, dir, ref si, out var pi))
            throw new ToolError("LAUNCH_FAILED", $"CreateProcessW failed ({Marshal.GetLastWin32Error()}) for {path}",
                "check the path; a .cmd/.bat launcher must be started through cmd.exe");
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return Process.GetProcessById(pi.dwProcessId);
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, string s);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    // Trackbar ground truth. A common-control trackbar has no RangeValuePattern, and its
    // ValuePattern text is a PERCENTAGE (MSAA accValue convention, see IAccessible::get_accValue:
    // "Numeric values returned from scroll bar and trackbar accessible objects indicate percentages").
    // TBM_GETPOS is the only way to learn what the control actually holds.
    public const uint TBM_GETPOS = 0x0400, TBM_GETRANGEMIN = 0x0401, TBM_GETRANGEMAX = 0x0402, TBM_GETLINESIZE = 0x0418;
    public static int TrackBarQuery(IntPtr h, uint msg) => SendMessage(h, msg, IntPtr.Zero, IntPtr.Zero).ToInt32();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    public struct RECT { public int L, T, R, B; }

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    // Milliseconds since the last keyboard/mouse input anywhere on the desktop. TickCount and
    // dwTime are both wrap-around counters, so the uint subtraction stays correct at the wrap.
    public static uint GetIdleMs()
    {
        var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        if (!GetLastInputInfo(ref lii)) return 0; // cannot tell: report "active" so a gate stays closed
        return unchecked((uint)Environment.TickCount - lii.dwTime);
    }
}

public class Recipe
{
    public ControlType Type;
    public string? AutoId;
    public string? Name;
    public string? Anchor; // nearest named ancestor
    public string? RuntimeId;
    public long Generation;
    public long WindowHwnd;
    public string CollectorInstanceId = "";
}

public partial class Engine : IDisposable
{
    readonly UIA3Automation auto = new();
    AutomationElement? win;
    FlaUI.Core.EventHandlers.FocusChangedEventHandlerBase? focusWarmupHandler;
    readonly Dictionary<string, Recipe> recipes = new();
    int idCounter;
    WatchedWindow? attachedIdentity;
    readonly string collectorInstanceId = Guid.NewGuid().ToString("N");
    // app_window list detail is capped here; count always reports the full match total.
    const int WindowListLimit = 20;
    long captureSeq;
    public string NegotiatedProtocolVersion { get; set; } = "2025-03-26";

    // Ruling #1 (0.7.0): bare eN (without snapshot generation/instance qualification) is rejected by default.
    // Temporary migration escape hatch: ORCA_UIA_ALLOW_BARE_ID=1 (will be removed in the next version),
    // unless ORCA_UIA_REJECT_BARE_ID=1 or per-request require_generation=true explicitly enforces rejection.
    static bool AllowBareIdByMigrationEnv =>
        string.Equals(Environment.GetEnvironmentVariable("ORCA_UIA_ALLOW_BARE_ID"), "1", StringComparison.Ordinal);

    static bool RejectBareIdByDefault =>
        string.Equals(Environment.GetEnvironmentVariable("ORCA_UIA_REJECT_BARE_ID"), "1", StringComparison.Ordinal)
        || !AllowBareIdByMigrationEnv;

    // Ruling #2 (0.7.0): Resolve(id) keeps default fallback when snapshot AutomationId disappears in the live tree
    // and always records automation_id_fallback / match_basis; ORCA_UIA_STRICT_AUTOID=1 enables strict mode.
    static bool StrictAutoIdByDefault =>
        string.Equals(Environment.GetEnvironmentVariable("ORCA_UIA_STRICT_AUTOID"), "1", StringComparison.Ordinal);

    sealed record BuildFingerprint(string Version, string Configuration, string GitHead, string GitDirty, bool? GitDirtyBool, string SourceSha256, JsonObject FileHashesJson, string BuildLabel);
    static readonly BuildFingerprint BuildInfo = LoadBuildFingerprint();

    static BuildFingerprint LoadBuildFingerprint()
    {
        var asm = Assembly.GetExecutingAssembly();
        var version = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "0.0.0";
        var meta = asm.GetCustomAttributes<AssemblyMetadataAttribute>()
            .GroupBy(a => a.Key, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.First().Value ?? "", StringComparer.Ordinal);
        string cfg = meta.GetValueOrDefault("OrcaUiaBuildConfig", "Unknown");
        string gitHead = meta.GetValueOrDefault("OrcaUiaGitHead", "unknown");
        string gitDirty = meta.GetValueOrDefault("OrcaUiaGitDirty", "unknown");
        bool? gitDirtyBool = gitDirty == "true" ? true : (gitDirty == "false" ? false : null);
        string rawHashes = meta.GetValueOrDefault("OrcaUiaSrcFileHashes", "");
        var fileHashesJson = new JsonObject();
        foreach (var part in rawHashes.Split('|', StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = part.IndexOf('=');
            if (eq > 0) fileHashesJson[part[..eq]] = part[(eq + 1)..].ToLowerInvariant();
        }
        var canonical = string.Join("\n", fileHashesJson.OrderBy(kv => kv.Key, StringComparer.Ordinal)
            .Select(kv => $"{kv.Key}={kv.Value?.GetValue<string>()}"));
        var srcSha = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical))).ToLowerInvariant();
        var headShort = gitHead.Length >= 8 ? gitHead[..8] : gitHead;
        var dirtyTag = gitDirty == "true" ? "-dirty" : (gitDirty == "false" ? "" : "-untracked");
        var buildLabel = $"{cfg.ToLowerInvariant()}|{version}|{headShort}{dirtyTag}|src:{srcSha[..12]}";
        return new BuildFingerprint(version, cfg, gitHead, gitDirty, gitDirtyBool, srcSha, fileHashesJson, buildLabel);
    }

    void EnsureFocusWarmup()
    {
        focusWarmupHandler ??= auto.RegisterFocusChangedEvent(_ => { });
    }

    static readonly HashSet<ControlType> Interactive = new()
    {
        ControlType.Button, ControlType.Edit, ControlType.CheckBox, ControlType.RadioButton,
        ControlType.ComboBox, ControlType.MenuItem, ControlType.TabItem, ControlType.Hyperlink,
        ControlType.ListItem, ControlType.TreeItem, ControlType.Slider, ControlType.SplitButton
    };

    static readonly HashSet<string> AllowedLaunchKeys = new(StringComparer.Ordinal)
    {
        "path", "args", "title_contains", "force_accessibility", "preload", "preload_ms", "timeout_ms", "foreground_policy"
    };

    static readonly HashSet<string> AllowedAttachKeys = new(StringComparer.Ordinal)
    {
        "title_contains", "pid", "preload", "preload_ms", "foreground_policy"
    };

    static readonly HashSet<string> AllowedWarmupKeys = new(StringComparer.Ordinal)
    {
        "min_nodes", "timeout_ms"
    };

    static readonly HashSet<string> AllowedWindowKeys = new(StringComparer.Ordinal)
    {
        "action", "pid", "title_contains", "class_contains", "foreground_policy", "idle_ms", "settle_ms"
    };

    static readonly HashSet<string> AllowedCdpKeys = new(StringComparer.Ordinal)
    {
        "action", "port", "text", "selector", "expression", "key", "clear_first", "url_contains", "title_contains", "timeout_ms"
    };

    static readonly HashSet<string> AllowedSnapshotFullKeys = new(StringComparer.Ordinal)
    {
        "interactive_only", "max_nodes", "breadth_first", "skip_zero_rect",
        "include_ancestry", "ancestry_max_depth", "ancestry_max_bytes",
        "since", "format", "include_meta"
    };

    static readonly HashSet<string> AllowedActTopKeys = new(StringComparer.Ordinal)
    {
        "id", "path", "input", "target", "type", "name", "name_contains", "aid", "automation_id",
        "anchor", "index", "action", "text", "unit", "steps", "changes", "stop_on_error",
        "foreground_policy", "idle_ms", "settle_ms",
        "generation", "snapshot_generation", "snapshot", "collector_instance_id", "instance_id", "require_generation",
        "include_ancestry"
    };

    static readonly HashSet<string> AllowedActTargetKeys = new(StringComparer.Ordinal)
    {
        "path", "id", "type", "name", "name_contains", "aid", "automation_id", "anchor", "index",
        "generation", "snapshot_generation", "snapshot", "collector_instance_id", "instance_id", "require_generation"
    };

    static readonly HashSet<string> AllowedActStepKeys = new(StringComparer.Ordinal)
    {
        "action", "id", "path", "input", "target", "type", "name", "name_contains", "aid", "automation_id",
        "anchor", "index", "text", "unit", "foreground_policy", "idle_ms", "settle_ms",
        "generation", "snapshot_generation", "snapshot", "collector_instance_id", "instance_id", "require_generation"
    };

    static readonly HashSet<string> AllowedWaitStepKeys = new(StringComparer.Ordinal)
    {
        "action", "name_contains", "state", "timeout_ms", "foreground_policy"
    };

    static readonly HashSet<string> AllowedWaitKeys = new(StringComparer.Ordinal)
    {
        "name_contains", "state", "timeout_ms"
    };

    static readonly HashSet<string> AllowedShotKeys = new(StringComparer.Ordinal)
    {
        "path", "pid", "title_contains"
    };

    CacheRequest NewCache(TreeScope scope)
    {
        var cr = new CacheRequest { TreeScope = scope, AutomationElementMode = AutomationElementMode.Full };
        var p = auto.PropertyLibrary.Element;
        cr.Add(p.Name); cr.Add(p.AutomationId); cr.Add(p.ControlType);
        cr.Add(p.BoundingRectangle); cr.Add(p.IsOffscreen); cr.Add(p.IsEnabled);
        return cr;
    }

    public string Dispatch(string tool, JsonObject a) => DispatchWithMeta(tool, a).Text;

    public ToolOutput DispatchWithMeta(string tool, JsonObject a)
    {
        var injectInternal = Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_INTERNAL_ERROR");
        if (!string.IsNullOrEmpty(injectInternal) && (injectInternal == "1" || string.Equals(injectInternal, tool, StringComparison.Ordinal)))
            throw new InvalidOperationException($"Injected internal fault for tool '{tool}'.");
        return tool switch
        {
            "app_attach" => new ToolOutput(Attach(a)),
            "app_launch" => new ToolOutput(Launch(a)),
            "app_warmup" => new ToolOutput(Warmup(a)),
            "app_window" => new ToolOutput(Window(a)),
            "app_cdp" => new ToolOutput(Cdp(a)),
            "app_snapshot" => OptionalString(a, "since") is null ? SnapshotWithMeta(a) : SnapshotDeltaWithMeta(a),
            "app_events" => EventsWithMeta(a),
            "app_act" => ActWithMeta(a),
            "app_wait" => new ToolOutput(Wait(a)),
            "app_shot" => new ToolOutput(Shot(a)),
            _ => throw new ToolError("UNKNOWN_TOOL", $"Tool '{tool}' is not registered.", "Call tools/list and use one of the tool names returned by the server.")
        };
    }

    // ---------- attach / launch ----------

    AutomationElement? FindWindow(int? pid, string? titleContains)
    {
        // Picking the first match is not enough: apps carry tray stubs, IME windows and
        // invisible 15x15 helpers under the same pid (cc-switch's real window was hidden and
        // the match landed on a 15x15 stub with zero nodes). Take the biggest plausible one.
        var big = Pick(pid, titleContains, skipTiny: true);
        // A minimized window can report a degenerate rect, so a size filter alone would
        // make it unreachable; fall back to the biggest of whatever matched.
        return big ?? Pick(pid, titleContains, skipTiny: false);
    }

    AutomationElement? Pick(int? pid, string? titleContains, bool skipTiny)
    {
        AutomationElement? best = null;
        long bestArea = -1;
        var desktop = auto.GetDesktop();
        var keepBase = new List<AutomationElement?> { win, lastSnapshotWindow };
        foreach (var watch in watches.Values) keepBase.Add(watch.Root);
        var keepArr = keepBase.ToArray();
        try
        {
            foreach (var w in desktop.FindAllChildren())
            {
                string title; int wpid; Rectangle r;
                try
                {
                    title = w.Properties.Name.ValueOrDefault ?? "";
                    wpid = w.Properties.ProcessId.ValueOrDefault;
                    r = w.BoundingRectangle;
                }
                catch (Exception) { ReleaseElement(w, keepArr); continue; }
                if (pid.HasValue && wpid != pid.Value) { ReleaseElement(w, keepArr); continue; }
                if (titleContains != null && !title.Contains(titleContains, StringComparison.OrdinalIgnoreCase)) { ReleaseElement(w, keepArr); continue; }
                if (skipTiny && (r.Width < 80 || r.Height < 60)) { ReleaseElement(w, keepArr); continue; } // tray stubs / IME / message windows
                long area = (long)Math.Max(r.Width, 0) * Math.Max(r.Height, 0);
                if (area > bestArea)
                {
                    if (best != null) ReleaseElement(best, keepArr);
                    bestArea = area; best = w;
                }
                else
                {
                    ReleaseElement(w, keepArr);
                }
            }
        }
        finally
        {
            var deskKeep = best is null ? keepArr : keepArr.Append(best).ToArray();
            ReleaseElement(desktop, deskKeep);
        }
        return best;
    }

    // Electron/Chromium build the accessibility tree lazily: right after attaching, UIA
    // only sees the window frame. Asking for the node count a few times makes the app
    // build it. Cheap on native apps (the count is stable on the first poll).
    int Preload(int maxMs = 1500)
    {
        var sw = Stopwatch.StartNew();
        int prev = -1, cur = CountNodes(), stable = 0;
        while (sw.ElapsedMilliseconds < maxMs)
        {
            Thread.Sleep(150);
            cur = CountNodes();
            if (cur == prev) { if (++stable >= 2) break; }
            else { stable = 0; prev = cur; }
        }
        return cur;
    }

    const string ZeroNodesPreloadWarning = "窗口已附加,本轮预加载未观察到 UIA 节点。请先核对返回的 HWND;若窗口正确且已可见,用全量 app_snapshot 复查。";

    string Attach(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedAttachKeys);
        var title = OptionalNonEmptyFilter(a, "title_contains");
        var pid = OptionalInt(a, "pid");
        var fgPolicy = OptionalForegroundPolicy(a, allowIdle: false);
        bool preloadSampled = OptionalBoolOrDefault(a, "preload", true);
        int preloadMsLimit = OptionalIntOrDefault(a, "preload_ms", 1500);
        if (title == null && pid == null) throw new ToolError("BAD_ARGS", "Neither title_contains nor pid was provided.", "Pass title_contains or pid; call app_window with action=\"list\" to inspect available windows.");
        win = FindWindow(pid, title) ?? throw new ToolError(
            "WINDOW_NOT_FOUND",
            "No attachable UIA top-level window was found (app_window enumerates a broader Win32 set that does not guarantee attachability).",
            "app_window action=\"list\" uses Win32 EnumWindows (including hidden visible:false windows, zero-rect/tool/IME/cloaked/background helpers, and UIPI-protected windows; up to 20 items returned), so being listed by app_window does not guarantee app_attach can attach. app_attach only searches UIA desktop direct children with readable UIA Name, ProcessId, and BoundingRectangle (matching pid and case-insensitive UIA Name substring title_contains, preferring >=80x60 before smaller rects). Check app_window list for visible:true, non-zero rect, and non-elevated windows; if visible:false, call app_window action=\"show\" first and retry app_attach (or attach by owner pid for UWP/packaged apps).");
        long gen = AdvanceGeneration(clearRecipes: true, clearLastSnapshot: true);
        IntPtr hw = IntPtr.Zero;
        try { hw = new IntPtr(win.Properties.NativeWindowHandle.ValueOrDefault); } catch (Exception) { }
        // Attaching to a window someone else started: make it non-activating too, so UIA pattern
        // actions cannot pull the foreground away from whoever is typing.
        if (fgPolicy != "allow")
        {
            NativeWin.MakeNonActivating(hw, out _);
        }
        // Subscribing to UIA events makes UiaClientsAreListening() true -> Chromium builds its tree.
        EnsureFocusWarmup();
        var sw = Stopwatch.StartNew();
        int? nodes = preloadSampled ? Preload(preloadMsLimit) : null;
        long preloadMs = sw.ElapsedMilliseconds;
        int[]? rect = null;
        if (hw != IntPtr.Zero && NativeWin.GetWindowRect(hw, out var rc))
            rect = new[] { rc.L, rc.T, rc.R - rc.L, rc.B - rc.T };
        int attachedPid = win.Properties.ProcessId.ValueOrDefault;
        string? attachedTitle = win.Properties.Name.ValueOrDefault;
        attachedIdentity = attachedPid > 0 ? new WatchedWindow(attachedPid, attachedTitle, hw.ToInt64()) : null;
        var res = new JsonObject
        {
            ["attached"] = attachedTitle,
            ["pid"] = attachedPid,
            ["hwnd"] = "0x" + hw.ToString("X"),
            ["rect"] = rect is null ? null : new JsonArray(rect[0], rect[1], rect[2], rect[3]),
            ["nodes"] = nodes is int n ? (JsonNode)n : null,
            ["preload_sampled"] = preloadSampled,
            ["preload_ms"] = preloadMs,
            ["collector_instance_id"] = collectorInstanceId,
            ["snapshot_generation"] = gen,
            ["snapshot_token"] = $"g{gen}:{collectorInstanceId}"
        };
        if (preloadSampled && nodes == 0)
            res["warning"] = ZeroNodesPreloadWarning;
        return res.ToJsonString();
    }

    string Launch(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedLaunchKeys);
        var path = RequiredString(a, "path", "Pass the executable's absolute path in path.");
        if (string.IsNullOrWhiteSpace(path))
            throw new ToolError("BAD_ARGS", "Invalid parameter 'path': expected non-empty executable path, got empty string.", "Pass the executable's absolute path in path.");
        var args = OptionalStringOrDefault(a, "args", "");
        // For Electron/Chromium hosts you start yourself, this makes the AX tree eager.
        // Only Chromium-based hosts understand the flag; anything else treats it as a file
        // name (notepad opened a "file not found" dialog). Default: add it only for known
        // Chromium hosts, and let the caller force it on or off explicitly.
        var force = OptionalBool(a, "force_accessibility") ?? LooksLikeChromium(path);
        var title = OptionalNonEmptyFilter(a, "title_contains"); // needed when the launcher exits (e.g. code.cmd)
        int timeoutMs = OptionalPositiveIntOrDefault(a, "timeout_ms", 30000);
        var fgPolicy = OptionalForegroundPolicy(a, allowIdle: false);
        bool keepForeground = fgPolicy == "allow";
        bool preloadSampled = OptionalBoolOrDefault(a, "preload", true);
        int preloadMsLimit = OptionalIntOrDefault(a, "preload_ms", 1500);
        if (force) args += " --force-renderer-accessibility";
        // Launch without activating: no restore-and-raise on the first window either.
        var fgBefore = NativeWin.GetForegroundWindow();
        var proc = NativeWin.StartWithoutActivating(path, args);
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            var w = FindWindow(title == null ? proc.Id : null, title);
            if (w != null)
            {
                win = w; attachedIdentity = null;
                long gen = AdvanceGeneration(clearRecipes: true, clearLastSnapshot: true);
                EnsureFocusWarmup();
                // Report the window owner's pid, not the launcher's: launchers (and
                // packaged apps) exit at once and a different process owns the window.
                // Property reads can throw on a just-created element; fall back to the launcher's pid.
                int ownerPid;
                string ownerName;
                try { ownerPid = w.Properties.ProcessId.ValueOrDefault; ownerName = w.Properties.Name.ValueOrDefault; }
                catch (Exception) { ownerPid = proc.Id; ownerName = null; }
                // The app has just activated itself; hand the keyboard straight back to whoever
                // had it. Once only: the window is made non-activating so it will not grab again,
                // which is what used to make it flicker front/back on every step.
                IntPtr hw = IntPtr.Zero;
                try { hw = new IntPtr(w.Properties.NativeWindowHandle.ValueOrDefault); } catch (Exception) { }
                bool noActivate = false;
                if (!keepForeground)
                {
                    noActivate = NativeWin.MakeNonActivating(hw, out _);
                    NativeWin.ForceForeground(fgBefore);
                }
                int? preloaded = preloadSampled ? Preload(preloadMsLimit) : null;
                // The app's first window can still activate during its own startup; one more
                // hand-back, and only if the foreground really moved.
                if (!keepForeground) NativeWin.ForceForeground(fgBefore);
                var res = new JsonObject
                {
                    ["launched"] = true,
                    ["pid"] = ownerPid,
                    ["launcher_pid"] = proc.Id,
                    ["hwnd"] = "0x" + hw.ToString("X"),
                    ["window"] = ownerName,
                    ["nodes"] = preloaded is int n ? (JsonNode)n : null,
                    ["preload_sampled"] = preloadSampled,
                    ["non_activating"] = noActivate,
                    ["collector_instance_id"] = collectorInstanceId,
                    ["snapshot_generation"] = gen,
                    ["snapshot_token"] = $"g{gen}:{collectorInstanceId}"
                };
                if (preloadSampled && preloaded == 0)
                    res["warning"] = ZeroNodesPreloadWarning;
                return res.ToJsonString();
            }
            // Launcher exited without a title to search by: it handed off (UWP, or an
            // existing browser main process took the request). Fail fast instead of
            // waiting the full timeout.
            if (title == null && proc.HasExited)
                throw new ToolError("LAUNCH_HANDED_OFF", "launcher exited before a window appeared",
                    "the app was probably handed off to an existing process or is a UWP package; retry with title_contains, or attach by pid");
            Thread.Sleep(250);
        }
        throw new ToolError("WINDOW_TIMEOUT", "no window appeared", "pass title_contains if the launcher spawns another process");
    }

    // ---------- CDP: the only way into a Chromium/Electron editor ----------

    // A contenteditable has no Value pattern and is not an HWND, so neither UIA nor a Win32
    // message can put text in it. The renderer's own DevTools protocol can: Input.insertText
    // writes inside the page, with no OS keyboard and no mouse.
    // Requires the app to have been started with --remote-debugging-port=<port>.
    string Cdp(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedCdpKeys);
        var action = OptionalStringOrDefault(a, "action", "targets");
        var port = OptionalIntOrDefault(a, "port", 9222);
        var root = "http://127.0.0.1:" + port;
        var rawTimeoutMs = OptionalPositiveInt(a, "timeout_ms");
        var timeoutMs = rawTimeoutMs ?? 15000;
        var sel = OptionalStringOrDefault(a, "selector", "[contenteditable=\"true\"]");
        var urlFilter = OptionalNonEmptyFilter(a, "url_contains");
        var titleFilter = OptionalNonEmptyFilter(a, "title_contains");
        var exprArg = OptionalString(a, "expression");
        var textArg = OptionalString(a, "text");
        var clearFirst = OptionalBoolOrDefault(a, "clear_first", false);
        var keyArg = OptionalStringOrDefault(a, "key", "Enter");
        var selJs = JsonSerializer.Serialize(sel);

        string listText;
        try
        {
            using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromMilliseconds(Math.Min(timeoutMs, 8000)) };
            listText = http.GetStringAsync(root + "/json/list").GetAwaiter().GetResult();
        }
        catch (Exception e)
        {
            throw new ToolError("CDP_UNAVAILABLE", "cannot reach " + root + "/json/list: " + e.Message,
                "start the app with --remote-debugging-port=" + port + " (Electron/Chromium only)");
        }

        var pages = (JsonNode.Parse(listText) as JsonArray)?.OfType<JsonObject>()
            .Where(t => (string?)t["type"] == "page").ToList() ?? new List<JsonObject>();
        JsonObject pick = null;
        foreach (var t in pages)
        {
            if (urlFilter != null && !((string?)t["url"] ?? "").Contains(urlFilter, StringComparison.OrdinalIgnoreCase)) continue;
            if (titleFilter != null && !((string?)t["title"] ?? "").Contains(titleFilter, StringComparison.OrdinalIgnoreCase)) continue;
            pick = t; break;
        }

        if (action == "targets")
            return Json(new
            {
                count = pages.Count,
                targets = pages.Select(t => new { title = (string?)t["title"] ?? "", url = (string?)t["url"] })
            });
        if (pick == null)
            throw new ToolError("CDP_NO_TARGET", "No page target matched the supplied filters.", "Call app_cdp with action=\"targets\" to list pages, then pass a matching url_contains or title_contains.");

        var wsUrl = (string?)pick["webSocketDebuggerUrl"];
        if (wsUrl == null) throw new ToolError("CDP_NO_TARGET", "The selected page target has no WebSocket debugger URL.", "Restart the app with --remote-debugging-port enabled, then call app_cdp with action=\"targets\" to inspect available pages.");

        using var ws = new System.Net.WebSockets.ClientWebSocket();
        var cts = new System.Threading.CancellationTokenSource(timeoutMs);
        try { ws.ConnectAsync(new Uri(wsUrl), cts.Token).GetAwaiter().GetResult(); }
        catch (Exception e) { throw new ToolError("CDP_CONNECT", "The DevTools WebSocket connection failed: " + e.Message, "Call app_cdp with action=\"targets\" to confirm the page is still available, then restart the app with remote debugging enabled if needed."); }

        int nextId = 0;
        JsonObject Call(string method, JsonObject prms)
        {
            nextId++;
            var msg = new JsonObject { ["id"] = nextId, ["method"] = method, ["params"] = prms }.ToJsonString();
            var bytes = Encoding.UTF8.GetBytes(msg);
            ws.SendAsync(new ArraySegment<byte>(bytes), System.Net.WebSockets.WebSocketMessageType.Text, true, cts.Token)
              .GetAwaiter().GetResult();
            var buf = new byte[1 << 16];
            while (true)
            {
                var sb = new StringBuilder();
                System.Net.WebSockets.WebSocketReceiveResult r;
                do
                {
                    r = ws.ReceiveAsync(new ArraySegment<byte>(buf), cts.Token).GetAwaiter().GetResult();
                    sb.Append(Encoding.UTF8.GetString(buf, 0, r.Count));
                } while (!r.EndOfMessage);
                var node = JsonNode.Parse(sb.ToString()) as JsonObject;
                if (node == null) continue;
                if ((int?)node["id"] == nextId) return node;
            }
        }

        string JsEval(string expr)
        {
            var node = Call("Runtime.evaluate", new JsonObject
            {
                ["expression"] = expr, ["returnByValue"] = true, ["awaitPromise"] = true
            });
            if (node["error"] is JsonObject err)
                throw new ToolError("CDP_ERROR", err.ToJsonString(), "Check the DevTools method and its parameters against the current page, then call app_cdp with a valid action and arguments.");
            var res = node["result"] as JsonObject;
            if (res?["exceptionDetails"] is JsonObject exc)
                return "EXC " + ((string?)exc["text"] ?? "");
            return (res?["result"] as JsonObject)?["value"]?.ToString() ?? "";
        }

        void SendKey(string key, string code, int vk)
        {
            foreach (var type in new[] { "keyDown", "keyUp" })
                Call("Input.dispatchKeyEvent", new JsonObject
                {
                    ["type"] = type, ["key"] = key, ["code"] = code,
                    ["windowsVirtualKeyCode"] = vk, ["nativeVirtualKeyCode"] = vk
                });
        }

        string FocusEditor() => JsEval(
            "(()=>{const e=document.querySelector(" + selJs + ");if(!e)return 'NOTFOUND';e.focus();return 'ok';})()");

        string ReadEditor() => JsEval(
            "(()=>{const e=document.querySelector(" + selJs + ");return e?(e.value!==undefined?e.value:(e.innerText||'')):'';})()");

        string SelectAll() => JsEval(
            "(()=>{const e=document.querySelector(" + selJs + ");if(!e)return 'NOTFOUND';e.focus();const s=getSelection(),r=document.createRange();r.selectNodeContents(e);s.removeAllRanges();s.addRange(r);return 'ok';})()");

        switch (action)
        {
            case "focus":
            {
                var f = FocusEditor();
                return Json(new { ok = f == "ok", used = "js_focus", focused = f != "NOTFOUND" });
            }
            case "eval":
            {
                var expr = exprArg ?? throw new ToolError("BAD_ARGS", "The required expression argument is missing.", "Pass a JavaScript expression in expression for app_cdp action=\"eval\".");
                return Json(new { ok = true, value = JsEval(expr) });
            }
            case "insert_text":
            case "type":
            {
                var text = textArg ?? throw new ToolError("BAD_ARGS", "The required text argument is missing.", "Pass the text to insert in text.");
                if (FocusEditor() == "NOTFOUND" && text.Length > 0)
                    throw new ToolError("CDP_NO_EDITOR", "no element matched " + sel,
                        "pass selector, e.g. [contenteditable=\"true\"] or textarea");
                if (clearFirst)
                {
                    SelectAll();
                    SendKey("Backspace", "Backspace", 8);
                }
                if (text.Length > 0) Call("Input.insertText", new JsonObject { ["text"] = text });
                return Json(new { ok = true, action, used = "cdp_insert_text", input = "renderer", value = ReadEditor() });
            }
            case "clear":
            {
                SelectAll();
                SendKey("Backspace", "Backspace", 8);
                return Json(new { ok = true, action = "clear", value = ReadEditor() });
            }
            case "click":
            {
                // DOM click: for buttons and rows that only exist inside the page, where the
                // UIA tree has nothing to address (or the same name repeats ten times).
                var r = JsEval("(()=>{const e=document.querySelector(" + selJs + ");if(!e)return 'NOTFOUND';e.click();return 'ok';})()");
                if (r == "NOTFOUND")
                    throw new ToolError("CDP_NO_ELEMENT", "no element matched " + sel, "pass a CSS selector that exists in the page");
                return Json(new { ok = true, action = "click", used = "js_click", selector = sel });
            }
            case "wait_for":
            {
                // Poll a selector instead of sleeping a fixed time after a click.
                var waitMs = rawTimeoutMs ?? 10000;
                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < waitMs)
                {
                    var hit = JsEval("(()=>{return document.querySelector(" + selJs + ") ? 'yes' : 'no';})()");
                    if (hit == "yes")
                        return Json(new { ok = true, action = "wait_for", selector = sel, waited_ms = sw.ElapsedMilliseconds });
                    Thread.Sleep(150);
                }
                throw new ToolError("CDP_TIMEOUT", "selector never appeared: " + sel,
                    "check the page state with action:\"eval\" or a longer timeout_ms");
            }
            case "key":
            {
                var key = keyArg;
                string code;
                int vk;
                switch (key)
                {
                    case "Enter": code = "Enter"; vk = 13; break;
                    case "Tab": code = "Tab"; vk = 9; break;
                    case "Escape": code = "Escape"; vk = 27; break;
                    case "Backspace": code = "Backspace"; vk = 8; break;
                    case "ArrowDown": code = "ArrowDown"; vk = 40; break;
                    case "ArrowUp": code = "ArrowUp"; vk = 38; break;
                    default: code = key; vk = 0; break;
                }
                FocusEditor();
                SendKey(key, code, vk);
                return Json(new { ok = true, action = "key", key, input = "renderer" });
            }
            default:
                throw new ToolError("BAD_ARGS", "The requested app_cdp action is not supported.", "Set action to targets, eval, focus, insert_text, clear, click, wait_for, or key.");
        }
    }

    // ---------- windows that UIA cannot see (hidden / tray) ----------

    // A hidden window is not part of the UIA desktop tree, so attach can never reach it, but
    // the HWND is still there and ShowWindow on it costs nothing: no tray click, no real mouse.
    sealed class WinInfo
    {
        public IntPtr H;
        public string Title = "";
        public string Cls = "";
        public int Pid;
        public bool Visible;
        public NativeWin.RECT Rect;
        public long Area => (long)Math.Max(0, Rect.R - Rect.L) * Math.Max(0, Rect.B - Rect.T);
    }

    string Window(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedWindowKeys);
        var action = OptionalStringOrDefault(a, "action", "list");
        if (action is not ("list" or "show" or "hide" or "focus"))
            throw new ToolError("BAD_ARGS", "The requested app_window action is not supported.", "Set action to \"list\", \"show\", \"hide\", or \"focus\".");
        var pid = OptionalInt(a, "pid");
        var title = OptionalNonEmptyFilter(a, "title_contains");
        var cls = OptionalNonEmptyFilter(a, "class_contains");
        var fgPolicy = OptionalForegroundPolicy(a, allowIdle: true);
        _ = OptionalInt(a, "idle_ms");
        int settleMs = OptionalIntOrDefault(a, "settle_ms", 400);
        var all = new List<WinInfo>();
        NativeWin.EnumWindows((h, _) =>
        {
            var w = new WinInfo { H = h };
            NativeWin.GetWindowThreadProcessId(h, out uint p);
            w.Pid = (int)p;
            var tb = new StringBuilder(512); NativeWin.GetWindowText(h, tb, 512); w.Title = tb.ToString();
            var cb = new StringBuilder(256); NativeWin.GetClassName(h, cb, 256); w.Cls = cb.ToString();
            w.Visible = NativeWin.IsWindowVisible(h);
            NativeWin.GetWindowRect(h, out w.Rect);
            all.Add(w);
            return true;
        }, IntPtr.Zero);

        IEnumerable<WinInfo> q = all;
        if (pid.HasValue) q = q.Where(w => w.Pid == pid.Value);
        if (title != null) q = q.Where(w => w.Title.Contains(title, StringComparison.OrdinalIgnoreCase));
        if (cls != null) q = q.Where(w => w.Cls.Contains(cls, StringComparison.OrdinalIgnoreCase));
        var hits = q.OrderByDescending(w => w.Area).ToList();

        if (action == "list")
            return Json(new
            {
                count = hits.Count,
                // The contract caps the detail list at 20 and keeps count as the full
                // match total. Say so explicitly: a caller comparing count with
                // windows.length would otherwise read the gap as "those windows vanished".
                returned = Math.Min(hits.Count, WindowListLimit),
                truncated = hits.Count > WindowListLimit,
                windows = hits.Take(WindowListLimit).Select(w => new
                {
                    hwnd = "0x" + w.H.ToString("X"),
                    title = Trunc(w.Title),
                    klass = w.Cls,
                    pid = w.Pid,
                    visible = w.Visible,
                    rect = new[] { w.Rect.L, w.Rect.T, w.Rect.R - w.Rect.L, w.Rect.B - w.Rect.T }
                })
            });

        var best = hits.FirstOrDefault()
            ?? throw new ToolError("WINDOW_NOT_FOUND", "No matching Win32 top-level window was found.",
                "Call app_window with action=\"list\" using the same pid, title_contains, or class_contains filters to verify matching Win32 EnumWindows entries (hidden windows are included; total count, up to 20 items).");
        bool before = best.Visible;
        // Showing a window is not a reason to take the keyboard away from whoever is typing.
        // Default: show without activating, then sink to the bottom of the z-order. Only an
        // explicit foreground_policy:"allow" gets the old restore-and-raise behaviour.
        if (action == "show")
        {
            if (fgPolicy == "allow")
            {
                NativeWin.ShowWindow(best.H, 9 /* SW_RESTORE */);
                NativeWin.SetForegroundWindow(best.H);
            }
            else
            {
                NativeWin.ShowWindow(best.H, NativeWin.SW_SHOWNOACTIVATE);
                NativeWin.SinkWithoutActivating(best.H);
            }
        }
        else if (action == "hide") NativeWin.ShowWindow(best.H, 0 /* SW_HIDE */);
        else if (action == "focus")
        {
            AssertForegroundAllowed(a, "app_window.focus");
            NativeWin.SetForegroundWindow(best.H);
        }
        else throw new ToolError("BAD_ARGS", "The requested app_window action is not supported.", "Set action to \"list\", \"show\", \"hide\", or \"focus\".");

        Thread.Sleep(settleMs);
        NativeWin.GetWindowRect(best.H, out var after);
        return Json(new
        {
            ok = true,
            action,
            hwnd = "0x" + best.H.ToString("X"),
            title = Trunc(best.Title),
            klass = best.Cls,
            pid = best.Pid,
            was_visible = before,
            visible_now = NativeWin.IsWindowVisible(best.H),
            rect = new[] { after.L, after.T, after.R - after.L, after.B - after.T },
            hint = "now call app_attach with title_contains to read the tree"
        });
    }

    // ---------- screenshot ----------

    // A PNG of one window, for clients that can actually look at pixels. PrintWindow with
    // PW_RENDERFULLCONTENT works on windows that are partly covered; when it fails (some
    // DWM/composited surfaces), fall back to copying the screen region.
    string Shot(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedShotKeys);
        var path = RequiredString(a, "path", "Pass an absolute .png output path in path, for example C:/tmp/window.png.");
        if (string.IsNullOrWhiteSpace(path))
            throw new ToolError("BAD_ARGS", "Invalid parameter 'path': expected non-empty file path, got empty string.", "Pass an absolute .png output path in path, for example C:/tmp/window.png.");
        var pid = OptionalInt(a, "pid");
        var title = OptionalNonEmptyFilter(a, "title_contains");
        var all = new List<WinInfo>();
        NativeWin.EnumWindows((h, _) =>
        {
            var w = new WinInfo { H = h };
            NativeWin.GetWindowThreadProcessId(h, out uint p);
            w.Pid = (int)p;
            var tb = new StringBuilder(512); NativeWin.GetWindowText(h, tb, 512); w.Title = tb.ToString();
            NativeWin.GetWindowRect(h, out w.Rect);
            w.Visible = NativeWin.IsWindowVisible(h);
            all.Add(w);
            return true;
        }, IntPtr.Zero);

        var hit = all.Where(w => pid == null || w.Pid == pid)
                     .Where(w => title == null || w.Title.Contains(title, StringComparison.OrdinalIgnoreCase))
                     .Where(w => w.Area > 0)
                     .OrderByDescending(w => w.Visible).ThenByDescending(w => w.Area)
                     .Select(w => (WinInfo?)w).FirstOrDefault()
            ?? throw new ToolError("WINDOW_NOT_FOUND", "No Win32 top-level window with non-zero area matched the supplied filters.",
                "Call app_window with action=\"list\" to verify pid and title_contains (app_window lists Win32 EnumWindows including hidden windows, total count, up to 20 items; app_shot additionally requires width*height > 0).");

        if (NativeWin.IsIconic(hit.H))
            throw new ToolError("WINDOW_MINIMIZED", "The selected window is minimized.", "The window is minimized; restore it first (SW_RESTORE) and retry.");
        NativeWin.GetWindowRect(hit.H, out var rc);
        int w2 = rc.R - rc.L, h2 = rc.B - rc.T;
        if (w2 <= 0 || h2 <= 0) throw new ToolError("WINDOW_TOO_SMALL", $"The selected window has a {w2}x{h2} rectangle.", "Restore the window to a non-minimized size, then call app_shot again.");
        string used = "printwindow";
        using var bmp = new Bitmap(w2, h2);
        using (var g = Graphics.FromImage(bmp))
        {
            IntPtr hdc = g.GetHdc();
            bool ok;
            try { ok = NativeWin.PrintWindow(hit.H, hdc, 2 /* PW_RENDERFULLCONTENT */); }
            finally { g.ReleaseHdc(hdc); }
            if (!ok)
                // No screen-copy fallback on purpose: copying the screen region would hand back
                // whatever the person has in front of that window, not the window itself.
                throw new ToolError("SHOT_FAILED", "PrintWindow could not render this window",
                    "the window may be minimised or on another desktop; restore it without activating, or use app_cdp Page.captureScreenshot for Electron");
        }
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        bmp.Save(path, System.Drawing.Imaging.ImageFormat.Png);
        return Json(new
        {
            ok = true,
            path = Path.GetFullPath(path),
            width = w2,
            height = h2,
            title = Trunc(hit.Title),
            pid = hit.Pid,
            visible = hit.Visible,
            method = used
        });
    }

    // ---------- warmup ----------

    int CountNodes()
    {
        using (NewCache(TreeScope.Element).Activate())
            return Win().FindAllDescendants().Length;
    }

    string Warmup(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedWarmupKeys);
        int minNodes = OptionalIntOrDefault(a, "min_nodes", 200);
        int timeout = OptionalPositiveIntOrDefault(a, "timeout_ms", 25000);
        var sw = Stopwatch.StartNew();
        int cold = CountNodes(), prev = cold, cur = cold, stableRuns = 0;
        while (sw.ElapsedMilliseconds < timeout)
        {
            Thread.Sleep(500);
            cur = CountNodes();
            stableRuns = cur == prev ? stableRuns + 1 : 0;
            prev = cur;
            if (cur >= minNodes && stableRuns >= 2) break;
        }
        return Json(new { cold_nodes = cold, stable_nodes = cur, elapsed_ms = sw.ElapsedMilliseconds, ready = cur >= minNodes });
    }

    // ---------- snapshot ----------

    internal static string? TryReadRuntimeId(AutomationElement el, out string status)
    {
        if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_RUNTIME_ID_MISSING_NAME") is string missingName
            && !string.IsNullOrEmpty(missingName))
        {
            try
            {
                var nm = el.Properties.Name.ValueOrDefault;
                if (string.Equals(nm, missingName, StringComparison.Ordinal))
                {
                    status = "missing";
                    return null;
                }
            }
            catch { }
        }
        try
        {
            var key = el.FrameworkAutomationElement.RuntimeId.ValueOrDefault;
            if (key is { Length: > 0 })
            {
                status = "ok";
                return string.Join(".", key);
            }
            status = "missing";
            return null;
        }
        catch (Exception)
        {
            status = "unreadable";
            return null;
        }
    }

    JsonObject CurrentWindowJson(WatchedWindow? windowOverride = null)
    {
        if (windowOverride != null)
        {
            return new JsonObject
            {
                ["hwnd"] = "0x" + new IntPtr(windowOverride.hwnd).ToString("X"),
                ["hwnd_dec"] = windowOverride.hwnd,
                ["pid"] = windowOverride.pid,
                ["title"] = windowOverride.title
            };
        }
        long hwnd = 0;
        int pid = 0;
        string? title = null;
        if (win != null)
        {
            try { hwnd = win.Properties.NativeWindowHandle.ValueOrDefault; } catch { }
            try { pid = win.Properties.ProcessId.ValueOrDefault; } catch { }
            try { title = win.Properties.Name.ValueOrDefault; } catch { }
        }
        return new JsonObject
        {
            ["hwnd"] = "0x" + new IntPtr(hwnd).ToString("X"),
            ["hwnd_dec"] = hwnd,
            ["pid"] = pid,
            ["title"] = title
        };
    }

    JsonObject BuildCaptureEnvelope(string tool, JsonObject effectiveParams, JsonObject counts, JsonObject scope, WatchedWindow? windowOverride = null)
    {
        var seq = Interlocked.Increment(ref captureSeq);
        var captureId = $"cap_{seq}_{Guid.NewGuid().ToString("N")[..12]}";
        var capturedAt = DateTimeOffset.Now.ToString("o");
        long gen;
        lock (snapshotCtxGate) gen = snapshotGeneration;
        return new JsonObject
        {
            ["capture_id"] = captureId,
            ["captured_at"] = capturedAt,
            ["tool"] = tool,
            ["collector"] = new JsonObject
            {
                ["instance_id"] = collectorInstanceId,
                ["name"] = "orca-uia",
                ["version"] = BuildInfo.Version,
                ["build"] = BuildInfo.BuildLabel,
                ["build_fingerprint"] = new JsonObject
                {
                    ["configuration"] = BuildInfo.Configuration,
                    ["git_head"] = BuildInfo.GitHead,
                    ["git_dirty"] = BuildInfo.GitDirtyBool,
                    ["source_sha256"] = BuildInfo.SourceSha256,
                    ["source_files"] = BuildInfo.FileHashesJson.DeepClone()
                }
            },
            ["protocol_version"] = NegotiatedProtocolVersion,
            ["window"] = CurrentWindowJson(windowOverride),
            ["snapshot_generation"] = gen,
            ["snapshot_token"] = $"g{gen}:{collectorInstanceId}",
            ["effective_params"] = effectiveParams,
            ["counts"] = counts,
            ["scope"] = scope
        };
    }

    string Snapshot(JsonObject a) => SnapshotWithMeta(a).Text;

    ToolOutput SnapshotWithMeta(JsonObject a)
    {
        RejectUnknownKeys(a, AllowedSnapshotFullKeys);
        bool interactiveOnly = OptionalBoolOrDefault(a, "interactive_only", true);
        int maxNodes = OptionalIntOrDefault(a, "max_nodes", 600);
        bool breadthFirst = OptionalBoolOrDefault(a, "breadth_first", false);
        bool skipZeroRect = OptionalBoolOrDefault(a, "skip_zero_rect", false);
        bool includeAncestry = ParseOptionalBoolArg(a, "include_ancestry", false);
        string format = OptionalStringOrDefault(a, "format", "text").Trim().ToLowerInvariant();
        bool includeMeta = OptionalBoolOrDefault(a, "include_meta", false);

        int ancestryMaxDepth = DefaultAncestryMaxDepth;
        int ancestryMaxBytes = DefaultAncestryMaxBytes;
        if (includeAncestry)
        {
            ancestryMaxDepth = ResolveAncestryBudgetParam(a, "ancestry_max_depth", "ORCA_UIA_ANCESTRY_MAX_DEPTH",
                DefaultAncestryMaxDepth, MinAncestryMaxDepth, MaxAncestryMaxDepth);
            ancestryMaxBytes = ResolveAncestryBudgetParam(a, "ancestry_max_bytes", "ORCA_UIA_ANCESTRY_MAX_BYTES",
                DefaultAncestryMaxBytes, MinAncestryMaxBytes, MaxAncestryMaxBytes);
        }
        else
        {
            _ = OptionalInt(a, "ancestry_max_depth");
            _ = OptionalInt(a, "ancestry_max_bytes");
        }

        var rootWin = Win();
        long gen = AdvanceGeneration(clearRecipes: true, clearLastSnapshot: false);
        long hw = 0;
        try { hw = rootWin.Properties.NativeWindowHandle.ValueOrDefault; } catch { }

        var sb = new StringBuilder();
        var nodesJson = new JsonArray();
        int emitted = 0;
        bool truncated = false;
        int unreadable = 0;
        int maxDepth = -1;
        var sw = Stopwatch.StartNew();

        AncestryCollector? ancestryCollector = null;
        if (includeAncestry)
        {
            var rootRec = CaptureWindowRootAncestryRecord(rootWin, hw);
            ancestryCollector = new AncestryCollector(rootRec, ancestryMaxDepth, ancestryMaxBytes, interactiveOnly);
        }

        if (breadthFirst)
            WalkBfs(rootWin, interactiveOnly, maxNodes, skipZeroRect, gen, hw, sb, nodesJson, ancestryCollector, ref emitted, ref truncated, ref unreadable, ref maxDepth);
        else
            Walk(rootWin, 0, null, ancestryCollector?.Root, interactiveOnly, maxNodes, skipZeroRect, gen, hw, sb, nodesJson, ancestryCollector, ref emitted, ref truncated, ref unreadable, ref maxDepth);
        MarkSnapshot();
        long elapsedMs = sw.ElapsedMilliseconds;
        sb.Insert(0, $"# nodes={emitted} elapsed_ms={elapsedMs} truncated={(truncated ? "true" : "false")} unreadable={unreadable} max_depth={maxDepth} (ids valid until next snapshot)\n");
        var text = sb.ToString();

        var effectiveParams = new JsonObject
        {
            ["interactive_only"] = interactiveOnly,
            ["max_nodes"] = maxNodes,
            ["breadth_first"] = breadthFirst,
            ["skip_zero_rect"] = skipZeroRect,
            ["include_ancestry"] = includeAncestry,
            ["format"] = format,
            ["include_meta"] = includeMeta
        };
        if (includeAncestry)
        {
            effectiveParams["ancestry_max_depth"] = ancestryMaxDepth;
            effectiveParams["ancestry_max_bytes"] = ancestryMaxBytes;
        }
        var counts = new JsonObject
        {
            ["nodes"] = emitted,
            ["emitted"] = emitted,
            ["unreadable"] = unreadable,
            ["max_depth"] = maxDepth,
            ["truncated"] = truncated,
            ["elapsed_ms"] = elapsedMs
        };
        var scope = new JsonObject
        {
            ["mode"] = "full_snapshot",
            ["complete_window_coverage"] = !truncated && unreadable == 0,
            ["traversal"] = breadthFirst ? "breadth_first" : "depth_first",
            ["filter"] = interactiveOnly ? "interactive_only" : "interactive_and_named_or_document",
            ["interactive_only"] = interactiveOnly,
            ["exclude_offscreen"] = true,
            ["skip_zero_rect"] = skipZeroRect,
            ["max_nodes"] = maxNodes,
            ["truncated"] = truncated,
            ["truncation_reason"] = truncated ? "max_nodes_reached" : null,
            ["partial"] = unreadable > 0,
            ["unreadable_count"] = unreadable,
            ["can_prove_absence"] = !truncated && unreadable == 0 && !interactiveOnly && !skipZeroRect,
            ["ancestry_included"] = includeAncestry
        };
        var capture = BuildCaptureEnvelope("app_snapshot", effectiveParams, counts, scope);

        JsonObject? ancestryPayload = null;
        if (includeAncestry && ancestryCollector != null)
        {
            string captureId = capture["capture_id"]!.GetValue<string>();
            string traversalName = breadthFirst ? "breadth_first" : "depth_first";
            var (ancObj, ancCounts, depthExceeded, bytesExceeded) = FinalizeAncestryPayload(
                ancestryCollector, captureId, gen, collectorInstanceId, traversalName);
            ancestryPayload = ancObj;
            foreach (var kv in ancCounts)
                counts[kv.Key] = kv.Value?.DeepClone();
            scope["ancestry_schema_version"] = AncestrySchemaVersion;
            scope["ancestry_depth_budget_exceeded"] = depthExceeded;
            scope["ancestry_byte_budget_exceeded"] = bytesExceeded;
            counts["elapsed_ms"] = sw.ElapsedMilliseconds;
        }

        var structured = new JsonObject
        {
            ["capture"] = capture,
            ["snapshot_generation"] = gen,
            ["snapshot_token"] = $"g{gen}:{collectorInstanceId}",
            ["text"] = text,
            ["nodes"] = nodesJson
        };
        if (ancestryPayload != null)
        {
            structured["ancestry"] = ancestryPayload;
            counts["response_json_bytes"] = 0;
            int respBytes = Encoding.UTF8.GetByteCount(structured.ToJsonString());
            counts["response_json_bytes"] = respBytes;
            respBytes = Encoding.UTF8.GetByteCount(structured.ToJsonString());
            counts["response_json_bytes"] = respBytes;
        }

        if (format == "json")
            return new ToolOutput(structured.ToJsonString(), structured.DeepClone());
        if (includeMeta)
            text = text + "# capture " + capture.ToJsonString() + "\n";
        return new ToolOutput(text, structured);
    }

    (List<Row> Rows, bool SawOverflow) CollectChildren(AutomationElement el, int depth, string? anchor, bool interactiveOnly, bool skipZeroRect, int max, int emitted, ref int unreadable)
    {
        // Property reads must happen while the cache request is active: with
        // AutomationElementMode.Full and an active cache, FlaUI serves them from the
        // cached payload; outside the scope each read is a cross-process COM call.
        var rows = new List<Row>();
        int queuedShow = 0;
        bool sawOverflow = false;
        // TreeScope.Element only, deliberately NOT Element | Children (changed 2026-11-27).
        // Measured on a Chromium window (SunBrowser, pid 2768): Element | Children made UIA
        // pre-cache one extra generation of grandchildren per layer, and that cache-filling
        // path threw 0x80040201 at depth=5, losing that whole subtree. With Element the same
        // tree walked 91 nodes / 0 throws / ~135ms vs 89 nodes / 1 throw / ~155ms. Nothing
        // below reads a grandchild from the cache (CollectRows only touches the child's own
        // properties), so the extra generation was pure cost. Verified 3 runs, same result.
        using (NewCache(TreeScope.Element).Activate())
        {
            AutomationElement[] children;
            try { children = el.FindAllChildren(); }
            catch (Exception) { unreadable++; return (rows, false); }

            foreach (var k in children)
            {
                ControlType type = ControlType.Unknown;
                bool typeFailed = false;
                try { type = k.Properties.ControlType.ValueOrDefault; }
                catch (Exception) { typeFailed = true; }

                string? name = null;
                bool nameFailed = false;
                try { name = k.Properties.Name.ValueOrDefault; }
                catch (Exception) { nameFailed = true; }

                string? autoId = null;
                bool autoIdFailed = false;
                try { autoId = k.Properties.AutomationId.ValueOrDefault; }
                catch (Exception) { autoIdFailed = true; }

                bool offscreen = false;
                bool offscreenFailed = false;
                try { offscreen = k.Properties.IsOffscreen.ValueOrDefault; }
                catch (Exception) { offscreenFailed = true; }

                bool enabled = true;
                bool enabledFailed = false;
                try { enabled = k.Properties.IsEnabled.ValueOrDefault; }
                catch (Exception) { enabledFailed = true; }

                bool named = !string.IsNullOrWhiteSpace(name);
                bool show = typeFailed
                    || Interactive.Contains(type)
                    || (!interactiveOnly && (named || nameFailed || type == ControlType.Document));
                bool willShow = show && !offscreen;
                bool zeroRectSkipped = false;
                Rectangle rect = default;
                bool rectFailed = false;
                if (willShow)
                {
                    if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_RECT_FAIL_NAME") is string failRectName
                        && !string.IsNullOrEmpty(failRectName)
                        && string.Equals(name, failRectName, StringComparison.Ordinal))
                    {
                        rectFailed = true;
                    }
                    else
                    {
                        try { rect = k.BoundingRectangle; }
                        catch (Exception) { rectFailed = true; }
                    }
                    if (skipZeroRect && !rectFailed && rect.Width == 0 && rect.Height == 0)
                    {
                        willShow = false;
                        zeroRectSkipped = true;
                    }
                }
                // Look ahead 1 emittable node: only when a (max + 1)-th matching node exists is it truncated.
                if (willShow && emitted + queuedShow >= max)
                {
                    sawOverflow = true;
                    break;
                }
                if (willShow) queuedShow++;
                rows.Add(new Row
                {
                    Kid = k,
                    Anchor = named ? name : anchor,
                    Show = willShow,
                    ShowBase = show,
                    ZeroRectSkipped = zeroRectSkipped,
                    Type = type,
                    TypeFailed = typeFailed,
                    Name = name,
                    NameFailed = nameFailed,
                    NameOrNull = named ? name : null,
                    AutoId = autoId,
                    AutoIdFailed = autoIdFailed,
                    Offscreen = offscreen,
                    OffscreenFailed = offscreenFailed,
                    Enabled = enabled,
                    Rect = rect,
                    RectFailed = rectFailed,
                    Depth = depth,
                    Unreadable = typeFailed || nameFailed || autoIdFailed || offscreenFailed || enabledFailed || rectFailed
                });
            }
        }
        return (rows, sawOverflow);
    }

    JsonObject EmitRow(Row row, string? parentAnchor, long generation, long windowHwnd, StringBuilder sb, JsonArray nodesJson, out string emittedId, ref int emitted, ref int unreadable, ref int maxDepth)
    {
        var id = "e" + (++idCounter);
        emittedId = id;
        var runtimeId = TryReadRuntimeId(row.Kid, out var ridStatus);
        recipes[id] = new Recipe
        {
            Type = row.Type,
            AutoId = string.IsNullOrEmpty(row.AutoId) ? null : row.AutoId,
            Name = row.NameOrNull,
            Anchor = parentAnchor,
            RuntimeId = runtimeId,
            Generation = generation,
            WindowHwnd = windowHwnd,
            CollectorInstanceId = collectorInstanceId
        };
        string stateStr = "";
        List<string>? stateTags = null;
        bool stateFailed = false;
        if (!row.TypeFailed && Stateful.Contains(row.Type))
        {
            try
            {
                stateTags = StateOf(row.Kid);
                stateStr = string.Concat(stateTags.Select(t => " [" + t + "]"));
            }
            catch (Exception) { stateFailed = true; }
        }
        bool nodeUnreadable = row.Unreadable || stateFailed;
        if (nodeUnreadable) unreadable++;
        string typeLabel = row.TypeFailed ? "?" : row.Type.ToString();
        string nameLabel = row.NameFailed ? "\"?\"" : $"\"{Trunc(row.Name)}\"";
        sb.Append(new string(' ', Math.Min(row.Depth, 12)))
          .Append($"{id} {typeLabel} {nameLabel}")
          .Append(string.IsNullOrEmpty(row.AutoId) ? "" : $" [aid={Trunc(row.AutoId)}]")
          .Append(row.Enabled ? "" : " (disabled)")
          .Append(stateStr)
          .Append(nodeUnreadable ? " [unreadable]" : "")
          .Append($" ({row.Rect.X},{row.Rect.Y},{row.Rect.Width},{row.Rect.Height})\n");

        var nodeObj = new JsonObject
        {
            ["id"] = id,
            ["qualified_id"] = $"{id}@g{generation}:{collectorInstanceId}",
            ["type"] = row.TypeFailed ? null : row.Type.ToString(),
            ["name"] = row.NameFailed ? null : row.Name,
            ["automation_id"] = string.IsNullOrEmpty(row.AutoId) ? null : row.AutoId,
            ["runtime_id"] = runtimeId,
            ["runtime_id_status"] = ridStatus,
            ["enabled"] = row.Enabled,
            ["unreadable"] = nodeUnreadable,
            ["depth"] = row.Depth,
            ["rect"] = row.RectFailed ? null : new JsonArray(row.Rect.X, row.Rect.Y, row.Rect.Width, row.Rect.Height)
        };
        if (stateTags != null && stateTags.Count > 0)
            nodeObj["state"] = new JsonArray(stateTags.Select(t => (JsonNode)t).ToArray());
        nodesJson.Add(nodeObj);

        emitted++;
        if (row.Depth > maxDepth) maxDepth = row.Depth;
        return nodeObj;
    }

    void Walk(AutomationElement el, int depth, string? anchor, AncestryRecord? parentAncestry, bool interactiveOnly, int max, bool skipZeroRect, long generation, long windowHwnd, StringBuilder sb, JsonArray nodesJson, AncestryCollector? ancestryCollector, ref int emitted, ref bool truncated, ref int unreadable, ref int maxDepth)
    {
        if (truncated) return;
        var (rows, sawOverflow) = CollectChildren(el, depth, anchor, interactiveOnly, skipZeroRect, max, emitted, ref unreadable);
        foreach (var row in rows)
        {
            if (truncated) return;
            AncestryRecord? childAncestry = ancestryCollector?.RecordChild(parentAncestry, row);
            if (row.Show)
            {
                if (emitted >= max) { truncated = true; return; }
                var nodeObj = EmitRow(row, anchor, generation, windowHwnd, sb, nodesJson, out var emittedId, ref emitted, ref unreadable, ref maxDepth);
                if (ancestryCollector != null && childAncestry != null)
                    ancestryCollector.RecordEmitted(nodeObj, childAncestry, emittedId);
            }
            Walk(row.Kid, depth + 1, row.Anchor, childAncestry, interactiveOnly, max, skipZeroRect, generation, windowHwnd, sb, nodesJson, ancestryCollector, ref emitted, ref truncated, ref unreadable, ref maxDepth);
        }
        if (sawOverflow) truncated = true;
    }

    void WalkBfs(AutomationElement root, bool interactiveOnly, int max, bool skipZeroRect, long generation, long windowHwnd, StringBuilder sb, JsonArray nodesJson, AncestryCollector? ancestryCollector, ref int emitted, ref bool truncated, ref int unreadable, ref int maxDepth)
    {
        var queue = new Queue<(AutomationElement El, int Depth, string? Anchor, AncestryRecord? ParentAncestry)>();
        queue.Enqueue((root, 0, null, ancestryCollector?.Root));
        while (queue.Count > 0 && !truncated)
        {
            var (el, depth, anchor, parentAncestry) = queue.Dequeue();
            var (rows, sawOverflow) = CollectChildren(el, depth, anchor, interactiveOnly, skipZeroRect, max, emitted, ref unreadable);
            foreach (var row in rows)
            {
                AncestryRecord? childAncestry = ancestryCollector?.RecordChild(parentAncestry, row);
                if (row.Show)
                {
                    if (emitted >= max) { truncated = true; break; }
                    var nodeObj = EmitRow(row, anchor, generation, windowHwnd, sb, nodesJson, out var emittedId, ref emitted, ref unreadable, ref maxDepth);
                    if (ancestryCollector != null && childAncestry != null)
                        ancestryCollector.RecordEmitted(nodeObj, childAncestry, emittedId);
                }
                if (!sawOverflow) queue.Enqueue((row.Kid, depth + 1, row.Anchor, childAncestry));
            }
            if (sawOverflow) truncated = true;
        }
    }

    internal readonly struct Row
    {
        public AutomationElement Kid { get; init; }
        public string? Anchor { get; init; }
        public bool Show { get; init; }
        public bool ShowBase { get; init; }
        public bool ZeroRectSkipped { get; init; }
        public ControlType Type { get; init; }
        public bool TypeFailed { get; init; }
        public string? Name { get; init; }
        public bool NameFailed { get; init; }
        public string? NameOrNull { get; init; }
        public string? AutoId { get; init; }
        public bool AutoIdFailed { get; init; }
        public bool Offscreen { get; init; }
        public bool OffscreenFailed { get; init; }
        public bool Enabled { get; init; }
        public Rectangle Rect { get; init; }
        public bool RectFailed { get; init; }
        public int Depth { get; init; }
        public bool Unreadable { get; init; }
    }

    // ---------- resolve (strict) ----------

    sealed class ResolveMeta
    {
        public string? EphemeralId { get; init; }
        public string? QualifiedId { get; init; }
        public string? IdQualification { get; init; }
        public string MatchBasis { get; init; } = "";
        public int CandidateCount { get; init; }
        public int? IndexUsed { get; init; }
        public string? IndexBasis { get; init; }
        public bool AutoIdFallback { get; init; }
        public string? ExpectedAutoId { get; init; }
        public JsonArray? AncestorPath { get; init; }
        public string? AncestorPathCompleteness { get; init; }
        public JsonObject? PathEvidence { get; init; }
    }

    static JsonObject BuildResolveFailure(string error, string message, string? hint, int? candidateCount, string? matchBasis, JsonObject? extra = null)
    {
        var rf = new JsonObject
        {
            ["error"] = error,
            ["message"] = message,
            ["hint"] = hint,
            ["candidate_count"] = candidateCount,
            ["match_basis"] = matchBasis
        };
        if (extra != null)
        {
            foreach (var kv in extra)
            {
                if (!rf.ContainsKey(kv.Key))
                    rf[kv.Key] = kv.Value?.DeepClone();
            }
        }
        return rf;
    }

    ToolError ResolutionError(string code, string message, string? hint, int? candidateCount, string? matchBasis, JsonObject? extraFailure = null)
    {
        var rf = BuildResolveFailure(code, message, hint, candidateCount, matchBasis, extraFailure);
        var details = new JsonObject
        {
            ["resolved"] = null,
            ["resolve_failure"] = rf,
            ["candidate_count"] = candidateCount,
            ["outcomes"] = new JsonObject
            {
                ["action_succeeded"] = false,
                ["event_alignment"] = new JsonObject
                {
                    ["status"] = "not_attempted",
                    ["reason"] = "target_resolution_failed"
                },
                ["value_readback"] = new JsonObject
                {
                    ["applicable"] = false,
                    ["verified"] = false,
                    ["trusted"] = false,
                    ["source"] = "none"
                }
            }
        };
        return new ToolError(code, message, hint, details);
    }

    static bool HasAnyKey(JsonObject? o, params string[] keys)
    {
        if (o == null) return false;
        foreach (var k in keys) if (o.ContainsKey(k)) return true;
        return false;
    }

    static bool TryReadLongArg(JsonObject? o, string[] keys, out bool present, out long? value)
    {
        present = false;
        value = null;
        if (o == null) return true;
        foreach (var k in keys)
        {
            if (!o.ContainsKey(k)) continue;
            present = true;
            var node = o[k];
            if (node == null) return false;
            try { value = node.GetValue<long>(); return true; }
            catch
            {
                try
                {
                    var s = node.GetValue<string>();
                    if (long.TryParse(s, out var parsed)) { value = parsed; return true; }
                }
                catch { }
                return false;
            }
        }
        return true;
    }

    static bool TryReadStringArg(JsonObject? o, string[] keys, out bool present, out string? value)
    {
        present = false;
        value = null;
        if (o == null) return true;
        foreach (var k in keys)
        {
            if (!o.ContainsKey(k)) continue;
            present = true;
            var node = o[k];
            if (node == null) return false;
            try { value = node.GetValue<string>(); return !string.IsNullOrWhiteSpace(value); }
            catch { return false; }
        }
        return true;
    }

    (string BaseId, string QualifiedId, string Qualification) ValidateAndParseId(JsonObject a, JsonObject sel, string rawId, string? prefix = null, string? selPrefix = null)
    {
        long currentGen;
        long currentHw;
        lock (snapshotCtxGate)
        {
            currentGen = snapshotGeneration;
            currentHw = currentWinHwnd;
        }

        string trimmed = rawId.Trim();
        string baseId = trimmed;
        long? tokenGen = null;
        string? tokenInst = null;
        bool hasAt = trimmed.Contains('@');
        if (hasAt)
        {
            int at = trimmed.IndexOf('@');
            baseId = trimmed[..at];
            var suffix = trimmed[(at + 1)..];
            if (string.IsNullOrWhiteSpace(baseId) || !suffix.StartsWith("g", StringComparison.Ordinal))
                throw ResolutionError("STALE_ID", $"Element ID '{rawId}' has an invalid generation qualifier.", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");
            var rest = suffix[1..];
            int colon = rest.IndexOf(':');
            string genPart = colon >= 0 ? rest[..colon] : rest;
            tokenInst = colon >= 0 ? rest[(colon + 1)..] : null;
            if (!long.TryParse(genPart, out var parsedGen) || parsedGen <= 0)
                throw ResolutionError("STALE_ID", $"Element ID '{rawId}' has an invalid snapshot generation.", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");
            if (colon >= 0 && string.IsNullOrWhiteSpace(tokenInst))
                throw ResolutionError("STALE_ID", $"Element ID '{rawId}' has an empty collector instance qualifier.", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");
            tokenGen = parsedGen;
        }

        string[] genKeys = ["generation", "snapshot_generation", "snapshot"];
        string[] instKeys = ["collector_instance_id", "instance_id"];
        bool genOk = TryReadLongArg(sel, genKeys, out bool genPresent, out long? argGen);
        if (!genPresent) genOk = TryReadLongArg(a, genKeys, out genPresent, out argGen);
        bool instOk = TryReadStringArg(sel, instKeys, out bool instPresent, out string? argInst);
        if (!instPresent) instOk = TryReadStringArg(a, instKeys, out instPresent, out argInst);

        if (genPresent && (!genOk || argGen is null or <= 0))
            throw ResolutionError("STALE_ID", $"Missing or invalid snapshot generation for ID '{rawId}'.", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");
        if (instPresent && (!instOk || string.IsNullOrWhiteSpace(argInst)))
            throw ResolutionError("STALE_ID", $"Missing or invalid collector_instance_id for ID '{rawId}'.", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");

        if (tokenInst != null && tokenInst != collectorInstanceId)
            throw ResolutionError("STALE_ID", $"Element ID '{rawId}' belongs to a different collector instance (current instance {collectorInstanceId}).", "Call app_snapshot to obtain element IDs from the active collector instance.", null, "id_generation_validation");
        if (argInst != null && argInst != collectorInstanceId)
            throw ResolutionError("STALE_ID", $"collector_instance_id '{argInst}' does not match active collector instance {collectorInstanceId}.", "Call app_snapshot to obtain element IDs from the active collector instance.", null, "id_generation_validation");

        if (tokenGen.HasValue && argGen.HasValue && tokenGen.Value != argGen.Value)
            throw ResolutionError("STALE_ID", $"Conflicting snapshot generations in ID '{rawId}' ({tokenGen.Value}) and parameter ({argGen.Value}).", "Call app_snapshot to obtain current-generation element IDs.", null, "id_generation_validation");

        long? suppliedGen = tokenGen ?? argGen;
        if (suppliedGen.HasValue)
        {
            if (currentGen <= 0 || suppliedGen.Value != currentGen)
                throw ResolutionError("STALE_ID", $"Element ID '{rawId}' belongs to stale snapshot generation {suppliedGen.Value} (current generation is {currentGen}).", "Call app_snapshot to refresh element IDs before acting.", null, "id_generation_validation");
            return (baseId, $"{baseId}@g{currentGen}:{collectorInstanceId}", "qualified");
        }

        // Bare eN without generation/instance qualification
        bool requireGen = OptionalBoolOrDefault(sel, "require_generation", false, selPrefix)
            || OptionalBoolOrDefault(a, "require_generation", false, prefix)
            || RejectBareIdByDefault;
        if (requireGen)
            throw ResolutionError("STALE_ID", $"Bare element ID '{rawId}' without snapshot generation is rejected.", "Call app_snapshot and pass the qualified_id or generation from the latest snapshot.", null, "id_generation_validation");

        return (baseId, $"{baseId}@g{currentGen}:{collectorInstanceId}", "bare_compat");
    }

    (AutomationElement El, ResolveMeta Meta) ResolveWithMeta(JsonObject a, JsonObject sel, string rawId, string? prefix = null, string? selPrefix = null)
    {
        var (baseId, qualifiedId, qualification) = ValidateAndParseId(a, sel, rawId, prefix, selPrefix);
        if (!recipes.TryGetValue(baseId, out var r))
            throw ResolutionError("UNKNOWN_ID", $"ID {baseId} is not in the current snapshot.", "Call app_snapshot again and use an ID from its latest output.", 0, "snapshot_id");

        long currentGen;
        long currentHw;
        lock (snapshotCtxGate)
        {
            currentGen = snapshotGeneration;
            currentHw = currentWinHwnd;
        }
        if (r.Generation != currentGen || r.CollectorInstanceId != collectorInstanceId || (currentHw != 0 && r.WindowHwnd != 0 && r.WindowHwnd != currentHw))
            throw ResolutionError("STALE_ID", $"ID {baseId} is no longer valid for the active window/generation.", "Call app_snapshot again to obtain fresh element IDs.", null, "id_generation_validation");

        var cf = auto.ConditionFactory;
        // Filter inside the cache scope so AutomationId/Name come from the cached payload.
        List<AutomationElement> list;
        bool autoIdFallback = false;
        var basisParts = new List<string> { "control_type" };
        using (NewCache(TreeScope.Element).Activate())
        {
            IEnumerable<AutomationElement> q = Win().FindAllDescendants(cf.ByControlType(r.Type));
            if (r.AutoId != null)
            {
                var byId = q.Where(c => c.Properties.AutomationId.ValueOrDefault == r.AutoId).ToArray();
                if (byId.Length > 0)
                {
                    q = byId;
                    basisParts.Add("automation_id");
                }
                else
                {
                    if (StrictAutoIdByDefault)
                        throw ResolutionError("NOT_FOUND", $"ID {baseId} ({r.Type} \"{r.Name}\" [aid={r.AutoId}]) AutomationId is no longer present in the live tree.", "Call app_snapshot to re-scan the current tree.", 0, "snapshot_id:automation_id_strict");
                    autoIdFallback = true;
                }
            }
            if (r.Name != null)
            {
                q = q.Where(c => c.Properties.Name.ValueOrDefault == r.Name);
                basisParts.Add("name");
            }
            list = q.ToList();
        }

        if (list.Count > 1 && r.Anchor != null)
        {
            list = list.Where(c => NearestNamedAncestor(c) == r.Anchor).ToList();
            basisParts.Add("anchor");
        }

        string matchBasis = autoIdFallback
            ? $"snapshot_id:fallback_without_automation_id({string.Join("+", basisParts)})"
            : $"snapshot_id:{string.Join("+", basisParts)}";

        if (list.Count == 0)
            throw ResolutionError("NOT_FOUND", $"ID {baseId} ({r.Type} \"{r.Name}\") no longer resolves.", "Wait for the UI to settle, then call app_snapshot and choose a current ID or a more specific live selector.", 0, matchBasis);
        if (list.Count > 1)
            throw ResolutionError("AMBIGUOUS_MATCH", $"ID {baseId} matches {list.Count} elements.", "Call app_snapshot with interactive_only=false to inspect candidates, then use a more specific target.", list.Count, matchBasis);

        var meta = new ResolveMeta
        {
            EphemeralId = baseId,
            QualifiedId = qualifiedId,
            IdQualification = qualification,
            MatchBasis = matchBasis,
            CandidateCount = list.Count,
            IndexUsed = null,
            IndexBasis = null,
            AutoIdFallback = autoIdFallback,
            ExpectedAutoId = autoIdFallback ? r.AutoId : null
        };
        return (list[0], meta);
    }

    AutomationElement Resolve(string id) => ResolveWithMeta(new JsonObject(), new JsonObject(), id).El;

    string? NearestNamedAncestor(AutomationElement e)
    {
        // Name reads go through the cache; the Parent hop itself is still a live call.
        using (NewCache(TreeScope.Element).Activate())
        {
            var p = e.Parent;
            int guard = 0;
            while (p != null && guard++ < 30)
            {
                var n = p.Properties.Name.ValueOrDefault;
                if (!string.IsNullOrWhiteSpace(n)) return n;
                p = p.Parent;
            }
            return null;
        }
    }

    JsonObject CaptureResolvedInfo(AutomationElement el, ResolveMeta meta)
    {
        string? name = null;
        string nameStatus;
        try { name = el.Properties.Name.ValueOrDefault; nameStatus = name is null ? "missing" : "ok"; }
        catch (Exception) { nameStatus = "unreadable"; }

        string? autoId = null;
        string aidStatus;
        try { autoId = el.Properties.AutomationId.ValueOrDefault; aidStatus = string.IsNullOrEmpty(autoId) ? "missing" : "ok"; }
        catch (Exception) { aidStatus = "unreadable"; }

        string? controlType = null;
        string ctStatus;
        try { controlType = el.Properties.ControlType.ValueOrDefault.ToString(); ctStatus = "ok"; }
        catch (Exception) { ctStatus = "unreadable"; }

        string? runtimeId = TryReadRuntimeId(el, out var ridStatus);

        JsonArray? rectJson = null;
        string rectStatus;
        if (Environment.GetEnvironmentVariable("ORCA_UIA_TEST_INJECT_RECT_FAIL_NAME") is string failRectName
            && !string.IsNullOrEmpty(failRectName)
            && string.Equals(name, failRectName, StringComparison.Ordinal))
        {
            rectStatus = "unreadable";
        }
        else
        {
            try
            {
                var rc = el.BoundingRectangle;
                rectJson = new JsonArray(rc.X, rc.Y, rc.Width, rc.Height);
                rectStatus = "ok";
            }
            catch (Exception) { rectStatus = "unreadable"; }
        }

        long gen;
        lock (snapshotCtxGate) gen = snapshotGeneration;

        var o = new JsonObject
        {
            ["name"] = name,
            ["automation_id"] = string.IsNullOrEmpty(autoId) ? null : autoId,
            ["control_type"] = controlType,
            ["runtime_id"] = runtimeId,
            ["rect"] = rectJson,
            ["window"] = CurrentWindowJson(),
            ["snapshot_generation"] = gen,
            ["collector_instance_id"] = collectorInstanceId,
            ["ephemeral_id"] = meta.EphemeralId,
            ["qualified_id"] = meta.QualifiedId,
            ["id_qualification"] = meta.IdQualification,
            ["match_basis"] = meta.MatchBasis,
            ["candidate_count"] = meta.CandidateCount,
            ["index_used"] = meta.IndexUsed,
            ["index_basis"] = meta.IndexBasis,
            ["automation_id_fallback"] = meta.AutoIdFallback,
            ["field_status"] = new JsonObject
            {
                ["name"] = nameStatus,
                ["automation_id"] = aidStatus,
                ["control_type"] = ctStatus,
                ["runtime_id"] = ridStatus,
                ["rect"] = rectStatus
            }
        };
        if (meta.ExpectedAutoId != null)
            o["expected_automation_id"] = meta.ExpectedAutoId;
        if (meta.AncestorPath != null)
            o["ancestor_path"] = meta.AncestorPath.DeepClone();
        if (meta.AncestorPathCompleteness != null)
            o["ancestor_path_completeness"] = meta.AncestorPathCompleteness;
        if (meta.PathEvidence != null)
            o["path_evidence"] = meta.PathEvidence.DeepClone();
        return o;
    }

    static JsonObject BuildOutcomes(string action, bool actionSucceeded, JsonObject? extra, string? failureCode = null)
    {
        var readback = extra?["readback"] as JsonObject;
        bool isValueWrite = action == "set_value" || action == "type";
        if (readback == null)
        {
            readback = new JsonObject
            {
                ["applicable"] = isValueWrite,
                ["verified"] = isValueWrite ? (JsonNode)false : null,
                ["trusted"] = false,
                ["source"] = "none",
                ["value"] = null
            };
            if (failureCode != null) readback["reason"] = failureCode;
        }
        return new JsonObject
        {
            ["action_succeeded"] = actionSucceeded,
            ["event_alignment"] = new JsonObject
            {
                ["status"] = "not_collected_in_act",
                ["reason"] = "app_act executes without polling UIA event alignment; call app_events.poll for event alignment"
            },
            ["value_readback"] = readback.DeepClone()
        };
    }

    // ---------- act ----------

    string Act(JsonObject a) => ActWithMeta(a).Text;

    ToolOutput ActWithMeta(JsonObject a)
    {
        if (ParseOptionalBoolArg(a, "include_ancestry", false))
            throw new ToolError("BAD_ARGS",
                "include_ancestry is not supported by app_act or app_act changes.",
                "Call full app_snapshot with include_ancestry=true to collect window-rooted ancestry evidence.");
        RejectUnknownKeys(a, AllowedActTopKeys);
        if (OptionalArray(a, "steps") is JsonArray steps && steps.Count > 0) return RunStepsWithMeta(steps, a);
        var action = RequiredString(a, "action", "Pass one of the supported app_act actions: click, invoke, set_value, type, press, or toggle.");
        var text = OptionalString(a, "text");
        var input = OptionalStringOrDefault(a, "input", "pattern");
        var unit = OptionalString(a, "unit");
        bool reportChanges = OptionalBoolOrDefault(a, "changes", false);
        _ = OptionalBoolOrDefault(a, "stop_on_error", true);
        var fgPolicy = OptionalForegroundPolicy(a, allowIdle: true);
        _ = OptionalIntOrDefault(a, "idle_ms", 3000);
        int settleMs = OptionalIntOrDefault(a, "settle_ms", 150);
        var (el, resolveMeta) = ResolveTargetWithMeta(a);
        var resolved = CaptureResolvedInfo(el, resolveMeta);
        var before = reportChanges ? SnapshotNames() : null;
        var sw = Stopwatch.StartNew();

        // A pattern action on a UWP/native window can still activate it; give the foreground back
        // afterwards so the person who was typing keeps it (unless policy says otherwise).
        bool giveBack = (fgPolicy ?? "forbid") != "allow";
        var fgWas = giveBack ? NativeWin.GetForegroundWindow() : IntPtr.Zero;
        var extra = new JsonObject();
        string used;
        try
        {
            used = RunAction(el, action, text, input, a, unit, extra);
        }
        catch (ToolError te)
        {
            if (giveBack) NativeWin.ForceForeground(fgWas);
            var errDetails = new JsonObject
            {
                ["action"] = action,
                ["input"] = input,
                ["resolved"] = resolved.DeepClone(),
                ["resolve_failure"] = null,
                ["outcomes"] = BuildOutcomes(action, false, extra, te.Code)
            };
            if (extra["readback"] is JsonObject rbErr) errDetails["readback"] = rbErr.DeepClone();
            throw new ToolError(te.Code, te.Message, te.Hint, errDetails);
        }

        Thread.Sleep(settleMs);
        if (giveBack) NativeWin.ForceForeground(fgWas);
        var st = StateOfEl(el);
        var outcomes = BuildOutcomes(action, true, extra);
        var r = new JsonObject
        {
            ["ok"] = true,
            ["action"] = action,
            ["input"] = input,
            ["used"] = used,
            ["resolved"] = resolved,
            ["resolve_failure"] = null,
            ["outcomes"] = outcomes,
            ["state"] = st,
            ["elapsed_ms"] = sw.ElapsedMilliseconds
        };
        if (extra["readback"] is JsonObject rbOk) r["readback"] = rbOk.DeepClone();
        foreach (var kv in extra)
        {
            if (kv.Key == "readback") continue;
            r[kv.Key] = kv.Value?.DeepClone();
        }
        // Ground truth has already judged the write (and the pattern echoes percent, not the value
        // asked for), so the text-comparison warning would only contradict a verified result.
        if (extra["applied_verified"]?.GetValue<bool>() != true)
        {
            var warn = TypeWarning(action, text, st);
            if (warn != null) r["warning"] = warn;
        }
        if (before != null)
        {
            var (diffJson, diffCounts) = DiffWithCounts(before.Value);
            r["changed"] = diffJson;
            var capParams = new JsonObject
            {
                ["action"] = action,
                ["input"] = input,
                ["changes"] = true,
                ["settle_ms"] = settleMs,
                ["cap"] = 4000,
                ["diff_max"] = 12
            };
            var capScope = new JsonObject
            {
                ["mode"] = "action_changes_diff",
                ["step_index"] = 1,
                ["complete_window_coverage"] = false,
                ["can_prove_absence"] = false,
                ["ancestry_included"] = false,
                ["ancestry_supported"] = false,
                ["absence_prohibited_reason"] = "changes_diff_is_capped_name_type_summary_only",
                ["cap"] = 4000,
                ["diff_max"] = 12
            };
            r["capture"] = BuildCaptureEnvelope("app_act.changes", capParams, diffCounts, capScope);
        }
        return new ToolOutput(r.ToJsonString(), r.DeepClone());
    }

    object StateOf(string id)
    {
        try
        {
            var el = Resolve(id);
            string? value = el.Patterns.Value.IsSupported ? el.Patterns.Value.Pattern.Value.ValueOrDefault : null;
            string? name; bool enabled;
            using (NewCache(TreeScope.Element).Activate())
            {
                name = el.Properties.Name.ValueOrDefault;
                enabled = el.Properties.IsEnabled.ValueOrDefault;
            }
            return new { found = true, name, value, enabled };
        }
        catch (ToolError e) { return new { found = false, reason = e.Code }; } // element gone after action is often the success signal
    }

    // ---------- selectors (live lookup, no snapshot needed) ----------

    // A snapshot id dies with the next snapshot, so a multi-step sequence is awkward:
    // step 3 needs an id that only exists after step 2 changed the UI. A selector is
    // looked up in the live tree on every use, so a whole sequence can be written up
    // front and still re-resolve against whatever the UI looks like at that moment.
    AutomationElement ResolveTarget(JsonObject a) => ResolveTargetWithMeta(a).El;

    (AutomationElement El, ResolveMeta Meta) ResolveTargetWithMeta(JsonObject a, string? prefix = null)
    {
        var targetObj = OptionalObject(a, "target", prefix);
        if (targetObj != null)
            RejectUnknownKeys(targetObj, AllowedActTargetKeys, FormatFieldPath(prefix, "target"));
        bool topHasPath = a.ContainsKey("path");
        bool targetHasPath = targetObj != null && targetObj.ContainsKey("path");
        if (topHasPath || targetHasPath)
        {
            ValidateNoPathMixing(a, targetObj, topHasPath, targetHasPath);
            var pathNode = topHasPath ? a["path"] : targetObj!["path"];
            var pathPrefix = topHasPath
                ? FormatFieldPath(prefix, "path")
                : FormatFieldPath(FormatFieldPath(prefix, "target"), "path");
            return ResolvePathWithMeta(a, pathNode, pathPrefix);
        }
        var sel = targetObj ?? a;
        var selPrefix = targetObj != null ? FormatFieldPath(prefix, "target") : prefix;
        var id = OptionalString(a, "id", prefix) ?? (targetObj != null ? OptionalString(targetObj, "id", selPrefix) : null);
        if (!string.IsNullOrWhiteSpace(id)) return ResolveWithMeta(a, sel, id, prefix, selPrefix);
        var type = OptionalString(sel, "type", selPrefix);
        var name = OptionalString(sel, "name", selPrefix);
        var contains = OptionalNonEmptyFilter(sel, "name_contains", selPrefix);
        var aid = OptionalString(sel, "aid", selPrefix);
        var autoId = OptionalString(sel, "automation_id", selPrefix);
        aid ??= autoId;
        var anchor = OptionalString(sel, "anchor", selPrefix);
        int index = OptionalInt(sel, "index", selPrefix) ?? -1;
        if (type == null && name == null && contains == null && aid == null)
            throw ResolutionError("BAD_ARGS", "No element ID, structured path, or live selector was provided.",
                "Pass id from the latest app_snapshot, path from app_snapshot(include_ancestry=true), or target with type, name, name_contains, or aid.", null, "live_selector");
        return ResolveSelectorWithMeta(type, name, contains, aid, anchor, index);
    }

    readonly struct Hit
    {
        public AutomationElement El { get; init; }
        public string Name { get; init; }
        public string Aid { get; init; }
        public ControlType Type { get; init; }
    }

    (AutomationElement El, ResolveMeta Meta) ResolveSelectorWithMeta(string? type, string? name, string? contains, string? aid, string? anchor, int index)
    {
        ControlType? ct = null;
        if (!string.IsNullOrWhiteSpace(type))
        {
            if (!Enum.TryParse<ControlType>(type, true, out var t))
                throw ResolutionError("BAD_ARGS", $"Unknown ControlType '{type}'.", "Use a valid ControlType such as Button, Edit, TabItem, or TreeItem.", null, "live_selector");
            ct = t;
        }
        var basisParts = new List<string>();
        if (ct != null) basisParts.Add("type");
        if (name != null) basisParts.Add("name");
        if (contains != null) basisParts.Add("name_contains");
        if (aid != null) basisParts.Add("aid");
        var hits = new List<Hit>();
        using (NewCache(TreeScope.Element).Activate())
        {
            foreach (var k in Win().FindAllDescendants())
            {
                var t = k.Properties.ControlType.ValueOrDefault;
                if (ct != null && t != ct.Value) continue;
                var nm = k.Properties.Name.ValueOrDefault ?? "";
                if (name != null && !string.Equals(nm, name, StringComparison.Ordinal)) continue;
                if (contains != null && !nm.Contains(contains, StringComparison.OrdinalIgnoreCase)) continue;
                var a = k.Properties.AutomationId.ValueOrDefault ?? "";
                if (aid != null && !string.Equals(a, aid, StringComparison.Ordinal)) continue;
                hits.Add(new Hit { El = k, Name = nm, Aid = a, Type = t });
                if (hits.Count > 200) break;
            }
        }
        if (hits.Count > 1 && anchor != null)
        {
            hits = hits.Where(h => NearestNamedAncestor(h.El) == anchor).ToList();
            basisParts.Add("anchor");
        }
        if (index >= 0) basisParts.Add("index");
        var matchBasis = "live_selector:" + string.Join("+", basisParts);

        var desc = Describe(type, name, contains, aid);
        if (hits.Count == 0)
            throw ResolutionError("NOT_FOUND", $"No element matches {desc}.", "Call app_snapshot to inspect the current tree, then update the selector to match a visible element.", 0, matchBasis);
        if (index < 0 && hits.Count > 1)
            throw ResolutionError("AMBIGUOUS_MATCH", $"{hits.Count} elements match {desc}: {Summarize(hits)}",
                "Narrow the target with name, aid, or anchor, or pass index as a zero-based match number.", hits.Count, matchBasis);
        if (index >= hits.Count)
            throw ResolutionError("NOT_FOUND", $"Index {index} is outside the {hits.Count} matches for {desc}.", "Choose a zero-based index from 0 through " + (hits.Count - 1) + ", or narrow the selector.", hits.Count, matchBasis);

        var chosen = hits[index >= 0 ? index : 0].El;
        var meta = new ResolveMeta
        {
            EphemeralId = null,
            QualifiedId = null,
            IdQualification = null,
            MatchBasis = matchBasis,
            CandidateCount = hits.Count,
            IndexUsed = index >= 0 ? index : null,
            IndexBasis = index >= 0 ? "explicit_zero_based_match_order" : null,
            AutoIdFallback = false
        };
        return (chosen, meta);
    }

    static string Describe(string? type, string? name, string? contains, string? aid)
    {
        var parts = new List<string>();
        if (type != null) parts.Add(type);
        if (name != null) parts.Add($"\"{name}\"");
        if (contains != null) parts.Add($"~\"{contains}\"");
        if (aid != null) parts.Add($"[aid={aid}]");
        return parts.Count == 0 ? "(unconstrained)" : string.Join(" ", parts);
    }

    static string Summarize(List<Hit> hits) =>
        string.Join("; ", hits.Take(6).Select(h =>
            $"{h.Type} \"{Trunc(h.Name)}\"{(h.Aid.Length == 0 ? "" : $" [aid={h.Aid}]")}"));

    static string NameOf(AutomationElement el)
    {
        try { return el.Properties.Name.ValueOrDefault ?? ""; } catch (Exception) { return ""; }
    }

    JsonObject StateOfEl(AutomationElement el)
    {
        var o = new JsonObject();
        try
        {
            string? name; bool enabled;
            using (NewCache(TreeScope.Element).Activate())
            {
                name = el.Properties.Name.ValueOrDefault;
                enabled = el.Properties.IsEnabled.ValueOrDefault;
            }
            string? value = el.Patterns.Value.IsSupported ? el.Patterns.Value.Pattern.Value.ValueOrDefault : null;
            bool pw;
            try { pw = el.Properties.IsPassword.ValueOrDefault; } catch (Exception) { pw = false; }
            o["found"] = true;
            o["name"] = name;
            o["value"] = value;
            o["password"] = pw;
            o["enabled"] = enabled;
            var tags = StateOf(el);
            if (tags.Count > 0) o["flags"] = new JsonArray(tags.Select(t => (JsonNode)t).ToArray());
            o["toggle"] = ToggleOf(el);
            o["selected"] = SelectedOf(el);
            o["expanded"] = ExpandedOf(el);
        }
        catch (Exception) { o["found"] = false; }
        return o;
    }

    // ---------- control state (what an action flips, what a name/value hides) ----------

    static readonly HashSet<ControlType> Stateful = new()
    {
        ControlType.Button, ControlType.CheckBox, ControlType.RadioButton, ControlType.TabItem,
        ControlType.MenuItem, ControlType.ListItem, ControlType.TreeItem, ControlType.ComboBox,
        ControlType.SplitButton, ControlType.DataItem, ControlType.Hyperlink
    };

    static string? ToggleOf(AutomationElement el)
    {
        try { if (el.Patterns.Toggle.IsSupported) return el.Patterns.Toggle.Pattern.ToggleState.ValueOrDefault.ToString(); }
        catch (Exception) { }
        return null;
    }

    static bool? SelectedOf(AutomationElement el)
    {
        try { if (el.Patterns.SelectionItem.IsSupported) return el.Patterns.SelectionItem.Pattern.IsSelected.ValueOrDefault; }
        catch (Exception) { }
        return null;
    }

    static string? ExpandedOf(AutomationElement el)
    {
        try { if (el.Patterns.ExpandCollapse.IsSupported) return el.Patterns.ExpandCollapse.Pattern.ExpandCollapseState.ValueOrDefault.ToString(); }
        catch (Exception) { }
        return null;
    }

    // Short tags for the snapshot line, e.g. "off" / "on" / "selected" / "collapsed".
    static List<string> StateOf(AutomationElement el)
    {
        var tags = new List<string>();
        var t = ToggleOf(el);
        if (t != null) tags.Add(t == "On" ? "on" : t == "Off" ? "off" : t);
        var s = SelectedOf(el);
        if (s == true) tags.Add("selected");
        else if (s == false) tags.Add("unselected");
        var e = ExpandedOf(el);
        if (e != null) tags.Add(e == "Collapsed" ? "collapsed" : e == "Expanded" ? "expanded" : e);
        return tags;
    }

    // SendInput typing into WinUI/RichEdit editors drops characters now and then (spaces,
    // or everything after a tab re-renders). Say so instead of reporting success: the caller
    // has to know whether the text really landed before the next step.
    static string? TypeWarning(string action, string? text, JsonObject st)
    {
        if (text == null) return null;
        if (action != "type" && action != "set_value") return null;
        if (st["password"]?.GetValue<bool>() == true) return null; // UIA masks password values, so comparing is meaningless
        var v = st["value"]?.GetValue<string>();
        if (v == null) return null; // no Value pattern: nothing to compare against
        // A contenteditable (Electron/Chromium editors, RichEdit) accepts SetValue and drops it:
        // read back the value instead of claiming the write happened.
        if (action == "set_value")
            return v == text
                ? null
                : $"the control ignored the value write (reads back \"{Trunc(v)}\"); it likely needs real keystrokes: action=type with input:\"physical\"";
        return v.Contains(text, StringComparison.Ordinal)
            ? null
            : $"only part of the text landed (value=\"{Trunc(v)}\"); retry action=type, or use action=set_value";
    }

    // A physical click or keystroke takes the pointer and keyboard away from whoever is using
    // the machine. UIA patterns do not, so they never come through here; physical input has to
    // be opted into per call. Default is forbid: failing closed beats stealing the cursor.
    static void AssertForegroundAllowed(JsonObject? a, string op, string? prefix = null)
    {
        var policy = a is null ? "forbid" : (OptionalForegroundPolicy(a, allowIdle: true, prefix) ?? "forbid");
        if (policy == "allow") return;
        if (policy == "allow_on_idle")
        {
            int need = a is null ? 3000 : OptionalIntOrDefault(a, "idle_ms", 3000, prefix);
            uint idle = NativeWin.GetIdleMs();
            if (idle >= (uint)need) return;
            throw new ToolError("USER_ACTIVE", $"{op} needs an idle machine: only {idle} ms since the last input, {need} ms required",
                "retry after the person stops typing, or pass foreground_policy:\"allow\" to take over now");
        }
        throw new ToolError("FOREGROUND_FORBIDDEN", $"{op} would steal foreground from the person using the machine",
            "use a UIA pattern instead (input:\"pattern\"), or app_cdp, or pass foreground_policy:\"allow\"");
    }

    // ---------- one action, no snapshot bookkeeping ----------

    // Never touch the real pointer or keyboard unless the caller says input:"physical".
    // The default path uses UIA patterns only, so a sequence can run while the person keeps
    // using the machine. Returns the path that was actually taken, for the receipt.
    // ---------- set_value ground truth ----------

    // What the control really holds, read from the control itself rather than from the pattern
    // that just echoed our request. Only common-control trackbars have such a back channel.
    sealed class GroundTruth
    {
        public IntPtr Hwnd;
        public int Value, Min, Max, LineSize;
    }

    static GroundTruth? TrackBarTruth(AutomationElement el)
    {
        try
        {
            var h = new IntPtr(el.Properties.NativeWindowHandle.ValueOrDefault);
            if (h == IntPtr.Zero) return null;
            var cls = new StringBuilder(256);
            if (NativeWin.GetClassName(h, cls, 256) == 0) return null;
            if (cls.ToString().IndexOf("msctls_trackbar32", StringComparison.OrdinalIgnoreCase) < 0) return null;
            return new GroundTruth
            {
                Hwnd = h,
                Value = NativeWin.TrackBarQuery(h, NativeWin.TBM_GETPOS),
                Min = NativeWin.TrackBarQuery(h, NativeWin.TBM_GETRANGEMIN),
                Max = NativeWin.TrackBarQuery(h, NativeWin.TBM_GETRANGEMAX),
                LineSize = NativeWin.TrackBarQuery(h, NativeWin.TBM_GETLINESIZE)
            };
        }
        catch (Exception) { return null; }
    }

    static bool LooksSliderLike(AutomationElement el)
    {
        try
        {
            var t = el.Properties.ControlType.ValueOrDefault.ToString();
            return t.IndexOf("Slider", StringComparison.OrdinalIgnoreCase) >= 0
                || t.IndexOf("Spin", StringComparison.OrdinalIgnoreCase) >= 0;
        }
        catch (Exception) { return false; }
    }

    static bool TryNum(string s, out double v) =>
        double.TryParse(s, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out v)
        && double.IsFinite(v);

    static string RunAction(AutomationElement el, string action, string? text, string input, JsonObject? policy = null,
        string? unitRaw = null, JsonObject? extra = null)
    {
        bool physical = string.Equals(input, "physical", StringComparison.OrdinalIgnoreCase);
        switch (action)
        {
            case "invoke":
                if (el.Patterns.Invoke.IsSupported) { el.Patterns.Invoke.Pattern.Invoke(); return "invoke"; }
                throw new ToolError("UNSUPPORTED_PATTERN", "The element does not support InvokePattern.", "Use action=\"click\" or check supported patterns with app_snapshot.");
            case "click":
                // An offscreen control cannot be clicked (its rect is a placeholder); ask the
                // control to scroll itself into view first. UIA-only, no wheel, no mouse.
                bool scrolled = false;
                try
                {
                    if (el.Properties.IsOffscreen.ValueOrDefault && el.Patterns.ScrollItem.IsSupported)
                    {
                        el.Patterns.ScrollItem.Pattern.ScrollIntoView();
                        scrolled = true;
                        Thread.Sleep(150);
                    }
                }
                catch (Exception) { }
                var pre = scrolled ? "scroll+" : "";
                if (el.Patterns.Invoke.IsSupported) { el.Patterns.Invoke.Pattern.Invoke(); return pre + "invoke"; }
                if (el.Patterns.Toggle.IsSupported) { el.Patterns.Toggle.Pattern.Toggle(); return pre + "toggle"; }
                if (el.Patterns.SelectionItem.IsSupported) { el.Patterns.SelectionItem.Pattern.Select(); return pre + "selection"; }
                if (el.Patterns.ExpandCollapse.IsSupported) { el.Patterns.ExpandCollapse.Pattern.Expand(); return pre + "expand"; }
                if (!physical)
                {
                    // Focus is a UIA call, not a mouse move: enough for the next set_value.
                    el.Focus();
                    return pre + "focus";
                }
                AssertForegroundAllowed(policy, "app_act.click(physical)");
                el.Click();
                return pre + "physical";
            case "set_value":
                if (text == null) throw new ToolError("BAD_ARGS", "The required text argument is missing.", "Pass the requested value in text.");
                if (physical)
                {
                    AssertForegroundAllowed(policy, "app_act.set_value(physical)");
                    el.Focus();
                    Keyboard.Type(text);
                    var physicalValue = el.Patterns.Value.IsSupported ? el.Patterns.Value.Pattern.Value.ValueOrDefault : null;
                    if (extra != null)
                    {
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = el.Patterns.Value.IsSupported ? "uia:ValuePattern.Value" : "none",
                            ["value"] = physicalValue,
                            ["requested"] = text,
                            ["verified"] = physicalValue == text,
                            ["trusted"] = el.Patterns.Value.IsSupported
                        };
                    }
                    if (physicalValue != text) throw new ToolError("VALUE_READBACK_MISMATCH", "Physical input did not read back the requested value.", "Inspect the control with app_snapshot before deciding whether to use another input path; do not blindly repeat the write.");
                    return "physical";
                }
                if (el.Patterns.Value.IsSupported && !el.Patterns.Value.Pattern.IsReadOnly.ValueOrDefault)
                {
                    var unit = (unitRaw ?? "auto").Trim().ToLowerInvariant();
                    if (unit != "auto" && unit != "native" && unit != "percent")
                        throw new ToolError("BAD_ARGS", $"Unsupported unit value: \"{unitRaw}\".", "Set unit to auto, native, or percent.");
                    var truth = TrackBarTruth(el);
                    if (truth != null && truth.Max <= truth.Min && LooksSliderLike(el))
                        throw new ToolError("NO_GROUND_TRUTH",
                            $"slider has degenerate trackbar range {truth.Min}..{truth.Max}, so set_value cannot convert or verify the write",
                            "ensure the control is initialized with Maximum > Minimum before calling set_value");
                    if (unit == "native" && truth == null && LooksSliderLike(el) && TryNum(text, out _) && !el.Patterns.RangeValue.IsSupported)
                        throw new ToolError("NO_GROUND_TRUTH",
                            "unit=native was asked for a slider whose ValuePattern speaks percent, and this element has no readable trackbar position to confirm the result",
                            "use unit=percent, or action=type with input:\"physical\"");
                      // A trackbar answers its ValuePattern in percent (MSAA convention), while a caller
                    // naming a control means the value that control shows. Default to the control's own
                    // scale, convert for the write, and check the result against TBM_GETPOS - the echo
                    // of our own request proves nothing (set 20 on a 0..20 bar used to land on 4 and
                    // still read back "20").
                    double requested;
                    var numeric = TryNum(text, out requested);
                    var effective = unit == "auto" ? "native" : unit;
                    var writeText = text;
                    var converted = false;
                    double targetNative = double.NaN;
                    double nativeTol = 0.5d;
                    if (truth != null && numeric && truth.Max > truth.Min)
                    {
                        var span = (double)truth.Max - truth.Min;
                        var halfStep = truth.LineSize > 0 ? truth.LineSize / 2d : 0.5d;
                        nativeTol = Math.Max(0.5d, span / 100d) + halfStep;
                        if (effective == "native")
                        {
                            targetNative = requested;
                            var pct = (requested - truth.Min) * 100d / span;
                            if (requested < truth.Min || requested > truth.Max)
                                throw new ToolError("VALUE_OUT_OF_RANGE",
                                    $"{requested} is outside this control's {truth.Min}..{truth.Max}; the write would have to be {pct:0.#}%",
                                "Call app_snapshot to confirm the control range, or pass unit=percent with a value from 0 to 100.");
                            writeText = pct.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture);
                            converted = true;
                        }
                        else
                        {
                            if (requested < 0d || requested > 100d)
                                throw new ToolError("VALUE_OUT_OF_RANGE",
                                    $"unit=percent accepts 0..100, got {requested}", "Choose a percentage from 0 to 100, or read the control range with app_snapshot and use unit=native.");
                            targetNative = Math.Round(requested * span / 100d) + truth.Min;
                        }
                    }
                    el.Patterns.Value.Pattern.SetValue(writeText);
                    bool pwRead;
                    try { pwRead = el.Properties.IsPassword.ValueOrDefault; } catch (Exception) { pwRead = false; }
                    var read = el.Patterns.Value.Pattern.Value.ValueOrDefault;
                    if (!converted && !pwRead && read != writeText)
                    {
                        if (extra != null)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:ValuePattern.Value",
                                ["value"] = read,
                                ["expected"] = writeText,
                                ["verified"] = false,
                                ["trusted"] = true,
                                ["reason"] = "readback_mismatch"
                            };
                        }
                        throw new ToolError("VALUE_READBACK_MISMATCH", $"ValuePattern read back \\\"{Trunc(read)}\\\" after setting the requested value", "Inspect the current value with app_snapshot and choose a supported value or input path; do not blindly repeat the write.");
                    }
                    // A trackbar applies the write a little later than it echoes it: read the position
                    // until it settles on the target or stops moving, otherwise we judge a stale 16.
                    if (truth != null && numeric && !double.IsNaN(targetNative))
                    {
                        var settled = truth.Value;
                        for (var i = 0; i < 20; i++)
                        {
                            if (Math.Abs(settled - targetNative) <= 0.5d) break;
                            Thread.Sleep(50);
                            settled = NativeWin.TrackBarQuery(truth.Hwnd, NativeWin.TBM_GETPOS);
                            if (i >= 2 && settled == truth.Value) break;
                            truth.Value = settled;
                        }
                        truth.Value = NativeWin.TrackBarQuery(truth.Hwnd, NativeWin.TBM_GETPOS);
                    }
                    if (truth != null && numeric && !double.IsNaN(targetNative) && Math.Abs(truth.Value - targetNative) > nativeTol)
                    {
                        if (extra != null)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "win32:TBM_GETPOS",
                                ["value"] = truth.Value,
                                ["expected_native"] = targetNative,
                                ["native_min"] = truth.Min,
                                ["native_max"] = truth.Max,
                                ["requested"] = requested,
                                ["unit"] = effective,
                                ["verified"] = false,
                                ["trusted"] = true,
                                ["reason"] = "readback_mismatch"
                            };
                        }
                        throw new ToolError("VALUE_READBACK_MISMATCH",
                            $"trackbar holds {truth.Value} on its {truth.Min}..{truth.Max} scale, but {effective} {requested} means {targetNative} (tolerance {nativeTol:0.##})",
                            effective == "percent"
                                ? "the control's percentage range may not be 0..100; pass unit=native and the control's own value"
                                : "the control snapped to another value - check its SmallChange, or pass unit=percent");
                    }
                    if (extra != null && truth != null && numeric && !double.IsNaN(targetNative))
                    {
                        extra["unit"] = effective;
                        extra["requested"] = requested;
                        extra["applied"] = truth.Value;
                        extra["applied_verified"] = true;
                        extra["native_value"] = truth.Value;
                        extra["native_min"] = truth.Min;
                        extra["native_max"] = truth.Max;
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = "win32:TBM_GETPOS",
                            ["value"] = truth.Value,
                            ["expected_native"] = targetNative,
                            ["native_min"] = truth.Min,
                            ["native_max"] = truth.Max,
                            ["requested"] = requested,
                            ["unit"] = effective,
                            ["verified"] = true,
                            ["trusted"] = true
                        };
                    }
                    else if (extra != null && truth != null)
                    {
                        extra["applied_verified"] = false;
                        extra["warning"] = "cannot confirm trackbar ground truth (degenerate range or non-numeric value)";
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = "none",
                            ["value"] = null,
                            ["verified"] = false,
                            ["trusted"] = false,
                            ["reason"] = "degenerate_trackbar_or_non_numeric"
                        };
                    }
                    else if (extra != null)
                    {
                        bool sliderLike = LooksSliderLike(el);
                        if (sliderLike)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:ValuePattern.Value",
                                ["value"] = pwRead ? null : read,
                                ["masked"] = pwRead,
                                ["requested"] = text,
                                ["verified"] = false,
                                ["trusted"] = false,
                                ["reason"] = "slider_value_pattern_echo_untrusted"
                            };
                        }
                        else if (pwRead)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:ValuePattern.Value",
                                ["value"] = null,
                                ["masked"] = true,
                                ["verified"] = false,
                                ["trusted"] = false,
                                ["reason"] = "password_field_masked"
                            };
                        }
                        else
                        {
                            extra["applied"] = read;
                            extra["applied_verified"] = read == writeText;
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:ValuePattern.Value",
                                ["value"] = read,
                                ["requested"] = writeText,
                                ["verified"] = read == writeText,
                                ["trusted"] = true
                            };
                        }
                    }
                    return "value";
                }
                if (el.Patterns.RangeValue.IsSupported && !el.Patterns.RangeValue.Pattern.IsReadOnly.ValueOrDefault)
                {
                    var unit = (unitRaw ?? "auto").Trim().ToLowerInvariant();
                        if (unit != "auto" && unit != "native" && unit != "percent")
                        throw new ToolError("BAD_ARGS", $"Unsupported unit value: \"{unitRaw}\".", "Set unit to auto, native, or percent.");
                    if (!TryNum(text, out var requested) || !double.IsFinite(requested))
                        throw new ToolError("BAD_ARGS", "RangeValuePattern requires a numeric text value.", "Pass a finite numeric value in text for the range control.");
                    var range = el.Patterns.RangeValue.Pattern;
                    var min = range.Minimum.ValueOrDefault;
                    var max = range.Maximum.ValueOrDefault;
                    var small = range.SmallChange.ValueOrDefault;
                    var tolerance = double.IsFinite(small) ? Math.Max(Math.Abs(small) / 2d, 1e-9) : 1e-9;
                    var effective = unit == "auto" ? "native" : unit;
                    double target;
                    if (effective == "percent")
                    {
                        if (requested < -0.5d || requested > 100.5d)
                            throw new ToolError("VALUE_OUT_OF_RANGE", $"unit=percent accepts 0..100, got {requested}", "Choose a percentage from 0 to 100, or read the control range with app_snapshot and use unit=native.");
                        target = Math.Round(requested * (max - min) / 100d) + min;
                    }
                    else
                    {
                        target = requested;
                    }
                    if (target < min - tolerance || target > max + tolerance)
                        throw new ToolError("VALUE_OUT_OF_RANGE", $"{target} is outside this control's {min}..{max}", $"Choose a native value from {min} to {max}, or pass unit=percent with a value from 0 to 100.");
                    range.SetValue(min <= max ? Math.Clamp(target, min, max) : target);
                    var read = range.Value.ValueOrDefault;
                    if (Math.Abs(read - target) > tolerance)
                    {
                        if (extra != null)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:RangeValuePattern.Value",
                                ["value"] = read,
                                ["expected_native"] = target,
                                ["native_min"] = min,
                                ["native_max"] = max,
                                ["requested"] = requested,
                                ["unit"] = effective,
                                ["verified"] = false,
                                ["trusted"] = true,
                                ["reason"] = "readback_mismatch"
                            };
                        }
                        throw new ToolError("VALUE_READBACK_MISMATCH",
                            effective == "percent"
                                ? $"RangeValuePattern read back {read} on {min}..{max}, but percent {requested} means {target} (tolerance {tolerance})"
                                : $"RangeValuePattern read back {read} after requesting {requested} (tolerance {tolerance})",
                            "Inspect the current value with app_snapshot and choose a supported value; do not blindly repeat the write.");
                    }
                    if (extra != null)
                    {
                        extra["unit"] = effective;
                        extra["requested"] = requested;
                        extra["applied"] = read;
                        extra["applied_verified"] = true;
                        extra["native_value"] = read;
                        extra["native_min"] = min;
                        extra["native_max"] = max;
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = "uia:RangeValuePattern.Value",
                            ["value"] = read,
                            ["expected_native"] = target,
                            ["native_min"] = min,
                            ["native_max"] = max,
                            ["requested"] = requested,
                            ["unit"] = effective,
                            ["verified"] = true,
                            ["trusted"] = true
                        };
                    }
                    return "range_value";
                }
                throw new ToolError("UNSUPPORTED_PATTERN", "element has no writable ValuePattern or RangeValuePattern", "use action=type with input:\"physical\", or app_cdp for Chromium/Electron");
            case "type":
                if (text == null) throw new ToolError("BAD_ARGS", "The required text argument is missing.", "Pass the text to append in text.");
                if (physical)
                {
                    AssertForegroundAllowed(policy, "app_act.type(physical)");
                    el.Focus();
                    Keyboard.Type(text);
                    if (el.Patterns.Value.IsSupported)
                    {
                        var typedValue = el.Patterns.Value.Pattern.Value.ValueOrDefault ?? "";
                        if (extra != null)
                        {
                            extra["readback"] = new JsonObject
                            {
                                ["applicable"] = true,
                                ["source"] = "uia:ValuePattern.Value",
                                ["value"] = typedValue,
                                ["requested"] = text,
                                ["verified"] = typedValue.Contains(text, StringComparison.Ordinal),
                                ["trusted"] = true
                            };
                        }
                        if (!typedValue.Contains(text, StringComparison.Ordinal)) throw new ToolError("VALUE_READBACK_MISMATCH", "Physical text was not present in ValuePattern readback.", "Inspect the control with app_snapshot before deciding whether to type again; avoid duplicate input.");
                    }
                    else if (extra != null)
                    {
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = "none",
                            ["value"] = null,
                            ["requested"] = text,
                            ["verified"] = false,
                            ["trusted"] = false,
                            ["reason"] = "value_pattern_unsupported"
                        };
                    }
                    return "physical";
                }
                if (el.Patterns.Value.IsSupported && !el.Patterns.Value.Pattern.IsReadOnly.ValueOrDefault)
                {
                    bool pw;
                    try { pw = el.Properties.IsPassword.ValueOrDefault; } catch (Exception) { pw = false; }
                    if (pw) throw new ToolError("PASSWORD_FIELD", "password inputs cannot be typed into without real keystrokes", "use input:\"physical\"");
                    var cur = el.Patterns.Value.Pattern.Value.ValueOrDefault ?? "";
                    var expected = cur + text;
                    el.Patterns.Value.Pattern.SetValue(expected);
                    var read = el.Patterns.Value.Pattern.Value.ValueOrDefault ?? "";
                    if (extra != null)
                    {
                        extra["readback"] = new JsonObject
                        {
                            ["applicable"] = true,
                            ["source"] = "uia:ValuePattern.Value",
                            ["value"] = read,
                            ["expected"] = expected,
                            ["verified"] = read == expected,
                            ["trusted"] = true
                        };
                    }
                    if (read != expected) throw new ToolError("VALUE_READBACK_MISMATCH", $"ValuePattern read back \\\"{Trunc(read)}\\\" after typing", "Inspect the current value with app_snapshot and avoid repeating the text until you confirm what was applied.");
                    return "value_append";
                }
                throw new ToolError("UNSUPPORTED_PATTERN", "element has no writable ValuePattern for text input", "pass input:\"physical\" or use app_cdp for Chromium/Electron");
            case "press":
                if (text == null || !Enum.TryParse<VirtualKeyShort>(text, true, out var key))
                    throw new ToolError("BAD_ARGS", "Text is missing or is not a VirtualKeyShort name.", "Pass a key name such as ENTER, TAB, or ESCAPE in text.");
                if (!physical) throw new ToolError("PHYSICAL_ONLY", "a key press is real input", "pass input:\"physical\" to send it");
                AssertForegroundAllowed(policy, "app_act.press(physical)");
                el.Focus();
                Keyboard.Type(key);
                return "physical";
            case "toggle":
                if (el.Patterns.Toggle.IsSupported) { el.Patterns.Toggle.Pattern.Toggle(); return "toggle"; }
                if (el.Patterns.SelectionItem.IsSupported) { el.Patterns.SelectionItem.Pattern.Select(); return "selection"; }
                throw new ToolError("NO_TOGGLE", "The element supports neither Toggle nor SelectionItem.", "Use app_act action=\"click\" with input=\"physical\" only if a real click is appropriate, or select an element that supports Toggle or SelectionItem.");
            default:
                throw new ToolError("BAD_ARGS", "The requested app_act action is not supported.", "Set action to click, invoke, set_value, type, press, or toggle.");
        }
    }

    // ---------- a whole sequence in one call ----------

    string RunSteps(JsonArray steps, JsonObject a) => RunStepsWithMeta(steps, a).Text;

    ToolOutput RunStepsWithMeta(JsonArray steps, JsonObject a)
    {
        int settleDefault = OptionalIntOrDefault(a, "settle_ms", 150);
        bool reportChanges = OptionalBoolOrDefault(a, "changes", true);
        bool stopOnError = OptionalBoolOrDefault(a, "stop_on_error", true);
        var defaultInput = OptionalStringOrDefault(a, "input", "pattern");
        var defaultUnit = OptionalString(a, "unit");
        var topFgPolicy = OptionalForegroundPolicy(a, allowIdle: true);
        _ = OptionalIntOrDefault(a, "idle_ms", 3000);
        var sb = new StringBuilder();
        var stepsOut = new JsonArray();
        var all = Stopwatch.StartNew();
        int done = 0, ok = 0;
        foreach (var node in steps)
        {
            done++;
            string stepPrefix = $"steps[{done - 1}]";
            string action = "";
            var sw = Stopwatch.StartNew();
            JsonObject? resolved = null;
            var stepExtra = new JsonObject();
            try
            {
                if (node is not JsonObject st)
                    throw new ToolError("BAD_ARGS",
                        $"Invalid parameter '{stepPrefix}': expected object, got {DescribeJsonType(node)}.",
                        "Each entry in steps[] must be a JSON object with an action field.");
                action = RequiredString(st, "action", $"Pass an action name in {stepPrefix}.action.", stepPrefix);
                if (action == "wait")
                {
                    RejectUnknownKeys(st, AllowedWaitStepKeys, stepPrefix);
                    _ = OptionalForegroundPolicy(st, allowIdle: true, stepPrefix);
                    var waitLine = new JsonObject
                    {
                        ["i"] = done,
                        ["action"] = "wait",
                        ["ok"] = true,
                        ["result"] = JsonNode.Parse(Wait(st, stepPrefix)),
                        ["elapsed_ms"] = sw.ElapsedMilliseconds
                    };
                    sb.Append(waitLine.ToJsonString()).Append('\n');
                    stepsOut.Add(waitLine.DeepClone());
                    ok++;
                    continue;
                }
                RejectUnknownKeys(st, AllowedActStepKeys, stepPrefix);
                var text = OptionalString(st, "text", stepPrefix);
                var input = OptionalString(st, "input", stepPrefix) ?? defaultInput;
                var stepUnit = OptionalString(st, "unit", stepPrefix) ?? defaultUnit;
                var stepFgPolicy = OptionalForegroundPolicy(st, allowIdle: true, stepPrefix);
                _ = OptionalInt(st, "idle_ms", stepPrefix);
                int stepSettle = OptionalInt(st, "settle_ms", stepPrefix) ?? settleDefault;
                var (el, resolveMeta) = ResolveTargetWithMeta(st, stepPrefix);
                resolved = CaptureResolvedInfo(el, resolveMeta);
                var target = DescribeTarget(el);
                var before = reportChanges ? SnapshotNames() : null;
                // foreground_policy may be set per step or once for the whole call.
                var pol = stepFgPolicy != null ? st : a;
                bool giveBack = (stepFgPolicy ?? topFgPolicy ?? "forbid") != "allow";
                var fgWas = giveBack ? NativeWin.GetForegroundWindow() : IntPtr.Zero;
                var used = RunAction(el, action, text, input, pol, stepUnit, stepExtra);
                Thread.Sleep(stepSettle);
                if (giveBack) NativeWin.ForceForeground(fgWas);
                var state = StateOfEl(el);
                var outcomes = BuildOutcomes(action, true, stepExtra);
                var line = new JsonObject
                {
                    ["i"] = done,
                    ["action"] = action,
                    ["input"] = input,
                    ["used"] = used,
                    ["ok"] = true,
                    ["target"] = target,
                    ["resolved"] = resolved,
                    ["resolve_failure"] = null,
                    ["outcomes"] = outcomes,
                    ["state"] = state,
                    ["elapsed_ms"] = sw.ElapsedMilliseconds
                };
                if (stepExtra["readback"] is JsonObject rbOk) line["readback"] = rbOk.DeepClone();
                var warn = TypeWarning(action, text, state);
                if (stepExtra["applied_verified"]?.GetValue<bool>() != true && warn != null) line["warning"] = warn;
                foreach (var kv in stepExtra)
                {
                    if (kv.Key == "readback") continue;
                    line[kv.Key] = kv.Value?.DeepClone();
                }
                if (before != null)
                {
                    var (diffJson, diffCounts) = DiffWithCounts(before.Value);
                    line["changed"] = diffJson;
                    var capParams = new JsonObject
                    {
                        ["action"] = action,
                        ["input"] = input,
                        ["changes"] = true,
                        ["settle_ms"] = stepSettle,
                        ["cap"] = 4000,
                        ["diff_max"] = 12
                    };
                    var capScope = new JsonObject
                    {
                        ["mode"] = "action_changes_diff",
                        ["step_index"] = done,
                        ["complete_window_coverage"] = false,
                        ["can_prove_absence"] = false,
                        ["ancestry_included"] = false,
                        ["ancestry_supported"] = false,
                        ["absence_prohibited_reason"] = "changes_diff_is_capped_name_type_summary_only",
                        ["cap"] = 4000,
                        ["diff_max"] = 12
                    };
                    line["capture"] = BuildCaptureEnvelope("app_act.changes", capParams, diffCounts, capScope);
                }
                sb.Append(line.ToJsonString()).Append('\n');
                stepsOut.Add(line.DeepClone());
                ok++;
            }
            catch (Exception ex)
            {
                var te = ex as ToolError;
                var rf = te?.Details?["resolve_failure"]?.DeepClone()
                    ?? (resolved == null ? BuildResolveFailure(te?.Code ?? "INTERNAL", ex.Message, te?.Hint, null, null) : null);
                var rb = (stepExtra["readback"] as JsonObject)?.DeepClone()
                    ?? te?.Details?["readback"]?.DeepClone();
                var outcomes = resolved != null
                    ? BuildOutcomes(action, false, stepExtra, te?.Code ?? "INTERNAL")
                    : (te?.Details?["outcomes"]?.DeepClone() ?? BuildOutcomes(action, false, null, te?.Code ?? "INTERNAL"));
                var errLine = new JsonObject
                {
                    ["i"] = done,
                    ["action"] = action,
                    ["ok"] = false,
                    ["error"] = te?.Code ?? "INTERNAL",
                    ["message"] = ex.Message,
                    ["hint"] = te?.Hint,
                    ["resolved"] = resolved,
                    ["resolve_failure"] = rf,
                    ["outcomes"] = outcomes,
                    ["elapsed_ms"] = sw.ElapsedMilliseconds
                };
                if (rb != null) errLine["readback"] = rb;
                sb.Append(errLine.ToJsonString()).Append('\n');
                stepsOut.Add(errLine.DeepClone());
                if (stopOnError) break;
            }
        }
        long totalElapsed = all.ElapsedMilliseconds;
        sb.Insert(0, $"# steps ok={ok}/{steps.Count} done={done} elapsed_ms={totalElapsed}\n");
        var structured = new JsonObject
        {
            ["summary"] = new JsonObject
            {
                ["ok"] = ok,
                ["total"] = steps.Count,
                ["done"] = done,
                ["elapsed_ms"] = totalElapsed
            },
            ["steps"] = stepsOut
        };
        return new ToolOutput(sb.ToString(), structured);
    }

    string DescribeTarget(AutomationElement el)
    {
        try
        {
            ControlType t; string nm;
            using (NewCache(TreeScope.Element).Activate())
            {
                t = el.Properties.ControlType.ValueOrDefault;
                nm = el.Properties.Name.ValueOrDefault ?? "";
            }
            return $"{t} \"{Trunc(nm)}\"";
        }
        catch (Exception) { return ""; }
    }

    // ---------- cheap "what changed" ----------

    readonly struct NameSnapshot
    {
        public Dictionary<string, string> Map { get; init; }
        public bool Capped { get; init; }
    }

    // Name+type is enough to answer "did the click land" without dumping the tree again.
    NameSnapshot? SnapshotNames(int cap = 4000)
    {
        var d = new Dictionary<string, string>();
        bool capped = false;
        using (NewCache(TreeScope.Element).Activate())
        {
            foreach (var k in Win().FindAllDescendants())
            {
                var nm = k.Properties.Name.ValueOrDefault;
                if (string.IsNullOrWhiteSpace(nm)) continue;
                var key = k.Properties.ControlType.ValueOrDefault + "|" + Trunc(nm);
                d[key] = k.Properties.IsEnabled.ValueOrDefault ? "on" : "off";
                if (d.Count >= cap) { capped = true; break; }
            }
        }
        return new NameSnapshot { Map = d, Capped = capped };
    }

    JsonObject Diff(NameSnapshot before, int max = 12) => DiffWithCounts(before, max).DiffJson;

    (JsonObject DiffJson, JsonObject CountsJson) DiffWithCounts(NameSnapshot before, int max = 12)
    {
        var afterSnap = SnapshotNames() ?? new NameSnapshot { Map = new Dictionary<string, string>(), Capped = false };
        var beforeMap = before.Map;
        var after = afterSnap.Map;
        var addedAll = after.Keys.Where(k => !beforeMap.ContainsKey(k)).ToList();
        var removedAll = beforeMap.Keys.Where(k => !after.ContainsKey(k)).ToList();
        var toggledAll = after.Where(kv => beforeMap.TryGetValue(kv.Key, out var b) && b != kv.Value)
                           .Select(kv => kv.Key).ToList();
        var o = new JsonObject();
        if (addedAll.Count > 0) o["added"] = new JsonArray(addedAll.Take(max).Select(x => (JsonNode)x).ToArray());
        if (removedAll.Count > 0) o["removed"] = new JsonArray(removedAll.Take(max).Select(x => (JsonNode)x).ToArray());
        if (toggledAll.Count > 0) o["enabled_changed"] = new JsonArray(toggledAll.Take(max).Select(x => (JsonNode)x).ToArray());
        if (o.Count == 0) o["none"] = true;
        var counts = new JsonObject
        {
            ["before_count"] = beforeMap.Count,
            ["after_count"] = after.Count,
            ["added"] = addedAll.Count,
            ["removed"] = removedAll.Count,
            ["enabled_changed"] = toggledAll.Count,
            ["before_capped"] = before.Capped,
            ["after_capped"] = afterSnap.Capped
        };
        return (o, counts);
    }

    // ---------- wait ----------

    string Wait(JsonObject a, string? prefix = null)
    {
        if (string.IsNullOrEmpty(prefix))
            RejectUnknownKeys(a, AllowedWaitKeys);
        var name = RequiredNonEmptyFilter(a, "name_contains", "Pass the window-name substring to wait for in name_contains.", prefix);
        var state = OptionalStringOrDefault(a, "state", "appear", prefix);
        // The contract defines exactly two states. Anything else used to fall through to the
        // `(state == "appear") == present` comparison and silently behave like "gone": a typo
        // (state:"enabled") waited for a still-present element and timed out, and the same typo
        // returned ok at once for an element that was never there.
        if (state != "appear" && state != "gone")
            throw new ToolError("BAD_ARGS", $"Unsupported {FormatFieldPath(prefix, "state")} '{state}'.",
                "Set state to appear or gone. Only those two are defined; to wait until an element becomes enabled, poll app_snapshot and read that node's enabled field.");
        int timeout = OptionalPositiveIntOrDefault(a, "timeout_ms", 5000, prefix);
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeout)
        {
            bool present;
            using (NewCache(TreeScope.Element).Activate())
                present = Win().FindAllDescendants()
                    .Any(e => (e.Properties.Name.ValueOrDefault ?? "").Contains(name, StringComparison.OrdinalIgnoreCase));
            if ((state == "appear") == present) return Json(new { ok = true, state, elapsed_ms = sw.ElapsedMilliseconds });
            Thread.Sleep(200);
        }
        throw new ToolError("WAIT_TIMEOUT", $"No matching element {state} within {timeout} ms for name_contains '{name}'.", "Call app_snapshot to inspect the current UI, then verify the name_contains text and whether the requested state has already changed.");
    }

    // ---------- helpers ----------

    // Chromium/Electron hosts that accept --force-renderer-accessibility. Anything else
    // (notepad, calc, native Win32 apps) would treat the flag as a file name.
    static readonly string[] ChromiumHosts =
    {
        "chrome", "msedge", "chromium", "brave", "vivaldi", "opera", "thorium", "arc",
        "electron", "code", "codium", "cursor", "figma", "discord", "slack", "teams",
        "spotify", "obsidian", "notion", "postman", "insomnia", "whatsapp", "telegram",
        "claude", "chatgpt", "notepad-free", "chrome_proxy"
    };

    static bool LooksLikeChromium(string path)
    {
        var name = Path.GetFileNameWithoutExtension(path).ToLowerInvariant();
        return ChromiumHosts.Any(h => name.Contains(h));
    }

    AutomationElement Win() => win ?? throw new ToolError("NOT_ATTACHED", "No application window is attached.", "Call app_launch or app_attach before using app_snapshot, app_act, or app_wait; app_window can be used without attaching.");
    static string Trunc(string? s) => s == null ? "" : (s.Length > 60 ? s[..60] + "…" : s).Replace("\n", " ");
    static string Json(object o) => JsonSerializer.Serialize(o);
    public void Dispose()
    {
        DisposeEvents();
        if (focusWarmupHandler is not null)
        {
            try { auto.UnregisterFocusChangedEvent(focusWarmupHandler); } catch { }
            focusWarmupHandler = null;
        }
        auto.Dispose();
    }
}

public static class Tools
{
    static JsonObject Tool(string name, string desc, JsonObject props, params string[] required) => new()
    {
        ["name"] = name,
        ["description"] = desc,
        ["inputSchema"] = new JsonObject
        {
            ["type"] = "object",
            ["properties"] = props,
            ["required"] = new JsonArray(required.Select(r => (JsonNode)r).ToArray())
        }
    };
    static JsonObject S(string d) => new() { ["type"] = "string", ["description"] = d };
    static JsonObject I(string d) => new() { ["type"] = "integer", ["description"] = d };
    static JsonObject B(string d) => new() { ["type"] = "boolean", ["description"] = d };

    static JsonObject EventDefinition() => Tool("app_events", "Subscribe to window-scoped UIA events, poll a cursor, inspect status or unsubscribe.",
        new JsonObject {
            ["action"] = S("subscribe|poll|status|unsubscribe"),
            ["window"] = new JsonObject { ["type"] = "object", ["properties"] = new JsonObject {
                ["pid"] = I("window pid"), ["title_contains"] = S("window title substring") } },
            ["kinds"] = new JsonObject { ["type"] = "array", ["items"] = S("structure|property|appear|gone|focus|window_opened (default excludes window_opened; pass window_opened explicitly to enable)") },
            ["debounce_ms"] = I("0..1000; default 80"), ["lease_s"] = I("1..900; default 60"),
            ["subscription_id"] = S("subscription ID"), ["since"] = S("subscription cursor"),
            ["limit"] = I("1..256; default 64"), ["max_bytes"] = I("512..262144; default 16384"),
        }, "action");

    public static JsonArray Definitions() => new()
    {
        Tool("app_launch", "Start an app (adds --force-renderer-accessibility only for Electron/Chromium hosts) and attach to its main window. Preloads the tree unless preload=false.",
            new JsonObject { ["path"] = S("exe path"), ["args"] = S("arguments"), ["title_contains"] = S("window title substring; use when the launcher exits early"),
                ["force_accessibility"] = B("add --force-renderer-accessibility; default: only for known Chromium/Electron hosts"),
                ["preload"] = B("default true; false skips the preload pass and returns nodes=null"),
                ["preload_ms"] = I("how long to wait for a lazily-built tree; default 1500, stops early when the node count settles"),
                ["timeout_ms"] = I("positive integer (>= 1); default 30000"),
                ["foreground_policy"] = S("allow|forbid (default forbid): default sets WS_EX_NOACTIVATE and restores previous foreground; allow skips that") }, "path"),
        Tool("app_attach", "Attach to an already running UIA-visible top-level window by UIA Name substring or pid (narrower than app_window's Win32 EnumWindows list: hidden, background, tool, or UIPI-elevated windows listed by app_window are not attachable until visible/accessible). Preloads the tree (Electron/Chromium build it lazily) unless preload=false.",
            new JsonObject { ["title_contains"] = S("title substring"), ["pid"] = I("process id"),
                ["preload"] = B("default true"), ["preload_ms"] = I("default 1500"),
                ["foreground_policy"] = S("allow|forbid (default forbid): default sets WS_EX_NOACTIVATE on the attached window; allow skips that") }),
        Tool("app_warmup", "Wake a lazily-built Chromium accessibility tree: poll node count until stable. Call after launch/attach for Electron apps.",
            new JsonObject { ["min_nodes"] = I("default 200"), ["timeout_ms"] = I("positive integer (>= 1); default 25000") }),
        Tool("app_window", "Find, list, show or hide a top-level Win32 HWND by pid/title/class. EnumWindows includes hidden (visible:false), tray, and helper windows that UIA/app_attach cannot see; list returns {count, returned, truncated, windows} (up to 20 items). ShowWindow brings hidden windows back without touching the mouse.",
            new JsonObject { ["action"] = S("list (default) | show | hide | focus"), ["pid"] = I("process id"),
                ["title_contains"] = S("title substring"), ["class_contains"] = S("window class substring, e.g. Tauri Window"),
                ["foreground_policy"] = S("allow|allow_on_idle|forbid (default forbid): show never activates unless allow; focus needs this"),
                ["idle_ms"] = I("allow_on_idle: required quiet time before focusing, default 3000"),
                ["settle_ms"] = I("default 400") }),
        Tool("app_cdp", "Chromium/Electron editors (contenteditable) have no Value pattern and no HWND, so UIA and WM_SETTEXT both fail. This talks to the renderer's DevTools protocol instead: full text lands in the box with no OS keyboard and no mouse. Needs the app started with --remote-debugging-port=<port>.",
            new JsonObject { ["action"] = S("targets (default) | eval | focus | insert_text | clear | click | wait_for | key"),
                ["port"] = I("default 9222"), ["text"] = S("text for insert_text"),
                ["selector"] = S("CSS selector, default [contenteditable=\"true\"]"),
                ["expression"] = S("JS for eval"), ["key"] = S("Enter | Tab | Escape | Backspace | ArrowDown | ArrowUp"),
                ["clear_first"] = B("empty the box first, default false"), ["url_contains"] = S("page url filter"),
                ["title_contains"] = S("page title filter"), ["timeout_ms"] = I("positive integer (>= 1); default 15000 (wait_for poll budget default 10000)") }),
        Tool("app_snapshot", "Return the control tree as text with snapshot-scoped ids (e1, e2...). Ids die on the next snapshot. Optional include_ancestry=true adds read-only window-rooted ancestor chain evidence for full snapshots only (rejected with since).",
            new JsonObject {
                ["interactive_only"] = B("default true"),
                ["max_nodes"] = I("default 600"),
                ["breadth_first"] = B("traverse breadth-first (shallow layers first); default false"),
                ["skip_zero_rect"] = B("omit rows whose BoundingRectangle is 0x0; default false"),
                ["include_ancestry"] = B("default false; when true on a full snapshot, include deduplicated read-only window-rooted ancestry table and per-node ancestor chain evidence (rejected when combined with since)"),
                ["ancestry_max_depth"] = I("optional max ancestor chain depth when include_ancestry=true; default 64, range 0..256"),
                ["ancestry_max_bytes"] = I("optional max UTF-8 JSON byte budget for ancestry payload when include_ancestry=true; default 524288, range 256..4194304"),
                ["format"] = S("output text format: text (default) or json"),
                ["include_meta"] = B("default false; when true with format=\"text\", appends '# capture ...' metadata line"),
                ["since"] = S("optional event cursor; returns JSON delta (cannot be combined with include_ancestry=true)"),
                ["subscription_id"] = S("optional subscription ID when using since"),
                ["limit"] = I("1..256; default 64 (for since event delta)"),
                ["max_bytes"] = I("512..262144; default 16384 (for since event delta)") }),
        EventDefinition(),
        Tool("app_act", "Act on an element addressed by a generation-qualified snapshot id, a structured window-rooted complete path selector (mutually exclusive with id and ordinary selector fields), or a live target {type|name|name_contains|aid}[+index]. Pass steps[] to run a sequence in ONE call; every step reports pre-action resolved identity, post-state, and (changes, default true) tree diff.",
            new JsonObject {
                ["id"] = S("generation-qualified e-id from the latest snapshot (mutually exclusive with path)"),
                ["path"] = new JsonObject {
                    ["type"] = "object",
                    ["description"] = "optional window-rooted complete ancestor path selector (mutually exclusive with id and ordinary selector fields; level-by-level FindAllChildren with strict unique match): {segments: [[aid|null, name, control_type], ...], target: {type, name?, automation_id?}, completeness: \"complete\", snapshot_generation, collector_instance_id?, window_hwnd?, window_hwnd_dec?, capture_id?, max_depth?, max_nodes?}",
                    ["properties"] = new JsonObject {
                        ["segments"] = new JsonObject { ["type"] = "array", ["description"] = "complete ancestor tuples [automation_id_or_null, name, control_type] from depth 0 to direct parent (empty [] for window direct child)" },
                        ["target"] = new JsonObject {
                            ["type"] = "object",
                            ["properties"] = new JsonObject {
                                ["type"] = S("required UIA ControlType of target element"),
                                ["name"] = S("optional exact case-sensitive target Name"),
                                ["automation_id"] = S("optional exact case-sensitive target AutomationId"),
                                ["aid"] = S("alias for automation_id")
                            },
                            ["required"] = new JsonArray("type")
                        },
                        ["completeness"] = S("must be \"complete\"; partial or unknown chains are rejected with PATH_INCOMPLETE"),
                        ["snapshot_generation"] = I("required active snapshot generation matching the attached window"),
                        ["collector_instance_id"] = S("optional active collector instance ID; mismatch returns STALE_ID"),
                        ["window_hwnd"] = S("optional attached window HWND (hex 0x... or decimal); mismatch returns WINDOW_MISMATCH"),
                        ["window_hwnd_dec"] = I("optional attached window HWND in decimal; mismatch returns WINDOW_MISMATCH"),
                        ["capture_id"] = S("optional source capture_id echoed into resolved.path_evidence"),
                        ["max_depth"] = I("optional max ancestor depth budget; default 64, range 0..256"),
                        ["max_nodes"] = I("optional max live children inspected across traversal; default 2000, range 1..10000")
                    },
                    ["required"] = new JsonArray("segments", "target", "completeness", "snapshot_generation")
                },
                ["input"] = S("pattern (default: UIA patterns only, never touches the mouse or keyboard) | physical (real mouse/keyboard)"),
                ["target"] = new JsonObject { ["type"] = "object", ["description"] = "selector: {type, name, name_contains, aid, automation_id, anchor, index, id, generation, snapshot_generation, snapshot, collector_instance_id, instance_id, require_generation} or {path} (do not mix path with id or ordinary selector fields)" },
                ["type"] = S("ControlType name (shorthand for target.type)"),
                ["name"] = S("exact Name (shorthand for target.name)"),
                ["name_contains"] = S("Name substring (shorthand for target.name_contains)"),
                ["aid"] = S("AutomationId (shorthand for target.aid)"),
                ["automation_id"] = S("alias for aid (AutomationId)"),
                ["anchor"] = S("nearest named ancestor filter when multiple elements match"),
                ["index"] = I("0-based pick when several elements match; omit to require a unique match (forbidden with path)"),
                ["generation"] = I("alias for snapshot_generation"),
                ["snapshot_generation"] = I("explicit snapshot generation for snapshot id qualification"),
                ["snapshot"] = I("alias for snapshot_generation"),
                ["collector_instance_id"] = S("collector instance ID for snapshot id qualification"),
                ["instance_id"] = S("alias for collector_instance_id"),
                ["require_generation"] = B("require generation qualification even when ORCA_UIA_ALLOW_BARE_ID=1"),
                ["action"] = S("click|invoke|set_value|type|press|toggle (single-step form)"),
                ["text"] = S("value / text / key name"),
                ["unit"] = S("set_value only: auto (default, same as native) | native (the control's own Min..Max) | percent (0..100). Common-control trackbars (msctls_trackbar32) answer ValuePattern in percent, so auto is native: the caller's value is converted from the control's Min..Max and verified against TBM_GETPOS; the receipt then carries unit/requested/applied/applied_verified/native_value/native_min/native_max"),
                ["steps"] = new JsonObject { ["type"] = "array", ["description"] = "sequence: [{action|wait, id|path|target|type|name|name_contains|aid|automation_id|anchor|index, text, input, unit, state, timeout_ms, foreground_policy, idle_ms, settle_ms, generation, snapshot_generation, snapshot, collector_instance_id, instance_id, require_generation}]" },
                ["changes"] = B("report appeared/removed/enabled-changed nodes; default true for steps, false for a single act"),
                ["stop_on_error"] = B("stop the sequence at the first failed step; default true"),
                ["foreground_policy"] = S("allow|allow_on_idle|forbid (default forbid): whether physical input may take the foreground; also settable per step"),
                ["idle_ms"] = I("allow_on_idle: required quiet time before taking over, default 3000"),
                ["settle_ms"] = I("default 150") }),
        Tool("app_wait", "Wait until an element whose name contains a substring appears or disappears.",
            new JsonObject { ["name_contains"] = S("substring"), ["state"] = S("appear|gone"), ["timeout_ms"] = I("positive integer (>= 1); default 5000") }, "name_contains"),
        Tool("app_shot", "Save a PNG of one top-level window via PrintWindow (no screen copy: the pixels always belong to that window, never to whatever covers it) so a vision-capable client can look at it. Returns the absolute path and size.",
            new JsonObject { ["path"] = S("absolute .png path to write"), ["title_contains"] = S("window title substring"), ["pid"] = I("process id") }, "path"),
    };
}


