# Screen 字段目录（S0 初稿 + S2 breaker-fvg 收口）

> **历史口径（v1 / v1.1）｜非 Stage v2 当前说明。** 本文记录 v1 字段目录（S0 初稿 + S2 `breaker-fvg` 收口）；`breaker-fvg`、基础字段阈值草案等已不在 Stage v2 面板使用。Stage v2 的运行时字段与脚本登记以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 为准（两个脚本、6 个事件信号、支持/已验证周期、参数策略 `chart_instance`）；v2 接口与行为见 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) 和当前使用说明 [README.md](README.md)。`fields.json` 同样保留 v1/v1.1 历史口径。以下正文技术内容未改写。

状态（2026-12-22）：基础字段 `defaultCondition` 仍为草案，待用户确认；`breaker-fvg` 的 S2 正式筛选副本、4 个事件列、`scriptHash`/参数/hash/`minBars`/周期支持已填写并由用户确认（`status=confirmed`：默认 `is_true + within=5`、`minBars=21`、`supportedPeriods=["M15"]`）。字段定义和必填属性见 `contract.md`，列清单见 `columns/breaker-fvg.md`。

**v1 脚本范围（2026-12-21 17:20 用户决定）**：一次 run 最多一个脚本来源；v1 首期脚本字段只有 `breaker-fvg` 的 4 个事件列；`update-m1d`、`flux-charts` 的脚本列标 `deferred_v1_5`（保留在目录中供 v1.5，不在 v1 暴露）；`agpro-series` 为下一候选（不在 v1 目录）；`clean-pro` 仍不纳入。

**注意：基础字段的 `defaultCondition` 目前只是占位草案**（例如 `bar.open > 0`、`bar.volume >= 0`、`changePct between [-100,100]` 不是实际筛选条件）。用户逐项确认前，不得作为这些基础字段的运行时默认值或 UI 的已确认判据；`breaker-fvg` 4 个脚本事件列的默认条件已于 2026-12-22 确认（见下）。

**S0 数据边界补注（2026-12-21 实测）**

- 新浪单标的分/时接口 lookback 硬上限约 1023 根：M1≈5 天、M5≈20.7 天、M15≈62 天、M30≈130 天、H1≈256 天；D1 189 根、W1 40 根、MO1 10 根（MA2703）。因此 M1 上 `minBars`/lookback 不能超过约 1023（实际还需扣除 forming bar 与窗口内缺口）。
- 池基准：359 个月份合约在 M15 lookback=600 下 51 个不足 600 根（最短 23 根）→ 按 `insufficient_bars` 记 issue；lookback=600 时有效可评估池 ≤308。
- 保证金过滤（公司基础口径，2026-12-21 用户确认，176 标的中 29 个不足 600 根、最短 57）→ lookback=600 时有效可评估池 ≤147。
- 所有字段只读已闭合 bar（`contract.md` §6）；H4 当前为 UTC epoch 4h 桶（桶起点标签），若需交易所时段 H4 属 S2 数据改造。
- 2026-12-22 确认：`breaker-fvg` 4 个事件列的默认条件 `is_true + within=5`（`within` 按已闭合 bar 数计，M15 下 5 根约 75 分钟；不是告警/显示开关门控）、`minBars=21`（最小预热闭合 bar 数，不是 600 根基准窗口）、`supportedPeriods=["M15"]`（仅 M15 实测；平台 9 个开放周期 ≠ 字段已验证 9 个周期）已确认；许可证据已补全（LunqFX / TradingView `ncO5H2lB` / 2026-10-23 13:58:41 UTC 发布 / 下载 2026-12-07 / `OPEN-SOURCE SCRIPT` 截图 / 无另行许可声明 / MPL-2.0，见 `columns/breaker-fvg.md` §1 与 `.verify-1221/s2/license/`）。**S2 已于 2026-12-22 产出 `breaker-fvg` 正式筛选副本与列清单**（`my-pine/screen/unicorn-breaker-block.pine`，sha256 `01c90444313367dd60b56b1cdefcf091c3d9cd03ee0c0e59525b0c15f32545ae`；明细见 `columns/breaker-fvg.md`）；S0 临时副本 copy A/B 的 `.pine` 仅在仓库外本地 `.verify-1221/s0/screen_copies/`，仓库内只留 `fixtures/screen_copies/manifest.json` 哈希/变换记录（仅用于性能与一致性验证，不作为最终命名）。S1 注意事项确认（低流动性、`poolVersion`、时间单位等）见 `S2_confirmations_2026-12-22.md` 与 `S1_api.md`。

