# 筛选面板 Stage v2 使用说明

> 适用版本：Stage v2（2027-01-01 起；本文含 2027-01-02 的修复口径：原始脚本参数识别、未验证周期标记、阶段记录历史、命名 List 备份恢复）。数据源固定为 **SINA 期货**；全部本地运行，无账号、无上传、无下单；不做自动交易、不做常驻扫描。
>
> 文档口径：本文说明 Stage v2 的使用行为与边界。接口/实现细节见 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md)；验收与测试证据以 [acceptance.md](acceptance.md) §5 和对应交接记录为准，本文不另行声明测试通过。历史 v1 说明见 [README_v1_history.md](README_v1_history.md)；v1.1 的脚本/字段/哈希/HTF 记录见 [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md)。
>
> Stage v2 运行时字段与脚本登记以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 为准。`fields.json`、`fields.md`、`contract.md`、`contract.json`、`contract.schema.json`、`S5_ui_api.md` 仍是 v1/v1.1 历史口径，不描述 v2 的两阶段流程。

Stage v2 的主流程：

```text
选择交易所 + 品种范围（标的池默认按月合约）
        ↓
初筛：脚本 → 周期 → 信号（可多选，OR）→ 查找范围 → 参数来源
        ↓
当前结果 List（立即可见，无需先保存）
        ↓
二筛：独立选脚本/周期/信号/范围，只扫描当前保留的标的
        ↓
手动移除 / 恢复 / 撤销
        ↓
保存到新建或已有命名 List（按准确合约代码去重）
        ↓
点击当前结果行、阶段记录命中行或 List 条目，切到准确合约与对应周期
```

## 1. 启动与入口

### 1.1 启动 hub

在仓库目录启动（与平时相同，需能访问 SINA 行情）：

```powershell
cd D:\ccproject\tradex\open-source-tradingview-main
python hub/server.py
```

默认打开 `http://127.0.0.1:8770/hub.html`。`HUB_HTTP_PORT`、`HUB_WS_PORT`、`TRADEX_DATA` 可改；筛选只服务本机访问，不开放外网。

`TRADEX_DATA` 同时影响筛选相关数据的落盘位置：

- 命名 List：`<TRADEX_DATA>/screening_lists.json`；未设置时默认 `hub/user_data/screening_lists.json`（`hub/user_data/` 已在 `.gitignore` 中）。
- 前向日志：`<TRADEX_DATA>/screening_log.jsonl`；未设置时默认 `<repo>/data/screening_log.jsonl`（见 §9）。

### 1.2 入口开关（默认开启）

- 筛选入口自 v1.1 起**默认开启**，无需每次加参数。
- `hub.html?screen=0`：显式关闭并**持久化**到 `localStorage["chartHubScreen"]="0"`。关闭状态下不显示 rail 的“筛选”按钮，不加载任何筛选样式/模块，不请求 `/vela.bundle.js`，不创建 worker，也不发 `/api/screening/*` 或 `/api/bars` 请求。
- `hub.html?screen=1`：重新开启并写回 `localStorage["chartHubScreen"]="1"`。
- 如果按钮不见了，先检查是不是之前访问过 `?screen=0`；用 `?screen=1` 或清除该 localStorage 键即可恢复。

### 1.3 打开面板与按需加载

1. 点击左侧 rail 的“筛选”按钮，打开右侧筛选抽屉（标题为 `Screening 筛选 v2`）。
2. 只有打开抽屉时，才会加载 `/vela.bundle.js`（带 SHA-256 校验）、创建筛选执行器与 worker，并请求：
   - `GET /api/own-scripts`（脚本副本/原始脚本列表）；
   - `GET /api/screening/pool`（标的池）；
   - `GET /api/screening/lists`（命名 List 摘要）。
3. “刷新池”按钮只在手动点击时重新读取标的池；面板不轮询。
4. 再次点击 rail 按钮或切换到其他面板会关闭抽屉、释放 worker，并清空**当前工作区**（当前结果 List、阶段记录、移除区、撤销栈）。已保存的命名 List 不受影响；再次打开会重新加载池与 List。

## 2. 前置：筛选脚本副本

### 2.1 两个脚本与副本

Stage v2 只开放两个脚本。筛选引擎**始终运行 `my-pine/screen/`（或 `$USER_PINE/screen/`）下的筛选副本**；原脚本只作为图表实例参数的来源。

| 脚本（scriptId） | 引擎运行的筛选副本（相对脚本根目录） | 副本 sha256 | 图表原始脚本（可提供参数） | 原始脚本 sha256 |
|---|---|---|---|---|
| Unicorn 模型（fxraptor-alpha）<br>`fxraptor-unicorn` | `screen/unicorn-model-fxraptor-alpha.pine` | `cab94de6455824ea301db4408ff5d7f1d33b9d38900fc30d000c899e295216d9` | `Unicorn/unicorn-model fxraptor-alpha.pine` | `e44fd85bb99b98b0b62934a758000ed6c66c8dff1f17a5725139cc3c3867fb13` |
| Lux Breaker Signals（Breaker Blocks with Signals）<br>`lux-breaker-signals` | `screen/lux-breaker-signals.pine` | `e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20` | `Unicorn/Break block with Signals.pine` | `9f4b5a9da61f7498801a987cd8836420c72be3230a7641a9b3057bbad80ad621` |

- 脚本根目录：默认 `<repo>/../my-pine`（本机即 `D:\ccproject\tradex\my-pine`）；设置 `USER_PINE` 时为 `$USER_PINE`。`/api/own-scripts` 只读取该目录及其子目录。
- 两对脚本的 Pine inputs 同名同数量：Unicorn 74 个、Lux 24 个。因此原始脚本实例的 inputs 也可按同源 input 定义读取给筛选副本执行。
- 副本的**相对路径必须是 `screen/...`**，且 sha256 与上表一致。

### 2.2 副本校验：必须存在且 hash 匹配

- UI 先在 `/api/own-scripts` 中按 sha256 匹配登记副本；找不到名为 `screen/unicorn-model-fxraptor-alpha` / `screen/lux-breaker-signals` 的文件或 hash 不符时，阶段配置会报错并**阻止运行**（不发 bars 请求、不建 run）：
  - `script_copy_missing`：副本不存在；
  - `script_copy_hash_mismatch`：副本存在但 sha256 与登记不一致，拒绝运行，“无法保证逐值复现”。
- 副本必须按原始字节复制，不要用编辑器改动换行或编码；Lux 副本保留源文件的 CRLF（换行变化会改变 sha256）。
- 不会静默改用其他版本或其他脚本；修好副本后重新打开抽屉/重新读取即可。
- 原始脚本可以不改动，也可以不在 `screen/` 下；它不参与筛选执行，只在图表上提供参数（见 §4）。

### 2.3 信号登记目录（`STAGE_CATALOG`）

