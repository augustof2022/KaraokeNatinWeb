/* Deterministic transport regressions. Real WebRTC tests live in reconnect-e2e.js.
 * A fake clock and protocol endpoints exercise delayed callbacks, redelivery,
 * and lifecycle races without depending on external brokers or UDP access. */
"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");
const source = fs.readFileSync(require.resolve("../js/peer.js"), "utf8");

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function harness(options = {}) {
  let now = 100000, sequence = 0;
  const timers = new Map(), sockets = [], pcs = [], events = {};
  function schedule(fn, ms, interval) {
    const id = ++sequence;
    timers.set(id, { fn, at: now + ms, interval });
    return id;
  }
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    open() { this.readyState = 1; if (this.onopen) this.onopen(); this.receive({ type: "OPEN" }); }
    receive(msg) { if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
    send(msg) { this.sent.push(JSON.parse(msg)); }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
  }
  class Channel {
    constructor() { this.readyState = "connecting"; this.sent = []; }
    open() { this.readyState = "open"; if (this.onopen) this.onopen(); }
    send(msg) { this.sent.push(JSON.parse(msg)); }
    receive(msg) { if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
    close() { this.readyState = "closed"; if (this.onclose) this.onclose(); }
  }
  class PC {
    constructor() {
      this.iceGatheringState = options.slowGather ? "gathering" : "complete";
      this.signalingState = "stable";
      this.candidates = [];
      this.listeners = {};
      pcs.push(this);
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    removeEventListener(name, fn) { if (this.listeners[name] === fn) delete this.listeners[name]; }
    candidate(value) {
      const event = { candidate: { candidate: value } };
      this.onicecandidate(event);
      if (this.listeners.icecandidate) this.listeners.icecandidate(event);
    }
    createDataChannel() { return this.dc = new Channel(); }
    incoming() { this.dc = new Channel(); this.ondatachannel({ channel: this.dc }); this.dc.open(); }
    setConfiguration(config) { this.config=config; }
    async createOffer() { if(options.relay) assert.ok(this.config, "relay configured before offer"); return { type: "offer", sdp: "offer-" + pcs.indexOf(this) }; }
    async createAnswer() { if(options.relay) assert.ok(this.config, "relay configured before answer"); return { type: "answer", sdp: "answer-" + pcs.indexOf(this) }; }
    async setLocalDescription(sdp) {
      this.localDescription = sdp; this.signalingState = sdp.type === "offer" ? "have-local-offer" : "stable";
      if (options.trickleEarly && this.onicecandidate) this.onicecandidate({candidate:{candidate:"early", toJSON(){return {candidate:"early"};}}});
    }
    async setRemoteDescription() { this.signalingState = "stable"; }
    async addIceCandidate(c) { this.candidates.push(c); }
    close() { this.closed = true; }
  }
  const document = { hidden: false, addEventListener(name, fn) { (events[name] ||= []).push(fn); } };
  const context = vm.createContext({
    console, crypto: crypto.webcrypto, Uint8Array, Promise, Math,
    KN_TURN_ENDPOINT: options.relay ? "https://relay.example/ice" : "",
    fetch: options.fetch || (async () => ({ok:!options.relayFails,json:async()=>({iceServers:[{urls:["turns:turn.example:443?transport=tcp"],username:"short-lived",credential:"temporary"}]})})),
    Date: { now: () => now }, document,
    KN_BROKERS: (options.brokers || ["local-broker"]).map((host) => ({ host, port: 1234, path: "/", key: "peerjs" })),
    WebSocket: Socket, RTCPeerConnection: PC,
    RTCSessionDescription: function (s) { return s; }, RTCIceCandidate: function (c) { return c; },
    setTimeout: (fn, ms) => schedule(fn, ms, 0), clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, ms), clearInterval: (id) => timers.delete(id),
    addEventListener(name, fn) { (events[name] ||= []).push(fn); }
  });
  vm.runInContext(source, context);
  return {
    net: context.KN.net, pcs, sockets, document,
    event(name) { (events[name] || []).forEach((fn) => fn({})); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, t] = next;
        now = t.at;
        if (t.interval) t.at += t.interval; else timers.delete(id);
        t.fn();
        await flush();
      }
      now = end;
      await flush();
    }
  };
}
const offer = (sdp = "first", attempt = "knc-attempt1") => ({
  type: "OFFER", src: "guest-peer", payload: { connectionId: "kn_abcdefghijkl_" + attempt, sdp: { type: "offer", sdp } }
});
async function guestAttempt(h, options) {
  const guest = h.net.join("ABC234", {}, options);
  h.sockets[0].open();
  await flush();
  return guest;
}

