# breaker-fvg 列清单（S2 正式筛选副本）

> 状态（2026-12-22）：**用户已确认**：4 个事件列默认条件 `is_true + within=5`（`within` 按已闭合 bar 数计，M15 下约 75 分钟；不是告警/显示开关门控）、`minBars=21`、`supportedPeriods=["M15"]`（仅 M15 实测）；许可证据已补全（§1/§8）。本清单作为 S2 正式列目录交付。  
> 对应任务：`D:/ccproject/tradex/筛选面板子任务交接说明_v2.md` S2 节（17:20 修订：仅正式交付 `breaker-fvg` 一个筛选副本与 4 个事件列）；确认记录：`S2_confirmations_2026-12-22.md`。

## 1. 来源、许可与副本

| 项 | 内容 |
|---|---|
| 原脚本（用户本地，未改） | `my-pine/Unicorn/ict unicorn model breaker block and fvg.pine` |
| 原脚本 SHA-256 | `898aca543b8b17f5b4db0947f938fea98533fa83689178bedccffda85af5e646`（508 行，28432 字节；S2 前后复核一致，与 S0 manifest `originalHash` 一致） |
| 原脚本标题/作者 | TradingView `ICT Unicorn Model, Breaker Block & FVG Zone [LunqFX]` / **LunqFX** |
| 来源 URL | <https://www.tradingview.com/script/ncO5H2lB-ICT-Unicorn-Model-Breaker-Block-FVG-Zone-LunqFX/>（可点击） |
| script id | `ncO5H2lB` |
| 发布时间 | 2026-10-23 13:58:41 UTC（页面 `<time datetime="Fri, 23 Oct 2026 13:58:41 GMT">`，可见标签 `Oct 23`；脚本声明 NON-REPAINTING、No request.security） |
| 下载日期 | 2026-12-07 20:33:06 +08:00（原脚本本地文件 mtime 记录；其后 hash 未变） |
| 许可 | **Mozilla Public License 2.0**（TradingView 开源脚本默认许可：脚本发布规则 / 官方博客 13462 / Pine 风格指南；页面标注 `OPEN-SOURCE SCRIPT`，源码内无另行许可声明） |
| 页面标注证据 | 截图 `.verify-1221/s2/license/tv_page.png`（sha256 `40aafe9860161c2fd68fcd939e72c5dce84541d1cfa549ba08928d785220a295`）、DOM `tv_page_dom.html`（`OPEN-SOURCE SCRIPT` 1 处，sha256 `bc10e2bed77a3be91c1576991cb7ea951056ee4921a779d987dbd50db4a7509a`）、索引 `evidence.json`；页面底部作者 LunqFX |
| 原脚本头部许可检查 | 全源码关键词 `license/copyright/©/MPL/Mozilla/all rights reserved` **0 命中**：没有另行声明其他许可；原始归属头（标题 `[LunqFX]` 说明块）在正式副本中原样保留，副本顶部另加来源/作者/许可/原 hash/修改说明 |
| 正式筛选副本（本地） | `my-pine/screen/unicorn-breaker-block.pine`（仅在用户本地 `my-pine/` 下，不复制进 git 仓库） |
| 副本 SHA-256 | `01c90444313367dd60b56b1cdefcf091c3d9cd03ee0c0e59525b0c15f32545ae`（509 行，27330 字节） |
| 合规记录 | 来源 URL/作者/许可/原脚本 hash 已写入副本头部注释；筛选副本基于原脚本与 S0 已验证的 copy B（仅显示默认值关闭、删图表专用 `plotcandle`/`alertcondition`、追加 4 个命名 plot），事件逻辑与原始变量 `evForm/evTap/evHit/evFail` 不变；无 `request.security`。MPL-2.0 为文件级 copyleft，若分发副本需保留许可/NOTICE 并提供修改版源码；当前仅在本地使用。第三方源码不提交进 git 仓库：S0 临时 copy A/B `.pine` 也已移至仓库外 `.verify-1221/s0/screen_copies/`，仓库内只留 `manifest.json` 哈希/变换记录 |

**副本改动（相对原脚本）**

1. 图表显示/告警开关默认值改为 `false`（`showParts/showStr/showTgt/showCard/alForm/alTap/alRes/candOn_/candGlw`）；**不门控筛选列**（见 §5 开关无关验证）。
2. 删除 `alertcondition(...)` 4 行与 `GLOW CANDLES` 图表专用 `plotcandle` 7 列（仅绘制，不是数据列）。
3. 末尾追加 4 行（L506–L509，`display = display.data_window`）：

