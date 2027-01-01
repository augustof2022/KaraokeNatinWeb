/* peer.js — WebRTC data channels over a public signalling rendezvous.
 *
 * There is no backend here. GitHub Pages serves static files, so the only thing
 * missing for peer-to-peer is a "meeting point": somewhere two browsers can
 * swap SDP offers/answers before they talk directly. We borrow the public
 * PeerJS broker for exactly that and nothing else — it relays a handful of JSON
 * messages keyed by peer id, then gets out of the way. No PeerJS library: the
 * broker protocol is ~40 lines of WebSocket, implemented below.
 *
 * The room code *is* the host's peer id (kn-<code>), so a guest needs no
 * out-of-band exchange: type the code, find the host.
 *
 * Robustness comes from redundancy at every layer:
 *   - the host registers on every broker at once; a guest tries them in turn
 *   - ICE uses several STUN servers plus a public TURN relay for hard NATs
 *   - data channels are heartbeated, and *probed* rather than assumed dead
 *   - one attempt is in flight at a time, so a wake-up never starts a stampede
 *   - both roles wake on visibility, network, bfcache restore and clock gaps
 *   - guests reconnect with exponential backoff + jitter; commands are only
 *     sent while the room connection is open
 *
 * The hard case this is built around is a phone that was put away mid-song.
 * Everything about that moment is a lie: the socket still says "open", the
 * timers that would have noticed did not run, and the browser reports nothing.
 * So on every wake-up we re-establish the truth by asking — a probe down the
 * channel, a liveness check on the signalling socket — instead of trusting
 * state that was frozen along with the page.
 */
