# Screen Stage v2 交接说明（2027-01-01）

> 依据：[panel_design_requirements.md](panel_design_requirements.md)（2026-12-21 需求稿）＋[筛选面板任务计划书_v1.4.md](<D:/ccproject/tradex/backup/筛选面板任务计划书_v1.4.md>)＋[筛选面板子任务交接说明_v2.md](<D:/ccproject/tradex/backup/筛选面板子任务交接说明_v2.md>) §2。
> 基线：`803bc5d feat(screening): ship script-signal v1.1 with Unicorn and Lux models`（工作树未提交，未 commit/push）。
> 范围：在已完工的 Screen v1.1 面板上按新需求改造为「初筛 → 当前结果 List → 二筛 → 手动删减 → 保存命名 List → 图表导航」两阶段流程，并补齐参数桥接、信号登记目录、阶段记录与命名 List 存储。**保留 v1/v1.1 契约与离线测试兼容**。

## 1. 交付摘要

- 两阶段筛选：初筛（标的池 → 脚本/周期/信号/OR 组合/查找范围）结果**立即**进入「当前结果 List」（无需先保存）；二筛只扫描当前保留集（`/api/bars?closed=1` 请求只针对保留标的），每阶段保存独立条件快照、参数快照与输入/输出计数；后续阶段不修改前面阶段的记录（只读阶段视图可回看）。
- 参数桥接：优先读取图表脚本实例的 Pine inputs（按源码 sha256 匹配 `INDS` 中的实例；2027-01-02 起同时认可登记筛选副本与原始脚本两种 hash，见 §7），原样传给筛选引擎；展示来源/摘要/更新时间/与登记默认的差异/周期差异提示；实例不存在或 inputs 为空时**显式回退**登记默认并标注原因；`parametersHash` 记录实际使用参数。
- 信号登记目录：`STAGE_CATALOG` 为两个脚本 6 个信号登记版本/hash、人类可读名、类型、多空方向映射、支持周期与已知限制。
- 手动删减：当前会话内移除/恢复/撤销（不删标的、不改行情、不影响已保存 List）。
- 命名 List：`/api/screening/lists` 新建/追加/删除/读取；按准确合约代码去重；月合约不替换主连，List 不混合约类型；存储于 `<TRADEX_DATA>/screening_lists.json`（默认 `hub/user_data/screening_lists.json`）。
- 图表导航：点当前结果行、阶段只读视图的命中行、List 条目切到准确合约代码与对应阶段周期；展示命中阶段/脚本/信号/方向/信号 bar 时间与价格；脚本副本缺失或 hash 不符时仍完成导航并保留摘要，同时显示具体原因。（阶段视图的未命中/问题行不可点击；2027-01-02 补上阶段视图命中行导航，见 §7。）

### 改动文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `hub/screen/fields.js` | 改 | 新增 `STAGE_CATALOG` / `STAGE_SCRIPTS` / `STAGE_FIELDS` / `STAGE_CATALOG_VERSION="2026-12-30-stage-v2"`：两脚本元数据（版本/hash/默认参数/成本/minBars/已验证周期/限制）、6 个信号字段（`displayName`、`direction: long|short`、`signalKind: confirmation|formation|entry`、`supportedPeriods`、`parameterPolicy:"chart_instance"`）。旧 `SCREEN_CATALOG` 等原样保留。 |
| `hub/screen/contract.js` | 改 | `validateFieldCatalog` 增加可选属性校验：`direction` ∈ long/short/neutral（`invalid_direction`）、`parameterPolicy` 必须 `"chart_instance"`（`invalid_parameter_policy`）；`validateRunConditions` 在 `parameterPolicy==="chart_instance"` 时不再强制 `parameters` 必须等于登记默认（`parametersHash` 自校验仍强制）。 |
| `hub/screen/snapshot.js` | 改 | `buildSnapshot` 增加可选 `products`（排序大写）并纳入 `validateSnapshot`（`invalid_products`）；`STALE_FIELDS` 仍为原 9 字段（`products` 由 runner/UI 显式比较）。 |
| `hub/screen/runner.js` | 改 | 新增 `symbolProduct(symbol)`（去 `SINA_` 前缀后取品种字母）、`normalizeProducts`、`normalizeSymbols`；`expandTargets(pool, exchanges, filter)` 支持品种数组或 `{products, symbols}`；`_validateConfig` 接收 `products`/`symbols`（`symbols` 越界报 `invalid_request`）；快照/校验/`checkStale` 支持 `products`；run state 记录 `products/symbols`。 |
| `hub/screen/params.js` | 新 | 参数桥接（UMD `ScreenParams`）：`parseInputs`（多行/跨行 `input.*` 解析）、`filterInputsToSource`、`findChartInstances`/`pickInstance`、`resolveBinding`、`sourceLabel`、`parameterSummary`、`diffParameters`、`periodWarning`。 |
| `hub/screen/stages.js` | 新 | 阶段模型（UMD `ScreenStages`）：信号组合→条件（单字段 `field` 或同脚本组 `fields` 排序，OR）、`normalizeStageConfig`、`hitsOfRow`/`evaluatedBarOfRow`/`stageHit`、`entryFromRow`、`applyStageResult`、`buildStageRecord`、`mergeListEntries`、`saveSummary`、`hitSummary`/`entrySummary`/`latestHit`。 |
| `hub/screen/lists_store.py` | 新 | 命名 List 存储（仅标准库）：`handle_get` / `handle_post` / `merge_entries`；进程内线程锁的原子写 + `.bak`；常量 `MAX_NAME=60 / MAX_LISTS=200 / MAX_ENTRIES=5000 / MAX_BODY=2_000_000`。2027-01-02 起损坏主文件优先读 `.bak`，两者均不可用则 500 `store_corrupt` 且拒绝覆盖（§7）。 |
| `hub/screen/ui.js` | 重写（1966 行） | v2 面板：标的池/交易所/品种范围、初筛/二筛两段配置与参数来源、当前结果表（9 列：代码/名称/交易所/阶段/脚本·周期/命中信号/方向/信号 bar/信号价）、阶段记录只读视图、移除/恢复/撤销、stale 提示条、保存到命名 List、List 查看/打开/删除、图表联动与 overlay、前向日志显示。 |
| `hub/screen/ui.css` | 改 | 追加 v2 样式（阶段块、参数来源、品种网格、移除区、List 视图、链接摘要等）。 |
| `hub/ind_core.js` | 改 | `onInputs` 记录 `ind.inputsAt` 并在 inputs 变化时调用 `HubScreenHost.onChartInputs()`。 |
| `hub/hub.html` | 改 | `HubScreenHost` 增加 `chartIndicators()`（按源码 hash 暴露图表脚本实例及其 inputs）与 `onChartInputs()`；外部脚本加载列表加入 `params.js`、`stages.js`（顺序在 `ui.js` 之前）。 |
| `hub/server.py` | 改 | GET `/api/screening/lists`（及 `/lists/get`）：汇总或 `?id=` 明细；POST `/api/screening/lists/save`、`/delete`：同源 JSON、大小上限 2,000,000；与 `/api/screening/log` 共用同源/Content-Type 守卫。 |
| `hub/tests/screening_stage.mjs` | 新 | Node 离线单测：登记目录/哈希、参数解析/绑定、阶段配置/结果/合并、runner 品种与符号过滤、二筛只请求保留标的、stale。 |
| `hub/tests/screening_lists.py` | 新 | Python 离线单测：存储合并/去重/合约类型守卫/持久化/并发追加、HTTP 路由与 400/403/404/413/415。 |
| `hub/tests/screening_ui_v2.py` | 新 | 自启 headless Chrome 集成测试（2027-01-02 复审后 63 checks）：真实 bundle/Worker/HTF + mock 池/bars + mock lists 路由；覆盖初筛→二筛→移除/恢复/撤销→阶段视图→图表导航→保存/追加/删除 List→脚本不可用降级→关闭释放 worker；复审新增原始 Unicorn 脚本实例参数匹配、未验证周期标记/警告、初筛/二筛重跑的唯一阶段记录与旧记录回看、阶段命中行切图、阶段视图 CSV 禁用。 |
| `scripts/check_release.py` | 改 | 注册 `screening_lists.py`（OFFLINE_PY）；`BROWSER_SELF_PY` 由退休的 `screening_ui_unicorn.py` 换成 `screening_ui_v2.py`；更新 docstring。 |
| `docs/screening/STAGE_V2_handoff_2027-01-01.md` | 新 | 本文件。 |
| `docs/screening/acceptance.md` | 改 | 追加 §5「Stage v2 交付记录」与变更记录。 |
| `docs/screening/README.md` | 改 | 顶部状态口径改为 v2（指向本文）；历史 v1 说明保留。 |
| `docs/screening/V1_1_unicorn_2026-12-27.md` | 改 | 顶部新增一行：面板行为已被 Stage v2 交接说明覆盖，本文保留字段/哈希/HTF 范围等历史记录。 |

