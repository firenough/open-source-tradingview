# S6 前向记录 API 与 T+N 计算说明（2026-12-23）

> 阶段：S6 / G6。范围：`POST /api/screening/log` 服务端（`hub/server.py` 路由 + `hub/screen/forward.py` 存储/校验/T+N/统计）、日志文件格式、`forward.py` 模块 API 与 CLI、测试入口。  
> 机器契约：`docs/screening/forward-log.schema.json`（`screen-forward-log-v1`，含 G4-1 扩展的 `exchanges`/`poolActiveTotal`/`targetBars`）、`docs/screening/contract.json#forwardLog`、`docs/screening/contract.md` §7。  
> 本文档描述**已实现**的行为，重点记录契约未写死、由 S6 落定的实现语义。

## 1. 端点 `POST /api/screening/log`

### 1.1 路由与请求级守卫（按顺序）

| 序号 | 检查 | 失败响应 |
|---|---|---|
| 1 | 路径精确等于 `/api/screening/log`（忽略 query；其他未允许的 POST 路径为 404） | `404 {"error":"not found"}` |
| 2 | `Host` 必须是本机（`127.0.0.1` / `localhost` / `HUB_ALLOWED_HOSTS`），与所有 HTTP 路由共用 | 403 |
| 3 | `Origin`：空（脚本/curl）或同源（`http://127.0.0.1:<port>` / `http://localhost:<port>` / `HUB_ALLOWED_ORIGINS`）；外部页面 Origin 拒绝 | `403 {"error":"forbidden origin"}` |
| 4 | `Content-Type` 必须包含 `application/json`（允许 `; charset=utf-8`） | `415 {"error":"JSON only"}` |
| 5 | `Content-Length > 1,048,576`（1 MiB，`forward.MAX_BODY_BYTES`） | `413 {"error":"too large"}`（先读弃请求体再回包，避免 Windows TCP reset 吞掉响应） |
| 6 | 请求体解析：UTF-8 JSON；`NaN`/`Infinity`/`-Infinity` 一律拒绝（`parse_constant`） | `400 {"ok":false,"error":"invalid_json","detail":"body must be valid UTF-8 JSON"}` |
| 7 | 信封与记录严格校验（§1.2） | `400 {"ok":false,"error":"invalid_payload","detail":"<第一条错误>"}` |
| 8 | 存储（锁内 fold + 幂等/冲突判定 + 追加） | `409 {"ok":false,"error":"runid_conflict","detail":...}` 或 `500 {"ok":false,"error":"log_store_error","detail":...}` |

所有 POST 路由共用上述 Host/Origin/Content-Type/大小检查，`/api/screening/log` 的大小上限最小（其余 `/api/layouts/*`、`/api/own-scripts/*` 为 2,100,000；`/api/restart` 为 300,000）。`GET /api/screening/log` 不是路由 → 404；日志文件不在静态白名单下：`GET /screening_log.jsonl`、`GET /data/screening_log.jsonl` 均为 404（静态只放行根级静态资源与 `/screen/*.js|css`）。

### 1.2 信封校验（`forward.validate_envelope`，与 schema 一致的语义校验）

