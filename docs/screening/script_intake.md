# 新 Pine 脚本入库流程（筛选面板）

> 适用：把一个新的 Pine 脚本接入筛选面板（v1 之外的新脚本属范围变更，见 §0）。
> 配套：`pine_prompt.md`（外部 AI 改写副本的提示词模板）、`fields.md`/`fields.json`（字段目录）、`columns/breaker-fvg.md`（首个完整样例）。
> 原则：**原脚本不动**；第三方源码不进 git 仓库，仓库只放列清单/字段目录/哈希与统计证据；入库以“用户确认 + 可复现证据”为准，不以分类结果自动放行。

## 0. 先决条件：范围许可（不做这步不要写代码）

- v1 硬约束：**一次 run 最多一个脚本来源**，首期允许的 `scriptId` 仅 `breaker-fvg`（2026-12-21 17:20 用户决定；见 `contract.md` §9、`contract.schema.json` 的 `scriptConfigs.scriptId.enum`、`hub/screen/contract.js` 的 `V1_ALLOWED_SCRIPT_IDS`）。
- 因此新脚本入库（`update-m1d`/`flux-charts`/`agpro-series` 或新来源）必须**先取得用户/lead 的范围决定**：
  - 加入 v1：需同步改 `contract.js`、`contract.schema.json`、`contract.json`、`fields.json`、`ui.js`（`SCRIPT_FILE_ID`/脚本选择项）与相关测试，并更新计划书/验收记录；
  - 排入 v1.5：只在目录中登记（`deferred_v1_5`/候选），不改运行时。
- 不做：`request.security`（HTF）脚本（E 类，归 v2）、编译失败（D 类）脚本、无许可/来源不明脚本、多脚本混在同一个 run。

## 1. 来源与许可证据

1. 记录：TradingView 脚本名、作者、script id、发布 URL、发布时间（UTC）、下载时间（本地 mtime）、原文件 SHA-256、字节数/行数。
2. 页面截证：打开脚本页截 `OPEN-SOURCE SCRIPT` 标注（截图）+ 保存 DOM 关键片段；存 `.verify-1221/<阶段>/license/`（不入仓库）。
3. 许可判定：TradingView 开源脚本默认 **MPL-2.0**；先查原源码是否另行声明其他许可（`license`/`copyright`/`©`/`MPL`/`Mozilla`/`all rights reserved` 等关键字 0 命中）。若有其他声明以源码为准并重新确认。
4. 原脚本不改：入库全程保持原文件字节与 SHA-256 不变（每阶段复核一次）。
5. 第三方源码不提交 git：正式副本只放本地 `my-pine/screen/<file>.pine`；仓库内只留 `docs/screening/columns/<script>.md` 与 `fixtures/screen_copies/manifest.json` 之类的哈希/变换/统计记录。

## 2. 探针分类（`scripts/screen_probe.js`，Node 24，离线）

```bash
node scripts/screen_probe.js "<原脚本或副本路径>" --json
# 或一并探测：node scripts/screen_probe.js "a.pine,b.pine,dir" --json --bars 600
```

输出要点：`compileOk`、`version`、`columns[]`（区分数据列/样式列）、`static.alertcondition`、`static.ifBlocks`、`security.count`、`runMs`、`class`。

| 分类 | 含义 | 处置 |
|---|---|---|
| **A** | 已有可读命名数据列 | 核对命名/`display.data_window`/事件语义 → 可直接做正式副本 |
| **B** | 有 `alertcondition`/根级信号布尔 | 每信号追加一行 `plot(expr, "SIG_...", display=display.data_window)` |
| **C** | 信号在 `if` 块内/仅 `alert()` | 需加捕获变量（改逻辑风险高）→ 暂缓，单独评估 |
| **D** | 编译失败/缺库 | 不接 |
| **E** | `request.security` ≥2 处（或 1 处且无可用信号） | HTF，v1 不支持 → 延后 v2 |

夹具自测（改探针工具后必跑）：`node hub/tests/screen_probe_fixture.mjs`（6 个自写最小脚本，覆盖 A/B/C/D/E、样式列、逐 bar 确定性、参数/缺文件/编译错误）。

