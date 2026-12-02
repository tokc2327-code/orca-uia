# Changelog

## 0.7.1 - 2026-12-02

- **app_wait 的 state 不再静默降级**:state 只接受 appear / gone(区分大小写),其他任何值返回 BAD_ARGS。修前 state:"enabled" 会落进 (state == "appear") == present 的比较、被当成 gone 处理——对存在的元素永远超时,对不存在的元素反而立刻 ok,会让人写出反向断言。
- **app_window 的 list 明确交代截断（兼容说明）**:新增 returned(本次明细条数)与 truncated(count > returned)。count 仍是全部匹配数,明细仍封顶 WindowListLimit(20),windows[] 项结构 {hwnd,title,klass,pid,visible,rect} 保持不变。忽略未知顶层字段的读取端无需修改;采用严格顶层键白名单的读取端自 0.7.1 起需允许 returned 与 truncated。
- **app_window 列举范围与 app_attach 可附着提示对齐（P3 ⑥）**：明确 `app_window`（Win32 `EnumWindows`，包含 `visible: false` 隐藏窗、工具/IME/后台/零矩形辅助窗与 UIPI 提权窗）比 `app_attach`（仅 UIA3 `Desktop.FindAllChildren()` 且可读 `Name`/`ProcessId`/`BoundingRectangle` 的窗口，优先 `>= 80x60`）范围更广。改进 `app_attach` `WINDOW_NOT_FOUND` 错误信息与 `hint`，显式告知被 `app_window` 列出不保证可附着及具体筛选/恢复步骤（如先 `app_window action="show"`）。评估后保持 `app_window` 纯 Win32 轻量枚举且不新增易误承诺的跨进程 UIA 元数据字段。
- **未知工具参数拒绝与兼容迁移（可见行为变化）**:
  - **变化说明**:此前所有工具对拼写错误或未识别的顶层参数与嵌套对象字段会**静默忽略**（例如 `app_wait` 传 `statee="gone"` 静默退回 `appear`、`app_window` 传 `bogus_key=1` 仍返回 `ok`）。自本版本起，全部 10 个注册工具顶层参数及工具自有嵌套对象（`app_act.target`、`app_act.path`、`app_act.path.target`、`app_act.steps[i]`、`app_events.window`）在执行动作/启动进程前统一拒绝未知键并返回 `BAD_ARGS`，错误信息显式写出错误字段路径（如 `statee`、`bogus_key`、`target.nmae`、`window.bogus`、`steps[1].bogus_step_key`）及该位置的合法键清单。`app_act.steps[]` 到达未知字段坏步时遵循逐步回执契约（该步报 `BAD_ARGS`，外层 `isError=false`，保留前序步结果与 `stop_on_error` 语义）。
  - **确认保留的合法与兼容字段**:
    - `app_snapshot`:除基础参数外，保留已支持但此前 schema 漏列的 `format`（`"text"|"json"`）、`include_meta`，以及配合 `since` 使用的 `subscription_id`、`limit`、`max_bytes`（已同步补齐至 `tools/list` schema；不带 `since` 时传 `limit`/`max_bytes`/`subscription_id` 报 `BAD_ARGS`）。
    - `app_act` / `app_act.target` / `app_act.steps[i]`:保留 `automation_id`（`aid` 别名）、`anchor`、世代/实例限定字段（`generation`、`snapshot_generation`、`snapshot`、`collector_instance_id`、`instance_id`、`require_generation`）；`app_act.path` 与 `path.target` 保留 `window_hwnd_dec` 与 `aid`；对 `app_events` 与 `app_act` 传 `include_ancestry: true` 仍保留既有专用 `BAD_ARGS` 提示。
    - `target.control_type` 不属于合法字段（规范键为 `type`），现在起明确报 `BAD_ARGS`。
  - **协议层豁免边界**:JSON-RPC 外层字段（`jsonrpc`、`id`、`method`、`params`）、MCP `initialize` 扩展字段及 `tools/call` 中 `arguments` 之外的协议扩展（如 `_meta`）不受影响，仅校验工具参数及工具自有嵌套对象。
- 文档同步:docs/mcp-contract.md、README.md、README.zh-CN.md。