- 信封为对象，键**恰好** `schemaVersion`、`runId`、`records`；`schemaVersion === "screen-forward-log-v1"`；`runId` 非空字符串。
- `records` 为非空数组，长度 ≤ `MAX_RECORDS = 5000`；`records[0]` 必须为 `kind="run"` 记录，其余全部为 `kind="trigger"` 记录（本端点不接受 `outcome` 记录；outcome 只由 `forward.py` 写入）。
- 每条记录按 `forward-log.schema.json` 严格校验：字段集合固定（`additionalProperties:false`）、类型/枚举/范围、必填键不缺失。关键约束：
  - `run`：21 个必填键；`source="sina"`；`contractType ∈ {listed_month, main_continuous}`；`fallbackReason ∈ {null, month_list_unavailable}`；`poolVersion` 非空字符串；`exchanges` 非空、无重复、属于六交易所枚举；`poolActiveTotal`/`counts.*`/`denominator.*` 非负整数；`timeframe` ∈ 9 开放周期；`lookback ≥ 1`；`conditions` 1–2 条；`scriptConfigs` 数组；`engineVersion` 非空；`dataCutoff/startedAt/endedAt` 非负整数；`targetBars` 每项键恰好 5 个（`barsHash` 为 null 或 64 位小写 hex）。
  - `trigger`：16 个必填键；`triggerId = runId:symbol:field:matchedBar.time`（由服务端校验格式）；`exchange` ∈ 六交易所；`condition` 为合法条件对象；`matchedBar`/`evaluatedBar` 为 `{time ≥ 0, close 有限数}`；`triggerPrice` 有限数；`direction ∈ {bullish, bearish, neutral, unknown}`；`directionRule` 非空；`barsHash` 64 位小写 hex。
  - `outcome`（仅 `forward.py` 写入时校验）：10 个必填键；`horizon ∈ {T+1,T+5,T+10}`；`status ∈ {pending,ready,unavailable}`；`evaluatedAt` null 或非负整数；`bar` null 或 barRef；`returnPct` null 或有限数；`reason` null 或字符串。
- 跨记录语义（在 schema 之外、服务端强制）：
  - `run.counts.processed == succeeded + skipped + failed`，`processed <= total`；
  - `len(run.targetBars) == counts.processed`；
  - `run.denominator.scanned == counts.processed`，`passed <= counts.succeeded`，`pendingOutcomes == len(triggers)`；
  - `records[0].runId == envelope.runId`，每条 trigger 的 `runId` 一致；
  - 每条 trigger：`triggerId` 精确等于 `runId:symbol:field:matchedBar.time`，信封内 `triggerId` 唯一；`trigger.condition` 必须（按规范化 JSON）等于 `run.conditions` 中某一条；`trigger.symbol` 必须在 `run.targetBars` 中；`trigger.barsHash` 必须等于该 symbol 在 `targetBars` 中的 `barsHash`。
- 注意：只读 `bar.close`/`bar.high` 等**指标类基础字段**的条件不产生 `matchedBar`（`executor.js` 仅事件字段写 `matchedBar`），因此这类 run 的信封只有 run 记录、`pendingOutcomes = 0`、无 trigger。breaker-fvg 事件字段（`script:breaker-fvg#SIG_*`）命中时才有 trigger 记录，`matchedBar` 为事件发生的闭 bar，`evaluatedBar` 为快照评估的末根闭 bar。这是 S3/S4 冻结的结果行结构，不是 S6 的取舍。

### 1.3 幂等与冲突（`forward.append_run`）

- 锁内读取整份日志并 fold 出 `runs/triggers/outcomes`；`runId` 已存在时：
  - 新信封 `records` 与该 run 在日志中的记录列表（按文件顺序）做规范化 JSON 的 SHA-256 指纹：
    - 指纹相同 → `200 {"ok":true,"runId":<id>,"duplicate":true,"appended":0,"records":<该 run 已有记录数>}`，**不追加任何字节**；
    - 指纹不同 → `409 {"ok":false,"error":"runid_conflict",...}`，不追加。
  - 仅校验 `runId` 冲突；同 `triggerId` 属于不同 `runId` 时同样 409（`triggerId` 前 32+ 字符含 runId，实际只会在恶意构造时出现）。
- 新 `runId` → 追加整个信封（run + triggers）到文件末尾，每条一行紧凑 JSON，写入后 `fsync`；返回 `200 {"ok":true,"runId","duplicate":false,"appended":<记录数>,"records":<记录数>}`。
- 并发：`<data>/screening_log.lock` 以 `O_CREAT|O_EXCL` 建锁（写 pid + 时间戳）；等锁最多 10 s（50 ms 重试），锁文件超过 30 s 视为残留自动清除；`finally` 删除。多线程/多进程并发同 body 的 8 路测试结果：恰 1 个 stored + 7 个 duplicate，只写入一遍；6 路不同 runId 并发全部落盘为 6 个 run。
- 崩溃/损坏：读取时任一非空行不是合法 JSON 或不是合法记录 → `LogStoreError` → `500 log_store_error`，不修改文件；不自动截断、不跳过坏行（避免静默丢数据）。日志文件从不存在到创建是原子追加（文件为空时等同新建）。

