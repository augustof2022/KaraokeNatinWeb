/* A small device must not run the heavy version of the room.
 *
 * Chrome on Android calls every device "Android 10; K", so a projector there is
 * only recognisable by its memory, or by the model Chrome gives when asked.
 * Checks which devices get TV performance mode, how many YouTube players a
 * search holds open in it, and that a large background photo is scaled down,
 * including one an earlier version kept at full size.
 * Run: node tools/low-memory-e2e.js
 */
"use strict";

const assert = require("assert/strict");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const NET_STUB = `
KN.net.host = function () {
  return { token: "t", onlineBrokers: function () { return 1; }, guests: function () { return []; },
    stop: function () {}, broadcast: function () {} };
};`;

// Counts the players that exist at once; every cue is answered as playable.
const API = `
(function () {
  window.__players = 0; window.__peak = 0;
  function Player(id, opts) {
    var self = this, node = document.getElementById(id);
    this.opts = opts; this.node = node;
    this.frame = document.createElement("iframe"); this.frame.id = id;
    node.replaceWith(this.frame);
    window.__peak = Math.max(window.__peak, ++window.__players);
    setTimeout(function () { opts.events.onReady({ target: self }); }, 10);
  }
  var p = Player.prototype;
  p.cueVideoById = function (a) {
    var self = this; this.id = a.videoId;
    setTimeout(function () { self.opts.events.onStateChange({ data: 5, target: self }); }, 20);
  };
  p.getVideoData = function () { return { video_id: this.id }; };
  p.getCurrentTime = p.getDuration = function () { return 0; };
  p.getVolume = function () { return 100; };
  p.isMuted = function () { return false; };
  p.loadVideoById = p.playVideo = p.pauseVideo = p.stopVideo = p.setVolume = p.mute = p.unMute = function () {};
  p.destroy = function () { window.__players--; this.frame.replaceWith(this.node); };
  window.YT = { Player: Player, PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
  window.onYouTubeIframeAPIReady();
})();`;

const RESULTS = JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({
  url: "/watch?v=song000000" + i, type: "stream", title: "Song " + i + " (Karaoke Version)", uploaderName: "Karaoke", duration: 200
})) });

async function main() {
  const site = await serve();
  const origin = `http://127.0.0.1:${site.address().port}`;
  const browser = await chromium.launch({ args: ["--no-sandbox"] });

  async function open(device) {
    const context = await browser.newContext({ serviceWorkers: "block", userAgent: CHROME_ANDROID });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/iframe_api") return route.fulfill({ contentType: "text/javascript", body: API });
      if (/piped/.test(url.host)) return route.fulfill({ contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: RESULTS });
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/js/peer.js") {
        return route.fulfill({ contentType: "text/javascript", body: fs.readFileSync(path.join(ROOT, url.pathname), "utf8") + NET_STUB });
      }
      return route.continue();
    });
    await context.addInitScript((d) => {
      Object.defineProperty(navigator, "deviceMemory", { get: () => d.memory });
      Object.defineProperty(navigator, "userAgentData", { get: () => d.hints && {
        getHighEntropyValues: () => Promise.resolve(d.hints)
      } });
      if (d.saved && !localStorage.getItem("kn:tv-performance")) localStorage.setItem("kn:tv-performance", d.saved);
      const today = new Date();   // keep the 10 PM notice out of the way
      localStorage.setItem("kn:curfew", today.getFullYear() + "-" + (today.getMonth() + 1) + "-" + today.getDate());
    }, device);
    const page = await context.newPage();
    page.on("pageerror", (error) => { throw error; });
    await page.goto(origin + "/index.html#/host");
    await page.waitForFunction(() => window.KN && KN.app && KN.app.player);
    return page;
  }
  const mode = (page) => page.evaluate(() => document.body.classList.contains("tv-performance"));
  const hints = (model, platformVersion) => ({ platform: "Android", model, platformVersion });

  async function peakDuringSearch(page) {
    await page.evaluate(() => {
      document.querySelector("#q").value = "anak";
      document.querySelector("#search-form").requestSubmit();
    });
    await page.waitForFunction(() => KN.app.searchBusy === false && KN.app.lastResults.length === 10, null, { timeout: 40000 });
    return page.evaluate(() => window.__peak);
  }

  try {
    const cases = [
      ["1 GB projector", { memory: 1 }, true],
      ["2 GB projector", { memory: 2 }, true],
      ["Wanbo by model, memory unknown", { hints: hints("WANBO TT", "11.0.0") }, true],
      ["Android 9 behind Chrome's fixed name", { memory: 4, hints: hints("X", "9.0.0") }, true],
      ["ordinary phone", { memory: 8, hints: hints("Pixel 9", "15.0.0") }, false],
      ["no memory or model reported", {}, false],
      ["switched off by hand", { memory: 1, saved: "0", hints: hints("WANBO TT", "9.0.0") }, false]
    ];
    await Promise.all(cases.map(async ([name, device, want]) => {
      const page = await open(device);
      await page.waitForTimeout(200);
      assert.equal(await mode(page), want, name);
      assert.equal(await page.locator("#cfg-tv-performance").isChecked(), want, name + ": the switch agrees");
      await page.context().close();
    }));
    console.log("  ok   small, old and TV devices are recognised in Chrome; others and a saved choice are left alone");

    const [small, large] = await Promise.all([open({ memory: 1 }), open({ memory: 8 })]);
    const [few, many] = await Promise.all([peakDuringSearch(small), peakDuringSearch(large)]);
    assert.equal(few, 2, "a small device holds the song's player and one probe, even when idle");
    assert.equal(many, 4, "other devices keep three probes");
    console.log("  ok   a search opens at most 2 players on a small device, 4 elsewhere");

    const photo = Buffer.from(await small.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 4000; c.height = 3000;
      c.getContext("2d").fillRect(0, 0, 4000, 3000);
      return c.toDataURL("image/jpeg").split(",")[1];
    }), "base64");
    const file = { name: "party.jpg", mimeType: "image/jpeg", buffer: photo };
    const kept = () => small.evaluate(async () => {
      const rec = await KN.backdrop.loadFile();
      const bitmap = await createImageBitmap(rec.blob);
      return bitmap.width + "x" + bitmap.height + " " + rec.name;
    });
    const shown = () => small.waitForFunction(() => /^Picture: party.jpg$/.test(document.querySelector("#backdrop-name").textContent));

    await small.locator("#backdrop-file").setInputFiles(file);
    await shown();
    assert.equal(await kept(), "1920x1440 party.jpg", "a photo chosen on the host is scaled");

    // What an earlier version left behind: the full photo, straight into storage.
    await small.evaluate(async (b64) => {
      const bytes = KN.backdrop.fromBase64(b64);
      await KN.backdrop.saveFile(new File([bytes], "party.jpg", { type: "image/jpeg" }));
    }, photo.toString("base64"));
    assert.equal(await kept(), "4000x3000 party.jpg");
    await small.reload();
    await shown();
    assert.equal(await kept(), "1920x1440 party.jpg", "a photo already kept is scaled when the app opens");
    console.log("  ok   large background photos are scaled, new and already kept");
  } finally {
    await browser.close();
    site.close();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