test("focus and network events preserve an in-flight handshake", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  for (let i = 0; i < 10; i++) { h.event("online"); h.event("visibilitychange"); h.event("focus"); }
  await flush();
  assert.equal(h.pcs.length, 1);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.pcs[0].closed, undefined);
  guest.stop();
});

test("a slow mobile connection survives Retry and wake events after the answer", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const sent = h.sockets[0].sent.find(m => m.type === "OFFER");
  h.sockets[0].receive({type:"ANSWER", payload:{...sent.payload, sdp:{type:"answer",sdp:"ok"}}});
  await flush();
  assert.equal(guest.phase, "peer");
  await h.advance(15000);
  for (let i=0;i<8;i++) {guest.retryNow(); h.event("focus");}
  await h.advance(9000);
  assert.equal(h.pcs.length, 1);
  assert.equal(h.pcs[0].closed, undefined);
  h.pcs[0].dc.open();
  assert.equal(guest.state, "connected");
  guest.stop();
});

test("a backup service that never answers is given up on quickly, then left alone", async () => {
  const h = harness({ brokers: ["main", "dead"] });
  const guest = await guestAttempt(h);
  // The host is not there yet: the main service answers, the offer does not.
  const tried = [];
  let seen = 1;
  for (let ms = 0; ms < 120000; ms += 500) {
    await h.advance(500);
    for (; seen < h.sockets.length; seen++) {
      const s = h.sockets[seen];
      const name = /main/.test(s.url) ? "main" : "dead";
      if (tried.at(-1)?.name !== name || name === "main") tried.push({ name, at: ms });
      if (name === "main") { s.open(); await flush(); }
    }
  }
  assert.equal(tried.filter((t) => t.name === "dead").length, 1, "the dead backup is tried once");
  const dead = tried.findIndex((t) => t.name === "dead");
  assert.ok(tried[dead + 1].at - tried[dead].at < 12000, "and does not cost its full timeout");
  assert.ok(tried.length > 3, "the main service keeps being retried");
  guest.stop();
});

test("configured relay credentials are applied before either side negotiates", async()=>{
  const h=harness({relay:true});
  const guest=await guestAttempt(h); await flush();
  assert.equal(h.pcs[0].config.iceServers[0].username,"short-lived");
  guest.stop();
  const host=h.net.host("ABC234"); h.sockets.at(-1).open(); h.sockets.at(-1).receive(offer());
  await flush();
  assert.equal(h.pcs.at(-1).config.iceServers[0].urls[0],"turns:turn.example:443?transport=tcp");
  host.stop();
});

test("a configured relay outage reports failure rather than silently using the public relay", async()=>{
  const h=harness({relay:true,relayFails:true});
  const reasons=[];
  const guest=h.net.join("ABC234",{state:(s,reason)=>{if(s==="retrying")reasons.push(reason);}});
  h.sockets[0].open(); await flush();
  assert.ok(reasons.includes("relay-unavailable"));
  assert.equal(h.sockets[0].sent.some(m=>m.type==="OFFER"),false);
  guest.stop();
});

test("a confirmed relay limit pauses requests for one minute and then recovers", async () => {
  let requests = 0;
  const h = harness({ relay: true, fetch: async () => {
    if (++requests === 1) return {ok:false, status:429};
    return {ok:true, json:async () => ({iceServers:[{urls:["turns:turn.example:443"],username:"user",credential:"temporary"}]})};
  } });
  const reasons = [];
  const guest = h.net.join("ABC234", {state:(s, reason) => { if (s === "retrying") reasons.push(reason); }});
  h.sockets[0].open();
  await flush();
  assert.deepEqual(reasons, ["relay-limited"]);
  for (let i = 0; i < 6; i++) { guest.retryNow(); h.event("online"); await h.advance(9900); }
  assert.equal(requests, 1);
  assert.equal(h.sockets.length, 1);
  await h.advance(1200);
  assert.equal(requests, 2);
  h.sockets[1].open();
  await flush();
  assert.ok(h.sockets[1].sent.some(m => m.type === "OFFER"));
  guest.stop();
});