| 脚本 | fieldId（`script:<scriptId>#<输出键>`） | 面板显示名 | 方向 | 信号类型 |
|---|---|---|---|---|
| Unicorn | `script:fxraptor-unicorn#SIG_UNI_BULL` | 多头信号（+Unicorn 确认） | 多 | confirmation（确认） |
| Unicorn | `script:fxraptor-unicorn#SIG_UNI_BEAR` | 空头信号（-Unicorn 确认） | 空 | confirmation（确认） |
| Lux | `script:lux-breaker-signals#SIG_LUX_BB_BULL` | 多头 Breaker 形成（+BB） | 多 | formation（形成） |
| Lux | `script:lux-breaker-signals#SIG_LUX_BB_BEAR` | 空头 Breaker 形成（-BB） | 空 | formation（形成） |
| Lux | `script:lux-breaker-signals#SIG_LUX_SIGNAL_UP` | 多头入场信号（signal UP） | 多 | entry（入场） |
| Lux | `script:lux-breaker-signals#SIG_LUX_SIGNAL_DN` | 空头入场信号（signal DN） | 空 | entry（入场） |

- 全局信号只使用上表 6 个 `SIG_*` 输出；每个信号登记显示名、多空方向、`supportedPeriods`/`verifiedPeriods`、`signalKind` 与参数策略。
- 信号必须来自所选脚本；**一个阶段只绑定一个脚本**。同阶段可勾选 1–8 个该脚本的信号，按 OR 处理（见 §3.2）。
- 基础字段（`bar.*`）、脚本 A/B 条件、阈值草案等已退役，不再出现在 Stage v2 面板。

## 3. 两阶段流程

### 3.1 选择标的池与范围

- **数据源固定为 SINA 期货**。交易所列出 SHFE、DCE、CZCE、INE、CFFEX、GFEX 及池内数量；支持多选。“全选”支持部分态；数量为 0 的交易所置灰，不会产生目标。
- **品种范围**由所选交易所内的标的池动态生成，不硬编码品种；不选 = 所选交易所内的全部品种；勾选品种可进一步缩小初筛目标。池变化或交易所变化后品种列表与计数随之更新。
- **标的池口径**（顶部池信息与“范围”摘要会显示合约类型、池规模、`poolVersion`、`asOf` 等）：
  - 默认优先使用**当前挂牌按月合约**（`listed_month`）。
  - 按公司基础保证金率过滤：`3 手 × 价格 × 合约乘数 × 保证金率 ≤ 20,000 元`（价格取快照 `trade`；保证金表来源/日期/版本随池返回；低流动性/退市由服务端过滤；缺乘数/价格/保证金率的标的不静默放行）。
  - 池不可用且 24h 缓存也不可用时，`GET /api/screening/pool` 返回 `409`，面板才提示主连回退：必须勾选“我已知晓并使用主连回退池”确认后才可运行。主连回退 run 记录 `contractType=main_continuous`、`fallbackReason=month_list_unavailable`。
  - **一次 run 不混池**：单次运行的目标全部来自同一标的池；月合约不会被替换成主连。
  - 单合约行情失败只算该标的数据问题（该行 `issue`，进入 skipped/failed 统计），不会触发全池回退或让整池切换。
- 修改交易所/品种只影响下一次运行，修改本身不发行情请求。

### 3.2 初筛

1. 设置“标的池与范围”（交易所、品种可选）。
2. 在“初筛条件”中设置：
   - **脚本**：Unicorn 或 Lux（显示名 + scriptId）。
   - **筛选周期**：列出该脚本的 6 个支持周期（`M15/M30/H1/H4/D1/W1`）；未验证周期带“（未验证）”标记与参数区警告（见 §5）。
   - **信号**：由脚本动态提供，可多选，至少 1 个；同一阶段内多选按 **OR** 处理。
   - **查找范围（within）**：1–1000 的整数，默认 5；表示最近 N 根**已闭合 bar** 内是否出现该信号，`1` = 最新一根已闭合 bar；各阶段独立设置。
   - **参数来源**：见 §4。
   - **回看（lookback）**：1–1023，默认 600；两阶段共用，位于初筛条件区。
3. 点击“开始初筛”。点击前会校验配置；配置错误显示在条件区（中文 + `[code]`），不发 bars 请求、不建 run。
4. 运行时会冻结快照：标的池版本、交易所、品种范围、周期、回看、条件（信号 + OR + within）、脚本配置（scriptId、scriptHash、参数与 parametersHash）、`dataCutoff = 开始时刻`、`engineVersion`；随后对目标逐个请求 `/api/bars?closed=1&now=<dataCutoff>&to=<dataCutoff>&lookback`（Unicorn 另按 `request.security` 自动请求 HTF，见 §5.3）。
5. **只使用已闭合 bar**，forming bar 不进入结果。闭 bar 边界沿用既有权口径：M1–H1 取 `time ≤ now`；H4 为 4h 桶对齐且桶末 ≤ now；D1 为北京 00:00 对齐、16:00 结算后；W1 在下周一 00:00 后；MO1 在下月 1 日 00:00 后（Stage v2 面板不开放 M1/M5/MO1）。
6. 初筛完成后，**命中立即进入“当前结果 List”**，不要求先保存到命名 List；同时生成一条只读阶段记录（见 §3.4）。当前结果 List 的列与操作见 §6。

**查找范围与 OR 的要点**

- `within` 是“最近 N 根已闭合 bar”的窗口，不是“只看第 N 根”。命中时记录实际命中的信号 bar（`matchedBar` 时间/价格）与评估 bar（`evaluatedBar`）；结果表展示信号 bar 的时间和价格。
- 同一阶段勾选多个信号时，任一信号在窗口内命中即该标的通过（OR）；不要求同时命中。多选上限 8 个信号。
- 一个阶段只能选同一脚本的信号；跨脚本组合不能放在同一阶段，只能通过“初筛 → 二筛”两阶段串联（二筛只扫描当前保留集，不是同一条件内的 AND/OR 布尔组合）。
- 每个阶段独立选择脚本、周期、信号、within 与参数；`lookback` 两阶段共用。初筛与二筛使用各自的阶段记录和参数快照。

### 3.3 二筛

- “二筛条件”与初筛结构相同，可独立选择脚本、周期、信号、查找范围、参数来源；回看共用。
- **二筛只扫描当前结果 List 中保留的标的**：请求只针对这些 symbol（`/api/bars?closed=1`），不会重新扫描整个标的池，也不会重新评估已被手动移除的标的。
- 二筛完成后，**当前结果 List 只保留二筛命中项**；每个保留条目的命中阶段链追加二筛命中（含脚本/周期/信号/方向/bar/参数快照）。
- 当前结果 List 为空时，“开始二筛（只扫当前保留）”不可用（没有可扫描的保留标的）。
- 二筛也可重跑；每次重跑追加新的阶段记录，旧阶段记录不变。
- 二筛与初筛可以来自不同脚本/周期（例如初筛 Unicorn M15，二筛 Lux W1），也可以相同；二筛成功后会清空已移除区与撤销栈。
- 二筛完成（`done`）时同样会生成阶段记录并提交前向日志；取消/运行错误不改变当前结果 List。

### 3.4 阶段记录、重跑与只读回看

