# Screen S3 执行器与契约接口文档（2026-12-22）

> **v1.1 增量（2026-12-27）**：`logic: and|or`、每 run 最多两个不同 script 来源（每个 worker slot 可持有多个 prepared handle；plots 按 scriptId 分桶）、`evaluateConditions({plotsByScript, logic})`、`fetchSeries` 透传到 Worker。当前 UI 字段目录为 `UNICORN_CATALOG`；详见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)。下文 v1 单脚本/breaker-fvg 接口仍兼容并由旧目录测试覆盖。

> 所属阶段：S3 / G3（字段契约与执行器）。适用对象：S4（运行器）、S5（UI/图表联动）、S6（发布检查）。  
> 依据：`docs/screening/contract.md`、`contract.json`、`fields.json`、`fields.md`、`hash-vectors.json`、`docs/screening/G2_acceptance_2026-12-22.md`、`筛选面板子任务交接说明_v2.md` §S3。  
> S3 不取 pool、不发 `/api/bars`、不改服务端/UI/S2 脚本/字段目录、不启用 HTF（`fetchSeries` 未实现，等 v1.4 范围确认）。

## 1. 模块与加载

| 文件 | 职责 | 运行环境约束 |
|---|---|---|
| `hub/screen/contract.js` | 字段目录校验、条件/运行请求校验、RFC 8785 子集规范化、纯 JS SHA-256、`parametersHash`、基础字段公式、比较器 | **纯模块**：无 DOM/`fetch`/Worker/Vela 引用、无 `require`；CommonJS 导出对象，浏览器挂 `ScreenContract` |
| `hub/screen/fields.js` | v1 字段目录（11 基础字段草案 + 4 个 confirmed `breaker-fvg` 事件列）、`discoverColumns(getContext(['plots']))`、目录版本 | 纯模块，只依赖 `contract.js`；不读渲染 model；浏览器挂 `ScreenFields` |
| `hub/screen/snapshot.js` | `barsHash`、`parametersHash`、`engineVersionFor`/`CURRENT_ENGINE_VERSION`、`validateSnapshot`/`buildSnapshot`、`changedStaleFields`/`isStale` | 纯模块，只依赖 `contract.js`；浏览器挂 `ScreenSnapshot` |
| `hub/screen/executor.js` | `ScreenExecutor`（`prepare` 每 worker 一次、`execute`、`executeBatch`、`cancel`、`beginRun`、超时杀 worker、并发上限 8）、事件/状态/度量求值、bars 校验、issue 分类 | 纯模块，依赖 `contract.js`/`snapshot.js`；引擎通过注入的 adapter 使用；浏览器挂 `ScreenExecutor` |
| `hub/screen/browser.js` | **唯一**可触浏览器/网络/Vela 的模块：按需加载并校验 `/vela.bundle.js`、`BrowserWorker`（封装 `VelaLab.PineWorkerEngine`）、`createBrowserExecutor`、`defaultConcurrency` | 依赖上面 4 个模块；浏览器挂 `ScreenBrowser` |

加载方式（classic script，顺序固定）：`contract.js` → `fields.js` → `snapshot.js` → `executor.js` → `browser.js`（Node 用 `require` 同一顺序，`browser.js` 在 Node 仅作组合/默认值测试，不创建 worker）。

## 2. 字段目录（v1，`CATALOG_VERSION = "2026-12-22-s3"`）

