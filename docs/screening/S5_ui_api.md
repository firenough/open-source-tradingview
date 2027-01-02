# Screen S5 筛选抽屉 UI 与图表联动接口/交互说明（2026-12-22）

> **历史口径（v1 / v1.1）｜非 Stage v2 当前说明。** 本文记录 v1 筛选抽屉 UI 与图表联动（含 v1.1 增量说明）；A/B 条件面板、默认过滤、固定 29 列 CSV 与旧 DOM 已被 Stage v2 的两阶段流程、当前结果 List 与命名 List 取代。Stage v2 的运行时字段与脚本登记以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 为准（两个脚本、6 个事件信号、支持/已验证周期、参数策略 `chart_instance`）；v2 交互与接口以 [README.md](README.md) 和 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) 为准。以下正文技术内容未改写。

> **v1.1 当前交互（2026-12-27）**：入口默认开启（`?screen=0` 关闭）；条件 A/B 只列 Unicorn 模型信号，B 启用后可选 A 且 B / A 或 B；结果默认只显示命中与 issue 行，可选“显示未命中”；面板宽 `min(980px,68vw)`；无保证金口径/基础阈值草案文案。详见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)，下文为 v1 历史交互。

> 所属阶段：S5 / G5（UI 与图表联动）。适用对象：lead G5 验收、S6（前向日志服务端/最终验收）、后续 UI 维护。  
> 依据：`筛选面板任务计划书_v1.4.md` §2/§3/§4、`筛选面板子任务交接说明_v2.md` §S5、`docs/screening/contract.md`、`docs/screening/fields.json`、`S3_executor_api.md`、`S4_runner_api.md`、`docs/screening/contract.json#evaluationHost`。  
> 本文标注「**S5 自定**」的条目是契约未细化、由本阶段实现并需 G5 确认的交互/显示语义，已同步写入 `contract.json#s5Progress.decisions`。

## 1. 交付物与所有权

| 文件 | 说明 |
|---|---|
| `hub/screen/ui.js` | 筛选抽屉逻辑 + 图表联动（UMD 挂 `window.ScreenUI`；依赖全局 `ScreenContract`、`ScreenFields`、`ScreenRunner`、`ScreenBrowser`；不引用 `VelaLab`，不直接发 `/api/bars` 或 `/vela.bundle.js`） |
| `hub/screen/ui.css` | 抽屉样式（仅作用于 `#dock.screen` / `#scrPanel` 及 `.scr-*`，不引入外部字体/图片/网络资源） |
| `hub/hub.html` | 集成：① `openPanelByName()` **先**调 `ScreenUI.onPanelChange(name)`（关闭旧筛选抽屉并只清自己的 DOM）再设置 `openPanel`、切 `screen` 类、渲染新面板（G5-1）；② `window.HubScreenHost`（`openPanel/currentPanel/frameWindow/chartMarket/setChartMarket`）；③ 页面末尾功能开关加载块（内联 IIFE） |
| `hub/tests/screening_ui.py` | 离线浏览器实测（headless Chrome + 临时端口 mock HTTP 服务 + 真实 `hub.html`/`vela.html`/`vela.bundle.js`/iframe），**191 checks**（G5 返修新增切面板/迟到回复/双击守卫/now=dataCutoff 断言）；UI 与联动合并在一个脚本（范围内允许 `screening_ui*`/`screening_link*`） |
| 文档 | `S5_ui_api.md`（本文）、`S5_handoff_2026-12-22.md`、`S5_g5_checklist_2026-12-22.md`、`contract.json#s5Progress` |

**S5 原实现未改**：`hub/screen/{contract,fields,snapshot,executor,browser,events}.js`、`hub/feeds/*`、`my-pine/*`、`docs/screening/fields.json`、`docs/screening/forward-log.schema.json`、`scripts/check_release.py`（S6 统一注册）、任何其他既有 UI 模块（`lab.js`、`vela.html`、`ind_core.js`、`log_panel.js` 等）。**G5 返修**按 G5-3 授权修改 `hub/screen/runner.js`（`barsUrl` 增 `&now=dataCutoff`）与 `hub/server.py`（`closed_filter_clock` 文档字符串说明 `now` 为 dataCutoff 业务时钟；行为未变），并更新 S1/S4 测试与文档。未 commit/push。

## 2. 功能开关与加载

| 项 | 行为 |
|---|---|
| 开关键 | `localStorage["chartHubScreen"] === "1"` |
| 开启 | `hub.html?screen=1` 写入 localStorage 并生效；也可在控制台写 `localStorage["chartHubScreen"]="1"` 后刷新 |
| 关闭 | `hub.html?screen=0` 移除 localStorage 键；默认（键不存在或非 `"1"`）即关闭 |
| 关闭时 | 内联块立即 `return`：**无**筛选 rail 按钮、**不注入** `ui.css`、**不加载** `screen/*.js`、顶层**不加载** `/vela.bundle.js`、**不创建** `VelaLab`/worker、**不发** `/api/screening/*`/`/api/bars`/`/api/screening/log` 请求。页面自身既有行为（图表 iframe 的 `vela.html`/`lab.js`、`/api/instruments`、`/api/symbols`、图表自身 bars、`log_panel.js` 轮询等）保持原样 |
| 开启时（页面加载） | 追加 `<link rel="stylesheet" href="screen/ui.css" data-screen-ui="1">`，然后按固定顺序以 `script[data-screen-module]`（`async=false`）加载 `screen/contract.js → fields.js → snapshot.js → executor.js → browser.js → events.js → runner.js → ui.js`，加载完调用 `ScreenUI.mount()`。任一脚本 `onerror` 时写 `window.__screenLoadError` 并仍调 `mount()`（抽屉显示“筛选模块未加载完成”占位，不崩溃）。模块加载本身不发 pool/bars/log/bundle 请求、不建 worker |
| 开启后未开抽屉 | rail 出现 `#railScreen` 按钮，`PANELS.screen = renderScreen`；无请求、无 worker、`ScreenUI.getState().open === false`、`engineState === "idle"` |
| 打开抽屉（第一次） | 点 rail → `HubScreenHost.openPanel("screen")` → `openPanelByName` → `PANELS.screen()`（`renderScreen`）→ 构建 `#scrPanel` DOM、`ensureRuntime()`：加载 `/vela.bundle.js`（经 `ScreenBrowser.createBrowserExecutor`，SHA-256 校验）→ 创建独立 `ScreenExecutor` → `new ScreenRunner.ScreenRunner({executor, fetch})` → `runner.subscribe(onRunnerEvent)` → 调 `runner.loadPool({})` 一次。**首次打开前不请求根 `/vela.bundle.js`、不建 worker、不请求 pool** |

