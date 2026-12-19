/**
 * The JavaScript that runs inside the interpreter before a workflow's script (./sandbox.ts): the
 * documented functions (`agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`), the `meta`
 * and `args` globals, and the changes that make a replay repeat the same calls.
 *
 * It is evaluated once as a function that is handed the host's few entry points; they stay in its
 * closure and never become globals, so the script cannot call them directly. Everything that
 * crosses to the host is a string or a number: options and results travel as JSON text, checked
 * for size on this side first. A script that replaces a built-in (`JSON`, `Promise`) only harms
 * itself: the prelude keeps its own copies.
 *
 * Review (round 7): every built-in the prelude calls once the script runs is taken before it runs
 * (`Reflect.construct`, the array and string methods, `hasOwnProperty`, `then`...) and called
 * through `Reflect.apply`, so replacing one on a prototype reaches none of the prelude's own
 * values (the real `Date` least of all). `Promise` and its prototype are frozen, so `await` and
 * `then` inside the prelude cannot be intercepted; what the prelude hands the host is built on
 * objects without a prototype, so a `toJSON` the script adds is never asked; and the host checks
 * again everything that reaches it.
 *
 * Determinism: `Date.now()`, `Math.random()` and `new Date()` / `Date()` without an argument
 * throw, as documented, so a relaunched run starts the same agents in the same order;
 * `new Date(value)` still works. `WeakRef` and `FinalizationRegistry`, whose timing follows the
 * garbage collector, are removed. Nothing else in the interpreter reads the clock or the machine.
 *
 * `agent()`'s `schema` is checked here, inside the interpreter (bounded by its limits), never by
 * the host: a schema the script wrote, its regular expressions included, never runs in dawg's
 * own process.
 */

/** The limits the prelude enforces itself; the host checks again what reaches it. */
export interface PreludeLimits {
  maxItems: number;
  maxPromptChars: number;
  maxOptionsChars: number;
  maxReturnChars: number;
  maxLogChars: number;
  maxAttempts: number;
}