## 0.7.0 — 2026-12-01 (UIA-Refute-Runtime + UIA-Path-Selector + UIA-Ancestry + UIA-2026-11-30-01)
- **显式反驳 CLI 与运行时自动停用（`004_refutation_audit`，保持 `v1`–`v3` 兼容升级）**：
  - 新增增量 SQLite 迁移 `004_refutation_audit`（`skill_refutation_audit` 与 `skill_rederivation_link`，支持 `v3 -> v4` 无损升级与事务回滚），保留既有 `v1`–`v3` 库校验与既有验收命令兼容。
  - 新增共享证据校验引擎 `knowledge/refutation.mjs`、产品运行入口 `knowledge/skill-runner.mjs` 与 CLI 命令 `node knowledge/cli.mjs refute` / `node knowledge/cli.mjs run-skill`：严格以 SQLite 内权威记录（`skill_definition`、`skill_claim_ref`、`claim`、`skill_run`、`capture`、`observation`、`action_step`）与重算 SHA-256 交叉核验，不采信外部 JSON 自报状态；重复提交同一反驳证据严格幂等；明确拒绝跨版本反驳（`REFUTE_VERSION_SCOPE_MISMATCH`）、未绑定 claim（`REFUTE_CLAIM_NOT_BOUND_TO_SKILL_VERSION`）、缺记录（`REFUTE_MISSING_RUN_RECORD`）、合成/干跑（`REFUTE_SYNTHETIC_OR_DRY_RUN_REJECTED`）、重放（`REFUTE_REPLAY_REJECTED`）、篡改（`REFUTE_EVIDENCE_TAMPERED`）、非本地可信源（`REFUTE_UNTRUSTED_SOURCE`）、回读不可信（`REFUTE_UNTRUSTED_READBACK`）、动作未成功（`REFUTE_ACTION_NOT_EXECUTED`）与无语义矛盾（`REFUTE_NO_SEMANTIC_CONTRADICTION`）。
  - **重放拒绝持久化结论**：重放拒绝及全部被拒反驳均持久化为 `skill_refutation_audit` 的追加审计行（`outcome='rejected'`，保留来源、SHA-256、作用域、拒绝码与时间戳），绝不修改 `claim`、`claim_refutation`、`skill_definition.status` 或 `skill_state_audit`。
  - **运行时自动停用与非反驳普通失败分离**：`run-skill` 仅在受信任真实执行命中唯一目标且独立回读证明语义矛盾时自动提交反驳并将 Skill 迁移至 `needs_revision` 阻断后续加载；定位失败（`NOT_FOUND` 等）、瞬态超时/网络错误、不可信回读与重放/干跑仅记失败运行，不触发自动反驳；重推新候选版本（`0.2.0-candidate.1`）通过 `skill_rederivation_link` 显式关联原反驳审计。
  - 新增可控真机语义漂移夹具 `tests/fixtures/semantic-drift-fixture.ps1` 与单命令验收 `node knowledge/cli.mjs refute-accept`。
- **`app_act` 可选 `path` 路径选择器（单步与 `steps[]` 均支持，保持 `0.7.0` 兼容）**：
  - `app_act` 新增可选结构化、限定于当前窗口的 `path` 参数（`schema_version: "uia-path-selector-v1"`，支持顶层 `path` 或 `target.path`），复用 `app_snapshot(include_ancestry=true)` 的完整 `ancestor_path` 与 `0.7.0` 世代/实例/窗口校验；保留既有 `id`、普通实时选择器与多步 `steps[]` 语义 100% 不变。
  - 动作执行前实时重验当前附加窗口（`hwnd`/`pid`/Win32 `IsWindow`）、采集器实例与 `snapshot_generation`，在实时 UIA 树上完全基于 `FindAllChildren` 逐层走边（绝不依赖 `FindAllDescendants`）匹配完整祖先路径与目标类型/条件，严格要求候选唯一（`candidate_count === 1`），并将真实 `match_basis`、`ancestor_path`、`ancestor_path_completeness: "complete"` 与完整 `path_evidence` 写入 `resolved`。
  - 明确拒绝部分/不完整链（`PATH_INCOMPLETE`）、实时不可读边（`PATH_UNREADABLE_EDGE`）、跨窗口或附加窗口失效（`WINDOW_MISMATCH`）、过期世代/跨实例（`STALE_ID`）、零命中（`NOT_FOUND`）、同路径多命中歧义（`AMBIGUOUS_MATCH`）、深度/节点预算耗尽（`PATH_BUDGET_EXCEEDED`）及未经说明的 `path` 与 `id`/普通选择器混用（`BAD_ARGS`），统一返回清晰错误码与零动作回执（`resolved: null` + `resolve_failure` + `outcomes.action_succeeded: false`）。
  - 新增受控真机计数夹具 `tests/fixtures/path-fixture.ps1` 与单命令验收 `node knowledge/cli.mjs path-accept`，覆盖同名分支、跨进程 `AutomationId` 变更、全套反例零副作用及 Edge（受控本地页）与资源管理器（合成目录）独立窗复验。
