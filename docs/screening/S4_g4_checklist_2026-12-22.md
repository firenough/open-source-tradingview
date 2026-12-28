# S4 自定语义验收清单（给 G4）

> 阶段：S4 运行器与事件。状态：已交付，待 lead G4 验收；**G4 通过前不进入 S5**。
> 依据：`docs/screening/S4_runner_api.md`、`S4_handoff_2026-12-22.md`、`contract.json#s4Progress`；证据 `.verify-1221/s4/`。
> 用法：逐项勾「接受」或标「修改 + 期望语义」。组号指 `hub/tests/screening_runner.mjs` 的第 N 组。
> 复跑：`"/c/Program Files/nodejs/node.exe" hub/tests/screening_runner.mjs`（12 组 + 事件隔离 + 并发，**176 checks**）；回归 `screening_contract.mjs`、`screening_executor.mjs`、`screen_probe_fixture.mjs`、`validate_schemas.py`（**59/59**）。
> **2026-12-22 返工修订（G4 初验后）**：A2.2 改深拷贝隔离；A4.6 run 记录增补 `exchanges`/`poolActiveTotal`/`targetBars`（G4-1，schema v1 内扩展）；A5.2 统一 `httpStatus` 口径（G4-4）；B3 默认并发跟随运行时（G4-3）。详见 `S4_handoff_2026-12-22.md` §9。

## A. 需裁决的自定语义

### A1 计数分类与终态

- [ ] **A1.1 三分类**：`succeeded` = 行 `status:"ok"`；`skipped` = `status:"issue"` 且**全部** issue 为 `insufficient_bars`（短历史/空窗口，未执行脚本）；`failed` = 其余任何 issue。恒有 `processed = succeeded + skipped + failed`。（§1–4）
- [ ] **A1.2 全失败边界**：仅 `total > 0 && failed === total` → `run.error`；`skipped === total`（全 `insufficient_bars`）仍 `run.done`；`total === 0`（所选交易所无目标）→ `run.done` 全 0 计数。（§3、§9）
- [ ] **A1.3 `run.error` 结构**：`status:"error"`；`error={code:"all_failed", message, byCode{issueCode:count}}`；`issue={code:"eval_error", retryable:true, details:{failedByCode}}`。`beginRun`/`prepare` 致命错误也走 `run.error`：`error.stage="begin_run_failed"|"prepare_failed"`、`error.code` 取异常 code。（§3、§9）
- [ ] **A1.4 事件顺序与结果顺序**：`run.started` → 每目标 `symbol.done|symbol.issue` 紧接 `run.progress` → 终态；结果按目标排序（symbol 字典序）排列而非完成先后；单目标失败不中断其余目标。（§1、§3）

### A2 事件附加负载（必填 `type/runId/seq/at` 按 `contract.schema.json` 不变）

- [ ] **A2.1 负载字段**：`run.started{status:"running", total, counts零值, snapshot}`；`symbol.done{symbol, matched, total, processed, counts, result}`；`symbol.issue{symbol, issue, issues, total, processed, counts, result}`；`run.progress{symbol, total, processed, counts, result}`；`run.done{status, counts, snapshot, result}`；`run.error{status, counts, snapshot, result, issue, error}`；`run.cancelled{status, reason, remaining, counts, snapshot, result}`。`runEvent` schema 允许附加属性，必填字段未动。（§1/2/3/6）
- [ ] **A2.2 投递语义**：`subscribe` 收全部、`on(type)` 收单类型；**每个监听器收到深拷贝**（嵌套 `counts`/`result`/`snapshot`/`conditions` 独立，修改不影响 runner 状态、最终结果、`lastResult`/`lastSnapshot` 或其他监听器）；监听器抛异常吞掉不影响 run；取消订阅生效；`seq` 从 1 单调递增、`at` 为整数毫秒。（§11、§11b）

### A3 取消与取代

- [ ] **A3.1 原因枚举**：`handle.cancel(reason)`/`runner.cancel(reason)` 接受任意非空字符串，缺省 `"cancelled"`；`AbortSignal` → `"aborted"`；合法新 `startRun` 取代 → `"superseded"`；`dispose()` → `"disposed"`；执行器抛 `CancelledError` → `"executor_cancelled"`。预 abort 的 signal 不发任何 fetch。（§6）
- [ ] **A3.2 同步终态**：取消同步置 settled：abort fetch + `executor.cancel(reason)` + emit `run.cancelled` + resolve `done({status:"cancelled", results:已完成行, counts, snapshot})` + resolve `log({status:"skipped", reason:"run_cancelled"})`；实测 <1000ms；二次 cancel 返回 false。（§6）
- [ ] **A3.3 无迟到污染**：取消后到达的 fetch/引擎结果全部丢弃，不产生事件/计数/结果；新 run 正常重建 worker；旧 run 事件全部先于新 run 首事件；旧 run 迟到 fetch 不污染新 run。（§6）
- [ ] **A3.4 无效配置不取消**：`startRun` 同步校验抛错时不得取消在跑 run；仅校验通过后才以 `superseded` 取代旧 run。（§9）

### A4 前向日志（需 G4 确认作为 S6 实现基线）

