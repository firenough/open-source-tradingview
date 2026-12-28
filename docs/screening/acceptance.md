# Screen v1 验收总记录（S0–S6 / G0–G6）

> 依据：`筛选面板任务计划书_v1.4.md` §6–§7、`筛选面板子任务交接说明_v2.md`（每阶段由 S6 或该阶段 agent 在本文件追加）。  
> 记录方式：每阶段一行汇总 + 逐项 PASS/FAIL + 命令/证据；各阶段详细核对见对应 `G*_acceptance_*.md`、`S*_handoff_*.md`、`S*_g*_checklist_*.md`。证据根目录 `.verify-1221/<s0..s6>/`（不进仓库）。  
> 维护规则：只追加/更新本表，不改写历史阶段的原始验收文件；FAIL 项保留原文并在其后注明修复与复验结果。

## 1. 阶段 / Gate 总览

| 阶段 | Gate | 结论 | 通过/复验时间（北京） | 详细记录 | 证据目录 |
|---|---|---|---|---|---|
| S0 契约/字段/池/闭 bar/宿主/基准 | G0 | **PASS**（按 2026-12-21 17:20 修订的单脚本 v1 范围） | 2026-12-21 17:20 | `G0_acceptance_2026-12-21.md`、`S0_progress_*.md`、`P0_report.md`、`P0_htf.md`、`contract.*`、`fields.*` | `.verify-1221/s0/` |
| S1 池/闭合 bar | G1 | **PASS** | 2026-12-22 09:30 | `G1_acceptance_2026-12-22.md`、`S1_handoff_2026-12-21.md`、`S1_api.md` | `.verify-1221/s1/` |
| S2 脚本副本/列目录 | G2 | **PASS**（仅 breaker-fvg 4 列） | 2026-12-22 10:30 | `G2_acceptance_2026-12-22.md`、`S2_handoff_2026-12-22.md`、`S2_confirmations_2026-12-22.md`、`columns/` | `.verify-1221/s2/` |
| S3 字段契约/执行器 | G3 | **PASS**（初验退回 M1/M2 修复后复审通过） | 2026-12-22 13:52 | `G3_acceptance_2026-12-22.md`、`S3_handoff_2026-12-22.md`、`S3_executor_api.md` | `.verify-1221/s3/` |
| S4 runner/快照/进度/前向日志载荷 | G4 | **PASS**（初验 G4-1..4-4 修复后通过；G5-3 重开修复后 G4 恢复通过） | 2026-12-22 19:30 / 20:50 | `G4_acceptance_2026-12-22.md`、`S4_handoff_2026-12-22.md`、`S4_runner_api.md`、`S4_g4_checklist_2026-12-22.md` | `.verify-1221/s4/` |
| S5 UI/图表联动 | G5 | **PASS**（初验 G5-1/G5-2/G5-3 + 双击守卫修复后复审通过） | 2026-12-22 20:50 | `G5_acceptance_2026-12-22.md`、`G5_rework_2026-12-22.md`、`S5_handoff_2026-12-22.md`、`S5_ui_api.md`、`S5_g5_checklist_2026-12-22.md` | `.verify-1221/s5/` |
| S6 前向日志/T+N/注册/文档/真实端到端 | G6 | **PASS**（lead 复验：275 离线 + 191 UI + 33/34 回归 + 54 真实端到端全通过；无阻塞项） | 2026-12-23 10:55 | `G6_acceptance_2026-12-23.md`、`S6_handoff_2026-12-23.md`、`S6_forward_api.md`、`S6_g6_checklist_2026-12-23.md`、本文件 §3 | `.verify-1221/s6/` |

## 2. 历史阶段验收项与证据（摘要）

### S0 / G0 — PASS
- 交付：`hub/bars_store.py`/`hub/server.py` 闭 bar 与池基础、`docs/screening/contract.*`、`fields.*`、`forward-log.schema.json`、`hash-vectors.json`、`P0_report.md`、`P0_htf.md`、`hub/tests/screen_probe_fixture.mjs`、`scripts/screen_probe.js`。
- 验收项：契约/字段/schema（自写校验器 47/47、4 条 hash 向量复算）PASS；三路径一致性（Worker/Node/图表 maxAbsDiff 0）PASS；闭 bar 冻结用例 PASS；执行宿主（开关关闭不加载 bundle/不建 worker）PASS；真实 SINA 月份池（176，公司基础）PASS；单脚本基准 <10s（breaker-fvg 4.01s/176）PASS。
- 命令/证据：`.verify-1221/s0/*`（`p0_compare.json`、`stats_formal176.json`、`validate_schemas.py` 等）。