- **按需祖先链证据（`include_ancestry`，只读选项，保持 `0.7.0` 契约兼容）**：
  - 全量 `app_snapshot` 新增可选 `include_ancestry`（默认 `false`）及可选预算参数 `ancestry_max_depth`（默认 `64`）、`ancestry_max_bytes`（默认 `524288`）；关闭或省略时原文本输出、节点集合、过滤语义、`eN`/世代作用域、计数、截断与性能开销保持 100% 不变。
  - `app_snapshot { since, include_ancestry: true }`、`app_events { include_ancestry: true }`、`app_act { include_ancestry: true }` 均显式报 `BAD_ARGS` 拒绝；增量/事件/动作差异 `scope` 明确标注 `ancestry_included: false` 与 `ancestry_supported: false`。
  - 开启时复用 DFS（`Walk`）与 BFS（`WalkBfs`）实际 UIA 父子边，在展示过滤前记录去重祖先表（`structuredContent.ancestry`，`schema_version:"uia-ancestry-v1"`，含无名与屏外祖先，被过滤祖先绝不分配 `eN` / `qualified_id`），区分系统确认无名（`name:""`、`name_status:"ok"`）与读取失败（`name:null`、`name_status:"unreadable"`），并在预算/断链/不可读时输出 `partial` 或 `unknown` 与 `ancestry_reason`，同时记录 `ancestry_json_bytes`、`ancestry_elapsed_ms` 与 `response_json_bytes`。
  - 知识层（`knowledge/identity.mjs`、`knowledge/ingest.mjs`、`knowledge/cross-session.mjs`）新增祖先链完整性核验（绑定 `capture_id`/`snapshot_generation`/`collector_instance_id`、防自环/断链/跨采集引用/伪完整/未达窗口根/不可读字段，异常强制降级并留证）；仅在证据完整且 `(name, control_type, ancestor_path)` 上下文唯一时允许 `name_ancestor_path` 身份绑定（窗口内与跨会话均生效），100% 兼容老库与历史无 `include_ancestry` 响应。
  - 新增受控夹具 `tests/fixtures/ancestry-fixture.ps1`、独立 UIA 父链核验探针 `tests/verify-uia-parent-chain.ps1` 及可复跑单命令验收 `node knowledge/cli.mjs ancestry-accept`。
