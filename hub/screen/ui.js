// Screen v2 drawer UI (staged screening: initial -> current result list -> refine -> named list -> chart).
//
// Loaded only when the feature flag is on (hub/hub.html checks localStorage "chartHubScreen" / ?screen=1 and then
// injects contract/fields/snapshot/executor/browser/events/runner/params/stages/ui.js in order). This file owns
// the right-hand drawer:
//   * pool scope: exchanges + product narrowing (counts come from the pool response);
//   * initial stage (初筛): script -> timeframe -> signal fields -> within (latest closed bar = 1 -> N); the
//     signal combination is OR across the selected signals; parameter source is the chart script instance
//     (Pine inputs read from the chart) or the registered defaults, always labelled;
//   * current result list: manual remove / restore / undo, immutable stage records (stage 1 / stage 2 views);
//   * refine stage (二筛): its own script/timeframe/signals/within/parameters, scanning ONLY the retained
//     symbols of the current list;
//   * save to a named list (create / append, dedupe by exact contract code) via /api/screening/lists/*;
//   * chart navigation: clicking a row/entry switches the chart to the exact contract code + the hit stage's
//     timeframe, shows which stage/script/signal hit (bar time + close + direction), and adds the screening
//     overlay. When the script cannot be loaded the navigation and signal summary stay, with the reason shown.
//
// Boundaries (docs/screening/STAGE_V2_handoff_2027-01-01.md):
//   * independent ScreenExecutor / BrowserWorker created only when the drawer opens, disposed when it closes;
//   * stage records are immutable: a later stage only changes the current list;
//   * user indicators on the chart are never touched (only our own "screen-overlay-*" key is added/removed).
(function (root) {
  "use strict";

  if (typeof ScreenContract === "undefined" || typeof ScreenFields === "undefined" ||
      typeof ScreenSnapshot === "undefined" || typeof ScreenRunner === "undefined" ||
      typeof ScreenBrowser === "undefined" || typeof ScreenParams === "undefined" ||
      typeof ScreenStages === "undefined") return;

  const CATALOG = ScreenFields.STAGE_CATALOG;
  const STAGE_SCRIPTS = ScreenFields.STAGE_SCRIPTS;
  const EXCHANGES = ["SHFE", "INE", "DCE", "CZCE", "CFFEX", "GFEX"];
  const EX_NAMES = { SHFE: "上期所", INE: "能源中心", DCE: "大商所", CZCE: "郑商所", CFFEX: "中金所", GFEX: "广期所" };
  const OVERLAY_KEY_PREFIX = "screen-overlay-";
  const DEFAULT_LOOKBACK = 600;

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
  function productOf(symbol) {
    // Pool symbols are SINA_<code> (SINA_MA2701); the product is the leading letters of the contract code.
    const m = /^([A-Za-z]+)/.exec(String(symbol || "").replace(/^SINA_/i, ""));
    return m ? m[1].toUpperCase() : "";
  }
  function sortByCode(a, b) {
    const x = String(a.code || a.symbol || ""), y = String(b.code || b.symbol || "");
    return x < y ? -1 : x > y ? 1 : 0;
  }

  // ---- state ---------------------------------------------------------------------------------
  function initialStageState(kind) {
    const first = STAGE_SCRIPTS[0];
    const firstSignal = first && first.fields && first.fields.length ? first.fields[0].fieldId : "";
    return {
      scriptId: first ? first.scriptId : "",
      tf: "M15",
      signals: new Set(kind === "initial" ? (firstSignal ? [firstSignal] : []) : (firstSignal ? [firstSignal] : [])),
      within: "5",
      paramMode: "chart_instance",
      paramInstanceId: "",
    };
  }

  function emptyLink() {
    return {
      seq: 0, symbol: null, code: null, tf: null, stage: null, stageLabel: "", scriptId: "",
      signalField: null, signalLabel: "", direction: "", signalKind: "", signalBar: null, evaluatedBar: null,
      summary: "", status: "", warning: "", error: "", mismatch: false, overlayId: null,
      title: "", note: "", expected: null, actual: null,
    };
  }

  const S = {
    mounted: false, open: false, dom: null,
    gen: 0, creating: false, starting: false, saving: false,
    runner: null, executor: null, offAll: null,
    engineState: "idle", engineMessage: "", engineError: "",
    pool: null, poolLoading: false, poolError: null, poolFallbackOffer: false, poolSelectionInit: false,
    poolBySymbol: {}, selectedExchanges: new Set(), selectedProducts: new Set(), fallbackConfirmed: false,
    ownScripts: { loaded: false, list: [] }, ownScriptError: null, sources: {},
    stageDOM: { initial: initialStageState("initial"), refine: initialStageState("refine") },
    showConfigErr: false, configErrors: [],
    lookback: DEFAULT_LOOKBACK,
    running: false, runningKind: 0, pendingStage: null, runId: null, handle: null, startedAt: 0, elapsedTimer: null,
    progress: { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 }, counts: null,
    terminal: null, stages: [], recordSeq: 0, currentEntries: [], removed: [], undoStack: [],
    viewStage: "current", viewShowAll: false, sort: { key: "code", dir: 1 },
    stale: { stale: false, changed: [], stages: [], reason: "no_snapshot" },
    logState: null, lastCsv: "", statusInfo: { kind: "idle", text: "" },
    lists: [], listsError: null, listSelected: "", listView: null, listViewId: "",
    saveStatus: null,
    link: emptyLink(), linkSeq: 0, pendingLoaded: null, overlayPending: null, cancelledOverlayKeys: new Set(),
  };

  // ---- catalog / chart helpers ---------------------------------------------------------------
  function fieldDef(fid) { return fid ? CATALOG.getField(fid) : null; }
  function stageState(kind) { return S.stageDOM[kind === "refine" ? "refine" : "initial"]; }
  function stageIndex(kind) { return kind === "refine" ? 2 : 1; }
  function stageLabel(kind) { return kind === "refine" ? "二筛" : "初筛"; }
  function stageKey(kind) { return kind === "refine" ? "s2" : "s1"; }
  // Each stage run gets a unique key: reruns append a new read-only record instead of mutating or
  // overloading the previous one. Fall back to a local sequence only when a run produced no runId.
  function stageRecordKey(rec) {
    if (!rec) return "";
    return String(rec.recordId || rec.runId || ("legacy-" + rec.index));
  }
  function chartInstances() {
    try {
      const h = window.HubScreenHost;
      if (h && typeof h.chartIndicators === "function") return h.chartIndicators() || [];
    } catch (_) {}
    return [];
  }
  function chartMarket() {
    try {
      const h = window.HubScreenHost;
      if (h && typeof h.chartMarket === "function") return h.chartMarket() || null;
    } catch (_) {}
    return null;
  }
  function currentExchanges() { return EXCHANGES.filter((ex) => S.selectedExchanges.has(ex)); }
  function currentLookback() {
    const raw = String(S.lookback === undefined || S.lookback === null ? "" : S.lookback).trim();
    return /^\d+$/.test(raw) ? Number(raw) : NaN;
  }
  // Products available inside the selected exchanges (count of pool contracts per product).
  function allProducts() {
    if (!S.pool) return [];
    const wanted = new Set(currentExchanges());
    const counts = new Map();
    for (const inst of (S.pool.instruments || [])) {
      if (!wanted.has(inst.exchange)) continue;
      const p = productOf(inst.symbol);
      if (!p) continue;
      counts.set(p, (counts.get(p) || 0) + 1);
    }
    return Array.from(counts.keys()).sort().map((p) => ({ product: p, count: counts.get(p) }));
  }
  function currentProducts() {
    if (!S.selectedProducts.size) return null;
    const available = new Set(allProducts().map((x) => x.product));
    const list = Array.from(S.selectedProducts).filter((p) => available.has(p)).sort();
    return list.length ? list : null;
  }
  function uniqueExchanges(entries) {
    const set = new Set();
    for (const e of (entries || [])) if (e && EXCHANGES.indexOf(e.exchange) >= 0) set.add(e.exchange);
    return Array.from(set).sort();
  }

  // ---- parameter bridge ------------------------------------------------------------------------
  function resolveStageBinding(kind) {
    const st = stageState(kind);
    const script = CATALOG.getScript(st.scriptId);
    if (!script) return { ok: false, code: "unknown_script", message: "未登记的筛选脚本 " + String(st.scriptId) };
    if (S.ownScriptError) return { ok: false, code: S.ownScriptError.code || "own_scripts_failed", message: S.ownScriptError.message };
    const src = S.sources[st.scriptId];
    if (!src) return { ok: false, code: "script_copy_missing", message: "脚本副本尚未加载：" + script.sourcePath };
    if (!src.ok) return { ok: false, code: src.code || "script_copy_missing", message: src.message };
    const mkt = chartMarket();
    try {
      return ScreenParams.resolveBinding({
        script: script,
        mode: st.paramMode === "default" ? "default" : "chart_instance",
        instances: chartInstances(),
        instanceId: st.paramInstanceId || undefined,
        source: src.source,
        chartTimeframe: mkt && typeof mkt.tf === "string" ? mkt.tf : null,
        targetTimeframe: st.tf,
        now: Date.now(),
      });
    } catch (e) {
      return { ok: false, code: "binding_failed", message: msgOf(e) };
    }
  }

  function renderParamInfo(kind) {
    if (!S.dom) return;
    const el = S.dom.querySelector('.scr-stage[data-stage="' + stageKey(kind) + '"] [data-k="paraminfo"]');
    if (!el) return;
    const st = stageState(kind);
    const script = CATALOG.getScript(st.scriptId);
    const b = resolveStageBinding(kind);
    el.dataset.mode = b.ok ? b.mode : "error";
    el.dataset.fallback = b.ok && b.fallbackReason ? b.fallbackReason : "";
    el.dataset.requested = b.requestedMode || stageState(kind).paramMode;
    el.dataset.hash = b.parametersHash || "";
    if (!b.ok) {
      el.innerHTML = '<div class="scr-err" data-param-error="' + esc(b.code || "error") + '">参数不可用（' + esc(b.code || "error") + "）：" + esc(b.message || "") + "</div>";
      return;
    }
    const lines = [];
    lines.push('<div class="scr-paramline" data-param-source="' + esc(b.mode) + '"><b>来源：</b>' + esc(ScreenParams.sourceLabel(b)) + "</div>");
    lines.push('<div class="scr-paramline"><b>参数摘要：</b><code>' + esc(b.summary || "{}") + "</code></div>");
    lines.push('<div class="scr-paramline"><b>参数快照：</b>parametersHash ' + esc(shortHash(b.parametersHash)) + " · 脚本版本 " + esc(b.version || "—") + " · 更新时间 " + esc(fmtTime(b.updatedAt)) + "</div>");
    if (b.mode === "chart_instance" && b.changedFromDefault && b.changedFromDefault.length) {
      lines.push('<div class="scr-paramline"><b>与登记默认不同：</b>' + esc(b.changedFromDefault.join(", ")) + "</div>");
    }
    if (b.mode === "chart_instance" && b.ignoredKeys && b.ignoredKeys.length) {
      lines.push('<div class="scr-paramline scr-dim">已忽略非 input 键：' + esc(b.ignoredKeys.join(", ")) + "</div>");
    }
    if (b.periodMismatch) lines.push('<div class="scr-warn" data-param-warn="period">图表周期 ' + esc(b.chartTimeframe) + " ≠ 筛选周期 " + esc(b.targetTimeframe) + "（脚本含义跨周期可能不同）</div>");
    for (const w of (b.warnings || [])) lines.push('<div class="scr-warn" data-param-warn="binding">' + esc(w) + "</div>");
    if (script) {
      const verified = Array.isArray(script.verifiedPeriods) ? script.verifiedPeriods : [];
      const unverified = (script.supportedPeriods || []).filter((tf) => verified.indexOf(tf) < 0);
      lines.push('<div class="scr-paramline scr-dim" data-script-periods="1"><b>已验证周期：</b>' + esc(verified.join("/") || "—") +
        (unverified.length ? " · 未验证：" + esc(unverified.join("/")) : "") + "</div>");
      if (st.tf && verified.indexOf(st.tf) < 0) {
        lines.push('<div class="scr-warn" data-tf-warn="1">筛选周期 ' + esc(st.tf) + " 尚未逐周期验证（已验证：" +
          esc(verified.join("/")) + "）；可运行，但信号真值未对拍。</div>");
      }
    }
    el.innerHTML = lines.join("");
  }

  // ---- stage config ----------------------------------------------------------------------------
  function buildStagePreviewConfig(kind) {
    const st = stageState(kind);
    const label = stageLabel(kind);
    const errors = [];
    const script = CATALOG.getScript(st.scriptId);
    if (!script) errors.push(label + "：未选择脚本");
    const tf = st.tf;
    if (script && script.supportedPeriods.indexOf(tf) < 0) errors.push(label + "：周期 " + tf + " 不在脚本支持范围（" + script.supportedPeriods.join("/") + "）");
    const signals = Array.from(st.signals);
    if (script && signals.some((fid) => { const p = ScreenContract.scriptFieldParts(fid); return !p || p.scriptId !== script.scriptId; })) errors.push(label + "：已选信号与所选脚本不一致");
    if (script && signals.length === 0) errors.push(label + "：至少选择一个信号字段");
    const withinRaw = String(st.within === undefined || st.within === null ? "" : st.within).trim();
    const within = /^\d+$/.test(withinRaw) ? Number(withinRaw) : NaN;
    if (!Number.isInteger(within) || within < ScreenContract.WITHIN_MIN || within > ScreenContract.WITHIN_MAX) errors.push(label + "：查找范围须为 " + ScreenContract.WITHIN_MIN + "–" + ScreenContract.WITHIN_MAX + " 的整数");
    const lookback = currentLookback();
    if (!Number.isInteger(lookback) || lookback < 1 || lookback > ScreenRunner.SINA_LOOKBACK_CAP) errors.push(label + "：回看 bars 须为 1–" + ScreenRunner.SINA_LOOKBACK_CAP + " 的整数");
    const binding = resolveStageBinding(kind);
    if (!binding.ok) errors.push(label + "：参数不可用（" + (binding.code || "error") + "）：" + (binding.message || ""));
    const condition = Number.isFinite(within) ? ScreenStages.conditionFromSignals(signals, within) : null;
    let config = null, scriptConfigs = [];
    if (script && binding.ok && condition) {
      const norm = ScreenStages.normalizeStageConfig({
        kind: kind, scriptId: st.scriptId, timeframe: tf, signals: signals, within: within, combination: "or",
        parameters: binding.parameters, parameterSource: binding.mode, parameterFallbackReason: binding.fallbackReason || null,
        parameterInstance: binding.instance || null, parameterWarnings: binding.warnings || [],
        chartTimeframe: binding.chartTimeframe || null, lookback: lookback,
      }, CATALOG);
      if (!norm.ok) for (const e of norm.errors) errors.push(label + "：" + e.message + " [" + e.code + "]");
      else config = norm.config;
      scriptConfigs = [{ scriptId: script.scriptId, scriptHash: script.scriptHash, parameters: binding.parameters, parametersHash: binding.parametersHash }];
      const v = ScreenContract.validateRunConditions({ conditions: [condition], scriptConfigs: scriptConfigs, timeframe: tf, logic: "and" }, CATALOG, { timeframe: tf });
      if (!v.ok) for (const e of v.errors) errors.push(label + "：" + e.message + " [" + e.code + "]");
    }
    return {
      ok: errors.length === 0, errors: errors, kind: kind, index: stageIndex(kind), script: script,
      scriptId: st.scriptId, timeframe: tf, signs: signals, signals: signals, within: within, condition: condition,
      scriptConfigs: scriptConfigs, config: config, binding: binding, lookback: lookback,
    };
  }

  // Candidate snapshot fields for stale detection (never throws on incomplete input).
  function stageCandidate(kind) {
    const st = stageState(kind);
    const script = CATALOG.getScript(st.scriptId);
    const withinRaw = String(st.within === undefined || st.within === null ? "" : st.within).trim();
    const within = /^\d+$/.test(withinRaw) ? Number(withinRaw) : null;
    const signals = Array.from(st.signals);
    const condition = within !== null ? ScreenStages.conditionFromSignals(signals, within) : null;
    const binding = resolveStageBinding(kind);
    const scriptConfigs = script && binding.ok ? [{ scriptId: script.scriptId, scriptHash: script.scriptHash, parameters: binding.parameters, parametersHash: binding.parametersHash }] : [];
    return {
      timeframe: st.tf, lookback: currentLookback(), conditions: condition ? [condition] : [], logic: "and",
      scriptConfigs: scriptConfigs, exchanges: currentExchanges().slice().sort(), products: currentProducts() || undefined,
      poolVersion: S.pool ? S.pool.poolVersion : undefined,
    };
  }

  // ---- own scripts / script source -----------------------------------------------------------------
  async function loadOwnScripts() {
    let res;
    try { res = await window.fetch("/api/own-scripts", { cache: "no-store" }); }
    catch (e) { S.ownScriptError = { code: "own_scripts_failed", message: "GET /api/own-scripts 网络失败：" + msgOf(e) }; return; }
    if (!res || !res.ok) { S.ownScriptError = { code: "own_scripts_failed", message: "GET /api/own-scripts HTTP " + (res ? res.status : "?") }; return; }
    let j;
    try { j = await res.json(); } catch (_) { S.ownScriptError = { code: "own_scripts_failed", message: "GET /api/own-scripts 返回非 JSON" }; return; }
    if (!j || !Array.isArray(j.scripts)) { S.ownScriptError = { code: "own_scripts_failed", message: "/api/own-scripts 响应缺少 scripts[]" }; return; }
    S.ownScriptError = null;
    S.ownScripts = { loaded: true, list: j.scripts };
    resolveSources();
  }

  function resolveSources() {
    const next = {};
    if (S.ownScriptError) { S.sources = next; return; }
    const scripts = S.ownScripts.list || [];
    for (const reg of STAGE_SCRIPTS) {
      const hit = scripts.find((s) => s && typeof s.source === "string" && ScreenContract.sha256Hex(s.source) === reg.scriptHash);
      if (hit) { next[reg.scriptId] = { ok: true, id: hit.id, source: hit.source, hash: reg.scriptHash }; continue; }
      const wantId = reg.sourcePath.replace(/\.pine$/, "");
      const named = scripts.find((s) => s && s.id === wantId) || scripts.find((s) => s && s.name === wantId.split("/").pop());
      if (named && typeof named.source === "string") {
        const h = ScreenContract.sha256Hex(named.source);
        next[reg.scriptId] = { ok: false, code: "script_copy_hash_mismatch", id: named.id,
          message: "脚本副本 " + named.id + " sha256 " + h + " 与登记 scriptHash " + reg.scriptHash + " 不一致：拒绝运行，无法保证逐值复现" };
      } else {
        next[reg.scriptId] = { ok: false, code: "script_copy_missing", id: null,
          message: "未找到筛选脚本副本 " + reg.sourcePath + "（需 sha256 " + shortHash(reg.scriptHash) + "）" };
      }
    }
    S.sources = next;
  }

  async function loadScriptSourceByHash(expectedHash) {
    if (!S.ownScripts.loaded) await loadOwnScripts();
    if (S.ownScriptError) throw coded(S.ownScriptError.code || "own_scripts_failed", S.ownScriptError.message);
    const scripts = S.ownScripts.list || [];
    let entry = scripts.find((s) => s && typeof s.source === "string" && ScreenContract.sha256Hex(s.source) === expectedHash);
    const reg = STAGE_SCRIPTS.find((s) => s.scriptHash === expectedHash);
    if (!entry && reg) {
      const wantId = reg.sourcePath.replace(/\.pine$/, "");
      const named = scripts.find((s) => s && s.id === wantId) || scripts.find((s) => s && s.name === wantId.split("/").pop());
      if (named && typeof named.source === "string") {
        const h = ScreenContract.sha256Hex(named.source);
        throw coded("script_copy_hash_mismatch", "脚本副本 " + named.id + " sha256 " + h + " 与记录 scriptHash " + expectedHash + " 不一致");
      }
    }
    if (!entry || typeof entry.source !== "string") {
      throw coded("script_copy_missing", "未在 /api/own-scripts 找到匹配的脚本副本（需 sha256 " + shortHash(expectedHash) + "）");
    }
    return { id: entry.id, source: entry.source, hash: ScreenContract.sha256Hex(entry.source) };
  }

  // ---- DOM skeleton ------------------------------------------------------------------------------
  function stageBlockHtml(key) {
    return (
      '<div class="scr-stage" data-stage="' + key + '">' +
        '<div class="scr-row">' +
          '<label>脚本 <select data-k="script" title="从已登记的可筛选 Pine 指标中选择"></select></label>' +
          '<label>筛选周期 <select data-k="tf" title="只列出所选脚本支持的周期"></select></label>' +
          '<label>查找范围 <input data-k="within" type="number" min="1" max="1000" step="1" value="5" title="最近 N 根已闭合 bar；1 = 最新一根已闭合 bar"> 根已闭合 bar</label>' +
        "</div>" +
        '<div class="scr-row"><span class="scr-dim" data-k="combolabel">信号组合：任一选中信号命中即通过（OR）</span><span class="scr-dim" data-k="sigcount"></span></div>' +
        '<div class="scr-sigs" data-k="signals"></div>' +
        '<div class="scr-row scr-param">' +
          '<label>参数来源 <select data-k="parammode" title="优先读取图表脚本实例的 Pine inputs 原样传入；或使用登记默认参数">' +
            '<option value="chart_instance">图表脚本实例（读取 Pine inputs）</option>' +
            '<option value="default">脚本登记默认参数</option>' +
          "</select></label>" +
          '<button class="btn scr-mini" data-k="paramrefresh" title="重新读取当前图表脚本实例的参数">重新读取图表参数</button>' +
        "</div>" +
        '<div data-k="paraminfo" class="scr-paraminfo"></div>' +
      "</div>"
    );
  }

  function buildDom(dock) {
    dock.innerHTML =
      '<div id="scrPanel">' +
        '<div class="scr-head">' +
          '<h3>Screening 筛选 <span class="scr-tag">v2</span></h3>' +
          '<span id="scrPoolMeta" class="scr-poolmeta"></span>' +
          '<button id="scrPoolRefresh" class="btn scr-mini" title="手动刷新标的池（只在打开抽屉/手动刷新时读取，不轮询）">刷新池</button>' +
        "</div>" +
        '<div class="scr-scroll">' +
          '<section class="scr-sec" id="scrScope">' +
            '<div class="scr-sec-title">标的池与范围 <span id="scrScopeSummary" class="scr-dim"></span></div>' +
            '<div id="scrPoolBox"></div>' +
            '<div id="scrExList"></div>' +
            '<div id="scrProdWrap"><div class="scr-exhead"><span class="scr-dim">品种范围（按品种缩小；未选＝所选交易所内全部品种）</span><span id="scrProdState" class="scr-dim"></span></div><div id="scrProdList" class="scr-prodgrid"></div></div>' +
          "</section>" +
          '<section class="scr-sec" id="scrStage1">' +
            '<div class="scr-sec-title">初筛条件 <span class="scr-dim">脚本 → 周期 → 信号字段（由脚本动态提供）；查找范围 1 = 最新一根已闭合 bar</span></div>' +
            stageBlockHtml("s1") +
            '<div class="scr-row">' +
              '<label>回看 <input id="scrLookback" type="number" min="1" max="1023" step="1" value="' + DEFAULT_LOOKBACK + '" title="lookback：1–1023（SINA 单标的上限）；两阶段共用"> bars</label>' +
              '<span class="scr-dim">闭 bar（closed=1）；dataCutoff = 开始时间</span>' +
            "</div>" +
            '<div class="scr-actions">' +
              '<button id="scrStart" class="btn primary">开始初筛</button>' +
              '<button id="scrCancel" class="btn" disabled>取消</button>' +
              '<span id="scrTargetCount" class="scr-dim"></span>' +
            "</div>" +
            '<div id="scrConfigErr" class="scr-err" hidden></div>' +
            '<div id="scrProgress" class="scr-progress" data-running="0"></div>' +
            '<div id="scrNotice" class="scr-note" hidden></div>' +
          "</section>" +
          '<section class="scr-sec" id="scrResultsWrap">' +
            '<div class="scr-sec-title">当前结果 List <span class="scr-dim">初筛命中进入当前 List；二筛只扫当前保留的标的；移除/恢复可撤销</span></div>' +
            '<div id="scrStageBar" class="scr-stagebar"></div>' +
            '<div class="scr-row">' +
              '<label>查看 <select id="scrStageView" title="当前结果 List 或某个阶段的只读记录"><option value="current">当前结果 List</option></select></label>' +
              '<button id="scrUndo" class="btn scr-mini" disabled title="撤销上一步手动移除/恢复">撤销上一步</button>' +
              '<button id="scrCsv" class="btn scr-mini" disabled>导出当前 List CSV</button>' +
              '<span id="scrCsvStatus" class="scr-dim"></span>' +
            "</div>" +
            '<div id="scrStale" class="scr-stale" hidden></div>' +
            '<div id="scrStatusMsg" class="scr-status" data-kind="idle"></div>' +
            '<div id="scrCurrentWrap">' +
              '<div class="scr-tablewrap"><table id="scrTable" class="scr-table"><thead><tr>' +
                '<th data-sort="code" title="点击排序">合约 code<span class="arr"></span></th>' +
                '<th data-sort="name" title="点击排序">名称<span class="arr"></span></th>' +
                '<th data-sort="exchange" title="点击排序">交易所<span class="arr"></span></th>' +
                '<th data-sort="stage" title="点击排序">阶段<span class="arr"></span></th>' +
                '<th data-sort="script" title="点击排序">脚本 / 周期<span class="arr"></span></th>' +
                "<th>命中信号</th><th>方向</th><th>信号 bar（时间）</th><th>信号价</th><th>操作</th>" +
              "</tr></thead><tbody id=\"scrTbody\"></tbody></table></div>" +
              '<div id="scrRemovedWrap"></div>' +
            "</div>" +
            '<div id="scrStageViewWrap" hidden>' +
              '<div class="scr-tools"><label><input type="checkbox" id="scrStageShowAll"> 显示未命中与问题行</label><span class="scr-dim">阶段记录只读：后续阶段不会改写它；命中行可点击切图</span></div>' +
              '<div class="scr-tablewrap"><table id="scrStageTable" class="scr-table"><thead><tr>' +
                "<th>合约 code</th><th>名称</th><th>交易所</th><th>状态</th><th>命中信号</th><th>信号 bar</th><th>评估 bar</th>" +
              "</tr></thead><tbody id=\"scrStageTbody\"></tbody></table></div>" +
            "</div>" +
            '<div id="scrLink" class="scr-link" hidden></div>' +
            '<div id="scrLog" class="scr-log" data-status="empty"></div>' +
          "</section>" +
          '<section class="scr-sec" id="scrStage2">' +
            '<div class="scr-sec-title">二筛条件 <span id="scrRefineHint" class="scr-dim"></span></div>' +
            stageBlockHtml("s2") +
            '<div class="scr-actions">' +
              '<button id="scrRefine" class="btn primary" disabled>开始二筛（只扫当前保留）</button>' +
            "</div>" +
          "</section>" +
          '<section class="scr-sec" id="scrSave">' +
            '<div class="scr-sec-title">保存到命名 List <span class="scr-dim">与当前筛选工作区分开；按准确合约代码去重；不把月合约换成主连</span></div>' +
            '<div class="scr-row">' +
              '<label>目标 <select id="scrListSelect"></select></label>' +
              '<label id="scrNewNameWrap">新 List 名称 <input id="scrListName" type="text" maxlength="60" placeholder="例如 my-long-list"></label>' +
              '<button id="scrListSave" class="btn primary" disabled>保存到 List</button>' +
            "</div>" +
            '<div id="scrSaveInfo" class="scr-saveinfo"></div>' +
            '<div id="scrListStatus" class="scr-dim"></div>' +
            '<div id="scrListViewWrap" hidden>' +
              '<div class="scr-row"><b id="scrListViewTitle"></b><button id="scrListDelete" class="btn scr-mini">删除此 List</button></div>' +
              '<div id="scrListView" class="scr-listview"></div>' +
            "</div>" +
          "</section>" +
        "</div>" +
      "</div>";
    S.dom = dock;
    // reset view state (keep cancelledOverlayKeys: late replies for in-flight adds stay removable)
    S.pool = null; S.poolError = null; S.poolLoading = false; S.poolFallbackOffer = false; S.poolSelectionInit = false;
    S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.selectedProducts = new Set(); S.fallbackConfirmed = false;
    S.ownScripts = { loaded: false, list: [] }; S.ownScriptError = null; S.sources = {};
    S.showConfigErr = false; S.configErrors = [];
    S.sort = { key: "code", dir: 1 }; S.viewStage = "current"; S.viewShowAll = false; S.lastCsv = "";
    S.lists = []; S.listsError = null; S.listSelected = ""; S.listView = null; S.listViewId = ""; S.saveStatus = null;
    S.link = emptyLink(); S.pendingLoaded = null; S.overlayPending = null;
    S.lookback = DEFAULT_LOOKBACK;
    S.stageDOM = { initial: initialStageState("initial"), refine: initialStageState("refine") };
    resetRunState();

    const q = (sel) => S.dom.querySelector(sel);
    q("#scrPoolRefresh").onclick = () => { if (!S.runner || S.poolLoading) return; loadPool(undefined); };
    q("#scrLookback").addEventListener("input", () => { S.lookback = q("#scrLookback").value; onConfigChanged(); });
    q("#scrLookback").addEventListener("change", () => { S.lookback = q("#scrLookback").value; onConfigChanged(); });
    q("#scrStart").onclick = () => startStage("initial");
    q("#scrCancel").onclick = () => cancelRun();
    q("#scrRefine").onclick = () => startStage("refine");
    q("#scrCsv").onclick = () => exportCsv();
    q("#scrStageView").onchange = () => { S.viewStage = q("#scrStageView").value; renderResultViews(); };
    q("#scrStageShowAll").onchange = () => { S.viewShowAll = q("#scrStageShowAll").checked; renderStageTable(); };
    q("#scrUndo").onclick = () => undoLast();
    q("#scrListSelect").onchange = () => {
      S.listSelected = q("#scrListSelect").value;
      S.listView = null; S.listViewId = "";
      renderLists();
      if (S.listSelected) loadListView(S.listSelected);
      updateButtons();
    };
    q("#scrListName").addEventListener("input", () => updateButtons());
    q("#scrListSave").onclick = () => saveToList();
    q("#scrListDelete").onclick = () => deleteList();

    // stage blocks (event delegation survives innerHTML re-renders of the signal list)
    ["s1", "s2"].forEach((key) => {
      const kind = key === "s2" ? "refine" : "initial";
      const sec = q(key === "s1" ? "#scrStage1" : "#scrStage2");
      const onChange = (e) => {
        const t = e.target;
        const k = t && t.dataset ? t.dataset.k : null;
        if (!k) return;
        const st = stageState(kind);
        if (k === "script") {
          st.scriptId = t.value; st.paramInstanceId = "";
          const script = CATALOG.getScript(st.scriptId);
          if (!script || script.supportedPeriods.indexOf(st.tf) < 0) st.tf = script ? script.supportedPeriods[0] : "M15";
          const fields = script ? script.fields : [];
          const keep = Array.from(st.signals).filter((fid) => fields.some((f) => f.fieldId === fid));
          st.signals = new Set(keep.length ? keep : (fields.length ? [fields[0].fieldId] : []));
          renderStageShell(kind);
          onConfigChanged();
        } else if (k === "tf") {
          st.tf = t.value; renderParamInfo(kind); onConfigChanged();
        } else if (k === "within") {
          st.within = t.value; onConfigChanged();
        } else if (k === "signals") {
          if (t.checked) st.signals.add(t.value); else st.signals.delete(t.value);
          updateStageSummary(kind); onConfigChanged();
        } else if (k === "parammode") {
          st.paramMode = t.value === "default" ? "default" : "chart_instance";
          st.paramInstanceId = "";
          renderParamInfo(kind); onConfigChanged();
        }
      };
      sec.addEventListener("change", onChange);
      sec.addEventListener("input", (e) => {
        const t = e.target;
        if (t && t.dataset && t.dataset.k === "within") onChange(e);
      });
      sec.addEventListener("click", (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-k="paramrefresh"]') : null;
        if (!btn) return;
        renderParamInfo(kind);
      });
    });

    q("#scrTbody").addEventListener("click", (e) => {
      const rm = e.target && e.target.closest ? e.target.closest("button[data-remove]") : null;
      if (rm) { e.preventDefault(); removeEntry(rm.dataset.remove); return; }
      const tr = e.target && e.target.closest ? e.target.closest("tr[data-symbol]") : null;
      if (!tr) return;
      const entry = S.currentEntries.find((x) => x.symbol === tr.dataset.symbol);
      if (entry) linkEntry(entry);
    });
    // Stage records are read-only, but a matched row can still open the chart at the exact contract
    // and that stage's timeframe/signal. Not-matched/issue rows have no hit to show, so they don't link.
    q("#scrStageTbody").addEventListener("click", (e) => {
      const tr = e.target && e.target.closest ? e.target.closest("tr[data-symbol]") : null;
      if (!tr || tr.dataset.state !== "st-matched") return;
      const rec = S.stages.find((r) => stageRecordKey(r) === S.viewStage);
      if (!rec || !rec.config || !Array.isArray(rec.rows)) return;
      const row = rec.rows.find((r) => r && r.symbol === tr.dataset.symbol);
      if (!row || row.status !== "ok" || row.matched !== true) return;
      const entry = ScreenStages.entryFromRow({
        row: row, instrument: S.poolBySymbol[row.symbol] || null, stage: rec.config, catalog: CATALOG,
        contractType: S.pool ? S.pool.contractType : "listed_month", runId: rec.runId, now: Date.now(),
      });
      if (entry) linkEntry(entry);
    });
    q("#scrRemovedWrap").addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button[data-restore]") : null;
      if (!btn) return;
      restoreEntry(btn.dataset.restore);
    });
    q("#scrListView").addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button[data-open-entry]") : null;
      if (!btn) return;
      const list = S.listView;
      if (!list || !Array.isArray(list.entries)) return;
      const entry = list.entries.find((x) => (x.code || x.symbol) === btn.dataset.openEntry);
      if (entry) linkEntry(entry);
    });
    S.dom.querySelectorAll("#scrTable th[data-sort]").forEach((th) => {
      th.onclick = () => {
        const k = th.dataset.sort;
        if (S.sort.key === k) S.sort.dir = -S.sort.dir; else { S.sort.key = k; S.sort.dir = 1; }
        renderTable();
      };
    });

    renderStageShell("initial");
    renderStageShell("refine");
    renderResultViews();
    renderAll();
  }

  // ---- stage shell rendering -------------------------------------------------------------------
  function renderStageShell(kind) {
    if (!S.dom) return;
    const key = stageKey(kind);
    const root = S.dom.querySelector('.scr-stage[data-stage="' + key + '"]');
    if (!root) return;
    const st = stageState(kind);
    const script = CATALOG.getScript(st.scriptId) || STAGE_SCRIPTS[0];
    const scriptSel = root.querySelector('[data-k="script"]');
    scriptSel.innerHTML = STAGE_SCRIPTS.map((s) => '<option value="' + esc(s.scriptId) + '"' + (s.scriptId === st.scriptId ? " selected" : "") + ">" + esc(s.displayName + " · " + s.scriptId) + "</option>").join("");
    scriptSel.title = "从已登记的可筛选 Pine 指标中选择" + (script && script.limits && script.limits.length ? "；已知限制：" + script.limits.join("；") : "");
    const tfSel = root.querySelector('[data-k="tf"]');
    const periods = script ? script.supportedPeriods : [];
    const verified = script && Array.isArray(script.verifiedPeriods) ? script.verifiedPeriods : [];
    if (periods.indexOf(st.tf) < 0 && periods.length) st.tf = periods[0];
    tfSel.innerHTML = periods.map((tf) => '<option value="' + esc(tf) + '"' + (tf === st.tf ? " selected" : "") + ">" + esc(tf) + (verified.indexOf(tf) < 0 ? "（未验证）" : "") + "</option>").join("");
    const withinEl = root.querySelector('[data-k="within"]');
    if (withinEl && document.activeElement !== withinEl) withinEl.value = String(st.within === undefined || st.within === null ? "5" : st.within);
    const fields = script ? script.fields : [];
    const valid = Array.from(st.signals).filter((fid) => fields.some((f) => f.fieldId === fid));
    if (!valid.length && fields.length) { st.signals = new Set([fields[0].fieldId]); }
    const sigWrap = root.querySelector('[data-k="signals"]');
    sigWrap.innerHTML = fields.map((f) => {
      const checked = st.signals.has(f.fieldId) ? " checked" : "";
      return '<label class="scr-sig" title="' + esc(f.fieldId + " · 方向 " + f.direction + " · " + f.signalKind) + '">' +
        '<input type="checkbox" data-k="signals" value="' + esc(f.fieldId) + '"' + checked + ">" +
        esc(f.displayName) + ' <span class="scr-dir" data-dir="' + esc(f.direction) + '">' + (f.direction === "long" ? "多" : f.direction === "short" ? "空" : "中") + "</span></label>";
    }).join("");
    const modeSel = root.querySelector('[data-k="parammode"]');
    modeSel.value = st.paramMode === "default" ? "default" : "chart_instance";
    updateStageSummary(kind);
    renderParamInfo(kind);
  }

  function updateStageSummary(kind) {
    if (!S.dom) return;
    const root = S.dom.querySelector('.scr-stage[data-stage="' + stageKey(kind) + '"]');
    if (!root) return;
    const st = stageState(kind);
    const script = CATALOG.getScript(st.scriptId);
    const n = st.signals ? st.signals.size : 0;
    const cnt = root.querySelector('[data-k="sigcount"]');
    if (cnt) cnt.textContent = "已选 " + n + " 个信号（" + (script ? script.displayName : "") + "）";
    const cb = root.querySelector('[data-k="combolabel"]');
    if (cb) cb.textContent = n > 1 ? "信号组合：所选 " + n + " 个信号任一命中即通过（OR）" : "信号组合：单个信号命中即通过（OR）";
    const hint = S.dom.querySelector("#scrRefineHint");
    if (hint) hint.textContent = "可独立选择脚本/周期/信号/查找范围/参数；只扫描当前结果 List 中保留的 " + S.currentEntries.length + " 个标的";
  }

  // ---- pool ------------------------------------------------------------------------------------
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
        S.selectedProducts = new Set();
        S.poolSelectionInit = true;
      }
      if (pool.contractType !== "main_continuous" && pool.fallbackReason !== "month_list_unavailable") S.fallbackConfirmed = false;
      S.poolError = null; S.poolFallbackOffer = false; S.poolLoading = false;
      onConfigChanged();
      renderAll();
    } catch (e) {
      if (gen !== S.gen || S.runner !== runner || !S.open) return;
      S.poolLoading = false;
      S.pool = null; S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.selectedProducts = new Set(); S.poolSelectionInit = false;
      S.poolError = { code: (e && e.code) || "pool_fetch_failed", message: msgOf(e) };
      S.poolFallbackOffer = (e && e.code === "pool_unavailable");
      onConfigChanged();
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
      el.innerHTML = '<div class="scr-dim">当前为 SINA 当前挂牌月份合约池（合约类型 listed_month）。</div>';
    }
  }

  function renderNotice() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrNotice"); if (!el) return;
    el.innerHTML = ""; el.hidden = true;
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
      html += '<label class="scr-exrow' + (counts[ex] === 0 ? " zero" : "") + '"><input type="checkbox" data-ex="' + ex + '"' + (checked ? " checked" : "") + '><span class="nm">' + esc(EX_NAMES[ex] + " " + ex) + '</span><span class="cnt">' + counts[ex] + " 个</span></label>";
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
      renderExchanges(); renderProducts(); onConfigChanged();
    });
    wrap.querySelectorAll("input[data-ex]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) S.selectedExchanges.add(cb.dataset.ex); else S.selectedExchanges.delete(cb.dataset.ex);
        renderExchanges(); renderProducts(); onConfigChanged();
      });
    });
  }

  function renderProducts() {
    if (!S.dom) return;
    const wrap = S.dom.querySelector("#scrProdList"); if (!wrap) return;
    if (!S.pool) { wrap.innerHTML = ""; return; }
    const prods = allProducts();
    if (!prods.length) { wrap.innerHTML = '<span class="scr-dim">（所选交易所内无可用品种）</span>'; return; }
    wrap.innerHTML = prods.map((p) => {
      const on = S.selectedProducts.has(p.product);
      return '<label class="scr-prod' + (on ? " on" : "") + '" title="' + esc(p.product) + '"><input type="checkbox" data-prod="' + esc(p.product) + '"' + (on ? " checked" : "") + "><span>" + esc(p.product) + '</span><span class="cnt">' + p.count + "</span></label>";
    }).join("");
    wrap.querySelectorAll("input[data-prod]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) S.selectedProducts.add(cb.dataset.prod); else S.selectedProducts.delete(cb.dataset.prod);
        renderProducts(); onConfigChanged();
      });
    });
    const st = S.dom.querySelector("#scrProdState");
    if (st) st.textContent = S.selectedProducts.size ? "已选 " + S.selectedProducts.size + " 个品种" : "全部品种";
  }

  function renderScopeSummary() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrScopeSummary"); if (!el) return;
    if (!S.pool) { el.textContent = S.poolError ? "（池不可用）" : "（池加载后显示）"; return; }
    const p = S.pool;
    const ct = p.contractType === "main_continuous" ? "主连合约（main_continuous，回退池）" : "月份合约（listed_month）";
    const prods = currentProducts();
    el.textContent = "合约类型：" + ct + " · 池 " + (p.instruments || []).length + " 个标的 · 数据状态 asOf " + fmtTime(p.asOf) +
      " · 已选 " + currentExchanges().length + "/6 交易所 · 品种：" + (prods ? prods.join("/") : "全部") + " · 初筛目标 " + targetCount() + " 个";
  }

  function targetCount() {
    if (!S.pool) return 0;
    try { return ScreenRunner.expandTargets(S.pool, currentExchanges(), { products: currentProducts() }).length; } catch (_) { return 0; }
  }

  // ---- run lifecycle ---------------------------------------------------------------------------
  function resetRunState() {
    if (S.elapsedTimer) { clearInterval(S.elapsedTimer); S.elapsedTimer = null; }
    S.running = false; S.runningKind = 0; S.pendingStage = null; S.handle = null; S.runId = null;
    S.terminal = null; S.stages = []; S.currentEntries = []; S.removed = []; S.undoStack = [];
    S.progress = { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 };
    S.counts = S.progress;
    S.logState = null;
    S.stale = { stale: false, changed: [], stages: [], reason: "no_snapshot" };
    S.statusInfo = { kind: "idle", text: "" };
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
    renderScopeSummary();
    if (S.showConfigErr) { const built = buildStagePreviewConfig("initial"); showConfigErrors(built.errors); }
    if (S.dom && S.viewStage === "current") renderTable();
    updateStale();
    updateStageSummary("initial");
    updateStageSummary("refine");
    renderSaveInfo();
    updateButtons();
  }

  function updateButtons() {
    if (!S.open || !S.dom) return;
    const ready = !!(S.runner && S.executor && S.pool && !S.engineError && !S.poolLoading);
    const q = (id) => S.dom.querySelector("#" + id);
    const start = q("scrStart"); if (start) start.disabled = !ready || S.running || S.starting;
    const refine = q("scrRefine"); if (refine) refine.disabled = !ready || S.running || S.starting || !S.currentEntries.length;
    const cancel = q("scrCancel"); if (cancel) cancel.disabled = !(S.running && S.handle);
    const undo = q("scrUndo"); if (undo) undo.disabled = S.running || !S.undoStack.length;
    const csv = q("scrCsv"); if (csv) csv.disabled = !S.currentEntries.length || S.running || S.viewStage !== "current";
    const save = q("scrListSave");
    if (save) {
      const needName = !S.listSelected && !(q("scrListName") && String(q("scrListName").value || "").trim());
      save.disabled = !S.open || S.running || S.saving || !S.currentEntries.length || needName;
    }
    const poolRef = q("scrPoolRefresh"); if (poolRef) poolRef.disabled = !(S.runner && !S.poolLoading);
    const staleBtn = q("scrStaleRerun"); if (staleBtn) staleB(staleBtn);
  }
  function staleB(btn) { btn.disabled = !(S.runner && S.executor && S.pool && !S.running && !S.starting); }

  function uniqueExchangesOrCurrent(entries) {
    const ex = uniqueExchanges(entries);
    return ex.length ? ex : currentExchanges();
  }

  async function startStage(kind) {
    if (!S.open || !S.runner || !S.pool || !S.executor || S.running || S.starting) return;
    const runner = S.runner;
    const gen = S.gen;
    S.starting = true;
    updateButtons();
    try {
      S.showConfigErr = true;
      const built = buildStagePreviewConfig(kind);
      if (!S.pool) built.errors.push("标的池未加载");
      let exchanges = [], products = null, symbols = null;
      if (kind === "initial") {
        exchanges = currentExchanges();
        if (!exchanges.length) built.errors.push("至少选择一个交易所");
        products = currentProducts();
      } else {
        if (!S.currentEntries.length) built.errors.push("二筛：当前结果 List 为空，没有可筛选的标的");
        symbols = S.currentEntries.map((e) => e.symbol).filter(Boolean);
        exchanges = uniqueExchangesOrCurrent(S.currentEntries);
      }
      const targetsCount = kind === "initial"
        ? (S.pool ? ScreenRunner.expandTargets(S.pool, exchanges, { products: products }).length : 0)
        : symbols.length;
      if (kind === "initial" && S.pool && exchanges.length && targetsCount === 0) built.errors.push("所选范围内没有标的（0 个目标）");
      if (kind === "refine" && S.pool && !symbols.length) built.errors.push("二筛：当前结果 List 中没有可扫描的标的");
      showConfigErrors(built.errors);
      if (built.errors.length) { renderScopeSummary(); updateButtons(); return; }

      if (S.pool.contractType === "main_continuous" || S.pool.fallbackReason === "month_list_unavailable") {
        if (S.fallbackConfirmed !== true) {
          showConfigErrors(["当前为主连回退池（fallbackReason: month_list_unavailable）：请先勾选“我已知晓并使用主连回退池”确认后再开始筛选"]);
          renderPoolState(); updateButtons(); return;
        }
      }
      const script = built.script;
      const src = S.sources[script.scriptId];
      if (!src || !src.ok) {
        showConfigErrors(["脚本副本不可用：" + ((src && src.message) || "unknown")]);
        updateButtons(); return;
      }
      if (gen !== S.gen || S.runner !== runner || !S.open) return;

      removeOverlayNow(false);
      S.link = emptyLink();
      S.showConfigErr = false;
      showConfigErrors([]);
      S.running = true; S.runningKind = kind; S.runId = null;
      S.startedAt = Date.now();
      const startedAt = S.startedAt, dataCutoff = startedAt;
      S.progress = { total: targetsCount, processed: 0, succeeded: 0, skipped: 0, failed: 0 };
      S.counts = S.progress;
      S.terminal = null;
      let handle;
      try {
        handle = runner.startRun({
          pool: S.pool,
          exchanges: exchanges,
          products: products || undefined,
          symbols: symbols || undefined,
          timeframe: built.timeframe,
          lookback: built.lookback,
          conditions: [built.condition],
          logic: "and",
          scriptConfigs: built.scriptConfigs,
          sources: (function () { const m = {}; m[script.scriptId] = src.source; return m; })(),
          startedAt: startedAt,
          dataCutoff: dataCutoff,
          confirmFallback: S.fallbackConfirmed === true,
        });
      } catch (e) {
        S.running = false; S.runningKind = 0; S.showConfigErr = true;
        showConfigErrors(["启动失败：" + codedText(e)]);
        renderAll();
        return;
      }
      S.handle = handle;
      S.runId = handle.runId;
      S.pendingStage = { kind: kind, config: built.config, condition: built.condition, scriptConfigs: built.scriptConfigs, startedAt: startedAt };
      if (S.elapsedTimer) clearInterval(S.elapsedTimer);
      S.elapsedTimer = setInterval(() => { if (S.running && S.open) renderProgress(); }, 250);
      handle.log.then((ls) => { if (!S.open || S.runId !== handle.runId) return; S.logState = ls; renderLog(); });
      handle.done.then((res) => {
        if (!S.open || S.runId !== handle.runId) return;
        if (S.running) {
          applyStageTerminal({
            kind: kind, runId: handle.runId, result: res, snapshot: res.snapshot, counts: res.counts,
            status: res.status === "done" ? "done" : res.status === "cancelled" ? "cancelled" : "error",
            reason: res.status === "cancelled" ? "cancelled" : null, error: null,
          });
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
      case "symbol.issue":
        if (ev.counts) { S.progress = clone(ev.counts); S.counts = S.progress; }
        renderProgress(); renderStatus(); updateButtons();
        break;
      case "run.progress":
        if (ev.counts) { S.progress = clone(ev.counts); S.counts = S.progress; }
        renderProgress(); renderStatus();
        break;
      case "run.done":
        if (S.running) applyStageTerminal({ kind: S.runningKind, runId: ev.runId, result: ev.result, snapshot: ev.snapshot, counts: ev.counts, status: "done" });
        break;
      case "run.error":
        if (S.running) applyStageTerminal({ kind: S.runningKind, runId: ev.runId, result: ev.result, snapshot: ev.snapshot, counts: ev.counts, status: "error", error: ev.error });
        break;
      case "run.cancelled":
        if (S.running) applyStageTerminal({ kind: S.runningKind, runId: ev.runId, result: ev.result, snapshot: ev.snapshot, counts: ev.counts, status: "cancelled", reason: ev.reason });
        break;
      default:
        break;
    }
  }

  function applyStageTerminal(info) {
    if (!S.open || !S.dom) return;
    if (S.elapsedTimer) { clearInterval(S.elapsedTimer); S.elapsedTimer = null; }
    const pending = S.pendingStage || { kind: info.kind || "initial", config: null };
    const kind = info.kind || pending.kind;
    const index = stageIndex(kind);
    const result = clone(info.result || {});
    const snapshot = clone(info.snapshot || result.snapshot || {});
    const counts = clone(info.counts || result.counts || { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 });
    const status = info.status || (result.status === "done" ? "done" : result.status === "cancelled" ? "cancelled" : "error");
    S.running = false; S.handle = null; S.pendingStage = null; S.runningKind = 0;
    const config = pending.config ? clone(pending.config) : null;
    const record = ScreenStages.buildStageRecord({
      index: index, kind: kind, runId: info.runId || result.runId || "", status: status,
      config: config, result: result, snapshot: snapshot, error: info.error || null,
      startedAt: snapshot.startedAt || S.startedAt || 0, endedAt: snapshot.endedAt || 0, finishedAt: Date.now(),
    });
    if (!record.recordId) record.recordId = record.runId || ("local-" + (++S.recordSeq) + "-" + String(index));
    if (status === "done" && config) {
      if (kind === "initial") {
        const entries = [];
        for (const row of (result.results || [])) {
          if (!row || row.status !== "ok" || row.matched !== true) continue;
          entries.push(ScreenStages.entryFromRow({
            row: row, instrument: S.poolBySymbol[row.symbol] || null, stage: config, catalog: CATALOG,
            contractType: S.pool ? S.pool.contractType : "listed_month", runId: record.runId, now: Date.now(),
          }));
        }
        entries.sort(sortByCode);
        S.currentEntries = entries;
        S.removed = []; S.undoStack = [];
        record.retained = entries.map((e) => e.symbol);
        S.viewStage = "current";
      } else {
        const applied = ScreenStages.applyStageResult({ entries: S.currentEntries, stage: config, rows: result.results || [], catalog: CATALOG, runId: record.runId });
        S.currentEntries = applied.entries;
        S.removed = []; S.undoStack = [];
        record.retained = applied.retained; record.dropped = applied.dropped; record.issues = applied.issues;
        S.viewStage = "current";
      }
    } else if (kind === "refine") {
      S.viewStage = "current";
    }
    S.stages.push(record);
    S.terminal = {
      kind: status, stageIndex: index, stageKind: kind, counts: counts, snapshot: snapshot, runId: record.runId,
      error: status === "error" ? (info.error || null) : null, reason: info.reason || result.reason || null,
      remaining: status === "cancelled" ? Math.max(0, (counts.total || 0) - (counts.processed || 0)) : null,
    };
    S.progress = clone(counts);
    S.counts = S.progress;
    S.showConfigErr = false;
    showConfigErrors([]);
    updateStale();
    renderAll();
  }

  // ---- rendering: progress / status -------------------------------------------------------------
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
      text = "正在" + stageLabel(S.runningKind === "refine" ? "refine" : "initial") + "：已处理 " + c.processed + " / " + c.total + " · 成功 " + c.succeeded + " · 跳过 " + c.skipped + " · 失败 " + c.failed + " · 已用 " + elapsed + " s";
    } else if (S.terminal) {
      const t = S.terminal, snap = t.snapshot || {};
      pct = c.total ? Math.round((c.processed / c.total) * 100) : 0;
      let dur = "—";
      if (typeof snap.startedAt === "number" && typeof snap.endedAt === "number") dur = ((snap.endedAt - snap.startedAt) / 1000).toFixed(2) + " s";
      const lead = "阶段 " + t.stageIndex + " " + (t.stageIndex === 2 ? "二筛" : "初筛");
      let head = t.kind === "done" ? "完成" : t.kind === "error" ? "运行错误" : "已取消";
      if (t.kind === "cancelled") head += "（原因：" + (t.reason || "cancelled") + "）";
      text = lead + " " + head + "：已处理 " + c.processed + " / " + c.total + " · 成功 " + c.succeeded + " · 跳过 " + c.skipped + " · 失败 " + c.failed + " · 耗时 " + dur;
    } else {
      text = "未运行（配置初筛条件后点击“开始初筛”）";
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
    if (S.running) return { kind: "running", text: "正在" + stageLabel(S.runningKind === "refine" ? "refine" : "initial") + "…" };
    if (!S.stages.length) return { kind: "idle", text: "" };
    const last = S.stages[S.stages.length - 1];
    const c = last.counts || {};
    const label = "阶段 " + last.index + " " + last.label;
    if (last.status === "cancelled") {
      const rem = Math.max(0, (c.total || 0) - (c.processed || 0));
      return { kind: "cancelled", text: label + "已取消：已处理 " + (c.processed || 0) + "/" + (c.total || 0) + "，成功 " + (c.succeeded || 0) + "，跳过 " + (c.skipped || 0) + "，失败 " + (c.failed || 0) + "，剩余 " + rem + " 个未处理（当前 List 未变更）。" };
    }
    if (last.status === "error") {
      const code = (last.error && last.error.code) || "error";
      const msg = (last.error && last.error.message) || "";
      return { kind: "run_error", text: label + "运行错误（" + code + "）：" + msg + "（当前 List 未变更）" };
    }
    const total = c.total || 0;
    if (total === 0) return { kind: "no_targets", text: label + "：空范围（0 个目标，未发 bars 请求）。" };
    const parts = "成功 " + (c.succeeded || 0) + "，跳过 " + (c.skipped || 0) + "，失败 " + (c.failed || 0);
    if (last.index === 1) {
      if (last.matched === 0) return { kind: "no_match", text: label + "完成：无命中；扫描 " + total + " 个标的（" + parts + "）；当前结果 List 为空。" };
      return { kind: "done_matched", text: label + "完成：命中 " + last.matched + " / " + total + "（" + parts + "）；命中已进入当前结果 List，可继续二筛。" };
    }
    if (last.matched === 0) return { kind: "no_match", text: label + "完成：当前保留 0 / " + total + "（" + parts + "）；上一阶段保留的标的未通过二筛。" };
    return { kind: "done_matched", text: label + "完成：当前保留 " + last.matched + " / " + total + "（" + parts + "）。" };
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

  function renderStageBar() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrStageBar"); if (!el) return;
    if (!S.stages.length) {
      el.innerHTML = '<div class="scr-dim">尚未运行：完成初筛后这里显示每个阶段的条件快照与输入/输出计数（只读）。</div>';
      return;
    }
    el.innerHTML = S.stages.map((rec) => {
      const cfg = rec.config || {};
      const sigs = (cfg.signals || []).map((s) => s.displayName || s.fieldId).join(" / ") || "—";
      const param = cfg.parameterSource === "chart_instance" ? "图表实例" : "默认参数";
      const when = rec.finishedAt || rec.endedAt || rec.startedAt || 0;
      return '<div class="scr-stagerec" data-stage-index="' + rec.index + '" data-record-id="' + esc(stageRecordKey(rec)) + '" data-status="' + esc(rec.status) + '" data-run-id="' + esc(rec.runId) + '">' +
        "<b>阶段 " + rec.index + " " + esc(rec.label) + '</b> <span class="scr-dim">' + esc(fmtTime(when)) + " · run " + esc(shortHash(rec.runId || stageRecordKey(rec))) + "</span> " +
        esc((cfg.scriptLabel || cfg.scriptId || "—") + " @" + (cfg.timeframe || "—") + " · 信号 " + sigs + " · within=" + String(cfg.within) + " · 参数 " + param + (cfg.parameterFallbackReason ? "（回退：" + cfg.parameterFallbackReason + "）" : "")) +
        " → 输入 " + rec.inputTotal + "，命中 " + rec.matched + "（成功 " + rec.succeeded + "，跳过 " + rec.skipped + "，失败 " + rec.failed + "）" +
        (rec.status !== "done" ? " · 状态 " + esc(rec.status) : "") +
        "</div>";
    }).join("");
  }

  function renderStageSelect() {
    if (!S.dom) return;
    const sel = S.dom.querySelector("#scrStageView"); if (!sel) return;
    let html = '<option value="current">当前结果 List（' + S.currentEntries.length + "）</option>";
    for (const rec of S.stages) {
      const when = rec.finishedAt || rec.endedAt || rec.startedAt || 0;
      const statusTxt = rec.status && rec.status !== "done" ? " · " + esc(rec.status) : "";
      html += '<option value="' + esc(stageRecordKey(rec)) + '" data-stage-index="' + rec.index + '" data-run-id="' + esc(rec.runId || "") + '">阶段 ' + rec.index + " " + esc(rec.label) + " · " + esc(fmtTime(when)) + "（只读：命中 " + rec.matched + " / 输入 " + rec.inputTotal + statusTxt + "）</option>";
    }
    sel.innerHTML = html;
    if (S.viewStage !== "current" && !S.stages.some((r) => stageRecordKey(r) === S.viewStage)) S.viewStage = "current";
    sel.value = S.viewStage;
  }

  // ---- current list: table / removed -----------------------------------------------------------
  function entryPrimaryStage(entry) {
    const stages = entry && Array.isArray(entry.stages) ? entry.stages : [];
    return stages.length ? stages[stages.length - 1] : null;
  }
  function entryPrimaryHit(entry) {
    const s = entryPrimaryStage(entry);
    if (!s) return null;
    return s.hit || (s.hits && s.hits[0]) || null;
  }
  function sortEntries(entries) {
    const key = S.sort.key, dir = S.sort.dir;
    return entries.slice().sort((a, b) => {
      let d;
      if (key === "code") d = sortByCode(a, b);
      else if (key === "name") { const x = String(a.name || ""), y = String(b.name || ""); d = x < y ? -1 : x > y ? 1 : 0; }
      else if (key === "exchange") { const x = String(a.exchange || ""), y = String(b.exchange || ""); d = x < y ? -1 : x > y ? 1 : 0; }
      else if (key === "stage") d = (a.stage || 0) - (b.stage || 0);
      else if (key === "script") { const sa = entryPrimaryStage(a) || {}, sb = entryPrimaryStage(b) || {}; const x = String(sa.scriptId || "") + "|" + String(sa.timeframe || ""), y = String(sb.scriptId || "") + "|" + String(sb.timeframe || ""); d = x < y ? -1 : x > y ? 1 : 0; }
      else d = sortByCode(a, b);
      if (d === 0) d = sortByCode(a, b);
      return d * dir;
    });
  }

  function renderTable() {
    if (!S.open || !S.dom) return;
    const tb = S.dom.querySelector("#scrTbody"); if (!tb) return;
    S.dom.querySelectorAll("#scrTable th[data-sort]").forEach((th) => {
      const arr = th.querySelector(".arr");
      if (arr) arr.textContent = th.dataset.sort === S.sort.key ? (S.sort.dir > 0 ? "▲" : "▼") : "";
    });
    const entries = sortEntries(S.currentEntries || []);
    if (!entries.length) {
      const msg = S.running ? "等待结果…" : S.stages.length ? "当前结果 List 为空（可查看阶段记录或恢复已移除标的）" : "尚未运行：命中标的会进入当前结果 List";
      tb.innerHTML = '<tr class="scr-emptyrow"><td colspan="10">' + esc(msg) + "</td></tr>";
      return;
    }
    const html = [];
    for (const e of entries) {
      const st = entryPrimaryStage(e) || {};
      const hit = entryPrimaryHit(e);
      const bar = hit && hit.matchedBar ? hit.matchedBar : null;
      const selCls = S.link && S.link.symbol === e.symbol && S.link.tf === st.timeframe ? ' class="selected"' : "";
      html.push(
        '<tr data-symbol="' + esc(e.symbol) + '" data-code="' + esc(e.code) + '" data-stage="' + esc(String(st.stage || "")) +
        '" data-state="matched" data-hit-field="' + esc(hit ? hit.field : "") + '" data-hit-direction="' + esc(hit ? hit.direction : "") +
        '"' + selCls + ' title="' + esc(ScreenStages.entrySummary(e)) + '">' +
          "<td>" + esc(e.code) + "</td>" +
          "<td>" + esc(e.name) + "</td>" +
          "<td>" + esc(e.exchange) + "</td>" +
          "<td>" + esc(st.stage === 2 ? "二筛" : "初筛") + "</td>" +
          "<td>" + esc((st.scriptId || "—") + " · " + (st.timeframe || "—")) + "</td>" +
          "<td>" + esc(hit ? hit.displayName || hit.field : "—") + "</td>" +
          "<td>" + esc(hit ? ScreenStages.directionLabel(hit.direction, "") : "—") + "</td>" +
          '<td data-bar-time="' + (bar ? esc(String(bar.time)) : "") + '">' + esc(bar ? fmtTime(bar.time) : "—") + "</td>" +
          '<td data-bar-close="' + (bar ? esc(String(bar.close)) : "") + '">' + esc(bar ? String(bar.close) : "—") + "</td>" +
          '<td><button class="btn scr-mini" data-remove="' + esc(e.symbol) + '">移除</button></td>' +
        "</tr>"
      );
    }
    tb.innerHTML = html.join("");
  }

  function renderRemoved() {
    if (!S.dom) return;
    const wrap = S.dom.querySelector("#scrRemovedWrap"); if (!wrap) return;
    if (!S.removed.length) { wrap.innerHTML = ""; return; }
    let html = '<div class="scr-removed" data-count="' + S.removed.length + '"><div class="scr-dim"><b>已手动移除（' + S.removed.length + "）</b>：只作用于当前筛选会话；可逐个恢复或撤销上一步。</div>";
    for (const item of S.removed) {
      const e = item.entry || {};
      html += '<div class="scr-removedrow" data-symbol="' + esc(e.symbol) + '" data-code="' + esc(e.code) + '"><span>' + esc((e.code || e.symbol) + " " + (e.name || "")) + '</span><span class="scr-dim">' + esc(ScreenStages.entrySummary(e)) + '</span><button class="btn scr-mini" data-restore="' + esc(e.symbol) + '">恢复</button></div>';
    }
    html += "</div>";
    wrap.innerHTML = html;
  }

  function removeEntry(symbol) {
    if (S.running) return;
    const idx = S.currentEntries.findIndex((e) => e.symbol === symbol);
    if (idx < 0) return;
    const entry = S.currentEntries.splice(idx, 1)[0];
    S.removed.push({ entry: entry, removedAt: Date.now() });
    S.undoStack.push({ type: "remove", symbol: symbol });
    renderAll();
  }
  function restoreEntry(symbol) {
    if (S.running) return;
    const i = S.removed.findIndex((x) => x.entry && x.entry.symbol === symbol);
    if (i < 0) return;
    const item = S.removed.splice(i, 1)[0];
    S.currentEntries.push(item.entry);
    S.currentEntries.sort(sortByCode);
    S.undoStack.push({ type: "restore", symbol: symbol });
    renderAll();
  }
  function undoLast() {
    if (S.running) return;
    const op = S.undoStack.pop();
    if (!op) return;
    if (op.type === "remove") {
      const i = S.removed.findIndex((x) => x.entry && x.entry.symbol === op.symbol);
      if (i >= 0) { const item = S.removed.splice(i, 1)[0]; S.currentEntries.push(item.entry); S.currentEntries.sort(sortByCode); }
    } else if (op.type === "restore") {
      const i = S.currentEntries.findIndex((e) => e.symbol === op.symbol);
      if (i >= 0) { const e = S.currentEntries.splice(i, 1)[0]; S.removed.push({ entry: e, removedAt: Date.now() }); }
    }
    renderAll();
  }

  // ---- stage record view (read-only) -----------------------------------------------------------
  function renderStageTable() {
    if (!S.open || !S.dom) return;
    const tb = S.dom.querySelector("#scrStageTbody"); if (!tb) return;
    const rec = S.stages.find((r) => stageRecordKey(r) === S.viewStage);
    if (!rec) { tb.innerHTML = '<tr class="scr-emptyrow"><td colspan="7">没有该阶段记录</td></tr>'; return; }
    const rows = (rec.rows || []).filter((r) => S.viewShowAll || !(r.status === "ok" && r.matched === false));
    if (!rows.length) { tb.innerHTML = '<tr class="scr-emptyrow"><td colspan="7">该阶段没有可显示的行</td></tr>'; return; }
    const html = rows.map((row) => {
      const inst = S.poolBySymbol[row.symbol] || {};
      const hits = ScreenStages.hitsOfRow(row, CATALOG);
      const ev = ScreenStages.evaluatedBarOfRow(row);
      const state = row.status === "ok" ? (row.matched === true ? "命中" : "未命中") : ((row.issues || []).map((x) => x.code).join(",") || "issue");
      const cls = row.status === "ok" ? (row.matched === true ? "st-matched" : "st-not_matched") : "st-issue";
      const hitTxt = hits.length ? hits.map((h) => h.displayName + "（" + ScreenStages.directionLabel(h.direction, "") + "）@" + fmtBar(h.matchedBar)).join("; ") : "—";
      return '<tr data-symbol="' + esc(row.symbol) + '" data-state="' + esc(cls) + '" title="' + esc(ScreenStages.stageLabel(rec.index) + " 阶段记录 · " + rec.runId) + '">' +
        "<td>" + esc(inst.code || row.symbol) + "</td><td>" + esc(inst.name || "") + "</td><td>" + esc(inst.exchange || "") + "</td>" +
        '<td class="' + esc(cls) + '">' + esc(state) + "</td><td>" + esc(hitTxt) + "</td>" +
        "<td>" + esc(hits.length && hits[0].matchedBar ? fmtBar(hits[0].matchedBar) : "—") + "</td><td>" + esc(ev ? fmtBar(ev) : "—") + "</td></tr>";
    }).join("");
    tb.innerHTML = html;
  }

  function renderResultViews() {
    if (!S.dom) return;
    const showCurrent = S.viewStage === "current";
    const cur = S.dom.querySelector("#scrCurrentWrap"); if (cur) cur.hidden = !showCurrent;
    const sv = S.dom.querySelector("#scrStageViewWrap"); if (sv) sv.hidden = showCurrent;
    const csv = S.dom.querySelector("#scrCsv"); if (csv) csv.disabled = !showCurrent || !S.currentEntries.length || S.running;
    if (showCurrent) renderTable(); else renderStageTable();
  }

  // ---- stale ------------------------------------------------------------------------------------
  function updateStale() {
    if (!S.stages.length) {
      S.stale = { stale: false, changed: [], stages: [], reason: "no_snapshot" };
      renderStale();
      return;
    }
    const changed = [], staleStages = [];
    for (const rec of S.stages) {
      const cand = clone(rec.snapshot);
      const base = stageCandidate(rec.kind);
      cand.timeframe = base.timeframe;
      cand.lookback = base.lookback;
      cand.conditions = base.conditions;
      cand.logic = base.logic;
      cand.scriptConfigs = base.scriptConfigs;
      if (rec.kind === "initial") {
        cand.exchanges = base.exchanges;
        if (base.poolVersion) cand.poolVersion = base.poolVersion;
        if (base.products) cand.products = base.products; else delete cand.products;
      }
      const c = ScreenSnapshot.changedStaleFields(rec.snapshot, cand);
      if (rec.kind === "initial") {
        const pa = (rec.snapshot.products || []).join(","), pb = (base.products || []).join(",");
        if (pa !== pb && c.indexOf("products") < 0) c.push("products");
      }
      if (c.length) {
        staleStages.push(rec.index);
        for (const k of c) if (changed.indexOf(k) < 0) changed.push(k);
      }
    }
    S.stale = changed.length ? { stale: true, changed: changed, stages: staleStages, reason: "snapshot_fields_changed" }
      : { stale: false, changed: [], stages: [], reason: null };
    renderStale();
  }

  function renderStale() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrStale"); if (!el) return;
    const st = S.stale || {};
    const changed = Array.isArray(st.changed) ? st.changed : [];
    if (st.stale && S.stages.length) {
      el.hidden = false; el.dataset.stale = "1"; el.dataset.changed = changed.join(","); el.dataset.stages = (st.stages || []).join(",");
      el.innerHTML = "<span>配置已变更，阶段 " + esc((st.stages || []).join("、")) + " 记录相对当前配置已过期（stale：" + esc(changed.join(", ")) + "）。不会自动重跑；重新运行会生成新的阶段记录。</span>" +
        '<button id="scrStaleRerun" class="btn scr-mini"' + (S.running ? " disabled" : "") + ">重新初筛</button>";
      const b = el.querySelector("#scrStaleRerun");
      if (b) b.onclick = () => startStage("initial");
    } else {
      el.hidden = true; el.dataset.stale = "0"; el.dataset.changed = ""; el.dataset.stages = ""; el.textContent = "";
    }
  }

  function renderLog() {
    if (!S.open || !S.dom) return;
    const el = S.dom.querySelector("#scrLog"); if (!el) return;
    let status = "empty", text = "";
    const last = S.stages.length ? S.stages[S.stages.length - 1] : null;
    if (S.running) {
      status = "pending"; text = "前向记录：运行完成后提交（POST /api/screening/log，按 runId 幂等）。";
    } else if (!last) {
      status = "empty"; text = "前向记录：空（尚未运行；每个阶段完成后自动提交 run 记录与触发行）。";
    } else if (last.status !== "done") {
      const ls = S.logState;
      status = "skipped";
      text = "前向记录：未提交（" + ((ls && ls.reason) || (last.status === "cancelled" ? "run_cancelled" : "run_error")) + "）。";
    } else if (!S.logState) {
      status = "pending"; text = "前向记录：待提交（pending）…";
    } else {
      const ls = S.logState;
      status = ls.status || "pending";
      if (status === "ok") text = "前向记录已提交（HTTP " + (ls.httpStatus || 200) + "，runId " + (ls.runId || last.runId || "") + "）。";
      else if (status === "failed") text = "前向记录提交失败：" + (ls.error || "unknown") + (ls.httpStatus ? "（HTTP " + ls.httpStatus + "）" : "") + "；不阻塞筛选结果。";
      else if (status === "skipped") text = "前向记录未提交（跳过：" + (ls.reason || "") + "）。";
      else text = "前向记录：待提交（pending）…";
    }
    el.dataset.status = status;
    el.textContent = text;
  }

  // ---- named lists ----------------------------------------------------------------------------
  async function loadLists() {
    try {
      const res = await window.fetch("/api/screening/lists", { cache: "no-store", headers: { Accept: "application/json" } });
      if (!res || !res.ok) throw coded("lists_failed", "GET /api/screening/lists HTTP " + (res ? res.status : "?"));
      const j = await res.json();
      S.lists = Array.isArray(j && j.lists) ? j.lists : [];
      S.listsError = null;
    } catch (e) {
      S.listsError = { code: (e && e.code) || "lists_failed", message: msgOf(e) };
      S.lists = [];
    }
    if (S.open) renderLists();
  }

  function setListStatus(text, kind) {
    S.saveStatus = text ? { text: text, kind: kind || "info" } : null;
    renderListStatus();
  }
  function renderListStatus() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrListStatus"); if (!el) return;
    const st = S.saveStatus;
    el.textContent = st ? st.text : (S.listsError ? "List 读取失败（" + S.listsError.code + "）：" + S.listsError.message : "");
    el.dataset.kind = st ? st.kind : (S.listsError ? "error" : "");
  }

  function renderLists() {
    if (!S.dom) return;
    const sel = S.dom.querySelector("#scrListSelect"); if (!sel) return;
    if (S.listSelected && !S.lists.some((l) => l.id === S.listSelected)) { S.listSelected = ""; S.listView = null; S.listViewId = ""; }
    let html = '<option value="">新建 List…</option>';
    for (const l of S.lists) html += '<option value="' + esc(l.id) + '"' + (l.id === S.listSelected ? " selected" : "") + ">" + esc(l.name) + "（" + l.count + " 个 · " + esc(l.contractType === "main_continuous" ? "主连" : "月份合约") + "）</option>";
    sel.innerHTML = html;
    sel.value = S.listSelected;
    const nameWrap = S.dom.querySelector("#scrNewNameWrap");
    if (nameWrap) nameWrap.hidden = !!S.listSelected;
    renderSaveInfo();
    renderListView();
    renderListStatus();
    updateButtons();
  }

  function renderSaveInfo() {
    if (!S.dom) return;
    const el = S.dom.querySelector("#scrSaveInfo"); if (!el) return;
    const sum = ScreenStages.saveSummary(S.currentEntries);
    el.dataset.count = String(sum.count);
    el.dataset.contractType = sum.contractType;
    const ctPool = S.pool ? (S.pool.contractType === "main_continuous" ? "主连合约（main_continuous）" : "月份合约（listed_month）") : "—";
    let text = "将保存 " + sum.count + " 个标的 · 合约类型：" + ctPool + "（" + sum.contractType + "）· 按准确合约代码去重";
    if (S.listSelected) {
      const l = S.lists.find((x) => x.id === S.listSelected);
      if (l) text += " · 追加到已有 List「" + l.name + "」（现有 " + l.count + " 个标的）";
    }
    el.textContent = text;
  }

  async function loadListView(id) {
    try {
      const res = await window.fetch("/api/screening/lists?id=" + encodeURIComponent(id), { cache: "no-store", headers: { Accept: "application/json" } });
      const j = await res.json().catch(() => null);
      if (!res || !res.ok || !j || !j.list) throw coded("list_get_failed", (j && j.error) || ("HTTP " + (res ? res.status : "?")));
      if (S.listSelected !== id) return;
      S.listView = j.list; S.listViewId = id;
      renderListView();
    } catch (e) {
      if (S.listSelected === id) setListStatus("读取 List 明细失败：" + codedText(e), "error");
    }
  }

  function renderListView() {
    if (!S.dom) return;
    const wrap = S.dom.querySelector("#scrListViewWrap"); if (!wrap) return;
    const list = S.listView;
    if (!list || S.listSelected !== S.listViewId) { wrap.hidden = true; return; }
    wrap.hidden = false;
    const title = S.dom.querySelector("#scrListViewTitle");
    if (title) title.textContent = "List「" + list.name + "」· " + (list.entries || []).length + " 个标的 · " + (list.contractType === "main_continuous" ? "主连合约" : "月份合约");
    const box = S.dom.querySelector("#scrListView");
    const entries = Array.isArray(list.entries) ? list.entries : [];
    if (!entries.length) { box.innerHTML = '<div class="scr-dim">（空 List）</div>'; return; }
    box.innerHTML = entries.map((e) => (
      '<div class="scr-listrow" data-code="' + esc(e.code) + '"><button class="btn scr-mini" data-open-entry="' + esc(e.code || e.symbol) + '">打开到图表</button>' +
      "<b>" + esc((e.code || e.symbol) + " " + (e.name || "")) + "</b>" +
      '<span class="scr-dim">' + esc(ScreenStages.entrySummary(e)) + "</span></div>"
    )).join("");
  }

  async function saveToList() {
    if (!S.open || S.running || S.saving || !S.currentEntries.length) return;
    const existing = S.listSelected ? S.lists.find((l) => l.id === S.listSelected) : null;
    let name = "";
    if (!existing) {
      const inp = S.dom.querySelector("#scrListName");
      name = inp ? String(inp.value || "").trim() : "";
      if (!name) { setListStatus("请填写新 List 名称", "error"); return; }
    }
    S.saving = true; updateButtons();
    const entries = clone(S.currentEntries);
    const payload = { entries: entries, contractType: S.pool ? S.pool.contractType : "listed_month" };
    if (existing) payload.listId = existing.id; else payload.name = name;
    payload.meta = { savedFrom: "screen-v2", stageCount: S.stages.length, sourceRunId: entries.length ? entries[0].sourceRunId : "" };
    try {
      const res = await window.fetch("/api/screening/lists/save", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload),
      });
      let j = null; try { j = await res.json(); } catch (_) {}
      if (!res || !res.ok || !j || j.ok !== true) { setListStatus("保存失败：" + ((j && j.error) || ("HTTP " + (res ? res.status : "?"))), "error"); return; }
      const skipped = Array.isArray(j.skipped) ? j.skipped : [];
      const byReason = {};
      for (const s of skipped) byReason[s.reason] = (byReason[s.reason] || 0) + 1;
      const reasonTxt = Object.keys(byReason).map((r) => r + "×" + byReason[r]).join(", ");
      S.listSelected = j.id;
      const inp = S.dom.querySelector("#scrListName"); if (inp) inp.value = "";
      const msg = "已保存到 List「" + ((j.list && j.list.name) || (existing ? existing.name : name)) + "」：新增 " + ((j.added && j.added.length) || 0) + " 个" + (skipped.length ? "，跳过 " + skipped.length + " 个（" + reasonTxt + "）" : "");
      await loadLists();
      await loadListView(j.id);
      setListStatus(msg, "ok");
    } catch (e) {
      setListStatus("保存失败：" + msgOf(e), "error");
    } finally {
      S.saving = false;
      if (S.open && S.dom) updateButtons();
    }
  }

  async function deleteList() {
    if (!S.listSelected) return;
    try {
      const res = await window.fetch("/api/screening/lists/delete", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ id: S.listSelected }),
      });
      const j = await res.json().catch(() => null);
      if (!res || !res.ok) { setListStatus("删除失败：" + ((j && j.error) || ("HTTP " + (res ? res.status : "?"))), "error"); return; }
      const was = S.listSelected;
      S.listSelected = ""; S.listView = null; S.listViewId = "";
      await loadLists();
      setListStatus("已删除 List " + was, "ok");
    } catch (e) { setListStatus("删除失败：" + msgOf(e), "error"); }
  }

  // ---- CSV ---------------------------------------------------------------------------------------
  function csvEscape(v) {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function buildCsvFromEntries(entries) {
    const head = ["code", "symbol", "name", "exchange", "contractType", "stage", "scriptId", "scriptVersion", "scriptHash",
      "timeframe", "within", "parameters", "parametersHash", "parameterSource", "signalField", "signalDisplayName",
      "direction", "signalKind", "signalBarTime", "signalBarClose", "evaluatedBarTime", "evaluatedBarClose",
      "sourceRunId", "hitSummary", "stagesJson"];
    const lines = [head.join(",")];
    for (const e of (entries || [])) {
      const st = entryPrimaryStage(e) || {};
      const hit = entryPrimaryHit(e) || {};
      const bar = hit.matchedBar || {};
      const ev = st.evaluatedBar || {};
      lines.push([
        e.code, e.symbol, e.name, e.exchange, e.contractType, e.stage, st.scriptId, st.scriptVersion, st.scriptHash,
        st.timeframe, st.within, JSON.stringify(st.parameters || {}), st.parametersHash, st.parameterSource,
        hit.field || "", hit.displayName || "", hit.direction || "", hit.signalKind || "",
        bar.time === undefined ? "" : bar.time, bar.close === undefined ? "" : bar.close,
        ev.time === undefined ? "" : ev.time, ev.close === undefined ? "" : ev.close,
        e.sourceRunId || "", ScreenStages.entrySummary(e), JSON.stringify(e.stages || []),
      ].map(csvEscape).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }
  function exportCsv() {
    if (!S.open || !S.dom || !S.currentEntries.length) return;
    const csv = buildCsvFromEntries(S.currentEntries);
    S.lastCsv = csv;
    let ok = true;
    try {
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "screen_list_" + Date.now() + ".csv";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
    } catch (_) { ok = false; }
    const el = S.dom.querySelector("#scrCsvStatus");
    if (el) el.textContent = "已生成 CSV（" + S.currentEntries.length + " 行）" + (ok ? "" : "（下载触发失败，内容已生成）");
    renderTable();
  }

  // ---- chart linkage & overlay -------------------------------------------------------------------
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
    el.dataset.code = l.code || "";
    el.dataset.tf = l.tf || "";
    el.dataset.stage = l.stage === null || l.stage === undefined ? "" : String(l.stage);
    el.dataset.scriptId = l.scriptId || "";
    el.dataset.signalField = l.signalField || "";
    el.dataset.direction = l.direction || "";
    el.dataset.overlayId = l.overlayId || "";
    el.dataset.mismatch = l.mismatch ? "1" : "0";
    if (l.expected && l.expected.scriptHash) el.dataset.scriptHash = l.expected.scriptHash; else delete el.dataset.scriptHash;
    if (l.expected && l.expected.parametersHash) el.dataset.parametersHash = l.expected.parametersHash; else delete el.dataset.parametersHash;
    if (l.actual && l.actual.scriptHash) el.dataset.actualScriptHash = l.actual.scriptHash; else delete el.dataset.actualScriptHash;
    const parts = [];
    if (l.code || l.symbol) parts.push("图表：" + esc(l.code || l.symbol) + (l.code && l.symbol && l.code !== l.symbol ? "（" + esc(l.symbol) + "）" : "") + " · " + esc(l.tf || ""));
    if (l.status === "switching") parts.push("切换中…");
    if (l.note) parts.push(esc(l.note));
    if (l.title) parts.push("脚本：" + esc(l.title));
    if (l.overlayId) parts.push("overlay " + esc(l.overlayId));
    if (l.expected && l.expected.scriptHash) parts.push("scriptHash " + esc(shortHash(l.expected.scriptHash)) + " · parametersHash " + esc(shortHash(l.expected.parametersHash)));
    let html = "<div>" + parts.join(" · ") + "</div>";
    if (l.summary) html += '<div class="scr-linksummary" data-link-summary="1">' + esc(l.summary) + "</div>";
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
    if (id) { postOverlayRemove(id); S.link.overlayId = null; }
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
      S.link.note = (m.pending ? "已叠加脚本 overlay（等待首个数据结果）" : "已叠加脚本 overlay");
    } else {
      S.link.status = "overlay_error";
      S.link.error = "脚本无法在图表端加载：" + (m.error || "图表拒绝（ok:false）") + "（导航与信号摘要已保留）";
    }
    renderLink();
    renderTable();
  }

  function onWindowMessage(e) {
    if (!e || e.origin !== location.origin || !e.data) return;
    const d = e.data;
    const overlayReply = d.evt === "pine" && typeof d.key === "string" && d.key.indexOf(OVERLAY_KEY_PREFIX) === 0;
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
        addOverlayForLink({ seq: p.seq, symbol: p.symbol, tf: p.tf, stageEntry: p.stageEntry });
      }
    }
  }

  async function addOverlayForLink(ctx) {
    if (!S.open || ctx.seq !== S.linkSeq) return;
    const seq = ctx.seq, stageEntry = ctx.stageEntry || {};
    const setLink = (status, extra) => {
      if (!S.link || S.link.seq !== seq) return;
      S.link.status = status; S.link.note = "";
      if (extra) Object.assign(S.link, extra);
      renderLink();
    };
    const scriptHash = stageEntry.scriptHash, scriptId = stageEntry.scriptId;
    const params = stageEntry.parameters || {};
    if (!scriptHash || !scriptId) {
      setLink("overlay_error", { error: "阶段记录缺少脚本哈希/ID，无法叠加脚本 overlay（导航与信号摘要已保留）" });
      return;
    }
    const warnings = [];
    let cur;
    try { cur = await loadScriptSourceByHash(scriptHash); }
    catch (e) {
      if (S.link && S.link.seq === seq) setLink("overlay_error", { error: "脚本无法在图表端加载：" + codedText(e) + "（导航与信号摘要已保留）" });
      return;
    }
    if (!S.open || seq !== S.linkSeq) return;
    if (cur.hash !== scriptHash) warnings.push("当前脚本副本 sha256 " + cur.hash + " 与记录 scriptHash " + scriptHash + " 不一致：无法保证逐值复现");
    let phOk = false;
    try { phOk = ScreenContract.parametersHash(params) === stageEntry.parametersHash; } catch (_) {}
    if (!phOk) warnings.push("记录 parametersHash 与 parameters 不一致：无法保证逐值复现");
    const frameWin = window.HubScreenHost && window.HubScreenHost.frameWindow();
    if (!frameWin) { setLink("overlay_error", { error: "图表 iframe 不可用，未叠加脚本 overlay（导航与信号摘要已保留）" }); return; }
    const key = OVERLAY_KEY_PREFIX + seq;
    const timer = setTimeout(() => {
      const p = S.overlayPending;
      if (p && p.key === key) {
        S.overlayPending = null;
        rememberCancelledOverlayKey(key);
        if (S.link && S.link.seq === seq) {
          S.link.status = "overlay_error";
          S.link.error = "脚本 overlay 未在 15 s 内确认（图表未回复），不视为成功（导航与信号摘要已保留）";
          renderLink();
        }
      }
    }, 15000);
    S.overlayPending = { key: key, seq: seq, timer: timer };
    S.link.expected = { scriptId: scriptId, scriptHash: scriptHash, parameters: clone(params), parametersHash: stageEntry.parametersHash };
    S.link.actual = { scriptId: scriptId, scriptHash: cur.hash, parametersHash: phOk ? stageEntry.parametersHash : null };
    S.link.warning = warnings.join("；");
    S.link.mismatch = warnings.length > 0;
    S.link.status = "adding";
    S.link.note = "正在叠加脚本 overlay…";
    renderLink();
    try {
      frameWin.postMessage({ cmd: "pine:add", key: key, source: cur.source, inputs: clone(params), props: {} }, location.origin);
    } catch (e) {
      clearTimeout(timer); S.overlayPending = null;
      rememberCancelledOverlayKey(key);
      setLink("overlay_error", { error: "发送 pine:add 失败：" + msgOf(e) + "（导航与信号摘要已保留）" });
    }
  }

  // Click a current-list row or a saved-list entry: switch the chart to the EXACT contract code and the
  // hit stage's timeframe, show the stage/script/signal summary, then try to add the overlay.
  function linkEntry(entry, stageNo) {
    const host = window.HubScreenHost;
    if (!S.open || !entry) return;
    const stages = Array.isArray(entry.stages) ? entry.stages : [];
    let st = null;
    if (stageNo !== undefined && stageNo !== null) st = stages.find((x) => String(x.stage) === String(stageNo)) || null;
    if (!st) st = stages.length ? stages[stages.length - 1] : null;
    if (!st) { showLinkError("该标的没有可用的信号记录，无法联动"); return; }
    const hit = st.hit || (st.hits && st.hits[0]) || null;
    const symbol = entry.symbol, code = entry.code || entry.symbol, tf = st.timeframe;
    if (!symbol || !tf) { showLinkError("结果行缺少 symbol 或 timeframe，无法联动"); return; }
    if (!host || typeof host.setChartMarket !== "function") { showLinkError("图表宿主不可用，无法切换图表"); return; }
    const seq = ++S.linkSeq;
    let before = null;
    try { before = host.chartMarket ? host.chartMarket() : null; } catch (_) { before = null; }
    const sameMarket = !!(before && before.symbol === symbol && before.tf === tf);
    removeOverlayNow(false);
    let live = false;
    try { live = host.setChartMarket(symbol, tf); }
    catch (e) { showLinkError("切换图表失败：" + msgOf(e)); return; }
    if (!S.open || seq !== S.linkSeq) return;
    S.link = {
      seq: seq, symbol: symbol, code: code, tf: tf, stage: st.stage, stageLabel: ScreenStages.stageLabel(st.stage),
      scriptId: st.scriptId || "", signalField: hit ? hit.field : null, signalLabel: hit ? (hit.displayName || hit.field) : "",
      direction: hit ? hit.direction : "", signalKind: hit ? hit.signalKind : "",
      signalBar: hit && hit.matchedBar ? clone(hit.matchedBar) : null,
      evaluatedBar: st.evaluatedBar ? clone(st.evaluatedBar) : null,
      summary: ScreenStages.hitSummary({ stages: [st] }),
      status: "switching", warning: "", error: "", mismatch: false, overlayId: null,
      title: "", note: "", expected: null, actual: null,
    };
    renderLink();
    renderTable();
    if (!hit) { S.link.status = "linked_no_signal"; S.link.note = "该阶段记录没有命中信号（仅导航）"; renderLink(); return; }
    const ctx = { seq: seq, symbol: symbol, tf: tf, stageEntry: st };
    if (live && sameMarket) { addOverlayForLink(ctx); return; }
    S.link.note = "等待图表切换到 " + code + " · " + tf + "…";
    renderLink();
    const timer = setTimeout(() => {
      if (S.pendingLoaded && S.pendingLoaded.seq === seq) {
        S.pendingLoaded = null;
        if (S.link && S.link.seq === seq) {
          S.link.status = "overlay_error";
          S.link.error = "等待图表加载超时（未收到 loaded），未叠加脚本 overlay（导航与信号摘要已保留）";
          renderLink();
        }
      }
    }, 8000);
    S.pendingLoaded = { seq: seq, symbol: symbol, tf: tf, stageEntry: st, timer: timer };
  }

  // ---- mount / panel lifecycle -------------------------------------------------------------------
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
        await loadOwnScripts();
        if (gen !== S.gen || !S.open) return;
        renderStageShell("initial"); renderStageShell("refine");
        const ex = await ScreenBrowser.createBrowserExecutor({ catalog: CATALOG });
        if (gen !== S.gen || !S.open) { try { ex.dispose(); } catch (_) {} return; }
        S.executor = ex;
        const runner = new ScreenRunner.ScreenRunner({ executor: ex, catalog: CATALOG, baseUrl: "", fetch: window.fetch.bind(window) });
        S.runner = runner;
        S.offAll = runner.subscribe(onRunnerEvent);
        setEngineState("ready", "");
        renderAll();
        await Promise.all([loadPool(undefined), loadLists()]);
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
    removeOverlayNow(false);
    const runner = S.runner, ex = S.executor;
    S.runId = null;
    S.runner = null; S.executor = null; S.offAll = null;
    try { if (runner) runner.dispose(); } catch (_) {}
    try { if (ex) ex.dispose(); } catch (_) {}
    resetRunState();
    S.pool = null; S.poolBySymbol = {}; S.selectedExchanges = new Set(); S.selectedProducts = new Set(); S.poolSelectionInit = false;
    S.poolError = null; S.poolLoading = false; S.poolFallbackOffer = false;
    S.ownScripts = { loaded: false, list: [] }; S.ownScriptError = null; S.sources = {};
    S.engineState = "idle"; S.engineMessage = ""; S.engineError = "";
    S.lists = []; S.listSelected = ""; S.listView = null; S.listViewId = ""; S.saveStatus = null;
    S.link = emptyLink();
    S.dom = null;
    const dock = document.getElementById("dock");
    if (dock) {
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

  function onChartInputs() {
    if (!S.open || !S.dom) return;
    renderParamInfo("initial");
    renderParamInfo("refine");
  }

  function renderAll() {
    if (!S.open || !S.dom) return;
    renderPoolMeta();
    renderPoolState();
    renderExchanges();
    renderProducts();
    renderNotice();
    renderScopeSummary();
    renderParamInfo("initial");
    renderParamInfo("refine");
    renderProgress();
    renderStatus();
    renderStageBar();
    renderStageSelect();
    renderResultViews();
    renderRemoved();
    renderStale();
    renderLink();
    renderLog();
    renderLists();
    updateStageSummary("initial");
    updateStageSummary("refine");
    updateButtons();
  }

  function getState() {
    const l = S.link || emptyLink();
    const bindingInfo = (kind) => {
      const b = resolveStageBinding(kind);
      return b.ok
        ? { ok: true, mode: b.mode, requestedMode: b.requestedMode, fallbackReason: b.fallbackReason || null, parametersHash: b.parametersHash, summary: b.summary, warnings: b.warnings || [], periodMismatch: !!b.periodMismatch, instance: b.instance || null, sourceAlias: !!b.sourceAlias, matchedSourceHash: b.matchedSourceHash || null }
        : { ok: false, code: b.code || "error", message: b.message || "" };
    };
    return clone({
      open: S.open,
      engineState: S.engineState,
      engineError: S.engineError,
      pool: S.pool ? { contractType: S.pool.contractType, fallbackReason: S.pool.fallbackReason, poolVersion: S.pool.poolVersion, count: (S.pool.instruments || []).length } : null,
      poolError: S.poolError,
      selectedExchanges: currentExchanges(),
      selectedProducts: currentProducts() || [],
      fallbackConfirmed: S.fallbackConfirmed,
      running: S.running,
      runningKind: S.runningKind || null,
      runId: S.runId,
      counts: S.progress,
      terminalKind: S.terminal ? S.terminal.kind : null,
      statusKind: S.statusInfo ? S.statusInfo.kind : "idle",
      statusText: S.statusInfo ? S.statusInfo.text : "",
      stages: S.stages.map((r) => ({
        index: r.index, kind: r.kind, status: r.status, runId: r.runId, recordId: r.recordId || r.runId || "", finishedAt: r.finishedAt || 0, inputTotal: r.inputTotal, processed: r.processed,
        succeeded: r.succeeded, skipped: r.skipped, failed: r.failed, matched: r.matched,
        scriptId: r.config ? r.config.scriptId : "", timeframe: r.config ? r.config.timeframe : "",
        signals: r.config ? r.config.signals.map((s) => s.fieldId) : [], within: r.config ? r.config.within : null,
        parameterSource: r.config ? r.config.parameterSource : "", parametersHash: r.config ? r.config.parametersHash : "",
        snapshot: r.snapshot, retained: r.retained || [], dropped: r.dropped || [],
      })),
      stageCount: S.stages.length,
      current: S.currentEntries.map((e) => ({
        symbol: e.symbol, code: e.code, name: e.name, exchange: e.exchange, stage: e.stage, contractType: e.contractType,
        stages: (e.stages || []).length, summary: ScreenStages.entrySummary(e),
        hitField: (entryPrimaryHit(e) || {}).field || "", direction: (entryPrimaryHit(e) || {}).direction || "",
      })),
      currentCount: S.currentEntries.length,
      removed: S.removed.map((x) => ({ symbol: x.entry.symbol, code: x.entry.code })),
      undoCount: S.undoStack.length,
      viewStage: S.viewStage,
      stale: S.stale,
      sort: S.sort,
      log: S.logState,
      csv: S.lastCsv,
      link: l,
      overlayPending: !!S.overlayPending,
      bindings: { initial: bindingInfo("initial"), refine: bindingInfo("refine") },
      stageDOM: {
        initial: { scriptId: S.stageDOM.initial.scriptId, tf: S.stageDOM.initial.tf, signals: Array.from(S.stageDOM.initial.signals), within: S.stageDOM.initial.within, paramMode: S.stageDOM.initial.paramMode },
        refine: { scriptId: S.stageDOM.refine.scriptId, tf: S.stageDOM.refine.tf, signals: Array.from(S.stageDOM.refine.signals), within: S.stageDOM.refine.within, paramMode: S.stageDOM.refine.paramMode },
      },
      lists: S.lists,
      listsError: S.listsError,
      listSelected: S.listSelected,
      listView: S.listView ? { id: S.listView.id, name: S.listView.name, count: (S.listView.entries || []).length, codes: (S.listView.entries || []).map((e) => e.code) } : null,
      saveStatus: S.saveStatus,
    });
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
      b.title = "Screening: staged scan of the pooled month contracts (initial -> refine -> named list -> chart)";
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

  root.ScreenUI = {
    mount: mount,
    onPanelChange: onPanelChange,
    onChartInputs: onChartInputs,
    renderScreen: renderScreen,
    getState: getState,
    buildCsv: buildCsvFromEntries,
  };
})(typeof window !== "undefined" ? window : globalThis);
