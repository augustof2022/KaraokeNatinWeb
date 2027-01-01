/* app.js — screens, wiring, and the two roles.
 *
 * One UI serves both roles. The host additionally owns the video player and the
 * authoritative state; a guest's identical-looking controls just send requests
 * over the data channel. `dispatch()` is the seam: on the host it applies
 * locally, on a guest it goes down the wire.
 *
 * A guest request is a request, not an order: `onGuestCommand` checks it
 * against the host's live state before `handle()` ever touches the player —
 * rejecting anything built on a stale mirror (a queue position, an sid, a
 * "now playing" that has since moved on) and anything that doesn't make sense
 * against the current state (skipping when nothing plays, seeking past the
 * end). A rejected guest gets a fresh snapshot instead of a state mutation.
 */
(function (global) {
  "use strict";

  var KN = global.KN;
  var R = KN.room;
  var CMD = R.CMD;
  var MSG = R.MSG;

  /* ---------------- tiny DOM helpers ---------------- */
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return [].slice.call((root || document).querySelectorAll(sel)); };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === "class") node.className = attrs[k];
        else if (k === "text") node.textContent = attrs[k];
        else if (k.slice(0, 2) === "on") node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    (children || []).forEach(function (c) {
      if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return node;
  }

  /** Fills every `[data-icon]` under `root` with the icon it names. Markup
   *  stays declarative and the icon set stays the one source of drawings. */
  function paintIcons(root) {
    $$("[data-icon]", root || document).forEach(function (node) {
      if (node.firstChild) return;               // already painted
      try { KN.setIcon(node, node.getAttribute("data-icon")); }
      catch (e) { /* an icon name that does not exist is a typo, not a crash */ }
    });
  }

  function toast(text, kind) {
    var stack = $("#toasts");
    var t = el("div", { class: "toast" + (kind ? " toast-" + kind : ""), text: text });
    stack.appendChild(t);
    setTimeout(function () { t.classList.add("out"); }, 3200);
    setTimeout(function () { t.remove(); }, 3600);
  }

  /* ---------------- session memory ----------------
   * Reloading the host page should not end the party. The room code and queue
   * live in localStorage, so a refresh (or an accidental close) re-registers
   * the same code and guests reconnect on their own.
   */
  var STORE = {
    host: "kn:host",
    guest: "kn:guest",
    name: "kn:name",
    installDismissed: "kn:install-dismissed"
  };
  var RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;

  /* Without this, the saved library and room state are "best-effort"
   * storage: Chrome can clear them under disk pressure and Safari's ITP
   * wipes script-writable storage after ~7 days with no visit. It's a
   * heuristic grant, not a promise, so log a denial — otherwise there's no
   * way to tell "the browser said no" apart from "the library really did
   * get wiped" if someone reports it later. */
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persisted().then(function (already) {
      if (already) return true;
      return navigator.storage.persist();
    }).then(function (granted) {
      if (!granted) console.warn("[karaokenatin] persistent storage was not granted; the saved library may be evicted by the browser");
    }).catch(function () {});
  }

  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
  }
  function load(key) {
    try {
      var v = JSON.parse(localStorage.getItem(key));
      if (v && v.at && Date.now() - v.at > RESUME_WINDOW_MS) return null;
      return v;
    } catch (e) { return null; }
  }
  function forget(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  /* ---------------- app state ---------------- */

  var app = {
    role: null,        // 'host' | 'guest'
    state: null,       // room state (authoritative on host, mirror on guest)
    net: null,         // KN.net host/join handle
    player: null,      // host only
    clientId: null,
    name: "",
    connection: "offline",
    guestSynced: false, // guest must receive a fresh snapshot after reconnecting
    guestEverConnected: false,
    joinPhase: "broker",
    joinDetail: "",
    joinFailure: "",
    hostJoinError: "",
    guestNames: {},    // host only: link.id -> display name
    searchBusy: false,
    playerError: false,    // host only: the stage is showing a load failure
    searchSweep: null,   // in-flight playability sweep; cancelled by the next search
    searchRun: null,     // the multi-round search it belongs to
    waiting: false,      // guest only: still in the lobby
    tab: "queue",
    openPlaylists: {},   // pid -> expanded in the library view
    pickerSong: null,
    railOpen: true,
    hostWasListed: false,  // host only: has any broker ever answered?
    pendingJoin: null,     // room code waiting behind the name gate
    cohosts: {},           // host only: guest id -> true
    lastScoreAt: 0,        // guest only: the score already announced here
    upNextFor: null,       // host only: the song whose "up next" has been shown
    approved: {},          // host only: guest id -> let in
    dragSid: null,         // the queue row currently being dragged
    offerSeenAt: 0,        // when this device first saw a "spin again" offer
    curfewDone: false      // this page has already had its 10pm moment
  };

  /* ================= HOST ================= */

  function startHost(code, resumed) {
    app.role = "host";
    app.state = R.createState(code);
    app.name = app.name || loadName() || "Host";
    app.hostToken = (resumed && resumed.token) || null;
    app.hostWasListed = false;
    app.hostJoinError = "";
    app.approved = {};

    if (resumed && resumed.queue) {
      app.state.queue = resumed.queue;
      app.state.now = resumed.now || null;
      // A guest that survived the reload is still holding whatever rev it
      // last saw; restarting ours from 0 would make every fresh snapshot
      // look "old" to it (data.rev < app.state.rev, app.js onHostMessage)
      // and every one of its requests look "stale" to us forever after.
      if (typeof resumed.rev === "number") app.state.rev = resumed.rev;
      if (resumed.config) app.state.config = R.sanitizeConfig(resumed.config);
      if (Array.isArray(resumed.scores)) app.state.scores = resumed.scores;
      if (resumed.roulette) app.state.roulette = KN.games.sanitizeRoulette(resumed.roulette);
      /* Who has already been let in survives the reload with everything else.
       * Without this a host refreshing the page — or recovering from a crash —
       * silently ejects the whole room back into the lobby and has to admit
       * everybody a second time, which is worse than not asking at all. */
      if (resumed.approved && typeof resumed.approved === "object") app.approved = resumed.approved;
    }
    app.state.hostName = app.name;
    app.cohosts = {};
    app.approved = app.approved || {};
    var room = app.state;
    function currentRoom() { return app.role === "host" && app.state === room; }
    var nextLimitNotice = 0;
    var lastWarning = 0;
    app.cloudBudget = 0;
    var cloudStatus = $("#cloud-status");
    cloudStatus.hidden = !KN.cloud;
    cloudStatus.textContent = "Connecting to the room service…";

    app.net = KN.net.host(code, {
      token: app.hostToken,
      aliases: resumed && resumed.aliases,
      roomSecret: resumed && resumed.roomSecret,
      on: {
        cloud: function (online, percent) {
          if (!currentRoom()) return;
          app.cloudBudget = percent || 0;
          var warning = percent >= 100 ? 100 : percent >= 95 ? 95 : percent >= 80 ? 80 : 0;
          var note = online ? "Cloud rooms online · " + percent + "% of today’s app budget reserved. Resets at 00:00 UTC." :
            "Cloud rooms unavailable. Guests can try the backup connection. Playback stays on this device.";
          if (warning === 100) note = "Daily room budget reached. Switching to backup connections until the reset at 00:00 UTC.";
          else if (warning === 95) note += " Sending fewer playback updates.";
          else if (warning === 80) note += " Approaching the daily limit.";
          cloudStatus.textContent = note;
          if (warning > lastWarning) toast(note, "warn");
          lastWarning = warning;
          renderConnection();
          renderLobby();
        },
        "guest-open": function (link) {
          if (!currentRoom()) return;
          app.hostJoinError = "";
          app.guestNames[link.id] = app.guestNames[link.id] || "Guest";
          link.send({ type: MSG.WELCOME, clientId: link.id, code: code });
          refreshGuestList();
          sendStateTo(link);
          render();
        },
        "guest-message": function (link, data) { if (currentRoom()) onGuestCommand(link, data); },
        "guest-connecting": function () { if (currentRoom()) { app.hostJoinError = ""; renderLobby(); } },
        "guest-close": function (link, reason) {
          if (!currentRoom()) return;
          if (reason === "relay-limited") {
            app.hostJoinError = "Too many connection requests. New guests may need to wait a minute. You can keep singing.";
            if (Date.now() >= nextLimitNotice && !document.fullscreenElement && !windowStage) {
              nextLimitNotice = Date.now() + 60000;
              toast(app.hostJoinError, "warn");
            }
          } else if (reason === "relay-unavailable") app.hostJoinError = "The connection service is unavailable. New guests are retrying automatically.";
          else if (reason === "connect-timeout" || reason === "answer-failed") app.hostJoinError = "A guest connection could not finish. Waiting for another attempt…";
          delete app.guestNames[link.id];
          if (incomingBackdrop && incomingBackdrop.linkId === link.id) dropIncomingBackdrop();
          refreshGuestList();
          // Who's in the room isn't something a guest's queue/playback
          // request could go stale against — don't bump rev over it.
          broadcastState({ progress: true });
        },
        "guest-restored": function () {
          if (!currentRoom()) return;
          refreshGuestList();
          broadcastState({ progress: true });
        },
        broker: function () { if (currentRoom()) render(); },
        wake: function () {
          if (!currentRoom()) return;
          // Back from sleep: the guest list has just been re-proved, and any
          // guest that stayed is holding a snapshot from before the nap.
          refreshGuestList();
          broadcastState({ progress: true });
          render();
        }
      }
    });
    app.hostToken = app.net.token;

    app.connection = "hosting";
    if (KN.sound) KN.sound.setEnabled(app.state.config.sounds !== false);
    if (KN.stats) KN.stats.startSession({ code: code, role: "host" });
    persistHost();
    showRoom();
    setupPlayer();
    keepAwake();
    // The watch is armed at boot, before there is a room to be late in — so a
    // host opening one at half past ten is asked the question right away
    // rather than up to a poll later.
    checkCurfew();
  }

  var playerGeneration = 0;

  function destroyPlayer(player) {
    try { player.destroy(); }
    catch (err) { console.warn("[kn] player cleanup failed", err); }
  }

  function setupPlayer() {
    var generation = ++playerGeneration;
    var room = app.state;
    function currentPlayer() {
      return generation === playerGeneration && app.role === "host" && app.state === room;
    }
    var mount = $("#yt-mount");
    // The API replaces its target element with the iframe, so give it a fresh
    // placeholder — but leave the overlay button in the mount alone.
    var stale = $("#yt-frame");
    if (stale) stale.remove();
    var err = $(".player-error");
    if (err) err.remove();
    app.playerError = false;
    mount.insertBefore(el("div", { id: "yt-frame" }), mount.firstChild);

    KN.player
      .create("yt-frame", currentPlayer)
      .then(function (p) {
        if (!currentPlayer()) { if (p) destroyPlayer(p); return; }
        app.player = p;
        p.volume(playerVolume());
        p.mute(app.state.player.muted);

        p.on("ended", function () { if (currentPlayer()) songFinished(); });
        p.on("blocked", function () { if (currentPlayer()) $("#tap-to-play").hidden = false; });
        p.on("playing", function () {
          if (!currentPlayer()) return;
          $("#tap-to-play").hidden = true;
          app.state.player.status = "playing";
          var m = p.meta();
          if (m && app.state.now && !adPlaying()) {
            if (m.duration) app.state.now.duration = m.duration;
            if (m.title && app.state.now.title === "YouTube video") app.state.now.title = m.title;
            if (m.author && !app.state.now.author) app.state.now.author = m.author;
          }
          broadcastState();
        });
        p.on("paused", function () { if (currentPlayer()) { app.state.player.status = "paused"; broadcastState(); } });
        p.on("buffering", function () { if (currentPlayer()) { app.state.player.status = "loading"; broadcastState(); } });
        p.on("error", function (msg) {
          if (!currentPlayer()) return;
          notice(msg + " Skipping.", "warn");
          setTimeout(function () { if (currentPlayer()) nextSong(); }, 1200);
        });

        // Resume whatever was loaded before a refresh.
        if (app.state.now) p.load(app.state.now.id);
        else if (app.state.queue.length) nextSong();
        render();
        startTicker();
      })
      .catch(function (err) {
        if (!currentPlayer()) return;
        /* A stage that cannot play anything has nothing to say about an empty
         * queue: the error is the only thing worth reading, and worth being
         * able to press. */
        app.playerError = true;
        renderNow();

        /* Not the end of the road: the API load is retryable now, and the
         * usual fixes for this (turn the blocker off, leave the lift, come
         * back onto wifi) are all things the user does and then wants to try
         * again — without losing the room by reloading the page. */
        $("#yt-mount").appendChild(
          el("div", { class: "player-error" }, [
            el("p", { class: "player-error-text", text: err.message }),
            el("button", {
              class: "btn btn-primary btn-sm",
              type: "button",
              onclick: function () { setupPlayer(); }
            }, ["Try again"])
          ])
        );
      });
  }

  /* ---------------- adverts ----------------
   * YouTube serves adverts inside its own player and there is no API to ask
   * about one, let alone to skip it. Nor should there be from here: clicking
   * "Skip ad" from a page, hiding one, or stripping it out is a breach of
   * YouTube's terms that gets embeds killed, and this app plays entirely
   * through their player by design. So the honest move is the only one — say
   * what is happening, so a room staring at an unfamiliar video for twenty
   * seconds knows the app has not hung, and let the advert finish.
   *
   * There is no flag to read, so this is inferred: an advert makes the
   * player's reported duration disagree wildly with the duration the search
   * mirror gave for the song. It is a heuristic, and it is used for exactly
   * one thing — a label. Nothing skips, scores or advances on the strength of
   * it, so being wrong costs a caption and not a turn.
   */
  function adPlaying() {
    var s = app.state;
    if (!s || !s.now || s.now.kind === "game") return false;
    var known = s.now.duration || 0;
    var live = app.player ? app.player.duration() : 0;
    if (!known || !live) return false;
    var slack = Math.max(15, known * 0.2);
    return Math.abs(live - known) > slack;
  }

  /* ---------------- up next ----------------
   * Three-quarters of the way through is when the next singer needs to start
   * moving, and the end of the song is far too late to say so. Small, in a
   * corner, and gone again in a few seconds: the point is that one person gets
   * up, not that the room stops watching the person still singing.
   */
  var UP_NEXT_AT = 0.77;
  var UP_NEXT_MS = 7000;
  var upNextTimer = null;

  function showUpNext() {
    var s = app.state;
    var next = s.queue[0];
    var box = $("#up-next");
    if (!box || !next) return;
    $("#up-next-title").textContent = KN.games.isGameCard(next) ? "Song Roulette" : next.title;
    $("#up-next-who").textContent = KN.games.isGameCard(next) ? "the wheel decides" : next.addedBy;
    box.hidden = false;
    box.classList.remove("in");
    void box.offsetWidth;
    box.classList.add("in");
    if (sfxOn() && KN.sound) KN.sound.dingDong();
    clearTimeout(upNextTimer);
    upNextTimer = setTimeout(hideUpNext, UP_NEXT_MS);
  }

  function hideUpNext() {
    clearTimeout(upNextTimer);
    var box = $("#up-next");
    if (box) { box.hidden = true; box.classList.remove("in"); }
  }

  var ticker = null;
  function startTicker() {
    clearInterval(ticker);
    ticker = setInterval(function () {
      if (app.role !== "host" || !app.player) return;
      var t = app.player.time();
      var d = app.player.duration();
      var moved = Math.abs(t - app.state.player.time) > 0.4 || Math.abs(d - app.state.player.duration) > 0.5;
      app.state.player.time = t;
      app.state.player.duration = d;

      // The native YouTube controls can also change sound settings. Keep
      // the room controls and guest snapshots in step without repainting
      // the whole room on ordinary clock ticks.
      var volume = app.player.volume();
      var muted = app.player.mute();
      var soundChanged = false;
      if (typeof volume === "number" && isFinite(volume)) {
        // With the device's volume in charge the player stays at full, even
        // if YouTube's own control was nudged.
        if (deviceVolume()) {
          if (volume !== 100) app.player.volume(100);
        } else if (volume !== app.state.player.volume) {
          app.state.player.volume = volume;
          soundChanged = true;
        }
      }
      if (typeof muted === "boolean" && muted !== app.state.player.muted) {
        app.state.player.muted = muted;
        soundChanged = true;
      }

      var ad = adPlaying();
      var note = $("#ad-note");
      if (note) note.hidden = !ad;

      /* An advert's clock is not the song's, so nothing timed off the song
       * may run while one is playing — least of all a card announcing that we
       * are three-quarters through something that has not started. */
      if (!ad && d && app.state.now && app.state.queue.length && app.upNextFor !== app.state.now.sid) {
        if (t / d >= UP_NEXT_AT) {
          app.upNextFor = app.state.now.sid;
          showUpNext();
        }
      }

      renderProgress();
      if (soundChanged) broadcastState({ progress: true });
      else if (moved) broadcastState({ quiet: true, progress: true, playbackOnly: true });
    }, 1000);
  }

  function onGuestCommand(link, data) {
    if (!data || typeof data.type !== "string") return;

    if (data.type === CMD.HELLO || data.type === CMD.NAME) {
      var nm = String(data.name || "").slice(0, 24).trim() || "Guest";
      var renaming = app.guestNames[link.id] && app.guestNames[link.id] !== nm;
      app.guestNames[link.id] = nm;
      refreshGuestList();
      /* A guest still in the lobby is told so on arrival and on every
       * reconnect — otherwise a phone that reconnects mid-evening sits
       * looking at a room it silently cannot touch. */
      if (waiting(link.id)) {
        link.send({ type: MSG.WAIT });
        if (!renaming) toast(nm + " is asking to join.", "warn");
        render();
      }
      broadcastState({ progress: true });
      return;
    }
    if (data.type === CMD.RESYNC) { sendStateTo(link); return; }

    /* ── the door ──
     * With approval on, a guest that has not been let in can do exactly two
     * things: say who they are, and ask for a fresh snapshot. Every other
     * command is refused where it arrives rather than filtered out of a UI
     * they are not obliged to be running. This is the whole point: the room
     * code is six guessable characters against a public broker, and a
     * stranger who guesses one should reach a lobby, not a queue.
     */
    if (waiting(link.id)) {
      link.send({ type: MSG.WAIT });
      link.send({
        type: MSG.NOTICE,
        text: "The host has not let you into the room yet.",
        kind: "warn"
      });
      return;
    }

    var s = app.state;

    /* Room administration is not something a guest can simply ask for. ROLE is
     * the host's alone — a co-host that could appoint co-hosts is a room with
     * no owner — while everything else here is open to co-hosts too. */
    if (data.type === CMD.ROLE) {
      link.send({ type: MSG.NOTICE, text: "Only the host can change roles.", kind: "warn" });
      return;
    }
    /* GAME_AGAIN is deliberately not on this list: another round is the whole
     * room's decision, and a vote only the host and co-hosts may cast is not a
     * vote. Everything else here still is theirs. */
    if ((data.type === CMD.CONFIG || data.type === CMD.KICK || data.type === CMD.CLEAR ||
         data.type === CMD.APPROVE || data.type === CMD.GAME_CONFIG ||
         data.type === CMD.GAME_QUEUE || data.type === CMD.BACKDROP) && !app.cohosts[link.id]) {
      if (data.type === CMD.BACKDROP && data.id) link.send({ type: MSG.BACKDROP, op: "fail", id: data.id, reason: "not-cohost" });
      link.send({ type: MSG.NOTICE, text: "Only the host and co-hosts can do that.", kind: "warn" });
      return;
    }
    /* A file in pieces is not a request against the queue: it never goes
     * stale, and it is answered to its sender only. */
    if (data.type === CMD.BACKDROP) { onBackdropCommand(link, data); return; }
    // Whoever the sender claims to be, a song is credited to the link it came
    // in on. Nothing else would survive one guest typing another's client id.
    if (data.type === CMD.ADD) data.byId = link.id;
    if (data.type === CMD.REMOVE && !app.cohosts[link.id]) {
      var item = s.queue[R.indexOfSid(s.queue,data.sid)];
      if (!item || item.addedById !== link.id) {
        link.send({type:MSG.NOTICE,text:"You can only remove your own requests.",kind:"warn"});
        return;
      }
    }

    // A request built on a mirror that has since moved on can ask for
    // something that no longer makes sense — skip a song that already ended,
    // move one that's gone. ADD is order-independent and safe regardless of
    // staleness; everything else gets dropped and the sender resynced rather
    // than applied against state it never actually saw. rev 0 means the guest
    // hasn't got its first snapshot yet — nothing to compare against, so let
    // it through rather than bouncing a brand-new guest's very first tap.
    if (data.type !== CMD.ADD && data.rev > 0 && data.rev < s.rev) {
      link.send({ type: MSG.NOTICE, text: "That was out of date — refreshed.", kind: "warn" });
      sendStateTo(link);
      return;
    }

    var reason = illegalReason(data, s);
    if (reason) {
      link.send({ type: MSG.NOTICE, text: reason, kind: "warn" });
      sendStateTo(link);
      return;
    }

    handle(data, app.guestNames[link.id] || "Guest", link.id);
  }

  /** Is this guest still outside the door? Only ever true while the room asks
   *  for approval — turning the setting off lets in everyone already waiting. */
  function waiting(id) {
    var c = app.state && app.state.config;
    return !!(app.role === "host" && c && c.joinApproval && !app.approved[id]);
  }

  /** Rejects a request that is well-formed but doesn't make sense against the
   * host's current, authoritative state. Returns a reason to show the sender,
   * or null if the request stands. */
  function illegalReason(cmd, s) {
    switch (cmd.type) {
      case CMD.SKIP:
      case CMD.RESTART:
        return s.now ? null : "Nothing is playing.";
      case CMD.PAUSE:
        return s.player.status === "playing" || s.player.status === "loading" ? null : "Not playing.";
      case CMD.PLAY:
        return s.now && s.player.status === "playing" ? "Already playing." : null;
      case CMD.SEEK: {
        if (!s.now) return "Nothing is playing.";
        var t = Number(cmd.t);
        if (!isFinite(t) || t < 0) return "Invalid seek position.";
        if (s.player.duration && t > s.player.duration + 2) return "Invalid seek position.";
        return null;
      }
      case CMD.PLAY_NOW:
        return s.now && s.now.sid === cmd.sid ? "Already playing." : null;
      default:
        return null;
    }
  }

  /** The one place a command changes anything, whoever sent it. */
  function handle(cmd, who, fromId) {
    var s = app.state;
    switch (cmd.type) {
      case CMD.REMOVE: {
        var at = R.indexOfSid(s.queue,cmd.sid);
        if (at < 0) return;
        var removed = {song:s.queue[at], at:at, by:fromId, until:Date.now()+8000};
        R.apply(s,cmd,who);
        recentlyRemoved.set(cmd.sid,removed);
        setTimeout(function () {
          if (recentlyRemoved.get(cmd.sid) === removed) recentlyRemoved.delete(cmd.sid);
        },8100);
        if (!fromId) offerUndo(cmd.sid);
        else app.net.guests().forEach(function (link) {
          if (link.id === fromId) link.send({type:MSG.REMOVED,sid:cmd.sid});
        });
        break;
      }
      case CMD.UNDO_REMOVE: {
        var undo = recentlyRemoved.get(cmd.sid);
        if (!undo || undo.by !== fromId || undo.until < Date.now() || s.queue.length >= R.QUEUE_LIMIT ||
            (undo.song.id && queued(undo.song.id))) return;
        recentlyRemoved.delete(cmd.sid);
        s.queue.splice(undo.at,0,undo.song);
        R.rebalance(s);
        if (!s.now && s.player.status === "idle") { nextSong(); return; }
        break;
      }
      case CMD.PLAY:
        if (!s.now && s.queue.length) { nextSong(); return; }
        if (app.player) app.player.play();
        break;
      case CMD.PAUSE:
        if (app.player) app.player.pause();
        break;
      case CMD.SKIP:
        nextSong();
        return;
      case CMD.RESTART:
        if (app.player) { app.player.seek(0); app.player.play(); }
        break;
      case CMD.SEEK:
        if (app.player) app.player.seek(Number(cmd.t) || 0);
        break;
      case CMD.VOLUME: {
        var v = Math.max(0, Math.min(100, Math.round(Number(cmd.v) || 0)));
        s.player.volume = v;
        if (app.player) app.player.volume(playerVolume());
        break;
      }
      case CMD.MUTE:
        s.player.muted = !!cmd.on;
        if (app.player) app.player.mute(s.player.muted);
        break;
      case CMD.CONFIG: {
        var was = s.config;
        s.config = R.sanitizeConfig(cmd.config);
        if (app.player && s.config.deviceVolume !== was.deviceVolume) app.player.volume(playerVolume());
        // Turning the cap on is only meaningful if it acts on the queue that
        // is already there, not just on whatever is added next.
        if (s.config.maxRun && !was.maxRun) R.rebalance(s);
        if (!s.config.leaderboard && was.leaderboard) s.scores = [];
        // Switching the door off opens it, rather than leaving a lobby full
        // of people the room no longer has any way of admitting.
        if (!s.config.joinApproval && was.joinApproval) {
          (s.pending || []).forEach(function (g) { app.approved[g.id] = true; });
          refreshGuestList();
        }
        if (KN.sound) KN.sound.setEnabled(s.config.sounds !== false);
        break;
      }
      case CMD.KICK: {
        var target = (s.guests || []).find(function (g) { return g.id === cmd.id; });
        if (!target || !app.net) break;
        delete app.cohosts[cmd.id];
        // Say why before the channel goes: a guest whose link simply vanishes
        // spends the next minute watching its own reconnect loop.
        var gone = app.net.guests().find(function (l) { return l.id === cmd.id; });
        if (gone) gone.send({ type: MSG.BYE, reason: "kicked" });
        setTimeout(function () { if (app.net) app.net.kick(cmd.id); }, 150);
        delete app.guestNames[cmd.id];
        refreshGuestList();
        notice(target.name + " was removed from the room.", "warn");
        break;
      }
      case CMD.ROLE: {
        var g = (s.guests || []).find(function (x) { return x.id === cmd.id; });
        if (!g) break;
        if (cmd.cohost) app.cohosts[cmd.id] = true;
        else delete app.cohosts[cmd.id];
        refreshGuestList();
        notice(g.name + (cmd.cohost ? " is now a co-host." : " is no longer a co-host."));
        break;
      }
      case CMD.APPROVE: {
        var arrival = app.guestNames[cmd.id] || "Someone";
        var theirLink = app.net && app.net.guests().find(function (l) { return l.id === cmd.id; });
        if (cmd.ok) {
          app.approved[cmd.id] = true;
          if (theirLink) theirLink.send({ type: MSG.NOTICE, text: "You are in. Welcome to the room.", kind: "ok" });
          notice(arrival + " was let into the room.");
        } else {
          // Refused rather than merely ignored: the same treatment a kick
          // gets, so a refused arrival cannot sit there retrying all night.
          if (theirLink) theirLink.send({ type: MSG.BYE, reason: "refused" });
          setTimeout(function () { if (app.net) app.net.kick(cmd.id); }, 150);
          delete app.guestNames[cmd.id];
          delete app.approved[cmd.id];
          notice(arrival + " was not let in.", "warn");
        }
        refreshGuestList();
        break;
      }

      case CMD.GAME_ADD: {
        var out = KN.games.addToPool(s.roulette, cmd.video, who, cmd.byId || fromId);
        if (!out.added) { toast(out.reason, "warn"); broadcastState({ quiet: true, progress: true }); return; }
        notice(who + " put “" + out.entry.title + "” in the roulette", null, fromId);
        break;
      }
      case CMD.GAME_REMOVE:
        if (!KN.games.removeFromPool(s.roulette, cmd.rid)) return;
        break;
      case CMD.GAME_CONFIG:
        if (typeof cmd.includeHost === "boolean") s.roulette.includeHost = cmd.includeHost;
        if (typeof cmd.keepPicked === "boolean") s.roulette.keepPicked = cmd.keepPicked;
        break;
      case CMD.GAME_QUEUE: {
        if (!KN.games.canSpin(s.roulette)) {
          toast("A roulette round needs at least " + KN.games.MIN_POOL + " songs in the pot.", "warn");
          return;
        }
        if (s.queue.length >= R.QUEUE_LIMIT) { toast("The queue is full.", "warn"); return; }
        s.queue.push(KN.games.queueCard("roulette", who, cmd.byId || fromId));
        notice(who + " queued a round of Song Roulette");
        if (!s.now && s.player.status === "idle") { nextSong(); return; }
        break;
      }
      case CMD.GAME_AGAIN: {
        // Only meaningful inside the window the offer is up, and it records a
        // hand rather than acting: the count is read when the window closes.
        if (!s.spinOffer) return;
        var voter = fromId || "host";
        if (!s.spinOffer.votes) s.spinOffer.votes = {};
        s.spinOffer.votes[voter] = cmd.vote === "no" ? "no" : "yes";
        // A vote changes nothing a stale command could collide with, so it
        // must not bump the revision and make everyone's next tap look old.
        broadcastState({ progress: true });
        return;
      }

      case CMD.PLAY_NOW: {
        var i = R.indexOfSid(s.queue, cmd.sid);
        if (i < 0) break;
        var song = s.queue.splice(i, 1)[0];
        if (s.now) s.queue.unshift(s.now);
        s.now = song;
        s.player.time = 0;
        s.player.status = "loading";
        if (app.player) { app.player.load(song.id); app.player.play(); }
        break;
      }
      default: {
        if (cmd.type === CMD.CLEAR) {
          recentlyRemoved.clear();
          if ($("#undo-removal")) $("#undo-removal").remove();
        }
        var result = R.apply(s, cmd, who);
        if (!result.changed && cmd.type === CMD.ADD && fromId && result.notice) {
          app.net.guests().forEach(function (link) {
            if (link.id === fromId) link.send({type:MSG.NOTICE,text:result.notice,kind:"warn",rejectedAdd:cmd.video.id});
          });
        } else if (result.notice) notice(result.notice, null, fromId);
        if (!result.changed) { broadcastState({ quiet: true, progress: true }); return; }
        // First song added to an idle room starts playing by itself.
        if (!s.now && s.queue.length && s.player.status === "idle") { nextSong(); return; }
        break;
      }
    }
    broadcastState();
  }

  /* ---------------- scoring ----------------
   * The score is the punchline of a karaoke song, so it lands on the stage
   * itself — which means it survives fullscreen, where every other panel in
   * the app is off-screen. A skipped song never gets one: half a chorus is not
   * a performance, and scoring it would make the number worthless.
   *
   * It is not simply printed any more. A number that appears is information;
   * a number that climbs in front of the person who just
   * sang, is the moment the whole app exists for. The count-up eases out, so
   * it races through the seventies and then agonises over the last three —
   * which is where the room actually makes noise. The leaderboard slides in
   * underneath afterwards and physically moves the singer to their new place,
   * because "you went up two" is worth watching happen.
   */
  var SCORE_COUNT_MS = 2800;      // the climb to the number
  var SCORE_BOARD_MS = 1100;      // the pause before the table reshuffles
  var SCORE_HOLD_MS = 5200;       // and how long the whole thing stays up
  var SCORE_MS = SCORE_COUNT_MS + SCORE_BOARD_MS + SCORE_HOLD_MS;
  /* Long enough for a room to notice, read it, and actually decide. Three
   * seconds was the length of a mistake: by the time anyone looked up from the
   * score it had already gone. */
  var SPIN_OFFER_MS = 10000;

  var scoreTimer = null;
  var scoreAnim = null;

  function reducedMotion() {
    return !!(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function sfxOn() {
    var c = app.state && app.state.config;
    return !c || c.sounds !== false;
  }

  function songFinished() {
    var s = app.state;
    var song = s.now;
    if (!song || !s.config || !s.config.scoring) { nextSong(); return; }

    // The table as it stood before this song, so the card can show the move
    // rather than the destination.
    var before = R.standings(s);
    var entry = R.recordScore(s, song);
    var after = R.standings(s);
    judgeRoulette(entry, song);

    noteMyScore(entry, song);
    showScore(entry, before, after);
    broadcastState();

    clearTimeout(scoreTimer);
    scoreTimer = setTimeout(function () {
      s.lastScore = null;
      // A roulette round earns the room a few seconds to go again on the spot.
      if (song.viaGame === "roulette" && KN.games.hasSongs(s.roulette) && app.role === "host") {
        offerSpinAgain();
        return;
      }
      nextSong();
    }, SCORE_MS);
  }

  /* Only this phone's own songs go into this phone's own statistics. On the
   * host, "mine" is the host; on a guest it is whatever client id the host
   * gave it. Names are not good enough — two Jos are two singers. */
  function noteMyScore(entry, song) {
    if (!KN.stats) return;
    var me = app.role === "host" ? "host" : app.clientId;
    if (!me || entry.by !== me) return;
    KN.stats.recordSong({
      videoId:entry.videoId, author:entry.author,
      title: entry.title,
      score: entry.score,
      seconds: (song && song.duration) || entry.seconds || 0
    });
    if (entry.game === "roulette") noteRouletteRound(entry);
  }

  /**
   * A roulette round is won by taking the top roulette score of the night —
   * the crown changes hands or it does not. The first round of an evening has
   * nothing to beat, so it takes the crown and counts as neither: a win handed
   * out for being first would make every winrate meaningless.
   *
   * The host decides this once and writes the answer onto the score entry.
   * Every phone then reads the same verdict off the same snapshot, rather than
   * each racing the crown it can see against the score that just changed it.
   */
  function judgeRoulette(entry, song) {
    if (!song || song.viaGame !== "roulette") return;
    var rl = app.state.roulette;
    if (!rl) return;
    var crown = rl.crown;
    entry.gameResult = !crown ? null : entry.score > crown.score ? "win" : "loss";
    if (!crown || entry.score > crown.score) {
      rl.crown = { name: entry.name, by: entry.by, score: entry.score, at: entry.at };
    }
  }

  function noteRouletteRound(entry) {
    if (entry.gameResult) KN.stats.recordGame("roulette", entry.gameResult);
  }

  function showScore(entry, before, after) {
    var card = $("#score-card");
    if (!card) return;
    var value = $("#score-value");
    var line = $("#score-line");
    $("#score-who").textContent = entry.name;
    line.textContent = entry.line;
    card.dataset.band = entry.band;
    card.hidden = false;
    card.classList.remove("revealed", "counting");
    if (KN.fx) KN.fx.clear(card);
    // Restart the entrance animation even when two songs end back to back.
    card.classList.remove("in");
    void card.offsetWidth;
    card.classList.add("in", "counting");

    var board = $("#score-board");
    if (board) { board.hidden = true; board.innerHTML = ""; }

    countUp(value, entry.score, function () {
      card.classList.remove("counting");
      card.classList.add("revealed");
      celebrateScore(card, entry.band);
      setTimeout(function () { revealBoard(before, after, entry); }, SCORE_BOARD_MS);
    });
  }

  /* Score reveals are silent. Confetti is kept for the scores that earn it — if every 78 got a cannon,
   * the 97 would have nothing left to say. */
  function celebrateScore(card, band) {
    if (!KN.fx) return;
    if (band === "impossible") {
      KN.fx.cannons(card, 240);
      setTimeout(function () { KN.fx.confetti(card, { count: 90, y: 0.35 }); }, 450);
    } else if (band === "great") {
      KN.fx.cannons(card, 170);
    } else if (band === "good") {
      KN.fx.confetti(card, { count: 60, y: 0.4 });
    }
  }

  /**
   * Counts `node` from zero to `target`, easing out without score audio.
   */
  function countUp(node, target, done) {
    if (scoreAnim) cancelAnimationFrame(scoreAnim.frame);
    if (reducedMotion()) { node.textContent = String(target); done(); return; }

    var began = 0;
    var state = { frame: 0 };
    scoreAnim = state;

    function step(now) {
      if (scoreAnim !== state) return;
      if (!began) began = now;
      var p = Math.min(1, (now - began) / SCORE_COUNT_MS);
      var eased = 1 - Math.pow(1 - p, 3);
      var shown = String(Math.round(target * eased));
      if (node.textContent !== shown) {
        node.textContent = shown;
        // A small kick on every new number, so the count reads as a meter
        // being pushed rather than a label being rewritten.
        node.classList.remove("bump");
        void node.offsetWidth;
        node.classList.add("bump");
      }

      if (p < 1) { state.frame = requestAnimationFrame(step); return; }
      node.textContent = String(target);
      scoreAnim = null;
      done();
    }
    state.frame = requestAnimationFrame(step);
  }

  /** The table, drawn where it was and then moved to where it is now. */
  function revealBoard(before, after, entry) {
    var board = $("#score-board");
    if (!board || !after.length || !(app.state.config && app.state.config.leaderboard)) return;
    var top = after.slice(0, 5);
    var wasRank = {};
    before.forEach(function (r, i) { wasRank[r.name] = i; });

    /* Painted in the *old* order first — including the singer at their old
     * place — so the move that follows is the animation rather than the
     * table simply appearing already sorted. */
    var opening = top.slice().sort(function (a, b) {
      var ai = wasRank[a.name], bi = wasRank[b.name];
      if (ai === undefined) return 1;
      if (bi === undefined) return -1;
      return ai - bi;
    });

    board.innerHTML = "";
    opening.forEach(function (row) { board.appendChild(stageBoardRow(row, top.indexOf(row) + 1)); });
    board.hidden = false;

    if (reducedMotion()) { paintStageBoard(board, top, entry); return; }
    requestAnimationFrame(function () {
      withClimb(board, function () { paintStageBoard(board, top, entry); });
    });
  }

  function paintStageBoard(board, top, entry) {
    board.innerHTML = "";
    top.forEach(function (row, i) {
      var node = stageBoardRow(row, i + 1);
      if (entry && row.name === entry.name) node.classList.add("sb-you");
      board.appendChild(node);
    });
  }

  function stageBoardRow(row, rank) {
    var node = el("li", { class: "sb-row" }, [
      el("span", { class: "sb-rank", text: String(rank) }),
      el("span", { class: "sb-name", text: row.name }),
      el("span", { class: "sb-score", text: String(row.best) })
    ]);
    node.setAttribute("data-key", row.name);
    return node;
  }

  /**
   * Re-render `container`, then slide every row that moved from where it was
   * to where it now is. The rows are keyed by `data-key`, so this works on any
   * list that labels them — the stage card and the Scores tab both use it.
   *
   * Measured against the viewport rather than the offset parent: the stage
   * card is inside a fullscreen element whose offset parent changes underneath
   * it, and a delta measured against a moving origin animates rows to places
   * they were never in.
   */
  function withClimb(container, render) {
    var before = {};
    $$("[data-key]", container).forEach(function (n) {
      before[n.getAttribute("data-key")] = n.getBoundingClientRect().top;
    });
    render();
    if (reducedMotion()) return;
    $$("[data-key]", container).forEach(function (n) {
      var key = n.getAttribute("data-key");
      if (!(key in before)) { n.classList.add("row-enter"); return; }
      var delta = before[key] - n.getBoundingClientRect().top;
      if (!delta) return;
      n.style.transition = "none";
      n.style.transform = "translateY(" + delta + "px)";
      // Moving up the table is the thing worth celebrating; moving down
      // happens to you and does not need a highlight.
      if (delta > 0) n.classList.add("row-climb");
      requestAnimationFrame(function () {
        n.style.transition = "";
        n.style.transform = "";
      });
    });
  }

  function hideScore() {
    var card = $("#score-card");
    if (card) {
      card.hidden = true;
      card.classList.remove("in", "revealed", "counting");
      if (KN.fx) KN.fx.clear(card);
    }
    if (scoreAnim) {
      cancelAnimationFrame(scoreAnim.frame);
      scoreAnim = null;
    }
  }

  /* Speech synthesis is the one text-to-speech every browser already has: no
   * key, no network, no library. Voices differ wildly, so the line has to read
   * well flat — and a browser with the API missing or muted simply gets the
   * card without the shouting. */
  function speak(text) {
    var synth = global.speechSynthesis;
    if (!synth || typeof global.SpeechSynthesisUtterance !== "function") return;
    try {
      synth.cancel();
      var u = new global.SpeechSynthesisUtterance(text);
      u.rate = 0.98;
      u.pitch = 1.15;
      u.volume = 1;
      synth.speak(u);
    } catch (e) { /* a voice list that never loaded — not worth reporting */ }
  }

  /* ---------------- Song Roulette ----------------
   * A game card reaching the front of the queue is the room stopping to spin.
   * Both wheels run on the host screen, because that is the screen everybody
   * is already looking at — the same reasoning that puts the score there. A
   * guest sees the state change and is told the outcome; a phone in a pocket
   * showing its own private wheel would be a second thing to watch during the
   * one moment the room is watching together.
   */
  var SPIN_STEP_MS = 3400;
  var spinTimers = [];

  /* The countdown is an interval and everything else is a timeout, and the two
   * id spaces are only the same one by convention — so cancel both ways rather
   * than leaving a ticking clock behind on an engine that keeps them apart. */
  function clearSpinTimers() {
    spinTimers.forEach(function (id) { clearTimeout(id); clearInterval(id); });
    spinTimers = [];
  }
  function later(fn, ms) {
    var id = setTimeout(fn, ms);
    spinTimers.push(id);
    return id;
  }

  function runRoulette() {
    var s = app.state;
    var G = KN.games;
    clearSpinTimers();

    if (!G.hasSongs(s.roulette)) {
      notice("The roulette ran out of songs — skipping the round.", "warn");
      s.spin = null;
      nextSong();
      return;
    }
    var people = G.candidates(s);
    var singer = G.spinSinger(s);
    if (!singer) { s.spin = null; nextSong(); return; }

    spinPhase("singer", "Who is singing?",
      G.reel(people.map(function (p) { return p.name; }), singer.name),
      singer.name,
      function () {
        var song = G.spinSong(s.roulette);
        if (!song) { s.spin = null; nextSong(); return; }
        /* The reel shows what was in the running. The draw may or may not have
         * taken the winner out of the pot depending on `keepPicked`, so put it
         * back in the list only when it is no longer there — otherwise it
         * flashes past twice and the wheel looks rigged in its favour. */
        var running = s.roulette.pool.slice();
        if (!running.some(function (e) { return e.rid === song.rid; })) running.push(song);
        spinPhase("song", singer.name + " is singing…",
          G.reel(running.map(function (e) { return e.title; }), song.title),
          song.title,
          function () { startRouletteSong(singer, song); });
      });
  }

  function spinPhase(phase, label, names, landing, done) {
    var s = app.state;
    s.spin = { phase: phase, label: label, landing: landing, at: Date.now() };
    broadcastState();
    animateReel(label, names, landing, function () {
      later(done, 900);
    });
  }

  /**
   * The wheel itself: names flashing past, slowing to a stop. The interval
   * lengthens on the same curve the score's count-up uses, so a spin and a
   * score feel like the same machine, and every step ticks.
   */
  function animateReel(label, names, landing, done) {
    var card = $("#spin-card");
    var reel = $("#spin-reel");
    if (!card || !reel) { done(); return; }
    hideScore();
    hideUpNext();
    $("#spin-label").textContent = label;
    $("#spin-sub").textContent = "";
    card.hidden = false;
    card.classList.remove("landed");
    if (KN.fx) KN.fx.clear(card);
    if (sfxOn()) KN.sound.whoosh();

    function land() {
      reel.textContent = landing;
      card.classList.remove("spinning");
      card.classList.add("landed");
      if (sfxOn()) { KN.sound.chime(); KN.sound.sparkle(0.12, 6); }
      if (KN.fx) KN.fx.confetti(card, { count: 50, y: 0.5, spread: 380 });
      later(done, 700);
    }

    if (reducedMotion() || !names.length) { land(); return; }
    card.classList.add("spinning");

    var i = 0;
    var began = Date.now();
    function step() {
      var p = Math.min(1, (Date.now() - began) / SPIN_STEP_MS);
      reel.textContent = names[i % names.length];
      reel.classList.remove("flip");
      void reel.offsetWidth;
      reel.classList.add("flip");
      if (sfxOn()) KN.sound.tick(1 - 0.4 * p, 1400 - 500 * p);
      i++;
      if (p >= 1) { land(); return; }
      later(step, 55 + 340 * p * p);
    }
    step();
  }

  function startRouletteSong(singer, pick) {
    var s = app.state;
    var song = R.toSong(pick, singer.name, singer.id);
    song.viaGame = "roulette";
    s.roulette.lastSingerId = singer.id;
    s.roulette.rounds++;
    s.now = song;
    s.player.time = 0;
    s.player.duration = song.duration || 0;
    s.player.status = "loading";
    s.spin = null;

    $("#spin-card").hidden = true;
    notice("Song Roulette: " + singer.name + " sings “" + song.title + "”");
    if (app.player) { app.player.load(song.id); app.player.play(); }
    broadcastState();
  }

  /* ---------------- another round? ----------------
   * Everyone in the room gets a say, not just whoever is holding the laptop.
   * It is a show of hands rather than a race to a button: the first person to
   * tap would otherwise decide for everybody, which is the same problem as
   * only the host deciding, with the added indignity of being arbitrary.
   *
   * The window runs its full length and the majority wins. A tie goes to
   * spinning again — the offer exists to keep a game going, so the tie-break
   * should too — and nobody voting at all means the queue carries on, because
   * silence is not a mandate to hijack it.
   */
  function offerSpinAgain() {
    var s = app.state;
    s.spinOffer = { at: Date.now(), ms: SPIN_OFFER_MS, votes: {} };
    app.offerSeenAt = Date.now();
    broadcastState();
    renderSpinOffer();

    var beat = setInterval(renderSpinOffer, 500);
    spinTimers.push(beat);
    later(resolveSpinOffer, SPIN_OFFER_MS);
  }

  /** Count the hands and act on them. Host only — it owns the queue. */
  function resolveSpinOffer() {
    var s = app.state;
    if (!s || !s.spinOffer) return;
    var votes = s.spinOffer.votes || {};
    var yes = 0, no = 0;
    Object.keys(votes).forEach(function (k) { if (votes[k] === "yes") yes++; else no++; });
    clearSpinOffer();
    if (yes && yes >= no) { spinAgain(); return; }
    nextSong();
  }

  /** One person's hand, from the host's own buttons or from a phone. */
  function castSpinVote(vote) {
    if (!app.state || !app.state.spinOffer) return;
    if (app.role === "host") handle({ type: CMD.GAME_AGAIN, vote: vote }, app.name || "Host", "host");
    else dispatch({ type: CMD.GAME_AGAIN, vote: vote });
    if (sfxOn() && KN.sound) KN.sound.blip(vote === "yes" ? 990 : 520, 0.07);
    renderSpinOffer();
  }

  /** How this device voted, if it has. */
  function myVote() {
    var offer = app.state && app.state.spinOffer;
    if (!offer || !offer.votes) return null;
    return offer.votes[app.role === "host" ? "host" : app.clientId] || null;
  }

  function clearSpinOffer() {
    clearSpinTimers();
    var box = $("#spin-again");
    if (box) box.hidden = true;
    app.offerSeenAt = 0;
    if (app.state) app.state.spinOffer = null;
  }

  /** The offer is one element with two homes: inside the stage on the host,
   *  where it survives fullscreen, and in the room body on a phone. */
  function mountOffer(slotId) {
    var box = $("#spin-again");
    var slot = $("#" + slotId);
    if (box && slot && box.parentNode !== slot) slot.appendChild(box);
  }

  /**
   * The offer, wherever this device is looking at it. The countdown is
   * measured from when *this* device first saw it rather than from the host's
   * timestamp: two phones at a party do not agree about the time to the
   * second, and a countdown that starts at -2 is worse than one a beat late.
   */
  function renderSpinOffer() {
    var box = $("#spin-again");
    if (!box) return;
    var offer = app.state && app.state.spinOffer;
    if (!offer) {
      box.hidden = true;
      app.offerSeenAt = 0;
      return;
    }
    if (!app.offerSeenAt) app.offerSeenAt = Date.now();
    mountOffer(app.role === "host" ? "stage" : "spin-slot-guest");
    box.hidden = false;

    var left = Math.ceil((offer.ms - (Date.now() - app.offerSeenAt)) / 1000);
    var shown = Math.max(0, Math.min(Math.round(offer.ms / 1000), left));
    var count = $("#spin-again-count");
    if (count.textContent !== String(shown)) {
      count.textContent = String(shown);
      count.classList.remove("beat");
      void count.offsetWidth;
      count.classList.add("beat");
      count.classList.toggle("urgent", shown <= 3);
      /* The last three seconds are counted out loud, on the host only: the
       * room hears one clock, not one from every phone in it. */
      if (app.role === "host" && sfxOn() && shown > 0 && shown <= 3) KN.sound.blip(660 + (3 - shown) * 110);
    }

    var votes = offer.votes || {};
    var yes = 0, no = 0;
    Object.keys(votes).forEach(function (k) { if (votes[k] === "yes") yes++; else no++; });
    var mine = myVote();

    var go = $("#spin-again-yes");
    var stop = $("#spin-again-no");
    go.textContent = "Spin again" + (yes ? " · " + yes : "");
    stop.textContent = "Move on" + (no ? " · " + no : "");
    go.classList.toggle("voted", mine === "yes");
    stop.classList.toggle("voted", mine === "no");
    go.setAttribute("aria-pressed", String(mine === "yes"));
    stop.setAttribute("aria-pressed", String(mine === "no"));
  }

  /** The room voted to go again. Host only; it owns the queue. */
  function spinAgain() {
    if (app.role !== "host") return;
    var s = app.state;
    clearSpinOffer();
    hideScore();
    s.lastScore = null;
    if (!KN.games.hasSongs(s.roulette)) {
      notice("The roulette pot is empty — add some songs first.", "warn");
      nextSong();
      return;
    }
    broadcastState();
    runRoulette();
  }

  function nextSong() {
    var s = app.state;
    clearTimeout(scoreTimer);
    clearSpinOffer();
    s.lastScore = null;
    s.spin = null;
    hideScore();
    hideUpNext();
    var spin = $("#spin-card");
    if (spin) spin.hidden = true;
    var next = R.advance(s);

    // A roulette card is not a video: it is the room stopping to spin one up.
    if (next && KN.games.isGameCard(next)) {
      broadcastState();
      runRoulette();
      return;
    }
    if (app.player) {
      if (next) { app.player.load(next.id); app.player.play(); }
      else app.player.stop();
    }
    broadcastState();
  }

  function refreshGuestList() {
    var links = app.net.guests();
    /* Someone in the lobby is connected but is not in the room: they are not
     * a singer, they cannot be picked by the roulette, and they do not count
     * towards the guest tally on the header. */
    app.state.guests = links
      .filter(function (l) { return !waiting(l.id); })
      .map(function (l) {
        return { id: l.id, name: app.guestNames[l.id] || "Guest", cohost: !!app.cohosts[l.id] };
      });
    app.state.pending = links
      .filter(function (l) { return waiting(l.id); })
      .map(function (l) { return { id: l.id, name: app.guestNames[l.id] || "Guest", at: Date.now() }; });
    app.state.cohosts = app.cohosts;
    app.state.hostName = app.name || "Host";
  }

  /**
   * What a given link is allowed to see. Someone still in the lobby gets the
   * shape of a room and nothing that is in it: no queue, no guest list, no
   * scores, no roulette pot. Refusing their commands but handing them the
   * whole room to read would be a lock on a door with the window open.
   */
  function snapshotFor(link) {
    var s = app.state;
    if (!waiting(link.id)) return s;
    return {
      code: s.code,
      rev: s.rev,
      now: null,
      queue: [],
      guests: [],
      pending: [],
      cohosts: {},
      hostName: s.hostName,
      player: { status: "idle", time: 0, duration: 0, volume: s.player.volume, muted: s.player.muted },
      config: s.config,
      scores: [],
      lastScore: null,
      roulette: KN.games.createRoulette(),
      spin: null,
      spinOffer: null,
      lobby: true,
      startedAt: s.startedAt
    };
  }

  function sendStateTo(link) {
    /* `you` repeats what WELCOME said. WELCOME goes once, the moment the link
     * opens, and a send at that instant can be dropped; snapshots keep coming,
     * so a guest that missed it still learns who it is from the next one. */
    link.send({ type: MSG.STATE, rev: app.state.rev, state: snapshotFor(link), you: link.id });
  }

  var lastBroadcast = 0;
  var broadcastPending = null;
  function broadcastState(opts) {
    if (app.role !== "host") return;
    // A guest stamps its requests with the rev it last saw, and the host uses
    // that to tell a fresh request from a stale one. Playback progress ticks
    // every second regardless of anything a guest could be acting on, so it
    // must not count as a revision — otherwise a guest's view is "stale" the
    // instant a song is playing and every real command gets bounced.
    if (!(opts && opts.progress)) app.state.rev++;
    // The ticker has already painted the changing clock. Rebuilding the
    // queue, scores and controls (and saving unchanged room data) every
    // second takes work away from video playback on slower host devices.
    // Other progress broadcasts also carry guest/name changes and still
    // need a full render, so only the ticker opts out explicitly.
    if (!(opts && opts.playbackOnly)) {
      render();
      persistHost();
    }

    // Progress ticks would otherwise flood the channel once a second per guest.
    var quiet = opts && opts.quiet;
    var progress = opts && opts.progress;
    var now = Date.now();
    var cadence = app.cloudBudget >= 95 ? 10000 : 2500;
    if (quiet && now - lastBroadcast < cadence) {
      clearTimeout(broadcastPending);
      broadcastPending = setTimeout(function () {
        broadcastState({ quiet: true, progress: progress, playbackOnly: opts && opts.playbackOnly });
      }, cadence);
      return;
    }
    clearTimeout(broadcastPending);
    lastBroadcast = now;
    /* One snapshot per link rather than one for the room: what a guest in the
     * lobby may see is different from what a guest in the room may see, and
     * `broadcast` cannot tell them apart. When nobody is waiting this is the
     * same message sent the same number of times. */
    app.net.guests().forEach(function (link) { sendStateTo(link); });
  }

  function notice(text, kind, exceptId) {
    toast(text, kind);
    if (app.role !== "host" || !app.net) return;
    app.net.guests().forEach(function (link) {
      if (link.id === exceptId) return;
      link.send({ type: MSG.NOTICE, text: text, kind: kind });
    });
  }

  function persistHost() {
    if (app.role !== "host") return;
    save(STORE.host, {
      at: Date.now(),
      code: app.state.code,
      token: app.hostToken,
      roomSecret: app.net && app.net.roomSecret,
      aliases: app.net && app.net.aliases,
      queue: app.state.queue,
      now: app.state.now,
      rev: app.state.rev,
      config: app.state.config,
      scores: app.state.scores,
      roulette: app.state.roulette,
      approved: app.approved
    });
  }

  /* ================= GUEST ================= */

  function startGuest(code) {
    var saved = load(STORE.guest);
    var identity = saved && saved.code === code ? saved.connectionId : null;
    try { identity = sessionStorage.getItem("kn:guest:identity:" + code) || identity; } catch (e) { /* storage unavailable */ }
    app.role = "guest";
    app.guestSynced = false;
    app.guestEverConnected = false;
    app.joinPhase = "broker";
    app.joinDetail = "";
    app.joinFailure = "";
    app.joinFailCount = 0;
    app.state = R.createState(code);
    app.name = app.name || loadName() || "";

    var room = app.state;
    var net;
    var verifying = false;
    function currentRoom() { return app.role === "guest" && app.net === net; }
    net = KN.net.join(code, {
      state: function (s, detail) {
        if (app.role !== "guest" || (app.net !== net && app.state !== room)) return;
        app.connection = s;
        app.joinDetail = detail || "";
        if (s === "retrying") { app.joinFailure = detail || ""; app.joinFailCount = (app.joinFailCount || 0) + 1; }
        if (s === "connecting" && app.joinFailure === "relay-limited") app.joinFailure = "";
        if (s === "connected") app.joinFailCount = 0;
        if (s !== "connected") { app.guestSynced = false; verifying = false; }
        renderConnection(detail);
      },
      open: function () {
        if (!currentRoom()) return;
        persistGuest();
        app.net.send({ type: CMD.HELLO, name: app.name || "Guest" });
        app.net.send({ type: CMD.RESYNC });
      },
      message: function (data) {
        // Snapshots queued while the browser was asleep can precede the pong.
        if (currentRoom() && !(verifying && data && data.type === MSG.STATE)) onHostMessage(data);
      },
      progress: function (phase) { if (currentRoom()) { app.joinPhase = phase; renderConnection(); } },
      closed: function () { if (currentRoom()) { app.guestSynced = false; renderConnection(); } },
      checking: function (reason) {
        if (!currentRoom()) return;
        verifying = true;
        app.guestSynced = false;
        renderConnection();
        if (reason !== "connection interrupted" && navigator.onLine !== false && net.isOpen()) {
          net.send({ type: CMD.RESYNC });
        }
      },
      wake: function () {
        if (!currentRoom()) return;
        verifying = false;
        persistGuest();
      },
      handoff: function () {
        if (!currentRoom()) return;
        leave({ handoff: true });
        $("#resume-text").textContent = "Room " + code + " is open in another tab.";
      }
    }, { connectionId: identity, resume: !!(identity && saved && saved.code === code && saved.connectionId === identity) });
    app.net = net;

    persistGuest();
    if (KN.stats) KN.stats.startSession({ code: code, role: "guest" });
    showRoom();
  }

  function persistGuest() {
    if (app.role !== "guest" || !app.state || !app.net) return;
    save(STORE.guest, { at: Date.now(), code: app.state.code, connectionId: app.net.connectionId });
    try { sessionStorage.setItem("kn:guest:identity:" + app.state.code, app.net.connectionId); } catch (e) { /* storage unavailable */ }
  }

  function onHostMessage(data) {
    if (!data || !data.type) return;
    switch (data.type) {
      case MSG.REMOVED: offerUndo(data.sid); break;
      case MSG.WELCOME:
        app.clientId = data.clientId;
        break;
      case MSG.STATE: {
        // Snapshots are authoritative; an out-of-order straggler is dropped.
        if (app.guestSynced && app.state && data.rev < app.state.rev) return;
        if (data.you) app.clientId = data.you;
        app.state = data.state;
        app.guestSynced = !!(app.net && typeof app.net.isOpen === "function" &&
          app.net.isOpen() && navigator.onLine !== false);
        if (app.guestSynced) { app.guestEverConnected = true; app.joinFailure = ""; }
        // Refresh the resume window without writing storage on every progress
        // snapshot. The opaque identity preserves the host's prior approval.
        var saved = load(STORE.guest);
        if (!saved || Date.now() - saved.at > 60000) persistGuest();
        app.waiting = !!app.state.lobby;
        if (KN.sound) KN.sound.setEnabled(!app.state.config || app.state.config.sounds !== false);
        // A guest has no stage to put the score on, so it arrives as a toast —
        // once, on the snapshot that first carried it.
        var sc = app.state.lastScore;
        if (sc && sc.at !== app.lastScoreAt) {
          app.lastScoreAt = sc.at;
          toast(sc.name + " scored " + sc.score + " — " + sc.line, sc.score >= 95 ? "ok" : null);
          // Your own big score gets a little of the stage's party in your hand.
          if (sc.by === app.clientId && sc.score >= 95 && KN.fx) KN.fx.confetti(document.body, { count: 70, y: 0.3 });
          // The host is the one that scored it; this phone still keeps its own
          // half of the record when the song was this phone's.
          noteMyScore(sc, null);
        }
        render();
        break;
      }
      case MSG.NOTICE:
        if (data.rejectedAdd && pendingAdds[data.rejectedAdd]) {
          clearTimeout(pendingAdds[data.rejectedAdd]);
          delete pendingAdds[data.rejectedAdd];
          $$("#results .add-btn").forEach(updateSearchButton);
        }
        toast(data.text, data.kind);
        break;
      case MSG.WAIT:
        app.waiting = true;
        renderLobby();
        break;
      case MSG.BACKDROP:
        if (sendingBackdrop && sendingBackdrop.sender) sendingBackdrop.sender.receive(data);
        break;
      case MSG.BYE: {
        var why = {
          kicked: "You were removed from the room.",
          refused: "The host did not let you into the room."
        };
        toast(why[data.reason] || "The host closed the room.", "warn");
        leave();
        break;
      }
    }
  }

  /* ================= shared ================= */

  /** Host applies; guest asks. A guest stamps its request with the revision
   * its own mirror is on, so the host can tell a fresh request from one built
   * on a view that has since moved on. */
  function dispatch(cmd) {
    if (cmd.type === CMD.ADD && !cmd.byId) cmd.byId = app.role === "host" ? "host" : app.clientId;
    if (app.role === "host") { handle(cmd, app.name || "Host"); return true; }
    if (app.role === "guest" && guestReady()) {
      cmd.rev = app.state ? app.state.rev : 0;
      if (app.net.send(cmd) !== false) return true;
      app.guestSynced = false;
      if (app.net.retryNow) app.net.retryNow();
    }
    if (app.role === "guest") renderConnection(); else updateGuestReconnect();
    noteQuietBlock();
    return false;
  }

  /** The host, and anyone it has made a co-host, can run the room. */
  function canManage() {
    if (app.role === "host") return true;
    var s = app.state;
    return !!(s && s.cohosts && app.clientId && s.cohosts[app.clientId]);
  }

  function displayName() {
    return app.name || (app.role === "host" ? "Host" : "Guest");
  }

  function loadName() {
    try { return localStorage.getItem(STORE.name) || ""; } catch (e) { return ""; }
  }
  function saveName(n) {
    if (app.role === "guest") {
      if (!guestReady() || app.net.send({ type: CMD.NAME, name: n }) === false) {
        app.guestSynced = false;
        renderConnection();
        noteQuietBlock();
        if (app.net && app.net.retryNow) app.net.retryNow();
        return false;
      }
    }
    app.name = n;
    try { localStorage.setItem(STORE.name, n); } catch (e) { /* ignore */ }
    if (app.role === "host") { app.state.hostName = n; broadcastState({ progress: true }); }
    else if (app.role !== "guest") render();
    return true;
  }

  function leave(opts) {
    var net = app.net;
    if (app.role === "guest" && app.state) {
      try { sessionStorage.removeItem("kn:guest:identity:" + app.state.code); } catch (e) { /* storage unavailable */ }
    }
    if (windowStage) setWindowStage(false);
    setMiniPlayer(false);
    playerGeneration++;
    resetSearch();
    recentlyRemoved.clear();
    if ($("#undo-removal")) $("#undo-removal").remove();
    Object.keys(pendingAdds).forEach(function (id) { clearTimeout(pendingAdds[id]); });
    pendingAdds = Object.create(null);
    queueIndex = Object.create(null);
    lastQueue = "";
    closeLeaveConfirmation(false);
    if (app.role === "host") {
      forget(STORE.host);
      if (net) {
        net.broadcast({ type: MSG.BYE, reason: "closed" });
        // Give the goodbye a moment to leave the wire before tearing it down.
        setTimeout(function () { net.stop(); }, 200);
      }
    } else if (net) net.stop();
    if (app.player) destroyPlayer(app.player);
    clearInterval(ticker);
    clearTimeout(scoreTimer);
    clearSpinOffer();
    hideScore();
    hideUpNext();
    if (KN.stats) KN.stats.endSession();
    if (!opts || !opts.handoff) forget(STORE.guest);
    app.role = null;
    app.guestSynced = false;
    app.guestEverConnected = false;
    app.net = null;
    app.player = null;
    app.state = null;
    app.guestNames = {};
    app.cohosts = {};
    app.approved = {};
    app.waiting = false;
    app.upNextFor = null;
    app.lastScoreAt = 0;
    document.body.classList.remove("can-manage");
    stopSendingBackdrop();
    incomingBackdrop = null;
    backdrop.busy = "";
    updateBackdrop();
    updateGuestReconnect();
    location.hash = "#/";
    showHome();
    $("#host-btn").focus();
  }

  function closeLeaveConfirmation(restoreFocus) {
    $("#leave-room-confirm").hidden = true;
    if (restoreFocus !== false) $("#leave-btn").focus();
  }

  function setupLeaveConfirmation() {
    var confirmation = $("#leave-room-confirm");
    var cancel = $("#leave-room-cancel");
    var close = $("#leave-room-close");
    cancel.addEventListener("click", function () { closeLeaveConfirmation(); });
    close.addEventListener("click", function () { leave(); });
    confirmation.addEventListener("click", function (e) {
      if (e.target === confirmation) closeLeaveConfirmation();
    });
    confirmation.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      if (e.shiftKey && document.activeElement === cancel) { e.preventDefault(); close.focus(); }
      else if (!e.shiftKey && document.activeElement === close) { e.preventDefault(); cancel.focus(); }
    });
  }

  /* ---------------- screen: home ---------------- */

  function showLibrary() {
    $("#view-home").hidden = true;
    $("#view-room").hidden = true;
    $("#view-stats").hidden = true;
    $("#view-library").hidden = false;
    document.body.classList.remove("in-room", "is-host");
    mountInto("search-root", "search-slot-library");
    resetSearch();
    $("#q").value = "";
    suggest();
    syncSearchKeyboard();
    mountLibrary("library-slot-standalone");
  }

  /* ---------------- screen: statistics ----------------
   * A page about you, made only of things this browser already knew. It is
   * worth being handsome — a wall of numbers nobody looks at twice is a wall
   * of numbers that may as well not be collected — and worth being honest
   * about where it lives, which the banner at the top does in plain words.
   */

  function showStats() {
    $("#view-home").hidden = true;
    $("#view-room").hidden = true;
    $("#view-library").hidden = true;
    $("#view-stats").hidden = false;
    document.body.classList.remove("in-room", "is-host");
    renderStats();
  }

  function fmtSpan(ms) {
    var mins = Math.round(ms / 60000);
    if (!mins) return "—";
    if (mins < 60) return mins + "m";
    var hours = Math.floor(mins / 60);
    var rest = mins % 60;
    return rest ? hours + "h " + rest + "m" : hours + "h";
  }

  function fmtDate(at) {
    if (!at) return "";
    try { return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" }); }
    catch (e) { return ""; }
  }

  function statCard(label, value, sub, tone) {
    return el("div", { class: "stat" + (tone ? " stat-" + tone : "") }, [
      el("div", { class: "stat-value", text: value }),
      el("div", { class: "stat-label", text: label }),
      sub ? el("div", { class: "stat-sub", text: sub }) : null
    ]);
  }

  function renderStats() {
    if (!KN.stats) return;
    var empty = KN.stats.isEmpty();
    $("#stats-empty").hidden = !empty;
    $("#stats-body").hidden = empty;
    $("#stats-clear").hidden = empty;
    if (empty) return;

    var sum = KN.stats.summary();
    var cards = $("#stats-cards");
    cards.innerHTML = "";
    [
      statCard("Average score", String(sum.average || "—"), sum.songs + (sum.songs === 1 ? " song" : " songs"), "hero"),
      statCard("Best score", String(sum.best || "—"), sum.best > 100 ? "you broke the machine" : ""),
      statCard("Songs sung", String(sum.songs), sum.worst ? "lowest " + sum.worst : ""),
      statCard("Time at the microphone", fmtSpan(sum.singMs), ""),
      statCard("Karaoke sessions", String(sum.sessions), sum.hosted ? sum.hosted + " hosted" : "none hosted"),
      statCard("Time in rooms", fmtSpan(sum.roomMs), sum.firstAt ? "since " + fmtDate(sum.firstAt) : "")
    ].forEach(function (c) { cards.appendChild(c); });

    if (sum.bestSession) {
      cards.appendChild(statCard(
        "Best night",
        String(sum.bestSession.average),
        "room " + (sum.bestSession.code || "—") + " · " + sum.bestSession.songs + " songs · " + fmtDate(sum.bestSession.at)
      ));
    }

    var games = $("#stats-games");
    games.innerHTML = "";
    if (!sum.games.length) {
      games.appendChild(el("p", { class: "empty", text: "No games played yet. Try Song Roulette in a room." }));
    }
    var NAMES = { roulette: "Song Roulette" };
    sum.games.forEach(function (g) {
      games.appendChild(
        el("div", { class: "game-stat" }, [
          el("div", { class: "game-stat-head" }, [
            el("span", { class: "game-stat-ico" }, [KN.icon("dice")]),
            el("strong", { text: NAMES[g.game] || g.game })
          ]),
          el("div", { class: "game-stat-bar" }, [
            el("span", {
              class: "game-stat-fill",
              style: "width:" + (g.winrate === null ? 0 : g.winrate) + "%"
            })
          ]),
          el("div", { class: "game-stat-nums", text:
            (g.winrate === null ? "no decided rounds yet" : g.winrate + "% winrate") +
            " · " + g.played + " played · " + g.wins + "W " + g.losses + "L" })
        ])
      );
    });
    games.appendChild(el("p", {
      class: "side-note",
      text: "A round of Song Roulette is won by taking the night's top roulette score. The first round of an evening has nothing to beat, so it counts as neither."
    }));

    var list = $("#stats-sessions");
    list.innerHTML = "";
    KN.stats.sessions().slice(0, 20).forEach(function (n) {
      list.appendChild(
        el("li", { class: "row" }, [
          el("span", { class: "score-pill", text: String(n.average || "—") }),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: "Room " + (n.code || "—") + (n.role === "host" ? " · hosted" : "") }),
            el("div", { class: "row-sub", text:
              fmtDate(n.startedAt) + " · " + n.songs + (n.songs === 1 ? " song" : " songs") +
              " · " + fmtSpan(n.ms) + (n.best ? " · best " + n.best : "") })
          ]),
          n.open ? el("span", { class: "row-flag", text: "open" }) : null
        ])
      );
    });

    var songs = $("#stats-songs");
    songs.innerHTML = "";
    KN.stats.songs().slice(0, 25).forEach(function (row) {
      songs.appendChild(
        el("li", { class: "row" }, [
          el("span", { class: "score-pill", "data-band": R.scoreBand(row.score), text: String(row.score) }),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: row.title || "A song" }),
            el("div", { class: "row-sub", text: fmtDate(row.at) + (row.ms ? " · " + fmtSpan(row.ms) : "") })
          ])
        ])
      );
    });
  }

  function renderStatsTeaser() {
    var line = $("#stats-teaser");
    if (!line || !KN.stats) return;
    if (KN.stats.isEmpty()) { line.textContent = "Your scores, once you have some"; return; }
    var sum = KN.stats.summary();
    line.textContent =
      sum.songs + (sum.songs === 1 ? " song" : " songs") +
      " · avg " + sum.average +
      " · " + sum.sessions + (sum.sessions === 1 ? " session" : " sessions");
  }

  function showHome() {
    $("#view-home").hidden = false;
    $("#view-room").hidden = true;
    $("#view-library").hidden = true;
    $("#view-stats").hidden = true;
    document.body.classList.remove("in-room", "is-host");
    renderLibrary();
    renderStatsTeaser();
    $("#join-name").value = app.name || loadName() || "";

    // Offer to pick up wherever this browser left off — hosting outranks
    // guesting, since a host walking away ends everyone else's night.
    var host = load(STORE.host);
    var guest = load(STORE.guest);
    var box = $("#resume");

    if (host) {
      app.resume = { kind: "host", data: host };
      $("#resume-text").innerHTML =
        "You left a room open — <strong>" + host.code + "</strong>, " +
        host.queue.length + (host.queue.length === 1 ? " song" : " songs") + " waiting.";
      $("#resume-btn").textContent = "Reopen it";
    } else if (guest) {
      app.resume = { kind: "guest", data: guest };
      $("#resume-text").innerHTML = "You were in room <strong>" + guest.code + "</strong>.";
      $("#resume-btn").textContent = "Rejoin";
    } else {
      app.resume = null;
    }
    box.hidden = !app.resume;
  }

  /* ---------------- fullscreen ---------------- */

  /** The element the browser considers fullscreen, whatever it calls it. */
  function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  /* Minimize in place. Moving the YouTube iframe between containers
   * would restart it, so only the layout and the button change. */
  function setMiniPlayer(on) {
    document.body.classList.toggle("player-mini", on);
    var btn = $("#mini-btn");
    KN.setIcon(btn, on ? "restore" : "mini");
    btn.title = on ? "Restore player" : "Minimize player";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", String(on));
    queuePanelScroll();
  }

  /* Some mobile browsers support fullscreen video only, not an element
   * containing the player, room QR and controls. Fill the tab there. */
  var windowStage = false;
  function setWindowStage(on) {
    windowStage = on;
    document.body.classList.toggle("window-stage", on);
    syncFullscreen();
    $("#fs-btn").focus({ preventScroll: true });
  }

  function toggleFullscreen() {
    if (windowStage) { setWindowStage(false); return; }
    if (fsElement()) {
      if (document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      return;
    }
    var stage = $("#stage");
    var req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    var room = app.state;
    function fallback() {
      if (!fsElement() && app.role === "host" && app.state === room) setWindowStage(true);
    }
    if (!req) { fallback(); return; }
    try {
      var out = req.call(stage);
      if (out && out.catch) out.catch(fallback);
    } catch (err) { fallback(); }
  }

  /** Keeps the body flag and the button's icon honest about the current state. */
  function syncFullscreen() {
    var on = windowStage || fsElement() === $("#stage");
    document.body.classList.toggle("stage-fullscreen", on);
    var btn = $("#fs-btn");
    if (!btn) return;
    var controls = $("#stage-controls");
    var target = on ? $("#stage") : $("#stage-controls-home");
    var focused = controls.contains(document.activeElement) ? document.activeElement : null;
    if (controls.parentNode !== target) target.appendChild(controls);
    // The round toggles come after the controls in Tab order: they are the
    // way back to the controls, not the way to them.
    if (on) ["#fs-toggle-top", "#fs-toggle-bottom"].forEach(function (id) { target.appendChild($(id)); });
    KN.setIcon(btn, on ? "fullscreen-exit" : "fullscreen");
    btn.title = on ? "Exit fullscreen" : "Fullscreen";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", String(on));
    showStageControls();
    if (focused) focused.focus();
  }

  /* How long the fullscreen trays — the controls along the bottom and the
   * up-next row along the top — stay up once nobody is touching them, playing
   * or paused. Long enough to read the queue and reach a button with a TV
   * remote; after that the screen belongs to the song (or the background). */
  var STAGE_CONTROLS_HIDE_MS = 10000;
  var stageControlsTimer = null;
  var stageControlsStatus = null;
  var stageControlsPressed = false;
  var stageHidden = { top: false, bottom: false };
  /* Set once someone puts a tray away themselves, with the hide button or a
   * round toggle. From then until fullscreen ends, moving the mouse or pressing
   * a key no longer brings the trays back — only the toggles do. A screen
   * that someone has just cleared should stay clear. */
  var stageByHand = false;

  function stageTray(part) { return part === "top" ? $("#fs-queue") : $("#stage-controls"); }
  function stageToggle(part) { return part === "top" ? $("#fs-toggle-top") : $("#fs-toggle-bottom"); }
  function isStageToggle(node) { return !!(node && node.closest && node.closest(".fs-toggle")); }

  function stageFullscreenHost() {
    return document.body.classList.contains("stage-fullscreen") && app.role === "host" && !!app.state;
  }

  function setStagePartHidden(part, hidden) {
    var node = stageTray(part);
    stageHidden[part] = hidden;
    if (node) {
      // Focus inside a tray that is going away moves to that tray's toggle, so
      // the next remote press brings it straight back rather than landing
      // nowhere. Moved before `inert`, which would simply drop it.
      if (hidden && node.contains(document.activeElement)) {
        var toggle = stageToggle(part);
        if (toggle && !toggle.hidden) {
          try { toggle.focus({ preventScroll: true }); } catch (e) { toggle.focus(); }
        }
      }
      node.classList.toggle("stage-controls-hidden", hidden);
      node.inert = hidden;
      node.setAttribute("aria-hidden", String(hidden));
    }
    syncStageToggles();
  }

  function setStageControlsHidden(hidden) {
    setStagePartHidden("top", hidden);
    setStagePartHidden("bottom", hidden);
  }

  /** Point each round toggle the right way, and keep the top one just under
   *  the up-next row while that is showing. */
  function syncStageToggles() {
    var strip = $("#fs-queue");
    var top = $("#fs-toggle-top");
    var bottom = $("#fs-toggle-bottom");
    if (top) {
      // With nothing up next there is no row to bring back.
      var noStrip = !strip || strip.hidden;
      if (noStrip && document.activeElement === top && bottom) bottom.focus();
      top.hidden = noStrip;
    }
    [["top", top, "Up next"], ["bottom", bottom, "the controls"]].forEach(function (t) {
      var node = t[1];
      if (!node) return;
      var shown = !stageHidden[t[0]];
      var label = (shown ? "Hide " : "Show ") + t[2];
      node.title = label;
      node.setAttribute("aria-label", label);
      node.setAttribute("aria-expanded", String(shown));
      node.classList.toggle("open", shown);
      KN.setIcon(node, (t[0] === "top") === shown ? "chevron-up" : "chevron-down");
    });
    var stage = $("#stage");
    if (stage && strip) {
      stage.style.setProperty("--fs-queue-h", strip.hidden ? "0px" : strip.offsetHeight + "px");
    }
  }

  /** Start (or restart) the countdown that puts away whatever tray is up. */
  function armStageTimer() {
    clearTimeout(stageControlsTimer);
    stageControlsTimer = null;
    if (!stageFullscreenHost() || (stageHidden.top && stageHidden.bottom)) return;
    stageControlsTimer = setTimeout(function () {
      stageControlsTimer = null;
      // A slider mid-drag is not idle; letting go starts the count again.
      if (stageControlsPressed || !stageFullscreenHost()) return;
      setStageControlsHidden(true);
    }, STAGE_CONTROLS_HIDE_MS);
  }

  /** Something happened on the screen: bring the trays back (unless they were
   *  put away by hand) and start counting again. Outside fullscreen the
   *  controls sit below the video and are simply always there. */
  function showStageControls() {
    if (!stageFullscreenHost()) {
      clearTimeout(stageControlsTimer);
      stageControlsTimer = null;
      stageByHand = false;
      setStageControlsHidden(false);
      return;
    }
    if (!stageByHand) setStageControlsHidden(false);
    armStageTimer();
  }

  /** A round toggle: show its tray if it is hidden, put it away if not. */
  function toggleStagePart(part) {
    if (stageHidden[part]) {
      setStagePartHidden(part, false);
    } else {
      stageByHand = true;
      setStagePartHidden(part, true);
    }
    armStageTimer();
  }

  /** The hide button: both trays away now, and kept away until a toggle. */
  function hideStageControlsByHand() {
    stageByHand = true;
    clearTimeout(stageControlsTimer);
    stageControlsTimer = null;
    setStageControlsHidden(true);
  }

  function syncStageControls() {
    var transport = $("#transport");
    var target = app.role === "host" ? $("#stage-transport-slot") : $("#transport-home");
    if (transport.parentNode !== target) target.appendChild(transport);
    var status = app.role === "host" && app.state ? app.state.player.status : null;
    if (status !== stageControlsStatus) {
      stageControlsStatus = status;
      showStageControls();
    }
  }

  function setupStageControls() {
    var stage = $("#stage");
    /* Activity anywhere on the screen counts — except on the round toggles,
     * which say exactly which tray they mean and must not have the other one
     * brought back underneath them. */
    function activity(e) { if (!isStageToggle(e.target)) showStageControls(); }
    ["pointerenter", "pointermove", "click", "keydown", "focusin"].forEach(function (name) {
      stage.addEventListener(name, activity);
    });
    stage.addEventListener("pointerdown", function (e) {
      if (isStageToggle(e.target)) return;
      stageControlsPressed = true;
      showStageControls();
    });
    global.addEventListener("pointerup", function () {
      if (!stageControlsPressed) return;
      stageControlsPressed = false;
      showStageControls();
    });
    global.addEventListener("pointercancel", function () { stageControlsPressed = false; showStageControls(); });
    // A remote's first press on a fullscreen screen brings the controls back
    // before deciding where focus goes, so the press lands on something.
    if (KN.dpad) KN.dpad.onBeforeMove(function () {
      if (!document.body.classList.contains("stage-fullscreen")) return;
      showStageControls();
    });
    // Cross-origin iframe events do not bubble. Player pause/play events still
    // update the overlay; entering the iframe by click also reveals it.
    global.addEventListener("blur", function () {
      if (stage.contains(document.activeElement)) showStageControls();
    });
    $("#fs-toggle-top").addEventListener("click", function () { toggleStagePart("top"); });
    $("#fs-toggle-bottom").addEventListener("click", function () { toggleStagePart("bottom"); });
    $("#hide-controls-btn").addEventListener("click", hideStageControlsByHand);
    if (global.ResizeObserver) new global.ResizeObserver(syncStageToggles).observe($("#fs-queue"));
    syncStageToggles();
  }

  /* ---------------- screen: room ---------------- */

  function showRoom() {
    $("#view-home").hidden = true;
    $("#view-library").hidden = true;
    $("#view-stats").hidden = true;
    $("#view-room").hidden = false;
    document.body.classList.add("in-room");
    document.body.classList.toggle("is-host", app.role === "host");
    $("#room-code").textContent = app.state.code;
    $("#room-code-2").textContent = app.state.code;
    $("#room-code-3").textContent = app.state.code;
    $("#room-code-4").textContent = app.state.code;
    $("#name-input").value = app.name;
    renderShare();
    // Put search back in the room after visiting the standalone library.
    // The idle stage needs the right keyboard before the first tap.
    mountInto("search-root", "search-slot-room");
    resetSearch();
    $("#q").value = "";
    switchTab("queue");
    render();
    global.scrollTo(0, 0);
  }

  function joinUrl() {
    return location.origin + location.pathname + "#/r/" + app.state.code;
  }

  function renderShare() {
    $("#share-url").textContent = joinUrl().replace(/^https?:\/\//, "");
    var url = joinUrl();
    var ok = true;

    /* The corner code on a fullscreen stage should be the smallest thing a
     * camera can still lock onto, and "smallest" depends entirely on how far
     * away the screen is — which the page can only guess at from its width. A
     * phone held at arm's length reads 2 pixels per module happily; a TV
     * across a living room needs the extra ones. */
    var opts = [
      ["#qr", { px: 260 }],
      ["#qr-rail", { px: Math.min(280, Math.max(112, global.innerWidth * 0.105)) }],
      ["#qr-fs", { scale: fsModuleScale() }]
    ];
    opts.forEach(function (pair) {
      var canvas = $(pair[0]);
      if (!canvas) return;
      try {
        var o = { ecc: "M", dark: "#0b0b12", light: "#ffffff", quiet: 3 };
        Object.keys(pair[1]).forEach(function (k) { o[k] = pair[1][k]; });
        QR.draw(canvas, url, o);
        canvas.hidden = false;
      } catch (e) {
        canvas.hidden = true;
        ok = false;
      }
    });
    $("#qr-fallback").hidden = ok;

    // The rail is the host's always-visible copy; a guest already has the room.
    var rail = $("#invite-rail");
    rail.hidden = app.role !== "host";
    syncRailToggle();
  }

  function syncRailToggle() {
    var btn = $("#rail-toggle");
    $("#invite-rail").classList.toggle("collapsed", !app.railOpen);
    btn.setAttribute("aria-expanded", String(app.railOpen));
    btn.title = app.railOpen ? "Hide invite code" : "Show invite code";
    btn.setAttribute("aria-label", btn.title);
  }

  /** Device-independent pixels per QR module for the fullscreen corner code. */
  function fsModuleScale() {
    var w = global.innerWidth || 1280;
    if (global.innerHeight < 500 || w < 760) return 2;    // a phone, held at arm's length
    if (w < 1400) return 3;   // a laptop across a table
    if (w < 2000) return 4;   // a monitor or a small television
    return 5;                 // a big screen, read from the far sofa
  }

  function renderConnection(detail) {
    var badge = $("#conn");
    if (!badge) return;
    // A host with no broker left is still hosting, but nobody new can find it
    // — and that is exactly the moment worth showing. Before the first one
    // answers there is nothing to have lost yet, so that reads as connecting.
    if (app.role === "host" && app.net) {
      var listed = app.net.onlineBrokers() > 0;
      if (listed) app.hostWasListed = true;
      app.connection = listed ? "hosting" : (app.hostWasListed ? "unlisted" : "connecting");
    }
    var map = {
      connected: ["ok", "connected"],
      connecting: ["warn", "connecting…"],
      waiting: ["warn", "waiting for the host…"],
      retrying: ["warn", "reconnecting…"],
      stopped: ["bad", "left"],
      hosting: ["ok", "hosting"],
      unlisted: ["warn", "hosting · invites reconnecting…"]
    };
    // An open data channel alone is not enough: wait for a fresh snapshot.
    // A guest who was already in the room is reconnecting, not joining.
    var displayState = app.connection;
    if (app.role === "guest" && !guestReady() &&
        (displayState === "connected" || displayState === "connecting" || displayState === "retrying")) {
      displayState = app.guestEverConnected ? "retrying" : "connecting";
    }
    var e = map[displayState] || ["bad", displayState];
    badge.className = "conn conn-" + e[0];
    badge.textContent = e[1];
    badge.title = detail ? "via " + detail : "";
    updateGuestReconnect();
    // Retry is not offered while a brief reconnect is still sorting itself out.
    $("#retry-btn").hidden = app.role !== "guest" || displayState === "connected" || reconnectQuiet() || app.joinDetail === "relay-limited";
  }

  function guestReady() {
    return app.role === "guest" && navigator.onLine !== false && !!app.net &&
      typeof app.net.isOpen === "function" && app.net.isOpen() && app.guestSynced;
  }

  var focusBeforeReconnect = null;
  var guestSyncTimer = null;
  /* The overlay offers "Retry now" only once the join is clearly stuck. The connection retries on its own, so showing a Retry
   * button the instant a guest presses Join reads as "it already failed".
   * Stuck = offline, a few failed attempts in a row, or no luck for a while. */
  var RECONNECT_ACTIONS_AFTER_MS = 5000;
  var RECONNECT_ACTIONS_AFTER_FAILURES = 3;
  /* A guest who was already in the room and just came back (from another app,
   * a locked screen, a Wi-Fi blip) is usually synced again in well under a
   * second. A full-screen "Reconnecting" dialog for that reads as "it broke",
   * so for the first few seconds the room stays on screen and the header badge
   * says "reconnecting…". Room actions are still refused until a fresh
   * snapshot lands; the dialog only appears if that takes longer, or at once
   * when the device is offline. A first join always shows the dialog. */
  var RECONNECT_QUIET_MS = 5000;
  var blockedSince = 0;          // when this guest last stopped being ready
  var reconnectActionsTimer = null;
  var quietTimer = null;
  var quietToastAt = 0;
  function reconnectNeedsAction() {
    return navigator.onLine === false ||
      (app.joinFailCount || 0) >= RECONNECT_ACTIONS_AFTER_FAILURES ||
      (blockedSince > 0 && Date.now() - blockedSince >= RECONNECT_ACTIONS_AFTER_MS);
  }
  function reconnectQuiet() {
    var overlay = $("#guest-reconnect");
    return app.role === "guest" && app.guestEverConnected && navigator.onLine !== false &&
      blockedSince > 0 && Date.now() - blockedSince < RECONNECT_QUIET_MS &&
      !!overlay && overlay.hidden;   // once the dialog is up, it stays until ready
  }
  /** An action refused during the quiet window still deserves an answer. */
  function noteQuietBlock() {
    if (!reconnectQuiet() || Date.now() - quietToastAt < 2500) return;
    quietToastAt = Date.now();
    toast("Reconnecting to the room… try that again in a moment.", "warn");
  }
  function focusReconnect() {
    var retry = $("#guest-retry");
    if (retry && retry.getClientRects().length) retry.focus();
    else $("#guest-reconnect .modal").focus();
  }
  function cancelPendingSearch() {
    if (!app.searchBusy && !app.searchSweep) return;
    resetSearch();
    var status = $("#search-status");
    if (status) status.textContent = "Search stopped. Please try again.";
  }

  function updateGuestReconnect() {
    var overlay = $("#guest-reconnect");
    var room = $("#view-room");
    if (!overlay || !room) return;
    var blocked = app.role === "guest" && !guestReady();
    if (!blocked) {
      blockedSince = 0;
      clearTimeout(quietTimer); quietTimer = null;
      clearTimeout(reconnectActionsTimer); reconnectActionsTimer = null;
    } else if (!blockedSince) {
      blockedSince = Date.now();
      // A search started before the drop must not add a song after it.
      cancelPendingSearch();
      clearTimeout(quietTimer);
      quietTimer = setTimeout(function () { quietTimer = null; renderConnection(); }, RECONNECT_QUIET_MS + 50);
      clearTimeout(reconnectActionsTimer);
      reconnectActionsTimer = setTimeout(updateGuestReconnect, RECONNECT_ACTIONS_AFTER_MS + 50);
    }
    var showOverlay = blocked && !reconnectQuiet();
    var title = $("#guest-reconnect-title");
    var message = $("#guest-reconnect-text");
    if (blocked) {
      title.textContent = app.guestEverConnected ? "Reconnecting to the room" : "Joining the room";
      var phases = {
        cloud: "Connecting to your room…",
        broker: "Connecting to the room service. Keep this page open; we’ll continue automatically.",
        host: "Looking for the host. Keep the host’s room page open.",
        peer: "Connecting your device to the host. The host will receive your approval request when this connection is ready.",
        relay: "Preparing a secure connection between your device and the host…",
        sync: "Connected to the host. Loading the room…"
      };
      var failures = {
        "cloud-offline": "The room service is unavailable. Trying the backup connection…",
        "broker-unavailable": "The room service did not respond. Trying another connection automatically.",
        "no-host": "The host could not be found yet. Check the room code and keep the host’s room page open.",
        "host-unreachable": "The host did not answer yet. Keep its room page open; we’re trying again automatically.",
        "peer-timeout": "The host answered, but the connection between the networks did not finish. Trying again automatically.",
        "ice-failed": "The network could not connect the devices. Trying again automatically.",
        "relay-limited": "Too many connection requests from this network. Keep this page open. We’ll retry automatically in about a minute.",
        "relay-unavailable": "The connection service is temporarily unavailable. Trying again automatically."
      };
      message.textContent = navigator.onLine === false ? "Your device is offline. Room controls will return after you reconnect." :
        (app.connection === "retrying" && failures[app.joinDetail]) || phases[app.joinPhase] || "Checking the connection to the host…";
      var help = $("#guest-connection-help");
      help.textContent = failures[app.joinFailure] || "";
      help.hidden = !help.textContent || app.connection === "retrying";
    }
    if (blocked) {
      var retryButton = $("#guest-retry");
      var showRetry = reconnectNeedsAction() && app.joinDetail !== "relay-limited";
      var revealing = retryButton.hidden && showRetry;
      retryButton.hidden = !showRetry;
      $("#guest-reconnect .modal").classList.toggle("is-offline", navigator.onLine === false);
      // Move focus onto Retry when it appears, but only if focus was on the
      // dialog itself — never yank it from somewhere the guest put it.
      if (revealing && !overlay.hidden && document.activeElement === $("#guest-reconnect .modal")) $("#guest-retry").focus();
    }
    // Re-request the snapshot if an open channel has not finished the join.
    // These are handshake messages, never queued room actions.
    if (blocked && navigator.onLine !== false && app.net && app.net.isOpen && app.net.isOpen()) {
      if (!guestSyncTimer) guestSyncTimer = setInterval(function () {
        if (app.role !== "guest" || guestReady() || !app.net || !app.net.isOpen()) return;
        app.net.send({type:CMD.HELLO, name:app.name || "Guest"});
        app.net.send({type:CMD.RESYNC});
      }, 3000);
    } else { clearInterval(guestSyncTimer); guestSyncTimer = null; }
    if (showOverlay && overlay.hidden) {
      focusBeforeReconnect = document.activeElement;
      room.setAttribute("inert", "");
      overlay.hidden = false;
      focusReconnect();
      room.setAttribute("aria-hidden", "true");
    } else if (!showOverlay && !overlay.hidden) {
      var restore = overlay.contains(document.activeElement);
      overlay.hidden = true;
      $("#guest-retry").hidden = true;
      room.removeAttribute("inert");
      room.removeAttribute("aria-hidden");
      if (restore && app.role === "guest") {
        var target = focusBeforeReconnect;
        if (!target || !document.contains(target) || !target.getClientRects().length) {
          target = $(".tab[aria-selected='true']");
        }
        if (target) target.focus();
      }
      focusBeforeReconnect = null;
    }
  }

  function render() {
    if (!app.state) return;
    var manage = canManage();
    document.body.classList.toggle("can-manage", manage);

    renderConnection();
    renderLobby();
    renderSpinOffer();
    renderNow();
    renderQueue();
    renderProgress();
    renderSingers();
    renderScores();
    renderGames();
    renderConfig();
    syncStageControls();

    updateBackdrop();

    var s = app.state;
    $("#guest-count").textContent = String(s.guests.length);
    $("#vol").value = s.player.volume;
    paintRange($("#vol"));
    // One volume, not two: with the device's in charge the slider goes away.
    document.body.classList.toggle("device-volume", deviceVolume());
    KN.setIcon($("#mute-btn"), s.player.muted ? "volume-off" : "volume-on");
    $("#mute-btn").setAttribute("aria-pressed", String(s.player.muted));
    KN.setIcon($("#play-btn"), s.player.status === "playing" ? "pause" : "play");
    $("#play-btn").setAttribute("aria-label", s.player.status === "playing" ? "Pause" : "Play");
    if (app.role === "host") $("#broker-count").textContent = String(app.net ? app.net.onlineBrokers() : 0);
  }

  function renderNow() {
    var s = app.state;
    var box = $("#now");
    var idle = $("#stage-idle");
    box.innerHTML = "";

    if (idle) idle.hidden = !(app.role === "host" && !s.now && !app.playerError);
    $("#fs-title").textContent = s.now ? s.now.title : "";
    box.hidden = app.role === "host" && !s.now;

    if (!s.now) {
      if (app.role === "guest") {
        box.appendChild(el("div", { class: "now-card now-idle" }, [
          KN.icon("wave"),
          el("div", { class: "now-meta" }, [
            el("strong", { text: "Nothing playing" }),
            el("div", { class: "now-artist", text: "Add a song to start." })
          ])
        ]));
      }
      return;
    }

    var song = s.now;

    /* A roulette card sitting in `now` is the room stopping to spin, not a
     * song: there is nothing to save to a library and nothing to file into a
     * playlist, and offering both would be two buttons that do nothing. */
    if (KN.games.isGameCard(song)) {
      box.appendChild(
        el("div", { class: "now-card" }, [
          el("span", { class: "row-gameicon now-gameicon" }, [KN.icon("dice")]),
          el("div", { class: "now-meta" }, [
            el("div", { class: "now-title", text: "Song Roulette" }),
            el("div", { class: "now-artist", text: "spinning for a singer and a song" })
          ])
        ])
      );
      return;
    }

    /* The song you are listening to is exactly when you decide you want to
     * keep it, and until now that meant finding it in search again. */
    var saved = LIB.hasSong(song.id);
    var star = el("button", {
      class: "icon-btn star" + (saved ? " on" : ""),
      title: saved ? "Saved to your library" : "Save to your library",
      "aria-label": "Save to your library",
      "aria-pressed": saved ? "true" : "false",
      onclick: function () {
        var on = LIB.toggleSong(song);
        toast(on ? "Saved “" + song.title + "”" : "Removed from saved");
        renderLibrary();
        renderNow();
      }
    }, [KN.icon(saved ? "star-filled" : "star")]);

    box.appendChild(
      el("div", { class: "now-card" }, [
        thumb("now-thumb", song.thumb),
        el("div", { class: "now-meta" }, [
          el("div", { class: "now-title", text: song.title }),
          el("div", { class: "now-artist", text: song.author || "—" }),
          el("div", { class: "now-by", text: "queued by " + song.addedBy })
        ]),
        el("div", { class: "now-actions" }, [
          star,
          btn("plus", "Add to a playlist", function () { openPicker(song); })
        ])
      ])
    );
  }

  /* ---------------- the lobby ----------------
   * On a guest: am I still outside? On the host: who is knocking? */

  function renderLobby() {
    var s = app.state;
    var stuck = app.role === "guest" && !!(app.waiting || (s && s.lobby));
    var banner = $("#lobby-wait");
    if (banner) banner.hidden = !stuck;
    document.body.classList.toggle("in-lobby", stuck);

    var pending = (s && s.pending) || [];
    var fullscreenPending = $("#fs-pending");
    var fullscreenList = $("#fs-pending-list");
    if (fullscreenPending && fullscreenList) {
      var connecting = app.role === "host" && app.net && app.net.connectingGuests ? app.net.connectingGuests().length : 0;
      var unlisted = app.role === "host" && app.net && app.net.onlineBrokers() === 0;
      var connectionStatus = $("#fs-connection-status");
      connectionStatus.hidden = !connecting && !unlisted && !app.hostJoinError;
      connectionStatus.textContent = unlisted ? "Room service unavailable. New guests cannot reach this host yet. Reconnecting automatically…" :
        connecting ? connecting + (connecting === 1 ? " guest is connecting…" : " guests are connecting…") : app.hostJoinError;
      var focused = document.activeElement;
      var hadFocus = fullscreenPending.contains(focused);
      var focusedId = hadFocus && focused.getAttribute("data-guest-id");
      var focusedAction = hadFocus && focused.getAttribute("data-action");
      fullscreenPending.hidden = app.role !== "host" || (!pending.length && !connecting && !unlisted && !app.hostJoinError);
      fullscreenList.innerHTML = "";
      if (app.role === "host") pending.forEach(function (g) {
        fullscreenList.appendChild(el("li", {}, [
          el("strong", { text: g.name }),
          el("div", { class: "fs-pending-actions" }, [
            el("button", { class: "btn btn-primary", type: "button", text: "Allow",
              "aria-label": "Let " + g.name + " in",
              "data-guest-id": g.id, "data-action": "allow",
              onclick: function () { dispatch({ type: CMD.APPROVE, id: g.id, ok: true }); } }),
            el("button", { class: "btn btn-ghost", type: "button", text: "Decline",
              "aria-label": "Refuse " + g.name,
              "data-guest-id": g.id, "data-action": "decline",
              onclick: function () { dispatch({ type: CMD.APPROVE, id: g.id, ok: false }); } })
          ])
        ]));
      });
      if (hadFocus) {
        var buttons = Array.prototype.slice.call(fullscreenList.querySelectorAll("button"));
        var same = buttons.find(function (b) {
          return b.getAttribute("data-guest-id") === focusedId && b.getAttribute("data-action") === focusedAction;
        });
        var focusTarget = same || buttons[0] || $("#fs-btn");
        if (focusTarget && focusTarget.id === "fs-btn") {
          showStageControls();
          // Put away by hand, the controls stay put away: use their toggle.
          if (stageHidden.bottom) focusTarget = $("#fs-toggle-bottom");
        }
        if (focusTarget) focusTarget.focus();
      }
    }
    var badge = $("#pending-count");
    if (badge) {
      badge.hidden = !pending.length || !canManage();
      badge.textContent = String(pending.length);
    }

    var box = $("#lobby");
    var list = $("#pending");
    if (!box || !list) return;
    box.hidden = !pending.length || !canManage();
    list.innerHTML = "";
    pending.forEach(function (g) {
      list.appendChild(
        el("li", { class: "row row-pending" }, [
          el("span", { class: "singer-dot singer-dot-wait" }),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: g.name }),
            el("div", { class: "row-sub", text: "asking to join" })
          ]),
          el("div", { class: "row-actions" }, [
            btn("check", "Let " + g.name + " in", function () {
              dispatch({ type: CMD.APPROVE, id: g.id, ok: true });
            }, "on"),
            btn("close", "Refuse " + g.name, function () {
              dispatch({ type: CMD.APPROVE, id: g.id, ok: false });
            })
          ])
        ])
      );
    });
  }

  /* ---------------- games ---------------- */

  /* ---------------- Song Roulette, in the Games tab ----------------
   * The tab is a menu of compact tiles, so it stays readable however many
   * games end up in it. The roulette itself opens from its tile, and *where*
   * it opens is the whole point: an overlay on a phone, where a sheet is the
   * native shape for "this now, please", and inline in the side column on a
   * wide screen, where the panel sits beside the player rather than over it.
   * A modal on a host screen would black out the one thing the room is
   * watching to ask whether it should queue a game.
   */
  var PHONE = "(max-width: 720px)";

  function onPhone() {
    return !!(global.matchMedia && global.matchMedia(PHONE).matches);
  }

  function rouletteOpen() {
    return !$("#roulette-root").hidden;
  }

  function openRoulette() {
    var root = $("#roulette-root");
    if (onPhone()) {
      mountInto("roulette-root", "roulette-slot-modal");
      $("#roulette-modal").hidden = false;
    } else {
      mountInto("roulette-root", "roulette-slot-inline");
      $("#roulette-modal").hidden = true;
    }
    root.hidden = false;
    $("#roulette-open").setAttribute("aria-expanded", "true");
    renderGames();
  }

  function closeRoulette() {
    $("#roulette-modal").hidden = true;
    $("#roulette-root").hidden = true;
    $("#roulette-open").setAttribute("aria-expanded", "false");
  }

  function toggleRoulette() {
    if (rouletteOpen() && (!onPhone() || !$("#roulette-modal").hidden)) closeRoulette();
    else openRoulette();
  }

  function renderGames() {
    var s = app.state;
    if (!s) return;
    var G = KN.games;
    var rl = s.roulette || G.createRoulette();
    var pool = rl.pool || [];

    /* Two counts, one number: the tab badge is for someone looking at another
     * tab, the tile's is for someone already here. */
    [$("#games-count"), $("#roulette-tile-count")].forEach(function (badge) {
      if (!badge) return;
      badge.hidden = !pool.length;
      badge.textContent = String(pool.length);
    });

    var short = Math.max(0, G.MIN_POOL - pool.length);
    var sub = $("#roulette-tile-sub");
    if (sub) {
      sub.textContent = !pool.length
        ? "The wheel picks who sings and what"
        : short
          ? pool.length + " in the pot · " + short + " more to go"
          : pool.length + " in the pot · ready to spin";
    }

    var host = $("#cfg-roulette-host");
    if (host) {
      host.checked = rl.includeHost !== false;
      host.disabled = !canManage();
    }
    var keep = $("#cfg-roulette-keep");
    if (keep) {
      keep.checked = !!rl.keepPicked;
      keep.disabled = !canManage();
    }

    // Nothing below this point is on screen unless the roulette is open.
    if (!rouletteOpen()) return;

    var list = $("#roulette-pool");
    if (!list) return;
    list.innerHTML = "";
    if (!pool.length) {
      list.appendChild(el("li", { class: "empty", text: "The pot is empty. Add songs from Search — the ＋ on a result offers the roulette." }));
    }
    pool.forEach(function (e) {
      list.appendChild(
        el("li", { class: "row" }, [
          thumb("row-thumb", e.thumb),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: e.title }),
            el("div", { class: "row-sub", text: "added by " + e.addedBy })
          ]),
          el("div", { class: "row-actions" }, [
            btn("close", "Take it out of the pot", function () {
              dispatch({ type: CMD.GAME_REMOVE, rid: e.rid });
            })
          ])
        ])
      );
    });

    var hint = $("#roulette-hint");
    if (hint) {
      hint.textContent = short
        ? short + " more " + (short === 1 ? "song" : "songs") + " and this can go in the queue."
        : pool.length + " in the pot · " +
          (rl.keepPicked
            ? "songs stay in, so it runs until you stop it"
            : pool.length + " " + (pool.length === 1 ? "round" : "rounds") + " before it runs dry") +
          (rl.rounds ? " · " + rl.rounds + " played" : "");
    }

    var go = $("#roulette-queue");
    if (go) {
      go.disabled = !G.canSpin(rl) || !canManage();
      go.title = canManage()
        ? (G.canSpin(rl) ? "" : "Needs at least " + G.MIN_POOL + " songs")
        : "Only the host and co-hosts can start a round";
    }
    var wipe = $("#roulette-clear");
    if (wipe) wipe.hidden = !canManage() || !pool.length;
  }

  /* ---------------- singers ---------------- */

  function renderSingers() {
    var s = app.state;
    var list = $("#singers");
    if (!list) return;
    list.innerHTML = "";

    var me = app.role === "host" ? "host" : app.clientId;
    var rows = [{ id: "host", name: s.hostName || "Host", role: "host" }].concat(
      (s.guests || []).map(function (g) {
        return { id: g.id, name: g.name, role: g.cohost ? "cohost" : "guest" };
      })
    );

    rows.forEach(function (g) {
      var actions = [];
      // The room's owner is not a role anyone can hand back — there would be
      // nobody left holding the player.
      if (app.role === "host" && g.role !== "host") {
        actions.push(btn(g.role === "cohost" ? "star-filled" : "star",
          g.role === "cohost" ? "Remove co-host" : "Make co-host",
          function () { dispatch({ type: CMD.ROLE, id: g.id, cohost: g.role !== "cohost" }); },
          g.role === "cohost" ? "on" : null));
      }
      if (canManage() && g.role !== "host" && g.id !== me) {
        actions.push(btn("close", "Remove from the room", function () {
          if (confirm("Remove " + g.name + " from the room?")) dispatch({ type: CMD.KICK, id: g.id });
        }));
      }

      list.appendChild(
        el("li", { class: "row singer" }, [
          el("span", { class: "singer-dot" + (g.role === "guest" ? "" : " singer-dot-lead") }),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: g.name + (g.id === me ? " (you)" : "") }),
            el("div", { class: "row-sub", text: g.role === "host" ? "Host" : g.role === "cohost" ? "Co-host" : "Singer" })
          ]),
          el("div", { class: "row-actions" }, actions)
        ])
      );
    });
  }

  /* ---------------- scores ---------------- */

  function renderScores() {
    var board = $("#board");
    if (!board) { paintScores(); return; }
    withClimb(board, paintScores);
  }

  function paintScores() {
    var s = app.state;
    var on = !!(s.config && s.config.leaderboard);
    var tab = $(".tab-scores");
    if (tab) tab.hidden = !on;
    if (!on && app.tab === "scores") switchTab("queue");

    var board = $("#board");
    var log = $("#score-log");
    if (!board || !log) return;

    board.innerHTML = "";
    log.innerHTML = "";
    if (!on) return;

    var table = R.standings(s);
    if (!table.length) {
      board.appendChild(el("li", { class: "empty", text: "No scores yet. Finish a song to get one." }));
    }
    table.forEach(function (row, i) {
      var node = el("li", { class: "board-row" + (i === 0 ? " board-lead" : "") }, [
        el("span", { class: "board-rank", text: String(i + 1) }),
        el("div", { class: "board-meta" }, [
          el("div", { class: "board-name", text: row.name }),
          el("div", { class: "board-sub", text: row.songs + (row.songs === 1 ? " song" : " songs") + " · avg " + row.average })
        ]),
        el("span", { class: "board-score", text: String(row.best) })
      ]);
      // Keyed so the same climb animation that runs on the stage runs here.
      node.setAttribute("data-key", row.name);
      board.appendChild(node);
    });

    (s.scores || []).slice(0, 12).forEach(function (e) {
      log.appendChild(
        el("li", { class: "row score-row" }, [
          el("span", { class: "score-pill", "data-band": e.band, text: String(e.score) }),
          el("div", { class: "row-meta" }, [
            el("div", { class: "row-title", text: e.name }),
            el("div", { class: "row-sub", text: e.title })
          ])
        ])
      );
    });
  }

  /* ---------------- configuration ---------------- */

  /** Is the device's own volume the only one? (See `deviceVolume` in room.js.) */
  function deviceVolume() {
    return !(app.state && app.state.config && app.state.config.deviceVolume === false);
  }

  /** What the player should be set to: everything, or the room's slider. */
  function playerVolume() {
    return deviceVolume() ? 100 : app.state.player.volume;
  }

  var CFG_FIELDS = {
    "cfg-scoring": "scoring",
    "cfg-leaderboard": "leaderboard",
    "cfg-maxrun": "maxRun",
    "cfg-approval": "joinApproval",
    "cfg-sounds": "sounds",
    "cfg-karaoke": "karaokeOnly",
    "cfg-device-volume": "deviceVolume"
  };

  function renderConfig() {
    var c = (app.state && app.state.config) || R.defaultConfig();
    var manage = canManage();
    Object.keys(CFG_FIELDS).forEach(function (id) {
      var box = $("#" + id);
      if (!box) return;
      box.checked = !!c[CFG_FIELDS[id]];
      box.disabled = !manage;
    });
    if (!manage && app.tab === "config") switchTab("queue");
  }

  function pushConfig() {
    var c = {};
    Object.keys(CFG_FIELDS).forEach(function (id) {
      var box = $("#" + id);
      c[CFG_FIELDS[id]] = !!(box && box.checked);
    });
    dispatch({ type: CMD.CONFIG, config: c });
  }

  function renderProgress() {
    var s = app.state;
    if (!s) return;
    var d = s.player.duration || (s.now && s.now.duration) || 0;
    var t = Math.min(s.player.time, d || s.player.time);
    $("#t-now").textContent = R.fmtTime(t);
    $("#t-end").textContent = d ? R.fmtTime(d) : "--:--";
    var bar = $("#seek");
    if (document.activeElement !== bar) {
      bar.max = String(Math.max(1, Math.round(d)));
      bar.value = String(Math.round(t));
    }
    bar.disabled = !d;
    paintRange(bar);
  }

  function paintRange(bar) {
    bar.style.setProperty("--played", (Number(bar.value) / Number(bar.max) * 100) + "%");
  }

  /* Rebuilding a list throws away whatever had focus in it. With a mouse that
   * is invisible; with a TV remote it sends the next arrow press back to the
   * start of the page. Remember the row (by song) and the button (by its
   * label), rebuild, then put focus back on the same button of the same song. */
  function keepFocus(container, rebuild) {
    var focused = document.activeElement;
    var inside = !!(container && focused && focused !== container && container.contains(focused));
    var row = inside ? focused.closest("[data-sid]") : null;
    var sid = row && row.getAttribute("data-sid");
    var label = inside ? focused.getAttribute("aria-label") : null;
    var index = row ? Array.prototype.indexOf.call(container.querySelectorAll("[data-sid]"), row) : -1;
    rebuild();
    if (!inside || !row) return;
    var rows = Array.prototype.slice.call(container.querySelectorAll("[data-sid]"));
    if (!rows.length) return;
    // The same song if it is still here; otherwise whatever took its place.
    var again = rows.filter(function (r) { return r.getAttribute("data-sid") === sid; })[0] ||
      rows[Math.min(index, rows.length - 1)];
    var buttons = again.matches("button") ? [again] : Array.prototype.slice.call(again.querySelectorAll("button"));
    var target = buttons.filter(function (b) { return b.getAttribute("aria-label") === label; })[0] || buttons[0];
    if (target && target.offsetParent !== null) target.focus({ preventScroll: true });
  }

  // Appending one song used to recreate every thumbnail, button and listener
  // twice, including the fullscreen queue. Keep unchanged rows in place.
  function syncQueueItems(list, songs, makeItem) {
    while (list.children.length > songs.length) list.lastElementChild.remove();
    songs.forEach(function (song, i) {
      var old = list.children[i];
      var key = JSON.stringify([song.sid, song.kind, song.title, song.author,
        song.addedBy, song.duration, song.thumb, canRemove(song)]);
      if (old && old.knQueueKey === key) return;
      var node = makeItem(song, i);
      node.knQueueKey = key;
      if (old) list.replaceChild(node, old);
      else list.appendChild(node);
    });
  }

  /** Fullscreen's one-row queue along the top. Choosing a song plays it now. */
  function renderFsQueue() {
    var strip = $("#fs-queue");
    var list = $("#fs-queue-list");
    if (!strip || !list) return;
    var s = app.state;
    var songs = app.role === "host" && s ? s.queue : [];
    strip.hidden = !songs.length;
    keepFocus(list, function () {
      syncQueueItems(list, songs, function (song, i) {
        var game = KN.games.isGameCard(song);
        var who = game ? "Song Roulette" : (song.addedBy || "");
        var item = el("button", {
          type: "button",
          class: "fs-queue-item" + (game ? " fs-queue-game" : ""),
          title: "Play now: " + song.title,
          "data-sid": song.sid,
          onclick: function () { dispatch({ type: CMD.PLAY_NOW, sid: song.sid }); }
        }, [
          el("span", { class: "fs-queue-num", text: String(i + 1) }),
          game ? el("span", { class: "fs-queue-thumb fs-queue-dice" }, [KN.icon("dice")]) : thumb("fs-queue-thumb", song.thumb),
          el("span", { class: "fs-queue-meta" }, [
            el("span", { class: "fs-queue-title", text: song.title }),
            who ? el("span", { class: "fs-queue-who", text: who }) : null
          ]),
          el("span", { class: "sr-only", text: "Play now" })
        ]);
        return el("li", {}, [item]);
      });
    });
    syncStageToggles();
  }

  function renderQueue() {
    syncSearchButtons();
    renderFsQueue();
    keepFocus($("#queue"), renderQueueList);
  }

  function renderQueueList() {
    var s = app.state;
    var list = $("#queue");
    $("#queue-count").textContent = String(s.queue.length);
    $("#queue-count").hidden = !s.queue.length;
    // Emptying somebody else's night out is a host's call, not a guest's.
    $("#clear-btn").hidden = !canManage();
    $("#clear-btn").disabled = !s.queue.length;
    $("#queue-empty").hidden = !!s.queue.length;
    syncQueueItems(list, s.queue, function (song, i) {
      var game = KN.games.isGameCard(song);

      /* The handle exists to say the row can be picked up. Arrows alone never
       * did: everyone tries to drag a queue, and a list that does not move
       * reads as broken rather than as a list with buttons. */
      var handle = el("button", {
        class: "row-grip",
        type: "button",
        title: "Drag to reorder",
        "aria-label": "Drag “" + song.title + "” to reorder"
      }, [KN.icon("grip")]);

      var row = stackedRow(game ? "row-game" : "", [
          handle,
          el("span", { class: "row-num", text: String(i + 1) }),
          game
            ? el("span", { class: "row-gameicon" }, [KN.icon("dice")])
            : thumb("row-thumb", song.thumb)
        ],
        song.title,
        game
          ? "the wheel picks the singer and the song · queued by " + song.addedBy
          : (song.author || "—") + " · " + song.addedBy,
        song.duration,
        [
          btn("to-top", "Play next", function () { dispatch({ type: CMD.MOVE, sid: song.sid, dir: "top" }); }),
          btn("chevron-up", "Move up", function () { dispatch({ type: CMD.MOVE, sid: song.sid, dir: "up" }); }, "opt"),
          btn("chevron-down", "Move down", function () { dispatch({ type: CMD.MOVE, sid: song.sid, dir: "down" }); }, "opt"),
          btn("play", "Play now", function () { dispatch({ type: CMD.PLAY_NOW, sid: song.sid }); }),
          canRemove(song) ? btn("close", "Remove", function () { dispatch({ type: CMD.REMOVE, sid: song.sid }); }) : null
        ]);
      row.setAttribute("data-sid", song.sid);
      armDrag(row, handle, song.sid);
      return row;
    });
  }

  /* ---------------- dragging a queue row ----------------
   * Pointer events rather than HTML5 drag-and-drop, because the queue that
   * most needs reordering is the one on a phone and the drag API has never
   * worked with touch. One code path serves mouse, pen and finger.
   *
   * Rows are measured once when the drag starts and moved with transforms
   * afterwards, so nothing re-lays-out mid-gesture. The queue is shared and
   * live: somebody else's song can arrive while a finger is down, which is why
   * the drop sends the index it landed on rather than a swap of two rows the
   * host may no longer agree about.
   */
  function armDrag(row, handle, sid) {
    handle.addEventListener("pointerdown", function (down) {
      if (down.button) return;            // a right-click is not a drag
      down.preventDefault();

      var list = $("#queue");
      var rows = $$(".row", list);
      var from = rows.indexOf(row);
      if (from < 0) return;
      var rects = rows.map(function (r) { return r.getBoundingClientRect(); });
      var to = from;
      var startY = down.clientY;
      var moved = false;

      list.classList.add("list-dragging");
      row.classList.add("row-dragging");
      try { handle.setPointerCapture(down.pointerId); } catch (e) { /* older engines */ }

      function place(next) {
        to = next;
        var order = rows.slice();
        order.splice(from, 1);
        order.splice(to, 0, row);
        order.forEach(function (r, index) {
          if (r === row) return;
          var was = rows.indexOf(r);
          var shift = rects[index].top - rects[was].top;
          r.style.transform = shift ? "translateY(" + shift + "px)" : "";
        });
      }

      function onMove(ev) {
        var dy = ev.clientY - startY;
        if (!moved && Math.abs(dy) < 4) return;
        moved = true;
        row.style.transform = "translateY(" + dy + "px)";
        var mid = rects[from].top + rects[from].height / 2 + dy;
        var next = from;
        for (var i = 0; i < rects.length; i++) {
          if (i === from) continue;
          var centre = rects[i].top + rects[i].height / 2;
          if (i < from && mid < centre) next = Math.min(next, i);
          if (i > from && mid > centre) next = Math.max(next, i);
        }
        if (next !== to) place(next);
      }

      function onUp() {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        try { handle.releasePointerCapture(down.pointerId); } catch (e) { /* already gone */ }
        list.classList.remove("list-dragging");
        row.classList.remove("row-dragging");
        rows.forEach(function (r) { r.style.transform = ""; });
        if (moved && to !== from) dispatch({ type: CMD.MOVE, sid: sid, dir: "to", to: to });
        else render();
      }

      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });
  }

  /** An icon button: `name` is an entry in the KN.icon set, `title` is both the
   * tooltip and the accessible name, since the drawing carries neither. */
  function btn(name, title, onClick, cls) {
    return el("button", {
      class: "icon-btn" + (cls ? " " + cls : ""),
      title: title,
      "aria-label": title,
      onclick: onClick
    }, [KN.icon(name)]);
  }

  function thumb(cls, src) {
    if (!src) return el("span", { class: cls + " thumb-missing" }, [KN.icon("music")]);
    if (lowMemorySearch() && /^https:\/\/i\.ytimg\.com\/vi\//.test(src)) {
      src = src.replace(/\/mqdefault\.jpg$/, "/default.jpg");
    }
    return el("img", {
      class: cls,
      alt: "",
      loading: "lazy",
      decoding: "async",
      src: src,
      onerror: function () { this.replaceWith(thumb(cls)); }
    });
  }

  /* ---------------- search ---------------- */
  var recentQueries = [];
  var previousMatches = [];
  var searchPosition = null, searchFocus = null;

  function resetSearch() {
    if (app.searchRun && app.searchRun.controller) app.searchRun.controller.abort();
    if (app.searchSweep) app.searchSweep.cancel();
    app.searchRun = app.searchSweep = null;
    app.searchBusy = false;
    searchPosition = searchFocus = null;
    $("#results").textContent = "";
    $("#results").scrollTop = 0;
    $("#search-status").textContent = "";
    queuePanelScroll();
  }

  function suggest(noMatches) {
    var list = $("#results");
    list.textContent = "";
    var state = app.state;
    var queue = state ? [state.now].concat(state.queue).filter(function (s) { return s && s.id; }) : [];
    var history = KN.stats ? KN.stats.songs().slice(0,30) : [];
    var picks = KN.discovery.rank(queue,history,LIB.songs().slice(0,60),previousMatches);
    function heading(title) {
      var item = el("li",{class:"discover-heading"},[el("h3",{text:title})]);
      list.appendChild(item);
      return item;
    }
    function chips(title, queries) {
      if (!queries.length) return;
      var head = heading(title);
      var group = el("li",{class:"discover-chips"});
      queries.forEach(function (query) {
        group.appendChild(el("button",{type:"button",class:"discover-chip",text:query,onclick:function () {
          $("#q").value = query;
          $("#q").focus({preventScroll:true});
          runSearch();
        }}));
      });
      list.appendChild(group);
      return head;
    }
    var ideas = picks.topics.concat(["OPM classics","90s ballads","Rock","Duets","Acoustic","Pop"]);
    chips(noMatches ? "Try another search" : queue.length && picks.topics.length ? "Inspired by the queue" : "Explore karaoke",
      Array.from(new Set(ideas)).slice(0,6));
    if (picks.channels.length) chips("Karaoke channels",picks.channels);
    if (picks.songs.length) {
      heading("You might like");
      picks.songs.forEach(function (video) {
        // A local score also contains private session details. Pass only
        // public video fields to the library and room actions.
        video = {
          id:video.id, title:video.title, author:video.author || "",
          duration:video.duration || Math.round(video.ms/1000) || 0,
          thumb:video.thumb || KN.search.thumbFor(video.id)
        };
        list.appendChild(resultRow(video,KN.embed.cached(video.id) !== KN.embed.YES));
      });
    }
    if (history.length) chips("Recently sung", Array.from(new Set(history.map(function (s) { return s.title; }).filter(Boolean))).slice(0,4));
    if (recentQueries.length) {
      var head = chips("Recent searches",recentQueries.slice(0,5));
      head.appendChild(el("button",{class:"discover-clear",type:"button",text:"Clear",onclick:function () {
        recentQueries = [];
        previousMatches = [];
        var pager = $(".result-pager",list);
        suggest(noMatches);
        if (pager) list.insertBefore(pager,list.firstChild);
        $("#q").focus();
      }}));
    }
    queuePanelScroll();
  }

  function searchEdited() {
    if (app.searchBusy || !$("#q").value.trim()) resetSearch();
    if (!$("#q").value.trim()) suggest();
  }

  function runSearch() {
    var input = $("#q");
    var q = input.value.trim();
    resetSearch();
    if (!q) { suggest(); return; }
    var results = $("#results");
    var status = $("#search-status");
    var light = lowMemorySearch();
    var controller = typeof AbortController === "function" ? new AbortController() : null;

    /* A pasted link never needs a search mirror — and never goes through the
     * karaoke filter either. Someone who pastes a URL has already decided
     * what they want, and second-guessing that is the app arguing with an
     * explicit instruction. */
    if (KN.search.parseVideoId(q)) {
      var pasteRun = {controller:controller};
      app.searchRun = pasteRun;
      status.textContent = "Reading link…";
      results.innerHTML = "";
      app.searchBusy = true;
      KN.search
        .resolve(q, controller && controller.signal)
        .then(function (video) {
          if (app.searchRun !== pasteRun) return null;
          // The same gate the search results go through: a link that cannot be
          // embedded is a song that dies on the host screen, so say so here
          // rather than in front of everybody three turns from now.
          if (!light) status.textContent = "Checking it can play here…";
          return KN.embed.check(video.id, light).then(function (verdict) {
            if (verdict === KN.embed.NO) {
              throw new Error("That video cannot be played in an embed — the owner disallowed it, or it is private or gone.");
            }
            return video;
          });
        })
        .then(function (video) {
          if (app.searchRun !== pasteRun || !video) return;
          if (app.role) {
            if (!queued(video.id) && dispatch({ type: CMD.ADD, video: video, unique:true })) {
              input.value = "";
              status.textContent = "";
              confirmAdded(video.title);
              switchTab("queue");
            } else if (queued(video.id)) status.textContent = "Already playing or in the queue.";
          } else {
            input.value = "";
            status.textContent = "";
            // Outside a room there is no queue to add to, so a pasted link
            // goes where it can still be useful later.
            if (!LIB.hasSong(video.id)) LIB.toggleSong(video);
            renderLibrary();
            toast("Saved “" + video.title + "” to your library");
          }
        })
        .catch(function (e) { if (app.searchRun === pasteRun) status.textContent = e.message; })
        .finally(function () {
          if (app.searchRun === pasteRun) { app.searchBusy = false; app.searchRun = null; }
        });
      return;
    }

    recentQueries = [q].concat(recentQueries.filter(function (x) { return x !== q; })).slice(0,20);
    var tv = light || isTvDevice() || (app.role === "host" && document.body.classList.contains("tv-performance"));
    var size = tv ? 12 : global.innerWidth < 1100 ? 15 : 20;
    var run = {
      controller: controller, seen: Object.create(null), buffer: [], pages: [],
      shown: 0, dropped: 0, unsure: 0, notKaraoke: 0, round: 0, requests: 0,
      karaokeOnly: !(app.state && app.state.config.karaokeOnly === false)
    };
    app.searchRun = run;
    var current = 0;
    var page, first, reads, checked, continuing;
    var footer = el("li", { class:"result-pager" });
    var next = el("button", { type:"button", class:"btn btn-ghost", id:"more-results", onclick:function () {
      if (app.searchBusy) return;
      if (current + 1 < run.pages.length) display(current+1);
      else loadPage();
    }});
    var prev = el("button", { type:"button", class:"btn btn-ghost", id:"prev-results", text:"Previous",
      onclick:function () { if (!app.searchBusy) display(Math.max(0,first-1)); } });
    var end = el("span", { class:"pager-end" });
    footer.appendChild(prev);
    footer.appendChild(next);
    footer.appendChild(end);
    function stopped() { return app.searchRun !== run; }
    function canFetch() {
      return run.requests < 12 && (run.more || run.round < (run.karaokeOnly ? KN.search.VARIANTS : 1));
    }
    function summary() {
      var count = 0;
      for (var i = first; i <= current; i++) count += run.pages[i].length;
      var start = run.pages.slice(0,first).reduce(function (n,group) { return n+group.length; },0);
      var prefix = run.pages.length > 1 ? "Showing " + (start+1) + "–" + (start+count) + " · " : "";
      return prefix + (light ? run.shown + (run.shown === 1 ? " result" : " results") : (run.shown-run.unsure) + " playable") +
        (run.unsure ? " · " + run.unsure + " unchecked" : "") +
        (run.dropped ? " · " + run.dropped + " cannot be embedded" : "") +
        (run.notKaraoke ? " · " + run.notKaraoke + " not karaoke" : "") +
        (run.karaokeOnly ? "" : " · all YouTube") + (run.source ? " · " + run.source : "");
    }
    function pager() {
      prev.hidden = first === 0;
      next.hidden = current + 1 >= run.pages.length && (run.pages.length >= 8 || (!run.buffer.length && !canFetch()));
      next.textContent = tv || current + 1 < run.pages.length ? "Next" : "Show more";
      next.removeAttribute("aria-disabled");
      end.textContent = next.hidden ? (run.pages.length >= 8 ? "Try a more specific search" : "End of results") : "";
      results.appendChild(footer);
      queuePanelScroll();
    }
    function display(index) {
      var append = !tv && index === current + 1 && first === current;
      var keep = footer.contains(document.activeElement);
      footer.remove();
      if (!append) { results.textContent = ""; first = index; }
      current = index;
      var rows = document.createDocumentFragment();
      run.pages[index].forEach(function (item) { rows.appendChild(resultRow(item.video,item.unchecked)); });
      var anchor = rows.firstChild;
      results.appendChild(rows);
      pager();
      status.textContent = summary();
      if (keep) ($(".add-btn",anchor) || $("button",anchor)).focus({preventScroll:true});
      if (results.getClientRects().length) anchor.scrollIntoView({block:append ? "nearest" : "start"});
    }
    function finish(error) {
      if (stopped()) return;
      app.searchBusy = false;
      app.searchSweep = null;
      if (page.length) {
        page.sort(function (a,b) { return a.rank-b.rank; });
        previousMatches = page.map(function (item) { return item.video; }).concat(previousMatches).slice(0,40);
        run.pages.push(page);
        if (run.pages.length > 1) { display(run.pages.length-1); return; }
      }
      if (!run.pages.length) {
        status.textContent = error || "No matching songs. Try a different title, artist or YouTube link.";
        suggest(true);
        if (run.buffer.length || (!error && canFetch())) {
          pager();
          results.insertBefore(footer, results.firstChild);
        }
        return;
      }
      status.textContent = summary();
      pager();
      if (!page.length) end.textContent = error ? "Couldn’t load more. Try again." : "No more matches on this page.";
      if (!page.length && next.hidden && document.activeElement === next && !prev.hidden) prev.focus();
    }
    function fill() {
      if (stopped()) return;
      var initial = run.pages.length === 0;
      // Bound both mirror reads and embed probes, including for a page with
      // many blocked videos. Keep unused candidates for the next click.
      if (page.length >= size || checked >= (light ? size : 24) ||
          (page.length && !run.buffer.length && (!initial || light || page.length >= 10))) {
        finish(); return;
      }
      if (run.buffer.length) {
        var batch = run.buffer.splice(0, Math.min(size-page.length, (light ? size : 24)-checked));
        var base = checked;
        checked += batch.length;
        app.searchSweep = KN.embed.filter(batch, {
          cacheOnly: light, hideUnknown: !light,
          concurrency: function () {
            return document.body.classList.contains("tv-performance") && app.role === "host" ? 1 : KN.embed.POOL_SIZE;
          },
          onAccept: function (video, rank, verdict) {
            if (stopped()) return;
            run.shown++;
            var item = {video:video,rank:base+rank,unchecked:verdict === KN.embed.UNKNOWN};
            page.push(item);
            if (initial) insertResult(video,item.rank,item.unchecked);
          },
          onProgress: function (p) {
            if (!stopped() && !light) status.textContent = "Checking " + p.checked + "/" + p.total + "…";
          },
          onDone: function (p) {
            if (stopped()) return;
            app.searchSweep = null;
            run.dropped += p.dropped;
            run.unsure += p.unsure;
            fill();
          }
        });
        return;
      }
      var variants = run.karaokeOnly ? KN.search.VARIANTS : 1;
      if (reads >= (continuing ? 2 : 3) || !canFetch() || (!continuing && run.round >= variants)) { finish(); return; }
      reads++;
      run.requests++;
      var useMore = continuing && run.more;
      var request = useMore ? run.more() : KN.search.search(q,run.round++,{
        karaokeOnly:run.karaokeOnly, signal:controller && controller.signal
      });
      request.then(function (out) {
        if (stopped()) return;
        var fresh = [];
        if (out) {
          if (!run.source) run.source = out.source;
          out.results.forEach(function (v) {
            if (!v.id || run.seen[v.id]) return;
            run.seen[v.id] = true;
            if (run.karaokeOnly && KN.search.karaokeVerdict(v) === "no") { run.notKaraoke++; return; }
            if (KN.embed.cached(v.id) === KN.embed.NO) { run.dropped++; return; }
            fresh.push(v);
          });
        }
        if (useMore) run.more = fresh.length && out.more;
        else if (!run.more) run.more = out && out.more;
        run.buffer = fresh;
        fill();
      }, function (error) {
        if (stopped()) return;
        if (useMore && run.round < variants) { run.more = null; fill(); return; }
        finish(error.message);
      });
    }
    function loadPage() {
      app.searchBusy = true;
      continuing = run.requests > 0;
      if (continuing && !run.pages.length) results.textContent = "";
      checked = reads = 0;
      page = [];
      next.setAttribute("aria-disabled","true");
      next.textContent = "Loading…";
      status.textContent = run.pages.length ? "Finding more songs…" : "Searching…";
      fill();
    }
    first = 0;
    loadPage();
  }

  /* The host already hears about its own additions through notice(); only a
   * guest needs local confirmation that the tap landed. */
  function confirmAdded(title) {
    if (app.role !== "host") toast("Added “" + title + "”");
  }

  /* Verdicts arrive out of order — POOL_SIZE probes run at once and a cached
   * one returns instantly — but the mirror's ranking is the useful one, so
   * each row is placed by its original rank rather than appended. The list
   * stays in relevance order while still filling in as fast as answers come. */
  function insertResult(v, rank, unchecked) {
    var box = $("#results");
    var row = resultRow(v, unchecked);
    row.setAttribute("data-rank", String(rank));
    var before = null;
    var rows = box.children;
    for (var i = 0; i < rows.length; i++) {
      if (Number(rows[i].getAttribute("data-rank")) > rank) { before = rows[i]; break; }
    }
    box.insertBefore(row, before);
  }

  /* A song row with its buttons on a line of their own under the title and
   * channel. Side by side, four buttons left a side panel or a phone a few
   * letters of the title — and the title is the one thing everyone reads.
   * `lead` goes before the text (handle, number, picture), `sub` is the
   * channel line (text or nodes), `primary` is an optional button kept at the
   * far end of the button line. */
  function stackedRow(cls, lead, title, sub, seconds, actions, primary) {
    return el("li", { class: "row row-stack" + (cls ? " " + cls : "") }, lead.concat([
      el("div", { class: "row-meta" }, [
        el("div", { class: "row-title", text: title, title: title }),
        el("div", { class: "row-sub" }, typeof sub === "string" ? [document.createTextNode(sub)] : sub),
        el("div", { class: "row-foot" }, [
          el("span", { class: "row-time", text: seconds ? R.fmtTime(seconds) : "" }),
          el("div", { class: "row-actions" }, actions.filter(Boolean)),
          primary || null
        ])
      ])
    ]));
  }

  // A video id identifies a search result. Only an exact queue sid can
  // remove a request, even when a playlist contains repeats.
  var queueIndex = Object.create(null);
  var pendingAdds = Object.create(null);
  var recentlyRemoved = new Map();
  var lastQueue = "";
  function canRemove(song) {
    return canManage() || !!(app.clientId && song.addedById === app.clientId);
  }

  function queued(id) { return queueIndex[id]; }

  function syncSearchButtons() {
    var state = app.state;
    if (!state) return;
    var stamp = [state.now && state.now.sid, canManage(), app.clientId].concat(
      state.queue.map(function (s) { return s.sid; })).join("/");
    if (stamp === lastQueue) return;
    lastQueue = stamp;
    queueIndex = Object.create(null);
    state.queue.forEach(function (s,i) {
      if (!s.id) return;
      var old = queued(s.id);
      if (!old || (!canRemove(old.song) && canRemove(s))) queueIndex[s.id] = {song:s,position:i+1};
    });
    if (state.now && state.now.id) queueIndex[state.now.id] = {playing:true,song:state.now};
    Object.keys(pendingAdds).forEach(function (id) {
      if (queued(id)) { clearTimeout(pendingAdds[id]); delete pendingAdds[id]; }
    });
    $$("#results .add-btn").forEach(updateSearchButton);
  }

  function updateSearchButton(button) {
    var id = button.dataset.video;
    var info = queued(id);
    var song = info && info.song;
    var removable = info && !info.playing && canRemove(song);
    var state = !info ? (pendingAdds[id] ? "pending" : "add") :
      info.playing ? "playing" : removable ? "added" : "queued";
    var stamp = [state,info && info.position,song && song.sid].join("/");
    if (button.knStamp === stamp) return;
    button.knStamp = stamp;
    button.dataset.state = state;
    button.dataset.sid = removable ? song.sid : "";
    var text = info ? (info.playing ? "Playing" : (removable ? "✓ Added" : "Queued") + " #" + info.position) :
      pendingAdds[id] ? "Adding…" : "+ Add";
    button.textContent = text;
    if (removable) button.appendChild(el("span",{class:"remove-sign",text:"−","aria-hidden":"true"}));
    button.setAttribute("aria-disabled",state === "add" || removable ? "false" : "true");
    button.title = removable ? "Remove from queue" : info ? "Requested by " + song.addedBy : text;
    button.setAttribute("aria-label",text + " · " + button.knTitle + (info ? " · " + button.title : ""));
    var by = $(".requester",button.closest(".row"));
    by.textContent = info && song.addedBy ? "Requested by " + song.addedBy : "";
  }

  function requestSong(v, button) {
    var info = queued(v.id);
    if (info) {
      if (!info.playing && canRemove(info.song) && info.song.sid === button.dataset.sid && Date.now()-(button.knAddedAt || 0) > 550) {
        dispatch({type:CMD.REMOVE,sid:info.song.sid});
      }
      return;
    }
    if (pendingAdds[v.id]) return;
    button.knAddedAt = Date.now();
    if (app.role === "guest") {
      pendingAdds[v.id] = setTimeout(function () {
        delete pendingAdds[v.id];
        $$("#results .add-btn").forEach(updateSearchButton);
      },5000);
      updateSearchButton(button);
    }
    if (!dispatch({type:CMD.ADD,video:v,unique:true})) {
      clearTimeout(pendingAdds[v.id]);
      delete pendingAdds[v.id];
      updateSearchButton(button);
    }
  }

  function offerUndo(sid) {
    var old = $("#undo-removal");
    if (old) old.remove();
    var room = app.net;
    var bar = el("div",{id:"undo-removal",class:"toast undo-removal"},[
      "Removed from queue",
      el("button",{type:"button",class:"btn btn-sm btn-ghost",text:"Undo",onclick:function () {
        if (app.net === room) dispatch({type:CMD.UNDO_REMOVE,sid:sid});
        bar.remove();
      }})
    ]);
    $("#toasts").appendChild(bar);
    setTimeout(function () { bar.remove(); },6000);
  }

  function resultRow(v, unchecked) {
    var favorite = LIB.hasSong(v.id);
    var star = el("button", {
      class: "icon-btn star" + (favorite ? " on" : ""),
      title: "Save to your library",
      "aria-label": "Save to your library",
      "aria-pressed": favorite ? "true" : "false",
      onclick: function () {
        var saved = LIB.toggleSong(v);
        KN.setIcon(this, saved ? "star-filled" : "star");
        this.setAttribute("aria-pressed", String(saved));
        this.classList.toggle("on", saved);
        toast(saved ? "Saved “" + v.title + "”" : "Removed from saved");
        renderLibrary();
      }
    }, [KN.icon(favorite ? "star-filled" : "star")]);

    /* Nine times in ten this is what the room came for, and it should be
     * findable at a glance in a list of twenty. The badge is only put on the
     * ones the title and the uploader both agree about — a badge handed out
     * on a hunch stops meaning anything by the third search. */
    var sure = KN.search.karaokeVerdict(v) === "sure";

    var row = stackedRow("row-result" + (sure ? " row-karaoke" : ""), [thumb("row-thumb", v.thumb)],
      v.title,
      [
        document.createTextNode(v.author || ""),
        /* The probe could not get an answer for this one, so it is here on
         * benefit of the doubt rather than on a verdict. Saying so is the
         * difference between "we checked" and "we could not". */
        unchecked
          ? el("span", {
              class: "row-flag",
              title: "We could not confirm this one plays in an embed — it may fail on the host screen."
            }, [document.createTextNode("unchecked")])
          : null
      ],
      v.duration,
      [
        star,
        btn("plus", app.role ? "Add to a playlist or the roulette" : "Add to a playlist", function () { openPicker(v); })
      ],
      app.role ? el("button", {
        class:"add-btn", type:"button", "data-video":v.id,
        onclick:function () { requestSong(v,this); }
      }) : null);
    if (app.role) {
      var action = $(".add-btn",row);
      action.knTitle = v.title;
      $(".row-meta",row).insertBefore(el("div",{class:"requester"}),$(".row-foot",row));
      updateSearchButton(action);
    }
    if (sure) row.appendChild(el("span", { class: "karaoke-badge", text: "Karaoke" }));
    return row;
  }

  /* ---------------- library ----------------
   * The same markup serves the standalone view and the in-room tab — it is
   * moved between mount points rather than rendered twice, so there is one
   * set of handlers and no chance of the two drifting apart.
   */

  var LIB = KN.library;

  function mountInto(rootId, slotId) {
    var root = $("#" + rootId);
    var slot = $("#" + slotId);
    if (slot && root.parentNode !== slot) slot.appendChild(root);
    root.hidden = false;
  }

  function mountLibrary(slotId) {
    mountInto("library-root", slotId);
    renderLibrary();
  }

  function renderLibrary() {
    var songs = LIB.songs();
    var lists = LIB.playlists();
    $("#lib-song-count").textContent = String(songs.length);
    $("#lib-list-count").textContent = String(lists.length);

    var box = $("#lib-songs");
    box.innerHTML = "";
    if (!songs.length) {
      box.appendChild(el("li", { class: "empty saved-empty" }, [
        el("span", { class: "empty-icon" }, [KN.icon("star")]),
        el("strong", { text: "No saved songs yet" }),
        el("span", { text: "Select the star on a search result to save it here." })
      ]));
    } else {
      songs.forEach(function (song) {
        box.appendChild(songRow(song, [
          queueButton(song),
          btn("plus", "Add to a playlist", function () { openPicker(song); }),
          btn("close", "Remove from saved", function () {
            LIB.removeSong(song.id);
            renderLibrary();
          })
        ]));
      });
    }

    var lp = $("#lib-playlists");
    lp.innerHTML = "";
    if (!lists.length) {
      lp.appendChild(el("p", { class: "empty", text: "No playlists yet. Make one below." }));
    }
    lists.forEach(function (p) {
      var open = app.openPlaylists[p.pid];
      var head = el("div", { class: "pl-head" }, [
        el("button", {
          class: "pl-toggle",
          "aria-expanded": open ? "true" : "false",
          onclick: function () {
            app.openPlaylists[p.pid] = !open;
            renderLibrary();
          }
        }, [
          KN.icon(open ? "chevron-down" : "chevron-right", "pl-caret"),
          el("span", { text: p.name })
        ]),
        el("span", { class: "pl-count", text: p.songs.length + (p.songs.length === 1 ? " song" : " songs") }),
        el("div", { class: "pl-actions" }, [
          app.role
            ? btn("play", "Queue this playlist", function () { queuePlaylist(p); })
            : null,
          btn("pencil", "Rename playlist", function () {
            var name = prompt("Rename playlist", p.name);
            if (name !== null) { LIB.renamePlaylist(p.pid, name); renderLibrary(); }
          }),
          btn("close", "Delete playlist", function () {
            if (confirm("Delete “" + p.name + "”? The songs stay in Saved songs if you saved them there.")) {
              LIB.deletePlaylist(p.pid);
              renderLibrary();
            }
          })
        ])
      ]);

      var body = el("ul", { class: "list pl-songs" });
      if (open) {
        if (!p.songs.length) {
          body.appendChild(el("li", { class: "empty", text: "Empty — add songs from search or your saved songs." }));
        }
        p.songs.forEach(function (song) {
          body.appendChild(songRow(song, [
            queueButton(song),
            btn("chevron-up", "Move up", function () { LIB.moveInPlaylist(p.pid, song.id, "up"); renderLibrary(); }),
            btn("chevron-down", "Move down", function () { LIB.moveInPlaylist(p.pid, song.id, "down"); renderLibrary(); }),
            btn("close", "Remove from playlist", function () { LIB.removeFromPlaylist(p.pid, song.id); renderLibrary(); })
          ]));
        });
      }

      lp.appendChild(el("div", { class: "pl" }, [head, open ? body : null]));
    });

    // Handing your library to someone else is a between-parties thing; inside
    // a room the useful gesture is queueing a song, not exporting the lot.
    var shareBtn = $("#lib-share");
    if (shareBtn) shareBtn.hidden = !!app.role;

    $("#library-stats").textContent =
      songs.length || lists.length ? "· " + songs.length + " songs, " + lists.length + " playlists" : "";
  }

  function songRow(song, actions) {
    return stackedRow("", [thumb("row-thumb", song.thumb)], song.title, song.author || "", song.duration, actions);
  }

  /** Queueing is only meaningful inside a room; outside one the button is absent. */
  function queueButton(song) {
    if (!app.role) return null;
    return btn("arrow-up-right", "Add to the room queue", function () {
      if (dispatch({ type: CMD.ADD, video: song })) confirmAdded(song.title);
    });
  }

  function queuePlaylist(p) {
    if (!app.role || !p.songs.length) return;
    var sent = 0;
    p.songs.forEach(function (song) { if (dispatch({ type: CMD.ADD, video: song })) sent++; });
    if (sent) toast("Queued " + sent + " from “" + p.name + "”");
    if (sent === p.songs.length) switchTab("queue");
  }

  /* ---------------- sharing a library ----------------
   * Three routes out, because the useful one depends entirely on who is in the
   * room: the share sheet (messages, mail, AirDrop) when the two phones can
   * talk to each other at all, and a run of QR codes when they cannot — no
   * account, no network, no cable, just one screen pointed at another camera.
   */

  var libShare = { parts: [], at: 0, auto: null, scan: null };

  function libraryFile() {
    return new File([LIB.exportAll()], "karaokenatin-library.json", { type: "application/json" });
  }

  function openLibShare() {
    lsPhase("menu");
    $("#libshare").hidden = false;
  }

  function closeLibShare() {
    stopAuto();
    stopScan();
    $("#libshare").hidden = true;
  }

  function lsPhase(name) {
    $$("#libshare .ls-phase").forEach(function (p) { p.hidden = p.dataset.ls !== name; });
  }

  function sendLibraryFile() {
    var stats = LIB.stats();
    if (!stats.songs && !stats.playlists) { toast("Your library is empty.", "warn"); return; }

    var file = null;
    try { file = libraryFile(); } catch (e) { /* no File constructor — fall through */ }
    if (file && navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
      navigator.share({ files: [file], title: "My KaraokeNatin library" }).catch(function () { /* dismissed */ });
      closeLibShare();
      return;
    }
    // No share sheet for files here — a download is the same file by another
    // road, and every mail and messaging app takes an attachment.
    $("#lib-export").click();
    toast("Saved the file — send it however you like.");
    closeLibShare();
  }

  /* One code cannot hold a library, so it becomes a short slideshow of them.
   * Order does not matter on the other end, which is what makes a hand-held
   * scan of six codes survivable. */
  function showLibQr() {
    var stats = LIB.stats();
    if (!stats.songs && !stats.playlists) { toast("Your library is empty.", "warn"); return; }
    try {
      // Leave room for the "KNL1:i:n:" header at the front of every part.
      libShare.parts = LIB.shareParts(QR.capacity("L") - 16);
    } catch (e) {
      toast("Could not prepare the codes.", "warn");
      return;
    }
    libShare.at = 0;
    lsPhase("show");
    drawSharePart();
  }

  function drawSharePart() {
    var n = libShare.parts.length;
    $("#ls-step").textContent = "Code " + (libShare.at + 1) + " of " + n;
    $("#ls-prev").disabled = n < 2;
    $("#ls-next").disabled = n < 2;
    /* A library code is a dense one, so it gets every pixel the dialog can
     * spare — and QR.draw rounds down to a whole number of pixels per module,
     * which is the difference between a big code and a scannable one. Never
     * resize the canvas in CSS afterwards: that smears the modules. */
    var modal = $("#libshare .modal");
    var room = Math.max(220, Math.min(420, (modal ? modal.clientWidth : 340) - 48));
    try {
      QR.draw($("#ls-canvas"), libShare.parts[libShare.at], {
        ecc: "L", px: room, dark: "#0b0b12", light: "#ffffff", quiet: 3
      });
    } catch (e) {
      toast("That library is too large to share by QR — send the file instead.", "warn");
      lsPhase("menu");
    }
  }

  function stepShare(by) {
    var n = libShare.parts.length;
    if (!n) return;
    libShare.at = (libShare.at + by + n) % n;
    drawSharePart();
  }

  function stopAuto() {
    clearInterval(libShare.auto);
    libShare.auto = null;
    var b = $("#ls-auto");
    if (b) b.textContent = "Auto-play";
  }

  function toggleAuto() {
    if (libShare.auto) { stopAuto(); return; }
    libShare.auto = setInterval(function () { stepShare(1); }, 2600);
    $("#ls-auto").textContent = "Stop";
  }

  /* Scanning leans on the browser's own barcode reader. Where it is missing
   * (Safari and Firefox at the time of writing) there is no honest fallback
   * short of shipping a decoder, so say which road is still open rather than
   * showing a camera that will never find anything. */
  function startScan() {
    if (typeof global.BarcodeDetector !== "function") {
      toast("This browser cannot scan QR codes — import the file instead.", "warn");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("No camera available in this browser.", "warn");
      return;
    }

    lsPhase("scan");
    var status = $("#ls-scan-status");
    status.textContent = "Starting the camera…";

    var video = $("#ls-video");
    var detector = new global.BarcodeDetector({ formats: ["qr_code"] });
    var got = {};
    var expect = 0;

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then(function (stream) {
        libShare.scan = { stream: stream, timer: null };
        video.srcObject = stream;
        return video.play();
      })
      .then(function () {
        status.textContent = "Point the camera at each code.";
        libShare.scan.timer = setInterval(function () {
          detector.detect(video).then(function (codes) {
            codes.forEach(function (c) { onScanned(c.rawValue); });
          }, function () { /* a frame the detector could not use */ });
        }, 400);
      })
      .catch(function () {
        status.textContent = "The camera could not be opened.";
      });

    function onScanned(text) {
      var part = LIB.readPart(text);
      if (!part) return;
      if (expect && part.count !== expect) return;   // a different share
      expect = part.count;
      if (got[part.index]) return;
      got[part.index] = part.chunk;

      var have = Object.keys(got).length;
      status.textContent = "Got " + have + " of " + expect + " codes.";
      if (have < expect) return;

      var chunks = [];
      for (var i = 1; i <= expect; i++) chunks.push(got[i]);
      stopScan();
      try {
        finishImport(LIB.joinParts(chunks));
      } catch (e) {
        toast(e.message, "warn");
      }
    }
  }

  function stopScan() {
    if (!libShare.scan) return;
    clearInterval(libShare.scan.timer);
    libShare.scan.stream.getTracks().forEach(function (t) { t.stop(); });
    var video = $("#ls-video");
    if (video) video.srcObject = null;
    libShare.scan = null;
  }

  /* ---------------- importing ----------------
   * The same landing point for a file and for a scan: check what it collides
   * with first, and only ask when there is actually something to ask about.
   */

  var pendingImport = null;

  function finishImport(text) {
    var found;
    try { found = LIB.inspectImport(text); } catch (e) { toast(e.message, "warn"); return; }

    if (!found.dupSongs && !found.dupPlaylists) { runImport(text, "skip"); return; }

    pendingImport = text;
    $("#dupes-body").textContent =
      describe(found.dupSongs, "song", "songs") +
      (found.dupSongs && found.dupPlaylists ? " and " : "") +
      describe(found.dupPlaylists, "playlist", "playlists") +
      " already in your library. " +
      (found.songs || found.playlists
        ? "The other " + (found.songs + found.playlists) + " will be added either way."
        : "Everything in this file is already here.");
    $("#dupes").hidden = false;
  }

  function describe(n, one, many) {
    return n ? n + " " + (n === 1 ? one : many) : "";
  }

  function runImport(text, duplicates) {
    try {
      var added = LIB.importAll(text, { duplicates: duplicates });
      renderLibrary();
      closeLibShare();
      toast(added.songs || added.playlists
        ? "Imported " + added.songs + " songs and " + added.playlists + " playlists"
        : "Nothing new to import.");
    } catch (err) {
      toast(err.message, "warn");
    }
  }

  /* ---------------- add-to-playlist picker ---------------- */

  function openPicker(video) {
    app.pickerSong = video;
    $("#picker-song").textContent = video.title;
    var list = $("#picker-list");
    list.innerHTML = "";
    var lists = LIB.playlists();
    if (!lists.length) {
      list.appendChild(el("li", { class: "empty", text: "No playlists yet — name one below." }));
    }
    lists.forEach(function (p) {
      var already = p.songs.some(function (x) { return x.id === video.id; });
      list.appendChild(
        el("li", {}, [
          el("button", {
            class: "picker-item" + (already ? " on" : ""),
            disabled: already ? "disabled" : null,
            onclick: function () {
              if (LIB.addToPlaylist(p.pid, video)) {
                toast("Added to “" + p.name + "”");
                closePicker();
                renderLibrary();
              }
            }
          }, [
            already ? KN.icon("check", "picker-tick") : null,
            el("span", { text: p.name })
          ])
        ])
      );
    });
    var toPot = $("#picker-roulette");
    if (toPot) toPot.hidden = !app.role;
    $("#picker").hidden = false;
    $("#picker-new-name").value = "";
  }

  function closePicker() {
    $("#picker").hidden = true;
    app.pickerSong = null;
  }

  /* ---------------- tabs ---------------- */

  function switchTab(name) {
    var changed = app.tab !== name;
    if (changed && app.tab === "search") {
      var box = panelScroller();
      searchPosition = {box:box, top:box ? box.scrollTop : global.scrollY, focus:searchFocus};
    }
    app.tab = name;
    $$(".tab").forEach(function (b) {
      var on = b.dataset.tab === name;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
    });
    $$(".panel").forEach(function (p) { p.hidden = p.dataset.panel !== name; });

    var panels = $(".panels");
    if (changed && panels) panels.scrollTop = 0;
    syncSearchKeyboard();
    if (name === "search" && changed) {
      if (!$("#q").value.trim()) suggest();
      if (searchPosition) {
        var saved = searchPosition;
        var scroller = panelScroller();
        if (scroller && scroller === saved.box) scroller.scrollTop = saved.top;
        else if (!scroller && !saved.box) global.scrollTo(0,saved.top);
        if (document.body.classList.contains("kn-dpad") && saved.focus && saved.focus.isConnected) {
          saved.focus.focus({preventScroll:true});
        }
      }
    }
    queuePanelScroll();
    if (name === "library") mountLibrary("library-slot-room");
    if (name === "games") renderGames();
    // A roulette left open behind another tab is a sheet over a page nobody
    // is looking at, or a panel hidden inside a hidden one.
    else if (rouletteOpen()) closeRoulette();
  }

  /* ---------------- the 10pm rule ----------------
   * Somewhere around here every karaoke night stops being the singers' problem
   * and starts being the neighbours'. Once, at 10pm, the room says so and
   * takes the volume down to half — and then leaves it alone. Turning it back
   * up is allowed: this is a nudge, not a curfew, and a nudge that fights you
   * is just a broken volume knob.
   */
  var CURFEW_KEY = "kn:curfew";
  var CURFEW_HOUR = 22;
  var CURFEW_TEXT =
    "ITS 10:00PM. NEIGHBORS ARE ALREADY SLEEPING. YOU KNOW WHAT TO DO 👀. Turning volume to 50%";
  /* With the TV's volume in charge the room has no volume of its own to turn
   * down, and cannot reach the TV's — so it asks. */
  var CURFEW_TEXT_DEVICE =
    "ITS 10:00PM. NEIGHBORS ARE ALREADY SLEEPING. YOU KNOW WHAT TO DO 👀. Turn the TV volume down";

  function curfewStamp(d) {
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  function startCurfewWatch() {
    checkCurfew();
    setInterval(checkCurfew, 30000);
  }

  function checkCurfew() {
    if (app.role !== "host" || app.curfewDone) return;
    var d = new Date();
    if (d.getHours() !== CURFEW_HOUR) return;
    var stamp = curfewStamp(d);
    var seen = null;
    try { seen = localStorage.getItem(CURFEW_KEY); } catch (e) { /* private mode */ }
    if (seen === stamp) { app.curfewDone = true; return; }
    app.curfewDone = true;
    try { localStorage.setItem(CURFEW_KEY, stamp); } catch (e) { /* private mode */ }
    runCurfew();
  }

  function runCurfew() {
    var byDevice = deviceVolume();
    var bar = $("#curfew");
    if (bar) {
      $("#curfew-text").textContent = byDevice ? CURFEW_TEXT_DEVICE : CURFEW_TEXT;
      bar.hidden = false;
      bar.classList.remove("run");
      void bar.offsetWidth;
      bar.classList.add("run");
      setTimeout(function () { bar.hidden = true; bar.classList.remove("run"); }, 22000);
    }
    if (byDevice) {
      speak("It is ten p m. The neighbours are already sleeping. Please turn the volume down.");
      notice("10:00PM — time to turn the TV volume down.", "warn");
      return;
    }
    speak("It is ten p m. The neighbours are already sleeping. Turning the volume down to fifty percent.");
    notice("10:00PM — volume easing down to 50%.", "warn");
    fadeVolume(50);
  }

  /** Walk the volume to `target` over a few seconds, through the same command
   *  path a slider drag uses, so every phone in the room sees it move. */
  function fadeVolume(target) {
    if (!app.state) return;
    var from = app.state.player.volume;
    if (from <= target) return;
    var steps = 20;
    var step = 0;
    var timer = setInterval(function () {
      step++;
      var v = Math.round(from + (target - from) * (step / steps));
      dispatch({ type: CMD.VOLUME, v: v });
      if (step >= steps) clearInterval(timer);
    }, 180);
  }

  /* ---------------- wake lock ---------------- */

  function keepAwake() {
    if (!navigator.wakeLock) return;
    var lock = null;
    function acquire() {
      navigator.wakeLock.request("screen").then(
        function (l) { lock = l; l.addEventListener("release", function () { lock = null; }); },
        function () { /* denied — not important enough to report */ }
      );
    }
    acquire();
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && !lock) acquire();
    });
  }

  /* ---------------- install (PWA) ----------------
   * Installed, the app opens full-screen with no browser chrome — which for a
   * TV or a phone-as-remote is the difference between a web page and an app.
   *
   * Chromium-family browsers hand us a deferred prompt we can fire on a click.
   * Safari and Firefox never do, so rather than showing a button that does
   * nothing, those get the same button with the manual steps behind it.
   */

  function installedAlready() {
    return (
      (global.matchMedia && global.matchMedia("(display-mode: standalone)").matches) ||
      global.navigator.standalone === true
    );
  }

  function manualInstallSteps() {
    var ua = navigator.userAgent;
    var iOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    if (iOS) return "In Safari, tap the Share button, then choose “Add to Home Screen”.";
    if (/Firefox/.test(ua)) return "In Firefox, open the ⋯ menu and choose “Install” or “Add to Home screen”.";
    if (/Android/.test(ua)) return "Open your browser's ⋮ menu and choose “Install app” or “Add to Home screen”.";
    return "Open your browser's menu and look for “Install app”, “Add to Home screen”, or an install icon in the address bar.";
  }

  // The short informational dialogs all have a close button and optional
  // links. Keep keyboard focus inside until the user returns to the opener.
  function setupInfoDialog(backdrop) {
    var opener, button = $(".modal-close", backdrop);
    function close() {
      backdrop.hidden = true;
      if (opener) opener.focus();
    }
    button.addEventListener("click", close);
    backdrop.addEventListener("click", function (e) { if (e.target === backdrop) close(); });
    backdrop.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "Tab") {
        var links = $$("button, a[href]", backdrop);
        var last = links[links.length - 1];
        if (e.shiftKey && e.target === button) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && e.target === last) { e.preventDefault(); button.focus(); }
      }
    });
    return function (trigger) {
      opener = trigger;
      backdrop.hidden = false;
      button.focus();
    };
  }

  function setupInstall() {
    var bar = $("#install-bar");
    var openHelp = setupInfoDialog($("#install-help"));
    var deferred = null;

    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      navigator.serviceWorker.register("sw.js").then(setupUpdates, function () {
        // Offline support and installability are both nice-to-have; a browser
        // that refuses the worker still gets a fully working app.
      });
    }

    function show() {
      if (installedAlready() || load(STORE.installDismissed)) return;
      bar.hidden = false;
    }

    global.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();       // keep the browser's own mini-bar out of the way
      deferred = e;
      show();
    });

    global.addEventListener("appinstalled", function () {
      deferred = null;
      bar.hidden = true;
      toast("Installed — you can open KaraokeNatin from your home screen.");
    });

    $("#install-btn").addEventListener("click", function () {
      if (deferred) {
        deferred.prompt();
        deferred.userChoice.then(function (choice) {
          if (choice && choice.outcome === "accepted") bar.hidden = true;
          deferred = null;
        });
        return;
      }
      $("#install-help-body").textContent = manualInstallSteps();
      openHelp(this);
    });

    $("#install-dismiss").addEventListener("click", function () {
      bar.hidden = true;
      // No `at`, so this is not on the 12-hour resume clock: "not now" from a
      // user who knows where their browser menu is should mean not again.
      save(STORE.installDismissed, { dismissed: true });
    });

    // No beforeinstallprompt is coming on Safari or Firefox, and it can also
    // be missed on a warm load in Chromium. Offer the manual route instead of
    // leaving the option invisible.
    setTimeout(function () { if (!deferred) show(); }, 2500);
  }

  /* ---------------- updates ----------------
   * Installed from the home screen, there is no address bar to reload from and
   * no visible clue that a newer build exists — the cached shell will happily
   * serve last month's app forever. So the page asks: on every load, when it
   * comes back to the foreground, and on a button, with the answer offered
   * rather than forced, because nobody wants a reload mid-song.
   */

  /* Also the ?v= on every asset in index.html and in sw.js SHELL_FILES.
   * tools/version-check.js fails the build if the three drift apart. */
  var APP_VERSION = "2.12.0";
  var UPDATE_CHECK_MS = 30 * 60 * 1000;

  var swReg = null;
  var lastUpdateCheck = 0;
  var updateReady = false;
  var reloading = false;
  var hadController = false;

  function announceUpdate() {
    if (updateReady) return;
    updateReady = true;
    $("#update-bar").hidden = false;
    var check = $("#update-check");
    check.hidden = false;
    check.textContent = "Update ready";
    // Mid-room, the bar is off-screen behind the room view; a toast is the
    // only way the news reaches a host who never goes back home.
    if (app.role) toast("A new version is ready — reload when the room is done.");
  }

  function watchWorker(worker) {
    if (!worker) return;
    worker.addEventListener("statechange", function () {
      // A worker that reaches "installed" while another one is already in
      // charge is by definition a newer build waiting its turn.
      if (worker.state === "installed" && navigator.serviceWorker.controller) announceUpdate();
    });
  }

  function setupUpdates(reg) {
    if (!reg) return;
    swReg = reg;
    hadController = !!navigator.serviceWorker.controller;

    if (reg.waiting && hadController) announceUpdate();
    watchWorker(reg.installing);
    reg.addEventListener("updatefound", function () { watchWorker(reg.installing); });

    navigator.serviceWorker.addEventListener("controllerchange", function () {
      // The very first worker claiming an uncontrolled page is not an update.
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });

    $("#update-check").hidden = false;
    checkForUpdate(false);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      if (Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return;
      checkForUpdate(false);
    });
    setInterval(function () { if (!document.hidden) checkForUpdate(false); }, UPDATE_CHECK_MS);
  }

  function checkForUpdate(manual) {
    if (updateReady) { if (manual) announceUpdate(); return; }
    if (!swReg) {
      if (manual) toast("This browser cannot check for updates — reload the page instead.", "warn");
      return;
    }
    lastUpdateCheck = Date.now();
    if (manual) toast("Checking for updates…");

    swReg.update().then(function () {
      // update() resolves as soon as the new worker starts installing, so give
      // the install a beat to land before calling it a day.
      setTimeout(function () {
        if (updateReady || swReg.waiting || swReg.installing) {
          if (swReg.waiting) announceUpdate();
          else if (manual && !updateReady) toast("A new version is downloading — hold on a moment.");
          return;
        }
        if (manual) toast("You are on the latest version (" + APP_VERSION + ").");
      }, 1500);
    }, function () {
      if (manual) toast("Could not check right now — try again when you are online.", "warn");
    });
  }

  function applyUpdate() {
    $("#update-bar").hidden = true;
    if (swReg && swReg.waiting) {
      // The waiting worker takes over, which fires controllerchange above and
      // reloads us onto the new build.
      swReg.waiting.postMessage("skip-waiting");
      setTimeout(function () { if (!reloading) { reloading = true; location.reload(); } }, 2000);
      return;
    }
    reloading = true;
    location.reload();
  }

  function setupUpdateUI() {
    $("#app-version").textContent = "v" + APP_VERSION;
    $("#update-apply").addEventListener("click", applyUpdate);
    $("#update-later").addEventListener("click", function () { $("#update-bar").hidden = true; });
    $("#update-check").addEventListener("click", function () {
      if (updateReady) { applyUpdate(); return; }
      checkForUpdate(true);
    });
  }

  /* The stage is dark by default. The stored override is applied before paint. */
  function setupTheme() {
    var buttons = $$("[data-theme-toggle]");
    function relabel() {
      var dark = document.documentElement.dataset.theme === "dark";
      $('meta[name="theme-color"]').content = dark ? "#090912" : "#f7f4fc";
      buttons.forEach(function (b) {
        b.title = "Switch to the " + (dark ? "light" : "dark") + " theme";
        b.setAttribute("aria-label", b.title);
        KN.setIcon($("[data-theme-icon]", b), dark ? "sun" : "moon");
      });
    }
    buttons.forEach(function (b) {
      b.addEventListener("click", function () {
        var root = document.documentElement;
        root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
        try { localStorage.setItem("kn.theme", root.dataset.theme); } catch (e) { /* private mode */ }
        relabel();
      });
    });
    relabel();
  }

  /* ---------------- the name gate ----------------
   * A queue is a list of turns, and a turn belongs to somebody. Arriving as
   * "Guest" makes the room unreadable the moment more than one phone is in it,
   * so a name is the price of entry: typed on the home form, or asked for here
   * when someone lands straight on a join link from a QR code.
   */

  /* Confirm the remembered name on a new join. Reloading an existing session
   * restores it directly; asking again after every mobile tab discard would
   * turn an ordinary recovery into a new arrival. */
  function enterRoom(code) {
    openNameGate(code);
  }

  function openNameGate(code) {
    app.pendingJoin = code;
    $("#name-gate-code").textContent = code;
    var remembered = app.name || loadName() || "";
    var box = $("#name-gate-input");
    $("#name-gate-title").textContent = remembered ? "Confirm your name" : "What’s your name?";
    box.value = remembered;
    $("#name-gate").hidden = false;
    // Autofocus loses to the modal's own reveal on some mobile browsers.
    setTimeout(function () {
      try {
        if ($("#name-gate").hidden) return;
        box.focus();
        // Filled in, so the fast path is one tap — but selected, so replacing
        // it is also one tap rather than a fight with a text cursor.
        if (remembered) box.select();
      } catch (e) { /* ignore */ }
    }, 30);
  }

  function closeNameGate() {
    app.pendingJoin = null;
    $("#name-gate").hidden = true;
  }

  function setupNameGate() {
    $("#name-gate-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var input = $("#name-gate-input");
      var name = input.value.slice(0, 24).trim();
      if (!name) {
        toast("Type a name so the room knows whose turn it is.", "warn");
        input.focus();
        return;
      }
      var code = app.pendingJoin;
      saveName(name);
      closeNameGate();
      if (code) startGuest(code);
    });

    var cancel = $("#name-gate-cancel"), input = $("#name-gate-input");
    $("#name-gate").addEventListener("keydown", function (e) {
      if (e.key === "Escape") { e.preventDefault(); cancel.click(); }
      if (e.key !== "Tab") return;
      if (e.shiftKey && e.target === input) { e.preventDefault(); cancel.focus(); }
      else if (!e.shiftKey && e.target === cancel) { e.preventDefault(); input.focus(); }
    });
    cancel.addEventListener("click", function () {
      closeNameGate();
      location.hash = "#/";
      showHome();
      $("#join-code").focus();
    });
  }

  // Account setup is an optional shortcut to YouTube, never a room prerequisite.
  // We cannot detect a YouTube login or attach an account to the embedded player.
  function setupYouTubeAccount() {
    $("#host-youtube-btn").addEventListener("click", function (event) {
      var panel = $("#youtube-setup-home");
      if (panel.open) return; // let the summary close normally
      event.preventDefault();
      panel.open = true;
      $(".youtube-sign-in", panel).focus();
    });
    $("#host-account-continue").addEventListener("click", function () { $("#host-btn").click(); });
    $$("[data-youtube-skip]").forEach(function (button) {
      button.addEventListener("click", function () {
        var panel = button.closest("details");
        panel.open = false;
        panel.querySelector("summary").focus();
      });
    });
  }

  function isTvDevice() {
    return /smart.?tv|android tv|googletv|hbbtv|tizen|web0s|webos|bravia|viera|roku|wanbo|t2 max|projector|xgimi|aft[bmst]/i.test(navigator.userAgent) ||
      /android\s+[4-9](?:\.\d+)?\b/i.test(navigator.userAgent);
  }

  function lowMemorySearch() {
    return app.role === "host" && $("#cfg-light-search").checked;
  }

  function setupTVPerformance() {
    var key = "kn:tv-performance";
    var saved = null;
    try { saved = localStorage.getItem(key); } catch (e) { /* storage unavailable */ }
    var tv = isTvDevice() || (navigator.deviceMemory > 0 && navigator.deviceMemory <= 2) || document.wasDiscarded === true;
    // Reduced Android user agents hide the model on many projectors. Default
    // non-phone Android hosts to light search. Each preference is independent.
    var light = $("#cfg-light-search");
    var lightPref = null;
    try { lightPref = localStorage.getItem("kn:light-search"); } catch (e) { /* private mode */ }
    light.checked = lightPref === null ? tv ||
      (/Android/i.test(navigator.userAgent) && !/Mobile/i.test(navigator.userAgent)) : lightPref === "1";
    light.addEventListener("change", function () {
      if (app.role === "host") cancelPendingSearch();
      try { localStorage.setItem("kn:light-search", light.checked ? "1" : "0"); } catch (e) { /* private mode */ }
    });
    var checkbox = $("#cfg-tv-performance");
    checkbox.checked = saved === null ? tv : saved === "1";
    function apply() { document.body.classList.toggle("tv-performance", checkbox.checked); }
    apply();
    checkbox.addEventListener("change", function () {
      apply();
      try { localStorage.setItem(key, checkbox.checked ? "1" : "0"); } catch (e) { /* storage unavailable */ }
    });
  }

  /* ---------------- the host's built-in keyboard ----------------
   * On a TV or tablet the system keyboard covers the video. The host's search
   * uses the app's own keyboard instead (osk.js), sized to the search panel,
   * so the room keeps watching and the results stay visible. On by default
   * for TVs and touch screens; a switch in Setup decides per device. */
  var searchKeyboard = null;
  var OSK_KEY = "kn:osk";

  function searchKeyboardWanted() {
    var box = $("#cfg-osk");
    return !!(box && box.checked && app.role === "host" &&
      $("#search-root").parentNode === $("#search-slot-room"));
  }

  function syncSearchKeyboard() {
    if (!searchKeyboard) return;
    var on = searchKeyboardWanted();
    searchKeyboard.setEnabled(on);
    var stageQ = $("#stage-q");
    stageQ.readOnly = on;
    if (on) stageQ.setAttribute("inputmode", "none"); else stageQ.removeAttribute("inputmode");
    // Open with the search tab; closed (and the invite QR back) everywhere else.
    if (on && app.tab === "search") searchKeyboard.open();
    else if (searchKeyboard.isOpen()) searchKeyboard.close();
  }

  function setupSearchKeyboard() {
    if (!KN.osk) return;
    var box = $("#cfg-osk");
    var saved = null;
    try { saved = localStorage.getItem(OSK_KEY); } catch (e) { /* storage unavailable */ }
    box.checked = saved === null ? KN.osk.preferredByDefault(isTvDevice()) : saved === "1";
    box.addEventListener("change", function () {
      try { localStorage.setItem(OSK_KEY, box.checked ? "1" : "0"); } catch (e) { /* storage unavailable */ }
      syncSearchKeyboard();
    });
    searchKeyboard = KN.osk.create($("#q"), $("#search-osk"), {
      onSubmit: runSearch,
      onToggle: function (open) {
        $("#search-root").classList.toggle("osk-active", open);
        document.body.classList.toggle("osk-open", open);
        queuePanelScroll();
      }
    });
    // The idle stage's search box hands over to the search tab and its keyboard.
    function toSearch(e) {
      if (!searchKeyboard.isEnabled()) return;
      if (e) e.preventDefault();
      switchTab("search");
      if (e && e.type === "keydown" && e.key && e.key.length === 1) {
        // Keep the first letter from a physical keyboard or a remote.
        $("#q").value = e.key;
        $("#q").focus();
      } else {
        var first = $("#search-osk .osk-key");
        if (first) first.focus();
      }
    }
    var stageQ = $("#stage-q");
    stageQ.addEventListener("click", toSearch);
    stageQ.addEventListener("keydown", function (e) {
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "Enter" || e.keyCode === 13 || (e.key && e.key.length === 1))) toSearch(e);
    });
    syncSearchKeyboard();
  }

  /* ---------------- paging the side panel (host screen) ----------------
   * A TV remote can walk down a long panel one control at a time; these two
   * buttons move a whole screenful, and show only while the open tab (search
   * results, Setup, the queue…) is longer than the space it has. Whatever
   * scrolls that tab is used: the side panel, or the result list itself while
   * the built-in keyboard takes the top of the search panel. */

  var HOST_LAYOUT = "(min-width: 660px) and (min-height: 340px) and (orientation: landscape)";
  var panelScrollFrame = 0;

  function panelScroller() {
    var node = app.tab === "search" ? $("#results") : $('.panel[data-panel="' + app.tab + '"]');
    while (node && node !== document.body) {
      var overflow = getComputedStyle(node).overflowY;
      if (overflow === "auto" || overflow === "scroll") return node;
      node = node.parentElement;
    }
    return null;
  }

  function syncPanelScroll() {
    panelScrollFrame = 0;
    var pill = $("#panel-scroll");
    if (!pill) return;
    var scroller = app.role === "host" && !!(global.matchMedia && global.matchMedia(HOST_LAYOUT).matches)
      ? panelScroller() : null;
    var show = !!scroller && scroller.scrollHeight > scroller.clientHeight + 4;
    if (!show) {
      if (!pill.hidden && pill.contains(document.activeElement)) {
        var tab = $('.tab[data-tab="' + app.tab + '"]');
        if (tab) tab.focus({ preventScroll: true });
      }
      pill.hidden = true;
      document.body.classList.remove("panel-scroll-on");
      return;
    }
    pill.hidden = false;
    document.body.classList.add("panel-scroll-on");
    var atTop = scroller.scrollTop <= 2;
    var atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
    pill.querySelector('[data-dir="-1"]').setAttribute("aria-disabled", String(atTop));
    pill.querySelector('[data-dir="1"]').setAttribute("aria-disabled", String(atEnd));
  }

  function queuePanelScroll() {
    if (!panelScrollFrame) panelScrollFrame = requestAnimationFrame(syncPanelScroll);
  }

  function setupPanelScroll() {
    var pill = $("#panel-scroll");
    if (!pill) return;
    pill.addEventListener("click", function (e) {
      var button = e.target.closest("button[data-dir]");
      var scroller = panelScroller();
      if (!button || !scroller || button.getAttribute("aria-disabled") === "true") return;
      var instant = reducedMotion() || document.body.classList.contains("tv-performance");
      scroller.scrollBy({
        top: Number(button.getAttribute("data-dir")) * Math.max(80, Math.round(scroller.clientHeight * 0.8)),
        behavior: instant ? "auto" : "smooth"
      });
    });
    var panels = $(".panels");
    // Scrolling, content arriving or leaving, a section opening, a resize.
    panels.addEventListener("scroll", queuePanelScroll, { passive: true });
    $("#results").addEventListener("scroll", queuePanelScroll, { passive: true });
    panels.addEventListener("toggle", queuePanelScroll, true);
    if (global.ResizeObserver) {
      var sizes = new ResizeObserver(queuePanelScroll);
      sizes.observe(panels);
      sizes.observe($("#results"));
      Array.prototype.forEach.call(panels.querySelectorAll(".panel"), function (panel) { sizes.observe(panel); });
    }
    if (global.MutationObserver) new MutationObserver(queuePanelScroll).observe(panels, { childList: true, subtree: true });
    global.addEventListener("resize", queuePanelScroll);
  }

  /* ---------------- the host's screen background ----------------
   * The host can put its own picture or looping video on the stage. It shows
   * while nothing is playing and while a song is paused, fading in and out
   * over the video (3 s by default), in fullscreen and in the normal view.
   * The file lives on the host device only (backdrop.js).
   *
   * A co-host can set it from a phone: the file is prepared there (pictures
   * scaled down, videos held to 10 s and 20 MB), sent down the room channel
   * in acknowledged pieces, and checked by the host before it replaces
   * anything. A co-host's Setup mirrors the host's choice through the room
   * state (`state.backdrop`), which carries a name, never the file. */
  var backdrop = { url: null, kind: null, name: "", fit: "fill", fade: 3, shown: false, pauseTimer: null, busy: "" };
  var FADE_CHOICES = [0, 1, 2, 3, 5, 8, 10];
  var BACKDROP_STALE_MS = 30000;
  var backdropEdits = 0;        // each choose or remove; a slower, older answer is ignored
  var incomingBackdrop = null;  // host: a co-host's file on its way
  var sendingBackdrop = null;   // co-host: this phone's file on its way

  function backdropInfo() {
    return {
      kind: backdrop.url ? backdrop.kind : null,
      name: backdrop.url ? backdrop.name : "",
      fit: backdrop.fit,
      fade: backdrop.fade
    };
  }

  /** Tell the co-hosts. A render (inside the broadcast) copies the current
   * choice into the room state. */
  function publishBackdrop() {
    if (app.role === "host" && app.state) broadcastState();
  }

  function backdropWanted() {
    var s = app.state;
    if (app.role !== "host" || !backdrop.url || !s) return false;
    var status = s.player.status;
    if (!s.now || status === "idle" || status === "paused") return true;
    // A song starting from the idle screen keeps the background until it
    // actually plays; buffering in the middle of a song never brings it back.
    return status === "loading" && backdrop.shown;
  }

  function updateBackdrop() {
    if (app.role === "host" && app.state) app.state.backdrop = backdropInfo();
    renderBackdropSetup();
    var layer = $("#stage-backdrop");
    if (!layer) return;
    var want = backdropWanted();
    var stage = $("#stage");
    stage.classList.toggle("has-backdrop", !!backdrop.url && app.role === "host");
    stage.classList.toggle("backdrop-on", want);
    if (want === backdrop.shown) return;
    backdrop.shown = want;
    layer.classList.toggle("on", want);
    var video = layer.querySelector("video");
    clearTimeout(backdrop.pauseTimer);
    if (!video) return;
    if (want) {
      var played = video.play();
      if (played && played.catch) played.catch(function () { /* stays on its first frame */ });
    } else {
      // Let it keep moving while it fades, then stop spending the CPU on it.
      backdrop.pauseTimer = setTimeout(function () { if (!backdrop.shown) video.pause(); }, backdrop.fade * 1000 + 100);
    }
  }

  function paintBackdrop() {
    var layer = $("#stage-backdrop");
    if (!layer) return;
    layer.style.setProperty("--backdrop-fade", backdrop.fade + "s");
    layer.setAttribute("data-fit", backdrop.fit);
    var old = layer.querySelector("video");
    if (old) { old.pause(); old.removeAttribute("src"); old.load(); }
    layer.innerHTML = "";
    if (backdrop.url && backdrop.kind === "video") {
      var video = el("video", { class: "stage-backdrop-media", src: backdrop.url, preload: "auto", playsinline: "", "aria-hidden": "true" });
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      layer.appendChild(video);
    } else if (backdrop.url) {
      var image = el("div", { class: "stage-backdrop-media stage-backdrop-image" });
      image.style.backgroundImage = "url(\"" + backdrop.url + "\")";
      layer.appendChild(image);
    }
    // Start from hidden so a new file fades in like any other change.
    backdrop.shown = false;
    layer.classList.remove("on");
    updateBackdrop();
  }

  function renderBackdropSetup() {
    var section = $("#backdrop-setup");
    if (!section || !KN.backdrop) return;
    var host = app.role === "host";
    var info = host ? backdropInfo()
      : (app.state && app.state.backdrop) || { kind: null, name: "", fit: KN.backdrop.DEFAULTS.fit, fade: KN.backdrop.DEFAULTS.fade };
    var has = !!info.kind;
    var busy = host ? backdrop.busy : (sendingBackdrop ? sendingBackdrop.status : "");
    $("#backdrop-name").textContent = busy ||
      (has ? (info.kind === "video" ? "Video: " : "Picture: ") + (info.name || "your file") : "No background");
    var preview = $("#backdrop-preview");
    preview.classList.toggle("has-file", has);
    preview.style.backgroundImage = host && has && info.kind === "image" ? "url(\"" + backdrop.url + "\")" : "";
    $("#backdrop-about").textContent = host
      ? "Your own picture or looping video on this screen while nothing is playing or the song is paused. It stays on this device."
      : "Put a picture or a short looping video from this phone on the host screen, shown while nothing is playing or the song is paused. Videos: up to 10 seconds and 20 MB.";
    var remove = $("#backdrop-remove");
    remove.hidden = !has || !!busy;
    var choose = $("#backdrop-choose");
    choose.textContent = host ? (has ? "Change" : "Choose image or video") : (has ? "Change from this phone" : "Choose from this phone");
    choose.disabled = !host && !!sendingBackdrop;
    var progress = $("#backdrop-progress");
    var fraction = host
      ? (incomingBackdrop ? incomingBackdrop.fraction() : null)
      : (sendingBackdrop && sendingBackdrop.sender ? sendingBackdrop.progress : null);
    progress.hidden = fraction === null;
    if (fraction !== null) progress.value = fraction;
    var fit = $("#backdrop-fit");
    var fade = $("#backdrop-fade");
    if (document.activeElement !== fit) fit.value = info.fit;
    if (document.activeElement !== fade) fade.value = String(info.fade);
    var note = $("#backdrop-note");
    var tiledVideo = info.kind === "video" && info.fit === "tile";
    note.hidden = !tiledVideo;
    note.textContent = tiledVideo ? "Tile repeats pictures. A video is fitted to the screen instead." : "";
  }

  function setBackdropFile(rec) {
    if (backdrop.url) URL.revokeObjectURL(backdrop.url);
    backdrop.url = rec ? URL.createObjectURL(rec.blob) : null;
    backdrop.kind = rec ? rec.kind : null;
    backdrop.name = rec ? rec.name : "";
    paintBackdrop();
    publishBackdrop();
  }

  function storeBackdropSettings() {
    KN.backdrop.saveSettings({ fit: backdrop.fit, fade: backdrop.fade });
  }

  /* Host only: the changes themselves, whoever asked for them. */
  function setBackdropFit(value) {
    if (KN.backdrop.FITS.indexOf(value) < 0) return;
    backdrop.fit = value;
    storeBackdropSettings();
    $("#stage-backdrop").setAttribute("data-fit", value);
    renderBackdropSetup();
    publishBackdrop();
  }

  function setBackdropFade(value) {
    value = Number(value);
    if (FADE_CHOICES.indexOf(value) < 0) return;
    backdrop.fade = value;
    storeBackdropSettings();
    $("#stage-backdrop").style.setProperty("--backdrop-fade", value + "s");
    renderBackdropSetup();
    publishBackdrop();
  }

  /** Keep a file and show it. Rejects with "stale" when a newer choice or a
   * removal overtook it, or with backdrop.js's reasons. */
  function saveBackdropFile(file) {
    var edit = ++backdropEdits;
    backdrop.busy = "Saving…";
    renderBackdropSetup();
    return KN.backdrop.saveFile(file).then(function (rec) {
      if (edit !== backdropEdits) throw new Error("stale");   // replaced or removed meanwhile
      backdrop.busy = "";
      setBackdropFile(rec);
      return rec;
    }, function (err) {
      if (edit === backdropEdits) { backdrop.busy = ""; renderBackdropSetup(); }
      throw err;
    });
  }

  /** Off the screen at once; resolves true once the device has let go of the
   * file, so a reload straight after cannot bring it back. */
  function removeBackdropFile() {
    var edit = ++backdropEdits;
    backdrop.busy = "Removing…";
    setBackdropFile(null);
    return KN.backdrop.clearFile().then(function () {
      if (edit !== backdropEdits) return false;
      backdrop.busy = "";
      renderBackdropSetup();
      return true;
    });
  }

  function backdropProblem(code) {
    return {
      unsupported: "Choose a picture or a video file.",
      "too-long": "That video is longer than 10 seconds. Trim it to a short loop and try again.",
      "too-big": "That file is too big. Videos can be up to 20 MB: record in 1080p or 720p, or trim it.",
      unreadable: "This phone could not read that file. Try another picture or video.",
      unplayable: "The host screen cannot play that file. Try a picture, or an MP4 video.",
      busy: "Someone else is sending a background right now. Try again in a moment.",
      quota: "The host screen has no room to keep that file. Try a smaller one.",
      offline: "The connection to the room dropped while sending. Try again.",
      stalled: "The host screen stopped answering. Try again.",
      lost: "The host screen lost track of that file. Try again."
    }[code] || "The background could not be set.";
  }

  function asFile(blob, name, type) {
    try { return new File([blob], name, { type: type }); } catch (e) { /* older browsers */ }
    blob.name = name;
    return blob;
  }

  /* ---- host: a co-host's file arriving ---- */

  function dropIncomingBackdrop() {
    if (!incomingBackdrop) return;
    incomingBackdrop = null;
    backdrop.busy = "";
    renderBackdropSetup();
  }

  function onBackdropCommand(link, data) {
    var who = app.guestNames[link.id] || "A co-host";
    var incoming = incomingBackdrop;
    function reply(op, extra) {
      var msg = { type: MSG.BACKDROP, op: op, id: data.id };
      if (extra) Object.keys(extra).forEach(function (k) { msg[k] = extra[k]; });
      link.send(msg);
    }
    function theirs() { return incoming && incoming.id === data.id && incoming.linkId === link.id; }

    switch (data.op) {
      case "begin": {
        var problem = KN.backdrop.checkOffer(data);
        if (problem) return reply("fail", { reason: problem });
        if (incoming && incoming.linkId !== link.id && Date.now() - incoming.last < BACKDROP_STALE_MS) {
          return reply("fail", { reason: "busy" });
        }
        incomingBackdrop = KN.backdrop.createReceiver({
          id: data.id, name: String(data.name || "").slice(0, 80), mime: data.mime, kind: data.kind, size: data.size
        });
        incomingBackdrop.linkId = link.id;
        backdrop.busy = "Receiving from " + who + "…";
        renderBackdropSetup();
        toast(who + " is sending a background…");
        return reply("ready");
      }
      case "chunk": {
        if (!theirs()) return reply("fail", { reason: "lost" });
        var bad = incoming.add(data.seq, data.data);
        if (bad) { dropIncomingBackdrop(); return reply("fail", { reason: bad }); }
        renderBackdropSetup();
        return reply("ack", { seq: data.seq });
      }
      case "end": {
        if (!theirs()) return reply("fail", { reason: "lost" });
        incomingBackdrop = null;
        if (!incoming.complete()) { backdrop.busy = ""; renderBackdropSetup(); return reply("fail", { reason: "lost" }); }
        var meta = incoming.meta;
        var blob = incoming.blob();
        backdrop.busy = "Checking it plays…";
        renderBackdropSetup();
        KN.backdrop.probe(blob, meta.kind).then(function (info) {
          // Some files (WebM recorded in a browser) do not know their length
          // until played through; the phone measured it before sending, and
          // the size limit holds regardless.
          if (meta.kind === "video" && isFinite(info.duration) &&
              info.duration > KN.backdrop.LIMITS.videoSeconds + 0.5) throw new Error("too-long");
        }, function (err) {
          // A screen too busy to answer in time is not a refusal; a decoder
          // that says no is.
          if (!err || err.message !== "timeout") throw err;
        }).then(function () {
          return saveBackdropFile(asFile(blob, meta.name || (meta.kind === "video" ? "video" : "picture"), meta.mime));
        }).then(function () {
          toast("Background from " + who + " is set", "ok");
          reply("done");
        }, function (err) {
          var code = (err && err.message) || "failed";
          if (code !== "stale") { backdrop.busy = ""; renderBackdropSetup(); }
          reply("fail", { reason: code === "stale" ? "busy" : code });
        });
        return;
      }
      case "cancel":
        if (theirs()) dropIncomingBackdrop();
        return;
      case "remove":
        removeBackdropFile().then(function (done) { if (done) toast(who + " removed the background"); });
        return;
      case "set":
        if (data.fit !== undefined) setBackdropFit(String(data.fit));
        if (data.fade !== undefined) setBackdropFade(data.fade);
        return;
    }
  }

  /* ---- co-host: sending this phone's file ---- */

  function sendBackdropFromPhone(file) {
    if (sendingBackdrop) return;
    var job = { status: "Getting it ready…", progress: 0, sender: null };
    sendingBackdrop = job;
    renderBackdropSetup();
    KN.backdrop.prepare(file).then(function (ready) {
      if (sendingBackdrop !== job) throw new Error("cancelled");
      job.sender = KN.backdrop.createSender(ready, function (msg) {
        msg.type = CMD.BACKDROP;
        return app.role === "guest" && !!app.net && app.net.send(msg) === true;
      }, function (fraction) {
        job.progress = fraction;
        job.status = "Sending to the screen… " + Math.round(fraction * 100) + "%";
        if (sendingBackdrop === job) renderBackdropSetup();
      });
      job.status = "Sending to the screen… 0%";
      renderBackdropSetup();
      return job.sender.start();
    }).then(function () {
      if (sendingBackdrop !== job) return;
      sendingBackdrop = null;
      renderBackdropSetup();
      toast("Background set on the host screen", "ok");
    }, function (err) {
      if (sendingBackdrop !== job) return;
      sendingBackdrop = null;
      renderBackdropSetup();
      var code = err && err.message;
      if (code !== "cancelled") toast(backdropProblem(code), "warn");
    });
  }

  function stopSendingBackdrop() {
    var job = sendingBackdrop;
    sendingBackdrop = null;
    if (job && job.sender) job.sender.cancel();
  }

  function setupBackdrop() {
    if (!KN.backdrop) return;
    var saved = KN.backdrop.loadSettings();
    backdrop.fit = saved.fit;
    backdrop.fade = saved.fade;
    var fit = $("#backdrop-fit");
    var fade = $("#backdrop-fade");

    $("#backdrop-choose").addEventListener("click", function () { $("#backdrop-file").click(); });
    $("#backdrop-file").addEventListener("change", function () {
      var file = this.files && this.files[0];
      this.value = "";
      if (!file) return;
      if (app.role === "guest") { sendBackdropFromPhone(file); return; }
      saveBackdropFile(file).then(function (rec) {
        toast(rec.kept ? "Background set" : "Background set for now. This browser will not keep it after a reload.", rec.kept ? "ok" : "warn");
      }, function (err) {
        var why = err && err.message;
        if (why === "stale") return;
        toast(why === "unsupported" ? "Choose a picture or a video file." :
          why === "quota" ? "That file is too big to keep on this device. Try a smaller picture or a shorter video." :
          "The background could not be saved.", "warn");
      });
    });
    $("#backdrop-remove").addEventListener("click", function () {
      $("#backdrop-choose").focus();
      if (app.role === "guest") { dispatch({ type: CMD.BACKDROP, op: "remove" }); return; }
      removeBackdropFile().then(function (done) { if (done) toast("Background removed"); });
    });
    fit.addEventListener("change", function () {
      if (app.role === "guest") dispatch({ type: CMD.BACKDROP, op: "set", fit: fit.value });
      else setBackdropFit(fit.value);
    });
    fade.addEventListener("change", function () {
      if (app.role === "guest") dispatch({ type: CMD.BACKDROP, op: "set", fade: Number(fade.value) || 0 });
      else setBackdropFade(fade.value);
    });

    paintBackdrop();
    var edit = backdropEdits;
    KN.backdrop.loadFile().then(function (rec) {
      if (edit === backdropEdits && rec && rec.kind) setBackdropFile(rec);
    });
  }

  /* ---------------- routing ---------------- */

  function route(restore) {
    var hash = location.hash || "#/";
    var m = hash.match(/^#\/r\/([A-Za-z0-9]+)/);

    if (m) {
      var code = KN.net.normalizeCode(m[1]);
      if (code.length !== 6) {
        toast("That room code is not valid.", "warn");
        location.hash = "#/";
        return;
      }
      if (app.role && app.state && app.state.code === code) {
        if (app.role === "guest" && !guestReady() && app.net && app.net.retryNow) app.net.retryNow();
        return;
      }
      if (app.pendingJoin === code) return;   // the name gate is already up for it
      var owner = load(STORE.host);
      if (!app.role && owner && owner.code === code) {
        history.replaceState(null, "", "#/host");
        startHost(code, owner);
        return;
      }
      if (app.role) {
        // Fully leave the previous room before asking for the new guest name.
        // Otherwise its stopped connection can keep the reconnect screen open.
        leave();
        history.replaceState(null, "", "#/r/" + code);
      }
      var returning = load(STORE.guest);
      if (returning && returning.code === code && loadName()) startGuest(code);
      else enterRoom(code);
      return;
    }
    if (hash.indexOf("#/stats") === 0) {
      // Statistics are about nights you have had, not the one you are in.
      if (app.role) { location.hash = app.role === "host" ? "#/host" : "#/r/" + app.state.code; return; }
      showStats();
      return;
    }
    if (hash.indexOf("#/library") === 0) {
      // Reachable mid-room too: leaving the room to browse would be absurd, so
      // in that case the Library tab is the right destination instead.
      if (app.role) { switchTab("library"); location.hash = app.role === "host" ? "#/host" : "#/r/" + app.state.code; return; }
      showLibrary();
      return;
    }
    if (hash.indexOf("#/host") === 0) {
      if (app.role === "host") return;
      // Landing on #/host after a refresh should pick the room back up, not
      // silently mint a new code and strand everyone holding the old one.
      var saved = load(STORE.host);
      startHost(saved ? saved.code : KN.net.makeCode(), saved);
      return;
    }
    if (app.role) return; // stay in the room; the room's Leave button routes out
    // A discarded mobile tab can reopen at the site's root. Restore only on
    // initial boot, so visiting Home deliberately never starts a room.
    if (restore === true) {
      var host = load(STORE.host);
      var guest = load(STORE.guest);
      if (host) {
        history.replaceState(null, "", "#/host");
        startHost(host.code, host);
        return;
      }
      if (guest && loadName()) {
        history.replaceState(null, "", "#/r/" + guest.code);
        startGuest(guest.code);
        return;
      }
    }
    showHome();
  }

  /* ---------------- boot ---------------- */

  function boot() {
    // home screen
    $("#host-btn").addEventListener("click", function () {
      if (app.role === "host") return;
      forget(STORE.host);           // an explicit "start a room" means a fresh one
      history.replaceState(null, "", "#/host");
      startHost(KN.net.makeCode());
    });

    $("#join-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var name = $("#join-name").value.slice(0, 24).trim();
      if (!name) {
        toast("Enter a name before you join.", "warn");
        $("#join-name").focus();
        return;
      }
      var code = KN.net.normalizeCode($("#join-code").value);
      if (code.length !== 6) { toast("Room codes are 6 characters.", "warn"); $("#join-code").focus(); return; }
      saveName(name);
      location.hash = "#/r/" + code;
    });

    $("#join-code").addEventListener("input", function () {
      this.value = KN.net.normalizeCode(this.value);
    });

    $("#resume-btn").addEventListener("click", function () {
      if (!app.resume) return;
      var r = app.resume;
      if (r.kind === "host") {
        history.replaceState(null, "", "#/host");
        startHost(r.data.code, r.data);
      } else {
        location.hash = "#/r/" + r.data.code;
      }
    });
    $("#resume-dismiss").addEventListener("click", function () {
      forget(STORE.host);
      forget(STORE.guest);
      showHome();
    });

    // room chrome
    $("#leave-btn").addEventListener("click", function () {
      if (app.role === "host") {
        $("#leave-room-confirm").hidden = false;
        $("#leave-room-cancel").focus();
        return;
      }
      leave();
    });
    $("#retry-btn").addEventListener("click", function () { if (app.net) app.net.retryNow(); });
    $("#guest-retry").addEventListener("click", function () { if (app.net) app.net.retryNow(); });
    $("#guest-leave").addEventListener("click", function () { if (app.role === "guest") leave(); });
    $("#guest-reconnect").addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var retry = $("#guest-retry"), leaveButton = $("#guest-leave");
      // Before Retry appears, Leave is the only control: keep focus inside.
      if (retry.hidden) {
        e.preventDefault();
        (document.activeElement === leaveButton ? $("#guest-reconnect .modal") : leaveButton).focus();
        return;
      }
      if (e.shiftKey && document.activeElement === retry) { e.preventDefault(); leaveButton.focus(); }
      else if (!e.shiftKey && document.activeElement === leaveButton) { e.preventDefault(); retry.focus(); }
    });
    document.addEventListener("focusin", function (e) {
      var overlay = $("#guest-reconnect");
      if (!overlay.hidden && !overlay.contains(e.target)) focusReconnect();
    });
    global.addEventListener("offline", function () {
      if (app.role === "guest") { app.guestSynced = false; renderConnection(); }
    });
    global.addEventListener("online", function () {
      if (app.role === "guest") renderConnection();
    });

    $("#copy-room").addEventListener("click", function () { $("#copy-btn").click(); });
    $("#rail-share").addEventListener("click", function () { $("#share-btn").click(); });
    $("#copy-btn").addEventListener("click", function () {
      var url = joinUrl();
      var done = function () { toast("Join link copied"); };
      if (navigator.clipboard) navigator.clipboard.writeText(url).then(done, function () { prompt("Copy this link:", url); });
      else prompt("Copy this link:", url);
    });

    $("#share-btn").addEventListener("click", function () {
      if (navigator.share) {
        navigator.share({ title: "KaraokeNatin room " + app.state.code, url: joinUrl() }).catch(function () { /* dismissed */ });
      } else {
        $("#copy-btn").click();
      }
    });

    $("#name-input").addEventListener("change", function () {
      var name = this.value.slice(0, 24).trim();
      if (!name) {
        this.value = app.name;
        toast("Your name cannot be empty.", "warn");
        return;
      }
      if (saveName(name)) toast("Name saved");
      else this.value = app.name;
    });

    // transport
    $("#play-btn").addEventListener("click", function () {
      dispatch({ type: app.state.player.status === "playing" ? CMD.PAUSE : CMD.PLAY });
    });
    $("#skip-btn").addEventListener("click", function () { dispatch({ type: CMD.SKIP }); });
    $("#restart-btn").addEventListener("click", function () { dispatch({ type: CMD.RESTART }); });
    $("#mute-btn").addEventListener("click", function () {
      dispatch({ type: CMD.MUTE, on: !app.state.player.muted });
    });
    $("#seek").addEventListener("input", function () { paintRange(this); });
    $("#vol").addEventListener("input", function () {
      paintRange(this);
      dispatch({ type: CMD.VOLUME, v: Number(this.value) });
    });
    $("#seek").addEventListener("change", function () {
      dispatch({ type: CMD.SEEK, t: Number(this.value) });
    });
    $("#clear-btn").addEventListener("click", function () {
      if (confirm("Clear the whole queue?")) dispatch({ type: CMD.CLEAR });
    });

    // The click itself is the user gesture the browser was holding out for.
    $("#tap-to-play").addEventListener("click", function () {
      this.hidden = true;
      if (app.player) app.player.play();
    });

    $("#fs-btn").addEventListener("click", toggleFullscreen);
    $("#mini-btn").addEventListener("click", function () {
      setMiniPlayer(!document.body.classList.contains("player-mini"));
      this.scrollIntoView({ block: "nearest" });
    });
    $("#find-song").addEventListener("click", function () {
      switchTab("search");
      $("#q").focus();
    });

    /* ---- room setup ---- */
    Object.keys(CFG_FIELDS).forEach(function (id) {
      $("#" + id).addEventListener("change", pushConfig);
    });

    /* ---- the idle stage doubles as a search box ----
     * A host screen with an empty queue used to be a black rectangle with the
     * search two tabs away. Typing here is the same search; the results panel
     * comes forward on the first keystroke so the answer is never hidden
     * behind the thing that asked for it. */
    var stageQ = $("#stage-q");
    stageQ.addEventListener("input", function () {
      $("#q").value = this.value;
      searchEdited();
      if (this.value && app.tab !== "search") switchTab("search");
    });
    $("#stage-search").addEventListener("submit", function (e) {
      e.preventDefault();
      $("#q").value = stageQ.value;
      switchTab("search");
      if (!stageQ.value.trim()) { $("#q").focus(); return; }
      runSearch();
      stageQ.value = "";
    });

    // The wide invite rail shows the same code/QR as the fullscreen corner
    // badges — hide it whenever the stage actually goes fullscreen, however
    // that was triggered (the button, Esc, browser chrome, F11…).
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("webkitfullscreenchange", syncFullscreen);
    syncFullscreen();

    // search
    $("#q").addEventListener("input",searchEdited);
    $("#search-root").addEventListener("focusin",function (e) { searchFocus = e.target; });
    $("#search-form").addEventListener("submit", function (e) { e.preventDefault(); runSearch(); });

    /* ---- library ---- */
    $("#library-btn").addEventListener("click", function () { location.hash = "#/library"; });
    $("#lib-back").addEventListener("click", function () { location.hash = "#/"; });

    /* ---- statistics ---- */
    $("#stats-btn").addEventListener("click", function () { location.hash = "#/stats"; });
    $("#stats-back").addEventListener("click", function () { location.hash = "#/"; });
    $("#stats-clear").addEventListener("click", function () {
      if (!confirm("Erase every statistic stored on this device? This cannot be undone.")) return;
      KN.stats.clear();
      renderStats();
      renderStatsTeaser();
      toast("Your statistics were erased.");
    });

    /* ---- games ---- */
    $("#roulette-queue").addEventListener("click", function () {
      dispatch({ type: CMD.GAME_QUEUE });
    });
    $("#roulette-clear").addEventListener("click", function () {
      var pool = (app.state.roulette && app.state.roulette.pool) || [];
      if (!pool.length || !confirm("Empty the roulette pot?")) return;
      pool.slice().forEach(function (e) { dispatch({ type: CMD.GAME_REMOVE, rid: e.rid }); });
    });
    $("#cfg-roulette-host").addEventListener("change", function () {
      dispatch({ type: CMD.GAME_CONFIG, includeHost: this.checked });
    });
    $("#cfg-roulette-keep").addEventListener("change", function () {
      dispatch({ type: CMD.GAME_CONFIG, keepPicked: this.checked });
    });
    $("#spin-again-yes").addEventListener("click", function () { castSpinVote("yes"); });
    $("#spin-again-no").addEventListener("click", function () { castSpinVote("no"); });

    $("#roulette-open").addEventListener("click", function () { toggleRoulette(); });
    $("#roulette-close").addEventListener("click", closeRoulette);
    $("#roulette-modal").addEventListener("click", function (e) { if (e.target === this) closeRoulette(); });
    $("#picker-roulette").addEventListener("click", function () {
      if (!app.pickerSong) return;
      dispatch({ type: CMD.GAME_ADD, video: app.pickerSong });
      if (app.role !== "host") toast("Sent “" + app.pickerSong.title + "” to the roulette");
      closePicker();
    });

    $$(".lib-tab").forEach(function (b) {
      b.addEventListener("click", function () {
        $$(".lib-tab").forEach(function (o) {
          var on = o === b;
          o.classList.toggle("on", on);
          o.setAttribute("aria-selected", String(on));
        });
        $$(".lib-panel").forEach(function (p) { p.hidden = p.dataset.libpanel !== b.dataset.libtab; });
      });
    });

    $("#new-playlist-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var input = $("#new-playlist-name");
      var name = input.value.trim();
      if (!name) return;
      var p = LIB.createPlaylist(name);
      app.openPlaylists[p.pid] = true;
      input.value = "";
      renderLibrary();
      toast("Created “" + p.name + "”");
    });

    $("#lib-export").addEventListener("click", function () {
      var blob = new Blob([LIB.exportAll()], { type: "application/json" });
      var a = el("a", { href: URL.createObjectURL(blob), download: "karaokenatin-library.json" });
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    });

    $("#lib-import").addEventListener("click", function () { $("#lib-import-file").click(); });
    $("#lib-import-file").addEventListener("change", function () {
      var file = this.files && this.files[0];
      this.value = "";
      if (!file) return;
      file.text().then(
        function (text) { finishImport(text); },
        function () { toast("Could not read that file.", "warn"); }
      );
    });

    /* ---- sharing a library ---- */
    $("#lib-share").addEventListener("click", openLibShare);
    $("#libshare-close").addEventListener("click", closeLibShare);
    $("#libshare").addEventListener("click", function (e) { if (e.target === this) closeLibShare(); });
    $("#ls-send").addEventListener("click", sendLibraryFile);
    $("#ls-qr").addEventListener("click", showLibQr);
    $("#ls-scan").addEventListener("click", startScan);
    $("#ls-scan-stop").addEventListener("click", function () { stopScan(); lsPhase("menu"); });
    $("#ls-prev").addEventListener("click", function () { stopAuto(); stepShare(-1); });
    $("#ls-next").addEventListener("click", function () { stopAuto(); stepShare(1); });
    $("#ls-auto").addEventListener("click", toggleAuto);

    $("#dupes-close").addEventListener("click", function () { $("#dupes").hidden = true; pendingImport = null; });
    $("#dupes").addEventListener("click", function (e) { if (e.target === this) { this.hidden = true; pendingImport = null; } });
    $("#dupes-skip").addEventListener("click", function () {
      $("#dupes").hidden = true;
      if (pendingImport) runImport(pendingImport, "skip");
      pendingImport = null;
    });
    $("#dupes-again").addEventListener("click", function () {
      $("#dupes").hidden = true;
      if (pendingImport) runImport(pendingImport, "again");
      pendingImport = null;
    });

    LIB.onChange(function (kind, detail) {
      if (kind === "error") toast(detail, "warn");
    });

    /* ---- add-to-playlist picker ---- */
    $("#picker-close").addEventListener("click", closePicker);
    $("#picker").addEventListener("click", function (e) { if (e.target === this) closePicker(); });
    $("#picker-new").addEventListener("submit", function (e) {
      e.preventDefault();
      var name = $("#picker-new-name").value.trim();
      if (!name || !app.pickerSong) return;
      var p = LIB.createPlaylist(name);
      LIB.addToPlaylist(p.pid, app.pickerSong);
      toast("Added to “" + p.name + "”");
      closePicker();
      renderLibrary();
    });

    /* ---- invite rail ---- */
    $("#rail-toggle").addEventListener("click", function () {
      app.railOpen = !app.railOpen;
      syncRailToggle();
    });

    var openGuide = setupInfoDialog($("#guide"));
    $("#guide-btn").addEventListener("click", function () { openGuide(this); });
    var openDisclaimer = setupInfoDialog($("#disclaimer"));
    $$(".disclaimer-open").forEach(function (b) {
      b.addEventListener("click", function () { openDisclaimer(b); });
    });

    document.addEventListener("keydown", function (e) {
      if (!$("#guest-reconnect").hidden) return;
      if (e.key !== "Escape") return;
      if (windowStage) { e.preventDefault(); setWindowStage(false); return; }
      if (!$("#leave-room-confirm").hidden) { e.preventDefault(); closeLeaveConfirmation(); return; }
      if (!$("#picker").hidden) closePicker();
      else if (!$("#roulette-modal").hidden) closeRoulette();
      else if (!$("#dupes").hidden) { $("#dupes").hidden = true; pendingImport = null; }
      else if (!$("#libshare").hidden) closeLibShare();
    });
    $$(".tab").forEach(function (b) {
      b.addEventListener("click", function () { switchTab(b.dataset.tab); });
    });

    /* The fullscreen corner code is sized off the viewport, and the Invite tab
     * disappears at the width where the invite rail takes over — so both have
     * to be revisited when the window changes shape. */
    var resizeTimer = null;
    global.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (!app.state) return;
        renderShare();
        // A window dragged across the phone breakpoint has to re-home the
        // roulette, or it stays a sheet on a desktop or an inline panel on a
        // phone — whichever it was when it opened.
        if (rouletteOpen()) openRoulette();
        var tab = $(".tab[data-tab='" + app.tab + "']");
        // On wide screens the QR rail replaces the Invite tab.
        if (tab && app.tab === "share" && !windowStage && tab.offsetParent === null) switchTab("queue");
      }, 200);
    });

    global.addEventListener("hashchange", route);
    function persistSession() {
      if (app.role === "host") persistHost();
      if (app.role === "guest") persistGuest();
      // A room that ends because the tab did still had a length; record it
      // rather than leaving an open session growing forever.
      if (app.role && KN.stats) KN.stats.touchSession();
    }
    global.addEventListener("beforeunload", persistSession);
    global.addEventListener("pagehide", persistSession);
    document.addEventListener("visibilitychange", function () { if (document.hidden) persistSession(); });

    paintIcons();
    if (KN.sound) KN.sound.arm();
    setupTheme();
    setupNameGate();
    setupLeaveConfirmation();
    setupStageControls();
    if (global.ResizeObserver) {
      var head = $("#view-room .room-head");
      new ResizeObserver(function () {
        $("#view-room").style.setProperty("--head-height", head.offsetHeight + "px");
      }).observe(head);
    }
    setupYouTubeAccount();
    setupTVPerformance();
    setupSearchKeyboard();
    setupPanelScroll();
    setupBackdrop();
    setupUpdateUI();
    startLocalClock();
    startCurfewWatch();
    setupInstall();
    route(true);
  }

  /* The host ticks off the real player position; a guest only hears about it
   * every couple of seconds, so it advances its own copy in between to keep
   * the progress bar from stuttering. */
  function startLocalClock() {
    setInterval(function () {
      if (app.role !== "guest" || !app.state) return;
      if (app.state.spinOffer) renderSpinOffer();
      if (app.state.player.status !== "playing") return;
      var d = app.state.player.duration || 0;
      app.state.player.time = d ? Math.min(d, app.state.player.time + 1) : app.state.player.time + 1;
      renderProgress();
    }, 1000);
  }

  /* The live room, for the end-to-end suites and for anyone poking at a room
   * from the browser console. Nothing here is a secret the page does not
   * already show — a room's only secret is its code, and that is printed on
   * the wall. */
  KN.app = app;
  KN.refresh = render;

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})(typeof window !== "undefined" ? window : globalThis);
