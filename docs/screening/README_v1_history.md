# 筛选面板（Screen v1）历史说明

> **v1 历史说明，已被 Stage v2 取代。** 当前使用说明见 [README.md](README.md)；Stage v2 的接口与交付记录见 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) 与 [acceptance.md](acceptance.md) §5。
>
> 本文件逐字保留 Stage v2 重写前的 `README.md` 原文（含当时顶部的 v2 状态声明与 v1.1 历史横幅），仅作历史记录，不再维护。其中“Screen v1”“筛选入口默认关闭”“A/B 条件”“基础字段与阈值草案”“固定 29 列 CSV”“`unicorn-breaker-block.pine`”等描述均已退役或被 Stage v2 取代；原 v1 正文中的“当前/使用说明”等字样均指 v1 时期。脚本字段/哈希/HTF 范围/保证金与闭 bar 口径等历史事实另见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md) 与 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md)。

---

以下为原 `README.md` 原文（重写前快照，逐字保留）：

# 筛选面板（Screen v1）使用说明

> **Stage v2（2027-01-01）当前状态**：面板已按 [panel_design_requirements.md](panel_design_requirements.md) 改造为两阶段流程——**初筛 → 当前结果 List（立即可见，无需先保存）→ 二筛（仅扫描当前保留集）→ 手动移除/恢复/撤销 → 保存到新建/已有命名 List（按准确合约代码去重，月合约不换主连）→ 点击行/List 切换图表到准确合约与对应周期**；参数优先读取图表脚本实例的 Pine inputs 并原样传入（展示来源/摘要/更新时间与周期差异提示，不可读时显式回退登记默认），信号登记目录新增人类可读名/多空方向/周期/限制（`STAGE_CATALOG`）。当前接口、字段与限制请以 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) 为准；以下 v1.1 / v1 说明中与 v2 冲突的面板交互（A/B 条件面板、默认过滤开关等）已被取代，脚本字段/哈希/HTF 范围/保证金与闭 bar 口径等仍有效。
>
> **2027-01-01 晚补齐**：H4、W1 逐周期验证已补（`verifiedPeriods` = M15/H4/W1；H4 用真实 fixture、W1 用合成周线 fixture；Unicorn 在真实 H4 上 0 事件、命中路径用合成周期数据），并修复 W1 链接切图（`VELA_TF.W1`）。详见 `STAGE_V2_handoff_2027-01-01.md` §2.1 / §3 / §5；M30/H1/D1 仍待验证。

> **v1.1（2026-12-27）历史状态**：面板已切换到 **fxraptor-alpha Unicorn**（2 个确认事件）和 **LuxAlgo Breaker Blocks with Signals**（+BB/-BB、signal UP/DN 四个事件）；条件 A/B 只选模型信号（基础字段/阈值草案/保证金口径长文已从面板移除），**同一条件内可勾选多个信号，按 OR 处理**；A/B 之间支持 A 且 B / A 或 B（可来自两个不同脚本）；默认只显示命中与未能评估行，筛选入口默认开启（`?screen=0` 可关闭）。字段与限制见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)；以下为 v1 历史说明。

> 适用版本：v1（S0–S6，2026-12-23）。数据源固定为 **SINA 期货**；入口在 TradeX 自托管页面的筛选抽屉；全部本地运行，无账号、无上传、无下单。  
> 相关文档：接口/契约 `contract.md`、`fields.md`、`S1_api.md`、`S3_executor_api.md`、`S4_runner_api.md`、`S5_ui_api.md`、`S6_forward_api.md`；验收 `acceptance.md`；脚本接入 `script_intake.md`、`pine_prompt.md`。

## 1. 启动与入口

1. 启动 hub（与平时相同，需能访问 SINA 行情）：
   ```bash
   cd D:/ccproject/tradex/open-source-tradingview-main
   python hub/server.py
   ```
   默认 `http://127.0.0.1:8770/hub.html`（`HUB_HTTP_PORT`/`HUB_WS_PORT`/`TRADEX_DATA` 可改；筛选只需本机访问，不开放外网）。
