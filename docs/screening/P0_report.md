# Screen S0 P0 可行性报告（2026-12-21 更新）

> 记录时间：2026-12-21（北京时间下午；含保证金公司口径确认、筛选副本优化与真实多 Worker 基准、17:20 单脚本 v1 决定）。状态：**G0 已于 2026-12-21 17:20 按修订后的 v1 单脚本范围通过（`G0_acceptance_2026-12-21.md`），S1 已开放**。本文只记录已取得证据；未实测项明确标注未验证。
> 临时证据：`.verify-1221/s0/*.json`；验证脚本与中间产物均不进入生产代码。本轮未改 `hub/`、`scripts/`、`feeds/`、`my-pine/` 生产代码，未改 `runtime-data`。

## 1. 摘要

| 检查 | 当前结论 | Gate 状态 |
|---|---|---|
| Vela/Pine 无图表执行与 plots 读取 | Node `PineEngine`、真实浏览器 `PineWorkerEngine`(Worker)、Vela 图表 `runScript` 三路径均跑通；`getContext(['plots'])` 返回逐 bar `{time,value}` | **通过** |
| 三路径一致性 | 同输入 200 根 fixture；公共 5 列 × 最后 3 根 `maxAbsDiff=0`，`mismatches=[]`；Worker/Node 另含 `FIX_CHAR/FIX_SHAPE` 一致（图表路径不保留 plotchar/plotshape） | **通过**（目标 ≥3 根、≤1e-9） |
| 四脚本基准 / v1 单脚本门槛 | 全量池 359 标的 × 600 根 M15 单线程 wall **451.66 s**（历史）；公司基础 176 池原始脚本 **213.54 s** → 筛选副本优化后 Node 单线程 **147.68 s**（-29.0%）；真实浏览器 8 workers 四脚本 **47.71 s**（176 池）/ **43.79 s**（147 可评估子集）；v1 单脚本门槛实测：**breaker-fvg 4.01 s（176）/3.88 s（147）**、agpro-series 6.86 s（候选）；见 §4 | **v1 门槛（单脚本 breaker-fvg + 基础字段、2 条件、公司池 176、8 workers <10s）PASS，G0 按 17:20 修订范围通过**；旧四脚本口径仅历史参考/v1.5 目标 |
| 月合约优先池 / 主连 fallback | 2026-12-21 14:25:58 北京时间，36 个品种接口全部成功，**359 个月份合约**（shfe 113 / dce 126 / ine 18 / czce 102），429=0、超时=0；列表含 `*0` 连续项但不入池 | **实测通过**（CFFEX/GFEX 当前 0 标的，36 品种全为商品） |
| 保证金过滤（2026-12-21 新规则） | 同一合约 3 手保证金 ≤ 20,000 元；**用户已确认采用公司基础口径：176**（SHFE 23/DCE 68/CZCE 85/INE 0），v1 固定 `rateBasis="company"`；交易所基础 226（SHFE 35/DCE 88/CZCE 101/INE 2）仅作参考；来源国金期货 2026-12-18 保证金表，14:25 `trade` 价 | **口径已确认并固定；基准见 §4** |
| 筛选副本优化（copy A→B） | 4 个 S0 筛选副本：copy A（原脚本+命名 plots）vs copy B（仅显示布尔开关默认 false、去图表专用 plotcandle/plotshape/alert）；176×600 bar 逐 bar 比较 4 脚本 mismatch **0**；Node 单线程 208.01 s → **147.68 s**（-29.0%）；见 §4.2 | **输出一致性通过；v1 只保留 breaker-fvg 列，update-m1d/flux-charts 留 v1.5** |
| 真实多 Worker（Chrome Headless） | 1/2/4/6/8 个独立 `PineWorkerEngine`（真实 Web Worker），176 池四脚本：213.86 / 107.97 / 59.43 / 48.93 / **47.71 s**；147 可评估子集 8 workers **43.79 s**；0 错误；Worker 输出与 Node 摘要一致；见 §4.3 | **实测完成；扩展性 4→8 worker 饱和，见 §4.4** |
| v1 周期数据深度 | M1/M5/M15/M30/H1 每标的约 1023 根（M1 仅约 5 天，为接口 lookback 硬上限）；H4 512 根；D1 189；W1 40；MO1 10（MA2703，14:26） | **实测完成** |
| closed bar | 34 个固定时钟用例全部通过参考实现断言；实盘 14:28 抓取按规则剔除 forming bar；闭合规则冻结在 `contract.md` §6 | **通过** |
| clean pro HTF | Node/Worker/图表三路径 3 boxes/3 labels 完全一致；`fetchSeries` 注入可行；默认 `tf="1"` 必须显式传参；详见 `P0_htf.md` | **PoC 通过；纳入 v1 需范围变更 + 用户确认** |
| 求值宿主 | hub shell top 无 `VelaLab`、0 bundle 资源；frame 加载 1 个 bundle(3,812,583 bytes)；shell 动态注入 bundle 54.1 ms、+7.64 MB JS heap、未建 worker；创建引擎后 +1 worker target | **实测完成，建议 shell 按需动态加载** |
| 契约 Schema / 前向日志 Schema | 自写 draft 2020-12 子集校验器：**51/51** 合法/非法样例通过（含 `rateBasis="exchange"` 被拒、两个 scriptConfigs 被拒、`flux-charts`/`agpro-series` scriptId 被拒）；4 条 hash 向量 Node+Python 复算一致 | **通过**（轻量校验器，非标准库；标准库未用列为已知限制） |
| G0 验收（2026-12-21 17:20） | 用户决定 v1 单脚本来源（首期 breaker-fvg 4 事件列）、分层性能目标、S1 立即开工；G0 按修订范围记通过，S2 等 S1/G1 | **G0 PASSED；S1 开放，S2 关闭**（`G0_acceptance_2026-12-21.md`） |
| TV 对拍 | `hub/tests/timeframe_agg.py` 复跑 PASS（W1 47/47；MO1 11/12，1 月屏除外）；`sina_months.py` PASS；N 日/N 周无 TV 导出数据保持隐藏 | **通过（既有范围）** |

