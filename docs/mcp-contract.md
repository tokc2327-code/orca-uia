# orca-uia MCP 契约

## 传输与初始化

服务器通过标准输入和标准输出传输 JSON-RPC 2.0。每行一条 UTF-8 JSON 消息，输出无 BOM。客户端发送带 `id` 的 `initialize`，然后发送无 `id` 的 `notifications/initialized`，服务端对通知不回复。实测请求 `2025-03-26` 返回 `2025-03-26`，省略该字段也返回这个值。当前实现原样回显客户端提供的版本字符串，未校验支持范围。`initialize` 返回 `protocolVersion`、`capabilities: {"tools":{}}` 和 `serverInfo: {"name":"orca-uia","version":"0.7.1"}`。

`tools/list` 返回 `{"tools":[{"name":…,"description":…,"inputSchema":…},…]}`。`tools/call` 接收 `params.name` 和 `params.arguments`。工具结果为 `{"content":[{"type":"text","text":…}],"isError":false}`。下表中的对象都是 **`text` 内编码的 JSON**。`app_snapshot`（不带 `since`）和多步 `app_act` 使用下述文本格式。

未知 JSON-RPC 方法返回顶层 `error.code = -32601`。请求处理中的其他异常可返回 `-32603`。工具失败返回 `isError: true`，`text` 内为 `{error, message, hint}`（`hint` 可为 null），未分类的工具异常为 `{error:"INTERNAL", message}`。`message` 说明发生了什么，`hint` 给出下一步可执行操作及理由；仅在没有明确且安全的下一步时 `hint` 才为 null。多步动作的单步失败写入该步结果，正常完成外层调用时仍为 `isError: false`。

## 工具与参数

必填及可选列取自实测 `tools/list` 的 `inputSchema`。运行时的条件和额外识别字段见下文。

| 工具 | Schema 必填 | Schema 可选 | 成功时的 `text` 内容 |
| --- | --- | --- | --- |
| `app_launch` | `path`（字符串） | `args`、`title_contains`、`foreground_policy`（字符串），`force_accessibility`、`preload`（布尔），`preload_ms`、`timeout_ms`（整数） | `{launched, pid, launcher_pid, hwnd, window, nodes, preload_sampled, non_activating}`，`nodes` 为 `integer \| null`（**null 表示本轮未采样，不是 0**）。两个 PID 分别是窗口所属进程与启动器进程，`window` 可为 null；`preload:false` 时 `preload_sampled=false`、`nodes=null`、无 `warning`。 |
| `app_attach` | 无 | `title_contains`、`foreground_policy`（字符串），`pid`、`preload_ms`（整数），`preload`（布尔） | `{attached, pid, hwnd, rect, nodes, preload_sampled, preload_ms}`，`nodes` 为 `integer \| null`（**null 表示本轮未采样，不是 0**）。`attached` 为窗口名，`hwnd` 为 `"0x..."` 十六进制句柄字符串，`rect` 为实时 `[x,y,width,height]`（与 `app_window` 同源 `GetWindowRect`，不可获取时为 null），`preload_ms` 是已耗时间；`preload:false` 时 `preload_sampled=false`、`nodes=null`、无 `warning`。 |
| `app_warmup` | 无 | `min_nodes`、`timeout_ms`（整数） | `{cold_nodes, stable_nodes, elapsed_ms, ready}`。`ready` 表示最终节点数达到 `min_nodes`。 |
| `app_window` | 无 | `action`、`title_contains`、`class_contains`、`foreground_policy`（字符串），`pid`、`idle_ms`、`settle_ms`（整数） | `list` 返回 `{count, returned, truncated, windows:[{hwnd,title,klass,pid,visible,rect}]}`——`count` 是全部 Win32 `EnumWindows` 匹配数，`returned` 是本次明细条数（`<= 20`），`truncated` 表示 `count > returned`。注意：`EnumWindows` 范围广于 `app_attach`，列出不保证可附着。其他动作返回 `{ok,action,hwnd,title,klass,pid,was_visible,visible_now,rect,hint}`。 |
| `app_cdp` | 无 | `action`、`text`、`selector`、`expression`、`key`、`url_contains`、`title_contains`（字符串），`port`、`timeout_ms`（整数），`clear_first`（布尔） | 按动作分别返回，见下表。 |
| `app_snapshot` | 无 | `interactive_only`、`breadth_first`、`skip_zero_rect`、`include_ancestry`、`include_meta`（布尔），`max_nodes`、`ancestry_max_depth`、`ancestry_max_bytes`、`limit`、`max_bytes`（整数），`format`、`since`、`subscription_id`（字符串） | 无 `since` 时返回缩进文本树，首行表头为 `# nodes=N elapsed_ms=M truncated=true|false unreadable=K max_depth=D (ids valid until next snapshot)`（空树 `max_depth=-1`）。节点行包含 ID、控件类型、名称、可选 AutomationId、状态和 `[unreadable]` 标记、矩形 `(x,y,width,height)`。默认 `include_ancestry=false`（省略同义）保持原输出、过滤、节点 ID、计数、截断与零额外采集开销；显式 `include_ancestry=true` 时在 `structuredContent`（及 `format:"json"`）中返回去重窗口根祖先表 `ancestry`（`schema_version:"uia-ancestry-v1"`）与每节点祖先链字段。有 `since` 时返回 JSON `{changes, cursor, unmatched, has_more}`（带 `capture` 信封，可带 `limit`、`max_bytes`、`subscription_id`），且不得与 `include_ancestry=true` 组合（组合报 `BAD_ARGS`）。 |
| `app_events` | `action`（字符串） | `window`（对象），`kinds`（数组），`debounce_ms`、`lease_s`、`limit`、`max_bytes`（整数），`subscription_id`、`since`（字符串） | 按 `subscribe`、`poll`、`status`、`unsubscribe` 分别返回，见「V0.6 事件订阅与快照增量」。 |
| `app_act` | 无 | `id`、`input`、`type`、`name`、`name_contains`、`aid`、`automation_id`、`anchor`、`action`、`text`、`unit`、`foreground_policy`、`collector_instance_id`、`instance_id`（字符串），`path`、`target`（对象），`steps`（数组），`index`、`idle_ms`、`settle_ms`、`snapshot_generation`、`generation`、`snapshot`（整数），`changes`、`stop_on_error`、`require_generation`（布尔） | 单步 `{ok,action,input,used,resolved,resolve_failure,outcomes,state,elapsed_ms}`，可带 `warning`、`changed`，以及 `set_value` 的 `unit` 真值字段。多步返回摘要行和逐步 JSON。 |
| `app_wait` | `name_contains`（字符串） | `state`（字符串），`timeout_ms`（整数） | `{ok,state,elapsed_ms}`。 |
| `app_shot` | `path`（字符串） | `title_contains`（字符串），`pid`（整数） | `{ok,path,width,height,title,pid,visible,method:"printwindow"}`。`path` 是写入的 PNG 的绝对路径。 |