test("a host reports a relay limit while keeping its room registered", async () => {
  const h = harness({relay:true, fetch:async () => ({ok:false, status:429})});
  const host = h.net.host("ABC234");
  const reasons = [];
  host.on("guest-close", (_, reason) => reasons.push(reason));
  h.sockets[0].open();
  h.sockets[0].receive(offer());
  await flush();
  assert.deepEqual(reasons, ["relay-limited"]);
  assert.equal(host.onlineBrokers(), 1);
  host.stop();
});

test("a failed device connection eventually retries with a useful reason", async () => {
  const h=harness();
  const guest=await guestAttempt(h);
  const reasons=[]; guest.on("state", (s,reason)=>{if(s==="retrying")reasons.push(reason);});
  const sent=h.sockets[0].sent.find(m=>m.type==="OFFER");
  h.sockets[0].receive({type:"ANSWER",payload:{...sent.payload,sdp:{type:"answer",sdp:"ok"}}});
  await flush(); await h.advance(31000);
  assert.equal(h.pcs[0].closed,true);
  assert.ok(reasons.includes("peer-timeout"));
  guest.stop();
});

test("SDP is sent before early ICE candidates and the host reports pending connections", async () => {
  const g=harness({trickleEarly:true});
  const guest=await guestAttempt(g);
  assert.deepEqual(g.sockets[0].sent.filter(m=>m.type!=="HEARTBEAT").map(m=>m.type),["OFFER","CANDIDATE"]);
  guest.stop();
  const h=harness({trickleEarly:true});
  let incoming=0;
  const host=h.net.host("ABC234",{on:{"guest-connecting":()=>incoming++}});
  h.sockets[0].open(); h.sockets[0].receive(offer());
  await flush();
  assert.equal(incoming,1);
  assert.equal(host.connectingGuests().length,1);
  assert.deepEqual(h.sockets[0].sent.filter(m=>m.type!=="HEARTBEAT").map(m=>m.type),["ANSWER","CANDIDATE"]);
  h.pcs[0].incoming();
  assert.equal(host.connectingGuests().length,0);
  host.stop();
});

test("wake events also preserve the initial broker WebSocket handshake", async () => {
  const h = harness();
  const guest = h.net.join("ABC234");
  for (let i = 0; i < 10; i++) { h.event("online"); h.event("visibilitychange"); }
  assert.equal(h.sockets.length, 1);
  h.sockets[0].open(); await flush();
  assert.equal(h.pcs.length, 1);
  guest.stop();
});

test("a delayed answer callback cannot time out an already open channel", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const pc = h.pcs[0];
  let finish;
  pc.setRemoteDescription = () => new Promise((resolve) => { finish = resolve; });
  const sent = h.sockets[0].sent.find((m) => m.type === "OFFER");
  h.sockets[0].receive({ type: "ANSWER", payload: { ...sent.payload, sdp: { type: "answer", sdp: "ok" } } });
  pc.dc.open();
  finish();
  await flush();
  await h.advance(15000);
  assert.equal(guest.state, "connected");
  assert.equal(pc.closed, undefined);
  guest.stop();
});

test("duplicate offers reuse a pending or connected host link and its answer", async () => {
  const h = harness();
  const host = h.net.host("ABC234");
  const socket = h.sockets[0]; socket.open();
  socket.receive(offer()); socket.receive(offer());
  await flush();
  assert.equal(h.pcs.length, 1);
  h.pcs[0].incoming();
  socket.receive(offer());
  await flush();
  assert.equal(host.guests().length, 1);
  assert.equal(h.pcs.length, 1);
  assert.equal(socket.sent.filter((m) => m.type === "ANSWER").length, 2);
  host.stop();
});