**一句话结论**：S0 技术证据链已闭合，无“路径不可行”阻断；保证金口径固定公司基础（176）。筛选副本优化把 Node 单线程四脚本从 208.01 s 降到 147.68 s（-29.0%，输出逐 bar 一致），真实 8-worker 四脚本 **47.71 s（176）/43.79 s（147）**；按 2026-12-21 17:20 用户决定，**v1 改为单脚本来源、首期只开放 breaker-fvg 4 个事件列**，其 8 workers 实测 **4.01 s（176）/3.88 s（147）** 满足 `<10s`，**G0 按修订范围通过，S1 开放**；agpro-series 6.86 s 为下一候选，update-m1d/flux-charts 留 v1.5（四脚本 47.71 s 仅作 v1.5 参考目标 ≤60 s）。默认阈值、许可、前向日志落盘、H4 口径等挂账项不阻塞 S1，但须在 S2 正式列目录前收口（§10）。

## 2. 引擎与协议证据

- 运行环境：Node `v24.15.0`（绝对路径 `"/c/Program Files/nodejs/node"`）；浏览器：本机无头 Chrome（CDP 9222）；隔离 hub 实例 `TRADEX_DATA=.verify-1221/data`，端口 8791（静态服务 8771 根目录 `open-source-tradingview-main`）；主服务 8770 未动。
- 依赖版本：`@luxalgo/vela 0.10.19`、`@luxalgo/vela-pinets 0.3.5`、`pinets v0.13.1`（commit `57d4da38…`）；`hub/vela.bundle.js` 当前实际 **3,812,583 bytes**，SHA-256 `4161e267a3aa54ea271574224bfb142ed28ba886b55773c2de49f945a108adc7`（旧记录 3,811,815 / `636cec00…` 已过时，以此为准；与旧 baseline 仍不一致，S1 需核对构建 pin）。pinets 工作树含 lead 未提交的 `time_close` 修复（截至 2026-12-21 未 commit）；本轮未改引擎依赖、未重建 bundle。
- `getContext(['plots'])` 返回逐 bar `{time,value}`；实测 `getContext(['vars'])` 返回结构为 `{language, phase, barIndex, meta, plots, variables, warnings}`，**变量末值在 `ctx.variables`**（不是 `ctx.vars`）。
- `PineWorkerEngine.execute({prepared, market, bars, inputs, props, mode:'static', fetchSeries}, handlers)`：worker 经 postMessage 发 `{kind:'fetchSeries', reqId, symbol, timeframe, range}`；宿主 `PineWorkerEngine` 取第一个带 `req.fetchSeries` 的 session 调用 `fetchSeries(symbol, timeframe, range)`，返回 bar 数组；`range={from,to}`；`isChartSeries` 同标同周期走主 bars；Worker 会话层缓存数据，warm 时不再向宿主发请求（实测 `calls` 为空）。
- 图表路径 `ws.chart.runScript(source,{id,inputs})`：`run.series` 完整逐 bar，`run.plots` 末值；**图表路径会过滤 plotchar/plotshape**（fixture 三路径 keys：图表 5 列，Worker/Node 7 列）；图表路径 `__pineDebug` trace 含 `model`（boxes/labels 计数）与 `run.vars`。
- 图表路径读取来源限制保持：v1 只从 `getContext(['plots'])` 读字段，图形模型（box/label）不作为字段来源（clean pro PoC 读取 model 仅用于一致性对拍）。

## 3. 三路径一致性（#61）

Fixture：`fixtures/p0_three_path_bars.json` = 图表路径 `SINA_MA2703` M15 最后 200 根 rawBars（毫秒，`1797831900000..1797833700000`）；Pine：`fixtures/screen_p0_fixture.pine`。脚本：`.verify-1221/s0/p0_chart_path.py`、`p0_node_path.mjs`、`p0_worker_path.py`、`p0_compare.py` → `p0_compare.json`。

| 路径 | 输入 | 耗时 | 键 |
|---|---|---|---|
| Vela 图表（8791 `vela.html?pineDebug=1`） | 图表实际 1098 根 M15（下标 1097，time 1797833700000） | `run.ms=6825` | `FIX_CLOSE, FIX_BULL_EVENT, FIX_SMA3, FIX_HIDDEN, FIX_DATA_WINDOW`（5 列；无 CHAR/SHAPE） |
| 真实 Chrome Worker（8771 fixture） | 200 根 | 0.25 s（页面 ready） | 7 列（含 `FIX_CHAR, FIX_SHAPE`） |
| Node PineEngine v24.15.0 | 200 根 | prepare 7.77 ms / total 50.36 ms | 7 列 |

最后 3 根（time `1797831900000 / 1797832800000 / 1797833700000`）逐值一致：

| 列 | 三根值（三路径相同） |
|---|---|
| `FIX_CLOSE` | 3196 / 3198 / 3196 |
| `FIX_BULL_EVENT` | 0 / 1 / 0 |
| `FIX_SMA3` | 3194.6666666667 / 3197 / 3196.6666666667 |
| `FIX_HIDDEN` | 3196 / 3198 / 3196 |
| `FIX_DATA_WINDOW` | 6392 / 6396 / 6392 |
| `FIX_CHAR`（Worker/Node） | false / true / false |
| `FIX_SHAPE`（Worker/Node） | false / true / false |

`maxAbsDiff` 全 0（`FIX_SMA3: 0.0`），`mismatches: []`，`chartRunPlotsVsSeriesConsistent: true`，`ok: true`。图表路径 `run.plots` 末值与 `run.series` 末根一致。

历史记录更正：旧报告“Python 请求链路超时”结论仅适用于当日上午；下午 14:25 同机 Python（`.venv/Scripts/python.exe`）36 品种全部成功（见 §5），不再作为阻断。

## 4. 四脚本真实池基准（#64，2026-12-21 G0 修改意见后更新）

执行方式：Node 单线程 `PineEngine`；每脚本 `prepare` 一次，再按 pool 顺序逐标的 execute（首标的 cold，其余 warm）；`console.log/info/warn` 在 execute 外临时静默；脚本 `.verify-1221/s0/p0_bench.mjs`，输入为 14:29 抓取的 M15×600 根快照（`pool_bars_M15_600.json` 及其保证金过滤子集，同一批 bars，未重新联网取数）。

### 4.1 公司基础池（176 标的）原始脚本基准（2026-12-21 G0 修改意见）