- 11 个基础字段（`fieldId` 形如 `bar.close`）：`bar.open/high/low/close/volume/changePct/amplitudePct/volRatio20/atrPct14/rangePos20/ma20DistPct`。`status: "draft"` 表示**定义/公式/边界在 S3 已冻结可用，`defaultCondition` 阈值仍为草案待用户确认**；`scriptHash: null`、`parametersHash: null`、`supportedPeriods: "all"`。
- 4 个 confirmed 脚本事件列：`script:breaker-fvg#SIG_UNI_FORM`、`#SIG_UNI_TAP`、`#SIG_UNI_HIT`、`#SIG_UNI_FAIL`；`kind: "event"`、`allowedOps: ["is_true"]`、`defaultCondition: {op:"is_true", within:5}`、`minBars: 21`、`supportedPeriods: ["M15"]`、`scriptHash: 01c90444313367dd60b56b1cdefcf091c3d9cd03ee0c0e59525b0c15f32545ae`、`parametersHash: 553a9354679f964ea42a0546b91d5085becaa75d01f7caa38f363f4b491f0822`、`parameters: {pivLen:5,minSweep:0.1,fvgWait:5,minZone:0.15,maxWait:60,maxRun:120}`、`status: "confirmed"`。
- `v1Scope`: `singleScriptSourcePerRun: true`、`allowedScriptIds: ["breaker-fvg"]`、`deferredScriptIds: ["update-m1d","flux-charts"]`；`agpro-series` 不在 v1 目录。
- `CATALOG` 提供 `getField(id)`、`listFields({selectableOnly})`、`scriptFields(scriptId)`、`scriptFieldId(scriptId, outputKey)`。
- `discoverColumns(input, {scriptId?})`：接受 `getContext(['plots'])` 返回对象（`{plots:{key:[{time,value}]}}`）或 plots map；跳过 `__` 前缀；返回 `[{key,title,key,type,fieldId,kind,unit,registered,sample,last,minBars,bars,nonNull,nonZero}]`；`type` 为 `boolean|number|mixed|unknown`；**不读取渲染 model**；未登记列 `registered:false, fieldId:null`，不臆造定义。

## 3. 条件与运行请求校验

### 3.1 条件结构

条件 = `{field, op, value?, within?}`，一次 run 1–2 条（`MIN_CONDITIONS=1`、`MAX_CONDITIONS=2`），**独立求值、不短路**。

| kind | 允许 op | 约束 |
|---|---|---|
| `event` | 仅 `is_true` | **必须**整数 `within` 1–1000（按**已闭合 bar 根数**计；M15 下 5 根≈75 分钟）；**禁止** `value` |
| `state` | `eq,neq,gt,gte,lt,lte` | 必须有 `value`（`eq/neq` 可为布尔或有限数；数值比较 op 必须有限数）；禁止 `within` |
| `metric` | `eq,neq,gt,gte,lt,lte,between` | 必须有 `value`；`between` 为 `[min,max]` 两个有限数且 `min<=max`；其余有限数；禁止 `within` |

`eq/neq` 数值容差 `EQ_REL_TOL=1e-9`：`|a-b| <= 1e-9 * max(|a|,|b|)`。脚本字段还需 `timeframe` 在字段 `supportedPeriods` 内（当前仅 `M15`）；子集周期校验 `skipPeriod` 仅用于目录默认条件校验。

### 3.2 脚本来源与参数

- `scriptConfigs` 每 run 最多 1 条：`{scriptId, scriptHash, parameters, parametersHash}`。
- 使用 `script:<id>#<key>` 条件时，必须恰好有 1 条 `scriptConfig`，且 `scriptId` 一致、`scriptHash`/`parametersHash` 与该字段定义一致；仅基础字段的 run 必须传 `scriptConfigs: []`。
- `scriptConfig.parametersHash` 必须等于 `parametersHash(parameters)`；`prepare` 时 `scriptHash` 必须等于实际脚本文本 SHA-256。
- 参数以正式副本源码默认值固定并写入 `scriptConfigs`/快照/字段目录；S0 实测 `engine.execute` 的 `inputs` 不能覆盖已编译脚本 `input.*` 默认值，因此 S3 只透传 `inputs: parameters` 供记录，**不以 inputs 作为参数生效手段**。
- 两个不同脚本字段同时出现 → `multiple_script_sources`；`agpro-series`/其它 `scriptId` → `script_not_allowed`。

### 3.3 校验函数与错误码

`contract.js` 导出：`validateFieldCatalog(catalog)`、`validateCondition(condition, catalog, {timeframe?, skipPeriod?})`、`validateRunConditions({conditions, scriptConfigs, timeframe}, catalog, opts)`、`validateRunRequest(request, catalog, {startedAt})`；返回 `{ok, errors:[{code,path,message}]}`（`ok=false` 拒绝）。常用错误码：

`invalid_condition, unknown_condition_key, unknown_field, field_not_selectable, invalid_field_kind, op_not_allowed, within_required, invalid_within, within_forbidden, value_required, value_forbidden, invalid_value, invalid_between, field_period_unsupported, too_few_conditions, too_many_conditions, script_not_allowed, too_many_script_configs, invalid_script_config, unknown_script_config_key, script_config_mismatch, script_config_without_script_field, multiple_script_sources, script_hash_mismatch, parameters_hash_mismatch, invalid_script_hash, invalid_parameters, invalid_parameters_hash`；请求级：`missing_field, invalid_request, invalid_run_id, invalid_source, invalid_contract_type, invalid_fallback_reason, invalid_pool_version, invalid_timeframe, invalid_lookback, invalid_data_cutoff, invalid_engine_version, data_cutoff_after_started_at`。