- **每次初筛/二筛运行生成一条只读阶段记录**，带唯一 `recordId`（通常即该次运行的 `runId`；只有运行未产生 runId 时才用本地序号兜底）。记录包含：
  - 条件与快照：脚本、脚本版本/hash、周期、信号、within、参数来源、`parameters`、`parametersHash`、参数实例信息、参数警告、图表周期、回看、标的池/交易所/品种范围/`dataCutoff`/`engineVersion`；
  - 计数与行：`inputTotal/processed/succeeded/skipped/failed/matched`、`rows`（命中/未命中/issue 明细）、`retained/dropped`、状态与时间戳。
- **重跑初筛或二筛会追加新记录，不会修改旧记录**。阶段记录在本次面板会话内只读保存。
- 运行后，当前结果区上方的阶段条会逐条列出会话内的全部阶段记录：阶段号、时间、run 短 hash、脚本@周期、信号、within、参数来源、输入/命中/成功/跳过/失败计数；非 `done` 记录带状态。
- “查看”下拉列出“当前结果 List”和**全部**阶段记录，按“阶段号 + 时间 + 命中/输入”显示；非 `done` 的记录还会带状态（`cancelled`/`error` 等）。每个选项用唯一记录 key 选中，旧记录随时可回看。
- 阶段记录视图（只读）列：合约 code、名称、交易所、状态、命中信号、信号 bar、评估 bar；默认隐藏“成功评估但未命中”的行，issue 行仍显示；勾选“显示未命中与问题行”可查看全部行。**命中行可点击切图**：按该阶段记录自己的阶段配置/周期/信号，切到该行准确合约与对应周期，并显示该阶段的脚本/信号/方向/bar 摘要、尝试叠加 overlay；未命中与 issue 行不可点击。点击不会修改阶段记录或当前结果 List。
- **当前结果 List 只反映最近一次初筛及其后的二筛链**：初筛重跑成功后，当前结果 List 替换为新初筛命中；二筛只针对当前保留集并只保留二筛命中。旧阶段记录不会改变当前结果 List，但可回看。
- 初筛/二筛成功会清空已移除区与撤销栈；取消或运行错误**不改变当前结果 List**，但会追加一条非 `done` 的阶段记录（保留已处理行，状态可在记录/下拉中看到）。
- **会话边界**：当前结果 List、阶段记录、移除区、撤销栈都只存在于当前打开的筛选抽屉会话中；关闭抽屉、切到其他面板或刷新页面会清空。需要长期保留的标的请保存到命名 List（§7）。

**stale（配置已变更）**

- 运行后若修改初筛/二筛的脚本、周期、信号、查找范围、参数来源/参数、回看、交易所/品种范围或池版本，会显示 stale 提示条，说明哪些阶段记录相对当前配置已过期。stale **不会自动重跑**，也不会改写旧记录；重新运行会产生新的阶段记录。
- 只改图表周期、切换图表合约不会让结果 stale；但在图表上修改脚本 inputs 会改变参数快照（可能触发 stale），并在下一次运行时生效。

### 3.5 运行状态与错误

- 运行中状态区显示 `processed/total`、成功/跳过/失败与耗时；可点“取消”。取消会保留已完成行在阶段记录中，但**当前结果 List 不变**。
- 运行结束后状态条给出 `done_matched`、`no_match`、`cancelled`、`run_error` 等结果；按钮在运行期间禁用，避免重复发起。
- 行级状态：`ok`（`matched=true/false`）或 `issue`（如 `fetch_error`、`insufficient_bars`、`eval_error`、缺列/数据错误等）。
- 计数口径：`succeeded` = 行状态 `ok`；`skipped` = 所有 issue 都是 `insufficient_bars`（历史不足等，未评估脚本）；`failed` = 其他 issue。当前结果 List 只收录 `ok && matched=true` 的行。
- 单合约数据不足或行情失败仅影响该标的，不会伪造数值，也不会让整个池切换。
- 配置错误（周期不支持、信号不属于脚本、within/lookback 越界、参数不可用、脚本副本缺失/hash 不符等）在 `#scrConfigErr` 中显示，不会发 bars 请求、不会建 run。

## 4. 参数来源与桥接

### 4.1 两阶段参数区

初筛与二筛各自有“参数来源”选择与参数信息区：

- **参数来源**：`图表脚本实例（读取 Pine inputs）`（默认）或 `脚本登记默认参数`；有“重新读取图表参数”按钮。图表上脚本 inputs 变化时面板也会刷新两阶段的参数信息。
- 参数区展示：
  - **来源**：图表脚本实例标题/ID/实例更新时间（UTC），或“脚本登记默认参数（未找到图表实例 / 图表实例 inputs 为空）”；运行后阶段条同时标注回退原因代码（`no_chart_instance` / `instance_inputs_empty`）；
  - **参数摘要**：实际参数键值摘要（超出显示数量时以“…”提示总项数）；
  - **参数快照**：`parametersHash`、脚本版本、更新时间；
  - **与登记默认不同**：登记默认键中实例已提供且值不同的键；
  - **已忽略的非 input 键**（如有）；
  - **周期差异提示**与绑定警告（原始脚本实例、未上报登记默认键、HTF 自动映射等）；
  - **已验证周期**行与未验证周期警告（见 §5）。
- 两个阶段分别读取并保存自己的参数快照；初筛已生成的记录不会因之后修改图表 inputs 或二筛参数而改变。

阶段登记默认参数（“脚本登记默认参数”使用的值）：

| 脚本 | 登记默认参数 | 默认 parametersHash |
|---|---|---|
| Unicorn | `unicornMode=true, historyCount=1, enableAlerts=false, showRRTarget=false, showAddTargets=false, showPositionSize=false, showDashboard=false` | `5e78b5c26acb5dd306452836187bdfef99d7999de61f9758632b1bf7312eb241` |
| Lux | `len=5` | `71e8848a22c7b5e4e834551d54470e72b9ce9348b4f49b2b93f18cda32a19a23` |

### 4.2 实例匹配：按源码 sha256，原始脚本与副本都认可

- 图表脚本实例按源码 **sha256** 与登记匹配，不按标题猜测。以下两对 hash 都被认可：
  - 筛选副本：`screen/unicorn-model-fxraptor-alpha.pine`（`cab94de6…`）、`screen/lux-breaker-signals.pine`（`e9937857…`）；
  - 原始脚本：`Unicorn/unicorn-model fxraptor-alpha.pine`（`e44fd85b…`）、`Unicorn/Break block with Signals.pine`（`9f4b5a9d…`）。
- 图表上运行原始脚本时也能提供参数：面板会按同源 input 定义读取其 Pine inputs，并提示“图表实例使用的是原始脚本（sha256 …）：已按同源 input 定义读取参数；筛选引擎仍运行登记筛选副本。”
- 有多个同源实例时，取**开启且更新时间（updatedAt）最新**的一个；当前**没有**手动切换实例的 UI。需要改参数时，请在图表上调整目标实例的 inputs，再点“重新读取图表参数”。
- 实例的 `sourceHash` 由面板按图表指标源码计算；若历史实例在添加时经过预处理导致源码与登记副本/原始脚本不一致，将不会命中，表现为“未找到图表实例”并回退默认参数（不会猜测匹配）。

### 4.3 回退与警告

