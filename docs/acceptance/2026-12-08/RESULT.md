> 验收记录：实现者提交的报告（原文）。验证结论见 `docs/ACCEPTANCE_2026-12-08.md`，以及 commit `e3aebf5`。

# 验收清单执行结果：2026-12-08 下午

对照文件：`open-source-tradingview-main/docs/ACCEPTANCE_2026-12-08.md`
基线：`d6c54ee`　　实现：5 项全部完成　　**未 push、未提交 GitHub**

---

## 一、commit 范围

```
d6c54ee..e3b9cfb          5 个提交，全部只在本地
7a5bf06  建议 9  A 股 H4 按交易时段分桶
d38ad35  建议 4  按品种成本模型
218387d  建议 5  A 股前复权
9fc1909  建议 8  成交量口径角标
e3b9cfb  建议 3  随机基线
```

- 未提交 `.pine` / `my-pine/` / `.env` / 缓存 / 日志；`data/` 不在版本控制内。
- `docs/ACCEPTANCE_2026-12-08.md` 是你自己的未跟踪文件，**没有动**。
- 另有 6 个文件在**工作区未提交**（下午补做的性能与等价性证据，见第六节）：
  `scripts/evidence_perf.py`、`scripts/evidence_equality.py`、
  `docs/acceptance/2026-12-08/perf_summary.json`、`equality_summary.json`、
  `equality_series_baseline.csv`、`equality_series_working.csv`。

改动规模：`50 files changed, 11296 insertions(+), 65 deletions(-)`

---

## 二、每项的改前 / 改后（真实数据）

### 建议 9：A 股 H4 按交易时段分桶　`7a5bf06`

| | 改前（d6c54ee，UTC 网格） | 改后（按交易时段） |
|---|---|---|
| sh600519 H1→H4 | **512 根**，戳在 08:00 / 12:00 | **256 根**，戳在 09:30（每天恰好 1 根） |
| 成交量合计 | 1,050,932,616 | 1,050,932,616（与 H1 聚合三方一致） |
| 本地库 M15→H4 | 2873 根 | 1437 根（1437 个交易日） |
| BTCUSDT M15→H4 | 63 根 | 63 根，`identical: True`（24h 市场不变） |

- 256 根全部等于当日 H1 的 open/close/high/low/volume。
- 性能：UTC 网格 10 万根→H4 **42.3 ms**；时段分桶 10 万根→H4 **67.2 ms**（判据 ≤200 ms）；1 万根 4.1 ms / 10 万根 42.3 ms，线性。
- 反例已堵：A 股做成"一天两根"、硬编码年份、段外分钟产生空桶、加密被改网格——都有断言。
- 证据：`scripts/evidence_h4_session.py` → `docs/acceptance/2026-12-08/h4_*.csv`

### 建议 4：按品种成本模型　`d38ad35`

真实回测（sh600519 M15、10,000 根、251 笔已平仓）：

| | 改前 | 改后 |
|---|---|---|
| 净利 | **−5,724.6300** | **−6,457.0716** |
| 成本 | 只有引擎佣金 36,240.6300 | 模型成本 36,973.0716 |
| 差额 | — | **−732.4416 = 成本差** |
| 胜负 | 75 / 176 | 75 / 176（不变） |

成本拆解：印花税 18,127.9440（**只在卖出腿**）、佣金 18,120.3150、过户费 724.8126。

手算对账（写进测试，逐项相等）：买入佣金 5.00、卖出佣金 5.00、卖出印花税 0.505、过户费 0.0201、合计 **10.5251**、毛利 10.00、净利 **−0.5251**。

- 引擎**不可改**：`hub/vela.bundle.js` 是 `build/` + package-lock 固定的第三方构建，不是从 `engine/pinets/src` 编译的。所以模型在 hub 侧对**引擎已产生的成交**重新计价——成交、仓位、引擎佣金完全不变，只改计价。
- 期货每手费率"未设置（按 0 计）"，不编造；永续 taker 0.04%，报告写明"未计资金费"。
- 证据：`scripts/evidence_cost_model.py` → `cost_model_before.csv` / `cost_model_after.csv` / `cost_model_summary.json`

### 建议 5：A 股前复权　`218387d`

样本：比亚迪 `sz002594`，除权日 **2025-07-29**

| 口径 | 除权前收盘 | 除权日收盘 | 当日涨跌 |
|---|---|---|---|
| 不复权（改前唯一序列） | 337.00 | 111.42 | **−66.94%**（被当成真实跌幅） |
| 前复权（改后新增） | 110.5946 | 111.0031 | **+0.37%**（跳空消失） |
| 后复权（**刻意不提供**） | 349.7403 | 351.0319 | +0.37% |

- 复权因子 3.047164 → 1.003756。
- 锚点检验：前复权最新一根 close / 真实价 = **1.000000**；后复权最新一根 = **3.1624×**——后复权冒充前复权的反例已排除。
- `/api/bars` 两个 source key 并存：`sina_cn` 116 根、`sina_cn_adj` 86 根，均与 Baostock 逐根一致；未回补的 adj key 返回 **502 + "backfill it with hub/backfill.py --adjust"**，**没有静默回退**到不复权。
- 默认看图仍是不复权；前复权在图上有分段控件，标题与 Tester meta 明示"前复权"。
- 证据：`scripts/evidence_price_basis.py` → `price_basis_ex_date.csv` / `price_basis_summary.json`

