# Screen v1 契约（G0 已按修订范围通过，2026-12-21 17:20）

> **历史口径（v1 / v1.1）｜非 Stage v2 当前说明。** 本文是 v1 契约（含 v1.1 增量说明）；单脚本/`breaker-fvg`/基础字段、A/B 条件与旧快照口径已被 Stage v2 取代。Stage v2 的运行时字段与脚本登记以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 为准（两个脚本、6 个事件信号、支持/已验证周期、参数策略 `chart_instance`）；v2 接口见 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md)，使用说明见 [README.md](README.md)。`contract.json` / `contract.schema.json` 同为 v1/v1.1 历史口径。以下正文技术内容未改写。

> **v1.1 增量（2026-12-27）**：当前面板/字段目录使用 `ScreenFields.UNICORN_CATALOG`（fxraptor-alpha Unicorn 两个事件列）；run 新增可选 `logic: and|or`，`scriptConfigs` 最多两个不同脚本来源，`STALE_FIELDS` 增加 `logic`；`fetchSeries`（H4/D1）已接入 runner/worker。详见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)。以下 v1 单脚本/breaker-fvg/基础字段描述为历史契约，仍由旧 `CATALOG` 回归测试覆盖。

> 状态：S0 证据已补齐；**G0 于 2026-12-21 17:20 按修订后的 v1 单脚本范围通过**（见 `G0_acceptance_2026-12-21.md`），S1 已开放，S2 等 S1/G1。依据：筛选面板任务计划书 v1.4 §2–6、子任务交接说明 v2、`.verify-1221/s0/*.json` 实测证据、`P0_report.md`、`P0_htf.md`。机器可读版本见 `contract.json`；结构校验见 `contract.schema.json`；前向日志见 `forward-log.schema.json`。

## 1. 范围

- 单次、可取消、只读扫描；面板统一周期；每次 run 使用不可变配置快照。
- **v1 单脚本来源（2026-12-21 17:20 用户决定）**：一次 run 最多一个脚本来源；A/B 只能来自同一脚本的列和/或基础字段，来自两个不同脚本的字段必须被字段目录/UI/contract 校验拒绝（`contract.schema.json`：`scriptConfigs maxItems 1` 且 v1 首期 `scriptId` 仅 `breaker-fvg`；S3 `contract.js` 再交叉校验 `script:<id>#<key>` 前缀）。v1 首期脚本字段仅有 **breaker-fvg** 的 4 个事件列 `SIG_UNI_FORM/TAP/HIT/FAIL`；`agpro-series` 为下一候选（需确认并冻结列名）；`update-m1d`、`flux-charts` 退出 v1、留 v1.5（`fields.json` 标 `deferred_v1_5`）；`clean pro` 仅作 HTF PoC，不自动进入 v1。
- 只处理已闭合 bar。缺数据、NaN、缺列、执行错误和历史不足均返回 issue，不转换为 false。
- 输出只从 `getContext(['plots'])` 读取，禁止从图形对象或 alerts 反推字段。

## 2. 字段目录

字段由 `fields.json` 表达；每项必须有 `fieldId`、`kind`、`unit`、`nullable`、`nullSemantics`、`minBars`、`cost`、`supportedPeriods`、`scriptHash`（基础字段为 null）、`parameters`、`parametersHash`、`defaultCondition`、`allowedOps` 和 `status`。脚本输出的 `fieldId` 格式为 `script:<scriptId>#<outputKey>`。S0 planned 脚本字段暂存 `sourceHash`；只有 S2 产出筛选副本后，才填写其 `scriptHash`、参数哈希和周期支持。

类型与比较器：

