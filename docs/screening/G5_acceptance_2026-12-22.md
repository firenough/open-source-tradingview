# Screen S5 / G5 验收记录（初验退回 → 复审通过）

> **复审结果（2026-12-22 20:50）：G5 通过；S5 返工验收通过，G4 的 dataCutoff 重开项已修复并恢复通过；S6 可开放。** 初验 G5-1/G5-2/G5-3 及启动双击建议均已修复并由 lead 实跑复验。下方保留初验记录，最终结论以文末“G5 复审通过”为准。

> 日期：2026-12-22 20:45（北京时间）  
> 验收人：lead  
> 依据：[交接说明 v2 S5/S6 节](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>)、[S5 交接](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S5_handoff_2026-12-22.md>)、[S5 API](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S5_ui_api.md>)、[S5 清单](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S5_g5_checklist_2026-12-22.md>)、`contract.md` §4。

## 结论

**G5 初验暂不通过；S6 暂不开放。** S5 的 179 checks 实跑全通过，主体 UI/校验/结果/CSV/stale/联动框架可用；但验收发现 **2 个 S5 功能问题 + 1 个 G4/S4 重开问题**，均需修复并补回归测试后复审。

## 必须修改

### G5-1（阻塞，S5 面板切换）切到其他面板后，新面板的 DOM 被筛选项关闭流程清空

- 位置：`hub/hub.html` `openPanelByName(name)` 与 `hub/screen/ui.js` `closeDrawer()` / `onPanelChange()`。
- 现状顺序：`openPanelByName(name)` 先执行 `PANELS[name]()` 渲染新面板（例如 settings/feeds），随后才调用 `ScreenUI.onPanelChange(name)`；`onPanelChange(name)` 因 `name !== "screen"` 调用 `closeDrawer()`，而 `closeDrawer()` 最后执行 `dock.innerHTML = ""`，把刚渲染的其他面板清空。
- 我的真实浏览器探针（复用 S5 的 mock server/Chrome harness；见 `.verify-1221/s5/accept_panel_switch_probe.py` / `.json`）：
  - 打开筛选抽屉成功后 `open:true`、pool 5、engine ready；
  - 点击 rail 的 `settings` 按钮后：`open:false, hidden:false, dockClass:"", dockText:"", dockChildren:0, hasScrPanel:false, panelOn:["settings"]`。
  - 即 rail 显示 settings 已选中，但 dock 是空白；用户需要再点一次才看到设置页。S5 的 179 checks 未覆盖切换到其他面板后的内容。
- 要求：调整顺序/清理范围，使“关闭筛选抽屉”只撤销筛选自己的 overlay/运行时/DOM，不删除随后要显示的新面板。建议：先调用 `ScreenUI.onPanelChange(name)`（让旧 screen 关闭并清空），再设置 `dock.classList`/`hidden` 并调用 `PANELS[name]()`；或 `closeDrawer` 仅在 `openPanel === "screen" || !openPanel` 时清空 dock。请保证切换到 settings/feeds 等面板后其内容实际可见、筛选 runtime 已 dispose；并加回归断言（切其他面板后 `dockText` 非空且含该面板内容、`#scrPanel` 不存在、无 worker 残留；再切回 screen 正常）。

### G5-2（阻塞，S5 联动）15s 超时/关闭时仍在途的 `pine:add` 若随后成功返回，overlay 不会被移除（可见的“错误”却留下隐藏 overlay）

- 位置：`ui.js` `addOverlayForLink` 的 15s 超时回调（约 L1352–1362）、`onOverlayReply`（约 L1254–1293）、`onWindowMessage` 开头 `if (!S.open ...) return`（约 L1293–1295）、`closeDrawer` 中 `S.cancelledOverlayKeys = new Set()`（约 L1509）。
- 现状：
  - 超时回调只清 `S.overlayPending`、置 `S.link.status="overlay_error"`；**没有把该 key 加入 `S.cancelledOverlayKeys`**。之后图表迟到返回 `{evt:"pine", key, ok:true, id:"..."}` 时，`onOverlayReply` 看 `S.overlayPending` 为空且 cancelled 集合无此 key，直接忽略；图表里实际已加入的 overlay 不会被 `pine:remove`。
  - 类似地，关闭抽屉时 `removeOverlayNow` 虽会把在途 key 加入 cancelled，但随后 `closeDrawer` 把 `S.cancelledOverlayKeys` 重置为空集合，且 `onWindowMessage` 在 `!S.open` 时早退；关闭期间迟到成功的 `pine:add` 也不会被清理。
- 我的真实浏览器探针（复用 S5 harness 的实际 `ui.js` + mock chart；见 `.verify-1221/s5/accept_overlay_late_reply_probe.py` / `.json`）：
  - 脚本 run（5/5 succeeded）后点结果行，设 `__dropPineAdd=true` → 15s 后 link `overlay_error`、`overlayId:null`；
  - 随后模拟图表迟到成功回复 `{evt:"pine", key:"screen-overlay-1", ok:true, id:"late-orphan-1"}`：约 0.4s 后 link 仍 `overlay_error`/`overlayId:null`，`window.__posts` 中针对 `late-orphan-1` 的 `pine:remove` 数为 **0**；即 UI 显示失败但图表实际留下了筛选 overlay。
