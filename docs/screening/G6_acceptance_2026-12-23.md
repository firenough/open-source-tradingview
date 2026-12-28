# Screen S6 / G6 验收记录

> 日期：2026-12-23 10:55（北京时间）  
> 验收人：lead（受用户委托）  
> 依据：[交接说明 v2 S6 节](<D:/ccproject/tradex/筛选面板子任务交接说明_v2.md>)、[S6 交接](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S6_handoff_2026-12-23.md>)、[S6 API](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S6_forward_api.md>)、[S6 清单](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/S6_g6_checklist_2026-12-23.md>)、[验收总记录](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/acceptance.md>)、`forward-log.schema.json`。

## 结论

**G6 通过。S6 交付接受；S0–S6（G0–G6）全部验收通过，v1 功能范围完成。** 未发现阻塞项。已知限制与待用户拍板的默认口径见下；S6 的默认选择按建议接受。

## 本次复审实跑（lead）

| 检查 | 结果 |
|---|---|
| `screening_forward.py` | **275 checks 全通过**（schema/样例、HTTP 守卫、严格载荷、幂等并发、T+N 基础/边界、stats、CLI、data_dir） |
| `scripts/check_release.py` | **PASS 33 suites in 14 s**（21 Node + 12 Python；含新注册 `screening_closed/pool/forward.py`、`screening_*.mjs`） |
| `scripts/check_release.py --browser` | **PASS 34 suites in 70 s**（含自启 Chrome 的 `screening_ui.py` 191 checks；无 9222 时旧套件按既有策略 skipped） |
| `screening_e2e_live.py`（真实 SINA + 隔离真实 hub + Chrome） | **54 checks, 0 failed**（本次重跑 10:45，隔离临时 `TRADEX_DATA`，未用用户端口/runtime-data） |
| live 重跑摘要 | 真实池 174（CZCE/DCE/SHFE）；base run 174/174、5.71 s、1 条 run、0 trigger（基础指标类无 matchedBar）；script run 23 triggers、2.1 s；真实 T+N 结果与 bars.db 独立复算一致；本次 23 triggers 的 T+1 全 ready，T+5/T+10 各 22 ready + 1 pending（pending 不进 avg/winRate）；真实 overlay、panel 开关、幂等/守卫均通过；无未捕获 JS 异常、无 hub Traceback、仓库/用户数据签名不变 |
| 证据 | `.verify-1221/s6/`（`s6_live_e2e_report.json` 已被本次重跑更新为 54/0；`check_release_offline/browser.log`、`screening_forward.log` 等保留） |

## 交付核对要点

- **日志服务端**：`hub/server.py` 新增 `POST /api/screening/log`（本机/同源/JSON 守卫；1 MiB 上限 413；400/409/500 映射；`logbus` 记录 stored/duplicate/rejected）；仅加载 `hub/screen/forward.py`，不改引擎/指标。
- **严格校验**：`forward.py` 校验 `forward-log.schema.json` 含 G4-1 的 `exchanges/poolActiveTotal/targetBars`；记录 additionalProperties 严格；信封 `records[0]` 必须 run、其余 trigger；计数守恒、targetBars 数量、denominator、triggerId、condition、symbol、barsHash 交叉语义均验证。
- **存储/幂等/并发**：`<data_dir>/screening_log.jsonl` 追加式 JSONL；文件锁（O_EXCL、stale 30 s、等待 10 s）；runId 规范化指纹幂等（同 body 200 duplicate，不同 409）；损坏日志 500 `log_store_error` 且不改文件；并发测试 8 路同 body、6 路不同 runId 等通过。
- **T+N**：只读 `bars.db`（mode=ro）；只用同 source/symbol/timeframe 且严格晚于 matchedBar、在评估时钟已闭合的 bar；T+1/T+5/T+10；M15 forming、H4/D1 边界、W1/MO1 D1 折叠、月份到期 unavailable、主连不误判、invalid price、无库 pending 均有单测。闭 bar 规则与 S1 的 34 个冻结用例逐条一致。
- **统计**：ready=completed；pending/unavailable 不计入 avgReturnPct/winRate；wins=ready 中 returnPct>0；byHorizon/byContractType 分组；unavailableReasons；无 ready 时率为 null；与 live 重算一致。
- **注册/文档**：`check_release.py` 增加离线 `screening_closed/pool/forward.py` 和 `--browser` 自启 `screening_ui.py`；真实联网 e2e 单列不注册；README、`docs/screening/README.md`、`pine_prompt.md`、`script_intake.md`、`acceptance.md`、S6 API/交接/清单齐全。
- **未 commit/push；S6 未改执行器/字段/脚本/forward-log schema（仅消费已验收接口）。**

