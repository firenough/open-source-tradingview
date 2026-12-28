# Screen S4 运行器与事件接口文档（2026-12-22）

> **v1.1 增量（2026-12-27）**：`startRun` 接受可选 `logic: and|or`（缺省 and；OR 会进入 snapshot/run record，并触发 stale）；HTF `fetchSeries` 由 runner 按同标的、同 dataCutoff、`closed=1` 通过 `/api/bars` 取 H4/D1（150m/720m 不在开放周期，返回 []）。详见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)。

> 所属阶段：S4 / G4（运行器与事件）。适用对象：S5（UI/图表联动，订阅事件与调用 run）、S6（前向日志服务端与样例对齐）、G4 验收。  
> 依据：`docs/screening/contract.md` §4/§5/§7、`contract.schema.json`（`runEvent`/`runRequest`/`runResult`）、`forward-log.schema.json`、`docs/screening/S3_executor_api.md`、`docs/screening/S1_api.md`、`筛选面板子任务交接说明_v2.md` §S4。  
> 本文中标注「**S4 自定**」的条目是 S3/契约未细化、由本阶段实现并需 G4 确认的语义（分类、日志信封、取消原因、trigger direction 等），已同步写入 `contract.json` 的 `s4Progress.decisions`。

## 1. 模块与加载

| 文件 | 职责 | 约束 |
|---|---|---|
| `hub/screen/events.js` | 7 类事件枚举、`makeEvent`/`validateEvent`、同步 `EventBus`（`subscribe`/`on`/`emit`/`listenerCount`/`clear`） | **纯模块**：无 DOM/网络/引擎引用、无依赖；Node `require` 返回对象，浏览器挂 `ScreenEvents` |
| `hub/screen/runner.js` | `ScreenRunner`：pool → `/api/bars`（重试/缓存/秒→毫秒）→ S3 执行器 → 结果/issue；进度、取消、runId 隔离、stale、成本校验、前向日志客户端 | **纯模块**：无 DOM/Vela/引擎 import；网络只经注入的 `fetch`（默认 `globalThis.fetch`）；Node `require`，浏览器挂 `ScreenRunner` |

加载顺序（浏览器 classic script，固定）：

```text
contract.js → fields.js → snapshot.js → executor.js → browser.js → events.js → runner.js
```

依赖：`runner.js` 依赖 `contract.js`、`fields.js`（默认目录）、`snapshot.js`、`events.js`；执行器通过 `options.executor` 注入（S3 `ScreenExecutor` 或兼容对象：`beginRun(runId)`（可选）、`prepare({scriptConfigs, sources})`（Promise）、`execute(params)`（Promise）、`cancel(reason)`（可选））。Node 下 `require("hub/screen/runner.js")` 自动加载上述 4 个依赖；浏览器需先挂好全局。

## 2. 构造：`new ScreenRunner(options)`

| 选项 | 默认 | 说明 / 校验 |
|---|---|---|
| `executor` | 必填 | S3 执行器；缺失抛 `invalid_request` |
| `catalog` | `ScreenFields.CATALOG` | 传给 `contract.validateRunConditions/validateRunRequest` |
| `events` | `new EventBus()` | 可注入共享总线 |
| `baseUrl` | `""` | 拼接相对路径；`poolPath`/`barsPath`/`logUrl` 也可是绝对 `http(s)://` URL |
| `fetch` | `globalThis.fetch` | 注入的 fetch 实现；无可用 fetch 时 `loadPool`/非空 run 抛 `fetch_unavailable` |
| `now` | `() => Date.now()` | 时钟（Unix ms）；用于 `at`/`startedAt` 默认/`endedAt`/`loggedAt`；生成的事件 `at` 单调不减 |
| `poolPath` / `barsPath` / `logUrl` | `/api/screening/pool`、`/api/bars`、`/api/screening/log` | 路径 |
| `retries` | `1` | 整数 `0..3`；bars 最多尝试 `1 + retries` 次 |
| `retryDelayMs` | `100` | 有限数 `>= 0`；第 `attempt` 次失败后等待 `retryDelayMs * attempt`（可被取消打断） |
| `fetchConcurrency` | 跟随运行时（非固定 6） | 可选覆盖/限流，整数 `1..8`。缺省依次取 `executor.concurrency`（S3 真实 worker 数；参考机 8）→ `navigator.hardwareConcurrency`（可用逻辑核）→ `8`，再 clamp 到 `1..8`（`resolveFetchConcurrency`）。runner 启动 `min(fetchConcurrency, total)` 个目标循环；实际引擎并行仍受执行器 worker 池上限约束。8 核/8 worker 默认即 8 个目标在飞；显式传 `fetchConcurrency` 可降低限流（或最多调到 8） |
| `maxTargets` | `2000` | 正整数；去重展开后目标数超过即 `invalid_request`（成本限制，不发请求） |
| `timeoutMs` | `undefined` | 单标的执行超时；提供时须为有限正数；缺省走 S3 执行器默认（30000ms） |
| `logging` | `true` | `false` 时不发日志 POST，`log` 立即 resolve `{status:"skipped", reason:"disabled"}` |
| `logTimeoutMs` | `10000` | 有限数 `>= 0`；`0` 不设超时；超时后 abort 并记录 `failed` |
| `sources` | `null` | 默认脚本源码 map，传给 `executor.prepare({scriptConfigs, sources})`；可被 `startRun({sources})` 覆盖 |