未改动：`hub/screen/executor.js`、`hub/screen/browser.js`、`hub/screen/events.js`、`hub/screen/forward.py`、Pine 内核/bundle、`my-pine/` 原始脚本、`runtime-data/`；未触碰工作树中他人项（`hub/pine-libraries/` 的删除/新增项）。未 commit/push。

### 2027-01-01 增量：H4 / W1 逐周期验证（在交接后补齐）

| 文件 | 类型 | 说明 |
|---|---|---|
| `hub/screen/fields.js` | 改 | 两脚本 `verifiedPeriods` 由 `["M15"]` 扩为 `["M15","H4","W1"]`；`limits` 文案更新（写明已验证周期、Unicorn 的 HTF 自动映射 H4→W1 / W1→60(H1)）。 |
| `hub/vela.html` | 改 | `VELA_TF` 增加 `W1: "1W"`。修复：筛选结果/List 条目点击链接到 W1 阶段时，图表端 `setMarket` 之前查不到 `VELA_TF["W1"]` 回退成 `"1"`（M1），导致图表周期停在 M1。补上后 `LabTF.fromAny("1W")` 回传 `W1`，图表实际切到周线。仅影响 `setMarket` 收到 `W1` 的路径；`LabTF.list`（页面周期按钮/快捷键）未改，其它周期行为不变。 |
| `hub/tests/fixtures/screening/v2/w1_synth_bars.json` | 新 | 合成 W1 fixture：150 根周线（`synthetic:true`，LCG seed=7/amp=120，起点 2020-01-06 周一 UTC，7 天步长，OHLCV 合法）。**非真实行情**；用于 W1 周期验证。 |
| `hub/tests/screening_periods.mjs` | 新 | Node 离线逐周期对拍：W1 fixture 结构与确定性；真实 PineTS 在真实 H4 fixture（512 根）与合成 W1 fixture 上的 Lux 信号真值位置；`executor.evaluateConditions` 在 H4/W1 上的 `within` 窗口边界、`matchedBar` 时间/价格、单信号与 OR 组；H4/W1 阶段配置校验；`verifiedPeriods`。 |
| `hub/tests/screening_periods_ui.py` | 新 | 自启 Chrome 集成测试（25 checks）：真实 Vela Worker 引擎在 H4/W1 上的 Lux（真实 H4 fixture / 合成 W1 fixture）与 Unicorn（HTF 自动映射）运行、记录、行/视图与图表链接。 |
| `hub/tests/screening_stage.mjs` | 改 | `verifiedPeriods` 断言改为 `M15,H4,W1`。 |
| `scripts/check_release.py` | 改 | `BROWSER_SELF_PY` 增加 `screening_periods_ui.py`；docstring 更新。 |

## 2. 对外接口 / 事件 / 错误码

### 2.1 信号登记目录（`hub/screen/fields.js`，`ScreenFields.STAGE_CATALOG`）

- `version = "2026-12-30-stage-v2"`。
- 脚本（2 个）：

| scriptId | 显示名 | scriptHash | cost | minBars | verifiedPeriods |
|---|---|---|---|---|---|
| `fxraptor-unicorn` | Unicorn 模型（fxraptor-alpha） | `cab94de6455824ea301db4408ff5d7f1d33b9d38900fc30d000c899e295216d9` | `script+HTF` | 21 | M15, H4, W1 |
| `lux-breaker-signals` | Lux Breaker Signals（Breaker Blocks with Signals） | `e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20` | `script` | 21 | M15, H4, W1 |

- 字段（6 个 event 信号，均 `parameterPolicy:"chart_instance"`、`supportedPeriods:["M15","M30","H1","H4","D1","W1"]`）：

| fieldId | displayName | direction | signalKind |
|---|---|---|---|
| `script:fxraptor-unicorn#SIG_UNI_BULL` | 多头信号（+Unicorn 确认） | long | confirmation |
| `script:fxraptor-unicorn#SIG_UNI_BEAR` | 空头信号（-Unicorn 确认） | short | confirmation |
| `script:lux-breaker-signals#SIG_LUX_BB_BULL` | 多头 Breaker 形成（+BB） | long | formation |
| `script:lux-breaker-signals#SIG_LUX_BB_BEAR` | 空头 Breaker 形成（-BB） | short | formation |
| `script:lux-breaker-signals#SIG_LUX_SIGNAL_UP` | 多头入场信号（signal UP） | long | entry |
| `script:lux-breaker-signals#SIG_LUX_SIGNAL_DN` | 空头入场信号（signal DN） | short | entry |

