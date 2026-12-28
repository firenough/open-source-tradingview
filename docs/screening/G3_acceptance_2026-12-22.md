# Screen S3 / G3 验收记录（初验退回 → 复审通过）

> **复审结果（2026-12-22 13:52）：G3 通过；S3 返工验收通过，S4 可开放。** 初验的 M1、M2 已修复并由 lead 实跑复验；两项加固建议也已落实。下方保留初验记录，最终结论以文末“G3 复审通过”为准。

> 日期：2026-12-22 13:35（北京时间）  
> 验收人：lead  
> 依据：[交接说明 v2 S3 节](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>)、[S3 交接](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S3_handoff_2026-12-22.md>)、[S3 API 文档](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S3_executor_api.md>)、`docs/screening/contract.md` §3。

## 结论

**G3 暂不通过；S4 暂不开放。** 大部分实现和测试通过，但有 2 个需要 S3 修改/对齐的契约问题（M1 为行为 bug，M2 为 A/B 口径冲突）。改完并补测试后重新交 G3 验收。

## 必须修改

### M1（阻塞）事件 `within` 窗口内的 NaN/null/undefined/Infinity 被静默当作“未触发”

- 契约：`contract.md` 开头“缺数据、NaN、缺列、执行错误和历史不足均返回 issue，不转换为 false”；`S3_handoff` 验收标准也写“缺列/NaN/短历史→issue”。
- 现状：`hub/screen/executor.js` 的 `evalOne` 只校验**评估 bar**（`series[n-1]`）是 boolean 或有限数；`within` 窗口内其它位置用 `contract.isEventTrue(series[i])` 判断，NaN/null/undefined/Infinity/非数值都被当作 false。
- 复现（固定 30 根 M15 fixture，`within=3`，`plots.SIG_UNI_FORM[N-2]` 放坏值，其余 0）：

  | 窗口内 N-2 值 | 实际返回 |
  |---|---|
  | NaN / null / undefined / Infinity | `status:"ok"`, `matched:false`, condition `status:"not_matched"`, `issues:[]` |

  证据：`.verify-1221/s3/accept_window_nan_probe.cjs` / `.json` / `.log`（实跑结果）。现有 `screening_executor.mjs` 只测试了评估 bar 的坏值（如 L205、L279 附近），没有覆盖窗口内坏值。
- 要求修改：对 `[n-within, n-1]` 内**每个**被检查的事件值，若既不是 boolean 也不是有限 number，该条件返回 `status:"issue"`、`issue.code:"data_error"`（retryable false），不得计入“未触发”。另一条条件仍必须独立求值并保留结果（不短路），整体 `status:"issue"`、无 `matched` 键。补回归测试：坏值位于窗口起点/中间/评估 bar；同时验证只有评估 bar 正常、窗口内坏值时也是 issue；两种条件顺序（A/B）都测。建议改 `evalOne` 的事件分支，先扫描窗口值类型再找最近真值。

### M2（阻塞，需行为或契约二选一并落文档/测试）`missing_column` 预检造成 A/B 短路

- 契约：`contract.md` §3“条件独立求值且不短路…每个条件都返回 `status`、`value`、`evaluatedBar`”；S3 交接验收标准也列了“A/B 不短路”。
- 现状：`hub/screen/executor.js` 在引擎返回后先做 missing/badLen 预检，命中就直接 `_symbolIssue(... conditions: [])` 返回。因此当 A=`bar.close > 0`（可求值）、B=一个缺少 plot 的脚本列时，A 也拿不到 `status/value/evaluatedBar`——实际是整 symbol 短路。现有测试 L350+ 把 `conditions: []` 当作预期，S3 API 文档 L123/L213 也这样写；这是 S3 自定的行为，和 `contract.md` 的“每个条件都返回/不短路”冲突。
- 要求：`evaluateConditions` 本身已经能对缺列/长度错按条件产生 `issueResult`。建议去掉/收窄早退，让缺列/长度错走逐条件求值：缺失条件为 `issue`（`missing_column`/`data_error`），另一条仍可 matched/not_matched；整体 issue、无 matched。相应更新测试和 API 文档。若认为“缺列是整 symbol 结构失败、不按条件返回”更好，则必须先在 `contract.md`/`contract.json` 明确写为例外并经用户确认，不能让 S4/S5 对同一输出有两套理解。默认建议按契约改代码。