### S1 / G1 — PASS
- 交付：`hub/feeds/sina.py` 月份池/保证金过滤/主连回退、`hub/server.py` `/api/screening/pool` + `/api/bars?closed=1`、`hub/tests/screening_pool.py`、`hub/tests/screening_closed.py`、`S1_api.md`。
- 验收项：默认月份池 PASS；保证金过滤/回退/poolVersion PASS；闭 bar 34 用例 PASS；真实网络样本 PASS；测试 `screening_pool.py`、`screening_closed.py`、`sina_months.py`、`timeframe_agg.py`、`security_guard.py`、`store_conflict.py`、`cross_site_get.py` 全通过。
- 命令/证据：`.verify-1221/s1/*`。

### S2 / G2 — PASS
- 交付：`my-pine/screen/unicorn-breaker-block.pine`（正式筛选副本，sha256 `01c90444…45ae`）、`docs/screening/columns/breaker-fvg.md`、`fields.json` 4 个 confirmed 事件列（默认 `is_true + within 5`、`minBars=21`、仅 M15、固定参数与 `parametersHash=553a9354…`）、`hub/tests/screen_probe_fixture.mjs`、`scripts/screen_probe.js`。
- 验收项：副本最小改动/原脚本不变/无 `request.security` PASS；4 事件列与图表标记对拍 PASS；开关无关 PASS；性能 176×600 × 4 列 8 Worker 4.433s PASS；许可/来源证据 PASS；probe 与测试 PASS。
- 命令/证据：`.verify-1221/s2/*`（`stats_formal176*.json`、`license/` 等）。

### S3 / G3 — PASS（复审）
- 交付：`hub/screen/{contract,fields,snapshot,executor,events,browser}.js`、`hub/tests/screening_executor.mjs`、`S3_executor_api.md`。
- 验收项：初验 M1（`within` 窗口内 NaN/null/Infinity 误当 false）与 M2（A/B 口径冲突）修复后复验 PASS；补齐加固建议；`screening_executor.mjs` 通过。
- 命令/证据：`.verify-1221/s3/*`。

### S4 / G4 — PASS（含返修）
- 交付：`hub/screen/runner.js`（池加载/目标展开/并发/重试/取消/进度/终态/stale/CSV/`buildForwardLogPayload`）、`hub/tests/screening_runner.mjs`、`S4_runner_api.md`。
- 验收项：初验 G4-1（run 记录缺 `exchanges`/`poolActiveTotal`/`targetBars`）已按 schema 修复；G4-2..G4-4 修复；G5-3 重开项（`/api/bars now=dataCutoff`）修复后恢复 PASS；`screening_runner.mjs` 177 checks。
- 命令/证据：`.verify-1221/s4/*`。

### S5 / G5 — PASS（含返修）
- 交付：`hub/screen/ui.js`、`hub/screen/ui.css`、`hub/hub.html` 开关与 `HubScreenHost`、`hub/tests/screening_ui.py`、`S5_ui_api.md`、`S5_g5_checklist_2026-12-22.md`。
- 验收项：初验 G5-1（切面板清空新面板 DOM）、G5-2（超时/关闭后在途 `pine:add` 迟到成功回复留孤儿 overlay）、G5-3（`/api/bars` 漏传 `now=dataCutoff`）修复；双击 Start 守卫；`screening_ui.py` 191 checks / 0 failed / 无未捕获 JS 异常。
- 命令/证据：`.verify-1221/s5/screening_ui_report.json`、`screening_ui_rework.log`、截图。

## 3. S6 / G6 — 交付记录（2026-12-23，G6 已通过）