- 脚本 `limits` 明确写出：M15/H4/W1 已验证（M30/H1/D1 尚未逐周期验收）；Unicorn 的 `request.security` 自动周期映射随图表周期变化（H4 主周期取 W1、W1 主周期落到脚本 `f_getHTFByVal` 默认档 `"60"` 即 H1）；150m/720m 无原生周期返回空序列；minBars 实际需要更多回看。
- **H4 / W1 验证证据级别（2027-01-01）**：
  - 周期机制（本层可证、且已证）：H4/W1 配置下 runner 请求的 `/api/bars?closed=1` 周期与 limit（H4 主周期 600；H4 下 Unicorn HTF 请求 `W1 limit=40`；W1 下 Unicorn HTF 回落请求 `H1 limit=1023`）、阶段记录 `timeframe`、命中/未命中与 `matchedBar` 时间/价格、图表链接切到 H4/W1、overlay 参数。以上均用真实 Vela Worker 引擎验证（`screening_periods_ui.py`），Lux 的 H4/W1 信号位置另用真实 PineTS 对拍（`screening_periods.mjs`）。
  - 行情数据：H4 用真实 H4 fixture（512 根）；**W1 为合成周线 fixture（150 根）**；Unicorn 在真实 H4 fixture 上 0 事件（无命中），其 H4/W1 命中路径验证使用合成周期数据（H4 用例：M15 bars 作 H4、H4 bars 作 W1 HTF；W1 用例：M15 bars 作 W1、M15 bars 作 H1 HTF）。**未做 TradingView 逐周期对拍；未用真实 W1 行情验证。**
- 目录 API：`STAGE_CATALOG.getField(fieldId)`、`getScript(scriptId)`、`listScripts()`、`listFields()`、`scriptFields(scriptId)`、`scriptFieldId(scriptId, outputKey)`、`periodsFor(scriptId)`。

### 2.2 参数桥接（`hub/screen/params.js`，`ScreenParams`）

- `parseInputs(source)`：解析 `name = input[.type](...)`（支持跨行/括号内引号），返回 `{name,title,type,defval,numeric,minval,maxval,step}`。fixture：Unicorn 74 个 input（含 `unicornMode`、`htfMode`），Lux 24 个（含 `len`，`minval=1/maxval=10`）。
- `filterInputsToSource(source, inputs)` → `{parameters, ignoredKeys, missingDeclaredKeys, declared}`：只保留脚本声明过的 input 键；未声明的键进 `ignoredKeys`；脚本声明但实例未提供的键进 `missingDeclaredKeys`。
- `findChartInstances(instances, scriptHash|scriptHashes)`：按 `sourceHash` 或 `sha256(source)` 匹配；第二个参数可为单个 hash 或接受列表（`script.chartSourceHashes`：筛选副本 hash + 原始脚本 hash）。`pickInstance(instances, chartSymbol, instanceId?)`：返回开启且 `updatedAt` 最新的实例。
- `resolveBinding(input)` → 成功对象：
  - `{ok:true, scriptId, version, scriptHash, requestedMode:"chart_instance"|"default", mode, fallback, fallbackReason, chartTimeframe, targetTimeframe, periodMismatch, updatedAt, instance:{id,title,symbol,timeframe,updatedAt,sourceHash}, matchedSourceHash, sourceAlias, parameters, parametersHash, summary, changedFromDefault, missingDefaultKeys, ignoredKeys, missingDeclaredKeys, warnings[]}`。`sourceAlias:true` 表示命中原始脚本实例（hash ≠ 登记 `scriptHash`，但在 `chartSourceHashes` 中）。
  - `mode:"chart_instance"`：使用过滤后的实例 inputs（原样不改值）；`changedFromDefault` 只列登记默认键中实例已提供且值不同的键；`missingDefaultKeys` 列登记默认键中实例未上报的键（附 warning，不静默）。
  - `fallbackReason`：`"no_chart_instance"`（未找到实例）、`"instance_inputs_empty"`（实例无可复用已声明 input）；两种都回退登记默认参数并置 `fallback:true`。
  - `mode:"default"`（用户显式选登记默认）：`fallback:false, fallbackReason:null`，仅周期差异提示保留。
  - 失败：`{ok:false, code:"source_required"}`（chart_instance 模式缺脚本源码无法解析 input 名）。
  - `warnings`：周期差异（`periodWarning`：图表周期≠筛选周期；Unicorn 自动 HTF 映射/request.security 提示）、`missingDefaultKeys` 提示。
- `sourceLabel(binding)`：面板与 List 记录中的人读来源标签。

### 2.3 阶段模型（`hub/screen/stages.js`，`ScreenStages`）

- `conditionFromSignals(signals, within)`：1 个信号 → `{field, op:"is_true", within}`；多个 → `{fields:[排序], op:"is_true", within}`（组内 OR，沿用 v1.2 契约）。
- `normalizeStageConfig(raw, catalog)` → `{ok, errors:[{code,path,message}], config}`；`config = {index, kind:"initial"|"refine", label:"初筛"|"二筛", scriptId, scriptLabel, scriptVersion, scriptHash, timeframe, signals:[{field, displayName, direction, signalKind}], combination:"or", within, parameters, parametersHash, parameterSource:"chart_instance"|"default", parameterFallbackReason, parameterInstance, parameterWarnings, chartTimeframe, lookback}`。
  - 错误码：`unknown_script`、`invalid_timeframe`、`script_period_unsupported`、`no_signals`、`too_many_signals`（上限 `MAX_STAGE_SIGNALS=8`）、`signal_script_mismatch`、`unknown_field`、`signal_not_event`、`invalid_within`、`unsupported_combination`（仅支持 OR）、`invalid_parameters`、`invalid_lookback`。