构造期只做选项校验，不发任何网络请求、不建 worker、不加载 Vela bundle（功能关闭零副作用由 S5 保证：不调用 `loadPool`/`startRun` 即可）。所有校验错误为带 `code` 的 `Error`。

导出：`ScreenRunner`、`EXCHANGES`、`SOURCE="sina"`、`SINA_LOOKBACK_CAP=1023`、`MAX_RETRIES=3`、`MAX_FETCH_CONCURRENCY=8`、`DEFAULT_RETRIES=1`、`DEFAULT_RETRY_DELAY_MS=100`、`DEFAULT_FETCH_CONCURRENCY=8`（仅在拿不到 `executor.concurrency` 与 `navigator.hardwareConcurrency` 时的最后兜底）、`DEFAULT_MAX_TARGETS=2000`、`DEFAULT_LOG_TIMEOUT_MS=10000`、`LOG_SCHEMA_VERSION="screen-forward-log-v1"`、`TRIGGER_DIRECTION="unknown"`、`TRIGGER_DIRECTION_RULE="event_direction_not_exported_v1"`，以及纯函数 `validatePool`、`normalizeExchanges`、`expandTargets`、`resolveFetchConcurrency`、`barsUrl`、`barsFromApi`、`classifyRow`、`buildForwardLogPayload`。

**并发口径**：`executor.concurrency` 是 S3 实际 worker 数（`createBrowserExecutor` 按可用逻辑核、上限 8 创建）；runner 的 `fetchConcurrency` 是同时在飞的目标数上限。缺省令两者一致（8 核参考机均为 8），所以不会出现“建了 8 个 worker 却只有 6 个目标在飞”；显式 `fetchConcurrency` 低于 worker 数时等价于限流。

## 3. 读取池：`runner.loadPool({contractType?})`

- `GET {baseUrl}/api/screening/pool`（`headers:{Accept:"application/json"}`, `cache:"no-store"`）；传 `contractType` 时加 `?contractType=listed_month|main_continuous`。**只在打开抽屉/手动刷新/池配置重载时调用，runner 自身不轮询**。
- 响应必须是 S1 pool 对象：`source:"sina"`；`contractType ∈ listed_month|main_continuous`；`listed_month → fallbackReason:null`；`main_continuous → fallbackReason:"month_list_unavailable"`；`poolVersion` 非空字符串；`asOf`（若存在）非负整数；`instruments[]` 每项须有非空 `symbol`/`code`、合法 `exchange`（`SHFE,INE,DCE,CZCE,CFFEX,GFEX`），`status` 若存在须为 `active`。
- 成功返回校验后的 pool 对象本身（不缓存、不改写）。失败错误码：非 2xx → 409 映射 `pool_unavailable`，其余 `pool_fetch_failed`（消息含服务端 `error`）；网络异常/坏 JSON/结构非法 → `pool_fetch_failed`；`contractType` 非法 → `invalid_request`；无 fetch → `fetch_unavailable`。

## 4. 启动 run：`runner.startRun(config)`

同步校验配置并返回句柄：`{runId, done: Promise<RunResult>, log: Promise<LogState>, cancel(reason?): boolean}`。

### 4.1 `config`

