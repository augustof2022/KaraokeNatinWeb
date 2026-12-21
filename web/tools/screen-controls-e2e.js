/* Windowed and fullscreen screen controls with a local player stand-in. */
"use strict";
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const ROOT = path.resolve(__dirname, "..");
const NET = `KN.net.host = function () { return { token: 'test', onlineBrokers: function () { return 1; }, guests: function () { return []; }, stop: function () {}, broadcast: function () {} }; };`;
const PLAYER = `KN.player.create = function () {
  var events = {}, volume = 80, muted = false;
  function emit(name) { (events[name] || []).forEach(function (f) { f(); }); }
  var player = {
    on: function (name, fn) { (events[name] = events[name] || []).push(fn); return player; },
    load: function () { setTimeout(function () { emit('playing'); }, 0); },
    play: function () { emit('playing'); }, pause: function () { emit('paused'); },
    seek: function () {}, stop: function () {}, destroy: function () {},
    time: function () { return 30; }, duration: function () { return 240; },
    meta: function () { return { duration: 240 }; },
    volume: function (v) { if (arguments.length) volume = v; return volume; },
    mute: function (v) { if (arguments.length) muted = v; return muted; }
  };
  return Promise.resolve(player);
};`;

async function main() {
  const site = http.createServer((req, res) => {
    const rel = req.url.split("?")[0].replace(/^\/+/, "") || "index.html";
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.setHeader("Content-Type", file.endsWith(".js") ? "application/javascript" : file.endsWith(".css") ? "text/css" : "text/html");
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + site.address().port;
  let browser;
  try {
    browser = await chromium.launch({ args: ["--no-sandbox"] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true, serviceWorkers: "block" });
    const errors = [];
    context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      const stub = url.pathname === "/js/peer.js" ? NET : url.pathname === "/js/player.js" ? PLAYER : null;
      if (!stub) return route.continue();
      return route.fulfill({ contentType: "application/javascript", body: fs.readFileSync(path.join(ROOT, url.pathname), "utf8") + "\n" + stub });
    });
    await context.addInitScript((origin) => {
      if (location.origin !== origin) return;
      const d = new Date();
      localStorage.setItem("kn:curfew", d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate());
      localStorage.setItem("kn:host", JSON.stringify({
        at: Date.now(), code: "ABC234", token: "test", queue: [],
        now: { sid: "one", id: "aaaaaaaaaaa", title: "Test song", duration: 240 },
        config: { sounds: false, scoring: false }
      }));
    }, base);
    const page = await context.newPage();
    // Controls stay up for 10 s of playback before hiding.
    page.setDefaultTimeout(15000);
    await page.goto(base + "/#/host");
    await page.waitForFunction(() => KN.app.state.player.status === "playing");
    assert.equal(await page.locator("#stage-controls #transport").count(), 1);
    assert.equal(await page.locator("#stage-controls-home #stage-controls").count(), 1);
    await page.waitForTimeout(3300);
    assert.equal(await page.locator("#stage-controls").isVisible(), true, "windowed controls remain available below the video");
    await page.locator("#fs-btn").click();
    await page.waitForFunction(() => document.fullscreenElement === document.getElementById("stage"));
    await page.waitForSelector("#stage #stage-controls");
    assert.equal(await page.locator("#stage #stage-controls").count(), 1, "fullscreen controls move into the stage");
    const stage = await page.locator("#stage").boundingBox();
    const button = await page.locator("#fs-btn").boundingBox();
    assert.ok(button.y > stage.y + stage.height / 2, "fullscreen button is in the bottom half");
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    assert.equal(await page.locator("#stage-controls").evaluate((n) => n.inert), true);
    console.log("  ok   controls sit at the bottom and hide after playback inactivity");
    await page.mouse.move(stage.x + stage.width / 2, stage.y + 20);
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    await page.evaluate(() => KN.app.player.pause());
    await page.waitForTimeout(3300);
    assert.equal(await page.locator("#stage-controls").isVisible(), true);
    console.log("  ok   pointer interaction reveals controls, and they are still up 3 s after a pause");
    const resumedAt = Date.now();
    await page.click("#play-btn");
    await page.waitForTimeout(8000);
    assert.equal(await page.locator("#stage-controls").isVisible(), true, "controls are still up 8 s after play");
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    const shownFor = Date.now() - resumedAt;
    assert.ok(shownFor >= 9500 && shownFor < 13000, "controls hide about 10 s after play, took " + shownFor + " ms");
    await page.waitForTimeout(400);
    assert.equal(await page.locator("#stage-controls").isVisible(), false);
    console.log("  ok   resuming playback hides even mouse-focused controls again, after 10 s");
    await page.locator("#stage").focus();
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    await page.keyboard.press("Tab");
    await page.waitForTimeout(3300);
    assert.equal(await page.locator("#stage-controls").isVisible(), true);
    assert.equal(await page.locator("#stage-controls").evaluate((n) => n.contains(document.activeElement)), true);
    console.log("  ok   keyboard-focused controls stay visible and usable");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    await page.touchscreen.tap(stage.x + 2, stage.y + 20);
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    console.log("  ok   touching the screen reveals controls");
    await page.evaluate(() => KN.app.player.pause());
    const pausedAt = Date.now();
    const fullscreenStage = await page.locator("#stage").boundingBox();
    const join = await page.locator("#fs-join").boundingBox();
    assert.ok(join && join.x > fullscreenStage.x + fullscreenStage.width / 2, "room QR stays on the right");
    assert.ok(join.y >= fullscreenStage.y + 80, "QR clears the top YouTube menu row");
    assert.ok(join.y + join.height <= fullscreenStage.y + fullscreenStage.height, "QR remains inside the screen");
    assert.equal(await page.locator("#fs-join").evaluate((n) => getComputedStyle(n).pointerEvents), "none");
    assert.equal(await page.locator("#fs-join").evaluate((n) => { const r=n.getBoundingClientRect(); return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), false, "QR does not intercept player clicks");
    assert.equal(await page.locator("#qr-fs").isVisible(), true);

    /* Paused is no reason to keep a bar across the screen: paused is when the
     * background picture shows, and it should be seen. */
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    const pausedFor = Date.now() - pausedAt;
    assert.ok(pausedFor >= 9500 && pausedFor < 13000, "paused controls hide about 10 s after the pause, took " + pausedFor + " ms");
    console.log("  ok   controls hide after 10 s while paused, too");

    // The round toggles stay, and bring back what they name.
    assert.equal(await page.locator("#fs-toggle-bottom").isVisible(), true, "the bottom toggle stays on screen");
    assert.equal(await page.locator("#fs-toggle-top").isVisible(), false, "with nothing up next there is no top row to toggle");
    const toggle = await page.locator("#fs-toggle-bottom").boundingBox();
    const shownBar = await page.locator("#stage-controls").evaluate((n) => {
      n.classList.remove("stage-controls-hidden"); const r = n.getBoundingClientRect(); n.classList.add("stage-controls-hidden"); return { top: r.top, bottom: r.bottom };
    });
    assert.ok(toggle.y >= shownBar.bottom, "the bottom toggle sits under the controls, not on them");
    assert.ok(Math.abs(toggle.x + toggle.width / 2 - 640) < 2, "and in the middle");
    await page.click("#fs-toggle-bottom");
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    assert.equal(await page.locator("#fs-toggle-bottom").getAttribute("aria-expanded"), "true");
    console.log("  ok   the round toggle at the bottom stays on screen and brings the controls back");

    // The hide button: everything away now, and kept away until a toggle.
    assert.equal(await page.locator("#hide-controls-btn").isVisible(), true, "fullscreen controls offer a hide button");
    await page.click("#hide-controls-btn");
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    await page.mouse.move(400, 300);
    await page.mouse.move(700, 340);
    await page.mouse.click(700, 340);
    await page.waitForTimeout(600);
    assert.equal(await page.locator("#stage-controls").evaluate((n) => n.classList.contains("stage-controls-hidden")), true, "hidden by hand, the mouse does not bring them back");
    assert.equal(await page.locator("#fs-toggle-bottom").isVisible(), true);
    // A remote finds the toggle, the only thing left, and OK brings the bar back.
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.id), "fs-toggle-bottom", "the remote lands on the toggle");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    // And the toggle puts it away again.
    await page.click("#fs-toggle-bottom");
    await page.waitForSelector("#stage-controls.stage-controls-hidden", { state: "attached" });
    await page.click("#fs-toggle-bottom");
    await page.waitForSelector("#stage-controls:not(.stage-controls-hidden)");
    console.log("  ok   the hide button clears the screen until a round toggle brings the controls back");

    // Chromium on CI cannot resize its window while it is fullscreen.
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.waitForSelector("#stage-controls-home #stage-controls");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#fs-btn").click();
    await page.waitForFunction(() => document.fullscreenElement === document.getElementById("stage"));
    await page.waitForSelector("#stage #stage-controls");
    await page.waitForTimeout(300);
    const mobile = await page.locator("#stage-controls").boundingBox();
    assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 390, "mobile overlay fits horizontally");
    assert.equal(await page.locator("#qr-fs").isVisible(), true);
    assert.equal(await page.locator("#play-btn").isVisible(), true);
    const mobileStage = await page.locator("#stage").boundingBox();
    const mobileJoin = await page.locator("#fs-join").boundingBox();
    assert.ok(mobileJoin.y >= mobileStage.y + 80, "mobile QR also clears the top menu row");
    console.log("  ok   QR sits below the top menu icons without blocking clicks; bottom controls fit mobile");
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.waitForSelector("#stage-controls-home #stage-controls");
    assert.equal(await page.locator("#stage-controls-home #stage-controls").count(), 1);

    /* One volume, the device's: the player plays at full and there is no room
     * slider to disagree with the TV. Switching it off brings the slider
     * back, and the slider back into charge. */
    assert.equal(await page.evaluate(() => KN.app.player.volume()), 100, "the player plays at full volume");
    assert.equal(await page.locator("#vol").isVisible(), false, "no room volume slider by default");
    assert.equal(await page.locator("#mute-btn").isVisible(), true, "mute is still there");
    await page.click('.tab[data-tab="config"]');
    assert.equal(await page.locator("#cfg-device-volume").isChecked(), true, "Use the TV's volume is on by default");
    await page.locator("#cfg-device-volume").uncheck();
    await page.waitForSelector("#vol", { state: "visible" });
    await page.evaluate(() => { const v = document.getElementById("vol"); v.value = "40"; v.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.waitForFunction(() => KN.app.player.volume() === 40);
    await page.locator("#cfg-device-volume").check();
    await page.waitForFunction(() => KN.app.player.volume() === 100);
    assert.equal(await page.locator("#vol").isVisible(), false);
    console.log("  ok   songs play at full volume so the TV's own volume is the only one; the room slider is an option");
    await page.evaluate(() => KN.app.player.play());
    await page.click("#leave-btn"); await page.click("#leave-room-close");
    await page.waitForSelector("#view-home:not([hidden])");
    await page.fill("#join-name", "Guest"); await page.fill("#join-code", "XYZ234");
    await page.click("#join-form button");
    await page.click("#name-gate-form button[type=submit]");
    await page.waitForSelector("#view-room:not([hidden])");
    assert.equal(await page.locator("#transport-home #transport").count(), 1);
    assert.equal(await page.locator("#transport").isVisible(), true);
    console.log("  ok   guests keep their normal playback controls below the room");
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    await new Promise((r) => site.close(r));
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