- `app_launch` 默认等待窗口 30000 ms（`timeout_ms` 须为正整数 `>= 1`，传入 `<= 0` 在启动进程前报 `BAD_ARGS`），预加载预算为 1500 ms，已知 Chromium/Electron 程序默认加无障碍启动标志。`app_launch` 与 `app_attach` 都读取 `preload`：传 `false` 时跳过本轮预加载，回执 `preload_sampled=false`、`nodes=null`、不带 `warning`。两者都支持可选 `foreground_policy`（仅接受 `"allow"` 或 `"forbid"`，省略/`null` 等同 `"forbid"`；其他值含 `"allow_on_idle"` 返回 `BAD_ARGS`）：默认尝试为窗口设置 `WS_EX_NOACTIVATE`（`app_launch` 另尝试恢复启动前前台窗口），传 `"allow"` 会跳过。
- 预加载采样到零节点时的告警口径：`preload_sampled=true` 且 `nodes==0` 时回执带 `warning`（`窗口已附加,本轮预加载未观察到 UIA 节点。请先核对返回的 HWND;若窗口正确且已可见,用全量 app_snapshot 复查。`）。`nodes=null`（`preload:false`）不发 `warning`，也**不得当作 0 处理**：`nodes === 0` 与 `nodes === null` 是两种不同状态。
- `app_attach` 运行时至少需要 `title_contains` 或 `pid`，默认 `preload=true`、`preload_ms=1500`。附加或启动成功后清除上次快照 ID。`app_warmup`、不带 `since` 的 `app_snapshot`、`app_wait` 和元素操作需要已附加的窗口。带 `since` 的增量只认事件游标，不要求当前附加。
  - **`app_window` 列举范围与 `app_attach` 可附着筛选差异**：`app_window` 基于 Win32 `EnumWindows` 枚举顶层 `HWND`（包含 `visible: false` 隐藏窗口、零面积/工具/托盘/IME/DWM 遮蔽窗口、背景服务窗与 UIPI 提权窗口，按面积降序返回总计 `count` 与最多 20 条 `windows`，并以 Win32 `GetWindowText` 匹配 `title_contains`）。而 `app_attach` 仅遍历 **UIA3 桌面直接子级**（`Desktop.FindAllChildren()`），要求 UIA `Name`、`ProcessId` 与 `BoundingRectangle` 均可正常读取（忽略读取抛异常的元素），按 `pid` 及不区分大小写的 **UIA `Name` 子串** `title_contains` 筛选，优先选择宽高 `>= 80x60` 的最大面积窗口（无非微窗时再回退小矩形）。因此**被 `app_window` 列出的窗口并不保证满足 `app_attach` 的可附着条件**（隐藏窗、无 UIA 暴露的特定窗口类或 UIPI 提权窗在 `app_attach` 时会报 `WINDOW_NOT_FOUND`，失败提示已显式说明该差异）。对 `visible: false` 的隐藏窗，应先用 `app_window` `action="show"` 恢复可见后再 `app_attach`。
- `app_warmup` 默认 `min_nodes=200`、`timeout_ms=25000`（`timeout_ms` 须为正整数 `>= 1`）。`app_snapshot` 默认 `interactive_only=true`、`max_nodes=600`、`breadth_first=false`、`skip_zero_rect=false`；表头 `max_depth` 为本次实际输出行的最大逻辑深度（顶层窗口直接子级为 `0`，空树为 `-1`，使用未裁剪缩进的逻辑深度，不代表完整层数或扫描深度限制）。`breadth_first=true` 时按层优先遍历，宽层仍可能同层截断。`skip_zero_rect=true` 时仅隐藏原本可输出且成功读到 `Width == 0 && Height == 0` 的行（发生在输出预算与 `max_nodes + 1` 前瞻之前），读取失败仍保留并标 `[unreadable]`，被省略节点仍参与子树遍历并可作为后代的最近有名祖先。表头 `truncated` 采用「多看 1 个可输出节点」判定——只有实际遇到第 `max_nodes + 1` 个满足过滤条件且非离屏（及未被 `skip_zero_rect` 省略）的可输出节点时才置为 `truncated=true` 并停止遍历，全窗恰好 `max_nodes` 个节点时为 `truncated=false`。`Walk` / `WalkBfs` 对每个节点的所有 UIA 属性/矩形/状态读取及 `FindAllChildren()` 枚举均就地容错，单个节点或单层枚举抛 COM 异常时不会中断整次快照：属性读失败的节点照常输出并附 `[unreadable]` 标记（读不到类型打 `?`、读不到名称打 `"?"`、读不到矩形打 `(0,0,0,0)`），仍分配 `eN` 并登记进 `recipes`，同时计入表头 `unreadable=K`。`app_wait` 默认 `state="appear"` 和 `timeout_ms=5000`（须为正整数 `>= 1`，传入 `<= 0` 在等待前报 `BAD_ARGS`），使用不区分大小写的名称子串。传 `gone` 等待消失。`state` 只接受精确的 `appear` / `gone`（区分大小写），其他任何值一律返回 `BAD_ARGS`，不再静默降级。
- `app_window` 支持 `list`（默认）、`show`、`hide`、`focus`，包括隐藏窗口。按窗口面积降序排列，`list` 最多给 20 条明细（`WindowListLimit`）；`count` 为全部匹配数、`returned` 为明细条数、`truncated` 表示 `count > returned`。其他动作选首项。矩形是 `[x,y,width,height]`，`hwnd` 是十六进制字符串。默认 `settle_ms=400`。`foreground_policy` 接受 `"allow"`、`"allow_on_idle"`、`"forbid"`（默认 `"forbid"`；非法值或错类型在动作前报 `BAD_ARGS`）：`show` 仅在 `foreground_policy="allow"` 时尝试激活（`"forbid"` 与 `"allow_on_idle"` 均保持非激活显示），`focus` 受前台策略约束（`"allow_on_idle"` 受 `idle_ms` 默认 3000 ms 空闲门槛约束，不足报 `USER_ACTIVE`；`"forbid"` 报 `FOREGROUND_FORBIDDEN`）。
  - **`app_window list` 新增字段（`0.7.1`）对严格读取端的向后兼容说明**：`count` 语义不变（全部匹配总数），`windows[]` 列表上限（20）及每项结构 `{hwnd, title, klass, pid, visible, rect}` 完全不变；`returned`（整数，`Math.Min(count, 20)`）与 `truncated`（布尔，`count > returned`）为 `list` 顶层增量附加字段。忽略未知顶层字段或仅读取 `count`/`windows` 的旧客户端保持 100% 兼容；若下游采用**严格顶层键白名单 / `additionalProperties: false`** 校验，自 `0.7.1` 起需同步放行 `returned` 与 `truncated`。