运行请求必有字段：`runId, source("sina"), contractType(listed_month|main_continuous), fallbackReason(null|month_list_unavailable), poolVersion, timeframe, lookback(整数>=1), conditions, scriptConfigs, dataCutoff(Unix ms 整数>=0), engineVersion`；`listed_month → fallbackReason:null`、`main_continuous → fallbackReason:"month_list_unavailable"`；`dataCutoff <= startedAt`。`RunSnapshot` 额外要求 `startedAt,endedAt`（ms）。

### 3.4 条件去重

`conditionKey(cond)` = 规范化条件（`{field,op,within?|value?}`）的 RFC 8785 规范化 JSON；键顺序无关、`within`/`value` 不同则键不同。`dedupeConditions(list)` 保留首次出现项并返回 `{key,index,condition}`。执行器求值时同一去重键只计算一次、结果展开回每条条件（A/B 相同去重）。

## 4. 执行器（`ScreenExecutor`）

### 4.1 构造

```js
const ex = new ScreenExecutor({
  engines,            // 或引擎数组：每个 worker slot 一个 adapter（≤ maxConcurrency）
  engineFactory,      // 或工厂 (slot)=>adapter；与 concurrency 同用
  catalog,            // 必填，如 fields.CATALOG
  concurrency,        // 可选，worker 数（上限 maxConcurrency）
  maxConcurrency,     // 默认 8，硬上限 8
  timeoutMs,          // 单标的执行超时，默认 30000
  engineVersion,      // 默认 snapshot.CURRENT_ENGINE_VERSION
  sources,            // 可选 {"breaker-fvg": sourceText}，也可在 prepare 时传
});
```

引擎 adapter 契约：`prepare(source, key) -> Promise<prepared>`、`execute(prepared, {symbol, timeframe, bars, inputs}) -> Promise<{plots: {outputKey: [{time,value}]}, warnings?}>`、`terminate()`（杀掉 worker；下次使用须重建）、可选 `dispose()`。

### 4.2 `prepare`

```js
const prep = await ex.prepare({ scriptConfigs: [cfg], sources: { "breaker-fvg": source } });
// => { scripts: 1, workers: 8, prepareCalls: 8, preparedKey: "breaker-fvg:<scriptHash>:<parametersHash>" }
```

- 对每个 worker slot 只编译一次；同一 `preparedKey` 重复 `prepare` 不再调用引擎（增量 `prepareCalls=0`）；参数/脚本变化则重新编译每 slot。
- **prepare 代际守卫**：每个 slot 维护 `gen`；`_killSlot`（取消/超时/abort/runId 取代）递增 `gen` 并清空已准备句柄（`dispose` 同理）。`engine.prepare()` 挂起期间若 slot 被杀或 `_active` 改变，迟到 resolve 的句柄会被丢弃（不写入 `prepared`、不计入 `prepareCalls`），不会留下 stale handle；`BrowserWorker.prepare` 也做同样校验（终止后迟到句柄以 `CancelledError` 拒绝且不写 `_prepared`）。
- `scriptConfigs: []` 不做引擎工作、返回 `{scripts:0, workers:0, prepareCalls:0}`（并清空当前脚本绑定）。
- 拒绝（抛带 `code` 的 Error）：`invalid_request`、`script_not_allowed`、`parameters_hash_mismatch`、`source_missing`、`script_hash_mismatch`、`no_engine`；编译失败回滚 `_active` 并标记所有 slot 需重建。
- 未 `prepare`（或 `scriptConfigs` 与已准备不符）就调用含脚本字段的 `execute` → 抛 `script_not_prepared`。

### 4.3 `execute(params)`

参数：`{symbol, timeframe, conditions, bars, scriptConfigs?, lookback?, runId?, signal?, timeoutMs?}`；`bars` 为已闭合、时间**毫秒**的 bar 对象数组；`lookback` 取最后 N 根（正整数）；`signal` 为 `AbortSignal`；`runId` 需与 `beginRun` 当前值一致。返回：

