/* tools/conn-diag.js — say why a test guest did not connect.
 *
 * In CI a guest now and then sits for the whole timeout without ever showing
 * "connected", and the bare Playwright timeout says nothing about where it
 * stopped: the broker, the offer, ICE, or the data channel. These helpers
 * record every peer connection a page makes and, when a wait for the
 * connected badge runs out, print what each page knows before the error
 * propagates.
 *
 *   await diag.track(ctx);                         // once per browser context
 *   await diag.waitConnected(guest, [host], 30000); // instead of waitForSelector
 */
"use strict";

/** Record native peer connections between browsers using the local test broker. */
async function track(ctx) {
  await ctx.addInitScript(() => {
    if (window.__diagPcs) return;
    window.__diagPcs = [];
    const Native = window.RTCPeerConnection;
    if (!Native) return;
    const Wrapped = function (cfg) {
      // Both peers run on this machine. Public STUN/TURN lookups can stall
      // gathering in CI, leaving even the host without a local candidate.
      // Keep real ICE negotiation and data channels, using host candidates only.
      const local = window.KN_BROKERS?.length === 1 && window.KN_BROKERS[0].host === "127.0.0.1";
      const options = local ? { ...cfg, iceServers: [], iceCandidatePoolSize: 0 } : cfg;
      const pc = new Native(options);
      window.__diagPcs.push({ pc, at: Date.now(), servers: options?.iceServers?.length || 0 });
      return pc;
    };
    Wrapped.prototype = Native.prototype;
    Wrapped.generateCertificate = Native.generateCertificate;
    window.RTCPeerConnection = Wrapped;
  });
}

/** What one page can say about its connections, as plain data. */
async function snapshot(page) {
  return page.evaluate(async () => {
    const app = (window.KN && window.KN.app) || {};
    const net = app.net || {};
    const kind = (addr) => !addr ? "?" : /\.local$/.test(addr) ? "mdns" : addr.indexOf(":") >= 0 ? "ip6" : "ip4";
    const pcs = await Promise.all((window.__diagPcs || []).map(async ({ pc, at, servers }) => {
      const out = {
        ageMs: Date.now() - at, servers,
        conn: pc.connectionState, ice: pc.iceConnectionState,
        gather: pc.iceGatheringState, signal: pc.signalingState,
        local: {}, remote: {}, pairs: {}
      };
      try {
        const stats = await pc.getStats();
        stats.forEach((s) => {
          if (s.type === "local-candidate" || s.type === "remote-candidate") {
            const key = s.candidateType + "/" + s.protocol + "/" + kind(s.address || s.ip);
            const bag = s.type === "local-candidate" ? out.local : out.remote;
            bag[key] = (bag[key] || 0) + 1;
          } else if (s.type === "candidate-pair") {
            out.pairs[s.state] = (out.pairs[s.state] || 0) + 1;
          } else if (s.type === "data-channel") {
            out.channel = s.state;
          }
        });
      } catch (e) {
        out.statsError = String(e && e.message);
      }
      return out;
    }));
    return {
      role: app.role || null,
      connection: app.connection || null,
      joinPhase: app.joinPhase || null,
      joinDetail: app.joinDetail || null,
      joinFailure: app.joinFailure || null,
      joinFailCount: app.joinFailCount || 0,
      synced: !!app.guestSynced,
      netState: net.state || null,
      netPhase: net.phase || null,
      guests: typeof net.guests === "function" ? net.guests().map((l) => ({ id: l.id, open: l.isOpen() })) : undefined,
      badge: (document.querySelector("#conn") || {}).className || null,
      online: navigator.onLine,
      pcs
    };
  }).catch((e) => ({ error: String(e && e.message) }));
}

/** Print what every page knows, labelled. */
async function report(pages, why) {
  console.log("  .. connection diagnostics" + (why ? " (" + why + ")" : "") + ":");
  for (const [label, page] of pages) {
    console.log("  .. " + label + " " + JSON.stringify(await snapshot(page)));
  }
}

/**
 * Wait for `page` to show the connected badge. On a timeout, report on it and
 * on `others` (the host, other guests) and rethrow the original error.
 */
async function waitConnected(page, others, timeout) {
  try {
    await page.waitForSelector("#conn.conn-ok", { timeout: timeout || 30000 });
  } catch (e) {
    const pages = [["guest", page]];
    (others || []).forEach((p, i) => pages.push([i === 0 ? "host" : "page" + i, p]));
    await report(pages, "guest never showed connected");
    throw e;
  }
}

module.exports = { track, snapshot, report, waitConnected };