test("host wake does not destroy a guest that is still negotiating", async () => {
  const h = harness();
  const host = h.net.host("ABC234");
  h.sockets[0].open(); h.sockets[0].receive(offer());
  await flush();
  host.wake(); await flush();
  assert.equal(h.pcs[0].closed, undefined);
  h.pcs[0].incoming();
  assert.equal(host.guests().length, 1);
  host.stop();
});

test("superseded negotiations cannot send stale answers or ICE into the new link", async () => {
  const h = harness();
  const host = h.net.host("ABC234");
  const s = h.sockets[0]; s.open();
  s.receive(offer()); s.receive(offer("second", "knc-attempt2"));
  await flush();
  const answers = s.sent.filter((m) => m.type === "ANSWER");
  assert.equal(answers.length, 1);
  assert.equal(answers[0].payload.connectionId, "kn_abcdefghijkl_knc-attempt2");
  // The public broker disconnects whoever sends a field PeerJS does not have.
  assert.deepEqual(Object.keys(answers[0].payload).sort(), ["connectionId", "sdp", "type"]);
  s.receive({ type: "CANDIDATE", src: "guest-peer", payload: { connectionId: "kn_abcdefghijkl_knc-attempt1", candidate: { candidate: "old" } } });
  s.receive({ type: "CANDIDATE", src: "guest-peer", payload: { connectionId: "kn_abcdefghijkl_knc-attempt2", candidate: { candidate: "new" } } });
  assert.equal(h.pcs[1].candidates.length, 1);
  assert.equal(h.pcs[1].candidates[0].candidate, "new");
  host.stop();
});

test("repeated broker conflicts never rename a host room", async () => {
  const h = harness();
  let surrendered = false;
  const host = h.net.host("ABC234", { token: "saved-token", on: { "code-taken": () => { surrendered = true; } } });
  for (let i = 0; i < 6; i++) {
    h.sockets.at(-1).receive({ type: "ID-TAKEN" });
    await h.advance(6500);
  }
  assert.equal(surrendered, false);
  assert.equal(host.code, "ABC234");
  assert.equal(host.token, "saved-token");
  host.stop();
});

test("a slow wake-up pong does not discard a working channel", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const pc = h.pcs[0]; pc.dc.open();
  h.event("online"); h.event("visibilitychange");
  await h.advance(4000);
  const probe = pc.dc.sent.find((m) => typeof m.n === "string");
  assert.ok(probe);
  assert.equal(pc.dc.sent.filter((m) => typeof m.n === "string").length, 1, "wake events share a probe");
  pc.dc.receive({ t: "__pong", n: probe.n });
  await h.advance(12000);
  assert.equal(guest.state, "connected");
  assert.equal(h.pcs.length, 1);
  guest.stop();
});

test("one lost wake probe is tolerated, two silent probes restart within ten seconds", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  h.pcs[0].dc.open();
  h.event("online");
  await h.advance(6000);
  assert.equal(guest.state, "connected");
  assert.equal(h.pcs[0].dc.sent.filter(m => typeof m.n === "string").length, 2);
  await h.advance(4000);
  assert.equal(h.pcs[0].closed, true);
  assert.equal(h.sockets.length, 2);
  assert.equal(guest.state, "connecting");
  guest.stop();
});

test("either broker can win a slow handshake but only one offer is sent", async () => {
  for (const winner of [0, 1]) {
    const h = harness({ brokers: ["main", "backup"] });
    const guest = h.net.join("ABC234");
    await h.advance(700);
    assert.equal(h.sockets.length, 1);
    await h.advance(100);
    assert.equal(h.sockets.length, 2);
    h.sockets[winner].open();
    await flush();
    assert.equal(h.sockets[1 - winner].readyState, 3);
    assert.equal(h.pcs.length, 1);
    assert.equal(h.sockets[winner].sent[0].type, "OFFER");
    h.pcs[0].dc.open();
    h.pcs[0].dc.close();
    await h.advance(600);
    assert.equal(h.sockets.length, 3);
    assert.equal(new URL(h.sockets[2].url).host, new URL(h.sockets[winner].url).host);
    guest.stop();
    await h.advance(30000);
    assert.equal(h.sockets.length, 3);
    assert.ok(h.sockets.every(socket => socket.readyState === 3));
  }
});