## 3. 正式筛选副本（本地 `my-pine/screen/<file>.pine`）

按 `pine_prompt.md` 的硬约束改写（原逻辑不动、最小 diff），在副本头部保留原归属/许可并追加修改说明（来源 URL、作者、许可、原脚本 SHA-256、修改点、日期）。允许的修改只有：

1. 图表显示/告警开关默认值改 `false`（不删逻辑；筛选列不得挂在这些开关上）；
2. 删除纯绘图层 `plotcandle`/`plotshape`/`plotchar` 与 `alertcondition`；
3. 追加命名 `plot(..., display = display.data_window)` 数据列（事件列 `SIG_*` 为 1/0 当根事件，逐 bar 清零）。

```bash
# 计算原文件/副本 sha256（Windows Git Bash；PY 见仓库根 README 的 python 路径约定）
"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" -c "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())" my-pine/screen/<file>.pine

# 探针复核副本：应为 A（或 B 加行后为 A），security.count=0，无样式列混入数据列
node scripts/screen_probe.js "D:/ccproject/tradex/my-pine/screen/<file>.pine" --json
```

## 4. 字段目录收口（用户确认后才写 `confirmed`）

对每个输出列与用户确认并写入目录：

| 项 | 来源 | 要求 |
|---|---|---|
| `fieldId` | `script:<scriptId>#<outputKey>` | `scriptId`/`outputKey` 形状见 `contract.js`（小写字母数字与 `-`；`outputKey` 与 `plot` 名称一致） |
| `kind` | 事件/状态/度量 | v1 事件列 `event`（bool 1/0） |
| `unit` | `bool`/`price`/`percent`/… | 与 `fields.md` 约定一致 |
| `defaultCondition` | 用户确认 | 事件列 `{"op":"is_true","within":N}`，`within` 按已闭合 bar 数计（1–1000），不是告警/显示开关门控 |
| `minBars` | 脚本预热推导 | 最小已闭合 bar 数，不是 lookback 基准窗口 |
| `supportedPeriods` | 已实测证据 | 只写实际验证过的周期（如 `["M15"]`）；平台 9 周期 ≠ 字段已验证 9 周期 |
| `scriptHash` | 副本 SHA-256 | 64 hex |
| `parameters` | 原脚本 input 冻结值 | 对象，键排序无要求（hash 前按 RFC 8785） |
| `parametersHash` | 见 §5 | 64 hex |
| `status` | 用户确认 | 未确认 `draft`，确认后 `confirmed` |

落盘位置：
- `docs/screening/fields.json`：在 `fields[]` 增列/更新上述属性；更新顶层 `status`/`note`/`s2Update`（或对应阶段记录）。
- `docs/screening/fields.md`：新增/更新表格、许可与证据一行、600bar 分布口径。
- `docs/screening/columns/<script>.md`：新建列清单（来源/许可/修改点逐条、列语义、固定参数、`minBars`、`supportedPeriods`、逐标的分布、图表对照、证据路径）。
- 基础字段不变（`scriptHash=null`、`parameters={}`、`parametersHash=null`）。

## 5. 固定参数与 `parametersHash`

参数 = 原脚本中实际影响信号的 `input` 及其默认值（不改默认值本身，筛选执行时以 `scriptConfigs[0].parameters` 传入）。`parametersHash` 必须与运行时一致：

```text
parametersHash = sha256( RFC8785( 规范化 JSON ) ) 的 64 位小写 hex
# RFC 8785：对象键按 UTF-16 code unit 排序、无多余空白、数字按 ECMAScript Number 序列化
```

参考核对（breaker-fvg）：

```bash
node -e "const c=require('./docs/screening/contract.json');const f=require('./docs/screening/fields.json');const r=f.fields.find(x=>x.scriptHash);console.log(r.fieldId,r.parameters,r.parametersHash,r.minBars,r.supportedPeriods)"
```

## 6. 运行时接线（仅 v1 范围新增脚本时需要）

