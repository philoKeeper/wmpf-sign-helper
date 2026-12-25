// 离线端到端仿真测试：用假的 WMPF 小程序逻辑层（vm + 私有 protobuf 调试协议）驱动真实的 server.mjs
// 运行：runtime\node.exe test\sim.mjs
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.join(ROOT, "app");
const req = createRequire(path.join(APP, "server.mjs"));
const { WebSocket } = req("ws");
const codex = req(path.join(APP, "third-party/RemoteDebugCodex.js"));
const proto = req(path.join(APP, "third-party/WARemoteDebugProtobuf.js"));
const mm = proto.mmbizwxadevremote;

const P = { debug: 19421, cdp: 19422, http: 19423 };
const BASE = "http://127.0.0.1:" + P.http;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "   -> " + JSON.stringify(extra)));
}
async function waitFor(fn, timeout = 5000, step = 60) {
  const t0 = Date.now();
  let lastv;
  while (Date.now() - t0 < timeout) {
    try { lastv = await fn(); if (lastv) return lastv; } catch (e) { lastv = String(e); }
    await sleep(step);
  }
  return null;
}
async function api(pathname, method = "GET") {
  const r = await fetch(BASE + pathname, { method });
  return { status: r.status, body: await r.json() };
}

// ───────────── 假小程序：wx API 的“真实实现”（模拟微信返回真实定位） ─────────────
function makeWx(appId, realPos) {
  const nativeListeners = [];
  const wx = {
    getAccountInfoSync() { return { miniProgram: { appId } }; },
    getLocation(o) {
      o = o || {};
      const res = { latitude: realPos.latitude, longitude: realPos.longitude, speed: 1, accuracy: 25, altitude: 0, verticalAccuracy: 10, horizontalAccuracy: 25, errMsg: "getLocation:ok" };
      const hasCb = typeof o.success === "function" || typeof o.fail === "function" || typeof o.complete === "function";
      if (!hasCb) return new Promise((resolve) => setTimeout(() => resolve(res), 8));
      setTimeout(() => { try { o.success && o.success(res); } finally { o.complete && o.complete(res); } }, 8);
      return undefined;
    },
    chooseLocation(o) {
      o = o || {};
      const res = { name: "真实地点", address: "真实地址", latitude: realPos.latitude, longitude: realPos.longitude, errMsg: "chooseLocation:ok" };
      const hasCb = typeof o.success === "function" || typeof o.fail === "function" || typeof o.complete === "function";
      if (!hasCb) return Promise.resolve(res);
      setTimeout(() => { o.success && o.success(res); o.complete && o.complete(res); }, 5);
    },
    startLocationUpdate(o) {
      o = o || {};
      const hasCb = typeof o.success === "function" || typeof o.fail === "function" || typeof o.complete === "function";
      const done = () => { if (hasCb) { o.success && o.success({ errMsg: "startLocationUpdate:ok" }); o.complete && o.complete({}); } };
      setTimeout(done, 5);
      if (!hasCb) return Promise.resolve({});
    },
    startLocationUpdateBackground(o) { return wx.startLocationUpdate(o); },
    onLocationChange(cb) { nativeListeners.push(cb); },
    offLocationChange(cb) { const i = nativeListeners.indexOf(cb); if (i >= 0) nativeListeners.splice(i, 1); },
    _nativeListeners: nativeListeners,
  };
  wx.getFuzzyLocation = wx.getLocation;
  wx.getCurrentLocation = wx.getCurrentLocation || function (o) { return wx.getLocation(o); };
  return wx;
}

function makePages(target) {
  if (target.kind === "qd") {
    return [{ route: "pages/index/index", data: {
      title: "测试活动", userLoc: { latitude: target.real.latitude, longitude: target.real.longitude },
      qddata: { title: "测试活动", status: 0, addr: [{ name: "公司签到点", latitude: 39.9088, longitude: 116.3975, radius: 200 }], itemlist: [{ text: "备注", value: "a" }] },
    } }];
  }
  return [{ route: "pages/checkin/checkin", data: {
    latitude: target.real.latitude, longitude: target.real.longitude,
    checkin: {
      site: { name: "图书馆", address: "上海市黄浦区", lat: 31.2304, lng: 121.4737, radius: 150 },
      user: { lat: target.real.latitude, lng: target.real.longitude },
    },
    title: "图书馆打卡",
  } }];
}