- `app_shot` 优先选择可见且面积较大的匹配窗口，使用 `PrintWindow` 保存 PNG。若窗口处于最小化状态（`IsIconic` 为真）直接返回 `WINDOW_MINIMIZED`（hint：`The window is minimized; restore it first (SW_RESTORE) and retry.`）；渲染失败返回 `SHOT_FAILED`，不会从屏幕复制覆盖窗口的像素。

### 参数严格校验与 0.7.1 迁移说明

- **可见行为变化（从静默忽略改为 `BAD_ARGS`）**：自 `0.7.1` 起，全部 10 个注册工具顶层参数及工具自有嵌套对象（`app_act.target`、`app_act.path`、`app_act.path.target`、`app_act.steps[i]`、`app_events.window`）在启动进程或访问窗口之前拒绝任何未识别字段并返回 `BAD_ARGS`（错误信息包含具体字段路径如 `statee`、`bogus_key`、`target.nmae`、`window.bogus`、`steps[1].bogus_step_key` 及允许字段列表）。`app_act.steps[]` 到达未知字段坏步时，该步返回 `ok: false, error: "BAD_ARGS"`，保持外层 `isError: false`、前序步结果与 `stop_on_error` 语义。
- **模式与动作边界**：`app_snapshot` 不带 `since` 时仅接受全量快照字段（含 `format`、`include_meta`、`since: null`），带 `since` 时仅接受增量分页字段（`since`、`subscription_id`、`limit`、`max_bytes`、`include_ancestry: false|null`）；`app_events` 按 `action`（`subscribe` / `poll` / `unsubscribe` / `status`）校验对应动作参数及 `window`（`pid`、`title_contains`）；`app_act.steps[i]` 在 `action:"wait"` 时仅接受 `action`、`name_contains`、`state`、`timeout_ms`、`foreground_policy`。
- **兼容保留字段清单**：保留所有既有客户端与契约已支持字段，包括 `app_snapshot` 的 `format`/`include_meta`/`limit`/`max_bytes`/`subscription_id`，`app_act`/`target`/`steps[i]` 的 `automation_id`（`aid` 别名）、`anchor`、`generation`/`snapshot_generation`/`snapshot`、`collector_instance_id`/`instance_id`、`require_generation`，以及 `app_act.path` 的 `window_hwnd_dec` 与 `path.target.aid`。错误拼写如 `target.control_type`（应为 `type`）不再放行，直接报 `BAD_ARGS`。
- **协议层豁免边界**：JSON-RPC 2.0 外层字段（`jsonrpc`、`id`、`method`、`params`）、MCP `initialize` 扩展字段与 `capabilities`、`tools/call` 中 `arguments` 之外的协议扩展（如 `_meta`）均按协议边界透传豁免，不做未知参数拒绝。

### `app_act` 单步与多步

单步须传 `action`（`click`、`set_value`、`type`、`press`、`toggle`）和目标。目标用当前 `id` 或实时选择器，至少给 `type`、`name`、`name_contains`、`aid` 之一。可用嵌套 `target` 或同名顶层字段，运行时也识别 `automation_id` 作为 `aid` 的别名，以及 `anchor` 作为最近有名称的祖先过滤项（多个候选时）。`index` 为从 0 开始的匹配序号，省略时要求唯一匹配。名称和 AutomationId 精确匹配区分大小写，名称子串匹配忽略大小写。`set_value`、`type` 和 `press` 需要 `text`。`set_value` 还可带 `unit`（`auto`、`native`、`percent`，默认 `auto`），见文末。`press` 还需要 `input="physical"`，`text` 为虚拟键名。

非空 `steps` 进入多步模式。每步有 `action` 及其参数，`action="wait"` 使用 `app_wait` 的参数（含正整数 `timeout_ms >= 1`）。默认 `input="pattern"`、`settle_ms=150`、`foreground_policy="forbid"`。`app_act` 顶层与 `steps[]` 的 `foreground_policy` 均仅接受 `"allow"` / `"allow_on_idle"` / `"forbid"`（其他值或错类型在动作前/到达该步时返回 `BAD_ARGS`）。`allow_on_idle` 默认需要 `idle_ms=3000` 空闲。`changes` 在单步默认关闭，在多步默认启用。`stop_on_error` 默认启用。多步文本以 `# steps ok=成功数/总数 done=执行数 elapsed_ms=耗时` 开头，每步一条 JSON，`i` 从 1 开始。动作成功行含 `i, action, input, used, ok, target, state, elapsed_ms`，可带 `warning` 和 `changed`。等待成功行含 `i, action, ok, result, elapsed_ms`。失败行含 `i, action, ok:false, error, message, hint, elapsed_ms`。

`state` 含 `found`。正常读回时还含 `name, value, password, enabled, toggle, selected, expanded`，有状态标记时含 `flags`，不支持的值可为 null。`changed` 包含非空的 `added`、`removed`、`enabled_changed` 数组（`类型|名称` 字符串），或 `{none:true}`。

### `app_cdp` 动作

连接本机 Chromium/Electron 的远程调试端口，默认 `9222`。默认选择器为 `[contenteditable="true"]`。除 `targets` 外，按 `url_contains`、`title_contains` 取首个匹配页面。连接和调用默认超时 15000 ms，`wait_for` 的轮询默认预算为 10000 ms。指定 `timeout_ms`（须为正整数 `>= 1`，传入 `<= 0` 在发起请求前报 `BAD_ARGS`）会同时覆盖这两个预算。HTTP 列表请求的超时最多 8000 ms。`clear_first` 默认关闭，`key` 默认是 `Enter`。

| `action` | 条件参数 | `text` 内的 JSON |
| --- | --- | --- |
| `targets`（默认） | 无 | `{count, targets:[{title,url}]}`，列出全部页面目标。 |
| `eval` | `expression` | `{ok,value}`，`value` 为字符串，JS 异常可作为 `EXC …` 字符串返回。 |
| `focus` | 无 | `{ok,used:"js_focus",focused}`。找不到选择器时 `ok` 和 `focused` 均为 false。 |
| `insert_text` / `type` | `text` | `{ok,action,used:"cdp_insert_text",input:"renderer",value}`。 |
| `clear` | 无 | `{ok,action,value}`。 |
| `click` | 无 | `{ok,action,used:"js_click",selector}`。 |
| `wait_for` | 无 | `{ok,action,selector,waited_ms}`。 |
| `key` | 无 | `{ok,action,key,input:"renderer"}`。 |

