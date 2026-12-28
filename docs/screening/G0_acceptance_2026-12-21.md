# Screen S0 / G0 验收记录

> 日期：2026-12-21 17:20（北京时间）  
> 验收人：lead（受用户委托）  
> 依据：[计划书 v1.4](<D:/ccproject/tradex/筛选面板任务计划书_v1.4.md>) §6、§10 末尾“2026-12-21 17:20 用户决定”；[交接说明 v2](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>)；`docs/screening/P0_report.md`、`P0_htf.md`、`contract.*`、`fields.*` 及 `.verify-1221/s0/*` 证据。

## 结论

**G0 通过（按 2026-12-21 17:20 修订后的 v1 范围）；S1 可立即开工。**  
S2 等 S1/G1 验收通过后开放。G0 的技术证据与契约按以下修订范围接受；S0 的文档同步是记录收尾项，不阻塞 S1。

## 用户决定（修订范围）

- v1 **一次 run 最多一个脚本来源**：A/B 只能来自同一脚本的列和/或基础字段，不得混两个不同脚本。
- v1 首期只开放 **breaker-fvg** 的 4 个事件列 `SIG_UNI_FORM/TAP/HIT/FAIL`；`agpro-series` 是下一候选（单脚本 6.86s，仍 <10s），待用户/lead 确认并冻结列名；`update-m1d`、`flux-charts` 退出 v1，留 v1.5（脚本文件保留）。
- **性能门槛（v1 最终）**：v1 单脚本 + 基础字段、2 条件、公司基础池 176（147 可评估）、参考机（i7-9700K，8 逻辑核）8 workers **<10s**。S0 实测 copy B 的 breaker-fvg **4.01s（176）/3.88s（147）** 达标；agpro-series 6.86s（176）也 <10s（候选）。此前“四脚本 / 任意两脚本组合 × 整池 <10s”不再作为 v1 门槛。
- v1.5 参考目标：同参考机 8 workers 四脚本约 ≤60s（实测 47.71s），作为带进度/取消的后台任务；不作为 v1 G0 门槛。
- **S1 立即开工**（不依赖字段默认阈值）；默认阈值、许可、前向日志落盘、H4 口径等待确认项挂账，不阻塞 S1，S2 正式列目录前收口。

## 逐项结果

| 检查项 | 结果 | 关键证据 |
|---|---|---|
| 契约/字段/schema | PASS（草稿→按新范围接受） | contract.md/json、contract.schema.json、fields.*；自写校验器 47/47、4 条 hash 向量复算；已知限制：未用标准 jsonschema/ajv |
| 三路径一致性 | PASS | `p0_compare.json`：公共 5 列 × 末 3 根 maxAbsDiff 0；Worker/Node 7 列；图表路径过滤 plotchar/plotshape |
| 闭合 bar | PASS | 9 周期规则；34 固定时钟用例；`closed_ref.py` 复跑；14:28 实盘 forming 剔除 |
| 月份池 | PASS | 14:25:58 快照：36 品种 / 359 个月份合约；4 交易所（CFFEX/GFEX=0）；4/6/8 并发 0 429/超时 |
| 保证金过滤（公司基础） | PASS | 3 手 ≤20,000：359→176；字段/口径写入 contract.*；明细见 `筛选池_保证金测算明细_2026-12-21.csv` |
| 性能（修订后的 v1 口径） | PASS | 8 workers，copy B，breaker-fvg 4.01s（176）/3.88s（147）；agpro-series 6.86s；原 v1 门槛已按用户决定修订 |
| HTF PoC | PASS（仅路径；不纳入 v1） | P0_htf.md：clean pro 3 boxes/3 labels 三路径一致；fetchSeries 可行；默认 tf=1 需显式传参 |
| 求值宿主 | PASS（方案选定） | 基线 top 无 VelaLab/0 bundle；shell 动态注入 54.1ms、+7.64MB heap、建引擎后 +1 worker；禁用时零加载 |
| 数据深度/时间戳 | PASS | p0_depth.json：M15 约 1023 根上限；D1 189/W1 40/MO1 10；结束标签/UTC 桶等写进契约 |
| 哈希/日志 schema | PASS | 4 向量 re-hash 一致；forward-log.schema.json + 5 样本；自写校验通过 |
| TV 对拍 | PASS（既有范围） | timeframe_agg（W1 47/47，MO1 11/12）；sina_months；N 日/N 周无数据保持隐藏 |
| 文档/记录 | 通过（按新范围）；S0 需同步 | P0_report §2 的旧 bundle hash 已改为当前 3,812,583 / `4161e267…`；pinets 工作树含 lead 未提交的 time_close 修复；S0 需把 v1 单脚本/perf/字段状态同步进 contract.json、fields.json、P0_report |

## 挂账（不阻塞 S1，S2 前收）

1. 默认阈值与 `within`（fields.json 的 defaultCondition 仍是占位草案；由用户确认）。
2. `agpro-series` 是否作为第二开放脚本（需用户/lead 确认与列名冻结）；`clean pro` 是否纳入（默认不纳入）。
3. 脚本许可/来源核验（S2 前）；前向日志落盘（建议 `data/screening_log.jsonl`）；H4 UTC 桶 vs 交易所时段；CFFEX/GFEX 当前 0 标的；N 日/N 周隐藏。
4. 标准 jsonschema/ajv 交叉验证（当前为自写子集校验器）。
5. S0 文档同步（见上）；S0 未 commit/push。

## 后续

- **S1（G1）立即开工**：按交接说明 v2 的 S1 节 + contract §4/§6（含保证金字段）。验收后开放 S2。
- **S2（G2）**：仅 breaker-fvg 的正式筛选副本与列清单（4 个事件列）；agpro-series 候选；update-m1d/flux-charts 留 v1.5。
- 其他阶段沿用交接说明 v2，S3/S4 并发配置按参考机 8 workers（上限 8），不沿用默认 2 作为达标口径。
- 下一步工作清单：[筛选面板下一步工作计划_2026-12-21.md](<D:/ccproject/tradex/筛选面板下一步工作计划_2026-12-21.md>)。

## 2026-12-22 09:30 复核：S0 收尾文档已同步

S0 已按 17:20 修订完成文档同步，G0 维持通过：

- `contract.json`：`status="g0-accepted-2026-12-21-17:20-single-script-v1-s1-open"`；新增 `g0Acceptance`、`v1Scope`；`goNoGo` 已改为 v1 单脚本门槛（breaker-fvg 4.01s/3.88s PASS，旧四脚本门槛降为历史）；`openDecisions` 同步。
- `contract.schema.json`：`scriptConfigs.maxItems=1`，v1 `scriptId` 枚举只允许 `breaker-fvg`；`fields.json` 中 update-m1d / flux-charts 的 8 个列已标 `deferred_v1_5`，breaker-fvg 4 列保留 planned。
- `contract.md` / `P0_report.md` / `fields.md` 的状态与 §5.1/S2 范围已改为单脚本 v1；P0_report 保留旧四脚本数字为历史证据。
- 经复核，这些同步与用户 17:20 决定及 G0 验收记录一致；无新增阻断。