池由 `筛选池_保证金测算明细_2026-12-21.csv` 的 `pass_company`/`pass_exchange` 与同一批 bars 快照生成：`pool_bars_M15_600_company176.json`（176 标的，其中 29 个不足 600 根、最短 57 根）与 `pool_bars_M15_600_exchange226.json`（226 标的，39 个不足 600 根）。结果文件 `p0_bench_company176.json`、`p0_bench_exchange226.json`。

**公司基础保证金率口径（176 标的，用户 2026-12-21 确认，v1 固定口径）**

| Script | prepare ms | cold ms | warm mean / median / p95 / max ms | worst 标的 | total (s) | wall (s) | plot keys（176/176） | errors |
|---|---:|---:|---|---|---|---:|---:|---|---:|
| `update-m1d` | 124.65 | 1147.42 | 592.98 / 621.8 / 712.5 / 1033.21 | MA2709 1033.21 | 104.92 | 105.10 | 0 列 | 0 |
| `breaker-fvg` | 25.77 | 219.67 | 112.92 / 120.1 / 140.59 / 164.46 | SA2702 164.46 | 19.98 | 20.07 | 7 列 | 0 |
| `flux-charts` | 63.00 | 736.97 | 389.57 / 408.63 / 527.22 / 681.25 | V2706 681.25 | 68.91 | 69.03 | 4 列（`plotshape#0`–`#3`） | 0 |
| `agpro-series` | 46.63 | 221.57 | 108.86 / 105.81 / 157.02 / 189.29 | CS2709 189.29 | 19.27 | 19.34 | 0 列 | 0 |

- 176×4=704 次执行全部成功，0 error；四脚本 wall 合计 **213.54 s（约 3 分 34 秒）**。

**交易所基础保证金率口径（226 标的，仅历史参考，v1 不采用）**

| Script | prepare ms | cold ms | warm mean / median / p95 / max ms | worst 标的 | total (s) | wall (s) | plot keys（226/226） | errors |
|---|---:|---:|---|---|---|---:|---:|---|---:|
| `update-m1d` | 122.55 | 1099.8 | 558.11 / 591.85 / 655.69 / 722.57 | SA2703 722.57 | 126.67 | 126.80 | 0 列 | 0 |
| `breaker-fvg` | 33.54 | 240.97 | 111.94 / 119.81 / 137.26 / 151.49 | CS2701 151.49 | 25.43 | 25.46 | 7 列 | 0 |
| `flux-charts` | 52.36 | 686.96 | 361.26 / 377.25 / 470.49 / 644.51 | V2706 644.51 | 81.97 | 82.03 | 4 列 | 0 |
| `agpro-series` | 25.58 | 227.3 | 103.62 / 101.45 / 158.46 / 189.07 | V2711 189.07 | 23.54 | 23.57 | 0 列 | 0 |

- 226×4=904 次执行全部成功，0 error；四脚本 wall 合计 **257.86 s（约 4 分 18 秒）**。

**原始脚本 go/no-go（2026-12-21 早前口径）**：G0 目标为“实际可用月份合约池 × 2 条件（不含网络）< 10 s”。单线程实测公司池 213.54 s、交易所池 257.86 s（交易所口径仅参考），明确未达标；当时 8 路理想线性估算约 26.7 s / 32.2 s。后续按用户指示做了筛选副本优化与真实多 Worker 基准，见 §4.2–§4.4。

口径限制：lookback=600 下公司池 29 个、交易所池 39 个标的不足 600 根，按 `minBars` 规则会记 `insufficient_bars` 而非执行；有效可评估池公司 ≤147、交易所 ≤187。未测 100/200 等更小 lookback、未测 2 条件求值成本。脚本 SHA-256 与 §4.5 一致（本次重跑记录在 `p0_bench_company176.json` / `p0_bench_exchange226.json` 的 `hash` 字段，均未变）。

### 4.2 筛选副本优化（copy A vs copy B，Node 单线程，176 公司池 × 600 根 M15）

按用户 2026-12-21 指示，在公司基础 176 池上（不进一步缩脚本/标的/lookback）做“筛选副本”优化。副本（S0 时生成；2026-12-22 起第三方 `.pine` 仅存仓库外本地 `.verify-1221/s0/screen_copies/`，不进 git；S0 性能与列输出 fixture，**不是** S2 正式交付；`my-pine/` 原脚本未改），生成与变换清单见 `docs/screening/fixtures/screen_copies/manifest.json`：

- **copy A（最小改造）**：原脚本 + 末尾追加命名输出列（`display=display.data_window`），原视觉/告警调用全部保留。`update-m1d`: `SIG_UNI_LONG_FORMED` / `SIG_UNI_SHORT_FORMED` / `SIG_UNI_LONG_TRIG` / `SIG_UNI_SHORT_TRIG`；`breaker-fvg`: `SIG_UNI_FORM` / `SIG_UNI_TAP` / `SIG_UNI_HIT` / `SIG_UNI_FAIL`；`flux-charts`: `SIG_BUY` / `SIG_SELL` / `SIG_TP` / `SIG_SL`（取原始 `*AlertTick`，不经 `initRun`/告警开关门控；原 4 个无 title plotshape 保留）；`agpro-series`: 事件 flag `SIG_NEW_BULL` / `SIG_NEW_BEAR` / `SIG_TRIG_BULL` / `SIG_TRIG_BEAR` / `SIG_TP` / `SIG_SL` + `ST_PENDING`（`f_pendingCount()`）——S0 临时列名，最终命名/度量列属 S2。
- **copy B（优化筛选副本）**：在 copy A 上（1）仅把**只影响显示**的布尔输入默认改 false（关盒/线/标签/面板/背景/告警等，清单见 manifest）；（2）删除图表专用输出：`breaker-fvg` GLOW CANDLES 块（7 个 plotcandle）、`flux-charts` 4 个 plotshape、各脚本 alertcondition 与告警开关。
- **不能当显示开关关闭的输入**：`update-m1d` 的 `showUnicorn` 实际门控 unicorn 确认逻辑（`if showUnicorn and not b.isUni and uniFound` → 置 `b.isUni`/`confUni`），关掉会改变信号（首轮 A/B 对比因此出现 1373 个单元差异，已改为保留 `showUnicorn=true`）；`showSB`（挂起块检测）、`showMTF`（PDH/PDL/PWH/PWL 入流动性池，参与 raid 检测）同为逻辑开关，保持 true。其余脚本的显示开关逐一核对后关闭。

