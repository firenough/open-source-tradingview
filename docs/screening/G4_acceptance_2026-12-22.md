# Screen S4 / G4 验收记录（初验退回 → 复审通过）

> **复审结果（2026-12-22 19:30）：G4 通过；S4 返工验收通过，S5 可开放。** 初验的 G4-1、G4-2、G4-3、G4-4 已修复并由 lead 实跑复验。下方保留初验记录，最终结论以文末“G4 复审通过”为准。  
> **补充（2026-12-22 20:45）：G4 重新打开（G5 验收发现）** — `hub/screen/runner.js` 的 `barsUrl` 未发送 `now=dataCutoff`，`dataCutoff` 实际不是闭合判定时钟（H4/D1/W1/MO1 边界可多算未闭合 bar）。详见 [G5_acceptance_2026-12-22.md](G5_acceptance_2026-12-22.md) G5-3；S1/S4 修好并回归后重新记录 G4，G5/S6 暂不通过。 **2026-12-22 20:50 更新：G5 复审确认 G5-3 已修 —— `barsUrl` 带 `now=dataCutoff`（与 to 同值、同一 run 共用），H4/D1 边界回归通过，S1/S4 文档同步；G4 恢复通过，G5 通过，S6 开放。**

> 日期：2026-12-22 14:25（北京时间）  
> 验收人：lead  
> 依据：[交接说明 v2 S4/S6 节](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>)、[S4 交接](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S4_handoff_2026-12-22.md>)、[S4 API](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S4_runner_api.md>)、[S4 自定语义清单](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S4_g4_checklist_2026-12-22.md>)、`forward-log.schema.json`、`contract.md` §4。

## 结论

**G4 初验暂不通过；S5 暂不开放。** 核心运行器逻辑、进度、取消、隔离、stale、重试等大部分通过；需要先修 3 项（其中 1 项涉及 S0 schema/与 S6 的契约联动），并更正 1 处文档口径。改完补测试后重新验收 G4。

## 必须修改

### G4-1（阻塞，契约缺口）前向日志 run record 缺“所选交易所”和逐标的 barsHash

- `交接说明 v2` §S6 第 2 条明确要求 run 级口径必须记录：**所选交易所**、active 池总数/计数、条件快照、dataCutoff、**barsHash**、poolVersion。v1.4 §3.2 也要求每个 run 记录每个标的 barsHash。
- 现状：
  - `forward-log.schema.json#runRecord` 的 properties 只有 `schemaVersion, kind, runId, loggedAt, source, contractType, fallbackReason, poolVersion, timeframe, lookback, conditions, scriptConfigs, engineVersion, dataCutoff, startedAt, endedAt, counts, denominator`，`additionalProperties:false`，**没有 exchanges / barsHash**。
  - `hub/screen/runner.js` `buildForwardLogPayload` 的 runRecord 同样没有 `exchanges`，也没有各标的 barsHash；仅 triggerRecord 带被触发标的的 `barsHash`。我用样例实查：runRecord `has exchanges: False`, `has barsHash: False`；trigger 有 barsHash。
  - 结果对象 `result.snapshot.exchanges` / 各结果行 `barsHash` 只存在于客户端 run result（或事件/快照），**S6 的 `/api/screening/log` 收不到这些信息**；用户/验收只保留日志时无法还原所选交易所与分母标的全量 barsHash。
- 要求：
  1. 与 S0 schema 负责人/用户对齐后扩展 `forward-log.schema.json`（runRecord；必要时说明版本处理），至少加入：已排序去重的 `exchanges`（非空/可为空？须与 total=0 场景一致）；**所有已评估标的**的 barsHash（以及明确的 symbol 对应；可按 `[{symbol,barsHash,barsCount,firstBarTime,lastBarTime}]` 或等价清晰结构；字段名和 shape 请一次定死）。
  2. `buildForwardLogPayload` 从 `result.snapshot.exchanges` 与完整 `result.results` 填入；sample、S4/S6 文档、测试及 schema 校验同步更新。不要只给 trigger 行的 barsHash。
  3. 这是 v2 明确要求的日志完整性，不是可选项；若用户决定豁免，必须明确记录决定，而非静默省略。
- 建议同时把 `runRecord` 的 `exchanges` 纳入 `contract.json`/schema 测试；`counts.total` 仍为经过交易所筛选后的 targets 总数，并在文档中写清它与“active 池总数”的关系。

### G4-2（阻塞，事件隔离）事件“副本”只是浅拷贝，监听器可污染 run 结果/其他观察者