## 基础字段候选

| fieldId | kind | 单位 | 定义草案 | default condition 草案 | minBars | 支持周期 | 状态 |
|---|---|---|---|---|---:|---|---|
| `bar.open` | metric | price | 最新已闭合 bar 开盘价 | `gt 0` | 1 | 全部开放周期 | 需确认单位/报价口径 |
| `bar.high` | metric | price | 最新已闭合 bar 最高价 | `gt 0` | 1 | 全部开放周期 | 需确认 |
| `bar.low` | metric | price | 最新已闭合 bar 最低价 | `gt 0` | 1 | 全部开放周期 | 需确认 |
| `bar.close` | metric | price | 最新已闭合 bar 收盘价 | `gt 0` | 1 | 全部开放周期 | 需确认 |
| `bar.volume` | metric | contracts | 最新已闭合 bar 成交量 | `gte 0` | 1 | 全部开放周期 | 单位/接口 volume 口径需确认 |
| `bar.changePct` | metric | percent | `(close / previousClose - 1) * 100` | `between [-100, 100]` | 2 | 全部开放周期 | 非有限/前收盘为 0 → issue |
| `bar.amplitudePct` | metric | percent | `(high - low) / previousClose * 100` | `gte 0` | 2 | 全部开放周期 | 公式与字段名需确认 |
| `bar.volRatio20` | metric | ratio | `volume / SMA(volume, 20)` | `gte 1` | 20 | 全部开放周期 | 均量为 0 → issue |
| `bar.atrPct14` | metric | percent | `ATR(14) / close * 100` | `gte 0` | 15 | 全部开放周期 | ATR 算法细节需冻结 |
| `bar.rangePos20` | metric | ratio | `(close - lowest(low,20)) / (highest(high,20)-lowest(low,20))` | `between [0, 1]` | 20 | 全部开放周期 | 零区间 → issue |
| `bar.ma20DistPct` | metric | percent | `(close / SMA(close,20) - 1) * 100` | `gte 0` | 20 | 全部开放周期 | 均值算法细节需冻结 |

基础字段来自同一闭合 bar 缓冲；`scriptHash` 为 null，固定参数为空对象。以上基础字段阈值只是草案，不代表用户已确认。

## 脚本字段（S2 breaker-fvg 正式副本；4 个事件列已确认）

`breaker-fvg` 为 v1 首期唯一脚本（`fields.json` 状态 `confirmed`），4 个事件列来自 S2 正式筛选副本 `my-pine/screen/unicorn-breaker-block.pine`：

| fieldId | kind | 单位 | 含义 | 默认条件（已确认） | minBars | 支持周期 | 600bar 真值占比（176 池） |
|---|---|---|---|---|---|---:|---|---:|
| `script:breaker-fvg#SIG_UNI_FORM` | event | bool | 独角兽区间成立（born） | `is_true within 5` | 21 | `M15`（仅 M15 实测） | 0.602%（591/98174） |
| `script:breaker-fvg#SIG_UNI_TAP` | event | bool | 区间首次被回踩 | `is_true within 5` | 21 | `M15`（仅 M15 实测） | 0.439%（431/98174） |
| `script:breaker-fvg#SIG_UNI_HIT` | event | bool | 到达 T1 或 T2（二值） | `is_true within 5` | 21 | `M15`（仅 M15 实测） | 0.420%（412/98174） |
| `script:breaker-fvg#SIG_UNI_FAIL` | event | bool | 收盘突破 sweep 失效位 | `is_true within 5` | 21 | `M15`（仅 M15 实测） | 0.219%（215/98174） |