### 建议 8：成交量口径角标　`9fc1909`

真实浏览器 + 基线 `d6c54ee` 对照（同一浏览器、同一批品种）：

| 品种 | 改前 | 改后 |
|---|---|---|
| frxXAUUSD（Deriv，无成交量） | 图上挂着 `Volume 0.00`（一排 0 量柱），无任何口径说明 | **无成交量指标** + 状态栏角标「无成交量数据」，手动添加被拒 |
| BTCUSD（真实成交量） | 有 Volume，无说明 | 角标「成交量：真实成交量」 |
| RMT_XAUUSD（MT5，tick 数） | — | **未截图**（见诚实清单） |

- 角标不遮挡：图表区矩形改前改后完全一致 `(0,38,1400,840)`；角标在状态栏 `(445,881)`。
- 不每帧操作 DOM：10 秒内口径判定 5–6 次，**角标重绘 0 次、DOM 变更 0 次**，iframe 未重载。
- 口径按来源**声明**，不靠数据猜（真实市场也会有 0 量柱）；未声明的插件源标"未声明"而不是冒充"真实"。
- 证据：`scripts/evidence_volume_basis.py` → 8 张改前/改后截图 + `volume_basis_summary_{before,after}.json`

### 建议 3：随机基线　`e3b9cfb`

sh600519 M15、251 笔、A股成本模型。策略净利 **−6,457.07**。

| | p5 | p50 | p95 |
|---|---|---|---|
| 随机基线 A（N=200） | −74,667.71 | −27,819.40 | +11,810.91 |
| 随机基线 B（N=200，独立重跑） | −64,329.72 | −26,895.98 | +10,179.58 |
| 两次漂移 | **13.8%** | 3.3% | **13.8%** |

**结论：策略净利 −6,457.07 落在随机分布区间内，不能说明有 edge。**

- 基线不是模拟：`random_baseline.js` 生成一段 Pine，由**同一个引擎**在**同一窗口、同一 props、同一成本模型**下运行；只有入场 bar 与持仓时长随机，笔数/方向/仓位从被测策略照抄。
- 用时：200 次 **345.8 s**（1.73 s/次）→ **超 60 s 预算**，60 s 内只够 N≈34。面板始终打印实际 N 与用时，N<200 明确标"分位不稳，判据不可靠"。
- 反例已堵：固定持仓时长冒充随机、样本不全还报分位（缺一次即整体中止）、把旧基线留在新回测旁边、回测更新后不失效。
- 证据：`scripts/evidence_random_baseline.py` → `random_baseline_summary.json` / `random_baseline_nets.csv`

---

## 三、离线测试（全部通过）

```bash
node hub/tests/*.mjs                                  # 15 个套件
.venv/Scripts/python.exe hub/tests/resample_session.py
.venv/Scripts/python.exe hub/tests/store_only_source.py
```

| 套件 | 结果 |
|---|---|
| `cost_model.mjs` | all cost_model checks passed |
| `price_basis.mjs` | all price_basis checks passed |
| `volume_basis.mjs` | 30 项通过 |
| `volume_wiring.mjs` | 21 项通过 |
| `random_baseline.mjs` | 30 项通过 |
| `random_wiring.mjs` | 13 项通过 |
| `strategy_report.mjs` | PASS（含成本模型接入断言） |
| `labchart_dataport` / `replay_panel` / `data_range` / `reconnect` / `timeframes` / `theme_variants` / `lab_grid` / `instrument_spec` | PASS |
| `resample_session.py` | all resample_session checks passed |
| `store_only_source.py` | all store_only_source checks passed |

需要 9222 端口无头 Chrome 的老测试（`color_hex_input.py`、`font_local.py`、`headless_*.py`、`own_scripts_ui.py`）在本机报 `WinError 10061`，**与本次改动无关**。

---

## 四、通用规则里的性能判据（下午补测）

用 `git archive d6c54ee` 解出基线树，两棵树读**同一个**数据目录、同一浏览器实测：

| 判据 | 上限 | 实测 | 结果 |
|---|---|---|---|
| `GET /api/bars` 同区间 1 万根 | ≤1.5× | 基线 0.1805 s → 工作树 0.1741 s，**0.97×** | ✅ |
| 回测 1 万根墙钟 | ≤1.2× | 基线 0.214 s → 工作树 0.213 s，**1.00×** | ✅ |
| `resample()` 10 万根→H4 | ≤200 ms | 67.2 ms（时段）/ 42.3 ms（UTC） | ✅ |
| 成本模型每笔 O(1) | — | 200,000 腿 ≈ 20 ms | ✅ |
| 随机基线 200 次 | ≤60 s | **345.8 s** | ❌ 超预算（见下） |
| 角标不每帧操作 DOM | — | 10 s 内重绘 0 次 | ✅ |

