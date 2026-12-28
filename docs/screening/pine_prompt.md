# Pine 脚本 → 筛选副本提示词模板（外部 AI 用）

> 用途：把一个原 Pine 脚本改造成**只读已闭合 bar、只输出命名数据列、不改模型逻辑**的筛选副本（v1 约束：单脚本来源、无 `request.security`）。
> 配套：入库流程 `script_intake.md`、最终列清单样例 `columns/breaker-fvg.md`、字段目录 `fields.json`/`fields.md`。
> 注意：外部 AI 只产出副本建议稿；是否入库由用户确认清单、参数与周期，并走完 `script_intake.md` 的测试才算生效。

## 1. 使用前准备

| 输入 | 说明 |
|---|---|
| 原脚本源码 | 完整 `.pine`（含头部注释/归属/许可）。**先**按 `script_intake.md` §1 确认来源与许可，未确认不进入改写 |
| 原脚本 SHA-256 | 改写前后都不能变（原文件只读） |
| 目标列名 | 建议 `SIG_*`（事件，0/1 布尔）或 `ST_*`（状态，枚举/布尔），度量列可按指标名；同一脚本内不重名 |
| 脚本参数清单 | 需要固定的 input 默认值（如 `pivLen=5` 等）；参数名与默认值必须来自原脚本 |
| 探针结果（可选） | `node scripts/screen_probe.js "<path>" --json` 输出：分类 A/B/C/D/E、已有列、`request.security` 处数、600bar 耗时 |

分类含义（`docs/screening/S2_handoff_2026-12-22.md`）：**A** 直用（已有命名数据列）→ 只需核对命名与显示属性；**B** 加一行（有 `alertcondition`/信号布尔）→ 追加 `plot(..., display=display.data_window)`；**C** 需捕获（信号藏在 `if` 块内）→ 需要加捕获变量；**D** 阻塞（编译失败/缺库）→ 不入库；**E** 延后（≥2 处 `request.security`，v1 不支持）→ 不入库（留 v2）。

## 2. 提示词模板（整段复制给外部 AI，替换尖括号内容）

```text
你是 Pine Script v6 改写助手。任务：把下面这份 Pine 脚本改造成“只输出命名数据列”的筛选副本。
不要改写模型逻辑、不改变信号定义、不改变参数默认值、不改动归属/许可头。

【硬约束】
1. 原脚本只读：只输出需要新增/修改的最少行；用 unified diff 形式给出，并列出最终文件全文。
2. 不允许引入/保留 request.security（v1 无 HTF）。若原脚本已含 request.security 或它是 2 处以上，
   直接说明“超出 v1 范围”并停止，不要尝试绕开。
3. 只读已闭合 bar：所有输出列必须由 bar 收盘后可确定的值计算（不得读取下一根 bar、未来函数或
   request.security.lookahead）；逐 bar 重算结果必须与从上一根开始的独立计算一致。
4. 输出列：每个筛选列一行命名 plot，命名规则：
   - 事件列：`SIG_<脚本/模型简称>_<事件>`，值为 1/0（true 为当根 bar 发生该事件；逐 bar 清零）；
   - 状态列：`ST_<...>`，值为 0/1 或枚举数字（含义写进注释与清单）；
   - 度量列：指标名，单位与算法写进注释。
   统一使用 `display = display.data_window`；不要用 plotcandle/plotshape 充当数据列。
5. 信号定义不得改变：事件必须对应当前 bar 的瞬时事件（不是“当前是否处于某状态”），
   如原代码已有 ev* 临时变量/状态机，请直接引用它们，并在注释写明“对应当前 bar 的哪条判断”。
6. 图表显示/告警开关只允许默认改 false（如 show*/al* 等 display/alert 开关），
   不得删除或改动逻辑分支；不得把筛选列挂在显示开关上（筛选列必须始终计算）。
7. 删除纯绘图层：plotcandle/plotshape/plotchar/bgcolor/barcolor 与 alertcondition 可删除或注释，
   但不得借机改动计算；若删除会影响模型状态（如状态又用于计算），则原样保留并说明。
8. 保留原脚本头部全部归属、版权、许可注释；在其后追加一段“筛选副本修改说明”，写明：
   原脚本地址/作者/许可、原脚本 SHA-256、副本修改点（逐条）、修改日期、修改人（工具名/模型名）。
9. 参数：列出脚本中实际影响信号的所有 input（名称、默认值、范围）。不要新增 input；
   筛选副本中参数统一由外部传入固定值（不改默认值本身），并给出 RFC 8785 规范化后的参数对象。
10. 不写交易逻辑、不写下单/策略调用、不写 Alerts。

【请按以下输出结构回答】
A. 分类判断（A/B/C/D/E）与理由（≤3 行）。
B. 参数清单：表格（input 名 | 默认值 | 类型 | 影响什么信号）。
C. 新增/修改 diff（unified diff，逐行可核对）。
D. 最终完整文件（代码块）。
E. 输出列清单：fieldId 建议（不含脚本 id 前缀）、kind(event/state/metric)、单位、
   含义（1 句）、当前 bar 置真条件（引用原变量名）、`minBars`（预热最少已闭合 bar 数，说明推导）。
F. 风险与未决：任何可能改变信号含义的取舍、近似、删除项；若无法满足约束请明确写“不满足”。

【原脚本信息】
- 名称/作者/来源 URL：<...>
- 原脚本 SHA-256：<...>
- 目标列名（如已定）：<SIG_..., SIG_...>
- 需要固定的参数（如已定）：<例如 pivLen=5, ...>
- 探针结果（可选，粘贴 --json 输出）：<...>

【原脚本源码】
```pine
<粘贴完整源码>
```
```

