# Screen S2 / G2 验收记录

> 日期：2026-12-22 10:30（北京时间）  
> 验收人：lead（受用户委托）  
> 依据：[计划书 v1.4](<D:/ccproject/tradex/筛选面板任务计划书_v1.4.md>)、[交接说明 v2](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>) S2 节（17:20 修订：仅 breaker-fvg）、[S2 确认记录](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S2_confirmations_2026-12-22.md>)、[S2 交接](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S2_handoff_2026-12-22.md>)、[列清单](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/columns/breaker-fvg.md>)。

## 结论

**G2 通过。S2 交付接受；S3（字段契约与执行器）可开放。**

## 核对结果

| 检查项 | 结果 | 依据 |
|---|---|---|
| 范围/合规 | PASS | 仅正式交付到 `my-pine/screen/unicorn-breaker-block.pine`（本地、不在 git）；仓库只保留 `docs/screening/fixtures/screen_copies/manifest.json`，第三方 `.pine` 已移出仓库（`.verify-1221/s0/screen_copies/`）；未改 `LabTF`/server/UI/runtime/`check_release.py`；未 commit/push |
| 原脚本不变 | PASS | 原脚本 sha256 `898aca54…5e646`、28,432 字节未变；正式副本为 `01c90444…45ae`、27,330 字节、509 行 |
| 副本改动最小 | PASS | 与原脚本逐行 diff：仅显示/告警开关默认改 false（9 个）、删 4 条 `alertcondition` 与 GLOW CANDLES 7 个 `plotcandle`、末尾追加 4 个命名 plot；事件逻辑 `evForm/evTap/evHit/evFail` 未变；`request.security`=0；原归属头保留 + 许可/来源/修改说明头 |
| 4 个事件列 | PASS | `SIG_UNI_FORM / SIG_UNI_TAP / SIG_UNI_HIT / SIG_UNI_FAIL`，`display=display.data_window`，`getContext(['plots'])` 与图表 `run.plots` 同名 4 列；probe 与测试可读 |
| 字段目录 | PASS | `fields.json` 4 列已确认：`status=confirmed`、scriptHash=`01c90444…`、sourceHash、6 个默认参数与 `parametersHash=553a9354…`、`minBars=21`、`supportedPeriods=["M15"]`、`defaultCondition={is_true, within:5}`、allowedOps 仅 is_true；原 update-m1d/flux 8 列仍为 `deferred_v1_5` |
| 事件语义 | PASS | 每 bar 重置、事件 bar 为 1；`SIG_UNI_HIT` 有 2 连真（T1→T2 两次事件，9 段、最长 2）已在清单说明；600bar 分布：FORM 591/98174 (0.602%)、TAP 431 (0.439%)、HIT 412 (0.420%)、FAIL 215 (0.219%)，失败 0、缺列 0，均在 0.05%–5% 区间 |
| 图表对照 | PASS | MA2703 M15 1023 bar：TAP 3 处（745/782/881）对 `ZONE TAP`，FAIL 3 处（749/848/975）对 `FAILED`，FORM 2 处（744/750）对 `MSS`，HIT bar 882 对 T1 下穿 3029；`displaySwitchParity` 默认 vs 全开关摘要一致，series 时间与 chart bars 一致 |
| 开关无关 | PASS | 176×4 列默认 vs 全开关打开逐 bar 摘要 mismatch 0（统计见 `stats_formal176.json`/`_on.json`）；`within` 不依赖 alert 开关 |
| 性能 | PASS | 正式副本 176 池 × 600 根：Node 单线程 14.19s（prep 一次），8 Worker 全池 **4.433s**（176/176 ok，0 bad，每 Worker 3.3–4.0s）< 5s；与原 S0 copy B 的 breaker-fvg 4.01s 量级一致 |
| probe 工具/测试 | PASS | `node hub/tests/screen_probe_fixture.mjs` 实跑通过（A/B/C/D/E + 样式列 + 确定性 + 错误用例）；`scripts/screen_probe.js` 实跑正式副本→A/4 列/0 security，原脚本→B/ev* alertcondition；7 个调研脚本分类与调研一致；`hub/` 无 `screen_probe` 运行时引用 |
| 许可/来源 | PASS | 已补：可点击 URL、script id `ncO5H2lB`、作者 LunqFX、发布 2026-10-23 13:58:41 UTC、下载 2026-12-07、源码 SHA-256、页面 `OPEN-SOURCE SCRIPT` 截图/DOM（实算 sha256 与记录一致：png `40aafe…`、DOM `bc10e2…`，DOM 命中 1 次）、源码无另行许可声明、原始归属头保留；按 TV 规则 open-source 默认 MPL-2.0；第三方源码不入 git |

## 非阻塞注意事项（S3 起）

1. 字段 `supportedPeriods` 只写 `["M15"]`（已按确认收窄）；其它 8 个周期以后逐周期实测/图表对照通过再添加。`periods`/平台 9 周期能力不等于该字段已验证。
2. 基础字段 11 个 `defaultCondition` 仍是草案（本次只确认了 4 个事件列）；S3 的字段目录/契约仍需为这些草案兜底，最终 UI 默认阈值要用户确认。
3. `within=5` 按已闭合 bar 数（M15≈75 分钟）；`SIG_UNI_HIT` 的 2 连真按 bar 分别计事件，用户筛选时以 `within` 窗口为准，不要当成去重单次事件。
4. `my-pine/screen/unicorn-breaker-block.pine` 仍为本地文件，未进入 git；若将来要提交/分发，需按 MPL-2.0 文件级义务保留许可与修改版源码，不改原署名。
5. probe 输出中的 `if 块事件候选` 是启发式枚举（例如 breaker 原脚本 4 个 alertcondition 变量是更可靠的来源）；不作为 S3 字段来源，S3 只看 `getContext(['plots'])`。
6. 其余挂账不变：`agpro-series` 未纳入 v1（候选）、`update-m1d`/`flux-charts` v1.5、`clean pro` 不纳入、前向日志落盘/H4 口径/低流动性阈值/标准 schema 校验器等。

## 后续

- **S3 开放**：按交接说明 v2 S3 节实现 `hub/screen/contract.js`、`fields.js`、`executor.js`、`browser.js`、`snapshot.js` 及测试；注意 `supportedPeriods=["M15"]`（base fields 可更多）、`within`/`minBars=21`、`/api/bars` 秒→毫秒转换、Worker 并发按可用逻辑核（上限 8）。
- S3 验收后开放 S4。下一步工作计划已更新：[筛选面板下一步工作计划_2026-12-21.md](<D:/ccproject/tradex/筛选面板下一步工作计划_2026-12-21.md>)。
