/**
 * Round 9: what the agent's preview tools run in a page (views.ts): reading it as text with a
 * reference for each element that can be acted on, and clicking, typing, filling and pressing keys
 * by reference.
 *
 * It runs in the page's own world (`executeJavaScript`), with only the page's own powers: no Node,
 * no preload, nothing of the app's. So the page can see it, and can change what it finds (a page
 * may redefine the DOM's functions): everything it answers is the page's own data, untrusted.
 * Main checks the answer's shape and bounds every part of it (`readPageAnswer`), waits for it only
 * so long, and the engine hands it to the model marked as page content.
 *
 * The script is a fixed string; what changes per call goes in as JSON arguments, never as code.
 * The references live on the page's `window`, under a name main picks at random per page, until
 * the next snapshot. Key presses are DOM events the script sends (untrusted ones, `isTrusted`
 * false, so they need no window focus); the script then does what a browser would for the common
 * keys: Enter submits a field's form or activates a button or link, Tab moves the focus, Space
 * toggles, Backspace and Delete delete, a character types itself, ⌘A selects all, and the arrow
 * keys move through a list.
 */
import { z } from "zod";

/** The parts of a page's answer main keeps, each bounded. */
export interface PageAnswer {
  ok: boolean;
  note: string;
  content: string | null;
}

export type PageOperation =
  | { op: "snapshot"; maxChars: number }
  | { op: "click"; ref: string }
  | { op: "type"; ref: string; text: string; submit: boolean }
  | { op: "fill"; fields: { ref: string; value: string | boolean }[] }
  | { op: "press"; key: string; ref: string | null };

const NOTE_CHARS = 4000;

const AnswerSchema = z.object({
  ok: z.boolean(),
  note: z.string(),
  content: z.string().nullish(),
});

/** The page's answer, checked and cut to size; a sentence of dawg's when it is not one. */
export function readPageAnswer(value: unknown, maxChars: number): PageAnswer {
  const parsed = AnswerSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, note: "The page's answer could not be read.", content: null };
  }
  const { ok, note, content } = parsed.data;
  const cut = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return {
    ok,
    note: cut(note, NOTE_CHARS),
    content: content === undefined || content === null ? null : cut(content, maxChars),
  };
}

/** The code `executeJavaScript` runs for one operation. */
export function pageCall(operation: PageOperation, key: string): string {
  return `(${PAGE_SCRIPT})(${JSON.stringify(operation)}, ${JSON.stringify(key)})`;
}

/**
 * Plain JavaScript, as a string: a bundler's helpers must never end up in it. Every name it uses
 * is its own or the page's.
 */