| 字段 | 必填 | 说明 |
|---|---|---|
| `pool` | 是 | S1 pool 对象（已通过 `loadPool` 或由 S5 传入）；每次 run 固定，不混池 |
| `exchanges` | 是 | 非空交易所数组，元素须在 6 交易所枚举；去重并**按字母排序**后进入快照 |
| `timeframe` | 是 | **面板统一周期**，须为 9 个开放周期之一（`M1,M5,M15,M30,H1,H4,D1,W1,MO1`）；`D2` 等拒绝 |
| `lookback` | 是 | 整数 `1..1023`（SINA 单标的成本上限）；同时作为 `/api/bars?limit=` 与执行器 `lookback` |
| `conditions` | 是 | 1–2 条条件；按 S3 `contract.validateRunConditions` 校验（脚本字段须提供 `scriptConfigs` 且周期受支持等） |
| `scriptConfigs` | 否 | 默认 `[]`；`[{scriptId,scriptHash,parameters,parametersHash}]`，v1 最多 1 个来源 |
| `sources` | 否 | 本次 run 的脚本源码 map（`{[scriptId]: sourceText}`），交给执行器 `prepare` |
| `dataCutoff` | 否 | 默认 `startedAt`；须为非负整数且 `<= startedAt`（S3 `validateRunRequest` 强制）；原样进 `/api/bars?to=` 与快照 |
| `startedAt` | 否 | 默认 `now()` 取整；非负整数 |
| `engineVersion` | 否 | 默认 `snapshot.CURRENT_ENGINE_VERSION` |
| `runId` | 否 | 默认生成 `run-YYYYMMDD-HHMMSS-NNN`（UTC 时间戳 + 每 runner 递增序号，3 位补零）；显式传入须为非空字符串 |
| `confirmFallback` | 见右 | **S4 自定**：`pool.contractType==="main_continuous"` 或 `pool.fallbackReason==="month_list_unavailable"` 时必须显式 `confirmFallback:true`，否则拒绝 `fallback_not_confirmed`（不改变主连池语义，只是强制用户确认回退） |
| `timeoutMs` | 否 | 覆盖 runner 默认单标的超时（有限正数） |
| `signal` | 否 | `AbortSignal`；abort 时以原因 `"aborted"` 取消本 run；开始前已 aborted 则直接取消、不发 fetch |

校验全部在**触碰当前运行中的 run 之前**完成：无效的 `startRun` 抛错且**不会**取消在运行 run。配置错误统一 `code:"invalid_request"`（`errors` 数组为契约校验明细），回退未确认 `fallback_not_confirmed`，无 fetch 且目标非空 `fetch_unavailable`。

### 4.2 目标展开与去重（`expandTargets(pool, exchanges)`）

按 `exchanges` 过滤 `pool.instruments`，按 `symbol` 去重（保留首次出现），按 `symbol` 字典序排序，得到 `{symbol, code, exchange, instrument}`；`total = targets.length`。`total === 0`（所选交易所无标的）是合法 run：`run.started`(total 0) → `run.done` 零计数，不发 bars。

### 4.3 生命周期与取代

1. 校验通过后，若当前有未结束 run → 立即以原因 `"superseded"` 取消它（旧句柄 `done` resolve `cancelled`，旧事件全部先于新 `run.started` 发出）。
2. 同步发出 `run.started`（`seq=1`），随后异步执行 `_run`：`executor.beginRun(runId)` → `executor.prepare({scriptConfigs, sources})` → 启动 `min(fetchConcurrency, total)` 个目标循环按目标顺序领取任务（`fetchConcurrency` 缺省等于 `executor.concurrency`，否则可用逻辑核，clamp 1..8，见 §2 并发口径）→ 每个目标：取 bars（同 symbol 共用）→ `executor.execute(...)` → 分类计数并发事件 → 全部完成判定终态。
3. 句柄 `done` resolve 最终 `RunResult`；`log` resolve 前向日志状态（见 §9）。
4. `runner.cancel(reason?)` 取消当前 run（返回布尔）；`runner.dispose()` 取消当前 run（原因 `"disposed"`）并清空事件订阅，之后 `startRun` 抛 `disposed`。
5. `runner.currentRunId`（无活动 run 为 `null`）、`runner.isRunning()`。

## 5. 事件契约

来源：`events.js`；事件类型 7 种：`run.started, run.progress, symbol.done, symbol.issue, run.done, run.error, run.cancelled`；终态 3 种：`run.done, run.error, run.cancelled`。每条事件必有 `type, runId, seq（整数>=1，单调递增，仅本 run 内）, at（Unix ms，单调不减）`，`seq` 由 runner 每 run 独立分配（从 1 开始）。事件通过注入总线同步派发，每个订阅者收到**深拷贝**（顶层及其嵌套 `counts`/`result`/`snapshot`/`conditions` 均为独立副本；任一订阅者修改嵌套字段不会影响 runner 内部状态、最终结果/`lastResult`/`lastSnapshot` 或其他订阅者），订阅者抛错被吞掉不影响 run。

**S4 自定**（`runEvent` schema `additionalProperties:true`，下列负载字段为 runner 实际附带字段；`validateEvent` 只强制 `type/runId/seq/at`）：

| type | 触发时机 | 附带字段 |
|---|---|---|
| `run.started` | `startRun` 同步、`seq=1` | `status:"running"`, `total`, `counts{total,processed:0,succeeded:0,skipped:0,failed:0}`, `snapshot`（初始快照，`endedAt` 暂等于 `startedAt`） |
| `symbol.done` | 某目标 `status:"ok"` 提交计数后 | `symbol`, `matched`(boolean), `total`, `processed`, `counts`, `result`(结果行) |
| `symbol.issue` | 某目标 `status:"issue"` 提交计数后 | `symbol`, `issue`(首个 issue), `issues`(全部), `total`, `processed`, `counts`, `result`(结果行) |
| `run.progress` | 每个 `symbol.done`/`symbol.issue` 之后紧接发出 | `symbol`, `total`, `processed`, `counts`, `result` |
| `run.done` | 正常完成（含部分失败、全 skipped、零目标） | `status:"done"`, `counts`, `snapshot`(最终), `result` |
| `run.error` | 全部目标失败或 run 级致命错误 | `status:"error"`, `counts`, `snapshot`, `result`, `issue{code:"eval_error", message, retryable, details?}`, `error{code, message, stage?, byCode?}` |
| `run.cancelled` | 用户取消/信号/superseded/disposed/执行器取消 | `status:"cancelled"`, `reason`, `remaining`, `counts`, `snapshot`, `result` |

