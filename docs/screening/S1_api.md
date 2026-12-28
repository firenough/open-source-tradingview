# S1 API 文档：Pool 与闭合 bar（Screen v1）

> 状态：**S1 已交付并通过 G1 验收（2026-12-22）**；2026-12-22 用户确认的 S1 注意事项（低流动性、`poolVersion` 含 `asOf`、时间单位等）见 §1.7。依据 `docs/screening/contract.md` §4/§6、`contract.schema.json`、`筛选面板子任务交接说明_v2.md` S1 节。
> 实现：`hub/feeds/sina.py`（`pool_snapshot` 及辅助函数）、`hub/server.py`（`do_GET` 中 `/api/screening/pool` 路由与 `/api/bars` 的 `closed` 段）。
> 证据：`.verify-1221/s1/live_pool.json`、`.verify-1221/s1/live_closed.json`（隔离临时实例 + 真实新浪网络，2026-12-21 17:41 北京时间）。

## 1. `GET /api/screening/pool`

返回 `contract.schema.json` 的 **pool response**（`additionalProperties:false`，响应体不含任何额外字段）。

### 1.1 查询参数

| 参数 | 取值 | 说明 |
| --- | --- | --- |
| `contractType` | 省略 / `listed_month` / `main_continuous` | 省略 = 默认：优先当前挂牌月份合约；仅当月份清单请求失败且 24h 落盘池缓存无效时才回退主连。`main_continuous` 仅在月份清单不可用时有意义；月份可用时显式请求会返回 409。其他值 → 400。 |

不存在 `compact`、`limit`、`exchange` 等服务端过滤参数；调用方（S4/S5）拿到完整响应后自行按需筛选/展示。

### 1.2 成功响应（200）字段

顶层：`source`（固定 `"sina"`）、`contractType`（`listed_month` | `main_continuous`）、`fallbackReason`（`null` | `"month_list_unavailable"`）、`poolVersion`（64 位十六进制 sha256）、`asOf`（毫秒）、`marginPolicy`、`instruments[]`。

`marginPolicy`（固定值）：

```json
{"lots": 3, "maxMarginYuan": 20000, "rateBasis": "company",
 "marginSource": "国金期货《客户保证金基数表20261218》",
 "marginVersion": "2026-12-18-v1", "marginTableDate": "2026-12-18", "priceField": "trade"}
```

`instruments[]` 每项（全部必填）：

| 字段 | 含义 |
| --- | --- |
| `symbol` | `SINA_<code>`（如 `SINA_AP2704`），给 `/api/bars?symbol=` 用 |
| `code` | 新浪合约代码：月份合约 `^[A-Z]+\d{4}$`（如 `AP2704`）；主连回退 `*0`（如 `RB0`） |
| `name` | 品种中文名+月份（如 `苹果2704`）；主连回退为 `螺纹钢连续` 等 |
| `exchange` | `SHFE` / `INE` / `DCE` / `CZCE` / `CFFEX` / `GFEX` 之一（当前目录映射见 §5） |
| `group` | 沿用 `sina.SYMS` 的英文分组：`commodity` / `metal` / `energy` |
| `assetClass` | 固定 `"futures"` |
| `status` | 固定 `"active"`（退市不入池） |
| `available` | 固定 `true` |
| `liquidity` | 进池一律 `"normal"`；低流动性最低定义 = `volume` 或 `position` 缺失/≤0 时不入池。**这不等于严格流动性筛选**：成交量很小的远月合约仍可能入池并标 `normal`（v1 维持现状，不加数值阈值） |
| `periods` | 固定 `["M1","M5","M15","M30","H1","H4","D1","W1","MO1"]`（仅 v1 开放周期，N 日/N 周不出现） |
| `periodDepth` | 源级深度上限 `{"M1":1023,"M5":1023,"M15":1023,"M30":1023,"H1":1023,"H4":512,"D1":189,"W1":40,"MO1":10}` |
| `minBars` | 固定 `1` |
| `contractMultiplier` | 合约乘数（§5 表） |
| `marginRate` | 公司基础保证金率（0<r≤1，§5 表） |
| `marginPerLot` | `round(trade × multiplier × marginRate, 2)` |
| `margin3Lots` | `round(marginPerLot_raw × 3, 2)`，入池条件 `≤ 20000` |
| `marginSource` / `marginVersion` | 同 `marginPolicy` |
| `turnover` | `round(trade × multiplier × volume, 2)`（S1 定义，成交额近似，非交易所官方成交额） |