| 位置 | 作用 |
|---|---|
| `hub/screen/contract.js` | `V1_ALLOWED_SCRIPT_IDS`（允许的 `scriptId`）、单脚本一致性校验 |
| `docs/screening/contract.schema.json` | `scriptConfigs[0].scriptId` 的 `enum` |
| `docs/screening/contract.json` | 目录/版本/范围记录 |
| `hub/screen/ui.js` | `SCRIPT_FILE_ID`/`SCRIPT_FILE_GROUP`/`SCRIPT_FILE_NAME`（副本定位与 sha256 校验）、脚本字段分组选项 |
| `hub/screen/fields.js`（随 `fields.json` 加载） | 字段/参数/`minBars`/`supportedPeriods` 校验的数据来源 |
| `hub/screen/runner.js`、`executor.js`、`snapshot.js` | 已按字段目录通用处理；一般无需改，核对 `scriptConfigs` 透传与 `matchedBar` 行为 |

**触发行范围提醒**：当前 `executor.js` 只为事件列（`kind=event`）写 `matchedBar`，runner 只对带 `matchedBar` 的通过行生成 trigger 记录；指标/状态列通过行只进 run 级 `succeeded`/`denominator`，不产生 trigger（见 `S6_handoff_2026-12-23.md` §2.6）。新脚本若以事件列交付即可获得触发行与前向记录；度量/状态列的触发行支持属范围变更。

## 7. 验证清单（全部通过才算入库）

```bash
# 1) 探针夹具与正式副本分类
node hub/tests/screen_probe_fixture.mjs
node scripts/screen_probe.js "D:/ccproject/tradex/my-pine/screen/<file>.pine" --json

# 2) 离线套件（会跑全部 node + python 测试；字段目录变更后尤其要看 contract/executor/runner/ui）
"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" scripts/check_release.py
"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" scripts/check_release.py --browser

# 3) 真实端到端（需真实 SINA + 本机 my-pine 副本；隔离实例）
"/c/Users/bingj/AppData/Local/Programs/Python/Python314/python.exe" hub/tests/screening_e2e_live.py
```

逐项核对：
1. 原脚本 SHA-256 与入库前一致；副本 `scriptHash` 与 `fields.json` 一致；
2. `parameters`/`parametersHash` 与运行时 `scriptConfigs[0]` 逐字节一致；
3. 600bar 分布有真值占比（非恒 0/恒 1）与逐标的表；连续真值长度解释清楚（事件列连续 2 为两次事件需说明）；
4. 开关无关性：显示/告警开关 false/true 下输出列逐 bar 一致（参考 S2 验证法）；
5. 图表/原脚本对照：至少 3 处命中或抽样逐 bar 一致（证据存 `.verify-1221/<阶段>/`）；
6. `minBars`/`supportedPeriods` 与 `fields.json` 一致；未验证周期不出现在 UI 可选项；
7. `check_release.py`（含 `--browser`）全绿；测试数变化记录到对应验收/交接文档；
8. `git status` 确认只改了声明范围文件，第三方源码未进仓库；不 commit/push（除非用户要求）。

## 8. 已知限制与常见坑

- **E 类（HTF）**：`fetchSeries`/`request.security` 映射归 v2；不要用“先在本地缓存多周期”绕过。
- **C 类捕获**：在 `if` 块内加变量可能改变原型状态机（如 breaker-fvg 的 `stage`/`evTap`），需原脚本作者思路或逐 bar 对照，风险高于 B 类。
- **探针的合成数据**：`screen_probe.js` 是 600 根 M15 合成序列，`runMs` 只作相对参考；真值分布必须用真实池数据（见 `columns/breaker-fvg.md` §3）。
- **字段目录是运行时校验源**：只改 `fields.md` 不改 `fields.json` 不生效；`fields.json` 中 `status` 为 `draft` 的项不得被 UI 当作已确认判据。
- **`within` 语义**：只对事件列合法，按已闭合 bar 数计；非事件列带 `within` 会被 `contract.js` 拒绝。
- **副本与目标文件哈希**：UI 叠加 overlay 会核对 `screen/unicorn-breaker-block.pine` 的 sha256；换脚本/改副本必须同步 `SCRIPT_FILE_ID` 与目录，否则叠加报 `script_hash_mismatch`/`script_copy_missing`。
- **证据不进仓库**：许可证截图、真实端到端日志、临时副本全部放 `.verify-1221/`（本地），不提交。