- 行命中提取：`hitsOfRow(row, catalog)` 支持单字段条件（`matchedBar`）与组条件（`fields+matches`），按 `matchedBar.time` 降序；`stageHit(stage, hits, evaluatedBar, runId)` → `{stage, scriptId, signalField, displayName, direction, signalKind, matchedBar, evaluatedBar, runId, ...}`。
- `entryFromRow({row, instrument, stage, catalog, contractType, runId, now})` → 结果条目 `{symbol, code, name, exchange, contractType, addedAt, sourceRunId, stage, stages:[stageHit]}`。
- `applyStageResult({entries, rows, stage, catalog, runId})` → `{entries, retained, dropped, issues}`：仅保留 `status==="ok" && matched===true`；status!=="ok" 的行进入 `issues`；旧阶段命中记录 clone 保留不改（`stages` 追加新阶段）。
- `buildStageRecord(...)` → 阶段记录 `{index, kind, label, runId, recordId, status, config, snapshot, counts, inputTotal, processed, succeeded, skipped, failed, matched, rows, retained, dropped, issues, error, startedAt, endedAt, finishedAt}`；`recordId = input.recordId || input.runId || result.runId`，UI 在无 runId 时用本地序号兜底。重跑追加记录而不是覆盖；`#scrStageView` 的 option value 是唯一 `recordId`（`getState().viewStage` 同值）。
- `mergeListEntries(existing, incoming)` → `{entries, added, skipped:[{code, reason}]}`；`reason` ∈ `duplicate_code`、`main_continuous_cannot_replace_listed_month`、`contract_type_conflict`、`missing_code`。
- `saveSummary(entries)` → `{count, contractTypes, contractType, contractTypeLabel, codes}`；`formatBar` / `directionLabel` / `hitSummary` / `entrySummary` / `latestHit`。

### 2.4 Runner（`hub/screen/runner.js`）

- `startRun` / `_validateConfig` 新增可选 `products: string[]`（品种字母，去重排序）与 `symbols: string[]`（精确 symbol）。`symbols` 与所选交易所/品种范围不一致时抛 `invalid_request`（消息含 `symbols out of the selected scope ...`）。
- 快照 `products` 记录到大写排序数组；`checkStale` 检测 `products` 变化（`changed` 含 `"products"`）。
- 导出新增 `symbolProduct`、`normalizeProducts`、`normalizeSymbols`。
- 二筛通过 `symbols` 限定只请求保留标的的 bars（沿用原有 closed=1 / 候选补全 / HTF 逻辑）。

### 2.5 命名 List HTTP 接口（`hub/server.py` + `hub/screen/lists_store.py`）

- `GET /api/screening/lists` → `200 {lists:[{id, name, contractType, count, createdAt, updatedAt, ...摘要}]}`（按 `updatedAt` 降序）。
- `GET /api/screening/lists?id=<id>`（或 `/api/screening/lists/get?id=`）→ `200 {list:{id, name, contractType, entries:[...], meta, ...}}`；不存在 `404 {error:"list not found"}`。其他子路径 `404`。
- `POST /api/screening/lists/save`，body `{listId?|id?, name?, contractType?, entries[], meta?}`：
  - 新建：`name` 必填（去控制字符，截断 60），`contractType` 缺省 `listed_month`，`entries` 必须非空数组；超过 `MAX_LISTS=200` → 400。
  - 追加：`listId`/`id` 指向已存在 List（否则 404）；只追加新 code，`skipped` 报告原因；保留原名。
  - 响应 `200 {ok:true, id, list:摘要, added, skipped}`。
- `POST /api/screening/lists/delete`，body `{id|listId}` → `200 {ok:true, deleted:true|false}`。
- 错误码/状态：坏 JSON `400 bad JSON`、非对象 `400 body must be a JSON object`、校验失败 `400 {error}`、未知子路径 `404 not found`、body 超过 `MAX_BODY=2_000_000` → `413 too large`、非 `application/json` → `415 JSON only`、外域 Origin → `403 forbidden origin`（复用 server 守卫）。
- 存储：`<TRADEX_DATA>/screening_lists.json`（每次解析环境变量，未设时 `hub/user_data/screening_lists.json`）；写入走进程内 `threading.Lock` + `.tmp` 原子替换 + `.bak`；主文件存在但损坏时优先读取有效 `.bak`；主文件与备份都不可用则 GET/POST 返回 `500 {error:"store_corrupt"}` 并拒绝覆盖原文件；只有当前主文件可解析时才把它轮换为 `.bak`；单 List ≤ `MAX_ENTRIES=5000`；contract code 正则 `[0-9A-Za-z_-]+` 且 ≤ 40。
- 合约类型守卫：`listed_month` List 追加 `main_continuous` 条目 → 400；`main_continuous` List 追加月份合约 → 400；条目 `contractType` 必须与 List 一致（缺省取 List 类型）；List 内不混池。

### 2.6 前端桥与图表联动（`hub/hub.html`、`hub/ind_core.js`、`hub/screen/ui.js`）

- `HubScreenHost.chartIndicators()`：返回非 `native` 图表指标 `{id,title,symbol,timeframe,on,inputs,updatedAt,sourceHash}`（`sourceHash = sha256(source)`）；`HubScreenHost.onChartInputs()` 在指标 inputs 更新后由面板刷新参数来源。
- 图表示例 → 参数：`ind_core.js` 的 `onInputs` 保存 `ind.inputs/ind.props/ind.inputsAt` 并触发 `onChartInputs()`。
- `window.ScreenUI`：`{mount, onPanelChange, onChartInputs, renderScreen, getState, buildCsv}`。
- 面板主要 DOM：`#scrPanel`、`#scrStart`、`#scrRefine`、`#scrCancel`、`#scrUndo`、`#scrCsv`、`#scrStageView`（当前结果 List 或某个唯一 `recordId` 的阶段记录）、`#scrStageShowAll`、`#scrTbody`（行带 `data-symbol/data-code/data-stage/data-hit-field/data-hit-direction`）、`#scrStageTbody`（阶段记录行：命中行可点击切图；未命中/问题行不可点）、`#scrRemovedWrap`（`button[data-restore]`）、`#scrStale`（`#scrStaleRerun`）、`#scrLink`（`data-code/data-tf/data-stage/data-script-id/data-signal-field/data-direction/data-overlay-id/data-status/data-mismatch`）、`.scr-stage[data-stage="s1"|"s2"]` 内 `[data-k=script|tf|signals|within|parammode|paraminfo|paramrefresh]`（周期下拉中未验证周期带“（未验证）”，参数区有 `[data-script-periods]` 与原 `[data-tf-warn]` 提示）、`#scrListSelect`、`#scrListName`、`#scrListSave`、`#scrListDelete`、`#scrListStatus`、`#scrListView`（`button[data-open-entry]`）、`#scrSaveInfo`、`#scrLog`。`#scrCsv` 在阶段只读视图和运行中保持禁用。
- `getState()` 返回（测试/自动化用）：`open, engineState, engineError, pool, poolError, selectedExchanges, selectedProducts, fallbackConfirmed, running, runningKind, runId, counts, terminalKind, statusKind, statusText, stages[]（含 recordId/finishedAt）, stageCount, current[], currentCount, removed, undoCount, viewStage（"current" 或 recordId）, stale, sort, log, csv, link, overlayPending, bindings:{initial,refine}（含 sourceAlias/matchedSourceHash/instance）, stageDOM, lists, listsError, listSelected, listView, saveStatus`。
- 图表联动：`linkEntry(entry)` 调 `HubScreenHost.setChartMarket(symbol, stage.timeframe)`（准确合约代码，不换主连），再以 `pine:add` 叠加 `screen-overlay-<seq>`（保留用户指标）；脚本副本缺失/hash 不符时保留导航与信号摘要，显示 `script_copy_missing` / `script_copy_hash_mismatch` 原因且不发 `pine:add`。
- 关闭抽屉释放 runner 与 worker 池（`liveWorkers === 0`）。