export const PAGE_SCRIPT = String.raw`function (call, key) {
  "use strict";
  var w = window;
  var doc = document;
  var MAX_NODES = 20000;
  var MAX_REFS = 2000;
  var ROLES = { button: 1, link: 1, checkbox: 1, radio: 1, "switch": 1, tab: 1, menuitem: 1,
    menuitemcheckbox: 1, menuitemradio: 1, option: 1, textbox: 1, searchbox: 1, combobox: 1,
    listbox: 1, slider: 1, spinbutton: 1, treeitem: 1 };
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, svg: 1, SVG: 1 };
  var BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|CAPTION|DD|DETAILS|DIALOG|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|HEADER|HR|LABEL|LEGEND|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;

  function store() {
    var found = w[key];
    if (!found || typeof found !== "object" || !(found.map instanceof Map)) {
      found = { map: new Map(), next: 1 };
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

  function snapshot(maxChars) {
    var refs = store();
    refs.map = new Map();
    refs.next = 1;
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
        if (refs.next <= MAX_REFS) {
          var ref = "e" + refs.next;
          refs.next += 1;
          refs.map.set(ref, el);
          line += " [" + ref + "]";
        }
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
    if (cut) text += "\n(The page goes on; only its start was read.)";
    if (refs.next > MAX_REFS) text += "\n(Only the first " + MAX_REFS + " elements have references.)";
    if (text === "") text = "(The page shows no text.)";
    return { ok: true, note: "The page as text. Use the references in brackets with the other preview tools.", content: text };
  }

  function find(ref) {
    var el = store().map.get(ref);
    return el && el.isConnected ? el : null;
  }
  function gone(ref) {
    return { ok: false, note: ref + " is not in the page now. Take a new PreviewSnapshot and use its references.", content: null };
  }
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
    if (!el) return gone(ref);
    if (el.disabled === true) return { ok: false, note: "The " + describe(el) + " is disabled.", content: null };
    var what = describe(el);
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
    mouse(el, "pointerdown", true);
    mouse(el, "mousedown", false);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    mouse(el, "pointerup", true);
    mouse(el, "mouseup", false);
    el.click();
    return { ok: true, note: "Clicked the " + what + ".", content: null };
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
    if (!el) return gone(ref);
    if (!editable(el) || el.disabled === true || el.readOnly === true) {
      return { ok: false, note: "The " + describe(el) + " does not take typed text.", content: null };
    }
    var what = describe(el);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    caretAtEnd(el);
    if (text !== "") insert(el, text);
    var note = "Typed " + text.length + " characters into the " + what + ".";
    if (submit) note += press("Enter", null, el).effect;
    return { ok: true, note: note, content: null };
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
    var notes = [];
    var failed = 0;
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      var el = find(field.ref);
      if (!el) { failed += 1; notes.push(field.ref + ": not in the page now"); continue; }
      var role = roleOf(el);
      if (el.disabled === true) { failed += 1; notes.push(field.ref + ": disabled"); continue; }
      if (typeof field.value === "boolean") {
        if (role === "checkbox" || role === "radio" || role === "switch") {
          if (checkedOf(el) !== field.value) el.click();
          notes.push(field.ref + ": " + (checkedOf(el) ? "checked" : "not checked"));
        } else {
          failed += 1;
          notes.push(field.ref + ": true or false is only for a check box, radio button or switch");
        }
        continue;
      }
      if (el.tagName === "SELECT") {
        if (chooseOption(el, field.value)) notes.push(field.ref + ": chose " + quote(clean(field.value, 80)));
        else { failed += 1; notes.push(field.ref + ": no option " + quote(clean(field.value, 80))); }
        continue;
      }
      if (!editable(el) || el.readOnly === true) { failed += 1; notes.push(field.ref + ": does not take a value"); continue; }
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      if (el.isContentEditable) {
        el.textContent = field.value;
        inputEvent(el, "insertReplacementText", field.value);
      } else {
        setProperty(el, "value", field.value);
        inputEvent(el, "insertReplacementText", field.value);
        el.dispatchEvent(new w.Event("change", { bubbles: true }));
      }
      notes.push(field.ref + ": set");
    }
    var done = fields.length - failed;
    return { ok: failed === 0, note: "Filled " + done + " of " + fields.length + " fields (" + notes.join("; ") + ").", content: null };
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
    if (ref && !target) return { result: gone(ref), effect: "" };
    if (target && ref && typeof target.focus === "function") target.focus({ preventScroll: true });
    if (!target) target = doc.activeElement || doc.body;
    var keyValue = name === "Space" ? " " : name;
    var code = CODES[name] || (/^[A-Za-z]$/.test(name) ? "Key" + name.toUpperCase() : /^[0-9]$/.test(name) ? "Digit" + name : "");
    if (keyValue.length === 1 && mods.Shift) keyValue = keyValue.toUpperCase();
    var init = { key: keyValue, code: code, bubbles: true, cancelable: true, composed: true,
      shiftKey: mods.Shift, ctrlKey: mods.Control, altKey: mods.Alt, metaKey: mods.Meta };
    var go = target.dispatchEvent(new w.KeyboardEvent("keydown", init));
    var effect = go ? defaultAction(target, name, keyValue, mods) : " The page handled it.";
    target.dispatchEvent(new w.KeyboardEvent("keyup", init));
    var on = target === doc.body ? "" : " on the " + describe(target);
    return { result: { ok: true, note: "Pressed " + spec + on + "." + effect, content: null }, effect: effect };
  }
  function defaultAction(target, name, keyValue, mods) {
    var role = roleOf(target);
    var tag = target.tagName;
    var command = mods.Meta || mods.Control;
    if ((name === "a" || name === "A") && command) {
      if (editable(target)) {
        if (typeof target.select === "function") target.select();
        else { try { doc.execCommand("selectAll"); } catch (e) {} }
        return " Selected everything in it.";
      }
      return "";
    }
    if (command || mods.Alt) return "";
    if (name === "Enter") {
      if (tag === "INPUT" && target.form && editable(target)) {
        if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
        else target.form.submit();
        return " That submitted its form.";
      }
      if (tag === "TEXTAREA" || target.isContentEditable) { insert(target, "\n"); return " That started a new line."; }
      if (role === "button" || role === "link" || role === "clickable" || role === "menuitem" || role === "tab") {
        target.click();
        return " That activated it.";
      }
      return "";
    }
    if (name === "Space") {
      if (editable(target)) { insert(target, " "); return " That typed a space."; }
      if (role === "button" || role === "checkbox" || role === "radio" || role === "switch" || role === "clickable") {
        target.click();
        return " That activated it.";
      }
      return "";
    }
    if (name === "Tab") {
      var list = focusables();
      if (list.length === 0) return "";
      var index = list.indexOf(doc.activeElement);
      var next = mods.Shift ? (index <= 0 ? list.length - 1 : index - 1) : (index + 1) % list.length;
      list[next].focus();
      return " The focus moved to the " + describe(list[next]) + ".";
    }
    if (name === "Backspace" || name === "Delete") {
      if (!editable(target)) return "";
      var done = false;
      try { done = doc.execCommand(name === "Backspace" ? "delete" : "forwardDelete") === true; } catch (e) {}
      if (!done && name === "Backspace" && !target.isContentEditable) {
        setProperty(target, "value", target.value.slice(0, -1));
        inputEvent(target, "deleteContentBackward", null);
      }
      return " That deleted a character.";
    }
    if ((name === "ArrowDown" || name === "ArrowUp") && tag === "SELECT") {
      var to = target.selectedIndex + (name === "ArrowDown" ? 1 : -1);
      if (to < 0 || to >= target.options.length) return "";
      setProperty(target, "selectedIndex", to);
      target.dispatchEvent(new w.Event("input", { bubbles: true, composed: true }));
      target.dispatchEvent(new w.Event("change", { bubbles: true }));
      return " That chose " + quote(clean(target.options[to].label || target.options[to].text, 80)) + ".";
    }
    if (keyValue.length === 1 && editable(target)) { insert(target, keyValue); return " That typed it."; }
    return "";
  }

  switch (call.op) {
    case "snapshot": return snapshot(call.maxChars);
    case "click": return click(call.ref);
    case "type": return type(call.ref, call.text, call.submit);
    case "fill": return fill(call.fields);
    case "press": return press(call.key, call.ref, null).result;
    default: return { ok: false, note: "Unknown operation.", content: null };
  }
}`;
