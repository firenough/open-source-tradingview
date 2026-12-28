# S6 / G6 验收核对清单（2026-12-23）

> 对照：`筛选面板子任务交接说明_v2.md` §S6 验收标准、`筛选面板任务计划书_v1.4.md` §7.2 完成标准 / §7.3 必交付物。  
> 结论：**S6 已交付，54 项真实端到端检查 + 275 项离线 forward 检查 + 191 项浏览器 UI 检查 + 全量离线回归 33 suites（含 browse 34 suites）全部通过；无 FAIL 项。** 待 lead G6 验收。未 commit/push。

## 1. S6 验收标准逐项

| # | 验收标准（交接说明 v2 §S6） | 结果 | 证据（测试断言 / 文件） |
|---|---|---|---|
| 1 | log 本地可用 | **PASS**：`POST /api/screening/log` 真实 hub 落盘 `<TRADEX_DATA>/screening_log.jsonl`；真实 run（173 目标）与脚本 run（SHFE 24 目标）均 HTTP 200 `stored`，hub 日志环记 `screening log: run … stored`；日志只写本地、不经 HTTP 暴露（GET 404） | live #14/#19/#38/#51；`screening_forward.py` [2]；`.verify-1221/s6/s6_live_e2e_report.json`、`screening_log_real_e2e.jsonl` |
| 2 | 同 runId 幂等 | **PASS**：同信封重复 POST（HTTP 与真实页面 `fetch` 各一次）→ 200 `{ok:true,duplicate:true,appended:0}`，文件逐字节不变；重复 `forward.py` 同钟 → `changes=0,appended=0`；离线 8 路并发同 body → 1 stored + 7 duplicate | live #19–#21、#29；离线 [4]；`S6_forward_api.md` §1.3/§2.3 |
| 3 | 非法/超大 payload 拒绝 | **PASS**：真实 hub 上 409 内容冲突、400 invalid_json、400 invalid_payload、415 非 JSON、403 外部 Origin、413 >1 MiB、GET 及文件路径 404；离线对 schema 必填键逐项删键、约 45 项类型/枚举/范围、9 项跨记录语义、信封形状 10 项全部 400 且日志为空；`MAX_RECORDS=5000` 信封上限 | live #22–#29；离线 [1][2][3] |
| 4 | 并发/重试安全 | **PASS**：文件锁（O_EXCL + stale 30 s + 10 s 等待）；离线 8 并发同 body、6 并发不同 runId、4 同 + 3 异混合，行数与幂等结果均正确；锁文件清理；损坏日志 500 `log_store_error` 且不改文件；单一 writer 追加 + fsync | 离线 [4]；`S6_forward_api.md` §1.3 |
| 5 | 不污染既有数据 | **PASS**：隔离 `TRADEX_DATA` 下仅生成 `screening_log.jsonl`/`bars.db`/SINA 缓存；真实端到端前后对比仓库 `data/` 与用户 `runtime-data/` 顶层签名完全一致；未触碰用户 8770/8765/9222；`forward.py` 对 `bars.db` 只读（`mode=ro`），`bars.db` 缺失不创建 | live #53；离线 [6]（无 bars.db → 全 pending、不创建库）；`S6_forward_api.md` §1.4/§2.2 |
| 6 | 记录 run 级分母与触发行 | **PASS**：真实 base run 记录 21 键 run 记录（`exchanges`、`poolActiveTotal=173`、`counts{173,173,173,0,0}`、`conditions`、`scriptConfigs`、`dataCutoff`、`poolVersion`、`targetBars×173` 含 `barsHash`、`denominator{scanned:173,passed:173,pendingOutcomes:0}`）；真实脚本 run 记录 23 条 trigger（`triggerId=runId:symbol:field:matchedBar.time`、`triggerPrice==matchedBar.close`、`direction=unknown`、`directionRule=event_direction_not_exported_v1`、`barsHash` 与 targetBars 一致、condition 与 run 一致）；`denominator.pendingOutcomes == len(triggers)`、`scanned==processed`、`passed<=succeeded` | live #15–#18、#39–#40；离线 [3] 接受基准 + 语义拒绝 |
| 7 | 触发行保存触发价/方向规则/matchedBar | **PASS**：schema 必填键与真实记录逐字段断言（`matchedBar{time,close}`、`evaluatedBar{time,close}`、`triggerPrice`、`direction`、`directionRule`）；真实脚本 run 事件 `matchedBar` 为事件 bar、`evaluatedBar` 为快照末根闭 bar（独立从 `bars.db` 重算核对） | live #39–#40、#49；离线 [1][3][6] |
| 8 | 连续合约换月跳空披露 | **PASS**：月份合约按快照准确 symbol 计算、不跨合约拼接；主连回退 run 以 `contractType=main_continuous` + `fallbackReason=month_list_unavailable` 记录，统计 `byContractType` 单独成组、`notes` 明示保留连续序列换月跳空；离线主连用例（`SINA_AG0` 到 2030 仍 pending、不误判到期）；文档 §2.5 与 README 限制写明 | 离线 [3] main-fallback、[6] main_continuous、[7] byContractType；`S6_forward_api.md` §2.5 |
| 9 | forward：T+1/T+5/T+10 有单测 | **PASS**：`hub/tests/screening_forward.py` 275 checks；含 12 根未来 bar 的 T+1/T+5/T+10 精确值、3 根 → T+1 ready / T+5/T+10 pending 后追加 7 根推进时钟 → 仅补 T+5/T+10、四舍五入 9 位、ready 终态不回退 | 离线 [5][6][7] |
| 10 | pending/ready/unavailable 语义正确；pending 不污染分母；样本不足明确 | **PASS**：真实现场：T+1/T+5/T+10 全 ready（23 个真实触发，avg +0.021267% / +0.094351% / +0.130081%，winRate 0.434783 / 0.608696 / 0.695652）；真实最后一根 bar 触发在真实钟 → 3 horizon 全 pending、completed 0、avg/winRate null；未来时钟过交割月 → unavailable `contract_expired_before_horizon`、仍不计入率值；真实脚本 run 每个 outcome 与独立重算一致；avg 等于 ready 样本均值 | live #30–#35、#47–#50；离线 [5][6][7] |
| 11 | 样本不足/到期显示 unavailable，不是 0 | **PASS**：pending → `insufficient_future_closed_bars`（null 三项）；到期 → `unavailable` `contract_expired_before_horizon`；无效触发价 → `invalid_trigger_price`；统计中无 ready 时 `avgReturnPct/winRate = null` 且 `unavailableReasons` 计数；不写 0 | 离线 [6][7]；live #34–#35 |
| 12 | 无 Node/Pine 依赖 | **PASS**：`hub/screen/forward.py` 仅标准库（json/os/sqlite3/hashlib/time/datetime/re…）+ 按路径加载 `hub/feeds/base.py` 的 `aggregate_daily`；CLI 由系统 Python 运行；不调用 node、不加载 `.pine`、不建 Worker | `S6_forward_api.md` §2；离线 [8] 子进程 CLI |
| 13 | 闭 bar / 仅用可验证后续闭合 bar | **PASS**：`forward.closed_reason` 与 `hub/server.py::closed_reason` 对 34 个冻结用例逐 bar 完全一致；M15 forming bar 在 close 前 pending、close 时刻 ready；H4 桶对齐与结束判闭、D1 北京 16:00 结算；W1 下周一 00:00、MO1 下月 1 日 00:00；错误 tf/source、同行/更早 bar 忽略 | 离线 [6]（closed_cases 34）、[5] |
| 14 | W1/MO1 折叠、月份到期、无效价、隔离 | **PASS**：W1/MO1 从 D1 行经 `aggregate_daily` 折叠再闭 bar 过滤；AP2704 到期 2027-05-01 00:00 北京前后 pending→unavailable；过期后仅有 1 根 future bar → T+1 ready 但 T+5/T+10 unavailable；triggerPrice 0 → unavailable；同库其他 symbol/tf 不串扰 | 离线 [6] |
| 15 | 新增测试注册进 `scripts/check_release.py`（唯一允许改） | **PASS**：`OFFLINE_PY` 增加 `screening_closed.py`/`screening_pool.py`/`screening_forward.py`；新增 `BROWSER_SELF_PY=["screening_ui.py"]` 与 `chrome_bin()`（`CHROME` env 或标准路径），`--browser` 时自启，无 Chrome 则列 skipped；`screening_*.mjs` 由原有 `*.mjs` glob 自动纳入；该文件为 S6 唯一改动 | `scripts/check_release.py`；`check_release_offline.log`（33 suites PASS）、`check_release_browser.log`（34 suites PASS；无 9222 旧套件 skipped） |
| 16 | `check_release.py`（+`--browser`）全绿 | **PASS**：离线 33 suites（21 node + 12 python）PASS；`--browser` 34 suites PASS（含 `screening_ui.py` 191 checks，55.9 s） | `.verify-1221/s6/check_release_offline.log`、`check_release_browser.log` |
| 17 | 开关关闭零回归（无入口/无 bundle/无请求） | **PASS**：真实 hub 上 flag OFF：`ScreenUI`/`VelaLab` 未定义、无 rail、无 `ui.css`/屏幕模块、无 `#scrPanel`、dock 隐藏、资源计时无 `/screen/` 与 `/api/screening/` 请求、无 `screening_log.jsonl`、hub stdout 无 `screening log:`；离线 `screening_ui.py` 的 `section_off` 同样断言零请求零 worker | live #5–#7；`screening_ui.py` `section_off`（191 checks 之一） |
| 18 | README/验收记录/演示/样例齐全 | **PASS**：`docs/screening/README.md`（使用说明+限制）、`docs/screening/acceptance.md`（汇总逐项）、本清单、`S6_handoff_2026-12-23.md`、`S6_forward_api.md`、`pine_prompt.md`、`script_intake.md`；演示证据 4 张真实截图 + 真实 JSONL/样例 + forward 统计 JSON；根 `README.zh-CN.md`/`README.md` 已加筛选面板入口指针 | §3 交付物 |
| 19 | 已知限制清单 | **PASS**：M1 深度 1023、低流动性排除、换月跳空（不拼接/主连单独分组）、N 日/N 周隐藏、保证金静态表不含临近交割月加收/临时调整/个人额外上浮、面板统一周期、HTF 脚本范围（v1 仅 breaker-fvg、无 `request.security`）在 README/交接/清单中列明 | `S6_handoff_2026-12-23.md` §5、`README.md` §限制 |
| 20 | 未 commit/push | **PASS**（待最终复核）：全程未执行 git commit/push；`git status` 只含 S6 所有权文件与文档 | 最终 `git status --short`（见交接 §6） |