> **lead G6 复审（2026-12-23 10:55）**：**通过**。本次由 lead 重跑 `screening_forward.py` 275 checks、`check_release.py` 33 suites（14 s）、`check_release.py --browser` 34 suites（70 s，含 `screening_ui.py` 191 checks）及 `screening_e2e_live.py` 54 checks 0 failed（真实 SINA + 隔离 hub + Chrome；池 174，base run 5.71 s，script run 2.1 s/23 triggers）。详细记录见 `G6_acceptance_2026-12-23.md`。无阻塞项；非阻塞加固建议与接受的默认口径见该文件。

### 3.1 阶段信息
- 目标：落地 `POST /api/screening/log` 服务端、`forward.py` T+N、全部测试注册、真实 SINA + 真实 hub 端到端验收、README/文档/验收/QA，完成 v1。
- 交付文件：`hub/screen/forward.py`（新）、`hub/server.py`（`/api/screening/log` 路由 + `/screen/*.js|css` 静态可达 + 加载 forward）、`hub/tests/screening_forward.py`（新）、`hub/tests/screening_e2e_live.py`（新，真实联网验收，不入 check_release）、`scripts/check_release.py`（注册）、`docs/screening/{S6_forward_api.md,S6_g6_checklist_2026-12-23.md,S6_handoff_2026-12-23.md,README.md,pine_prompt.md,script_intake.md,acceptance.md}`（新/更新）、`docs/screening/contract.json`（`s6Progress` + `forwardLog.storage`）、`docs/screening/contract.md` §7 一行、根 `README.md`/`README.zh-CN.md` 指针、根工作计划顶部、`.workbuddy/memory/2026-12-23.md`。
- 未做：不改引擎/指标/其他模块逻辑、不改 schema/fields/runner/executor/UI；不做历史回测/常驻扫描/自动交易；未 commit/push。

### 3.2 验收项逐项（完整证据见 `S6_g6_checklist_2026-12-23.md`）

| 验收项（交接说明 v2 §S6） | 结果 | 证明 |
|---|---|---|
| log 本地可用 | PASS | 真实 hub `POST /api/screening/log` → 200 落盘 `<TRADEX_DATA>/screening_log.jsonl`；GET/文件路径 404；`s6_live_e2e_report.json` #14/#19/#38/#51 |
| 同 runId 幂等 | PASS | HTTP + 页面 fetch 重复 POST → 200 duplicate、文件字节不变；8 并发同 body → 1 stored + 7 duplicate；重复 `forward.py` → 0 追加 |
| 非法/超大 payload 拒绝 | PASS | 真实 hub 409/400/415/403/413/404；离线 schema 必填/额外键/类型/范围/跨记录语义全拒 |
| 并发/重试安全 | PASS | 文件锁 + 并发用例（8 同 / 6 异 / 4+3 混合）、损坏日志 500 不改文件 |
| 不污染既有数据 | PASS | 仓库 `data/`、用户 `runtime-data/` 签名前后一致；`forward.py` 对 `bars.db` 只读不建库 |
| 记录 run 级分母与触发行 | PASS | 真实 base run run 记录（173 目标、counts、targetBars、denominator）+ 真实脚本 run 23 trigger 记录；离线跨记录语义测试 |
| 触发行字段 | PASS | triggerPrice/方向规则/matchedBar/evaluatedBar/barsHash/triggerId 真实记录逐字段断言 |
| 换月跳空披露 | PASS | 不跨合约拼接、到期 unavailable、主连 run 单独 `contractType` 分组；离线主连/到期用例 + 文档 §2.5 |
| T+1/T+5/T+10 单测 | PASS | `screening_forward.py` 275 checks（含精确值、推进时钟、四舍五入、闭 bar 34 例对拍、W1/MO1、到期、无效价） |
| pending/ready/unavailable 语义 + pending 不污染分母 | PASS | 真实最后一根 bar 触发 → 3 horizon pending（completed 0、avg/winRate null）；真实 12 根后触发 → 3 horizon ready；未来钟 → unavailable；真实脚本 run 23 触发独立重算一致；avg 恰为 ready 均值 |
| 无 Node/Pine 依赖 | PASS | `forward.py` 纯标准库 + `feeds/base.aggregate_daily` 路径加载；CLI 子进程测试 |
| `check_release.py` 注册 | PASS | 离线 33 suites PASS；`--browser` 34 suites PASS（含 `screening_ui.py` 自启 Chrome）；S6 唯一改动的公共文件 |
| 开关关闭零回归 | PASS | 真实 hub flag OFF：无入口/模块/请求/日志文件；离线 `screening_ui.py section_off` |
| README/验收/演示/样例/限制 | PASS | `README.md`、本文件、`S6_*` 三份、`pine_prompt.md`、`script_intake.md`、`screening_log_real_sample.json`、4 张真实截图；限制清单在 README §5 与交接 §5 |
| 未 commit/push | PASS | 最终 `git status` 见交接 §6；未执行任何 commit/push |

