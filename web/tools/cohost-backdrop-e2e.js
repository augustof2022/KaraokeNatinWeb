/* tools/cohost-backdrop-e2e.js — a co-host sets the TV's background from a phone.
 *
 * A host screen and a phone in one room, over the local stand-in broker:
 *   - a new room lets the phone straight in (join approval is off by default)
 *   - a plain guest cannot send a background; a co-host can
 *   - a big picture is scaled to 1920 px on the phone and arrives whole
 *   - size and fade chosen on the phone change the host screen
 *   - a short video arrives, loops and is muted; too long, too big or not a
 *     picture or video is refused on the phone with a reason
 *   - removing it from the phone clears the host screen
 *
 * Run: node tools/cohost-backdrop-e2e.js      (needs playwright)
 * Nothing here reaches the network.
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const assert = require("assert/strict");
const { chromium } = require("playwright");
const broker = require("./broker");
const diag = require("./conn-diag");

const ROOT = path.resolve(__dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

/* A YouTube stand-in that never plays anything: this file is about the idle screen. */
const FAKE_YT = `
(function () {
  function Player(el, opts) {
    var self = this;
    this.opts = opts || {};
    setTimeout(function () { if (self.opts.events && self.opts.events.onReady) self.opts.events.onReady({ target: self }); }, 5);
  }
  ["cueVideoById","loadVideoById","playVideo","pauseVideo","stopVideo","seekTo","setVolume","mute","unMute","destroy"]
    .forEach(function (k) { Player.prototype[k] = function () {}; });
  Player.prototype.getVolume = function () { return 80; };
  Player.prototype.isMuted = function () { return false; };
  Player.prototype.getCurrentTime = function () { return 0; };
  Player.prototype.getDuration = function () { return 0; };
  Player.prototype.getPlayerState = function () { return -1; };
  Player.prototype.getVideoData = function () { return { video_id: "", title: "", author: "" }; };
  window.YT = { Player: Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
  if (window.onYouTubeIframeAPIReady) window.onYouTubeIframeAPIReady();
})();
`;

const step = (name) => console.log("  ok   " + name);

async function lastToast(page, pattern) {
  await page.waitForFunction(
    (src) => [...document.querySelectorAll("#toasts *")].some((n) => new RegExp(src).test(n.textContent)),
    pattern.source,
    { timeout: 30000 }
  );
}