| 情况 | 实际使用的参数 | 面板显示 |
|---|---|---|
| 找到图表实例且至少有可用的已声明 input | 实例 inputs 原样传入（`mode=chart_instance`） | 来源为“图表脚本实例「标题」…”，展示摘要、`parametersHash`、差异与警告 |
| 未找到同源实例（`no_chart_instance`） | 登记默认参数 | 来源“脚本登记默认参数（未找到图表实例）”，`fallbackReason=no_chart_instance`，显示原因与警告 |
| 实例存在但没有可复用的已声明 input（`instance_inputs_empty`） | 登记默认参数 | 来源“脚本登记默认参数（图表实例 inputs 为空）”，`fallbackReason=instance_inputs_empty`，显示原因与警告 |
| 用户显式选择“脚本登记默认参数” | 登记默认参数（`mode=default`，`fallback=false`） | 来源“脚本登记默认参数”；周期差异提示仍保留 |

- **参数原样传递**：只保留副本源码声明过的 input 键；未声明的键列入“已忽略的非 input 键”，不会传入。实例缺少某个登记默认键时，该键按脚本自身默认值生效，并给出“图表实例未上报登记默认参数键（…）”警告，不会静默与登记默认混用；`changedFromDefault` 只列登记默认键中实例已提供且值不同的键。
- **周期差异警告**：图表当前周期与筛选周期不同时，显示“图表周期 X ≠ 筛选周期 Y（脚本含义跨周期可能不同）”；Unicorn 还会提示自动周期映射输入（如 `htfMode=Automatic`）与 `request.security`，因为其 HTF 来源会随周期变化。**仅提示，不阻止运行，不自动改写脚本 inputs**（见 §5.3）。
- 读取参数需要副本源码用于解析 input 名；副本缺失时阶段配置直接报 `script_copy_missing`/`script_copy_hash_mismatch`，不会进入参数回退。

### 4.4 写入记录

- **阶段记录**保存完整参数配置快照：`parameterSource`、`parameters`、`parametersHash`、`parameterFallbackReason`、参数实例信息（实例 ID/标题/周期/`updatedAt`）、`parameterWarnings`、`chartTimeframe` 等，随阶段记录只读保存。
- **当前结果 List / 命名 List 条目**保留命中阶段的参数快照：`parameters`、`parametersHash`、`parameterSource`、脚本版本/hash、周期、信号、within 与信号 bar 等信息；用于图表 overlay 时按记录里的脚本 hash 与参数重建。
- 图表链接/overlay 使用阶段记录中的脚本 hash 与参数，不使用面板当前的参数选择。

## 5. 周期与验证范围

### 5.1 支持周期与未验证标记

- 两脚本的 `supportedPeriods` 均为 `M15/M30/H1/H4/D1/W1`；`verifiedPeriods` 均为 **`M15/H4/W1`**。
- 面板周期下拉仍列出全部 6 个支持周期；未验证的 `M30/H1/D1` 显示为 **`M30（未验证）`、`H1（未验证）`、`D1（未验证）`**。
- 选中未验证周期时，参数区显示警告：**筛选周期 X 尚未逐周期验证（已验证：M15/H4/W1）；可运行，但信号真值未对拍**（X 为 M30/H1/D1）。参数区同时显示“已验证周期：M15/H4/W1 · 未验证：M30/H1/D1”行。
- 未验证周期可以运行，但本次结果没有逐周期对拍证据；不要把未验证周期的命中当作已验证结论。
- 脚本下拉的 title 中带有该脚本的已知限制（`limits`）；M1/M5/MO1 不在 Stage v2 面板开放范围。

| 脚本 | 支持周期 | 已验证周期 | minBars（登记） | 成本 | 已知限制摘要 |
|---|---|---|---|---|---|
| Unicorn | M15/M30/H1/H4/D1/W1 | M15/H4/W1 | 21 | script+HTF | M30/H1/D1 未逐周期验收；`request.security` 自动 HTF 映射随周期变化（H4→W1、W1→H1）；150m/720m 无原生周期返回空序列；实际 HTF/摆动结构需要更多回看 bars |
| Lux | M15/M30/H1/H4/D1/W1 | M15/H4/W1 | 21 | script | M30/H1/D1 未逐周期验收；无 `request.security`；`minBars` 登记为 21 |

### 5.2 验证证据级别

以下为现有记录中的证据范围，不代表 M30/H1/D1，也不代表 TradingView 对拍：

| 周期 | 数据与证据 | 覆盖内容 | 边界/未做 |
|---|---|---|---|
| M15 | v1.1 的真实 M15 对拍；Stage v2 沿用执行器/闭 bar/HTF 链路 | 两脚本 M15 信号与方向映射 | 具体测试结论以 `acceptance.md`、`V1_1_unicorn_2026-12-27.md` 为准 |
| H4 | **真实 H4 fixture（512 根）**；另用合成周期数据验证 Unicorn 的 H4 命中路径 | Lux 信号位置、within 窗口边界、`matchedBar` 时间/价格；阶段记录/行/链接/overlay；H4→W1 二筛；Unicorn 在真实 H4 fixture 上运行但 **0 事件**（HTF 映射请求 W1 limit=40） | Unicorn 真实 H4 命中路径未出现事件，命中路径用合成周期数据验证；未做 TradingView 逐周期对拍 |
| W1 | **合成周线 fixture（150 根，`synthetic:true`）**；Unicorn 的 W1 命中路径用合成周期数据 | Lux 信号位置（BB_BULL/BB_BEAR）与 within 边界；Unicorn W1 命中与 HTF 回落请求 H1（limit 1023）；W1 阶段记录/行/链接/overlay | **没有真实 W1 行情**；未做 TradingView 逐周期对拍；W1 命中路径为合成数据验证 |
| M30/H1/D1 | 无逐周期证据 | 仅支持周期下拉可选、可运行 | 未验证；无信号真值对拍，无 within/HTF 逐周期验证 |

- 证据级别说明：H4/W1 的“周期机制”部分（请求周期与 limit、HTF 请求、阶段记录、命中/未命中与 `matchedBar` 时间/价格、图表链接与 overlay）由真实 Vela Worker 引擎测试验证；Lux 的 H4/W1 信号位置另用真实 PineTS 对拍。Unicorn 在真实 H4 fixture 上没有事件，H4/W1 的命中路径用合成周期数据验证；W1 的行情数据全部为合成，不是真实周线。
- 仍待验证：M30/H1/D1 上两脚本的信号真值位置与密度；within/evaluated/matchedBar 对应；`request.security` 自动映射与周期差异提示在各组合下与实际一致；`minBars=21` 在各周期是否够；粗周期下 `/api/bars` 的 tf 组合与去重；TradingView 逐周期对拍。
- 已有验收记录见 [acceptance.md](acceptance.md) §5.5 与 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) §2.1 / §5；本文不新增或改写测试结论。

### 5.3 HTF 与 `request.security`（Unicorn）

Unicorn 的 `request.security` 使用自动周期映射；筛选周期决定主周期，HTF 来源随自动映射变化。HTF 请求沿用同一标的、同一 `dataCutoff`、`closed=1`，并受 `/api/bars` 已有原生周期限制：

