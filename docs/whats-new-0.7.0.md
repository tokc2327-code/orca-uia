# orca-uia 0.7.0 更新要点

- 快照可按需附带祖先链。`app_act` 可用窗口根路径定位控件，并检查窗口、采集器实例和快照世代。
- 裸 `eN` 默认返回 `STALE_ID`。已有脚本请改用 `qualified_id` 或传入当前 `snapshot_generation`。
- 可选知识层用 SQLite 保存交互证据，可编译并执行多步 Skill。同一个累计 JSON 文件支持逐步验证字段值、增量和不变量。失败回执记录已确认效果、已观测偏差、效果未知与未执行的步骤。
- Windows x64 采集器可独立运行。知识层另需 Node.js 24+ 和采集器。当前仓库已合入 Beta 源码，0.7.0 EXE 待独立验收和发布。

[完整变更历史](../CHANGELOG.md) · [MCP 契约及迁移说明](mcp-contract.md) · [知识层用法](../knowledge/README.md)

## English

- Snapshots can include ancestry on request. Window-rooted `app_act` path selectors check the window, collector instance, and snapshot generation.
- Bare `eN` IDs return `STALE_ID` by default. Update scripts to use `qualified_id` or supply the current `snapshot_generation`.
- The optional SQLite knowledge layer compiles and runs multi-step Skills. Steps can validate field values, deltas, and invariants against one cumulative JSON file. Failure receipts show confirmed effects, observed deviations, unknown effects, and steps that did not run.
- The Windows x64 collector runs as a standalone executable. The knowledge layer also needs Node.js 24+ and the collector. Beta source is in the repository. The 0.7.0 executable is pending independent acceptance and release.

[Full changelog](../CHANGELOG.md) · [MCP contract and migration](mcp-contract.md) · [Knowledge-layer guide](../knowledge/README.md)
