/* osk.js — the app's own on-screen keyboard for the host's search.
 *
 * On a TV, projector or tablet the system keyboard slides up over half the
 * screen — over the video the room is singing along to. This keyboard instead
 * sits inside the search panel, as wide as the panel and no wider, so the
 * video, the search box and the results all stay in view while typing.
 *
 * The field it types into is made read-only while it is in charge: that is
 * the only switch every TV browser honours for "do not open your keyboard"
 * (`inputmode="none"` is set too, for the ones that read it). A real keyboard
 * still works — its keys are applied here by hand.
 *
 * Every key is an ordinary button, so a TV remote reaches them with the arrow
 * keys (see dpad.js) and presses them with Enter, and a finger taps them.
 */
(function (global) {
  "use strict";

  var KN = (global.KN = global.KN || {});
  var doc = global.document;

  var ROWS = [
    "1234567890".split(""),
    "qwertyuiop".split(""),
    "asdfghjkl'".split(""),
    "zxcvbnm-&".split("").concat(["back"])
  ];

  function make(tag, attrs, text) {
    var node = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    if (text != null) node.textContent = text;
    return node;
  }

  /**
   * Attach a keyboard to `input`, rendered into `mount`.
   * opts.onSubmit() runs for the Search key and for Enter.
   */
  function create(input, mount, opts) {
    opts = opts || {};
    var enabled = false;
    var open = false;
    var savedMode = null;

    var board = make("div", { class: "osk", role: "group", "aria-label": "Keyboard" });
    board.hidden = true;

    function key(label, value, extra) {
      var b = make("button", { type: "button", class: "osk-key" + (extra ? " " + extra : ""), "data-key": value }, label);
      return b;
    }

    ROWS.forEach(function (row) {
      var line = make("div", { class: "osk-row" });
      row.forEach(function (ch) {
        if (ch === "back") {
          var back = key("⌫", "back", "osk-back");
          back.setAttribute("aria-label", "Delete");
          line.appendChild(back);
        } else {
          var k = key(ch, ch);
          if (ch === "'") k.setAttribute("aria-label", "Apostrophe");
          if (ch === "-") k.setAttribute("aria-label", "Dash");
          if (ch === "&") k.setAttribute("aria-label", "Ampersand");
          line.appendChild(k);
        }
      });
      board.appendChild(line);
    });

    var last = make("div", { class: "osk-row osk-row-actions" });
    var hide = key("Hide", "hide", "osk-wide osk-quiet");
    hide.setAttribute("aria-label", "Hide keyboard");
    var space = key("Space", " ", "osk-space");
    var clear = key("Clear", "clear", "osk-wide osk-quiet");
    clear.setAttribute("aria-label", "Clear search");
    var go = key("Search", "submit", "osk-wide osk-go");
    last.appendChild(hide);
    last.appendChild(space);
    last.appendChild(clear);
    last.appendChild(go);
    board.appendChild(last);
    mount.appendChild(board);

    function changed() {
      // The rest of the app listens for ordinary input events on the field.
      var ev;
      try { ev = new Event("input", { bubbles: true }); }
      catch (e) { ev = doc.createEvent("Event"); ev.initEvent("input", true, false); }
      input.dispatchEvent(ev);
    }

    function type(text) {
      var max = Number(input.getAttribute("maxlength")) || 200;
      if (input.value.length >= max) return;
      input.value += text;
      changed();
    }

    function backspace() {
      if (!input.value) return;
      input.value = input.value.slice(0, -1);
      changed();
    }

    function press(value) {
      if (value === "back") backspace();
      else if (value === "clear") { if (input.value) { input.value = ""; changed(); } }
      else if (value === "hide") { setOpen(false); input.focus(); }
      else if (value === "submit") { if (opts.onSubmit) opts.onSubmit(); }
      else type(value);
    }

    board.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest(".osk-key") : null;
      if (!b || !board.contains(b)) return;
      press(b.getAttribute("data-key"));
    });

    /** A real keyboard keeps working while the field is read-only. */
    function physical(e) {
      if (!enabled || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Enter" && e.target === input) {
        e.preventDefault();
        if (!open) setOpen(true);
        else if (opts.onSubmit) opts.onSubmit();
        return;
      }
      if (e.key === "Escape" && open) { e.preventDefault(); setOpen(false); input.focus(); return; }
      if (e.key === "Backspace") { e.preventDefault(); backspace(); return; }
      if (e.key && e.key.length === 1) { e.preventDefault(); type(e.key); }
    }
    input.addEventListener("keydown", physical);
    board.addEventListener("keydown", function (e) {
      // Enter on a key button is the button's own click; letters typed on a
      // real keyboard while a key has focus still go into the field.
      if (e.key === "Enter" || e.key === " ") return;
      physical(e);
    });
    // Pasting a YouTube link into a read-only field does nothing by default.
    input.addEventListener("paste", function (e) {
      if (!enabled) return;
      var text = e.clipboardData && e.clipboardData.getData("text");
      if (text) { e.preventDefault(); type(text.trim()); }
    });
    input.addEventListener("click", function () { if (enabled) setOpen(true); });

    function setOpen(on) {
      open = !!(on && enabled);
      board.hidden = !open;
      mount.classList.toggle("osk-open", open);
      input.setAttribute("aria-expanded", String(open));
      if (opts.onToggle) opts.onToggle(open);
    }

    function setEnabled(on) {
      on = !!on;
      if (on === enabled) return;
      enabled = on;
      if (on) {
        savedMode = input.getAttribute("inputmode");
        input.readOnly = true;
        input.setAttribute("inputmode", "none");
        input.classList.add("osk-input");
      } else {
        input.readOnly = false;
        if (savedMode === null) input.removeAttribute("inputmode");
        else input.setAttribute("inputmode", savedMode);
        input.classList.remove("osk-input");
        input.removeAttribute("aria-expanded");
        setOpen(false);
      }
    }

    return {
      element: board,
      setEnabled: setEnabled,
      isEnabled: function () { return enabled; },
      open: function () { setOpen(true); },
      close: function () { setOpen(false); },
      isOpen: function () { return open; },
      press: press
    };
  }

  /** TVs, projectors and touch-first screens get the built-in keyboard by
   * default; a laptop with a real keyboard does not. */
  function preferredByDefault(isTv) {
    if (isTv) return true;
    try {
      return global.matchMedia("(pointer: coarse)").matches || global.matchMedia("(hover: none)").matches;
    } catch (e) { return false; }
  }

  KN.osk = { create: create, preferredByDefault: preferredByDefault };
})(typeof window !== "undefined" ? window : globalThis);