| 筛选周期 | Unicorn 的 HTF 自动映射（现有记录） | 证据/边界 |
|---|---|---|
| M15 | 请求 H4、D1；150m/720m 无原生周期，返回空序列 | v1.1 真实 M15 对拍路径 |
| H4 | 主周期映射到 W1（请求 `W1 limit=40`） | 真实 H4 fixture 运行；0 事件；命中路径用合成周期数据 |
| W1 | 映射到脚本默认档 `"60"`（即 H1，请求 `H1 limit=1023`） | 合成 W1 数据命中路径 |
| M30 | 静态读脚本：H4、D1 | 未实测 |
| H1 | 静态读脚本：D1、W1 | 未实测 |
| D1 | 静态读脚本：W1 | 未实测 |

- 筛选周期与图表实例/图表当前周期不同时，HTF 来源可能不同；面板**只提示，不阻止运行，也不改写脚本内部周期参数**。如需与图表完全一致的 HTF 语义，请让筛选周期与图表周期一致，或在图表实例中明确设置周期输入后再核对。
- 150m/720m 等无原生周期的 HTF 请求返回空序列，脚本按缺失源继续（不是报错）；跨标的 `request.security` 不在当前范围。

## 6. 当前结果 List、移除/恢复/撤销

当前结果 List 是本次筛选会话的工作区，与命名 List 分开；初筛命中立即可见，无需先保存。

- **列**：合约 code、名称、交易所、阶段、脚本 / 周期、命中信号、方向、信号 bar（时间）、信号价、操作（移除）。阶段列显示 初筛/二筛；脚本/周期和命中信号来自该条目最后一个命中阶段。
- **排序**：点击“合约 code / 名称 / 交易所 / 阶段 / 脚本”表头切换升/降序；默认 code 升序；同值按 code 兜底。表头排序只影响显示，不改变保存/二筛/CSV 的条目集合。
- **移除**：点行尾“移除”。只从当前会话的候选集移出，不删除合约、不改行情、不影响已保存的命名 List，也不改变只读阶段记录。被移除项进入“已手动移除（N）”区。
- **恢复**：在已移除区点“恢复”，条目回到当前结果 List。
- **撤销上一步**：可连续撤销最近的移除/恢复操作（撤销栈）；运行中不可操作。
- **与后续流程的关系**：
  - 二筛只扫描当前结果 List 中保留的标的；被移除的标的不参与二筛。
  - 保存到命名 List 只保存当前结果 List 中当前保留的标的。
  - 初筛/二筛成功后当前结果 List 整体更新，已移除区与撤销栈清空；取消/运行错误不改变当前结果 List 与已移除项。
- **会话边界**：当前结果 List、已移除项与撤销栈在关闭抽屉、切换面板或刷新页面后清空；命名 List 仍在。若列表为空，可查看阶段记录、恢复已移除项（如仍在会话内），或重新运行初筛。
- 当前结果 List 只反映最近一次初筛与随后的二筛链；历史阶段记录中仍可回看更早的命中/未命中/issue 行（§3.4）。

## 7. 命名 List

命名 List 是与当前筛选工作区分开的持久保存区，用于后续查看、管理和打开图表。

### 7.1 保存与追加

1. 先运行初筛/二筛，并按需在当前结果 List 中移除/恢复。
2. 在“保存到命名 List”区选择“目标”：
   - `新建 List…`：填写“新 List 名称”（最多 60 个字符；服务端会去控制字符并截断到 60）；`contractType` 取当前池的合约类型（`listed_month` 或 `main_continuous`）。
   - 已有 List：列表项显示名称、条目数和合约类型；追加时保留原名与类型，只把新 code 追加进去。
3. 保存前信息区显示“将保存 N 个标的 · 合约类型 · 按准确合约代码去重”，追加时还显示目标 List 现有条目数。当前结果 List 为空或未填新名称时保存按钮不可用。
4. 点“保存到 List”。状态区显示“已保存到 List「…」：新增 N 个，跳过 N 个（原因×数量）”；新 List 会出现在目标下拉与下方 List 查看区，并自动选中。
5. 保存不会清空当前结果 List；命名 List 也不会因之后在当前工作区移除/重跑而改变。

### 7.2 去重与合约类型规则

- 按**准确合约代码**（`code`，如 `MA2701`）去重，不按品种或主连代码归并；重复的 code 不会再次加入，计入 `skipped`。
- **List 不混合约类型**：`listed_month` 与 `main_continuous` 不混在同一个 List；新建时的类型由当前池决定；向已有 List 追加类型不一致的条目会被拒绝（保存失败并显示原因），不会改变 List 类型。
- **月合约不会被主连替换**：已有月份合约 code 的 List 收到主连条目时跳过并报告 `main_continuous_cannot_replace_listed_month`；不会把月合约自动换成主连。
- 跳过原因（`skipped[].reason`）：

| reason | 含义 |
|---|---|
| `duplicate_code` | 准确合约代码已在目标 List 中 |
| `main_continuous_cannot_replace_listed_month` | 试图用主连条目替换已有月合约 code |
| `contract_type_conflict` | 条目的合约类型与 List/已有条目冲突 |
| `missing_code` | 条目缺少 code，无法去重 |

### 7.3 查看、打开与删除

- 在“目标”下拉选中一个 List 会读取明细并在下方显示：`List「名称」· N 个标的 · 月份合约/主连合约`；每行显示 code、名称、命中/阶段摘要，以及“打开到图表”按钮（见 §8）。
- “删除此 List”会从存储中删除当前选中的 List；当前结果 List 不受影响。删除会立即生效，面板不提供撤销；需要保留时可以先备份数据文件（见 7.4）。
- 保存/追加/删除后列表摘要按 `updatedAt` 降序显示。

### 7.4 存储、备份与恢复

- 文件：`<TRADEX_DATA>/screening_lists.json`；未设置 `TRADEX_DATA` 时默认 `hub/user_data/screening_lists.json`（已 gitignore）。同一目录下的 `screening_lists.json.bak` 是上一次**有效**主文件的备份。
- 写入：在**本机 hub 进程内**用 `threading.Lock` 串行化，先写 `screening_lists.json.tmp`，再原子替换主文件；只有当前主文件可解析时才把它轮换为 `.bak`。
- 损坏与恢复：
  - 主文件**存在但 JSON 损坏/不可读**时，优先读取同目录 `.bak`；GET 返回备份中的 List 内容（可能是上一次有效保存的版本，不包含最近一次未成功写入的改动）。
  - 若主文件**存在但损坏/不可读**且 `.bak` 也**不可用**，GET 与 POST（保存/删除）返回 **HTTP 500**，错误为 `store_corrupt`（附原因），**拒绝覆盖原文件**；面板会显示 List 读取失败/保存失败。
  - 主文件损坏但 `.bak` 有效时，下一次成功保存会写入新的主文件，并保留旧的好备份（不会用损坏字节覆盖 `.bak`）。
  - 主文件不存在（首次使用）时按空 List 库处理。
