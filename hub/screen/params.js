// Screen v2 parameter bridge: reads the user's chart script instance Pine inputs and hands them
// to the screening engine unchanged, or falls back to the registered script defaults with an
// explicit label. Pure module: no DOM, no network, no engine import.
//
// Contract notes (docs/screening/STAGE_V2_handoff_2027-01-01.md section 2.2):
//   * a "binding" always says where its parameters came from (chart_instance | default);
//   * the chart instance is matched by script source hash, never by title. The registered chart
//     may hold the ORIGINAL script (my-pine/Unicorn/*) or our screening copy (my-pine/screen/*):
//     registry entries list both hashes in chartSourceHashes and both have identical Pine inputs;
//   * only inputs declared by the screening script copy are forwarded (style props / unknown keys
//     are reported in ignoredKeys, never silently passed as Pine inputs);
//   * a chart-instance period that differs from the screening period adds a warning; the numeric
//     inputs are still passed unchanged (the panel never invents a cross-period equivalence).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./contract.js"));
  else root.ScreenParams = factory(root.ScreenContract);
})(typeof globalThis !== "undefined" ? globalThis : this, function (contract) {
  "use strict";

  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function has(obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); }
  function isPlainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

  // Split a comma separated argument list, respecting double/single quoted strings.
  function splitArgs(text) {
    const out = [];
    let cur = "", quote = null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch; cur += ch;
      } else if (ch === ",") {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function literalValue(raw) {
    const t = String(raw === undefined || raw === null ? "" : raw).trim();
    if (!t) return undefined;
    if (t === "true") return true;
    if (t === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    if (/^(["'])[\s\S]*\1$/.test(t)) return t.slice(1, -1);
    return undefined;
  }

  // Return the text between a "(" at openIdx and its matching ")", honouring quoted strings and
  // multi-line declarations (e.g. Lux `len = input.int ( 5 ...\n , minval=1, maxval=10 )`).
  function scanParens(code, openIdx) {
    let depth = 0, quote = null;
    for (let i = openIdx; i < code.length && i - openIdx < 4000; i++) {
      const ch = code[i];
      if (quote) {
        if (ch === "\\") { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return { text: code.slice(openIdx + 1, i), end: i + 1 };
      }
    }
    return null;
  }

  // Mirrors hub/hub.html labInputsOf (PineTS overrides inputs by the variable name, not the title),
  // extended to multi-line input declarations.
  function parseInputs(source) {
    const code = String(source || ""), out = [];
    const re = /^[ \t]*([A-Za-z_]\w*)\s*=\s*input(?:\.([A-Za-z_]\w*))?[ \t]*\(/gm;
    let m;
    while ((m = re.exec(code))) {
      const name = m[1], type = (m[2] || "").toLowerCase();
      const scan = scanParens(code, m.index + m[0].length - 1);
      if (!scan) continue;
      re.lastIndex = Math.max(re.lastIndex, scan.end);
      const args = splitArgs(scan.text);
      if (!args.length) continue;
      const named = {}, pos = [];
      for (const a of args) {
        const eq = a.match(/^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/);
        if (eq) named[eq[1].toLowerCase()] = eq[2].trim(); else pos.push(a);
      }
      const defRaw = pos[0] || "";
      const defval = literalValue(defRaw);
      const title = pos[1] && /^["']/.test(pos[1]) ? pos[1].slice(1, -1) : "";
      const num = (k) => (named[k] !== undefined && Number.isFinite(Number(named[k])) ? Number(named[k]) : null);
      out.push({
        name: name,
        title: title,
        type: type || (typeof defval === "number" ? (Number.isInteger(defval) ? "int" : "float") : typeof defval === "boolean" ? "bool" : "string"),
        defval: defval === undefined ? null : defval,
        numeric: type === "int" || type === "float",
        minval: num("minval"),
        maxval: num("maxval"),
        step: num("step"),
      });
    }
    return out;
  }

  // Keep only the inputs the screening script copy declares; report the rest instead of forwarding.
  function filterInputsToSource(source, inputs) {
    const declared = parseInputs(source).map((i) => i.name);
    const declaredSet = new Set(declared);
    const src = isPlainObject(inputs) ? inputs : {};
    const parameters = {};
    const ignoredKeys = [];
    for (const k of Object.keys(src).sort()) {
      if (declaredSet.has(k)) parameters[k] = clone(src[k]);
      else ignoredKeys.push(k);
    }
    const missingDeclaredKeys = declared.filter((n) => !has(src, n) && !has(parameters, n));
    return { parameters: parameters, ignoredKeys: ignoredKeys, missingDeclaredKeys: missingDeclaredKeys, declared: declared };
  }

  // A chart indicator instance is recognized by its source hash (chart instance of the same script).
  // scriptHash may be one hash or an array of accepted hashes (screening copy + original script).
  function findChartInstances(instances, scriptHash) {
    const out = [];
    if (!Array.isArray(instances)) return out;
    const wanted = new Set((Array.isArray(scriptHash) ? scriptHash : [scriptHash])
      .filter((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)));
    if (!wanted.size) return out;
    for (const ind of instances) {
      if (!isPlainObject(ind)) continue;
      let hash = typeof ind.sourceHash === "string" && /^[0-9a-f]{64}$/.test(ind.sourceHash) ? ind.sourceHash : null;
      if (!hash && typeof ind.source === "string" && ind.source) {
        try { hash = contract.sha256Hex(ind.source); } catch (_) { hash = null; }
      }
      if (!hash || !wanted.has(hash)) continue;
      out.push({
        id: String(ind.id || ind.key || ""),
        title: String(ind.title || ind.name || ""),
        symbol: typeof ind.symbol === "string" ? ind.symbol : "",
        timeframe: typeof ind.timeframe === "string" ? ind.timeframe : "",
        updatedAt: Number.isFinite(ind.updatedAt) ? ind.updatedAt : 0,
        on: ind.on !== false,
        inputs: isPlainObject(ind.inputs) ? clone(ind.inputs) : {},
        sourceHash: hash,
      });
    }
    return out;
  }

  function pickInstance(list, chartSymbol, instanceId) {
    if (!Array.isArray(list) || !list.length) return null;
    if (instanceId) return list.find((x) => x.id === instanceId) || null;
    const active = list.filter((x) => x.on);
    const pool = active.length ? active : list;
    // "Prefer the newest enabled instance" (handoff section 5.3); INDS order is insertion order,
    // not edit order, so sort explicitly and keep the order for ties.
    return pool.slice().sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0] || null;
  }

  function parameterSummary(parameters, maxKeys) {
    if (!isPlainObject(parameters)) return "—";
    const keys = Object.keys(parameters);
    const shown = keys.slice(0, maxKeys || 8).map((k) => k + "=" + String(parameters[k]));
    return shown.join(", ") + (keys.length > (maxKeys || 8) ? ", …(" + keys.length + " 项)" : "");
  }

  function diffParameters(a, b) {
    const ak = isPlainObject(a) ? Object.keys(a) : [];
    const bk = isPlainObject(b) ? Object.keys(b) : [];
    const keys = Array.from(new Set(ak.concat(bk))).sort();
    const changed = [];
    for (const k of keys) {
      const av = isPlainObject(a) ? a[k] : undefined;
      const bv = isPlainObject(b) ? b[k] : undefined;
      if (JSON.stringify(av) !== JSON.stringify(bv)) changed.push(k);
    }
    return changed;
  }

  function periodWarning(script, chartTimeframe, targetTimeframe, parameters) {
    if (!chartTimeframe || !targetTimeframe || chartTimeframe === targetTimeframe) return "";
    let msg = "图表实例周期 " + chartTimeframe + " 与筛选周期 " + targetTimeframe + " 不同：Pine inputs 原样传递，脚本内部按周期计算的结论不保证等同。";
    const autoKeys = Object.keys(parameters || {}).filter((k) => typeof parameters[k] === "string" && parameters[k] === "Automatic");
    if (autoKeys.length) msg += "脚本含自动周期映射输入（" + autoKeys.join("/") + "=Automatic），映射会随周期变化。";
    if (script && Array.isArray(script.limits) && script.limits.some((l) => /request\.security/.test(l))) {
      msg += "该脚本使用 request.security。";
    }
    return msg;
  }

  // Resolve the parameter binding for one stage.
  // input: { script, mode: "chart_instance"|"default", instances?, instanceId?, instance?, source,
  //          chartTimeframe?, targetTimeframe?, now? }
  function resolveBinding(input) {
    input = input || {};
    const script = input.script;
    if (!isPlainObject(script) || !script.scriptId) throw new Error("resolveBinding: script registry entry required");
    const now = Number.isFinite(input.now) ? input.now : Date.now();
    const requestedMode = input.mode === "default" ? "default" : "chart_instance";
    const chartTimeframe = typeof input.chartTimeframe === "string" && input.chartTimeframe ? input.chartTimeframe : null;
    const targetTimeframe = typeof input.targetTimeframe === "string" && input.targetTimeframe ? input.targetTimeframe : null;
    const periodMismatch = !!(chartTimeframe && targetTimeframe && chartTimeframe !== targetTimeframe);
    let instance = isPlainObject(input.instance) ? input.instance : null;
    const acceptedHashes = Array.isArray(script.chartSourceHashes) && script.chartSourceHashes.length
      ? script.chartSourceHashes.slice()
      : [script.scriptHash];
    if (!instance) {
      const list = Array.isArray(input.instances) ? findChartInstances(input.instances, acceptedHashes) : [];
      instance = input.instanceId
        ? (list.find((x) => x.id === input.instanceId) || null)
        : pickInstance(list, input.chartSymbol);
    }
    let instanceHash = instance && typeof instance.sourceHash === "string" ? instance.sourceHash : "";
    if (!instanceHash && instance && typeof instance.source === "string" && instance.source) {
      try { instanceHash = contract.sha256Hex(instance.source); } catch (_) { instanceHash = ""; }
    }
    const sourceAlias = !!(instanceHash && instanceHash !== script.scriptHash && acceptedHashes.indexOf(instanceHash) >= 0);
    const base = {
      ok: true,
      scriptId: script.scriptId,
      version: script.version || "",
      scriptHash: script.scriptHash,
      requestedMode: requestedMode,
      mode: requestedMode,
      fallback: false,
      fallbackReason: null,
      chartTimeframe: chartTimeframe,
      targetTimeframe: targetTimeframe,
      periodMismatch: periodMismatch,
      updatedAt: now,
      instance: null,
      matchedSourceHash: instanceHash || null,
      sourceAlias: sourceAlias,
      parameters: {},
      parametersHash: null,
      summary: "",
      changedFromDefault: [],
      missingDefaultKeys: [],
      ignoredKeys: [],
      missingDeclaredKeys: [],
      warnings: [],
    };

    function defaultBinding(reason, warning) {
      const params = clone(script.defaultParameters || {});
      const out = Object.assign({}, base, {
        mode: "default",
        fallback: reason !== null,
        fallbackReason: reason,
        parameters: params,
        parametersHash: contract.parametersHash(params),
        summary: parameterSummary(params),
        changedFromDefault: [],
      });
      if (warning) out.warnings = out.warnings.concat([warning]);
      return out;
    }

    if (requestedMode === "default") {
      return defaultBinding(null, periodMismatch ? "筛选周期与图表周期不同；本参数集来自脚本登记默认值（非图表实例）。" : "");
    }
    if (!instance) {
      return defaultBinding("no_chart_instance", "未找到该脚本的图表实例（按源码哈希匹配原始脚本或筛选副本）：使用脚本登记默认参数，未使用任何图表参数。");
    }
    if (typeof input.source !== "string" || !input.source) {
      return Object.assign({}, base, { ok: false, mode: "chart_instance", fallbackReason: "source_required",
        code: "source_required", message: "读取图表实例参数需要筛选脚本副本源码用于解析 input 名称" });
    }
    const filtered = filterInputsToSource(input.source, instance.inputs);
    const declaredCount = filtered.declared.length;
    const providedCount = Object.keys(filtered.parameters).length;
    if (declaredCount > 0 && providedCount === 0) {
      return defaultBinding("instance_inputs_empty", "图表实例没有可复用的已声明 input（inputs 为空）：使用脚本登记默认参数，未混用图表参数。");
    }
    const params = filtered.parameters;
    const paramsHash = contract.parametersHash(params);
    const warnings = [];
    const pw = periodWarning(script, chartTimeframe, targetTimeframe, params);
    if (pw) warnings.push(pw);
    if (sourceAlias) {
      warnings.push("图表实例使用的是原始脚本（sha256 " + instanceHash.slice(0, 12) + "…）：已按同源 input 定义读取参数；筛选引擎仍运行登记筛选副本。");
    }
    // Keys the registry pins as defaults but the chart instance did not report: the engine will use the
    // script's own default for them, which may differ from the registered snapshot. Never silent.
    const missingDefaultKeys = Object.keys(script.defaultParameters || {}).filter((k) => !has(params, k));
    if (missingDefaultKeys.length) {
      warnings.push("图表实例未上报登记默认参数键（" + missingDefaultKeys.join("/") + "）：这些键由脚本自身默认值生效，若需与登记默认一致请在图表实例中确认。");
    }
    const changed = Object.keys(script.defaultParameters || {}).filter((k) => has(params, k)
      && JSON.stringify(script.defaultParameters[k]) !== JSON.stringify(params[k]));
    return Object.assign({}, base, {
      mode: "chart_instance",
      parameters: params,
      parametersHash: paramsHash,
      summary: parameterSummary(params),
      changedFromDefault: changed,
      missingDefaultKeys: missingDefaultKeys,
      ignoredKeys: filtered.ignoredKeys,
      missingDeclaredKeys: filtered.missingDeclaredKeys,
      instance: { id: instance.id || "", title: instance.title || "", symbol: instance.symbol || "", timeframe: instance.timeframe || "", updatedAt: instance.updatedAt || 0, sourceHash: instanceHash || "" },
      warnings: warnings,
    });
  }

  // Human label for the parameter source shown in the panel and stored in list records.
  function sourceLabel(binding) {
    if (!binding) return "—";
    if (binding.mode === "chart_instance" && binding.instance) {
      return "图表脚本实例" + (binding.instance.title ? "「" + binding.instance.title + "」" : "") +
        (binding.sourceAlias ? "（原始脚本实例）" : "") +
        (binding.instance.id ? "（" + binding.instance.id + "）" : "") +
        (binding.instance.updatedAt ? " · 更新于 " + new Date(binding.instance.updatedAt).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "");
    }
    if (binding.fallbackReason === "no_chart_instance") return "脚本登记默认参数（未找到图表实例）";
    if (binding.fallbackReason === "instance_inputs_empty") return "脚本登记默认参数（图表实例 inputs 为空）";
    return "脚本登记默认参数";
  }

  return {
    parseInputs: parseInputs,
    filterInputsToSource: filterInputsToSource,
    findChartInstances: findChartInstances,
    pickInstance: pickInstance,
    resolveBinding: resolveBinding,
    sourceLabel: sourceLabel,
    parameterSummary: parameterSummary,
    diffParameters: diffParameters,
    periodWarning: periodWarning,
  };
});
