// 位置助手 Pro —— CDP 代理 + 本地网页控制台（优化版）
// 相对原版的主要改动见 ../优化说明.md
import { WebSocketServer, WebSocket } from "ws";
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";

const req = createRequire(import.meta.url);
const HERE = path.dirname(path.resolve(process.argv[1]));
const codex = req(path.join(HERE, "third-party/RemoteDebugCodex.js"));
const messageProto = req(path.join(HERE, "third-party/WARemoteDebugProtobuf.js"));

const DEBUG_PORT = Number(process.env.WMPF_DEBUG_PORT || 9421);
const CDP_PORT = Number(process.env.WMPF_CDP_PORT || 62000);
const HTTP_PORT = Number(process.env.WMPF_HTTP_PORT || 62010);
const WATCH_MS = Math.max(150, Number(process.env.WMPF_WATCH_MS || 500));
const PROBE_EVERY = Math.max(400, Number(process.env.WMPF_PROBE_MS || 1200));
const MAX_CTX = Math.max(8, Number(process.env.WMPF_MAX_CTX || 20));
const HOOK_VER = 3;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ───────────────────────── 微信私有调试协议 ─────────────────────────
const toCdp = [];
let messageCounter = 0;
let activeMiniapp = null;
const pending = [];
const inflight = new Map();
let cdpSeq = 1;
let connWaiters = [];

function isConnected() {
  return !!activeMiniapp && activeMiniapp.readyState === WebSocket.OPEN;
}

function waitConnected(ms) {
  if (isConnected()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), ms);
    connWaiters.push(() => finish(true));
  });
}

function encodeCdp(text) {
  const wrapped = codex.wrapDebugMessageData(
    { jscontext_id: "", op_id: Math.round(100 * Math.random()), payload: text },
    "chromeDevtools", 0);
  return messageProto.mmbizwxadevremote.WARemoteDebug_DebugMessage.encode({
    seq: ++messageCounter, category: "chromeDevtools", data: wrapped.buffer,
    compressAlgo: 0, originalSize: wrapped.originalSize,
  }).finish();
}

function rawSend(text) {
  const t = activeMiniapp;
  if (!t || t.readyState !== WebSocket.OPEN) return false;
  t.send(encodeCdp(text), { binary: true });
  return true;
}

function sendToMiniapp(text) {
  if (rawSend(text)) return true;
  pending.push(text);
  if (pending.length > 50) pending.shift();
  return false;
}

const debugWss = new WebSocketServer({ port: DEBUG_PORT });
log("[server] debug ws://localhost:" + DEBUG_PORT);

debugWss.on("connection", (ws) => {
  // 同一时刻只服务一个小程序调试连接（与原版一致）；新连接立即接管。
  for (const other of debugWss.clients) { if (other !== ws) { try { other.close(); } catch {} } }
  activeMiniapp = ws;
  primary = null;
  contexts = [];
  lastProbeAt = 0;
  log("[miniapp] connected" + (pending.length ? " (flush " + pending.length + ")" : ""));
  while (pending.length) {
    const text = pending.shift();
    if (!rawSend(text)) { pending.unshift(text); break; }
  }
  for (const w of connWaiters.splice(0)) { try { w(); } catch {} }
  // 连上就立刻尝试注入 + 恢复上次的伪造坐标，不等网页轮询。
  setTimeout(() => { ensureHook(true).catch((e) => log("[hook] auto error", String(e))); }, 20);

  ws.on("message", (data) => {
    let unwrapped = null;
    try {
      const decoded = messageProto.mmbizwxadevremote.WARemoteDebug_DebugMessage.decode(data);
      unwrapped = codex.unwrapDebugMessageData(decoded);
    } catch (e) { log("[miniapp] decode error", String(e).slice(0, 100)); return; }
    if (!unwrapped || unwrapped.category !== "chromeDevtoolsResult") return;
    const payload = String(unwrapped.data.payload);
    let obj = null;
    try { obj = JSON.parse(payload); } catch {}
    if (obj && typeof obj.id === "number" && inflight.has(obj.id)) {
      const fn = inflight.get(obj.id);
      inflight.delete(obj.id);
      try { fn(obj); } catch (e) { log("[cdp] inflight error", String(e)); }
    }
    for (const fn of [...toCdp]) { try { fn(payload); } catch {} }
  });
  ws.on("close", () => {
    if (activeMiniapp === ws) {
      activeMiniapp = null;
      primary = null;
      contexts = [];
      lastProbeAt = 0;
    }
    log("[miniapp] disconnected");
  });
  ws.on("error", (e) => log("[miniapp] ws error", String(e && e.message || e)));
});