- 手工恢复步骤（建议先停止 hub）：
  1. 关闭使用该数据目录的 hub 进程，避免并发写。
  2. 把当前 `screening_lists.json`（若存在）改名保留，例如 `screening_lists.json.broken-<时间>`，不要直接删除。
  3. 确认 `screening_lists.json.bak` 可解析后，复制为 `screening_lists.json`（保留一份备份副本）；若 `.bak` 也不可用，先保留现场并人工修复 JSON，不要让面板用空库覆盖。
  4. 重启 hub，打开筛选面板核对 List 内容。恢复 `.bak` 会回到备份时点，最近一次保存/删除可能丢失。
- **锁的边界**：`threading.Lock` 只串行化同一个 hub 进程内的线程，面向本机单 hub 进程；**不是跨进程文件锁**。不要让多个 hub 进程同时写同一个 `TRADEX_DATA` 目录（可能互相覆盖/损坏）。
- 上限与请求限制：
  - `MAX_LISTS = 200` 个 List（超过时新建返回 400）；
  - 单 List `MAX_ENTRIES = 5000` 个条目（超过时拒绝）；
  - 请求体上限 2,000,000 字节（超过返回 413）；
  - 名称最多 60 字符；条目 `code` 需满足 `[0-9A-Za-z_-]+` 且不超过 40 字符。
- 接口（维护者）：`GET /api/screening/lists`（摘要）、`GET /api/screening/lists?id=<id>`（或 `/lists/get?id=`，明细；不存在 404）；`POST /api/screening/lists/save`、`POST /api/screening/lists/delete`（同源 JSON；错误状态包括 400/403/404/413/415/500）。`store_corrupt` 属于 500 存储损坏类错误。
- 备份只保留一代 `.bak`，不是版本历史或审计日志；List 的追加不保留旧版本，条目保留来源 run 与阶段快照但不提供多版本差异。重要 List 建议定期手工复制数据文件。

## 8. 图表联动

- **触发**：
  - 当前结果 List 的某一行（行内“移除”按钮除外）：使用该条目**最后一个命中阶段**的周期与参数（通常是二筛命中；未进入二筛则用初筛），不使用面板当前配置。
  - 命名 List 查看区条目的“打开到图表”：同样使用该条目最后一个命中阶段。
  - 阶段记录只读视图的**命中行**：使用该阶段记录自己的阶段配置、周期、信号与参数；例如查看阶段 1 记录时，即使之后跑过二筛，也按阶段 1 记录联动。未命中与 issue 行不可点击。
- **合约与周期**：图表切到条目的准确合约代码（`code`/`symbol`，月份合约保持月份代码，不换成主连）和所用命中阶段的周期（初筛/二筛各自记录的 `timeframe`）。W1 链接会真正切到周线（`VELA_TF.W1 = "1W"`）。
- **摘要**：联动区显示图表合约、周期、命中阶段/脚本/周期/信号显示名、方向、信号 bar 时间与价格，以及记录中的 `scriptHash`、`parametersHash`。阶段记录命中行使用该阶段的摘要；当前结果行与 List 条目使用其最后一个命中阶段的摘要（List 查看区行内仍展示完整命中阶段链摘要）。
- **脚本 overlay**：
  - 切换图表后，以固定 `pine:add` 叠加筛选副本原文（`screen-overlay-<seq>`），`inputs` 使用阶段记录中的参数，不修改用户已有指标；新的链接会先移除上一个筛选 overlay。
  - 只替换筛选自己的 overlay；图表上其他指标不受影响。overlay 的脚本副本按记录中的 `scriptHash` 从 `/api/own-scripts` 解析。
  - 关闭筛选抽屉或切换到其他面板时，筛选会移除自己叠加的 overlay；已保存的命名 List 不受影响。
- **失败时保留导航**：
  - 脚本副本缺失或 hash 不符时，**仍完成图表切换并保留信号摘要**，同时显示具体原因（如 `script_copy_missing` / `script_copy_hash_mismatch`），不会发送 `pine:add`，也不会假装 overlay 成功。
  - 图表未在 15 s 内确认 overlay、等待图表加载超时（8 s）、图表拒绝或 iframe 不可用时，均显示明确错误，导航与摘要保留。
  - 若记录里的脚本 hash/参数 hash 与当前副本不一致，会显示“无法保证逐值复现”的警告；若图表移除了筛选 overlay，联动区会标记 overlay 已移除。
- 阶段只读视图本身只用于回看，不会改变当前结果 List；其中命中行点击后的导航、摘要与 overlay 走同一联动流程，同样适用上面的失败保留导航规则。

## 9. 前向日志与 CSV

### 9.1 前向日志

- 每次初筛/二筛运行到达 `done` 后，runner 将日志信封 `POST /api/screening/log` 到本机 hub；服务器按 `runId` **幂等**追加到 `<TRADEX_DATA>/screening_log.jsonl`（未设置 `TRADEX_DATA` 时默认 `<repo>/data/screening_log.jsonl`）。日志文件不通过 HTTP 暴露。
- 同一 `runId` 重复提交返回 200 duplicate；不同内容冲突拒绝；取消/运行错误的 run 不提交（面板显示跳过原因 `run_cancelled`/`run_error`）。
- 面板日志区 `#scrLog` 显示最近一次阶段运行的提交状态：`已提交（HTTP 200）`、`未提交（跳过：…）`、`提交失败：…`（失败不阻塞筛选结果，也不自动重试）。每次运行有独立 `runId`；需要重新提交时重新运行会生成新 runId。
- 日志记录沿用 v1 结构：`run`（条件/脚本配置/快照/分母/计数等）、`trigger`（事件信号命中，含信号字段、`matchedBar`/`evaluatedBar`、触发价等）、`outcome`（由 `forward.py` 追加）。多信号 OR 组会记录每个实际命中的信号；`run` 级 `passed` 仍按标的计一次。
- `hub/screen/forward.py` 评估 **T+1 / T+5 / T+10**（纯本地、读 `bars.db` 的已闭合 bar，无需 Node/Pine）：

```bash
python hub/screen/forward.py                    # 评估并追加 outcome，打印各 horizon 统计
python hub/screen/forward.py --json             # 机器可读 {update, stats}
python hub/screen/forward.py --no-update        # 只看统计，不写文件
python hub/screen/forward.py --now 1797990300000  # 指定评估时钟（Unix ms，默认当前时间）
```

  - `ready`：信号 bar 之后同一合约/同一周期第 N 根已闭合 bar 存在；`returnPct = (close − triggerPrice) / triggerPrice × 100`（`triggerPrice = matchedBar.close`）。
  - `pending`：后续闭 bar 不足且合约未到期；`unavailable`：合约到期前不足 N 根或触发价无效等（不按 0 收益计）。
  - **统计分母只计 `ready`（`completed`）**；`pending` / `unavailable` 单独列示，不计入 `avgReturnPct` / `winRate`；无 ready 时两项为 `null`（n/a）。
  - 月份合约不跨合约拼接；主连回退 run 按连续序列单独分组披露；W1/MO1 相关的折叠沿用 v1 的 D1 路径（细节见 `S6_forward_api.md`）。
  - `forward.py` 按需运行（手动或外部定时）；不会自动调度，也不做常驻扫描或自动交易。