### 1.4 存储

- 路径：`<data_dir>/screening_log.jsonl`，`data_dir` 解析顺序 = 显式 `path` 参数 → 环境变量 `TRADEX_DATA` → `<repo>/data`（与 `bars_store.py` 相同的约定）。锁文件同目录 `screening_log.lock`。
- 只追加、不重写；`outcome` 记录由 `forward.py` 追加在文件尾部（允许出现在其他 run 的 run/trigger 之后；fold 按记录键聚合，与行序无关，`outcome` 以最后一条为准）。
- 服务端从不覆盖/清理 `bars.db`、布局、脚本或 `screening_log.jsonl` 之外的任何文件；真实端到端验收对比了仓库 `data/` 与用户 `runtime-data/` 的顶层签名，未变化。
- 服务端动作写入现有 hub 日志环（`/api/logs`，同时落 `hub/logs/hub.log`）：成功 `screening log: run <id> stored|duplicate (<n> record(s))`；拒绝 `screening log rejected: <error> (<detail>)`（10 s 节流）。不打印请求体。

## 2. `hub/screen/forward.py`（纯标准库，无 Node/Pine 依赖）

### 2.1 模块 API

| 函数/类 | 说明 |
|---|---|
| `data_dir(path=None)` / `log_file(path=None)` / `lock_file(path=None)` / `bars_db_file(path=None)` | 路径解析（见 §1.4）；`bars.db` 同目录 |
| `validate_record(rec)` / `validate_envelope(doc)` / `validate_outcome`（内部） | 见 §1.2；失败抛 `LogValidationError(ValueError)` |
| `append_run(envelope, path=None)` | 校验 + 锁内幂等/冲突 + 追加；返回摘要；异常 `LogConflict` / `LogStoreError` / `LogValidationError` |
| `handle_post(body, path=None)` | HTTP 语义包装：返回 `(http_status, response_obj)`，按 §1.1 映射 400/409/500/200 |
| `read_state(path=None)` | 读取并 fold：`{"runs":{runId:run}, "triggers":[...], "outcomes":{(triggerId,horizon):outcome}}`；坏日志抛 `LogStoreError` |
| `closed_reason(tf, t_ms, now_ms)` | 与 `hub/server.py::closed_reason` 同规则的 `(closed, reason)`；S1 冻结的 9 周期闭 bar 规则（逐 bar 对拍 34 个冻结用例） |
| `compute_outcome(trigger, run, horizon, n, now_ms, view)` | 单 trigger × 单 horizon 的确定性 outcome 记录（不读时钟，只受传入 `now_ms`/bars 影响） |
| `evaluate_outcomes(now_ms=None, path=None, write=True)` | 读日志 → 对全部已存 trigger × 3 horizon 计算 → 仅追加「新增或与已存不同且尚未 ready」的 outcome；返回更新摘要 |
| `compute_stats(now_ms=None, path=None)` | 从 fold 后的日志计算统计（见 §2.4） |

### 2.2 T+N 计算规则

- 数据源：`<data_dir>/bars.db` 的 `bars` 表，只读（`mode=ro` URI，不创建文件）。只取 `source='sina'`、`symbol=<trigger.symbol>`、`tf=<run.timeframe>` 的行；`symbol` 是快照里的准确月份合约（如 `SINA_AP2704`），**不跨合约拼接**。`bars.db` 不存在或表缺失 → 视为没有后续 bar（全部 pending，不报错、不创建库）。
- 后续 bar：严格晚于 `matchedBar.time` 且**按闭 bar 规则可证明已闭合于 `now_ms`** 的 bar，按时间升序：
  - M1/M5/M15/M30/H1：`t_ms <= now_ms`；
  - H4：`t_ms % 4h == 0` 且 `t_ms + 4h <= now_ms`；
  - D1：北京时间 00:00 对齐且 `t_ms + 16h <= now_ms`；
  - W1：北京时间 00:00 对齐且下周一 00:00 ≤ `now_ms`；
  - MO1：北京时间 00:00 对齐且下月 1 日 00:00 ≤ `now_ms`。
  - W1/MO1 的原生 bars 不由 SINA 直接提供：从 `bars.db` 的 D1 行（同 `source`/`symbol`，升序，最多 6000 条，逐条按闭 bar 过滤）用 `hub/feeds/base.py::aggregate_daily(bars, tf, "sina")` 折叠（与图表 `derived_history` 同一规则/时区），再过滤闭合。