入池规则（`hub/feeds/sina.py::_pool_instrument`）：
1. 品种必须在 `SPECS`（36 品种）中，否则不入池；
2. 价格取新浪清单 `trade` 字段（`priceField="trade"`），缺失或 ≤0 不入池；
3. 月份合约要求 `volume`、`position` 均存在且 >0，否则视为低流动性不入池；主连回退不校验流动性（清单接口不带主连量仓）。这是**最低定义**，不代表严格流动性筛选：2026-12-22 用户确认 v1 维持现状、不临时加数值阈值。参考：14:25 快照的 176 个公司口径标的中，再要求 `volume≥100` 且 `position≥100` 会降到 135 个（会改池基准规模；以后要加阈值须重新定池规模/基准）；
4. `3 × trade × contractMultiplier × marginRate ≤ 20000`，否则不入池；
5. 单个标的缺价/低流动性/超保证金只丢该标的，**不触发整池回退**；
6. 标的按 `symbol` 升序排序；`code` 唯一；默认池绝不含 `*0` 主连。

### 1.3 `poolVersion` 生成规则

```
material = {
  "schema": "screen-pool-v1",
  "contractType": <listed_month|main_continuous>,
  "asOf": <int ms>,
  "mapping": [[product, exchange], ...]  # 按 sina.NODES 的 36 品种顺序
  "periods": ["M1",...,"MO1"],
  "periodDepth": {...},
  "marginPolicy": {...},                 # 含保证金表版本/日期/来源
  "instruments": [[symbol, code, exchange, group, assetClass, status, available, liquidity,
                   minBars, contractMultiplier, marginRate, marginPerLot, margin3Lots,
                   marginSource, marginVersion, turnover], ...]   # 已按 symbol 排序
}
poolVersion = sha256(json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
```

因此 `poolVersion` 随合约类型 / `asOf`（价格快照时间）/ 交易所映射 / 周期 / 保证金表版本 / 价格与成交量（每个标的字段）变化；相同输入与相同 `asOf` 稳定复算。测试 `hub/tests/screening_pool.py` 独立复算并覆盖变更敏感性。

**下游取池口径（2026-12-22 确认）**：接受 `poolVersion` 含 `asOf`（内存缓存 10s 过期后重新取价会变版本，即便清单相同）。S4/S5 只在打开筛选抽屉 / 手动刷新 / 池配置重载时取 pool，**不要 10s 定时轮询 pool**；run 以启动时的 `poolVersion` 快照为固定依据，发现版本变化只标记 stale 提示、**不自动重跑**。即使去掉 `asOf`，`marginPerLot`/`turnover` 也随价格变化而变版本，因此不做返工。

### 1.4 缓存与回退

- **内存缓存** `POOL_MEM_TTL=10s`：key 为 `requested_type or "default"`，按请求时间与缓存时间差 `<10s` 命中；命中时直接返回上次响应对象（`asOf` 不变）。
- **落盘池缓存** `DATA_DIR/sina_futures_pool.json`（`DATA_DIR = TRADEX_DATA or <repo>/data`）：只存月份清单原始行 `{"fetchedAt": ms, "rows": {product: [slim rows]}}`，TTL 24h；校验 36 品种齐全且每个至少含 1 个正确月份合约，否则视为无效（残缺/损坏缓存拒绝）。
- **默认路径**：36 品种清单并发（8 线程）成功 → 过滤 + 建池 → 写盘缓存 → `listed_month`, `fallbackReason=null`, `asOf=清单拉取时刻`。
- **清单失败**（任一品种请求异常 / 返回非列表 / 无月份合约）→ 读取 24h 内有效落盘缓存：有则按缓存 `fetchedAt` 建 `listed_month` 响应（`fallbackReason=null`）；无则进入主连回退。
- **主连回退**：逐品种取 `*0` 主连最新价（`history(product+"0","M1",5)` 末根 `close`），按同样保证金规则入池；响应 `contractType="main_continuous"`, `fallbackReason="month_list_unavailable"`, `asOf=当前请求时刻`。主连回退与月份合约**从不混池**。若 36 个主连全部无价（`instruments` 为空），抛 `PoolUnavailable("main_continuous_unavailable")` 且不缓存空结果。
- **显式 `contractType=main_continuous`**：月份清单可用（或有效缓存可用）时抛 `PoolUnavailable("month_list_available")`；不可用时返回主连回退。