- 存储路径与历史 schema 详见 `S6_forward_api.md`、`forward-log.schema.json`；v1 的 `README` 相关描述保留在 [README_v1_history.md](README_v1_history.md)。

### 9.2 CSV 导出

- 点“导出当前 List CSV”导出**当前结果 List**（当前保留的条目及命中阶段快照），文件名 `screen_list_<毫秒时间戳>.csv`；UTF-8，CRLF，RFC4180 转义。
- 导出内容始终是当前结果 List 的当前保留条目（被移除的条目不导出）；阶段只读记录不单独导出，命名 List 也不直接导出。按钮仅在当前结果 List 视图、当前结果 List 非空且未在运行时可用；切到阶段只读视图或运行中保持禁用。
- 导出的不是 v1 的固定 29 列格式，而是基于当前结果表及阶段快照的当前列；包含 `code, symbol, name, exchange, contractType, stage, scriptId, scriptVersion, scriptHash, timeframe, within, parameters, parametersHash, parameterSource, signalField, signalDisplayName, direction, signalKind, signalBarTime, signalBarClose, evaluatedBarTime, evaluatedBarClose, sourceRunId, hitSummary, stagesJson`（以 `hub/screen/ui.js` 当前实现为准）。
- 阶段只读视图用于检查命中、未命中与 issue 行，不提供单独的 CSV 导出；处于阶段只读视图时按钮禁用。

## 10. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 没有“筛选”按钮 | 之前访问过 `?screen=0`，开启了关闭偏好；或筛选模块加载失败 | 访问 `hub.html?screen=1` 或清除 `localStorage["chartHubScreen"]`；查看浏览器控制台 `window.__screenLoadError` |
| 抽屉显示“筛选引擎加载失败” | `/vela.bundle.js` 取不到或 SHA-256 校验失败 | 确认 hub 静态资源正常；关闭抽屉后重开重试；查看 `hub/logs/hub.log` |
| 阶段报 `script_copy_missing` | 副本不在 `screen/` 或 `USER_PINE` 指向错误目录 | 把副本放到 `<脚本根>/screen/unicorn-model-fxraptor-alpha.pine` / `screen/lux-breaker-signals.pine`；确认 `USER_PINE` |
| 阶段报 `script_copy_hash_mismatch` | 副本被编辑/换行或编码变化，sha256 与登记不一致 | 用登记副本原样替换（Lux 保留 CRLF）；不要修改副本后运行 |
| 参数来源显示“脚本登记默认参数（未找到图表实例）” | 图表没有同源脚本实例，或实例源码 hash 不匹配（例如经过预处理/已修改） | 在图表上添加原始脚本或登记副本并设置 inputs，点“重新读取图表参数”；或确认使用默认参数回退 |
| 出现“图表实例使用的是原始脚本…” | 图表实例运行的是原始脚本，不是筛选副本 | 正常提示：参数按同源 input 读取，引擎仍运行筛选副本；无需处理 |
| 参数区提示“图表周期 X ≠ 筛选周期 Y” | 图表当前周期与筛选周期不同 | 仅提示；Unicorn 的 HTF 自动映射可能不同。需要一致语义时让筛选周期与图表周期一致 |
| 参数区提示“图表实例未上报登记默认参数键（…）” | 实例 inputs 缺少部分登记默认键 | 这些键按脚本默认值生效；如需与登记默认一致，在图表实例中确认 inputs 后重新读取 |
| 周期下拉显示“（未验证）” | 选择的是 M30/H1/D1 | 已验证为 M15/H4/W1；未验证周期可运行但未对拍，不要当作已验证结论 |
| 池请求 409 / 出现主连回退提示 | 挂牌月清单和 24h 缓存都不可用 | 按提示勾选“我已知晓并使用主连回退池”后才可运行；主连 run 单独记录 `contractType=main_continuous` |
| 大量“数据不足”（`insufficient_bars`） | 该标的在所选周期/回看下历史不足（SINA 单标的约 1023 根上限） | 降低回看或换更长周期；数据不足不会被伪造为未命中 |
| “开始二筛（只扫当前保留）”不可用 | 当前结果 List 为空 | 先运行初筛并保留标的；二筛只扫描当前保留集 |
| 当前结果 List 被替换或清空 | 初筛重跑成功会替换为新初筛命中；二筛只保留二筛命中；或关闭抽屉/刷新页面清空了会话 | 查看阶段记录确认；需要长期保留请保存命名 List；旧阶段记录在会话内仍可回看 |
| 找不到旧阶段记录 | 阶段记录只在当前面板会话内保存 | 在当前会话的“查看”下拉中选择全部记录；关闭抽屉/刷新页面后不保留 |
| “导出当前 List CSV”不可用 | 当前结果 List 为空、正在运行，或正在查看阶段记录 | 等待运行结束，把“查看”切回“当前结果 List”并确保有保留条目；导出内容始终是当前结果 List，不导出阶段记录 |
| 保存报“store_corrupt” / List 读取 HTTP 500 | 主文件存在但损坏且 `.bak` 不可用，或文件不可读 | 停止 hub，保留现场，按 §7.4 检查/恢复 `.bak`；不要直接覆盖损坏文件 |
| List 保存显示“跳过 N 个（duplicate_code×…）” | 准确合约代码已存在或类型冲突 | 这是去重/类型规则的正常结果；查看状态区的 skipped 原因；月合约不会被主连替换 |
| List 追加被拒绝（400，contractType 不一致） | 当前池类型与目标 List 类型不同 | 不混池：新建对应类型的 List，或切回原池后再追加 |
| 前向日志显示提交失败 | POST 失败/超时/服务端拒绝 | 查看 `#scrLog` 的 HTTP 状态与 `hub/logs/hub.log`；失败不阻塞筛选结果，也不自动重试；重新运行会生成新 runId |
| `forward.py` 输出 `forward: …` 且退出码 1 | 日志文件损坏/不可读，或锁不可用 | 检查 `<TRADEX_DATA>/screening_log.jsonl` 每行是否为合法 JSON、磁盘权限与 `screening_log.lock`（超 30 s 视为残留） |
| 图表已切换但 overlay 报错/超时 | 脚本副本缺失、hash 不符、图表拒绝或 15 s 内未确认 | 导航与信号摘要仍保留；按错误原因修复副本/重试；查看联动区的 `scriptHash`/`parametersHash` 与警告 |

## 11. 已知限制与待验证项

**周期与脚本**

- 仅 M15/H4/W1 有逐周期验证证据；**M30/H1/D1 未逐周期验证**（可运行但未对拍）。未做 TradingView 逐周期对拍；W1 只有合成 150 根周线，没有真实 W1 行情；Unicorn 在真实 H4 fixture 上 0 事件，其 H4/W1 命中路径用合成周期数据验证。
- 一次阶段只绑定一个脚本；同阶段只能选该脚本的信号，按 OR 处理。跨脚本组合只能通过初筛/二筛串联，不是同一条件内的 A 且 B / A 或 B。面板不开放 M1/M5/MO1；无基础字段/阈值条件。
- Unicorn 的 `request.security` 自动映射随周期变化（H4→W1、W1→H1，M30/H1/D1 仅有静态读脚本的映射）；面板只提示周期差异，不改写脚本内部周期参数；未做跨周期语义一致性验证。
- 目录登记 `minBars=21`，但 Unicorn 的 HTF/摆动结构实际需要更多回看 bars（默认 600）；150m/720m 等无原生周期 HTF 返回空序列。