## 已核对通过（其余部分）

| 检查项 | 结果 | 依据 |
|---|---|---|
| 静态隔离 | PASS | `contract.js`/`executor.js`/`snapshot.js` 无浏览器/网络/Vela 依赖；`browser.js` 独占；`hub/` 无 `screen_probe` 运行时引用 |
| 单测 | PASS（除上述遗漏） | 实跑 `node hub/tests/screening_contract.mjs`、`node hub/tests/screening_executor.mjs` 全通过；`screen_probe_fixture.mjs` 仍通过；schema 校验 51/51 |
| 字段与条件 | PASS | 15 字段（11 基础 draft + 4 breaker confirmed）；`supportedPeriods=["M15"]`、门限、参数 hash 与 S2 一致；单脚本来源、scriptHash/parametersHash 交叉校验、条件/值/within/数量拒绝路径齐全；基础字段公式/边界与独立基准一致（≤1e-9） |
| within/matchedBar | PASS（正常值情况） | `within=3` 窗口起点/最近真值/`within=1` 边界测试通过；`evaluatedBar`、`matchedBar`、value 语义正确 |
| 去重、不短路 | 部分 PASS | `data_error` 条件（评估 bar NaN）时另一条确实仍求值；`missing_column` 见 M2；重复条件只调用引擎一次且返回两条结果 |
| barsHash/snapshot | PASS | RFC 8785 子集/4 哈希向量通过；barsHash 对对象/元组一致；ms 单位、严格升序/OHLCV/`>=2000-01-01` 校验；`engineVersion` 与当前 bundle hash `4161e267…` 一致；stale 字段与 `dataCutoff<=startedAt` 校验 |
| 浏览器适配 | PASS | `.verify-1221/s3/browser_smoke.json`：真实 bundle `4161e267…` 按需加载；错误 hash 被拒；2 worker/2 symbol/2 列（`SIG_UNI_FORM`、`SIG_UNI_HIT`）`allOk`；与 Node 参考 `parity.ok=true`、无差异、scriptHash 相同；prepare 幂等；8797/9333 已释放 |
| 取消/超时/批量 | PASS（主路径） | 取消/abort/新 runId 无迟到写入；超时杀 worker 后下次重建；批量按输入顺序、单目标 issue 不中断；`onResult` 只收未取消结果 |

## 非阻塞加固建议（不单独阻断 G3）

1. **prepare 代际守卫**：`executor._ensurePrepared` 在 `await engine.prepare` 之后无“期间是否已 terminate/新 active”的校验；`BrowserWorker.prepare` 在 `terminate()` 后也可能由迟到的 prepare 重新写入 `_prepared`。当前真实 `PineWorkerEngine.terminate()` 会让挂起 prepare 永不 settle（不 resolve/reject），所以未观察到实际坏结果；但这是对引擎具体实现的隐含依赖。我用“terminate 后 prepare 仍 resolve”的 fake engine 已在 `.verify-1221/s3/cancel_during_prepare_browser.cjs` 复现 stale handle 导致下一次 `eval_error`。建议加 generation 校验（`_killSlot`/`terminate` 增代号，await 后不一致则丢弃 handle）并补“re-prepare 中取消/超时”测试，避免未来引擎升级踩坑。
2. **plot 时间对齐**：`plots[key]` 元素为 `{time,value}` 时只校验长度，不校验 `time` 是否等于 `bars[i].time`。依赖当前引擎返回顺序一致虽已由 S2/S3 冒烟证明，建议加对齐校验（不一致 → `data_error`）作为防御。
3. 既有信息不变：基础字段默认阈值仍是草案；inputs 不覆盖编译默认值（已由 S3 文档声明）；HTF 未实现；`agpro-series` 不在 v1。