### 1.5 错误

| HTTP | 响应体 | 场景 |
| --- | --- | --- |
| 400 | `{"error": "invalid contractType: <v>"}` | `contractType` 不是允许值 |
| 409 | `{"error": "pool unavailable: month_list_available", "reason": "month_list_available"}` | 月份可用时显式请求主连 |
| 503 | `{"error": "pool unavailable: main_continuous_unavailable", "reason": "main_continuous_unavailable"}` | 清单失败且主连全部无价 |
| 500 | `{"error": "<Class>: <msg>"}` | 其他未预期异常 |

### 1.6 真实样本（2026-12-21 17:41:52 北京时间）

- `GET /api/screening/pool` → 200，耗时 0.48s，schema 校验 0 错误。
- `contractType="listed_month"`，`fallbackReason=null`，`asOf=1797846112125`（2026-12-21 17:41:52）。
- `instrumentCount=176`（与 S0 公司口径测算 176 一致）：CZCE 85、DCE 68、SHFE 23；INE 当前 0 个入池（SC/LU 3 手保证金超 2 万，不是映射缺失）；CFFEX/GFEX 目录内无品种。
- `mainContinuousInPool=[]`，`badMargin=[]`；`poolVersion=9b2b0e99ec213858da240a252bffbf3cd1320cffe34b990ce3f75c3cd69736d1`（随价格/时间变化）。
- 样本首项 `SINA_AP2704`：`marginPerLot=6462.3`，`margin3Lots=19386.9`，`turnover=684655830.0`。

### 1.7 2026-12-22 确认口径（S1 注意事项）

- **低流动性**：v1 维持现状，只排除 `volume`/`position` 缺失或 ≤0 的标的；不临时加阈值。文档/UI 不要称其为“严格流动性筛选”；远月小成交量合约仍可能入池标 `normal`。参考：14:25 的 176 个公司口径标的若再要求 `volume≥100` 且 `position≥100` 会降到 135 个；以后加阈值需重新定池规模/基准。
- **`poolVersion` 含 `asOf`**：接受现状，v1 不改；S4/S5 取池只在打开抽屉/手动刷新/池配置重载时，不 10s 轮询；run 快照固定，版本变化只提示 stale、不自动重跑（详见 §1.3）。
- **时间单位**：`/api/bars` 返回的 `time` 是**秒**；`barsHash` 输入与图表路径是**毫秒**。S4 必须显式 ×1000 转毫秒后再写快照/算 `barsHash`；不要混用（S3/S4 测试需锁定该转换）。
- **维持现状/接受**：`status=active`、自写轻量 schema 校验器、CFFEX/GFEX 当前 0 标的、INE 公司口径下 0 标的、N 日/N 周继续隐藏（`periods` 仍只有 9 个开放周期）。

## 2. `GET /api/bars?...&closed=1`

在原有 `/api/bars` 查询参数（`source` / `symbol` / `tf` / `limit` / `to`）基础上新增两个可选参数：