- `sourceHash` = 原脚本 `898aca543b8b17f5b4db0947f938fea98533fa83689178bedccffda85af5e646`（未改）；`scriptHash` = 副本 `01c90444313367dd60b56b1cdefcf091c3d9cd03ee0c0e59525b0c15f32545ae`；
- `parameters` = `{"pivLen":5,"minSweep":0.1,"fvgWait":5,"minZone":0.15,"maxWait":60,"maxRun":120}`，`parametersHash` = `553a9354679f964ea42a0546b91d5085becaa75d01f7caa38f363f4b491f0822`（RFC 8785 排序后 SHA-256）；
- `within=5`（已确认）：按**已闭合 bar 数**计（M15 下 5 根 ≈ 75 分钟）；不是告警/显示开关门控；允许范围 1–1000（`contract.md`）。
- `minBars=21`（已确认）：脚本所需最小已闭合 bar 数（预热下界），不是 600 根基准窗口。
- `supportedPeriods`（已确认）：仅 `["M15"]`。平台开放 9 个周期（M1/M5/M15/M30/H1/H4/D1/W1/MO1）只表示池数据可用，不等于字段已在 9 个周期验证；其他周期以后逐周期实测/对照通过再添加（`fieldId`/`scriptHash` 不变，目录版本记录变更）。
- `SIG_UNI_HIT` 允许连续 2 根为真（T1 然后 T2 两次事件，每 bar `evHit` 清零，非状态）；`SIG_UNI_FAIL` 不含 EXPIRED/ZONE MISSED；
- 许可/来源证据已补全：作者 LunqFX、TradingView script id `ncO5H2lB`、2026-10-23 13:58:41 UTC 发布、下载日期 2026-12-07、原脚本 SHA-256 `898aca54…`、页面 `OPEN-SOURCE SCRIPT` 截图/DOM、原脚本无另行许可声明、原始归属头保留、MPL-2.0；第三方源码不进 git 仓库，副本只在本地 `my-pine/screen/`，证据在 `.verify-1221/s2/license/`。明细见 `columns/breaker-fvg.md`；
- 图表对照、分布明细、开关无关验证、证据路径见 `columns/breaker-fvg.md`。

`agpro-series` 仍是候选（不在 v1 目录，列名待确认）；`update-m1d`、`flux-charts` 的 8 个脚本列标 `deferred_v1_5`（保留供 v1.5，不在 v1 暴露）；`clean-pro` 仅用于 HTF PoC，不进入此字段目录。只有 `breaker-fvg` 字段已由 S2 实测填值，其余脚本列的 hash/参数/minBars 仍待相应阶段或用户确认。

| scriptId | source path | 计划 outputKey | kind | 初始 op | 参数/hash/minBars |
|---|---|---|---|---|---|
| `update-m1d`（deferred_v1_5） | `my-pine/Unicorn/ict unicorn update m1d.pine` | `SIG_UNI_LONG_FORMED`, `SIG_UNI_SHORT_FORMED`, `SIG_UNI_LONG_TRIG`, `SIG_UNI_SHORT_TRIG` | event | `is_true within 5` | 退出 v1，留 v1.5；从源码默认参数提取并在 v1.5 校验；hash 见 P0 报告 |
| `flux-charts`（deferred_v1_5） | `my-pine/Unicorn/ict unicorn flux charts.pine` | `SIG_BUY`, `SIG_SELL`, `SIG_TP`, `SIG_SL` | event | `is_true within 5` | 退出 v1，留 v1.5；已有 plotshape 无 title |
| `agpro-series`（候选，不在 v1） | `my-pine/Unicorn/unicorn model detector agpro series.pine` | 事件列待确认后定名；readiness/state/entry-stop-target 度量待证明 | event/state/metric | 待定 | 单脚本实测 6.86s <10s；需用户/lead 确认并冻结列名后才纳入 |

`within=5` 已由用户 2026-12-22 确认用于本 4 列（事件窗口按已闭合 bar 数计，M15 下 5 根约 75 分钟；不是告警/显示开关门控；允许 1–1000）。基础字段的 `defaultCondition` 阈值仍是草案待确认。`supportedPeriods` 目前仅 `["M15"]`；其他周期需实测/对照后再加入并留证据。S1 注意事项确认（低流动性、`poolVersion`、时间单位等）见 `S2_confirmations_2026-12-22.md` 与 `S1_api.md`。
