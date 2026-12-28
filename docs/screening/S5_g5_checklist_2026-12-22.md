# S5 自定语义验收清单（给 G5）

> 阶段：S5 UI 与图表联动。状态：已交付，待 lead G5 验收；**G5 通过前不进入 S6**。  
> 依据：`docs/screening/S5_ui_api.md`、`S5_handoff_2026-12-22.md`、`contract.json#s5Progress`；证据 `.verify-1221/s5/`。  
> 用法：逐项勾「接受」或标「修改 + 期望语义」。括号内为 `hub/tests/screening_ui.py` 的章节 / 断言名。  
> 复跑：`"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" hub/tests/screening_ui.py`（10 节，**179 checks**，约 2 分钟）；离线回归 `screening_contract.mjs`、`screening_executor.mjs`、`screening_runner.mjs`（176）、`screen_probe_fixture.mjs`、`screening_closed.py`、`screening_pool.py`、`validate_schemas.py`（59/59）。

## A. 需裁决的自定语义

### A1 开关、加载与生命周期

- [ ] **A1.1 开关**：默认关闭；`?screen=1` 写 `localStorage["chartHubScreen"]="1"` 并生效、`?screen=0` 移除；关闭时零副作用（无 rail 按钮、无 `ui.css`、无 `screen/*.js`、无顶层 `VelaLab`/`/vela.bundle.js`、无 worker、无 pool/bars/log 请求）。（`section_off`）
- [ ] **A1.2 开启后的加载分层**：开启时页面加载即按序加载筛选模块（`data-screen-module`）并 `mount()`；但 `/vela.bundle.js`、`ScreenExecutor`/`ScreenRunner`、worker、pool 仅在**打开抽屉**时创建/请求；不开抽屉零 worker/零 pool。（`section_open_and_layout`：`on: no worker before any run/open`、`on: no pool request before drawer opens`、`open: exactly one root bundle request, pool request without contractType`）
- [ ] **A1.3 打开创建 / 关闭 dispose**：每次打开新建 executor+runner 并订阅；关闭（rail 关闭/切面板/`pagehide`/`beforeunload`）撤销 overlay（按 id `pine:remove`）→ `runner.dispose()` → `executor.dispose()`（worker 全部 terminate，`live=0, terminated==created`）→ 状态清空 → `dock` 移除 `screen` 类且 `innerHTML=""`（无 `#scrPanel` 残留）；运行中关闭不提交日志。（`close mid-run`、`close after script run`、`final close`）
- [ ] **A1.4 顶层 `VelaLab` 常驻**：首次 bundle 加载后不卸载；重开抽屉不再请求根 `/vela.bundle.js`，重建 runtime 并重新 `loadPool`。（`reopen`）

### A2 条件、草案与校验

- [ ] **A2.1 字段目录**：15 项字段（11 基准 + 4 breaker-fvg 事件列）；A 下拉无空项；B 首项 `（不启用 B）`；基础字段标“阈值草案/未确认”、脚本字段标“已确认（仅 M15）”。（`fields`）
- [ ] **A2.2 基础字段草案不预填**：A 初始 `bar.close`，op 取草案 op（`gt`），**值留空**，placeholder “草案默认 gt 0（未确认，请填写）”；徽章“草案阈值·未确认”；hint 含 `minBars`/`nullSemantics`/默认草案提示；空值 Start 拒（`请填写有效数值`/`invalid_value`）。（`draft`、`start with empty draft A value is refused`）
- [ ] **A2.3 事件字段固定形态**：只允许 `is_true` + `within`（默认 5、整数 1–1000），hint 显示固定参数、`minBars=21`、`scriptHash`/`parametersHash`；面板周期不支持（仅 M15）时警告；`within 0/2000` 拒绝。（`event field`、`event hint`、`event field at panel tf M5 warns`、`within 0 refused`、`within 2000 refused`）
- [ ] **A2.4 操作符控件**：`state eq/neq` 接受 `true/false` 或数值；`between` 双输入（`value/value2`）；同 kind 换字段保留兼容 op/值。（`metric op between renders two value inputs` 等）
- [ ] **A2.5 配置校验**：tf ∈ 9 开放周期；lookback 1–1023；至少一交易所；A 必填；条件用 `ScreenContract.validateRunConditions`（不短路语义在运行期由 runner 验证）。（`lookback 2000 refused`、`between with both bounds valid shows no config error`）
- [ ] **A2.6 脚本副本**：启动前读 `/api/own-scripts` 按 `id="screen/unicorn-breaker-block"` → `group/name` → hash 匹配选择；`sha256Hex(source)===字段 scriptHash` 否则拒绝运行“无法保证逐值复现”；原文以 `sources` 传入 `startRun`；缺失 `script_copy_missing`。（`section_script_and_overlay` 联动副本测试、`section_validation` 未启动 run）
- [ ] **A2.7 主连回退确认**：回退池（`main_continuous` 或 `fallbackReason==="month_list_unavailable"`）必须勾选 `#scrConfirmFallback`（“我已知晓并使用主连回退池”）才可开始；未勾选本地拒绝文案含原因与“勾选确认”，不发 run/bars；勾选后 `confirmFallback:true` 运行，快照/日志记录 `contractType="main_continuous"`、`fallbackReason`。（`section_fallback_and_exchanges`）

