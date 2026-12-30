// WEOM + Dodo FPL on one Cloudflare Worker.
// Static pages live in /public. This Worker gates them behind a group code,
// serves a tiny document store (D1) that mimics the Claude artifact db API,
// stores hot shot videos (R2), and syncs FPL on a cron.
import { syncFpl } from "./fpl.js";
import * as push from "./push.js";
import * as bets from "./bets.js";

const APPS = ["weom", "fpl"];
const COOKIE = "weom_s";
const DAY = 86400e3;
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });

// ---------- auth ----------
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ub64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function sha256(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
async function setting(env, k) { return (await env.DB.prepare("SELECT v FROM settings WHERE k=?").bind(k).first())?.v ?? null; }
async function hmacKey(env) {
  let secret = await setting(env, "session_secret");
  if (!secret) {
    secret = b64u(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('session_secret',?)").bind(secret).run();
    secret = await setting(env, "session_secret");
  }
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function makeCookie(env, sess) {
  const body = b64u(new TextEncoder().encode(JSON.stringify(sess)));
  const sig = b64u(await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(body)));
  return `${COOKIE}=${body}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((sess.exp - Date.now()) / 1000)}`;
}
async function session(req, env) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`${COOKIE}=([\\w-]+)\\.([\\w-]+)`));
  if (!m) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), ub64u(m[2]), new TextEncoder().encode(m[1]));
    if (!ok) return null;
    const s = JSON.parse(new TextDecoder().decode(ub64u(m[1])));
    return s.exp > Date.now() ? s : null;
  } catch { return null; }
}
const RANK = { view: 1, member: 2, admin: 3 };
const role = (s, app) => (s?.grants?.[app]) || null;
const atLeast = (s, app, r) => (RANK[role(s, app)] || 0) >= RANK[r];

// Who may write which path. Cron writes bypass this.
function canWrite(s, app, path) {
  if (atLeast(s, app, "admin")) return true;
  if (!atLeast(s, app, "member")) return false;
  if (app === "weom") return true;
  if (app === "fpl") {
    if (/^hotshots\/[\w-]+$/.test(path)) return true;
    const v = path.match(/^hotshots\/[\w-]+\/votes\/([\w-]+)$/);
    if (v) return v[1] === s.uid; // your own rating only
    return /^hotshots\/[\w-]+\/comments\/[\w-]+$/.test(path); // ownership checked on write
  }
  return false;
}

async function login(req, env) {
  const { code = "", name = "" } = await req.json().catch(() => ({}));
  const g = await setting(env, "code:" + (await sha256(String(code).trim().toLowerCase())));
  if (!g) return json({ error: "Wrong code" }, 401);
  const prev = (await session(req, env)) || {};
  const grants = { ...(prev.grants || {}) };
  for (const [app, r] of Object.entries(JSON.parse(g))) if ((RANK[r] || 0) > (RANK[grants[app]] || 0)) grants[app] = r;
  const sess = { uid: prev.uid || crypto.randomUUID(), name: String(name || prev.name || "").slice(0, 60), grants, exp: Date.now() + 365 * DAY };
  return json({ ok: true, grants }, 200, { "set-cookie": await makeCookie(env, sess) });
}

// ---------- document store ----------
const validPath = (p) => typeof p === "string" && /^[\w-]+(\/[\w-]+)*$/.test(p) && p.length < 300;
const parentOf = (p) => p.split("/").slice(0, -1).join("/");
let lastTs = 0;
const nextTs = () => (lastTs = Math.max(Date.now(), lastTs + 1));

export async function putDoc(env, app, path, data, by = null) {
  const del = data === null, ts = nextTs();
  await env.DB.prepare("INSERT INTO docs(app,path,parent,data,deleted,updated,by) VALUES(?,?,?,?,?,?,?) ON CONFLICT(app,path) DO UPDATE SET data=excluded.data,deleted=excluded.deleted,updated=excluded.updated,by=excluded.by")
    .bind(app, path, parentOf(path), del ? null : JSON.stringify(data), del ? 1 : 0, ts, by).run();
  return ts;
}
export async function getDoc(env, app, path) {
  const r = await env.DB.prepare("SELECT data FROM docs WHERE app=? AND path=? AND deleted=0").bind(app, path).first();
  return r ? JSON.parse(r.data) : null;
}

