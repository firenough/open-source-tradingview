# Pine 增强与策略回测计划

> 状态：方案稿（2026-12-02）
> 前提：**仅本地自用，不商用**。因此 PineTS / vela-pinets 的 AGPL-3.0 不构成障碍，不需要商业许可。
> 边界：**保留 Vela + Pine 现状；不做无头 PineTS；不 fork 任何包**，除非出现明确缺口。

---

## 1. 结论

| 问题 | 结论 |
|---|---|
| 用 Pine 替换 Vela | 不行。Vela 是图表宿主，Pine 是脚本运行时，不是同类引擎。 |
| 二者共存 | 已经共存。当前就是 Vela 宿主 + `HubPineEngine`（`PineWorkerEngine` 子类）。 |
| 单独用 Pine | 只能算，不能画。PineTS 可脱离浏览器跑 OHLCV 数组，输出 plots / labels / lines / boxes / tables，但没有渲染器。 |
| 现在加无头 PineTS | 不加。浏览器侧已能拿到策略状态和成交，回测 MVP 不需要第二个运行时。 |
| 现在 fork | 不 fork。宿主侧 API 足够覆盖当前需求。 |

**下一步只做一件事：在现有 iframe 里加 P0「Pine 诊断 + Strategy Tester」，1–2 天出 MVP。**

---

## 2. 三层结构

```
数据层   hub/server.py + hub/feeds/*         Deriv / Sina / OKX / Coinbase / Kraken
计算层   PineTS + @luxalgo/vela-pinets       PineEngine / PineWorkerEngine
渲染层   VelaWorkspace                       Vela / Lightweight / KLineChart 三选一
```

- **Vela**：蜡烛、坐标轴、缩放、十字线、绘图工具、设置弹窗、布局、数据接入。
- **Pine（vela-pinets）**：把 Pine 源码算成 plots / labels / lines / boxes / tables / trades，本身不画图。
- **PineTS**：Pine 语言的解析、转译与内置函数实现。
- 当前 `hub/vela.html` 注册 `engines: { pine: () => new HubPineEngine() }`；`HubPineEngine` 已做两件宿主侧的事：
  - 向 `request.security` 注入 `symbolInfo`；
  - 过滤掉折叠/重跑产生的空模型，防止图表变空。
- hub 顶部切换的是**图表引擎**（Vela / Lightweight / KLineChart），Pine 只在 Vela 上。`hub/lab.js` 对另外两个引擎返回 `Pine indicators run on Vela for now`。

**依赖版本**（`build/package.json`）：Vela `0.10.19`、vela-pinets `0.3.5`、PineTS `0.13.1`。

---

## 3. 可用能力（P0 的基础）

以下都是 Vela 0.10.19 的公开 API，不需要改依赖：

| API | 用途 |
|---|---|
| `chart.on('script:run', run => …)` | 每次脚本计算完成都会触发，带 `title / kind / cause / bar / plots / vars / strategy / warnings`。 |
| `chart.runScript(source, opts)` | 跑一次脚本，返回 `{ ok, run }` 或 `{ ok: false, error }`；`run` 上有 `trades()`、`strategy`、`onUpdate()`、`remove()`。 |
| `chart.runIndicator(source, opts)` | 只在首次计算成功后注入，失败不留死图例。 |
| `handle.context()` | 读取运行中脚本的只读快照（阶段、bar、plots、vars、strategy、trades、warnings）。 |
| `chart.indicators()` | 当前所有指标句柄，用于诊断面板。 |
| `defaultProps` / `importResolver` / `footprints` | 宿主侧注入默认参数、Pine 库、订单流数据。 |

`run.strategy` 字段：`position / equity / openPnl / netPnl / wins / losses / drawdown / runup`，引擎计算时还有 `cagr / sharpe / sortino / buyHoldPnl / buyHoldPct / outperformance`。
`run.trades()` 返回回合制交易：`entry / exit / side / qty / pnl / commission / maxDrawdown / maxRunup`。

---

## 4. P0：诊断 + Strategy Tester（1–2 天）

### 4.1 `hub/vela.html`：打开数据口

1. 扩展现有 `script:run` 监听，向父页面转发 `pine:run`：
   `id / title / kind / cause / bar / forming / complete / warnings / strategy / drawingCounts`。
2. 在 `HubPineEngine.execute` 里捕获 `onWarning / onError`，转发 `pine:diag`；记录首帧耗时、绘图数量（labels / lines / boxes / tables）。
3. 新增 `labChart.backtest(source, opts)`：