规则：

- 每个目标恰好产生一对 `symbol.done|symbol.issue` + `run.progress`（取消时未提交的目标不产生）；**无事件在终态之后发出**；取消后迟到的 fetch/引擎结果被丢弃。
- 进度守恒：每条 `run.progress`/`symbol.*` 的 `counts` 满足 `processed === succeeded + skipped + failed` 且 `processed` 单调不减；`run.done` 时 `processed === total` 且 `counts` 与 `result.counts` 相同；`run.started.counts.total === total`。
- 事件只属于其 `runId`；旧 run 的迟到结果不会产生任何事件（`seq` 也只在各自 run 内递增，不同 run 的 `seq` 可重复）。
- 终态只出现一次。`run.error` 的两种来源：① `failed === total && total > 0`（全部目标 failed）→ `error.code="all_failed"`、`error.byCode` 统计各 issue code 次数、`issue.retryable=true`、`details:{failedByCode}`；② `beginRun`/`prepare` 抛错 → `error.code=e.code||"error"`、`error.stage="begin_run_failed"|"prepare_failed"`、`issue.details:{stage,cause}`。
- **S4 自定计数分类（`classifyRow`）**：
  - `succeeded`：结果行 `status === "ok"`；
  - `skipped`：`status === "issue"` 且 `issues.length > 0` 且**全部** issue 的 `code === "insufficient_bars"`（短历史/空窗口，S3 未执行脚本、`conditions:[]`）；
  - `failed`：其余 `issue`（`fetch_error`、`invalid_bars`、`eval_error`、`timeout`、`missing_column`、`data_error` 等，含条件级 issue 使整体为 issue 的行）。
  - 因此「全部失败 → `run.error`」精确指 `total > 0 && failed === total`；全部 `insufficient_bars` 是 `skipped === total`，终态仍为 `run.done`（不得记 failed，也不得记 matched）。
- **S4 自定取消原因**：`handle.cancel(reason)` 传入的非空字符串或 `"cancelled"`；`config.signal` abort → `"aborted"`；被新 `startRun` 取代 → `"superseded"`；`dispose()` → `"disposed"`；执行器抛 `CancelledError`（非本 run 主动取消）→ `"executor_cancelled"`。`run.cancelled.remaining = max(0, total - processed)`。

## 6. 结果对象（`handle.done`）

```js
{
  runId: string,
  status: "done" | "error" | "cancelled",
  counts: { total, processed, succeeded, skipped, failed },
  results: Row[],      // 已提交目标，按目标顺序（symbol 字典序）；取消时仅已完成项
  snapshot: Snapshot   // 最终快照（endedAt = max(startedAt, now())）
}
```

- 守恒：`done` 时 `processed === total === succeeded + skipped + failed`；`error` 时同（全部失败）；`cancelled` 时 `processed <= total`，未处理数 = `total - processed` = `run.cancelled.remaining`。
- **结果行**（`finalizeRow` 规范化，仅保留契约键）：
  - 公共：`{symbol, status:"ok"|"issue", conditions:[], issues:[], barsCount, firstBarTime, lastBarTime, barsHash}`；
  - `ok` 行额外有 `matched: boolean`；`issue` 行**无** `matched` 键；
  - `conditions[]` 为 S3 逐条件结果（`status`/`value`/`evaluatedBar`/`matchedBar` 等；事件列命中带 `matchedBar`，度量条件带 `evaluatedBar`）；`missing_column`/`data_error` 为条件级 issue 时另一条条件仍求值（整体 `issue`、`conditions` 仍 2 条、`issues` 汇总）；symbol 级 issue（`invalid_bars/insufficient_bars/eval_error/timeout/fetch_error`）时 `conditions:[]`；
  - `issues[]` 至少一个；`barsCount/firstBarTime/lastBarTime/barsHash` 缺省/null 安全；`barsHash` 为 64 位小写 hex 或 `null`。
- **快照字段**（`snapshot.buildSnapshot`，S3 冻结）：`source, contractType, fallbackReason, poolVersion, timeframe, lookback, conditions, scriptConfigs, dataCutoff, engineVersion, exchanges（排序去重）, startedAt, endedAt, poolAsOf(pool.asOf), catalogVersion` 等（详见 `S3_executor_api.md` §7；`validateSnapshot` 可校验）。
- 运行器不修改结果/快照字段语义；`lastResult()`/`lastSnapshot()` 返回冻结结果的深拷贝（`null` 表示尚无完成/取消的 run）。

