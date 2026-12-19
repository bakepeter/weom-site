// Web Push for the Dodo FPL home-screen app (iOS 16.4+, Android, desktop).
// No libraries: VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291)
// with WebCrypto. Keys are created on first use and kept in D1 settings.

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ub64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const PREFS = { deadline: true, hotshots: true, results: true, comments: true };
const SUBJECT = "https://weom.bakepeter.workers.dev/fpl/";

async function ensureTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, app TEXT NOT NULL, uid TEXT, name TEXT, sub TEXT NOT NULL, prefs TEXT, created INTEGER, fails INTEGER NOT NULL DEFAULT 0)").run();
}

async function vapid(env) {
  let v = (await env.DB.prepare("SELECT v FROM settings WHERE k='vapid'").first())?.v;
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    await env.DB.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES('vapid',?)").bind(JSON.stringify({ pub, jwk })).run();
    v = (await env.DB.prepare("SELECT v FROM settings WHERE k='vapid'").first()).v;
  }
  const { pub, jwk } = JSON.parse(v);
  return { pub, key: await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) };
}
export const publicKey = async (env) => (await vapid(env)).pub;

async function vapidAuth(v, endpoint) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const c = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, enc.encode(h + "." + c));
  return `vapid t=${h}.${c}.${b64u(sig)}, k=${v.pub}`;
}

const hkdf = async (salt, ikm, info, bytes) => new Uint8Array(await crypto.subtle.deriveBits(
  { name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bytes * 8));

// RFC 8291: one aes128gcm record.
export async function encrypt(sub, text) {
  const uaPub = ub64u(sub.keys.p256dh), auth = ub64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const ua = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function sendOne(env, v, row, msg) {
  const sub = JSON.parse(row.sub);
  const headers = { authorization: await vapidAuth(v, sub.endpoint), "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: String(msg.ttl || 6 * 3600), urgency: "high" };
  const r = await fetch(sub.endpoint, {
    method: "POST", headers,
    body: await encrypt(sub, JSON.stringify({ title: msg.title, body: msg.body, url: msg.url || "/fpl/", tag: msg.tag || "" })),
  });
  if (r.status === 404 || r.status === 410) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(row.endpoint).run();
  else if (!r.ok) {
    await env.DB.prepare("UPDATE push_subs SET fails=fails+1 WHERE endpoint=?").bind(row.endpoint).run();
    console.error("push", r.status, (await r.text()).slice(0, 200));
  } else if (row.fails) await env.DB.prepare("UPDATE push_subs SET fails=0 WHERE endpoint=?").bind(row.endpoint).run();
  return r.status;
}

// Send messages to every subscriber who wants that kind. Returns undelivered
// messages when the per-run fetch budget runs out (free plan: 50 subrequests).
export async function deliver(env, app, msgs, { budget = 40, exceptUid = null, onlyUid = null } = {}) {
  await ensureTable(env);
  const { results } = await env.DB.prepare("SELECT * FROM push_subs WHERE app=? AND fails<20").bind(app).all();
  if (!results.length) return [];
  const v = await vapid(env);
  const left = [];
  for (const m of msgs) {
    const done = new Set(m.done || []);
    const todo = results.filter((r) => !done.has(r.endpoint) && (m.onlyName ? r.name === m.onlyName : onlyUid ? r.uid === onlyUid : r.uid !== (m.exceptUid ?? exceptUid)) && (m.kind === "test" || m.kind === "nudge" || { ...PREFS, ...JSON.parse(r.prefs || "{}") }[m.kind]));
    for (const r of todo) {
      if (budget-- <= 0) break;
      try { await sendOne(env, v, r, m); } catch (e) { console.error("push", e); }
      done.add(r.endpoint);
    }
    if (todo.some((r) => !done.has(r.endpoint))) left.push({ ...m, done: [...done] });
  }
  return left;
}

// Cron path: messages wait in a queue and go out on a minute with no FPL sync,
// so the two never share one invocation's fetch budget.
export async function enqueue(env, msgs) {
  const q = JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='push_queue'").first())?.v || "[]");
  await env.DB.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('push_queue',?)").bind(JSON.stringify([...q, ...msgs].slice(-20))).run();
}
export async function flushQueue(env) {
  const q = JSON.parse((await env.DB.prepare("SELECT v FROM settings WHERE k='push_queue'").first())?.v || "[]");
  if (!q.length) return false;
  await env.DB.prepare("DELETE FROM settings WHERE k='push_queue'").run();
  const left = await deliver(env, q[0].app || "fpl", q);
  if (left.length) await enqueue(env, left);
  return true;
}

// Once-only flag in settings. True the first time it is set.
export async function once(env, key) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES(?,?)").bind("pushed:" + key, new Date().toISOString()).run();
  return r.meta.changes > 0;
}

export async function subscribe(env, app, s, body) {
  const sub = body?.sub;
  if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error("Bad subscription");
  const prefs = { ...PREFS, ...(body.prefs || {}) };
  for (const k of Object.keys(prefs)) if (!(k in PREFS)) delete prefs[k]; else prefs[k] = !!prefs[k];
  await ensureTable(env);
  await env.DB.prepare("INSERT INTO push_subs(endpoint,app,uid,name,sub,prefs,created) VALUES(?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET app=excluded.app,uid=excluded.uid,name=excluded.name,sub=excluded.sub,prefs=excluded.prefs,fails=0")
    .bind(sub.endpoint, app, s.uid, s.name || "", JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys }), JSON.stringify(prefs), Date.now()).run();
  return prefs;
}
export async function unsubscribe(env, endpoint) {
  await ensureTable(env);
  await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(String(endpoint || "")).run();
}
export async function prefsFor(env, endpoint) {
  await ensureTable(env);
  const r = await env.DB.prepare("SELECT prefs FROM push_subs WHERE endpoint=?").bind(String(endpoint || "")).first();
  return r ? { ...PREFS, ...JSON.parse(r.prefs || "{}") } : null;
}
export async function count(env, app) {
  await ensureTable(env);
  return (await env.DB.prepare("SELECT count(*) n FROM push_subs WHERE app=?").bind(app).first()).n;
}