```json
{
  "symbol": "SINA_AP2704",
  "status": "ok | issue",
  "matched": true,
  "conditions": [
    { "field": "script:breaker-fvg#SIG_UNI_FORM", "status": "matched | not_matched | issue",
      "value": 0, "evaluatedBar": {"time": 1797834600000, "close": 4992},
      "matchedBar": {"time": 1797214500000, "close": 4950}, "issue": {"code":"...","message":"...","retryable":false,"details":{}} }
  ],
  "issues": [ { "code": "...", "message": "...", "retryable": true, "details": {} } ],
  "barsCount": 600, "firstBarTime": 1792996200000, "lastBarTime": 1797834600000,
  "barsHash": "<sha256 hex of evaluated window>"
}
```

- `matched` **仅在 `status:"ok"` 时存在**（`conditions.every(matched)`）；任何 issue 时 `status:"issue"`、无 `matched` 键。
- 每条条件都有 `field/status/value/evaluatedBar`；`matchedBar` 仅事件命中时存在；`issue` 仅该条 issue 时存在；`issues` 汇总全部 issue（至少一条）。
- 抛错：请求非法（`invalid_request`/`script_not_prepared`/`script_config_mismatch` 等，带 `code`）；取消/被取代/过期 runId 抛 `CancelledError`（`name:"CancelledError", code:"cancelled"`，调用方**不得**记录结果）；`disposed`。

求值语义：

- `evaluatedBar` = 窗口最后一根已闭合 bar `{time, close}`。
- **事件**：对 `[n-within, n-1]` 内**每个被检查的值**先做类型校验，必须为布尔或有限数；任一值不是（`NaN`/`null`/`undefined`/`Infinity`/字符串等）→ 该条 `status:"issue"`、`issue.code:"data_error"`（`retryable:false`，`details:{index,time}`），**不转换为 false**，无 `matchedBar`。全部合法后在窗口内从后向前找最近一个“真值” bar（`=== true` 或有限数 `> 0`）→ 命中 `matched` 并返回 `matchedBar {time,close}`；否则 `not_matched` 且无 `matchedBar`。窗口之外（`i < n-within`）的值不检查、不算命中。
- **状态**：`eq/neq` 值可为布尔或有限数（数值按容差）；`gt/gte/lt/lte` 值必须有限数，否则 `data_error`。
- **度量**：值必须有限数，否则 `data_error`；`between` 含端点。
- **不短路（逐条件 issue）**：所有条件都独立求值；任一条 issue（含事件窗口坏值、缺列、plot 长度错、plot 时间不对齐、基础字段 `null` 等）不阻止另一条得到 `matched`/`not_matched` 的 `status`/`value`/`evaluatedBar`；有 issue 时整体 `status:"issue"`、`issues` 汇总全部条件 issue、**不写 `matched`**。
- **脚本 plot 取值与逐条件校验**：以 `plots[outputKey]` 取值（元素 `{time,value}` 或原始值），对该条件独立校验：
  - 列缺失 → 该条件 `issue` `missing_column`（`retryable:false`，`details:{missing:[outputKey]}`）；
  - 长度 ≠ 窗口 bar 数 → 该条件 `issue` `data_error`（`details:{columns:[{key,got,expected}]}`）；
  - 元素为 `{time,value}` 时 `time` 必须等于对应 bar 的 `time`（防御性对齐校验）→ 不对齐则该条件 `issue` `data_error`（`details:{column,index,plotTime,barTime}`）；
  - 上述均为**条件级 issue**（逐条件返回，不再做整 symbol 早退）；另一条条件仍 normal 求值。
- **symbol 级 issue（`conditions: []`）**：仅用于没有逐条件结果可言的失败——`invalid_bars`、`insufficient_bars`（在调引擎前判定，不执行脚本）、以及引擎执行失败 `eval_error`/`timeout`（引擎未返回 plots，所有脚本条件都无值）；这些情况 `conditions: []`、无 `matched`。`fetch_error` 预留给 S4 取 bars 失败。
- **短历史/空窗口在调用引擎前判定**：`minBars` = 条件所涉字段 `minBars` 最大值（基础字段默认 1）。`n==0` 或 `n<minBars` 直接返回 `insufficient_bars`：`conditions:[]`、`barsCount` 实际数（空为 0）、`firstBarTime/lastBarTime` 实际值（空为 `null`）、`barsHash:null`、`details:{required,available}`；**不执行脚本、不写 `matched`**。
- **bars 校验**：`time` 必须为 Unix 毫秒整数且 `>= BAR_TIME_MIN_MS (946684800000)`（防秒/毫秒混用）、严格升序唯一；OHLCV 有限；`volume>=0`；`low <= min(open,close) <= max(open,close) <= high`。不合法 → `invalid_bars`（`barsCount:0, firstBarTime:null, lastBarTime:null, barsHash:null, conditions:[], details:{index}`）；空数组属于 `insufficient_bars` 而非 `invalid_bars`。
- `lookback`：先截取最后 N 根作为评估窗口，再校验/计算 `barsHash`。
- 任一引擎执行抛错 → `eval_error`；超过 `timeoutMs` → 终止该 worker（`terminate`）并返回 `timeout`（后续请求该 slot 自动重新 `prepare`）。