async function api(req, env, url, s, ctx) {
  const [, , app, op] = url.pathname.split("/"); // /api/:app/:op
  if (!APPS.includes(app)) return json({ error: "Unknown app" }, 404);
  if (!atLeast(s, app, "view")) return json({ error: "Sign in" }, 401);

  if (op === "me") return json({ uid: s.uid, name: s.name, role: role(s, app) });

  // Push alerts (Dodo FPL app). Anyone signed in may opt in.
  if (op === "push" && app === "fpl") {
    const body = req.method === "GET" ? null : await req.json().catch(() => ({}));
    if (req.method === "GET") {
      const ep = url.searchParams.get("endpoint");
      return json({ key: await push.publicKey(env), prefs: ep ? await push.prefsFor(env, ep) : null });
    }
    if (req.method === "DELETE") { await push.unsubscribe(env, body?.endpoint); return json({ ok: true }); }
    if (req.method === "POST" && body?.test) {
      const left = await push.deliver(env, app, [{ kind: "test", title: "Dodo FPL", body: "Alerts are on. Ridicule terribilis.", url: "/fpl/", tag: "test" }], { onlyUid: s.uid, budget: 10 });
      return json({ ok: true, left: left.length });
    }
    if (req.method === "POST") {
      try { return json({ ok: true, prefs: await push.subscribe(env, app, s, body) }); } catch (e) { return json({ error: String(e.message || e) }, 400); }
    }
  }

  // Hot shot picks (points only). Kept out of the shared doc feed so picks stay secret until the deadline.
  if (op === "bets" && app === "fpl") return bets.handle(req, env, s, { getDoc, json, atLeast });

  if (op === "changes") {
    const since = Number(url.searchParams.get("since") || 0);
    const { results } = await env.DB.prepare("SELECT path,data,deleted,updated FROM docs WHERE app=? AND updated>? AND substr(path,1,1)<>'_' ORDER BY updated LIMIT 5000").bind(app, since).all();
    return json({ rows: results.map((r) => ({ p: r.path, d: r.deleted ? null : JSON.parse(r.data), u: r.updated })), now: Date.now() });
  }

  if (op === "doc" && (req.method === "PUT" || req.method === "DELETE")) {
    const path = url.searchParams.get("path");
    if (!validPath(path) || path.split("/").length % 2) return json({ error: "Bad path" }, 400);
    if (!canWrite(s, app, path)) return json({ error: "No write access" }, 403);
    const data = req.method === "DELETE" ? null : await req.json();
    if (data !== null && (typeof data !== "object" || JSON.stringify(data).length > 200_000)) return json({ error: "Bad data" }, 400);
    let isNewShot = false;
    if (app === "fpl" && data && /^hotshots\/[\w-]+$/.test(path)) {
      const prev = await getDoc(env, app, path); // new card, or a video added to an empty one
      isNewShot = !prev || (!prev.asset && !prev.url && !!(data.asset || data.url));
    }
    let newComment = null;
    if (app === "fpl" && /^hotshots\/[\w-]+\/votes\/[\w-]+$/.test(path) && data && !(Number.isInteger(data.v) && data.v >= 1 && data.v <= 5)) return json({ error: "Rate 1 to 5" }, 400);
    if (app === "fpl" && /^hotshots\/[\w-]+\/comments\/[\w-]+$/.test(path)) {
      const prev = await getDoc(env, app, path);
      if (prev && prev.uid !== s.uid && !atLeast(s, app, "admin")) return json({ error: "Not your comment" }, 403);
      if (data) {
        const t = String(data.t || "").trim().slice(0, 500);
        if (!t) return json({ error: "Empty comment" }, 400);
        Object.assign(data, { t, uid: prev?.uid || s.uid, name: prev?.name || s.name || "Someone", at: prev?.at || Date.now() });
        for (const k of Object.keys(data)) if (!["t", "uid", "name", "at"].includes(k)) delete data[k];
        if (!prev) newComment = data;
      }
    }
    const u = await putDoc(env, app, path, data, s.uid);
    if (newComment && ctx) ctx.waitUntil((async () => {
      const shotId = path.split("/")[1], shot = await getDoc(env, app, "hotshots/" + shotId);
      if (!shot?.by || shot.by === s.uid) return;
      await push.deliver(env, "fpl", [{ kind: "comments", title: `${newComment.name.split(" ")[0]} commented on your hot shot`, body: newComment.t.slice(0, 140), url: "/fpl/#hotshots/" + shotId, tag: "c-" + shotId }], { onlyUid: shot.by });
    })().catch((e) => console.error("push", e)));
    if (isNewShot && ctx) ctx.waitUntil(push.deliver(env, "fpl", [{
      kind: "hotshots", title: "New hot shot 🎥",
      body: `${data.who || "Someone"} posted the GW${data.gw || "?"} hot shot.${data.caption ? " " + String(data.caption).slice(0, 100) : ""}`,
      url: "/fpl/#hotshots/" + path.split("/")[1], tag: "shot-" + path.split("/")[1],
    }], { exceptUid: s.uid }).catch((e) => console.error("push", e)));
    return json({ ok: true, u });
  }

  // Big videos: chunked (multipart) upload straight into R2, so phone videos
  // aren't limited by the 100 MB request cap. start -> part (PUT, repeat) -> done.
  if (op === "blob" && url.searchParams.has("mp")) {
    if (!env.BLOBS) return json({ error: "Video storage not enabled yet" }, 503);
    if (!atLeast(s, app, "member")) return json({ error: "No write access" }, 403);
    const step = url.searchParams.get("mp");
    if (step === "start" && req.method === "POST") {
      const id = crypto.randomUUID();
      const type = url.searchParams.get("type") || "application/octet-stream";
      const up = await env.BLOBS.createMultipartUpload(id, { httpMetadata: { contentType: type } });
      return json({ id, uploadId: up.uploadId });
    }
    const id = url.searchParams.get("id"), uploadId = url.searchParams.get("uploadId");
    if (!/^[\w-]{8,64}$/.test(id || "") || !uploadId) return json({ error: "Bad upload" }, 400);
    const up = env.BLOBS.resumeMultipartUpload(id, uploadId);
    if (step === "part" && req.method === "PUT") {
      const n = Number(url.searchParams.get("n"));
      if (!(n >= 1 && n <= 200)) return json({ error: "Bad part" }, 400);
      const part = await up.uploadPart(n, req.body);
      return json({ partNumber: part.partNumber, etag: part.etag });
    }
    if (step === "done" && req.method === "POST") {
      const { parts = [], size = 0, name = "", type = "" } = await req.json().catch(() => ({}));
      if (size > 1024 * 1024 * 1024) { await up.abort().catch(() => {}); return json({ error: "Max 1 GB" }, 413); }
      await up.complete(parts);
      await env.DB.prepare("INSERT OR REPLACE INTO blobs(id,app,type,size,name,created,by) VALUES(?,?,?,?,?,?,?)").bind(id, app, String(type).slice(0, 100), Number(size) || 0, String(name).slice(0, 200), Date.now(), s.uid).run();
      return json({ id });
    }
    if (step === "abort" && req.method === "POST") { await up.abort().catch(() => {}); return json({ ok: true }); }
    return json({ error: "Not found" }, 404);
  }

  if (op === "blob" && req.method === "POST") {
    if (!env.BLOBS) return json({ error: "Video storage not enabled yet" }, 503);
    if (!atLeast(s, app, "member")) return json({ error: "No write access" }, 403);
    const size = Number(req.headers.get("content-length") || 0);
    if (size > 100 * 1024 * 1024) return json({ error: "Max 100 MB" }, 413);
    // Admins may keep an existing id (used to migrate old uploads).
    const want = url.searchParams.get("id");
    const id = want && atLeast(s, app, "admin") && /^[\w-]{8,64}$/.test(want) ? want : crypto.randomUUID();
    const type = req.headers.get("content-type") || "application/octet-stream";
    await env.BLOBS.put(id, req.body, { httpMetadata: { contentType: type } });
    await env.DB.prepare("INSERT OR REPLACE INTO blobs(id,app,type,size,name,created,by) VALUES(?,?,?,?,?,?,?)").bind(id, app, type, size, url.searchParams.get("name") || "", Date.now(), s.uid).run();
    return json({ id });
  }
  return json({ error: "Not found" }, 404);
}