2. 确认筛选脚本副本存在且与字段目录一致：`<repo>/../my-pine/screen/unicorn-breaker-block.pine`（或 `USER_PINE` 指定目录下的 `screen/unicorn-breaker-block.pine`），其 `sha256` 必须等于 `docs/screening/fields.json` 中 `script:breaker-fvg#SIG_UNI_FORM` 的 `scriptHash`（`01c90444…`）。不一致时脚本字段会拒绝启动并提示“无法保证逐值复现”。
3. 打开筛选面板（**功能开关，默认关闭**）：
   - 开启：访问 `http://127.0.0.1:8770/hub.html?screen=1`（写入 `localStorage["chartHubScreen"]="1"`，之后刷新仍开启）；
   - 关闭：访问 `hub.html?screen=0`（移除开关）；关闭状态下页面不加载任何筛选样式/模块/worker，不发筛选请求，与旧页面一致。
4. 开启后左侧 rail 出现“筛选”按钮；**点击后才**加载 `/vela.bundle.js`、创建执行器并请求 `GET /api/screening/pool`（真实池）。点击 rail 或切到其他面板会关闭抽屉并释放 worker；再次打开会重新加载池。

## 2. 面板配置

- **周期 `#scrTf`**：9 个开放周期 `M1, M5, M15, M30, H1, H4, D1, W1, MO1`，默认 `M15`，记忆在 `localStorage["chartHubScreenTf"]`。**面板周期与图表周期相互独立**：面板用哪个周期筛选只看这里，不改图表。
- **回看 `#scrLookback`**：1–1023（SINA 分时深度上限约 1023 根；M1 约 5 天、M15 约 62 天、H1 约 256 天），默认 600。
- **条件 A / B**：A 必填，B 可选；“启用 B”后两条条件**都求值**（不短路），行命中要求同时满足。条件内的值**不会预填**，必须手填：
  - 基础字段（11 项，阈值仍为**草案、未确认**）：`bar.open/high/low/close`、`bar.volume`、`bar.changePct`、`bar.amplitudePct`、`bar.volRatio20`、`bar.atrPct14`、`bar.rangePos20`、`bar.ma20DistPct`；操作符 `eq, neq, gt, gte, lt, lte, between`（`between` 填两个值；单位见字段提示，如 `%`、`ratio`、`contracts`）。基础字段只需所选回看窗口内有足够 `minBars`（多数 1，指标类 15/20）。
  - 脚本事件字段（4 项，**已确认**）：`script:breaker-fvg#SIG_UNI_FORM/TAP/HIT/FAIL`；固定 `is_true` + `within`（1–1000，默认 5；表示最近 N 根闭 bar 内是否出现该事件），固定参数 `pivLen=5, minSweep=0.1, fvgWait=5, minZone=0.15, maxWait=60, maxRun=120`，`minBars=21`，**仅 M15**（其他面板周期启动前会被契约拒绝）。
- **交易所**：列出六个交易所（SHFE/DCE/CZCE/INE/CFFEX/GFEX）及池内数量；只统计选中交易所的标的（“全选”复选框支持部分态）。零个标的的交易所标灰，取消勾选不会发起请求。
- **池口径**：优先使用**当前挂牌月份合约**（active 清单），并按**公司基础保证金率**过滤：`3 手 × 价格 × 合约乘数 × 保证金率 ≤ 20,000 元`（价格取快照 `trade`，表源/版本/日期随池返回，不可在面板关闭）。缺乘数/价/保证金率的标的不静默放行；低流动性/退市由服务端过滤。单月合约行情取数失败不会让整池回退。  
  仅当挂牌月清单请求失败且 24h 缓存也不可用时，接口返回 `409`（`month_list_available`）并提供**主连回退**选项：面板出现提示，必须**勾选确认**后才能用主连池运行；主连 run 在日志与统计中单独标记 `contractType=main_continuous`、`fallbackReason=month_list_unavailable`。
- 配置错误在 `#scrConfigErr` 显示（中文 + `[code]`），不会发 bars 请求、不会建 run。

## 3. 运行与结果