### 4.4 取消、runId、批量

- `cancel(reason?)`：递增 epoch，拒绝所有排队请求，终止在途 worker；在途 `execute` 以 `CancelledError` 拒绝；迟到引擎结果被丢弃。
- `beginRun(runId)`：新 runId 与当前不同则取消旧的在途/排队工作并切换；之后用旧 `runId` 调用 `execute`/`executeBatch` 立即以 `CancelledError` 拒绝；同一 runId 不递增 epoch。第一次带 `runId` 的调用会绑定当前 runId（若尚未设置）。
- `executeBatch(targets, shared)`：`targets=[{symbol, bars, ...}]`，`shared={runId, timeframe, conditions, scriptConfigs, lookback?, timeoutMs?, signal?, onResult?}`。按 `concurrency` 有界调度（= worker 数，硬上限 8）；单目标异常/issue 转为 issue 结果不中断其它目标；结果按输入顺序返回，仅含已产生项；`onResult` 每个目标调用一次；取消/`signal.abort` 时停止调度、丢弃在途结果并返回 `{results:[], cancelled:true}`，取消后不再有任何 `onResult` 写入。`shared.conditions` 存在时先整体校验（非法抛 `invalid_request`，脚本条件未 `prepare` 抛 `script_not_prepared`）。
- `stats()`：`{workers, concurrency, prepareCalls, terminations, epoch, runId}`；`dispose()`：终止/释放全部 worker，之后 `prepare`/`execute` 抛 `disposed`。

### 4.5 调用样例（基础字段 + 脚本字段）

```js
await ex.prepare({ scriptConfigs: [cfg], sources: { "breaker-fvg": source } });
ex.beginRun("run-20261222-001");
const out = await ex.executeBatch(
  [{ symbol: "SINA_AP2704", bars: barsMs }, { symbol: "SINA_MA2703", bars: barsMs }],
  {
    runId: "run-20261222-001", timeframe: "M15",
    conditions: [
      { field: "script:breaker-fvg#SIG_UNI_FORM", op: "is_true", within: 5 },
      { field: "bar.close", op: "gt", value: 0 },
    ],
    scriptConfigs: [cfg],
    onResult: (r) => { /* 更新进度/结果表 */ },
  }
);
ex.dispose();
```

`barsMs` 必须由 S4 从 `/api/bars` 的秒值显式转换：`bars.map(b => ({...b, time: b.time * 1000}))`。

## 5. 基础字段公式（S3 冻结）

设 `n` 为窗口 bar 数，`i` 为 bar 下标（0 起），不可用值为 `null`（求值到该 bar 时成为 `data_error` issue）：

| fieldId | 公式 | minBars | null 边界 |
|---|---|---|---|
| `bar.open/high/low/close/volume` | 直接取值 | 1 | bars 校验保证有限；`volume>=0` |
| `bar.changePct` | `(close[i]/close[i-1]-1)*100` | 2 | `i=0` 或 `close[i-1]===0`/非有限 → null |
| `bar.amplitudePct` | `(high[i]-low[i])/close[i-1]*100` | 2 | 同上 |
| `bar.volRatio20` | `volume[i]/mean(volume[i-19..i])` | 20 | `i<19`、均值 0/非有限 → null |
| `bar.atrPct14` | Wilder ATR(14)：`TR[i]=max(H-L,|H-Cprev|,|L-Cprev|)`（`i>=1`，`TR[0]` 不可用）；`ATR[14]=mean(TR[1..14])`；`ATR[i]=(ATR[i-1]*13+TR[i])/14`；值 `ATR[i]/close[i]*100` | 15 | `i<14`、`close[i]===0` → null |
| `bar.rangePos20` | `(close[i]-min(low[i-19..i]))/(max(high[i-19..i])-min(low[i-19..i]))` | 20 | `i<19`、区间为 0 → null |
| `bar.ma20DistPct` | `(close[i]/mean(close[i-19..i])-1)*100` | 20 | `i<19`、均值 0/非有限 → null |