- **Part A · 采集信封与构建追溯**：全量/增量 `app_snapshot`、启用 `changes` 的 `app_act`（逐步对应）及 `app_events poll` 输出独立 `capture_id`、带时区 `captured_at`、`collector`（含内嵌源码 SHA-256 与 Git 脏树状态构建指纹）、协商 `protocol_version`、HWND/PID、规范化 `effective_params`、`counts` 与 `scope`；保留全量 `app_snapshot` 默认文本格式兼容旧解析器，同时通过 MCP `structuredContent`（及显式 `format:"json"` / `include_meta:true`）输出结构化信封；同时保留截断与部分不可读证据，并显式禁止以分页/增量作为全窗“对象不存在”证据。
- **Part B · 世代与 ID 校验（已裁定项 #1 · 默认硬拒裸 `eN` + 升版 `0.7.0`）**：每次全量快照、`app_attach`、`app_launch` 推进进程实例作用域 `snapshot_generation`，增量/`poll` 保留 ID 表；动作执行前校验世代，过期/跨实例/缺世代引用返回 `STALE_ID` 且零副作用，当前世代不存在返回 `UNKNOWN_ID`。自 `0.7.0` 起 `RejectBareIdByDefault` 翻转为 `true`，默认硬拒不带世代限定的裸 `eN`（带 `qualified_id` 或有效 `snapshot_generation` 正常执行）；迁移期保留临时放行环境变量 `ORCA_UIA_ALLOW_BARE_ID=1` 作为逃生口（放行时标记 `bare_compat`；若显式设 `ORCA_UIA_REJECT_BARE_ID=1` 或单请求传 `require_generation:true` 仍拒绝），**该临时放行环境变量为迁移期逃生口，将在下一版本移除**。项目文件 `<Version>` 升至 `0.7.0`。
- **Part C · 操作前身份与可信回读（已裁定项 #2 · 保持默认降级）**：单步与多步 `app_act` 在动作前采集未截断 `resolved`（含 `name`、`automation_id`、`control_type`、`runtime_id`、`rect`、`window`、世代、`ephemeral_id`、真实 `match_basis`、`candidate_count`、显式 `index` 依据与 `field_status`）；动作失败保留 `resolved`，定位失败置空 `resolved` 并附 `resolve_failure`；`readback` 与 `outcomes` 明确区分 `action_succeeded`、`event_alignment` 与 `value_readback`（`win32:TBM_GETPOS`、`uia:RangeValuePattern.Value`、`uia:ValuePattern.Value`）。已裁定保持快照 `AutomationId` 消失时的默认降级路径（`StrictAutoIdByDefault=false`），并在 `resolved` 中如实标记 `automation_id_fallback: true` 与真实依据，继续保留 `ORCA_UIA_STRICT_AUTOID=1` 严格模式开关。
- **Part D · 事件 RuntimeId 与对齐**：复用缓存外 `RuntimeId` 读取并在 `Recipe` 中保存短期身份；事件按入队时已知窗口和世代对齐，世代不一致（`generation_mismatch`）、重复 `RuntimeId`（`runtime_id_duplicate`）或可读身份冲突（`runtime_id_conflict`）均保留未匹配与原因；仅在真正缺失 `RuntimeId` 时才使用弱匹配并标记 `alignment_basis`。
- **合并 `origin/main`（`893cba3`）与发布形态对齐**：合入 `893cba3` 的 `set_value` `unit` Schema 描述修复（明确 `auto` 默认等同 `native`）、10 工具列表与错误码（`UNSUPPORTED_PATTERN`、`VALUE_READBACK_MISMATCH`、`NO_GROUND_TRUTH`）文档同步；更新 `knowledge/acceptance.mjs`、`knowledge/cli.mjs`、`knowledge/step-readback-accept.mjs`、`knowledge/skill-accept.mjs` 与 `clients/uia-driver.cjs`，支持直接发现并使用发布单文件 `dist/win-x64/orca-uia.exe` / `ORCA_UIA_EXE`（无需强依赖 `bin/Release` 开发 DLL），并在双语 README 与 `knowledge/README.md` 明确包内/包外（Node.js 24+ `node:sqlite`、`pwsh`）依赖边界。
- **验收工具**：新增 `tests/Run-UiaEvidence.ps1` 及可控夹具 `tests/fixtures/evidence-fixture.ps1`、`tests/fixtures/runtimeid-conflict-fixture.ps1`，覆盖 `V-00`、`V-A1`、`V-A2`、`V-B1`、`V-B2`、`V-C1`、`V-C2`、`V-C3`、`V-D1`、`V-R1`（`0.7.0` 默认硬拒裸 `eN` 与 `ORCA_UIA_ALLOW_BARE_ID=1` 逃生口验证）与 `V-E1`（`main.cpl,,2` + `SPI_GETMOUSESPEED` 实写与恢复原值验收）。

## 0.6.3 — 2026-11-27

- `app_snapshot` 新增可选参数 `breadth_first`（默认 `false`，显式 `true` 时按层优先遍历）与 `skip_zero_rect`（默认 `false`，仅省略成功读到 `0x0` 的原可输出行并保留后代缩进与最近有名祖先）；全量表头新增 `max_depth`（空树为 `-1`），保留 `max_nodes + 1` 前瞻与 `Ids die on the next snapshot.` 语义。
- `app_events` 新增显式事件种类 `window_opened`（默认 `kinds` 仍为 `structure`、`property`、`appear`、`gone`、`focus`；不暴露 `window_scope`），基于独立 STA + 消息泵的共享桌面 `WindowOpenedEvent` 监听，按订阅当时 `app_attach` 确认的精确 PID 过滤并分发，支持纯桌面与混合租约生命周期、`app_snapshot since` 增量输出、三态 `visual_state`、关闭竞争 `snapshot_error` 及最多 30 行无编号的只读轻骨架。
- 全局 `app_events status` 新增 `desktop_watcher`（`active`、`subscribers`、`registered_handlers`），`registered_handlers` 计物理总数（共享注册计 1）；新增错误码 `EVENTS_WATCHER_FAILED`。
- 版本号升级至 `0.6.3`，更新 [MCP 契约](docs/mcp-contract.md) 与双语 README，并披露 `FindAllDescendants` 5 处已知问题留待后续版本修复。

## 0.6.0 — 2026-11-26