## 2. v1.4 §7.2 完成标准核对

| 完成标准 | 结果 | 证据 |
|---|---|---|
| Pool 来自 active 清单，六交易所映射正确；不硬编码数量 | **PASS**：真实 pool `listed_month` 173（CZCE 83 / DCE 66 / SHFE 24，动态）；离线 `screening_pool.py`、`screening_ui.py` 六所行计数 | live #2、#8–#9；`screening_pool.py` |
| 至少两个脚本列和基础字段可运行；v1 仅 breaker-fvg | **PASS**：基础字段真实 run 173/173；breaker-fvg 真实脚本 run SHFE 24（23 成功 + 1 `SINA_HC2712` 数据不足 skipped，合法）；`screening_executor.mjs`/`screening_runner.mjs`/`screening_contract.mjs` | live #12、#38；离线 suites |
| 每行条件值/evaluatedBar、事件 matchedBar、barsHash 可复算 | **PASS**：runner 离线 177 checks + 真实日志 barsHash 与 targetBars 一致、事件 outcome 由 bars.db 独立重算一致 | live #18、#40、#49；`screening_runner.mjs` |
| forming bar 不进入结果；错误/取消/无数据/部分失败可区分 | **PASS**：S1 `screening_closed.py` + S6 闭 bar 对拍；`screening_ui.py` 全失败/部分失败/不足/无匹配/取消/错误章节 | 离线 suites；`screening_ui.py` |
| 点结果按快照联动，改配置 stale，单改图表周期不 stale | **PASS**：真实 hub 叠加 `pine:add` 副本 sha256 一致、参数固定、切 SINA_HC2701→SINA_HC2702 替换仅一个 overlay、INDS 未变、面板切 settings 后重开正常、最终关闭释放 worker | live #41–#46；`screening_ui.py` |
| 前向记录幂等，未成熟 T+N 不污染统计 | **PASS**：见 §1 #2/#10/#11 | live #19–#21、#30–#35、#47–#50 |
| 现有项目回归通过；真实网络验证与离线测试分开记录 | **PASS**：`check_release.py` 33/34 suites；真实网络验收单独为 `hub/tests/screening_e2e_live.py`（54 checks，不入 check_release）并单列证据 | `.verify-1221/s6/check_release_*.log`、`s6_live_e2e.log` |
| Screen 关闭零副作用；仅本地绑定与本地日志写入，无账号/上传/下单 | **PASS**：flag OFF 真实 hub 验证；服务端监听 127.0.0.1、Host/Origin 守卫、302 无出站业务（SINA feed 仅行情读取）；无账号/上传/下单路径 | live #5–#7；`hub/server.py` do_POST；`screening_ui.py` `section_off` |