## 7. `/api/bars` 请求、秒→毫秒、缓存与重试

- URL（`barsUrl`）：`GET {baseUrl}/api/bars?source=sina&symbol=<SINA_xxx>&tf=<面板周期>&limit=<lookback>&to=<dataCutoff>&now=<dataCutoff>&closed=1`（`now` 与 `to` 同为本次 run 的 `dataCutoff` 闭合判定时钟，URL 编码；G5-3 修复，原“不带 now”会导致 H4/D1/W1/MO1 按服务器处理时刻误判闭合）；`symbol` URL 编码。`tf` 用面板统一周期（非 chart 周期），不因子图/图表周期变化而变。
- 请求头 `Accept: application/json`、`cache:"no-store"`、`signal = run AbortController.signal`。
- 超时/重试（`_fetchBarsWithRetry`）：最多 `1+retries` 次；可重试：HTTP `408/429/5xx`、网络异常、非 JSON 响应、`200` 非数组响应；不可重试：其它 `4xx`（含 400）。重试间 `retryDelayMs * attempt` 延迟（可被取消打断）；重试**不**产生额外计数/事件/结果行。
- 响应解析（`barsFromApi`）：必须为数组；每根映射 `{time, open, high, low, close, volume}`；**`time` 为 Unix 秒，显式 `×1000` 转毫秒**；非有限数值 `time` 变 `NaN`，交由 S3 判 `invalid_bars`（symbol 级 issue），不做单位猜测或修正。
- 失败行：`status:"issue"`, `conditions:[]`, `issues[0] = {code:"fetch_error", message, retryable, details:{attempts, httpStatus}}`；`attempts` 为实际尝试次数；`httpStatus` 在**收到 HTTP 响应**时为最后一次的实际状态码（含 HTTP 200 但 body 坏 JSON / 非数组 → `200`），仅在**网络异常/无 HTTP 响应**时为 `null`；`retryable` 反映最后失败是否属可重试类别（`400` → `false`）；`barsCount:0, firstBarTime:null, lastBarTime:null, barsHash:null`；无 `matched`。
- 缓存（运行内）：每个 run 新建 `Map<symbol, Promise>`；同 symbol 共享同一次在途 bars（去重后的重复池条目已先去重）；**不跨 run 缓存**。同一结果的 A/B 条件在**一次** `executor.execute` 内评估（条件完全相同由 S3 去重，只求值一次），因此同标的 A/B 共用 bars 且只执行一次。`executor.execute` 入参：`{symbol, timeframe, conditions, scriptConfigs, bars(ms), lookback, runId, signal, timeoutMs?}`；`runId` 与 `beginRun` 一致（S3 对过期/取消 runId 抛 `CancelledError`）。
- 执行器异常隔离：单目标 `execute` 抛普通错误 → 该目标 `status:"issue"`、`issues[0] = {code:"eval_error", message, retryable:false, details?{cause}}`（若异常带 `code` 则进 `details.cause`）；`CancelledError` 向上触发 run 取消（原因 `"executor_cancelled"`）；不中断其它目标。

## 8. 取消

- `handle.cancel(reason?)` / `runner.cancel(reason?)` / `AbortSignal` / 新 `startRun` / `dispose()`：同步置 settled → `controller.abort()`（中断在途 fetch）→ 调 `executor.cancel(reason)`（终止 worker，S3 下次 `prepare`/`execute` 重建）→ 冻结当前已完成结果（`status:"cancelled"`）→ 发 `run.cancelled` → 立即 resolve `done`（同步完成后 <1ms 级；验收断言 <1000ms）与 `log`（`{status:"skipped", reason:"run_cancelled"}`）。
- 之后到达的 fetch 响应/引擎结果全部丢弃：不再调用 `_commitResult`、不发任何事件、不改 `lastResult`、不触发日志 POST。
- 取消后再次 `cancel` 返回 `false`；`currentRunId` 为 `null`；新 run 正常重建 worker 并成功。
- 取消不影响被取消 run 之前已发出的历史事件/结果；旧 `runId` 的事件永不进入新 run 的统计或污染其 `seq`。

## 9. 前向日志客户端（给 S6）

`run.done` 发出后立即启动一次日志 POST（`run.error`/取消不发）：

- `POST {baseUrl}/api/screening/log`，`Content-Type: application/json`、`Accept: application/json`、body 为 `JSON.stringify(payload)`；受 `logTimeoutMs` 超时控制（超时 abort fetch 并记 `failed`，`error:"log request timed out after N ms"`、`timedOut:true`）。
- **S4 自定 payload 信封**（S6 服务端尚未实现，按此对齐；待 G4/S6 确认）：

