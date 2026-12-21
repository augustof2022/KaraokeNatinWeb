/* TV features on the host screen, with a local player stand-in:
 *   - the fullscreen up-next strip, and playing a song from it
 *   - the built-in search keyboard
 *   - moving around with a remote's arrow keys
 *   - the host's own background picture or video, with its fade */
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
// A 2x2 PNG, enough to be a real picture.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4AWP8z8DwnwEIGBkYGBgYAAAeAAQB8iGmOQAAAABJRU5ErkJggg==", "base64");

function song(sid, title, by) {
  return { sid, id: (sid + "xxxxxxxxxxx").slice(0, 11), title, addedBy: by, duration: 200 };
}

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
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: "block" });
    const errors = [];
    context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      const stub = url.pathname === "/js/peer.js" ? NET : url.pathname === "/js/player.js" ? PLAYER : null;
      if (!stub) return route.continue();
      return route.fulfill({ contentType: "application/javascript", body: fs.readFileSync(path.join(ROOT, url.pathname), "utf8") + "\n" + stub });
    });
    await context.addInitScript(({ origin, room }) => {
      if (location.origin !== origin) return;
      const d = new Date();
      localStorage.setItem("kn:curfew", d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate());
      // Only the first load seeds the room; a reload keeps what the test did.
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("kn:host", JSON.stringify(room));
        localStorage.setItem("kn:osk", "1");
      }
    }, {
      origin: base,
      room: {
        at: Date.now(), code: "ABC234", token: "test",
        now: song("now", "Playing now", "Host"),
        queue: [song("aa", "First in line", "Ana"), song("bb", "Second “quoted” song", "Ben"), song("cc", "Third song", "Cy")],
        config: { sounds: false, scoring: false }
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(base + "/#/host");
    await page.waitForFunction(() => KN.app.state && KN.app.state.player.status === "playing");

    /* ── 1. fullscreen up-next strip ── */
    assert.equal(await page.locator("#fs-queue").isVisible(), false, "the strip is a fullscreen thing only");
    await page.locator("#fs-btn").click();
    await page.waitForFunction(() => document.body.classList.contains("stage-fullscreen"));
    await page.locator("#fs-queue").waitFor({ state: "visible" });
    const titles = await page.locator(".fs-queue-title").allTextContents();
    assert.deepEqual(titles, ["First in line", "Second “quoted” song", "Third song"]);
    const strip = await page.locator("#fs-queue").boundingBox();
    const items = await page.locator(".fs-queue-item").evaluateAll((n) => n.map((b) => Math.round(b.getBoundingClientRect().top)));
    assert.ok(items.every((t) => t === items[0]), "all songs sit in one row");
    assert.ok(strip.y < 40, "the strip runs along the top");
    await page.waitForSelector("#fs-queue.stage-controls-hidden", { state: "attached", timeout: 15000 });
    assert.equal(await page.locator("#fs-queue").evaluate((n) => n.inert), true, "the strip hides with the controls while a song plays");
    await page.mouse.move(640, 300);
    await page.waitForSelector("#fs-queue:not(.stage-controls-hidden)");
    await page.locator(".fs-queue-item", { hasText: "Second" }).click();
    await page.waitForFunction(() => KN.app.state.now && KN.app.state.now.title.indexOf("Second") === 0);
    // The interrupted song goes back to the front, as "Play now" always does.
    assert.deepEqual(await page.locator(".fs-queue-title").allTextContents(), ["Playing now", "First in line", "Third song"]);
    console.log("  ok   fullscreen shows the queue in one row along the top, with the controls, and plays a chosen song");

    /* ── 2. remote: arrow keys in fullscreen ── */
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.waitForSelector("#fs-queue.stage-controls-hidden", { state: "attached", timeout: 15000 });
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.id), "play-btn", "the first press reveals the controls and lands on play");
    assert.equal(await page.evaluate(() => document.body.classList.contains("kn-dpad")), true, "remote focus ring is on");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.id), "skip-btn");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement.id), "play-btn");
    await page.keyboard.press("ArrowUp");
    const up1 = await page.evaluate(() => document.activeElement.id || document.activeElement.className);
    assert.equal(up1, "seek", "up from play reaches the seek bar");
    // A slider keeps left/right for its value; up keeps moving.
    await page.keyboard.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains("fs-queue-item")), true, "up from the controls reaches the up-next strip");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.indexOf("Playing now") >= 0), true, "left reaches the start of the strip");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.indexOf("First in line") >= 0), true, "right moves along the strip");
    // Left alone for 10 s, the strip goes too, focus or no focus: focus waits
    // on its round toggle, so one press of OK brings the row straight back.
    await page.waitForSelector("#fs-queue.stage-controls-hidden", { state: "attached", timeout: 15000 });
    assert.equal(await page.evaluate(() => document.activeElement.id), "fs-toggle-top", "focus moves to the strip's toggle as the strip hides");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#fs-queue:not(.stage-controls-hidden)");
    assert.equal(await page.locator("#stage-controls").evaluate((n) => n.classList.contains("stage-controls-hidden")), true, "the top toggle brings back only the top row");
    await page.keyboard.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains("fs-queue-item")), true, "up from the toggle reaches the strip");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.indexOf("First in line") >= 0), true, "and moves along it again");
    // Focus survives a room update that rebuilds the strip.
    await page.evaluate(() => { KN.app.state.queue.push({ sid: "dd", id: "ddxxxxxxxxx", title: "Late arrival", addedBy: "Di", duration: 100 });
      document.getElementById("cfg-sounds").click();   // any room change re-renders
    });
    assert.equal(await page.locator(".fs-queue-item").count(), 4, "the strip was rebuilt");
    assert.equal(await page.evaluate(() => document.activeElement.textContent.indexOf("First in line") >= 0), true, "focus stays on the same song after a re-render");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => KN.app.state.now.title === "First in line");
    console.log("  ok   arrow keys reveal fullscreen controls, move between them and the strip, and Enter plays a song");
    console.log("  ok   a focused strip still hides after 10 s, leaving focus on its toggle, which brings it back");

    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.body.classList.contains("stage-fullscreen"));

    /* ── 3. remote: tabs and the setup panel in the normal view ── */
    await page.locator('.tab[data-tab="queue"]').focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.tab), "search");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => KN.app.tab), "search", "Enter opens the focused tab");

    /* ── 4. built-in keyboard ── */
    assert.equal(await page.locator("#q").getAttribute("readonly"), "", "the device keyboard is kept away");
    assert.equal(await page.locator("#q").getAttribute("inputmode"), "none");
    await page.locator("#search-osk .osk").waitFor({ state: "visible" });
    const panel = await page.locator(".side-col").boundingBox();
    const osk = await page.locator("#search-osk .osk").boundingBox();
    assert.ok(osk.x >= panel.x - 1 && osk.x + osk.width <= panel.x + panel.width + 1, "the keyboard fits inside the search panel");
    const video = await page.locator("#stage").boundingBox();
    assert.ok(video.width > 500 && video.y + video.height <= 720, "the video stays on screen while the keyboard is open");
    for (const k of ["o", "p", "m"]) await page.locator(`#search-osk .osk-key[data-key="${k}"]`).click();
    await page.locator('#search-osk .osk-key[data-key=" "]').click();
    await page.locator('#search-osk .osk-key[data-key="x"]').click();
    await page.locator('#search-osk .osk-key[data-key="back"]').click();
    assert.equal(await page.locator("#q").inputValue(), "opm ", "keys type, Delete removes the last letter");
    await page.locator("#q").focus();
    await page.keyboard.type("hits");
    assert.equal(await page.locator("#q").inputValue(), "opm hits", "a real keyboard still types");
    await page.evaluate(() => {
      KN.search.search = function () {
        return Promise.resolve({ source: "test", results: Array.from({ length: 8 }, (_, i) => ({ id: "r" + i + "xxxxxxxxx", title: "Song " + (i + 1) + " (Karaoke Version)", author: "Sing King Karaoke", duration: 200 })) });
      };
      KN.embed.check = function () { return Promise.resolve(KN.embed.YES); };
    });
    // Down from the field goes into the keyboard; the remote can type and search.
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains("osk-key")), true, "down from the field reaches the keyboard");
    await page.locator('#search-osk .osk-key[data-key="submit"]').focus();
    await page.keyboard.press("Enter");
    await page.locator("#results .row").first().waitFor();
    assert.equal(await page.locator("#search-osk .osk").isVisible(), true, "the keyboard stays while results arrive");
    const first = await page.locator("#results .row").first().boundingBox();
    assert.ok(first.y + first.height <= 720 && first.y > osk.y, "results are visible below the keyboard");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("#results")), true, "down from the keyboard reaches the results");
    await page.locator('#search-osk .osk-key[data-key="hide"]').click();
    assert.equal(await page.locator("#search-osk .osk").isVisible(), false, "Hide closes the keyboard");
    await page.locator("#q").click();
    assert.equal(await page.locator("#search-osk .osk").isVisible(), true, "tapping the field brings it back");
    console.log("  ok   the built-in keyboard types and searches inside the panel, with video and results still visible");

    /* ── 5. setup: switch the keyboard off, Enter toggles a checkbox ── */
    await page.locator('.tab[data-tab="config"]').click();
    await page.locator("#cfg-osk").focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#cfg-osk").isChecked(), false, "Enter toggles a checkbox");
    assert.equal(await page.evaluate(() => localStorage.getItem("kn:osk")), "0");
    // Up walks the Setup list (scrolled or not) and then lands on the open tab.
    let left = null;
    for (let i = 0; i < 8 && !left; i++) {
      await page.keyboard.press("ArrowUp");
      left = await page.evaluate(() => (document.activeElement.closest(".panel") ? null : document.activeElement.outerHTML.slice(0, 80)));
    }
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("data-tab")), "config", "up from the top of Setup lands on its own tab, not " + left);
    await page.locator('.tab[data-tab="search"]').click();
    assert.equal(await page.locator("#q").getAttribute("readonly"), null, "switched off, the ordinary keyboard is back");
    assert.equal(await page.locator("#search-osk .osk").isVisible(), false);
    await page.locator("#q").fill("typed normally");
    assert.equal(await page.locator("#q").inputValue(), "typed normally");
    console.log("  ok   the keyboard can be switched off in Setup, and Enter toggles a checkbox");

    /* ── 5b. paging long panels with buttons ── */
    const pill = page.locator("#panel-scroll");
    const overflows = () => page.evaluate(() => {
      const box = document.querySelector(".panels");
      return box.scrollHeight > box.clientHeight + 4;
    });
    const dirOff = (d) => page.locator('#panel-scroll [data-dir="' + d + '"]').getAttribute("aria-disabled");
    await page.waitForFunction(() => document.querySelectorAll("#results .row").length >= 8);
    assert.equal(await overflows(), true, "eight results are more than the panel holds");
    await pill.waitFor({ state: "visible" });
    assert.equal(await dirOff("-1"), "true", "nothing above the top");
    assert.equal(await dirOff("1"), "false");
    await page.locator('#panel-scroll [data-dir="1"]').click();
    await page.waitForFunction(() => document.querySelector(".panels").scrollTop > 100);
    await page.waitForFunction(() => document.querySelector('#panel-scroll [data-dir="-1"]').getAttribute("aria-disabled") === "false");
    // With the remote: right from a result reaches the buttons; OK pages down to the end.
    await page.locator("#results .row").nth(4).locator("button").last().focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("#panel-scroll")), true, "right from a result reaches the scroll buttons");
    await page.locator('#panel-scroll [data-dir="1"]').focus();
    for (let i = 0; i < 6 && (await dirOff("1")) !== "true"; i++) {
      await page.keyboard.press("Enter");
      await page.waitForTimeout(500);
    }
    assert.equal(await dirOff("1"), "true", "OK on the down button reaches the end of the list");
    assert.equal(await page.evaluate(() => { const b = document.querySelector(".panels"); return b.scrollTop + b.clientHeight >= b.scrollHeight - 2; }), true);
    // The panel keeps clear of the buttons while they show.
    const right = await page.evaluate(() => {
      const row = document.querySelector("#results .row").getBoundingClientRect();
      const btns = document.getElementById("panel-scroll").getBoundingClientRect();
      return row.right <= btns.left + 1;
    });
    assert.equal(right, true, "results do not run under the buttons");
    // Setup is long too; a short panel has no buttons.
    await page.locator('.tab[data-tab="config"]').click();
    await page.waitForFunction(() => {
      const box = document.querySelector(".panels");
      return !document.getElementById("panel-scroll").hidden === box.scrollHeight > box.clientHeight + 4;
    });
    assert.equal(await overflows(), true, "Setup is longer than the panel at 720p");
    assert.equal(await pill.isVisible(), true, "Setup gets the scroll buttons");
    await page.locator('#panel-scroll [data-dir="1"]').click();
    await page.waitForFunction(() => document.querySelector(".panels").scrollTop > 100);
    await page.locator('.tab[data-tab="singers"]').click();
    await page.waitForFunction(() => document.getElementById("panel-scroll").hidden);
    assert.equal(await overflows(), false, "the singers list fits");
    console.log("  ok   long panels (search results, Setup) get scroll buttons that work with the remote; short ones do not");

    /* ── 6. background picture ── */
    await page.locator('.tab[data-tab="config"]').click();
    assert.equal(await page.locator("#backdrop-remove").isVisible(), false);
    await page.locator("#backdrop-file").setInputFiles({ name: "party.png", mimeType: "image/png", buffer: PNG });
    await page.locator("#backdrop-remove").waitFor({ state: "visible" });
    assert.equal(await page.locator("#backdrop-name").textContent(), "Picture: party.png");
    assert.equal(await page.locator("#stage-backdrop .stage-backdrop-image").count(), 1);
    assert.equal(await page.locator("#stage-backdrop").evaluate((n) => n.classList.contains("on")), false, "hidden while a song plays");
    await page.evaluate(() => KN.app.player.pause());
    await page.waitForFunction(() => document.getElementById("stage-backdrop").classList.contains("on"));
    const fade = await page.locator("#stage-backdrop").evaluate((n) => getComputedStyle(n).transitionDuration);
    assert.match(fade, /^3s/, "fades over 3 seconds by default");
    await page.evaluate(() => document.body.classList.add("tv-performance"));
    assert.match(await page.locator("#stage-backdrop").evaluate((n) => getComputedStyle(n).transitionDuration), /^3s/, "TV performance mode keeps the fade");
    await page.evaluate(() => document.body.classList.remove("tv-performance"));
    await page.locator("#play-btn").click();
    await page.waitForFunction(() => !document.getElementById("stage-backdrop").classList.contains("on"));
    console.log("  ok   a background picture shows when paused, fades (3 s), and leaves when play is pressed");

    await page.locator("#backdrop-fit").selectOption("tile");
    assert.equal(await page.locator("#stage-backdrop").getAttribute("data-fit"), "tile");
    await page.locator("#backdrop-fade").selectOption("5");
    assert.equal(await page.locator("#stage-backdrop").evaluate((n) => n.style.getPropertyValue("--backdrop-fade")), "5s");
    // The picture and the settings outlive a reload; an empty queue shows it.
    await page.evaluate(() => { KN.app.state.queue = []; });
    await page.locator("#skip-btn").click();
    await page.waitForFunction(() => !KN.app.state.now);
    await page.reload();
    await page.waitForFunction(() => !!KN.app.state);
    await page.locator("#stage-backdrop .stage-backdrop-image").waitFor({ state: "attached" });
    await page.waitForFunction(() => document.getElementById("stage-backdrop").classList.contains("on"));
    assert.equal(await page.locator("#stage-backdrop").getAttribute("data-fit"), "tile", "the size choice is kept");
    assert.equal(await page.locator("#backdrop-fade").inputValue(), "5", "the fade choice is kept");
    assert.equal(await page.locator("#stage").evaluate((n) => n.classList.contains("backdrop-on")), true, "shows on an idle screen in the normal view");
    console.log("  ok   the background, its size and its fade are kept on this device across a reload");

    /* ── 7. background video ── */
    await page.locator('.tab[data-tab="config"]').click();
    await page.locator("#backdrop-file").setInputFiles({ name: "loop.webm", mimeType: "video/webm", buffer: Buffer.from("not really a video") });
    await page.waitForFunction(() => document.getElementById("backdrop-name").textContent === "Video: loop.webm");
    const vid = await page.locator("#stage-backdrop video").evaluate((v) => ({ loop: v.loop, muted: v.muted }));
    assert.deepEqual(vid, { loop: true, muted: true }, "a video background loops without sound");
    assert.equal(await page.locator("#backdrop-note").isVisible(), true, "tiling a video explains what happens instead");
    await page.locator("#backdrop-remove").click();
    assert.equal(await page.locator("#stage-backdrop").evaluate((n) => n.children.length), 0, "removed from the screen at once");
    // "No background" (and the toast) mean the device has deleted the file.
    await page.waitForFunction(() => document.getElementById("backdrop-name").textContent === "No background");
    await page.reload();
    await page.waitForFunction(() => !!KN.app.state);
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#stage-backdrop").evaluate((n) => n.children.length), 0, "a removed background stays removed");
    await page.locator("#backdrop-file").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
    await page.locator(".toast", { hasText: "Choose a picture or a video file." }).waitFor();
    console.log("  ok   a looping video background, removing it, and refusing other files");

    assert.deepEqual(errors, [], "no page errors");
  } finally {
    if (browser) await browser.close();
    site.close();
  }
}

main().then(() => console.log("TV feature checks passed"), (e) => { console.error(e); process.exit(1); });
