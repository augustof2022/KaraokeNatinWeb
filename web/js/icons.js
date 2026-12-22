/* icons.js — the app's whole icon set, drawn rather than typed.
 *
 * Emoji and dingbats were standing in for icons here, and they are not icons:
 * every platform draws them differently, ✕ and ▶ sit on the text baseline while
 * 🔊 and 👥 are full-colour pictures that ignore the theme, and none of them
 * scale with the button they live in. These are 24×24 line drawings on
 * `currentColor`, so one stylesheet rule sizes them and they inherit hover,
 * dark mode, and the accent colour for free.
 *
 * Markup for the icons that never change lives in index.html; anything drawn
 * from script asks for one here by name.
 */
(function (global) {
  "use strict";

  var KN = (global.KN = global.KN || {});

  /* Shared geometry, so a new icon cannot drift from the others by accident. */
  /* width/height are intrinsic fallbacks, not the real size — the stylesheet
   * sizes `.i` per host. Without them an <svg> with only a viewBox falls back
   * to 300×150, so one stylesheet that fails to load (or arrives from a stale
   * cache) would not just look plain, it would blow the layout apart. */
  var HEAD =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" ' +
    'class="i" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">';

  var SHAPES = {
    wave: '<path d="M2 11v2m3.3-6v10m3.4-14v18M12 8v8m3.3-11v14m3.4-11v8m3.3-5v2" stroke-width="2.3"/>',
    link: '<path d="M9 15l6-6m-4-3 2-2a5 5 0 1 1 7 7l-2 2M6 11l-2 2a5 5 0 0 0 7 7l2-2"/>',
    leave: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m0-8h11m-5-5 5 5-5 5"/>',
    music: '<path d="M9 17V6l11-3v12M9 10l11-3"/><ellipse cx="6" cy="17.5" rx="3" ry="2.5"/><ellipse cx="17" cy="15.5" rx="3" ry="2.5"/>',
    screen: '<rect x="2" y="4" width="20" height="14" rx="2.5"/><path d="M8 21h8M12 18v3"/><path d="M10 8l5 3-5 3z" fill="currentColor" stroke-width="1"/>',
    phone: '<rect x="5.5" y="1.8" width="13" height="20.4" rx="2.8"/><path d="M11 18.7h2"/>',
    person: '<circle cx="12" cy="7.5" r="4"/><path d="M4.5 21v-1a6 6 0 0 1 6-6h3a6 6 0 0 1 6 6v1"/>',
    hash: '<path d="M10 3 6 21m12-18-4 18M4 9h17M3 15h17"/>',
    youtube: '<rect x="1" y="4.3" width="22" height="15.4" rx="4.5" fill="#f32" stroke="none"/><path d="M10 8.5l6 3.5-6 3.5z" fill="white" stroke="none"/>',
    help: '<circle cx="12" cy="12" r="9.5"/><path d="M9 9a3 3 0 1 1 4.2 2.75c-.9.4-1.2 1-1.2 1.75M12 17h.01"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
    heart: '<path d="M12 21 4 13C-2 7 6 0 12 6c6-6 14 1 8 7Z"/>',
    mini: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M12 12h7v5h-7Z" fill="currentColor"/>',
    restore: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 14V9h5m-5 0 8 7"/>',
    play: '<path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke-linejoin="round" />',
    pause: '<path d="M9.5 5v14M14.5 5v14" stroke-width="2.4" />',
    skip: '<path d="M5.5 5.2v13.6L15 12z" fill="currentColor" /><path d="M18.5 5v14" />',
    restart: '<path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20.5 4.2v5h-5" />',

    "volume-on":
      '<path d="M4 9.3h3.3L12 5.4v13.2L7.3 14.7H4z" fill="currentColor" stroke-linejoin="round" />' +
      '<path d="M15.8 9.4a3.9 3.9 0 0 1 0 5.2" /><path d="M18.4 6.7a7.6 7.6 0 0 1 0 10.6" />',
    // Hide: an eye with a stroke through it.
    "eye-off":
      '<path d="M3.5 3.5l17 17" />' +
      '<path d="M10.2 5.3A9.6 9.6 0 0 1 12 5.1c4.9 0 8.4 4.1 9.4 6.9-.4 1.2-1.3 2.6-2.5 3.9" />' +
      '<path d="M6.7 6.8C4.7 8.1 3.2 10.1 2.6 12c1 2.8 4.5 6.9 9.4 6.9 1.9 0 3.5-.6 4.9-1.5" />' +
      '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />',
    "volume-off":
      '<path d="M4 9.3h3.3L12 5.4v13.2L7.3 14.7H4z" fill="currentColor" stroke-linejoin="round" />' +
      '<path d="M16.2 9.8l5 4.4M21.2 9.8l-5 4.4" />',

    fullscreen:
      '<path d="M4 9V5.6A1.6 1.6 0 0 1 5.6 4H9" /><path d="M15 4h3.4A1.6 1.6 0 0 1 20 5.6V9" />' +
      '<path d="M20 15v3.4a1.6 1.6 0 0 1-1.6 1.6H15" /><path d="M9 20H5.6A1.6 1.6 0 0 1 4 18.4V15" />',
    "fullscreen-exit":
      '<path d="M9.4 4v3.8a1.6 1.6 0 0 1-1.6 1.6H4" /><path d="M20 9.4h-3.8a1.6 1.6 0 0 1-1.6-1.6V4" />' +
      '<path d="M14.6 20v-3.8a1.6 1.6 0 0 1 1.6-1.6H20" /><path d="M4 14.6h3.8a1.6 1.6 0 0 1 1.6 1.6V20" />',

    guests:
      '<circle cx="9.3" cy="8.4" r="3.3" /><path d="M3.4 19.4a5.9 5.9 0 0 1 11.8 0" />' +
      '<path d="M16.4 5.6a3.3 3.3 0 0 1 0 5.6" /><path d="M17.6 13.9a5.9 5.9 0 0 1 3 5.5" />',
    broker:
      '<circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none" />' +
      '<path d="M8.5 15.5a5 5 0 0 1 0-7" /><path d="M15.5 8.5a5 5 0 0 1 0 7" />' +
      '<path d="M5.8 18.2a8.8 8.8 0 0 1 0-12.4" /><path d="M18.2 5.8a8.8 8.8 0 0 1 0 12.4" />',

    close: '<path d="M6.2 6.2l11.6 11.6M17.8 6.2L6.2 17.8" />',
    check: '<path d="M5 12.6l4.6 4.6L19 7.4" />',
    plus: '<path d="M12 5.5v13M5.5 12h13" />',

    "arrow-right": '<path d="M4.6 12h14" /><path d="M13 6.4l5.6 5.6L13 17.6" />',
    "arrow-up-right": '<path d="M7 17L17 7" /><path d="M8.6 7H17v8.4" />',
    "to-top": '<path d="M5.2 4.4h13.6" /><path d="M12 20V9" /><path d="M7.4 13.6L12 9l4.6 4.6" />',
    "chevron-up": '<path d="M6.4 14.6L12 9l5.6 5.6" />',
    "chevron-down": '<path d="M6.4 9.4L12 15l5.6-5.6" />',
    "chevron-right": '<path d="M9.4 6.4L15 12l-5.6 5.6" />',

    star: '<path d="M12 4.3l2.44 4.94 5.46.8-3.95 3.84.93 5.42L12 16.74l-4.88 2.56.93-5.42-3.95-3.84 5.46-.8z" />',
    "star-filled":
      '<path d="M12 4.3l2.44 4.94 5.46.8-3.95 3.84.93 5.42L12 16.74l-4.88 2.56.93-5.42-3.95-3.84 5.46-.8z" ' +
      'fill="currentColor" />',

    pencil:
      '<path d="M4.6 19.4l.9-3.9L15.7 5.3a1.9 1.9 0 0 1 2.7 0l.3.3a1.9 1.9 0 0 1 0 2.7L8.5 18.5z" />' +
      '<path d="M14.6 6.4l3 3" />',

    /* Room tabs */
    "tab-queue": '<path d="M4 7h11" /><path d="M4 12h11" /><path d="M4 17h7" /><path d="M17.4 14.2l3-1.9-3-1.9z" fill="currentColor" />',
    "tab-search": '<circle cx="10.8" cy="10.8" r="5.8" /><path d="M15.2 15.2L20 20" />',
    "tab-library": '<path d="M4 4v16M9 4v16m5-15 6 14"/>',
    "tab-scores":
      '<path d="M7.4 4.4h9.2v4a4.6 4.6 0 0 1-9.2 0z" /><path d="M7.4 6h-2a2 2 0 0 0 2.6 2.6" />' +
      '<path d="M16.6 6h2a2 2 0 0 1-2.6 2.6" /><path d="M12 13v3.4" /><path d="M8.6 19.6h6.8l-.7-3.2H9.3z" />',
    "tab-singers":
      '<circle cx="9.3" cy="8.4" r="3.3" /><path d="M3.4 19.4a5.9 5.9 0 0 1 11.8 0" />' +
      '<path d="M16.4 5.6a3.3 3.3 0 0 1 0 5.6" /><path d="M17.6 13.9a5.9 5.9 0 0 1 3 5.5" />',
    "tab-setup":
      '<path d="M4 7.5h5" /><path d="M13 7.5h7" /><circle cx="11" cy="7.5" r="2" />' +
      '<path d="M4 16.5h7" /><path d="M15 16.5h5" /><circle cx="13" cy="16.5" r="2" />',
    "tab-invite":
      '<rect x="4" y="4" width="6.4" height="6.4" rx="1.4" /><rect x="4" y="13.6" width="6.4" height="6.4" rx="1.4" />' +
      '<rect x="13.6" y="4" width="6.4" height="6.4" rx="1.4" /><path d="M13.6 13.8h3v3h-3z" fill="currentColor" stroke="none" />' +
      '<path d="M19.4 13.8h.6v.6h-.6z" fill="currentColor" stroke="none" /><path d="M13.6 19.4h.6v.6h-.6z" fill="currentColor" stroke="none" />' +
      '<path d="M19.4 19.4h.6v.6h-.6z" fill="currentColor" stroke="none" /><path d="M16.6 16.8h3v3" />',
    /* A die mid-roll: the tab is Games, and the first one is a roulette. */
    "tab-games":
      '<rect x="4.2" y="4.2" width="15.6" height="15.6" rx="3.4" />' +
      '<circle cx="9" cy="9" r="1.25" fill="currentColor" stroke="none" />' +
      '<circle cx="15" cy="9" r="1.25" fill="currentColor" stroke="none" />' +
      '<circle cx="12" cy="12" r="1.25" fill="currentColor" stroke="none" />' +
      '<circle cx="9" cy="15" r="1.25" fill="currentColor" stroke="none" />' +
      '<circle cx="15" cy="15" r="1.25" fill="currentColor" stroke="none" />',

    /* The grab rail on a queue row: six dots is the one shape every desktop
     * has agreed means "pick this up", which matters more here than novelty. */
    grip:
      '<circle cx="9" cy="6.4" r="1.35" fill="currentColor" stroke="none" />' +
      '<circle cx="15" cy="6.4" r="1.35" fill="currentColor" stroke="none" />' +
      '<circle cx="9" cy="12" r="1.35" fill="currentColor" stroke="none" />' +
      '<circle cx="15" cy="12" r="1.35" fill="currentColor" stroke="none" />' +
      '<circle cx="9" cy="17.6" r="1.35" fill="currentColor" stroke="none" />' +
      '<circle cx="15" cy="17.6" r="1.35" fill="currentColor" stroke="none" />',

    /* Light and dark, drawn as what they are. The moon is filled and coloured
     * by the stylesheet rather than here, so one shape serves both themes. */
    sun:
      '<circle cx="12" cy="12" r="4.1" />' +
      '<path d="M12 2.9v2.2M12 18.9v2.2M2.9 12h2.2M18.9 12h2.2" />' +
      '<path d="M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />',
    moon: '<path d="M20 14.2A8.4 8.4 0 0 1 9.8 4a8.4 8.4 0 1 0 10.2 10.2z" />',

    /* Approval, statistics, and the wheel — the three new rooms in the app. */
    shield: '<path d="M12 3.6l6.6 2.6v5.2c0 4-2.7 7.2-6.6 9-3.9-1.8-6.6-5-6.6-9V6.2z" /><path d="M8.9 12.1l2.2 2.2 4-4.3" />',
    stats: '<path d="M4 19.4h16" /><path d="M6.8 19.4v-6" /><path d="M11.6 19.4V7.2" /><path d="M16.4 19.4v-9" />',
    dice:
      '<rect x="4.2" y="4.2" width="15.6" height="15.6" rx="3.4" />' +
      '<circle cx="8.6" cy="8.6" r="1.3" fill="currentColor" stroke="none" />' +
      '<circle cx="15.4" cy="15.4" r="1.3" fill="currentColor" stroke="none" />' +
      '<circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />',
    trash: '<path d="M4.8 6.6h14.4" /><path d="M9.4 6.6V4.8h5.2v1.8" /><path d="M6.6 6.6l.9 12.2h9l.9-12.2" /><path d="M10.2 10v5.6M13.8 10v5.6" />',
    clock: '<circle cx="12" cy="12" r="8.2" /><path d="M12 7.2V12l3.2 2" />',
    mic: '<rect x="9.4" y="3.4" width="5.2" height="10.6" rx="2.6" /><path d="M6 12a6 6 0 0 0 12 0" /><path d="M12 18v2.6" /><path d="M9 20.6h6" />'
  };

  /* Parsed rather than assigned through innerHTML: an <svg> element's innerHTML
   * is not universally reliable, and a parsed document gives the SVG namespace
   * correctly in every engine that matters. */
  var parser = global.DOMParser ? new global.DOMParser() : null;
  var cache = {};

  function markup(name) {
    var shape = SHAPES[name];
    if (!shape) throw new Error("unknown icon: " + name);
    return HEAD + shape + "</svg>";
  }

  /** A fresh <svg> node for `name`; `cls` adds classes beside the base `i`. */
  function icon(name, cls) {
    if (!cache[name]) {
      if (!parser) return null;
      var doc = parser.parseFromString(markup(name), "image/svg+xml");
      cache[name] = doc.documentElement;
    }
    var node = document.importNode(cache[name], true);
    if (cls) node.setAttribute("class", "i " + cls);
    return node;
  }

  /** Replaces whatever `node` is showing with a single icon. */
  function setIcon(node, name, cls) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
    var svg = icon(name, cls);
    if (svg) node.appendChild(svg);
  }

  KN.icon = icon;
  KN.setIcon = setIcon;
  KN.iconMarkup = markup;
})(typeof window !== "undefined" ? window : globalThis);