test("offer and answer go out early while later relay candidates still reach the peer", async () => {
  const g = harness({slowGather:true});
  const guest = await guestAttempt(g);
  await g.advance(150);
  assert.equal(g.sockets[0].sent[0].type, "OFFER");
  const h = harness({slowGather:true});
  const host = h.net.host("ABC234");
  const socket = h.sockets[0];
  socket.open();
  socket.receive({...g.sockets[0].sent[0],src:"phone"});
  await flush();
  h.pcs[0].candidate("early");
  await flush();
  assert.equal(socket.sent[0].type, "ANSWER");
  g.sockets[0].receive(socket.sent[0]);
  await flush();
  h.pcs[0].candidate("late-relay");
  g.sockets[0].receive(socket.sent.at(-1));
  assert.equal(g.pcs[0].candidates[0].candidate,"late-relay");
  assert.equal(g.pcs[0].listeners.icecandidate, undefined);
  assert.equal(h.pcs[0].listeners.icecandidate, undefined);
  guest.stop();
  host.stop();
});

test("a dropped offer is retried with late addresses, one peer and the original deadline", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const socket = h.sockets[0];
  h.pcs[0].candidate("relay");
  await h.advance(2100);
  assert.deepEqual(socket.sent.map(m => m.type), ["OFFER","CANDIDATE","OFFER","CANDIDATE"]);
  assert.deepEqual(socket.sent[0], socket.sent[2]);
  assert.deepEqual(socket.sent[1], socket.sent[3]);
  await h.advance(3000);
  guest.retryNow();
  guest.retryNow();
  assert.equal(socket.sent.filter(m => m.type === "OFFER").length,3);
  assert.equal(h.pcs.length,1);
  await h.advance(14900);
  assert.equal(guest.state, "retrying");
  guest.stop();
});

test("expired candidates do not multiply retries or interrupt an answered offer", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const socket = h.sockets[0];
  for (let i=0; i<10; i++) socket.receive({type:"EXPIRE"});
  await h.advance(650);
  assert.equal(socket.sent.filter(m => m.type === "OFFER").length, 2);
  socket.receive({type:"EXPIRE"});
  socket.receive({type:"ANSWER",payload:{...socket.sent[0].payload,sdp:{type:"answer",sdp:"ok"}}});
  await flush();
  socket.receive({type:"EXPIRE"});
  await h.advance(5000);
  assert.equal(socket.sent.filter(m => m.type === "OFFER").length, 2);
  assert.equal(guest.phase,"peer");
  guest.stop();
});

test("a network handover can heal, but a sustained interruption quickly rejoins", async () => {
  const h = harness();
  const guest = await guestAttempt(h);
  const pc = h.pcs[0];
  pc.dc.open();
  pc.connectionState = "disconnected";
  pc.onconnectionstatechange();
  await h.advance(2000);
  assert.equal(guest.send({type:"SKIP"}),false);
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  pc.dc.receive({t:"__pong",n:pc.dc.sent.at(-1).n});
  await h.advance(3000);
  assert.equal(guest.isOpen(), true);
  pc.iceConnectionState = "disconnected";
  pc.oniceconnectionstatechange();
  await h.advance(4700);
  assert.equal(h.sockets.length,2);
  assert.equal(pc.closed,true);
  guest.stop();
});

test("a saved opaque guest identity survives reload and remains bannable", async () => {
  const h = harness();
  const original = h.net.join("ABC234");
  const id = original.connectionId; original.stop();
  assert.match(id, /^kn_[a-z0-9]{24}$/);
  const returned = h.net.join("ABC234", {}, { connectionId: id });
  assert.equal(returned.connectionId, id);
  returned.stop();
  const host = h.net.host("ABC234");
  const s = h.sockets.at(-1); s.open();
  const m = offer(); m.payload.connectionId = id;
  s.receive(m); await flush(); h.pcs.at(-1).incoming();
  host.kick(id);
  const count = h.pcs.length;
  s.receive(m); await flush();
  assert.equal(h.pcs.length, count);
  assert.equal(host.guests().length, 0);
  host.stop();
});