- 要求：
  1. 超时/失败终止 pending 时把 key 记入取消/迟到清理集合；任何迟到 `ok:true` 回复都要按返回的 `id` 发 `pine:remove`（并清理该 key）。
  2. 关闭/切面板后的迟到回复也要能走同一清理路径（消息监听在 `!S.open` 时仍须处理筛选 key 的迟到清理；不要在有待清理 key 时清空集合）。
  3. 加浏览器回归：timeout 后迟到成功回复 → 发出对应 `pine:remove`；关闭抽屉时在途 `pine:add` 后迟到成功 → 同样移除；再验证用户指标保留、下一次点击正常。目标仍是“任意时刻至多一个筛选 overlay”，不能仅靠“迟到的 key 当时没画出来”的 mock。

### G5-3（阻塞，G4/S4 重开；S1/S4/S5 跨阶段）`/api/bars` 请求漏传 `now=dataCutoff`，dataCutoff 不是真正的闭合判定时钟

- 在验收 S5 时追查请求发现：`hub/screen/runner.js` `barsUrl` 只发 `source,symbol,tf,limit,to=dataCutoff,closed=1`，**不发 `now`**（S4 文档 L143 也明确写“不带 now”）；而 S1 `hub/server.py` 的 `closed_filter_clock(q.get("tf"), q.get("now"))` 在未传 `now` 时取**服务器当前时间**（`int(time.time()*1000)`），`to` 只是按 bar 时间戳过滤。
- 与契约冲突：`contract.md` L53：`dataCutoff = 本次 run 的闭合判定时钟（等价于 /api/bars?closed=1&now=dataCutoff）；同一 run 内所有 symbol 共用同一 dataCutoff`。现在每个请求使用的是各自处理时刻的服务器 `now`，不是快照里的 `dataCutoff`。
- 对 M1/M5/M15/M30/H1，bar.time 是收盘时刻，`to=dataCutoff` 恰好能挡掉未来 close 的 bar；但 **H4/D1/W1/MO1 的 bar.time 是周期起点**，挡不住“在 dataCutoff 时尚未闭合、但在服务器处理时刚好已闭合”的 bar。例：H4 08:00 bar 在 12:00 闭合；若 `dataCutoff=11:59:59.900` 而服务器在 `12:00:00.100` 处理，`to` 过滤仍保留该 08:00 bar，`closed=1` 用服务器 now 会判 true 并把它算进结果。D1 的 16:00 边界同理；W1/MO1 亦然。
- 影响：`snapshot.dataCutoff`、`evaluatedBar`/`barsHash` 与闭合判定时钟不一致；同一 run 不同 symbol 请求跨过收盘边界时，可能一部分多一根新 bar、一部分没有。9 个开放周期全部可被用户选择（基础字段），不仅是理论上的无效输入。
- 要求（S1/S4 协同）：
  1. `barsUrl` 增加 `&now=<dataCutoff>`（URL 编码），所有 `/api/bars` 请求都用本次 run 的同一 `dataCutoff`；补/改 S4 测试断言（原来断言“无 now”的用例要改为断言 now=dataCutoff）。
  2. S1 `now` 的文档从“仅测试用的固定时钟”改为此次 run 的 `dataCutoff/闭合判定时钟`（保留非负整数毫秒校验；S5/S6 不传业务 now 以外的值）；如不愿让 `now` 做业务参数，则需在 S1 提供语义等同的 `dataCutoff` 参数并在服务端对 H4/D1/W1/MO1 使用它；不能继续使用服务器当前时间代替。
  3. 加跨边界回归（例如 H4 08:00 桶、dataCutoff=11:59:59.900、server now=12:00:00.100）：以 dataCutoff 判定时该 bar 必须被剔除；并验证同一 run 多 symbol 使用同一截止时刻。
- 这是 G4 已通过项中遗漏的正确性缺陷，需随 G5 一起修并重新记录 G4 复核。

## 非阻塞建议

- **脚本启动期间的重复点击**：`startRun()` 在 `cfg.usesScript` 时先 await `/api/own-scripts`，此时 `S.running` 仍为 false、Start 按钮未禁用；用户快速点两次可能启动两次脚本查库并让第二次取代第一次（最终以第二次为准，但多一次请求/瞬态）。建议引入 `S.starting`/`S.creatingRun` 守卫（按钮禁用/入口 return），并加回归。此项不单独阻塞。
- S5 的 179 checks 使用 mock pool/bars/HTTP 与真实页面/iframe harness；真实 SINA feed + 真实 hub + 真实 chart 的端到端仍须在 S6 验收覆盖，不把 mock 通过当成真实数据验证。
- `closeDrawer` 的 `run.finished`/log promise 检查、`S.runId` 置空等主路径在测试中表现正确；无其他新增阻断。

## 自定语义裁决