```pine
plot(evForm ? 1 : 0,   "SIG_UNI_FORM", display = display.data_window)
plot(evTap ? 1 : 0,    "SIG_UNI_TAP",  display = display.data_window)
plot(evHit > 0 ? 1 : 0, "SIG_UNI_HIT", display = display.data_window)
plot(evFail ? 1 : 0,   "SIG_UNI_FAIL", display = display.data_window)
```

`request.security` 处数：**0**（原脚本与副本均为 0）。

## 2. 列清单

所有列均为 **event**（单根已闭合 bar 发生的事件，1 真/0 假）；脚本内 `evForm/evTap/evHit/evFail` 每 bar 开头重置，仅在当前 bar 发生事件时置真，因此天然是逐 bar 事件，不是持续状态，无需再取上升沿。静态跑时 `barstate.isconfirmed` 全为 true，事件在闭合 bar 上判定。

| fieldId / outputKey | kind | 单位 | 含义（原始变量与判据） | 默认 op / value（已确认） | within（已确认） | minBars | 支持周期 |
|---|---|---|---|---|---|---|---:|---|
| `script:breaker-fvg#SIG_UNI_FORM` | event | bool（0/1） | 独角兽区间成立（born）：sweep+MSS+breaker 找出重叠 FVG，进入 `stage 3` 的那根 bar；`evForm ? 1 : 0` | `is_true` | 5 | 21 | `M15`（仅 M15 实测） |
| `script:breaker-fvg#SIG_UNI_TAP` | event | bool（0/1） | 已武装区间首次被回踩（价格回到区间且未突破 sweep 失效位）；`evTap ? 1 : 0` | `is_true` | 5 | 21 | `M15`（仅 M15 实测） |
| `script:breaker-fvg#SIG_UNI_HIT` | event | bool（0/1） | 回踩后价格到达目标位 T1 或 T2 的那根 bar（`evHit` 为 1 或 2，列只记 1）；`evHit > 0 ? 1 : 0` | `is_true` | 5 | 21 | `M15`（仅 M15 实测） |
| `script:breaker-fvg#SIG_UNI_FAIL` | event | bool（0/1） | 回踩后收盘突破 sweep 失效位（区间失败）的那根 bar；`evFail ? 1 : 0`。不含 EXPIRED/ZONE MISSED（仅内部 `evEnd`，未导出） | `is_true` | 5 | 21 | `M15`（仅 M15 实测） |

**脚本固定参数**（模型参数；已写入 `fields.json`）：

```json
{"pivLen": 5, "minSweep": 0.1, "fvgWait": 5, "minZone": 0.15, "maxWait": 60, "maxRun": 120}
```

- `parametersHash` = `553a9354679f964ea42a0546b91d5085becaa75d01f7caa38f363f4b491f0822`（RFC 8785 规范化：键按 UTF-16 排序 `fvgWait,maxRun,maxWait,minSweep,minZone,pivLen` 后 SHA-256；参数对象由 6 个模型输入组成）。
- 显示/绘图/告警开关不属于筛选参数（副本默认 false，不影响 4 列输出，见 §5）。
- `minBars=21`（已确认）：**预热所需的最小已闭合 bar 数**（不是 600 根基准窗口）——`pivLen=5` 时 3 个交替摆动至少需 bar 0..20 共 21 根（piv 确认点 bar_index 10/15/20），首根 `SIG_UNI_FORM` 最早可在 bar index 20 出现；176×600 池中实测最早事件位置：FORM bar 33、TAP 37、HIT 43、FAIL 44（1-based）。
- `supportedPeriods` 仅声明 `["M15"]`（已确认）：目前只有 M15 有实测证据（176×600 池分布 + 1023bar 图表对照）。平台开放 9 个周期（M1/M5/M15/M30/H1/H4/D1/W1/MO1）只表示池数据可用，**不等于**脚本字段已在 9 个周期验证；其他周期以后逐周期实测/对照通过再添加，添加时 `fieldId`/`scriptHash` 不变、目录版本记录变更。
- `defaultCondition` 已确认：`{"op":"is_true","within":5}`（`fields.json` 状态 `confirmed`）。`within` 按**已闭合 bar 数**计：M15 下 5 根 ≈ **75 分钟**；是事件窗口条件，**不是**告警开关/显示开关门控（副本已把显示/告警默认关掉，事件列不受影响，见 §5）；允许范围 1–1000（契约）。

## 3. 600bar 分布（176 标的公司池，M15，S0 池快照 2026-12-21）

