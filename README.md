> Part of the **Visual Collaboration** ecosystem — structured visual context and verifiable human-agent collaboration.

# orca-uia

**0.7.1** · [Changelog](CHANGELOG.md) · [0.7.0 highlights](docs/whats-new-0.7.0.md#english) · [中文](README.zh-CN.md)

**Pattern-first, zero-mouse Windows UI Automation MCP server for AI agents.**

Operate Win32, WPF, Electron, and UWP desktop apps via structured control trees and UIA patterns — without hijacking your cursor, stealing your keyboard, or burning tokens on repeated screenshots.

[![.NET 8](https://img.shields.io/badge/.NET-8.0%20Windows-512BD4.svg)](#quick-start)
[![UIA3](https://img.shields.io/badge/Windows-UIA3%20%2F%20FlaUI%205.0-0078D6.svg)](#architecture--known-boundaries)
[![Protocol](https://img.shields.io/badge/MCP-stdio%20JSON--RPC%202.0-brightgreen.svg)](#tools-10)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

---

## Why orca-uia?

Most desktop agents rely on screenshot-and-click loops that break on window movement, burn vision tokens, and lock the user out of their own mouse and keyboard. **orca-uia** is built around five engineering rules:

- **Zero Mouse / Keyboard by Default (`input: "pattern"`):** Clicks use UIA Patterns (`Invoke`, `Toggle`, `SelectionItem`, `ExpandCollapse`) and text entry uses `ValuePattern` or Win32 `WM_SETTEXT` / `EM_REPLACESEL`. Real OS input (`input: "physical"`) is strictly opt-in.
- **Strict Re-Resolution (Never Guess):** Snapshot IDs (`e1`, `e2`...) are snapshot-scoped recipes, never stale COM handles. Every action re-resolves strictly: `0` matches throws `NOT_FOUND`, `>1` throws `AMBIGUOUS_MATCH`.
- **Multi-Step Execution with Diff Verification (`Execute → Verify`):** Pass `steps[]` with live selectors (`type`, `name`, `name_contains`, `aid`, `anchor`) to execute an entire workflow in **one MCP call**. Every step returns post-state and a control-tree diff (`added` / `removed` / `enabled_changed`), eliminating blind sleeps and intermediate screenshots.
- **Built for Real-World Windows Quirks:** Ships with Chromium/Electron accessibility tree preloading, a built-in CDP bridge (`app_cdp`) for `contenteditable` editors, and Win32 `HWND` window management (`app_window`) for hidden/tray windows that UIA cannot see.
- **Zero MCP SDK Bloat:** Single C# / .NET 8 executable running a dedicated STA thread with a Win32 message pump over newline-delimited stdio JSON-RPC 2.0.

---

## Supported Surfaces

| Surface | Examples | Primary Control Path | Notes |
| --- | --- | --- | --- |
| **Electron / Chromium** | DeepSeek Harness, VS Code, Cursor | UIA3 (`--force-renderer-accessibility`) + `app_cdp` | Use `--remote-debugging-port` for `contenteditable` typing & DOM clicks |
| **Win32 / WPF** | Notepad, native desktop tools | UIA3 Patterns + `WM_SETTEXT` / `EM_REPLACESEL` | Best background compatibility; hidden/tray windows reachable via `app_window` |
| **UWP / Packaged** | Windows Calculator, Settings | UIA3 Patterns | Attach by `pid` or `title_contains` (`ApplicationFrameHost` boundary) |

---

## Quick Start

### 1. Prerequisites

- Windows 10 version 1809 or later, x64.
- **Nothing else** if you use the published build: `dist/win-x64/orca-uia.exe` is a self-contained single file and does not need a .NET runtime installed.
- Only to build from source: [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0).

### 2. Get the executable

From a checkout of this repo:

```powershell
dotnet publish src/OrcaUia.csproj -c Release -r win-x64
# -> dist/win-x64/orca-uia.exe
```

Note the project file lives in `src/`, not at the repo root. Git keeps the output directory via `dist/.gitkeep`; the executable itself is a local build artifact.

Move that one file anywhere and point your MCP client at it — no install step.

### 3. Add to your MCP client

Register the executable as a stdio MCP server:

```json
{
  "mcpServers": {
    "orca-uia": {
      "command": "D:/orca-uia/dist/win-x64/orca-uia.exe",
      "args": []
    }
  }
}
```

- `examples/cordis.patch.example.yml` is the same thing for the DeepSeek Harness bundle format.
- `clients/uia-driver.cjs` is a tiny scripted driver for testing without an agent: give it a JSON job (`{ "title": "window title", "steps": [{ "tool": "app_snapshot", "args": {} }] }`), it spawns the server, runs the steps and prints the receipts. An explicit `ORCA_UIA_EXE` path must exist. Without an override, the driver searches `clients/orca-uia.exe`, `dist/win-x64/orca-uia.exe`, then `orca-uia.exe` in the repository root.
- Full parameter, response, element-ID-scope and error-code reference: [docs/mcp-contract.md](docs/mcp-contract.md).

### 4. Knowledge Layer & Dependency Boundaries

- **Single-file server (`dist/win-x64/orca-uia.exe`)**: Bundles the .NET 8 Windows runtime and FlaUI 5.0 / UIA3 dependencies (`--self-contained`, `PublishSingleFile=true`). Runs standalone with no external .NET installation.
- **Knowledge Layer (`knowledge/cli.mjs`, optional)**: Provides local SQLite storage, evidence-constrained skill compilation, multi-step `run-skill` execution, and acceptance suites (`step-readback-accept`, `skill-accept`, `refute-accept`, `path-accept`, `ancestry-accept`). Requires **Node.js 24+** (`node:sqlite`) and an external `orca-uia.exe` collector (discovered via `--exe`, `ORCA_UIA_EXE`, `dist/win-x64/orca-uia.exe`, `./orca-uia.exe`, or `src/bin/Release/net8.0-windows/orca-uia.exe`); UI acceptance suites also invoke `pwsh`. See [knowledge/README.md](knowledge/README.md).

---

## Tools (10)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `app_launch` | Launch an app (auto-injects `--force-renderer-accessibility` for known Chromium/Electron hosts) and attach | `path`, `args`, `title_contains`, `force_accessibility`, `preload_ms` |
| `app_attach` | Attach to a running UIA-visible top-level window (searches UIA desktop direct children, narrower than `app_window`) and preload its UIA tree | `title_contains`, `pid`, `preload`, `preload_ms`, `foreground_policy` |
| `app_warmup` | Poll descendant node count until a lazily-built Electron/Chromium AX tree stabilizes | `min_nodes`, `timeout_ms` |
| `app_window` | List (`{count, returned, truncated, windows}` up to 20 items), show, hide, or focus top-level Win32 `HWND`s — broader than `app_attach` (includes hidden/tray/helper windows that UIA cannot attach to) | `action` (`list\|show\|hide\|focus`), `pid`, `title_contains`, `class_contains`, `foreground_policy` |
| `app_cdp` | Drive Chromium/Electron `contenteditable` editors & DOM directly via DevTools Protocol (zero OS input) | `action` (`targets\|eval\|focus\|insert_text\|clear\|click\|wait_for\|key`), `port`, `selector`, `text` |
| `app_snapshot` | Dump the visible control tree as compact text with snapshot-scoped IDs (`e1`, `e2`...) and `max_depth` header, optional opt-in read-only window-rooted ancestry evidence (`include_ancestry=true`, full snapshots only), or poll JSON delta via `since` | `interactive_only`, `max_nodes`, `breadth_first`, `skip_zero_rect`, `include_ancestry`, `ancestry_max_depth`, `ancestry_max_bytes`, `since` |
| `app_events` | Subscribe to window-scoped UIA events (or opt-in `window_opened` for the attached PID), poll a cursor, inspect status, or unsubscribe (at most 4 active leases) | `action` (`subscribe\|poll\|status\|unsubscribe`), `window`, `kinds`, `subscription_id`, `since`, `limit`, `max_bytes` |
| `app_act` | Execute a single action or a multi-step `steps[]` sequence by generation-qualified snapshot ID, window-rooted complete `path` selector (`FindAllChildren` level-by-level, strict unique match), or live selector, returning pre-action `resolved` identity, post-state & diff. `set_value` takes optional `unit` (`auto` / `native` / `percent`) and checks trackbar writes against the control's own position | `id`, `path` (mutually exclusive with `id`/ordinary selectors), or `target`, `action` (`click\|set_value\|type\|press\|toggle`), `input` (`pattern\|physical`), `unit`, `steps[]`, `changes` |
| `app_wait` | Wait until an element whose name contains a substring appears or disappears | `name_contains`, `state` (`appear\|gone`; anything else is `BAD_ARGS`), `timeout_ms` |
| `app_shot` | Capture a PNG of a single window (`PrintWindow` with `PW_RENDERFULLCONTENT`) for vision fallback | `path`, `title_contains`, `pid` |

---

## Example: Multi-Step Workflow in One Call

Because live selectors re-resolve against the current tree on every step, an agent can chain interactions across UI transitions without stopping to re-snapshot:

```json
{
  "tool": "app_act",
  "arguments": {
    "changes": true,
    "stop_on_error": true,
    "steps": [
      { "action": "click", "type": "TabItem", "name": "Settings" },
      { "action": "wait", "name_contains": "API Key", "state": "appear" },
      { "action": "set_value", "type": "Edit", "name_contains": "API Key", "text": "sk-demo-key" },
      { "action": "click", "type": "Button", "name": "Save" }
    ]
  }
}
```

Each step returns a structured line with the actual mechanism taken (`used`: `invoke`, `value`, `wm_settext`, etc.), readback `state`, and `changed` (`added` / `removed` / `enabled_changed`).

---

## Running a job without stealing the screen

Driving a real app means the app comes to the front. On a machine someone is using, that costs them their typing and pollutes their screenshots, so a run should give the screen back:

1. **Ask first.** A scripted run takes seconds and moves focus; start it when the machine is free. `app_launch` / `app_window show` already ask UIA to show the window without activating it (`WS_EX_NOACTIVATE`, `SW_SHOWNOACTIVATE`), and `foreground_policy` defaults to `forbid`, so a step that would need the foreground is refused with a hint instead of silently taking over.
2. **Minimise what you launch.** `Start-Process notepad -WindowStyle Minimized`, or launch and move focus back before attaching. A UWP app can ignore the flag — it should be closed afterwards.
3. **Let the driver clean up.** Two job-level options in `clients/uia-driver.cjs`:

```json
{ "title": "…",
  "restore_foreground": "SomeApp",
  "kill_on_exit": "CalculatorApp",
  "steps": [ … ] }
```

`restore_foreground` (or `ORCA_UIA_FOREGROUND` in the environment) re-focusses the window whose title contains that string when the run ends; `kill_on_exit` closes the app the job drove — give a process name, or `true` to use the process the attach reply names. Both print what they did (`FOREGROUND …`, `KILL …`), so a run that fails mid-way still leaves the desktop as it found it.
4. **Measure it, don't assume it.** `tests/foreground-sentinel.ps1` hooks `EVENT_SYSTEM_FOREGROUND` and `EVENT_OBJECT_FOCUS`, runs the job, and sorts every event into three buckets:

   - `steal` — the foreground left the baseline window, or focus landed in an activatable window that was not in front. The keyboard really moved; the run fails.
   - `inert` — focus inside a `WS_EX_NOACTIVATE` window. Such a window cannot activate, so its internal focus cannot take the keyboard; recorded, but not a failure.
   - `same-window` — an event inside whatever was already in front. Nobody was moved.

```powershell
pwsh -File tests\foreground-sentinel.ps1 `
  -RunCommand 'node clients\uia-driver.cjs examples\acceptance-calculator-cn.json' `
  -ReportPath evidence\fg.json -WatchPids "<CalculatorApp pid>,<ApplicationFrameHost pid>"
```

`-WatchPids` narrows the watch to the driven processes. Without it, a person moving their own windows is indistinguishable from a steal and gets reported as one — the script is then only usable on an idle machine. Measured on the 33-step calculator acceptance with `-WatchPids`: **33/33 steps ok, `stealCount: 0`, `inertFocusCount: 0`, `sameWindowCount: 0`, the foreground handle unchanged from start to end.** A hostile control (`SetForegroundWindow` on a Notepad from a background process) is still caught — 1 `FOREGROUND` + 2 `FOCUS` steals — so the hook is awake.

One trap in the setup: if the driven window happens to be in front when the sentinel starts, every focus event inside it is measured against itself, and the run looks cleaner than it is. The constructor waits up to 5 s for the foreground to leave the watched pids and the report says `baselineIsWatched: true` when it could not.

---

## Architecture & Known Boundaries

- **Single STA Thread + Message Pump:** `Program.cs` reads `stdin` on a dedicated reader thread and dispatches all UIA3/COM calls on one STA worker thread with an explicit Win32 `PeekMessage`/`DispatchMessage` pump, preventing cross-apartment COM timeouts.
- **Structured Errors:** Failures return `{ "error": "<CODE>", "message": "...", "hint": "..." }` (`NOT_FOUND`, `AMBIGUOUS_MATCH`, `UNKNOWN_ID`, `STALE_ID`, `UNSUPPORTED_PATTERN`, `VALUE_OUT_OF_RANGE`, `VALUE_READBACK_MISMATCH`, `NO_GROUND_TRUTH`, `CDP_UNAVAILABLE`, etc.) so agents can self-correct deterministically. Event subscriptions add `EVENTS_BUSY`, `EVENTS_UNKNOWN_SUBSCRIPTION`, `EVENTS_BAD_CURSOR`, `EVENTS_CURSOR_STALE`, `EVENTS_MAX_BYTES`, `EVENTS_LEASE_EXPIRED`, `EVENTS_TARGET_GONE`, `EVENTS_UNSUBSCRIBED`, `EVENTS_CLEANUP_FAILED`, and `EVENTS_WATCHER_FAILED`.
- **`set_value` ground truth:** `unit` is `auto` (default, treated as `native`), `native` (the control's own Min..Max), or `percent` (0..100). Any other value is `BAD_ARGS`. A Win32 trackbar's ValuePattern speaks percent, so a native write is converted from the control's range and checked with `TBM_GETPOS`. A miss is `VALUE_READBACK_MISMATCH`, a value outside the range is `VALUE_OUT_OF_RANGE`, and a degenerate trackbar range (`Max <= Min`) on a slider-like control, or numeric `unit="native"` on a percent-only slider with no readable position and no RangeValuePattern, is `NO_GROUND_TRUTH`.
- **Snapshot IDs & Window-Rooted Path Selectors:** Snapshot IDs are scoped to `snapshot_generation` and collector instance (bare `eN` is rejected by default since `0.7.0`; pass `qualified_id` or `snapshot_generation`). Optional `app_act` `path` selectors walk `FindAllChildren` level-by-level against the currently attached window, require `completeness: "complete"` and current `snapshot_generation`, forbid mixing with `id` or ordinary selector fields (`BAD_ARGS`), reject partial chains (`PATH_INCOMPLETE`), unreadable live edges (`PATH_UNREADABLE_EDGE`), cross-window HWNDs (`WINDOW_MISMATCH`), budget exhaustion (`PATH_BUDGET_EXCEEDED`), and same-path ambiguity (`AMBIGUOUS_MATCH`) with zero-action receipts (`resolved: null` + `resolve_failure`). Note that virtualized/unrealized controls (e.g. offscreen Explorer/Chromium virtual lists) are absent from the live UIA tree (`NOT_FOUND`) and cannot prove absence. `window_opened` light skeletons remain read-only and have no addressable IDs.
- **Known Windows Boundaries:**
  - **UIPI:** A Medium-IL `orca-uia` process cannot control elevated (Administrator) windows without `uiAccess` signing. The failure looks like an empty tree, not an error.
  - **Electron Editors:** `contenteditable` boxes ignore UIA `ValuePattern` and have no `HWND`; start the target with `--remote-debugging-port=<port>` and use `app_cdp`.
  - **UWP / Packaged Apps:** Launchers hand off to `ApplicationFrameHost.exe`; attaching by title lands on the frame window and can return an empty tree — attach by the owner `pid` instead. The pid changes on every launch.
  - **Password fields** are masked by UIA by design; the server reports `IsPassword` and never tries to read the value.
  - A blocking UIA call stalls the whole server until its timeout, because every call shares the one STA thread.
  - **Window Enumeration vs. Attach Scope (`app_window` vs. `app_attach`):** `app_window` enumerates Win32 `EnumWindows` (including `visible: false` hidden windows, background/tool/IME/cloaked/zero-rect helpers, and UIPI-protected windows; capped at 20 items in `windows[]`, with `count`, `returned`, and `truncated`). `app_attach` only searches UIA3 desktop direct children (`Desktop.FindAllChildren()`) whose UIA `Name`, `ProcessId`, and `BoundingRectangle` are readable (preferring `>= 80x60` before smaller rects). A window listed by `app_window` is therefore **not guaranteed** to be attachable; if `visible: false`, call `app_window action="show"` before `app_attach`. For strict readers of `app_window list`, `count` and `windows[]` item fields are unchanged and `returned` / `truncated` are additive top-level fields starting in `0.7.1`.
  - **0.7.1 Strict Parameter Validation:** All 10 registered tools reject empty `name_contains` / `title_contains` filters, mismatched parameter types, non-positive `timeout_ms` (`<= 0`), invalid `foreground_policy`, and unknown tool/nested keys with `BAD_ARGS` (see [docs/mcp-contract.md](docs/mcp-contract.md) for retained compatibility fields).

---

## Verified, and what this is not

`orca-uia` is a **reference implementation**: it exists to show that a Windows desktop surface can be driven by structure instead of screenshots, and nothing more. Everything marked verified below was measured on this machine — Windows 11, .NET 8, UIA3 / FlaUI 5.0, Calculator — and can be reproduced with the scripts in `tests/`.

### Verified

- [x] 10 core MCP tools over stdio JSON-RPC 2.0 (STA + Win32 message pump)
- [x] Multi-step `steps[]` live-selector execution with tree diff & readback warnings
- [x] Built-in `app_cdp` & `app_window` for Electron and tray apps
- [x] `foreground_policy` guard (`forbid` / `allow_on_idle` / `allow`) plus non-activating launch/show — `WS_EX_NOACTIVATE`, `SW_SHOWNOACTIVATE`
- [x] Foreground sentinel (`tests/foreground-sentinel.ps1`) that sorts each WinEvent into `steal` / `inert` / `same-window` instead of calling every focus event a steal
- [x] No focus events on the driven window during a scripted run — 33-step calculator acceptance: 0 steals, 0 focus events, foreground handle unchanged start to end

### Non-Goals

Deliberately not done. These are boundaries, not a backlog:

- **No per-application compatibility work.** No "make it work on app X" patches, no vendor-specific quirks. Apps where the tree is empty, stale, or silent stay that way.
- **No full UIA surface.** Ten tools, not a wrapper around every pattern.
- **No elevated targets.** UIPI blocks a Medium-IL process from driving Administrator windows; `uiAccess` signing is out of scope.
- **No shadow desktop.** `CreateDesktop` isolation, virtual displays and invisible Electron hosting are not planned here.
- **No CI acceptance gate.** The sentinel needs an interactive desktop session; it stays a manual step.
- **No roadmap and no support contract.** Feature requests are answered with "fork it".

### Maintenance policy

Shared as-is, extracted from the **Visual Collaboration** ecosystem. There is no response-time promise, no compatibility patching for third-party apps, and no release schedule. Bug reports and counter-examples are welcome — especially apps where the tree comes back empty, stale, or where an action silently does nothing, since those make the reference implementation more honest. They are a contribution, not a support contract. `MIT` license: fork it, adapt it, ship your own.

---

## Ecosystem

`orca-uia` serves as the Windows Desktop Surface Adapter for **Visual Collaboration** — alongside [`figma-ordered-pins`](https://github.com/tokc2327-code/figma-ordered-pins) for Figma canvases.

## License

MIT — see [LICENSE](LICENSE). Issues and counter-examples are welcome, especially apps where the tree is empty, stale, or the action silently doesn't take.
