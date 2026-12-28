# Screen S0 — clean pro HTF（request.security / fetchSeries）PoC 报告

> 记录时间：2026-12-21（北京时间下午）。状态：**PoC 路径已验证可行；是否纳入 v1 属于范围变更，未获用户确认，不自动进入 v1**。
> 证据文件（临时目录，不改生产代码）：`.verify-1221/s0/htf_poc_node.json`、`htf_worker.json`、`htf_worker_chart.json`、`htf_chart.json`、`htf_poc.mjs`、`p0_htf_worker.py`、`p0_htf_worker_chart.py`、`p0_htf_chart_probe.py`。
> Fixtures（`docs/screening/fixtures/`）：`p0_htf_bars.json`（SINA_AG2701 M15 600 根 + H1 800 根，秒）、`p0_htf_chart_bars.json`（图表路径 SINA_AG2701 M15 1023 根 rawBars，毫秒）、`p0_htf_worker_fixture.html`（`?bars=chart` 用图表 1023 根 + 按 from/to 过滤 H1 并转毫秒）。

## 1. 结论摘要

| 项 | 结论 |
|---|---|
| 指标 | `ict unicorn model clean pro.pine`，SHA-256 `2aec39af8c0ac246a4d21e22396233d3fa0930eb3bbfdcc95ca39a1916e8e9a8` |
| 调用点 | 单处 `request.security(syminfo.tickerid, tf, f_unicorn(), lookahead=barmerge.lookahead_off)`；`inputs.tf` 默认字符串 `"1"`，周期映射为 **Pine tf 字符串直传**，无周期表换算 |
| 无 fetchSeries | 跨周期（tf=60）输出空（0 box / 0 label），只有同周期（tf=15）能出 4 box / 4 label |
| 注入 fetchSeries | 跨周期可出结果；数据单位为毫秒（与图表 rawBars 一致），range `{from,to}` 为毫秒，返回须按 `from/to` 截断并保持毫秒时间戳 |
| 三路径一致 | 图表路径（隔离 8791，1023 根 M15，tf=60）与真实 Chrome Worker、Node PineEngine 在相同输入（1023 根 M15 毫秒 + 505 根 H1 毫秒）下：**3 boxes / 3 labels 数值完全一致** |
| 额外成本 | Node：tf=60 + fetch 首跑 56.89 ms，warm 56.01/58.38 ms（对比同输入无 fetch 无输出）；Worker：首跑 176 ms（prepare 58.1 ms），warm 85/80.8/68.7 ms；每次仅 1 次 `fetchSeries` 调用，Worker 内置缓存后 warm 调用次数为 0 |
| 图表路径特征 | `runScript` ms≈4933 ms（图表路径含渲染开销，明显慢于 Worker/Node）；`plots` 为空（脚本只画 box/label），输出需从 `run.vars` 末值/图形模型读取，不能从 plots 取；`run.vars` 末值 `lastBullBar=383, lastBearBar=779, tf='60'` |
| 建议 | **仅证明路径可行**。纳入 v1 前需：范围变更 + 用户确认；S2 为脚本建立筛选副本（输出须改为可读 plots 字段）；HTF 字段的 `supportedPeriods`、`minBars`、成本与缓存策略单独冻结。 |

## 2. 周期映射与数据范围语义

- `tf` 是 Pine 周期字符串（`"1"`, `"5"`, `"15"`, `"30"`, `"60"`, `"240"`, `"D"`, `"W"`, `"M"` 等）。clean pro 的默认 `"1"` 表示主图周期为 1 分钟时必须显式传图表周期；若直接用默认值，结果不是面板周期语义。
- Worker 协议（vela-pinets 0.3.5 `PineWorkerEngine.execute` 的 `fetchSeries` 选项）：engine 通过 postMessage 发 `{kind:'fetchSeries', reqId, symbol, timeframe, range}`；宿主 `fetchSeries(symbol, timeframe, range)` 返回 bar 数组（`{time,open,high,low,close,volume}`）。同标同周期（`isChartSeries`）走主 bars，不发请求。
- 实测请求形态：`{symbol:'SINA_AG2701', timeframe:'60', range:{from:<ms>, to:<ms>}}`；图表 1023 根窗口 `from=1791822600000`（约 1023×15min 前）`to=now`；600 根夹具 `from` 由引擎按输入 bars 起点计算（秒输入时是秒值，属夹具单位问题，实际运行时统一毫秒）。
- 返回时间戳单位与宿主返回值一致：图表路径 `LabFeed.history` 用毫秒，Node/Worker 夹具返回 `time*1000`（毫秒）。若返回秒，引擎绘图与图表不一致（PoC 首版即因此 0 绘图，修正后一致）。
- 缓存：Worker 对同一 `fetchSeries` 请求有内部缓存（`rememberRefusals` 仅缓存 refusal；数据级缓存由 `PineWorkerEngine.serveFetch`/session 侧完成——实测 warm 时 `calls` 为空，不再向宿主发请求）。图表路径每次 `runScript` 是否复用缓存未单独测量；Node 每次 execute 需宿主自行缓存。