> S0 契约：`evaluationHost.decision = "shell loads vela.bundle.js and creates VelaLab.PineWorkerEngine on demand only when the screening panel opens"`。

### 2.1 `HubScreenHost`（`hub/hub.html` 定义，`ui.js` 调用）

| 方法 | 语义 |
|---|---|
| `openPanel(name)` | 转发 `openPanelByName(name)`（`"screen"` 或 `null`/其他面板名） |
| `currentPanel()` | 当前 `openPanel` 值 |
| `frameWindow()` | `$("frame").contentWindow`（图表 iframe） |
| `chartMarket()` | `{ symbol: st.ticker, tf: st.tf, engine: st.engine }` |
| `setChartMarket(symbol, tf)` | 用 `BY_TICKER`（`/api/instruments` 构建的 ticker → `{key, broker}`）更新 `st.key/st.broker`（未命中 `st.key = symbol`）、`st.ticker = symbol`、`st.tf = tf`；若 `st.engine !== "vela"` 则切 vela、`save(); paint(); loadEngine()` 并返回 `false`；否则 `push()` 向 iframe 发 `{cmd:"set", symbol, tf}`（origin=`location.origin`），返回 `live`（iframe 内 `labChart.setMarket` 存在与否）。不打开/关闭抽屉，不改面板配置 |

`openPanelByName(name)`（G5-1）：**先** `ScreenUI.onPanelChange(name)`（`name !== "screen"` 且抽屉打开时 `closeDrawer()` 撤销 overlay、dispose runtime、只清空筛选自己的 dock 内容），**再**设置 `openPanel`、更新 rail 选中态、移除 dock 的 `wide/strategy/lab/replay/screen` 类并 `if (openPanel) PANELS[openPanel]()`。这样切到 settings/feeds 等面板时新面板内容不会被 `closeDrawer` 清空；`closeDrawer` 自身也只在 `dock.classList.contains("screen")` 或 dock 为空时才 `dock.innerHTML = ""`（双保险）。

### 2.2 生命周期（打开创建 / 关闭 dispose）

- 每次打开抽屉都会新建 `ScreenExecutor` + `ScreenRunner`（`ensureRuntime` 守卫避免并发重复创建；`S.gen` 代际守卫丢弃过期的异步完成并 `dispose` 其 executor）。
- 关闭路径：点 rail 关闭（`openPanel(null)`）、切到其他面板、`pagehide`、`beforeunload` → `closeDrawer()`：
  1. `S.open = false; S.gen++`；
  2. 清 pending loaded timer；`removeOverlayNow(false)`（撤销待确认 overlay 并把其 key 记入 `cancelledOverlayKeys`、按 id 发送 `pine:remove`，只动筛选 overlay）；
  3. `S.runId = null`；`runner.dispose()`、`executor.dispose()`（终止所有 `PineWorkerEngine` worker）；`resetRunState()`（清计时器/行/终态/进度/stale/log/csv/错误）；
  4. 清空 pool/选择/fallback/engine 状态/link；**保留 `cancelledOverlayKeys`**（关闭期间/重开后到达的迟到 `ok:true` 回复仍按返回 id `pine:remove`，集合上限 64 条、只在收到回复或超时/取消时增删；`buildDom` 重开也不清空）；`dock.classList.remove("screen")`，仅当 dock 仍归筛选（有 `screen` 类）或为空时 `dock.innerHTML = ""`（`#scrPanel` 不残留且不误删新面板）。
- 重开：重新建 runtime、重新请求 pool。**顶层 `VelaLab` 在首次 bundle 加载后常驻**（`loadVelaBundle` 检测到已加载会 early-return，不再请求 `/vela.bundle.js`）；关闭抽屉不会卸载顶层 bundle 脚本，但会终止全部 worker 与执行器/运行器。
- 引擎加载失败（bundle 取不到/哈希不符/执行器构造失败）：`engineError` 文本写入 `#scrProgress[data-state="engine_error"]` 的 `#scrEngineErr`（“筛选引擎加载失败：…（不会假装成功；关闭抽屉后重开可重试）”）；不请求 pool、按钮禁用。

## 3. 抽屉 DOM 结构与交互元素

`#dock` 加 `screen` 类后内嵌 `#scrPanel`（自上而下：头部 / 配置 / 交易所 / 结果）。测试与 S6 可依赖以下 id 与 `data-*`。