async function main() {
  const { port: brokerPort } = await broker.start(0);
  const site = await serve();
  const base = "http://127.0.0.1:" + site.address().port + "/index.html";
  const browser = await chromium.launch();
  const errors = [];

  async function newPage(width, height) {
    const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
    await diag.track(ctx);
    await ctx.addInitScript(([p]) => {
      window.KN_BROKERS = [{ host: "127.0.0.1", port: p, path: "/", key: "peerjs" }];
      try { localStorage.setItem("kn:curfew", JSON.stringify({ day: new Date().toDateString(), shown: true })); } catch (e) { /* none */ }
    }, [brokerPort]);
    await ctx.route(/youtube\.com\/iframe_api/, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_YT }));
    await ctx.route(/ytimg\.com|pipedapi|invidious/, (r) => r.abort());
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(20000);
    return page;
  }

  try {
    /* ── a new room, and a phone walks straight in ── */
    const host = await newPage(1280, 720);
    await host.goto(base + "#/host");
    await host.waitForSelector("#view-room:not([hidden])");
    const code = (await host.textContent("#room-code")).trim();
    assert.equal(await host.evaluate(() => KN.app.state.config.joinApproval), false, "join approval starts off");

    const phone = await newPage(420, 900);
    await phone.goto(base + "#/r/" + code);
    await phone.waitForSelector("#name-gate:not([hidden])");
    await phone.fill("#name-gate-input", "Maria");
    await phone.click("#name-gate-form button[type=submit]");
    await diag.waitConnected(phone, [host], 30000);
    await host.waitForFunction(() => (KN.app.state.guests || []).some((g) => g.name === "Maria"));
    assert.equal(await phone.locator("#lobby-wait").isVisible(), false, "no lobby to wait in");
    assert.equal(await host.locator("#pending .row").count(), 0, "nobody waits at the door");
    step("with join approval off by default, a phone walks straight into a new room");

    /* ── a plain guest cannot ── */
    assert.equal(await phone.locator('.tab[data-tab="config"]').isVisible(), false, "a guest has no Setup tab");
    await phone.evaluate(() => KN.app.net.send({ type: "BACKDROP", op: "begin", id: "sneaky", name: "x.png", mime: "image/png", kind: "image", size: 10 }));
    await lastToast(phone, /Only the host and co-hosts/);
    assert.equal(await host.evaluate(() => document.getElementById("backdrop-name").textContent), "No background");
    step("a guest who is not a co-host cannot send a background");

    /* ── the host makes the phone a co-host ── */
    await host.click('.tab[data-tab="singers"]');
    // The list redraws as the room changes; a click on a row being replaced
    // is lost, so the host's own record is what says it took.
    for (let i = 0; i < 3; i++) {
      await host.locator("#singers .row", { hasText: "Maria" }).locator('button[aria-label="Make co-host"]').click();
      const took = await host.waitForFunction(() => Object.keys(KN.app.cohosts).length === 1, null, { timeout: 3000 }).then(() => true, () => false);
      if (took) break;
    }
    await phone.waitForSelector('.tab[data-tab="config"]', { state: "visible" });
    await phone.click('.tab[data-tab="config"]');
    await phone.waitForSelector("#backdrop-setup", { state: "visible" });
    assert.equal((await phone.textContent("#backdrop-choose")).trim(), "Choose from this phone");
    assert.equal(await phone.locator("#cfg-tv-performance").isVisible(), false, "the TV's own settings stay on the TV");
    assert.match(await phone.textContent("#backdrop-about"), /10 seconds and 20 MB/);
    step("a co-host gets the background controls on the phone, with the limits");

    /* ── a big picture, scaled on the phone, arrives whole ── */
    const picture = Buffer.from(await phone.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 2400; c.height = 1600;
      const g = c.getContext("2d");
      for (let y = 0; y < 1600; y += 16) for (let x = 0; x < 2400; x += 16) {
        g.fillStyle = "hsl(" + ((x * 7 + y * 3) % 360) + "," + (40 + (x * y) % 50) + "%,50%)";
        g.fillRect(x, y, 16, 16);
      }
      return c.toDataURL("image/png").split(",")[1];
    }), "base64");
    await phone.locator("#backdrop-file").setInputFiles({ name: "party.png", mimeType: "image/png", buffer: picture });
    await host.waitForSelector("#stage-backdrop .stage-backdrop-image", { state: "attached", timeout: 30000 });
    await lastToast(phone, /Background set on the host screen/);
    await lastToast(host, /Background from Maria is set/);
    await phone.waitForFunction(() => document.getElementById("backdrop-name").textContent === "Picture: party.jpg");
    assert.equal(await host.textContent("#backdrop-name"), "Picture: party.jpg");
    const size = await host.evaluate(() => new Promise((resolve) => {
      const url = document.querySelector("#stage-backdrop .stage-backdrop-image").style.backgroundImage.slice(5, -2);
      const img = new Image();
      img.onload = () => resolve([img.naturalWidth, img.naturalHeight]);
      img.src = url;
    }));
    assert.deepEqual(size, [1920, 1280], "scaled to 1920 px on its long side");
    assert.equal(await host.evaluate(() => document.getElementById("stage").classList.contains("backdrop-on")), true, "on the idle host screen");
    assert.equal(await phone.locator("#backdrop-remove").isVisible(), true);
    step("a big picture from the phone is scaled, sent in pieces and shown on the host screen");

    /* ── size and fade from the phone ── */
    await phone.locator("#backdrop-fit").selectOption("fit");
    await host.waitForFunction(() => document.getElementById("stage-backdrop").getAttribute("data-fit") === "fit");
    await phone.locator("#backdrop-fade").selectOption("5");
    await host.waitForFunction(() => document.getElementById("stage-backdrop").style.getPropertyValue("--backdrop-fade") === "5s");
    assert.deepEqual(await host.evaluate(() => JSON.parse(localStorage.getItem("kn:backdrop"))), { fit: "fit", fade: 5 });
    await phone.waitForFunction(() => document.getElementById("backdrop-fit").value === "fit" && document.getElementById("backdrop-fade").value === "5");
    step("size and fade chosen on the phone change the host screen and are kept there");

    /* ── a short video ── */
    const video = Buffer.from(await phone.evaluate(() => new Promise((resolve) => {
      const c = document.createElement("canvas");
      c.width = 320; c.height = 180;
      const g = c.getContext("2d");
      const rec = new MediaRecorder(c.captureStream(25), { mimeType: "video/webm" });
      const parts = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      rec.onstop = () => new Blob(parts, { type: "video/webm" }).arrayBuffer().then((buf) => {
        let s = "";
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        resolve(btoa(s));
      });
      let f = 0;
      const timer = setInterval(() => { g.fillStyle = "hsl(" + (f++ * 20) + ",70%,50%)"; g.fillRect(0, 0, 320, 180); }, 40);
      rec.start(100);
      setTimeout(() => { clearInterval(timer); rec.stop(); }, 1200);
    })), "base64");
    await phone.locator("#backdrop-file").setInputFiles({ name: "loop.webm", mimeType: "video/webm", buffer: video });
    await host.waitForSelector("#stage-backdrop video", { state: "attached", timeout: 30000 });
    await phone.waitForFunction(() => document.getElementById("backdrop-name").textContent === "Video: loop.webm");
    assert.deepEqual(await host.locator("#stage-backdrop video").evaluate((v) => ({ loop: v.loop, muted: v.muted })), { loop: true, muted: true });
    step("a short video from the phone loops, muted, on the host screen");

    /* ── refused on the phone, with a reason ── */
    await phone.evaluate(() => { KN.backdrop.LIMITS.videoSeconds = 0.2; });
    await phone.locator("#backdrop-file").setInputFiles({ name: "long.webm", mimeType: "video/webm", buffer: video });
    await lastToast(phone, /longer than 10 seconds/);
    await phone.evaluate(() => { KN.backdrop.LIMITS.videoSeconds = 10; });
    await phone.locator("#backdrop-file").setInputFiles({ name: "huge.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(21 * 1024 * 1024) });
    await lastToast(phone, /too big/);
    await phone.locator("#backdrop-file").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await lastToast(phone, /Choose a picture or a video file/);
    assert.equal(await host.textContent("#backdrop-name"), "Video: loop.webm", "the host screen kept its video");
    step("a video over 10 s, a file over 20 MB, or something else is refused on the phone, with a reason");

    /* ── removed from the phone ── */
    await phone.click("#backdrop-remove");
    await host.waitForFunction(() => document.getElementById("stage-backdrop").children.length === 0);
    await host.waitForFunction(() => document.getElementById("backdrop-name").textContent === "No background");
    await phone.waitForFunction(() => document.getElementById("backdrop-name").textContent === "No background");
    assert.equal(await phone.locator("#backdrop-remove").isVisible(), false);
    step("removing it from the phone clears the host screen");

    assert.deepEqual(errors, [], "no page errors");
    console.log("Co-host background checks passed");
  } catch (e) {
    console.error(e);
    if (errors.length) console.error("page errors:", errors);
    process.exitCode = 1;
  } finally {
    await browser.close();
    site.close();
    process.exit(process.exitCode || 0);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