```json
{
  "schemaVersion": "screen-forward-log-v1",
  "runId": "run-20261222-140300-001",
  "records": [ { "kind": "run", ... }, { "kind": "trigger", ... } ]
}
```

  - `records[0]` 恒为 `kind:"run"`（run 记录）；随后每个 trigger 一条 `kind:"trigger"`。记录字段与 `docs/screening/forward-log.schema.json` 一致（`additionalProperties:false`，逐键已由单测校验）。样例：`docs/screening/fixtures/runner_forward_log_payload_sample.json`（由真实 `ScreenRunner` + S3 fixture bars + mock 引擎生成，2 目标：AP2704 命中 1 条事件列、MA2703 未命中 → run + 1 trigger）。
  - `run` 记录：`schemaVersion, kind:"run", runId, loggedAt, source, contractType, fallbackReason, poolVersion, exchanges（所选交易所，去重并按字母排序，非空；零目标 run 仍保留所选交易所）, poolActiveTotal（pool 内 active 标的数，按 symbol 去重，未经交易所筛选）, timeframe, lookback, conditions(normalized), scriptConfigs[{scriptId,scriptHash,parameters,parametersHash}], engineVersion, dataCutoff, startedAt, endedAt, counts, targetBars, denominator{scanned, passed, pendingOutcomes}`。**G4-1 扩展（2026-12-22）**：`targetBars` 为 `[{symbol, barsCount, firstBarTime, lastBarTime, barsHash}]`，按 `results` 顺序覆盖**每一个已完成目标行**（ok / 跳过 / 失败均含，按 symbol 对应；`barsHash` 为 64 位小写 hex，或该行没有可评估 bar 窗口时 `null`，如 `fetch_error`/`invalid_bars`/`insufficient_bars`；`firstBarTime`/`lastBarTime` 同行为准，无则 `null`）。`counts.total` 是经所选交易所过滤并按 symbol 去重后的目标总数（`0 <= counts.total <= poolActiveTotal`；零目标时 `total=0`、`targetBars=[]`，而 `poolActiveTotal` 仍为池内 active 标的数）。**版本处理**：在 `screen-forward-log-v1` 内增补这三个必填字段（S6 服务端/存储尚未实现、无存量日志，故不升版本号；S0 `fixtures/forward_log_sample.json` 已同步，S6 按扩展后的 schema 实现）。**S4 自定分母**：`denominator.scanned = counts.processed`（done 时等于 total）、`passed = results 中 status==="ok" && matched===true 的行数`、`pendingOutcomes = trigger 条数`（每 trigger 的 T+N 结果由 S6 后续追加为 `kind:"outcome"`，pending 不进完成样本分母）；零目标 run 合法（`exchanges` 保留所选、`targetBars=[]`、计数/分母全 0）。
  - `trigger` 记录：仅对 `status:"ok" && matched===true` 的命中行生成；该行每个 `status==="matched"` 且带 `matchedBar` 的条件各生成一条（条件为度量时 S3 不产出 `matchedBar`，故只有事件列产生 trigger）；字段 `schemaVersion, kind:"trigger", triggerId, runId, loggedAt, symbol, code, exchange, field, condition(normalized), matchedBar{time,close}, evaluatedBar{time,close}, triggerPrice=matchedBar.close, direction:"unknown", directionRule:"event_direction_not_exported_v1", barsHash=row.barsHash`。
  - `triggerId = runId + ":" + symbol + ":" + field + ":" + matchedBar.time`；同一 payload 内按 `triggerId` 去重（重复条件只产生一条 trigger）。**S4 自定**：v1 事件列只输出 1/0，不导出方向，`direction` 固定 `"unknown"`，`directionRule="event_direction_not_exported_v1"`；`triggerPrice` 取 `matchedBar.close`。
- 客户端语义：每个 done run 只发起一次 POST（不自动重试；`run.done` 与 `done` 结果不被日志失败/超时阻塞/拒绝）；日志状态记录在 `handle.log` 与 `runner.lastLog()`：
  - `{status:"pending", runId, at}`（已发起未完成；`runner.lastLog()` 可观察）；
  - `{status:"ok", runId, at, httpStatus}`（2xx）；
  - `{status:"failed", runId, at, httpStatus?, error, timedOut?}`（非 2xx / 网络异常 / 超时 / payload 构建失败 `reason:"payload_error"`）；
  - `{status:"skipped", runId, at, reason}`：`run_error`（`run.error`）、`run_cancelled`（取消）、`disabled`（`logging:false`）、`fetch_unavailable`（无 fetch）。
- **幂等**：客户端保证同一 runId 只发一次 done 日志；S6 `POST /api/screening/log` 必须按 `runId` 幂等（同 runId 重放不重复累计，建议整 run 替换/忽略后续重复；outcome 由 S6 追加）。信封格式在 S6 实现后如调整，只需对齐 `buildForwardLogPayload`（纯函数，返回信封对象，不改 run 语义）。