## 元素 ID 作用域与世代校验

`e1, e2, …` 表示当前采集实例最新一次全量快照中的元素查找条件。每次全量 `app_snapshot`、`app_attach` 或 `app_launch` 均推进进程实例作用域内的 `snapshot_generation`（`snapshot_token = "g<gen>:<collector_instance_id>"`）并重置旧映射；`app_snapshot { since }` 增量查询与 `app_events { action:"poll" }` 保留现有世代与 ID 表。全量 `app_snapshot` 的 `structuredContent.nodes[]` 为每个节点提供 `qualified_id`（`eN@g<gen>:<collector_instance_id>`）。

`app_act`（单步与多步 `steps[]`）在执行动作前校验目标 ID 世代：传入过期、格式无效、缺失世代或跨实例世代的引用均直接返回 `STALE_ID`（提示重扫）且不产生动作副作用；属于当前世代但表中不存在的编号返回 `UNKNOWN_ID`。`app_wait` 继续按名称等待，语义不变。**已裁定项 #1（`0.7.0` 生效）**：自 `0.7.0` 起默认硬拒不带世代限定的裸 `eN`（必须传入 `qualified_id` 或显式 `snapshot_generation`/`generation`）；为保障存量调用方平滑过渡，保留临时放行环境变量 `ORCA_UIA_ALLOW_BARE_ID=1` 作为迁移期逃生口（放行时标记 `id_qualification: "bare_compat"`；若同时设置 `require_generation:true` 或 `ORCA_UIA_REJECT_BARE_ID=1` 仍拒绝），**该临时放行环境变量为迁移期逃生口，将在下一版本移除**。

> **已知问题（保留）**：`Preload`（`CountNodes`）、`Resolve`、`ResolveSelector`、`SnapshotNames` 与 `app_wait`（共 5 处）仍调用 `FindAllDescendants`；在 Chromium/SunBrowser 深树上该路径可能静默返回空数组。本轮保持上述 5 处 `0.7.0` 路径不动；新增的 `app_act` 可选 `path` 路径选择器完全基于实时 `FindAllChildren` 逐层走边，不依赖 `FindAllDescendants`。

## 采集信封、操作前身份与可信回读（UIA-2026-11-30-01）

- **采集信封（Part A）**：全量 `app_snapshot`（于 MCP `structuredContent` 及显式 `format:"json"` / `include_meta:true` 中输出，默认 `content[0].text` 保持既有文本格式兼容旧解析器）、`app_snapshot { since }`、`app_events { action:"poll" }` 与启用 `changes` 的 `app_act`（逐步对应）均附带 `capture` 信封：`capture_id`（每次独立）、带时区偏移的 `captured_at`、`collector`（`instance_id`、`name`、`version`、`build` 与内嵌源码指纹 `build_fingerprint`）、协商 `protocol_version`、`window`（`hwnd`/`hwnd_dec`/`pid`/`title`）、`snapshot_generation`、`effective_params`、`counts` 与 `scope`。全量 `scope` 同时保留 `truncated` 与 `partial`/`unreadable_count`；`event_page`、`event_delta` 与 `action_changes_diff` 显式标记 `complete_window_coverage: false` 与 `can_prove_absence: false`，禁止作为全窗“对象不存在”证据。
- **操作前身份与回读证据（Part C）**：单步与多步 `app_act` 逐项在动作执行前采集 `resolved`（完整未截断 `name`、`automation_id`、`control_type`、`runtime_id`、`rect`、`window`、`snapshot_generation`、`collector_instance_id`、`ephemeral_id`（实时选择器为 `null`）、`qualified_id`、`match_basis`、`candidate_count`、`index_used`、`index_basis`、`automation_id_fallback` 与 `field_status`）。动作失败时保留已采 `resolved`；定位失败时 `resolved` 为 `null` 并附 `resolve_failure`（含 `candidate_count` 等），同时保留原有 `isError: true` 错误路径。`outcomes` 明确区分 `action_succeeded`、`event_alignment` 与 `value_readback`，设值真值源通过 `readback`（如 `win32:TBM_GETPOS`、`uia:RangeValuePattern.Value`、`uia:ValuePattern.Value`）如实记录，不支持或校验失败时绝不输出虚假 `verified: true`。**已裁定项 #2（`0.7.0` 保持默认）**：当快照 `AutomationId` 在实时树中消失时，保持默认降级路径（`StrictAutoIdByDefault=false`）并在 `resolved` 中如实标记 `automation_id_fallback: true` 与 `fallback_without_automation_id` 依据（可通过 `ORCA_UIA_STRICT_AUTOID=1` 收紧为严格失败）。
- **事件 RuntimeId 与世代对齐（Part D）**：`Recipe` 与事件侧复用同一缓存外 `RuntimeId` 读取路径。事件以入队时已知窗口和世代对齐，与当前世代不一致（`generation_mismatch`）、存在重复 `RuntimeId`（`runtime_id_duplicate`）或可读类型/AutomationId 冲突（`runtime_id_conflict`）均保留 `unmatched: true` 与原因；仅在真正缺失 `RuntimeId` 时才进入弱匹配并标记 `alignment_basis`（`weak_aid` / `weak_name`）。`RuntimeId` 仅作同实例同桌面短期证据。

## 按需祖先链证据（`include_ancestry`，0.7.0 只读扩展）