| 参数 | 取值 | 说明 |
| --- | --- | --- |
| `closed` | `1` 或 `true` 开启；其他值/省略 = 旧行为 | 开启后按冻结规则剔除 forming 与无法证明闭合的 bar |
| `now` | 非负整数毫秒 | 仅 `closed` 开启时生效；**筛选业务时钟**：S4/S5/S6 每次 run 必须传 `now=dataCutoff`（同一 run 所有 symbol 同一值，见 `contract.md` §5/§6）。省略/空串 = 服务器当前时间，仅用于手工/临时 `closed=1` 读取，不用于筛选 run（H4/D1/W1/MO1 的 `bar.time` 是周期起点，缺 `now` 时会按服务器处理时刻误判闭合，G5-3） |

- **不传 `closed`（或 `closed=0` 等）时路径与响应与原来完全一致**：不校验 `tf`、不解析 `now`、不过滤，图表零回归。
- **时间单位**：本接口响应数组每根的 `time` 为 **Unix 秒**；S0 契约 `barsHash` 输入与图表路径 `run.series`/`rawBars.time` 为 **Unix 毫秒**。下游（S3/S4）必须显式 `×1000` 后再写快照或算 `barsHash`，不得混用（2026-12-22 确认）。
- **适用范围（已知限制）**：闭合规则按 SINA 期货 9 周期 / 北京时间会话定义，`closed=1` 目前对路由传入的任意 `source` 都套用同一规则（未按 source 限制）。screen v1 只调用 `source=sina`；其他 source 的交易时段不在 v1 覆盖范围，S3/S4 不要对非 sina source 使用 `closed=1`。
- **`closed` 开启时**：
  - `tf` 先规范化：`W`/`1W`→`W1`，`M`/`1M`→`MO1`，`W1`/`MO1` 保持；只接受 9 个开放周期（`M1/M5/M15/M30/H1/H4/D1/W1/MO1`）。`D2`/`D15`/`W2`/`M2`/`N2W`/`H2`/未知 → **400** `{"error": "unsupported timeframe for closed filter: <tf>"}`，且不发起任何 feed 请求。
  - `now` 非法（非整数、负数，如 `abc`、`-5`、`1.5`）→ **400** `{"error": "invalid now"}`，同样不触达 feed。
  - 业务时钟示例：H4 08:00 桶在 12:00 闭合；`dataCutoff=11:59:59.900`（`now=1797839999900`）时即使服务器处理时已过 12:00:00.100，也必须剔除该桶；测试 `screening_closed.py` 覆盖该 H4/D1 边界。
  - 获取 bars（原生周期走 `history_with_store`，`W*/MO1` 走 `derived_history` 由 D1 折叠）后再过滤；`to`/`limit` 语义不变，过滤只是从取回的窗口中去掉不满足闭合条件的 bar，因此条数可能少于 `limit`。
  - 响应仍是**纯 bars 数组**（不包裹对象）；`feedlog.http_bars` 记录过滤后的条数。
  - `time` 非数值 / 布尔 / 非有限值 / 缺失的条目一律剔除（`filter_closed_bars`）。

### 2.1 冻结闭合规则（`contract.md` §6，`fixtures/closed_cases.json` 34 例）

| 周期 | bar.time 语义 | 闭合条件（`t = bar.time × 1000`，`now` 毫秒） | 未闭合/剔除 reason |
| --- | --- | --- | --- |
| M1/M5/M15/M30/H1 | bar 结束时刻（北京时间） | `t <= now` | `end_time_after_now` |
| H4 | UTC-epoch 4h 桶起点 | `t % 4h == 0 且 t + 4h <= now`；不对齐则剔除 | `unaligned_h4_bucket` / `bucket_end_after_now` |
| D1 | 交易日北京 00:00 | `t 为北京 00:00 且 t + 16h <= now`（15:00–16:00 结算窗口保守剔除，16:00 起算闭合） | `unaligned_d1_midnight` / `day_settlement_after_now` |
| W1 | 周首个交易日北京 00:00 | `t 为北京 00:00 且下周一北京 00:00 <= now` | `unaligned_week_midnight` / `week_end_after_now` |
| MO1 | 月首个交易日北京 00:00 | `t 为北京 00:00 且下月 1 日北京 00:00 <= now` | `unaligned_month_midnight` / `month_end_after_now` |