## 3. 测试命令与结果（2027-01-01）

```bash
cd D:/ccproject/tradex/open-source-tradingview-main
node hub/tests/screening_stage.mjs                                   # all screening_stage checks passed
node hub/tests/screening_periods.mjs                                 # all screening_periods checks passed（2027-01-01 新增：H4/W1 Lux 信号位置与 within 窗口）
.venv/Scripts/python.exe hub/tests/screening_lists.py                # all screening_lists checks passed
node hub/tests/screening_contract.mjs                                # passed (4 hash vectors, 15 catalog fields)
node hub/tests/screening_unicorn.mjs                                 # passed
node hub/tests/screening_executor.mjs                                # passed
node hub/tests/screening_runner.mjs                                  # passed (177 checks)
.venv/Scripts/python.exe hub/tests/screening_ui_v2.py                # 53 checks, 0 failed（报告：D:/ccproject/tradex/.verify-1221/v2-screen/screening_ui_v2_report.json）
.venv/Scripts/python.exe hub/tests/screening_periods_ui.py           # 25 checks, 0 failed（2027-01-01 新增：H4/W1 真实 Worker 运行与链接；报告：…/v2-screen/screening_periods_ui_report.json）
.venv/Scripts/python.exe scripts/check_release.py                    # PASS 37 suites in 23 s
.venv/Scripts/python.exe scripts/check_release.py --browser --only screening   # PASS 12 suites in 50 s（screening_ui_v2.py 15.2 s；screening_periods_ui.py 23.6 s）
```

- `screening_ui_v2.py` 覆盖点：池/品种动态（AP/AG/AU/M/SC 来自 mock 池，非硬编码）、初筛脚本/周期/信号/方向标签、无实例时参数默认回退标注、图表实例 inputs 原样传入（hash/摘要/变更、周期差异提示、缺省键警告）、改 inputs 后 hash 变化、显式默认模式、真实 Worker 跑 Unicorn+HTF 初筛命中 2/5、初筛结果立即可见（List 仍为空）、结果行 9 列内容与信号 bar 时间/价格、stale（改 within → `conditions`；改回清除；不自动重跑）、移除/恢复/撤销、二筛独立脚本/周期/信号/within/参数且只请求 `SINA_AG2706` 一根 bars、二筛命中和阶段记录、初筛记录不可变、阶段只读视图（含未命中展开）、行点击切准确合约+周期、链接摘要与 overlay 参数/哈希、保存/追加去重/新建/删除 List、List 条目打开、磁盘篡改后脚本不可用降级（导航+摘要+原因）、关闭释放 worker、全程无未捕获 JS 异常。
- `screening_periods_ui.py` 覆盖点（25 checks）：H4+Lux 初筛（只请求 tf=H4、5/5 命中 bar 491、记录/行 9 列/时间价格、链接切 H4 与 overlay）；H4 初筛 → W1+Lux 二筛（只扫保留集、只请求 tf=W1、BB_BEAR 命中 bar 138、阶段 1 记录逐字节不变、只读视图两阶段、链接切 W1）；W1+Lux 未命中（cut 末端、无 HTF 请求、阶段视图 5 行 not_matched）；H4+Unicorn 真实 H4 fixture（5×H4 limit=600 + 5×W1 limit=40 HTF、0 事件、记录完整）；H4+Unicorn 合成周期数据命中（5/5 SIG_UNI_BULL，barTime 1798206300000/close 3414）；W1+Unicorn 合成周期数据命中（HTF 回落请求 5×H1 limit=1023、5/5 SIG_UNI_BULL，barTime 1797921000000/close 3410、链接切 W1 + overlay 默认参数）；全程无未捕获 JS 异常。
- `screening_periods.mjs` 覆盖点：W1 fixture 结构（150 周线、步长、OHLCV、synthetic 标记）；真实 PineTS 在真实 H4 上的 Lux 真值（BB_BULL 163/248/277/376/491、BB_BEAR 71/116/268、SIGNAL_DN 272/273、UP 无）与合成 W1 上的真值（BB_BULL 66、BB_BEAR 138）；`executor.evaluateConditions` 在 H4/W1 上的 within 窗口边界（H4 491：cut 492–496 命中、497/501 不命中；W1 66：cut 67–71 命中、66/72 不命中）、`matchedBar` 时间/价格（H4 491 close 3456；W1 66）、OR 组（H4 494 仅 BULL；H4 273 仅 BEAR；W1 69 仅 BULL；W1 142 仅 BEAR）；H4/W1 阶段配置；`verifiedPeriods`。
- 离线测试使用临时 `TRADEX_DATA` / 临时文件 / 临时端口 / 自启无头 Chrome 临时 profile；不访问真实 SINA、不碰 8770/8765/9222 与 `runtime-data/`。
- 旧浏览器测试 `hub/tests/screening_ui_unicorn.py` 针对已退休的 v1.1 DOM（`.scr-cond[data-cond=A]`、`#scrLogic`、`#scrShowAll`、`#scrRerun` 等），不再登记为门禁；文件保留作历史记录，由 `screening_ui_v2.py` 取代。`hub/tests/screening_ui.py` 继续作为 v2 测试复用的 server/CDP harness 存在（其旧 DOM 断言不再单独登记）。

## 4. 按 panel_design_requirements §6 阶段门禁的对照（S0–S5）

> 注：本文件的是需求稿 §6 的 S0–S5（可行性/契约、标的池、注册与参数桥接、阶段扫描、List 与图表导航、验收），与任务计划书 v1.4 的旧 S0–S6 编号不是同一套。