- 验收清单 A2.2 要求“监听器拿到副本（外部修改不影响 run）”；S4 handoff 也写投递副本。
- 现状：`hub/screen/events.js` `EventBus.emit` 对每个监听器只做 `Object.assign({}, event)`；`counts/result/snapshot` 等嵌套对象与 runner 内部共享。`runner._commitResult` 把同一个 `row` 同时存入 `state.resultsByIndex`、作为事件 `result`，终态 `result` 也共享。
- 我在 `.verify-1221/s4/accept_probes.cjs` 实跑：一个 `run.progress` 监听器把 `ev.result.conditions[0].status` 改成 `not_matched` 后，最终 `res.results[0].conditions[0].status` 和 `runner.lastResult()` 里都变成 `not_matched`，而 `matched` 仍为 true（谓词不一致）；证据 `.verify-1221/s4/accept_probes.log`。这不是 UI 误用，符合 A2.2 所禁止的“外部修改影响 run”。
- 要求：至少保证监听器拿到的 payload 与 runner 内部状态隔离。可选实现：对每个事件在入队/投递前构造 deep-clone（可用 JSON clone/结构化克隆，注意 `undefined`/NaN 与体积）或递归冻结只读 payload；并在 `screening_runner.mjs` 加**嵌套**对象突变测试（改 `ev.counts.processed`、`ev.result.conditions[0].status`、`ev.snapshot.conditions`），验证不影响 runner 的 final result/lastResult/log。若只想保留浅拷贝，必须改掉清单/文档中的“外部修改不影响 run”承诺并得到用户确认；推荐直接修代码。

### G4-3（阻塞，并发配置）`fetchConcurrency` 默认 6 把实际并发目标锁在 6，低于 8 逻辑核/8 worker 目标

- 计划书 v1.4 §10 末条：产品并发取可用逻辑核（上限 8），参考机 8 workers，不得用旧的默认配置作为达标配置；S4 checklist B3 也把 `fetchConcurrency` 默认 6 列为待验收语义。
- 现状：`hub/screen/runner.js` `DEFAULT_FETCH_CONCURRENCY=6`；`_run` 启动 `min(this.fetchConcurrency,total)` 个 workerLoop，每个目标串行 fetch→执行器。所以即使 `createBrowserExecutor` 在 8 核机上建了 8 个 worker，runner 同时最多只有 6 个目标在飞，第 7/8 个 worker 永远不会被用满。
- 我实跑 `.verify-1221/s4/accept_probes.cjs`（24 个基础字段目标，mock fetch 延迟）：默认配置下 `maxActive=6`。数值上单脚本 breaker 6 并发可能仍 <10s，但这不符合“产品并发按可用逻辑核、参考机 8 workers”的已定口径，也低估吞吐。
- 要求：默认值跟随运行环境/执行器并发而不是固定 6，例如 `Math.min(8, options.executor.concurrency || navigator.hardwareConcurrency || 4)`（拿到 1..8 后 clamp），或由 S5 明确传入 `fetchConcurrency = createBrowserExecutor 的实际并发`；在 8 核/8 worker 配置下补测试验证同时最多 8 个目标、并在文档写明配置来源。允许保留 `fetchConcurrency` 参数及范围 1..8（可作为限流覆盖），但**不能把固定 6 作为默认达标配置**。同时写清楚引擎 worker 并发与 fetch 目标并发的关系。

## 需更正文档（行为可接受）

### G4-4 `fetch_error.details.httpStatus` 的文档与代码不一致

- Checklist A5.2 / S4 handoff §2.6 写“网络异常/坏 JSON `httpStatus:null`，HTTP 状态为数值”。
- 实际 `_fetchBarsOnce` 对 HTTP 200 非数组/坏 JSON 返回 `status: info.status`（200）；`fetchErrorRow` 写入 `httpStatus:200`。我实跑 HTTP 200 `{error:"bad"}`：`{retryable:true, details:{attempts:1, httpStatus:200}}`。
- **行为可接受且更准确**（只要收到 HTTP 响应就记录其状态；网络异常/无响应才 null）。请统一文档为“网络异常/无 HTTP 响应 → null；HTTP 响应但 body 解析失败/非数组 → 实际 HTTP 状态（通常 200）”，并加一个断言防止 S6 误读。不要为迎合旧文档把真实 200 抹掉。

## 自定语义逐项裁决

- **A1 计数分类与终态：全部接受**（A1.1–A1.4）。`succeeded=ok`、`skipped=全部 issue 为 insufficient_bars`、其余 failed；全失败 run.error，全 skipped/零目标 run.done，事件与结果排序符合。
- **A2 事件负载：A2.1 接受；A2.2 目标接受但实现被 G4-2 阻断**（顶层 copy 不够，需修嵌套隔离）。
- **A3 取消与取代：全部接受**（A3.1–A3.4）。取消原因枚举、同步终态、迟到隔离、无效配置不取消在跑 run 均符合；`executor_cancelled` 路径存在。
- **A4 前向日志：A4.1–A4.5 接受**（信封、仅 done 后 POST、失败不阻塞、denominator、trigger 仅 ok+matched+matchedBar、direction unknown、runId 幂等由 S6 实现）。**A4.6 被 G4-1 阻断**：形状对齐了旧 schema，但旧 schema 本身缺 v2 要求的字段，不能据此算完整。
- **A5：A5.1、A5.3、A5.4 接受**；**A5.2 的行为接受，文档按 G4-4 更正**。
- **B1、B2 接受**（pool 错误码；bars URL/closed=1/to=dataCutoff/无 now/秒→毫秒/运行内共享/缺省 NaN 交 S3）。
- **B3 部分接受**：lookback 1..1023、maxTargets 2000、retries 0..3、timeout>0、fetchConcurrency 范围 1..8 接受；**默认 6 被 G4-3 阻断**。
- 另接受：`logging:false`/无 fetch/负载构造失败/超时只记录不阻塞；`run.error` 不落日志的 S4 约定（请 S6 文档明确）；`runId` 自动生成在本 runner 内单调唯一；不要求 S4 本轮做真实浏览器/网络冒烟。