### 2.2 实现入口（供测试/runner 引用）

- `hub/server.py`: `closed_reason(tf, t_ms, now_ms) -> (bool, reason)`、`closed_tf(tf)`、`closed_filter_clock(tf, now_raw=None) -> (canon, now_ms)`、`filter_closed_bars(tf, bars, now_ms)`。
- `filter_closed_bars` 不修改入参，返回保留的原 dict 列表。

### 2.3 真实样本（2026-12-21 17:41，服务器时钟 17:41 左右，已收盘）

5 个品种 `tf=M1&limit=120`，`closed=1` 与默认请求均 200：

| symbol | exchange | 默认条数/末根(BJ) | closed=1 条数/末根(BJ) | 固定时钟 `now=末根ms-1`（14:59:59）结果 |
| --- | --- | --- | --- | --- |
| SINA_AP2704 | CZCE | 120 / 15:00 | 120 / 15:00 | 119，末根 14:59（15:00 forming 被剔除） |
| SINA_C2701 | DCE | 120 / 15:00 | 120 / 15:00 | 119，末根 14:59 |
| SINA_CS2701 | DCE | 120 / 15:00 | 120 / 15:00 | 119，末根 14:59 |
| SINA_FG2701 | CZCE | 120 / 15:00 | 120 / 15:00 | 119，末根 14:59 |
| SINA_HC2701 | SHFE | 120 / 15:00 | 120 / 15:00 | 119，末根 14:59 |

`SINA_AP2704` 全 9 周期 `closed=1`（`limit=300`）：M1/M5/M15/M30/H1 各 300 根末根 15:00；H4 300 根末根 12:00；D1 166 根末根 2026-12-21 00:00；W1 35 根末根 2026-12-14 00:00（12-21 当周 bar 未闭合被剔除）；MO1 8 根末根 2026-11-02 00:00（12 月 bar 未闭合被剔除）。完整数据见 `.verify-1221/s1/live_closed.json`。

## 3. 给下游阶段的接口样例

### S4 runner

```js
// 1) 取池（默认月份优先；contractType/fallbackReason 写入 run 快照并让 UI 提示）
const pool = await (await fetch("http://127.0.0.1:8770/api/screening/pool")).json();
if (pool.contractType === "main_continuous") { /* 必须等用户确认才启动扫描 */ }

// 2) 按面板周期取闭合 bars（to=dataCutoff、now=dataCutoff、closed=1 必带；同一 run 共用同一 dataCutoff）
const url = `http://127.0.0.1:8770/api/bars?source=sina&symbol=${encodeURIComponent(inst.symbol)}`
  + `&tf=${panelTf}&limit=${lookback}&to=${dataCutoff}&now=${dataCutoff}&closed=1`;
