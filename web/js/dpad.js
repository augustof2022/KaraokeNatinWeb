/* dpad.js — move around the page with a TV remote's arrow keys.
 *
 * A TV browser in remote (non-mouse) mode delivers the D-pad as ArrowUp/Down/
 * Left/Right and the centre button as Enter, but does nothing with them on an
 * ordinary web page: focus stays where it is and the only way forward is the
 * browser's mouse-cursor mode. This turns the arrows into spatial navigation:
 * each press moves focus to the nearest control in that direction, the way a
 * TV app's own menus behave. Enter then does what a click would.
 *
 * Geometry rather than tab order, because the host screen is a grid (video and
 * controls on the left, tabs and lists on the right) and "down" has to mean
 * the thing that is visibly below, not the next thing in the source.
 *
 * Mark a container `data-dpad-row` to keep left/right inside it, and a
 * column `data-dpad-group` to keep up/down inside it while it has somewhere
 * to go. Mark a control `data-dpad-last` to make it a last resort: it is only
 * chosen when nothing else lies in that direction (the round toggles that
 * bring back hidden fullscreen controls, which must not stand between the
 * controls and the up-next strip, but must be reachable once both are gone).
 *
 * Native behaviour is kept wherever a control already owns an arrow key: a
 * slider takes left/right to change its value, a text field takes left/right
 * to move its caret until the caret reaches an end. Up and down always move.
 */