1. 点 **开始筛选**（`#scrStart`）：冻结快照（池版本、所选交易所、周期、回看、条件、脚本配置、`dataCutoff = 发起时刻`、`engineVersion`）；对所有目标逐个请求 `/api/bars?closed=1&now=<dataCutoff>&to=<dataCutoff>&lookback`。**forming bar 不进入结果**（闭 bar 规则：M1–H1 `time ≤ now`；H4 桶对齐且桶末 ≤ now；D1 为北京 00:00 对齐且 16:00 结算后；W1 下周一 00:00 后；MO1 下月 1 日 00:00 后）。
2. 进度/取消/重跑：`#scrProgress` 显示 processed/total；**取消**（`#scrCancel`）保留已完成行并标记 `cancelled`；终态后**重跑**（`#scrRerun`）以当前配置重新冻结快照。双击“开始”有守卫（只发起一次）。
3. 状态（`#scrStatusMsg[data-kind]`）：`done_matched`（有命中）、`no_match`（无命中）、`partial_failure`（有失败）、`insufficient_all` / `insufficient_partial`（全部/部分标的数据不足）、`all_failed`（全部失败）、`run_error`、`cancelled`、`no_targets`（所选交易所无目标，仍会提交一条全零 run 日志并允许导出表头 CSV）。  
   结果行状态：`matched`（命中）/`not_matched`（未命中）/`insufficient`（数据不足，`insufficient_bars` 等）/`failed`（失败，如 `fetch_error`）；“失败明细”“数据不足”分区列出，不伪造数值。
4. 结果表：列含代码/名称/交易所、A/B 的字段/状态/数值、`evaluatedBar`、`matchedBar`、结果状态；点表头排序（默认 code 升序；同值按 symbol；空值置后）。
5. **CSV**：点“导出 CSV”下载 `<runId>_results.csv`，固定 29 列（`runId, symbol, code, name, exchange, status, matched, a_field, a_status, a_value, a_matchedBar_time, a_matchedBar_close, b_…, evaluatedBar_time, evaluatedBar_close, issue_codes, issues, timeframe, lookback, poolVersion, poolAsOf, dataCutoff, engineVersion, scriptHash, parametersHash`），CRLF + RFC4180 转义。
6. **stale（配置已改）**：运行后若改面板周期/回看/条件/交易所/池版本/脚本配置，出现 stale 提示条与“重新筛选”按钮；**不会自动重跑**，旧结果保留；改回原配置提示自动消失。只改**图表**周期或标的不会 stale。
7. **点击结果行 → 图表联动**：图表切到**快照周期**与行标的（不改面板配置）。  
   - 纯基础字段快照：只切图，不叠加任何指标（`linked_base`）；  
   - 含脚本字段快照：在图表上以固定参数叠加筛选副本原文（`pine:add`，key `screen-overlay-<seq>`）；只会替换筛选自己的 overlay，**不会动用户已有指标**；hash/参数不一致或图表拒绝/15 s 无回复会明确报错，不假装成功。
8. **前向记录显示**：运行完成（`done` 状态）后，runner 将日志信封 `POST /api/screening/log` 到本机 hub；`#scrLog` 显示 `已提交（HTTP 200）` 或失败原因（失败**不阻塞**筛选结果，也不自动重试）。

## 4. 前向日志与 T+N（S6）

- 落盘：`<TRADEX_DATA>/screening_log.jsonl`（默认 `<repo>/data/screening_log.jsonl`），只追加、不重写；同一 `runId` 重复提交幂等（200 `duplicate`），不同内容冲突 409。日志不通过 HTTP 暴露。
- 记录：`run`（所选交易所、`poolActiveTotal`、`counts`、条件快照、`scriptConfigs`、`dataCutoff`、`targetBars`（每标的 bar 数/首末时间/`barsHash`）、`denominator{scanned,passed,pendingOutcomes}`）；`trigger`（仅**事件字段命中**产生：`triggerId`、`triggerPrice=matchedBar.close`、`matchedBar`/`evaluatedBar`、`direction=unknown`、`directionRule`、`barsHash`）；`outcome`（由 `forward.py` 追加：T+1/T+5/T+10 的 `pending|ready|unavailable`、`evaluatedAt`、`bar`、`returnPct`、`reason`）。  
  注意：`bar.close` 等**指标类基础字段**命中也计入 run 的 `passed`，但不会产生 trigger 行（结果行无 `matchedBar`）；当前 v1 的前向跟踪针对脚本事件列（breaker-fvg 4 列）。