| 门禁 | 条目 | 结果 | 证据 |
|---|---|---|---|
| S0 可行性与契约 | 信号字段稳定读取、逐脚本信号语义登记 | PASS（复用 v1.1 `plots` 读取；`STAGE_CATALOG` 登记版本/hash/名称/方向/周期/限制） | `fields.js`、`screening_stage.mjs` |
| S0 | 图表实例 inputs 能否读取并传入无图表执行、周期不同行为 | PASS（`chartIndicators()` → `resolveBinding` → runner `scriptConfigs.parameters`；跨周期提示 warning；缺实例回退登记默认并标注） | `screening_stage.mjs`、`screening_ui_v2.py` §参数桥接 |
| S0 | Worker/图表/Node 一致性、闭 bar、HTF、性能 | PASS（沿用 v1.1 基线，未改执行器/闭 bar/HTF；本次回归全部通过） | `screening_contract/executor/unicorn/runner.mjs`、`check_release.py` |
| S0 | 固定 API/结果/List 快照字段与信号字段定义 | PASS（快照新增可选 `products`；阶段记录/条目/List 存储字段见 §2；兼容旧快照必填项） | `stages.js`、`lists_store.py`、`screening_stage.mjs`、`screening_lists.py` |
| S1 标的池与闭合行情 | 月份合约优先 pool、主连回退状态（未改） | PASS（沿用 S1）；面板新增合约类型/池规模/asOf/品种范围显示 | `screening_ui_v2.py` 初始断言 |
| S1 | 闭合 bar 读取/校验不影响 live | PASS（未改 `/api/bars` 与闭 bar 规则） | `screening_closed.py`、`screening_pool.py` |
| S1 | 交易所/合约类型/状态/流动性/深度/poolVersion 元数据（未改） | PASS（沿用 S1）；v2 新增按交易所→品种动态收窄目标 | `screening_stage.mjs` runner 段、`screening_ui_v2.py` |
| S2 注册与参数桥接 | 每脚本登记版本/hash、信号字段、多空映射 | PASS | `fields.js`、`screening_stage.mjs` |
| S2 | 优先复用稳定 plots 输出，最小适配 | PASS（复用 v1.1 副本，未改脚本） | `fields.js` |
| S2 | 读取图表实例参数桥接；不可行时显式默认/配置来源 | PASS（`chart_instance` / `default` / 回退原因 `no_chart_instance`、`instance_inputs_empty`；展示来源、摘要、更新时间、差异与警告） | `params.js`、`screening_stage.mjs`、`screening_ui_v2.py` |
| S2 | 初筛/二筛分别绑定脚本、周期、信号、组合、查找范围、参数快照 | PASS（每阶段记录 `config` + `snapshot`，含 `parametersHash`/`parameterSource`/`signals`/`within`） | `stages.js`、`screening_ui_v2.py` rec1/rec2 断言 |
| S3 阶段式扫描 | 初筛从选定池运行并立即输出当前结果 List | PASS（无需先保存；List 初始为空） | `screening_ui_v2.py` |
| S3 | 二筛在当前保留结果集运行，记录每阶段计数与条件快照 | PASS（二筛 `/api/bars` 仅 1 个保留标的；阶段记录 `inputTotal/processed/succeeded/skipped/failed/matched/retained/dropped`） | `screening_ui_v2.py` refine 断言 |
| S3 | 单合约缺数/错误/超时/取消逐标的状态处理 | PASS（沿用 runner/executor 状态机；阶段视图可展开未命中/问题行） | `screening_runner.mjs`、`screening_ui_v2.py` 阶段视图 |
| S3 | 后续阶段不静默改前面记录；可回看 | PASS（`applyStageResult` 保留旧阶段 clone；只读阶段视图 `#scrStageView`） | `screening_stage.mjs`、`screening_ui_v2.py` |
| S4 List 与导航 | 新建/追加命名 List、去重、删除/恢复、持久化 | PASS（精确 code 去重；月合约不替换主连；List 不混类型；磁盘持久+重启可读；并发追加安全） | `screening_lists.py`、`screening_ui_v2.py` |
| S4 | 从结果/List 打开准确合约和周期并呈现信号来源 | PASS（行/List 条目 → 准确 symbol + 阶段周期；摘要含阶段/脚本/信号/方向/bar 时间价格；脚本不可用时保留导航与摘要并显示原因） | `screening_ui_v2.py` link 段 |
| S5 验收 | 每个脚本信号字段的已知输入与方向映射 | PASS（6 字段方向/类型/显示名登记并在面板徽章展示；Lux fixture 真值位置已实测：BB_BULL 136/169/338/398/481，BB_BEAR 246/283/362/491，SIGNAL_UP/DN 在 600 根样本全 0） | `screening_stage.mjs`、`screening_ui_v2.py` |
| S5 | 阶段二确实只扫描阶段一保留结果 | PASS | `screening_ui_v2.py` refine bars 请求断言 |
| S5 | 手动移除/恢复、List 去重与持久化、图表准确合约跳转 | PASS | `screening_ui_v2.py`、`screening_lists.py` |
| S5 | 信号发生于已闭合 bar、运行快照可复现 | PASS（初筛请求带 `closed=1`，barsHash/参数 hash 入记录；沿用 v1.1 闭 bar 链路） | `screening_ui_v2.py`、`screening_runner.mjs` |
| S5 | H4 逐周期验证 | PASS（真实 H4 fixture：Lux 命中/未命中、within 边界与 matchedBar 对拍；Unicorn 真实 H4 0 事件且 HTF 映射到 W1；H4 配置阶段记录/行/链接/overlay；W1 阶段二筛与只读视图） | `screening_periods.mjs`、`screening_periods_ui.py` |
| S5 | W1 逐周期验证 | PASS（合成 W1 fixture 150 根：Lux 命中/未命中、within 边界与 matchedBar 对拍；Unicorn HTF 回落 H1；W1 配置阶段记录/行/链接/overlay；W1 链接切图修复 `VELA_TF.W1`） | `screening_periods.mjs`、`screening_periods_ui.py` |

## 5. 已知限制 / 未决问题

> 需 **leader 拍板** 的条目：1（剩余周期 M30/H1/D1 是否合并前补齐，及已验证周期是否在 UI 上标记）、2（HTF 仅提示不改写是否接受）、3（是否必须提供多实例切换 UI）、7（机器可读文档是否合并前同步）、8（旧 `screening_ui_unicorn.py` 处置）；其余为记录性限制/约束。