```js
const r = await ws.chart.runScript(source, opts);
if (!r.ok) return { ok: false, error: String(r.error?.message || r.error) };
const trades = await r.run.trades();
const strategy = r.run.strategy;
r.remove();
return { ok: true, strategy, trades };
```

4. 新增 `labChart.validate(source, opts)`：跑一次、取 warnings、`remove()`。
5. 新增 `labChart.dataRange()`：从 `lastBars` 返回首末 bar 时间 + 根数。

**约束**：回测脚本必须 `remove()`，不能留在图上；失败只回错误，不注入。

### 4.2 `hub/hub.html`：Strategy Tester 面板（2026-12-05 已落地）

右侧 dock 新增 “Strategy”，与 Pine Editor 并列（`PANELS.strategy`，命令走 `lab.js` 的 `bt:run`）。

- 输入：当前编辑器脚本 / My scripts、当前 symbol + tf、数据范围、初始资金、手续费、滑点、inputs / props。
- **成交假设走 props 覆盖**：`initial_capital / commission_type / commission_value / slippage（tick）/
  pyramiding / margin_long / margin_short / close_entries_rule / process_orders_on_close`
  在 PineTS 的 propsSchema 里都是 `mutable: true`，`labChart.backtest(src, { props })` 直接生效；
  面板的 “Override the script's own settings” 关掉即用脚本自身声明。
- 输出（四页）：
  - Overview：Net PnL、Net %、Max DD（含 %）、Profit Factor、Trades、Win Rate、Avg Trade、Avg Hold、Buy & Hold、Outperformance。
  - Performance：Gross profit/loss、Avg win/loss、Win/Loss 比、最大单笔盈亏、Expectancy、Commission、End equity、CAGR、Sharpe、Sortino。
  - Trades：表格 + CSV（BOM、ISO 时间、全量导出）。
  - Risk：引擎回撤与按平仓权益曲线重算的回撤并列、最长回撤时长、Max runup、恢复因子、最长连亏、单笔风险占比。
- 偏差提示：`lookahead_on`、零手续费/零滑点、样本 < 500 根、`barstate.islast` 重绘风险、数据范围不足（常驻回显，不只是 toast）。
- 导出 CSV / JSON；最近一次结果存 `localStorage`。

另加 “Pine Diagnostics” 面板：每个指标的 status / last run / bars / warnings / 绘图数 / error，点击定位到图例。

### 4.3 `hub/pine_editor.js`：编辑器入口

- 加 `Validate`（Ctrl+Shift+Enter）与 `Backtest` 按钮。
- 错误 / 警告 / 运行统计直接进 console；加 `Copy diagnostics`。
- 加 `Export .pine`、`Duplicate`；版本历史后置。

### 4.4 验收标准

一个 `strategy()` 脚本在 `SINA_MA0 M15` 上能跑出净值、回撤、胜率、交易表、权益曲线并导出；失败脚本只在编辑器报错，不留死图例。

---

### 4.5 Strategy Lab：参数网格 + 热力图（2026-12-05 已落地）

- 读脚本的 `input.int/float` 声明（变量名 + title + minval/maxval/step），默认给默认值两侧 5 点；
  勾选两个 → 5 × 5，勾三个及以上则前两轴铺格子、其余折进格子（每格取最优）。
- 每格 = 一次 `labChart.backtest(source, { inputs, props })`，props 来自 Tester 面板；
  跑完即 `remove()`，图上不留东西。
- 输出：二维热力图（颜色 = 该指标在这批结果内部的排名，两端标 worst/best，并注明哪条轴是哪个参数）、
  Ranked 表、CSV；换指标只重绘不重跑；Stop 保留已完成格子。
- 读数注意：颜色是**相对排名**，不是盈亏符号；「更绿」只表示在这批里更靠前。

---

### 4.6 Bar Replay：逐根揭示，看策略在光标处怎么想（2026-12-05 已落地）

- 做法：**不截断数据、不自己重跑脚本**。Vela 引擎本来就有 reveal 队列（`chart.replay.start/step/play/pause/stop`），
  `start({from})` 把 `rawBars` 切到该时间点，其余进 `replayQueue`；每 `step()` 只 `applyBar` 一根，
  `restartBarConsumers`/`completeReveal` 让图上的指标在**变短的历史**上重跑。策略挂成指标，读数就是它那次 run 的
  `strategy` 状态（持仓/权益/净利/浮盈/回撤/胜负），所以看到的是“那一刻引擎算出来的”，不是事后回放。