## 修改后请交回

- 修 M1、M2 的代码/diff、更新后的测试与实跑输出（至少覆盖上面列出的窗口坏值用例与 missing_column A/B 用例），更新 `S3_handoff` / `S3_executor_api.md` 的语义说明；不 commit/push。
- 修好后重新验收 G3，通过后开放 S4。

---

## G3 复审通过（2026-12-22 13:52）

### 复审方式

对照初验 M1/M2 直接读了 `hub/screen/executor.js`、`browser.js` 修改，并实跑：

- `node hub/tests/screening_contract.mjs` → 全部通过（4 哈希向量、15 字段）
- `node hub/tests/screening_executor.mjs` → 全部通过
- `node hub/tests/screen_probe_fixture.mjs` → 通过（S2 fixtures 仍为 6 个）
- `.verify-1221/s0/validate_schemas.py` → `TOTAL 51/51 ok=True`
- 初验复现探针 `.verify-1221/s3/accept_window_nan_probe.cjs` 重跑：NaN/null/undefined/Infinity 在 `N-2` 均变为 `status:"issue"`、条件级 `data_error`（details index=28/time）；不再 `not_matched`。
- 自写 M2 抽查：A=`bar.close>0`、B=`SIG_UNI_FORM` 缺列 → 整体 `issue`、无 `matched`；A 仍 `matched value=106.3`，B 为 `issue missing_column details.missing=["SIG_UNI_FORM"]`。时间错位 → B `data_error`（index 28，plotTime 比 barTime 大 1ms），A 仍 `matched`。
- 加固 1 探针 `.verify-1221/s3/cancel_during_prepare_browser.cjs` 重跑：re-prepare 中取消后，下一次 execute 重新 prepare 并 `p3 ok/matched true`（修复前为 `eval_error unknown prepared handle`）；`BrowserWorker.terminate` 会递增 `_gen`，迟到 prepare 不再写入 `_prepared`。
- 真实浏览器冒烟重跑（`.verify-1221/s3/browser_smoke.json`，13:39）：`browser.checks.allOk=true`、2 workers、`prepareCalls=2`、`parity.ok=true`、diff 0、scriptHash 相同、8797/9333 已释放。

### 修复确认

- **M1**：`evaluateConditions` 事件分支现在先扫描 `[n-within, n-1]` 所有被检查值；非 boolean 且非有限 number → 该条件 `data_error`（`details.index/time`）；扫描通过后才找最近真值。测试覆盖窗口起点/中间/评估 bar、四种坏值、A/B 两种顺序；窗口外坏值不误伤。**符合 `contract.md` 的“NaN → issue 不转 false”**。
- **M2**：`execute` 删除 missing/badLen 汇总早退，改由 `evaluateConditions` 逐条件返回 `missing_column`/`data_error`；另一条基础条件仍返回 `status/value/evaluatedBar`；整体 issue、无 matched。API 文档和测试同步。引擎抛错/超时仍为 symbol 级 `eval_error/timeout`（符合区分）。**符合 §3 不短路/每条件返回。**
- **加固 2（非阻塞但已修）**：`{time,value}` 元素的 time 与 `bars[i].time` 对齐校验已生效并测试。真实浏览器/Node 参考在启用后 0 差异。
- 无新增阻断事项。初验记录中“待修”条目均关闭；基础字段默认阈值仍草案、HTF 未做等为既有范围外挂账。

### 结论

**G3 通过，S3 交付接受；S4（运行器与事件）可开放。** 返工未改 S2 脚本/服务端/UI/runtime/`check_release.py`；未 commit/push。