| 区域 | 元素 / 文案 | 说明 |
|---|---|---|
| 头部 | `.scr-head h3` “Screening 筛选 v1”；`#scrPoolMeta`；`#scrPoolRefresh` “刷新池” | `#scrPoolMeta`：加载中“池加载中…”，失败“池不可用”，未加载“池未加载”；成功显示“月份合约池 / 主连回退池 · 池版本 <前12位>… · asOf <UTC> · N 个标的”，`title` 附完整 `poolVersion`/`contractType`/`fallbackReason`。`#scrPoolRefresh` 始终 `loadPool(undefined)`（刷新默认月份池，不重取主连池），仅打开抽屉/手动刷新时请求，不轮询 |
| 条件区 | `.scr-cond[data-cond="A"]`、`[data-cond="B"]`；字段下拉 `[data-k="field"]`；徽章 `.scr-badge.scr-ok` “已确认” / `.scr-draft` “草案阈值·未确认” | 字段下拉分组：`基础字段（默认阈值草案，未确认）` 11 项 + `脚本字段 breaker-fvg（已确认，仅 M15）` 4 项；A 无空项；B 首项 `（不启用 B）` |
| 事件字段控件 | `.scr-op` 固定 `is_true`；`[data-k="within"]` number 1–1000；`.scr-hint` | 默认 `within=5`（取字段 `defaultCondition.within`）；hint 显示固定参数（`pivLen=5, minSweep=0.1, fvgWait=5, minZone=0.15, maxWait=60, maxRun=120`）、`minBars=21`、`scriptHash 01c904443133…`、`parametersHash 553a9354679f…`、“within 为最近 N 根闭 bar 窗口（1–1000）”；面板周期不在 `supportedPeriods`（仅 M15）时追加红字“当前面板周期 X 不受支持（仅 M15）” |
| 基础/状态字段控件 | `[data-k="op"]`（按字段 `allowedOps` ∩ `KIND_OPS[kind]`）；`[data-k="value"]`；`between` 时另有 `[data-k="value2"]` | 初始值**留空**（绝不预填 `defaultCondition` 的草案阈值），placeholder 为“草案默认 <op> <value>（未确认，请填写）”；`state` 的 `eq/neq` 输入框为 text，接受 `true`/`false`（其余数值）→ 解析为布尔；hint 显示公式、`minBars`、`nullSemantics` 与“默认阈值草案（未确认）：<op> <value>，请手动填写并确认判据” |
| 周期/回看 | `#scrTf`（9 项：M1,M5,M15,M30,H1,H4,D1,W1,MO1）；`#scrLookback` number 1–1023，默认 600 | 面板周期默认 M15，改动存 `localStorage["chartHubScreenTf"]`，重开/刷新记住；与图表周期相互独立；无 D2/N 日/N 周选项 |
| 操作按钮 | `#scrStart` “开始筛选”；`#scrCancel` “取消”；`#scrRerun` “重跑”；`#scrTargetCount` | `#scrTargetCount` 文本“目标 N 个”，`data-targets=N`（`ScreenRunner.expandTargets(pool, 当前交易所)`） |
| 配置错误 | `#scrConfigErr` | 空时 `hidden`、`data-count=0`；有错时显示，`data-count=N`，文本为逐条错误换行拼接（重新开始/终态后自动清空） |
| 进度 | `#scrProgress`（`data-running=0/1`、`data-state="idle|loading|running|terminal|engine_error"`、`data-processed/total/succeeded/skipped/failed`）+ `.scr-ptext` + `.bar > i` | 运行中 250ms 刷新已用时间；文本“正在筛选：已处理 p / total · 成功 s · 跳过 k · 失败 f · 已用 x s”；完成/错误/取消“完成|运行错误|已取消（原因：…）：已处理 p / total · 成功 … · 耗时 x s”（`snapshot.startedAt/endedAt`）；未运行“未运行（选择条件后点击“开始筛选”）” |
| 口径提示 | `#scrNotice` | 保证金口径（公司基础保证金率、3 手 ≤20000 元、来源/版本/表日期/价格字段、不提供关闭开关）、限制（不含临近交割加收/节假日临时调整/个人账户上浮；低流动性/退市由服务端排除；只使用 closed=1）、基础字段阈值草案未确认提示、面板周期与图表周期独立 |
| 交易所 | `#scrExSummary`；`#scrPoolBox`；`#scrExList`（`#scrExAll` + `#scrExAllState`；`.scr-exgrid` 六行 `input[data-ex]`） | 行文案“交易所中文名 代码 / N 个”；0 个的交易所加 `.zero`；`#scrExSummary`：“已选 N / 6 个交易所”或“未选交易所”；`#scrExAllState`：`全选` / `未选` / `部分（k/6）`；全选框 `checked=全选, indeterminate=部分`；切换按“升序六所 → 已选集合”写入 |
| 结果区 | `#scrResultsWrap`：`#scrStale`、`#scrStatusMsg`、`#scrCsv` “导出 CSV”、`#scrCsvStatus`、`#scrTable`、`#scrTbody`、`#scrIssuesWrap`、`#scrLink`、`#scrLog` | 见 §4–§8 |
| 结果表列 | `th[data-sort="code|name|exchange|a|b|status"]`（可点排序，激活列 `.arr` 显示 ▲/▼）+ `evaluatedBar`、`matchedBar` | 默认 `code` 升序；行 `tr[data-symbol][data-status][data-state][data-matched]`，当前联动行加 `selected` 类；A/B 单元格 `td.num[data-cond="A|B"][data-field][data-status][data-value][data-issue]`（无该条件时 `data-empty=1` 显示 `—`）；状态单元格 `data-state` 文本“命中/未命中/数据不足（insufficient_bars）/失败（codes）条件问题（codes）”；`evaluatedBar` 取各行条件中首个 `evaluatedBar`（`data-eval-time/close`，文本 `<UTC> · close`）；`matchedBar` 汇总各条件 `matchedBar` 为 `data-matchedbars` JSON `[{which:"A",field,time,close}]`（无则 `[]`，文本 `—`）。空表行显示“尚未运行”/“等待结果…”/“无结果行” |
| 失败/数据不足明细 | `#scrIssuesWrap` 内 `#scrIssues`；项 `.it[data-symbol][data-kind="failed|skipped"]` | 终态后展示：`failed`（有任一非 `insufficient_bars` issue 的 issue 行）在先并标“失败明细（N）”；`skipped`（全部 issue 均为 `insufficient_bars`）标“数据不足（N）”；每项文本 `符号 (code · exchange)：code: message；…` |
| 过期提示 | `#scrStale`（`data-stale="1|0"`、`data-changed="逗号分隔字段"`）内含 `#scrStaleRerun` “重新筛选” | 有终态且 `runner.checkStale(...)` 为 stale 时显示：“配置已变更，结果相对当前配置已过期（stale：changed）。不会自动重跑。”+ 按钮；不自动重跑，行/结果保留；按钮触发 `startRun()` |
| 联动状态 | `#scrLink`（`data-status`、`data-symbol`、`data-tf`、`data-overlay-id`、`data-mismatch="0|1"`、`data-script-hash`、`data-parameters-hash`、`data-actual-script-hash`）；`.warn[data-warn=1]`；`.err[data-err=1]` | 见 §8 |
| 前向记录显示 | `#scrLog`（`data-status="empty|pending|ok|failed|skipped"`） | 见 §7 |

**无 AI 入口**：抽屉内不存在 AI/助手/对话/自由表达式输入或按钮；条件仅由目录字段下拉 + 操作符 + 数值/within 构成（测试断言整个抽屉文本不含 `AI`/`人工智能`）。