- 起点按当前周期的**一根**步进：`M1/M5/M15/M30/H1/H4/D1` 查表，不用 `(to-from)/(n-1)` 平均——
  有午休/夜盘空档的市场会把间隔算成几个月（实测 A 股 M15 被算成 93 天/根）。
- 播放时引擎自己走，不会回消息：面板每 400 ms `replay:state` 拉一次光标；`script:run` 只带“脚本最后跑的哪根”。
  两者在播放中会差几根（脚本重跑是异步的），暂停后收敛——所以读数行标题是 “Strategy at …”，不是光标时间。
- 收尾：队列走完、切品种或 Stop，引擎发 `replay:end`；面板撤脚本、恢复全量历史。Stop 之后脚本已不在图上，
  读数保留但标题改成 “Last run, before Stop: …”，不冒充实时状态。
- 踩到的坑：`Stop` 后 Vela 会以 `from = 最后一根`、无 `to` 的请求补数据，provider 原先把“没有 `to`”当成整段历史，
  把页面手上的 10 000 根覆盖成 2 根 → 改成只在**既无 from 也无 to**（真正的整段加载）时才替换 `lastBars`。

---

## 5. P1：用一周后再做（3–5 天）

- `docs/PINE_COMPAT.md` + `hub/tests/pine/` 兼容性语料：plot / label / line / box / table / array / matrix / map / `request.security` / strategy / import / alerts。用 Validate 跑，记录 pass/fail 与替代写法。
- 本地库管理：`hub/pine-libraries` 列表与缺失提示；import 失败直接显示期望路径。
- 脚本版本历史：`chartHubScripts` 增加 `versions[]`，Pine Editor 加 History。
- 回测模板：New 菜单加最小 `strategy()` 模板（entry/exit、commission/slippage）。
- 策略实验室候选（按顺序）：参数网格 + 热力图（已完成 4.5）→ Bar Replay（已完成 4.6）→ 服务端告警
  （`server.py` 常驻，重启后仍生效，webhook/Telegram）。
- 诊断增强：`request.security` 系列数、绘图数、模型防丢图触发提示（目前只是 `console.debug`）。

---

## 6. P2：只在出现具体缺口时

**判断顺序：宿主侧 → vela-pinets → PineTS。不要改 `node_modules`。**

| 需求 | 首选做法 | 要不要 fork |
|---|---|---|
| 新 Pine 指标（脚本） | 贴脚本 / `addIndicator` | 否 |
| 新 native 指标（JS 计算） | `registerNativeIndicator` | 否 |
| 新绘图层 / 图表类型 | `registerRendererLayer` / `registerChartType` | 否 |
| 工具栏动作 | `registerWidgetAction` | 否 |
| 注入 symbolInfo / session / timezone | 子类 `PineWorkerEngine.execute` + provider | 否 |
| `request.security` 数据 | provider `getBars` / `fetchSeries` | 否 |
| Pine 库 import | `importResolver` | 否 |
| 订单流 footprint | `footprints` 选项 | 否 |
| 默认策略参数 | `defaultProps` | 否 |
| 模型过滤 / 防丢图 | 子类 `execute` 包 `onModel` | 否 |
| 新 Pine 内置函数 | 先写成 Pine 库；不行再 fork PineTS | 是（最后手段） |
| 改语法转译 / 语义 | fork PineTS | 是 |
| 新绘图映射 / 输入 schema / 成交标记 | fork vela-pinets | 是 |

### fork 的前置条件

- **先 `git init`**。当前目录不是 git 仓库，fork + bundle 不可复现是最大风险。
- `file:` 指向本地 fork 并固定 commit；用 workspaces / overrides 保证 worker 里只有一份 `pinets`。
- 改 vela-pinets 后**必须重建 worker**，测 `PineWorkerEngine`，不能只测 `PineEngine`。
- 改 PineTS 后要**同步重建 vela-pinets 的 worker**；只重建 `hub/vela.bundle.js` 不够。
- 预算 rebase 成本；AGPL 仍然适用，fork 源码需保留。

---

## 7. 回测边界