1. **周期验收范围（2027-01-01 更新：H4、W1 已补齐；M30/H1/D1 仍缺证据）**：`supportedPeriods` 仍为 M15/M30/H1/H4/D1/W1，面板周期下拉取 `script.supportedPeriods`（`ui.js:557`），用户可选全部 6 个；`verifiedPeriods` 两脚本现为 **`["M15","H4","W1"]`**。
   - **已验证（H4、W1）**：见 §2.1「H4 / W1 验证证据级别」。Lux：真实 H4 fixture（512 根）与合成 W1 fixture（150 根）上的信号真值位置（H4 BB_BULL 163/248/277/376/491、BB_BEAR 71/116/268、SIGNAL_DN 272/273；W1 BB_BULL 66、BB_BEAR 138）经真实 PineTS 与真实 Worker 双向对拍，within 边界、matchedBar 时间/价格、阶段记录、行、只读视图、H4→W1 跨周期二筛、图表链接与 overlay 全部通过。Unicorn：真实 H4 fixture 上经真实 Worker 运行成功但 0 事件（HTF 自动映射请求 W1 limit=40，5×H4 + 5×W1）；H4/W1 命中路径用**合成周期数据**验证（H4：M15 bars 作 H4 + H4 bars 作 W1 HTF，命中 SIG_UNI_BULL@1798206300000/3414；W1：M15 bars 作 W1 + M15 bars 作 H1 HTF，命中 SIG_UNI_BULL@1797921000000/3410），并验证 W1 下 HTF 回落请求 H1（limit 1023）。
   - **发现（已处理）**：① W1 主周期下 Unicorn 的 `getAutoHTFs()` 返回 `45D / 15W / 15M / 60`，前三个无原生周期返回空，第四个 `"60"` 落到 H1 → runner 实际请求 `/api/bars?tf=H1&limit=1023`；H4 主周期映射为 `2D / W / 4D / W` → 仅 W1 被请求（limit 40）。② W1 链接到图表时 `VELA_TF` 原缺 W1 导致 `setMarket` 回退 `"1"`（M1），已在 `hub/vela.html` 补 `W1: "1W"`（图表实际切到周线并回传 `W1`）。
   - **仍缺（M30/H1/D1）**：无逐周期对拍；未做 TradingView 逐周期对拍；W1 无真实行情数据（用合成 150 周）。剩余验证项同原清单：① M30/H1/D1 上两脚本信号真值位置与密度；② within/evaluated/matchedBar 对应；③ `request.security` 自动映射 + 周期差异告警在各组合下与实际一致；④ `minBars: 21` 在各周期是否够（M30 主周期按脚本映射取 H4/D1，H1 取 D1/W1，D1 取 W1——均为静态读脚本所得，未实测）；⑤ 粗周期下 `/api/bars` tf 组合与去重。`ui.js:557` 是否改为只列 `verifiedPeriods`（收窄到 M15/H4/W1）待 leader 决定；当前保持 6 个全开（`verifiedPeriods` 仅登记、不限制 UI）。
2. **HTF 语义**：Unicorn 的 `request.security` 自动周期映射随「图表/筛选周期」变化，筛选周期与图表实例周期不同时 HTF 来源可能不同；仅显示周期差异提示，不阻止运行，不自动改写脚本内部周期参数（符合需求稿 §3.2）。
3. **参数读取粒度**：`chartIndicators()` 上报的 inputs 取决于图表实例实际保存/上报的键；若实例未上报登记默认键，会给出 `missingDefaultKeys` 警告并依赖脚本自身默认值生效（提示中明示，不会静默与登记默认混用）。UI 按 `updatedAt` 最新选取开启的匹配实例（2027-01-02 修正了此前实际取数组首个的问题），未提供多实例手动切换 UI。
4. **`ind_core.js` 的 source 与 sourceHash**：`HubScreenHost.chartIndicators()` 对 `x.source` 计算 sha256；2027-01-02 起登记目录为每个脚本列出 `chartSourceHashes`（筛选副本 hash + 原始脚本 hash），所以普通图表上的原始脚本实例可命中并读取同源 inputs；只有经过预处理/自定义改写、两种 hash 都不匹配的历史实例才会回退默认（表现为「未找到图表实例」）。已用原始脚本 fixture 在单测与浏览器回归中验证；未对所有历史图表实例逐一核对。
5. **Lux 的 `SIG_LUX_SIGNAL_UP/DN`**：在 `ma2701` 600 根 M15 fixture 上全为 0（与 v1.1 说明一致：真实数据中 UP 未触发、DN 极少）；面板可选择但可能长期无命中，属脚本输出特性。
6. **命名 List 存储**：`screening_lists.json` 为单一 JSON 文件 + 进程内线程锁，适合本机单 hub 进程/单用户；不含审计日志、跨会话共享、布局共享或多次 run 的来源追踪（条目保留 `sourceRunId`/阶段记录，但追加不保留历史版本）。`MAX_LISTS=200 / MAX_ENTRIES=5000 / MAX_BODY=2MB` 为硬上限。2027-01-02 起损坏文件不再静默按空库覆盖（见 §7）。
7. **文档同步**：2027-01-02 起 `README.md` 重写为 v2 使用说明，原 v1 正文归档到 `README_v1_history.md`；`fields.md`、`contract.md`、`S5_ui_api.md` 顶部加了历史口径横幅。机器可读的 `fields.json`、`contract.json`、`contract.schema.json` 仍是 v1/v1.1 历史口径（未重新生成）；v2 运行时以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 为准，v2 接口以本文 §2 为准。
8. **旧测试文件**：`screening_ui_unicorn.py` 保留但已从 `check_release.py` 摘除（其断言的是被替换掉的 v1.1 A/B DOM）；`screening_ui.py` 作为 harness 被 v2 复用，其旧 DOM 测试部分不再有浏览器门禁。
9. **未改动的已知项**：`contract.js` 旧 `SCREEN_CATALOG` 仍保留（供 v1 测试/旧契约兼容）；UI 中「导出 CSV」仍按当前结果表列生成（含 v2 新增字段），未另写新格式说明文档；取消/部分失败的前向日志跳过逻辑沿用 v1。
10. **性能与真实 E2E**：2027-01-02 已补 `screening_e2e_v2_live.py`（真实 hub + 真实 SINA + 真实 Chrome/worker，见 §7），并用 `--full-pool` 在真实当前挂牌池（179 标的）上测 Lux M15 within=600：179/179 processed、0 failed、173 matched、10.4–11.8 s（两次实测）（本机真实 SINA + 真实 worker 池）。旧 `screening_e2e_live.py` 仍断言 v1 A/B/`breaker-fvg`，已不适用于 V2；二筛只扫保留集，理论上界为初筛命中数 × 单脚本耗时。

## 6. Git 工作树状态（交付时，未 commit/push）