`baseFieldSeries(bars, fieldId)` 返回与 bars 等长数组（对齐 `null`）；`compareOp(op, actual, expected)`、`isEventTrue(value)` 为纯函数。11 个基础字段 `defaultCondition` 仍为草案（见 `fields.json`），待用户确认后再定稿。

## 6. 时间、哈希与引擎版本

- **时间单位**：bar `time` 一律 Unix **毫秒**整数。`/api/bars` 返回秒，S4 必须 `×1000`；图表路径已是毫秒。执行器对 `< BAR_TIME_MIN_MS` 的 time 直接判 `invalid_bars`。
- **RFC 8785 (JCS) 子集**：UTF-8 无空白、对象键按 UTF-16 code unit 递归排序、ECMAScript `Number::toString`（`-0→0`、`10.0→10`、`1e-7→1e-7`、`1e21→1e+21`），非有限数抛错，禁止 `undefined`。`canonicalJson(value)` 输出规范字符串。
- **SHA-256**：`sha256Hex(string|bytes)` 纯 JS 实现，小写 hex；`parametersHash(obj)=sha256(canonicalJson(obj))`（`{}` → `44136fa3…f8a`；breaker 参数 → `553a9354…f0822`）。
- **`barsHash(bars)`**：对评估窗口每根 bar 取 `[time,open,high,low,close,volume]`（time 毫秒整数、数值有限、-0 归 0）组成数组，`sha256(canonicalJson(tuples))`。输入对象或 6 元数组均可。空窗口/短历史/非法 bars 时结果 `barsHash:null`。
- 测试向量：`docs/screening/hash-vectors.json` 的 4 条（`bars-basic` → `cce5ff2f…f993`、`bars-number-edges` → `e60fa683…1a87`、`parameters-basic` → `ed651d45…7a4d`、`parameters-nested-unicode` → `65d5bd25…dcb8`）已在 `hub/tests/screening_contract.mjs` 全量复算（纯 JS 与 Node crypto 一致）；`vela.bundle.js` 磁盘 sha256 与常量一致。
- **`engineVersion`**：`vela-0.10.19/vela-pinets-0.3.5/pinets-0.13.1/bundle-b46138552d8c`（`engineVersionFor(bundleSha256, components)`；bundle sha256 `b46138552d8c1fcf78f28a02a0d2def993ea6fb531fe8dcf8e4b72c0823b9315`）。运行时一律以 `hub/screen/snapshot.js` 导出的 `snapshot.CURRENT_ENGINE_VERSION` / `snapshot.VELA_BUNDLE_SHA256` 为准。

## 7. 快照与 stale（S4/S5 共用）

`snapshot.js`：

- `SNAPSHOT_REQUIRED_FIELDS = [source, contractType, fallbackReason, poolVersion, timeframe, lookback, conditions, scriptConfigs, dataCutoff, engineVersion]`；`buildSnapshot(request, {startedAt, endedAt, exchanges?, poolAsOf?})` 生成冻结快照（结构无法通过校验时抛 `code:"invalid_snapshot"`；`exchanges` 排序后保存，`endedAt` 默认 `startedAt`）。
- `validateSnapshot(snapshot)` 额外校验 `startedAt/endedAt` 为非负整数 ms、`endedAt>=startedAt`、`dataCutoff<=startedAt`、`conditions` 1–2 条、`scriptConfigs` 至多 1 条。
- `STALE_FIELDS = [timeframe, exchanges, conditions, poolVersion, scriptConfigs, dataCutoff, lookback, engineVersion]`；`changedStaleFields(prev, next)` 返回变化字段名数组（canonicalJson 比较；一端缺失视为变化）；`isStale` 为布尔。
- **图表周期/当前标的不在快照字段内，也不在 `STALE_FIELDS` 中**：点击图表或切图表周期不触发 stale；改面板周期（`timeframe`）触发 stale。`poolVersion` 变化只提示 stale，不自动重跑（S4/S5 按用户确认仅在打开抽屉/手动刷新取 pool，不 10s 轮询）。
- S3 不改条件时已有结果行为（由 S4/S5 实现：改条件不清空已有结果、不自动重跑）。