- **默认关闭与零开销**：全量 `app_snapshot` 新增可选布尔参数 `include_ancestry`（默认 `false`），以及可选预算参数 `ancestry_max_depth`（默认 `64`，范围 `0..256`，可用 `ORCA_UIA_ANCESTRY_MAX_DEPTH` 覆盖）和 `ancestry_max_bytes`（默认 `524288`，范围 `256..4194304`，可用 `ORCA_UIA_ANCESTRY_MAX_BYTES` 覆盖）。省略或传 `include_ancestry: false` 时，不执行窗口根属性读取与祖先表构造，原文本输出、`structuredContent.nodes[]` 字段、过滤语义、节点 `eN` / `qualified_id`、计数与 `truncated` 行为保持 100% 不变。
- **非全量快照的明确拒绝**：`include_ancestry: true` 仅适用于全量 `app_snapshot`；传入 `app_snapshot { since, include_ancestry: true }`、`app_events { include_ancestry: true }` 或 `app_act { include_ancestry: true }` 一律返回 `BAD_ARGS`。增量快照（`event_delta`）、事件分页（`event_page`）与动作差异（`action_changes_diff`）的 `capture.scope` 显式标记 `ancestry_included: false` 与 `ancestry_supported: false`，绝不可误作全树覆盖。
- **遍历记录与去重祖先表**：开启 `include_ancestry: true` 时，复用 DFS（`Walk`）与 BFS（`WalkBfs`）实际走过的 UIA `FindAllChildren` 父子边，在展示过滤（`interactive_only` / `exclude_offscreen` / `skip_zero_rect`）**之前**记录祖先（保留实际访问到的无名与屏外祖先）。被过滤祖先仅作为证据写入 `structuredContent.ancestry.nodes[]`（引用号 `a0, a1, ...`，`emitted_id: null`，`filtered_out: true`），**绝不分配可执行 `eN` / `qualified_id`**。所有祖先引用仅在当前 `capture_id`、`snapshot_generation` 与 `collector_instance_id` 内有效。
- **窗口根锚定、完整度与可读性**：`ancestry.root_ref`（`"a0"`，`depth: -1`，`is_window_root: true`）代表本次附加窗口根。每个已输出节点附带 `parent_ref`、`ancestor_refs`（从 `"a0"` 到直接父节点）、兼容既有 `uia-object-v1` / `uia-persistent-v1` 语义的 `ancestor_path`（深度 `0..d-1` 的 `[automation_id, name, control_type]` 元组数组）、`ancestor_path_completeness`（`complete | partial | unknown`）与 `ancestry_reason`。区分系统确认无名（`name: ""`、`name_status: "ok"`）与读取失败（`name: null`、`name_status: "unreadable"`）。仅当逐边 `edge_verified: true`、无环、到达同一窗口根、长度与 `depth` 一致、必需字段可读且未超深度/字节预算时标 `complete`；否则标 `partial` 或 `unknown` 并注明 `ancestry_reason`（如 `ancestry_depth_budget_exceeded`、`ancestry_byte_budget_exceeded`、`ancestor_field_unreadable`、`root_field_unreadable`、`broken_parent_chain`、`root_not_reached`）。
- **截断与预算分离表达**：范围截断（`scope.truncated`）仍仅反映 `max_nodes` 截断；单节点祖先链完整度独立通过 `ancestor_path_completeness` 与 `ancestry_reason` 表达。`ancestry.budget` 与 `capture.counts` 记录 `ancestry_json_bytes`、`ancestry_elapsed_ms` 与 `response_json_bytes`。

## `app_act` 可选 `path` 路径选择器（0.7.0 扩展）

`app_act`（单步与多步 `steps[]`）新增可选参数 `path`（可置于顶层 `path` 或 `target.path`），用于基于 `app_snapshot(include_ancestry=true)` 产出的完整窗口根祖先链，在当前附加窗口的实时 UIA 树上逐层精确定位目标元素，完全保留既有 `id`、普通实时选择器与多步 `steps[]` 语义。

- **结构定义（`schema_version: "uia-path-selector-v1"`）**：
  - `segments`（必填，数组）：从窗口根直接子级（深度 `0`）到直接父节点的 `[automation_id_or_null, name, control_type]` 三元组数组（窗口直接子级为 `[]`）。每段 `control_type` 必须为有效且非 `Unknown` 的 `ControlType`，`name` 必须为非 `null` 字符串（系统确认无名用 `""`），`automation_id` 为 `null` 或字符串（非空字符串要求精确匹配；`null` 仅要求实时 `AutomationId` 可读，允许跨窗口/进程变化时按 `(name, control_type)` 与完整路径定位）。
  - `target`（必填，对象）：包含必填 `type`（有效非 `Unknown` `ControlType`）与可选 `name`（精确区分大小写）、可选 `automation_id`（或其别名 `aid`，精确区分大小写；显式指定时不降级）。不允许传入 `index`、`name_contains`、`anchor` 或未知键。
  - `completeness`（必填，字符串）：必须为精确值 `"complete"`；缺失、`"partial"` 或 `"unknown"` 一律拒绝。
  - `snapshot_generation`（必填，正整数）：必须与当前附加窗口的活动 `snapshot_generation` 一致。
  - `collector_instance_id`（可选，字符串）：提供时必须与当前采集器实例一致，否则返回 `STALE_ID`。
  - `window_hwnd` / `window_hwnd_dec`（可选，十六进制 `"0x..."` 或正整数）：提供时必须与当前附加窗口的实时 HWND 一致，否则返回 `WINDOW_MISMATCH`。
  - `capture_id`（可选，字符串）：来源快照 `capture_id`，原样回写至 `resolved.path_evidence`。
  - `max_depth`（可选，整数，默认 `64`，范围 `0..256`）：允许的最大祖先深度（`segments.length > max_depth` 时报 `PATH_BUDGET_EXCEEDED`）。
  - `max_nodes`（可选，整数，默认 `2000`，范围 `1..10000`）：整次实时逐层遍历允许检查的最大子节点数，超限立即报 `PATH_BUDGET_EXCEEDED`（绝不在未扫描完分支时猜测唯一性）。
- **寻址优先级与允许/禁止混用规则**：
  - `app_act` 存在三种寻址方式：`path`、快照 `id`、普通实时选择器（`type`/`name`/`name_contains`/`aid`/`automation_id`/`anchor`/`index`）。
  - **严格互斥（禁止混用）**：当请求中出现 `path`（顶层或 `target.path`）时，禁止同时传顶层 `path` 与 `target.path`、禁止顶层 `path` 与兄弟 `target` 并存、禁止与 `id` 或任意普通选择器字段（`type`/`name`/`name_contains`/`aid`/`automation_id`/`anchor`/`index`）混用；违反一律返回 `BAD_ARGS` 与零动作回执（`resolved: null` + `resolve_failure`）。
  - 未传 `path` 时，完全保持 `0.7.0` 既有逻辑（先检查 `id`，否则走普通实时选择器）。
- **动作前实时校验与回执证据**：
  - 执行前重新核实当前附加窗口（实时 `NativeWindowHandle`、`ProcessId`、Win32 `IsWindow` 与归属 PID、追踪 `currentWinHwnd`、`attachedIdentity` 以及可选 `path.window_hwnd`）、采集器实例与 `snapshot_generation`。
  - 在实时 UIA 树上逐级调用 `FindAllChildren()`（绝不依赖 `FindAllDescendants`）匹配全部祖先段与目标类型/条件，严格要求最终候选唯一（`candidate_count === 1`）。
  - 命中后在 `resolved` 中写入真实 `match_basis`（如 `path:segments(2)+target(type+name)` 或 `path:root_direct+target(type+name)`）、`id_qualification: "path_generation_verified"`、实际匹配的 `ancestor_path`、`ancestor_path_completeness: "complete"` 及完整 `path_evidence`（含 `traversal: "find_all_children_level_by_level"`、`visited_nodes`、`depth`、`requested_segments`、`matched_segments`、`window_hwnd`/`window_pid`、`snapshot_generation`、`collector_instance_id`、`capture_id`）。
