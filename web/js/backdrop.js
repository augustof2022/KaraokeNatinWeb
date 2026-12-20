/* backdrop.js — the host's own picture or video behind an idle screen.
 *
 * The file stays on the host device. Settings are small and live in
 * localStorage; the file itself can be a looping video of tens of megabytes,
 * far past what localStorage holds, so it goes into IndexedDB as a Blob and
 * comes back as an object URL. Nothing here is sent to guests or anywhere
 * else: a background is a property of the screen, not of the room.
 */
(function (global) {
  "use strict";

  var KN = (global.KN = global.KN || {});

  var DB_NAME = "kn-media";
  var STORE = "files";
  var KEY = "backdrop";
  var SETTINGS_KEY = "kn:backdrop";
  var FITS = ["fill", "fit", "stretch", "tile"];
  var DEFAULTS = { fit: "fill", fade: 3 };

  var memory = null;   // fallback when IndexedDB is unavailable (private mode)

  // Reads and writes run one after another, in the order they were asked
  // for, so a removal can never be overtaken by an earlier save still in
  // flight, nor a load answer with a file that has since been replaced.
  var pending = Promise.resolve();
  function inOrder(task) {
    var run = pending.then(task, task);
    pending = run.then(function () {}, function () {});
    return run;
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var idb = global.indexedDB;
      if (!idb) return reject(new Error("no-indexeddb"));
      var req;
      try { req = idb.open(DB_NAME, 1); } catch (e) { return reject(e); }
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("indexeddb-failed")); };
      req.onblocked = function () { reject(new Error("indexeddb-blocked")); };
    });
  }

  function withStore(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode);
        var result;
        tx.oncomplete = function () { db.close(); resolve(result); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error || new Error("indexeddb-failed")); };
        var req = fn(tx.objectStore(STORE));
        if (req) req.onsuccess = function () { result = req.result; };
      });
    });
  }

  function kindOf(type) {
    if (/^video\//.test(type || "")) return "video";
    if (/^image\//.test(type || "")) return "image";
    return null;
  }

  /** Resolves to { blob, kind, name } or null. */
  function loadFile() {
    return inOrder(function () { return withStore("readonly", function (store) { return store.get(KEY); }); })
      .then(function (rec) {
        if (!rec || !rec.blob) return null;
        return { blob: rec.blob, kind: kindOf(rec.type), name: rec.name || "" };
      }, function () { return memory; });
  }

  /** Stores a File. Rejects with "unsupported" for anything but an image or
   * a video, and with "quota" when the device will not keep it. */
  function saveFile(file) {
    var kind = kindOf(file && file.type);
    if (!kind) return Promise.reject(new Error("unsupported"));
    var rec = { blob: file, type: file.type, name: file.name || "", at: Date.now() };
    return inOrder(function () { return withStore("readwrite", function (store) { return store.put(rec, KEY); }); })
      .then(function () {
        memory = null;
        return { blob: file, kind: kind, name: rec.name, kept: true };
      }, function (err) {
        var quota = err && /quota/i.test(String(err.name) + " " + String(err.message));
        if (quota) throw new Error("quota");
        // No IndexedDB here: keep it for this visit only.
        memory = { blob: file, kind: kind, name: rec.name };
        return { blob: file, kind: kind, name: rec.name, kept: false };
      });
  }

  /** Resolves once the file is gone from the device. */
  function clearFile() {
    memory = null;
    return inOrder(function () { return withStore("readwrite", function (store) { return store.delete(KEY); }); })
      .catch(function () { /* nothing kept */ });
  }

  function loadSettings() {
    var out = { fit: DEFAULTS.fit, fade: DEFAULTS.fade };
    try {
      var saved = JSON.parse(global.localStorage.getItem(SETTINGS_KEY) || "null");
      if (saved && FITS.indexOf(saved.fit) >= 0) out.fit = saved.fit;
      if (saved && typeof saved.fade === "number" && saved.fade >= 0 && saved.fade <= 10) out.fade = saved.fade;
    } catch (e) { /* defaults */ }
    return out;
  }

  function saveSettings(s) {
    try { global.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ fit: s.fit, fade: s.fade })); }
    catch (e) { /* storage unavailable */ }
  }

  KN.backdrop = {
    FITS: FITS,
    DEFAULTS: DEFAULTS,
    kindOf: kindOf,
    loadFile: loadFile,
    saveFile: saveFile,
    clearFile: clearFile,
    loadSettings: loadSettings,
    saveSettings: saveSettings
  };
})(typeof window !== "undefined" ? window : globalThis);