(function (global) {
  "use strict";

  var KN = (global.KN = global.KN || {});
  var doc = global.document;

  var FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";
  var DIRS = {
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Up: "up", Down: "down", Left: "left", Right: "right"
  };
  // Older TV browsers report the D-pad only by keyCode.
  var KEYCODES = { 37: "left", 38: "up", 39: "right", 40: "down" };
  var TEXT_TYPES = /^(text|search|url|tel|email|password|number)$/;

  var beforeMove = [];
  var scopeFn = null;

  function direction(e) {
    return DIRS[e.key] || (!e.key || e.key === "Unidentified" ? KEYCODES[e.keyCode] : null) || null;
  }

  function isTextField(node) {
    return !!node && ((node.tagName === "INPUT" && TEXT_TYPES.test(node.type || "text")) ||
      node.tagName === "TEXTAREA" || node.isContentEditable);
  }

  /** Can the remote land here right now? */
  function usable(node) {
    if (node.disabled || node.hasAttribute("data-dpad-skip")) return false;
    if (node.tagName === "IFRAME") return false;     // a cross-origin frame keeps the keys
    if (node.getAttribute("tabindex") === "-1") return false;
    if (node.tagName === "INPUT" && node.type === "hidden") return false;
    if (node.closest("[inert]")) return false;
    // A closed <details> still lays out its content in some engines, but
    // nothing in it can take focus — only its summary.
    var details = node.closest("details");
    if (details && !details.open && !(node.tagName === "SUMMARY" && node.parentNode === details)) return false;
    if (node.checkVisibility && !node.checkVisibility({ visibilityProperty: true })) return false;
    var r = node.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    var style = global.getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  /** The part of the page the remote is confined to: an open dialog, else
   * the fullscreen element, else the whole page. */
  function scope() {
    var custom = scopeFn && scopeFn();
    if (custom) return custom;
    var open = Array.prototype.filter.call(doc.querySelectorAll(".modal-backdrop:not([hidden])"), function (m) {
      return m.getClientRects().length > 0;
    });
    if (open.length) return open[open.length - 1];
    return doc.fullscreenElement || doc.webkitFullscreenElement || doc.body;
  }

  function candidates(root) {
    return Array.prototype.filter.call(root.querySelectorAll(FOCUSABLE), usable);
  }

  /** Where focus goes when nothing (or nothing reachable) has it yet. */
  function home(root, list) {
    var preferred = list.find(function (node) { return node.hasAttribute("data-dpad-home"); });
    if (preferred) return preferred;
    var vw = global.innerWidth, vh = global.innerHeight;
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw) return list[i];
    }
    return list[0] || null;
  }

  /** What the user sees as the control: a checkbox is its whole labelled
   * row, not the small box at its left edge. */
  function box(node) {
    if (node.tagName === "INPUT" && (node.type === "checkbox" || node.type === "radio")) {
      var label = node.closest("label");
      if (label) return label.getBoundingClientRect();
    }
    return node.getBoundingClientRect();
  }

  function overlap(a1, a2, b1, b2) {
    // Distance between two intervals on one axis; 0 when they overlap.
    if (b2 < a1) return a1 - b2;
    if (b1 > a2) return b1 - a2;
    return 0;
  }

  /** The nearest ancestor that scrolls vertically, if any. */
  function scroller(node) {
    for (var p = node.parentElement; p && p !== doc.body; p = p.parentElement) {
      var oy = global.getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight + 1) return p;
    }
    return null;
  }

  /** The nearest candidate in a direction. Things straight ahead beat things
   * off to the side: the sideways gap counts three times as much as the
   * distance travelled, so "down" from a button finds what is under it rather
   * than something closer but in the next column. */
  function nearest(from, list, dir) {
    var r = box(from);
    var cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    var vertical = dir === "up" || dir === "down";
    var group = from.closest("[data-dpad-group]");

    function pick(strict) {
      var best = null, bestScore = Infinity;
      list.forEach(function (node) {
        if (node === from || node.contains(from) || from.contains(node)) return;
        var b = box(node);
        var bx = (b.left + b.right) / 2, by = (b.top + b.bottom) / 2;
        var main;
        if (strict) {
          if (dir === "down") main = b.top - r.bottom;
          else if (dir === "up") main = r.top - b.bottom;
          else if (dir === "right") main = b.left - r.right;
          else main = r.left - b.right;
          if (main < -4) return;
          main = Math.max(0, main);
        } else {
          main = dir === "down" ? by - cy : dir === "up" ? cy - by : dir === "right" ? bx - cx : cx - bx;
          if (main <= 4) return;
        }
        var cross = vertical ? overlap(r.left, r.right, b.left, b.right) : overlap(r.top, r.bottom, b.top, b.bottom);
        var drift = vertical ? Math.abs(bx - cx) : Math.abs(by - cy);
        var score = main + cross * 3 + drift * 0.05;
        // Up and down stay in their column (video side, panel side) while it
        // has anything left in that direction; left and right switch columns.
        if (vertical && group && !group.contains(node)) score += 1000;
        if (score < bestScore) { bestScore = score; best = node; }
      });
      return best;
    }
    // Inside a scrolling list, up and down walk the list first: its items
    // scrolled out of view sit behind whatever is above the list, and must
    // not lose to it. Focusing one scrolls it back into view.
    if (vertical) {
      var area = scroller(from);
      if (area) {
        var all = list;
        list = all.filter(function (node) { return area.contains(node); });
        var inside = pick(true) || pick(false);
        list = all;
        if (inside) return inside;
      }
    }
    return pick(true) || pick(false);
  }

  function focus(node) {
    if (!node) return;
    try { node.focus({ preventScroll: true }); } catch (e) { node.focus(); }
    if (node.scrollIntoView) node.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function setRemoteMode(on) {
    if (doc.body) doc.body.classList.toggle("kn-dpad", on);
  }

  /** Move focus one step. Returns the element focused, or null. */
  function move(dir) {
    beforeMove.forEach(function (fn) {
      try { fn(dir); } catch (e) { console.error("[kn] dpad", e); }
    });
    var root = scope();
    var list = candidates(root);
    if (!list.length) return null;
    var current = doc.activeElement;
    var target;
    var first = list.filter(function (node) { return !node.hasAttribute("data-dpad-last"); });
    if (!current || current === doc.body || !root.contains(current) || list.indexOf(current) < 0) {
      target = home(root, first.length ? first : list);
    } else {
      // A row (the up-next strip, the tab bar) keeps left and right to itself
      // and stops at its ends, as a TV app's rows do; up and down leave it.
      var row = (dir === "left" || dir === "right") && current.closest("[data-dpad-row]");
      if (row) {
        list = list.filter(function (node) { return row.contains(node); });
        first = first.filter(function (node) { return row.contains(node); });
      }
      target = nearest(current, first, dir) || nearest(current, list, dir);
      // Coming into a row from above or below lands on its selected item (the
      // open tab), not whichever item happened to sit closest.
      var into = target && !row && target.closest("[data-dpad-row]");
      if (into && !into.contains(current)) {
        var picked = into.querySelector('[aria-selected="true"]');
        if (picked && list.indexOf(picked) >= 0) target = picked;
      }
    }
    if (target) focus(target);
    return target && doc.activeElement === target ? target : null;
  }

  function onKeydown(e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    var t = e.target;
    var dir = direction(e);
    if (dir) {
      if (t && (t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      var horizontal = dir === "left" || dir === "right";
      if (t && t.tagName === "INPUT") {
        if (t.type === "range" && horizontal) { setRemoteMode(true); return; }
        if (isTextField(t) && !t.readOnly && horizontal) {
          // Let the caret move, and only leave the field from its ends.
          var start = null, end = null, len = (t.value || "").length;
          try { start = t.selectionStart; end = t.selectionEnd; } catch (err) { /* no selection API */ }
          if (start === null) return;
          if (dir === "left" && !(start === 0 && end === 0)) return;
          if (dir === "right" && !(start === len && end === len)) return;
        }
      }
      e.preventDefault();
      setRemoteMode(true);
      move(dir);
      return;
    }
    if (e.key === "Enter" || e.keyCode === 13) {
      // Buttons and links click on Enter by themselves; checkboxes do not.
      if (t && t.tagName === "INPUT" && (t.type === "checkbox" || t.type === "radio")) {
        e.preventDefault();
        setRemoteMode(true);
        t.click();
      } else if (t && t.tagName === "SELECT" && typeof t.showPicker === "function") {
        // A desktop-style select ignores Enter; a remote has nothing else.
        try { t.showPicker(); e.preventDefault(); } catch (err) { /* not allowed here */ }
      }
    }
  }

  var started = false;
  function start() {
    if (started || !doc) return;
    started = true;
    doc.addEventListener("keydown", onKeydown);
    // A mouse or a finger takes over: drop the oversized remote focus ring.
    ["pointerdown", "mousedown", "touchstart"].forEach(function (name) {
      doc.addEventListener(name, function () { setRemoteMode(false); }, { passive: true, capture: true });
    });
  }

  KN.dpad = {
    start: start,
    move: move,
    /** Run before each move, e.g. to reveal auto-hidden controls first. */
    onBeforeMove: function (fn) { beforeMove.push(fn); },
    /** Override how the reachable area is chosen. */
    setScope: function (fn) { scopeFn = fn; },
    isTextField: isTextField,
    _nearest: nearest
  };

  if (doc) start();
})(typeof window !== "undefined" ? window : globalThis);