- **拒绝矩阵（统一返回 `isError: true` 或单步 `ok: false` + 零动作回执 `resolved: null` + `resolve_failure` + `outcomes.action_succeeded: false`）**：
  - `BAD_ARGS`：`path` 与 `id` 或普通选择器字段混用、重复传 `path`、`path` 非对象、未知键、非法 `max_depth`/`max_nodes`/`window_hwnd`/`target.type`。
  - `PATH_INCOMPLETE`：`completeness != "complete"`、缺少 `segments` / `target` / `target.type`、祖先段非三元组、祖先段 `name` 为 `null`（不可读）或 `control_type` 无效。
  - `STALE_ID`：缺失/过期 `snapshot_generation` 或跨采集器实例 `collector_instance_id`。
  - `WINDOW_MISMATCH`：`path.window_hwnd` 与当前附加窗口不一致，或当前附加窗口已关闭/句柄变更/归属 PID 改变。
  - `PATH_BUDGET_EXCEEDED`：路径深度超过 `max_depth`，或遍历检查节点数超过 `max_nodes`。
  - `PATH_UNREADABLE_EDGE`：窗口根不可读、实时 `FindAllChildren()` 失败，或匹配层级的子节点 `ControlType`（或同类型候选的 `Name`/`AutomationId`）读取失败。
  - `NOT_FOUND`：祖先段或目标层级实时零命中（`candidate_count: 0`，附 `failed_at`/`failed_depth`/`matched_prefix_depth`）。
  - `AMBIGUOUS_MATCH`：同一完整路径与目标条件下命中多个候选（`candidate_count > 1`，拒绝猜测且不接受 `index` 旁路）。
- **已知边界（遮挡/虚拟化、范围与路径证据）**：
  - **遮挡与屏外/虚拟化**：`path` 逐层走实时 UIA `FindAllChildren`（不看视觉像素遮挡），因此可命中被其他窗口遮挡但仍存在于 UIA 树中的控件；但对虚拟化容器（如资源管理器 Items View 未滚入视口的列表项、Chromium/Electron 虚拟列表或懒渲染 DOM），未实例化子节点不在实时 UIA 树中，会如实返回 `NOT_FOUND`，不能证明对象“不存在”。`click` 动作遇 `IsOffscreen=true` 时仍仅通过 UIA `ScrollItem.ScrollIntoView()` 尝试滚入视口，绝不模拟鼠标滚轮。
  - **窗口与世代范围**：`path` 严格限定于当前附加顶层窗口与当前 `snapshot_generation`，不跨窗口、不跨采集实例静默放行；跨窗口/重开进程复用历史祖先路径时，必须先 `app_attach`（并建议 `app_snapshot(include_ancestry=true)` 核对实际层级）获取目标窗口新的 `snapshot_generation` 与 `window_hwnd`。
  - **路径证据与语言/版本漂移**：`segments` 依赖实时 UIA `Name` 与 `ControlType` 的精确区分大小写匹配（以及显式给出的 `AutomationId`）；OS/应用语言切换或界面结构改版会导致 `NOT_FOUND` 并零副作用停止。同路径下的重复无区分兄弟节点（如无唯一 `AutomationId`/`Name` 的同类列表行）一律按 `AMBIGUOUS_MATCH` 拒绝。

## 错误码

| 代码 | 含义 |
| --- | --- |
| `BAD_ARGS` | 必要参数缺失，或参数值不符合该动作的要求。 |
| `STALE_ID` | ID 属于已过期或跨采集实例的快照世代（或缺失所需世代），需重新快照。 |
| `UNKNOWN_ID` | ID 字符串不在当前快照中。 |
| `NOT_ATTACHED` | 该操作需要先附加窗口。 |
| `NOT_FOUND` | 实时树中找不到对应元素，或给定的匹配序号超出范围。 |
| `AMBIGUOUS_MATCH` | 实时树中有多个元素符合条件，无法确定唯一目标。 |
| `PATH_INCOMPLETE` | `app_act` 的 `path` 选择器不是完整链（`completeness != "complete"`、缺失必需字段或包含不可读/无效祖先段）。 |
| `WINDOW_MISMATCH` | `app_act` 的 `path` 选择器指定了与当前附加窗口不同的 `window_hwnd`，或附加窗口已关闭/句柄或归属 PID 发生变化。 |
| `PATH_BUDGET_EXCEEDED` | `app_act` 的 `path` 选择器超出 `max_depth` 深度预算或 `max_nodes` 遍历节点预算（拒绝猜测，零动作）。 |
| `PATH_UNREADABLE_EDGE` | `app_act` 的 `path` 选择器在实时树上无法读取窗口根、子级枚举（`FindAllChildren`）或候选边属性（拒绝猜测，零动作）。 |
| `WINDOW_NOT_FOUND` | 没有顶层窗口匹配该操作的筛选条件。 |
| `WINDOW_TIMEOUT` | 启动后在给定时间内没找到窗口。 |
| `WINDOW_TOO_SMALL` | 截图时读到的窗口宽度或高度不大于零。 |
| `WINDOW_MINIMIZED` | 截图时目标窗口处于最小化状态（`IsIconic` 为真），拒绝截取缩略废图；hint：`The window is minimized; restore it first (SW_RESTORE) and retry.`。 |
| `LAUNCH_FAILED` | Windows 创建进程失败，消息带 Win32 错误号。 |
| `LAUNCH_HANDED_OFF` | 启动器先退出，且调用未传标题来继续寻找窗口。 |
| `PASSWORD_FIELD` | 密码控件上的模式输入 `type` 需要真实按键。 |
| `PHYSICAL_ONLY` | `press` 需要 `input="physical"`。 |
| `NO_TOGGLE` | 控件既不支持 Toggle，也不支持 SelectionItem。 |
| `UNSUPPORTED_PATTERN` | `set_value` 没有可写的 ValuePattern 或 RangeValuePattern，或 `type` 没有可写的 ValuePattern。0.6.0 起不再返回 `NO_VALUE_PATTERN` 与 `NO_PATTERN_TYPING`。 |
| `VALUE_OUT_OF_RANGE` | `set_value` 的请求值超出控件自己的范围。消息带请求值、控件真值和换算后的百分比。 |
| `VALUE_READBACK_MISMATCH` | `set_value` 或 `type` 写完后，ValuePattern、RangeValuePattern 的回读，或 TrackBar 的 `TBM_GETPOS`，与请求值不符。 |
| `NO_GROUND_TRUTH` | `set_value`：TrackBar 范围退化（`Max <= Min`）且控件类型像 Slider 或 Spin；或显式 `unit="native"`、文本为数字、控件像滑杆、只讲百分比、没有可读 TrackBar 位置、也没有 RangeValuePattern。 |
| `USER_ACTIVE` | `allow_on_idle` 的空闲时间门槛尚未达到。 |
| `FOREGROUND_FORBIDDEN` | 前台策略禁止这次需要接管前台的动作。 |
| `SHOT_FAILED` | `PrintWindow` 没能渲染目标窗口。 |
| `WAIT_TIMEOUT` | 在期限内未看到元素出现或消失。 |
| `UNKNOWN_TOOL` | `tools/call` 给出的工具名不存在。 |
| `CDP_UNAVAILABLE` | 读不到指定调试端口上的页面列表。 |
| `CDP_NO_TARGET` | 无匹配页面，或页面未提供调试 WebSocket 地址。 |
| `CDP_CONNECT` | 调试 WebSocket 连接失败。 |
| `CDP_ERROR` | 调试端对 `Runtime.evaluate` 返回了协议错误。 |
| `CDP_NO_EDITOR` | 插入非空文本时，选择器没有命中编辑器。 |
| `CDP_NO_ELEMENT` | 点击时，选择器没有命中元素。 |
| `CDP_TIMEOUT` | 轮询期间选择器一直没有命中元素。 |
| `INTERNAL` | 工具或单步动作抛出未归类的异常。 |

