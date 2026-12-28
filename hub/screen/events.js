// Screen v1 run events (S4): event type list, event factory and a tiny synchronous event bus.
//
// Pure module: no DOM, no network, no engine import; loads in the browser (classic script, global
// ScreenEvents) and in Node (CommonJS). The runner owns sequencing; subscribers get a deep copy of
// each event (nested payload fields included). Event contract: docs/screening/contract.md section 4
// and contract.schema.json runEvent (every event must carry runId, seq, at; old runId events must
// never pollute a new run).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScreenEvents = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const EVENT_TYPES = [
    "run.started",
    "run.progress",
    "symbol.done",
    "symbol.issue",
    "run.done",
    "run.error",
    "run.cancelled",
  ];
  const TERMINAL_TYPES = ["run.done", "run.error", "run.cancelled"];

  function isEventType(type) {
    return typeof type === "string" && EVENT_TYPES.indexOf(type) >= 0;
  }
  function isTerminalType(type) {
    return typeof type === "string" && TERMINAL_TYPES.indexOf(type) >= 0;
  }
  function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }
  // Deep copy event payloads (arrays + plain objects) so each listener gets an isolated copy and
  // mutating nested fields (counts/result/snapshot/conditions) can never reach runner state or
  // another listener. Non-plain objects are passed through (event payloads are JSON-like).
  function clonePayload(v) {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = clonePayload(v[i]);
      return out;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const out = {};
      for (const k of Object.keys(v)) out[k] = clonePayload(v[k]);
      return out;
    }
    return v;
  }

  // Build an event object: enforces type/runId/seq/at and copies extra payload fields.
  function makeEvent(fields) {
    if (!isPlainObject(fields)) throw new Error("makeEvent: fields must be an object");
    if (!isEventType(fields.type)) throw new Error("makeEvent: unknown event type " + String(fields.type));
    if (typeof fields.runId !== "string" || !fields.runId) throw new Error("makeEvent: runId must be a non-empty string");
    if (!Number.isInteger(fields.seq) || fields.seq < 0) throw new Error("makeEvent: seq must be an integer >= 0");
    if (!Number.isInteger(fields.at) || fields.at < 0) throw new Error("makeEvent: at must be an integer >= 0 (Unix ms)");
    const out = {};
    for (const k of Object.keys(fields)) out[k] = fields[k];
    return out;
  }

  // Minimal structural check for consumers / tests: required fields + type enum.
  function validateEvent(event) {
    const errors = [];
    if (!isPlainObject(event)) return { ok: false, errors: ["event must be an object"] };
    if (!isEventType(event.type)) errors.push("invalid type: " + String(event.type));
    if (typeof event.runId !== "string" || !event.runId) errors.push("runId must be a non-empty string");
    if (!Number.isInteger(event.seq) || event.seq < 0) errors.push("seq must be an integer >= 0");
    if (!Number.isInteger(event.at) || event.at < 0) errors.push("at must be an integer >= 0");
    return { ok: errors.length === 0, errors: errors };
  }

  // Synchronous event bus. Subscriber exceptions are swallowed so a UI bug cannot abort a run;
  // the runner guarantees ordering/terminal rules before calling emit().
  class EventBus {
    constructor() {
      this._all = new Set();
      this._byType = new Map();
    }
    // Subscribe to every event. Returns an unsubscribe function.
    subscribe(listener) {
      if (typeof listener !== "function") throw new Error("subscribe: listener must be a function");
      this._all.add(listener);
      return () => { this._all.delete(listener); };
    }
    // Subscribe to one event type. Returns an unsubscribe function.
    on(type, listener) {
      if (!isEventType(type)) throw new Error("on: unknown event type " + String(type));
      if (typeof listener !== "function") throw new Error("on: listener must be a function");
      let set = this._byType.get(type);
      if (!set) { set = new Set(); this._byType.set(type, set); }
      set.add(listener);
      return () => { set.delete(listener); if (!set.size) this._byType.delete(type); };
    }
    // Deliver a deep copy of the event to all subscribers (any-type first, then type-specific).
    emit(event) {
      const listeners = [];
      for (const fn of this._all) listeners.push(fn);
      const typed = this._byType.get(event && event.type);
      if (typed) for (const fn of typed) listeners.push(fn);
      let delivered = 0;
      for (const fn of listeners) {
        delivered++;
        try { fn(clonePayload(event)); } catch (_) { /* listener errors never break a run */ }
      }
      return delivered;
    }
    listenerCount(type) {
      if (type === undefined) return this._all.size;
      const set = this._byType.get(type);
      return (set ? set.size : 0) + this._all.size;
    }
    clear() {
      this._all.clear();
      this._byType.clear();
    }
  }

  return {
    EVENT_TYPES: EVENT_TYPES,
    TERMINAL_TYPES: TERMINAL_TYPES,
    isEventType: isEventType,
    isTerminalType: isTerminalType,
    makeEvent: makeEvent,
    validateEvent: validateEvent,
    clonePayload: clonePayload,
    EventBus: EventBus,
  };
});