- 数据深度（2026-12-04 已解决）：新浪 A 股单次上限 1023 根且不能翻页、东财分钟线仅约 500 根，免费源口径下 M15 只有约 3 个月。现由 `hub/bars_store.py`（本地 `data/bars.db`，累积每根实时 bar 与每次 `/api/bars` 结果）+ `hub/backfill.py`（Baostock 回填，同为不复权口径）解决：`python hub/backfill.py SINAC_sh600519 M15 2021-01-01` 回填 6 年约 2.3 万根，30 秒完成，`/api/bars` 自动返回“本地库 ∪ 数据源”。
- 新浪 M1 只有约 4–5 个交易日；长回测用 M15 / H1 / D1。
- Vela 默认加载 1 万根；在 Chart settings > Advanced 调高，并在 Tester 显示首末时间与根数。
- 成交假设是 bar close / 下一根开盘，不是 tick；手续费与滑点必须显式设置。
- `request.security` 的 lookahead、`barstate.islast` 重绘必须提示；结果只能“形似” TradingView，不会数值一致。
- 浏览器侧适合单品种、1–10 万根、少量参数；更大规模或批量参数扫描再考虑无头。
- **参数网格（2026-12-05 已落地）**：`hub/hub.html` 的 Strategy Lab 在浏览器侧串行跑 N 次回测，
  键是脚本里的**变量名**（PineTS 按 `__varId` 解析 inputs，title 会被忽略——已实测），
  上限 200 次 / 单轴 12 值；实测每格约 150 ms，但**一轮里的头两次**会到 9–17 s
  （引擎首次编译 + 大数组分配，且此时图表可能还在为切品种重绘），所以剩余时间用中位数估。
  这个量级（≤200 次、≤1 万根）仍在浏览器侧划算：无头要另建一套 bar 输入与结果回传，收益不抵成本。
- 何时才需要无头 PineTS：关掉浏览器也要跑、多品种批量 / **跨几十个品种的**参数扫描、长历史大数据、服务端告警或定时任务。**当前仍不需要。**

---

## 8. 部署现状（2026-12-02）

- 本地运行：`python hub/server.py`，监听 `127.0.0.1:8770`（HTTP）与 `127.0.0.1:8765`（WS），仅本机可访问。
- 依赖：项目 `.venv` 为 Python 3.14，已装 `websockets / numpy / pandas / pyarrow / pypinyin`，未装 `MetaTrader5`。
- 数据源：Deriv 43、Coinbase 10、Kraken 10、OKX 12、Sina 36、Sina CN 7335、Sina US 46；Bybit / Binance / MT5 在 `.env` 主动关闭。
- 实测：`SINA_MA0 M15`、`frxXAUUSD M1`、`SINAC_sz399001 D1` 均正常；`hub.html` / `vela.html` 返回 200；`.env` 返回 404。
- 已保存布局 `ma`：`MA0` 15m + FM MTF HTF Pine 指标。
- 无自启动：没有计划任务、Run 注册项或快捷方式，靠 `start.bat` 手动启动。
- 无公网部署：`web_dist/` 是 11/27 构建，`hub/vela.bundle.js` 是 11/30 构建；发布前需 `python scripts/build_web.py` 重建。
- 第三方版本表过期：`THIRD_PARTY_NOTICES.md` 写 Vela 0.9.3 / vela-pinets 0.2.18 / PineTS 0.12.1，实际为 0.10.19 / 0.3.5 / 0.13.1。

### 已知风险

1. **不是 git 仓库**。所有本地补丁无版本记录，优先 `git init` 并提交一次。
2. **Sina 是非官方抓取源**。12/1 日志有间歇性 `WinError 10061`，不能当稳定生产源。
3. **`HubPineEngine` 的防丢图补丁是本地改动**。升级 vela-pinets 时必须回归验证。

---

## 9. 建议节奏

| 时间 | 动作 |
|---|---|
| 第 1 天 | `labChart` 数据口（`backtest` / `validate` / `dataRange`）+ `pine:diag` 转发 |
| 第 2 天 | Strategy Tester 面板 MVP（指标、交易表、权益曲线、导出） |
| 第 3 天 | 偏差警告、数据范围显示、Diagnostics 面板 |
| 第 4–10 天 | 用 FM 指标和 2–3 个策略在 MA0 上跑，收集真实失败 |
| 之后 | 按失败类型决定是否进 P1；仍不 fork |

**什么都不做的唯一合理场景**：只看图、不评估策略。若想判断策略好坏，P0 成本很低且全部使用现有 API，建议做。