## 10. stale：`runner.checkStale(next?)`

- 对比 `lastSnapshot`（最近一次终态的快照；取消也会冻结快照）与候选配置 `next`，只比较 `snapshot.STALE_FIELDS` 8 项：`timeframe`（面板周期）、`exchanges`（排序后比较，选择顺序无关）、`conditions`（规范化后比较：字段/op/value/within）、`poolVersion`、`scriptConfigs`（scriptHash/默认参数及 parametersHash）、`dataCutoff`、`lookback`、`engineVersion`；经 `snapshot.changedStaleFields`（canonical JSON）判定。
- `next` 可包含：上述字段任一项；`pool` 对象（取 `pool.poolVersion`）；可选 `exchanges` 数组（合法时 normalize 排序）、`conditions` 数组（normalize）。**未知键忽略**——`chartTimeframe`、`chartSymbol`、`chartSymbolName` 等图表周期/当前图表标的变化**永不触发 stale**。
- 返回 `{stale: boolean, changed: string[], reason}`：无快照 → `{stale:false, changed:[], reason:"no_snapshot"}`；未变 → `{stale:false, changed:[], reason:null}`；变了 → `{stale:true, changed:["..."], reason:"snapshot_fields_changed"}`。
- **不修改/不清空** `lastResult`/`lastSnapshot`；改条件只让下次 `checkStale` 报 stale，S5 必须保留旧结果并只显示提示，不自动重跑。

## 11. 成本/安全检查清单

- `lookback`: 整数 `1..1023`（SINA 单标的硬上限）；`targets.length <= maxTargets`（默认 2000）；`retries`: `0..3`；`fetchConcurrency`: 可选 `1..8`（缺省按 `executor.concurrency` → 可用逻辑核 → 8，clamp）；`logTimeoutMs >= 0`；`timeoutMs`/`retryDelayMs` 有限且合理；`exchanges` 必须非空合法；`fallback` 主连池须 `confirmFallback:true`。
- 请求只发往：`/api/screening/pool`（显式 `loadPool`）、`/api/bars`（每目标/重试）、`/api/screening/log`（done 后一次）；无其它网络/存储副作用。
- runner 不依赖 chart 周期/当前图表标的，也不读取图表状态。

## 12. 给 S5 的事件订阅与调用示例

```js
// S5：打开抽屉才创建执行器与 runner；关闭 dispose()
const runner = new ScreenRunner({ executor, baseUrl: "", fetch: window.fetch.bind(window) });

const offAll = runner.subscribe((ev) => {
  if (ev.runId !== runner.currentRunId) return; // 旧 run 事件不渲染
  // 进度：ev.type === "run.progress" → ev.processed / ev.total / ev.counts / ev.result
});
const offDone = runner.on("symbol.done", (ev) => upsertRow(ev.result));   // 行含 matched/conditions/evaluatedBar/matchedBar
const offIssue = runner.on("symbol.issue", (ev) => upsertRow(ev.result, ev.issue));
runner.on("run.progress", (ev) => renderProgress(ev.processed, ev.total, ev.counts));
runner.on("run.done", (ev) => renderFinal(ev.result, ev.counts, ev.snapshot));
runner.on("run.error", (ev) => renderError(ev.error, ev.issue, ev.counts, ev.result));
runner.on("run.cancelled", (ev) => renderCancelled(ev.reason, ev.remaining, ev.result));

// 启动（面板周期 = timeframe；与 chart 周期无关）
const pool = await runner.loadPool({ contractType }); // 仅打开抽屉/手动刷新
if (pool.contractType === "main_continuous") { /* 先让用户确认回退，再传 confirmFallback:true */ }
const handle = runner.startRun({
  pool, exchanges: selectedExchanges, timeframe: panelTimeframe, lookback,
  conditions: [condA, condB], scriptConfigs, sources,
  startedAt: Date.now(), dataCutoff: Date.now(),
  confirmFallback: userConfirmedFallback === true,
});
// 取消：handle.cancel("user")；重跑：再次 startRun（旧 run 自动 superseded）
// 日志结果（不阻塞结果渲染）：handle.log.then((s) => showForwardLogStatus(s));

// stale 提示（改面板配置/条件/交易所/池后；改 chart 周期/标的不调用或调用也不会 stale）
const st = runner.checkStale({ timeframe: panelTimeframe, exchanges: selectedExchanges, conditions: [condA, condB], pool, scriptConfigs });
if (st.stale) showStaleNotice(st.changed); // 不自动重跑、不清空已有结果
const snap = runner.lastSnapshot();        // 点行联动时按快照切 chart 周期/标的
```