class FakeCtx {
  constructor(id, opts) {
    this.id = id;
    this.appId = opts.appId;
    this.real = opts.real;
    this.wx = makeWx(opts.appId, opts.real);
    this.pages = makePages({ kind: opts.kind || "qd", real: opts.real });
    const sandbox = { wx: this.wx, getCurrentPages: () => this.pages, setTimeout, clearTimeout, setInterval, clearInterval, console };
    this.ctx = vm.createContext(sandbox);
    this.alive = true;
  }
  async evaluate(expression) {
    try {
      let val = vm.runInContext(expression, this.ctx);
      if (val && typeof val.then === "function") val = await val;
      if (val === undefined) return { ok: true, value: undefined };
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return { ok: true, value: val };
      return { ok: true, value: JSON.parse(JSON.stringify(val)) };
    } catch (e) {
      return { ok: false, error: String(e && e.stack || e) };
    }
  }
}

// ───────────── 假的小程序调试 ws：走真正的 protobuf 封装 ─────────────
class FakeMiniapp {
  constructor() { this.ws = null; this.seq = 0; this.ctxs = new Map(); this.cdpCount = 0; }
  setCtx(ctx) { this.ctxs.clear(); this.ctxs.set(ctx.id, ctx); }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket("ws://127.0.0.1:" + P.debug);
      this.ws = ws;
      ws.on("open", () => resolve());
      ws.on("error", reject);
      ws.on("message", async (data) => {
        let decoded, un;
        try {
          decoded = mm.WARemoteDebug_DebugMessage.decode(data);
          un = codex.unwrapDebugMessageData(decoded);
        } catch (e) { console.error("[sim] decode error", e); return; }
        if (!un || un.category !== "chromeDevtools") return;
        const payload = String(un.data.payload);
        let m;
        try { m = JSON.parse(payload); } catch { return; }
        if (m.method !== "Runtime.evaluate") return;
        this.cdpCount++;
        const c = this.ctxs.get(m.params.contextId);
        let resp;
        if (!c || !c.alive) {
          resp = { id: m.id, error: { code: -32000, message: "Cannot find context with specified id" } };
        } else {
          const r = await c.evaluate(m.params.expression);
          if (r.ok) resp = { id: m.id, result: { result: r.value === undefined ? { type: "undefined" } : { type: typeof r.value, value: r.value } } };
          else resp = { id: m.id, result: { exceptionDetails: { exception: { description: r.error } } } };
        }
        this.sendResult(resp);
      });
    });
  }
  sendResult(obj) {
    if (!this.ws || this.ws.readyState !== 1) return;
    const payloadBuf = mm.WARemoteDebug_ChromeDevtoolsResult.encode({ opId: 1, payload: JSON.stringify(obj), jscontextId: "" }).finish();
    const buf = mm.WARemoteDebug_DebugMessage.encode({ seq: ++this.seq, category: "chromeDevtoolsResult", data: payloadBuf, compressAlgo: 0, originalSize: payloadBuf.length }).finish();
    this.ws.send(buf, { binary: true });
  }
  close() { return new Promise((resolve) => { if (!this.ws) return resolve(); this.ws.once("close", () => resolve()); this.ws.close(); }); }
}

