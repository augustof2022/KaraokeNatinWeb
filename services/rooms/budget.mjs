// Exhaust only the local test budget. Each new room reserves 100 of 2,000.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
const levels = new Set();
for (let i = 0; i < 21; i++) {
  const code = randomBytes(3).toString("hex").toUpperCase();
  const ws = new WebSocket("ws://127.0.0.1:8797/v1/"+code,{
    protocols:["kn1","host."+randomBytes(16).toString("hex")],
    headers:{Origin:"http://127.0.0.1:8798"}
  });
  const value = await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error("Budget check timed out")),5000);
    ws.onmessage = e => { clearTimeout(timer); resolve(JSON.parse(e.data)[1]); ws.close(); };
    ws.onclose = e => { clearTimeout(timer); resolve(e.code); };
    ws.onerror = ()=>reject(Error("Budget connection failed"));
  });
  levels.add(value);
  if (value === 4029) break;
}
for (const value of [80,95,4029]) assert.ok(levels.has(value), "missing budget signal "+value);
console.log("App budget warnings and exhaustion passed");