| kind | 语义 | 允许操作 |
| --- | --- | --- |
| `event` | 发生在单根 bar 的事件；窗口按已闭合 bar 计 | `is_true`，必须带 `within`（1–1000） |
| `state` | 每根 bar 上的布尔或离散状态 | `eq`, `neq`; 数值编码状态可用 `gt`, `gte`, `lt`, `lte` |
| `metric` | 有明确单位的有限数值 | `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `between` |

基础字段建议目录和草案判据见 `fields.md`。脚本字段的输出键、参数默认值、实际 `minBars` 和默认阈值需在 S2 实测并由用户确认；本阶段只登记候选项。

`fields.json` 里的 `defaultCondition` 目前只是草案/占位（例如 `bar.open > 0`、`changePct between [-100,100]` 不是实际筛选条件），在用户逐项确认前，不得作为运行时默认值或 UI 的已确认判据。`fields.json` 的 `v1Scope` 固定单脚本来源；`status` 为 `deferred_v1_5` 的列不进入 v1 目录。

## 3. 条件与求值

请求最多两个条件，至少一个；条件独立求值且不短路。`event` 必须设置正整数 `within`；非事件不得设置 `within`。`between` 的两个端点均为有限数，且 `min <= max`。`eq/neq` 用于数值时允许相对容差 `1e-9`。每个条件都返回 `status`、`value`、`evaluatedBar`；事件另返回最近真值对应的 `matchedBar`。`status` 为 `matched`、`not_matched` 或 `issue`。

`condition` 里不带 `kind`（避免与字段目录重复/冲突）；`kind` 由字段目录决定。上述类型规则（按 kind 的允许操作符、`is_true` 必带 `within`、非事件禁 `within`、`between` 端点和顺序）必须由 S3 `contract.js` 与测试强制；`contract.schema.json` 只约束结构。

bar 时间用 Unix 毫秒 UTC 表示；bar 序列必须按时间严格升序、时间戳唯一。`evaluatedBar`/`matchedBar` 使用 `{time, close}`。OHLCV 必须是有限数，OHLC 满足 `low <= min(open,close) <= max(open,close) <= high`，volume 非负。

## 4. Pool、请求、结果与事件

- 唯一 v1 数据源为 `sina`；默认 `contractType=listed_month`，pool 项是当前挂牌月份合约，不包含 `*0` 主连。只有月份清单请求失败且无 TTL 内有效缓存时，允许提示用户后选择 `contractType=main_continuous` 回退；单次 run 不混合这两种合约。回退时 `fallbackReason=month_list_unavailable` 并进快照；月份合约中单个 symbol bars 失败只产生 symbol issue，不全池回退。pool 数量来自 API，不写死。pool 项包含 `symbol`, `code`, `name`, `exchange`, `group`, `assetClass`, `status`, `available`, `liquidity`, `periods`, `periodDepth`, `minBars`，以及保证金字段 `contractMultiplier`, `marginRate`, `marginPerLot`, `margin3Lots`, `marginSource`, `marginVersion`, `turnover`。交易所枚举：`SHFE`, `INE`, `DCE`, `CZCE`, `CFFEX`, `GFEX`。
- **保证金过滤（2026-12-21 用户确认）**：默认池（及获准的主连回退池）只保留 `3 × 最新价 × 合约乘数 × 保证金率 ≤ 20,000 元` 的标的（同一合约开 3 手）。pool response 必须含 `marginPolicy{lots:3, maxMarginYuan:20000, rateBasis:"company", marginSource, marginVersion, marginTableDate, priceField}`；`rateBasis` 已由用户在 2026-12-21 确认为 `"company"`（公司基础保证金率，359→176，v1 固定口径）；交易所基础（359→226）仅作历史参考，v1 不可选。静态乘数/保证金率表带来源、日期与版本；缺乘数/缺价/缺保证金的标的不静默放行（记 issue 或不入池）。已知限制：未计临近交割月加收、节假日/涨跌停临时提高保证金、期货公司对个人账户额外上浮（公司基础表已含一次公司上浮）。`poolVersion` 必须纳入保证金表版本与价格快照。P0 测算：国金期货《客户保证金基数表20261218》（2026-12-18），`筛选池_保证金测算明细_2026-12-21.csv`，14:25 `trade` 快照价（`preclose` 复核无临界翻转）。
- 扫描请求为 `{runId, source, contractType, fallbackReason, poolVersion, timeframe, lookback, conditions, scriptConfigs, dataCutoff, engineVersion}`。`scriptConfigs` 固定输入与声明属性，并含筛选副本 SHA-256 和规范化参数 SHA-256。
- 每个标的结果含 `symbol`, `status`, `conditions[]`, `matched`, `issues[]`, `barsCount`, `firstBarTime`, `lastBarTime`, `barsHash`。
- run 快照含请求字段、`startedAt`, `endedAt`, `counts`（`total/processed/succeeded/skipped/failed`）、结果版本与所有 bar 哈希。取消时计数允许剩余未处理，但必须有 `cancelled` 终态。
- issue code：`fetch_error`, `insufficient_bars`, `eval_error`, `missing_column`, `data_error`, `invalid_bars`, `timeout`, `cancelled`。issue 至少有 `code`, `message`, `retryable`；不得把 issue 记为不匹配。
- 事件 `run.started`, `run.progress`, `symbol.done`, `symbol.issue`, `run.done`, `run.error`, `run.cancelled`；事件必须有 `runId`, `seq`, `at`。进度计数守恒，旧 `runId` 的事件不能污染新 run。

## 5. 哈希、lookback 与快照规范（S0 冻结）

**规范化（RFC 8785 / JCS 子集）**：UTF-8、无空白、对象键按 UTF-16 code unit 递归升序、数字用 ECMAScript `Number::toString` 最短往返格式；`-0` 归一为 `0`；整数值不带小数点（`10.0 → 10`）；`NaN`/`Infinity` 禁止出现（出现即 `data_error`/`invalid_bars`）。**Python 的 `json.dumps` 不满足此规则**（`-0.0 → "-0.0"`、`10.0 → "10.0"`、`1e-7 → "1e-07"`），S3 Python 实现必须先经 RFC 8785 序列化器再哈希。测试向量见 `hash-vectors.json`（4 条，Node/Python 双重复算一致）。

- `barsHash`：输入为**本轮实际评估的完整已闭合 bar 窗口**——从数据源取回、按 §6 closed 规则以 `dataCutoff` 过滤、按时间严格升序、截取尾部 `lookback` 根后的全部 bar；每条按 `[time, open, high, low, close, volume]` 数组序列化（time 为 Unix 毫秒整数），整体作为数组按上述规范化后 SHA-256，小写 hex。不得只哈希首末或抽样。
- `parametersHash`：`scriptConfigs[].parameters` 对象按上述规范化（键排序）后 SHA-256；空对象 `{}` 的向量为 `44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a`。
- `lookback`：本次评估的**已闭合 bar 数量上限**（正整数）。数据路径先 closed 过滤（时钟 `dataCutoff`），再取尾部最多 `lookback` 根送入脚本；forming bar 永不进入脚本输入。`minBars` 判断基于过滤后实际可用 bar 数。
- `dataCutoff`：Unix 毫秒，本次 run 的**闭合判定时钟**（等价于 `/api/bars?closed=1&now=dataCutoff`）；同一 run 内所有 symbol 共用同一 `dataCutoff`，须记录在 run 请求与快照中，且 `dataCutoff <= startedAt`。`startedAt`/`endedAt`/`loggedAt` 均为 Unix 毫秒。
- `lookback` 与 `dataCutoff` 均在 run 快照中不可变；改变任一项使结果 stale（见下）。
- **空窗口 / 历史不足语义**：若按 `dataCutoff` 过滤后窗口为空，或可用 bar 数 `< minBars`（默认 1；脚本字段由字段目录给出），该 symbol **不执行脚本**：`status="issue"`，`issues` 含 `code="insufficient_bars"`，`barsCount=0` 或实际数，`firstBarTime`/`lastBarTime` 为实际首末（空窗口为 `null`），`barsHash=null`，`conditions=[]`，**不写 `matched`（不得记作 not_matched）**。空窗口/不足不得补零、补前值或用 forming bar 凑数。
- 结果 stale 条件：筛选条件、周期、交易所选择、poolVersion、scriptHash、脚本固定参数哈希、`dataCutoff`/`lookback` 或 engineVersion 改变。图表周期与当前图表标的不属于 stale 条件。

## 6. 闭合 bar（S0 冻结，S0 未改生产代码）

接口计划：`GET /api/bars?...&closed=1&now=<unix-ms>`；`now` 缺省为服务端当前时间，回放/测试可显式传固定时钟；**未传 `closed` 时保持图表既有行为（含 forming bar）**。判定使用数据源实际 bar 时间戳；无法对齐或无法证明闭合的 bar 一律剔除（issue 之外不返回），不得猜测。

时间戳语义（2026-12-21 实测，`P0_report.md` §5）：
- **M1/M5/M15/M30/H1**：`time` 是区间**结束时刻**标签（例：M1 09:01 首根；14:27 标签在 14:26 已出现）。闭合：`time <= now`。输入若出现 `(T-mins, T]` 区间不完整（数据缺失，如午休缺口）不改规则，照常按标签剔除。
- **H4**：由 H1 按 UTC epoch 4h 桶聚合，`time` 是**桶起点**（08:00/12:00/20:00）。闭合：`time % 4h == 0 && time + 4h <= now`；非 4h 对齐桶一律剔除。
- **D1**：`time` 为北京时间 00:00；`c` 为最后成交、`s` 为结算价，16:00 后 `_parse` 用 `s`。闭合：`time` 对齐北京 00:00（= UTC 前一日 16:00）且 `time + 16h <= now`（15:00–16:00 保守剔除，避免使用未切换的成交价）。
- **W1**：`time` 为该周首个交易日北京时间 00:00（假日周顺延，如 2026-10-08 周四）。闭合：北京时间下一自然周周一 00:00 `<= now`。
- **MO1**：`time` 为该月首个交易日北京时间 00:00。闭合：北京时间下月 1 日 00:00 `<= now`。
- 无法证明对齐的 bar 原因记为 `unaligned_*` 并剔除；不把“当天是周日/休市”当作通用闭合判据。
- 参考实现与用例：`.verify-1221/s0/closed_ref.py`、`fixtures/closed_cases.json`（34 例固定时钟，覆盖夜盘跨日/午休/周末/W1 假日周/月末/非对齐/空窗口）全部通过；实盘 14:28 抓取验证见 `P0_report.md` §6。

周期枚举：`M1`, `M5`, `M15`, `M30`, `H1`, `H4`, `D1`, `W1`, `MO1`。D2 等 N 日/N 周不进入 v1 目录，除非逐周期 TV 对拍通过并更新范围。

## 7. 前向日志（供 S6）

接口草案 `POST /api/screening/log`，本地追加、以 `runId` 幂等；落盘文件名/格式（建议 `data/screening_log.jsonl`）待用户确认。机器可读记录 schema：`forward-log.schema.json`（`schemaVersion="screen-forward-log-v1"`，三类记录 `oneOf`：`kind=run` 记所选交易所 `exchanges`（去重排序，非空）、`poolActiveTotal`（pool 内 active 标的数，按 symbol 去重，未按交易所筛选）、计数、逐已评估目标 `targetBars[{symbol,barsCount,firstBarTime,lastBarTime,barsHash}]`（按结果行顺序覆盖全部完成目标，无评估窗口时 `barsHash=null`）、条件快照与分母口径 `denominator{scanned,passed,pendingOutcomes}`；`counts.total` 为经所选交易所过滤并去重后的 targets 数（`<= poolActiveTotal`，零目标可为 0）；`kind=trigger` 每个命中行一条，含 `triggerId=runId:symbol:field:matchedBar.time`、条件快照、`matchedBar/evaluatedBar`、`triggerPrice`、`direction ∈ bullish|bearish|neutral|unknown`、`directionRule`、`barsHash`；`kind=outcome` 按 `horizon ∈ T+1|T+5|T+10` 记 `status ∈ pending|ready|unavailable`、`evaluatedAt`、`bar`、`returnPct`、`reason`）。样例：`fixtures/forward_log_sample.json`（5 条：run + trigger + T+1 ready + T+5 pending + T+10 unavailable）。`pending` 不进入完成样本分母。该接口属 S6，不在 S0 实现。**版本处理（2026-12-22 G4 初验后）**：在 `screen-forward-log-v1` 内为 `kind=run` 增补必填字段 `exchanges`/`poolActiveTotal`/`targetBars`（S6 服务端尚未实现、无存量日志，故不升版本号；S6 按更新后的 schema 实现）。

**S6 状态（2026-12-23）**：已实现 `POST /api/screening/log`（本机 Host/同源 Origin/`application/json`/1 MiB 守卫 → `hub/screen/forward.py::handle_post`；按 `runId` 指纹幂等 200 `duplicate`、不同 409、非法 400/413/415/403；追加式存储 `<data_dir>/screening_log.jsonl` + `screening_log.lock`，`<data_dir>` = 显式参数 → `TRADEX_DATA` → `<repo>/data`，即 §7 与计划书 §9 的建议路径，**仍待用户确认**）。`forward.py` 提供 T+1/T+5/T+10 计算（`bars.db` 只读、闭 bar 规则同 S1、W1/MO1 由 D1 经 `feeds/base.aggregate_daily` 折叠、月份合约到期/无效触发价 → `unavailable`；`pending`/`unavailable` 不计入率值分母；`ready` 为终态）与 `compute_stats`（`screen-forward-stats-v1`）。触发行仅来自事件类字段（`executor.js` 只对 `kind=event` 写 `matchedBar`），纯基础字段 run 只产 run 记录（`denominator.pendingOutcomes=0`）。详见 `S6_forward_api.md`、`S6_handoff_2026-12-23.md`、`S6_g6_checklist_2026-12-23.md`。

## 8. 执行宿主（S0 实测结论）

- 现状：`hub/hub.html` shell 自身不加载 `vela.bundle.js`（实测 top `VelaLab` 未定义、top bundle 资源 0）；图表 iframe `vela.html?...&embed=1` 加载 1 个 bundle（decoded 3,812,583 bytes）并注册 `VelaLab.PineWorkerEngine`。
- **选定方案：shell 按需动态加载**——仅在用户打开筛选面板时向 shell 注入 `/vela.bundle.js` 并创建 `PineWorkerEngine`；关闭筛选面板时不得加载 bundle、不得创建 worker、不得新增筛选相关请求（即保持当前基线零加载）。实测：注入加载 54.1 ms、JS heap +7.64 MB、注入本身不建 worker（targets 不变）；创建引擎后 +1 worker target。注意 `<script>` 标签无法卸载，若要求关闭后零常驻内存需改评隐藏 iframe 方案。
- 备选（未实测）：独立隐藏 `vela.html` iframe + 受控 postMessage 协议；成本为额外一份 bundle/引擎内存。
- 不在 S0 改 `hub/` 或 `vela.html` 生产代码；S1 实现动态加载时须做 bundle hash/SRI 校验、worker terminate 与错误降级（bundle 加载失败 → `fetch_error`/提示，不静默回退主连）。

## 9. Schema 与校验

- `contract.schema.json`（draft 2020-12）：run request / run result / pool response / run event / bars response 五类 `oneOf`；pool response 强制 `marginPolicy`，poolInstrument 强制 7 个保证金字段；run request 的 `scriptConfigs` 限 `maxItems 1` 且 v1 首期 `scriptId` 仅 `breaker-fvg`（单脚本来源约束）。S0 用自写 lightweight 校验器（draft 2020-12 子集，非官方 validator，本机无 `jsonschema`/`ajv`；标准库未使用，列为已知限制）验证 contract 8 合法 + 30 非法、forward-log 5 合法 + 8 非法全部按预期（合计 51/51，`.verify-1221/s0/schema_check.json`）；含非法样例 `pool_response_exchange_basis_rejected`（`rateBasis="exchange"` 被 enum 拒绝）、`run_request_two_scripts_rejected`（两个 scriptConfigs 被 maxItems 拒绝）、`run_request_script_not_in_v1_rejected`（`flux-charts` 被 scriptId enum 拒绝）与 `run_request_script_candidate_not_yet_allowed`（`agpro-series` 暂未进入 v1）。
- `contract.schema.json` 只校验 JSON 结构；条件类型规则（按 kind 的允许操作符、`is_true` 必带 `within`、非事件禁 `within`、`between` 端点顺序、`eq/neq` 数值相对容差 `1e-9`）、字段目录一致性、哈希与 closed-bar 规则必须由 S3 `contract.js` 与测试强制（见 §2、§3、§5、§6）。
- 机器可读契约 `contract.json` 汇总版本、枚举、规则表、哈希规范与宿主/HTF 结论；`P0_htf.md` 记录 clean pro PoC（仅路径可行，未纳入 v1）。
- 筛选副本与多 Worker 实测结论（`contract.json` 的 `screeningCopyFixtures`、`multiWorkerBenchmark`、`goNoGo` 字段；依据 `docs/screening/fixtures/screen_copies/manifest.json`、`.verify-1221/s0/p0_screen_copies.json`、`p0_multiworker.json`、`p0_multiworker_evaluable.json`；**注：2026-12-22 起第三方源码副本 copy A/B `.pine` 仅在仓库外本地 `.verify-1221/s0/screen_copies/`，仓库只保留 `manifest.json` 哈希/变换记录，不提交第三方源码；S2 正式副本仅在本地 `my-pine/screen/`**）：
  - 4 个原脚本无稳定命名 plots；冻结 copy A（仅追加命名 plots，`SIG_`/`ST_` 前缀，`display=display.data_window`）与 copy B（A + 关闭显示布尔输入 + 去除 plotcandle/plotshape/alertcondition）；`showUnicorn/showSB/showMTF` 是逻辑开关，必须保持 true 不得作为显示开关关闭。
  - 176 标的 × 600 根 M15 逐 bar 深比较 copy A vs B：对 copy B 的每个命名 plot 列（`SIG_*`/`ST_*`）在 A 中必须存在且逐 bar 值一致，mismatch = 0（update-m1d / breaker-fvg / flux-charts 各 392,696 格，agpro-series 687,218 格）；copy A 独有的绘图层/plotshape 列（B 已移除）不参与比较，仅记录其存在。
  - Node 单线程四脚本 copy A 208.01 s → copy B 147.68 s（−29.0%）；copy B 分脚本：update-m1d 53.64 s、flux-charts 59.79 s、agpro-series 21.48 s、breaker-fvg 12.77 s。
  - 真实 Chrome Headless（158.0.8127.108）`PineWorkerEngine` 多 Worker，176 池 copy B 四脚本 total：1/2/4/6/8 workers = 213.86 / 107.97 / 59.43 / 48.93 / 47.71 s，0 错误（4,696 次执行）；147 可评估子集 4/8 workers = 56.45 / 43.79 s。Worker 与 Node 3 标的 FNV 摘要一致（4 脚本全 match）。
  - G0 判定（历史，2026-12-21 早前四脚本口径）：以 `<10 s` 不调整衡量，一般口径（四脚本 / 最差两脚本 / 默认 2 并发）**未达标**，仅单脚本 breaker-fvg（4.01 s）与 agpro-series（6.86 s）达标、147 子集最优两脚本 breaker+agpro（9.66 s）勉强达标。
  - **G0 最终判定（2026-12-21 17:20 用户决定）**：v1 门槛改为“v1 单脚本（首期 breaker-fvg）+ 基础字段、2 条件、公司基础池 176（147 可评估）、参考机 8 workers `<10 s`”；breaker-fvg 实测 4.01 s（176）/3.88 s（147）**PASS**，G0 按修订范围通过；四脚本 47.71 s 仅作 v1.5 参考目标（≤60 s），不再是 v1 门槛。详见 `G0_acceptance_2026-12-21.md` 与 `contract.json` 的 `v1Scope`/`goNoGo`。

## 10. 引擎版本与工作树状态（2026-12-21 G0 复核更正）

- `hub/vela.bundle.js` 当前实际大小 **3,813,381 bytes**，SHA-256 `b46138552d8ce6f657ecc9e24ea82f3a5e354b78bda61ee077fed6356a7cfb60`（2026-12-28 因修复 PineTS 用户函数直接返回 `arr.get(k).field` 时 receiver 调用未转译、产生未声明变量 `hs` 的问题重建引擎 bundle；此前 12-25 的 `na.delete`/switch-IIFE 修复仍包含在内。旧记录以本行为准）。
- `engineVersion` 字符串应使用当前 bundle hash 前缀（示例：`vela-0.10.19/vela-pinets-0.3.5/pinets-0.13.1/bundle-b46138552d8c`）。
- pinets 工作树含 lead 未提交的 `time_close` 修复（截至 2026-12-21 未 commit）；G0 验收前须核对构建 pin 与 bundle 可复现性，本轮未改引擎依赖/未重建 bundle。
- 标准 `jsonschema`/`ajv` 未使用（本机未安装），仅自写子集校验器，属已知限制。