## 3. 验收外部 AI 的产出（进 `script_intake.md` 之前的人检）

1. **diff 最小**：只有命名 plot 行、显示开关默认值、纯绘图/alertcondition 删除、头部说明；没有顺手重排/重命名变量。
2. **信号等价**：每个 `SIG_*` 的表达式能逐字对回原脚本里的 `ev*`/布尔（事件语义是“当根 bar 发生”，不是“处于状态”）；状态列含义与实现一致。
3. **无未来函数**：不读取 `close[1]` 之外的偏移未来值、无 `request.security`、无 `barstate.isrealtime` 依赖；筛选列不依赖显示开关。
4. **数据列属性**：`display = display.data_window`，名字唯一，非样式列（不是仅 plotcandle/plotshape）。
5. **归属/许可头完整**：原头部逐字保留；新增修改说明含原 SHA-256、修改点、日期。
6. **参数**：只认原脚本 input；`parameters` 对象可直接算 `parametersHash`（见 `script_intake.md` §5）。
7. **分布自检**：在 600 根 M15 合成或真实序列上，事件列为 0/1 且真值占比不是恒 0/恒 1；若全 0 或全 1 需解释（预热/参数/事件极稀疏）。
8. **官方副本落盘**：通过后由用户把副本放入本地 `my-pine/screen/<file>.pine`（不入 git），再走 `script_intake.md` §2–§7。

## 4. 一份合格产出的最小骨架（以 breaker-fvg 实际副本为例）

```pine
// （原脚本归属/许可头逐字保留）
// ===== Screening copy notes (screening panel v1) =====
// Source: <URL> / author: <author> / license: MPL-2.0 (TradingView open-source default)
// Original script SHA-256: <64 hex>
// Changes: (1) display/alert toggles default false; (2) removed plotcandle + alertcondition;
//          (3) appended 4 named data columns; (4) no signal logic changed.
// Date: YYYY-MM-DD

// ... 原脚本主体（仅显示开关默认值 false） ...

plot(evForm ? 1 : 0,   "SIG_UNI_FORM", display = display.data_window)
plot(evTap ? 1 : 0,    "SIG_UNI_TAP",  display = display.data_window)
plot(evHit > 0 ? 1 : 0, "SIG_UNI_HIT", display = display.data_window)
plot(evFail ? 1 : 0,   "SIG_UNI_FAIL", display = display.data_window)
```

> 实际副本的完整清单（列含义、参数、hash、600bar 分布）见 `columns/breaker-fvg.md`；那份清单就是本模板产出应达到的详细度。

## 5. 常见错误（直接打回）

- 为“看清信号”把事件改成“持续为 1 的状态”，或把 `evHit` 的 1/2 直接当数据列输出而不归一成 0/1（`SIG_UNI_HIT` 约定 `evHit > 0 ? 1 : 0`，原脚本连续两根为真是两个不同事件）。
- 删除或修改 input 默认值/范围；新增“筛选友好”参数（改变参数即改变 `parametersHash` 与冻结语义）。
- 加 `request.security`、“顺手加多周期确认”；改 alertcondition：副本不需要告警。
- 只给文字描述不给完整文件；或给了全文但未给 diff，导致无法逐行核对。
- 修改原脚本文件本身（原文件必须保持 SHA-256 不变，副本另存）。