- 计算 T+N（纯本地、无需 Node/Pine，读 `bars.db` 的闭 bar）：
  ```bash
  python hub/screen/forward.py                    # 评估并追加 outcome，打印各 horizon 统计
  python hub/screen/forward.py --json             # 机器可读 {update, stats}
  python hub/screen/forward.py --no-update        # 只看统计，不写文件
  python hub/screen/forward.py --now 1797990300000  # 指定评估时钟（Unix ms，默认当前时间）
  ```
  - `ready`：`matchedBar` 之后**同一合约/同一周期**第 N 根已闭合 bar 存在；`returnPct = (close − triggerPrice) / triggerPrice × 100`（9 位小数），`evaluatedAt` 为该 bar 时间。
  - `pending`：后续闭 bar 不足 N 根且合约未到期（`insufficient_future_closed_bars`）。
  - `unavailable`：合约到期于交割月次月 1 日 00:00（北京）且仍不足 N 根（`contract_expired_before_horizon`），或触发价无效（`invalid_trigger_price`）；**不按 0 收益计**。
  - 月份合约不跨合约拼接；主连回退 run 按连续序列计算并单独分组披露换月跳空；W1/MO1 由本地 D1 行折叠。
  - 统计：`completed = ready`；`pending` / `unavailable` 单独列示，**永不进入** `avgReturnPct` / `winRate` 的分母；无 ready 时两项为 `null`（n/a）。`ready` 是终态，不会因后续时钟被改写。

## 5. 已知限制（v1）

- **M1 深度**：SINA 分时单标的最多约 1023 根（M1 ≈ 5 天）；超深度标的机会显示数据不足（`insufficient_bars`），不会悄悄缩短回看。
- **低流动性排除**：由保证金过滤（3 手 ≤ 2 万元）与 active 清单实现；**保证金为静态表**（来源/日期/版本随池返回），不含临近交割月加收、交易所临时调整、公司对个人账户额外上浮。
- **换月跳空**：月份合约到期后的样本记 `unavailable` 不跨月拼接；主连回退 run 保留换月跳空，不自动复权/剔除，仅在统计中按 `contractType` 分组披露。
- **N 日 / N 周隐藏**：当前仅 9 个开放周期，无 D2/N 日/N 周。
- **面板统一周期**：一次运行只有一个周期；脚本列 `breaker-fvg` 仅确认 M15。
- **HTF 脚本范围**：v1 只开放 `breaker-fvg` 一个脚本的 4 个事件列（固定参数、无 `request.security`）；`agpro-series`、`update-m1d`、`flux-charts`、HTF `fetchSeries` 留待 v1.5 或后续版本。
- **基础字段阈值**：11 个基础字段默认阈值仍为草案（未确认），界面不预填，需手填。
- **前向评估非自动**：`forward.py` 需手动/外部定时运行；只使用本地 `bars.db` 已积累的闭 bar，不联网回补；W1/MO1 需本地已有 D1 行；未提供常驻扫描、历史回测或自动交易。
- **日志文件**：`data/screening_log.jsonl` 路径沿用方案建议，待用户最终确认（见 `contract.json#forwardLog.storage`）。

## 6. 故障排查

| 现象 | 处理 |
|---|---|
| 没有“筛选”按钮 | 用 `?screen=1` 打开并刷新；确认页面无脚本加载错误（控制台 `window.__screenLoadError`） |
| 抽屉显示“筛选引擎加载失败” | `/vela.bundle.js` 取不到或哈希不符；重开抽屉重试 |
| 脚本字段拒绝运行（`script_copy_missing` / 哈希不一致） | 确认 `my-pine/screen/unicorn-breaker-block.pine` 存在且为字段目录确认的版本（sha256 `01c90444…`） |
| 池请求 409 | 挂牌月清单与 24h 缓存都不可用；可按提示勾选确认使用主连回退池（单独口径记录） |
| 大量“数据不足” | 该标的在所选周期/回看下历史不足；降低回看或换更长周期（注意 SINA 深度上限） |
| 前向日志显示失败 | 查看 `#scrLog` 的 HTTP 状态与 `hub/logs/hub.log`；失败不影响筛选结果，可重新运行生成新 runId |
| `forward.py` 输出 `forward: ...` 退出码 1 | 日志文件损坏或不可读；检查 `<TRADEX_DATA>/screening_log.jsonl` 是否为每行合法 JSON、磁盘权限与锁文件（`screening_log.lock` 超 30 s 自动视为残留） |
