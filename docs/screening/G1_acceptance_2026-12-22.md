# Screen S1 / G1 验收记录

> 日期：2026-12-22 09:30（北京时间）  
> 验收人：lead（受用户委托）  
> 依据：[计划书 v1.4](<D:/ccproject/tradex/筛选面板任务计划书_v1.4.md>)、[交接说明 v2](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>) S1 节、[G0 验收记录](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/G0_acceptance_2026-12-21.md>)、`S1_handoff_2026-12-21.md`、`S1_api.md`、`contract.md` §4/§6。

## 结论

**G1 通过。S1 的 pool 与闭合 bar 交付接受；S2 可开放（范围仅 breaker-fvg）。**  
S2 正式列目录/验收前仍需用户确认：默认阈值与 within、脚本许可等（见挂账）。

## 核对结果

| 检查项 | 结果 | 依据 |
|---|---|---|
| 改动范围 | PASS | `hub/feeds/sina.py`（新增 S1 段）、`hub/server.py`（pool 路由 + `/api/bars` closed 段）、`hub/tests/screening_pool.py`、`hub/tests/screening_closed.py`、`docs/screening/S1_api.md`、`S1_handoff_2026-12-21.md`；未改 `check_release.py`、`LabTF`、UI/脚本；未 commit/push |
| 默认月份池 | PASS | 默认只返回当前挂牌月份合约，不含 `*0`；`exchange` 枚举、`code` 唯一、仅 active、`periods` 只有 9 个开放周期；当前 36 品种目录只覆盖 4 家交易所，CFFEX/GFEX=0 已如实记录 |
| 保证金过滤 | PASS | 公司基础率、3 手 ≤20,000；每项带 contractMultiplier/marginRate/marginPerLot/margin3Lots/marginSource/marginVersion/turnover；pool 级 marginPolicy 完整；缺乘数/价/率/零量仓不入池 |
| 回退 | PASS | 月份清单失败且 24h 缓存无效才回退 `main_continuous` + `month_list_unavailable`；月份与主连不混池；显式请求主连在月份可用时 409；单标的失败不触发整池回退；主连全无价 503 且不缓存空结果 |
| `poolVersion` | PASS | 内容哈希含合约类型/asOf/映射/周期/深度/保证金 policy/全部标的字段；测试覆盖改动敏感性并独立复算 |
| 闭合 bar | PASS | 34 固定时钟用例全通过（9 周期盘中/边界/夜盘/休市/派生桶/未对齐/空窗口）；`/api/bars?closed=1` 与不传 `closed` 的行为均经测试；`now`/未知周期 400 且不触达 feed；D1 16:00、H4 UTC 桶、W1/MO1 保守闭合 |
| 真实样本 | PASS | 2026-12-21 17:41 真实网络：pool 200、176 项（公司与 S0 一致），schema 0 错；5 品种 `closed=1&now=末根ms-1` 剔除 15:00 forming（119 根），9 周期状态合理；本次 2026-12-22 09:28 以临时数据目录直接调用 `pool_snapshot(force=True)` 也返回 200/可用（当前公司口径 167 项，说明池随价格浮动，非硬编码） |
| 测试 | PASS | 实跑：`screening_pool.py`、`screening_closed.py`、`sina_months.py`、`timeframe_agg.py`（47/47、11/12）、`security_guard.py`（42/42）、`store_conflict.py`（13/13）、`cross_site_get.py`（10/10）全部通过；`.verify-1221/s0/validate_schemas.py` 51/51 ok |
| 文档/接口 | PASS | S1 API 文档含 pool/closed 样例、错误码、缓存/回退、poolVersion 规则与给 S4/S5/S6 的样例 |

## 非阻塞整改/注意事项（S3/S4 前）

1. **时间单位**：`/api/bars` 返回的 `time` 是**秒**（S1 闭合规则按 `bar.time × 1000` 转毫秒；S1 API §2 已写明）。而 `contract.md` §3/§5 写 `bar 时间用 Unix 毫秒`、`barsHash` 的 time 为毫秒。S4/S3 必须显式转换并在 `barsHash` 中写明单位；建议 S0 在契约里补一句“`/api/bars` 原生 `time` 为秒，screen 内部统一转换到 ms”，避免下游混用。
2. **低流动性门槛**：S1 只以 `volume` 或 `position` 缺失/≤0 判低流动性；像成交量为 1 的远月合约仍可能进池（标 `liquidity=normal`）。原计划“低流动性不进池”没有数值门槛；请用户在 S2/池使用前确认是否需要更严格的流动性阈值。
3. **`status` 字面值**：S1 输出 `status="active"`，与已验收 schema 一致；交接文字曾写 `listed/delisted`，下游以 `active/delisted` 为准（无需改 S1）。
4. **`poolVersion` 含 `asOf`**：每次超过 10s 内存缓存的快照会带新 `asOf` → `poolVersion` 变化（即使清单相同），S4/S5 的 stale 判定会随之触发。若这不希望发生，应在 S4 前决定“poolVersion 只含内容/含价格”并同步文档；当前按 S1 文档实现。
5. **`closed=1` 的规则是 SINA 专用**，但路由对任意 source 都会套用；screen v1 只用 source=sina，建议 S3/S4 只用 sina 或后续限制。
6. **标准校验器**未用（仍为自写子集校验器 51/51）；按已知限制记录。
7. **CFFEX/GFEX 0 标的**、INE 在公司保证金口径下 0（SC/LU 被保证金筛除）；已按证据记录。N 日/N 周继续隐藏。

## 后续

- **S2 开放**（交接说明 v2 的 17:20 修订）：只正式交付 `breaker-fvg` 筛选副本 + 列清单；`agpro-series` 候选，`update-m1d`/`flux-charts` v1.5。
- 挂账确认项：默认阈值/within、脚本许可、前向日志落盘、H4 口径、clean pro 不纳入、CFFEX/GFEX 现状、`agpro-series` 是否第二脚本。S2 正式列目录前收口。
- 下一步工作见：[筛选面板下一步工作计划_2026-12-21.md](<D:/ccproject/tradex/筛选面板下一步工作计划_2026-12-21.md>)。