async function cdpEval(expression, contextId, timeoutMs = 6000) {
  const started = Date.now();
  if (!isConnected()) {
    const ok = await waitConnected(timeoutMs);
    if (!ok) return { ok: false, error: "小程序未连接" };
  }
  return new Promise((resolve) => {
    if (!isConnected()) { resolve({ ok: false, error: "小程序未连接" }); return; }
    const id = ++cdpSeq;
    const params = { expression, returnByValue: true, awaitPromise: true };
    if (contextId) params.contextId = contextId;
    const left = Math.max(300, timeoutMs - (Date.now() - started));
    const timer = setTimeout(() => {
      if (inflight.delete(id)) resolve({ ok: false, error: "执行超时（小程序可能正在重连，再试一次）" });
    }, left);
    inflight.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) { resolve({ ok: false, error: msg.error.message || "CDP 错误" }); return; }
      const r = msg.result || {};
      if (r.exceptionDetails) {
        const d = r.exceptionDetails.exception || {};
        resolve({ ok: false, error: d.description || r.exceptionDetails.text || "JS 异常" });
        return;
      }
      resolve({ ok: true, value: r.result ? r.result.value : undefined });
    });
    if (!sendToMiniapp(JSON.stringify({ id, method: "Runtime.evaluate", params }))) {
      clearTimeout(timer);
      inflight.delete(id);
      resolve({ ok: false, error: "小程序未连接" });
    }
  });
}

// ───────────────────────── 逻辑层上下文探测 ─────────────────────────
let contexts = [];          // [{id, appId, stack}]
let primary = null;         // 首选上下文
let lastProbeAt = 0;

const PROBE_SRC = String.raw`(function () {
  try {
    if (typeof wx !== "object" && typeof wx !== "function") return "NO";
    if (typeof getCurrentPages !== "function") return "NO";
    var ps = [];
    try { ps = getCurrentPages() || []; } catch (e) {}
    var appId = "";
    try { var ai = wx.getAccountInfoSync(); appId = (ai && ai.miniProgram && ai.miniProgram.appId) || ""; } catch (e) {}
    return JSON.stringify({ k: "wxpage", appId: appId, stack: ps.map(function (p) { return (p && p.route) || ""; }) });
  } catch (e) { return "ERR:" + e; }
})()`;

async function probeContexts() {
  if (!isConnected()) return [];
  const ids = [...new Set([...contexts.map((c) => c.id), ...Array.from({ length: MAX_CTX }, (_, i) => i + 1)])];
  const rs = await Promise.all(ids.map(async (id) => ({ id, r: await cdpEval(PROBE_SRC, id, 900) })));
  const infos = [];
  for (const { id, r } of rs) {
    if (!r.ok || typeof r.value !== "string") continue;
    try {
      const o = JSON.parse(r.value);
      if (o && o.k === "wxpage") infos.push({ id, appId: String(o.appId || ""), stack: Array.isArray(o.stack) ? o.stack : [] });
    } catch {}
  }
  infos.sort((a, b) => a.id - b.id);
  return infos;
}

