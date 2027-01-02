// Screen v1 runtime field catalog + plot column discovery (S3).
//
// Pure module: no DOM, no network, no engine import. Depends only on contract.js.
// The embedded catalog mirrors docs/screening/fields.json as confirmed on 2026-12-22:
//   * 11 base fields (status "draft": definitions usable, defaultCondition remains a draft);
//   * 4 confirmed breaker-fvg event columns (scriptHash 01c90444..., parametersHash 553a9354...,
//     minBars 21, supportedPeriods ["M15"], defaultCondition is_true within 5).
// Deferred v1.5 script fields (update-m1d, flux-charts) are deliberately NOT in the v1 catalog.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./contract.js"));
  else root.ScreenFields = factory(root.ScreenContract);
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract) {
  "use strict";

  const CATALOG_VERSION = "2026-12-22-s3";
  const BREAKER_SCRIPT_ID = "breaker-fvg";
  const BREAKER_SCRIPT_HASH = "01c90444313367dd60b56b1cdefcf091c3d9cd03ee0c0e59525b0c15f32545ae";
  const BREAKER_PARAMETERS = { pivLen: 5, minSweep: 0.1, fvgWait: 5, minZone: 0.15, maxWait: 60, maxRun: 120 };
  const BREAKER_PARAMETERS_HASH = "553a9354679f964ea42a0546b91d5085becaa75d01f7caa38f363f4b491f0822";

  // S2-style screen copy of my-pine/Unicorn/unicorn-model fxraptor-alpha.pine.
  // Only the two confirmation events are exposed as fields; the original chart script is untouched.
  const UNICORN_SCRIPT_ID = "fxraptor-unicorn";
  const UNICORN_SCRIPT_HASH = "cab94de6455824ea301db4408ff5d7f1d33b9d38900fc30d000c899e295216d9";
  // The user's chart normally runs the ORIGINAL script, not our screen copy. Both have the exact
  // same Pine inputs (74 for Unicorn, 24 for Lux), so the parameter bridge may read inputs from an
  // original-script instance while the engine still runs the registered screen copy. This is the
  // sha256 of my-pine/Unicorn/unicorn-model fxraptor-alpha.pine (matches the chart's own instance).
  const UNICORN_ORIGINAL_HASH = "e44fd85bb99b98b0b62934a758000ed6c66c8dff1f17a5725139cc3c3867fb13";
  const UNICORN_PARAMETERS = {
    unicornMode: true,
    historyCount: 1,
    enableAlerts: false,
    showRRTarget: false,
    showAddTargets: false,
    showPositionSize: false,
    showDashboard: false,
  };
  const UNICORN_PARAMETERS_HASH = "5e78b5c26acb5dd306452836187bdfef99d7999de61f9758632b1bf7312eb241";

  // Second screen-enabled model: LuxAlgo "Breaker Blocks with Signals" (v5, no HTF).
  // Only +BB/-BB (breaker formed) and signal UP/DN (entry signal) are exposed; TP/cancel/swing
  // breaker alerts stay chart-only. The source is copied untouched except for four plots.
  const LUX_SCRIPT_ID = "lux-breaker-signals";
  const LUX_SCRIPT_HASH = "e993785794097441e76551c67bc194113465cc22f03e2484d49f5bf74454ce20";
  // Original chart script: my-pine/Unicorn/Break block with Signals.pine (same 24 inputs as the copy).
  const LUX_ORIGINAL_HASH = "9f4b5a9da61f7498801a987cd8836420c72be3230a7641a9b3057bbad80ad621";
  const LUX_PARAMETERS = { len: 5 };
  const LUX_PARAMETERS_HASH = "71e8848a22c7b5e4e834551d54470e72b9ce9348b4f49b2b93f18cda32a19a23";

  function breakerField(outputKey) {
    return {
      fieldId: "script:" + BREAKER_SCRIPT_ID + "#" + outputKey,
      kind: "event",
      unit: "bool",
      nullable: false,
      nullSemantics: "missing plot => missing_column issue",
      minBars: 21,
      cost: "script",
      supportedPeriods: ["M15"],
      scriptHash: BREAKER_SCRIPT_HASH,
      parameters: { pivLen: 5, minSweep: 0.1, fvgWait: 5, minZone: 0.15, maxWait: 60, maxRun: 120 },
      parametersHash: BREAKER_PARAMETERS_HASH,
      allowedOps: ["is_true"],
      defaultCondition: { op: "is_true", within: 5 },
      status: "confirmed",
    };
  }

  function unicornField(outputKey, displayName) {
    return {
      fieldId: "script:" + UNICORN_SCRIPT_ID + "#" + outputKey,
      displayName: displayName,
      kind: "event",
      unit: "bool",
      nullable: false,
      nullSemantics: "missing plot => missing_column issue",
      minBars: 21,
      cost: "script+HTF",
      supportedPeriods: ["M15"],
      scriptHash: UNICORN_SCRIPT_HASH,
      parameters: UNICORN_PARAMETERS,
      parametersHash: UNICORN_PARAMETERS_HASH,
      allowedOps: ["is_true"],
      defaultCondition: { op: "is_true", within: 5 },
      status: "confirmed",
    };
  }

  function luxField(outputKey, displayName) {
    return {
      fieldId: "script:" + LUX_SCRIPT_ID + "#" + outputKey,
      displayName: displayName,
      kind: "event",
      unit: "bool",
      nullable: false,
      nullSemantics: "missing plot => missing_column issue",
      minBars: 21,
      cost: "script",
      supportedPeriods: ["M15"],
      scriptHash: LUX_SCRIPT_HASH,
      parameters: LUX_PARAMETERS,
      parametersHash: LUX_PARAMETERS_HASH,
      allowedOps: ["is_true"],
      defaultCondition: { op: "is_true", within: 5 },
      status: "confirmed",
    };
  }

  const SCRIPT_FIELDS = [
    breakerField("SIG_UNI_FORM"),
    breakerField("SIG_UNI_TAP"),
    breakerField("SIG_UNI_HIT"),
    breakerField("SIG_UNI_FAIL"),
  ];
  const UNICORN_FIELDS = [
    unicornField("SIG_UNI_BULL", "Unicorn · 多头（+Unicorn 确认）"),
    unicornField("SIG_UNI_BEAR", "Unicorn · 空头（-Unicorn 确认）"),
  ];
  const LUX_FIELDS = [
    luxField("SIG_LUX_BB_BULL", "Lux Breaker · +BB（多头 Breaker 形成）"),
    luxField("SIG_LUX_BB_BEAR", "Lux Breaker · -BB（空头 Breaker 形成）"),
    luxField("SIG_LUX_SIGNAL_UP", "Lux Breaker · signal UP（多头入场信号）"),
    luxField("SIG_LUX_SIGNAL_DN", "Lux Breaker · signal DN（空头入场信号）"),
  ];
  const SCREEN_FIELDS = UNICORN_FIELDS.concat(LUX_FIELDS);
  const FIELDS = contract.BASE_FIELDS.map((f) => Object.assign({}, f)).concat(SCRIPT_FIELDS);
  const BY_ID = new Map(FIELDS.map((f) => [f.fieldId, f]));
  const UNICORN_BY_ID = new Map(UNICORN_FIELDS.map((f) => [f.fieldId, f]));
  const SCREEN_BY_ID = new Map(SCREEN_FIELDS.map((f) => [f.fieldId, f]));

  const V1_SCOPE = {
    singleScriptSourcePerRun: true,
    allowedScriptIds: [BREAKER_SCRIPT_ID],
    deferredScriptIds: ["update-m1d", "flux-charts"],
  };

  const CATALOG = {
    version: CATALOG_VERSION,
    source: "docs/screening/fields.json (v1 catalog, S2 confirmations 2026-12-22)",
    v1Scope: V1_SCOPE,
    fields: FIELDS,
    getField(fieldId) { return BY_ID.get(fieldId) || null; },
    // Selectable fields in v1: base fields (draft definitions, usable) + confirmed script columns.
    listFields(opts) {
      const selectableOnly = !opts || opts.selectableOnly !== false;
      if (!selectableOnly) return FIELDS.slice();
      return FIELDS.filter((f) => f.status !== "deferred_v1_5" && f.status !== "planned");
    },
    scriptFields(scriptId) {
      return FIELDS.filter((f) => contract.isScriptFieldId(f.fieldId) && contract.scriptFieldParts(f.fieldId).scriptId === scriptId);
    },
    scriptFieldId(scriptId, outputKey) {
      return "script:" + scriptId + "#" + outputKey;
    },
  };

  // v1.1 screen catalog: two registered script sources (Unicorn + Lux Breaker). The legacy
  // breaker/base CATALOG above stays intact for old fixtures and API compatibility.
  const SCREEN_CATALOG = {
    version: CATALOG_VERSION + "-v11",
    source: "my-pine/screen/{unicorn-model-fxraptor-alpha,lux-breaker-signals}.pine (confirmed 2026-12-27)",
    v1Scope: {
      singleScriptSourcePerRun: false,
      maxScriptSourcesPerRun: 2,
      allowedScriptIds: [UNICORN_SCRIPT_ID, LUX_SCRIPT_ID],
      deferredScriptIds: ["agpro-series", "update-m1d", "flux-charts"],
    },
    fields: SCREEN_FIELDS,
    getField(fieldId) { return SCREEN_BY_ID.get(fieldId) || null; },
    listFields() { return SCREEN_FIELDS.slice(); },
    scriptFields(scriptId) {
      return SCREEN_FIELDS.filter((f) => contract.scriptFieldParts(f.fieldId).scriptId === scriptId);
    },
    scriptFieldId(scriptId, outputKey) {
      return "script:" + scriptId + "#" + outputKey;
    },
  };

  // ---- discovery from getContext(['plots']) ---------------------------------------------------
  // input: the object returned by getContext(['plots']) ({plots: {key: [{time, value}]}}) or the
  // plots map itself. Only plot values are read; rendering objects are never consulted.
  function plotsOf(input) {
    if (input && typeof input === "object" && input.plots && typeof input.plots === "object") return input.plots;
    return input && typeof input === "object" ? input : {};
  }
  function seriesValue(entry) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry.value;
    return entry;
  }
  function columnDef(key, opts) {
    if (opts && opts.scriptId) {
      const def = CATALOG.getField(CATALOG.scriptFieldId(opts.scriptId, key));
      if (def) return def;
    }
    const matches = FIELDS.filter((f) => {
      if (!contract.isScriptFieldId(f.fieldId)) return false;
      return contract.scriptFieldParts(f.fieldId).outputKey === key;
    });
    if (matches.length === 1) return matches[0];
    return null;
  }
  function discoverColumns(input, opts) {
    opts = opts || {};
    const plots = plotsOf(input);
    const keys = Object.keys(plots);
    const columns = [];
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (key.indexOf("__") === 0) continue;
      const raw = plots[key];
      const series = Array.isArray(raw) ? raw : [];
      let nonNull = 0, nonZero = 0, boolCount = 0, numCount = 0;
      let sample = null, last = null;
      for (let i = 0; i < series.length; i++) {
        const v = seriesValue(series[i]);
        if (v === null || v === undefined) continue;
        if (typeof v === "number" && !Number.isFinite(v)) continue;
        nonNull++;
        if (typeof v === "boolean") boolCount++;
        else if (typeof v === "number") numCount++;
        if (v !== 0 && v !== false) nonZero++;
        sample = v;
        last = v;
      }
      let type = "unknown";
      if (nonNull > 0) type = boolCount === nonNull ? "boolean" : numCount === nonNull ? "number" : "mixed";
      const def = columnDef(key, opts);
      columns.push({
        key: key,
        title: key,
        fieldId: def ? def.fieldId : null,
        type: type,
        kind: def ? def.kind : null,
        unit: def ? def.unit : null,
        registered: !!def,
        sample: sample,
        last: last,
        minBars: def ? def.minBars : null,
        bars: series.length,
        nonNull: nonNull,
        nonZero: nonZero,
      });
    }
    return columns;
  }
  function fieldCatalogVersion() { return CATALOG_VERSION; }

  // ---- v2 staged-screening registry (2026-12-30) ------------------------------------------------
  // The v1/v1.1 catalogs above stay frozen so old fixtures and tests keep their meaning. The stage
  // catalog is what the v2 panel uses: it registers each script together with its version, signal
  // fields (human name + long/short direction + kind), period support and parameter policy.
  const STAGE_CATALOG_VERSION = "2026-12-30-stage-v2";
  const STAGE_SCRIPT_PERIODS = ["M15", "M30", "H1", "H4", "D1", "W1"];

  function stageField(base, meta) {
    return Object.assign({}, base, {
      displayName: meta.displayName,
      direction: meta.direction,
      signalKind: meta.signalKind,
      supportedPeriods: STAGE_SCRIPT_PERIODS.slice(),
      parameterPolicy: "chart_instance",   // parameters may come from the chart instance (contract.js)
    });
  }

  const UNICORN_STAGE_FIELDS = [
    stageField(UNICORN_FIELDS[0], { displayName: "多头信号（+Unicorn 确认）", direction: "long", signalKind: "confirmation" }),
    stageField(UNICORN_FIELDS[1], { displayName: "空头信号（-Unicorn 确认）", direction: "short", signalKind: "confirmation" }),
  ];
  const LUX_STAGE_FIELDS = [
    stageField(LUX_FIELDS[0], { displayName: "多头 Breaker 形成（+BB）", direction: "long", signalKind: "formation" }),
    stageField(LUX_FIELDS[1], { displayName: "空头 Breaker 形成（-BB）", direction: "short", signalKind: "formation" }),
    stageField(LUX_FIELDS[2], { displayName: "多头入场信号（signal UP）", direction: "long", signalKind: "entry" }),
    stageField(LUX_FIELDS[3], { displayName: "空头入场信号（signal DN）", direction: "short", signalKind: "entry" }),
  ];

  function scriptEntry(o) {
    return {
      scriptId: o.scriptId,
      displayName: o.displayName,
      version: o.version,
      scriptHash: o.scriptHash,
      chartSourceHashes: (o.chartSourceHashes || [o.scriptHash]).slice(),
      sourcePath: o.sourcePath,
      defaultParameters: JSON.parse(JSON.stringify(o.defaultParameters)),
      defaultParametersHash: o.defaultParametersHash,
      parameterPolicy: "chart_instance",
      cost: o.cost,
      minBars: o.minBars,
      supportedPeriods: STAGE_SCRIPT_PERIODS.slice(),
      verifiedPeriods: o.verifiedPeriods.slice(),
      limits: o.limits.slice(),
      fields: o.fields,
      signals: o.fields.map((f) => ({
        fieldId: f.fieldId,
        outputKey: contract.scriptFieldParts(f.fieldId).outputKey,
        displayName: f.displayName,
        direction: f.direction,
        signalKind: f.signalKind,
      })),
    };
  }

  const STAGE_SCRIPTS = [
    scriptEntry({
      scriptId: UNICORN_SCRIPT_ID,
      displayName: "Unicorn 模型（fxraptor-alpha）",
      version: "v1.1",
      scriptHash: UNICORN_SCRIPT_HASH,
      chartSourceHashes: [UNICORN_SCRIPT_HASH, UNICORN_ORIGINAL_HASH],
      sourcePath: "screen/unicorn-model-fxraptor-alpha.pine",
      defaultParameters: UNICORN_PARAMETERS,
      defaultParametersHash: UNICORN_PARAMETERS_HASH,
      cost: "script+HTF",
      minBars: 21,
      verifiedPeriods: ["M15", "H4", "W1"],
      limits: [
        "M15/H4/W1 已验证：v1.1 真实 M15 对拍 + v2 逐周期验证（H4/W1 命中路径用合成周期数据，真实 H4 fixture 上 0 事件）；M30/H1/D1 尚未逐周期验收。",
        "脚本内含 request.security 自动周期映射（htfMode=Automatic）：H4 主周期取 W1、W1 主周期落到 60（H1，脚本 f_getHTFByVal 默认档），筛选周期与图表实例周期不同时 HTF 来源可能不同。",
        "150m/720m 等无原生周期的 HTF 请求返回空序列，脚本按缺失源继续（不是报错）。",
        "目录登记 minBars=21；HTF/摆动结构实际需要更多回看 bars（lookback 默认 600）。",
      ],
      fields: UNICORN_STAGE_FIELDS,
    }),
    scriptEntry({
      scriptId: LUX_SCRIPT_ID,
      displayName: "Lux Breaker Signals（Breaker Blocks with Signals）",
      version: "v1.1",
      scriptHash: LUX_SCRIPT_HASH,
      chartSourceHashes: [LUX_SCRIPT_HASH, LUX_ORIGINAL_HASH],
      sourcePath: "screen/lux-breaker-signals.pine",
      defaultParameters: LUX_PARAMETERS,
      defaultParametersHash: LUX_PARAMETERS_HASH,
      cost: "script",
      minBars: 21,
      verifiedPeriods: ["M15", "H4", "W1"],
      limits: [
        "M15/H4/W1 已验证：真实 H4 fixture（512 根）与合成 W1 fixture（150 根）上的信号位置与 within 窗口对拍；M30/H1/D1 尚未逐周期验收。",
        "脚本不含 request.security（无 HTF 依赖）。",
        "目录登记 minBars=21。",
      ],
      fields: LUX_STAGE_FIELDS,
    }),
  ];
  const STAGE_FIELDS = UNICORN_STAGE_FIELDS.concat(LUX_STAGE_FIELDS);
  const STAGE_BY_ID = new Map(STAGE_FIELDS.map((f) => [f.fieldId, f]));
  const STAGE_SCRIPT_BY_ID = new Map(STAGE_SCRIPTS.map((s) => [s.scriptId, s]));

  const STAGE_CATALOG = {
    version: STAGE_CATALOG_VERSION,
    source: "my-pine/screen/{unicorn-model-fxraptor-alpha,lux-breaker-signals}.pine (staged screening registry 2026-12-30)",
    scripts: STAGE_SCRIPTS,
    fields: STAGE_FIELDS,
    getField(fieldId) { return STAGE_BY_ID.get(fieldId) || null; },
    getScript(scriptId) { return STAGE_SCRIPT_BY_ID.get(scriptId) || null; },
    listScripts() { return STAGE_SCRIPTS.slice(); },
    listFields() { return STAGE_FIELDS.slice(); },
    scriptFields(scriptId) {
      return STAGE_FIELDS.filter((f) => contract.scriptFieldParts(f.fieldId).scriptId === scriptId);
    },
    scriptFieldId(scriptId, outputKey) {
      return "script:" + scriptId + "#" + outputKey;
    },
    periodsFor(scriptId) {
      const s = STAGE_SCRIPT_BY_ID.get(scriptId);
      return s ? s.supportedPeriods.slice() : [];
    },
  };

  return {
    CATALOG: CATALOG,
    CATALOG_VERSION: CATALOG_VERSION,
    SCREEN_CATALOG: SCREEN_CATALOG,
    SCREEN_FIELDS: SCREEN_FIELDS,
    UNICORN_CATALOG: SCREEN_CATALOG,
    STAGE_CATALOG: STAGE_CATALOG,
    STAGE_CATALOG_VERSION: STAGE_CATALOG_VERSION,
    STAGE_SCRIPTS: STAGE_SCRIPTS,
    STAGE_FIELDS: STAGE_FIELDS,
    STAGE_SCRIPT_PERIODS: STAGE_SCRIPT_PERIODS,
    UNICORN_SCRIPT_ID: UNICORN_SCRIPT_ID,
    UNICORN_SCRIPT_HASH: UNICORN_SCRIPT_HASH,
    UNICORN_ORIGINAL_HASH: UNICORN_ORIGINAL_HASH,
    UNICORN_PARAMETERS: UNICORN_PARAMETERS,
    UNICORN_PARAMETERS_HASH: UNICORN_PARAMETERS_HASH,
    UNICORN_FIELDS: UNICORN_FIELDS,
    LUX_SCRIPT_ID: LUX_SCRIPT_ID,
    LUX_SCRIPT_HASH: LUX_SCRIPT_HASH,
    LUX_ORIGINAL_HASH: LUX_ORIGINAL_HASH,
    LUX_PARAMETERS: LUX_PARAMETERS,
    LUX_PARAMETERS_HASH: LUX_PARAMETERS_HASH,
    LUX_FIELDS: LUX_FIELDS,
    BREAKER_SCRIPT_ID: BREAKER_SCRIPT_ID,
    BREAKER_SCRIPT_HASH: BREAKER_SCRIPT_HASH,
    BREAKER_PARAMETERS: BREAKER_PARAMETERS,
    BREAKER_PARAMETERS_HASH: BREAKER_PARAMETERS_HASH,
    discoverColumns: discoverColumns,
    fieldCatalogVersion: fieldCatalogVersion,
  };
});
