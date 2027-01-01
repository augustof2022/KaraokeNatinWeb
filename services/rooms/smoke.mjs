// Run with Node 24 against a local Worker or a new workers.dev deployment.
// Only synthetic room messages are exchanged.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
const [endpoint, origin] = process.argv.slice(2);
const code = () => randomBytes(3).toString("hex").toUpperCase();
const room = code();
const owner = "host." + randomBytes(16).toString("hex");
const guest = "guest.kn_" + randomBytes(12).toString("hex");
const sockets = [];
function connect(auth, channel = room, source = origin) {
  const socket = new WebSocket(endpoint + "/v1/" + channel, {
    headers:{Origin:source}, protocols:["kn1",auth]
  });
  sockets.push(socket);
  const messages = [], waits = [];
  socket.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg[0] === "usage") return;
    if (waits.length) waits.shift()(msg);
    else messages.push(msg);
  };
  socket.next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise(r => waits.push(r));
  socket.write = data => socket.send(JSON.stringify(data));
  return socket;
}
async function denied(ws) {
  await Promise.race([once(ws,"error"),once(ws,"open").then(()=>assert.fail("unexpected connection"))]);
}
const timeout = setTimeout(()=>{console.error("Room smoke test timed out");process.exit(1);},20000);
try {
  const host = connect(owner);
  assert.equal((await host.next())[0],"ready");
  const phone = connect(guest);
  assert.equal((await phone.next())[0],"ready");
  const [op,route,id] = await host.next();
  assert.equal(op,"join");
  assert.equal("guest."+id,guest);
  phone.write(["data",{type:"RESYNC"}]);
  assert.deepEqual(await host.next(),["data",route,{type:"RESYNC"}]);
  host.write(["send",route,{type:"STATE",rev:42}]);
  assert.deepEqual(await phone.next(),["data",{type:"STATE",rev:42}]);
  phone.write(["probe"]);
  assert.deepEqual(await host.next(),["probe",route]);
  host.write(["ack",route]);
  assert.deepEqual(await phone.next(),["pong"]);
  console.log("Two-way room exchange and wake probe passed");
  if (process.env.KN_NEGATIVE_TESTS) {
    await denied(connect("host."+"z".repeat(32)));
    await denied(connect(guest,code()));
    await denied(connect(guest,room,"https://example.invalid"));
    const rescan = connect(guest);
    assert.equal((await rescan.next())[0],"ready");
    const next = await host.next();
    assert.equal(next[0],"join");
    assert.notEqual(route,next[1]);
    host.write(["send",route,{type:"OLD"}]);
    host.write(["send",next[1],{type:"NEW"}]);
    assert.deepEqual(await rescan.next(),["data",{type:"NEW"}]);
    rescan.write(["send",next[1],{type:"FORGED"}]);
    assert.deepEqual(await host.next(),["left",next[1]]);
    console.log("Owner protection, origin, room isolation and stale route checks passed");
  }
} finally {
  clearTimeout(timeout);
  for (const ws of sockets) ws.close();
}