## 4. 条件、校验与启动前检查

1. **A 必填、B 可选**（B 未选字段时不产生条件；A/B 都执行并保存值、不短路——由 S3/runner 保证）。切换字段：同 kind 时保留可兼容的 op/值（事件→事件保留 within，状态/度量按新 `allowedOps` 修正 op），跨 kind 重置为新字段初值。切换 op 时重新渲染该行（`between` 增第二输入框）。条件区 `input/change` 触发 `onConfigChanged()`（更新目标数、stale、按钮；若已显示过配置错误则即时重算）。
2. **`buildConfig()` 本地校验**（不触发 runner 调用、不发 bars）：
   - `timeframe ∈ TFS`；`lookback` 为 1–1023 整数（`ScreenRunner.SINA_LOOKBACK_CAP`）；
   - 至少选一个交易所；A 必须有字段；
   - 数值输入：去空白后 `Number()` 必须有限；空/非数字 → `NaN` 交由契约校验报 `invalid_value`/`invalid_between`；`state` 的 `eq/neq` 支持 `true`/`false` 布尔，否则数值；
   - `within` 必须为纯数字字符串 → 整数，交契约校验 `invalid_within`/`within_required`；
   - 用 `ScreenContract.validateRunConditions({conditions, scriptConfigs, timeframe}, CATALOG, {timeframe})` 校验；错误翻译为中文（`请填写有效数值` / `within 须为 1–1000 的整数` 等，前缀 A:/B:，带 `[code]`）；
   - 若含脚本字段：取首个脚本条件的字段定义构造 `scriptConfig = {scriptId: parts.scriptId, scriptHash, parameters, parametersHash}`，`scriptConfigs = [scriptConfig]`（v1 最多 1 个来源，A/B 只能用同一脚本）。
3. **脚本副本检查（启动时）**：若 `usesScript`，`loadScriptSource()` 读 `GET /api/own-scripts`（`cache:"no-store"`）：
   - 选中条目优先级：`id === "screen/unicorn-breaker-block"` → `group === "screen" && name === "unicorn-breaker-block"` → 首个 `sha256Hex(source) === expectedHash` 的条目；找不到抛 `script_copy_missing`（配置错误显示“脚本字段不可用：script_copy_missing: …”）；
   - 计算 `sha256Hex(source)`，必须等于字段目录 `scriptHash`，否则拒绝运行并提示“脚本副本 sha256 … 与字段目录 scriptHash … 不一致：拒绝运行，无法保证逐值复现”；
   - 通过后 `sources = {[scriptId]: source}`（原文未改字节）传入 `runner.startRun`。
   - **双击守卫**（G5 非阻塞建议落地）：进入 `startRun()` 即置 `S.starting = true` 并 `updateButtons()`（`#scrStart`/`#scrRerun`/`#scrStaleRerun` 在 `starting || running` 时禁用；入口也检查 `S.starting` 直接 return）；`try/finally` 在返回或启动完成时清 `S.starting`。慢 `/api/own-scripts` 期间快速双击只产生 1 次 own-scripts 请求与 1 次 run。
4. **主连回退池确认（启动时）**：当 `pool.contractType === "main_continuous"` 或 `pool.fallbackReason === "month_list_unavailable"` 时，未勾选 `#scrConfirmFallback`（`S.fallbackConfirmed !== true`）→ 配置错误“当前为主连回退池（fallbackReason: month_list_unavailable）：请先勾选“我已知晓并使用主连回退池”确认后再开始筛选”，不启动 run；勾选后以 `confirmFallback: true` 启动（否则 runner 会拒绝 `fallback_not_confirmed`）。
5. **启动**：清除本地配置错误、撤销旧筛选 overlay（`removeOverlayNow(false)`）、`resetRunState()`，置 `running=true`，`startedAt = dataCutoff = Date.now()`，调用：

```js
handle = runner.startRun({
  pool: S.pool, exchanges: cfg.exchanges, timeframe: cfg.timeframe, lookback: cfg.lookback,
  conditions: cfg.conditions, scriptConfigs: cfg.scriptConfigs, sources,
  startedAt, dataCutoff, confirmFallback: S.fallbackConfirmed === true,
});
S.handle = handle; S.runId = handle.runId;
```

`startRun` 同步抛错（如 runner 层校验失败/无 fetch）时恢复非运行态并显示“启动失败：<code>: message”。

## 5. 运行中事件订阅、进度与终态

- 订阅：`S.offAll = runner.subscribe(onRunnerEvent)`；`onRunnerEvent(ev)` 首先检查 `S.open && S.runId && ev.runId === S.runId`，忽略其他 run 的事件（事件本身由 S4 `EventBus` 逐订阅者深拷贝；UI 入库时仍 `clone`）。
- `symbol.done` / `symbol.issue`：将 `ev.result` 克隆写入 `S.rowBySymbol[row.symbol]`，`rebuildRows()` 按 symbol 排序列出；用 `ev.counts` 更新进度；刷新进度/状态/表/明细/日志/按钮。
- `run.progress`：只更新 `counts` 并刷新进度/状态。
- `run.done` / `run.error` / `run.cancelled`：`applyTerminal()` 固化 `S.terminal`（克隆 `result/snapshot/counts/error/issue/reason/remaining`），行取 `result.results`，清配置错误，`updateStale()`，重绘全部。
- 兜底：`handle.done.then(res)` 若该 run 仍是当前且未固化终态，则按 `res.status` 调 `applyTerminal`（`cancelled` 时 `reason` 缺省 `"cancelled"`、`remaining = max(0, total - processed)`）。
- 日志：`handle.log.then(ls)` 在仍属当前 run 时写入 `S.logState` 并重绘 `#scrLog`（不阻塞结果区）。
- 取消：`#scrCancel` → `S.handle.cancel("user")`；终态由 `run.cancelled{reason:"user", remaining, counts, result, snapshot}` 到达（或 `done` 兜底）后显示并保留已完成行。
- 重跑：`#scrRerun` / `#scrStaleRerun` / `#scrStart` 都调 `startRun()`（重跑前重新校验配置；runner 会以 `superseded` 取代在跑 run，但 UI 在 `running` 时禁用这些按钮）。