**输出一致性验证**（`screen_copy_verify.mjs`，Node；176 标的 × 600 bar）：copy A 与 copy B 的筛选列（以 copy B 的命名为准，确认每列在 copy A 中存在）逐 bar 逐值深比较（`time`/`value`，NaN==NaN）四脚本 mismatch 均为 **0**（update-m1d 392,696 单元；breaker-fvg 392,696；flux-charts 392,696；agpro-series 687,218）。copy B 各列非零单元数（176×600 bar 合计）：update `LONG_FORMED` 501 / `SHORT_FORMED` 451 / `LONG_TRIG` 208 / `SHORT_TRIG` 213；breaker `FORM` 591 / `TAP` 431 / `HIT` 412 / `FAIL` 215；flux `BUY` 153 / `SELL` 42 / `TP` 68 / `SL` 40；agpro `NEW_BULL` 773 / `NEW_BEAR` 740 / `TRIG_BULL` 613 / `TRIG_BEAR` 611 / `TP` 697 / `SL` 521（`ST_PENDING>0` 25,809 单元）。

| Script | copy A total (s) | copy B total (s) | 降幅 | copy B warm mean / median / p95 / max ms | worst（copy B） | errors |
|---|---:|---:|---:|---|---|---:|
| `update-m1d` | 95.87 | 53.64 | -44.0% | 303.16 / 321.35 / 360.78 / 461.87 | JD2706 461.87 | 0 |
| `breaker-fvg` | 20.63 | 12.77 | -38.1% | 72.09 / 73.94 / 87.20 / 113.93 | MA2708 113.93 | 0 |
| `flux-charts` | 69.30 | 59.79 | -13.7% | 338.57 / 357.08 / 444.44 / 551.95 | V2706 551.95 | 0 |
| `agpro-series` | 22.21 | 21.48 | -3.3% | 121.49 / 120.29 / 181.12 / 205.94 | CS2709 205.94 | 0 |
| **合计** | **208.01** | **147.68** | **-29.0%** | — | — | 0 |

- copy B 单线程四脚本合计 **147.68 s**（原始脚本 213.54 s，-30.8%；同轮 copy A 208.01 s，-29.0%）。`flux-charts`（59.79 s）与 `update-m1d`（53.64 s）仍是主要成本：关闭绘图/面板只省 13.7% / 44.0%，说明主要耗时在脚本逻辑与引擎解释执行，而非绘制对象。
- 证据：`.verify-1221/s0/p0_screen_copies.json`、`docs/screening/fixtures/screen_copies/manifest.json`、`.verify-1221/s0/screen_copies/`（本地副本，不进仓库）、`make_copies.py`、`screen_copy_verify.mjs`。

### 4.3 真实多 Worker 基准（Chrome Headless，2026-12-21）

环境：无头 Chrome 158.0.8127.108（CDP 9222，`--headless=new`，禁用后台节流）；页面临时文件 `.verify-1221/s0/bench_workers.html` 由本地静态服务（127.0.0.1:8773，tradex 根目录，仅本轮）提供，加载 `hub/vela.bundle.js`；机器 Intel i7-9700K，8 物理核 / 8 逻辑核。页面创建 N 个独立 `VelaLab.PineWorkerEngine`（每个 1 个真实 Web Worker），每 worker 预先对四个 copy B 脚本各 `prepare` 一次（compile-once），然后用共享任务队列逐脚本把标的动态分发给各 worker（`execute` → `getContext(['plots'])` → `stop`；任务包含 600 根 bars 的 postMessage 发送与 plots 取回）。计时从创建引擎开始，包含引擎创建、prepare、全部执行与取回，不含页面加载与取 bars。

| workers | prepareAll (ms) | update-m1d (s) | breaker-fvg (s) | flux-charts (s) | agpro-series (s) | 四脚本 total wall (s) | 加速比 |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 203.7 | 78.94 | 20.56 | 82.03 | 32.12 | 213.86 | 1.00× |
| 2 | 217.0 | 39.12 | 11.12 | 41.25 | 16.27 | 107.97 | 1.98× |
| 4 | 262.2 | 21.45 | 5.78 | 23.10 | 8.84 | 59.43 | 3.60× |
| 6 | 501.2 | 18.41 | 4.33 | 18.92 | 6.76 | 48.93 | 4.37× |
| 8 | 443.0 | 17.85 | 4.01 | 18.54 | 6.86 | 47.71 | 4.48× |

**147 个可评估标的子集**（挑出 bars≥600 的标的；对应真实 `minBars` 跳过 29 个短历史标的）：

| workers | prepareAll (ms) | update-m1d (s) | breaker-fvg (s) | flux-charts (s) | agpro-series (s) | 四脚本 total wall (s) |
|---:|---:|---:|---:|---:|---:|---:|
| 4 | 324.0 | 20.56 | 5.44 | 22.54 | 7.59 | 56.45 |
| 8 | 453.2 | 16.90 | 3.88 | 16.78 | 5.78 | 43.79 |

- 全部运行 0 错误（176 池 5 档共 3,520 次执行 + 147 子集 2 档 1,176 次执行 = 4,696 次）。
- Worker 路径输出校验：3 个标的（AP2704/AP2705/C2701）四脚本的 Worker 结果摘要（FNV-1a，与 Node 同算法）与 Node copy B 完全一致：update-m1d `1741826886`、breaker-fvg `2980002980`、flux-charts `853064866`、agpro-series `263280431`。
- 扩展性观测：4→8 workers 仅从 59.43 s 降到 47.71 s（3.60×→4.48×），单任务中位耗时随 workers 上升（update 455→788 ms、flux 481→866 ms），8 物理核未线性扩展；瓶颈疑似浏览器主线程对每任务 600-bar 对象做 postMessage 结构化克隆/回传（同池 Node 单线程 update warm mean 303 ms vs Worker@1 median 455 ms）。S3 若要提吞吐：worker 自行取 bars、TypedArray/Transferable 打包、一批多标的合并消息、减少 getContext 往返。
- 证据：`p0_multiworker.json`、`p0_multiworker_evaluable.json`、`bench_multiworker.log`、`bench_workers.html`、`bench_multiworker.py`。

### 4.4 本轮 go/no-go（用户指示：<10s 不调整，按公司池结果评估）