- 新增 `app_events` 工具（支持 `subscribe`、`poll`、`status`、`unsubscribe`），工具总数从 9 个增至 10 个，提供窗口作用域 UIA 事件订阅、游标分页与租约过期清理（最多 4 个活跃订阅）；事件流不作为逐条中间状态的业务审计，去抖窗口内出现又消失的节点可能不出现。
- `app_snapshot` 新增可选参数 `since`，传入事件游标时返回仅包含出现、消失与属性变化的 JSON 增量，不传时保持原有文本快照输出。
- 新增事件相关错误码：`EVENTS_BUSY`、`EVENTS_UNKNOWN_SUBSCRIPTION`、`EVENTS_BAD_CURSOR`、`EVENTS_CURSOR_STALE`、`EVENTS_MAX_BYTES`、`EVENTS_LEASE_EXPIRED`、`EVENTS_TARGET_GONE`、`EVENTS_UNSUBSCRIBED`、`EVENTS_CLEANUP_FAILED`。
- `set_value` 新增可选参数 `unit`（`auto`、`native`、`percent`，默认 `auto`），传入其他值报 `BAD_ARGS`；针对仅暴露百分比 `ValuePattern` 的 Win32 TrackBar 等控件，写入前按控件范围换算，写入后通过 `TBM_GETPOS` 轮询真值校验，不符时报 `VALUE_READBACK_MISMATCH`。
- 收紧 `set_value` 的范围与真值校验：越界严卡控件区间并报 `VALUE_OUT_OF_RANGE`，范围退化或需换算但读不到真值时报 `NO_GROUND_TRUTH`，并调整宽范围滑块的回读容差以避免合法写入误报；成功回执新增 `unit`、`requested`、`applied`、`applied_verified`、`native_value`、`native_min`、`native_max` 字段（拿不到真值时不输出 `applied` 与 `applied_verified`）。
- 改进找窗与事件订阅的资源管理：找窗阶段及时释放候选窗口引用，事件处理器支持幂等注册，无焦点预热注册失败时可回滚。
- 版本号升级至 `0.6.0`，[MCP 契约](docs/mcp-contract.md) 补充事件接口、`unit` 参数及新增错误码说明，并补充事件租约与滑块真值写入的实时回归测试。

## 0.5.0 — 2026-11-24

- 首次为基线 `cbb37cd` 的九个 MCP 工具定版，包含 `app_launch`、`app_attach`、`app_warmup`、`app_window`、`app_cdp`、`app_snapshot`、`app_act`、`app_wait` 和 `app_shot`。
- `app_snapshot` 输出快照作用域的元素 ID 和控件状态标记，例如 `[on]`、`[off]`、`[selected]`、`[expanded]`、`(disabled)`。`app_act` 可执行多步操作并报告操作后状态。
- `app_shot` 通过 `PrintWindow` 将目标窗口保存为 PNG。
- 启动或附加窗口时默认尝试设置 `WS_EX_NOACTIVATE`，减少 UIA 操作夺取前台焦点的情况。
- `initialize` 从程序集读取版本。发布提供 Windows x64 单文件，接口见 [MCP 契约](docs/mcp-contract.md)。
- `tests/foreground-sentinel.ps1` 重写判定:每条 WinEvent 分三档 —— `steal`(前台离开基准窗口,或焦点落进一个能被激活、当时却不在前面的窗口)、`inert`(焦点落在 `WS_EX_NOACTIVATE` 窗口里,拿不走键盘)、`same-window`(事件落在本来就在前面的窗口里)。只有 `steal` 判失败。旧版只要 root≠基准就记违规,把自己那条命令把控制台顶到前台也算成抢占。
- 基准窗口改为「等前台稳定 400ms 再取」;`-WatchPids` 模式下先等前台离开被盯的进程,等不到就在报告里写 `baselineIsWatched: true`。
- `-WatchPids` 从 `[int[]]` 改成收逗号串(原来用 `-File` 传两个 pid 会参数绑定失败)。`passed` 在 watch 模式下不再要求 `endForeground == baselineForeground`:人自己切窗口不该算违规。
- 报告新增 `watchMode`、`watchedPids`、`baselineIsWatched`、`foregroundUnchanged`、`stealCount` 和三类事件的完整明细。
- 实测(33 步计算器验收,`-WatchPids`):33/33 步全过,`stealCount: 0`、`inertFocusCount: 0`、`sameWindowCount: 0`,前台句柄 0x50842 → 0x50842。反向对照(后台进程对记事本 `SetForegroundWindow`)抓到 1 `FOREGROUND` + 2 `FOCUS`,证明钩子有效。