- **A1.1、A1.2、A1.4 接受**；**A1.3 的关闭 dispose/清 DOM 主路径接受，但切其他面板会清空新面板（G5-1）必须修**。
- **A2 全部接受**（基础字段草案值不预填；事件固定 is_true/within；脚本副本 sha256 拒绝；回退确认）。
- **A3 全部接受**（事件订阅过滤、取消/重跑、状态种类、行状态/明细、进度）。
- **A4 全部接受**（stale 判定入参、显示/不自动重跑、恢复条件一致）。
- **A5 全部接受**（排序、CSV 29 列、日志显示；mock 路径测试通过）。
- **A6.1–A6.3、A6.5 的“不假成功”接受**；**A6.4/A6.5 的迟到清理存在 G5-2 阻断**（超时/关闭期间在途 add 的迟到成功会漏清理）。
- **B1、B2 接受**；**B3 接受**（S5 未改执行器/runner 核心、服务端、S2 字段/脚本、check_release；未 commit/push）。

## 复审实跑记录（供参考）

- `node --check hub/screen/ui.js` 通过；`python -m py_compile` 通过。
- `python hub/tests/screening_ui.py` → **179 checks, 0 failed**；报告 `.verify-1221/s5/screening_ui_report.json`；0 未捕获 JS 异常。
- 回归 `screening_contract.mjs`、`screening_executor.mjs`、`screening_runner.mjs`（176）、`screen_probe_fixture.mjs`、`screening_closed.py`、`screening_pool.py`、`validate_schemas.py`（59/59）通过。
- lead 探针：`.verify-1221/s5/accept_panel_switch_probe.py/.json`（G5-1）；`.verify-1221/s5/accept_overlay_late_reply_probe.py/.json`（G5-2）。

## 修改后交回

修 G5-1、G5-2、G5-3，补相应浏览器/单元回归并更新文档/契约记录后重新提交 G5 验收；通过前 S6 不开放。

---

## G5 复审通过（2026-12-22 20:50）

### 复审实跑（lead）

- `python hub/tests/screening_ui.py` → **191 checks, 0 failed**（含新增 panel-switch、late overlay reply、start guard 回归；0 未捕获 JS 异常）。
- `node hub/tests/screening_runner.mjs` → **177 checks 通过**；`screening_contract.mjs`、`screening_executor.mjs`、`screen_probe_fixture.mjs`、`screening_closed.py`、`screening_pool.py` 全通过；`validate_schemas.py` **59/59**。
- lead 自己的浏览器探针重跑：
  - `accept_panel_switch_probe.py` / `.json`：从 screen 点 rail settings 后 `open:false, hidden:false, dockChildren:6, dockText` 以 `SETTINGS...` 开头、`hasScrPanel:false, panelOn:["settings"]`——新面板保留、筛选已关闭（修复前 `dockChildren:0, dockText:""`）。
  - `accept_overlay_late_reply_probe.py` / `.json`：15s 超时后模拟迟到成功回复 `late-orphan-1` → `lateRemovePosts:1`（修复前 0），link 仍 `overlay_error`、`overlayId:null`，不把失败显示成成功且孤儿被移除。
- `screening_closed.py` 新增 H4/D1 跨边界用例通过；`screening_runner` 原“无 now”断言已改为 `to == now == dataCutoff` 且同一 run 共用。

### 修复确认

- **G5-1 已修**：`hub.html::openPanelByName` 先 `ScreenUI.onPanelChange(name)` 再设置 `openPanel`/渲染 `PANELS[name]()`；`closeDrawer` 仅在拥有 dock（`class screen`）或 dock 为空时清空，不再抹掉已接管的其他面板。复核通过。
- **G5-2 已修**：15s 超时/postMessage 抛错/取消 pending 都 `rememberCancelledOverlayKey`；`cancelledOverlayKeys` 在 close/buildDom 不再重置（上限 64）；`onWindowMessage` 对匹配 key 即使 `!S.open` 也进入 `onOverlayReply`；迟到成功按返回 `id` 发 `pine:remove`。新增 timeout 后迟到成功、close 后迟到成功回归；lead 探针确认。
- **G5-3 已修**：`runner.barsUrl` 现在每条 `/api/bars` 都带 `now=dataCutoff`（与 `to` 同值、同一 run 共用）；server docstring/S1/S4 文档同步；回归覆盖 H4 08:00 桶/D1 在 `dataCutoff=11:59:59.900` 但服务器时钟 `12:00:00.100` 时被剔除。**G4 重开项关闭，G4 恢复通过。**
- **非阻塞建议已落实**：`S.starting` 在 await `/api/own-scripts` 期间禁用 Start/Rerun/stale 按钮并阻止重入；S5 新增双点只产生 1 次 `/api/own-scripts`、1 run、5 bars、1 log 的回归。
- 无新增阻断项。S5 仍为 mock HTTP/chart 的离线真实浏览器回归；真实 SINA feed + 真实 hub 的端到端由 S6 最终验收覆盖。S5 未改 S3/executor 核心、S2 字段/脚本、forward-log schema、check_release；未 commit/push。

### 结论

**G5 通过，S5 交付接受；G4 恢复通过；S6（前向记录服务端、T+N、检查注册与最终验收）开放。**