// ───────────── 启动被测 server ─────────────
const child = spawn(process.execPath, [path.join(APP, "server.mjs")], {
  cwd: ROOT,
  env: { ...process.env, WMPF_DEBUG_PORT: String(P.debug), WMPF_CDP_PORT: String(P.cdp), WMPF_HTTP_PORT: String(P.http), WMPF_WATCH_MS: "150", WMPF_PROBE_MS: "350" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d.toString(); });
child.stderr.on("data", (d) => { serverLog += d.toString(); });

const REAL = { latitude: 30.111111, longitude: 120.222222 };
const sim = new FakeMiniapp();
const samePos = (a, b, eps = 1e-6) => a && b && Math.abs(Number(a.latitude) - Number(b.latitude)) < eps && Math.abs(Number(a.longitude) - Number(b.longitude)) < eps;

try {
  // 等待 HTTP 端口起来
  await waitFor(async () => { try { const r = await api("/api/state"); return r.body && r.body.ok === true && r.body.miniapp === false; } catch { return false; } }, 5000);
  const ctx1 = new FakeCtx(4, { appId: "wx_demo_app", real: REAL, kind: "qd" });
  sim.setCtx(ctx1);
  await sim.connect();

  // 1. 连上后不靠网页轮询，看门狗自动注入
  const hooked1 = await waitFor(() => ctx1.evaluate("typeof globalThis.__posHookedV === 'number' && globalThis.__posHookedV === 3"), 4000);
  check("连接后自动注入 hook（无需点网页）", !!hooked1);

  // 2. /api/state 初始
  let r = await api("/api/state");
  check("/api/state 返回已连接页面", r.body.ok && r.body.miniapp && r.body.state && r.body.state.route === "pages/index/index", r.body);
  check("通用扫描找到签到点与当前位置两个候选", r.body.state.candidates.length >= 2, r.body.state.candidates);
  check("带半径/名称的签到点排在第一位", r.body.state.candidates[0].name === "公司签到点" && r.body.state.candidates[0].radius === 200, r.body.state.candidates[0]);

  // 3. 未设假坐标时返回真实定位
  let loc = await ctx1.wx.getLocation({ type: "gcj02" });
  check("未设假坐标：Promise 调用返回真实定位", samePos(loc, REAL), loc);

  // 4. 一键使用签到点
  r = await api("/api/here", "POST");
  check("/api/here 选中签到点坐标", r.body.ok && samePos(r.body.pos, { latitude: 39.9088, longitude: 116.3975 }) && r.body.radius === 200, r.body);

  // 5. Promise 风格（原版 bug：返回 undefined 导致 await 挂起/走旧值）
  loc = await ctx1.wx.getLocation({ type: "gcj02" });
  check("Promise 风格 wx.getLocation 返回伪造坐标", samePos(loc, { latitude: 39.9088, longitude: 116.3975 }), loc);
  const chosen = await ctx1.wx.chooseLocation({});
  check("Promise 风格 wx.chooseLocation 返回目标点名称", samePos(chosen, { latitude: 39.9088, longitude: 116.3975 }) && chosen.name === "公司签到点", chosen);

  // 6. 回调风格
  const cbRes = await new Promise((resolve) => ctx1.wx.getLocation({ type: "gcj02", success: resolve, fail: (e) => resolve({ fail: e }) }));
  check("回调风格 wx.getLocation 返回伪造坐标", samePos(cbRes, { latitude: 39.9088, longitude: 116.3975 }), cbRes);

  // 7. /api/check
  r = await api("/api/check", "POST");
  check("/api/check 距离为 0、半径 200", r.body.ok && r.body.distance === 0 && r.body.radius === 200, r.body);

  // 8. 持续定位
  let rtHits = [];
  ctx1.wx.onLocationChange((res) => rtHits.push(res));
  await ctx1.wx.startLocationUpdate({ type: "gcj02" });
  await sleep(80);
  // 手动触发一次原生回调，验证“先注册后设假坐标”也能被过滤成假坐标
  ctx1.wx._nativeListeners.forEach((fn) => fn({ latitude: REAL.latitude, longitude: REAL.longitude, accuracy: 25 }));
  check("onLocationChange 收到伪造坐标（持续定位）", rtHits.length > 0 && rtHits.every((h) => samePos(h, { latitude: 39.9088, longitude: 116.3975 })), rtHits);

  // 9. 恢复真实
  r = await api("/api/clear", "POST");
  loc = await ctx1.wx.getLocation({ type: "gcj02" });
  check("恢复真实定位后返回真实坐标", r.body.ok && samePos(loc, REAL), { r: r.body, loc });
  await ctx1.wx.offLocationChange();
  r = await api("/api/here", "POST");
  check("再次设置签到点", r.body.ok, r.body);

  // 10. 模拟小程序重载：全新 JS 环境（同 context id），伪造坐标应自动恢复
  const ctxReload = new FakeCtx(4, { appId: "wx_demo_app", real: REAL, kind: "qd" });
  ctx1.alive = false;
  sim.setCtx(ctxReload);
  const hookedReload = await waitFor(async () => {
    const h = await ctxReload.evaluate("typeof globalThis.__FAKE_POS === 'object' && globalThis.__FAKE_POS && Math.abs(globalThis.__FAKE_POS.latitude - 39.9088) < 1e-6");
    return h.value === true;
  }, 5000);
  check("小程序重载后自动重新注入并恢复伪造坐标", !!hookedReload);
  loc = await ctxReload.wx.getLocation({ type: "gcj02" });
  check("重载后 getLocation 返回伪造坐标", samePos(loc, { latitude: 39.9088, longitude: 116.3975 }), loc);

  // 11. context id 变化
  const ctxNew = new FakeCtx(7, { appId: "wx_demo_app", real: REAL, kind: "qd" });
  ctxReload.alive = false;
  sim.setCtx(ctxNew);
  const hookedNew = await waitFor(async () => {
    const h = await ctxNew.evaluate("typeof globalThis.__FAKE_POS === 'object' && globalThis.__FAKE_POS && Math.abs(globalThis.__FAKE_POS.latitude - 39.9088) < 1e-6");
    return h.value === true;
  }, 5000);
  check("逻辑层 context id 变化后自动发现并保持", !!hookedNew);
  r = await api("/api/state");
  check("/api/state 使用新上下文 ctx=7", r.body.ok && r.body.ctx === 7 && r.body.applied === true, { ctx: r.body.ctx, applied: r.body.applied });

  // 12. 切换到另一个小程序：不应把旧坐标套过去
  const REAL2 = { latitude: 31.111111, longitude: 121.222222 };
  const ctxOther = new FakeCtx(4, { appId: "wx_other_app", real: REAL2, kind: "generic" });
  ctxNew.alive = false;
  sim.setCtx(ctxOther);
  const hookedOther = await waitFor(() => ctxOther.evaluate("globalThis.__posHookedV === 3"), 5000);
  loc = await ctxOther.wx.getLocation({});
  check("切换到别的 appId：不套用旧坐标，仍为真实定位", !!hookedOther && samePos(loc, REAL2), { hooked: !!hookedOther, loc });
  r = await api("/api/state");
  check("别的 appId 显示未应用（applied=false）", r.body.ok && r.body.applied === false && r.body.desired && r.body.desired.appId === "wx_demo_app", { applied: r.body.applied, desired: r.body.desired });
  check("通用页面（非 qddata 结构）扫描到签到点", r.body.state.candidates.length >= 2 && r.body.state.candidates[0].name === "图书馆" && r.body.state.candidates[0].radius === 150 && r.body.state.candidates[0].path === "data.checkin.site", r.body.state.candidates);

  // 13. 在通用小程序的签到页点按钮 → 采用通用候选
  r = await api("/api/here", "POST");
  check("/api/here 在通用结构小程序中选中签到点", r.body.ok && samePos(r.body.pos, { latitude: 31.2304, longitude: 121.4737 }) && r.body.radius === 150, r.body);
  loc = await ctxOther.wx.getLocation({});
  check("通用小程序 getLocation 返回伪造坐标", samePos(loc, { latitude: 31.2304, longitude: 121.4737 }), loc);
  check("列表中选择其他候选：idx=1（当前位置对象）", (await api("/api/here?idx=1", "POST")).body.ok === true, "");
  r = await api("/api/here", "POST"); // 切回第一个

  // 14. 手动输入校验
  r = await api("/api/set?lat=116.4&lng=39.9", "POST");
  check("经纬度填反（纬度>90）被拦截并提示", r.status === 400 && r.body.ok === false && /纬度/.test(r.body.error), r.body);
  r = await api("/api/set?lng=121.46", "POST");
  check("缺少纬度被拦截（不再把缺失值当 0）", r.status === 400 && r.body.ok === false, r.body);
  r = await api("/api/set?lat=31.220000&lng=121.460000", "POST");
  check("手动设置合法坐标成功", r.body.ok === true && samePos(r.body.pos, { latitude: 31.22, longitude: 121.46 }), r.body);
  loc = await ctxOther.wx.getLocation({});
  check("手动坐标生效（Promise + 回调）", samePos(loc, { latitude: 31.22, longitude: 121.46 }), loc);

  // 15. 调试 ws 断开重连：坐标记忆仍在，自动恢复
  await sim.close();
  await sleep(250);
  const ctxRe = new FakeCtx(3, { appId: "wx_other_app", real: REAL2, kind: "generic" });
  sim.setCtx(ctxRe);
  await sim.connect();
  const hookedRe = await waitFor(async () => {
    const h = await ctxRe.evaluate("typeof globalThis.__FAKE_POS === 'object' && globalThis.__FAKE_POS && Math.abs(globalThis.__FAKE_POS.latitude - 31.22) < 1e-6");
    return h.value === true;
  }, 5000);
  check("调试 ws 断开重连后自动套用记住的手动坐标", !!hookedRe);
  loc = await ctxRe.wx.getLocation({});
  check("重连后 getLocation 返回手动伪造坐标", samePos(loc, { latitude: 31.22, longitude: 121.46 }), loc);
  r = await api("/api/state");
  check("/api/state 重连后正常（ctx=3）", r.body.ok && r.body.miniapp && r.body.ctx === 3 && r.body.desired.source === "manual", { ok: r.body.ok, ctx: r.body.ctx });

  // 16. 恢复真实并清除记忆
  await api("/api/clear", "POST");
  loc = await ctxRe.wx.getLocation({});
  check("最终恢复真实定位", samePos(loc, REAL2), loc);

} catch (e) {
  console.error("TEST CRASH", e);
  results.push({ name: "test crashed", ok: false });
} finally {
  try { await sim.close(); } catch {}
  child.kill();
  await sleep(150);
}

const failed = results.filter((r) => !r.ok);
console.log("\n===== " + (results.length - failed.length) + " / " + results.length + " passed =====");
if (failed.length) {
  console.log("---- server log (tail) ----\n" + serverLog.split("\n").slice(-40).join("\n"));
  process.exitCode = 1;
}