## 3. v1.4 §7.3 必交付物核对

| 必交付物 | 位置 | 状态 |
|---|---|---|
| 实现文件 | `hub/screen/forward.py`、`hub/server.py`（`/api/screening/log` + `/screen/*.js|css` 静态可达）、`hub/tests/screening_forward.py`、`hub/tests/screening_e2e_live.py` | PASS |
| 字段目录 | `docs/screening/fields.json` / `fields.md`（既有，S6 未改） | 既有 |
| 四份脚本列说明 | `docs/screening/columns/*`（既有，S6 未改） | 既有 |
| P0/Gate 证据 | `.verify-1221/s0..s5/`（既有）+ `.verify-1221/s6/` | PASS |
| 测试结果 | 本文件 §1、`S6_handoff_2026-12-23.md` §3 | PASS |
| README 使用说明和限制 | `docs/screening/README.md` + 根 `README.zh-CN.md`/`README.md` 指针 | PASS |
| 验收记录 | `docs/screening/acceptance.md`、本清单、`S6_handoff_2026-12-23.md` | PASS |
| 脱敏 run 样例 | `docs/screening/fixtures/runner_forward_log_payload_sample.json`（既有 mock 样例）、`.verify-1221/s6/screening_log_real_sample.json`（真实 run 的 run 记录 + 前 3 triggers/outcomes）、`.verify-1221/s6/screening_log_real_e2e.jsonl`（完整真实日志 94 行） | PASS |
| 演示录屏（可选，不作门槛） | 未录制；以 4 张真实截图 + 报告替代（`.verify-1221/s6/01..04_live_*.png`） | 可选未做 |