/** Evaluates to a function `(host, limitsJson, metaJson, argsJson) => { compile, start }`. */
export const PRELUDE = String.raw`(function (host, limitsJson, metaJson, argsJson) {
  "use strict";
  var G = globalThis;
  var JSONparse = JSON.parse;
  var JSONstringify = JSON.stringify;
  var isArray = Array.isArray;
  var PromiseC = Promise;
  var apply = Reflect.apply;
  var construct = Reflect.construct;
  var PromiseResolve = Promise.resolve;
  var PromiseReject = Promise.reject;
  var PromiseAll = Promise.all;
  var promiseThen = Promise.prototype.then;
  var promiseResolve = function (v) { return apply(PromiseResolve, PromiseC, [v]); };
  var promiseReject = function (e) { return apply(PromiseReject, PromiseC, [e]); };
  var promiseAll = function (list) { return apply(PromiseAll, PromiseC, [list]); };
  var then = function (p, onValue, onError) { return apply(promiseThen, p, [onValue, onError]); };
  var objectKeys = Object.keys;
  var create = Object.create;
  var defineProperty = Object.defineProperty;
  var freeze = Object.freeze;
  var hasOwn = Object.prototype.hasOwnProperty;
  var arraySlice = Array.prototype.slice;
  var arrayJoin = Array.prototype.join;
  var stringSlice = String.prototype.slice;
  var stringTrim = String.prototype.trim;
  var stringLastIndexOf = String.prototype.lastIndexOf;
  var regexpExec = RegExp.prototype.exec;
  var mathMax = Math.max;
  var StringC = String;
  var ErrorC = Error;
  var TypeErrorC = TypeError;
  var RangeErrorC = RangeError;
  var RegExpC = RegExp;
  function owns(o, key) { return apply(hasOwn, o, [key]); }
  function field(o, key) { return o !== null && typeof o === "object" && owns(o, key) ? o[key] : undefined; }
  function cut(text, from, to) { return apply(stringSlice, text, to === undefined ? [from] : [from, to]); }
  function trim(text) { return apply(stringTrim, text, []); }
  function join(list, separator) { return apply(arrayJoin, list, [separator]); }
  function exec(re, text) { return apply(regexpExec, re, [text]); }
  /** Adds to a list of the prelude's own without asking any setter the script put on Array.prototype. */
  function put(list, value) {
    defineProperty(list, list.length, { value: value, writable: true, enumerable: true, configurable: true });
  }
  /** JSON for the host from an object without a prototype, so no toJSON the script added is asked. */
  function record(fields) {
    var out = create(null);
    var keys = objectKeys(fields);
    for (var i = 0; i < keys.length; i++) out[keys[i]] = fields[keys[i]];
    return JSONstringify(out);
  }
  freeze(PromiseC.prototype);
  freeze(PromiseC);
  var hostAgent = host.agent;
  var hostRetry = host.retry;
  var hostDone = host.done;
  var hostPhase = host.phase;
  var hostLog = host.log;
  var hostNote = host.note;
  var limits = JSONparse(limitsJson);
  var AsyncFunction = (async function () {}).constructor;

  function deepFreeze(value) {
    if (value !== null && typeof value === "object") {
      var keys = objectKeys(value);
      for (var i = 0; i < keys.length; i++) deepFreeze(value[keys[i]]);
      freeze(value);
    }
    return value;
  }

  function message(e) {
    try {
      if (e !== null && typeof e === "object" && typeof e.message === "string") {
        var name = typeof e.name === "string" && e.name !== "Error" ? e.name + ": " : "";
        return cut(name + e.message, 0, 2000);
      }
      return cut(StringC(e), 0, 2000);
    } catch (_) {
      return "a value that could not be shown";
    }
  }

  function count(n) {
    var digits = StringC(n);
    var out = "";
    for (var i = 0; i < digits.length; i++) {
      if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
      out += digits[i];
    }
    return out;
  }

  // ---- determinism ----------------------------------------------------------------------------
  var RealDate = G.Date;
  function noClock(what) {
    throw new ErrorC(what + " is not available in a workflow: a relaunched run must repeat the same agent() calls. Pass a timestamp in through args instead.");
  }
  function SafeDate() {
    if (!new.target) noClock("Date()");
    if (arguments.length === 0) noClock("new Date() without an argument");
    return construct(RealDate, apply(arraySlice, arguments, []), new.target);
  }
  SafeDate.prototype = RealDate.prototype;
  SafeDate.UTC = RealDate.UTC;
  SafeDate.parse = RealDate.parse;
  SafeDate.now = function now() { noClock("Date.now()"); };
  defineProperty(RealDate.prototype, "constructor", { value: SafeDate, writable: true, configurable: true });
  defineProperty(G, "Date", { value: SafeDate, writable: true, configurable: true, enumerable: false });
  Math.random = function random() { noClock("Math.random()"); };
  delete G.WeakRef;
  delete G.FinalizationRegistry;

  // ---- agent() --------------------------------------------------------------------------------
  var TYPES = { string: 1, number: 1, integer: 1, boolean: 1, object: 1, array: 1, "null": 1 };

  function isObject(v) { return v !== null && typeof v === "object" && !isArray(v); }

  function typeOf(v) {
    if (v === null) return "null";
    if (isArray(v)) return "array";
    return typeof v;
  }

  function matchesType(t, v) {
    if (t === "integer") return typeof v === "number" && v % 1 === 0;
    if (t === "number") return typeof v === "number" && v === v && v !== Infinity && v !== -Infinity;
    return typeOf(v) === t;
  }

  function sameValue(a, b) {
    return JSONstringify(a) === JSONstringify(b);
  }

  /** Why a schema can match nothing, or null. Only what can be proved is reported. */
  function contradiction(s, at, depth) {
    if (depth > 32) return at + " is nested too deeply";
    if (s === true || s === false) return null;
    if (!isObject(s)) return at + " is not a schema (an object)";
    if (s.type !== undefined) {
      var types = isArray(s.type) ? s.type : [s.type];
      if (types.length === 0) return at + ".type lists no type";
      for (var i = 0; i < types.length; i++) {
        if (typeof types[i] !== "string" || !TYPES[types[i]]) return at + ".type \"" + StringC(types[i]) + "\" is not a JSON Schema type";
      }
    }
    if (s.enum !== undefined && (!isArray(s.enum) || s.enum.length === 0)) return at + ".enum lists no values";
    if (s.required !== undefined && !isArray(s.required)) return at + ".required is not an array";
    if (isArray(s.required) && s.additionalProperties === false) {
      var props = isObject(s.properties) ? s.properties : {};
      for (var r = 0; r < s.required.length; r++) {
        var key = s.required[r];
        if (!owns(props, key)) {
          return at + " requires \"" + StringC(key) + "\", which its additionalProperties: false rules out";
        }
      }
    }
    if (typeof s.minItems === "number" && typeof s.maxItems === "number" && s.minItems > s.maxItems) return at + " has minItems above maxItems";
    if (typeof s.minLength === "number" && typeof s.maxLength === "number" && s.minLength > s.maxLength) return at + " has minLength above maxLength";
    if (typeof s.minimum === "number" && typeof s.maximum === "number" && s.minimum > s.maximum) return at + " has minimum above maximum";
    if (typeof s.pattern === "string") {
      try { new RegExpC(s.pattern, "u"); } catch (e) { return at + ".pattern is not a regular expression: " + message(e); }
    }
    if (isObject(s.properties)) {
      var names = objectKeys(s.properties);
      for (var p = 0; p < names.length; p++) {
        var c = contradiction(s.properties[names[p]], at + ".properties." + names[p], depth + 1);
        if (c !== null) return c;
      }
    }
    if (s.items !== undefined && !isArray(s.items)) {
      var ci = contradiction(s.items, at + ".items", depth + 1);
      if (ci !== null) return ci;
    }
    return null;
  }

  /** Why a value does not match a schema, or null. A useful subset of JSON Schema. */
  function mismatch(s, v, at, depth) {
    if (depth > 64) return at + " is nested too deeply";
    if (s === true || s === undefined) return null;
    if (s === false) return at + " is not allowed";
    if (!isObject(s)) return null;
    if (s.type !== undefined) {
      var types = isArray(s.type) ? s.type : [s.type];
      var ok = false;
      for (var i = 0; i < types.length; i++) if (matchesType(types[i], v)) ok = true;
      if (!ok) return at + " should be " + join(types, " or ") + ", not " + typeOf(v);
    }
    if (s.const !== undefined && !sameValue(s.const, v)) return at + " should be " + JSONstringify(s.const);
    if (isArray(s.enum)) {
      var found = false;
      for (var e = 0; e < s.enum.length; e++) if (sameValue(s.enum[e], v)) found = true;
      if (!found) return at + " should be one of " + cut(StringC(JSONstringify(s.enum)), 0, 300);
    }
    if (typeof v === "string") {
      if (typeof s.minLength === "number" && v.length < s.minLength) return at + " is shorter than " + s.minLength + " characters";
      if (typeof s.maxLength === "number" && v.length > s.maxLength) return at + " is longer than " + s.maxLength + " characters";
      if (typeof s.pattern === "string" && exec(new RegExpC(s.pattern, "u"), v) === null) return at + " does not match the pattern " + s.pattern;
    }
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) return at + " is below " + s.minimum;
      if (typeof s.maximum === "number" && v > s.maximum) return at + " is above " + s.maximum;
      if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) return at + " should be above " + s.exclusiveMinimum;
      if (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum) return at + " should be below " + s.exclusiveMaximum;
    }
    if (isArray(v)) {
      if (typeof s.minItems === "number" && v.length < s.minItems) return at + " has fewer than " + s.minItems + " items";
      if (typeof s.maxItems === "number" && v.length > s.maxItems) return at + " has more than " + s.maxItems + " items";
      var prefix = isArray(s.prefixItems) ? s.prefixItems : isArray(s.items) ? s.items : [];
      for (var k = 0; k < v.length; k++) {
        var itemSchema = k < prefix.length ? prefix[k] : isArray(s.items) ? s.additionalItems : s.items;
        var m = mismatch(itemSchema, v[k], at + "[" + k + "]", depth + 1);
        if (m !== null) return m;
      }
      if (s.uniqueItems === true) {
        var seen = {};
        for (var u = 0; u < v.length; u++) {
          var text = JSONstringify(v[u]);
          if (seen[text]) return at + " has the same item twice";
          seen[text] = 1;
        }
      }
    }
    if (isObject(v)) {
      var props = isObject(s.properties) ? s.properties : {};
      if (isArray(s.required)) {
        for (var r = 0; r < s.required.length; r++) {
          if (!owns(v, s.required[r])) return at + " is missing \"" + s.required[r] + "\"";
        }
      }
      var keys = objectKeys(v);
      for (var q = 0; q < keys.length; q++) {
        var key = keys[q];
        if (owns(props, key)) {
          var pm = mismatch(props[key], v[key], at + "." + key, depth + 1);
          if (pm !== null) return pm;
        } else if (s.additionalProperties === false) {
          return at + " has \"" + key + "\", which the schema does not allow";
        } else if (isObject(s.additionalProperties)) {
          var am = mismatch(s.additionalProperties, v[key], at + "." + key, depth + 1);
          if (am !== null) return am;
        }
      }
    }
    if (isArray(s.allOf)) {
      for (var a = 0; a < s.allOf.length; a++) {
        var al = mismatch(s.allOf[a], v, at, depth + 1);
        if (al !== null) return al;
      }
    }
    if (isArray(s.anyOf) && s.anyOf.length > 0) {
      var any = false;
      for (var b = 0; b < s.anyOf.length; b++) if (mismatch(s.anyOf[b], v, at, depth + 1) === null) any = true;
      if (!any) return at + " matches none of anyOf";
    }
    if (isArray(s.oneOf) && s.oneOf.length > 0) {
      var hits = 0;
      for (var o = 0; o < s.oneOf.length; o++) if (mismatch(s.oneOf[o], v, at, depth + 1) === null) hits++;
      if (hits !== 1) return at + " matches " + hits + " of oneOf, not exactly one";
    }
    if (s.not !== undefined && mismatch(s.not, v, at, depth + 1) === null) return at + " matches what not rules out";
    return null;
  }

  /** The JSON an agent's reply holds: the whole reply, a fenced block, or its outermost braces. */
  function readReply(text) {
    var t = trim(text);
    var fence = exec(/^\x60\x60\x60[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n\s*\x60\x60\x60\s*$/, t);
    if (fence !== null) t = trim(fence[1]);
    try { return { ok: true, value: JSONparse(t) }; } catch (_) {}
    var first = exec(/[\[{]/, t);
    var open = first === null ? -1 : first.index;
    var close = mathMax(apply(stringLastIndexOf, t, ["}"]), apply(stringLastIndexOf, t, ["]"]));
    if (open >= 0 && close > open) {
      try { return { ok: true, value: JSONparse(cut(t, open, close + 1)) }; } catch (_) {}
    }
    return { ok: false, problem: "the reply is not JSON" };
  }

  function decode(text) { return JSONparse(text); }

  var AGENT_OPTIONS = { label: 1, schema: 1, model: 1, effort: 1, agentType: 1, subagent_type: 1, isolation: 1, stallMs: 1, phase: 1, description: 1, dawg: 1 };

  async function agent(prompt, options) {
    if (typeof prompt !== "string") throw new TypeErrorC("agent() takes the task as a string first, then an optional object of options.");
    if (trim(prompt) === "") throw new TypeErrorC("agent() was given an empty task.");
    if (prompt.length > limits.maxPromptChars) throw new RangeErrorC("agent()'s task is " + count(prompt.length) + " characters; at most " + count(limits.maxPromptChars) + ".");
    var schema = null;
    var json = "{}";
    if (options !== undefined && options !== null) {
      if (!isObject(options)) throw new TypeErrorC("agent()'s options must be an object, such as { label: 'review', schema: {...} }.");
      var keys = objectKeys(options);
      // Only the documented options, read once each, cross to the host.
      var picked = create(null);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (typeof key !== "string" || !owns(AGENT_OPTIONS, key)) throw new TypeErrorC("agent() has no option \"" + StringC(key) + "\". Its options: label, schema, model, effort, agentType, isolation, stallMs, dawg.");
        var value = options[key];
        if (value !== undefined) picked[key] = value;
      }
      if (picked.schema !== undefined && picked.schema !== null) {
        schema = picked.schema;
        var problem = contradiction(schema, "schema", 0);
        if (problem !== null) throw new ErrorC("agent()'s schema can match nothing: " + problem + ". The agent was not started.");
      }
      json = JSONstringify(picked);
      if (typeof json !== "string") json = "{}";
      if (json.length > limits.maxOptionsChars) throw new RangeErrorC("agent()'s options are " + count(json.length) + " characters of JSON; at most " + count(limits.maxOptionsChars) + ".");
    }
    var reply = decode(await hostAgent(prompt, json));
    if (field(reply, "error") !== undefined) throw new ErrorC(field(reply, "error"));
    var call = field(reply, "call");
    var replyText = field(reply, "text");
    if (replyText === null || replyText === undefined) return null;
    if (schema === null) {
      hostDone(call, true, "");
      return replyText;
    }
    var attempts = 1;
    for (;;) {
      var read = readReply(replyText);
      var why = read.ok ? mismatch(schema, read.value, "the reply", 0) : read.problem;
      if (why === null) {
        hostDone(call, true, "");
        return read.value;
      }
      if (attempts >= limits.maxAttempts) {
        hostDone(call, false, why);
        throw new ErrorC("The agent's reply did not match its schema after " + attempts + " attempts: " + why + ".");
      }
      var again = decode(await hostRetry(call, why));
      if (field(again, "error") !== undefined) throw new ErrorC(field(again, "error"));
      replyText = field(again, "text");
      if (replyText === null || replyText === undefined) return null;
      attempts++;
    }
  }

  // ---- parallel() and pipeline() --------------------------------------------------------------
  function failedTask(what, e) {
    hostNote(what + " failed, so its result is null: " + message(e));
    return null;
  }

  function parallel(tasks) {
    if (!isArray(tasks)) return promiseReject(new TypeErrorC("parallel() takes an array of tasks: functions that start agents (() => agent('...')), or promises."));
    if (tasks.length > limits.maxItems) return promiseReject(new RangeErrorC("parallel() takes at most " + count(limits.maxItems) + " tasks; this call had " + count(tasks.length) + "."));
    var runs = [];
    for (var i = 0; i < tasks.length; i++) {
      var task = tasks[i];
      var started;
      try { started = typeof task === "function" ? task() : task; } catch (e) { started = promiseReject(e); }
      put(runs, then(promiseResolve(started),
        function (v) { return v === undefined ? null : v; },
        (function (index) { return function (e) { return failedTask("parallel() task " + index, e); }; })(i)
      ));
    }
    return promiseAll(runs);
  }

  function pipeline(items) {
    var stages = apply(arraySlice, arguments, [1]);
    if (!isArray(items)) return promiseReject(new TypeErrorC("pipeline() takes a list first, then one or more functions, each given an item (or the previous step's result)."));
    if (items.length > limits.maxItems) return promiseReject(new RangeErrorC("pipeline() takes at most " + count(limits.maxItems) + " items; this call had " + count(items.length) + "."));
    if (stages.length === 0) return promiseReject(new TypeErrorC("pipeline() needs a function after the list: pipeline(items, item => agent('...'))."));
    for (var s = 0; s < stages.length; s++) {
      if (typeof stages[s] !== "function") return promiseReject(new TypeErrorC("pipeline()'s steps must be functions."));
    }
    var runs = [];
    for (var i = 0; i < items.length; i++) {
      put(runs, (function (item, index) {
        var chain = then(promiseResolve(), function () { return stages[0](item, index); });
        for (var k = 1; k < stages.length; k++) {
          chain = then(chain, (function (stage) {
            return function (previous) {
              return previous === null || previous === undefined ? null : stage(previous, item, index);
            };
          })(stages[k]));
        }
        return then(chain,
          function (v) { return v === undefined ? null : v; },
          function (e) { return failedTask("pipeline() item " + index, e); }
        );
      })(items[i], i));
    }
    return promiseAll(runs);
  }

  function phase(title) {
    if (typeof title !== "string" || trim(title) === "") throw new TypeErrorC("phase() takes a title.");
    hostPhase(cut(trim(title), 0, 120));
  }

  function log() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) {
      var a = arguments[i];
      if (typeof a === "string") put(parts, a);
      else {
        try { var t = JSONstringify(a); put(parts, typeof t === "string" ? t : StringC(a)); }
        catch (_) { put(parts, StringC(a)); }
      }
    }
    hostLog(cut(join(parts, " "), 0, limits.maxLogChars));
  }

  function define(name, value) {
    defineProperty(G, name, { value: value, writable: true, configurable: true, enumerable: false });
  }
  define("agent", agent);
  define("parallel", parallel);
  define("pipeline", pipeline);
  define("phase", phase);
  define("log", log);
  define("console", freeze({ log: log, info: log, warn: log, error: log, debug: log }));
  define("meta", deepFreeze(JSONparse(metaJson)));
  define("args", argsJson === undefined ? undefined : JSONparse(argsJson));

  return {
    compile: function (body) {
      try {
        return { fn: new AsyncFunction(body) };
      } catch (e) {
        return { error: message(e), line: e && typeof e.lineNumber === "number" ? e.lineNumber : null };
      }
    },
    start: async function (fn) {
      try {
        var value = await fn();
        var text = value === undefined ? "null" : JSONstringify(value);
        if (typeof text !== "string") text = "null";
        if (text.length > limits.maxReturnChars) {
          return record({ ok: false, limit: true, error: "The script returned " + count(text.length) + " characters of JSON; a workflow's result may be at most " + count(limits.maxReturnChars) + "." });
        }
        return record({ ok: true, value: text });
      } catch (e) {
        return record({ ok: false, limit: false, error: message(e) });
      }
    }
  };
})`;
