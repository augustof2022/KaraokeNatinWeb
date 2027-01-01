// Optional room transport. The server routes messages, the host still owns
// approvals, commands, the player and the only authoritative queue.
(function (global) {
  "use strict";
  var KN = global.KN = global.KN || {};
  var base = global.KN_ROOM_ENDPOINT;
  if (!base || !global.WebSocket || !global.crypto || !global.crypto.getRandomValues) return;

  function socket(code, auth, handlers) {
    var ws, ready = false, ended = false, pending = null, heartbeat, deadline;
    function open() { return !ended && ready && ws && ws.readyState === 1; }
    function finish(reason, silent) {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      if (pending) pending(false);
      try { if (ws) ws.close(); } catch (e) {}
      if (!silent) handlers.close(reason);
    }
    function send(frame) {
      if (!open()) return false;
      try {
        if (ws.bufferedAmount < 2097152) { ws.send(JSON.stringify(frame)); return true; }
      } catch (e) {}
      finish("congested");
      return false;
    }
    function timeout() { finish("timeout"); }
    // Guest probes traverse the host as well. A healthy edge connection
    // alone cannot tell a returning phone that its projector is listening.
    function probe() {
      if (!open()) return Promise.resolve(false);
      if (pending) pending(false);
      return new Promise(function (resolve) {
        pending = resolve;
        clearTimeout(deadline);
        deadline = setTimeout(timeout, 4000);
        send([handlers.host ? "ping" : "probe"]);
      });
    }
    deadline = setTimeout(timeout, 4000);
    try {
      ws = new global.WebSocket(base + "/v1/" + code, ["kn1", auth]);
      ws.onmessage = function (event) {
        if (ended) return;
        var frame;
        try { frame = JSON.parse(event.data); } catch (e) { finish("protocol"); return; }
        if (!ready) {
          if (frame[0] !== "ready") { finish("protocol"); return; }
          ready = true;
          clearTimeout(deadline);
          heartbeat = setInterval(function () { if (!pending && !document.hidden) probe(); }, 20000);
          handlers.ready(frame[1]);
        } else if (frame[0] === "pong") {
          clearTimeout(deadline);
          if (pending) pending(true);
          pending = null;
        } else handlers.message(frame);
      };
      ws.onerror = function () { finish("unavailable"); };
      ws.onclose = function (e) { finish(e.code); };
    } catch (e) { setTimeout(timeout, 0); }
    return { isOpen:open, send:send, recover:probe, destroy:function () { finish("stop",true); } };
  }

  function host(code, secret, events) {
    var routes = Object.create(null);
    var connection, retry, stopped = false, failures = 0, pausedUntil = 0;
    function remove(route) {
      var link = routes[route];
      if (!link) return;
      delete routes[route];
      events.left(link);
    }
    function connect() {
      if (stopped || connection || Date.now() < pausedUntil) return;
      clearTimeout(retry);
      connection = socket(code, "host." + secret, {
        host:true,
        ready:function (percent) { failures = 0; events.status(true,percent); },
        close:function (reason) {
          connection = null;
          Object.keys(routes).forEach(remove);
          events.status(false,reason === 4029 ? 100 : null);
          if (reason === 4009) { stopped = true; return; }
          if (reason === 4029) pausedUntil = (Math.floor(Date.now()/86400000)+1)*86400000;
          var wait = reason === 4029 ? pausedUntil-Date.now() : Math.min(60000, 750 * Math.pow(2,failures++));
          retry = setTimeout(connect, wait + Math.random() * 250);
        },
        message:function (frame) {
          var op = frame[0], route = frame[1], link = routes[route];
          if (op === "usage") { events.status(true,route); return; }
          if (op === "join") {
            link = routes[route] = {
              id:frame[2], cloud:true,
              isOpen:function () { return routes[route] === link && connection && connection.isOpen(); },
              send:function (obj) { return link.isOpen() && connection.send(["send",route,obj]); },
              destroy:function () {
                if (link.isOpen()) connection.send(["drop",route]);
                delete routes[route];
              }
            };
            events.join(link);
          } else if (link && op === "data") events.message(link,frame[2]);
          else if (link && op === "probe") connection.send(["ack",route]);
          else if (op === "left") remove(route);
        }
      });
    }
    connect();
    return {
      wake:function () {
        if (!connection) connect();
        else if (connection.isOpen()) connection.recover();
      },
      stop:function () {
        stopped = true;
        clearTimeout(retry);
        if (connection) connection.destroy();
      }
    };
  }

  function guest(code, id, events) {
    var active = false;
    var conn = socket(code, "guest." + id, {
      ready:function () { conn.recover(); },
      close:events.close,
      message:function (frame) {
        if (frame[0] !== "data") return;
        if (!active) { active = true; events.open(); }
        events.message(frame[1]);
      }
    });
    return {
      isOpen:function () { return active && conn.isOpen(); },
      send:function (data) { return active && conn.send(["data",data]); },
      recover:conn.recover,
      destroy:conn.destroy
    };
  }

  KN.cloud = { host:host, guest:guest };
})(window);