### A3 运行、事件与状态显示

- [ ] **A3.1 订阅过滤**：`runner.subscribe` 只处理 `ev.runId === S.runId`；`symbol.done|issue` 写入/更新行（按 symbol 排序），`run.progress` 更新计数，终态固化；`handle.done` 兜底；`handle.log` 独立刷新不阻塞结果。（`section_cancel_and_close`、`section_script_and_overlay`）
- [ ] **A3.2 取消/重跑/按钮规则**：取消 = `handle.cancel("user")`，终态保留已完成行、剩余数；重跑按钮需非运行且有终态；按钮启用规则见 `S5_ui_api.md` §5。（`cancel`、`rerun`、`buttons after done`、`close mid-run`）
- [ ] **A3.3 状态种类与文案**：`running/idle/cancelled/all_failed/run_error/no_targets/partial_failure/insufficient_all/insufficient_partial/no_match/done_matched`；优先级 `partial_failure` 先于 `insufficient_*`；全失败 `byCode` 明细；全部 `insufficient_bars` 仍为 done（`insufficient_all`）。（`section_failures`、`section_script_and_overlay`、`section_fallback_and_exchanges`）
- [ ] **A3.4 行状态/明细**：`matched/not_matched/insufficient/failed`；`#scrIssues` 分“失败明细（failed）”“数据不足（skipped）”两组；行 A/B 单元格输出 `data-field/status/value/issue`，`evaluatedBar`/`matchedBar`（`data-matchedbars` JSON `[{which,field,time,close}]`）。（`section_base_run`、`section_failures`）
- [ ] **A3.5 进度显示**：运行中 250ms 刷新；终态显示 processed/total、成功/跳过/失败、耗时（`snapshot.startedAt/endedAt`）；runner 加载中/失败有独立文本且失败不假成功。（`section_base_run`、`section_cancel_and_close`）

### A4 stale

- [ ] **A4.1 判定入参**：`runner.checkStale({timeframe, lookback, exchanges, conditions, pool, scriptConfigs})`；不传图表周期/标的（传了也忽略）；`dataCutoff/engineVersion` 不传（保持默认）。（`section_stale`、`section_script_and_overlay`）
- [ ] **A4.2 行为**：stale 时显示 `#scrStale`（changed 列表 + “不会自动重跑”）+ `#scrStaleRerun`；不自动重跑、不清结果行/表/CSV；点“重新筛选”以新配置启动新 run 并清除 stale；配置改回一致自动不 stale；单改 chart 周期不 stale、无筛选 bars/log 请求。（`section_stale`、`section_base_run`、`section_script_and_overlay`）

### A5 结果表、排序、CSV、日志显示

