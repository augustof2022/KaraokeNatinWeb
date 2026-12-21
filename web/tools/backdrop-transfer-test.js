/* A co-host's background on its way to the host, without a browser.
 *
 * backdrop.js sends a file down the room channel in numbered pieces, a few at
 * a time, each acknowledged before more go out. This drives both halves
 * against each other through a fake channel and checks the bytes arrive
 * whole, the number in flight never passes the window, and every way it can
 * go wrong ends in a reason rather than a hang.
 *
 * Run: node --test tools/backdrop-transfer-test.js
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

require("../js/backdrop.js");
const B = globalThis.KN.backdrop;

function fileOf(bytes, mime) {
  const blob = new Blob([bytes], { type: mime });
  return { blob, name: "clip", mime, kind: mime.startsWith("video/") ? "video" : "image", size: blob.size };
}

/* The host's side, as app.js runs it: check the offer, take the pieces in
 * order, answer each, and put the file back together at the end. */
function fakeHost(opts) {
  const host = { receiver: null, sent: 0, acked: 0, maxInFlight: 0, result: null };
  host.handle = function (msg, reply) {
    if (msg.op === "begin") {
      const problem = (opts && opts.refuse) || B.checkOffer(msg);
      if (problem) return reply({ op: "fail", id: msg.id, reason: problem });
      host.receiver = B.createReceiver({ id: msg.id, name: msg.name, mime: msg.mime, kind: msg.kind, size: msg.size });
      return reply({ op: "ready", id: msg.id });
    }
    if (msg.op === "chunk") {
      host.sent++;
      host.maxInFlight = Math.max(host.maxInFlight, host.sent - host.acked);
      const bad = host.receiver.add(msg.seq, msg.data);
      if (bad) return reply({ op: "fail", id: msg.id, reason: bad });
      host.acked++;
      return reply({ op: "ack", id: msg.id, seq: msg.seq });
    }
    if (msg.op === "end") {
      if (!host.receiver.complete()) return reply({ op: "fail", id: msg.id, reason: "lost" });
      host.result = host.receiver.blob();
      return reply({ op: "done", id: msg.id });
    }
  };
  return host;
}

/* Messages cross the channel asynchronously, as they do over WebRTC. */
function wire(host) {
  let sender = null;
  const send = (msg) => {
    const copy = JSON.parse(JSON.stringify(msg));   // it is JSON on the wire
    setImmediate(() => host.handle(copy, (reply) => setImmediate(() => sender.receive(reply))));
    return true;
  };
  return { send, attach: (s) => { sender = s; } };
}

test("a file arrives whole, in order, never more than the window in flight", async () => {
  const bytes = crypto.randomBytes(5 * B.CHUNK + 1234);   // not a whole number of pieces
  const host = fakeHost();
  const channel = wire(host);
  const progress = [];
  const sender = B.createSender(fileOf(bytes, "video/mp4"), channel.send, (f) => progress.push(f));
  channel.attach(sender);
  await sender.start();
  const got = Buffer.from(await host.result.arrayBuffer());
  assert.equal(got.length, bytes.length);
  assert.ok(got.equals(bytes), "the bytes are the same bytes");
  assert.equal(host.result.type, "video/mp4");
  assert.ok(host.maxInFlight <= B.WINDOW, "at most " + B.WINDOW + " pieces in flight, saw " + host.maxInFlight);
  assert.equal(progress[progress.length - 1], 1, "progress ends at 100%");
  assert.ok(progress.every((f, i) => i === 0 || f >= progress[i - 1]), "progress only goes up");
});

test("the host's refusal reaches the phone as a reason", async () => {
  const host = fakeHost({ refuse: "busy" });
  const channel = wire(host);
  const sender = B.createSender(fileOf(crypto.randomBytes(1000), "image/jpeg"), channel.send);
  channel.attach(sender);
  await assert.rejects(sender.start(), { message: "busy" });
});

test("a dropped connection and a silent host both end the attempt", async () => {
  const offline = B.createSender(fileOf(crypto.randomBytes(1000), "image/png"), () => false);
  await assert.rejects(offline.start(), { message: "offline" });

  const silent = B.createSender(fileOf(crypto.randomBytes(1000), "image/png"), () => true, null, { stallMs: 50 });
  await assert.rejects(silent.start(), { message: "stalled" });
});

test("the host takes pieces only in order, only up to the size offered, only as base64", () => {
  const r = B.createReceiver({ id: "x", name: "a", mime: "image/png", kind: "image", size: 6 });
  assert.equal(r.add(1, B.toBase64(new Uint8Array([1, 2, 3]))), "order");
  assert.equal(r.add(0, "***not base64***"), "garbled");
  assert.equal(r.add(0, B.toBase64(new Uint8Array([1, 2, 3]))), null);
  assert.equal(r.fraction(), 0.5);
  assert.equal(r.add(1, B.toBase64(new Uint8Array([4, 5, 6, 7]))), "too-big");
  assert.equal(r.complete(), false);
});

test("the host checks an offer before taking any of it", () => {
  const ok = { id: "b1", mime: "video/mp4", kind: "video", size: 1000 };
  assert.equal(B.checkOffer(ok), null);
  assert.equal(B.checkOffer({ ...ok, size: B.LIMITS.videoBytes + 1 }), "too-big");
  assert.equal(B.checkOffer({ ...ok, kind: "image", mime: "image/png", size: B.LIMITS.imageBytes + 1 }), "too-big");
  assert.equal(B.checkOffer({ ...ok, mime: "text/plain" }), "unsupported");
  assert.equal(B.checkOffer({ ...ok, kind: "image" }), "unsupported");
  assert.equal(B.checkOffer({ ...ok, size: 10.5 }), "garbled");
  assert.equal(B.checkOffer({ ...ok, size: 0 }), "garbled");
  assert.equal(B.checkOffer({ ...ok, id: "x".repeat(41) }), "garbled");
  assert.equal(B.LIMITS.videoSeconds, 10);
  assert.equal(B.LIMITS.videoBytes, 20 * 1024 * 1024);
});

test("base64 survives a piece larger than one conversion step", () => {
  const bytes = crypto.randomBytes(B.CHUNK);
  assert.ok(Buffer.from(B.fromBase64(B.toBase64(new Uint8Array(bytes)))).equals(bytes));
});