## V0.6 事件订阅与快照增量

服务端当前版本为 `0.7.1`（自 `0.6.0` 起引入事件能力）。事件能力加入一个工具 `app_events`。原有工具调用方式保持兼容，`app_snapshot` 没有 `since` 时继续返回原快照文本。工具总数为 10。

| action | 参数 | 内容 |
| --- | --- | --- |
| `subscribe` | `window`（含 `pid` 或 `title_contains`；仅订阅 `window_opened` 时可省略）。可选 `kinds`、`debounce_ms`（默认 80，范围 0–1000）、`lease_s`（默认 60，范围 1–900） | 返回 `subscription_id`、初始 `cursor`、窗口身份、过期时间和已注册子树处理器数。最多四个活跃订阅。 |
| `poll` | `since` 或 `subscription_id`。可选 `limit`（默认 64，范围 1–256）、`max_bytes`（默认 16384，范围 512–262144） | 返回 `events`、下一页 `cursor`、本页 `unmatched` 计数和 `has_more`。不等待未来事件。 |
| `status` | 可选 `subscription_id` | 有 ID 时返回本订阅计数（`registered_handlers` 为子树处理器数）；无 ID 时返回活跃订阅、物理总处理器数与 `desktop_watcher`（`{active, subscribers, registered_handlers}`，空闲为 `false/0/0`）。 |
| `unsubscribe` | `subscription_id` | 停止订阅，返回本次实际移除的处理器数量（仅关闭最后一份共享 `window_opened` 订阅时计入桌面监听 `+1`）。 |

`status` 的 `raw_events` 和 `emitted` 都是单个订阅自建立起的累计计数。

- `raw_events`（`watch.RawCount`）累计收到并路由到该订阅的原始 UIA 通知，包括因队列已满而计入 `dropped_raw` 的通知。用同一订阅的两次计数之差除以采样间隔，可得到原始通知速率。
- `emitted`（`watch.Seq`）累计发布到订阅日志并分配 `seq` 的事件，包括直接发布、去抖合并及树差分派生的事件。日志淘汰不会减少该计数。用同一订阅的两次计数之差除以采样间隔，可得到事件发布速率。

去抖合并会减少事件条数，树差分也能从一次通知派生多条事件，两个累计值可以不同。2026-11-27 的 Coopanion 实测中，`raw_events=319`，`emitted=53`。发布的 53 条中有 40 条来自树差分（25 条 `appear`、15 条 `gone`），因此不能用两数的差额计算去抖比例。

`kinds` 默认包括 `structure`、`property`、`appear`、`gone`、`focus`；`window_opened` 需在 `kinds` 中显式启用（不暴露 `window_scope`）。焦点由窗口子树内的 UIA `HasKeyboardFocus` 属性通知提供。UIA 回调只入队，窗口身份、名称和文本读回在原 STA 上解析。密码状态无法明确判定时，值与文本留空。属性通知按节点、类别和属性合并，记首次已知旧值、最后新值，标 `merged`。结构通知触发有限子树复读，`appear` 和 `gone` 标 `reconciled`。去抖窗口内出现又消失的节点可能不出现在净变化中。事件流不能作为逐个中间状态的业务审计。

订阅 `window_opened` 时必须先有成功的 `app_attach` 身份（`app_launch` 本身不建立此资格；无可用附加身份报 `NOT_ATTACHED`）。桌面监听仅绑定订阅当时 `app_attach` 确认的精确 PID，不跨进程追踪（因此可能漏报由其他 PID 拥有的渲染进程窗口或跨进程对话框；漏报时可另用 `app_window list` 查看当前窗口）；后续 `app_attach` 更换目标窗口不会取消或改写已存在的租约，老租约继续按其订阅时的 PID 过滤，新租约使用新的附加 PID。混合订阅时 `window` 选出的子树窗口也必须属于该 PID（冲突报 `BAD_ARGS`）。混合订阅若子树窗口关闭，仅摘除旧子树监听并将该订阅 `registered_handlers` 归零，桌面部分继续到租约止；纯桌面订阅不因旧窗口关闭触发 `EVENTS_TARGET_GONE`。共享桌面监听运行在独立 STA + 消息泵上，回调仅采集 HWND/PID/标题/时间戳并入有界队列，按捕获当时的目标订阅分发（晚来订阅不收旧通知）。

