# S2 / S1 待确认项答复（2026-12-22 10:05，lead）

> 对应 S2 子任务提问与 G1 验收注意事项；本文件作为确认记录，可直接交 S2/S3/S4。  
> 结论：S2 可继续，按下列口径落列清单；唯一需要在 S2 文档中补证的是许可证据。

## 1. 4 个事件列默认条件

**接受：`is_true` + `within=5`** 作为 v1 初始默认条件（字段用户可在 UI 改）。  
请列清单写清：`within` 按已闭合 bar 数计（面板 M15 下 5 根 ≈ 75 分钟）；不是告警/显示开关门控；`within` 的可选范围/上限按契约。4 个事件列 `SIG_UNI_FORM / SIG_UNI_TAP / SIG_UNI_HIT / SIG_UNI_FAIL` 同一默认口径。

## 2. minBars=21 与 supportedPeriods

- **`minBars=21`：接受**（M15 预热 21 根）。请列清单注明这是脚本所需的最小已闭合 bar 数（不是 600 根基准窗口）。
- **`supportedPeriods` 先只写 `["M15"]`，不要写 9 个开放周期。**  
  平台开放 9 个周期 ≠ 该脚本字段已在 9 个周期验证。现在只实测了 M15，就只声明 M15；其它周期、后续实测通过后再逐个加入并留证据。  
  （若 S2 已实际在其它周期完成同等的口径/图表对照，可把对应周期加入，并在列清单写出证据。）
- 周期支持变化时 `fieldId`/`scriptHash` 保持不变，字段目录版本/`supportedPeriods` 更新并记录。

## 3. 许可记录

**可以按“open-source、MPL-2.0”处理，但要把证据补全再算放行**：

- 在 `manifest` / 列清单记录**可点击的脚本 URL（含 slug）、script id `ncO5H2lB`、作者 LunqFX、发布时间 2026-10-23、下载日期、下载文件 SHA-256**；
- 截存 TradingView 页面显示 “OPEN-SOURCE SCRIPT” 的标注；确认脚本头部**没有另行声明其他许可**。依据 TradingView Script Publishing Rules，open-source 脚本默认 MPL-2.0（作者可在源码中声明其他许可；如源码有别的声明，以源码为准）。可引：<https://www.tradingview.com/support/solutions/43000590599-script-publishing-rules/>
- **保留原始版权/来源头**；在筛选副本顶部加注 “source URL、原作者、修改说明、日期”。MPL-2.0 是文件级 copyleft，若分发副本要保留许可/NOTICE 并把 MPL 覆盖文件的修改版源码一并提供。
- 按既定计划：**不把第三方源码提交进 git 仓库**；`my-pine/screen/` 只作本地副本；仓库里只放列清单/字段目录/输出名等，不复制源码。不删除原作者署名。
- “默认 MPL-2.0”这一句本身不够；补上 URL/页面标注/哈希/原始许可头后即足够放行。当前按此继续，不阻塞列目录。

## 4. S1 注意事项

- **低流动性阈值：v1 维持现状**——仅 `volume`/`position` 缺失或 ≤0 不入池；不临时新增数值阈值。文档/列清单要直说：这不等于严格流动性筛选，远月小成交量合约仍可能入池。  
  （参考：14:25 快照的 176 个公司口径标的中，再要求 volume≥100 且 position≥100 会降到 135 个，会改基准池规模，留待用户以后决定；不要现在悄悄改。）
- **`poolVersion` 含 `asOf`：接受现状，v1 不改**。S4/S5 只在打开抽屉/手动刷新/池配置重载时取 pool，**不要 10s 定时轮询 pool**；结果按 run 快照的 poolVersion 保持，发现变化只标记 stale 提示、不自动重跑。即使去掉 asOf，marginPerLot/turnover 也随价格变，版本仍会变；因此不值得为此返工。
- **时间单位：接受。** `/api/bars` 的 `time` 是秒，S4 必须 `×1000` 转毫秒后再写快照/算 `barsHash`；图表路径 `run.series`/rawBars 已毫秒并核对。S3/S4 的测试要锁这个转换，避免秒/毫秒混用。
- **`status=active`、自写轻量校验器、CFFEX/GFEX 当前 0 标的、INE 公司口径下 0、N 日/N 周继续隐藏：维持现状，接受。**

## 5. 结论

除 supportedPeriods 收窄为 M15（已实测）和补许可证据外，其余列目录参数可按 S2 提交的默认值继续。S2 交付后交 lead 验收 G2。