池数据：`.verify-1221/s0/pool_bars_M15_600_company176.json`，176 标的实取 600 根（不足 600 的标的按实际根数），共 **98,174 根 bar**。用图表同引擎 `@luxalgo/vela-pinets` `PineEngine` compile-once 后逐标的执行，失败 0、缺列 0。

| 列 | 真值 bar 数 | 真值占比 | 有过事件的标的数 | 最大连续真值长度 | 连续≥2 的段数 |
|---|---:|---:|---:|---:|---:|
| `SIG_UNI_FORM` | 591 | **0.602%** | 166 / 176 | 1 | 0 |
| `SIG_UNI_TAP` | 431 | **0.439%** | 161 / 176 | 1 | 0 |
| `SIG_UNI_HIT` | 412 | **0.420%** | 134 / 176 | 2 | 9 |
| `SIG_UNI_FAIL` | 215 | **0.219%** | 124 / 176 | 1 | 0 |

- 4 列均为事件列，真值占比均在 0.05%–5% 验收区间内（0.219%–0.602%）。
- `SIG_UNI_HIT` 的 2 连真值不是持续状态：`evHit` 每 bar 清零，2 连真表示同一段行情 T1 在 bar i 命中、T2 在 bar i+1 命中（两次不同目标事件）；9 个标的中出现，最长 2。若后续需要“仅 T1/T2”或命中级别，v1.5 可加度量列，v1 只输出二值事件。
- 样本核对（3 标的 600bar 真值计数，与 S0 `node_digest3.json` 一致）：

| symbol | FORM | TAP | HIT | FAIL |
|---|---:|---:|---:|---:|
| AP2704 | 4 | 3 | 2 | 1 |
| AP2705 | 6 | 6 | 4 | 3 |
| C2701 | 6 | 5 | 7 | 2 |

## 4. 图表可见标记对照（≥3 处）

环境：隔离 hub（`HUB_HTTP_PORT=8796/HUB_WS_PORT=8786`，临时 `TRADEX_DATA`）+ 独立 headless Chrome（CDP 9224，临时 profile）；图表路径 `vela.html?pineDebug=1`，标的 `SINA_MA2703` **M15**，1023 根已加载 bar；原始脚本默认输入运行后读取渲染模型可见标签 `labelDetail`，正式副本同图运行读取 `run.series(SIG_UNI_*)`。原脚本 `keepN=3`，图上最终只保留最近 3 个模型（约 bar 738–975）的可见标记；更早事件不在最终图上，未参与对照。

| # | 列 | 正式副本真值 bar（index / 北京时间） | 图上可见标记（原脚本渲染模型） | 标签 bar x | 结论 |
|---:|---|---|---|---:|---|
| 1 | `SIG_UNI_TAP` | 745 / 2026-12-04 09:45 | `ZONE TAP` | 745 | **同 bar 一致** |
| 2 | `SIG_UNI_TAP` | 782 / 2026-12-07 21:30 | `ZONE TAP` | 782 | **同 bar 一致** |
| 3 | `SIG_UNI_TAP` | 881 / 2026-12-14 09:15 | `ZONE TAP` | 881 | **同 bar 一致** |
| 4 | `SIG_UNI_FAIL` | 749 / 2026-12-04 11:00 | `✕ FAILED · sweep broken · ZONE 3103.00 – 3120.00` | 749 | **同 bar 一致** |
| 5 | `SIG_UNI_FAIL` | 848 / 2026-12-10 14:45 | `✕ FAILED · sweep broken · ZONE 3099.00 – 3102.00` | 848 | **同 bar 一致** |
| 6 | `SIG_UNI_FAIL` | 975 / 2026-12-18 09:45 | `✕ FAILED · sweep broken · T1 reached · ZONE 3083.00 – 3124.00` | 975 | **同 bar 一致** |
| 7 | `SIG_UNI_FORM` | 744 / 2026-12-04 09:30 | `MSS`（区间在 MSS 当 bar 成立） | 744 | **同 bar 一致** |
| 8 | `SIG_UNI_FORM` | 750 / 2026-12-04 11:15 | `MSS`（区间在 MSS 当 bar 成立） | 750 | **同 bar 一致** |
| 9 | `SIG_UNI_HIT` | 882 / 2026-12-14 09:30 | `✓ T1 · DISPLACEMENT 3029.00`（T1 勾选）+ 该 bar 最低 3024 下穿 3029，前 bar 最低 3030 未下穿 | 976（标签跟随模型结束位置，非事件 bar） | **事件 bar 882 与命中价穿越一致；图上 `✓T1` 可见** |