## 8. 浏览器适配（`browser.js`）

宿主规则（`contract.md` §8，S0 结论）：**只有筛选功能打开时才加载 bundle/创建 worker；关闭筛选不加载、不建 worker、无筛选请求**；截图/图表路径不触发；绝不复用图表 worker。

- `loadVelaBundle({url="/vela.bundle.js", expectedSha256=VELA_BUNDLE_SHA256})`：若 `VelaLab.PineWorkerEngine` 已存在返回 `{loaded:false, already:true}`；否则 `fetch(url,{cache:"no-store"})` → 对文本 `sha256Hex` 校验（不符抛 `bundle_hash_mismatch`，不注入）→ 创建 `<script data-screen-vela="1" data-screen-vela-sha256="...">` 以内联文本追加到 `<head>`（classic 内联脚本同步执行，不依赖 `onload`）→ 校验 `VelaLab.PineWorkerEngine` 存在；失败抛 `bundle_load_failed`，**无静默回退**。
- `BrowserWorker`：每个 slot 一个独立 `VelaLab.PineWorkerEngine`（首次 `prepare` 才 `new`，基础字段 run 不建 worker）；`prepare(source,key)` 透传并带代际守卫（挂起期间 `terminate()` 递增 `_gen` 并清空 `_engine`，迟到句柄以 `CancelledError` 拒绝、不写入 `_prepared`）；`execute(prepared,{symbol,timeframe,bars,inputs})` 调 `engine.execute({prepared, market:{symbol, timeframe: pineTimeframe(timeframe)}, bars, inputs, mode:"static"}, {onModel(noop), onWarning, onError→eval_error, onDone→ await session.getContext(["plots"]) → session.stop()})`，返回 `{plots, warnings}`；只取 `plots`，不读渲染对象。`terminate()`：调用 `engine.terminate()` 杀 worker，挂起请求以 `code:"cancelled"` 拒绝，清空 `_prepared`/`_engine`，下次 `prepare` 重建。
- `defaultConcurrency()` = `navigator.hardwareConcurrency`（缺省 4）截断到 `1..8`；`createBrowserExecutor({loadBundle=true, bundle?, concurrency?, workers?, catalog?, engineVersion?, timeoutMs?, sources?})` 先加载校验 bundle（可 `loadBundle:false` 跳过用于组合测试），再建 `concurrency`（≤8）个 `BrowserWorker` 并返回 `ScreenExecutor`。
- 启动/关闭生命周期（给 S5）：打开筛选抽屉 → `createBrowserExecutor`（加载校验 bundle、建 worker）；关闭抽屉/离开页面 → `ex.dispose()`（杀掉全部 worker；已加载 bundle 的全局 `VelaLab` 可保留，不主动卸载；不保留后台轮询）。bundle 加载失败时展示明确错误并禁用筛选执行，不假装成功、不回退到其它引擎。

## 9. issue / 错误码

issue 结构：`{code, message, retryable, details?}`（`issues` 数组与条件级 `issue` 同构）。

| code | retryable | 触发 |
|---|---|---|
| `fetch_error` | true | 预留给 S4 取 bars 失败（S3 不产生） |
| `insufficient_bars` | true | 空窗口或可用 bar 数 `< minBars`（`conditions:[]`、`barsHash:null`、无 `matched`、不执行脚本） |
| `eval_error` | true | 引擎 `execute` 抛错/编译后运行错误（`barsHash` 保留） |
| `timeout` | true | 单标的执行超过 `timeoutMs`（终止 worker，之后该 slot 重建） |
| `cancelled` | true | 取消/取代/过期 runId（运行器以 `CancelledError` 识别，不记录为结果） |
| `missing_column` | false | **条件级** issue：脚本输出缺少该条件引用的 plot 列（`details.missing`）；另一条条件仍求值；`issues` 每条 issue 条件各一项 |
| `data_error` | false | **条件级** issue（另一条仍求值）：事件 `within` 窗口内任一被检查值非布尔/非有限数（`details:{index,time}`）、plot 长度≠bar 数（`details.columns`）、plot `{time,value}` 与 bar 时间不对齐（`details:{column,index,plotTime,barTime}`）、评估 bar 事件/状态/度量值类型不符、`between`/比较异常、基础字段 null（时间/区间均值/收盘为 0 等） |
| `invalid_bars` | false | bars 非法（空数组除外的校验失败；`details.index`） |