**按钮启用规则**（`ready = runner && executor && pool && !engineError && !poolLoading`）：

| 按钮 | 可用条件 |
|---|---|
| `#scrStart` | `ready && !running` |
| `#scrCancel` | `running && handle` |
| `#scrRerun` | `ready && !running && terminal` |
| `#scrCsv` | `terminal && terminal.result` |
| `#scrPoolRefresh` | `runner && !poolLoading` |
| `#scrStaleRerun`（存在时） | `ready && !running` |

**`#scrStatusMsg[data-kind]` 派生顺序与文案**（`deriveStatus()`；**S5 自定**）：

| kind | 条件 | 文案（要点） |
|---|---|---|
| `running` | 运行中 | “正在筛选…” |
| `idle` | 无终态且未运行 | 空（隐藏） |
| `cancelled` | 终态 cancelled | “已取消（reason）：已处理 p/total，成功 s，跳过 k，失败 f，剩余 rem 个未处理。” |
| `all_failed` | 终态 error 且 `error.code === "all_failed"` | “全部失败：f/total 个标的失败（byCode 代码×次数…）[：message]” |
| `run_error` | 其他终态 error | “运行错误（code）：message（或 issue.message）” |
| `no_targets` | done 且 `total === 0` | “空结果：所选交易所范围内无标的（0 个目标，未发 bars 请求）。” |
| `partial_failure` | done 且 `failed > 0` | “部分失败：共 total 个目标，成功 s，跳过 k，失败 f，命中 m。” |
| `insufficient_all` | done 且 `skipped === total`（全为 `insufficient_bars`） | “数据不足：全部 total 个标的可用闭合 bar 不足（insufficient_bars），未评估条件。” |
| `insufficient_partial` | done 且 `skipped > 0` | “数据不足（部分）：成功 s，数据不足 k，命中 m（共 total）。” |
| `no_match` | done 且无命中 | “空结果（无命中）：扫描 total 个标的，成功 s，均未满足全部条件。” |
| `done_matched` | done 且有命中 | “扫描完成：命中 m / total（成功 s，跳过 k，失败 f）。” |

> 顺序保证：`partial_failure` 优先于 `insufficient_*`（同一 run 既有失败又有数据不足时报部分失败，明细区仍分别列出 failed 与 skipped）。

**行/明细分类**（`rowState` / `renderIssues`）与 S4 计数分类一致：`ok + matched===true` → `matched`“命中”；`ok` 其余 → `not_matched`“未命中”；`issue` 且全部 issue 为 `insufficient_bars` → `insufficient`“数据不足（insufficient_bars）”；其余 `issue` → `failed`（若有条件级 `status==="issue"` 则文案前缀“条件问题”，否则“失败”）。

## 6. Stale 规则

- 触发检查：配置变更（周期/回看/条件/交易所/fallback 勾选）、池加载成功/失败、终态固化时。
- 传参（仅面板配置）：

```js
runner.checkStale({
  timeframe: cfg.timeframe, lookback: cfg.lookback, exchanges: cfg.exchanges,
  conditions: cfg.conditions, pool: S.pool || undefined, scriptConfigs: cfg.scriptConfigs,
});
```

- 不传图表周期/图表标的（传了 runner 也忽略）；不传 `dataCutoff`/`engineVersion`（保持默认语义）。
- `stale === true && terminal` 时显示 `#scrStale`（`data-changed` 为 runner 返回的变更字段列表，如 `timeframe`、`lookback`、`conditions`、`exchanges`、`scriptConfigs`、`poolVersion`）与“重新筛选”按钮；**不自动重跑、不清空当前结果行/表/CSV**；点按钮才 `startRun()`。改回与快照一致后自动隐藏（不 stale）。
- 单独改图表周期/标的（顶栏或图表自身）**不**触发 stale，不发筛选 bars/log 请求，结果保留。
- 事件字段的 `within`、op、字段切换、B 的增删都会进入 `conditions` 比较；脚本字段↔基础字段切换会同时反映在 `conditions` 与 `scriptConfigs`。

## 7. 前向记录显示

`#scrLog[data-status]`（**S5 自定**，只读展示 `S.logState` 与运行态；不重试、不直接 POST）：

| 场景 | `data-status` | 文本 |
|---|---|---|
| 运行中 | `pending` | “前向记录：运行完成后提交（POST /api/screening/log，按 runId 幂等）。” |
| 未运行（无终态） | `empty` | “前向记录：空（尚未运行；完成后自动提交 run 记录与触发行）。” |
| 终态非 done（error/cancelled） | `skipped` | “前向记录：未提交（<log.reason 或 run_error/run_cancelled>）。” |
| done 后等待 handle.log | `pending` | “前向记录：待提交（pending）…” |
| `ok` | `ok` | “前向记录已提交（HTTP <httpStatus>，runId <runId>）。” |
| `failed` | `failed` | “前向记录提交失败：<error>[（HTTP n）][（payload_error）]；不阻塞筛选结果。” |
| `skipped`（disabled 等） | `skipped` | “前向记录未提交（跳过：<reason>）。” |

## 8. 图表联动与 overlay

### 8.1 点行（`linkRow(row)`）

1. 取快照：`runner.lastSnapshot()`；无快照 / 行缺 `symbol` / 快照缺 `timeframe` → `#scrLink[data-status="error"]` 显示原因，不改图表。
2. `seq = ++S.linkSeq`；读 `HubScreenHost.chartMarket()` 判断 `sameMarket = (before.symbol === row.symbol && before.tf === snapshot.timeframe)`。
3. `removeOverlayNow(false)`：若有待确认 overlay → 清 15s timer 并把 key 记入 `cancelledOverlayKeys`；若 `S.link.overlayId` 存在 → 向图表 iframe 发 `{cmd:"pine:remove", id}` 并清空 id（只按 id 移除筛选 overlay，不触碰用户指标）。随后重置 `S.link`。
4. `live = HubScreenHost.setChartMarket(row.symbol, snapshot.timeframe)`（按快照周期切换，不改面板配置；`sameMarket` 与 `live` 只决定 overlay 是立即发送还是等图表 `loaded`）。
5. 是否为脚本快照：看快照 `conditions` 中是否存在 `script:<scriptId>#<col>` 字段。
   - **无脚本字段**：`status = "linked_base"`，`note = "基础字段条件：不叠加脚本 overlay（脚本字段才叠加）"`；只发 `cmd:"set"`，**不发 `pine:add`/`pine:remove`**；完成。
   - **有脚本字段**：进入 `addOverlayForLink`（若 `live && sameMarket` 立即执行；否则 `status="switching"`、`note="等待图表切换到 <symbol> · <tf>…"`，等 iframe `{evt:"loaded", symbol}` 且 seq 仍匹配再执行；**8s** 未收到 → `status="overlay_error"`、`error="等待图表加载超时（未收到 loaded），未叠加脚本 overlay"`）。