- [ ] **A4.1 信封**：`POST /api/screening/log`，`Content-Type: application/json`；body `{schemaVersion:"screen-forward-log-v1", runId, records:[runRecord, ...triggerRecords]}`。**S6 服务端尚未实现**（S4 未改 `hub/server.py`），S6 须按 `runId` 幂等。（§1/2/12）
- [ ] **A4.2 发送时机**：仅 `run.done` 后 POST 一次（零目标 run 也发一条全零 run 记录）；`run.error`→`skipped:run_error`；`run.cancelled`→`skipped:run_cancelled`；`logging:false`→`skipped:disabled`；无 fetch→`skipped:fetch_unavailable`；构造 payload 失败→`failed:payload_error`；客户端不自动重试。（§3、§10）
- [ ] **A4.3 不阻塞**：日志失败/超时（`logTimeoutMs` 默认 10000）只进 `handle.log` / `lastLog()`（`status:"ok"|"failed"|"skipped"|"pending"`，附 `httpStatus/error/reason`），不影响 `done` 与已发事件。（§10）
- [ ] **A4.4 分母**：`denominator={scanned: counts.processed, passed: ok且matched===true 的行数, pendingOutcomes: trigger 条数}`；pending 不进完成样本分母，T+1/T+5/T+10 outcome 由 S6 追加。（§12）
- [ ] **A4.5 trigger 生成**：仅来自 `status:"ok" && matched===true` 行，该行每个 **matched 且有 `matchedBar`** 的条件一条（度量条件无 `matchedBar` 不产生）；`triggerId=runId:symbol:field:matchedBar.time` 去重；`triggerPrice=matchedBar.close`；`direction:"unknown"`；`directionRule:"event_direction_not_exported_v1"`（v1 事件列只输出 1/0；若要求真实方向须先在 S2 增加方向导出，S4 侧只能如实标 unknown）。（§2/7/12）
- [ ] **A4.6 记录形状**：`run`/`trigger` 记录逐键对照 `forward-log.schema.json`（`additionalProperties:false`）；**run 记录新增必填：`exchanges`（所选交易所，去重并按字母排序，非空，零目标 run 也保留）、`poolActiveTotal`（pool 内 active 标的数，按 symbol 去重，未经交易所筛选）、`targetBars[{symbol,barsCount,firstBarTime,lastBarTime,barsHash}]`（按结果行顺序覆盖全部已完成目标；无评估窗口时 `barsHash:null`；`counts.total` 为经交易所过滤去重后的目标数，`<= poolActiveTotal`）**；trigger 的 `symbol/code/exchange` 取自 pool 的 instrument；样例 `docs/screening/fixtures/runner_forward_log_payload_sample.json`（run + 1 trigger，含 `exchanges:["CZCE"]`、`poolActiveTotal:2`、2 条 `targetBars`）；S0 `fixtures/forward_log_sample.json` 已同步；schema 在 `screen-forward-log-v1` 内扩展（S6 未实现、无存量日志），S6 须按扩展 schema 实现并保留这些字段。（§1/2/3/12）

### A5 其它接口语义

- [ ] **A5.1 回退确认**：`pool.contractType==="main_continuous"` 或 `fallbackReason==="month_list_unavailable"` 时 `startRun` 必须 `confirmFallback===true`，否则同步抛 `fallback_not_confirmed`；确认后 `contractType/fallbackReason` 原样进快照与日志；池服务端不改。（§9）
- [ ] **A5.2 `fetch_error` 行**：`issue.code:"fetch_error"`；`retryable` 反映最终失败是否可重试（408/429/5xx/网络异常/坏 JSON/200 非数组 = true，其他 4xx = false）；`details:{attempts, httpStatus}`：**收到 HTTP 响应时记最后一次实际状态码（HTTP 200 但 body 坏 JSON/非数组 → `200`）；仅网络异常/无 HTTP 响应时为 `null`**。（§4、§5）
- [ ] **A5.3 `checkStale` 形态**：`checkStale(next) -> {stale, changed:string[], reason:"no_snapshot"|"snapshot_fields_changed"|null}`；只比较 8 个 `STALE_FIELDS`（`timeframe, exchanges, conditions, poolVersion, scriptConfigs, dataCutoff, lookback, engineVersion`）；`next` 可传 `pool` 对象（取其 `poolVersion`）；`exchanges` 排序后比较；未知键（含 `chartTimeframe`/`chartSymbol`）忽略；**不修改/不清空 `lastResult`/`lastSnapshot`**（改条件只提示，不自动重跑）。（§8）
- [ ] **A5.4 重试口径**：`retries` 默认 1（构造允许 0..3），最多 `1+retries` 次尝试；仅 408/429/5xx/网络异常/非 JSON/200 非数组重试，其他 4xx 不重试；退避 `retryDelayMs * attempt`（默认 100ms，可被取消中断）；重试期间不计数、不产生事件/结果。（§4）

## B. 契约推导项（复核用，不属新增语义）

- [ ] **B1 pool 加载错误码**：`GET /api/screening/pool`（仅调用时请求、不轮询）；409→`pool_unavailable`，其他非 2xx 或非法 pool→`pool_fetch_failed`，无 fetch→`fetch_unavailable`。（§9）
- [ ] **B2 bars 请求与转换**：`GET /api/bars?source=sina&symbol=<symbol>&tf=<面板周期>&limit=<lookback>&to=<dataCutoff>&closed=1`，不传 `now`；响应 `time` 秒×1000→毫秒（非数值保留 NaN 交 S3 判 `invalid_bars`）；同 run 内按 symbol 共享一次 pending/结果（A/B 共用 bars 与一次 execute）；相同条件去重；缓存不跨 run。（§1、§5、§7）
- [ ] **B3 成本与并发限制**：`lookback 1..1023`（SINA 上限）；目标数 ≤ `maxTargets`（默认 2000）；**`fetchConcurrency` 可选 1..8，缺省依次取 `executor.concurrency` → `navigator.hardwareConcurrency` → 8 并 clamp（`resolveFetchConcurrency`；8 核/8 worker 默认 8 个目标在飞，不再固定 6）**；`timeoutMs` 可选且 >0；违规同步抛 `invalid_request` 且不发 fetch。（§2、§9、§13）

## G4 结论

- 裁决：[ ] 全部接受 / [ ] 需修改（项号 + 期望语义）：
- 备注：