- [ ] **A5.1 排序**：默认 `code` 升序；点表头切键/翻转；空值置后、同值按 symbol；状态序 `matched<not_matched<insufficient<failed`；表头 ▲/▼ 指示。（`sort A asc/desc`、`sort status asc/desc`）
- [ ] **A5.2 CSV 列**：29 列顺序与内容见 `S5_ui_api.md` §9.2；A/B 值、`matchedBar`、`evaluatedBar`、issue codes/issues、快照列（timeframe/lookback/poolVersion/poolAsOf/dataCutoff/engineVersion/scriptHash/parametersHash）；`\r\n` + RFC4180 转义；文件名 `<runId>_results.csv`；空目标 run 仅表头 1 行且可生成；`#scrCsvStatus`“已生成 CSV（N 行）”。（`csv`、`empty result CSV`）
- [ ] **A5.3 前向记录显示**：运行中 `pending`；无终态 `empty`；非 done 终态 `skipped`（reason，含 `run_cancelled`/`run_error`）；done 后 `pending→ok|failed|skipped`；`failed` 文案含 HTTP 状态与“不阻塞筛选结果”；UI 不重试、不直接 POST。（`log view`、`cancel: log skipped`、`all failed: no forwards log POST`、`log failure: run still done`、`insufficient all: log still done/ok`）

### A6 图表联动与 overlay

- [ ] **A6.1 切图**：点行按**快照** `timeframe` + 行 `symbol` 调 `HubScreenHost.setChartMarket`（经 `BY_TICKER` 解析 key/broker、`push({cmd:"set"})`）；基础字段快照 `linked_base`、**不发** `pine:add`/`pine:remove`；无快照点行只显示错误。（`base link`、`section_base_run`）
- [ ] **A6.2 脚本 overlay**：含脚本字段快照 → 取快照 `scriptConfigs[0]` + 读副本原文 → `pine:add {key:"screen-overlay-<seq>", source:原文, inputs:固定参数, props:{}}`；`ok:true` → `overlay_ok`（`overlayId/title`、expected/actual 哈希一致）；`ok:false` → `overlay_error` 不假成功；记录 `mismatch`/`warning`/`error` 与 DOM `data-*`。（`overlay` 8 项、`chart rejection`、`restore after rejection`）
- [ ] **A6.3 一致性提示**：scriptId、副本 sha256、parametersHash、目录 scriptHash/parametersHash/固定参数任一不一致 → `mismatch=true` + warning 含“无法保证逐值复现”，仍尝试叠加但明确提示；`expected`/`actual` 写入状态与 `#scrLink`。（`mismatch`、`tampered copy`）
- [ ] **A6.4 重复点击/切行/用户指标**：重复点或切行先按旧 `overlayId` 发 `pine:remove`，再发新 key 的 `pine:add`，任意时刻至多 1 个筛选 overlay；用户指标（`UserKeep`）与 `INDS`/`localStorage.chartHubIndicators` 始终不变；迟到成功回复的已取消 key 立即按返回 id 移除。（`repeat click`、`row switch`、`ind:removed`、`INDS untouched after script run`、`final close: INDS still untouched`）
- [ ] **A6.5 失败/超时**：副本缺失 → `overlay_error`+`script_copy_missing` 且不发 `pine:add`；副本被截断/图表拒绝 → `overlay_error`“脚本 overlay 叠加失败：…”且 `overlayId=null`；15s 未回复 → `overlay_error`“未在 15 s 内确认…不视为成功”；等图表 `loaded` 超时 8s → `overlay_error`“等待图表加载超时”；`ind:removed{id===overlayId}` → `overlay_removed`。（`missing copy`、`chart rejection`、`timeout`、`after timeout`、`ind`）

## B. 契约/范围复核项

- [ ] **B1 无 AI/自由表达式**：抽屉全文本无 AI/人工智能入口；条件只能由目录字段 + op + 数值/within 构成。（`no AI entry anywhere in the screening panel`）
- [ ] **B2 六交易所与保证金口径**：六行计数（含 0 项 `.zero`）、全选/部分/未选与 indeterminate；提示含公司基础保证金率、3 手 ≤20000 元、来源/版本/表日期/价格字段、不提供关闭开关、临近交割/临时调整/个人账户限制。（`exchanges`、`notice`、`all box`、`uncheck SHFE`）
- [ ] **B3 范围/所有权**：仅改 `hub/screen/ui.js`、`hub/screen/ui.css`、`hub/hub.html`（集成）、`hub/tests/screening_ui.py` 与文档（`S5_*.md`、`contract.json#s5Progress`、根工作计划、memory）；未改执行器/runner 核心、`hub/server.py`、`field/脚本`、`check_release.py`；未 commit/push。

## G5 结论

- 裁决：[ ] 全部接受 / [ ] 需修改（项号 + 期望语义）：
- 备注：
