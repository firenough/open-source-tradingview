// S5 screening drawer UI + chart linkage.
//
// Loaded only when the feature flag is on (hub/hub.html checks localStorage "chartHubScreen" / ?screen=1 and then
// injects contract/fields/snapshot/executor/browser/events/runner/ui.js in order). This file owns the right-hand
// drawer: field/condition editor, panel timeframe, exchange selection, start/cancel/rerun, progress, results
// table (sort + CSV), stale notice, forward-log status, and the row -> chart / overlay linkage.
//
// Frozen boundaries (docs/screening/S5_ui_api.md):
//   * independent ScreenExecutor / BrowserWorker created only when the drawer opens, disposed when it closes;
//   * subscribes to ScreenRunner events (deep-copied by EventBus) and ignores events of other runIds;
//   * base fields are shown as draft thresholds (defaultCondition is NOT a confirmed default): base/metric value
//     inputs start empty and must be filled explicitly;
//   * script fields are confirmed breaker-fvg columns (is_true + within, fixed parameters, M15 only);
//   * row click switches the chart to the snapshot timeframe + row symbol and, only for snapshots whose conditions
//     include a script field, adds the screening overlay (fixed snapshot parameters, raw copy bytes) without
//     touching user indicators; repeated clicks replace only the screening overlay;
//   * panel config edits mark results stale (runner.checkStale) without auto-rerunning; chart timeframe/symbol
//     changes never mark stale.
(function (root) {
  "use strict";

  if (typeof ScreenContract === "undefined" || typeof ScreenFields === "undefined" ||
      typeof ScreenRunner === "undefined" || typeof ScreenBrowser === "undefined") return;

  const CATALOG = ScreenFields.UNICORN_CATALOG;
  const TFS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MO1"];
  const EXCHANGES = ["SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX"];
  const EX_NAMES = { SHFE: "上期所", INE: "能源中心", DCE: "大商所", CZCE: "郑商所", CFFEX: "中金所", GFEX: "广期所" };
  const KIND_LABELS = { event: "事件", state: "状态", metric: "度量" };
  const OP_LABELS = { is_true: "is_true", eq: "eq (=)", neq: "neq (≠)", gt: "gt (>)", gte: "gte (≥)", lt: "lt (<)", lte: "lte (≤)", between: "between (区间)" };
  const SCRIPT_FILE_ID = "screen/unicorn-model-fxraptor-alpha";
  const SCRIPT_FILE_GROUP = "screen";
  const SCRIPT_FILE_NAME = "unicorn-model-fxraptor-alpha";
  const OVERLAY_KEY_PREFIX = "screen-overlay-";
  const TF_STORE_KEY = "chartHubScreenTf";

  // ---- tiny helpers --------------------------------------------------------------------------
  function esc(v) {
    return String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function msgOf(e) { return String((e && e.message) || e); }
  function codedText(e) { return (e && e.code ? e.code + ": " : "") + msgOf(e); }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function coded(code, message) { const e = new Error(message); e.code = code; return e; }
  function shortHash(h) { return typeof h === "string" && h ? h.slice(0, 12) + "…" : "—"; }
  function fmtTime(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + " UTC";
  }
  function fmtBar(b) { return b && typeof b === "object" ? fmtTime(b.time) + " · " + String(b.close) : "—"; }
  function fieldDef(fid) { return fid ? CATALOG.getField(fid) : null; }
  function isScriptField(f) { return typeof f === "string" && ScreenContract.isScriptFieldId(f); }
  function shortParams(p) {
    if (!p || typeof p !== "object") return "—";
    return Object.keys(p).map((k) => k + "=" + p[k]).join(", ");
  }

  // ---- state ---------------------------------------------------------------------------------
  const condState = {
    A: initialCondForFields(["script:" + ScreenFields.UNICORN_SCRIPT_ID + "#SIG_UNI_BULL"]),
    B: initialCondForFields([]),
  };

  const S = {
    mounted: false, open: false, dom: null,
    gen: 0, creating: false, starting: false,
    runner: null, executor: null, offAll: null,
    engineState: "idle", engineMessage: "", engineError: "",
    pool: null, poolLoading: false, poolError: null, poolFallbackOffer: false, poolSelectionInit: false,
    poolBySymbol: {}, selectedExchanges: new Set(), fallbackConfirmed: false,
    showConfigErr: false, configErrors: [],
    running: false, runId: null, handle: null, startedAt: 0, elapsedTimer: null,
    rows: [], rowBySymbol: {}, progress: { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 }, counts: null,
    terminal: null, stale: { stale: false, changed: [], reason: "no_snapshot" }, sort: { key: "code", dir: 1 },
    logState: null, lastCsv: "", statusInfo: { kind: "idle", text: "" },
    showAll: false,
    logic: "and",
    link: emptyLink(), linkSeq: 0, pendingLoaded: null, overlayPending: null, cancelledOverlayKeys: new Set(),
  };

  function emptyLink() {
    return { seq: 0, symbol: null, tf: null, status: "", warning: "", error: "", mismatch: false, overlayId: null,
      title: "", note: "", scriptField: null, expected: null, actual: null };
  }

  // ---- field / condition helpers -------------------------------------------------------------
  function initialCondForFields(fids) {
    return { fields: (fids || []).slice(), within: "5" };
  }

  function initialCondForField(fid) {
    const d = fieldDef(fid);
    if (!d) return { field: "", op: "", value: "", value2: "", within: "5" };
    if (d.kind === "event") {
      const w = d.defaultCondition && d.defaultCondition.within !== undefined ? d.defaultCondition.within : 1;
      return { field: fid, op: "is_true", value: "", value2: "", within: String(w) };
    }
    const allowed = (d.allowedOps || []).filter((o) => (ScreenContract.KIND_OPS[d.kind] || []).indexOf(o) >= 0);
    let op = (d.defaultCondition && d.defaultCondition.op) || allowed[0] || "gt";
    if (allowed.indexOf(op) < 0) op = allowed[0] || "gt";
    // The catalog's base-field defaultCondition thresholds are drafts (unconfirmed): never prefill them as
    // a confirmed value. The user types the threshold explicitly.
    return { field: fid, op: op, value: "", value2: "", within: "5" };
  }

  function currentTf() {
    const sel = S.dom && S.dom.querySelector("#scrTf");
    return sel && TFS.indexOf(sel.value) >= 0 ? sel.value : "M15";
  }

  function fieldLabel(f) {
    if (isScriptField(f.fieldId)) {
      return f.displayName || f.fieldId;
    }
    return f.fieldId;
  }

  function draftDefaultText(d) {
    const dc = d.defaultCondition;
    if (!dc) return "";
    if (Array.isArray(dc.value)) return OP_LABELS[dc.op] || dc.op + " " + "[" + dc.value.join(", ") + "]";
    if (dc.op === "is_true") return "is_true within " + dc.within;
    return (OP_LABELS[dc.op] || String(dc.op)) + " " + String(dc.value);
  }

  function fieldHint(d, which) {
    const tf = currentTf();
    if (d.kind === "event") {
      let h = "within：最近 N 根闭合 bar 内是否出现过该信号（1–1000）。";
      if (Array.isArray(d.supportedPeriods) && d.supportedPeriods.indexOf(tf) < 0) {
        h += ' <span class="scr-warn">当前面板周期 ' + esc(tf) + " 不受支持（仅 " + esc(d.supportedPeriods.join("/")) + "）</span>";
      }
      return h;
    }
    let h = (d.formula ? "口径：" + d.formula + "；" : "") + "minBars=" + d.minBars + "；" + (d.nullSemantics || "") + "。";
    void which;
    return h;
  }

  function renderCondRow(which) {
    if (!S.dom) return;
    const row = S.dom.querySelector('.scr-cond[data-cond="' + which + '"]');
    if (!row) return;
    const c = condState[which];
    const scripts = CATALOG.listFields().filter((f) => isScriptField(f.fieldId));
    let head = '<span class="scr-cond-tag">' + which + "</span>";
    head += '<span class="scr-dim">' + (which === "A" ? "至少勾选一个信号" : "不勾选即不启用 B") + " · 可多选</span>";
    let body = '<div class="scr-sigs">';
    for (const f of scripts) {
      const checked = (c.fields || []).indexOf(f.fieldId) >= 0 ? " checked" : "";
      body += '<label class="scr-sig" title="' + esc(f.fieldId) + '"><input type="checkbox" data-k="fields" value="' + esc(f.fieldId) + '"' + checked + ">" + esc(fieldLabel(f)) + "</label>";
    }
    body += "</div>";
    if ((c.fields || []).length > 0) {
      body += '<div class="scr-cond-body">';
      body += '<span class="scr-op" title="同一条件勾选的多个信号按 OR 处理：任一个在窗口内为真">信号为真（任一）</span>';
      body += '<label>within <input data-k="within" type="number" min="1" max="1000" step="1" value="' + esc(c.within) + '" title="1–1000（整数，最近 N 根闭 bar 窗口）"></label>';
      body += '<span class="scr-hint">同一脚本的多个信号可一起勾选，任一命中即算此条件通过；不同脚本请用 A/B 组合（A 且 B / A 或 B）。</span></div>';
    } else if (which === "B") {
      body += '<div class="scr-cond-body"><span class="scr-dim">未启用 B（A 至少选一个；A/B 都执行并保存值，不短路）</span></div>';
    }
    row.innerHTML = '<div class="scr-cond-head">' + head + "</div>" + body;
  }

  function syncLogicUi() {
    if (!S.dom) return;
    const sel = S.dom.querySelector("#scrLogic");
    if (!sel) return;
    sel.disabled = !(condState.B.fields && condState.B.fields.length);
    sel.value = sel.disabled ? "and" : (S.logic === "or" ? "or" : "and");
  }

  function syncCondFromDom(which) {
    if (!S.dom) return;
    const row = S.dom.querySelector('.scr-cond[data-cond="' + which + '"]');
    if (!row) return;
    const c = condState[which];
    c.fields = Array.from(row.querySelectorAll('[data-k="fields"]:checked')).map((el) => el.value);
    const w = row.querySelector('[data-k="within"]'); if (w) c.within = w.value;
  }

  function onCondFieldChanged(which, oldFid) {
    const c = condState[which];
    const oldDef = fieldDef(oldFid), newDef = fieldDef(c.field);
    if (!newDef) { condState[which] = initialCondForField(""); return; }
    if (oldDef && oldDef.kind === newDef.kind) {
      if (newDef.kind === "event") {
        condState[which] = { field: c.field, op: "is_true", value: "", value2: "", within: (c.within && c.within !== "") ? c.within : String((newDef.defaultCondition && newDef.defaultCondition.within) || 5) };
      } else {
        const kindOps = ScreenContract.KIND_OPS[newDef.kind] || [];
        const allowed = (newDef.allowedOps || []).filter((o) => kindOps.indexOf(o) >= 0);
        const next = Object.assign({}, c);
        if (allowed.length && allowed.indexOf(next.op) < 0) next.op = allowed[0];
        condState[which] = next;
      }
    } else {
      condState[which] = initialCondForField(c.field);
    }
  }

  function parseNumberInput(s) {
    if (typeof s !== "string") return null;
    const t = s.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }

  function parseCondRaw(which) {
    const c = condState[which];
    const fs = (c.fields || []).filter((f) => fieldDef(f));
    if (!fs.length) return null;
    const wt = String(c.within === undefined || c.within === null ? "" : c.within).trim();
    const wi = /^\d+$/.test(wt) ? Number(wt) : NaN;
    if (fs.length === 1) return { field: fs[0], op: "is_true", within: wi };
    return { fields: fs.slice().sort(), op: "is_true", within: wi };
  }

  function currentExchanges() {
    return EXCHANGES.filter((ex) => S.selectedExchanges.has(ex));
  }

  function buildConfig() {
    const errors = [];
    const tf = currentTf();
    if (TFS.indexOf(tf) < 0) errors.push("周期非法：" + tf);
    const lbEl = S.dom && S.dom.querySelector("#scrLookback");
    const lbRaw = lbEl ? String(lbEl.value).trim() : "600";
    const lookback = /^\d+$/.test(lbRaw) ? Number(lbRaw) : NaN;
    if (!Number.isInteger(lookback) || lookback < 1 || lookback > ScreenRunner.SINA_LOOKBACK_CAP) {
      errors.push("回看 bar 数须为 1–" + ScreenRunner.SINA_LOOKBACK_CAP + " 的整数");
    }
    const exchanges = currentExchanges();
    if (!exchanges.length) errors.push("至少选择一个交易所");
    const conditions = [];
    const condA = parseCondRaw("A");
    if (!condA) errors.push("A 条件必须选择字段");
    else conditions.push(condA);
    if ((condState.B.fields || []).length) {
      const condB = parseCondRaw("B");
      if (condB) conditions.push(condB);
    }
    let usesScript = false, scriptConfig = null;
    const scriptConfigBySource = new Map();
    for (let i = 0; i < conditions.length; i++) {
      for (const fid of ScreenContract.conditionFields(conditions[i])) {
        if (!isScriptField(fid)) continue;
        usesScript = true;
        const d = fieldDef(fid);
        const parts = ScreenContract.scriptFieldParts(fid);
        const sc = { scriptId: parts.scriptId, scriptHash: d.scriptHash, parameters: clone(d.parameters || {}), parametersHash: d.parametersHash };
        if (!scriptConfigBySource.has(parts.scriptId)) scriptConfigBySource.set(parts.scriptId, sc);
        if (!scriptConfig) scriptConfig = sc;
      }
    }
    const scriptConfigs = usesScript ? Array.from(scriptConfigBySource.values()) : [];
    const logic = (condState.B.fields || []).length && S.logic === "or" ? "or" : "and";
    if (conditions.length >= 1 && TFS.indexOf(tf) >= 0) {
      try {
        const vr = ScreenContract.validateRunConditions({ conditions: conditions, scriptConfigs: scriptConfigs, timeframe: tf, logic: logic }, CATALOG, { timeframe: tf });
        if (!vr.ok) {
          for (let i = 0; i < vr.errors.length; i++) {
            const e = vr.errors[i];
            const m = /^conditions\[(\d+)\]/.exec(e.path || "");
            const where = m ? (Number(m[1]) === 0 ? "A: " : "B: ") : "";
            let message = where + e.message + " [" + e.code + "]";
            if (e.code === "invalid_value" || e.code === "invalid_between") message = where + "请填写有效数值（" + e.message + "）[" + e.code + "]";
            if (e.code === "invalid_within" || e.code === "within_required") message = where + "within 须为 1–1000 的整数 [" + e.code + "]";
            if (e.code === "group_scripts_mixed") message = where + "同一条件里的多个信号必须来自同一个脚本；跨脚本请用 A/B 组合 [" + e.code + "]";
            if (errors.indexOf(message) < 0) errors.push(message);
          }
        }
      } catch (e) {
        errors.push("条件校验失败：" + msgOf(e));
      }
    }
    return { timeframe: tf, lookback: lookback, exchanges: exchanges, conditions: conditions, logic: logic, condA: condA, usesScript: usesScript, scriptConfig: scriptConfig, scriptConfigs: scriptConfigs, errors: errors };
  }

  // ---- script copy lookup --------------------------------------------------------------------
  async function loadScriptSource(expectedHash) {
    let res;
    try { res = await window.fetch("/api/own-scripts", { cache: "no-store" }); }
    catch (e) { throw coded("own_scripts_failed", "GET /api/own-scripts 网络失败：" + msgOf(e)); }
    if (!res || !res.ok) throw coded("own_scripts_failed", "GET /api/own-scripts HTTP " + (res ? res.status : "?"));
    let j;
    try { j = await res.json(); } catch (_) { throw coded("own_scripts_failed", "GET /api/own-scripts 返回非 JSON"); }
    if (!j || !Array.isArray(j.scripts)) throw coded("own_scripts_failed", "/api/own-scripts 响应缺少 scripts[]");
    const scripts = j.scripts;
    // Hash is authoritative: it lets a future second screen-enabled script load without
    // relying on one hard-coded file id. Fall back to the canonical Unicorn copy for a
    // clearer error message when the user's file is missing.
    let entry = scripts.find((s) => s && typeof s.source === "string" && ScreenContract.sha256Hex(s.source) === expectedHash);
    if (!entry) {
      entry = scripts.find((s) => s && s.id === SCRIPT_FILE_ID) ||
        scripts.find((s) => s && s.group === SCRIPT_FILE_GROUP && s.name === SCRIPT_FILE_NAME);
    }
    if (!entry || typeof entry.source !== "string") {
      throw coded("script_copy_missing", "未找到筛选脚本副本 " + SCRIPT_FILE_ID + ".pine（需 sha256 " + shortHash(expectedHash) + "）");
    }
    return { id: entry.id, source: entry.source, hash: ScreenContract.sha256Hex(entry.source) };
  }

  // ---- DOM skeleton --------------------------------------------------------------------------
  function buildDom(dock) {
    let savedTf = "M15";
    try { const t = localStorage.getItem(TF_STORE_KEY); if (TFS.indexOf(t) >= 0) savedTf = t; } catch (_) {}
    const tfOpts = TFS.map((t) => '<option value="' + t + '"' + (t === savedTf ? " selected" : "") + ">" + t + "</option>").join("");
    dock.innerHTML =
      '<div id="scrPanel">' +
        '<div class="scr-head">' +
          '<h3>Screening 筛选 <span class="scr-tag">v1</span></h3>' +
          '<span id="scrPoolMeta" class="scr-poolmeta"></span>' +
          '<button id="scrPoolRefresh" class="btn scr-mini" title="手动刷新标的池（只在打开抽屉/手动刷新时读取，不轮询）">刷新池</button>' +
        "</div>" +
        '<div class="scr-scroll">' +
          '<section class="scr-sec" id="scrConfig">' +
            '<div class="scr-sec-title">条件 A / B <span class="scr-dim">选择模型信号；A 必填、B 可选；A/B 都执行并保存值，命中按下方逻辑组合</span></div>' +
            '<div class="scr-cond" data-cond="A"></div>' +
            '<div class="scr-cond" data-cond="B"></div>' +
            '<div class="scr-row"><label>逻辑 <select id="scrLogic" title="A/B 同时启用时的组合关系"><option value="and">A 且 B（全部满足）</option><option value="or">A 或 B（满足一个）</option></select></label><span class="scr-dim">B 未启用时固定为 A</span></div>' +
            '<div class="scr-row">' +
              '<label>面板周期 <select id="scrTf" title="面板统一周期（默认 M15，记住上次；只列 9 个开放周期；与图表周期独立）">' + tfOpts + "</select></label>" +
              '<label>回看 <input id="scrLookback" type="number" min="1" max="1023" step="1" value="600" title="lookback：1–1023（SINA 单标的上限）"> bars</label>' +
              '<span class="scr-dim">闭 bar（closed=1）；dataCutoff = 开始时间</span>' +
            "</div>" +
            '<div class="scr-actions">' +
              '<button id="scrStart" class="btn primary">开始筛选</button>' +
              '<button id="scrCancel" class="btn" disabled>取消</button>' +
              '<button id="scrRerun" class="btn" disabled>重跑</button>' +
              '<span id="scrTargetCount" class="scr-dim"></span>' +
            "</div>" +
            '<div id="scrConfigErr" class="scr-err" hidden></div>' +
            '<div id="scrProgress" class="scr-progress" data-running="0"></div>' +
            '<div id="scrNotice" class="scr-note" hidden></div>' +
          "</section>" +
          '<section class="scr-sec" id="scrExchanges">' +
            '<div class="scr-sec-title">交易所范围 <span id="scrExSummary" class="scr-dim"></span></div>' +
            '<div id="scrPoolBox"></div>' +
            '<div id="scrExList"></div>' +
          "</section>" +
          '<section class="scr-sec" id="scrResultsWrap">' +
            '<div class="scr-sec-title">结果 <span class="scr-dim">默认只显示命中与未能评估的标的；点击行按运行快照切换图表/叠加模型</span></div>' +
            '<div id="scrStale" class="scr-stale" hidden></div>' +
            '<div id="scrStatusMsg" class="scr-status" data-kind="idle"></div>' +
            '<div class="scr-tools"><label><input type="checkbox" id="scrShowAll"' + (S.showAll ? " checked" : "") + '> 显示未命中</label><span class="scr-dim">排序：点击表头</span><button id="scrCsv" class="btn scr-mini" disabled>导出 CSV</button><span id="scrCsvStatus" class="scr-dim"></span></div>' +
            '<div class="scr-tablewrap"><table id="scrTable" class="scr-table"><thead><tr>' +
              '<th data-sort="code" title="点击排序">标的 code<span class="arr"></span></th>' +
              '<th data-sort="name" title="点击排序">名称 name<span class="arr"></span></th>' +
              '<th data-sort="exchange" title="点击排序">交易所<span class="arr"></span></th>' +
              '<th data-sort="a" title="点击按 A 值排序">A 值<span class="arr"></span></th>' +
              '<th data-sort="b" title="点击按 B 值排序">B 值<span class="arr"></span></th>' +
              '<th data-sort="status" title="点击按状态排序">状态<span class="arr"></span></th>' +
              "<th>evaluatedBar</th><th>matchedBar</th>" +
            "</tr></thead><tbody id=\"scrTbody\"></tbody></table></div>" +
            '<div id="scrIssuesWrap"></div>' +
            '<div id="scrLink" class="scr-link" hidden></div>' +
            '<div id="scrLog" class="scr-log" data-status="empty"></div>' +
          "</section>" +
        "</div>" +
      "</div>";
    S.dom = dock;
    S.pool = null; S.poolError = null; S.poolLoading = false; S.poolFallbackOffer = false; S.poolSelectionInit = false;
    S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.fallbackConfirmed = false;
    S.showConfigErr = false; S.configErrors = [];
    S.sort = { key: "code", dir: 1 };
    S.lastCsv = "";
    S.link = emptyLink(); S.pendingLoaded = null; S.overlayPending = null;   // keep cancelledOverlayKeys: pending late replies stay removable (G5-2)
    resetRunState();
    S.logic = "and";
    condState.A = initialCondForFields(["script:" + ScreenFields.UNICORN_SCRIPT_ID + "#SIG_UNI_BULL"]);
    condState.B = initialCondForFields([]);
    renderCondRow("A");
    renderCondRow("B");
    syncLogicUi();

    const q = (sel) => S.dom.querySelector(sel);
    q("#scrPoolRefresh").onclick = () => {
      if (!S.runner || S.poolLoading) return;
      loadPool(undefined);   // always refresh the default (listed-month) pool, never re-request the fallback pool
    };
    q("#scrTf").onchange = () => {
      try { localStorage.setItem(TF_STORE_KEY, currentTf()); } catch (_) {}
      renderCondRow("A");
      renderCondRow("B");
      onConfigChanged();
    };
    q("#scrLookback").addEventListener("input", () => onConfigChanged());
    q("#scrLookback").addEventListener("change", () => onConfigChanged());
    const logicSel = q("#scrLogic");
    if (logicSel) logicSel.onchange = () => { S.logic = logicSel.value === "or" ? "or" : "and"; onConfigChanged(); };
    q("#scrStart").onclick = () => startRun();
    q("#scrCancel").onclick = () => cancelRun();
    q("#scrRerun").onclick = () => startRun();
    q("#scrCsv").onclick = () => exportCsv();
    const showAll = q("#scrShowAll");
    if (showAll) showAll.onchange = () => { S.showAll = showAll.checked; renderTable(); };
    q("#scrTbody").addEventListener("click", (e) => {
      const tr = e.target && e.target.closest ? e.target.closest("tr[data-symbol]") : null;
      if (!tr) return;
      const row = S.rowBySymbol[tr.dataset.symbol];
      if (row) linkRow(row);
    });
    S.dom.querySelectorAll("th[data-sort]").forEach((th) => {
      th.onclick = () => {
        const k = th.dataset.sort;
        if (S.sort.key === k) S.sort.dir = -S.sort.dir; else { S.sort.key = k; S.sort.dir = 1; }
        renderTable();
      };
    });
    S.dom.querySelectorAll(".scr-cond").forEach((row) => {
      const which = row.dataset.cond;
      row.addEventListener("input", (e) => {
        const t = e.target;
        if (!t || !t.dataset || (t.dataset.k !== "value" && t.dataset.k !== "value2" && t.dataset.k !== "within")) return;
        syncCondFromDom(which);
        onConfigChanged();
      });
      row.addEventListener("change", (e) => {
        const t = e.target;
        const k = t && t.dataset ? t.dataset.k : null;
        if (!k) return;
        syncCondFromDom(which);
        if (k === "fields") {
          renderCondRow(which);
          syncLogicUi();
          onConfigChanged();
        } else {
          onConfigChanged();
        }
      });
    });
  }

  // ---- pool ----------------------------------------------------------------------------------
  async function loadPool(contractType) {
    const runner = S.runner;
    if (!runner) return;
    const gen = S.gen;
    S.poolLoading = true; S.poolError = null; S.poolFallbackOffer = false;
    renderPoolMeta(); renderPoolState(); updateButtons();
    try {
      const opts = {};
      if (typeof contractType === "string" && contractType) opts.contractType = contractType;
      const pool = await runner.loadPool(opts);
      if (gen !== S.gen || S.runner !== runner || !S.open) return;
      const prevCT = S.pool ? S.pool.contractType : null;
      S.pool = pool;
      S.poolBySymbol = {};
      (pool.instruments || []).forEach((i) => { S.poolBySymbol[i.symbol] = i; });
      if (!S.poolSelectionInit || prevCT !== pool.contractType) {
        S.selectedExchanges = new Set(EXCHANGES.filter((ex) => (pool.instruments || []).some((i) => i.exchange === ex)));
        S.poolSelectionInit = true;
      }
      if (pool.contractType !== "main_continuous" && pool.fallbackReason !== "month_list_unavailable") S.fallbackConfirmed = false;
      S.poolError = null; S.poolFallbackOffer = false;
      S.poolLoading = false;
      onConfigChanged();
      renderAll();
    } catch (e) {
      if (gen !== S.gen || S.runner !== runner || !S.open) return;
      S.poolLoading = false;
      S.pool = null; S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.poolSelectionInit = false;
      S.poolError = { code: (e && e.code) || "pool_fetch_failed", message: msgOf(e) };
      S.poolFallbackOffer = (e && e.code === "pool_unavailable");
      updateStale();
      renderAll();
    }
  }

  function renderPoolMeta() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrPoolMeta"); if (!el) return;
    if (S.poolLoading) { el.textContent = "池加载中…"; el.title = ""; return; }
    if (S.poolError) { el.textContent = "池不可用"; el.title = codedText(S.poolError); return; }
    if (!S.pool) { el.textContent = "池未加载"; el.title = ""; return; }
    const p = S.pool;
    const kind = p.contractType === "main_continuous" ? "主连回退池" : "月份合约池";
    el.textContent = kind + " · 池版本 " + shortHash(p.poolVersion || "") + (typeof p.asOf === "number" ? " · asOf " + fmtTime(p.asOf) : "") + " · " + ((p.instruments || []).length) + " 个标的";
    el.title = "poolVersion=" + (p.poolVersion || "") + " · contractType=" + p.contractType + " · fallbackReason=" + String(p.fallbackReason);
  }

  function renderPoolState() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrPoolBox"); if (!el) return;
    if (S.poolLoading) {
      el.innerHTML = '<div class="scr-dim">正在读取标的池（GET /api/screening/pool，只在打开抽屉/手动刷新时请求）…</div>';
      return;
    }
    if (S.poolError) {
      let html = '<div class="scr-poolerr" data-code="' + esc(S.poolError.code) + '">标的池读取失败（' + esc(S.poolError.code) + "）：" + esc(S.poolError.message) + "</div>";
      html += '<div class="scr-row">';
      if (S.poolFallbackOffer) html += '<button id="scrUseFallback" class="btn scr-mini">使用主连回退池</button>';
      html += '<button id="scrRetryPool" class="btn scr-mini">重试月份合约池</button></div>';
      el.innerHTML = html;
      const fb = el.querySelector("#scrUseFallback");
      if (fb) fb.onclick = () => loadPool("main_continuous");
      const rt = el.querySelector("#scrRetryPool");
      if (rt) rt.onclick = () => loadPool(undefined);
      return;
    }
    if (!S.pool) { el.innerHTML = ""; return; }
    const p = S.pool;
    if (p.contractType === "main_continuous" || p.fallbackReason === "month_list_unavailable") {
      el.innerHTML = '<div class="scr-fallback" data-fallback="1"><b>主连回退池</b>（fallbackReason: ' + esc(String(p.fallbackReason)) + "）：月份清单不可用，本池只含主连序列，不含月份合约。<label><input type=\"checkbox\" id=\"scrConfirmFallback\"" + (S.fallbackConfirmed ? " checked" : "") + "> 我已知晓并使用主连回退池</label></div>";
      const cb = el.querySelector("#scrConfirmFallback");
      if (cb) cb.onchange = () => { S.fallbackConfirmed = cb.checked; onConfigChanged(); };
    } else {
      el.innerHTML = '<div class="scr-dim">当前为 SINA 当前挂牌月份合约池。</div>';
    }
  }

  function renderNotice() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrNotice"); if (!el) return;
    el.innerHTML = "";
    el.hidden = true;
  }

  function renderExchanges() {
    if (!S.dom) return;
    const wrap = S.dom.querySelector("#scrExList"); if (!wrap) return;
    if (!S.pool) { wrap.innerHTML = ""; return; }
    const counts = {};
    EXCHANGES.forEach((ex) => { counts[ex] = 0; });
    (S.pool.instruments || []).forEach((i) => { if (counts[i.exchange] !== undefined) counts[i.exchange]++; });
    let html = '<div class="scr-exhead"><label><input type="checkbox" id="scrExAll"> 全选</label><span class="scr-dim" id="scrExAllState"></span></div><div class="scr-exgrid">';
    for (let i = 0; i < EXCHANGES.length; i++) {
      const ex = EXCHANGES[i];
      const checked = S.selectedExchanges.has(ex);
      html += '<label class="scr-exrow' + (counts[ex] === 0 ? " zero" : "") + '"><input type="checkbox" data-ex="' + ex + '"' + (checked ? " checked" : "") + "><span class=\"nm\">" + esc(EX_NAMES[ex] + " " + ex) + '</span><span class="cnt">' + counts[ex] + " 个</span></label>";
    }
    html += "</div>";
    wrap.innerHTML = html;
    const all = wrap.querySelector("#scrExAll");
    const checkedCount = EXCHANGES.filter((e) => S.selectedExchanges.has(e)).length;
    all.checked = checkedCount === EXCHANGES.length;
    all.indeterminate = checkedCount > 0 && checkedCount < EXCHANGES.length;
    const st = wrap.querySelector("#scrExAllState");
    if (st) st.textContent = checkedCount === 0 ? "未选" : checkedCount === EXCHANGES.length ? "全选" : "部分（" + checkedCount + "/6）";
    all.addEventListener("change", () => {
      if (all.checked) EXCHANGES.forEach((e) => S.selectedExchanges.add(e)); else S.selectedExchanges.clear();
      renderExchanges();
      onConfigChanged();
    });
    wrap.querySelectorAll("input[data-ex]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) S.selectedExchanges.add(cb.dataset.ex); else S.selectedExchanges.delete(cb.dataset.ex);
        renderExchanges();
        onConfigChanged();
      });
    });
  }

  function updateExSummary() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrExSummary"); if (!el) return;
    const sel = currentExchanges();
    el.textContent = !S.pool ? "（池加载后显示）" : (sel.length ? "已选 " + sel.length + " / 6 个交易所" : "未选交易所");
  }

  function updateTargetCount() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrTargetCount"); if (!el) return;
    if (!S.pool) { el.textContent = ""; el.dataset.targets = ""; return; }
    let n = 0;
    try { n = ScreenRunner.expandTargets(S.pool, currentExchanges()).length; } catch (_) { n = 0; }
    el.textContent = "目标 " + n + " 个";
    el.dataset.targets = String(n);
  }

  // ---- run lifecycle -------------------------------------------------------------------------
  function resetRunState() {
    if (S.elapsedTimer) { clearInterval(S.elapsedTimer); S.elapsedTimer = null; }
    S.running = false; S.handle = null; S.runId = null;
    S.rows = []; S.rowBySymbol = {}; S.terminal = null;
    S.progress = { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 };
    S.counts = S.progress;
    S.logState = null;
    S.stale = { stale: false, changed: [], reason: "no_snapshot" };
    S.statusInfo = { kind: "idle", text: "" };
    S.lastCsv = "";
    S.configErrors = [];
  }

  function showConfigErrors(errors) {
    S.configErrors = errors || [];
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrConfigErr"); if (!el) return;
    if (!S.configErrors.length) { el.hidden = true; el.textContent = ""; el.dataset.count = "0"; return; }
    el.hidden = false; el.dataset.count = String(S.configErrors.length);
    el.textContent = S.configErrors.join("\n");
  }

  function onConfigChanged() {
    if (!S.open || !S.dom) return;
    updateExSummary();
    updateTargetCount();
    if (S.showConfigErr) { const cfg = buildConfig(); showConfigErrors(cfg.errors); }
    updateStale();
    updateButtons();
  }

  function updateButtons() {
    if (!S.open || !S.dom) return;
    const ready = !!(S.runner && S.executor && S.pool && !S.engineError && !S.poolLoading);
    const q = (id) => S.dom.querySelector("#" + id);
    const start = q("scrStart"); if (start) start.disabled = !ready || S.running || S.starting;
    const cancel = q("scrCancel"); if (cancel) cancel.disabled = !(S.running && S.handle);
    const rerun = q("scrRerun"); if (rerun) rerun.disabled = !ready || S.running || S.starting || !S.terminal;
    const csv = q("scrCsv"); if (csv) csv.disabled = !(S.terminal && S.terminal.result);
    const poolRef = q("scrPoolRefresh"); if (poolRef) poolRef.disabled = !(S.runner && !S.poolLoading);
    const staleB = q("scrStaleRerun"); if (staleB) staleB.disabled = !ready || S.running || S.starting;
  }

  async function startRun() {
    if (!S.open || !S.runner || !S.pool || !S.executor || S.running || S.starting) return;
    const runner = S.runner;
    const gen = S.gen;
    S.starting = true;             // G5 non-blocking: guard the await /api/own-scripts window against double clicks
    updateButtons();
    try {
    S.showConfigErr = true;
    const cfg = buildConfig();
    showConfigErrors(cfg.errors);
    if (cfg.errors.length) { renderProgress(); updateButtons(); return; }

    let scriptConfigs = cfg.scriptConfigs || [];
    let sources = null;
    if (cfg.usesScript) {
      renderProgress("正在读取脚本副本并校验 sha256…");
      sources = {};
      for (const sc of cfg.scriptConfigs) {
        let sf = null;
        for (const c of cfg.conditions) {
          for (const f of ScreenContract.conditionFields(c)) {
            if (isScriptField(f) && ScreenContract.scriptFieldParts(f).scriptId === sc.scriptId) { sf = f; break; }
          }
          if (sf) break;
        }
        const def = sf ? fieldDef(sf) : null;
        if (!def) { showConfigErrors(["脚本字段不可用：缺少 " + sc.scriptId]); renderProgress(); updateButtons(); return; }
        let cur;
        try { cur = await loadScriptSource(def.scriptHash); }
        catch (e) {
          if (gen !== S.gen || S.runner !== runner || !S.open) return;
          showConfigErrors(["脚本字段不可用：" + codedText(e)]);
          renderProgress(); updateButtons();
          return;
        }
        if (gen !== S.gen || S.runner !== runner || !S.open) return;
        if (cur.hash !== def.scriptHash) {
          showConfigErrors(["脚本副本 sha256 " + cur.hash + " 与字段目录 scriptHash " + def.scriptHash + " 不一致：拒绝运行，无法保证逐值复现"]);
          renderProgress(); updateButtons();
          return;
        }
        sources[sc.scriptId] = cur.source;
      }
    }
    if (S.pool.contractType === "main_continuous" || S.pool.fallbackReason === "month_list_unavailable") {
      if (S.fallbackConfirmed !== true) {
        showConfigErrors(["当前为主连回退池（fallbackReason: month_list_unavailable）：请先勾选“我已知晓并使用主连回退池”确认后再开始筛选"]);
        renderPoolState(); updateButtons();
        return;
      }
    }

    // Clear the previous view and screening overlay (never user indicators); start from a clean run id.
    removeOverlayNow(false);
    S.link = emptyLink();
    resetRunState();
    S.showConfigErr = false;
    showConfigErrors([]);
    S.running = true;
    S.runId = null;
    S.startedAt = Date.now();
    const startedAt = S.startedAt;
    const dataCutoff = startedAt;
    let handle;
    try {
      handle = runner.startRun({
        pool: S.pool,
        exchanges: cfg.exchanges,
        timeframe: cfg.timeframe,
        lookback: cfg.lookback,
        conditions: cfg.conditions,
        logic: cfg.logic,
        scriptConfigs: scriptConfigs,
        sources: sources,
        startedAt: startedAt,
        dataCutoff: dataCutoff,
        confirmFallback: S.fallbackConfirmed === true,
      });
    } catch (e) {
      S.running = false;
      S.showConfigErr = true;
      showConfigErrors(["启动失败：" + codedText(e)]);
      renderAll();
      return;
    }
    S.handle = handle;
    S.runId = handle.runId;
    let total = 0;
    try { total = ScreenRunner.expandTargets(S.pool, cfg.exchanges).length; } catch (_) {}
    S.progress = { total: total, processed: 0, succeeded: 0, skipped: 0, failed: 0 };
    S.counts = S.progress;
    if (S.elapsedTimer) clearInterval(S.elapsedTimer);
    S.elapsedTimer = setInterval(() => { if (S.running && S.open) renderProgress(); }, 250);
    handle.log.then((ls) => {
      if (!S.open || S.runId !== handle.runId) return;
      S.logState = ls;
      renderLog();
    });
    handle.done.then((res) => {
      if (!S.open || S.runId !== handle.runId) return;
      if (S.running && !S.terminal) {
        applyTerminal({ kind: res.status, result: res, snapshot: res.snapshot, counts: res.counts,
          error: null, issue: null, reason: res.status === "cancelled" ? "cancelled" : null,
          remaining: res.status === "cancelled" ? Math.max(0, (res.counts.total || 0) - (res.counts.processed || 0)) : null });
      }
    });
    renderAll();
    } finally {
      S.starting = false;
      if (S.open && S.dom) updateButtons();
    }
  }

  function cancelRun() {
    if (!S.handle || !S.running) return;
    try { S.handle.cancel("user"); } catch (_) {}
  }

  function onRunnerEvent(ev) {
    if (!S.open || !ev || !S.runId || ev.runId !== S.runId) return;
    switch (ev.type) {
      case "run.started":
        break;
      case "symbol.done":
      case "symbol.issue": {
        if (ev.result && ev.result.symbol) {
          const row = clone(ev.result);
          S.rowBySymbol[row.symbol] = row;
          rebuildRows();
        }
        if (ev.counts) { S.progress = clone(ev.counts); S.counts = S.progress; }
        renderProgress(); renderStatus(); renderTable(); renderIssues(); renderLog(); updateButtons();
        break;
      }
      case "run.progress":
        if (ev.counts) { S.progress = clone(ev.counts); S.counts = S.progress; }
        renderProgress(); renderStatus();
        break;
      case "run.done":
        applyTerminal({ kind: "done", result: ev.result, snapshot: ev.snapshot, counts: ev.counts });
        break;
      case "run.error":
        applyTerminal({ kind: "error", result: ev.result, snapshot: ev.snapshot, counts: ev.counts, error: ev.error, issue: ev.issue });
        break;
      case "run.cancelled":
        applyTerminal({ kind: "cancelled", result: ev.result, snapshot: ev.snapshot, counts: ev.counts, reason: ev.reason, remaining: ev.remaining });
        break;
      default:
        break;
    }
  }

  function rebuildRows() {
    const syms = Object.keys(S.rowBySymbol);
    syms.sort();
    S.rows = syms.map((k) => S.rowBySymbol[k]);
  }

  function applyTerminal(info) {
    if (!S.open || !S.dom) return;
    if (S.elapsedTimer) { clearInterval(S.elapsedTimer); S.elapsedTimer = null; }
    S.running = false;
    S.handle = null;
    const result = clone(info.result || {});
    const snapshot = clone(info.snapshot || result.snapshot || {});
    const counts = clone(info.counts || result.counts || { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 });
    S.terminal = {
      kind: info.kind || result.status || "done",
      result: result,
      snapshot: snapshot,
      counts: counts,
      error: info.error ? clone(info.error) : null,
      issue: info.issue ? clone(info.issue) : null,
      reason: info.reason || null,
      remaining: typeof info.remaining === "number" ? info.remaining : null,
    };
    S.rows = (result.results || []).map((r) => clone(r));
    S.rowBySymbol = {};
    S.rows.forEach((r) => { if (r && r.symbol) S.rowBySymbol[r.symbol] = r; });
    S.progress = clone(counts);
    S.counts = S.progress;
    S.showConfigErr = false;
    showConfigErrors([]);
    updateStale();
    renderAll();
  }

  // ---- rendering: progress / status ----------------------------------------------------------
  function renderProgress(noteOverride) {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrProgress"); if (!el) return;
    if (typeof noteOverride === "string") {
      el.dataset.running = "0";
      el.innerHTML = '<div class="scr-dim">' + esc(noteOverride) + "</div>";
      return;
    }
    if (S.engineError) {
      el.dataset.running = "0"; el.dataset.state = "engine_error";
      el.innerHTML = '<div class="scr-err" id="scrEngineErr">筛选引擎加载失败：' + esc(S.engineError) + "（不会假装成功；关闭抽屉后重开可重试）</div>";
      return;
    }
    if (!S.runner && S.engineState !== "ready") {
      el.dataset.running = "0"; el.dataset.state = "loading";
      el.innerHTML = '<div class="scr-dim" id="scrEngineMsg">' + esc(S.engineMessage || "正在按需加载筛选引擎与 Vela bundle（SHA-256 校验）…") + "</div>";
      return;
    }
    let running = false, pct = 0, text = "";
    const c = S.progress || { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 };
    if (S.running) {
      running = true;
      pct = c.total ? Math.round((c.processed / c.total) * 100) : 0;
      const elapsed = ((Date.now() - S.startedAt) / 1000).toFixed(1);
      text = "正在筛选：已处理 " + c.processed + " / " + c.total + " · 成功 " + c.succeeded + " · 跳过 " + c.skipped + " · 失败 " + c.failed + " · 已用 " + elapsed + " s";
    } else if (S.terminal) {
      const t = S.terminal, snap = t.snapshot || {};
      pct = c.total ? Math.round((c.processed / c.total) * 100) : 0;
      let dur = "—";
      if (typeof snap.startedAt === "number" && typeof snap.endedAt === "number") dur = ((snap.endedAt - snap.startedAt) / 1000).toFixed(2) + " s";
      let head = t.kind === "done" ? "完成" : t.kind === "error" ? "运行错误" : "已取消";
      if (t.kind === "cancelled") head += "（原因：" + (t.reason || "cancelled") + "）";
      text = head + "：已处理 " + c.processed + " / " + c.total + " · 成功 " + c.succeeded + " · 跳过 " + c.skipped + " · 失败 " + c.failed + " · 耗时 " + dur;
    } else {
      text = "未运行（选择条件后点击“开始筛选”）";
    }
    el.dataset.running = running ? "1" : "0";
    el.dataset.state = S.running ? "running" : S.terminal ? "terminal" : "idle";
    el.dataset.processed = String(c.processed || 0);
    el.dataset.total = String(c.total || 0);
    el.dataset.succeeded = String(c.succeeded || 0);
    el.dataset.skipped = String(c.skipped || 0);
    el.dataset.failed = String(c.failed || 0);
    el.innerHTML = '<div class="scr-ptext">' + esc(text) + '</div><div class="bar"><i style="width:' + pct + '%"></i></div>';
  }

  function deriveStatus() {
    if (S.running) return { kind: "running", text: "正在筛选…" };
    if (!S.terminal) return { kind: "idle", text: "" };
    const t = S.terminal;
    const c = t.counts || {};
    const rows = (t.result && t.result.results) || [];
    const matched = rows.filter((r) => r.status === "ok" && r.matched === true).length;
    const total = c.total || 0, succeeded = c.succeeded || 0, skipped = c.skipped || 0, failed = c.failed || 0, processed = c.processed || 0;
    if (t.kind === "cancelled") {
      const rem = t.remaining !== null ? t.remaining : Math.max(0, total - processed);
      return { kind: "cancelled", text: "已取消（" + (t.reason || "cancelled") + "）：已处理 " + processed + "/" + total + "，成功 " + succeeded + "，跳过 " + skipped + "，失败 " + failed + "，剩余 " + rem + " 个未处理。" };
    }
    if (t.kind === "error") {
      const code = t.error && t.error.code ? t.error.code : (t.issue && t.issue.code) || "error";
      if (code === "all_failed") {
        const by = (t.error && t.error.byCode) || {};
        const detail = Object.keys(by).map((k) => k + "×" + by[k]).join(", ");
        return { kind: "all_failed", text: "全部失败：" + failed + "/" + total + " 个标的失败" + (detail ? "（" + detail + "）" : "") + ((t.error && t.error.message) ? "：" + t.error.message : "") };
      }
      const msg = (t.error && t.error.message) || (t.issue && t.issue.message) || "未知错误";
      return { kind: "run_error", text: "运行错误（" + code + "）：" + msg };
    }
    if (total === 0) return { kind: "no_targets", text: "空结果：所选交易所范围内无标的（0 个目标，未发 bars 请求）。" };
    if (failed > 0) return { kind: "partial_failure", text: "部分失败：共 " + total + " 个目标，成功 " + succeeded + "，跳过 " + skipped + "，失败 " + failed + "，命中 " + matched + "。" };
    if (skipped === total) return { kind: "insufficient_all", text: "数据不足：全部 " + total + " 个标的可用闭合 bar 不足（insufficient_bars），未评估条件。" };
    if (skipped > 0) return { kind: "insufficient_partial", text: "数据不足（部分）：成功 " + succeeded + "，数据不足 " + skipped + "，命中 " + matched + "（共 " + total + "）。" };
    if (matched === 0) return { kind: "no_match", text: "空结果（无命中）：扫描 " + total + " 个标的，成功 " + succeeded + "，均未满足全部条件。" };
    return { kind: "done_matched", text: "扫描完成：命中 " + matched + " / " + total + "（成功 " + succeeded + "，跳过 " + skipped + "，失败 " + failed + "）。" };
  }

  function renderStatus() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrStatusMsg"); if (!el) return;
    const info = deriveStatus();
    S.statusInfo = info;
    el.dataset.kind = info.kind;
    el.textContent = info.text;
    el.hidden = !info.text;
  }

  // ---- rendering: table / issues -------------------------------------------------------------
  function rowMeta(row) {
    const inst = row && S.poolBySymbol ? S.poolBySymbol[row.symbol] : null;
    return {
      code: inst ? inst.code : (row ? row.symbol : ""),
      name: inst ? inst.name : "",
      exchange: inst ? inst.exchange : "",
    };
  }
  function rowState(row) {
    if (row.status === "ok") return row.matched === true ? "matched" : "not_matched";
    const codes = (row.issues || []).map((i) => i.code);
    if (codes.length && codes.every((c) => c === "insufficient_bars")) return "insufficient";
    return "failed";
  }
  function rowStateText(row) {
    if (row.status === "ok") return row.matched === true ? "命中" : "未命中";
    const codes = (row.issues || []).map((i) => i.code);
    if (codes.length && codes.every((c) => c === "insufficient_bars")) return "数据不足（insufficient_bars）";
    const condIssue = (row.conditions || []).some((c) => c && c.status === "issue");
    return (condIssue ? "条件问题" : "失败") + "（" + (codes.join(",") || "issue") + "）";
  }
  function condCell(c, which) {
    if (!c) return '<td class="num" data-cond="' + which + '" data-empty="1"><span class="scr-dim">—</span></td>';
    if (Array.isArray(c.fields)) {
      const matches = Array.isArray(c.matches) ? c.matches : [];
      const short = (fid) => { const p = ScreenContract.scriptFieldParts(fid); return p ? p.outputKey.replace(/^SIG_/, "") : fid; };
      const names = matches.map((m) => short(m.field));
      const vtxt = c.status === "matched" ? "✓ " + names.join(" + ") : c.status === "issue" ? "⚠" : "—";
      const cls = c.status === "matched" ? "st-matched" : c.status === "not_matched" ? "st-not_matched" : "st-issue";
      const title = c.fields.map((f) => { const d = fieldDef(f); return d && d.displayName ? d.displayName : f; }).join(" | ")
        + (matches.length ? " · matched: " + matches.map((m) => m.field + "@" + (m.matchedBar ? m.matchedBar.time : "?")).join(", ") : "")
        + (c.issue ? " · " + c.issue.code + ": " + c.issue.message : "");
      return '<td class="num" data-cond="' + which + '" data-field="' + esc(c.fields.join("|")) + '" data-status="' + esc(c.status || "") +
        '" data-value="' + esc(c.value === null || c.value === undefined ? "" : String(c.value)) + '" data-issue="' + esc(c.issue ? c.issue.code : "") +
        '" title="' + esc(title) + '"><span class="' + cls + '">' + esc(vtxt) + "</span></td>";
    }
    const v = c.value;
    const vtxt = v === null || v === undefined ? "—" : String(v);
    const mark = c.status === "matched" ? "✓" : c.status === "not_matched" ? "✗" : "⚠";
    const cls = c.status === "matched" ? "st-matched" : c.status === "not_matched" ? "st-not_matched" : "st-issue";
    const title = c.field + (c.issue ? " · " + c.issue.code + ": " + c.issue.message : "");
    return '<td class="num" data-cond="' + which + '" data-field="' + esc(c.field) + '" data-status="' + esc(c.status || "") +
      '" data-value="' + esc(v === null || v === undefined ? "" : String(v)) + '" data-issue="' + esc(c.issue ? c.issue.code : "") +
      '" title="' + esc(title) + '"><span class="' + cls + '">' + esc(vtxt) + " " + mark + "</span></td>";
  }
  function sortVal(row, key) {
    const m = rowMeta(row);
    if (key === "code") return m.code;
    if (key === "name") return m.name;
    if (key === "exchange") return m.exchange;
    if (key === "status") {
      if (row.status === "ok") return row.matched === true ? 0 : 1;
      const codes = (row.issues || []).map((i) => i.code);
      return (codes.length && codes.every((c) => c === "insufficient_bars")) ? 2 : 3;
    }
    if (key === "a" || key === "b") {
      const c = (row.conditions || [])[key === "a" ? 0 : 1];
      if (c && typeof c.value === "number" && Number.isFinite(c.value)) return c.value;
      return null;
    }
    return row.symbol;
  }
  function sortRows(rows) {
    const key = S.sort.key, dir = S.sort.dir;
    return rows.slice().sort((x, y) => {
      const a = sortVal(x, key), b = sortVal(y, key);
      let d;
      if (typeof a === "number" || typeof b === "number" || a === null || b === null) {
        const an = a === null || a === undefined ? null : Number(a);
        const bn = b === null || b === undefined ? null : Number(b);
        if (an === null && bn === null) d = 0;
        else if (an === null) return 1;
        else if (bn === null) return -1;
        else d = an < bn ? -1 : an > bn ? 1 : 0;
      } else {
        const as = String(a), bs = String(b);
        d = as < bs ? -1 : as > bs ? 1 : 0;
      }
      if (d === 0) { const ax = x.symbol, bx = y.symbol; d = ax < bx ? -1 : ax > bx ? 1 : 0; }
      return d * dir;
    });
  }

  function visibleRows(rows) {
    const source = rows || [];
    return S.showAll ? source.slice() : source.filter((r) => rowState(r) !== "not_matched");
  }

  function renderTable() {
    if (!S.open || !S.dom) return;
    const tb = S.dom.querySelector("#scrTbody"); if (!tb) return;
    S.dom.querySelectorAll("th[data-sort]").forEach((th) => {
      const arr = th.querySelector(".arr");
      if (arr) arr.textContent = th.dataset.sort === S.sort.key ? (S.sort.dir > 0 ? "▲" : "▼") : "";
    });
    const rows = sortRows(visibleRows(S.rows || []));
    if (!rows.length) {
      const msg = S.running ? "等待结果…" : S.terminal ? (S.showAll ? "无结果行" : "没有命中，也没有异常") : "尚未运行";
      tb.innerHTML = '<tr class="scr-emptyrow"><td colspan="8">' + esc(msg) + "</td></tr>";
      return;
    }
    const html = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const m = rowMeta(row);
      const conds = row.conditions || [];
      const eb = conds.map((c) => c && c.evaluatedBar).find(Boolean) || null;
      const mbs = [];
      const mbJson = [];
      for (let k = 0; k < conds.length; k++) {
        const c = conds[k];
        if (c && Array.isArray(c.fields) && Array.isArray(c.matches)) {
          for (const m of c.matches) {
            if (!m.matchedBar) continue;
            const short = ScreenContract.scriptFieldParts(m.field).outputKey.replace(/^SIG_/, "");
            mbs.push((k === 0 ? "A" : k === 1 ? "B" : String(k)) + " " + short + ": " + fmtBar(m.matchedBar));
            mbJson.push({ which: k === 0 ? "A" : k === 1 ? "B" : String(k), field: m.field, time: m.matchedBar.time, close: m.matchedBar.close });
          }
        } else if (c && c.matchedBar) {
          mbs.push((k === 0 ? "A" : k === 1 ? "B" : String(k)) + ": " + fmtBar(c.matchedBar));
          mbJson.push({ which: k === 0 ? "A" : k === 1 ? "B" : String(k), field: c.field, time: c.matchedBar.time, close: c.matchedBar.close });
        }
      }
      const stateTxt = rowStateText(row);
      const sv = rowState(row);
      const trClass = S.link && S.link.symbol === row.symbol && S.link.tf ? "selected" : "";
      html.push(
        '<tr data-symbol="' + esc(row.symbol) + '" data-status="' + esc(row.status || "") + '" data-state="' + esc(sv) +
        '" data-matched="' + (row.matched === true ? "1" : row.matched === false ? "0" : "") + '"' + (trClass ? ' class="' + trClass + '"' : "") + ' title="' + esc(row.symbol) + '">' +
          "<td>" + esc(m.code) + "</td>" +
          "<td>" + esc(m.name) + "</td>" +
          "<td>" + esc(m.exchange) + "</td>" +
          condCell(conds[0], "A") +
          condCell(conds[1], "B") +
          '<td data-state="' + esc(sv) + '">' + esc(stateTxt) + "</td>" +
          '<td data-eval-time="' + (eb ? esc(String(eb.time)) : "") + '" data-eval-close="' + (eb ? esc(String(eb.close)) : "") + '">' + esc(eb ? fmtBar(eb) : "—") + "</td>" +
          '<td data-matchedbars="' + esc(JSON.stringify(mbJson)) + '">' + (mbs.length ? esc(mbs.join("; ")) : "—") + "</td>" +
        "</tr>"
      );
    }
    tb.innerHTML = html.join("");
  }

  function renderIssues() {
    if (!S.open || !S.dom) return;
    const wrap = S.dom.querySelector("#scrIssuesWrap"); if (!wrap) return;
    if (!S.terminal) { wrap.innerHTML = ""; return; }
    const rows = (S.terminal.result && S.terminal.result.results) || [];
    const failed = [], skipped = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.status !== "issue") continue;
      const codes = (row.issues || []).map((x) => x.code);
      const allIns = codes.length > 0 && codes.every((c) => c === "insufficient_bars");
      if (allIns) skipped.push(row); else failed.push(row);
    }
    if (!failed.length && !skipped.length) { wrap.innerHTML = '<div class="scr-issues" id="scrIssues" hidden></div>'; return; }
    let html = '<div class="scr-issues" id="scrIssues">';
    const line = (row, cls, kind) => {
      const m = rowMeta(row);
      const txt = (row.issues || []).map((i) => i.code + ": " + i.message).join("；");
      return '<div class="it ' + cls + '" data-symbol="' + esc(row.symbol) + '" data-kind="' + kind + '"><b>' + esc(row.symbol + " (" + m.code + " · " + m.exchange + ")") + "</b>：" + esc(txt) + "</div>";
    };
    if (failed.length) {
      html += '<div class="scr-dim"><b>失败明细（' + failed.length + "）</b></div>";
      failed.forEach((row) => { html += line(row, "failed", "failed"); });
    }
    if (skipped.length) {
      html += '<div class="scr-dim"><b>数据不足（' + skipped.length + "）</b></div>";
      skipped.forEach((row) => { html += line(row, "skipped", "skipped"); });
    }
    html += "</div>";
    wrap.innerHTML = html;
  }

  // ---- rendering: stale / log ----------------------------------------------------------------
  function updateStale() {
    if (!S.dom || !S.runner || !S.terminal) {
      S.stale = { stale: false, changed: [], reason: S.terminal ? null : "no_snapshot" };
      renderStale();
      return;
    }
    let res = null;
    try {
      const cfg = buildConfig();
      res = S.runner.checkStale({
        timeframe: cfg.timeframe,
        lookback: cfg.lookback,
        exchanges: cfg.exchanges,
        conditions: cfg.conditions,
        logic: cfg.logic,
        pool: S.pool || undefined,
        scriptConfigs: cfg.scriptConfigs,
      });
    } catch (_) { res = null; }
    S.stale = res || { stale: false, changed: [], reason: null };
    renderStale();
  }

  function renderStale() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrStale"); if (!el) return;
    const st = S.stale || {};
    const changed = Array.isArray(st.changed) ? st.changed : [];
    if (st.stale && S.terminal) {
      el.hidden = false; el.dataset.stale = "1"; el.dataset.changed = changed.join(",");
      el.innerHTML = "<span>配置已变更，结果相对当前配置已过期（stale：" + esc(changed.join(", ")) + "）。不会自动重跑。</span>" +
        '<button id="scrStaleRerun" class="btn scr-mini"' + (S.running ? " disabled" : "") + ">重新筛选</button>";
      const b = el.querySelector("#scrStaleRerun");
      if (b) b.onclick = () => startRun();
    } else {
      el.hidden = true; el.dataset.stale = "0"; el.dataset.changed = ""; el.textContent = "";
    }
  }

  function renderLog() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrLog"); if (!el) return;
    let status = "empty", text = "";
    if (S.running) {
      status = "pending"; text = "前向记录：运行完成后提交（POST /api/screening/log，按 runId 幂等）。";
    } else if (!S.terminal) {
      status = "empty"; text = "前向记录：空（尚未运行；完成后自动提交 run 记录与触发行）。";
    } else if (S.terminal.kind !== "done") {
      const ls = S.logState;
      status = "skipped";
      text = "前向记录：未提交（" + ((ls && ls.reason) || (S.terminal.kind === "cancelled" ? "run_cancelled" : "run_error")) + "）。";
    } else if (!S.logState) {
      status = "pending"; text = "前向记录：待提交（pending）…";
    } else {
      const ls = S.logState;
      status = ls.status || "pending";
      if (status === "ok") text = "前向记录已提交（HTTP " + (ls.httpStatus || 200) + "，runId " + (ls.runId || S.runId || "") + "）。";
      else if (status === "failed") text = "前向记录提交失败：" + (ls.error || "unknown") + (ls.httpStatus ? "（HTTP " + ls.httpStatus + "）" : "") + (ls.reason === "payload_error" ? "（payload_error）" : "") + "；不阻塞筛选结果。";
      else if (status === "skipped") text = "前向记录未提交（跳过：" + (ls.reason || "") + "）。";
      else text = "前向记录：待提交（pending）…";
    }
    el.dataset.status = status;
    el.textContent = text;
  }

  // ---- rendering: numeric/table/status refresh ------------------------------------------------
  function renderAll() {
    if (!S.open || !S.dom) return;
    renderPoolMeta();
    renderPoolState();
    renderExchanges();
    renderNotice();
    renderProgress();
    renderStatus();
    renderTable();
    renderIssues();
    renderStale();
    renderLink();
    renderLog();
    updateExSummary();
    updateTargetCount();
    updateButtons();
  }

  // ---- CSV -----------------------------------------------------------------------------------
  function csvEscape(v) {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function buildCsvFromResult(result, includeUnmatched) {
    if (!result) return "";
    const snap = result.snapshot || {};
    const head = ["runId", "symbol", "code", "name", "exchange", "status", "matched",
      "a_field", "a_status", "a_value", "a_matchedBar_time", "a_matchedBar_close",
      "b_field", "b_status", "b_value", "b_matchedBar_time", "b_matchedBar_close",
      "evaluatedBar_time", "evaluatedBar_close", "issue_codes", "issues",
      "timeframe", "lookback", "poolVersion", "poolAsOf", "dataCutoff", "engineVersion", "scriptHash", "parametersHash"];
    const lines = [head.join(",")];
    const rows = includeUnmatched === false ? visibleRows(result.results || []) : (result.results || []);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const m = rowMeta(row);
      const conds = row.conditions || [];
      const a = conds[0] || null, b = conds[1] || null;
      const eb = conds.map((c) => c && c.evaluatedBar).find(Boolean) || null;
      const sc = (snap.scriptConfigs && snap.scriptConfigs[0]) || {};
      const issues = row.issues || [];
      const vals = [
        result.runId || "", row.symbol || "", m.code, m.name, m.exchange, row.status || "",
        row.matched === true ? "true" : row.matched === false ? "false" : "",
        a ? a.field : "", a ? a.status : "", a && a.value !== null && a.value !== undefined ? a.value : "",
        a && a.matchedBar ? a.matchedBar.time : "", a && a.matchedBar ? a.matchedBar.close : "",
        b ? b.field : "", b ? b.status : "", b && b.value !== null && b.value !== undefined ? b.value : "",
        b && b.matchedBar ? b.matchedBar.time : "", b && b.matchedBar ? b.matchedBar.close : "",
        eb ? eb.time : "", eb ? eb.close : "",
        issues.map((x) => x.code).join("|"), issues.map((x) => x.code + ":" + x.message).join(" | "),
        snap.timeframe || "", snap.lookback === undefined ? "" : snap.lookback, snap.poolVersion || "",
        snap.poolAsOf === undefined ? "" : snap.poolAsOf, snap.dataCutoff === undefined ? "" : snap.dataCutoff,
        snap.engineVersion || "", sc.scriptHash || "", sc.parametersHash || "",
      ];
      lines.push(vals.map(csvEscape).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  function exportCsv() {
    if (!S.open || !S.dom || !S.terminal || !S.terminal.result) return;
    const csv = buildCsvFromResult(S.terminal.result, S.showAll === true);
    S.lastCsv = csv;
    let ok = true;
    try {
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = (S.terminal.result.runId || "screening") + "_results.csv";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
    } catch (_) { ok = false; }
    const el = S.dom.querySelector("#scrCsvStatus");
    const csvRowCount = S.showAll ? (S.terminal.result.results || []).length : visibleRows(S.terminal.result.results || []).length;
    if (el) el.textContent = "已生成 CSV（" + csvRowCount + " 行）" + (ok ? "" : "（下载触发失败，内容已生成）");
    renderTable();
  }

  // ---- chart linkage & overlay ----------------------------------------------------------------
  function renderLink() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrLink"); if (!el) return;
    const l = S.link;
    if (!l || (!l.symbol && !l.error && !l.status)) {
      el.hidden = true; el.innerHTML = ""; el.dataset.status = "";
      return;
    }
    el.hidden = false;
    el.dataset.status = l.status || "";
    el.dataset.symbol = l.symbol || "";
    el.dataset.tf = l.tf || "";
    el.dataset.overlayId = l.overlayId || "";
    el.dataset.mismatch = l.mismatch ? "1" : "0";
    if (l.expected && l.expected.scriptHash) el.dataset.scriptHash = l.expected.scriptHash; else delete el.dataset.scriptHash;
    if (l.expected && l.expected.parametersHash) el.dataset.parametersHash = l.expected.parametersHash; else delete el.dataset.parametersHash;
    if (l.actual && l.actual.scriptHash) el.dataset.actualScriptHash = l.actual.scriptHash; else delete el.dataset.actualScriptHash;
    const parts = [];
    if (l.symbol) parts.push("图表：" + esc(l.symbol) + " · " + esc(l.tf || ""));
    if (l.status === "switching") parts.push("切换中…");
    if (l.note) parts.push(esc(l.note));
    if (l.title) parts.push("脚本：" + esc(l.title));
    if (l.overlayId) parts.push("overlay " + esc(l.overlayId));
    if (l.expected && l.expected.scriptHash) parts.push("scriptHash " + esc(shortHash(l.expected.scriptHash)) + " · parametersHash " + esc(shortHash(l.expected.parametersHash)) + " · 参数 " + esc(shortParams(l.expected.parameters)));
    let html = "<div>" + parts.join(" · ") + "</div>";
    if (l.warning) html += '<div class="warn" data-warn="1">' + esc(l.warning) + "</div>";
    if (l.error) html += '<div class="err" data-err="1">' + esc(l.error) + "</div>";
    el.innerHTML = html;
  }

  function postOverlayRemove(id) {
    if (!id) return;
    try {
      const w = window.HubScreenHost && window.HubScreenHost.frameWindow();
      if (w) w.postMessage({ cmd: "pine:remove", id: id }, location.origin);
    } catch (_) {}
  }

  function rememberCancelledOverlayKey(key) {
    if (!key) return;
    S.cancelledOverlayKeys.add(key);
    // bounded set: old keys that never got a reply can never match a later pine:add (keys are seq-unique)
    while (S.cancelledOverlayKeys.size > 64) S.cancelledOverlayKeys.delete(S.cancelledOverlayKeys.values().next().value);
  }

  function removeOverlayNow(keepLinkState) {
    if (S.overlayPending) {
      const p = S.overlayPending;
      if (p.timer) clearTimeout(p.timer);
      rememberCancelledOverlayKey(p.key);
      S.overlayPending = null;
    }
    const id = S.link && S.link.overlayId;
    if (id) {
      postOverlayRemove(id);
      S.link.overlayId = null;
    }
    if (!keepLinkState) { S.link = emptyLink(); renderLink(); }
  }

  function showLinkError(msg) {
    S.link = emptyLink();
    S.link.seq = S.linkSeq;
    S.link.status = "error";
    S.link.error = msg;
    renderLink();
  }

  function onOverlayReply(m) {
    const p = S.overlayPending;
    if (!p || m.key !== p.key) {
      // Reply for an overlay whose pending was cancelled / timed out / replaced (possibly after the drawer closed):
      // remove the orphan by the id the chart returned so at most one screening overlay can stay on the chart.
      if (S.cancelledOverlayKeys.has(m.key)) {
        S.cancelledOverlayKeys.delete(m.key);
        if (m.ok && m.id) postOverlayRemove(m.id);
      }
      return;
    }
    if (p.timer) clearTimeout(p.timer);
    S.overlayPending = null;
    const seq = p.seq;
    if (!S.link || S.link.seq !== seq) {
      if (m.ok && m.id) postOverlayRemove(m.id);
      return;
    }
    if (m.ok) {
      S.link.overlayId = m.id || null;
      S.link.title = m.title || "";
      S.link.status = "overlay_ok";
      S.link.error = "";
      S.link.note = (m.pending ? "已叠加脚本 overlay（等待首个数据结果）" : "已叠加脚本 overlay") + (S.link.mismatch ? "" : "（源码哈希/固定参数与快照一致）");
    } else {
      S.link.status = "overlay_error";
      S.link.error = "脚本 overlay 叠加失败：" + (m.error || "图表拒绝（ok:false）");
    }
    renderLink();
    renderTable();
  }

  function onWindowMessage(e) {
    if (!e || e.origin !== location.origin || !e.data) return;
    const d = e.data;
    const overlayReply = d.evt === "pine" && typeof d.key === "string" && d.key.indexOf(OVERLAY_KEY_PREFIX) === 0;
    // G5-2: a late ok reply for a timed-out/cancelled key must still be cleaned up after the drawer closed.
    if (overlayReply && (S.open || S.cancelledOverlayKeys.has(d.key))) { onOverlayReply(d); return; }
    if (!S.open) return;
    if (d.evt === "ind:removed" && S.link && S.link.overlayId && d.id === S.link.overlayId) {
      S.link.overlayId = null;
      S.link.status = "overlay_removed";
      S.link.note = "图表已移除筛选 overlay";
      renderLink();
      return;
    }
    if (d.evt === "loaded") {
      const p = S.pendingLoaded;
      if (p && d.symbol === p.symbol && p.seq === S.linkSeq) {
        if (p.timer) clearTimeout(p.timer);
        S.pendingLoaded = null;
        addOverlayForLink({ seq: p.seq, symbol: p.symbol, tf: p.tf, snap: p.snap, scriptField: p.scriptField });
      }
    }
  }

  async function addOverlayForLink(ctx) {
    if (!S.open || ctx.seq !== S.linkSeq) return;
    const seq = ctx.seq, snap = ctx.snap, scriptField = ctx.scriptField;
    const setLink = (status, extra) => {
      if (!S.link || S.link.seq !== seq) return;
      S.link.status = status; S.link.note = "";
      if (extra) Object.assign(S.link, extra);
      renderLink();
    };
    const cfgs = Array.isArray(snap.scriptConfigs) ? snap.scriptConfigs : [];
    const cfg = cfgs[0] || null;
    const parts = ScreenContract.scriptFieldParts(scriptField);
    if (!cfg || !cfg.scriptId) { setLink("overlay_error", { error: "快照缺少 scriptConfigs[0]，无法叠加脚本 overlay" }); return; }
    const warnings = [];
    if (cfg.scriptId !== parts.scriptId) warnings.push("条件脚本 " + parts.scriptId + " 与快照 scriptConfigs.scriptId " + cfg.scriptId + " 不一致：无法保证逐值复现");
    let cur;
    try { cur = await loadScriptSource(cfg.scriptHash); }
    catch (e) {
      if (S.link && S.link.seq === seq) setLink("overlay_error", { error: "读取脚本副本失败：" + codedText(e) });
      return;
    }
    if (!S.open || seq !== S.linkSeq) return;
    if (cur.hash !== cfg.scriptHash) {
      warnings.push("当前脚本副本 sha256 " + cur.hash + " 与快照 scriptHash " + cfg.scriptHash + " 不一致：无法保证逐值复现");
    }
    let paramHashOk = false;
    try { paramHashOk = ScreenContract.parametersHash(cfg.parameters) === cfg.parametersHash; } catch (_) {}
    if (!paramHashOk) warnings.push("快照 parametersHash 与 parameters 不一致：无法保证逐值复现");
    const def = fieldDef(scriptField);
    if (def) {
      if (def.scriptHash !== cfg.scriptHash) warnings.push("字段目录 scriptHash 与快照不一致：无法保证逐值复现");
      let defParamsSame = false;
      try { defParamsSame = ScreenContract.canonicalJson(def.parameters || {}) === ScreenContract.canonicalJson(cfg.parameters || {}); } catch (_) {}
      if (def.parametersHash !== cfg.parametersHash || !defParamsSame) warnings.push("字段目录固定参数与快照不一致：无法保证逐值复现");
    }
    const frameWin = window.HubScreenHost && window.HubScreenHost.frameWindow();
    if (!frameWin) { setLink("overlay_error", { error: "图表 iframe 不可用，未叠加脚本 overlay" }); return; }
    const key = OVERLAY_KEY_PREFIX + seq;
    const timer = setTimeout(() => {
      const p = S.overlayPending;
      if (p && p.key === key) {
        S.overlayPending = null;
        rememberCancelledOverlayKey(key);   // G5-2: a late ok reply for this key is removed by its returned id
        if (S.link && S.link.seq === seq) {
          S.link.status = "overlay_error";
          S.link.error = "脚本 overlay 未在 15 s 内确认（图表未回复），不视为成功";
          renderLink();
        }
      }
    }, 15000);
    S.overlayPending = { key: key, seq: seq, timer: timer };
    S.link.expected = { scriptId: cfg.scriptId, scriptHash: cfg.scriptHash, parameters: clone(cfg.parameters || {}), parametersHash: cfg.parametersHash };
    S.link.actual = { scriptId: cfg.scriptId, scriptHash: cur.hash, parametersHash: paramHashOk ? cfg.parametersHash : null };
    S.link.warning = warnings.join("；");
    S.link.mismatch = warnings.length > 0;
    S.link.status = "adding";
    S.link.note = "正在叠加脚本 overlay…";
    renderLink();
    try {
      frameWin.postMessage({
        cmd: "pine:add",
        key: key,
        source: cur.source,                                  // raw screening copy bytes: sha256 matches snapshot when unchanged
        inputs: clone(cfg.parameters || {}),                  // fixed parameters from the run snapshot
        props: {},
      }, location.origin);
    } catch (e) {
      clearTimeout(timer); S.overlayPending = null;
      rememberCancelledOverlayKey(key);
      setLink("overlay_error", { error: "发送 pine:add 失败：" + msgOf(e) });
    }
  }

  async function linkRow(row) {
    const host = window.HubScreenHost;
    if (!S.open || !S.runner || !host || !row) return;
    const runner = S.runner;
    const gen = S.gen;
    const snap = runner.lastSnapshot();
    if (!snap) { showLinkError("没有可用的运行快照，无法联动（请先完成一次筛选）"); return; }
    const symbol = row.symbol, tf = snap.timeframe;
    if (!symbol || !tf) { showLinkError("结果行/快照缺少 symbol 或 timeframe，无法联动"); return; }
    const seq = ++S.linkSeq;
    let before = null;
    try { before = host.chartMarket ? host.chartMarket() : null; } catch (_) { before = null; }
    const sameMarket = !!(before && before.symbol === symbol && before.tf === tf);
    // Remove the previous screening overlay first (by id only; user indicators are never touched).
    removeOverlayNow(false);
    let live = false;
    try { live = host.setChartMarket(symbol, tf); }
    catch (e) { showLinkError("切换图表失败：" + msgOf(e)); return; }
    if (gen !== S.gen || !S.open || seq !== S.linkSeq) return;
    let scriptField = null;
    for (const c of (snap.conditions || [])) {
      for (const f of ScreenContract.conditionFields(c)) {
        if (isScriptField(f)) { scriptField = f; break; }
      }
      if (scriptField) break;
    }
    S.link = { seq: seq, symbol: symbol, tf: tf, status: "switching", warning: "", error: "", mismatch: false, overlayId: null,
      title: "", note: "", scriptField: scriptField, expected: null, actual: null };
    if (!scriptField) {
      S.link.status = "linked_base";
      S.link.note = "基础字段条件：不叠加脚本 overlay（脚本字段才叠加）";
      renderLink();
      renderTable();
      return;
    }
    const ctx = { seq: seq, symbol: symbol, tf: tf, snap: snap, scriptField: scriptField };
    if (live && sameMarket) {
      await addOverlayForLink(ctx);
      if (S.dom) renderTable();
      return;
    }
    // Wait for the chart's own "loaded" signal for this symbol before posting pine:add (real chart fetches history
    // first; the mock chart in tests emits the same signal).
    S.link.note = "等待图表切换到 " + symbol + " · " + tf + "…";
    renderLink();
    const timer = setTimeout(() => {
      if (S.pendingLoaded && S.pendingLoaded.seq === seq) {
        S.pendingLoaded = null;
        if (S.link && S.link.seq === seq) {
          S.link.status = "overlay_error";
          S.link.error = "等待图表加载超时（未收到 loaded），未叠加脚本 overlay";
          renderLink();
        }
      }
    }, 8000);
    S.pendingLoaded = { seq: seq, symbol: symbol, tf: tf, snap: snap, scriptField: scriptField, timer: timer };
  }

  // ---- mount / panel lifecycle ----------------------------------------------------------------
  function setEngineState(state, message) {
    S.engineState = state;
    S.engineMessage = message || "";
    if (state === "error") S.engineError = message || "engine_error";
  }

  function ensureRuntime() {
    if (S.runner || S.creating) return;
    S.creating = true;
    const gen = S.gen;
    (async () => {
      try {
        setEngineState("loading", "正在按需加载筛选引擎与 Vela bundle（SHA-256 校验）…");
        renderProgress();
        const ex = await ScreenBrowser.createBrowserExecutor({ catalog: CATALOG });
        if (gen !== S.gen || !S.open) { try { ex.dispose(); } catch (_) {} return; }
        S.executor = ex;
        const runner = new ScreenRunner.ScreenRunner({ executor: ex, catalog: CATALOG, baseUrl: "", fetch: window.fetch.bind(window) });
        S.runner = runner;
        S.offAll = runner.subscribe(onRunnerEvent);
        setEngineState("ready", "");
        renderAll();
        await loadPool(undefined);
      } catch (e) {
        if (gen !== S.gen || !S.open) return;
        S.engineError = codedText(e);
        setEngineState("error", S.engineError);
        renderProgress();
        renderAll();
      } finally {
        if (gen === S.gen) S.creating = false;
      }
    })();
  }

  function renderScreen() {
    if (!S.mounted) return;
    const dock = document.getElementById("dock");
    if (!dock) return;
    if (S.open && S.dom && dock.contains(S.dom)) { renderAll(); return; }
    if (typeof ScreenRunner === "undefined" || typeof ScreenBrowser === "undefined") {
      dock.innerHTML = '<div id="scrPanel"><div class="scr-head"><h3>Screening</h3></div><div class="scr-sec"><div class="scr-err">筛选模块未加载完成' +
        (window.__screenLoadError ? "：" + esc(window.__screenLoadError) : "") + "</div></div></div>";
      S.open = true;
      return;
    }
    S.open = true;
    dock.classList.add("screen");
    buildDom(dock);
    renderAll();
    ensureRuntime();
  }

  function closeDrawer() {
    if (!S.open) return;
    S.open = false;
    S.gen++;
    S.creating = false;
    S.starting = false;
    S.linkSeq++;
    if (S.pendingLoaded) { if (S.pendingLoaded.timer) clearTimeout(S.pendingLoaded.timer); S.pendingLoaded = null; }
    // Remove screening overlay (by its own id only) before tearing the runtime down.
    removeOverlayNow(false);
    const runner = S.runner, ex = S.executor;
    S.runId = null;                      // ignore any cancellation events emitted during teardown
    S.runner = null; S.executor = null; S.offAll = null;
    try { if (runner) runner.dispose(); } catch (_) {}
    try { if (ex) ex.dispose(); } catch (_) {}
    resetRunState();
    S.pool = null; S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.poolSelectionInit = false;
    S.poolError = null; S.poolLoading = false; S.poolFallbackOffer = false;
    S.engineState = "idle"; S.engineMessage = ""; S.engineError = "";
    S.link = emptyLink();   // keep S.cancelledOverlayKeys: late ok replies for in-flight adds are still removed by id (G5-2)
    S.dom = null;
    const dock = document.getElementById("dock");
    if (dock) {
      // G5-1: never wipe a panel that has already taken over the dock; only clear our own drawer content.
      const ownsDock = dock.classList.contains("screen");
      dock.classList.remove("screen");
      if (ownsDock || !dock.firstElementChild) dock.innerHTML = "";
    }
  }

  function onPanelChange(name) {
    if (!S.mounted) return;
    if (name === "screen") return;
    if (S.open) closeDrawer();
  }

  function mount() {
    if (S.mounted) return;
    S.mounted = true;
    try { if (typeof PANELS !== "undefined" && PANELS) PANELS.screen = renderScreen; } catch (_) {}
    const rail = document.getElementById("rail");
    if (rail && !document.getElementById("railScreen")) {
      const b = document.createElement("button");
      b.id = "railScreen";
      b.dataset.panel = "screen";
      b.title = "Screening: scan the pooled month contracts with up to two field conditions";
      b.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 5h18l-7 8v6l-4-2v-4z"/></svg>';
      b.onclick = () => {
        const host = window.HubScreenHost;
        if (!host) return;
        host.openPanel(host.currentPanel() === "screen" ? null : "screen");
      };
      const settings = rail.querySelector('button[data-panel="settings"]');
      if (settings) rail.insertBefore(b, settings); else rail.appendChild(b);
    }
    window.addEventListener("message", onWindowMessage);
    window.addEventListener("pagehide", () => { if (S.open) closeDrawer(); });
    window.addEventListener("beforeunload", () => { if (S.open) closeDrawer(); });
  }

  function getState() {
    const l = S.link || emptyLink();
    return clone({
      open: S.open,
      engineState: S.engineState,
      engineError: S.engineError,
      pool: S.pool ? { contractType: S.pool.contractType, fallbackReason: S.pool.fallbackReason, poolVersion: S.pool.poolVersion, count: (S.pool.instruments || []).length } : null,
      poolError: S.poolError,
      selectedExchanges: currentExchanges(),
      fallbackConfirmed: S.fallbackConfirmed,
      running: S.running,
      runId: S.runId,
      counts: S.progress,
      terminalKind: S.terminal ? S.terminal.kind : null,
      statusKind: S.statusInfo ? S.statusInfo.kind : "idle",
      statusText: S.statusInfo ? S.statusInfo.text : "",
      rows: S.rows.length,
      stale: S.stale,
      sort: S.sort,
      log: S.logState,
      csv: S.lastCsv,
      link: l,
      overlayPending: !!S.overlayPending,
    });
  }

  root.ScreenUI = {
    mount: mount,
    onPanelChange: onPanelChange,
    renderScreen: renderScreen,
    getState: getState,
    buildCsv: buildCsvFromResult,
  };
})(typeof window !== "undefined" ? window : globalThis);
