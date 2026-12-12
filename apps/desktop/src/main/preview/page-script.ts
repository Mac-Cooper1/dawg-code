/**
 * Round 9: what the agent's preview tools run in a page (views.ts): reading it as text with a
 * reference for each element that can be acted on, and clicking, typing, filling and pressing keys
 * by reference.
 *
 * Review (round 9): it runs in an isolated world of dawg's (`executeJavaScriptInIsolatedWorld`),
 * as a browser extension's content script does: the page's DOM, but JavaScript globals of its own.
 * So the page cannot redefine what the script calls (`JSON.stringify`, the DOM's functions) or
 * reach its references, and the world has no Node, no preload and nothing of the app's. What the
 * script reads (text, names, values) is still the page's own data, untrusted.
 *
 * What the script answers is checked here (`readPageAnswer`), not taken as words: it says which of
 * a fixed set of things happened, and main writes the note to the model from dawg's own words,
 * naming only the references and keys the model gave. Anything the page wrote (element names, an
 * option's label) goes in `content`, which the engine puts inside its page block.
 *
 * The script is a fixed string; what changes per call goes in as JSON arguments, never as code.
 * A reference names one element for good: an element keeps its reference across snapshots, and a
 * new one gets a number no element of this page had (main passes the next number in, so it holds
 * across the page's documents too). A reference whose element left the page fails. Key presses are
 * DOM events the script sends (untrusted ones, `isTrusted` false, so they need no window focus);
 * the script then does what a browser would for the common keys: Enter submits a field's form or
 * activates a button or link, Tab moves the focus, Space toggles, Backspace and Delete delete, a
 * character types itself, ⌘A selects all, and the arrow keys move through a list.
 */
import { z } from "zod";

/** The parts of a page's answer main keeps, each bounded, with the note in dawg's words. */
export interface PageAnswer {
  ok: boolean;
  note: string;
  content: string | null;
  /** After a snapshot: the number the page's next new reference gets. */
  next: number | null;
}

export type PageOperation =
  | { op: "snapshot"; maxChars: number; first: number }
  | { op: "click"; ref: string }
  | { op: "type"; ref: string; text: string; submit: boolean }
  | { op: "fill"; fields: { ref: string; value: string | boolean }[] }
  | { op: "press"; key: string; ref: string | null };

/** The highest reference number: "e999999", as the protocol's reference allows. */
export const MAX_REF_NUMBER = 999_999;

/** What a key press did after the page let it through, in dawg's words. */
const EFFECTS = {
  none: "",
  handled: " The page handled it.",
  submitted: " That submitted its form.",
  "new-line": " That started a new line.",
  activated: " That activated it.",
  space: " That typed a space.",
  "focus-moved": " The focus moved to another element, named in the page content.",
  deleted: " That deleted a character.",
  chose: " That chose another option, named in the page content.",
  typed: " That typed it.",
  "selected-all": " That selected everything in it.",
} as const;

/** What filling one field did, and whether it counts as filled. */
const FIELD_RESULTS = {
  set: { text: "set", done: true },
  checked: { text: "checked", done: true },
  "not-checked": { text: "not checked", done: true },
  chose: { text: "chose an option", done: true },
  "no-option": { text: "no option matches", done: false },
  gone: { text: "not in the page now", done: false },
  disabled: { text: "disabled", done: false },
  "not-a-box": {
    text: "true or false is only for a check box, radio button or switch",
    done: false,
  },
  "no-value": { text: "does not take a value", done: false },
} as const;

const keysOf = <T extends object>(object: T) =>
  Object.keys(object) as [keyof T & string, ...(keyof T & string)[]];