// ───────────────────────── 注入脚本（注入到小程序逻辑层） ─────────────────────────
const HOOK_SRC = String.raw`(function () {
  var VER = ${HOOK_VER};
  var g = globalThis;
  g.__cdpLog = g.__cdpLog || [];
  var L = g.__cdpLog;
  if (typeof wx === "undefined" || wx === null) return "no-wx";
  if (g.__posHookedV === VER && wx.getLocation && wx.getLocation.__posWrap === VER) return "already";

  function logCall(api, fake) {
    var route = "";
    try { var ps = getCurrentPages(); route = (ps[ps.length - 1] || {}).route || ""; } catch (e) {}
    L.push({ api: api, route: route, fake: !!fake, t: Date.now() });
    if (L.length > 200) L.splice(0, L.length - 200);
  }
  function makePos(f, kind) {
    if (!f) return null;
    if (kind === "choose") {
      return { name: f.name || "目标位置", address: f.address || f.name || "目标位置", latitude: f.latitude, longitude: f.longitude, errMsg: "chooseLocation:ok" };
    }
    return { latitude: f.latitude, longitude: f.longitude, speed: 0, accuracy: (typeof f.accuracy === "number" ? f.accuracy : 10), altitude: 0, verticalAccuracy: 10, horizontalAccuracy: 10, errMsg: "getLocation:ok" };
  }
  // 小程序 API 的约定：success / fail / complete 都不传时返回 Promise；传了回调则走回调并返回 undefined。
  function respond(o, res) {
    var hasCb = (typeof o.success === "function" || typeof o.fail === "function" || typeof o.complete === "function");
    if (hasCb) {
      setTimeout(function () {
        try { if (typeof o.success === "function") o.success(res); } catch (e) {}
        try { if (typeof o.complete === "function") o.complete(res); } catch (e) {}
      }, 20);
      return undefined;
    }
    return Promise.resolve(res);
  }
  function setProp(obj, key, val) {
    try { Object.defineProperty(obj, key, { value: val, writable: true, configurable: true, enumerable: true }); }
    catch (e) { try { obj[key] = val; } catch (e2) { logCall("wrap-failed:" + key, false); } }
  }

  // 1) 单次定位 / 选点
  [["getLocation", "get"], ["getFuzzyLocation", "get"], ["getCurrentLocation", "get"], ["chooseLocation", "choose"]].forEach(function (pair) {
    var k = pair[0], kind = pair[1];
    var orig = wx[k];
    if (typeof orig !== "function" || orig.__posWrap === VER) return;
    var wrapped = function (o) {
      o = o || {};
      var res = makePos(g.__FAKE_POS, kind);
      logCall(k, !!res);
      if (res) return respond(o, res);
      return orig.apply(this, arguments);
    };
    wrapped.__posWrap = VER;
    setProp(wx, k, wrapped);
    if (wx[k] !== wrapped) logCall("wrap-not-applied:" + k, false);
  });

  // 2) 持续定位：startLocationUpdate / onLocationChange
  if (g.__posRtVer !== VER) {
    g.__posLocCbs = g.__posLocCbs || [];
    g.__posLocEntries = g.__posLocEntries || [];
    var cbs = g.__posLocCbs, entries = g.__posLocEntries;
    g.__posFire = function () {
      var f = makePos(g.__FAKE_POS, "get");
      if (!f) return;
      cbs.slice().forEach(function (cb) { try { cb(f); } catch (e) {} });
    };
    var wrapStart = function (name) {
      var orig = wx[name];
      if (typeof orig !== "function" || orig.__posWrap === VER) return;
      var w = function (o) {
        o = o || {};
        var res = makePos(g.__FAKE_POS, "get");
        logCall(name, !!res);
        if (!res) return orig.apply(this, arguments);
        setTimeout(function () { g.__posFire(); }, 25);
        return respond(o, { errMsg: name + ":ok" });
      };
      w.__posWrap = VER;
      setProp(wx, name, w);
    };
    wrapStart("startLocationUpdate");
    wrapStart("startLocationUpdateBackground");
    var origOn = wx.onLocationChange, origOff = wx.offLocationChange;
    if (typeof origOn === "function") {
      var wOn = function (cb) {
        if (typeof cb !== "function") return;
        var entry = function (res) {
          var f = makePos(g.__FAKE_POS, "get");
          try { cb(f || res); } catch (e) {}
        };
        cbs.push(cb);
        entries.push({ cb: cb, entry: entry });
        try { origOn.call(wx, entry); } catch (e) {}
        if (g.__FAKE_POS) setTimeout(function () { if (g.__FAKE_POS) { var f = makePos(g.__FAKE_POS, "get"); try { cb(f); } catch (e) {} } }, 20);
      };
      wOn.__posWrap = VER;
      setProp(wx, "onLocationChange", wOn);
    }
    if (typeof origOff === "function") {
      var wOff = function (cb) {
        if (!cb) {
          entries.slice().forEach(function (e) { try { origOff.call(wx, e.entry); } catch (_) {} });
          entries.length = 0; cbs.length = 0;
          return;
        }
        var keep = [];
        entries.forEach(function (e) {
          if (e.cb === cb) { try { origOff.call(wx, e.entry); } catch (_) {} } else keep.push(e);
        });
        entries.length = 0; keep.forEach(function (e) { entries.push(e); });
        for (var i = cbs.length - 1; i >= 0; i--) if (cbs[i] === cb) cbs.splice(i, 1);
      };
      wOff.__posWrap = VER;
      setProp(wx, "offLocationChange", wOff);
    }
    g.__posRtVer = VER;
  }

  // 3) 由服务端/看门狗调用的设值与恢复入口
  g.__posSetFake = function (f) {
    var prev = g.__FAKE_POS;
    g.__FAKE_POS = f;
    if (!f) return;
    var changed = !prev || prev.latitude !== f.latitude || prev.longitude !== f.longitude || prev.accuracy !== f.accuracy || prev.name !== f.name;
    if (changed) setTimeout(function () { try { if (typeof g.__posFire === "function") g.__posFire(); } catch (e) {} }, 0);
  };
  g.__posClearFake = function () {
    try { delete g.__FAKE_POS; } catch (e) { g.__FAKE_POS = undefined; }
  };
  g.__posHooked = 1;
  g.__posHookedV = VER;
  return "ok";
})()`;