补充说明：
- `SIG_UNI_FORM` 的 3 个可见模型中第三个在 bar 874（2026-12-11 21:30）成立，晚于其 `MSS` 标签 bar 873 一根——`stage 2` 找重叠 FVG 在下一根 bar 的重叠缺口成立（`born=true`）；前两个在 MSS 当 bar 成立（与标签同 bar）。原脚本把新区间标签画在 `bar_index + 2`（事件后 2 根）且随后被 `FAILED` 文案覆盖，因此 `FORM` 直接对照的是同模型 `MSS` 标签与区间盒（不把原脚本的 +2 视觉偏移当事件 bar）。
- `SIG_UNI_HIT` 的 `T1/T2` 标签在回踩后跟随当前 bar 移动（结束时在 bar+1），不固定在命中 bar；命中 bar 由“✓ 文案 + 价格穿越标签所示 T1 价”核对。早于可见 3 个模型的 HIT（bar 39、57）其标记已被 `keepN=3` 裁剪，不在图上。
- 截图证据：`.verify-1221/s2/chart_s2_original_markers.png`（原脚本默认输入；图上有 `ZONE TAP`、`✕ FAILED ... ZONE 3083.00 – 3124.00`、`✓ T1 · DISPLACEMENT 3029.00`、`T2 · EXTENSION 2916.50`、`SWEEP`、`MSS`、`◆ ICT UNICORN` 卡片）。
- 数据证据：`.verify-1221/s2/chart_evidence_summary.json`（含标签坐标、匹配表、命中穿越价格、4 列逐 bar 摘要）、`.verify-1221/s2/chart_bars_sina_ma2703_m15.json`（1023 根原始 bar）。
- 时间单位：图表/契约时间戳用**毫秒**（`run.series` 的 `time` 为 Unix ms，与 `rawBars[i].time` 及 `barsHash` 输入一致）；`/api/bars` 返回的 `time` 为**秒**，S3/S4 接入时须显式 ×1000 转换，不得混用。

## 5. 输出不受 alert/display 开关影响 & 性能

- **开关无关（离线池）**：正式副本默认（显示/告警全关）vs 传入 `showParts/showStr/showTgt/showCard/alForm/alTap/alRes/candOn_/candGlw=true`，176 标的 × 4 列 = 704 组逐 bar 摘要 **mismatch 0**（`.verify-1221/s2/stats_formal176.json` vs `stats_formal176_on.json`）。
- **开关无关（图表路径）**：同图 1023 根 bar，默认 vs 显示全开的 4 列系列逐 bar 摘要完全一致（`displaySwitchParity.*.same=true`）；`run.plots` 仅 4 个 `SIG_UNI_*` 命名列。
- **probe**：`node scripts/screen_probe.js "D:/ccproject/tradex/my-pine/screen/unicorn-breaker-block.pine"` → 编译 OK (runtime v6)、已有列 4 个 `SIG_UNI_*`、`request.security` 0 处、分类 **A 直用**、600bar 合成耗时约 254ms。对原脚本 → 分类 **B 加一行**（4 个 `alertcondition` 变量 `evForm/evTap/evHit/evFail` @L481–484，7 个样式列不计数据列）。对调研 §9.1 的 7 个脚本分类与调研一致（clean pro B+htf、breaker B、agpro C、flux A、update-m1d B、tradingfinder D、FM_MTF E），详见 `.verify-1221/s2/probe_seven.json`。
- **性能（compile-once 后）**：同引擎 `PineEngine` 176 标的 × 600bar：单线程 176 池 13.0–14.2s（均值约 74–81ms/标的），失败 0；8 worker（每 worker compile-once，`worker_threads`）整池 **4.43s** < 5s（`.verify-1221/s2/bench_workers_8.json`，含 worker 启动与编译；参考机本机 8 逻辑核）。若池规模按当前实际月份合约数波动（176 → 167），耗时按比例下降；176 已作上界。

## 6. 已知限制