async function blob(req, env, id) {
  if (!env.BLOBS) return new Response("Not found", { status: 404 });
  const range = req.headers.get("range");
  const obj = await env.BLOBS.get(id, range ? { range: req.headers } : undefined);
  if (!obj) return new Response("Not found", { status: 404 });
  const h = new Headers({ "cache-control": "private, max-age=31536000, immutable", "accept-ranges": "bytes" });
  obj.writeHttpMetadata(h);
  if (range && obj.range) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    h.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    h.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set("content-length", String(obj.size));
  return new Response(obj.body, { headers: h });
}

const PUBLIC = /^\/(login(\.html)?|shim\.js|favicon\.ico|fpl\/(logo\.png|dodo-fpl-badge[\w.-]*|manifest\.webmanifest|sw\.js|app\.js|icon-[\w-]+\.png|apple-touch-icon\.png)|app\/(manifest\.webmanifest|app\.js|icon-[\w-]+\.png|apple-touch-icon\.png))$/;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/api/login" && req.method === "POST") return login(req, env);
    if (p === "/api/health") {
      const out = { db: false, blobs: !!env.BLOBS, sync: null };
      try {
        // Kick a sync if none has run in 10 minutes (cron backstop, safe to hit).
        const prev = await getDoc(env, "fpl", "_sync/state");
        if (url.searchParams.has("sync") && (!prev?.lastFull || Date.now() - prev.lastFull > 10 * 60e3)) {
          try { await syncFpl(env, { putDoc, getDoc }, new Date(), true); out.kicked = true; } catch (e) { out.kickError = String(e.message || e).slice(0, 200); }
        }
        const st = await getDoc(env, "fpl", "_sync/state");
        out.db = true;
        if (st) out.sync = { lastFull: st.lastFull ? new Date(st.lastFull).toISOString() : null, live: !!st.wasLive, error: st.error || null };
        out.cronLast = await setting(env, "cron_last");
        out.teams = (await env.DB.prepare("SELECT count(*) n FROM docs WHERE app='fpl' AND parent='teams' AND deleted=0").first()).n;
      } catch (e) { out.dbError = String(e.message || e).slice(0, 200); }
      return json(out);
    }
    if (p === "/api/logout") return new Response(null, { status: 302, headers: { location: "/login", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0` } });
    if (PUBLIC.test(p)) return env.ASSETS.fetch(req);
    // Login inside the app's scope, so the home-screen app never leaves full screen.
    if (p === "/fpl/login") return env.ASSETS.fetch(new Request(new URL("/login", url), req));

    const s = await session(req, env);
    if (p.startsWith("/api/")) return api(req, env, url, s, ctx);
    if (p.startsWith("/_blob/")) return s ? blob(req, env, p.slice(7)) : new Response("Sign in", { status: 401 });

    const app = p === "/fpl" || p.startsWith("/fpl/") ? "fpl" : "weom";
    if (!atLeast(s, app, "view")) return Response.redirect(`${url.origin}${app === "fpl" ? "/fpl/login" : "/login"}?next=${encodeURIComponent(p + url.search)}&app=${app}`, 302);
    if (p === "/fpl") return Response.redirect(url.origin + "/fpl/", 301);
    return env.ASSETS.fetch(req);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.DB.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('cron_last',?)").bind(new Date().toISOString()).run());
    ctx.waitUntil(cron(env, new Date(event.scheduledTime)).catch((e) => console.error("cron failed", e)));
  },
};

// Deadline reminder goes out at 9 AM Eastern the day before the deadline
// (the group is on US time; FPL deadlines are usually early morning ET).
const TZ = "America/New_York", NUDGE = ["Peter Baker"];
function remindAt(dl) {
  const parts = (t) => Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(t).map((x) => [x.type, +x.value || 0]));
  const d = parts(new Date(dl));
  const guess = Date.UTC(d.year, d.month - 1, d.day - 1, 9);
  const g = parts(new Date(guess)), off = Date.UTC(g.year, g.month - 1, g.day, g.hour, g.minute) - guess;
  return guess - off;
}

// Each minute: send queued alerts (and skip the sync that minute), else sync FPL,
// then queue deadline reminders and gameweek results for the next minute.
async function cron(env, when) {
  if (await push.flushQueue(env).catch((e) => (console.error("push", e), false))) return;
  const before = await getDoc(env, "fpl", "meta/league");
  await syncFpl(env, { putDoc, getDoc }, when);
  const m = await getDoc(env, "fpl", "meta/league");
  if (!m) return;
  const msgs = [];
  const now = when.getTime(), dl = Date.parse(m.nextDeadline || "");
  const gwN = m.nextGw || (m.gw || 0) + 1;
  if (dl > now) {
    const left = dl - now;
    if (left <= 2 * 3600e3 && await push.once(env, `dl2:${m.nextDeadline}`)) msgs.push({ kind: "deadline", title: `GW${gwN} deadline in ${Math.max(1, Math.round(left / 60e3))} min`, body: "Last call. Set your team, captain and hot shot pick.", url: "/fpl/", tag: "deadline" });
    else if (left > 3 * 3600e3 && now >= remindAt(dl) && await push.once(env, `dl24:${m.nextDeadline}`)) {
      const when = new Date(dl).toLocaleString("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
      msgs.push({ kind: "deadline", title: `GW${gwN} deadline ${when}`, body: "Set your team, captain and hot shot pick.", url: "/fpl/#picks", tag: "deadline" });
      // Until the group is on push, the group text carries the reminder: ping whoever sends it.
      for (const name of NUDGE) msgs.push({ kind: "nudge", onlyName: name, title: `Text the group: GW${gwN} picks`, body: "Tap for the reminder text, ready to send.", url: "/fpl/#picks/text", tag: "nudge" });
    }
  }
  if (before && m.gw > (before.gw || 0) && await push.once(env, `gw:${m.season || ""}:${m.gw}`)) {
    const teams = (await env.DB.prepare("SELECT data FROM docs WHERE app='fpl' AND parent='teams' AND deleted=0").all()).results.map((r) => JSON.parse(r.data));
    const g = m.gw - 1, gross = (t) => (t.pts?.[g] == null ? null : t.pts[g] + (t.hits?.[g] || 0));
    const v = teams.filter((t) => gross(t) != null);
    if (v.length) {
      const lo = Math.min(...v.map(gross)), hi = Math.max(...v.map(gross));
      const names = (xs) => xs.map((t) => t.player).join(" & ");
      msgs.push({ kind: "results", title: `GW${m.gw} is final`, body: `Hot shot: ${names(v.filter((t) => gross(t) === lo))} (${lo}). Top score: ${names(v.filter((t) => gross(t) === hi))} (${hi}).`, url: "/fpl/#hotshots", tag: "gw" + m.gw });
    }
  }
  if (msgs.length) await push.enqueue(env, msgs.map((x) => ({ ...x, app: "fpl", ttl: 3 * 3600 })));
}