G0 门：`实际可用月份合约池 × 2 条件（不含网络）< 10s`；公司基础池 176（按 minBars 实际可评估 147）。本轮最快配置（8 workers，copy B）：

| 场景 | 176 池 wall (s) | 147 可评估子集 wall (s) | <10s? |
|---|---:|---:|---|
| 四脚本全跑（A/B 覆盖 4 个不同脚本） | 47.71 | 43.79 | **否** |
| 2 个不同脚本条件：最差组合 update-m1d + flux-charts | 36.39（17.85+18.54） | 33.68（16.90+16.78） | **否** |
| 2 个不同脚本条件：最好组合 breaker-fvg + agpro-series | 10.87（4.01+6.86） | 9.66（3.88+5.78） | **仅 147 子集勉强达标；176 池否** |
| 单脚本 + 基础字段：breaker-fvg | 4.01 | 3.88 | 是（8 workers） |
| 单脚本 + 基础字段：agpro-series | 6.86 | 5.78 | 是（8 workers） |
| 单脚本 + 基础字段：update-m1d | 17.85 | 16.90 | **否** |
| 单脚本 + 基础字段：flux-charts | 18.54 | 16.78 | **否** |
| 规范默认并发 2 workers，四脚本全跑 | 107.97 | 未测 | **否** |

注：两个脚本组合按两脚本分别实测 wall 相加（同池顺序执行的上界；总工作量不变时与并行调度等价）；所有数字均为 copy B（优化筛选副本），原始脚本更慢（§4.1/§4.2）。2 条件谓词求值本身成本未测（预计可忽略，S3）。

**结论（历史，旧四脚本门槛）**：在“2 条件需要 2 个不同脚本”或“条件落在 update-m1d / flux-charts”的一般口径下，<10s **未达标**；只有“单脚本 breaker-fvg 或 agpro-series”及“breaker-fvg + agpro-series 组合且跳过短历史标的”在 8 workers 下达标（后者 9.66 s 仅勉强）。

**17:20 最终决定**：v1 门槛改为“v1 单脚本（首期 breaker-fvg）+ 基础字段、2 条件、公司基础池 176（147 可评估）、参考机 8 workers `<10 s`”；breaker-fvg 4.01 s / 3.88 s **PASS**，G0 按修订范围通过（`G0_acceptance_2026-12-21.md`）。四脚本 47.71 s 降为 v1.5 参考目标（≤60 s 后台任务），不再作为 v1 门槛。

### 4.5 全量月份池 359 标的基准（历史对照，2026-12-21 前）

数据：`pool_bars_M15_600.json` = 359 个实际月份合约各取 M15 600 根（8 线程 7.83 s 全成功；bar 数 min 23 / median 600 / max 600 / **51 个不足 600 根**，源数据见 §5）；`p0_bench.json`。

| Script（SHA-256 前 12） | prepare ms | cold ms | warm mean / median / p95 / max ms | worst 标的 | 359 标的 total (s) | wall (s) | plot keys（359/359） | errors |
|---|---:|---:|---|---|---|---:|---:|---|---:|
| `update-m1d` (`922dd852545f`) | 133.29 | 1157.54 | 606.48 / 635.21 / 757.0 / 895.35 | AG2706 895.35 | 218.28 | 218.42 | 0 列（`{}`） | 0 |
| `breaker-fvg` (`898aca543b8b`) | 32.17 | 228.27 | 114.54 / 119.39 / 141.01 / 151.61 | I2704 151.61 | 41.23 | 41.27 | 7 列（Candles, Glow mask, Glow band 1–4, Glow wick） | 0 |
| `flux-charts` (`a253199b1015`) | 121.19 | 736.6 | 416.46 / 427.14 / 587.79 / 865.01 | RU2707 865.01 | 149.83 | 149.96 | 4 列（`plotshape#0`–`#3`，无稳定 title） | 0 |
| `agpro-series` (`82f04d53c0d1`) | 74.89 | 368.72 | 116.12 / 116.35 / 170.13 / 209.52 | FU2708 209.52 | 41.94 | 42.02 | 0 列（`{}`） | 0 |

- 四脚本 wall 合计 **451.66 s**；359×4=1436 次执行 0 error。未加保证金过滤前的历史基线，仅作对照，不作为 G0 结论。
- 补充：全量池基准的 8 路理想线性约 56 s（该粗估仅历史参考）。

### 4.6 其他历史参考

- 旧合成烟测（600 根合成 bar × 单标的，历史参考，不作为月份池基准）：`update-m1d` prepare 120.80 / first 1050.7 / warm median 623.9 / 0 plots；`breaker-fvg` 32.11 / 220.0 / 127.7 / 7 keys；`flux-charts` 52.98 / 426.8 / 234.2 / 4 keys（当时为 `plotshape#0-3`）；`agpro-series` 20.29 / 132.1 / 49.5 / 0 plots。
- 当前源脚本 SHA-256：`update-m1d 922dd852545f67de17af7417d6f792d45a00d2b24cd985f7a77d25fda2635840`；`breaker-fvg 898aca543b8b17f5b4db0947f938fea98533fa83689178bedccffda85af5e646`；`flux-charts a253199b1015e731ed25c8b84fee0214b2d8a387d890a58a550bf277cefe9bbf`；`agpro-series 82f04d53c0d155efa4fb5435cef1dc6728d01a1093636983597f9eb360f6c7ee`；`clean pro 2aec39af8c0ac246a4d21e22396233d3fa0930eb3bbfdcc95ca39a1916e8e9a8`。

## 5. SINA 池 / 深度 / 时间戳语义（#62）

**月份池快照**（`p0_pool_snapshot.json`，2026-12-21 14:25:58 北京时间，隔离 8791 经项目 API/直连列表）：