const AnswerSchema = z.object({
  outcome: z.enum([
    "read",
    "gone",
    "clicked",
    "disabled",
    "typed",
    "not-editable",
    "filled",
    "pressed",
  ]),
  effect: z.enum(keysOf(EFFECTS)).optional(),
  fields: z
    .array(z.enum(keysOf(FIELD_RESULTS)))
    .max(100)
    .optional(),
  next: z
    .number()
    .int()
    .min(1)
    .max(MAX_REF_NUMBER + 1)
    .optional(),
  content: z.string().nullish(),
});

const UNREADABLE: PageAnswer = {
  ok: false,
  note: "The page's answer could not be read.",
  content: null,
  next: null,
};

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function gone(ref: string): string {
  return `${ref} is not in the page now. Take a new PreviewSnapshot and use its references.`;
}

/**
 * The page's answer to `operation`, checked; its note written here from dawg's words and the
 * operation's own references and key, never from the page. An answer that is not one this
 * operation can give is unreadable.
 */
export function readPageAnswer(
  value: unknown,
  operation: PageOperation,
  maxChars: number,
): PageAnswer {
  const parsed = AnswerSchema.safeParse(value);
  if (!parsed.success) return UNREADABLE;
  const answer = parsed.data;
  const content =
    answer.content === undefined || answer.content === null || answer.content === ""
      ? null
      : cut(answer.content, maxChars);
  const reply = (ok: boolean, note: string, next: number | null = null): PageAnswer => ({
    ok,
    note,
    content,
    next,
  });
  const effect = EFFECTS[answer.effect ?? "none"];
  switch (operation.op) {
    case "snapshot":
      if (answer.outcome !== "read" || answer.next === undefined) return UNREADABLE;
      return reply(
        true,
        "The page as text. Use the references in brackets with the other preview tools.",
        answer.next,
      );
    case "click":
      if (answer.outcome === "gone") return reply(false, gone(operation.ref));
      if (answer.outcome === "disabled") {
        return reply(false, `${operation.ref} is disabled, so it was not clicked.`);
      }
      if (answer.outcome !== "clicked") return UNREADABLE;
      return reply(true, `Clicked ${operation.ref}.`);
    case "type":
      if (answer.outcome === "gone") return reply(false, gone(operation.ref));
      if (answer.outcome === "not-editable") {
        return reply(false, `${operation.ref} does not take typed text.`);
      }
      if (answer.outcome !== "typed") return UNREADABLE;
      return reply(
        true,
        `Typed ${operation.text.length} character${operation.text.length === 1 ? "" : "s"} into ${operation.ref}.${operation.submit ? effect : ""}`,
      );
    case "fill": {
      const results = answer.fields;
      if (
        answer.outcome !== "filled" ||
        results === undefined ||
        results.length !== operation.fields.length
      ) {
        return UNREADABLE;
      }
      const done = results.filter((result) => FIELD_RESULTS[result].done).length;
      const each = results.map(
        (result, index) => `${operation.fields[index]?.ref}: ${FIELD_RESULTS[result].text}`,
      );
      return reply(
        done === results.length,
        `Filled ${done} of ${results.length} field${results.length === 1 ? "" : "s"} (${each.join("; ")}).`,
      );
    }
    case "press":
      if (answer.outcome === "gone" && operation.ref !== null) {
        return reply(false, gone(operation.ref));
      }
      if (answer.outcome !== "pressed") return UNREADABLE;
      return reply(
        true,
        `Pressed ${operation.key}${operation.ref === null ? "" : ` on ${operation.ref}`}.${effect}`,
      );
  }
}

/** The code the page's isolated world runs for one operation. */
export function pageCall(operation: PageOperation, key: string): string {
  return `(${PAGE_SCRIPT})(${JSON.stringify(operation)}, ${JSON.stringify(key)})`;
}

/**
 * Plain JavaScript, as a string: a bundler's helpers must never end up in it. Every name it uses
 * is its own or the DOM's.
 */
