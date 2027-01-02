// Screen v2 staged-screening model: stage configs, signal hits, current-list entries, refine
// application and named-list merging. Pure module: no DOM, no network, no engine import.
//
// A "stage" is one run of the existing runner with ONE condition:
//   { scriptId, timeframe, signals:[fieldId], combination:"or", within, parameters, ... }
// Stage 1 (initial) scans the pool scope; stage 2 (refine) scans only the symbols retained by
// the current list. Stage records are immutable snapshots of inputs/outputs; later stages only
// change the current list, never an earlier stage record.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./contract.js"));
  else root.ScreenStages = factory(root.ScreenContract);
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract) {
  "use strict";

  const STAGE_KINDS = { initial: 1, refine: 2 };
  const MAX_STAGE_SIGNALS = 8;
  const WITHIN_MIN = contract.WITHIN_MIN;
  const WITHIN_MAX = contract.WITHIN_MAX;
  const LIST_CONTRACT_TYPE_LABELS = { listed_month: "月份合约", main_continuous: "主连合约", mixed: "混合合约类型" };

  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
  function stageIndex(kind) { return kind === "refine" ? 2 : 1; }
  function stageKind(index) { return index === 2 ? "refine" : "initial"; }
  function stageLabel(index) { return index === 2 ? "二筛" : "初筛"; }

  function fieldDef(catalog, fieldId) {
    if (!catalog) return null;
    if (typeof catalog.getField === "function") return catalog.getField(fieldId) || null;
    const list = Array.isArray(catalog.fields) ? catalog.fields : [];
    return list.find((f) => f.fieldId === fieldId) || null;
  }

  function signalMeta(catalog, fieldId) {
    const d = fieldDef(catalog, fieldId);
    return {
      fieldId: fieldId,
      outputKey: (contract.scriptFieldParts(fieldId) || {}).outputKey || fieldId,
      displayName: (d && d.displayName) || fieldId,
      direction: (d && d.direction) || "neutral",
      signalKind: (d && d.signalKind) || "signal",
    };
  }

  // One condition for a stage: a single signal field or a same-script group (OR across signals).
  function conditionFromSignals(signals, within) {
    const fs = Array.from(new Set((signals || []).filter((s) => typeof s === "string" && s)));
    if (!fs.length) return null;
    if (fs.length === 1) return { field: fs[0], op: "is_true", within: within };
    return { fields: fs.slice().sort(), op: "is_true", within: within };
  }

  // Normalized stage config stored on records/list entries. Returns {ok, errors, config}.
  function normalizeStageConfig(raw, catalog) {
    const errors = [];
    raw = raw || {};
    const add = (code, path, message) => errors.push({ code: code, path: path, message: message });
    const kind = STAGE_KINDS[raw.kind] ? raw.kind : "initial";
    const index = stageIndex(kind);
    const scriptId = raw.scriptId;
    const script = catalog && typeof catalog.getScript === "function" ? catalog.getScript(scriptId) : null;
    if (!script) add("unknown_script", "scriptId", "unknown screening script " + String(scriptId));
    const timeframe = raw.timeframe;
    if (contract.PERIODS.indexOf(timeframe) < 0) add("invalid_timeframe", "timeframe", "timeframe must be one of " + contract.PERIODS.join(","));
    else if (script && script.supportedPeriods.indexOf(timeframe) < 0) add("script_period_unsupported", "timeframe", "script " + scriptId + " does not support timeframe " + timeframe);
    const signals = [];
    const rawSignals = Array.isArray(raw.signals) ? raw.signals : [];
    if (rawSignals.length < 1) add("no_signals", "signals", "select at least one signal");
    if (rawSignals.length > MAX_STAGE_SIGNALS) add("too_many_signals", "signals", "at most " + MAX_STAGE_SIGNALS + " signals per stage");
    for (const fid of rawSignals) {
      const parts = contract.scriptFieldParts(fid);
      if (!parts || parts.scriptId !== scriptId) { add("signal_script_mismatch", "signals", "signal " + fid + " does not belong to script " + scriptId); continue; }
      const def = fieldDef(catalog, fid);
      if (!def) { add("unknown_field", "signals", "unknown signal field " + fid); continue; }
      if (def.kind !== "event") add("signal_not_event", "signals", "signal " + fid + " is not an event signal");
      signals.push(signalMeta(catalog, fid));
    }
    const within = raw.within;
    if (!Number.isInteger(within) || within < WITHIN_MIN || within > WITHIN_MAX) add("invalid_within", "within", "within must be an integer " + WITHIN_MIN + "-" + WITHIN_MAX);
    if (raw.combination !== undefined && raw.combination !== "or") add("unsupported_combination", "combination", "only OR across selected signals is supported");
    const parameters = isPlainObject(raw.parameters) ? clone(raw.parameters) : (script ? clone(script.defaultParameters) : {});
    let parametersHash = null;
    try { parametersHash = contract.parametersHash(parameters); } catch (e) { add("invalid_parameters", "parameters", String(e.message || e)); }
    const factorSource = raw.parameterSource;
    const parameterSource = factorSource === "chart_instance" ? "chart_instance" : (factorSource === "default" ? "default" : (raw.chartInstance ? "chart_instance" : "default"));
    const lookback = raw.lookback;
    if (lookback !== undefined && (!Number.isInteger(lookback) || lookback < 1)) add("invalid_lookback", "lookback", "lookback must be a positive integer");
    const config = {
      index: index,
      kind: kind,
      label: stageLabel(index),
      scriptId: scriptId || "",
      scriptLabel: script ? script.displayName : String(scriptId || ""),
      scriptVersion: script ? script.version : "",
      scriptHash: script ? script.scriptHash : "",
      timeframe: timeframe || "",
      signals: signals,
      combination: "or",
      within: within,
      parameters: parameters,
      parametersHash: parametersHash,
      parameterSource: parameterSource,
      parameterFallbackReason: raw.parameterFallbackReason || null,
      parameterInstance: isPlainObject(raw.parameterInstance) ? clone(raw.parameterInstance) : null,
      parameterWarnings: Array.isArray(raw.parameterWarnings) ? raw.parameterWarnings.slice() : [],
      chartTimeframe: typeof raw.chartTimeframe === "string" ? raw.chartTimeframe : null,
      lookback: lookback,
    };
    return { ok: errors.length === 0, errors: errors, config: config };
  }

  function evaluatedBarOfRow(row) {
    const conds = row && Array.isArray(row.conditions) ? row.conditions : [];
    for (const c of conds) {
      if (c && isPlainObject(c.evaluatedBar) && Number.isFinite(c.evaluatedBar.time)) {
        return { time: c.evaluatedBar.time, close: c.evaluatedBar.close };
      }
    }
    return null;
  }

  // Every matched signal of one stage row, latest matched bar first.
  function hitsOfRow(row, catalog) {
    const out = [];
    const conds = row && Array.isArray(row.conditions) ? row.conditions : [];
    for (const c of conds) {
      if (!c || c.status !== "matched") continue;
      let matches;
      if (Array.isArray(c.fields) && Array.isArray(c.matches)) matches = c.matches;
      else if (c.field && isPlainObject(c.matchedBar)) matches = [{ field: c.field, matchedBar: c.matchedBar }];
      else matches = [];
      for (const m of matches) {
        if (!m || !isPlainObject(m.matchedBar)) continue;
        const meta = signalMeta(catalog, m.field);
        out.push({
          field: meta.fieldId,
          displayName: meta.displayName,
          direction: meta.direction,
          signalKind: meta.signalKind,
          matchedBar: { time: m.matchedBar.time, close: m.matchedBar.close },
        });
      }
    }
    out.sort((a, b) => (b.matchedBar.time - a.matchedBar.time) || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
    return out;
  }

  function stageHit(stage, hits, evaluatedBar, runId) {
    const primary = hits.length ? hits[0] : null;
    return {
      stage: stage.index,
      stageKind: stage.kind,
      runId: runId || "",
      scriptId: stage.scriptId,
      scriptVersion: stage.scriptVersion,
      scriptHash: stage.scriptHash,
      parameters: clone(stage.parameters),
      parametersHash: stage.parametersHash,
      parameterSource: stage.parameterSource,
      timeframe: stage.timeframe,
      signals: stage.signals.map((s) => s.fieldId),
      combination: stage.combination,
      within: stage.within,
      hit: primary ? clone(primary) : null,
      hits: clone(hits),
      evaluatedBar: evaluatedBar ? clone(evaluatedBar) : null,
    };
  }

  // One entry of the current result list / a saved list.
  function entryFromRow(input) {
    const row = input.row, stage = input.stage, inst = input.instrument || null;
    const hits = hitsOfRow(row, input.catalog);
    return {
      symbol: row.symbol,
      code: inst ? inst.code : row.symbol,
      name: inst ? inst.name : "",
      exchange: inst ? inst.exchange : "",
      contractType: input.contractType || "listed_month",
      addedAt: input.now || 0,
      sourceRunId: input.runId || "",
      stage: stage.index,
      stages: [stageHit(stage, hits, evaluatedBarOfRow(row), input.runId)],
    };
  }

  // Apply a completed refine stage to the current list: only matched ok rows stay; stage hit info is
  // appended to the entry, earlier stage records inside the entry are left untouched (cloned).
  function applyStageResult(input) {
    const entries = Array.isArray(input.entries) ? input.entries : [];
    const rows = Array.isArray(input.rows) ? input.rows : [];
    const stage = input.stage;
    const retained = [], dropped = [], issues = [];
    const rowBySymbol = new Map();
    for (const row of rows) {
      if (!row || !row.symbol) continue;
      if (row.status === "ok" && row.matched === true) {
        retained.push(row.symbol);
        rowBySymbol.set(row.symbol, row);
      } else if (row.status === "issue") {
        issues.push({ symbol: row.symbol, issues: clone(row.issues || []) });
      } else {
        dropped.push(row.symbol);
      }
    }
    const nextEntries = [];
    for (const e of entries) {
      const row = rowBySymbol.get(e.symbol);
      if (!row) continue;
      const ne = clone(e);
      const hits = hitsOfRow(row, input.catalog);
      ne.stages.push(stageHit(stage, hits, evaluatedBarOfRow(row), input.runId));
      ne.stage = stage.index;
      ne.sourceRunId = input.runId || ne.sourceRunId;
      nextEntries.push(ne);
    }
    return { entries: nextEntries, retained: retained, dropped: dropped, issues: issues };
  }

  // Immutable stage record: frozen inputs/outputs of one stage execution.
  function buildStageRecord(input) {
    const result = input.result || {};
    const rows = Array.isArray(result.results) ? clone(result.results) : [];
    const counts = clone(result.counts || { total: 0, processed: 0, succeeded: 0, skipped: 0, failed: 0 });
    const matched = rows.filter((r) => r && r.status === "ok" && r.matched === true).length;
    return {
      index: input.index,
      kind: input.kind,
      label: stageLabel(input.index),
      runId: input.runId || result.runId || "",
      recordId: input.recordId || input.runId || result.runId || "",
      status: input.status || result.status || "done",
      config: clone(input.config),
      snapshot: clone(input.snapshot || result.snapshot || {}),
      counts: counts,
      inputTotal: counts.total || 0,
      processed: counts.processed || 0,
      succeeded: counts.succeeded || 0,
      skipped: counts.skipped || 0,
      failed: counts.failed || 0,
      matched: matched,
      rows: rows,
      retained: Array.isArray(input.retained) ? input.retained.slice() : [],
      dropped: Array.isArray(input.dropped) ? input.dropped.slice() : [],
      issues: Array.isArray(input.issues) ? clone(input.issues) : [],
      error: input.error ? clone(input.error) : null,
      startedAt: input.startedAt || 0,
      endedAt: input.endedAt || 0,
      finishedAt: input.finishedAt || 0,
    };
  }

  // ---- named lists -------------------------------------------------------------------------------

  function entryKey(entry) {
    return String((entry && (entry.code || entry.symbol)) || "");
  }

  // Append incoming entries to an existing list:
  //   * dedupe by exact contract code (never by product / continuous symbol);
  //   * a main-continuous entry never replaces a listed-month entry with the same code;
  //   * duplicates are reported as skipped and existing entries stay unchanged.
  function mergeListEntries(existing, incoming) {
    const out = (Array.isArray(existing) ? existing : []).map(clone);
    const index = new Map(out.map((e, i) => [entryKey(e), i]));
    const added = [], skipped = [];
    for (const raw of (Array.isArray(incoming) ? incoming : [])) {
      const inc = clone(raw);
      const key = entryKey(inc);
      if (!key) { skipped.push({ code: "", reason: "missing_code" }); continue; }
      if (!index.has(key)) {
        index.set(key, out.length);
        out.push(inc);
        added.push(key);
        continue;
      }
      const cur = out[index.get(key)];
      if (inc.contractType === "main_continuous" && cur.contractType === "listed_month") {
        skipped.push({ code: key, reason: "main_continuous_cannot_replace_listed_month" });
      } else if (inc.contractType !== cur.contractType) {
        skipped.push({ code: key, reason: "contract_type_conflict" });
      } else {
        skipped.push({ code: key, reason: "duplicate_code" });
      }
    }
    return { entries: out, added: added, skipped: skipped };
  }

  // What the save button will persist, shown BEFORE saving.
  function saveSummary(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const types = Array.from(new Set(list.map((e) => e.contractType || "listed_month")));
    const contractType = types.length === 1 ? types[0] : types.length > 1 ? "mixed" : types.length === 0 ? "listed_month" : types[0];
    return {
      count: list.length,
      contractTypes: types,
      contractType: contractType,
      contractTypeLabel: LIST_CONTRACT_TYPE_LABELS[contractType] || contractType,
      codes: list.map(entryKey),
    };
  }

  function formatBar(bar) {
    if (!bar || !Number.isFinite(bar.time)) return "—";
    const d = new Date(bar.time);
    const p = (n) => String(n).padStart(2, "0");
    const t = d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + " UTC";
    return t + " @ " + String(bar.close);
  }

  function directionLabel(direction, signalKind) {
    const d = direction === "long" ? "多头" : direction === "short" ? "空头" : "中性";
    return signalKind ? d + " · " + signalKind : d;
  }

  function hitSummary(entry) {
    const stages = Array.isArray(entry && entry.stages) ? entry.stages : [];
    return stages.map((s) => {
      const h = s.hit || (s.hits && s.hits[0]) || null;
      const sig = h ? h.displayName || h.field : "（无命中信号）";
      const bar = h && h.matchedBar ? formatBar(h.matchedBar) : "—";
      return stageLabel(s.stage) + "：" + s.scriptId + " @" + s.timeframe + " " + sig + (h ? "（" + directionLabel(h.direction, h.signalKind) + "）" : "") + " · 信号 bar " + bar;
    }).join("；");
  }

  function entrySummary(entry) {
    return hitSummary(entry);
  }

  // The latest stage hit (used for chart navigation / the link summary).
  function latestHit(entry) {
    const stages = Array.isArray(entry && entry.stages) ? entry.stages : [];
    for (let i = stages.length - 1; i >= 0; i--) {
      const s = stages[i];
      const h = s.hit || (s.hits && s.hits[0]) || null;
      if (h) return { stage: s, hit: h };
    }
    return null;
  }

  return {
    STAGE_KINDS: STAGE_KINDS,
    MAX_STAGE_SIGNALS: MAX_STAGE_SIGNALS,
    LIST_CONTRACT_TYPE_LABELS: LIST_CONTRACT_TYPE_LABELS,
    stageIndex: stageIndex,
    stageKind: stageKind,
    stageLabel: stageLabel,
    signalMeta: signalMeta,
    conditionFromSignals: conditionFromSignals,
    normalizeStageConfig: normalizeStageConfig,
    evaluatedBarOfRow: evaluatedBarOfRow,
    hitsOfRow: hitsOfRow,
    stageHit: stageHit,
    entryFromRow: entryFromRow,
    applyStageResult: applyStageResult,
    buildStageRecord: buildStageRecord,
    entryKey: entryKey,
    mergeListEntries: mergeListEntries,
    saveSummary: saveSummary,
    formatBar: formatBar,
    directionLabel: directionLabel,
    hitSummary: hitSummary,
    entrySummary: entrySummary,
    latestHit: latestHit,
  };
});