- 36 品种全部成功（errors `[]`），**359 个月份合约**；按产品：RB12 HC11 I12 JM12 J8 CU12 AL12 ZN12 NI12 AU8 AG12 SC10 FU12 LU8 TA11 MA12 PP12 L12 V12 RU10 FG12 SA12 M8 Y8 P12 C6 CS6 SR6 CF6 JD12 LH6 AP7 RM7 OI6 UR12 PF11。
- 交易所映射（产品→交易所）：`shfe 113 / dce 126 / ine 18 / czce 102`；**CFFEX、GFEX 当前 0 个标的**（36 品种均为商品期货）。
- 列表行字段：`symbol, exchange, name, trade, settlement, presettlement, open, high, low, close, bidprice1, askprice1, bidvol1, askvol1, volume, position, ticktime, tradedate, preclose, changepercent, bid, ask, prevsettlement`；连续项 `*0` 全部存在但不入池。
- 流动性（359 标的列表快照）：`volume` min 1 / p10 12 / p25 194 / median 5228 / max 2,137,811；`position` min 3 / p10 95 / p25 926 / median 20,422 / max 1,953,531；`volume/position/trade` 均无 0 或缺失。`volume>=1: 359, >=10: 326, >=100: 278, >=1000: 230, >=10000: 153`。
- 时效：所有行 `tradedate=2026-12-21`（无退市/无 0 成交证据）；`ticktime` 10:12:27–14:25:48。
- 列表并发：4/6/8 worker × 36 品种：1.318 / 0.611 / 1.132 / 0.356 s，36/36 成功，429=0，超时=0，p50 75–129 ms（`p0_pool_concurrency.json`）。
- S0 时无 `/api/screening/pool`；S1 已按本报告数据实现（列表字段派生 status/liquidity/periods/depth、保证金过滤、poolVersion 规则，见 `S1_api.md`）。

**保证金过滤（2026-12-21 用户确认，G0 修改意见）**：

- 规则：同一合约开 3 手保证金 `3 × 最新价 × 合约乘数 × 保证金率 ≤ 20,000 元`。来源：国金期货《客户保证金基数表20261218》（2026-12-18 标准，交易所基础/公司基础两列）；逐合约明细 `筛选池_保证金测算明细_2026-12-21.csv`；价格用 14:25:58 `trade` 快照，`preclose` 复核入池数量相同、无临界翻转。
- 结果：公司基础保证金率 **176/359（49.0%）**：SHFE 23 / DCE 68 / CZCE 85 / INE 0；18 个品种通过（RB12 HC11 TA11 MA12 PP12 L12 V12 FG12 SA12 M8 C6 CS6 SR6 JD12 AP2 RM7 UR12 PF11）。交易所基础保证金率 **226/359（63.0%）**：SHFE 35 / DCE 88 / CZCE 101 / INE 2（LU 两个）。口径已由用户 2026-12-21 确认为**公司基础**（v1 固定），交易所基础仅保留为参考；本报告保留两口径数据，但以公司口径为基准。
- 已知限制：未计临近交割月加收、节假日/涨跌停临时提高保证金、期货公司对个人账户额外上浮（公司基础表已含一次公司上浮）。
- 新池在 M15 lookback=600 下的历史长度：公司池 176 个中 29 个不足 600 根（min 57）→ 有效可评估 ≤147；交易所池 226 个中 39 个不足 600 根 → 有效可评估 ≤187。

**深度表**（`p0_depth.json`，14:26 抓取；新浪每标的每分钟接口最多约 1023 根）：

| symbol | M1 | M5 | M15 | M30 | H1 | H4 | D1 | W1 | MO1 |
|---|---|---|---|---|---|---|---|---|---|
| MA2703 | 1023（4.99 天，12-16 14:39→12-21 14:26） | 1023（20.7 d） | 1023（62.2 d） | 1023（129.7 d） | 1023（255.7 d） | 512 | 189 | 40 | 10 |
| RB2705 | 1023 | 1023 | 1023 | 1023 | 888 | 444 | 148 | 31 | 8 |
| SC2701 | 1023（4.03 天） | 1023（13.2 d） | 1023（39.6 d） | 1023（83.2 d） | 1023（151.2 d） | 442 | 231 | 49 | 12 |

- 新浪分钟/小时接口单标的 lookback 硬上限约 **1023 根**（M1≈5 天、M15≈62 天、H1≈256 天）；请求 `limit=100000` 仍只返回 1023。
- 全池 M15×600 根抓取：8 线程 7.83 s 全部成功（359/359）；51 个标的不足 600 根（新合约历史短，记 `insufficient_bars`）。
- `/api/bars` 并发（隔离 8791，36 品种首月 M15×600）：4/6/8 worker 2.21 / 1.19 / 1.19 / 0.83 s，全部 OK，**429=0、超时=0**，p50 178–203 ms，max 690.4 ms（`p0_bars_concurrency.json`）。

**时间戳语义（本次实测结论）**：

- **分钟/小时 bar 是区间结束时刻标签**：M1 首根 09:01、末根 14:27 在 14:26:37 已出现（forming/未来标签）；M5/M15/M30/H1 的 10:00/10:45/11:15/13:45/14:15/14:45/15:00 由 M1 聚合验证区间为 `(T-mins, T]`；M1 在 10:00–10:30 缺 10:16–10:30 共 15 分钟（数据源缺失），聚合后 M15 10:45 只覆盖 10:31–10:45。
- **D1**：行 `time` 为北京时间 00:00；`c` 为最后成交、`s` 为结算；16:00 后 `_parse` 用 `s`；盘中最后一根仍为上一交易日（如 12-21 14:26 时最后 D1=12-18 00:00）。
- **H4**：由 `resample(hourly,'H1','H4')` 按 UTC epoch 4h 桶聚合，时间标签为**桶起点**（08:00/12:00/20:00…）；最后 12:00 桶为盘中 forming。H4 与交易所交易时段不对齐（跨交易日/夜盘），仅在契约中按实际桶定义冻结，不对齐的 bar 一律剔除。
- **W1/MO1**：由 D1 按北京时间日历聚合，`time` 为该周/该月首个交易日 00:00。
- 既有检查：`hub/tests/timeframe_agg.py` 复跑 PASS（W1 47/47、MO1 11/12，1 月屏除）；`sina_months.py` PASS。N 日/N 周无 TV 导出数据，保持隐藏。

## 6. 闭合 bar（#63）

规则参考实现：`.verify-1221/s0/closed_ref.py`；固定时钟用例：`fixtures/closed_cases.json`（34 例，version `s0-closed-v1`，frozenAt 2026-12-21）；实盘：`closed_live.json`。