改动（已存在/本次）：
- `M hub/hub.html`、`M hub/ind_core.js`、`M hub/vela.html`（+`VELA_TF.W1`）、`M hub/screen/contract.js`、`M hub/screen/fields.js`、`M hub/screen/runner.js`、`M hub/screen/snapshot.js`、`M hub/screen/ui.css`、`M hub/screen/ui.js`、`M hub/server.py`、`M scripts/check_release.py`
- 新增：`hub/screen/lists_store.py`、`hub/screen/params.js`、`hub/screen/stages.js`、`hub/tests/screening_stage.mjs`、`hub/tests/screening_lists.py`、`hub/tests/screening_ui_v2.py`、`hub/tests/screening_periods.mjs`、`hub/tests/screening_periods_ui.py`、`hub/tests/fixtures/screening/v2/w1_synth_bars.json`、`docs/screening/STAGE_V2_handoff_2027-01-01.md`、`docs/screening/panel_design_requirements.md`（需求稿，工作树原有未跟踪）
- 修改文档：`docs/screening/acceptance.md`、`docs/screening/README.md`、`docs/screening/V1_1_unicorn_2026-12-27.md`
- 未触碰的他人工作树项：`D hub/pine-libraries/GXVUtils/12.pine`、`D hub/pine-libraries/fstarcapital/AssetCorrelationUtils/12.pine`、`?? hub/pine-libraries/Gregorius_XV/`
- 证据目录（仓库外）：`D:/ccproject/tradex/.verify-1221/v2-screen/screening_ui_v2_report.json`、`D:/ccproject/tradex/.verify-1221/v2-screen/screening_periods_ui_report.json`

## 7. 2027-01-02 复审修复（lead review）

复审对照 `panel_design_requirements.md` 发现并修复以下问题（实现/测试/文档同步）：

1. **参数桥接命中原始脚本**：图表通常运行 `my-pine/Unicorn/*` 原始脚本，而登记的 `scriptHash` 是 `my-pine/screen/*` 筛选副本，正常路径总是回退默认。`fields.js` 现为每个脚本登记 `chartSourceHashes`（副本 + 原始 hash：Unicorn `e44fd85b…`、Lux `9f4b5a9d…`）；`params.findChartInstances` 接受单个 hash 或 hash 列表；`resolveBinding` 命中原始实例时返回 `sourceAlias:true`/`matchedSourceHash`，`sourceLabel` 标“（原始脚本实例）”，并加 warning“图表实例使用的是原始脚本…筛选引擎仍运行登记筛选副本”；`pickInstance` 改为取 `updatedAt` 最新的开启实例。两对脚本 Pine inputs 同名同数量（Unicorn 74、Lux 24）；原始脚本 fixture 存于 `hub/tests/fixtures/screening-originals/`（不放进 `fixtures/screening/`，避免 `screen_probe_fixture.mjs` 的目录断言把它当成 probe 输入）。
2. **阶段记录唯一 key 与重跑**：`buildStageRecord` 新增 `recordId = input.recordId || input.runId || result.runId`（UI 无 runId 时本地序号兜底）；`getState().stages[]` 暴露 `recordId`/`finishedAt`；`#scrStageView` 的 option value 改为唯一 `recordId`，阶段条/下拉显示时间与 runId；重跑初筛/二筛追加记录，旧记录保持可读；`renderStageTable` 按 `recordId` 查找。`screening_ui_v2.py` 新增二筛重跑 + 初筛重跑回归（记录数 2→4、旧/新记录行数分别 2/1、旧记录 snapshot 不变）。
3. **未验证周期可见**：周期下拉 `M30/H1/D1` 标“（未验证）”；`renderParamInfo` 增加 `[data-script-periods]` “已验证周期：M15/H4/W1 · 未验证：M30/H1/D1” 行，选中未验证周期时加 `[data-tf-warn]` 警告；脚本 select 的 title 带 `limits`。M30/H1/D1 仍可选、可运行（证据缺口仍见 §5.1）。
4. **阶段视图导航/CSV**：`#scrStageTbody` 的命中行可点击切图（按该阶段 recordId 的 config 构造 entry，复用 `linkEntry`），未命中/issue 行不可点；`#scrCsv` 在阶段只读视图、运行中禁用（`renderResultViews` 与 `updateButtons` 两处同步）。
5. **命名 List 损坏处理**：`lists_store.py` 增加 `_read_store`/`StoreCorrupt`；`_load` 在主文件存在但不可解析时回退有效 `.bak`，两者都不可用则抛 `StoreCorrupt`；`handle_get`/`handle_post`（save/delete）捕获后返回 `500 {error:"store_corrupt", detail}`，不覆盖文件；`_write` 只在当前主文件可解析时才轮换 `.bak`，避免损坏字节覆盖旧好备份。锁仍为进程内 `threading.Lock`（单 hub 进程）。`screening_lists.py` 补主/备损坏、恢复、拒绝覆盖用例。
6. **文档**：`README.md` 重写为 Stage v2（475 行，含参数双 hash、未验证周期、阶段历史/重跑、`.bak` 恢复、阶段命中行切图、CSV 禁用）；原 v1 正文原样归档到 `README_v1_history.md`；`fields.md`/`contract.md`/`S5_ui_api.md` 顶部加“历史口径”横幅；`V1_1_unicorn_2026-12-27.md` 状态行明确为 v1.1 历史；代码注释里的旧 handoff 文件名改为 `2027-01-01`。机器可读 `fields.json`/`contract.json`/`contract.schema.json` 未重新生成。
7. **真实 E2E/基准**：新增 `hub/tests/screening_e2e_v2_live.py`（自启隔离真实 hub + 真实 SINA + 真实 headless Chrome/worker）：26 checks 覆盖真实 `/api/screening/pool`（179 个 listed_month）、真实 `/api/own-scripts`（副本与原始脚本 hash）、原始 Lux 实例经别名读参数 `{len:5}`、真实 AP 三合约初筛与二筛（二筛仅请求保留的 3 个 symbol）、真实前向日志落盘、阶段/当前行切图与 overlay、真实命名 List 落盘与 GET 校验、`runtime-data`/`data/` 未被修改。`--full-pool` 基准：179 targets、173 matched、10.4–11.8 s（两次实测）（Lux M15 within=600）。证据 `.verify-1221/v2-live/`。

本轮新增/修改的相关文件：`hub/screen/{fields.js,params.js,stages.js,ui.js,ui.css,lists_store.py}`、`hub/tests/screening_stage.mjs`、`hub/tests/screening_lists.py`、`hub/tests/screening_ui_v2.py`、`hub/tests/screening_periods_ui.py`、`hub/tests/screening_e2e_v2_live.py`（新）、`hub/tests/fixtures/screening-originals/*`（新）、`docs/screening/{README.md,README_v1_history.md（新）,acceptance.md,STAGE_V2_handoff_2027-01-01.md,fields.md,contract.md,S5_ui_api.md,V1_1_unicorn_2026-12-27.md}`。

2027-01-02 门禁：`screening_stage.mjs`、`screening_lists.py` 全过；`screening_ui_v2.py` 63/63；`screening_periods_ui.py` 25/25；`screening_e2e_v2_live.py` 26/26；`--full-pool` 13/13；`check_release.py` PASS 37 suites（17 s）；`check_release.py --browser --only screening` PASS 12 suites（50 s）。
