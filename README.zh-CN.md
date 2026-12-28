# TradeX 中文说明

本仓库是 [TradeX (The Open Source TradingView)](https://github.com/saifullahshafin/open-source-tradingview) 的个人 fork。
原作者的英文说明见 [README.md](README.md)，本文件只描述 **这个 fork 相对上游修改和新增的内容**。

> TradeX 是一个免费、自托管的 TradingView 风格图表应用。本项目与其无附属关系；遵循上游的 AGPL-3.0 许可证。

---

## 一、这个 fork 改了什么

### 1. Pine 引擎流式回滚 bug 修复（核心）

**问题**：实时行情下，画在"正在形成的那根 K 线"上的绘图对象（标签/线/框等）会在每次实时重算前被引擎回滚删除，但脚本 `var` 变量仍持有它们的引用。由于引擎删除对象时不打"已删除"标记，脚本的 `na(引用)` 检测不到失效，就一直更新一个孤儿对象、永远不重建——表现为实时跳动中标签整组消失（典型现象：HTF 蜡烛的 C1/C2/C3 标签闪现后消失）。

**修复**：`DrawingStore.rollbackFromBar()` 在移除回滚对象前先标记 `_deleted = true`，脚本引用正确失效 → `na()` → 自然重建，符合 TradingView 的实时回滚语义。

- 修复位置：`pinets` 的 `src/namespaces/drawingPolicy.ts`（已向上游 LuxAlgo/PineTS 提 PR）
- 本仓库的 `hub/vela.bundle.js` 已包含此修复（自包含成品，部署无需重建）

### 2. Pine 引擎本地 fork 与构建链

| 仓库/目录 | 分支 | 作用 |
|---|---|---|
| `engine/pinets`（单独仓库 fork） | `tradex/v0.13.1` | Pine 语言引擎本体 + 回滚修复 |
| `engine/vela-pinets`（单独仓库 fork） | `tradex/v0.3.5` | Vela 适配层，`file:../pinets` 指向本地 fork，防止 worker 内嵌旧引擎 |
| `build/bootstrap_engines.sh` | — | 缺失时按 tag 克隆两个引擎 fork |
| `build/rebuild.sh` | — | 一键重建链：pinets → vela-pinets → hub/vela.bundle.js |
| `build/check_engine.mjs` + `build/engine-baseline.json` | — | 编译基线校验（indicator / strategy / libraryImport 三项 + bundle sha） |

> 注意：`engine/` 目录不随本仓库分发（是独立 git 仓库）。**只部署、不重建引擎的话完全不需要它们**——bundle 已自包含。

### 3. 宿主扩展 `hub/pine-host-extension.js`

- symbolInfo 注入、本地 Pine 库 `importResolver`
- 绘图骤降保护（绘图数骤减时保留上一帧，避免图表闪空）
- 诊断开关：URL 加 `?pineDebug=1` 后，控制台输出 `window.__pineTrace`（execute / model / scriptRun / error，含 `roleTags`、`labelDetail` 等字段，排查 Pine 脚本问题用；浏览器 Console 需开 Verbose 才能看到 debug 输出）。`?pineHost=0` 可切回原版引擎对照。

### 4. 新增数据源

- 新浪财经：A股（`hub/feeds/sina_cn.py`）、美股（`hub/feeds/sina_us.py`）、相关工具（`hub/feeds/sina.py`）

### 5. 本地 K 线库（`hub/bars_store.py` + `hub/backfill.py`）

免费源拿不到深历史：新浪 A 股单次上限 1023 根且**不能向前翻页**，东财分钟线只保留约 500 根，所以 M15 最多只能看到 3 个月左右。本 fork 加了一层本地库来解决：

- **`data/bars.db`**（SQLite，无额外依赖）：`/api/bars` 每次取到的数据、以及图上每一根实时 tick 都会落库（主键 `source+symbol+tf+time`，重复写入自动覆盖）
- **`/api/bars` 变成“本地库 ∪ 数据源”**：先取数据源最新窗口，再用本地库补齐更早的历史；向左滚动（`to=` 参数）能取到数据源已无法提供的老数据；数据源临时挂掉时改用本地数据，图不会空白
- **深度越跑越深**：开着图看一天，本地库就多一天的分钟线
- **一次性回填历史**（可选，需 `pip install baostock`）：

```bash
# 6 年 15 分钟线，约 2.3 万根，30 秒完成
python hub/backfill.py SINAC_sh600519 M15 2021-01-01
python hub/backfill.py SINAC_sz000001 D1 2015-01-01     # 日线同理
```

Baostock 与新浪同为不复权口径（同一根 15 分钟线 OHLC/成交量完全一致），回填数据和新浪实时数据能无缝拼接。

- **查看本地库现状**：`http://127.0.0.1:8770/api/klinedb`（每个品种/周期的根数与时间范围）；单键超过 30 万根会自动丢弃最老的数据

### 6. 颜色输入与主题预设

- `hub/color-hex-input.js`：Vela 的颜色弹层原本只有色板 + 原生取色器（"+", `input[type=color]`），
  没有文本输入，而且取色器里的数字框每敲一个字符就重新格式化并提交，看起来像"自动回车"。
  该脚本在弹层里注入一个文本框，接受 `#4a7` / `#46a76f` / `#46a76f80` / `rgb()` / `rgba()` / `hsl()` /
  CSS 颜色名，然后通过 Vela 自己的 `input`+`change` 提交路径写回（预览、最近使用色、已保存设置行为一致）；
  键盘事件就地拦截，不会被图表快捷键（数字切周期等）抢走。点击 `+` 现在聚焦这个文本框而不是打开
  Windows 原生取色器——原生取色器的 RGB 数字框每敲一位就提交，会在输入中途关掉；色板仍然可用于点选。
  输入框下方明确提示可输 `rgb(...)` / `hsl(...)` / `#hex` / 颜色名，不再只看得到 `#RRGGBB`；
  弹层扫描改用 `setTimeout`（后台/无头标签页不跑 `requestAnimationFrame`，否则新弹层不会带文本框）。
  所有颜色字段共用，含蜡烛 Body 颜色。
- **Vela Body 改色同步（2026-12-11）**：颜色守卫原先要等图表加载 1.5 秒后才安装，若在这之前改 Body 颜色，
  图表变了但 `HubTheme` 没跟着变，下一次主题刷新又把 K 线恢复成旧色。现在工作区一创建就装守卫，
  `onConfigChanged` 同步到所有图表；改动由真实 Chart settings 的 `rgb()` 输入测试覆盖。
- **界面字号（2026-12-11）**：Settings → Font → Font size 滑块（80%–150%，默认 100%），
  同时放大右侧设置面板与图表页里的 Vela 菜单、弹窗和提示文字。数值存在 `chartHubTheme.fontScale`；
  `hub/theme.js` 把样式表里的 px 字号改写成 `calc(原px * var(--tx-font-scale))`，刷新页面后仍生效。
- **指标设置窗口加宽（2026-12-11）**：Vela 把指标设置弹窗（`.vela-ind-dialog`）写死为 640px，
  ICT Unicorn (M1D) 这类长标签脚本会把右侧数值框挤出边界（`overflow-x:hidden` 直接裁掉），
  且这个问题在 100% 字号下同样存在。`vela.html` 把它加宽到 760px 并限制不超过图表框宽度，
  Properties 页不受影响（它本来就没有长标签）。回归：`hub/tests/indicator_dialog_width.py`
  （自带长标签脚本，验证数值框完整落在弹窗内）。
  它只缩放文字，不改蜡烛、价格轴和面板间距（不是页面缩放）。回归测试：`hub/tests/font_size_ui.py`。
- **主题导入（2026-12-11）**：Settings → Import palette 接受 JSON（`colors/roles/hub`）或 CSS（`:root` 自定义属性），
  先预览再选“覆盖当前主题”或“另存为自定义主题”。`hub/color_parse.js` 是两者共用的颜色解析器，
  `hub/palette_import.js` 只按白名单读取颜色，不注入样式、不执行脚本。导入后不写 `theme.js`：
  `chartHubPresetOverrides` 存每个预设的覆盖，`chartHubCustomPresets` 存自定义预设，
  “Reset colours to theme”只清掉当前预设的覆盖，删除自定义主题会退回面板可见的第一个内置主题，全部可逆。
  未指定的涨跌/OK/错误色继承当前主题，JSON 可用 `hub` 段显式指定。
  `hub/theme.js` 的 `HubAllPresets()` 把内置与自定义预设合并给设置面板和图表使用。
- `hub/theme.js`：源码里保留项目**原始自带的全部 10 个**预设（TradeH brand / Graphite & amber / Pure black /
  Light (white) / Harbor dawn / Moon haze / Cedar smoke / Tottori dunes / Kyoto dusk / Moss light），
  不新增、不删除。设置面板只显示其中一个——`HUB_VISIBLE_BUILTINS`（2026-12-11）目前是 `["kyoto"]`，
  并以浅色呈现（`HUB_BUILTIN_VIEW_MODE = { kyoto: "light" }`，仅在全局模式为 auto 时生效，手动 Dark/Light 优先）。
  想恢复显示全部内置主题，把 `HUB_VISIBLE_BUILTINS` 改成 `null` 即可，源码一行都不用改回去。
  **自定义导入的主题不受白名单限制**，始终出现在面板里：用 Settings → Import palette 导入并“另存为自定义主题”，
  存在浏览器 localStorage（`chartHubCustomPresets`），刷新后仍在，随时可删除。
  其中 6 个预设由 5 档渐变（0/25/50/75/100%）派生，设置面板把 `ramp` 渲染成渐变按钮，
  文字颜色按中间档亮度自动取深/浅。
- **明暗配对**：每个预设只有一套手写配色，另一套由 `HubVariant()` 按"保色相、只挪亮度"派生
  （accent 夹到对比安全区而不是简单反相，反相的橙色会变成棕色）。设置面板多了 `As designed / Dark / Light`
  三个按钮，所以"Kyoto 的浅色版"不用另做一个预设；纯黑/纯白这类无色调主题派生后仍是中性灰。
  回归测试：`node hub/tests/theme_variants.mjs`（10 个内置预设 × 2 种模式逐项算对比度）、
  `node hub/tests/palette_import.mjs`（JSON/CSS 解析与本地存储可逆性）、
  `hub/tests/palette_import_ui.py`（真实设置面板的上传、另存、覆盖与恢复）。

### 7. Strategy Tester（回测面板）

右侧 dock 新增 “Strategy” 面板（柱状图标），一次回测的完整闭环：

- **成交假设显式化**：初始资金、佣金类型（percent / cash per contract / cash per order）与数值、滑点（tick）、
  加仓层数、保证金比例、平仓顺序（FIFO / ANY）、是否按收盘价成交，全部可在面板里改。
  这些参数都是 PineTS 的 mutable props（`engine/pinets/src/Indicator/propsSchema.ts`），
  通过 `labChart.backtest(source, { props })` 直接覆盖，**不需要改脚本，也不需要改引擎**。
  关掉 “Override the script's own settings” 则完全使用脚本 `strategy()` 里的声明。
- **报告分组**：Overview / Performance / Trades / Risk 四页，指标口径与 TradingView 同名标签一致
  （净利、净利率、最大回撤（引擎值与按平仓权益曲线重算值并列）、盈亏比、胜率、期望、CAGR、Sharpe、Sortino、
  最长回撤时长、最长连亏、恢复因子等）。
- **假设与偏差常驻回显**：面板顶部永远显示 `品种 · 周期 · 根数 · 起止日期` 与当前成交假设；
  零佣金、零滑点、样本 < 500 根、成交假设来自脚本、引擎 warning（如 `lookahead_on`）都会列出来——
  这些数字是在什么前提下算的，不必靠记忆。
- **交易表与 CSV**：方向 / 入场 / 出场 / 数量 / PnL / 佣金 / 持仓时长；CSV 带 BOM、ISO 时间、导出全部交易，
  方便丢进 Excel 或 pandas。
- **不留在图上**：回测脚本跑完即 `remove()`，失败只在面板报错，不会留一个死图例。单次回测；
  多品种批量 / 参数扫描仍未做（见 `docs/PINE_STRATEGY_PLAN.md` §7）。
- **数据深度（Data depth）**：`Chart's loaded history`（默认，用图上现有 K 线）/ 5,000 / 10,000 / 25,000 /
  `Local DB (all it has)`。选后者会先把 `/api/bars` 能给的**本地库 ∪ 线上**历史全部装进图表（实测
  `SINAC_sh600519 M15` 一次拿到 **22,960 根 / 2021-01 至 2026-12**，5.9 年），再跑回测；指标不会被冲掉。
  面板顶部会写清楚这次用的是多少根、以及 `prices: raw`（原始价，不做拆股/分红/换月复权）。
- **样本诚实性**：报告除了「K 线太少（< 500 根）」之外，还会在**已平仓交易 < 30 笔**时提示
  「too few to tell an edge from luck」——样本量真正取决于交易笔数，不是 K 线根数。
- **重绘 / 未来函数检查**：报告顶部按源码逐行列出风险项——`lookahead_on`、负 `offset`、
  `calc_on_every_tick`、`barstate.isrealtime`、`ta.pivot*` 的确认延迟、`request.security` 的 HTF 对齐
  ——带行号和 high / medium / info 三级（high 用错误色）。注释里提到这些词不会误报。
  规则表是 `hub.html` 的 `BT_REPAINT_RULES`（正则），`Check` 按钮也会在结果里带上条数。
- **基准口径**：报告底部写明 Buy & hold / 超额收益是**同一次运行、同一区间**算出来的；某次运行若没带回区间，
  会直接写「basis cannot be checked」，而不是把数字摆在那里让人误以为可比。
- 测试：`node hub/tests/strategy_report.mjs`（props 映射、报告数学、四页内容、告警、深度文案、CSV）+
  `.venv/Scripts/python.exe hub/tests/headless_strategy.py`（真浏览器里点面板跑一次回测，
  并验证 2% 佣金确实让净利下降、坏脚本不留图例）。

### 8. Strategy Lab（参数网格 + 热力图）

右侧 dock 另一个面板（四宫格图标）：把同一个脚本的一组输入扫一遍，结果当图看。

- **输入自动识别**：正则读脚本里 `fast = input.int(9, "Fast Length", minval=1)` 这类声明，
  变量名、title、默认值、minval/maxval/step 全部取出来；只列数值型（`int` / `float`），
  `input.source` / `input.bool` / `input.string` 会被标注为不可扫描。
  默认给每个参数一个**以默认值为中心的 5 点区间**，勾选前两个 → 5 × 5 = 25 次。
- **扫的是 inputs，不是源码**：每次回测把 `{ fast: 5, slow: 21 }` 作为 `inputs` 传给 `runScript`。
  实测：**PineTS 认变量名做键，传 title 会被忽略**（同一脚本，`{fast:3,slow:60}` 从 256 笔变 176 笔；
  只传 title 则结果与默认值完全一致）。所以这一层的键一律用变量名。
- **成交假设沿用 Tester**：面板顶部同样常驻数据区间与成交假设，网格里每一格都是在这套前提下跑的；
  一次网格里脚本跑完即 `remove()`，图上不留东西。
- **热力图**：前两个轴铺成二维格子，第三个及以后的参数折进格子（每格取该格内最优，tooltip 注明 “best of N”）；
  颜色是按当前指标在**这次网格内部**的排名（diverging），格子文字是数值本身。
  图例两端标 `worst / best`，并在下方写明哪条轴是哪个参数——颜色是排名，不是盈亏符号。
- **指标可换，不必重跑**：净利 / 净利率 / 盈亏比 / 最大回撤 / 胜率 / Sharpe / 交易笔数；
  换指标只重排颜色与顺序，已经跑完的 9 次结果不会重算（回测才是贵的部分）。
- **可读性优先于饱和度**：整张图共用一个最大饱和度（按当前主题算一次：文字对比度 ≥ 4.5 的最大值），
  避免“单个格子调淡一点更清楚”把刻度形状弄歪（10% 的亏损比 30% 还红）。
- **Ranked 视图 + CSV**：所有组合按指标排序（最多显示 100 行），CSV 导出全部组合与指标列，含 BOM。
- **Stop**：跑完当前这一组就停，已完成的格子保留，并说明停在第几个。
- **结论措辞**：底部写「bounded search over fast × slow (Net profit)，not a global optimum」，并列出实际运行格数
  和 Top-1 参数——「这 N 组里最好」是事实，「最优」是主张。Top-1 若邻居中位数比它差 ≥60%（按方向与量级归一，
  净利 / 回撤 / 胜率通用），会提示「looks like a spike」，避免把孤立峰当参数高原。
- 上限 200 次（超出时提示缩小区间而不是偷偷跑一半）；首轮头两次会明显慢（引擎首次编译 + 大数组分配，
  9s / 16s 量级，之后每次 ~150ms），所以剩余时间按中位数估，不用均值。
- 测试：`node hub/tests/lab_grid.mjs`（输入解析、区间、网格生成与上限、单元格数学、方向、主题对比度、
  二维/三维折叠、两个视图、Top-1 高原/孤立峰判定、结论措辞、CSV，80 项）+
  `.venv/Scripts/python.exe hub/tests/headless_lab_grid.py`（真浏览器 9 次网格：格子数、9 个结果不全相同
  证明 inputs 真的进了引擎、换指标不重跑、Stop、深浅两套主题）。

### 9. Bar Replay（逐根回放）

右侧 dock 第三个面板（胶片+播放图标），驱动**引擎自己的回放队列**（Vela 的 `chart.replay`），不另造一套数据截断。

- **回放的是引擎**：`chart.replay.start({from})` 会把 `rawBars` 截到该时间点、其余进队列，此后每步只“揭示”一根；
  图上所有指标（包括你要验的策略）都会在**变短的历史**上重跑一次。所以回放里看到的持仓/净值就是当时那一刻引擎
  真实算出来的东西，而不是把跑完的结果往回翻。
- **脚本会被挂在图上**（这是刻意的）：策略每根 K 线重跑才能出信号与成交标记；`Stop` 时连同回放一起撤掉，
  图上不留东西，历史恢复到 10 000 根。
- **起点**：滑块按当前周期的**一根 K 线**步进（`M1/M5/M15/M30/H1/H4/D1` 直接查表，不用序列平均间隔——
  A 股/期货有午休和夜盘空档，用平均间隔会把一小时压成几个月），另有 `Last 50 / 200 / 500 / Middle / Whole history`
  快捷键；至少留一根可揭示。**预设按真实根数取起点**（图表的 bar times，而不是「N × 周期」的墙钟外推）：
  A 股 M15 上 `Last 200` 就是 200 根，早先按墙钟算只会揭示约 40 根。
- **读数**：光标时间、已揭示/剩余根数、进度条；下方是引擎在该光标处的策略状态（持仓、权益、净利与百分比、
  浮动盈亏、最大回撤、已平仓笔数、胜/负）。播放时每 400 ms 向引擎要一次状态，因为“自动播放”不会回消息。
- **播放/暂停/单步/停止 + 速度**（0.2 / 0.5 / 1 / 2 秒一根）。队列走完、切品种或按 Stop 时引擎会自己发
  `replay:end`，面板跟着收尾并把脚本撤下。
- 成交假设沿用 Tester 面板（勾了 override 就作为 `props` 传进去）；非策略脚本（纯指标）也能回放，
  读数会说明它没有 `strategy()` 所以没有持仓可报。
- 测试：`node hub/tests/replay_panel.mjs`（起止窗口夹取、周期步长、**时段市场下 Last N = N 根**、各状态下的
  读数与控件、脚本回退，52 项）+ `node hub/tests/data_range.mjs`（报告/回放标题读引擎真实序列而不是 10k 镜像，10 项）+
  `.venv/Scripts/python.exe hub/tests/headless_replay.py`（真浏览器：起止、单步一根、光标前进、播放自动推进、
  暂停不动、Last 200 的队列确实是 200 根、Stop 后历史回来且脚本不在图上）。

> 无头测试的坑：`headless_replay.py` / `headless_lab_grid.py` 每次**新开一个标签页**、跑完自己关掉。
> 同一个标签页被反复 `Page.navigate` 之后，Pine worker 会卡住——之后新加的脚本第一次 run 永远不来
> （表现成“等待脚本第一次运行”，`backtest` 也会一直挂着）。新标签页里同样的脚本毫秒级返回。

### 10. 其他

- 指标弹窗（`/` 或工具栏 Indicators，`hub/ind_dialog.js`）：标题栏可拖动，位置按窗口记住，双击标题栏回到中间；
  遮罩从 50% 黑降到约 27%，拖到一边时背后 K 线仍然看得清。Vela 自己的对话框（指标设置、图表设置、对比品种）
  **bundle 本来就支持拖动**（写入 `transform: translate()`），所以这一层不要再叠加第二套拖拽，否则位移会翻倍。
- `build/package.json`：`pinets` / `@luxalgo/vela-pinets` 依赖指向本地 fork（`file:` 协议）
- `docs/PINE_STRATEGY_PLAN.md`：后续 Pine 诊断/测试器的规划笔记
- **字体可以用本机装的**（`hub/theme.js` + Settings → Font，2026-12-07）：下拉里除 5 个内置设计字体外，
  还有 `OpenMono` / `OpenMono Nerd` / `Berkeley Mono Trial` / `3270 Nerd Font Mono` 和 **Any installed font…**。
  网页没法自己列系统字体（这是浏览器沙箱限制），所以两条路都给了：
  ① 手输族名（**要和字体自己声明的族名一致**，不是文件名，如 `Berkeley Mono Trial`、`3270 Nerd Font Mono`，
  Windows 在「设置 → 个性化 → 字体」里能看到）；
  ② 点 **Detect…** 调 `queryLocalFonts()`（Chrome/Edge 专有，首次会弹一次授权），列出本机 140+ 个族名，
  选一个即刻生效，列表缓存在 `localStorage.chartHubFontList`，下次不再问。
  字体栈由 `HubFontCss()` 一处生成（面板预览和图表共用），族名经 `HubFontSafeName()` 过滤（去引号/逗号/花括号/分号、
  截 60 字），防止拼进 CSS 变量时越界。等宽类本机字体默认**连数字一起换**（`--mono` 指向同一栈，ticker/OHLC 都变），
  不想换就取消 “Use it for numbers too”。改字体只重绘、不动布局，所以是即时应用、不用刷新。
  换机器或没装这个字体时会静默回落到 Cascadia/Consolas，不会画不出来。
  测试：`.venv/Scripts/python.exe hub/tests/font_local.py`（19 项，含 Detect 授权、缓存、族名过滤）。
- **只准本机页面访问**（`hub/server.py`）：两个端口只监听 `127.0.0.1`，但“只有回环”不挡浏览器——你随手开着的
  任何网页都能连 `127.0.0.1`，DNS rebinding 还能让公网域名解析到回环。所以 HTTP 在 `parse_request` 里校验
  `Host`（`localhost` / `127.0.0.1`，端口不限；两个 socket 都只绑 IPv4，`[::1]` 与 `0.0.0.0` 到不了这里，已从白名单去掉），WS 握手时同时校验 `Host` 和 `Origin`。
  非本机页面/域名一律 403；**没有 `Origin` 的请求仍然放行**（curl、测试脚本、bridge 这类非浏览器客户端），
  Host 照样查。POST 的 Origin 白名单与 GET/WS 共用同一套判断。别的主机名要放行就设
  `HUB_ALLOWED_HOSTS`、`HUB_ALLOWED_ORIGINS`（逗号分隔）。被拒的 POST 会先把请求体读完再回 403——
  Windows 下带着未读字节关 socket 会发 TCP reset，可能抢在 403 前面到客户端，看起来像"连接被中断"
  （测试里表现为 WinError 10053）。测试：`.venv/Scripts/python.exe hub/tests/security_guard.py`
  （41 项，自己起一个 8870/8865 的临时实例，不动正在运行的 8770）。
- **运行数据在代码树之外**（2026-12-06）：`bars.db`（深历史库）、`layouts.json`、`sources.json`、`sina_cn_symbols.json`
  都写到 `TRADEX_DATA` 指的目录，本机是 `D:\ccproject\tradex\runtime-data`（`.env` 里那一行）。原因是
  `git clean -xdf` 会连被忽略的文件一起删——`data/`、`hub/user_data/` 里的东西一删就是几个月攒下来的历史。
  `bars_store` / `layouts_store` / `hub/feeds` 都只认这一个变量，所以搬家不用改代码，删掉代码目录重克隆也不丢数据。
  `.env` 仍留在代码目录里（被 `.gitignore` 忽略、不进版本库，里面可能有密钥），是唯一需要自己另存一份的东西。
  每次写 `layouts.json` 之前会把上一版留成 `layouts.json.bak`（一次退回；页面的 autosave 把它存空了也还能捞回来）。
- **两个小脚本**：`scripts/dev_restart.cmd` 改完 `hub/server.py` 后一键重启（按端口找 PID → kill → 等 2 秒让
  SQLite 收 WAL → 重新起；页面不用管，自己重连）。`scripts/dev_sandbox.cmd` 起第二份实例跑实验：
  8870/8865 + `runtime-data-sandbox`，跟真盘（8770 + `runtime-data`）各自一套数据和日志，互不污染；
  新东西改好了再 `dev_restart` 嫁回真盘。页面上的 WS 端口是从 `/api/symbols` 的 `ws_port` 拿的，所以两份
  同时跑也不会串端口。
- **自己的 Pine 脚本就是文件夹里的文件**（`hub/own_scripts.py` + Indicators → Personal / Pine Editor，2026-12-08）：
  以前自建脚本只存在浏览器的 `localStorage.chartHubScripts` 里——关标签页不丢，但清一次站点数据、换个浏览器、
  或者换个入口（`localhost` 与 `127.0.0.1` 是两个 origin）就全没了，外部编辑器也看不到。现在**一个脚本 = 一个
  `*.pine` 文件**，目录由 `USER_PINE` 指定，默认 `<仓库>/../my-pine`（本机 `D:\ccproject\tradex\my-pine`）。
  放仓库外是刻意的：`git clean -xdf` 与重新克隆都碰不到（仓库里那条「不提交用户策略」的约定也是这个理由）。
  文件名即脚本 id 也是显示名（`gold-session.pine` → `gold-session`）。**子文件夹就是分组**：把文件放成
  `trend/gold-session.pine`，Personal 里就归在 `TREND` 标题下（id 变成 `trend/gold-session`，最多两层）；
  在编辑器里把名字写成 `trend/gold` 再 Save 也会顺手建出这个文件夹。根目录的文件不分标题，只有出现第二个
  分组时才显示标题（只有一个分组时不分，免得白占一行）。Personal 顶部还有一个 **Filter your scripts**
  输入框，只筛自己的脚本（按名字和分组名，两栏都能命中），和顶部「搜所有东西」的搜索框互不干扰。
  覆盖前把旧内容留成 `<name>.pine.bak`
  （一步退回，不堆历史目录），删除 = 改名成 `.bak`。写盘是「临时文件 + `os.replace`」原子替换；读盘按
  `utf-8-sig → utf-8 → gbk → cp1252` 依次尝试（记事本存的 GBK 中文注释不会变乱码），写回统一无 BOM 的 UTF-8。
  **并发**：保存时带上「我读到这个文件时的 mtime」，服务端发现文件已被外部改过就返回 409，此时**不覆盖、
  也不弹三选**——直接把你这一份存成下一个空名字（`x.pine` → `x (2).pine`，编辑器跟着指过去），日志里写明
  `"x.pine" was changed on disk at 09:38:33, so your version was saved as "x (2).pine" instead.`
  两边的修改都留下来了，谁也不用赢。
  对话框顶部显示文件夹路径和文件的「x 分钟前」，旁边一个 ⟳ 手动重读（不装文件监听器：省一个依赖和一堆 Windows
  边角情况）；打开时拉一次，开着时每 10 秒轮询。老脚本（还在 localStorage 里的）会在文件夹为空时自动导入一次
  （按文件名幂等，同名不覆盖），打上 `chartHubScriptsMoved` 后不再尝试。
  路由 `GET /api/own-scripts`、`POST /api/own-scripts/save|delete|import`，写接口受同一套 Host/Origin 校验；
  文件名过 `safe_name`（拒绝 `\ / : * ? " < > |`、控制字符、`CON`/`NUL`/`COM1` 这类保留名、点开头、超 80 字）
  + `realpath` 双重校验，挡路径穿越和 NTFS 备用数据流。
  **图上只认文件，不认副本**（P3）：布局和 `chartHubIndicators` 里只记「哪个文件（`mineId`）+ 读到时的 mtime」，
  不存脚本正文——否则上周存的布局会一直跑上周的脚本。加指标时从文件夹取正文；文件在外部改了，10 秒轮询（或 ⟳）
  发现 mtime 变了就自动把图上的那支撤掉重跑，不用重新加载；文件被删则那一行报
  `"x.pine" is not in the scripts folder` 并关掉，而不是继续跑一份旧副本。老布局里带的正文还会当兜底用一次，
  文件一旦存在就让位给文件。
  测试：`hub/tests/own_scripts.py`（服务端，含路径穿越/保留名/GBK/冲突/.bak）+ `hub/tests/own_scripts_ui.py`
  （真浏览器：列表来自磁盘、Save 落盘、外部改动另存为、清站点数据后仍能读回、图上只认文件）。

---

### 11. 筛选面板（Screening Panel v1.1）

- 入口：**默认开启**；`hub.html?screen=0` 显式关闭（记在 `localStorage.chartHubScreen`），`hub.html?screen=1` 写回开启。点击左侧筛选按钮才加载模块、bundle、Worker 与标的池。
- 功能：右侧抽屉选择周期（9 周期，默认 M15）、交易所范围、A/B 条件（可各选一个或多个模型信号；同条件内多选按 OR；A/B 支持且/或）。已注册 **fxraptor-alpha Unicorn** 与 **LuxAlgo Breaker Blocks with Signals** 两个脚本共 6 个事件字段；标的池来自 SINA 月份合约（公司基础保证金 3 手 ≤ 20,000 元预过滤），池不可用时显式确认回退主连；结果默认只显示命中与未能评估行，可展开未命中、导出 CSV。
- 前向记录：每次扫描追加写入本地 `screening_log.jsonl`（`POST /api/screening/log`，按 `runId` 幂等）；`hub/screen/forward.py` 从 `bars.db` 计算 T+1/T+5/T+10（`pending`/`ready`/`unavailable`，`pending` 不计入胜率/均值）。多选条件组按实际命中的信号各记一条 trigger。
- 文档：当前说明 `docs/screening/V1_1_unicorn_2026-12-27.md`；使用说明 `docs/screening/README.md`；字段目录 `docs/screening/fields.json`；契约 `docs/screening/contract.md`；验收记录 `docs/screening/acceptance.md`；新脚本入库 `docs/screening/script_intake.md`。
- 已知限制：基础字段/阈值草案/保证金长文已从面板移除（服务端池过滤仍生效）；Unicorn 的 150m/720m HTF 源尚未接入；不接入自动交易、不做常驻后台扫描。

## 二、部署

```bash
git clone -b tradex/main https://github.com/firenough/open-source-tradingview.git
cd open-source-tradingview
```

Windows 下双击 `start.bat`（自动创建 Python venv 并装依赖），浏览器打开 `http://127.0.0.1:8770/hub.html` 即可。

- **只需 Python**，不需要 Node.js / npm——引擎在 `hub/vela.bundle.js` 里自包含
- 启动脚本（`start.bat` / `start.sh` / 安装器生成的快捷方式）都通过 `scripts/open_when_ready.py`
  等**两个端口都监听后**才开浏览器：冷启动时 HTTP 先起、WS 要晚几秒（时钟探测可能先超时），
  先开页面会得到一个连不上行情的空图
- 部署自检（对正在运行的实例，只读）：`.venv/Scripts/python.exe hub/tests/smoke_deploy.py`
  ——两个端口、`/api/status` 各数据源、静态文件白名单（`.env`、源码、`.bak` 必须 404）、
  `/api/bars` 返回蜡烛、WS 能收到历史、外部页面被拒，共 13 项
- MT5 桥、数据源配置等按上游 README.md 的说明操作

## 三、重建引擎（改了引擎源码才需要）

前提：Node.js + git。

```bash
# 1. 把 build/bootstrap_engines.sh 里两个 clone URL 改成自己的 fork
# 2. 然后一键重建：
bash build/rebuild.sh
```

重建顺序很重要：**先确认 `engine/vela-pinets/node_modules/pinets` junction 指向本地 fork，再构建 vela-pinets**。vela-pinets 打包时会把 pinets 内嵌进 Blob Worker，若这一步解析到旧拷贝，修复会被静默吞掉（bundle 里出现两份 pinets，worker 用的是旧的那份）。

## 四、上游致谢

TradeX 与 PineTS / Vela-pinets 的全部功劳属于原作者。本 fork 的改动遵循上游许可证（AGPL-3.0）公开。Pine 引擎回滚修复已作为 PR 反馈给上游。