## 3. 三路径对拍数据（结论一致）

统一输入：`SINA_AG2701` M15 共 1023 根（图表 rawBars 毫秒），`tf='60'`；H1 经 `fetchSeries` 返回 505 根（毫秒，截断到 `from..to`）。

| 路径 | 输入 | 耗时 | 结果 |
|---|---|---|---|
| Node PineEngine（`htf_poc_node.json` 第 4 条） | 1023 根 M15 + 505 根 H1(ms) | first 56.89 ms，warm 56.01 / 58.38 ms | box `{left:382,right:1022,top:9308,bottom:9007}`、`{609,628,11058,10865}`、`{778,1022,10855,10703}`；label x=383 BUY、x=610 SELL、x=779 SELL |
| 真实 Chrome Worker（`htf_worker_chart.json`） | 同上（`?bars=chart`） | first 176 ms（prepare 58.1 ms）；warm 85 / 80.8 / 68.7 ms | 同上 3 boxes / 3 labels，`calls` warm 时 0 次 |
| Vela 图表路径（`htf_chart.json`，隔离 8791 `vela.html?pineDebug=1`） | 图表实际加载 1023 根 M15 + `LabFeed.history` H1 | `runScript` ms=4933 ms | `__pineTrace` model：labels 3 / boxes 3；`run.vars`：`lastBullBar=383, lastBearBar=779, tf='60'`；plots `{}` |

说明：
- 图表路径图形坐标依赖可见区域/价格刻度，本次图表与 Worker/Node 的 box 坐标逐项一致（都是同一份 rawBars、无缩放差异）；label 文本一致（`🦄 Unicorn BUY/SELL`）。
- 图表路径 `ms=4933` 含整图重算与渲染（`pineDebug`），不能当作纯执行成本；Node/Worker 数据为纯执行成本。
- 600 根夹具（`p0_htf_bars.json`，秒）仅用于 Node/Worker 早期验证：tf=15 无 fetch → 4 boxes/4 labels；tf=60 无 fetch → 0；tf=60 + fetch（H1 799 根，秒）→ Node 1 box + 1 label（`{263,599,13134,12980}`，x=264 BUY），Worker 同结果；因夹具单位/窗口与图表不同，**最终一致性以 1023 根毫秒三路径对拍为准**。

## 4. 额外耗时与成本

- Node（same 600-bar fixture）：同周期 tf=15 首跑 122.59 ms；跨周期 tf=60 + fetch 首跑 64.27 ms，warm 56.23/46.33/42.88 ms；单次请求 0.52 ms（799 根）。
- Worker：同周期 34.3 ms（prepare 已做）；tf=60 + fetch 首跑 67.6 ms（prepare 已做）+ 一次 0.1 ms 的 fetchSeries 调用，warm 60.1/53.6/54.4 ms。
- 结论：HTF 的**增量执行时间约 +10～30 ms/标的量级**（相对同脚本同周期），主要成本仍是脚本本身；跨周期数据请求在缓存命中后为 0 次，未命中时单次为 1 次（每标的 1 个二级周期）。未测多标的池级 HTF 吞吐与内存；S2 若纳入需补测。

## 5. 风险与未决

1. **范围**：v1 首批脚本明确不含 `request.security`；clean pro 纳入需用户确认范围变更，且要建立筛选副本（plots 可读信号字段、参数/哈希、字段目录、`supportedPeriods`）。
2. **数据一致性**：`fetchSeries` 必须由宿主提供（hub shell 需自己的 SINA adapter 或消息桥接图表 iframe）；返回单位/`from..to` 语义、同标同周期走主 bars 的边界必须由契约与测试固定（已见“单位错→0 绘图”“未按 from 过滤→与图表不一致”）。
3. **周期映射**：Pine `tf` 字符串（`"15"/"60"/"240"/"D"`…）与面板周期枚举（`M15/H1/H4/D1`…）的映射须由 S2 契约表固定；默认 `"1"` 不得省略传参。
4. **图表路径限制**：clean pro 无 plots，图表路径 `run.vars`/图形模型不是 v1 允许的读取来源（contract §1：只从 `getContext(['plots'])` 读取）；因此若纳入，筛选副本必须输出 plots 字段，而不是读取 box/label 图形对象。
5. **性能**：图表路径 4.9 s/标的不适合作为执行宿主；Worker/Node 路径需按池规模（359 标的）另测。

## 6. 复现方式

- Node：`"/c/Program Files/nodejs/node" .verify-1221/s0/htf_poc.mjs`（需先用 `.verify-1221/s0/htf_find.mjs` 生成输入；输出 `htf_poc_node.json`）。
- Worker：静态服务 8771 + 无头 Chrome 9222，`.venv/Scripts/python.exe .verify-1221/s0/p0_htf_worker_chart.py`（图表窗口）与 `p0_htf_worker.py`（600 根夹具）。
- 图表路径：隔离实例 8791（`TRADEX_DATA=.verify-1221/data`，`HUB_HTTP_PORT=8791`），`.venv/Scripts/python.exe .verify-1221/s0/p0_htf_chart_probe.py`。