### 8.2 叠加 overlay（`addOverlayForLink`）

- `cfg = snapshot.scriptConfigs[0]`；缺失或缺 `scriptId` → `overlay_error` “快照缺少 scriptConfigs[0]，无法叠加脚本 overlay”。
- 读副本：`loadScriptSource(cfg.scriptHash)`（`GET /api/own-scripts`，同 §4.3 查找规则与 `script_copy_missing`）；读/找失败 → `overlay_error` “读取脚本副本失败：<code>: msg”，**不发 `pine:add`**。
- 一致性检查（**不阻止尝试，只置 mismatch/warning**，每条均以“无法保证逐值复现”收尾）：
  - 条件脚本 `parts.scriptId !== cfg.scriptId`；
  - 副本 `sha256Hex(source) !== cfg.scriptHash`；
  - `ScreenContract.parametersHash(cfg.parameters) !== cfg.parametersHash`；
  - 字段目录 `def.scriptHash !== cfg.scriptHash`；
  - 字段目录 `def.parametersHash !== cfg.parametersHash` 或 `canonicalJson(def.parameters) !== canonicalJson(cfg.parameters)`。
  任一命中 → `mismatch=true`，`warning` 以“；”连接写入 `#scrLink[data-mismatch="1"] .warn`。
- 记录：`link.expected = {scriptId, scriptHash: cfg.scriptHash, parameters: clone(cfg.parameters), parametersHash: cfg.parametersHash}`；`link.actual = {scriptId: cfg.scriptId, scriptHash: 当前副本 sha256Hex, parametersHash: paramHashOk ? cfg.parametersHash : null}`。
- 发送：`key = "screen-overlay-" + seq`；`status="adding"`；向 `frameWindow` `postMessage({cmd:"pine:add", key, source: cur.source, inputs: clone(cfg.parameters), props:{}}, location.origin)`；启动 **15s** 定时器：到期未收到对应回复 → `status="overlay_error"`、`error="脚本 overlay 未在 15 s 内确认（图表未回复），不视为成功"`，清 pending，并**把 key 记入 `cancelledOverlayKeys`**（`postMessage` 抛错路径同样记入）。`removeOverlayNow`（切行/重跑/关闭抽屉）对在途 pending 的 key 同样记入（G5-2）。
- 回复（`message` 事件，`origin === location.origin`，`evt==="pine"` 且 `key` 以 `screen-overlay-` 开头）：
  - 当前 pending 且 `key` 匹配：清 timer、清 pending；
    - `ok === true` → `overlayId = m.id`、`title = m.title`、`status = "overlay_ok"`、`error = ""`、`note = "已叠加脚本 overlay" + (m.pending ? "（等待首个数据结果）" : "") + (mismatch ? "" : "（源码哈希/固定参数与快照一致）")`；
    - `ok === false` → `status = "overlay_error"`、`error = "脚本 overlay 叠加失败：" + (m.error || "图表拒绝（ok:false）")`、`overlayId` 保持 `null`（不假装成功）。
  - 非当前 pending：若 `key` 在 `cancelledOverlayKeys` 中（超时/关闭/被替换的旧请求迟到回复），移除该 key 并在 `ok && id` 时立即 `pine:remove {id}` 防孤儿叠加（`ok:false` 也清 key）；若属于旧 seq，同样按返回 id 立即移除。**`onWindowMessage` 在 `!S.open` 时仍处理 `cancelledOverlayKeys` 里的筛选 key**（G5-2）：关闭抽屉期间在途 `pine:add` 的迟到成功回复也会被 `pine:remove`；图表任意时刻至多保留 1 个筛选 overlay，不会出现“UI 显示失败但图表留着 overlay”。
- `ind:removed`（`origin` 同源）且 `d.id === link.overlayId` → `overlayId=null`、`status="overlay_removed"`、`note="图表已移除筛选 overlay"`（保留其余链接信息，用户指标不受影响）。
- 重复点击同一行/切到其他行：先按旧 `overlayId` 发 `pine:remove` 再发新的 `pine:add`（新 seq/key），图表上任意时刻至多 1 个筛选 overlay；用户既有指标（如 `ind_core.js` 的 `INDS`/本地存储指标）**从不被修改**，`localStorage["chartHubIndicators"]` 不因筛选/联动改变（测试：先加用户指标再多次联动，图表指标始终保留用户指标 + 恰好 1 个筛选 overlay；移除/重加筛选 overlay 后用户指标仍在）。

### 8.3 联动状态与 `#scrLink` 属性

`link.status` 取值：`""`（无）、`error`（无快照/切图失败）、`switching`（等图表 loaded）、`linked_base`（基础字段，不叠加）、`adding`（已发 `pine:add` 待回复）、`overlay_ok`、`overlay_error`、`overlay_removed`。

`#scrLink` 同步输出：`data-status`、`data-symbol`、`data-tf`、`data-overlay-id`、`data-mismatch`、`data-script-hash`（expected）、`data-parameters-hash`（expected）、`data-actual-script-hash`（actual）；文本含“图表：<symbol> · <tf>”、“脚本：<title>”、“overlay <id>”、“scriptHash 前12位… · parametersHash 前12位… · 参数 k=v, …”；有 warning/error 时分别渲染 `.warn[data-warn="1"]` / `.err[data-err="1"]`。`#scrTbody tr` 中与当前 `link.symbol` 对应的行加 `selected` 类。

### 8.4 图表协议（依赖的既有接口，S5 未改）

