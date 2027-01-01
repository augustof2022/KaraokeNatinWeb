/* Real search UI and provider adapters with deterministic mirror data. */
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("playwright");
const root = path.resolve(__dirname,"..");
const origin = "https://karaoke.test";
const video = i => ({url:"/watch?v="+String(i).padStart(11,"0"),type:"stream",
  title:"Track "+i+" by Westlife (Karaoke)",uploaderName:"Sing King",duration:212});
async function main() {
  const browser = await chromium.launch({args:["--no-sandbox"]});
  const errors = [];
  try {
    const page = await browser.newPage({viewport:{width:1280,height:720},serviceWorkers:"block"});
    page.setDefaultTimeout(9000);
    page.on("pageerror",e=>errors.push(e.message));
    let reads = 0, continuations = 0;
    await page.route("**/*",route=>{
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.fulfill({path:path.join(root,url.pathname === "/" ? "index.html" : url.pathname)});
      if (url.pathname === "/search" || url.pathname === "/nextpage/search") {
        reads++;
        const more = url.pathname.startsWith("/nextpage");
        if (more) {
          continuations++;
          assert.equal(url.searchParams.get("nextpage"),"abc+/=");
        }
        return route.fulfill({json:{items:Array.from({length:24},(_,i)=>video(i+(more?21:0))), nextpage:more?null:"abc+/="},
          headers:{"access-control-allow-origin":"*"}});
      }
      return route.abort();
    });
    await page.goto(origin);
    await page.evaluate(()=>{
      localStorage.setItem("kn:light-search","1");
      localStorage.setItem("kn:osk","0");
      KN.net.host = (code,opts)=>{
        window.events=opts.on;
        return {guests:()=>[],onlineBrokers:()=>1,stop(){},broadcast(){}};
      };
      KN.player.create = ()=>Promise.resolve({
        on(){return this;}, load(){}, play(){}, pause(){}, stop(){}, destroy(){},
        seek(){}, time:()=>0, duration:()=>200, volume:()=>80, mute:()=>false, meta:()=>null
      });
      document.getElementById("cfg-light-search").checked=true;
      document.getElementById("cfg-osk").checked=false;
    });
    await page.click("#host-btn");
    const tab = name => page.click('.tab[data-tab="'+name+'"]');
    await tab("search");
    await page.waitForSelector(".discover-chip");
    assert.equal(reads,0);
    const button = i => page.locator("#results .add-btn").nth(i);
    const submit = async q=>{
      await page.fill("#q",q);
      await page.click("#search-form button");
      await page.waitForFunction(()=>!KN.app.searchBusy);
    };
    await submit("Westlife");
    assert.equal(await page.locator("#results .row").count(),12);
    await button(0).click();
    assert.equal(await button(0).textContent(),"Playing");
    await button(1).click();
    assert.match(await button(1).textContent(),/Added #1/);
    await button(1).evaluate(b=>b.click());
    assert.equal(await page.evaluate(()=>KN.app.state.queue.length),1);
    await page.evaluate(()=>{
      const s=KN.app.state, sid=s.queue[0].sid;
      const g={id:"other",send(){}};
      events["guest-message"](g,{type:"REMOVE",sid});
      events["guest-message"](g,{type:"ADD",unique:true,video:{id:s.queue[0].id}});
    });
    assert.equal(await page.evaluate(()=>KN.app.state.queue.length),1);
    await page.waitForTimeout(600);
    await button(1).click();
    assert.equal(await button(1).textContent(),"+ Add");
    await page.click("#undo-removal button");
    assert.match(await button(1).textContent(),/Added #1/);
    console.log("  ok   playing, duplicate taps, queue ownership and Undo");
    await page.click("#more-results");
    assert.equal(await button(0).getAttribute("data-video"),"00000000012");
    assert.equal(continuations,0);
    await page.click("#more-results");
    await page.waitForFunction(()=>!KN.app.searchBusy);
    assert.equal(continuations,1);
    assert.equal(await button(0).getAttribute("data-video"),"00000000024");
    await page.click("#prev-results");
    await page.click("#prev-results");
    assert.match(await button(1).textContent(),/Added #1/);
    assert.equal(await page.locator("#kn-probes iframe").count(),0);
    const before = reads;
    await page.fill("#q","");
    assert.equal(await page.locator(".discover-chips").first().getByText("Westlife",{exact:true}).count(),1);
    assert.equal(await page.locator(".discover-chips").getByText("Sing King",{exact:true}).count(),1);
    assert.equal(await page.locator("#results .row").count(),6);
    assert.equal(await page.locator('#results [data-video="00000000001"]').count(),0);
    assert.equal(reads,before);
    await submit("Westlife");
    assert.equal(reads,before);
    console.log("  ok   bounded TV pages, deduplication, on-demand continuation and local discovery");
    await tab("config");
    await page.locator("#cfg-light-search").uncheck();
    await page.locator("#cfg-tv-performance").uncheck();
    await page.evaluate(()=>{
      KN.embed.filter=(videos,opts)=>{
        setTimeout(()=>{videos.forEach((v,i)=>opts.onAccept(v,i,KN.embed.YES));opts.onDone({dropped:0,unsure:0});},0);
        return {cancel(){}};
      };
    });
    await page.setViewportSize({width:390,height:844});
    await tab("search");
    await submit("Westlife");
    assert.equal(await page.locator("#results .row").count(),15);
    await page.click("#more-results");
    await page.waitForFunction(()=>!KN.app.searchBusy);
    assert.equal(await page.locator("#results .row").count(),24);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await tab("queue");
    await tab("search");
    assert.equal(await page.locator("#results .row").count(),24);
    await page.evaluate(()=>{
      window.KN.search.search = (q,i,opts)=>new Promise(resolve=>{
        window.late=()=>resolve({results:[{id:"xxxxxxxxxxx",title:"Late karaoke"}]});
        opts.signal.addEventListener("abort",()=>window.aborted=true);
      });
    });
    await page.fill("#q","Slow");
    await page.click("#search-form button");
    await page.fill("#q","");
    await page.evaluate(()=>window.late());
    assert.equal(await page.evaluate(()=>window.aborted),true);
    assert.equal(await page.locator('[data-video="xxxxxxxxxxx"]').count(),0);
    await page.evaluate(()=>{
      KN.search.search=()=>Promise.resolve({results:Array.from({length:30},(_,i)=>({
        id:"D"+String(i).padStart(10,"0"),title:"Rock karaoke "+i,author:"Band"
      }))});
      KN.embed.filter=(videos,opts)=>{
        setTimeout(()=>{
          const good=videos.filter(v=>Number(v.id.slice(1))>=24);
          good.forEach((v,i)=>opts.onAccept(v,i,KN.embed.YES));
          opts.onDone({dropped:videos.length-good.length,unsure:0});
        },0);
        return {cancel(){}};
      };
    });
    await submit("Blocked");
    assert.match(await page.textContent("#search-status"),/No matching songs/);
    await page.click("#more-results");
    await page.waitForFunction(()=>!KN.app.searchBusy);
    assert.equal(await page.locator("#results .row").count(),6);
    assert.equal(await page.locator("#results .discover-chip").count(),0);
    const ranked=await page.evaluate(()=>KN.discovery.rank(
      [{id:"seed",title:"OPM Rock - My Song (Karaoke)",author:"A"}],[],[],
      [{id:"b",title:"Rock karaoke",author:"B"},{id:"c",title:"Unrelated",author:"C"}]
    ));
    assert.deepEqual(ranked.songs.map(v=>v.id),["b"]);
    assert.deepEqual(errors,[]);
    console.log("  ok   phone Show more, tab restoration and cancelled searches");
  } finally { await browser.close(); }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