const SET_FAKE_EXPR = (pos) => {
  const js = JSON.stringify(pos).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return "typeof globalThis.__posSetFake === 'function' ? (globalThis.__posSetFake(" + js + "), 'ok') : (globalThis.__FAKE_POS = " + js + ", 'raw')";
};
const CLEAR_EXPR = "try { if (typeof globalThis.__posClearFake === 'function') globalThis.__posClearFake(); else delete globalThis.__FAKE_POS; } catch (e) {}; 'ok'";

// ───────────────────────── 伪造坐标的“记忆”与自动保持 ─────────────────────────
let desired = null; // {latitude,longitude,accuracy,name,address,appId,source,path,radius,setAt}

function appMatches(info) {
  if (!desired) return false;
  if (!desired.appId || !info || !info.appId) return true;
  return desired.appId === info.appId;
}

function publicPos(p) {
  if (!p) return null;
  return { latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy, name: p.name, address: p.address, appId: p.appId, source: p.source, path: p.path, radius: p.radius, setAt: p.setAt };
}

async function applyDesiredToAll() {
  for (const c of contexts) {
    if (!isConnected()) return;
    const expr = desired && appMatches(c) ? SET_FAKE_EXPR(desired) : CLEAR_EXPR;
    await cdpEval(expr, c.id, 2500);
  }
}

async function ensureHook(force = false) {
  if (!isConnected()) return 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const needsProbe = force && attempt === 0 || !primary || !contexts.length || Date.now() - lastProbeAt > PROBE_EVERY;
    if (needsProbe) {
      const infos = await probeContexts();
      if (!isConnected()) return 0;
      contexts = infos;
      lastProbeAt = Date.now();
      primary = infos.find((c) => c.stack.length > 0) || infos[0] || null;
    }
    if (!primary) return 0;
    let bad = false;
    for (const c of contexts) {
      const r = await cdpEval(HOOK_SRC, c.id, 2500);
      if (!r.ok) { bad = true; continue; }
      const a = await cdpEval(desired && appMatches(c) ? SET_FAKE_EXPR(desired) : CLEAR_EXPR, c.id, 2500);
      if (!a.ok) bad = true;
    }
    if (!bad) return primary.id;
    // 上下文可能刚被销毁/重建：下一次尝试强制重扫
    lastProbeAt = 0;
    if (attempt === 0) force = true;
  }
  if (!isConnected()) return 0;
  return primary ? primary.id : 0;
}

// 看门狗：不断确认 hook 还在、伪造坐标还在；小程序重载/调试 ws 重连后自动恢复。
let watchBusy = false;
setInterval(async () => {
  if (!isConnected() || watchBusy) return;
  watchBusy = true;
  try { await ensureHook(); } catch (e) { log("[watch] error", String(e)); } finally { watchBusy = false; }
}, WATCH_MS);