- 订阅者回调异常被吞掉，不会中断 run；事件对象是**深拷贝**（嵌套 `counts`/`result`/`snapshot` 亦独立），订阅者修改不会影响 runner 状态、最终结果/`lastResult`/`lastSnapshot` 或其他订阅者。返回的函数用于取消订阅；`runner.dispose()` 会清理全部监听。S5 一般无需传 `fetchConcurrency`（缺省已跟随执行器 worker 数/逻辑核）；如需限流再显式传入。

## 13. 测试与证据

- 离线单测：`node hub/tests/screening_runner.mjs`（Node v24.15.0，**177 checks** 全通过；mock fetch/executor/engine/pool，无网络、无文件写入、不依赖 chart 周期）。覆盖：基础 run（URL 断言 `source=sina, tf=面板周期, limit, to=dataCutoff, now=dataCutoff, closed=1` 且所有标的共用同一时钟、秒→毫秒、结果行/条件值/matchedBar/evaluatedBar/快照/barsHash 独立复算）、脚本 run（命中/未命中/缺列逐条件 issue/短历史 skipped 不调引擎/事件列 trigger）、失败混合与全部失败→`run.error`、零目标（run 记录仍带所选 exchanges/poolActiveTotal、targetBars 为空）、重试不重复计数、HTTP 400 不重试/网络/坏 JSON/非数组可重试、`invalid_bars`/引擎抛错隔离/超时、取消（在途 fetch/AbortSignal/引擎执行中/superseded/预 abort，均 <1s、迟到结果丢弃、新 run 重建成功且旧 runId 不污染）、A/B 共用 bars 与重复条件去重、stale 逐项触发 + chart 周期/标的不触发 + 不清结果、配置/成本校验、主连回退确认、`loadPool` 错误映射、无 fetch、日志成功/失败/超时/禁用/负载字段与快照镜像（含 `exchanges`/`poolActiveTotal`/逐目标 `targetBars` 与 symbol→barsHash；`fetch_error` 的 `httpStatus` 对 200 非数组/坏 JSON 记 200、网络异常记 null）、**事件深拷贝隔离**（订阅者改 `ev.counts.processed`/`ev.result.conditions[0].status`/`ev.snapshot.conditions` 等嵌套字段不影响最终结果、`lastResult`/`lastSnapshot` 或其他订阅者）、**默认并发**（8 worker 执行器默认 `fetchConcurrency=8`，24 目标实测 8 并发 fetch + 8 并发 execute；显式 `=3` 限流为 3；`resolveFetchConcurrency` 优先级与 clamp）、样例 payload 校验。
- 回归：`screening_contract.mjs`、`screening_executor.mjs`、`screen_probe_fixture.mjs`（S2 fixtures 仍 6 个 `.pine`）、`.verify-1221/s0/validate_schemas.py` **59/59**（新增 run 记录缺/坏 `exchanges`、缺 `poolActiveTotal`、缺/坏 `targetBars` 等非法样例）全通过。
- G4 初验探针：`.verify-1221/s4/accept_probes.cjs` → `default maxActive= 8`（原 6）、监听器改嵌套条件后 `final condition status= matched` 且 `lastResult=matched`（原被改为 not_matched）。
- 证据：`.verify-1221/s4/`（`screening_runner.log`、回归日志、`validate_schemas.log`、`gen_sample.log`、`accept_probes.log`）；样例：`docs/screening/fixtures/runner_forward_log_payload_sample.json`。

## 14. 已知限制 / 待确认

1. 日志服务端 `POST /api/screening/log` 属 S6，**本阶段未改 `hub/server.py`**；S4 客户端按本文信封调用并记录失败，S6 落地时按 §9 对齐并实现按 `runId` 幂等。run 记录已按 G4 初验增补 `exchanges`/`poolActiveTotal`/`targetBars`（`screen-forward-log-v1` 内原地扩展，S0 样例与 schema 校验同步）；S6 必须按扩展后的 `forward-log.schema.json` 实现，并校验/保留上述字段，不能只存 trigger 的 `barsHash`。
2. `direction` 固定 `"unknown"`（v1 事件列只导出 1/0，不导出方向）；未来若要方向需 S2 列/字段目录先扩展。
3. `denominator` 口径（`scanned=processed, passed=matched行数, pendingOutcomes=trigger条数`）为 S4 自定，S6 可确认/调整但需与样例和 `buildForwardLogPayload` 同步。
4. 基础字段默认阈值仍为草案（S3 遗留）；`supportedPeriods` 仅 M15；HTF/`fetchSeries` 未实现；`agpro-series` 不在 v1。
5. S4 未做真实浏览器/真实网络端到端冒烟（S4 为纯编排模块，离线 mock 覆盖；真实浏览器 Worker 路径已在 S3 冒烟，S5 接入真实 UI 后由 S5 端到端验证）。
6. 日志客户端失败不自动重试（只记录状态），避免在未实现的服务端上产生重复副作用；若 S6 需要重试可后续在 `_startLog` 增加幂等重试（依赖 runId 幂等）。
