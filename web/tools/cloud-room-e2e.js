// Chromium + a real local Workers runtime. The final fallback check runs with
// the same local broker and Chromium ICE configuration as reconnect-e2e.js.
"use strict";
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const broker = require("./broker");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const origin = "http://127.0.0.1:8798";
const endpoint = "ws://127.0.0.1:8797";
async function main() {
  const site = require("node:http").createServer((req,res)=>{
    const file = path.join(root,req.url.split("?")[0] === "/" ? "index.html" : req.url.split("?")[0]);
    if (!file.startsWith(root+path.sep)) return res.writeHead(404).end();
    res.setHeader("Content-Type",file.endsWith(".js")?"application/javascript":file.endsWith(".css")?"text/css":"text/html");
    require("node:fs").createReadStream(file).on("error",()=>res.end()).pipe(res);
  });
  await new Promise(r=>site.listen(8798,"127.0.0.1",r));
  const local = await broker.start(0);
  const browser = await chromium.launch({args:["--no-sandbox","--disable-features=WebRtcHideLocalIpsWithMdns"]});
  const errors = [];
  try {
    async function profile() {
      const ctx = await browser.newContext({serviceWorkers:"block"});
      await require("./conn-diag").track(ctx);
      ctx.setDefaultTimeout(12000);
      ctx.on("page",page => page.on("pageerror",e=>errors.push(e.message)));
      await ctx.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        return route.continue();
      });
      await ctx.addInitScript(({port,endpoint}) => {
        window.KN_ROOM_ENDPOINT = endpoint;
        window.KN_BROKERS = [{host:"127.0.0.1",port,path:"/",key:"peerjs"}];
        const WS = window.WebSocket;
        window.WebSocket = class extends WS {
          constructor(url,...args) {
            if (url.startsWith(endpoint) && window.blockCloud) throw Error("simulated service outage");
            super(url,...args);
            if (url.startsWith(endpoint)) window.roomSocket = this;
          }
        };
      },{port:local.port,endpoint});
      return ctx;
    }
    const host = await (await profile()).newPage();
    const phone = await profile();
    const guest = await phone.newPage();
    await host.goto(origin+"/#/host");
    await host.waitForFunction(()=>document.querySelector("#cloud-status").textContent.includes("online"));
    const code = await host.textContent("#room-code");
    const url = origin+"/#/r/"+code;
    await host.click('.tab[data-tab="config"]');
    await host.locator("#cfg-approval").check();
    await guest.goto(url);
    await guest.fill("#name-gate-input","Singer");
    await guest.click("#name-gate-form button[type=submit]");
    await guest.waitForFunction(()=>KN.app.guestSynced && KN.app.waiting);
    assert.equal(await guest.evaluate(()=>KN.app.joinDetail),"cloud");
    await host.click('.tab[data-tab="singers"]');
    await host.locator("#pending .row",{hasText:"Singer"}).first().locator(".row-actions button").first().click();
    await guest.waitForFunction(()=>!KN.app.waiting && KN.app.state.guests.length===1);
    const id = await guest.evaluate(()=>KN.app.clientId);
    assert.notEqual(await guest.evaluate(()=>KN.app.net.connectionId),id);
    assert.equal(await guest.evaluate(()=>JSON.stringify(KN.app.state).includes(KN.app.net.connectionId)),false);
    console.log("Approved guest joins over Cloudflare with a private resume identity");
    await guest.evaluate(()=>{
      for (const id of ["aaaaaaaaaaa","bbbbbbbbbbb"]) KN.app.net.send({type:"ADD",video:{id,title:"Test "+id,author:"Band",duration:100}});
    });
    await guest.waitForFunction(()=>KN.app.state.queue.length===1);
    assert.equal(await host.evaluate(()=>KN.app.state.queue.length),1);
    // Run real room commands from the search UI, independent of public mirrors.
    await guest.evaluate(()=>{
      KN.search.search=()=>Promise.resolve({results:["aaaaaaaaaaa","bbbbbbbbbbb","ccccccccccc"].map(id=>({
        id,title:"Test "+id+" (Karaoke)",author:"Band",duration:100
      }))});
      KN.embed.filter=(videos,opts)=>{
        setTimeout(()=>{videos.forEach((v,i)=>opts.onAccept(v,i,KN.embed.YES));opts.onDone({dropped:0,unsure:0});},0);
        return {cancel(){}};
      };
    });
    await guest.click('.tab[data-tab="search"]');
    await guest.fill("#q","Band");
    await guest.click("#search-form button");
    const action = guest.locator('#results [data-video="ccccccccccc"]');
    await guest.waitForSelector('#results [data-video="aaaaaaaaaaa"][data-state="playing"]');
    await guest.waitForSelector('#results [data-video="bbbbbbbbbbb"][data-state="added"]');
    assert.equal(await action.evaluate(b=>{b.click(); return b.dataset.state;}),"pending");
    await guest.waitForSelector('#results [data-video="ccccccccccc"][data-state="added"]');
    assert.match(await action.textContent(),/Added #2/);
    await guest.waitForTimeout(600);
    await action.click();
    await guest.waitForFunction(()=>KN.app.state.queue.length===1);
    await guest.click("#undo-removal button");
    await guest.waitForFunction(()=>KN.app.state.queue.length===2);
    assert.equal(await host.evaluate(()=>KN.app.state.queue[1].addedById),id);
    await action.click();
    await guest.waitForFunction(()=>KN.app.state.queue.length===1);
    // A host's request updates the guest's existing result, without granting
    // the guest a remove action.
    await host.evaluate(()=>KN.stats.recordSong({videoId:"ccccccccccc",title:"Host song",author:"Band",seconds:100}));
    await host.click('.tab[data-tab="search"]');
    await host.click('#results [data-video="ccccccccccc"]');
    await guest.waitForSelector('#results [data-video="ccccccccccc"][data-state="queued"]');
    assert.equal(await action.getAttribute("aria-disabled"),"true");
    assert.equal(await action.textContent(),"Queued #2");
    await host.click('.tab[data-tab="queue"]');
    await host.locator('#queue .row').last().locator('[title="Play next"]').click();
    await guest.waitForFunction(()=>document.querySelector('#results [data-video="ccccccccccc"]').textContent==="Queued #1");
    await host.locator('#queue .row').first().locator('[title="Remove"]').click();
    await guest.waitForSelector('#results [data-video="ccccccccccc"][data-state="add"]');
    console.log("Search confirms ownership, live positions, removal and Undo across the room");
    await guest.evaluate(()=>{window.dispatchEvent(new Event("online"));});
    await guest.waitForFunction(()=>KN.app.guestSynced);
    await guest.evaluate(()=>{window.roomSocket.close();});
    await guest.waitForFunction(()=>KN.app.guestSynced && window.roomSocket.readyState===1);
    assert.equal(await guest.evaluate(()=>KN.app.clientId),id);
    await guest.evaluate(()=>Object.defineProperty(document,"hidden",{configurable:true,value:true}));
    const scan = await phone.newPage();
    await scan.goto(url);
    await scan.waitForFunction(()=>KN.app.guestSynced && !KN.app.waiting);
    assert.equal(await scan.evaluate(()=>KN.app.clientId),id);
    await guest.waitForFunction(()=>KN.app.role===null,null,{polling:50});
    console.log("Queue, foreground return, socket loss and QR handoff passed");
    await host.reload();
    await host.waitForFunction(()=>KN.app.state.guests.length===1 && KN.app.net.guests()[0]?.cloud);
    await scan.waitForFunction(()=>KN.app.guestSynced && !KN.app.waiting);
    assert.equal(await scan.evaluate(()=>KN.app.clientId),id);
    assert.equal(await scan.evaluate(()=>KN.app.state.queue.length),1);
    console.log("Host reload preserves code, queue and approval");
    if (!process.env.KN_CLOUD_ONLY) {
      await scan.evaluate(()=>{window.blockCloud=true; window.roomSocket.close();});
      await scan.waitForFunction(()=>!KN.app.guestSynced || KN.app.joinDetail!=="cloud");
      await require("./conn-diag").waitConnected(scan,[host],25000);
      await scan.waitForFunction(()=>KN.app.guestSynced && KN.app.joinDetail==="127.0.0.1",null,{timeout:30000});
      assert.equal(await scan.evaluate(()=>KN.app.clientId),id);
      assert.equal(await scan.evaluate(()=>KN.app.waiting),false);
      assert.equal(await host.evaluate(()=>KN.app.state.guests.length),1);
      console.log("WebRTC fallback keeps one approved guest");
    }
    assert.deepEqual(errors,[]);
  } finally {
    await browser.close();
    local.peers.forEach(p=>p.socket.destroy());
    local.server.close(); site.close();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