（`validateRunConditions` 的请求校验错误以抛错 `code:"invalid_request"` 或 `script_not_prepared` 等返回，不是 issue。）

## 10. 给 S4 / S5 的注意点

- **S4**：校验完整 run request 用 `validateRunRequest`；快照用 `buildSnapshot`（含 S3 的 `dataCutoff/engineVersion`）；每 run `beginRun(runId)`；`/api/bars` 秒→毫秒 `×1000` 后再传执行器；单脚本来源传 `scriptConfigs`，仅基础字段传 `[]`；`executeBatch` 的 `onResult` 更新结果/进度；`CancelledError` 不写入结果；`retryable` 可用于区分可重试 issue；同标的 A/B 共用 bars、同条件去重；S3 已做 per-symbol 校验与错误隔离；S4 负责 `/api/bars`、`closed=1`、`to=dataCutoff`、stale 判定（用 `changedStaleFields`）、前向日志。不轮询 pool。
- **S5**：抽屉打开才 `createBrowserExecutor`，关闭 `dispose`；筛选周期用 9 开放周期（N 日/N 周隐藏）；脚本条件仅 `breaker-fvg` 列（`M15` 以外周期会被校验拒绝）；字段选择/默认条件取自 `fields.CATALOG`，基础字段 `defaultCondition` 仍为草案需按已确认口径展示；脚本字段叠加必须用 `scriptHash`/`parametersHash` 一致的正式副本，否则提示无法逐值复现；结果显示每条件 `value/matchedBar/evaluatedBar/status`；stale 提示不自动重跑；取消时丢弃 `CancelledError` 结果。
- 未实现（等确认）：`fetchSeries`/HTF；`agpro-series` 目录；基础字段默认阈值定稿。

## 11. 测试与证据

- `node hub/tests/screening_contract.mjs`：字段目录校验/拒绝路径、条件与运行请求校验、哈希 4 向量、`barsHash` 对象/数组形式、基础字段公式与边界（最后 3 根与独立参考 ≤1e-9、全部可用 bar 一致）、`discoverColumns`、快照/8 个 stale 触发项/图表切换不 stale。
- `node hub/tests/screening_executor.mjs`（128 个检查点）：mock 引擎（prepare 每 slot 一次/幂等/哈希校验、事件 within 边界与 matchedBar/evaluatedBar、状态/度量语义、A/B 不短路、去重、缺列/长度错/data_error/eval_error/timeout 及重建、空窗口/短历史/非法 bars、lookback、最后 3 根与独立参考 ≤1e-9、取消/abort/迟到结果、runId 作废、批量单目标隔离与顺序、并发上限 8/显式 2/engineFactory 截断、browser 工厂组合）。G3 复审补充（§4.2/§4.3）：事件 `within` 窗口坏值（`NaN`/`null`/`undefined`/`Infinity`）分别位于窗口起点/中间/评估 bar、两种条件顺序下均为条件级 `data_error` 且另一条仍求值，窗口外坏值不检查；`missing_column`/plot 长度错/plot 时间不对齐按条件返回 issue 且另一条条件照常求值（两条件顺序都测）；executor 与 `BrowserWorker` 的 prepare 代际守卫（终止/取消后迟到 prepare 句柄丢弃、下一次重新 prepare 成功而非 `eval_error`）。
- 真实浏览器 Worker 冒烟（`.verify-1221/s3/browser_smoke.py`）：隔离静态服务器 8797 + 独立 headless Chrome 158 CDP 9333（不碰用户 8770/9222/runtime-data）；页面先验证错误 bundle hash 被拒且未注入，再经 `browser.js` 加载并校验 `vela.bundle.js`；2 个真实 confirmed 列 `SIG_UNI_FORM`/`SIG_UNI_HIT` 在 2 个真实标的（AP2704、MA2703）600 根 M15（秒×1000）上 `within=5` 与 `within=600` 两轮，`prepare` 仅 2 次（2 worker）且幂等，结果与 Node `PineEngine` 参考（`.verify-1221/s3/node_reference.mjs`）逐字段 0 差异（plot 时间对齐校验启用后重跑仍 0 差异，耗时 1220ms）；证据 `browser_smoke.json`、`browser_smoke.png`、`node_reference.json`、`screening_contract.log`、`screening_executor.log`、`screen_probe_fixture_regression.log`、G3 复审探针输出。