export const PAGE_SCRIPT = String.raw`function (call, key) {
  "use strict";
  var w = window;
  var doc = document;
  var MAX_NODES = 20000;
  var MAX_REFS = 2000;
  var MAX_NUMBER = ${MAX_REF_NUMBER};
  var MAX_KEPT = 20000;
  var ROLES = { button: 1, link: 1, checkbox: 1, radio: 1, "switch": 1, tab: 1, menuitem: 1,
    menuitemcheckbox: 1, menuitemradio: 1, option: 1, textbox: 1, searchbox: 1, combobox: 1,
    listbox: 1, slider: 1, spinbutton: 1, treeitem: 1 };
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, svg: 1, SVG: 1 };
  var BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|CAPTION|DD|DETAILS|DIALOG|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|HEADER|HR|LABEL|LEGEND|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;

  // References: each element seen keeps its own (ids), and each reference names one element
  // (map). Numbers only go up, so a reference is never given to another element.
  function store() {
    var found = w[key];
    if (!found || typeof found !== "object" || !(found.map instanceof Map) || !(found.ids instanceof WeakMap)) {
      found = { map: new Map(), ids: new WeakMap(), next: 1 };
      try {
        Object.defineProperty(w, key, { value: found, configurable: true, writable: true, enumerable: false });
      } catch (e) {
        w[key] = found;
      }
    }
    return found;
  }
  function clean(text, max) {
    return String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, max || 200);
  }
  function quote(text) {
    return JSON.stringify(String(text));
  }
  function textOf(el, max) {
    var text = typeof el.innerText === "string" ? el.innerText : el.textContent;
    return clean(text, max);
  }
  function visible(el) {
    if (el.hidden) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (typeof el.checkVisibility === "function") {
      try { return el.checkVisibility({ checkVisibilityCSS: true }); } catch (e) {}
    }
    var style = w.getComputedStyle ? w.getComputedStyle(el) : null;
    return !(style && (style.display === "none" || style.visibility === "hidden"));
  }
  function typeOf(el) {
    return String(el.getAttribute("type") || "text").toLowerCase();
  }
  function roleOf(el) {
    var tag = el.tagName.toLowerCase();
    var explicit = String(el.getAttribute("role") || "").split(" ")[0];
    if (explicit && ROLES[explicit]) return explicit;
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = typeOf(el);
      if (type === "hidden") return null;
      if (type === "checkbox" || type === "radio") return type;
      if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return "textbox";
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0)) return "clickable";
    return null;
  }
  function nameOf(el) {
    var label = el.getAttribute("aria-label");
    if (label) return clean(label, 120);
    var by = el.getAttribute("aria-labelledby");
    if (by) {
      var parts = [];
      by.split(/\s+/).forEach(function (id) {
        var target = id ? doc.getElementById(id) : null;
        if (target) parts.push(textOf(target, 120));
      });
      if (parts.join("") !== "") return clean(parts.join(" "), 120);
    }
    var tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      if (el.labels && el.labels.length > 0) {
        var names = [];
        for (var i = 0; i < el.labels.length; i++) names.push(textOf(el.labels[i], 120));
        if (names.join("") !== "") return clean(names.join(" "), 120);
      }
      var type = typeOf(el);
      if ((type === "submit" || type === "button" || type === "reset") && el.value) return clean(el.value, 120);
      if (type === "image" && el.getAttribute("alt")) return clean(el.getAttribute("alt"), 120);
      if (el.getAttribute("placeholder")) return clean(el.getAttribute("placeholder"), 120);
      if (tag !== "select") return clean(el.getAttribute("title"), 120);
    }
    var text = textOf(el, 120);
    if (text !== "") return text;
    var img = el.querySelector ? el.querySelector("img[alt]") : null;
    if (img && img.getAttribute("alt")) return clean(img.getAttribute("alt"), 120);
    return clean(el.getAttribute("title"), 120);
  }
  function editable(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === "textarea") return true;
    if (tag === "input") return !/^(checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/.test(typeOf(el));
    return el.isContentEditable === true;
  }
  function checkedOf(el) {
    return el.tagName.toLowerCase() === "input" ? el.checked === true : el.getAttribute("aria-checked") === "true";
  }
  function details(el, role) {
    var out = [];
    var tag = el.tagName.toLowerCase();
    if (role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox" || role === "menuitemradio") {
      out.push(checkedOf(el) ? "checked" : "not checked");
    }
    if ((tag === "input" || tag === "textarea") && (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "slider")) {
      if (typeOf(el) === "password") out.push(el.value ? "value hidden" : "empty");
      else out.push("value=" + quote(clean(el.value, 300)));
      if (tag === "input" && !/^(text|search|range|number)$/.test(typeOf(el))) out.push("type=" + typeOf(el));
    } else if (role === "textbox" && el.isContentEditable) {
      out.push("value=" + quote(textOf(el, 300)));
    }
    if (tag === "select") {
      var chosen = [];
      var options = [];
      for (var i = 0; i < el.options.length; i++) {
        var option = el.options[i];
        if (option.selected) chosen.push(clean(option.label || option.text, 60));
        if (i < 30) options.push(clean(option.label || option.text, 40));
      }
      out.push("value=" + quote(chosen.join(", ")));
      out.push("options: " + options.join(" | ") + (el.options.length > 30 ? " | …" : ""));
    }
    if (role === "link" && el.getAttribute("href")) out.push("to " + clean(el.getAttribute("href"), 200));
    if (el.disabled === true || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    var expanded = el.getAttribute("aria-expanded");
    if (expanded) out.push(expanded === "true" ? "expanded" : "collapsed");
    if (el.getAttribute("aria-selected") === "true") out.push("selected");
    if (el.required === true) out.push("required");
    if (doc.activeElement === el) out.push("focused");
    return out;
  }
  function describe(el) {
    return (roleOf(el) || el.tagName.toLowerCase()) + " " + quote(nameOf(el));
  }

  function snapshot(maxChars, first) {
    var refs = store();
    if (typeof first === "number" && refs.next < first) refs.next = first;
    // An element that left the page takes its reference with it.
    refs.map.forEach(function (el, ref) { if (!el.isConnected) refs.map.delete(ref); });
    var given = 0;
    var capped = false;
    var spent = false;
    function refFor(el) {
      if (given >= MAX_REFS) { capped = true; return null; }
      var ref = refs.ids.get(el);
      if (!ref) {
        if (refs.next > MAX_NUMBER) { spent = true; return null; }
        ref = "e" + refs.next;
        refs.next += 1;
        refs.ids.set(el, ref);
      }
      // Kept newest last, so the oldest go first past MAX_KEPT.
      refs.map.delete(ref);
      refs.map.set(ref, el);
      given += 1;
      return ref;
    }
    var lines = [];
    var size = 0;
    var cut = false;
    var visited = 0;
    var pending = "";
    function emit(line) {
      if (cut) return;
      if (size + line.length + 1 > maxChars - 200) { cut = true; return; }
      lines.push(line);
      size += line.length + 1;
    }
    function flush() {
      var text = clean(pending, 1000);
      pending = "";
      if (text !== "") emit("- text " + quote(text));
    }
    function walkChildren(parent, quiet) {
      for (var child = parent.firstChild; child; child = child.nextSibling) {
        walk(child, quiet);
        if (cut) return;
      }
    }
    function walk(node, quiet) {
      if (cut) return;
      visited += 1;
      if (visited > MAX_NODES) { cut = true; return; }
      if (node.nodeType === 3) {
        if (!quiet) pending += " " + node.nodeValue;
        return;
      }
      if (node.nodeType !== 1) return;
      var el = node;
      var tag = el.tagName;
      if (SKIP[tag] || !visible(el)) return;
      if (tag === "IFRAME" || tag === "FRAME") {
        flush();
        emit("- frame " + quote(clean(el.getAttribute("title") || el.getAttribute("src"), 200)) + " (not read)");
        return;
      }
      if (tag === "IMG") {
        if (el.getAttribute("alt")) { flush(); emit("- image " + quote(clean(el.getAttribute("alt"), 200))); }
        return;
      }
      var role = roleOf(el);
      if (role) {
        flush();
        var line = "- " + role + " " + quote(nameOf(el));
        var more = details(el, role);
        if (more.length > 0) line += " " + more.join(", ");
        var ref = refFor(el);
        // Said when there is none, so page text at a line's end never reads as a reference.
        line += ref ? " [" + ref + "]" : " [no reference]";
        emit(line);
        // Its text is its name: only what can be acted on inside it is read.
        if (role !== "clickable") { walkChildren(el, true); return; }
      }
      // A label's text is its control's name, read with the control.
      if (tag === "LABEL" && el.control) {
        flush();
        walkChildren(el, true);
        return;
      }
      var heading = /^H([1-6])$/.exec(tag);
      if (heading && !quiet) {
        flush();
        emit("- heading " + quote(textOf(el, 300)) + " (level " + heading[1] + ")");
        walkChildren(el, true);
        return;
      }
      var block = BLOCK.test(tag);
      if (block && !quiet) flush();
      if (el.shadowRoot) walkChildren(el.shadowRoot, quiet);
      walkChildren(el, quiet);
      if (block && !quiet) flush();
    }
    if (doc.body) walk(doc.body, false);
    flush();
    var text = lines.join("\n");
    while (refs.map.size > MAX_KEPT) refs.map.delete(refs.map.keys().next().value);
    if (cut) text += "\n(The page goes on; only its start was read.)";
    if (capped) text += "\n(Only the first " + MAX_REFS + " elements have references.)";
    if (spent) text += "\n(This page has used every reference number, so its newer elements have none.)";
    if (text === "") text = "(The page shows no text.)";
    return { outcome: "read", next: refs.next, content: text };
  }

  function find(ref) {
    var el = store().map.get(ref);
    return el && el.isConnected ? el : null;
  }
  var GONE = { outcome: "gone", content: null };
  function mouse(el, type, pointer) {
    var rect = el.getBoundingClientRect();
    var init = { bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    if (pointer && typeof w.PointerEvent === "function") {
      init.pointerId = 1;
      init.pointerType = "mouse";
      init.isPrimary = true;
      el.dispatchEvent(new w.PointerEvent(type, init));
    } else if (!pointer) {
      el.dispatchEvent(new w.MouseEvent(type, init));
    }
  }
  function click(ref) {
    var el = find(ref);
    if (!el) return GONE;
    var what = ref + ": " + describe(el);
    if (el.disabled === true) return { outcome: "disabled", content: what };
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
    mouse(el, "pointerdown", true);
    mouse(el, "mousedown", false);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    mouse(el, "pointerup", true);
    mouse(el, "mouseup", false);
    el.click();
    return { outcome: "clicked", content: what };
  }
  function prototypeOf(el) {
    var tag = el.tagName;
    if (tag === "TEXTAREA") return w.HTMLTextAreaElement.prototype;
    if (tag === "SELECT") return w.HTMLSelectElement.prototype;
    return w.HTMLInputElement.prototype;
  }
  function setProperty(el, name, value) {
    var found = Object.getOwnPropertyDescriptor(prototypeOf(el), name);
    if (found && found.set) found.set.call(el, value);
    else el[name] = value;
  }
  function inputEvent(el, type, data) {
    var init = { bubbles: true, composed: true, inputType: type, data: data };
    el.dispatchEvent(typeof w.InputEvent === "function" ? new w.InputEvent("input", init) : new w.Event("input", init));
  }
  function caretAtEnd(el) {
    if (el.isContentEditable) {
      var selection = w.getSelection ? w.getSelection() : null;
      if (selection) {
        var range = doc.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } else if (typeof el.setSelectionRange === "function") {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {}
    }
  }
  function insert(el, text) {
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    var done = false;
    try { done = doc.execCommand("insertText", false, text) === true; } catch (e) {}
    if (!done) {
      if (el.isContentEditable) el.textContent = (el.textContent || "") + text;
      else setProperty(el, "value", el.value + text);
      inputEvent(el, "insertText", text);
    }
  }
  function type(ref, text, submit) {
    var el = find(ref);
    if (!el) return GONE;
    var what = ref + ": " + describe(el);
    if (!editable(el) || el.disabled === true || el.readOnly === true) {
      return { outcome: "not-editable", content: what };
    }
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    caretAtEnd(el);
    if (text !== "") insert(el, text);
    var effect = submit ? press("Enter", null, el).effect : "none";
    return { outcome: "typed", effect: effect, content: what };
  }
  function chooseOption(el, value) {
    var wanted = String(value);
    var lower = wanted.toLowerCase();
    var index = -1;
    for (var pass = 0; pass < 2 && index === -1; pass++) {
      for (var i = 0; i < el.options.length; i++) {
        var option = el.options[i];
        var names = [option.label, option.text, option.value];
        for (var j = 0; j < names.length; j++) {
          var name = clean(names[j], 1000);
          if (pass === 0 ? name === wanted : name.toLowerCase() === lower) { index = i; break; }
        }
        if (index !== -1) break;
      }
    }
    if (index === -1) return false;
    setProperty(el, "selectedIndex", index);
    el.dispatchEvent(new w.Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
    return true;
  }
  function fill(fields) {
    var results = [];
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      var el = find(field.ref);
      if (!el) { results.push("gone"); continue; }
      var role = roleOf(el);
      if (el.disabled === true) { results.push("disabled"); continue; }
      if (typeof field.value === "boolean") {
        if (role === "checkbox" || role === "radio" || role === "switch") {
          if (checkedOf(el) !== field.value) el.click();
          results.push(checkedOf(el) ? "checked" : "not-checked");
        } else {
          results.push("not-a-box");
        }
        continue;
      }
      if (el.tagName === "SELECT") {
        results.push(chooseOption(el, field.value) ? "chose" : "no-option");
        continue;
      }
      if (!editable(el) || el.readOnly === true) { results.push("no-value"); continue; }
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      if (el.isContentEditable) {
        el.textContent = field.value;
        inputEvent(el, "insertReplacementText", field.value);
      } else {
        setProperty(el, "value", field.value);
        inputEvent(el, "insertReplacementText", field.value);
        el.dispatchEvent(new w.Event("change", { bubbles: true }));
      }
      results.push("set");
    }
    return { outcome: "filled", fields: results, content: null };
  }
  var CODES = { Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace", Delete: "Delete",
    Space: "Space", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
    Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown" };
  function focusables() {
    var list = doc.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]");
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.disabled === true || el.tabIndex < 0 || !visible(el)) continue;
      if (el.tagName === "INPUT" && typeOf(el) === "hidden") continue;
      out.push(el);
    }
    return out;
  }
  function press(spec, ref, given) {
    var parts = spec.split("+");
    var name = parts.pop();
    if (name === "") { name = "+"; parts.pop(); }
    var mods = { Shift: false, Control: false, Alt: false, Meta: false };
    for (var i = 0; i < parts.length; i++) mods[parts[i]] = true;
    var target = given || (ref ? find(ref) : null);
    if (ref && !target) return { result: GONE, effect: "none" };
    if (target && ref && typeof target.focus === "function") target.focus({ preventScroll: true });
    if (!target) target = doc.activeElement || doc.body;
    var keyValue = name === "Space" ? " " : name;
    var code = CODES[name] || (/^[A-Za-z]$/.test(name) ? "Key" + name.toUpperCase() : /^[0-9]$/.test(name) ? "Digit" + name : "");
    if (keyValue.length === 1 && mods.Shift) keyValue = keyValue.toUpperCase();
    var init = { key: keyValue, code: code, bubbles: true, cancelable: true, composed: true,
      shiftKey: mods.Shift, ctrlKey: mods.Control, altKey: mods.Alt, metaKey: mods.Meta };
    var lines = [];
    if (target !== doc.body) lines.push("Pressed on: " + describe(target));
    var go = target.dispatchEvent(new w.KeyboardEvent("keydown", init));
    var effect = go ? defaultAction(target, name, keyValue, mods, lines) : "handled";
    target.dispatchEvent(new w.KeyboardEvent("keyup", init));
    return { result: { outcome: "pressed", effect: effect, content: lines.join("\n") }, effect: effect };
  }
  // What the browser would have done; the answer is one of main's fixed effects, and what the
  // page names goes in lines.
  function defaultAction(target, name, keyValue, mods, lines) {
    var role = roleOf(target);
    var tag = target.tagName;
    var command = mods.Meta || mods.Control;
    if ((name === "a" || name === "A") && command) {
      if (editable(target)) {
        if (typeof target.select === "function") target.select();
        else { try { doc.execCommand("selectAll"); } catch (e) {} }
        return "selected-all";
      }
      return "none";
    }
    if (command || mods.Alt) return "none";
    if (name === "Enter") {
      if (tag === "INPUT" && target.form && editable(target)) {
        if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
        else target.form.submit();
        return "submitted";
      }
      if (tag === "TEXTAREA" || target.isContentEditable) { insert(target, "\n"); return "new-line"; }
      if (role === "button" || role === "link" || role === "clickable" || role === "menuitem" || role === "tab") {
        target.click();
        return "activated";
      }
      return "none";
    }
    if (name === "Space") {
      if (editable(target)) { insert(target, " "); return "space"; }
      if (role === "button" || role === "checkbox" || role === "radio" || role === "switch" || role === "clickable") {
        target.click();
        return "activated";
      }
      return "none";
    }
    if (name === "Tab") {
      var list = focusables();
      if (list.length === 0) return "none";
      var index = list.indexOf(doc.activeElement);
      var next = mods.Shift ? (index <= 0 ? list.length - 1 : index - 1) : (index + 1) % list.length;
      list[next].focus();
      lines.push("Focus moved to: " + describe(list[next]));
      return "focus-moved";
    }
    if (name === "Backspace" || name === "Delete") {
      if (!editable(target)) return "none";
      var done = false;
      try { done = doc.execCommand(name === "Backspace" ? "delete" : "forwardDelete") === true; } catch (e) {}
      if (!done && name === "Backspace" && !target.isContentEditable) {
        setProperty(target, "value", target.value.slice(0, -1));
        inputEvent(target, "deleteContentBackward", null);
      }
      return "deleted";
    }
    if ((name === "ArrowDown" || name === "ArrowUp") && tag === "SELECT") {
      var to = target.selectedIndex + (name === "ArrowDown" ? 1 : -1);
      if (to < 0 || to >= target.options.length) return "none";
      setProperty(target, "selectedIndex", to);
      target.dispatchEvent(new w.Event("input", { bubbles: true, composed: true }));
      target.dispatchEvent(new w.Event("change", { bubbles: true }));
      lines.push("Chosen: " + quote(clean(target.options[to].label || target.options[to].text, 80)));
      return "chose";
    }
    if (keyValue.length === 1 && editable(target)) { insert(target, keyValue); return "typed"; }
    return "none";
  }

  switch (call.op) {
    case "snapshot": return snapshot(call.maxChars, call.first);
    case "click": return click(call.ref);
    case "type": return type(call.ref, call.text, call.submit);
    case "fill": return fill(call.fields);
    case "press": return press(call.key, call.ref, null).result;
    default: return null;
  }
}`;