const bars = await (await fetch(url)).json();   // 数组；错误时为 {error}
```

- `poolVersion`、`contractType`、`fallbackReason`、`asOf`、`marginPolicy.marginVersion` 应进入 run 快照/stale 判定。
- `now` 就是本次 run 的 `dataCutoff` 闭合判定时钟（不是只给测试用的固定时钟）；不要把未闭合 bar 当信号 bar。

### S5 UI

- 池列表直接用 `instruments`（已含中文名、交易所、分组、保证金字段、周期与深度）；按交易所筛选/计数在本地做。
- `contractType==="main_continuous" || fallbackReason==="month_list_unavailable"` 时展示回退提示并要求用户确认本次使用回退池。
- `periods` 只渲染这 9 个周期；`periodDepth` 可用于提示可用历史深度；`minBars` 当前恒为 1。
- 图中叠加筛选信号时 bars 走 `closed=1` 的同一口径（图表展示可继续用原接口，但筛选计算用 closed 结果），避免信号落到 forming bar。

### S6 日志 / 注册

- S1 不改 `/api/screening/log`，不改 `scripts/check_release.py`（S6 统一注册 `hub/tests/screening_pool.py`、`hub/tests/screening_closed.py`）。
- 建议日志/run 快照记录 `poolVersion`、`contractType`、`fallbackReason`、`marginPolicy.marginVersion`。

### curl

```bash
curl -s http://127.0.0.1:8770/api/screening/pool
curl -s "http://127.0.0.1:8770/api/screening/pool?contractType=listed_month"
curl -s "http://127.0.0.1:8770/api/bars?source=sina&symbol=SINA_MA2701&tf=M5&limit=200&closed=1"
curl -s "http://127.0.0.1:8770/api/bars?source=sina&symbol=SINA_MA2701&tf=W&closed=1&now=1797834397000"
```

## 4. 限制与说明

- 当前目录只覆盖 36 个新浪品种（SHFE/INE/DCE/CZCE），CFFEX/GFEX 暂无品种；交易所映射按 S0 证据固定。
- 默认池数量不硬编码，由实时清单 + 保证金规则决定；2026-12-21 17:41 样本为 176（与 S0 一致），价格波动后会变化。
- `turnover` 为 `trade × multiplier × volume` 的估算口径（`volume` 来自新浪清单），只用于展示/排序参考，不是交易所官方成交额。
- 池接口不做鉴权（与现有本地 hub 一致），受 `Host`/`Origin` 守卫保护，沿用现有跨站防护。
- `closed=1` 只过滤返回的 bars；不会改变 `bars.db` 写入（`history_with_store` 的落库行为不变）。
- 低流动性仅为最低定义（`volume`/`position` 缺失或 ≤0 才排除），不等于严格流动性筛选；v1 不加阈值（2026-12-22 确认）。
- `poolVersion` 含 `asOf` 的现状已接受；S4/S5 不得 10s 轮询 pool（2026-12-22 确认，见 §1.3/§1.7）。

## 5. 附录：36 品种参数与交易所映射（`hub/feeds/sina.py::SPECS`）

来源：国金期货《客户保证金基数表20261218》公司基础列 + `筛选池_保证金测算明细_2026-12-21.csv`；每个品种乘数与公司保证金率唯一，无冲突。

| 品种 | 交易所 | 合约乘数 | 公司保证金率 | 品种 | 交易所 | 合约乘数 | 公司保证金率 |
| --- | --- | ---: | ---: | --- | --- | ---: | ---: |
| RB | SHFE | 10 | 0.12 | HC | SHFE | 10 | 0.11 |
| I | DCE | 100 | 0.13 | JM | DCE | 60 | 0.16 |
| J | DCE | 100 | 0.16 | CU | SHFE | 5 | 0.15 |
| AL | SHFE | 5 | 0.15 | ZN | SHFE | 5 | 0.13 |
| NI | SHFE | 1 | 0.15 | AU | SHFE | 1000 | 0.23 |
| AG | SHFE | 15 | 0.22 | SC | INE | 1000 | 0.23 |
| FU | SHFE | 10 | 0.24 | LU | INE | 10 | 0.23 |
| TA | CZCE | 5 | 0.12 | MA | CZCE | 10 | 0.13 |
| PP | DCE | 5 | 0.12 | L | DCE | 5 | 0.12 |
| V | DCE | 5 | 0.12 | RU | SHFE | 10 | 0.14 |
| FG | CZCE | 20 | 0.14 | SA | CZCE | 20 | 0.14 |
| M | DCE | 10 | 0.11 | Y | DCE | 10 | 0.11 |
| P | DCE | 10 | 0.13 | C | DCE | 10 | 0.11 |
| CS | DCE | 10 | 0.10 | SR | CZCE | 10 | 0.10 |
| CF | CZCE | 5 | 0.11 | JD | DCE | 10 | 0.12 |
| LH | DCE | 16 | 0.12 | AP | CZCE | 10 | 0.13 |
| RM | CZCE | 10 | 0.12 | OI | CZCE | 10 | 0.12 |
| UR | CZCE | 20 | 0.13 | PF | CZCE | 5 | 0.12 |

入池快照的实际保证金与成交额按清单实时 `trade`/`volume` 计算，见 §1.6。