| 周期 | 闭合判据（`time` 为 bar 时间戳毫秒，`now` 为判定时刻毫秒） |
|---|---|
| M1/M5/M15/M30/H1 | `time <= now`（bar 时间为结束时刻标签） |
| H4 | `time % 4h == 0 && time + 4h <= now`（桶起点标签） |
| D1 | `time` 对齐北京时间 00:00 且 `time + 16h <= now`（15:00–16:00 保守剔除，因 `c` 尚未切换为结算价） |
| W1 | `time` 为北京时间首个交易日 00:00 且下周一 00:00 <= now（假日周顺延到实际周区间） |
| MO1 | `time` 为首交易日 00:00 且下月 1 日 00:00 <= now |
| 无法对齐/无法证明 | 一律剔除（`unaligned_*` 原因），不当作闭合 |

- 固定时钟 34 例：覆盖 M1/M5/M15/M30/H1/H4/D1/W1/MO1 的 forming/边界/夜盘跨日/午休/周末/W1 假日周（2026-10-08 周四）/月末/非对齐/空窗口，参考实现输出 `expectedClosedTimes` 全部断言通过。
- 实盘验证（2026-12-21 14:28:38，`closed_live.json`）：
  - MA2703：M1 1023→1023；M5 1023→1022（剔 14:30）；M15 1023→1022（剔 14:30）；M30 1023→1022（剔 14:45）；H1 1023→1022（剔 15:00）；H4 512→511（剔 12:00）；D1 189（不动）；W1 40（不动）；MO1 10→9（剔 2026-12-01）。
  - SC2701：M30 1023→1022（剔 14:45）；H1 1023→1022（剔 14:45）。
- 接口计划：`GET /api/bars?...&closed=1&now=<unix-ms>`；未传 `closed` 保持图表既有行为（含 forming bar）。`now` 缺省取服务端当前时间；测试/回放可显式传入固定时钟。S0 未改 `hub/feeds/sina.py` 或 `/api/bars` 生产代码；S1 已按本规则在 `hub/server.py` 实现 `/api/bars?closed=1&now=` 并用 34 例固定时钟离线测试覆盖（见 `S1_api.md`、`hub/tests/screening_closed.py`）。

## 7. 执行宿主实测（#65）

脚本 `.verify-1221/s0/p0_host.py` → `p0_host.json`；隔离 8791 `hub.html` + 无头 Chrome。

| 场景 | 结果 |
|---|---|
| hub 基线（打开 `hub.html` 等 frame `labChart` 就绪后 3 s） | top `typeof VelaLab = "undefined"`；top bundle 资源 0；frame src `vela.html?symbol=SINA_MA0&tf=D1&embed=1`；frame `VelaLab` 存在；frame bundle 资源 1 个（decoded 3,812,583 bytes，duration 33 ms）；frame bars 2906；JSHeapUsed 16,671,348；worker targets 残留 4（之前调试 tab 遗留） |
| shell 动态注入 `/vela.bundle.js` | 加载 54.1 ms；注入后 `VelaLab` 为 object；**未新建 worker**（worker targets 4→4）；JSHeapUsed 24,343,280，**+7,644,432 bytes（约 7.29 MiB）**；随后 `new VelaLab.PineWorkerEngine()` + prepare 46.9 ms + execute 25.5/5.4 ms，创建引擎后 worker targets 4→5（+1）；注入 bundle 的 resource 记录只有 duration 2 / decoded 0（脚本注入非 navigation 缓存路径，以实际 lib 加载为准） |
| 独立 Worker fixture 页 | 页面 ready 0.25 s，navDuration 106 ms；bundle 1 个（decoded 3,812,583，21 ms）；JSHeapUsed 7,506,644；输出 `ok:true, bars:200` |

**宿主结论（建议，不改生产代码）**：
1. **首选：shell 按需动态加载 bundle**——筛选面板打开时才向 shell 注入 `/vela.bundle.js` 并 `new VelaLab.PineWorkerEngine()`；关闭筛选时不加载 bundle、不建 worker、不发新增请求（当前 hub 基线即零加载，已实测 top bundle 资源 0）。代价：首次开启约 +0.05 s 加载 + 约 7.3 MiB heap，引擎 Worker 另计；筛选面板可持有引擎实例并复用 `prepared`（每脚本 prepare 一次）。需 S1 设计 bundle 的 SRI/hash 校验与卸载策略（关闭面板时 terminate worker，但脚本标签无法卸载；若要求“关闭后零常驻内存”需重新评估隐藏 iframe 方案）。
2. 备选：**独立隐藏 Vela iframe**（隔离清楚，可整页关闭释放内存），但会再加载一份 3.81 MB bundle 与图表引擎（+内存），且需新增 postMessage 协议；未实测。
3. 不选：从 hub shell 直接调用图表 iframe 内的 `PineWorkerEngine`（目前无受控端口，需改 vela 生产代码，违反 S0 边界，且与图表生命周期耦合）。

## 8. clean pro HTF（#64-HTIF）

详见 `P0_htf.md`。要点：`request.security(syminfo.tickerid, tf, f_unicorn(), lookahead_off)`，`tf` 默认 `"1"` 且为 Pine tf 字符串直传；无 `fetchSeries` 时跨周期输出空；注入 **毫秒** 时间戳并按 `from/to` 截断的 `fetchSeries` 后，Node/Worker/图表三路径在 1023 根 M15 + 505 根 H1 输入下框/标签坐标与文本完全一致（3 boxes / 3 labels）；增量成本约 +10～30 ms/标的，Worker 缓存后 warm 0 次数据请求；图表路径 `runScript` 4.9 s 且无 plots（需 S2 筛选副本输出 plots 字段）。**仅证明路径可行，不自动进入 v1。**

## 9. 契约 / Schema / 前向日志 / 哈希

