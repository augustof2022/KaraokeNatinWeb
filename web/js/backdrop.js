/* backdrop.js — the host's own picture or video behind an idle screen.
 *
 * The file stays on the host device. Settings are small and live in
 * localStorage; the file itself can be a looping video of tens of megabytes,
 * far past what localStorage holds, so it goes into IndexedDB as a Blob and
 * comes back as an object URL. A background is a property of the screen,
 * not of the room: the host keeps the file and guests never receive it.
 *
 * A co-host can send one from a phone. The file goes down the room's own
 * data channel in small numbered pieces, a few at a time, each one
 * acknowledged before more are sent — so songs, votes and heartbeats keep
 * flowing past it — and the host checks it can actually show the result
 * before replacing anything. To keep that trip short, a picture is scaled to
 * at most 1920 px on its long side first, and a video may be 10 seconds and
 * 20 MB at most: a short loop, which is what a background is.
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

  var MB = 1024 * 1024;
  var LIMITS = {
    videoSeconds: 10,     // a loop, not a film
    videoBytes: 20 * MB,  // a 10 s 1080p phone clip is usually 6-20 MB
    imageBytes: 8 * MB,   // after scaling; pictures are rarely near this
    imageSide: 1920       // a TV is at most this wide that matters
  };
  var CHUNK = 32 * 1024;  // raw bytes per piece: ~43 KB of base64, far under any channel's limit
  var WINDOW = 6;         // pieces in flight at once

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

  /* ---------------- checking and preparing a file ---------------- */

  function fail(code) { return new Error(code); }

  function objectUrl(blob) { return global.URL.createObjectURL(blob); }

  /** Can this browser show it? Decodes a picture, or loads a video's first
   * frame, within `ms`. Resolves { width, height, duration }; rejects with
   * "unplayable" when the browser says no, or "timeout" when it never says. */
  function probe(blob, kind, ms) {
    return new Promise(function (resolve, reject) {
      var doc = global.document;
      var url = objectUrl(blob);
      var done = false;
      var node;
      var timer = setTimeout(function () { finish(fail("timeout")); }, ms || 10000);
      function finish(err, info) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (node && kind === "video") { node.removeAttribute("src"); try { node.load(); } catch (e) { /* gone */ } }
        global.URL.revokeObjectURL(url);
        if (err) reject(err); else resolve(info);
      }
      if (kind === "image") {
        node = new global.Image();
        node.onload = function () { finish(null, { width: node.naturalWidth, height: node.naturalHeight, duration: 0, image: node }); };
        node.onerror = function () { finish(fail("unplayable")); };
        node.src = url;
        return;
      }
      node = doc.createElement("video");
      node.muted = true;
      node.playsInline = true;
      node.preload = "auto";
      node.onloadeddata = function () {
        finish(null, { width: node.videoWidth, height: node.videoHeight, duration: node.duration });
      };
      node.onerror = function () { finish(fail("unplayable")); };
      node.src = url;
    });
  }

  /** A video's length from its metadata, without waiting for a frame. Some
   * files (WebM recorded in a browser) say "unknown" until asked to seek to
   * their end, so those are asked. */
  function videoSeconds(blob) {
    return new Promise(function (resolve, reject) {
      var node = global.document.createElement("video");
      var url = objectUrl(blob);
      var done = false;
      var timer = setTimeout(function () { finish(fail("unreadable")); }, 10000);
      function finish(err, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        node.removeAttribute("src");
        global.URL.revokeObjectURL(url);
        if (err) reject(err); else resolve(value);
      }
      function known() { return isFinite(node.duration) && node.duration > 0; }
      node.muted = true;
      node.preload = "metadata";
      node.onloadedmetadata = function () {
        if (known()) return finish(null, node.duration);
        node.ondurationchange = node.ontimeupdate = function () { if (known()) finish(null, node.duration); };
        try { node.currentTime = 1e101; } catch (e) { finish(fail("unreadable")); }
      };
      node.onerror = function () { finish(fail("unreadable")); };
      node.src = url;
    });
  }

  function scaleImage(file, info) {
    var side = Math.max(info.width, info.height);
    var tooWide = side > LIMITS.imageSide;
    // GIFs keep their animation; small pictures go as they are. Anything wider
    // than a TV is always scaled: a TV pays for every pixel in memory.
    if (file.type === "image/gif" || (!tooWide && file.size <= 2 * MB)) return Promise.resolve(file);
    var scale = Math.min(1, LIMITS.imageSide / side);
    var canvas = global.document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(info.width * scale));
    canvas.height = Math.max(1, Math.round(info.height * scale));
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(info.image, 0, 0, canvas.width, canvas.height);
    return new Promise(function (resolve) {
      if (!canvas.toBlob) return resolve(file);
      canvas.toBlob(function (out) {
        canvas.width = canvas.height = 0;   // hand its pixels back now, not at the next collection
        resolve(out && (tooWide || out.size < file.size) ? out : file);
      }, "image/jpeg", 0.86);
    });
  }

  /** A picture for this screen, scaled down if it is larger than a TV can use:
   * a decoded photo costs 4 bytes a pixel for as long as it is set, whatever
   * its file size. Never rejects; what cannot be read or scaled comes back as
   * it was, and so do videos. */
  function shrink(file) {
    if (kindOf(file && file.type) !== "image") return Promise.resolve(file);
    return probe(file, "image", 15000)
      .then(function (info) { return scaleImage(file, info); })
      .catch(function () { return file; });
  }

  /** Get a phone's file ready to send: pictures are scaled down and sent as
   * JPEG (GIFs as they are); videos are checked against the limits. Resolves
   * { blob, name, mime, kind, size, seconds }, or rejects with one of
   * "unsupported", "too-long", "too-big", "unreadable". */
  function prepare(file) {
    var kind = kindOf(file && file.type);
    if (!kind) return Promise.reject(fail("unsupported"));
    var name = String(file.name || (kind === "video" ? "video" : "picture")).slice(0, 80);
    if (kind === "video") {
      if (file.size > LIMITS.videoBytes) return Promise.reject(fail("too-big"));
      return videoSeconds(file).then(function (seconds) {
        if (!(seconds > 0)) throw fail("unreadable");
        if (seconds > LIMITS.videoSeconds + 0.5) throw fail("too-long");
        return { blob: file, name: name, mime: file.type, kind: kind, size: file.size, seconds: seconds };
      });
    }
    return probe(file, "image", 15000).catch(function () { throw fail("unreadable"); })
      .then(function (info) { return scaleImage(file, info); })
      .then(function (blob) {
        if (blob.size > LIMITS.imageBytes) throw fail("too-big");
        var mime = blob.type || file.type;
        if (blob !== file) name = name.replace(/\.[a-z0-9]+$/i, "") + ".jpg";
        return { blob: blob, name: name, mime: mime, kind: kind, size: blob.size, seconds: 0 };
      });
  }

  /* ---------------- sending it, in pieces ---------------- */

  function toBase64(bytes) {
    var text = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return global.btoa(text);
  }

  function fromBase64(text) {
    var bin = global.atob(text);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function readBytes(blob, start, end) {
    var part = blob.slice(start, end);
    if (part.arrayBuffer) return part.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    return new Promise(function (resolve, reject) {
      var reader = new global.FileReader();
      reader.onload = function () { resolve(new Uint8Array(reader.result)); };
      reader.onerror = function () { reject(fail("unreadable")); };
      reader.readAsArrayBuffer(part);
    });
  }

  /**
   * The phone's half. `send(msg)` puts a command on the room channel and
   * returns false when it cannot; replies from the host go to `receive`.
   * `start()` resolves when the host has shown it, or rejects with a reason:
   * the host's ("busy", "unplayable", "too-long", "too-big", ...), "offline"
   * when the channel is gone, or "stalled" when the host stops answering.
   */
  function createSender(file, send, onProgress, opts) {
    var id = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    var total = Math.ceil(file.size / CHUNK);
    var next = 0, acked = 0, inFlight = 0, pumping = false, settled = false, ending = false;
    var resolveFn, rejectFn, watchdog = null;
    var STALL_MS = (opts && opts.stallMs) || 25000;

    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (err) {
        send({ op: "cancel", id: id });
        rejectFn(err);
      } else resolveFn();
    }
    function alive() {
      clearTimeout(watchdog);
      watchdog = setTimeout(function () { finish(fail("stalled")); }, STALL_MS);
    }
    function pump() {
      if (pumping || settled) return;
      if (acked === total && !ending) {
        ending = true;
        if (!send({ op: "end", id: id })) finish(fail("offline"));
        return;
      }
      if (inFlight >= WINDOW || next >= total) return;
      pumping = true;
      var seq = next++;
      inFlight++;
      readBytes(file.blob, seq * CHUNK, Math.min(file.size, (seq + 1) * CHUNK)).then(function (bytes) {
        pumping = false;
        if (settled) return;
        if (!send({ op: "chunk", id: id, seq: seq, data: toBase64(bytes) })) return finish(fail("offline"));
        pump();
      }, function (err) { pumping = false; finish(err); });
    }

    return {
      id: id,
      start: function () {
        return new Promise(function (resolve, reject) {
          resolveFn = resolve;
          rejectFn = reject;
          alive();
          if (!send({ op: "begin", id: id, name: file.name, mime: file.mime, kind: file.kind, size: file.size })) {
            finish(fail("offline"));
          }
        });
      },
      receive: function (msg) {
        if (settled || !msg || msg.id !== id) return;
        alive();
        if (msg.op === "ready") return pump();
        if (msg.op === "ack") {
          acked++;
          inFlight--;
          if (onProgress) onProgress(Math.min(1, (acked * CHUNK) / Math.max(1, file.size)));
          return pump();
        }
        if (msg.op === "done") return finish(null);
        if (msg.op === "fail") return finish(fail(String(msg.reason || "failed")));
      },
      cancel: function () { finish(fail("cancelled")); }
    };
  }

  /** The host's half: one file arriving from one link. `add` returns an
   * error code, or null when the piece was taken. */
  function createReceiver(meta) {
    var parts = [];
    var got = 0;
    var seq = 0;
    return {
      id: meta.id,
      meta: meta,
      last: Date.now(),
      add: function (n, data) {
        if (n !== seq) return "order";
        var bytes;
        try { bytes = fromBase64(String(data || "")); } catch (e) { return "garbled"; }
        if (got + bytes.length > meta.size) return "too-big";
        parts.push(bytes);
        got += bytes.length;
        seq++;
        this.last = Date.now();
        return null;
      },
      complete: function () { return got === meta.size; },
      fraction: function () { return Math.min(1, got / meta.size); },
      blob: function () { return new global.Blob(parts, { type: meta.mime }); }
    };
  }

  /** What the host accepts at the start of a transfer: an error code, or null. */
  function checkOffer(offer) {
    if (!offer || typeof offer.id !== "string" || offer.id.length > 40) return "garbled";
    var kind = kindOf(offer.mime);
    if (!kind || kind !== offer.kind) return "unsupported";
    var size = offer.size;
    if (typeof size !== "number" || !(size > 0) || size !== Math.floor(size)) return "garbled";
    if (size > (kind === "video" ? LIMITS.videoBytes : LIMITS.imageBytes)) return "too-big";
    return null;
  }

  KN.backdrop = {
    FITS: FITS,
    DEFAULTS: DEFAULTS,
    LIMITS: LIMITS,
    CHUNK: CHUNK,
    WINDOW: WINDOW,
    probe: probe,
    prepare: prepare,
    shrink: shrink,
    createSender: createSender,
    createReceiver: createReceiver,
    checkOffer: checkOffer,
    toBase64: toBase64,
    fromBase64: fromBase64,
    kindOf: kindOf,
    loadFile: loadFile,
    saveFile: saveFile,
    clearFile: clearFile,
    loadSettings: loadSettings,
    saveSettings: saveSettings
  };
})(typeof window !== "undefined" ? window : globalThis);