### 3.3 运行命令与结果（2026-12-23）

```bash
cd D:/ccproject/tradex/open-source-tradingview-main
PY="/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe"
"$PY" hub/tests/screening_forward.py            # all screening_forward checks passed (275 checks)
"$PY" scripts/check_release.py                  # PASS 33 suites in 17 s
"$PY" scripts/check_release.py --browser        # PASS 34 suites in 72 s（screening_ui.py 191 checks）
"$PY" hub/tests/screening_e2e_live.py           # 54 checks, 0 failed（真实 SINA + 真实 hub + Chrome）
```

真实端到端要点（隔离 hub + 真实 SINA，2026-12-23 09:42）：真实池 173（CZCE 83/DCE 66/SHFE 24）；base run `run-20261223-014235-001` 173/173 成功 6.6 s，日志 1 条 run；脚本 run（SHFE，breaker-fvg within 600）`run-20261223-014245-002` 23 成功 + 1 数据不足 skipped（`SINA_HC2712`）+ 0 失败 2.4 s，日志 23 trigger，overlay `pine:add` 副本 sha256 一致并成功替换；`forward.py` 真实脚本日志 T+1/T+5/T+10 各 ready 23（avg +0.021267% / +0.094351% / +0.130081%，winRate 0.434783 / 0.608696 / 0.695652），outcome 全部与真实 `bars.db` 独立重算一致；独立 demo 中真实 bar 12 根后触发 T+1/T+5/T+10 全 ready，末根触发真实钟全 pending，未来钟过交割月转 unavailable 且均不进率值分母。证据：`.verify-1221/s6/`（`s6_live_e2e_report.json`、`s6_live_e2e.log`、`screening_log_real_e2e.jsonl` 94 行、`screening_log_real_sample.json`、`forward_after_script.json`、4 张截图）。

### 3.4 未决 / 待用户拍板（不阻塞 G6）

> **lead G6 裁决（2026-12-23 10:55）**：接受默认路径 `<TRADEX_DATA>/screening_log.jsonl`；接受 v1 基础指标类字段命中不生成 trigger（只记 run 级 `passed`/`targetBars`；如需前向跟踪另行范围变更）；接受 T+N 由 `forward.py` 按需运行、不自动调度；可选录屏不作门槛。其余限制沿用下表与 G6 验收记录。

1. `screening_log.jsonl` 存储路径：现按 v1.4 §9 建议落为 `<TRADEX_DATA>/screening_log.jsonl`，请用户确认。
2. 基础字段（指标类）命中不生成 trigger 行（仅 run 级 `passed` 计数）：为 S3/S4 冻结结构；若需基础字段也做前向跟踪，属范围变更，需另行立项。
3. base 字段默认阈值仍为草案（沿用 S0/S2 挂账）；真实端到端脚本 run 为取得真实触发使用了 `within=600`（默认 `within=5` 未改）。
4. 可选录屏未录（v1.4 §7.3 说明不作为门槛），以截图 + JSON 报告为演示证据。

## 4. 变更记录

- 2026-12-21：G0 通过（修订单脚本 v1 范围）；S1 立即开工。
- 2026-12-22：G1/G2/G3/G4/G5 依次通过；G3/G4/G5 各有初验退回项并经返修复验。
- 2026-12-23：S6 交付；新增本汇总文件与 S6 记录；待 G6 验收。  
- 2026-12-23 10:55：lead G6 复审通过（见 `G6_acceptance_2026-12-23.md`）；S0–S6 / G0–G6 全部通过，v1 功能验收完成；日志路径/基础指标无 trigger/T+N 按需运行等默认口径按 lead 裁决接受。
