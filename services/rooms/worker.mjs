// One hibernating socket hub per code. Only the host produces snapshots and
// decides who can see them. No song, name or message history is stored here.
const deny = status => new Response(null, {status});
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response("room-v1");
    const room = /^\/v1\/([A-Z0-9]{6})$/.exec(path);
    if (!room) return deny(404);
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return deny(426);
    if (request.headers.get("Origin") !== env.ALLOWED_ORIGIN) return deny(403);
    if (!(await env.JOINS.limit({key:request.headers.get("CF-Connecting-IP") || "local"})).success) return deny(429);
    const auth = request.headers.get("Sec-WebSocket-Protocol") || "";
    if (!/^kn1, *(host\.[a-z0-9]{32}|guest\.kn_[a-z0-9]{24,64})$/.test(auth)) return deny(403);
    return env.ROOMS.getByName(room[1]).fetch(request);
  }
};

// Allocate small blocks across all rooms instead of writing a row per message.
// Unused reservations expire at midnight UTC. This is an app budget, not an
// account-wide measurement. Leave headroom for other Workers and failed upgrades.
const BLOCK = 100;
export class Budget {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql;
    this.limit = Number(env.REQUEST_BUDGET || 80000);
    this.sql.exec("CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY, day INTEGER, reserved INTEGER)");
  }
  fetch() {
    const day = Math.floor(Date.now()/86400000);
    const row = this.sql.exec("SELECT reserved FROM usage WHERE id=1 AND day=?",day).toArray()[0];
    const reserved = (row?.reserved || 0) + BLOCK;
    const percent = Math.floor(100 * reserved / this.limit);
    if (reserved <= this.limit) this.sql.exec("INSERT OR REPLACE INTO usage VALUES (1,?,?)", day, reserved);
    return Response.json({day, percent:reserved <= this.limit ? Math.min(99,percent) : 100, allowed:reserved <= this.limit});
  }
}

function close(socket, code = 4000) {
  try { socket.close(code, "Room connection closed"); } catch {}
}
function send(socket, frame) {
  if (!socket || socket.readyState !== 1) return false;
  try { socket.send(JSON.stringify(frame)); return true; }
  catch { close(socket); return false; }
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    // Socket attachments survive hibernation without SQL writes on every
    // heartbeat. Losing a partial block when the room empties is conservative.
    const saved = this.active("host")?.deserializeAttachment();
    this.remaining = saved?.remaining || 0;
    this.day = saved?.day;
    this.percent = saved?.percent;
  }
  saveBudget() {
    this.active("host")?.serializeAttachment({
      role:"host", remaining:this.remaining, day:this.day, percent:this.percent
    });
  }
  active(tag) {
    return this.ctx.getWebSockets(tag).find(s => s.readyState === 1 && !s.deserializeAttachment().retired);
  }
  retire(socket, code) {
    socket.serializeAttachment({retired:true});
    close(socket, code);
  }
  stopGuests() {
    for (const s of this.ctx.getWebSockets("guest")) this.retire(s,4001);
  }
  // One upgrade counts as one request. Twenty inbound messages count as one.
  async reserve() {
    this.remaining = 0;
    try {
      const res = await this.env.BUDGET.getByName("daily").fetch("https://internal/reserve");
      const {day, percent, allowed} = await res.json();
      this.day = day;
      this.percent = percent;
      this.remaining = allowed ? BLOCK * 20 : 0;
      send(this.active("host"), ["usage",percent]);
      if (allowed) return;
    } catch { this.percent = null; }
    this.stopGuests();
    const host = this.active("host");
    if (host) this.retire(host, this.percent === 100 ? 4029 : 4000);
  }
  async fetch(request) {
    const [role, id] = request.headers.get("Sec-WebSocket-Protocol").split(",")[1].trim().split(".");
    const hosting = role === "host";
    return this.ctx.blockConcurrencyWhile(async () => {
      const host = this.active("host");
      if (!hosting && !host) return deny(404);
      if (hosting) {
        this.sql.exec("CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, secret TEXT)");
        const owner = this.sql.exec("SELECT secret FROM owner WHERE id=1").toArray()[0];
        if (owner && owner.secret !== id) return deny(403);
        if (!owner) {
          this.sql.exec("INSERT INTO owner VALUES (1,?)",id);
          await this.ctx.storage.setAlarm(Date.now()+43200000);
        }
      }
      if (this.remaining < 20 || this.day !== Math.floor(Date.now()/86400000)) await this.reserve();
      if (this.remaining < 20) {
        if (this.percent !== 100) return deny(503);
        // Browsers hide HTTP status codes on failed upgrades. Deliver a
        // specific close code for a confirmed app budget exhaustion.
        const pair = new WebSocketPair();
        pair[1].accept();
        close(pair[1],4029);
        return new Response(null,{status:101,webSocket:pair[0],headers:{"Sec-WebSocket-Protocol":"kn1"}});
      }
      this.remaining -= 20;
      if (hosting && host) {
        this.retire(host,4009);
        this.stopGuests();
      }
      const pair = new WebSocketPair();
      const socket = pair[1];
      const route = crypto.randomUUID();
      if (!hosting) {
        const old = this.active(id);
        if (old) this.retire(old,4009);
        else if (this.ctx.getWebSockets("guest").length >= 40) return deny(429);
      }
      this.ctx.acceptWebSocket(socket, hosting ? ["host"] : ["guest",id,route]);
      socket.serializeAttachment({role,route});
      this.saveBudget();
      send(socket, ["ready", this.percent]);
      if (!hosting && !send(host, ["join",route,id])) this.retire(socket,4001);
      return new Response(null,{status:101,webSocket:pair[0],headers:{"Sec-WebSocket-Protocol":"kn1"}});
    });
  }
  async webSocketMessage(socket, raw) {
    if (typeof raw !== "string" || raw.length > 524288) return close(socket,4002);
    if (this.remaining <= 0 || this.day !== Math.floor(Date.now()/86400000)) {
      await this.ctx.blockConcurrencyWhile(() => this.reserve());
      if (!this.remaining) return;
    }
    this.remaining--;
    this.saveBudget();
    const meta = socket.deserializeAttachment();
    if (meta.retired || socket.readyState !== 1) return;
    let frame;
    try { frame = JSON.parse(raw); } catch { return close(socket,4002); }
    if (!Array.isArray(frame)) return close(socket,4002);
    const [op, target, data] = frame;
    if (op === "ping") return void send(socket, ["pong"]);
    if (meta.role === "host") {
      if (typeof target !== "string" || !/^[a-f0-9-]{36}$/.test(target)) return;
      const guest = this.active(target);
      if (!guest) return;
      if (op === "ack") send(guest,["pong"]);
      if (op === "drop") this.retire(guest,4003);
      if (op === "send") send(guest,["data",data]);
    } else if (op === "data" && target && typeof target.type === "string") {
      if (!send(this.active("host"),["data",meta.route,target])) close(socket,4001);
    } else if (op === "probe") {
      send(this.active("host"), ["probe", meta.route]);
    } else close(socket,4002);
  }
  webSocketClose(socket) {
    close(socket,1000);
    const meta = socket.deserializeAttachment();
    if (!meta || meta.retired) return;
    if (meta.role === "host") this.stopGuests();
    else send(this.active("host"),["left",meta.route]);
  }
  webSocketError(socket) { this.webSocketClose(socket); }
  async alarm() {
    if (this.active("host")) await this.ctx.storage.setAlarm(Date.now()+43200000);
    else await this.ctx.storage.deleteAll();
  }
}