- `contract.schema.json`：run request（listed_month / main_continuous + fallbackReason 条件约束；`scriptConfigs maxItems 1` 且 `scriptId` 仅 `breaker-fvg`）、run result、pool response、run event、bars response。自写 draft 2020-12 子集校验器 `validate_schemas.py`：**8 个合法样例 + 30 个非法样例**全部按预期判定（非法样例含缺字段/多字段/回退不一致/条件数越界/坏 op/坏 hash/坏交易所/坏周期/负 volume/缺 marginPolicy/坏 rateBasis/`rateBasis="exchange"` 被拒/坏 lots/缺保证金字段/坏 marginRate/两个 scriptConfigs 被拒/`flux-charts` 被拒/`agpro-series` 候选暂未允许等）；pool response 强制 `marginPolicy`（`rateBasis` 枚举固定为 `["company"]`）、poolInstrument 强制 7 个保证金字段。
- `forward-log.schema.json` + `fixtures/forward_log_sample.json`：run / trigger / outcome 三类记录（`oneOf`），5 条样例全部合法，8 个非法样例（未知 kind、坏交易所、缺 barsHash、坏 horizon/status、3 条件、负计数、坏 schemaVersion）全部拒绝。
- Schema 校验结果：`.verify-1221/s0/schema_check.json`（**51/51**，`ok:true`）。限制：自写校验器只覆盖 draft 2020-12 子集，非官方 `jsonschema`/`ajv`；本机未安装标准校验库，未用标准库交叉验证。
- `hash-vectors.json`：4 条向量（bars-basic、bars-number-edges、parameters-basic、parameters-nested-unicode），canonical 字符串用 Node v24.15.0 `JSON.stringify` + 递归排序键产生，SHA-256 由 Node `crypto` 和 Python `hashlib` 双重复算一致；规范化规则冻结为 RFC 8785 (JCS) 子集：`-0→0`、整数值不带小数点、ECMAScript 最短往返数字格式（`1e-7`、`1e+21`）。**警告**：Python `json.dumps` 默认 `-0.0`、`10.0`、`1e-07` 与 JS 不同，S3 的 Python 实现必须先做 RFC 8785 数字规范化。
- `contract.json`：新增机器可读契约（周期、字段规则、closed 规则表、哈希规则、宿主结论、版本/状态）。

## 10. 剩余未决项（需用户/后续阶段决定，S0 不猜）

1. **性能口径（已决，2026-12-21 17:20）**：v1 一次 run 最多一个脚本来源，首期只开放 breaker-fvg 的 4 个事件列；v1 门槛为单脚本 + 基础字段、2 条件、公司池 176（147 可评估）、参考机 8 workers `<10s`，breaker-fvg 4.01 s / 3.88 s PASS，G0 按修订范围通过。`agpro-series`（6.86 s）为下一候选，待确认并冻结列名；`update-m1d`/`flux-charts` 退出 v1 留 v1.5（四脚本 47.71 s 仅作 v1.5 参考目标 ≤60 s）。
2. **默认阈值**：`fields.md`/`fields.json` 的 `defaultCondition` 仍是占位草案（如 `bar.open gt 0`），需用户逐项确认；`within=5` 为初始草案。
3. **筛选副本正式化（S2）**：本轮 S0 的 copy A/B（现仅存仓库外本地 `.verify-1221/s0/screen_copies/`，仓库只留 `manifest.json`）是 S0 性能与列输出 fixture（含 S0 临时列名，如 agpro 的 `SIG_NEW_BULL` 等）；S2 须在 `my-pine/screen/` 产出正式副本、冻结列清单、agpro readiness/状态/入场止损目标度量列、≥3 处图表标记对照、事件真值占比核验；注意 update-m1d 的 `showUnicorn`、`showSB`、`showMTF` 是逻辑开关，正式副本不得当显示开关关闭。（2026-12-22 注：S2 已交付 `breaker-fvg` 正式副本与列清单，见 `columns/breaker-fvg.md`、`S2_handoff_2026-12-22.md`；agpro-series 仍为候选。）
4. **前向日志存储格式**：`forward-log.schema.json` 已冻结记录结构，落盘形态（建议 `data/screening_log.jsonl` 追加日志）属 S6，待确认。
5. **clean pro 是否纳入 v1**：PoC 通过但属范围变更，需用户确认并建立筛选副本、输出 plots 字段、周期映射表与 `supportedPeriods`（默认不纳入）。
6. **许可证/来源核验**：四脚本与 clean pro 来源/许可未在本轮核验（S2 前需确认）。
7. **N 日/N 周**：无 TV 导出数据，保持隐藏，不进入 v1 目录。
8. **H4 交易时段口径**：现按 UTC epoch 桶起点定义并剔除无法证明的 bar；若用户希望按交易所时段重采样，属 S2 数据改造，需另行确认。
9. **CFFEX/GFEX**：当前 36 品种池无中金所/广期所标的；若未来纳入需扩展品种列表与交易所映射。
10. **Worker 配置与扩展性**：S3/S4 并发按可用逻辑核、上限 8（参考机 8 workers；不得用旧默认 2 作为达标配置）；4→8 workers 仅 59.43→47.71 s 的饱和现象疑似主线程结构化克隆瓶颈（§4.3），S3 设计数据通道时参考 v1.5 目标。
11. **未测项**：2 条件谓词求值成本（预计可忽略，S3）、Worker 堆内存、100/200 等更小 lookback、4 workers 下 147 子集的 2 脚本组合实测（现有为按脚本 wall 相加）。
12. **引擎/构建状态**：`hub/vela.bundle.js` 现为 3,812,583 bytes / `4161e267…`（旧记录已更正）；pinets 工作树还含 lead 未提交的 `time_close` 修复，G0 验收前需核对 `engineVersion` 与构建 pin。
13. **保证金数据已知限制**：未计临近交割月加收、节假日/涨跌停临时提高、个人账户额外上浮；S1 已把保证金表静态保存进 `hub/feeds/sina.py`（带来源/日期/版本 `2026-12-18-v1`），`poolVersion` 纳入表版本与价格快照（见 `S1_api.md`）。

## 11. 复核与边界

- 本轮所有证据来自隔离实例（8791 / 8771 / 9222）与 Node v24.15.0；未改生产代码，未写 `runtime-data`（使用 `.verify-1221/data` 副本）。按 G0 修改意见同步更新了项目根目录的 `筛选面板任务计划书_v1.4.md` 与 `筛选面板子任务交接说明_v2.md`（仅规则/交接文档）。
- 网络验证：全部真实网络（Sina 列表接口、`/api/bars`、图表路径、Worker）；未用 mock/缓存代替月份池基准。
- 未 commit / push；`docs/screening` 为唯一文档改动目录。

**G0 判定（2026-12-21 17:20）**：G0 已按修订后的 v1 单脚本范围**通过**（`G0_acceptance_2026-12-21.md`）；S1 已开放并由本轮完成实现/测试（`S1_api.md`、`S1_handoff_2026-12-21.md`）；**S2 仍关闭，等 S1/G1 验收**。默认阈值、许可、前向日志落盘、H4、clean pro、agpro 第二脚本等挂账项见 §10。