- `ui.js` → 图表 iframe：`{cmd:"set", symbol, tf}`（由 hub 的 `setChartMarket` 发出）、`{cmd:"pine:add", key, source, inputs, props}`、`{cmd:"pine:remove", id}`。
- 图表 iframe → 上层：`{evt:"pine", key, ok, id?, title?, pending?, error?}`（`vela.html::addPine` 等 `ready`/`error` 或 15s 超时回复）、`{evt:"ind:removed", id}`、`{evt:"loaded", symbol, tf, ...}`（`lab.js` history 完成后约 120ms 发出）。
- `vela.html` 内 `pine:add` 用 `ws.chart.addIndicator(source, {inputs, props})`；overlay 源码取自 `/api/own-scripts` 的筛选副本原文字节，参数取快照 `scriptConfigs[0].parameters` 固定值。

## 9. 排序与 CSV

### 9.1 排序

- `S.sort = { key: "code", dir: 1 }`；点同一表头翻转方向，点其他表头换键并升序。
- `code/name/exchange` 字符串比较；`a/b` 取对应条件 `conditions[0|1].value`（仅有限数参与，否则视为空）；`status` 数值序：`matched=0, not_matched=1, insufficient=2, failed=3`。
- 空值（null）始终排在后面；相等时按 `symbol` 升序稳定 tie-break；`a/b/status` 反向时数值/状态整体反向。
- 表头激活列显示 ▲（升）或 ▼（降）。

### 9.2 CSV（`ScreenUI.buildCsv(result)` / `#scrCsv`）

- 文件名 `<runId>_results.csv`（经 Blob + 隐藏 `<a download>` 触发下载，1s 后 revoke URL）；`#scrCsvStatus` 文本“已生成 CSV（N 行）”（N=`results.length`，0 行时为“已生成 CSV（0 行）”）；`getState().csv` 返回最近生成内容；`ScreenUI.buildCsv(result)` 可直接对任意 runner 结果生成同格式 CSV。
- 行分隔 `\r\n`，末尾带 `\r\n`；转义按 RFC4180（含 `,`/`"`/换行时用双引号并双写引号）。
- 列（29 列，固定顺序）：

```text
runId,symbol,code,name,exchange,status,matched,
a_field,a_status,a_value,a_matchedBar_time,a_matchedBar_close,
b_field,b_status,b_value,b_matchedBar_time,b_matchedBar_close,
evaluatedBar_time,evaluatedBar_close,issue_codes,issues,
timeframe,lookback,poolVersion,poolAsOf,dataCutoff,engineVersion,scriptHash,parametersHash
```

- 取值规则：`matched` 为 `true`/`false`/空；A/B 取 `conditions[0/1]` 的 `field/status/value`（`value` 为 null/undefined 时为空）及 `matchedBar.time/close`（无则空）；`evaluatedBar_*` 取首个非空 `evaluatedBar`；`issue_codes` = 各 issue `code` 以 `|` 连接；`issues` = 各 `code: message` 以 ` | ` 连接；快照列取 `result.snapshot`（`timeframe/lookback/poolVersion/poolAsOf/dataCutoff/engineVersion`）与 `snapshot.scriptConfigs[0].scriptHash/parametersHash`（无脚本字段时后两列为空）。
- 空目标 run（`total===0`）`#scrCsv` 可用：CSV 仅表头 1 行，状态“已生成 CSV（0 行）”。

## 10. 状态检查接口 `ScreenUI.getState()`

返回深拷贝对象（只读调试/测试用，生产逻辑不依赖）：

```js
{
  open, engineState, engineError,
  pool: { contractType, fallbackReason, poolVersion, count } | null,
  poolError, selectedExchanges: string[], fallbackConfirmed,
  running, runId, counts: {total, processed, succeeded, skipped, failed},
  terminalKind: "done"|"error"|"cancelled"|null,
  statusKind, statusText, rows: number,
  stale: { stale, changed, reason },
  sort: { key, dir },
  log: LogState|null, csv: string,
  link: { seq, symbol, tf, status, warning, error, mismatch, overlayId, title, note, scriptField, expected, actual },
  overlayPending: boolean
}
```

另导出 `ScreenUI.buildCsv(result)`、`ScreenUI.mount()`、`ScreenUI.renderScreen()`、`ScreenUI.onPanelChange(name)`。

## 11. 测试与证据

- 测试命令：

```bash
cd D:/ccproject/tradex/open-source-tradingview-main
"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" hub/tests/screening_ui.py
# 191 checks, 0 failed -> D:/ccproject/tradex/.verify-1221/s5/screening_ui_report.json
```

- 套件结构（`hub/tests/screening_ui.py`，G5 返修后约 1950 行）：自建 `QuietServer`（`ThreadingHTTPServer`，临时端口，`handle_error` 静默）+ mock `Handler`/`MockState` 覆盖 `/hub/*` 静态文件、`/vela.bundle.js`、`/api/instruments`、`/api/symbols`、`/api/status`、`/api/logs`、`/api/bars`（`closed=1` 返回 30 根缩放 fixtures；按 symbol 注入失败/数据不足/延迟）、`/api/own-scripts`（真实 `my-pine/screen/unicorn-breaker-block.pine` 只读副本；可切 `missing`/`tampered`/`broken`）、`/api/screening/pool`（月池/409+主连回退）、`POST /api/screening/log`（`ok`/`fail`）；headless Chrome（`--headless=new` + CDP over websockets）加载真实 `hub.html`（`?screen=1/0`）与真实 `vela.html`/`vela.bundle.js`；注入探针统计 `Worker` 创建/终止、iframe `postMessage`、DOM 操作 helper 与 spy；断言通过 `ScreenUI.getState()` + DOM/网络请求记录。
- 章节与覆盖（见 `screening_ui_report.json` 的 191 条 `checks`）：
  1. `section_off`（开关关闭零副作用：无 `ScreenUI`/`VelaLab`/按钮/样式/模块，无 worker/筛选请求）；
  2. `section_open_and_layout`（`?screen=1` 挂载、rail 打开、pool 加载、首个根 bundle、布局/字段/草案空值/提示/交易所/无 AI）；
  3. `section_validation`（空值/越界/between/事件 within/周期不受支持/本地拒绝无 run 无 bars）；
  4. `section_base_run`（基础字段 A+B run：5 标的、等待 done、无 worker、bars 请求形状、进度、表、状态、CSV、排序）；
  5. `section_stale`（基础 run 后 stale 全链路：面板周期/回看/条件值/交易所 → stale 不重跑；chart 周期变化不 stale；重新筛选）；
  6. `section_cancel_and_close`（取消/剩余、重跑 lookback、运行中关抽屉 dispose、重开）；
  7. `section_script_and_overlay`（脚本 run、**慢 `/api/own-scripts` 双击守卫**、worker 创建、日志信封、行点击 `pine:add` 原文/固定参数、重复点替换、切行、用户指标保留、`ind:removed`、副本 tampered/missing/broken、15s 超时、**超时后迟到成功回复 → 按 id `pine:remove`**、脚本配置 stale）；
  8. `section_fallback_and_exchanges`（**关闭抽屉时在途 `pine:add` 的迟到成功回复 → 关闭期间仍按 id `pine:remove`、非筛选指标不变**、关抽屉 worker 全终止、pool 409 回退/确认、主连 run、刷新回月池、六交易所全选/部分/清零、空目标 run 与 CSV）；
  9. `section_panel_switch`（G5-1：脚本 run + overlay 后点 rail settings → Settings 面板内容保留、`#scrPanel` 消失、runtime idle、worker 全终止；再切 feeds 同理；再切回 screen 正常加载池并可运行/叠加、用户指标保留且旧 overlay 已移除、不重取 bundle）；
  10. `section_failures`（全失败/部分失败/全数据不足/部分数据不足/无命中/日志提交失败不阻塞）；
  11. `section_memory_and_final_close`（面板周期 localStorage 记忆、reload、最终关闭、无未捕获 JS 异常）。