// ───────────────────────── 页面状态 / 签到点候选 ─────────────────────────
const STATE_SRC = String.raw`(function () {
  var ps = [];
  try { ps = getCurrentPages() || []; } catch (e) {}
  var p = ps[ps.length - 1] || {};
  var data = (p && p.data) || {};
  var q = (data.qddata && typeof data.qddata === "object") ? data.qddata : {};

  function num(v) {
    if (typeof v === "number" && isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "") { var n = Number(v); if (isFinite(n)) return n; }
    return null;
  }
  function pick(o, keys) {
    for (var i = 0; i < keys.length; i++) {
      if (o[keys[i]] !== undefined && o[keys[i]] !== null && o[keys[i]] !== "") return o[keys[i]];
    }
    return undefined;
  }
  function str(v) { return typeof v === "string" ? v : (typeof v === "number" ? String(v) : ""); }

  // 不再写死某个签到小程序的 qddata.addr：递归扫描当前页面 data 里的所有经纬度对象。
  var out = [], seen = [], nodes = 0;
  function walk(obj, path, depth) {
    if (!obj || typeof obj !== "object" || depth > 6 || out.length >= 40 || nodes > 4000) return;
    if (seen.indexOf(obj) >= 0) return;
    seen.push(obj); nodes++;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length && i < 60; i++) walk(obj[i], path + "[" + i + "]", depth + 1);
      return;
    }
    var lat = num(pick(obj, ["latitude", "lat", "latitudeGcj02", "gcjLat", "gcjlat", "lat_gcj02"]));
    var lng = num(pick(obj, ["longitude", "lng", "lon", "longitudeGcj02", "gcjLng", "gcjlon", "lng_gcj02"]));
    if (lat !== null && lng !== null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0)) {
      var radius = num(pick(obj, ["radius", "range", "checkRadius", "signRadius", "fenceRadius", "distanceLimit", "allowDistance", "maxDistance"]));
      var name = pick(obj, ["name", "title", "placeName", "poiName", "locationName", "addrName", "addressName", "siteName"]);
      var address = pick(obj, ["address", "detail", "fullAddress", "placeAddress", "addrDetail"]);
      out.push({ path: path, latitude: lat, longitude: lng, radius: radius, name: str(name), address: str(address) });
      // 不在这里 return：对象自身带经纬度时，它的子字段里仍可能藏着真正的签到点
      // （比如页面 data 顶层放了“当前位置”的 latitude/longitude，旁边又有 addrList）。
    }
    for (var k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      var v; try { v = obj[k]; } catch (e) { continue; }
      if (v && typeof v === "object") walk(v, path ? path + "." + k : k, depth + 1);
    }
  }
  walk(data, "data", 0);

  function score(c) {
    var s = 0, l = c.path.toLowerCase();
    if (c.path.indexOf("qddata.addr") >= 0) s += 100;
    if (c.radius !== null && c.radius > 0) { s += 40; if (c.radius <= 50000) s += 5; }
    if (c.name) s += 10;
    if (c.address) s += 6;
    if (/addr|address|place|locat|point|spot|site|fence|qd|qiandao|checkin|check-in|sign|activity|target|dest|venue|store|shop/.test(l)) s += 18;
    if (/cur|current|myloc|my_loc|self|userloc|user_loc|real|origin|center|marker|gps/.test(l)) s -= 30;
    if (c.latitude >= 3 && c.latitude <= 54 && c.longitude >= 73 && c.longitude <= 136) s += 8; else s -= 8;
    return s;
  }
  for (var ci = 0; ci < out.length; ci++) out[ci].score = score(out[ci]);
  out.sort(function (a, b) { return b.score - a.score; });
  var cands = out.slice(0, 12);

  var a = null;
  if (q.addr && q.addr[0] && q.addr[0].latitude !== undefined) {
    a = { name: q.addr[0].name || "", latitude: Number(q.addr[0].latitude), longitude: Number(q.addr[0].longitude), radius: q.addr[0].radius };
  } else if (cands.length) {
    a = { name: cands[0].name, latitude: cands[0].latitude, longitude: cands[0].longitude, radius: cands[0].radius };
  }
  var appId = "";
  try { var ai = wx.getAccountInfoSync(); appId = (ai && ai.miniProgram && ai.miniProgram.appId) || ""; } catch (e) {}
  var items = [];
  try { items = (q.itemlist || []).map(function (i) { return { text: i.text, value: i.value }; }); } catch (e) {}
  return JSON.stringify({
    route: (p && p.route) || "",
    stack: ps.map(function (x) { return (x && x.route) || ""; }),
    hooked: !!globalThis.__posHookedV,
    hookVersion: globalThis.__posHookedV || 0,
    fakePos: globalThis.__FAKE_POS || null,
    appId: appId,
    title: q.title || data.title || "",
    status: (q.status === undefined ? null : q.status),
    startDate: q.startDate || "",
    endDate: q.endDate || "",
    addr: a,
    candidates: cands,
    items: items,
    locCallbacks: (globalThis.__posLocCbs || []).length,
    log: (globalThis.__cdpLog || []).slice(-8)
  });
})()`;