## 自定语义与待确认项裁决

- **接受日志路径 `<TRADEX_DATA>/screening_log.jsonl`**（默认 `<repo>/data/screening_log.jsonl`，v1.4 §9 建议）。这是 lead 的验收决定；用户若要改路径，只需调 `forward.py::LOG_FILE_NAME/data_dir` 与文档，不影响已验收语义。
- **接受基础指标类字段不产生 trigger**：v1 的 `executor.js` 只给事件字段写 `matchedBar`，S4 的 trigger 生成规则已按此验收；base-only/指标命中只进入 run 级 `passed` 与 `targetBars`，不生成可做 T+N 的 trigger。若未来要基础字段也做前向跟踪，需改 S3/S4/schema，另立范围变更。
- **接受 T+N 由外部/按需运行**（`forward.py` CLI 或函数），v1 不做定时调度/自动联网补历史；只读本地 `bars.db`。到期规则为交割月次月 1 日 00:00 北京时间；不跨月份拼接，主连按 contractType 单列。
- **接受**：`direction="unknown"`/`directionRule="event_direction_not_exported_v1"`（v1 事件列只导出 1/0）；`evaluate_outcomes` 的 ready 终态；`--no-update` 语义；锁定/指纹方案；无回退自动重试（S6 服务端幂等，客户端不重试）。
- 真实 e2e 脚本 run 用 `within=600` 仅为取得真实触发样本，默认 `within=5` 未变；基础字段默认阈值仍为草案、仅 breaker-fvg/M15、N 日/N 周隐藏、HTF 未纳入等既有挂账维持。

## 非阻塞加固建议（不影响 G6 通过）

1. `forward.py::handle_post` 只捕获 `LogValidationError/LogConflict/LogStoreError`；若 `_append_lines`/锁目录创建等抛出未包装的 `OSError`（磁盘满、权限、路径异常），会冒泡到 HTTP handler 而不会返回 500 `log_store_error`。建议把 append/锁的 OSError 统一包成 `LogStoreError`（或路由兜底）并补一个故障注入测试。
2. `compute_stats` 的 `byContractType` 只包含有 trigger 的 contractType；有 run 但 0 trigger 的类型不出现分组（顶层 runs 仍有总数）。建议未来统计文档明确，或为 0 trigger 类型保留空组。
3. `evaluate_outcomes` 的 `byHorizon` 摘要是按本次重新计算的状态累计；若 bars.db 在 ready 之后变化导致重算状态不同，摘要与保留的 ready fold 可能不一致（ready 终态保护本身正确）。可以在 ready 已存在时直接复用 stored status 计入摘要。
4. `docs/screening/acceptance.md` 的“四份脚本列说明（既有）”沿用旧范围措辞；v1 17:20 修订后正式交付仅 `breaker-fvg` 一份，建议改为“1 份已确认列说明 + 其余范围外/延后”，避免读者误解。
5. `forward-log.schema.json` 的 `scriptConfigs` 与 `forward.py` 均未限制最多 1 项；S4/S5 实际恒为 ≤1；如要让服务端也强制 v1 单脚本，可加 `maxItems:1`（或保持现状，依赖上游 contract 校验）。

## 最终状态

**G6 通过，S6 交付接受；S0–S6 / G0–G6 全部通过；v1 功能验收完成。** 未 commit/push，提交/发布仍由用户决定。验收总记录 [acceptance.md](<D:/ccproject/tradex/open-source-tradingview-main/docs/screening/acceptance.md>) 与下一步工作计划已追加 G6 结论。
