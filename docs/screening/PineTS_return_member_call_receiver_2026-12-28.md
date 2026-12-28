# PineTS：函数直接返回 `call().field` 时漏转译 receiver（ICT Setup Builder 的 `hs` 报错）

- 日期：2026-12-28
- 脚本：`D:\ccproject\tradex\my-pine\ICT concept\ict-setup-builder arleay.pine`（**不改原脚本**）
- 现象：TV 加载正常；TradeX 报 `ClosedWorldViolation: Undeclared identifier "hs"`（界面提示 `could not draw : undeclared identifier "hs"`）。
- 状态：已修复、已重打包、已回归；pinets 修复提交 **`bc67df5`**（`fix(transpiler): lower call receiver of returned member expressions`），测试与源码一起提交。

## 根因

源代码约 L324–325：

```pine
f_biasOf(int k) =>
    hs.get(k).bias
```

`hs` 是全局 `array<Hs>`（约 L260 声明）。生成的 JS 里，其他使用点都正确变为
`$.get($.var.glb1_hs, 0)`；只有 `f_biasOf` 的函数体变成：

```js
function f_biasOf(k) {
  const $$ = $.peekCtx();
  return $.precision(hs.get(k).bias);   // hs 未转译！
}
```

调用 `hs.get(k)` 的 receiver `hs` 没有被转成 `$.get($.var.glb1_hs, 0)`，最后被
`ClosedWorldVerifier` 判定为未声明标识符。

## 为什么只有这一处

`transformReturnStatement` 对函数体直接返回的 `MemberExpression` 的 object 只处理了：

- `Identifier`（非 context-bound、非 loop var）
- `MemberExpression`（某个非计算字段链的 root）
- computed 下标等特例

**没有处理 object 是 `CallExpression` 的情况**（`hs.get(k).bias` 的 `.bias` 外层 MemberExpression，其 object 是调用 `hs.get(k)`）。因此整条链没有被 walker 访问，`hs` 原样输出。普通赋值 `b = hs.get(0).bias` 走的是完整遍历路径，所以能正常转译。

最小复现：

```pine
//@version=6
indicator("t")
type Hs
    int bias = 0
var array<Hs> hs = array.new<Hs>()
if barstate.isfirst
    hs.push(Hs.new())
f_biasOf(int k) =>
    hs.get(k).bias
plot(f_biasOf(0))
```

修复前同样报 `ClosedWorldViolation: Undeclared identifier "hs"`；修复后正常。

## 修复（pinets → 8 行）

文件：`engine/pinets/src/transpiler/transformers/StatementTransformer.ts`
（`transformReturnStatement`，约 L1389）：

```ts
else if (!node.argument.computed && node.argument.object.type === 'CallExpression' && !node.argument.object._transformed) {
    node.argument.object.parent = node.argument;
    transformCallExpression(node.argument.object, scopeManager);
}
```

即：函数直接返回的 `.field` 链，若 receiver 是调用结果，先把 receiver 调用按正常调用路径转译（作用域化 `hs` → `$.get($.var.glb1_hs, 0)` / 方法访问），再读取字段。

修复后目标片段：

```js
function f_biasOf(k) {
  return $.precision($.get($.var.glb1_hs, 0)?.get?.($.get(k, 0)).bias);
}
```

## 验证

- 回归测试：`engine/pinets/tests/transpiler/return-member-call-receiver.test.ts`（2 项）通过；
  含 UDT array → `hs.get(k).bias`，以及链式调用；带 30s 超时避免首跑冷编译误报超时。
- `engine/pinets` 的 `tests/transpiler`：**1223 passed / 1 failed**；唯一失败是既有的
  `Provider.Binance` 联网超时（`parser-fixes.test.ts > should run request.security in user function with Binance provider`），与本次无关。
- `scripts/screen_probe.js "…ict-setup-builder arleay.pine"`：
  - 修复前：`编译: FAIL ClosedWorldViolation: Undeclared identifier "hs"`
  - 修复后：`编译: OK (runtime v6)`，600 根合成 M15 运行约 1.18s；分类仍为 E（脚本有 7 处 `request.security`，不属于当前 screen 自动脚本范围）。
- 完整脚本从源码经 PineTS 运行（600 根合成 M15）成功，返回 plots 含 `ICT macros`、`FVG rejection candle` 等。
- `python scripts/check_release.py --browser`：**PASS 35 suites**（含 screening_ui_unicorn 16/16）。
- **UI 实际效果需用户刷新图表后确认**：本次修复的是编译/转译层；未改 ICT 脚本，未对 7 个 HTF 源做新的能力承诺（当前图表会走已有 fetchSeries；如另有用例失败再单独查）。

## 重打包与当前哈希（2026-12-28）

按之前顺序重建：pinets 四个 `build:prod:*` → vela-pinets `npm run build` → build `npm run build`（未跑 `generate:*` / bootstrap）。

| 文件 | 大小 (bytes) | SHA-256 |
|---|---:|---|
| `hub/vela.bundle.js` | **3,813,381** | **`b46138552d8ce6f657ecc9e24ea82f3a5e354b78bda61ee077fed6356a7cfb60`** |
| `engine/pinets/dist/pinets.min.cjs` | 806,609 | `62a9acc927b908a843164a244dceae1b65f4c9bdb9ad8e8b5243ff26021a3c32` |
| `engine/pinets/dist/pinets.min.es.js` | 824,434 | `626a37d6591ffaacc2ac99cde4a7f9b91e42f99ed808446f73e612873655e4ab` |
| `engine/pinets/dist/pinets.min.browser.js` | 819,511 | `bd07d2d768534d6f35de01a0f62297f83235cc4aba83aba8f210bf86815a284f` |
| `engine/pinets/dist/pinets.min.browser.es.js` | 819,138 | `2c63840f796b753852b8ae16c0fac48c493934eaf18c9ce6f121c86c62c2f3d0` |
| `engine/vela-pinets/dist/index.cjs` | 1,100,208 | `4cce0df688f17f06040af5a471a4576a69bc389d0fc4dfb3994b7b35af103973` |

已同步：
`hub/screen/snapshot.js` VELA_BUNDLE_SHA256、`hub/tests/screening_contract.mjs` 冻结断言、
`docs/screening/contract.md`、`contract.json`、`S3_executor_api.md`、`V1_1_unicorn_2026-12-27.md`。
`hub/vela.bundle.js.bak*` 等旧备份仍是历史文件，未动。