const LOC_SRC = String.raw`(async function () {
  var loc = await new Promise(function (res) {
    var done = false;
    function fin(v) { if (!done) { done = true; res(v); } }
    try {
      wx.getLocation({ type: "gcj02", success: function (r) { fin(r); }, fail: function (e) { fin({ err: e }); } });
    } catch (e) { fin({ err: String(e) }); }
    setTimeout(function () { fin({ err: "timeout" }); }, 5000);
  });
  return JSON.stringify(loc);
})()`;

async function readBestState(preferCid) {
  const ids = [];
  if (preferCid) ids.push(preferCid);
  for (const c of contexts) if (!ids.includes(c.id)) ids.push(c.id);
  if (!ids.length && primary) ids.push(primary.id);
  let best = null, bestCid = 0, bestScore = -1;
  for (const id of ids) {
    const raw = await cdpEval(STATE_SRC, id, 6000);
    if (!raw.ok || typeof raw.value !== "string") continue;
    let s;
    try { s = JSON.parse(raw.value); } catch { continue; }
    if (!s || typeof s !== "object") continue;
    let score = (s.candidates && s.candidates.length ? 10 : 0) + (s.stack && s.stack.length ? 5 : 0) + (s.route ? 2 : 0) + (s.hooked ? 1 : 0);
    if (s.candidates && s.candidates.length && typeof s.candidates[0].score === "number") score += s.candidates[0].score / 100;
    if (score > bestScore) { bestScore = score; best = s; bestCid = id; }
  }
  return best ? { cid: bestCid, state: best } : null;
}

function haversine(la1, lo1, la2, lo2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  const s = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
  return Math.round(2 * R * Math.asin(Math.sqrt(s)));
}

// ───────────────────────── CDP 代理（给命令行工具用） ─────────────────────────
const cdpWss = new WebSocketServer({ port: CDP_PORT });
log("[cdp] proxy ws://localhost:" + CDP_PORT);

cdpWss.on("connection", (ws) => {
  log("[cdp] client connected");
  const fn = (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(msg); };
  toCdp.push(fn);
  ws.on("message", (data) => { sendToMiniapp(data.toString()); });
  ws.on("close", () => {
    const i = toCdp.indexOf(fn); if (i >= 0) toCdp.splice(i, 1);
    log("[cdp] client disconnected");
  });
});