(function (global) {
  "use strict";

  var KN = (global.KN = global.KN || {});

  /* ---------------- configuration ---------------- */

  // Public PeerJS-protocol brokers. Order matters: first is tried first.
  // `window.KN_BROKERS` overrides the list — the end-to-end test in tools/
  // points it at a local stand-in so the suite never depends on a public host.
  var BROKERS = global.KN_BROKERS || [
    { host: "0.peerjs.com", port: 443, path: "/", key: "peerjs" },
    { host: "peerjs.92k.de", port: 443, path: "/", key: "peerjs" }
  ];

  var ICE = {
    iceServers: [
      { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
      { urls: ["stun:stun.cloudflare.com:3478"] },
      {
        urls: [
          "turn:openrelay.metered.ca:80",
          "turn:openrelay.metered.ca:443",
          "turns:openrelay.metered.ca:443?transport=tcp"
        ],
        username: "openrelayproject",
        credential: "openrelayproject"
      }
    ],
    iceCandidatePoolSize: 0
  };

  // Only the expiring connection credentials reach the browser.
  var relayEndpoint = global.KN_TURN_ENDPOINT || "";
  var relayPending = null, relayCached = null, relayCachedAt = 0;
  var relayLimitedUntil = 0;
  function relayConfig() {
    if (!relayEndpoint) return Promise.resolve(null);
    if (relayCached && Date.now() - relayCachedAt < 300000) return Promise.resolve(relayCached);
    if (Date.now() < relayLimitedUntil) return Promise.reject(new Error("relay-limited"));
    if (relayPending) return relayPending;
    var controller = typeof global.AbortController === "function" ? new global.AbortController() : null;
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { if (controller) controller.abort(); reject(new Error("relay-unavailable")); }, 9000);
    });
    var request = Promise.resolve().then(function () {
      return global.fetch(relayEndpoint, {mode:"cors",cache:"no-store",credentials:"omit",signal:controller ? controller.signal : undefined});
    }).then(function (response) {
      // The credential Worker allows ten requests per public IP per minute.
      // Other failures (including an unreadable response) are not proof of a limit.
      if (response.status === 429) {
        relayLimitedUntil = Date.now() + 60000;
        throw new Error("relay-limited");
      }
      if (!response.ok) throw new Error("relay-unavailable");
      return response.json();
    }).then(function (data) {
      var servers = data && data.iceServers;
      if (!Array.isArray(servers) || !servers.some(function (s) {
        var urls = Array.isArray(s.urls) ? s.urls : [s.urls];
        return typeof s.username === "string" && typeof s.credential === "string" && urls.some(function (u) { return typeof u === "string" && /^turns?:/.test(u); });
      })) throw new Error("relay-unavailable");
      relayCached = {iceServers:servers,iceCandidatePoolSize:0};
      relayCachedAt = Date.now();
      return relayCached;
    });
    relayPending = Promise.race([request,timeout]).then(function (config) {
      clearTimeout(timer); relayPending = null; return config;
    }, function () {
      clearTimeout(timer);
      relayPending = null;
      throw new Error(Date.now() < relayLimitedUntil ? "relay-limited" : "relay-unavailable");
    });
    return relayPending;
  }

  var HEARTBEAT_MS = 5000;        // broker keep-alive + data-channel ping
  var SILENCE_MS = 60000;         // allow background throttling and Wi-Fi handovers
  var PROBE_MS = 10000;           // a returning phone may need time to resume
  var ICE_GRACE_MS = 20000;       // "disconnected" often heals; give it a moment
  var GUEST_HANDOVER_MS = 4000;   // give a network switch a chance to heal
  var GUEST_PROBE_MS = 4500;      // two unanswered probes before replacing a silent link
  var ICE_HEAD_START_MS = 150;   // include an early address, trickle the rest
  var SECOND_BROKER_MS = 750;    // race only the sockets, never the offers
  var BROKER_TIMEOUT_MS = 12000; // signalling service must answer promptly
  var BACKUP_TIMEOUT_MS = 5000;  // a backup, when another service has just answered
  var BROKER_DOWN_MS = 300000;   // leave a service that did not answer alone this long
  var OFFER_TIMEOUT_MS = 20000;  // time to find the host and receive its answer
  var ANSWER_OPEN_MS = 30000;    // mobile/TURN connections need time after SDP
  var SOCKET_STALE_MS = 25000;    // signalling socket idle this long => recycle
  var TIMESKIP_MS = 8000;         // clock jump that means the machine slept
  var SOFT_REOFFERS = 3;          // re-asks on one broker before moving on

  /* ---------------- small helpers ---------------- */

  function randomBytes(n) {
    var buf = new Uint8Array(n);
    if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(buf);
    else for (var i = 0; i < n; i++) buf[i] = Math.floor(Math.random() * 256);
    return buf;
  }

  function pick(alphabet, n) {
    var buf = randomBytes(n);
    var out = "";
    for (var i = 0; i < n; i++) out += alphabet[buf[i] % alphabet.length];
    return out;
  }

  function rid(n) { return pick("abcdefghijklmnopqrstuvwxyz0123456789", n); }

  /** Room codes drop I/O/0/1 so they survive being read aloud or typed. */
  var CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  function makeCode() { return pick(CODE_ALPHABET, 6); }

  function normalizeCode(s) {
    return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  }

  /* Which attempt a signalling message belongs to travels inside the connection
   * id: "kn_<guest>_knc-<attempt>". It used to be a payload field of its own,
   * but the public PeerJS broker now disconnects whoever sends a field its own
   * library does not. A host always answers with the id exactly as it came, so
   * either page may be the older one. */
  function wireId(connectionId, attemptId) { return connectionId + "_" + attemptId; }

  function readWireId(p) {
    var m = /^(kn_[a-z0-9]+)_(knc-[a-z0-9]+)$/.exec(p.connectionId || "");
    return m ? { connectionId: m[1], attemptId: m[2] }
      : { connectionId: p.connectionId, attemptId: p.negotiationId };
  }

  function peerIdFor(code) {
    return "kn-" + normalizeCode(code).toLowerCase();
  }

  function hidden() {
    return typeof document !== "undefined" && document.hidden;
  }

  function emitter(obj) {
    var map = {};
    obj.on = function (name, fn) {
      (map[name] = map[name] || []).push(fn);
      return obj;
    };
    obj.off = function (name, fn) {
      map[name] = (map[name] || []).filter(function (f) { return f !== fn; });
      return obj;
    };
    obj.emit = function (name) {
      var args = [].slice.call(arguments, 1);
      (map[name] || []).slice().forEach(function (fn) {
        try { fn.apply(null, args); } catch (e) { console.error("[kn] handler", name, e); }
      });
    };
    return obj;
  }

  /* ---------------- the wake bus ----------------
   * Every way a browser can tell us "you were away and now you are back",
   * collapsed into one signal that both roles subscribe to.
   *
   * `visibilitychange` covers a backgrounded tab, `pageshow` a bfcache restore
   * (iOS Safari, where nothing else fires), `online` a network that returned.
   * The clock-gap check covers the case none of those do: a laptop that slept
   * with this tab in front, where the page never lost focus and every timer in
   * it simply stopped for twenty minutes.
   *
   * Wakes are debounced, because `focus` alone would otherwise fire on every
   * click back into the window.
   */
  var wakeBus = (function () {
    var subs = [];
    var started = false;
    var last = 0;

    function fire(reason, force) {
      var now = Date.now();
      if (!force && now - last < 2000) return;
      last = now;
      subs.slice().forEach(function (fn) {
        try { fn(reason); } catch (e) { console.error("[kn] wake", e); }
      });
    }

    function start() {
      if (started) return;
      started = true;

      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", function () {
          if (!document.hidden) fire("visible", true);
        });
        // Cordova/WebView lifecycle, harmless where it never fires.
        document.addEventListener("resume", function () { fire("resume", true); });
      }
      if (global.addEventListener) {
        global.addEventListener("online", function () { fire("online", true); });
        global.addEventListener("pageshow", function (e) {
          fire(e && e.persisted ? "bfcache" : "pageshow", true);
        });
        global.addEventListener("focus", function () { fire("focus"); });
      }

      var tick = Date.now();
      setInterval(function () {
        var now = Date.now();
        var gap = now - tick;
        tick = now;
        // A hidden tab has its timers throttled to about once a minute, so a
        // gap there proves nothing. Only trust this while we are on screen.
        if (gap > TIMESKIP_MS && !hidden()) fire("timeskip", true);
      }, 1000);
    }

    return {
      on: function (fn) {
        start();
        subs.push(fn);
        return function () {
          subs = subs.filter(function (f) { return f !== fn; });
        };
      }
    };
  })();

  /* ---------------- broker socket ----------------
   * Speaks the PeerServer wire protocol: connect with ?key&id&token, wait for
   * OPEN, then exchange {type, src, dst, payload} envelopes. Everything the
   * broker sees is signalling — media and app data never touch it.
   *
   * Reconnection is the socket's own business: one timer, always cancellable,
   * and a `check()` the owner calls on wake-up to recycle a socket that says
   * "open" but has been asleep in a pocket for ten minutes.
   */
  function Broker(cfg, idSource, token) {
    var self = emitter({});
    var ws = null;
    var hb = null;
    var timer = null;
    var closed = false;
    var retry = 0;
    var lastActivity = 0;
    var idTaken = 0;

    self.cfg = cfg;
    self.open = false;
    self.id = typeof idSource === "function" ? null : idSource;

    function url(id) {
      var scheme = cfg.port === 443 ? "wss" : "ws";
      var p = cfg.path === "/" ? "/" : cfg.path;
      return (
        scheme + "://" + cfg.host + ":" + cfg.port + p + "peerjs" +
        "?key=" + encodeURIComponent(cfg.key) +
        "&id=" + encodeURIComponent(id) +
        "&token=" + encodeURIComponent(token)
      );
    }

    function beat() {
      clearInterval(hb);
      hb = setInterval(function () {
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: "HEARTBEAT" }));
          lastActivity = Date.now();
        }
      }, HEARTBEAT_MS);
    }

    function drop() {
      clearInterval(hb);
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { ws.close(); } catch (e) { /* already gone */ }
      }
      ws = null;
      self.open = false;
    }

    function connect() {
      if (closed) return;
      clearTimeout(timer);
      timer = null;

      self.id = typeof idSource === "function" ? idSource() : idSource;

      var sock;
      try {
        sock = new WebSocket(url(self.id));
      } catch (e) {
        return schedule();
      }
      ws = sock;
      lastActivity = Date.now();

      sock.onopen = function () { lastActivity = Date.now(); };

      sock.onmessage = function (ev) {
        if (sock !== ws) return;
        lastActivity = Date.now();
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        switch (msg.type) {
          case "OPEN":
            self.open = true;
            retry = 0;
            idTaken = 0;
            beat();
            self.emit("open");
            break;
          case "ID-TAKEN":
            // Almost always our own registration from a second ago: the server
            // has not reaped the socket we just lost. Retrying with the same
            // token gets the id back. Only a caller counting rounds can tell
            // that apart from someone else genuinely holding the id.
            idTaken++;
            self.emit("id-taken", idTaken);
            drop();
            schedule(Math.min(20000, 1500 * Math.pow(1.8, idTaken - 1)));
            break;
          case "ERROR":
            self.emit("error", (msg.payload && msg.payload.msg) || "broker error");
            break;
          default:
            self.emit("message", msg);
        }
      };

      sock.onclose = function () {
        if (sock !== ws) return;
        var was = self.open;
        drop();
        if (closed) return;
        if (was) self.emit("down");
        schedule();
      };

      sock.onerror = function () { /* onclose follows */ };
    }

    function schedule(fixed) {
      if (closed || timer) return;
      retry++;
      var wait = fixed != null
        ? fixed
        : Math.min(20000, 700 * Math.pow(1.8, Math.min(retry, 6) - 1));
      // While we are on screen someone is watching the badge; do not make them
      // wait out a backoff that was earned while the phone was in a pocket.
      if (!hidden()) wait = Math.min(wait, 6000);
      wait += Math.random() * 400; // jitter, so many clients don't sync up
      timer = setTimeout(function () { timer = null; connect(); }, wait);
    }

    /** Reconnect right now, backoff forgiven. */
    self.retryNow = function () {
      if (closed) return;
      clearTimeout(timer);
      timer = null;
      retry = 0;
      drop();
      connect();
    };

    /**
     * Called on every wake-up. A socket that has not carried a byte since
     * before the nap is assumed dead however cheerful `readyState` looks —
     * checking costs one WebSocket handshake, being wrong costs the room.
     */
    self.check = function () {
      if (closed) return;
      if (!ws || ws.readyState > 1) { self.retryNow(); return; }
      if (Date.now() - lastActivity > SOCKET_STALE_MS) { self.retryNow(); return; }
      // A recent WebSocket/PeerServer handshake is already doing the work.
      // Repeated focus events must not keep replacing it before OPEN arrives.
    };

    self.send = function (type, dst, payload) {
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify({ type: type, dst: dst, payload: payload }));
      lastActivity = Date.now();
      return true;
    };

    self.isOpen = function () { return self.open && !!ws && ws.readyState === 1; };

    self.close = function () {
      closed = true;
      clearTimeout(timer);
      timer = null;
      drop();
    };

    connect();
    return self;
  }

  /* ---------------- one peer-to-peer link ----------------
   * Wraps RTCPeerConnection + a single reliable data channel, plus the
   * bookkeeping WebRTC leaves to you: buffering ICE candidates that arrive
   * before the remote description, and telling a quiet channel from a dead one.
   */
  function Link(opts) {
    var self = emitter({});
    var pc = new RTCPeerConnection(relayEndpoint ? {iceServers:[],iceCandidatePoolSize:0} : ICE);
    var dc = null;
    var pending = [];      // ICE candidates received before setRemoteDescription
    var remoteSet = false;
    var lastSeen = Date.now();
    var watchdog = null;
    var iceGrace = null;
    var dead = false;
    var interrupted = false;
    var pingSeq = 0;
    var probes = {};       // probe id -> resolve
    var probing = null;
    var received = 0;

    self.id = opts.connectionId;
    self.remote = opts.remote;
    self.pc = pc;

    function attach(channel) {
      dc = channel;
      dc.onopen = function () {
        lastSeen = Date.now();
        startWatchdog();
        self.emit("open");
      };
      dc.onclose = function () { self.destroy("closed"); };
      dc.onerror = function () { /* onclose follows */ };
      dc.onmessage = function (ev) {
        lastSeen = Date.now();
        received++;
        var data;
        try { data = JSON.parse(ev.data); } catch (e) { return; }
        if (data.t === "__ping") { self.raw({ t: "__pong", n: data.n }); return; }
        if (data.t === "__pong") {
          var waiting = probes[data.n];
          if (waiting) { delete probes[data.n]; waiting(true); }
          return;
        }
        self.emit("message", data);
      };
    }

    /**
     * Ask the far end to say something, now. This is the only honest way to
     * know a channel is alive after the page was frozen: every local signal
     * (readyState, ICE state, time since last message) was frozen with it.
     */
    self.probe = function (ms) {
      if (probing) return probing;
      probing = new Promise(function (resolve) {
        if (dead || !self.isOpen()) return resolve(false);
        var n = "p" + (++pingSeq);
        var settled = false;
        var timer = null;
        function finish(ok) {
          if (settled) return;
          settled = true;
          delete probes[n];
          clearTimeout(timer);
          resolve(ok);
        }
        probes[n] = finish;
        if (!self.raw({ t: "__ping", n: n })) return finish(false);
        var before = received;
        timer = setTimeout(function () {
          // Any traffic at all counts as alive — a snapshot landing mid-probe
          // is better evidence than the pong we were waiting for.
          finish(received > before);
        }, ms || PROBE_MS);
      });
      probing.then(function () { probing = null; });
      return probing;
    };

    // Give a returning phone two chances over the same channel. Only the
    // foreground guest can replace it early. The host may have sleeping guests.
    self.recover = function () {
      if (opts.initiator && !hidden() && self.isOpen()) {
        var before = received;
        return self.probe(GUEST_PROBE_MS).then(function (alive) {
          if (alive || dead || hidden() || !self.isOpen()) return alive;
          return self.probe(GUEST_PROBE_MS);
        }).then(function (alive) {
          if (alive || received > before) return self.isOpen();
          if (!dead && !hidden() && self.isOpen()) self.destroy("stale");
          return false;
        });
      }
      return self.probe(PROBE_MS).then(function (alive) {
        if (!alive && !dead && !hidden() && Date.now() - lastSeen >= SILENCE_MS) self.destroy("stale");
        return alive;
      });
    };

    /* A chained timeout rather than an interval, so the tick can see how long
     * it was actually away. A minute of foreground silence deserves a probe;
     * time spent *not running* means nothing, and killing a good link
     * on that evidence is how a returning phone ends up rebuilding a channel
     * that was fine. */
    function startWatchdog() {
      stopWatchdog();
      var last = Date.now();
      function tick() {
        if (dead) return;
        var now = Date.now();
        var gap = now - last;
        last = now;
        if (gap > HEARTBEAT_MS * 4) {
          lastSeen = now;
          self.recover();
        } else {
          self.raw({ t: "__ping", n: ++pingSeq });
          var quietLimit = opts.initiator ? HEARTBEAT_MS * 3 : SILENCE_MS;
          if (!hidden() && now - lastSeen >= quietLimit) self.recover();
        }
        watchdog = setTimeout(tick, HEARTBEAT_MS);
      }
      watchdog = setTimeout(tick, HEARTBEAT_MS);
    }

    function stopWatchdog() { clearTimeout(watchdog); watchdog = null; }

    pc.onicecandidate = function (ev) {
      if (ev.candidate) opts.onCandidate(ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate);
    };

    function checkInterruption() {
      var down = pc.connectionState === "disconnected" || pc.iceConnectionState === "disconnected";
      if (dead || down === interrupted) return;
      interrupted = down;
      clearTimeout(iceGrace);
      if (down) {
        var fast = opts.initiator && dc && dc.readyState === "open" && !hidden();
        iceGrace = setTimeout(function () {
          if (!dead && interrupted) self.destroy("ice-disconnected");
        }, fast ? GUEST_HANDOVER_MS : ICE_GRACE_MS);
        self.emit("interrupted");
      } else self.emit("restored");
    }

    pc.onconnectionstatechange = function () {
      if (pc.connectionState === "failed") self.destroy("ice-failed");
      else checkInterruption();
    };

    /* "disconnected" is routinely transient — a Wi-Fi handover, a few lost
     * packets — and heals itself. Only a stretch of it is a real loss. */
    pc.oniceconnectionstatechange = function () {
      if (pc.iceConnectionState === "failed") self.destroy("ice-failed");
      else checkInterruption();
    };

    if (opts.initiator) {
      attach(pc.createDataChannel("kn", { ordered: true }));
    } else {
      pc.ondatachannel = function (ev) { attach(ev.channel); };
    }

    self.createOffer = function () {
      return configureRelay()
        .then(function () { return pc.createOffer(); })
        .then(function (offer) { return pc.setLocalDescription(offer); })
        .then(function () { return waitForIce(); })
        .then(function () { return pc.localDescription; });
    };

    self.acceptOffer = function (sdp) {
      return configureRelay()
        .then(function () { return pc.setRemoteDescription(new RTCSessionDescription(sdp)); })
        .then(function () { remoteSet = true; drain(); return pc.createAnswer(); })
        .then(function (answer) { return pc.setLocalDescription(answer); })
        .then(function () { return waitForIce(); })
        .then(function () { return pc.localDescription; });
    };

    self.acceptAnswer = function (sdp) {
      return pc.setRemoteDescription(new RTCSessionDescription(sdp)).then(function () {
        remoteSet = true;
        drain();
      });
    };

    self.signalingState = function () { return pc.signalingState; };

    function configureRelay() {
      return relayConfig().then(function (config) {
        if (dead) throw new Error("closed");
        if (config) pc.setConfiguration(config);
      });
    }

    self.addCandidate = function (cand) {
      if (!remoteSet) { pending.push(cand); return; }
      pc.addIceCandidate(new RTCIceCandidate(cand)).catch(function () { /* stale candidate */ });
    };

    function drain() {
      pending.splice(0).forEach(self.addCandidate);
    }

    /* Include the first local address when available. Do not hold the offer
     * and answer until STUN/TURN finish. Both sides queue early candidates
     * behind the description and forward later ones as they arrive. */
    function waitForIce() {
      if (pc.iceGatheringState === "complete" || /a=candidate:/.test(pc.localDescription.sdp)) return Promise.resolve();
      return new Promise(function (resolve) {
        function finish() {
          pc.removeEventListener("icecandidate", finish);
          clearTimeout(timer);
          resolve();
        }
        pc.addEventListener("icecandidate", finish);
        var timer = setTimeout(finish, ICE_HEAD_START_MS);
      });
    }

    self.raw = function (obj) {
      if (!dc || dc.readyState !== "open") return false;
      try { dc.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
    };

    self.send = function (obj) { return self.isOpen() && self.raw(obj); };

    self.isOpen = function () {
      return !dead && !!dc && dc.readyState === "open" &&
        pc.connectionState !== "disconnected" && pc.connectionState !== "failed" &&
        pc.connectionState !== "closed" && pc.iceConnectionState !== "disconnected" &&
        pc.iceConnectionState !== "failed" && pc.iceConnectionState !== "closed";
    };

    self.destroy = function (reason) {
      if (dead) return;
      dead = true;
      stopWatchdog();
      clearTimeout(iceGrace);
      Object.keys(probes).forEach(function (k) {
        var fn = probes[k];
        delete probes[k];
        fn(false);
      });
      try { if (dc) dc.close(); } catch (e) { /* ignore */ }
      try { pc.close(); } catch (e) { /* ignore */ }
      self.emit("close", reason || "closed");
    };

    return self;
  }

  /* ---------------- host side ----------------
   * Registers `kn-<code>` on every broker simultaneously, so a guest that can
   * only reach one of them still finds the room. The host is the thing guests
   * are looking *for*, so its own recovery matters most: a laptop that slept
   * has to be back on the brokers before anyone can find it again.
   */
  function host(code, opts) {
    opts = opts || {};
    var self = emitter({});
    var id = peerIdFor(code);
    // Reusing the token across reloads lets the broker recognise a returning
    // host and hand back the same id instead of reporting it as taken.
    var token = opts.token || rid(12);
    var links = {};          // connectionId -> Link
    var banned = {};         // connectionId -> true; kicked, and staying out
    var brokers = [];
    var stopped = false;
    var unwake = null;

    self.code = normalizeCode(code);
    self.peerId = id;
    self.token = token;

    // Never expose the resume credential as the guest id in a shared snapshot.
    // Both transports use this same host-private lookup across reloads.
    var cloudHost, cloudOnline = false;
    self.aliases = opts.aliases || {};
    function publicId(privateId) {
      if (!KN.cloud) return privateId;
      if (!self.aliases[privateId]) self.aliases[privateId] = "kn_" + rid(24);
      return self.aliases[privateId];
    }
    if (KN.cloud) {
      self.roomSecret = opts.roomSecret || rid(32);
      cloudHost = KN.cloud.host(self.code, self.roomSecret, {
        status:function (online, percent) {
          cloudOnline = online;
          self.emit("cloud",online,percent);
        },
        join:function (link) {
          var cid = link.id = publicId(link.id);
          if (banned[cid]) { link.destroy(); return; }
          var old = links[cid];
          links[cid] = link;
          if (old) old.destroy("replaced");
          self.emit("guest-open",link);
        },
        message:function (link,data) {
          if (links[link.id] === link) self.emit("guest-message",link,data);
        },
        left:function (link) {
          if (links[link.id] !== link) return;
          delete links[link.id];
          self.emit("guest-close",link,"cloud-offline");
        }
      });
    }

    // Warm the existing short-lived credential cache while registering.
    // configureRelay still validates it and reports any outage on a join.
    if (relayEndpoint) relayConfig().catch(function () {});
    BROKERS.forEach(function (cfg) {
      var b = Broker(cfg, id, token);
      brokers.push(b);

      b.on("open", function () {
        self.emit("broker", { host: cfg.host, up: true });
      });
      b.on("down", function () { self.emit("broker", { host: cfg.host, up: false }); });
      b.on("id-taken", function () {
        // A broker conflict must never rename a running room and strand its
        // guests. Keep retrying the saved code/token, including after sleep.
        self.emit("broker", { host: cfg.host, up: false });
      });
      b.on("message", function (msg) { onSignal(b, msg); });
    });

    function onSignal(broker, msg) {
      var p = msg.payload || {};
      var wire = readWireId(p);
      if (!/^kn_[a-z0-9]{10,64}$/.test(wire.connectionId || "")) return;
      var cid = publicId(wire.connectionId);

      if (banned[cid]) return;   // kicked: their offers stop being interesting

      if (msg.type === "OFFER") {
        if (!p.sdp || typeof p.sdp.sdp !== "string") return;
        var existing = links[cid];
        if (existing && existing.remote === msg.src && existing.offerSdp === p.sdp.sdp &&
            existing.negotiationId === wire.attemptId) {
          // Brokers can redeliver an OFFER, and guests resend it after a
          // signalling reconnect. Reuse the answer; never destroy a good link.
          if (existing.answer) broker.send("ANSWER", msg.src, existing.answer);
          return;
        }
        // A rejoining guest reuses its connection id. If the link we already
        // hold is genuinely alive the guest would not be re-offering, so the
        // old one goes — but quietly, as a replacement rather than a guest
        // leaving, so the room does not flash someone out and back in.
        if (links[cid]) {
          var old = links[cid];
          delete links[cid];
          old.destroy("replaced");
        }

        var localCandidates = [];
        var link = Link({
          initiator: false,
          connectionId: cid,
          remote: msg.src,
          onCandidate: function (c) {
            if (!link || !link.answer) { localCandidates.push(c); return; }
            broker.send("CANDIDATE", msg.src, { candidate: c, connectionId: p.connectionId, type: "data" });
          }
        });
        link.offerSdp = p.sdp.sdp;
        link.negotiationId = wire.attemptId;
        links[cid] = link;
        self.emit("guest-connecting", link);
        var connectTimer = setTimeout(function () {
          if (links[cid] === link && !link.isOpen()) link.destroy("connect-timeout");
        }, ANSWER_OPEN_MS + 15000);

        link.on("open", function () { clearTimeout(connectTimer); if (links[cid] === link) self.emit("guest-open", link); });
        link.on("message", function (data) {
          if (links[cid] === link) self.emit("guest-message", link, data);
        });
        link.on("restored", function () {
          if (links[cid] === link) self.emit("guest-restored", link);
        });
        link.on("close", function (reason) {
          clearTimeout(connectTimer);
          if (links[cid] !== link) return;   // already replaced; not a departure
          delete links[cid];
          self.emit("guest-close", link, reason);
        });

        link
          .acceptOffer(p.sdp)
          .then(function (answer) {
            if (stopped || links[cid] !== link) return;
            link.answer = {
              sdp: { type: answer.type, sdp: answer.sdp },
              connectionId: p.connectionId,
              type: "data"
            };
            broker.send("ANSWER", msg.src, link.answer);
            localCandidates.splice(0).forEach(function (c) {
              broker.send("CANDIDATE", msg.src, { candidate:c, connectionId:p.connectionId, type:"data" });
            });
          })
          .catch(function (e) {
            if (stopped || links[cid] !== link) return;
            console.warn("[kn] answer failed", e);
            link.destroy(e.message === "relay-limited" || e.message === "relay-unavailable" ? e.message : "answer-failed");
          });
      } else if (msg.type === "CANDIDATE") {
        var current = links[cid];
        if (current && current.remote === msg.src && current.negotiationId === wire.attemptId && p.candidate) current.addCandidate(p.candidate);
      }
    }

    /* Coming back from sleep, the host has two kinds of stale state: signalling
     * sockets nobody can reach it on, and data channels to guests who left
     * while the tab was frozen. Fix the first so it can be found, and prove the
     * second so the guest list is not a room full of ghosts. */
    function onWake() {
      if (stopped) return;
      if (cloudHost) cloudHost.wake();
      brokers.forEach(function (b) { b.check(); });
      Object.keys(links).forEach(function (k) {
        var link = links[k];
        if (!link.cloud && link.isOpen()) link.recover();
      });
      self.emit("wake");
    }

    self.broadcast = function (obj) {
      Object.keys(links).forEach(function (k) { links[k].send(obj); });
    };

    self.guests = function () {
      return Object.keys(links)
        .map(function (k) { return links[k]; })
        .filter(function (l) { return l.isOpen(); });
    };

    self.connectingGuests = function () {
      return Object.keys(links).map(function (k) { return links[k]; }).filter(function (l) { return !l.isOpen(); });
    };

    /* Kicking is two things, and only doing the first is why "removed" guests
     * reappear a second later: drop the channel, and refuse the reconnect the
     * guest's own retry loop is already dialling. The ban is per connection id
     * and lives only as long as this room does. */
    self.kick = function (id) {
      var link = links[id];
      banned[id] = true;
      if (!link) return false;
      delete links[id];
      link.destroy("kicked");
      return true;
    };

    self.onlineBrokers = function () {
      return (cloudOnline ? 1 : 0) + brokers.filter(function (b) { return b.isOpen(); }).length;
    };

    self.wake = onWake;

    self.stop = function () {
      if (stopped) return;
      stopped = true;
      if (unwake) { unwake(); unwake = null; }
      if (cloudHost) cloudHost.stop();
      brokers.forEach(function (b) { b.close(); });
      Object.keys(links).forEach(function (k) { links[k].destroy("host-stopped"); });
      links = {};
    };

    if (opts.on) {
      Object.keys(opts.on).forEach(function (k) { self.on(k, opts.on[k]); });
    }

    unwake = wakeBus.on(onWake);
    return self;
  }

  /* ---------------- guest side ----------------
   * Walks the broker list until one of them can reach the host, then keeps the
   * link alive.
   *
   * Exactly one attempt is ever in flight. That is the whole design: the old
   * shape here started a fresh attempt on every wake-up without cancelling the
   * one already scheduled, so a phone picked up twice was suddenly racing two
   * handshakes that shared a connection id — each one making the host discard
   * the other's link, each discard scheduling another attempt. A generation
   * counter makes stale callbacks harmless, and every timer that could revive
   * an abandoned attempt is owned and cleared.
   */
  function join(code, handlers, opts) {
    opts = opts || {};
    var self = emitter({});
    var target = peerIdFor(code);
    var connectionId = /^kn_[a-z0-9]{10,64}$/.test(opts.connectionId || "") ? opts.connectionId : "kn_" + rid(24);
    var gen = 0;
    var att = null;          // the one attempt in flight
    var retryTimer = null;
    var attempt = 0;
    var brokerIndex = 0;
    var lastGood = 0;
    var down = {};           // broker host -> when it may be tried again
    var reachable = null;    // host of the last broker that answered
    var stopped = false;
    var unwake = null;
    var claimed = false;
    var releaseIdentity = null;
    var identityChannel = null;
    var identityTimer = null;
    var identityWait = null;
    var handoffTimer = null;

    self.code = normalizeCode(code);
    self.connectionId = connectionId;
    self.state = "connecting";
    self.phase = "broker";

    function setPhase(phase) { self.phase = phase; self.emit("progress", phase); }

    function setState(s, detail) {
      self.state = s;
      self.emit("state", s, detail);
    }

    function teardown() {
      if (!att) return;
      var a = att;
      att = null;
      // Retire the attempt *before* tearing it down. Destroying its link fires
      // a close handler, and a close handler that still recognised itself as
      // current would schedule a retry of its own — the abandoned attempt
      // reaching out of the grave to start the very stampede this replaces.
      a.gen = -1;
      clearTimeout(a.timer);
      clearTimeout(a.soft);
      clearTimeout(a.raceTimer);
      clearTimeout(a.resend);
      if (a.alternate) a.alternate.close();
      if (a.link) a.link.destroy("retry");
      if (a.broker) a.broker.close();
    }

    function armTimeout(a, ms, reason) {
      clearTimeout(a.timer);
      if (stopped || att !== a || a.gen !== gen || a.connected) return;
      a.deadline = Date.now() + (ms || OFFER_TIMEOUT_MS);
      a.timer = setTimeout(function () {
        if (a.gen !== gen || a.connected || (a.link && a.link.isOpen())) return;
        fail(reason || "host-unreachable");
      }, ms || OFFER_TIMEOUT_MS);
    }

    var nextCloud = 0;
    function tryCloud() {
      clearTimeout(retryTimer);
      retryTimer = null;
      teardown();
      var a = att = { gen:++gen, cloud:true, deadline:Date.now()+4500 };
      setPhase("cloud");
      setState("connecting","cloud");
      a.link = KN.cloud.guest(self.code,connectionId,{
        open:function () {
          if (att !== a) return;
          clearTimeout(a.timer);
          a.connected = true;
          attempt = 0;
          setPhase("sync");
          setState("connected","cloud");
          self.emit("open");
        },
        message:function (data) { if (att === a) self.emit("message", data); },
        close:function (reason) {
          if (att !== a || stopped) return;
          teardown();
          if (a.connected) self.emit("closed",reason);
          // A dropped live socket gets a fresh cloud attempt first. If the
          // service fails, use the existing WebRTC path with the same id.
          if (a.connected && reason !== 4003 && reason !== 4029) {
            setState("retrying","cloud-offline");
            retryTimer = setTimeout(startAttempt,250 + Math.random()*250);
          } else {
            nextCloud = reason === 4029 ? (Math.floor(Date.now()/86400000)+1)*86400000 : Date.now()+5000;
            setState("retrying","cloud-offline");
            startAttempt();
          }
        }
      });
      a.timer = setTimeout(function () {
        if (att !== a || a.connected) return;
        nextCloud = Date.now()+5000;
        startAttempt();
      }, 4500);
    }

    function startAttempt() {
      if (stopped || !claimed) return;
      if (KN.cloud && Date.now() >= nextCloud) { tryCloud(); return; }
      if (Date.now() < relayLimitedUntil) {
        // Focus, Retry and a new room in this tab share the same cooldown.
        if (!retryTimer) {
          setState("retrying", "relay-limited");
          retryTimer = setTimeout(function () {
            retryTimer = null;
            startAttempt();
          }, relayLimitedUntil - Date.now() + Math.random() * 500);
        }
        return;
      }
      clearTimeout(retryTimer);
      retryTimer = null;
      teardown();

      var myGen = ++gen;
      var cfg = BROKERS[brokerIndex % BROKERS.length];
      var a = {
        gen: myGen,
        cfg: cfg,
        myId: "knc-" + rid(10),
        broker: null,
        link: null,
        offer: null,
        reoffers: 0,
        connected: false,
        timer: null,
        soft: null,
        candidates: [],
        offerSent: false,
        answered: false,
        lastSent: 0
      };
      att = a;
      setState("connecting", cfg.host);
      setPhase("broker");

      if (relayEndpoint) relayConfig().catch(function () {});
      a.broker = connectBroker(a, brokerIndex);
      armTimeout(a, reachable && reachable !== cfg.host ? BACKUP_TIMEOUT_MS : BROKER_TIMEOUT_MS, "broker-unavailable");

      // An unreachable first service must not cost its entire timeout. Start
      // one other socket after a short head start, respecting the cooldown.
      var other = (brokerIndex + 1) % BROKERS.length;
      if (BROKERS.length > 1 && !(down[BROKERS[other].host] > Date.now())) {
        a.raceTimer = setTimeout(function () {
          if (att === a && !a.link) a.alternate = connectBroker(a, other);
        }, SECOND_BROKER_MS);
      }
    }

    function connectBroker(a, index) {
      var cfg = BROKERS[index];
      var broker = Broker(cfg, function () { return a.myId; }, rid(12));
      broker.on("open", function () {
        if (att !== a || (a.link && broker !== a.broker)) return;
        clearTimeout(a.raceTimer);
        if (a.alternate) {
          if (broker === a.alternate) {
            // Losing a race alone does not prove the service is down. Only
            // park a secondary service when the known one is answering.
            if (reachable === cfg.host) down[a.cfg.host] = Date.now() + BROKER_DOWN_MS;
            a.broker.close();
          } else a.alternate.close();
          a.alternate = null;
        }
        a.broker = broker;
        a.cfg = cfg;
        brokerIndex = index;
        reachable = cfg.host;
        delete down[cfg.host];
        if (a.answered || a.connected) return;
        setPhase("host");
        // The socket can open more than once — it reconnects underneath us.
        // A second OPEN must not build a second link; re-asking with the offer
        // we already have is both cheaper and correct.
        if (!a.link) {
          armTimeout(a);
          buildLink(a);
        } else if (!a.link.isOpen() && a.offer && !a.answering) sendOffer(a);
      });

      broker.on("id-taken", function () {
        if (att !== a || broker !== a.broker) return;
        a.myId = "knc-" + rid(10);   // ours to choose; just pick another
      });

      broker.on("message", function (msg) {
        if (att !== a || broker !== a.broker) return;
        var p = msg.payload || {};
        var wire = readWireId(p);
        if (wire.connectionId && wire.connectionId !== connectionId) return;
        if (wire.attemptId && wire.attemptId !== a.myId) return;

        if (msg.type === "ANSWER" && a.link) {
          // A duplicate answer to a re-offer would land on a settled peer
          // connection and throw; only the one we are still waiting for counts.
          if (a.answered || a.answering || a.link.signalingState() !== "have-local-offer") return;
          a.answering = true;
          clearTimeout(a.soft);
          clearTimeout(a.resend);
          a.candidates.length = 0;
          a.link.acceptAnswer(p.sdp).then(
            function () {
              if (att !== a) return;
              a.answered = true;
              if (!a.connected) setPhase("peer");
              armTimeout(a, ANSWER_OPEN_MS, "peer-timeout");
            },
            function () { if (att === a) fail("answer-rejected"); }
          );
        } else if (msg.type === "CANDIDATE" && a.link) {
          if (p.candidate) a.link.addCandidate(p.candidate);
        } else if (msg.type === "EXPIRE" || msg.type === "LEAVE") {
          // This broker has never heard of the room. The host may simply be
          // re-registering after its own nap, so ask again here a few times
          // before writing the broker off.
          softRetry(a);
        }
      });
      return broker;
    }

    function buildLink(a) {
      if (relayEndpoint) setPhase("relay");
      var l = Link({
        initiator: true,
        connectionId: connectionId,
        remote: target,
        onCandidate: function (c) {
          // A re-sent offer may be the first one to reach a waking host.
          // Keep late TURN addresses with it until the answer arrives.
          if (att !== a) return;
          if (!a.answering && !a.connected) a.candidates.push(c);
          if (!a.offerSent) return;
          a.broker.send("CANDIDATE", target, { candidate: c, connectionId: wireId(connectionId, a.myId), type: "data" });
        }
      });
      a.link = l;

      l.on("open", function () {
        if (a.gen !== gen) return;
        clearTimeout(a.timer);
        clearTimeout(a.soft);
        clearTimeout(a.resend);
        a.candidates.length = 0;
        a.connected = true;
        attempt = 0;
        lastGood = brokerIndex;
        setPhase("sync");
        setState("connected", a.cfg.host);
        self.emit("open");
      });

      l.on("message", function (data) {
        if (a.gen === gen) self.emit("message", data);
      });

      l.on("interrupted", function () {
        if (a.gen === gen && a.connected) self.emit("checking", "connection interrupted");
      });
      l.on("restored", function () {
        if (a.gen === gen && a.connected) onWake("connection restored");
      });

      l.on("close", function (reason) {
        if (a.gen !== gen || a.link !== l) return;
        a.link = null;
        if (stopped) return;
        if (a.connected) self.emit("closed", reason);
        // A link that was up and dropped usually comes straight back; a link
        // that never opened has something to work around, so it waits.
        fail(reason, a.connected ? 400 : null);
      });

      l.createOffer()
        .then(function (offer) {
          if (a.gen !== gen) return;
          a.offer = { type: offer.type, sdp: offer.sdp };
          setPhase("host");
          sendOffer(a);
        })
        .catch(function (e) {
          if (a.gen === gen) fail(e.message === "relay-limited" || e.message === "relay-unavailable" ? e.message : "offer-failed");
        });
    }

    function sendOffer(a) {
      if (att !== a || !a.offer || a.connected || a.answering || !a.broker.isOpen()) return;
      var sent = a.broker.send("OFFER", target, {
        sdp: a.offer,
        connectionId: wireId(connectionId, a.myId),
        type: "data",
        label: "kn",
        reliable: true,
        serialization: "json",
        browser: "kn"
      });
      if (!sent) return;
      if (!a.offerSent) {
        // A dropped offer need not cost the full timeout. Reuse the same
        // negotiation and deadline so retries never create a second peer.
        armTimeout(a);
        a.resend = setTimeout(function () {
          if (!a.soft && !a.reoffers && Date.now() - a.lastSent >= 1500) sendOffer(a);
        }, 2000);
      }
      a.offerSent = true;
      a.lastSent = Date.now();
      a.candidates.forEach(function (c) {
        a.broker.send("CANDIDATE", target, {candidate:c, connectionId:wireId(connectionId, a.myId), type:"data"});
      });
    }

    /** The host is not on this broker *yet*. Ask again before giving up on it. */
    function softRetry(a) {
      // A missing host can generate EXPIRE for every trickled candidate.
      // Count only one response per offer and ignore any after the answer.
      if (a.gen !== gen || a.connected || a.answering || a.soft) return;
      if (!a.offer || a.reoffers >= SOFT_REOFFERS || !a.broker.isOpen()) {
        fail("no-host");
        return;
      }
      a.reoffers++;
      setState("waiting", a.cfg.host);
      a.soft = setTimeout(function () {
        if (a.gen !== gen || a.connected || a.answering) return;
        a.soft = null;
        if (a.link && a.link.isOpen()) return;
        sendOffer(a);
      }, 400 * a.reoffers + Math.random() * 200);
    }

    /* Move on to the next broker, passing over one that recently did not
     * answer: with a dead backup, every second attempt was spent waiting for
     * it. If that rules out all of them, they all get another chance. */
    function nextBroker(why) {
      var now = Date.now();
      if (why === "broker-unavailable") down[BROKERS[brokerIndex % BROKERS.length].host] = now + BROKER_DOWN_MS;
      for (var i = 1; i <= BROKERS.length; i++) {
        var next = (brokerIndex + i) % BROKERS.length;
        if (!(down[BROKERS[next].host] > now)) { brokerIndex = next; return; }
      }
      down = {};
      brokerIndex = (brokerIndex + 1) % BROKERS.length;
    }

    function fail(why, immediateMs) {
      if (stopped) return;
      var wasConnected = att && att.connected;
      teardown();
      if (Date.now() < relayLimitedUntil) { startAttempt(); return; }
      // The last broker just worked. Try it first on a data-channel loss,
      // rotating only if a subsequent negotiation fails.
      if (wasConnected) brokerIndex = lastGood;
      else nextBroker(why);
      attempt++;

      var wait;
      if (immediateMs != null) {
        wait = immediateMs;
      } else {
        wait = Math.min(20000, 500 * Math.pow(1.6, Math.min(attempt, 8)));
        // A host that is merely re-registering is back within seconds; never
        // sit on a twenty-second timer waiting for someone who already is.
        if (why === "no-host" || why === "timeout") wait = Math.min(wait, 5000);
        // And while the tab is on screen, someone is watching this happen.
        if (!hidden()) wait = Math.min(wait, 6000);
      }
      wait += Math.random() * (wasConnected ? 150 : 400);

      setState("retrying", why);
      clearTimeout(retryTimer);
      retryTimer = setTimeout(function () {
        retryTimer = null;
        startAttempt();
      }, wait);
    }

    /* Back from the pocket. Anything the page believed about the connection was
     * frozen along with it, so re-establish it by asking rather than trusting:
     * probe a channel that claims to be open, and if it does not answer, start
     * over immediately instead of waiting out a backoff earned while away. */
    function onWake(reason) {
      if (stopped) return;

      var a = att;
      if (a && a.link && a.link.isOpen()) {
        // A sleeping browser may still report an open channel. Block room
        // actions until the wake probe and the host snapshot both complete.
        if (a.recovering) return;
        a.recovering = true;
        if (a.broker) a.broker.check();
        var l = a.link;
        // On the ordered channel the pong will precede the requested state.
        // Sending both now saves a round trip when switching back to a tab.
        var recovery = l.recover();
        self.emit("checking", reason);
        recovery.then(function (alive) {
          a.recovering = false;
          if (stopped || att !== a || a.link !== l) return;
          if (alive) { self.emit("wake", reason); return; }
        });
        return;
      }

      // Focus/online/visibility events arrive in bursts. Let a recent handshake
      // finish; repeatedly replacing it can prevent the connection ever opening.
      if (a && Date.now() < a.deadline) {
        if (a.broker) a.broker.check();
        return;
      }
      attempt = 0;
      brokerIndex = lastGood;
      startAttempt();
    }

    self.send = function (obj) {
      if (att && att.link && att.link.isOpen()) return att.link.send(obj);
      return false;
    };

    self.isOpen = function () { return !!(att && att.link && att.link.isOpen()); };

    self.retryNow = function () {
      if (stopped) return;
      if (self.isOpen()) { onWake("retry"); return; }
      // Repeated taps must not tear down a mobile relay still negotiating.
      if (att && Date.now() < att.deadline) {
        if (att.cloud) return;
        att.broker.check();
        if (!att.soft && Date.now() - att.lastSent >= 1000) sendOffer(att);
        return;
      }
      attempt = 0;
      brokerIndex = lastGood;
      startAttempt();
    };

    self.stop = function () {
      if (stopped) return;
      stopped = true;
      gen++;
      clearTimeout(retryTimer);
      if (identityWait) identityWait.abort();
      clearIdentityWait();
      retryTimer = null;
      teardown();
      if (unwake) { unwake(); unwake = null; }
      if (identityChannel) { identityChannel.close(); identityChannel = null; }
      if (releaseIdentity) { releaseIdentity(); releaseIdentity = null; }
      setState("stopped");
    };

    if (handlers) {
      Object.keys(handlers).forEach(function (k) { self.on(k, handlers[k]); });
    }

    function clearIdentityWait() {
      clearTimeout(identityTimer);
      clearInterval(handoffTimer);
      identityWait = null;
    }

    // A QR scan often opens a new tab over a suspended one. Only a hidden
    // owner may volunteer its identity. Verify that a tab is still waiting
    // for this lock, even if the message sat frozen for several minutes.
    function listenForHandoff(locks, key) {
      if (!global.BroadcastChannel || !locks.query) return;
      try {
        identityChannel = new global.BroadcastChannel(key);
        identityChannel.onmessage = function (event) {
          if (event.data !== "resume" || !claimed || stopped || !hidden()) return;
          locks.query().then(function (state) {
            if (stopped || !hidden() || !state.pending.some(function (l) { return l.name === key; })) return;
            self.stop();
            self.emit("handoff");
          }).catch(function () { /* Keep ownership if the query is denied. */ });
        };
      } catch (e) { /* WebViews may disable cross-tab messaging. */ }
    }

    function claimIdentity() {
      if (stopped) return;
      var locks = global.navigator && global.navigator.locks;
      if (!locks) { claimed = true; startAttempt(); return; }
      var key = "kn:guest:" + self.code + ":" + connectionId;
      listenForHandoff(locks, key);
      // Queue once. A reload or a hidden tab releasing the lock wakes this
      // request immediately. Visible or frozen owners keep their identities.
      var resume = identityChannel && opts.resume && opts.connectionId === connectionId;
      var options = { ifAvailable: true };
      if (global.AbortController) {
        identityWait = new global.AbortController();
        options = { signal: identityWait.signal };
        identityTimer = setTimeout(function () { if (identityWait) identityWait.abort(); }, resume ? 1500 : 500);
        if (resume) {
          // Retry the invitation in case the owner was still starting up.
          handoffTimer = setInterval(function () {
            if (identityWait && !hidden()) identityChannel.postMessage("resume");
          }, 150);
        }
      }
      locks.request(key, options, function (lock) {
        if (stopped) return;
        clearIdentityWait();
        if (!lock) { newIdentity(); return; }
        return new Promise(function (resolve) {
          releaseIdentity = resolve;
          claimed = true;
          startAttempt();
        });
      }).catch(function (error) {
        if (stopped || claimed) return;
        clearIdentityWait();
        newIdentity(error.name !== "AbortError");
      });
    }

    function newIdentity(locksDenied) {
      if (identityChannel) { identityChannel.close(); identityChannel = null; }
      connectionId = "kn_" + rid(24);
      self.connectionId = connectionId;
      // A second visible tab must not replace the original guest. When
      // locks are denied, use a fresh identity without requesting one again.
      if (locksDenied) { claimed = true; startAttempt(); }
      else claimIdentity();
    }

    claimIdentity();
    unwake = wakeBus.on(onWake);

    return self;
  }

  KN.net = {
    host: host,
    join: join,
    makeCode: makeCode,
    normalizeCode: normalizeCode,
    peerIdFor: peerIdFor,
    BROKERS: BROKERS
  };
})(typeof window !== "undefined" ? window : globalThis);