---

## 五、诚实清单（未做 / 有偏差）

1. **RMT_XAUUSD 没截图**：本机没有 MT5 终端也没有远程桥（`LOCAL_MT5=0`、`REMOTE_MT5_SSH_HOST` 空，`/api/symbols` 里 arm/mt5 为 off）。tick 口径只由离线测试覆盖，**没有用别的源冒充**。
2. **截图用的是 BTCUSD 不是 BTCUSDT**：这台机器连不上 Binance 行情列表（fapi 封），hub 回退到内置名。API 层单独验过 BTCUSDT：200 根成交量全部非零；frxXAUUSD 200 根全 0。
3. **随机基线超 60 s 预算**：200 次 345.8 s。我保留了 200 次并把实际 N 与用时写进面板和报告；要按预算减次数，把面板的 N 调小即可。
4. **稳定性判据只过一半**：两轮独立基线中位数漂移 3.3%（✅<10%），但 5%/95% 两端漂移 **13.8%**（❌>10%）——尾部需要更大 N 才稳。
5. **成本模型在 hub 侧重计价**，不是引擎内建：引擎 bundle 是固定构建，改不了。成交与仓位不变，只重计价。
6. **期货每手费率"未设置（按 0 计）"**，没有编造数值；永续**未计资金费**，报告里写明。
7. **后复权刻意不提供**（Baostock `adjustflag="1"` 不接），因为它锚最老一根、最新价是真实价的 3.16 倍。
8. **`data/bars.db` 原本是空的（0 字节）**，我回补了 `SINAC_sh600519 M15` 2024-01-02..2026-12-07 共 11,360 根，否则随机基线只能在 1081 根上跑。`data/` 不在提交范围。
9. **建议 3 若按"引擎无法等价实现"判据**：我选择了**真做**（同一引擎跑生成的 Pine），没有用近似冒充。

---

## 六、下午补测时发现的一个问题（**未修复，需要你决定**）

在补测性能时发现：**同一棵树、同一个策略、同一个窗口，不同会话跑出来的净利不一样**（−5,724.63 vs −5,795.67，差 71.04）。

已查清的事实：

- 两棵树在**同一次运行**里读到相同序列时，结果**逐字节一致**：引擎输入序列哈希相同（`5b308371`）、props 相同、251 笔成交哈希相同、stats 相同。
- 差异来自**图表序列本身**：10,000 根里有 **46 根**（2026-08-28 ~ 09-02）取值不同。同样的时间戳，一份是本地库（Baostock 回补）的值，一份是 Sina 实时源的值；**库里的值与"基线单跑"完全一致（46/46）**。
- 也就是说：服务端 `history_with_store` 是"本地库 ∪ 实时源"合并，**哪一路先到用哪一路**，存在竞态。
- **不是本次改动引入的**：我的 `lab.js` 改动在默认口径下原样返回 source（见 `git diff d6c54ee..HEAD -- hub/lab.js`，只加了一个 `basis() === "adj"` 的分支）；基线树单跑读到的是本地库版本。
- **未定位到具体竞态代码，未修复。**

影响：**跨会话的"改前/改后"净利对比不可靠**。我已有的证据都是安全的——建议 4 的改前/改后是在**同一次运行内**切换成本模型得到的（同一序列），建议 3 的随机基线也在同一序列上跑；但如果验证者要跨会话复现某个净利数字，需要先钉住序列（例如给 `/api/bars` 传 `to=`，或让该源只读本地库）。

新增的证据脚本（未提交）：`scripts/evidence_equality.py`、`scripts/evidence_perf.py`。

---

## 七、文件清单

**新增**
`hub/cost_model.js`、`hub/volume_basis.js`、`hub/random_baseline.js`、
`hub/tests/resample_session.py`、`hub/tests/store_only_source.py`、`hub/tests/cost_model.mjs`、
`hub/tests/price_basis.mjs`、`hub/tests/volume_basis.mjs`、`hub/tests/volume_wiring.mjs`、
`hub/tests/random_baseline.mjs`、`hub/tests/random_wiring.mjs`、
`scripts/evidence_h4_session.py`、`evidence_cost_model.py`、`evidence_price_basis.py`、
`evidence_volume_basis.py`、`evidence_random_baseline.py`

**修改**
`hub/feeds/base.py`、`hub/feeds/sina_cn.py`、`hub/bars_store.py`、`hub/server.py`、`hub/backfill.py`、
`hub/lab.js`、`hub/hub.html`、`hub/vela.html`、`hub/lightweight.html`、`hub/klinechart.html`、
`hub/tests/strategy_report.mjs`

**证据输出**：`docs/acceptance/2026-12-08/`（CSV / JSON / 8 张改前改后截图）

**未提交（工作区）**：`scripts/evidence_perf.py`、`scripts/evidence_equality.py`、
`docs/acceptance/2026-12-08/perf_summary.json`、`equality_summary.json`、
`equality_series_baseline.csv`、`equality_series_working.csv`