- 单 horizon `N ∈ {1,5,10}` 的判定（按顺序）：
  1. `triggerPrice` 非有限或 ≤ 0 → `unavailable`，`reason="invalid_trigger_price"`；
  2. 后续闭 bar 数 ≥ N → `ready`：取第 N 根 `(t_sec, close)`；`evaluatedAt = t_sec * 1000`；`bar = {time: t_sec*1000, close}`；`returnPct = round((close - triggerPrice) / triggerPrice * 100, 9)`；`reason = null`；
  3. 否则若为月份合约且 `now_ms >= 合约到期时刻` → `unavailable`，`reason="contract_expired_before_horizon"`（`evaluatedAt/bar/returnPct` 均为 null）；
  4. 否则 → `pending`，`reason="insufficient_future_closed_bars"`（`evaluatedAt/bar/returnPct` 均为 null）。
- 到期时刻：从 `trigger.symbol`（或代码）末尾的月份码 `[A-Za-z]+(\d\d)(\d\d)` 取 `YYMM`（如 `AP2704` → 2027-04），到期 = **交割月次月 1 日 00:00 北京时间**（`2027-05-01 00:00 +08:00`）。主连/非月份码（如 `SINA_AG0`、`AG0`）无到期时刻，永不因到期转 unavailable。
- 主连回退 run（`contractType="main_continuous"`、`fallbackReason="month_list_unavailable"`）：按快照中的主连 symbol 连续序列计算，不判月份到期；统计中与 `listed_month` **分组披露**（`byContractType`），连续合约换月跳空不做自动复权/剔除（见 §2.5）。

### 2.3 `evaluate_outcomes` 的终态与幂等

- 锁内读取日志并 fold；对每个 trigger × horizon：
  - 已有 outcome 与新计算结果完全相同 → 跳过；
  - 已有 outcome `status == "ready"` → 跳过（**ready 是最终样本**，之后任何时钟/数据变化都不回写、不降级、不重复追加）；
  - 否则（无记录 / pending 变为 ready 或 unavailable / 其他变化）→ 追加新 outcome 记录。
- 只有 `write=True` 且存在变化时才写文件（一次批量追加 + fsync）；同一时钟重复运行 → `changes=0, appended=0`，文件字节不变。
- 返回 `{ok, evaluatedAt, runs, triggers, byHorizon:{T+1|T+5|T+10:{pending,ready,unavailable}}, changes, appended, written}`；`byHorizon` 为基于当前全部 trigger 的 fold 后状态（不是本次变化数）。
- `outcome` 记录的 `loggedAt` 不写入（schema 无此键）；新 outcome 记录的 `triggerId/runId/horizon/status/evaluatedAt/bar/returnPct/reason/schemaVersion/kind` 完整。

### 2.4 统计口径（`compute_stats` / `--json` 的 `stats`）

- 输出键：`schemaVersion="screen-forward-stats-v1"`、`generatedAt`、`log`（绝对路径）、`runs`、`triggers`、`outcomesRecorded`、`byHorizon`、`byContractType`、`denominatorRule`、`notes`。
- 每个分组（`byHorizon[h]` 与 `byContractType[ct].byHorizon[h]`）字段：
  `total`（该 horizon 的 trigger 数）、`ready`、`pending`、`unavailable`、`completed`（= ready）、`wins`（`ready` 中 `returnPct > 0` 的个数）、`avgReturnPct`（ready 样本算术平均，9 位四舍五入；无 ready → null）、`winRate`（`wins/ready`，6 位四舍五入；无 ready → null）、`unavailableReasons`（`{reason: 数量}`）。