- 证据目录 `.verify-1221/s5/`：`screening_ui_report.json`（`ok:true, total:191, failed:0, exceptions:[]`）、截图 `01_drawer_open.png`、`02_base_result.png`、`03_script_result.png`、`05_all_failed.png`、日志 `screening_ui_rework.log`（最新）/`screening_ui.log`、`chrome_s5.log`；回归日志 `screening_contract.log`、`screening_executor.log`、`screening_runner.log`、`screen_probe_fixture.log`、`screening_closed.log`、`screening_pool.log`、`validate_schemas.log`。
- 回归（均通过）：`screening_contract.mjs`、`screening_executor.mjs`、`screening_runner.mjs`（177 checks，含 `now=dataCutoff` 与同 run 共用时钟断言）、`screen_probe_fixture.mjs`、`screening_closed.py`（新增 H4/D1 跨边界 `now=dataCutoff` 用例）、`screening_pool.py`、`validate_schemas.py`（59/59）。

## 12. 已知限制 / 未决项

1. **模块加载时机**：功能开启时，页面加载即按序加载 `screen/*.js`（经典脚本）并注入 `ui.css`；但 bundle 加载、执行器/worker 创建、pool 请求都推迟到打开抽屉才发生。关闭功能时这些全部不发生。
2. **顶层 `VelaLab` 常驻**：首次打开抽屉加载 `/vela.bundle.js` 后，`VelaLab` 留在顶层窗口（不卸载脚本）；关闭只终止 worker/执行器/runner。重开不再请求根 bundle，只重新 `loadPool`。若需彻底卸载需改 S3/S0 契约，不在 S5 范围。
3. **未接真实服务端**：本阶段测试在 HTTP 边界用 mock（`/api/screening/pool`、`/api/bars`、`/api/own-scripts`、`/api/screening/log`）；`POST /api/screening/log` 真实服务端属 S6 尚未实现；真实 hub 进程 + 真实 SINA feed 的冒烟未在本阶段开启（避免触碰用户 8770/9222/runtime-data）。`screening_ui.py` 用临时端口与临时 profile，不碰真实布局/数据。
4. **基础字段阈值仍为草案**：11 个基础字段 `status:"draft"`，UI 永不预填默认阈值，必须手动输入；“草案阈值·未确认”徽章与提示为有意设计。`breaker-fvg` 列 `status:"confirmed"`，仅 `supportedPeriods:["M15"]`；其他面板周期下事件控件仅给出警告，真正拒绝由 `ScreenContract.validateRunConditions` 完成。
5. **单脚本、两条件**：v1 只允许 A/B 两条条件且同一次 run 最多一个脚本来源；UI 不提供自由表达式/AI/多脚本组合。`update-m1d`/`flux-charts`/`agpro-series` 不出现（v1.5）。
6. **联动依赖快照**：`runner.lastSnapshot()` 为空时点击行只显示错误；在没有结果时不会切图。联动用快照 `timeframe` 而**非**面板当前周期，不会静默用面板周期替换。
7. **超时固定**：`pine:add` 回复超时 15s、等待图表 `loaded` 超时 8s，均为常量（非用户配置）。
8. **图表拒绝的既有引擎行为**：当 `vela.html` 的 `addIndicator` 抛错时，实测图表内部可能仍残留一条失败注册的条目（S3/S0 引擎行为，不在 S5 所有权内）；UI 侧不把它当作成功（`overlayId=null`、`status="overlay_error"`、显示失败原因、mismatch 保留）。后续如需彻底清理失败注册需改引擎/图表。
9. **CSV 下载验证方式**：headless 环境通过 `getState().csv` / `buildCsv` 与 `#scrCsvStatus` 验证内容与触发，不验证 OS 文件落盘。
10. **dataCutoff 取客户端 `Date.now()`**：开始时刻即 `dataCutoff`；不校正客户端/服务端时钟偏差。G5-3 后每条 `/api/bars` 请求同时带 `to=dataCutoff&now=dataCutoff&closed=1`，服务端用 `now`（=dataCutoff）而不是处理时刻判定 H4/D1/W1/MO1 是否闭合。
11. **日志失败不重试**：沿用 S4 客户端语义；UI 只展示 `handle.log` 状态，失败不阻塞结果。
12. **底部日志徽标**：页面底部 `log_panel.js` 的日志轮询/badge 为既有模块，不属 S5；测试 mock 为其提供 `/api/logs` 以满足页面无未捕获异常。
13. **测试合并**：UI 与联动合并在 `hub/tests/screening_ui.py`（范围内允许 `screening_ui*`/`screening_link*`）；未单独建 `screening_link*.py`。