每个事件有 `seq`、`ts`、`kind`、`window`、`node`、`change` 和 `confidence`。使用 `seq` 排序和去重。回调采样的 `ts` 可能因合并或结构复读而与队列顺序不同。只有窗口及节点身份与最近完整快照唯一对应时，`node.id` 才携带该快照的 `eN`，`node.snapshot` 标出服务器内部快照代数。有节点的事件未获得全量快照中的 ID 时，`node.unmatched` 为 `true`。该布尔值涵盖未尝试对齐和尝试后未命中两种情况。自 0.7.0（自 0.6.4 候选引入）起通过 `alignment` 区分这两种情况。`window_opened` 事件中 `node` 固定为 `null`（不计入 `unmatched`），`window` 为刚打开的新窗口 `{pid, title, hwnd}`（`hwnd` 为数值句柄，`title` 可为 `null`），`change` 为 `{class_name, rect, visual_state, minimized, snapshot, snapshot_error}`（`class_name`、`rect`、`minimized`、`snapshot`、`snapshot_error` 均可为 `null`，其中 `rect` 为 `[x, y, width, height]` 四元组，真零矩形可保留）。`visual_state` 按 Window pattern 读回分为 `minimized`（`minimized: true`，不轻扫）、`not_minimized`（`minimized: false`，尝试轻扫）与 `unknown`（`minimized: null`，窗口可用时尝试轻扫）；明确读到 `IsOffscreen=true` 的非最小化窗口忽略；关闭中或扫描失败仍保留通知并将 `snapshot_error` 设为 `window_unavailable` 或 `scan_failed`。轻骨架仅含根（深度 0）和直接子级（深度 1），最多 30 行且无寻址前缀。**骨架仅供阅读，里面的编号不能传给任何工具。**

示例（`window_opened`）：

~~~json
{
  "seq": 7,
  "ts": "2026-11-27T04:52:11.834Z",
  "kind": "window_opened",
  "window": {"pid": 23864, "title": "Fixture dialog", "hwnd": 1234567},
  "node": null,
  "change": {
    "class_name": "FixtureClass",
    "rect": [280, 144, 320, 240],
    "visual_state": "not_minimized",
    "minimized": false,
    "snapshot": "Window \"Fixture dialog\"\n Button \"Close\"",
    "snapshot_error": null
  },
  "confidence": "direct"
}
~~~

`app_snapshot { since: "<cursor>" }` 返回 `changes`、`cursor`、`unmatched` 和 `has_more`。输出出现、消失、属性变化与 `window_opened`，游标仍跨过同一订阅中的 `structure` 和 `focus` 事件。增量查询不会重建 `eN` 映射。完整快照没有订阅限制，也不会清空事件日志。

游标形态为 `<subscription_id>:<seq>`，从上次已消费序号的下一项读取。重复使用同一游标可以重放尚在日志中的页面。队列最多 1024 条原始通知、日志最多 2048 条已输出事件。游标落后于日志保留窗口，或回调队列发生丢弃时，返回 `EVENTS_CURSOR_STALE`，需要重新订阅并获取完整快照。单条事件超过 `max_bytes` 时返回 `EVENTS_MAX_BYTES`，游标保持原位（可用原游标扩大 `max_bytes` 重试 `poll` 或 `app_snapshot` `since`）。字节限制适用于工具返回的内层 JSON，外层 JSON-RPC 编码可能更大。

| 错误码 | 含义 |
| --- | --- |
| `EVENTS_BUSY` | 活跃订阅达到上限。 |
| `EVENTS_UNKNOWN_SUBSCRIPTION` | 无有效订阅 ID，或过旧的结束记录已清除。 |
| `EVENTS_BAD_CURSOR` | 格式错误、与订阅不符或序号超前。 |
| `EVENTS_CURSOR_STALE` | 日志溢出或通知丢失，需要重建观察基线。 |
| `EVENTS_MAX_BYTES` | 当前字节预算装不下一条事件。 |
| `EVENTS_LEASE_EXPIRED` | 租约到期，需重新订阅。 |
| `EVENTS_TARGET_GONE` | 目标窗口已经关闭或 HWND 所属进程改变。 |
| `EVENTS_UNSUBSCRIBED` | 已主动取消。 |
| `EVENTS_CLEANUP_FAILED` | 显式取消时至少一个处理器摘除失败。 |
| `EVENTS_WATCHER_FAILED` | 共享桌面 `window_opened` 监听线程注册失败（已回滚本次订阅）。 |

租约从订阅成功前设定的时点起计算，读取不续租。租约到期、目标丢失和服务退出都会尝试清理 UIA 处理器。没有查询 ID 的 `status` 只展示活跃订阅。


## `app_act` 的 `unit` 参数（0.6.0 起）

`action="set_value"` 可以带可选参数 `unit`，取值 `"auto"`（默认）| `"native"` | `"percent"`，其他值报 `BAD_ARGS`。

| 值 | 含义 |
| --- | --- |
| `native` | 控件自己的 `Min..Max` 刻度。0..20 的滑杆写 `20` 就是滑到最右。 |
| `percent` | 0..100。同一个滑杆写 `100` 也滑到最右。 |
| `auto` | 等同 `native`。 |

**为什么需要它。** MSAA 约定 scrollbar 与 trackbar 的可访问值一律是百分比 —— `IAccessible::get_accValue` 的 Remarks：「Numeric values returned from scroll bar and trackbar accessible objects indicate percentages. They are integers between zero (0) and one hundred (100), inclusive, but might also be a limited range」，见 <https://learn.microsoft.com/en-us/windows/win32/api/oleacc/nf-oleacc-iaccessible-get_accvalue>。Win32 公共控件 TrackBar（窗口类含 `msctls_trackbar32`）经 MSAA 代理只暴露 `ValuePattern`、不暴露 `RangeValuePattern`，所以它在 0..20 上收到 `set_value "20"` 会写 20%（真值 4），读回仍是 `"20"` —— 自洽的假成功。

**现在的行为。** 对这类控件，写入前把 `native` 值换算成百分比；写入后用 `TBM_GETPOS` 读控件真值比对。不符合报 `VALUE_READBACK_MISMATCH`，超出控件范围报 `VALUE_OUT_OF_RANGE`。控件位置不会立刻到位，所以比对前会轮询到稳定或超时。有可写 `RangeValuePattern` 的控件（WPF Slider 等）不受影响，仍由 `RangeValuePattern` 分支处理。

**成功回执新增字段。** `unit`、`requested`（请求的原始数字）、`applied`（读到的地面真值）、`applied_verified`、`native_value`、`native_min`、`native_max`。仅当 `applied_verified === true` 时，才能确认写入值与可信回读一致。`false` 表示未确认，例如回读不匹配，或轨道条范围退化、返回非数值而无法确认（后者带 `warning` 和不可信的 `readback`）。部分分支会省略 `applied_verified`，此时也没有确认。有可报告的读数时会填 `applied`，调用方应同时检查验证状态。地面真值通过后不再追加 `warning`，避免与已验证的结果相互矛盾。

## 版本规则

1.0 之前，破坏性工具接口变更提升 minor 版本。`serverInfo.version` 读取程序集的 InformationalVersion，其值来自项目文件的 `Version`。工具版本升级保持 MCP `protocolVersion` 独立。