- **分母规则**：`completed = ready`；`pending` 与 `unavailable` 单独列示，**永不计入** `avgReturnPct` / `winRate`，也不当作 0% 收益；没有 trigger 的 horizon 所有率为 null 而不是 0。
- 没有 outcome 记录的 trigger 按 `pending` 计（尚未评估）。
- `byContractType`：每个出现过的 `contractType` 一组，含 `runs`（该口径 run 数）、`triggers`、`byHorizon`；主连回退 run 的连续序列口径因此可单独查看。
- `notes` 固定写明 ready/pending/unavailable 定义、不跨月拼接、主连分组、W1/MO1 折叠规则。

### 2.5 换月跳空披露与限制

- 月份合约的 T+N 只用**同一 symbol** 的后续 bar；交割月到期后不足 N 根的样本记 `unavailable`（`contract_expired_before_horizon`），不切换到下一月份合约续接。
- 主连回退 run 保留 SINA 主连本身的换月跳空（统计不剔除）；`stats.byContractType.main_continuous` 单独成组，`run.contractType`/`fallbackReason` 在 run 记录与统计中可辨；需要剔除跨换月样本时按 `contractType` 分组或过滤 run 记录，不在 S6 自动改口径。
- `outcome` 只依据本地 `bars.db` 已积累的闭 bar；hub 没有拉过的后续 bar 不会去联网补。W1/MO1 依赖本地已存 D1 行。
- 不依赖 Pine/Node/浏览器；不做历史回测、常驻扫描或自动交易；不自动触发评估（由外部按需运行 CLI/函数）。

### 2.6 CLI

```bash
python hub/screen/forward.py [--data DIR] [--now EPOCH_MS] [--no-update] [--json]
```

| 参数 | 说明 |
|---|---|
| `--data DIR` | 数据目录（默认 `TRADEX_DATA` 或 `<repo>/data`，与 S6 服务端一致） |
| `--now EPOCH_MS` | 评估时钟（Unix ms，默认当前时间）；闭 bar 判定、到期判定与 outcome 的 `evaluatedAt` 均基于它 |
| `--no-update` | 只计算不追加 outcome（返回的 `update.changes` 为「若有变化会追加的数量」，`written=false`、`appended=0`） |
| `--json` | 打印单个 JSON：`{"update": <evaluate_outcomes 返回值>, "stats": <compute_stats 返回值>}` |

- 文本输出（默认）：`forward update: clock=<ms> triggers=<n> changes=<n> appended=<n> written=yes|no (--no-update)`、各 horizon `ready/pending/unavailable` 一行、`forward stats: runs=.. triggers=.. outcomes=..`、各 horizon `total/ready/pending/unavailable/avg/win`（n/a 表示 null）、`contractType=<ct> runs=.. triggers=..`、`denominator: <规则文字>`。
- 退出码：成功 0；`LogStoreError`/`LogValidationError` → stderr `forward: <message>`，退出码 1（无堆栈）。
- 只追加写入 `screening_log.jsonl`，不修改其他文件。

## 3. 测试与证据

| 测试 | 命令 | 结果 |
|---|---|---|
| S6 离线单测（275 checks，9 节：schema/样例、HTTP 守卫、严格校验、幂等并发、T+N 基础、T+N 边界与闭 bar 对拍/到期/W1/MO1/主连、stats、CLI、data_dir） | `python hub/tests/screening_forward.py` | 275 checks，0 failed |
| S6 离线回归（33 suites：Node + Python，含 `screening_forward.py`） | `python scripts/check_release.py` | PASS 33 suites |
| 含浏览器自启套件（`screening_ui.py` 191 checks） | `python scripts/check_release.py --browser` | PASS 34 suites（无 9222 时旧 Chrome 套件打印 skipped） |
| 真实 SINA + 真实 hub + Chrome 端到端（54 checks，不进 `check_release.py`，需网络与 `my-pine`） | `python hub/tests/screening_e2e_live.py` | 54 checks，0 failed |

证据目录：`.verify-1221/s6/`（`check_release_offline.log`、`check_release_browser.log`、`s6_live_e2e.log`、`s6_live_e2e_report.json`、`screening_log_real_e2e.jsonl`、`screening_log_real_sample.json`、`forward_after_script.json`、`hub_live.log`、`01..04_live_*.png`）。