// ───────────────────────── 本地网页控制台 HTTP API ─────────────────────────
const INDEX_HTML = fs.readFileSync(path.join(HERE, "public", "index.html"), "utf8");

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
};

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(INDEX_HTML);
      return;
    }

    if (pathname === "/api/state") {
      if (!isConnected()) { json(res, 200, { ok: true, miniapp: false }); return; }
      const cid = await ensureHook();
      if (!cid) { json(res, 200, { ok: true, miniapp: true, ctx: 0, error: "找不到小程序逻辑层（可能正在重连，稍后自动重试）" }); return; }
      const best = await readBestState(cid);
      if (!best) { json(res, 200, { ok: false, miniapp: true, ctx: cid, error: "读取页面状态失败（小程序可能正在重连，再试一次）" }); return; }
      const s = best.state;
      const applied = !!(desired && s.fakePos && Number(s.fakePos.latitude) === desired.latitude && Number(s.fakePos.longitude) === desired.longitude);
      json(res, 200, {
        ok: true, miniapp: true, ctx: best.cid, contexts: contexts.length,
        state: s, desired: publicPos(desired), applied, auto: true, watchMs: WATCH_MS,
      });
      return;
    }

    if (pathname === "/api/here" && req.method === "POST") {
      const cid = await ensureHook(true);
      if (!cid) { json(res, 200, { ok: false, error: "小程序未连接" }); return; }
      const best = await readBestState(cid);
      if (!best) { json(res, 200, { ok: false, error: "读取页面状态失败，请重试" }); return; }
      const s = best.state;
      const cands = Array.isArray(s.candidates) ? s.candidates : [];
      const idxRaw = parseInt(url.searchParams.get("idx") || "0", 10);
      const idx = Number.isFinite(idxRaw) && idxRaw > 0 ? idxRaw : 0;
      const cand = cands[idx];
      if (!cand) { json(res, 200, { ok: false, error: "当前页面数据里没有找到签到点坐标。请先进入签到页；找不到时可用「手动输入」。" }); return; }
      const info = contexts.find((c) => c.id === best.cid);
      desired = {
        latitude: cand.latitude, longitude: cand.longitude, accuracy: 10,
        name: cand.name || "目标位置", address: cand.address || cand.name || "目标位置",
        appId: s.appId || (info && info.appId) || "", source: "here", path: cand.path, radius: cand.radius, setAt: Date.now(),
      };
      await applyDesiredToAll();
      json(res, 200, { ok: true, pos: { latitude: desired.latitude, longitude: desired.longitude, accuracy: 10, name: desired.name, address: desired.address }, radius: cand.radius, candidate: cand, candidates: cands, appId: desired.appId });
      return;
    }

    if (pathname === "/api/set" && req.method === "POST") {
      const latRaw = url.searchParams.get("lat");
      const lngRaw = url.searchParams.get("lng");
      const lat = Number(latRaw), lng = Number(lngRaw);
      if (latRaw === null || lngRaw === null || latRaw.trim() === "" || lngRaw.trim() === "" || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        json(res, 400, { ok: false, error: "坐标不合法：纬度和经度都必须是数字" }); return;
      }
      if (lat < -90 || lat > 90) { json(res, 400, { ok: false, error: "纬度必须在 -90 ~ 90 之间（你是不是把经度填到纬度里了？点一下「交换」）" }); return; }
      if (lng < -180 || lng > 180) { json(res, 400, { ok: false, error: "经度必须在 -180 ~ 180 之间" }); return; }
      if (lat === 0 && lng === 0) { json(res, 400, { ok: false, error: "坐标不能是 (0, 0)" }); return; }
      const cid = await ensureHook(true);
      if (!cid) { json(res, 200, { ok: false, error: "小程序未连接" }); return; }
      let appId = (primary && primary.appId) || "";
      if (!appId) { try { const best = await readBestState(cid); appId = best ? best.state.appId || "" : ""; } catch {} }
      const name = (url.searchParams.get("name") || "手动坐标").slice(0, 60);
      desired = { latitude: lat, longitude: lng, accuracy: 10, name, address: name, appId, source: "manual", path: "", radius: null, setAt: Date.now() };
      await applyDesiredToAll();
      json(res, 200, { ok: true, pos: { latitude: lat, longitude: lng, accuracy: 10, name, address: name }, appId });
      return;
    }

    if (pathname === "/api/clear" && req.method === "POST") {
      desired = null;
      const cid = await ensureHook(true);
      if (!cid) { json(res, 200, { ok: true, note: "小程序未连接；已清除记忆的坐标" }); return; }
      for (const c of contexts) await cdpEval(CLEAR_EXPR, c.id, 2500);
      json(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/check" && req.method === "POST") {
      const cid = await ensureHook(true);
      if (!cid) { json(res, 200, { ok: false, error: "小程序未连接" }); return; }
      const best = await readBestState(cid);
      const targetCid = best ? best.cid : cid;
      const raw = await cdpEval(LOC_SRC, targetCid, 12000);
      if (!raw.ok) { json(res, 200, { ok: false, error: raw.error }); return; }
      let loc = {};
      try { loc = JSON.parse(String(raw.value)); } catch { loc = { raw: raw.value }; }
      const out = { ok: true, loc };
      const target = best ? ((best.state.addr && best.state.addr.latitude !== undefined) ? best.state.addr : (best.state.candidates && best.state.candidates[0])) : null;
      if (target && loc && typeof loc.latitude === "number" && typeof loc.longitude === "number") {
        out.distance = haversine(loc.latitude, loc.longitude, Number(target.latitude), Number(target.longitude));
        out.radius = target.radius;
      }
      json(res, 200, out);
      return;
    }

    json(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    log("[http] error", String(e && e.stack || e));
    try { json(res, 500, { ok: false, error: String(e && e.message || e) }); } catch {}
  }
});

httpServer.listen(HTTP_PORT, "127.0.0.1", () => {
  log("[ui] 控制台 http://127.0.0.1:" + HTTP_PORT);
  log("[info] 优化版已启动：看门狗 " + WATCH_MS + "ms，自动恢复坐标，支持回调/Promise/持续定位");
});