## 已核对通过（无需返工的部分）

- 实跑 `screening_runner.mjs`（162 checks）、`screening_executor.mjs`、`screening_contract.mjs`、`screen_probe_fixture.mjs`、`validate_schemas.py` 51/51 全通过。
- 进度计数 `processed=succeeded+skipped+failed`、取消同步终态、无迟到事件、新 runId 隔离、全部失败/全 skipped/零目标边界、重试 attempts 不重复计数、fetch_error 分类、每标的一次 bars/共享 A/B、URL 断言、取消在途 fetch/引擎、stale 逐项与未知 chart 键忽略、回退确认、日志失败不阻塞——S4 测试覆盖并实跑通过。
- 未改 `hub/server.py`/`hub/screen/executor.js`/S2 脚本/fields.json/check_release.py；未 commit/push；S4 未做真实网络/浏览器冒烟（纯编排，已知范围）。

## 修改后交回

修 G4-1（含 `forward-log.schema.json`、样例、S4/S6 文档、测试）、G4-2（嵌套隔离测试）、G4-3（默认并发来源与 8 并发测试）、G4-4（文档/测试）后重新提交 G4 验收；通过后开放 S5。

---

## G4 复审通过（2026-12-22 19:30）

### 复审实跑（lead）

- `node hub/tests/screening_runner.mjs` → **176 checks 全通过**（Node v24.15.0）
- `node hub/tests/screening_executor.mjs`、`screening_contract.mjs`、`screen_probe_fixture.mjs` → 全通过
- `.verify-1221/s0/validate_schemas.py` → **59/59 ok=True**（新增 8 个 forward-log 非法样例）
- lead 探针 `.verify-1221/s4/accept_probes.cjs` 重跑（输出已存 `.verify-1221/s4/accept_probes_lead_recheck.log`）：
  - 默认并发：`maxActive=8`（原 6），`processed=24`、total=24；
  - 监听器改 `ev.result.conditions[0].status` 后：`final condition status=matched`、`lastResult condition status=matched`（原为被污染成 `not_matched`）。

### 修复确认

- **G4-1 已修**：`forward-log.schema.json#runRecord` 新增必填 `exchanges`（非空/唯一/六枚举）、`poolActiveTotal`、`targetBars`（`targetBar` 严格形状：symbol,barsCount,firstBarTime,lastBarTime,barsHash；不允许多余键）；`runner.buildForwardLogPayload` 从 snapshot.exchanges / 去重 active pool / 完整 result.results 填充，样例更新（`exchanges:["CZCE"]`、`poolActiveTotal:2`、2 条 targetBars，与 trigger barsHash 一致）；S0 `forward_log_sample.json` 已补 176 条 targetBars；测试/校验通过。
- **G4-2 已修**：`events.js` 新增递归 `clonePayload`，`EventBus.emit` 对每个订阅者投递深拷贝；S4 新增 §11b 嵌套突变测试通过；lead 探针确认 final/lastResult 不再被监听器修改。非 plain 对象透传为事件 JSON-like 的使用范围所接受（后续若加入 Date 等非 JSON 对象需再评估）。
- **G4-3 已修**：新增 `resolveFetchConcurrency(options, executor, hardwareConcurrency)`；默认优先级为显式参数 → `executor.concurrency` → 可用逻辑核 → 8（clamp 1..8）；删除了固定默认 6；S4 新增 8 worker/24 目标 并发测试与限流覆盖；lead 探针最大并发 8。
- **G4-4 已修**：行为保留（HTTP 200 坏 JSON/非数组 → `httpStatus:200`；仅无 HTTP 响应/网络异常 → null）；文档/S4 checklist/handoff/contract 同步，测试补断言。
- 无新增阻断项；S4 未修改服务端/UI/runtime/`check_release.py`；未 commit/push。S6 需按更新后的 schema 实现 `/api/screening/log`（含新字段与 runId 幂等），S5 需按 S4 API 的深拷贝事件语义使用。

### 结论

**G4 通过，S4 交付接受；S5（UI/图表联动）可开放。**