1. 只导出 4 个事件：区间形成、回踩、目标命中（不含 T1/T2 级别）、失败；`EXPIRED`、`ZONE MISSED`、`ZONE SWEPT` 等无事件列，`SIG_UNI_FAIL` 专指收盘突破 sweep 失效位，不等同于所有模型结束。
2. `SIG_UNI_HIT` 为二值，不区分 T1/T2；允许连续 2 根 bar 为真（T1→T2 两次命中）。
3. 事件列依赖脚本内部状态机（全局单实例，一次只跟踪一个未完成模型），历史统计不做多模型并行；这是原脚本语义，筛选副本未改逻辑。
4. 原脚本图表只用最近 `keepN=3` 模型（绘制裁剪）且区间标签有 +2 bar 视觉偏移；筛选列取事件 bar 本身，不受图表裁剪/偏移影响。
5. `minBars=21` 为理论下界，实际形成完整事件常需更多 bar（池中最早 FORM 第 33 根）；短历史（<21 根）应记 `insufficient_bars`，21–600 根之间可运行但可能无事件。
6. 本轮 600bar 分布与图表对照为 2026-12-22 的 S0 池/M15 样本；池随价格波动（`poolVersion` 含 `asOf`，见 G1 注意事项），数字不写死，重跑按同脚本可复现。
7. `supportedPeriods` 目前仅声明 `["M15"]`（已做 176×600 分布与 1023bar 图表对照）；平台其他 8 个开放周期不声明为已验证，待逐周期实测/对照后再加入。

## 7. 证据文件索引（工作区 `.verify-1221/s2/`）

| 文件 | 内容 |
|---|---|
| `probe_seven.json` / `probe_formal.txt` / `probe_original.txt` | 探针 7 脚本分类、正式副本与原脚本输出 |
| `probe_fixtures.json` / `fixture_test.log` | `hub/tests/screen_probe_fixture.mjs` 的 fixture 结果与通过日志 |
| `stats_formal176.json` / `stats_formal176.log` | 正式副本 176 池 600bar 4 列分布、逐标的明细、耗时 |
| `stats_formal176_on.json` | 显示/告警开关全开输出（与默认逐 bar 一致） |
| `stats_copyB176.json` | copy B 基准对照（同分布） |
| `bench_workers_8.json` | 8 worker 整池 4.43s 实测 |
| `chart_evidence_summary.json` / `chart_evidence.log` | 图表路径对照结果（匹配/命中/开关无关） |
| `chart_s2_original_markers.png` | 原脚本默认输入的图表可见标记截图 |
| `chart_bars_sina_ma2703_m15.json` | 图表 1023 根 M15 原始 bar |
| `chart_evidence.py` / `bench_breaker.mjs` / `bench_workers.mjs` | 可复现的临时验证脚本（开发工具，不进运行时） |
| `license/tv_page.png` / `license/tv_page_dom.html` / `license/evidence.json` | 许可/来源证据：`OPEN-SOURCE SCRIPT` 页面截图与 DOM、发布时间元素、哈希与检查结论 |

## 8. 用户确认记录（2026-12-22）

依据 `S2_confirmations_2026-12-22.md`：

1. **4 个事件列默认条件：接受 `is_true + within=5`**。`within` 按已闭合 bar 数计（M15 下 5 根 ≈ 75 分钟）；不是告警/显示开关门控；允许范围 1–1000（契约）。
2. **`minBars=21`：接受**（脚本所需最小已闭合 bar 数 / 预热下界，不是 600 根基准窗口）。
3. **`supportedPeriods`：先只写 `["M15"]`**；平台支持 9 个开放周期 ≠ 脚本字段已在 9 个周期验证；其他周期以后实测/对照通过再逐个加入。`fieldId`/`scriptHash` 不因周期扩展变化。
4. **许可：按 open-source / MPL-2.0 放行**；证据已补全（§1：可点击 URL、script id `ncO5H2lB`、作者 LunqFX、发布时间 2026-10-23 13:58:41 UTC、下载日期 2026-12-07、源码 SHA-256、`OPEN-SOURCE SCRIPT` 截图/DOM、源码无另行许可声明、原始归属头保留、来源/修改说明加在副本顶部）。第三方源码不进 git 仓库，副本仅在本地 `my-pine/screen/`。
5. **S1 注意事项（同步确认）**：低流动性 v1 维持现状（仅 `volume`/`position` 缺失或 ≤0 不入池；**这不等于严格流动性筛选**，小成交量远月合约仍可能入池；参考：14:25 的 176 个公司口径标的若再要求 `volume≥100` 且 `position≥100` 会降到 135 个，以后加阈值需重新定池规模/基准）；`poolVersion` 含 `asOf` 接受现状（S4/S5 只在打开抽屉/手动刷新时取 pool，不 10s 轮询；run 快照固定，版本变化只提示 stale、不自动重跑）；`/api/bars` 的 `time` 是秒，S4 必须显式 ×1000 转毫秒后再写快照/算 `barsHash`，图表路径已是毫秒；`status=active`、自写校验器、CFFEX/GFEX 0、INE 0、N 日/N 周隐藏均维持现状。