**参数桥接**

- 只读取图表实例实际保存/上报的 inputs；实例未上报登记默认键时按脚本自身默认值生效并给出警告，不保证与登记默认完全一致。已忽略未声明的键。
- 有多个同源实例时自动取开启且更新时间最新的实例，**没有手动切换实例的 UI**；需要换参数请在图表上修改目标实例。
- 实例按源码 sha256 匹配；经过 `pine_convert` 等预处理导致源码与登记不一致的历史实例不会命中（表现为未找到实例并回退默认）。未对所有历史图表实例逐一核对。
- 参数来自图表实例时，图表周期与筛选周期不同会使脚本内部周期相关结论可能不同；只提示，不阻止，不自动改写 inputs。
- 原始脚本实例可提供参数，但筛选引擎始终运行筛选副本；若副本缺失/hash 不符，阶段直接拒绝运行（不会改用原始脚本执行）。

**阶段记录与当前结果**

- 阶段记录、当前结果 List、移除/恢复/撤销均为当前面板会话的内存状态；关闭抽屉、切换面板、刷新页面即清空。阶段记录只读保存于会话内，不落盘、不跨会话、不提供导出；旧记录可回看但不会改变当前结果 List。
- 当前结果 List 只反映最近一次初筛 + 其后的二筛链；初筛重跑会替换当前 List，旧阶段记录保留在会话历史中。
- 取消/运行错误会追加非 `done` 阶段记录并保留已处理行，但不改变当前结果 List。
- CSV 只导出当前结果 List 的当前列；阶段只读视图与运行中按钮禁用，不是 v1 的固定 29 列，也不导出阶段记录或命名 List 的历史。
- 配置变更只提示 stale，不自动重跑，不修改旧记录。

**命名 List**

- 单机单用户单文件存储；锁是进程内 `threading.Lock`，不是跨进程文件锁。不要让多个 hub 进程同时写同一个 `TRADEX_DATA`。
- `.bak` 只保留一代；主文件损坏时以 `.bak` 的上一次有效保存为准，最近的改动可能丢失；主文件存在但损坏且备份也不可用时返回 500 并拒绝覆盖。面板删除 List 没有撤销 UI，恢复依赖 `.bak` 手工操作。
- List 不混 `listed_month`/`main_continuous`；月合约不会被主连替换。上限：`MAX_LISTS=200`、`MAX_ENTRIES=5000`、请求体 2 MB、名称 60 字符、code 正则/长度限制。
- 无审计日志、版本历史、跨会话共享或布局共享；追加不保留历史版本；条目保留 `sourceRunId`/阶段快照但无多版差异。

**前向评估与运行边界**

- `forward.py` 需手动或外部定时运行；只用本地 `bars.db` 已积累的闭 bar，不联网回补；`pending` 不计入收益率/胜率分母；无 ready 时均值为 `null`。
- 前向日志失败不阻塞筛选结果，也不自动重试；取消/运行错误的 run 不提交。
- 不做自动交易、不做常驻扫描、不做历史回测、不下单；全部本地运行。

**证据与维护**

- 本文按 Stage v2 当前功能口径（含 2027-01-02 修复）编写，未在本文新增或声称任何测试通过；实际测试/验收结果以 [acceptance.md](acceptance.md) 与 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) 的记录为准。
- 旧 `screening_ui_unicorn.py` 针对已退休的 v1.1 DOM，只保留作历史，不再登记在 `scripts/check_release.py` 的浏览器门禁中；`screening_ui.py` 作为 v2 测试复用的 server/CDP harness 存在。旧 `fields.json`/`contract.json` 等机器可读文件未同步 v2；v2 运行时以 `hub/screen/fields.js` 的 `STAGE_CATALOG` 和 v2 交接文档为准。
- 2027-01-02 新增真实 E2E `hub/tests/screening_e2e_v2_live.py`（真实 SINA 当前挂牌池、隔离真实 hub、真实 Chrome/worker）：`26 checks` 覆盖原始脚本实例参数、真实初筛/二筛、阶段命中行切图、前向日志落盘与命名 List 持久化；`--full-pool` 模式实测 179 标的 / 173 命中 / 10.4–11.8 s（两次实测）（本机，Lux M15 within=600，真实行情 + 真实 worker 池）。真实 E2E 与基准依赖网络，未纳入 `check_release.py`；证据见 [acceptance.md](acceptance.md) §5.6 与 [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) §7。旧 `screening_e2e_live.py` 仍断言已退役的 v1 A/B/`breaker-fvg`，不再用于 V2。

## 12. 相关文档

| 文档 | 用途 | 口径 |
|---|---|---|
| [STAGE_V2_handoff_2027-01-01.md](STAGE_V2_handoff_2027-01-01.md) | Stage v2 接口、阶段模型、参数桥接、List 存储与交付记录 | v2 接口参考；本轮修复的行为口径见本文 |
| [panel_design_requirements.md](panel_design_requirements.md) | 两阶段筛选、参数桥接、命名 List 与图表导航的需求/设计 | 需求稿（2026-12-21） |
| [acceptance.md](acceptance.md) | 验收总记录；§5 为 Stage v2 交付与 H4/W1 验证记录 | 验收证据 |
| [README_v1_history.md](README_v1_history.md) | 重写前的 v1 README 原文（含历史状态横幅） | v1 历史 |
| [V1_1_unicorn_2026-12-27.md](V1_1_unicorn_2026-12-27.md) | v1.1 Unicorn + Lux 接入、字段/哈希/HTF 与早期面板变更 | v1.1 历史记录 |
| [script_intake.md](script_intake.md)、[pine_prompt.md](pine_prompt.md) | 新脚本接入与 Pine 侧约定 | 历史/维护参考 |
| [fields.md](fields.md)、[contract.md](contract.md)、[S5_ui_api.md](S5_ui_api.md) | v1/v1.1 字段目录、契约、旧抽屉 UI 说明 | 历史口径（顶部有横幅）；v2 运行时以 `STAGE_CATALOG` 为准 |
| [S6_forward_api.md](S6_forward_api.md)、`forward-log.schema.json` | 前向日志格式、T+N 评估与统计 | 继续有效的 v1 日志口径 |
| `hub/screen/fields.js`（`STAGE_CATALOG`） | v2 两脚本、6 信号、支持/已验证周期、参数策略的运行时登记目录 | v2 运行时事实来源 |
| `hub/screen/params.js`、`hub/screen/stages.js`、`hub/screen/lists_store.py` | 参数桥接、阶段模型、命名 List 存储的实现 | 维护者参考 |
| `hub/screen/ui.js`、`hub/screen/ui.css`、`hub/screen/runner.js`、`hub/screen/forward.py` | 面板交互、runner、前向评估 | 维护者参考 |
