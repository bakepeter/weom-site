// Stand-in for the Claude artifact runtime (claude.use('db'|'user'|'assets')),
// backed by this site's Worker API. Lets the original pages run unchanged.
(() => {
  const APP = location.pathname.startsWith("/fpl") ? "fpl" : "weom";
  const API = `/api/${APP}/`;
  const docs = new Map(); // path -> data
  const ver = new Map(); // path -> server timestamp of the newest version we hold
  const subs = new Set(); // {kind:'col'|'doc', path, cb}
  let since = 0, loaded = null, me = null;

  const snapDoc = (path) => {
    const d = docs.get(path);
    return { id: path.split("/").pop(), exists: d != null, data: () => (d == null ? undefined : structuredClone(d)) };
  };
  const snapCol = (path) => {
    const pre = path + "/", out = [];
    for (const [p, d] of docs) if (p.startsWith(pre) && !p.slice(pre.length).includes("/")) out.push({ id: p.slice(pre.length), exists: true, data: () => structuredClone(d) });
    return { docs: out, size: out.length, empty: !out.length };
  };
  const fire = (paths) => {
    for (const s of subs) {
      if (paths && !paths.some((p) => (s.kind === "doc" ? p === s.path : p.startsWith(s.path + "/") && !p.slice(s.path.length + 1).includes("/")))) continue;
      try { s.cb(s.kind === "doc" ? snapDoc(s.path) : snapCol(s.path)); } catch (e) { console.error(e); }
    }
  };

  async function pull() {
    const r = await fetch(API + "changes?since=" + since, { credentials: "same-origin" });
    if (r.status === 401) { location.href = (APP === "fpl" ? "/fpl/login" : "/login") + "?next=" + encodeURIComponent(location.pathname) + "&app=" + APP; throw new Error("signed out"); }
    if (!r.ok) throw new Error("sync " + r.status);
    const { rows } = await r.json();
    const changed = [];
    for (const row of rows) {
      since = Math.max(since, row.u);
      if (row.p.startsWith("_") || row.u <= (ver.get(row.p) || 0)) continue;
      ver.set(row.p, row.u);
      if (row.d == null) docs.delete(row.p); else docs.set(row.p, row.d);
      changed.push(row.p);
    }
    if (changed.length) fire(changed);
  }
  const loop = async () => {
    try { await pull(); } catch (e) { /* retry next tick */ }
    setTimeout(loop, document.hidden ? 30000 : 4000);
  };
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pull().catch(() => {}); });
  const ready = () => (loaded ||= pull().then(() => setTimeout(loop, 4000)));

  async function write(path, data) {
    const r = await fetch(API + "doc?path=" + encodeURIComponent(path), {
      method: data === null ? "DELETE" : "PUT", credentials: "same-origin",
      headers: { "content-type": "application/json" }, body: data === null ? undefined : JSON.stringify(data),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Save failed");
    // One below the server stamp, so the next pull brings back any fields the server set.
    ver.set(path, Math.max(ver.get(path) || 0, (j.u || 1) - 1));
    if (data === null) docs.delete(path); else docs.set(path, structuredClone(data));
    fire([path]);
    pull().catch(() => {});
  }

  const sub = (kind, path, cb) => {
    const s = { kind, path, cb };
    subs.add(s);
    ready().then(() => { if (subs.has(s)) cb(kind === "doc" ? snapDoc(path) : snapCol(path)); });
    return () => subs.delete(s);
  };
  const db = {
    collection: (path) => ({
      onSnapshot: (cb, err) => { const u = sub("col", path, cb); loaded?.catch((e) => err && err(e)); return u; },
      get: async () => { await ready(); return snapCol(path); },
      doc: (id) => db.doc(path + "/" + id),
    }),
    doc: (path) => ({
      id: path.split("/").pop(),
      onSnapshot: (cb, err) => { const u = sub("doc", path, cb); loaded?.catch((e) => err && err(e)); return u; },
      get: async () => { await ready(); return snapDoc(path); },
      set: (data) => write(path, data),
      update: async (patch) => write(path, { ...(docs.get(path) || {}), ...patch }),
      delete: () => write(path, null),
    }),
  };

  const who = async () => (me ||= fetch(API + "me", { credentials: "same-origin" }).then((r) => r.json()));
  const user = {
    id: async () => (await who()).uid,
    name: async () => (await who()).name,
    role: async () => (await who()).role,
    canEdit: async () => (await who()).role === "admin",
    can: async (cap) => { const r = (await who()).role; return cap === "data.write" ? r === "admin" || r === "member" : r === "admin"; },
  };
  const CHUNK = 20 * 1024 * 1024; // R2 parts must be >= 5 MB (except the last)
  async function bigUpload(file, onProgress) {
    const call = async (q, opt) => {
      const r = await fetch(API + "blob?" + q, { credentials: "same-origin", ...opt });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Upload failed (" + r.status + ")");
      return j;
    };
    const type = file.type || "video/mp4";
    const { id, uploadId } = await call("mp=start&type=" + encodeURIComponent(type), { method: "POST" });
    const base = "id=" + id + "&uploadId=" + encodeURIComponent(uploadId);
    const parts = [];
    try {
      for (let i = 0, n = 1; i < file.size; i += CHUNK, n++) {
        let tries = 0;
        for (;;) {
          try { parts.push(await call("mp=part&" + base + "&n=" + n, { method: "PUT", body: file.slice(i, i + CHUNK) })); break; }
          catch (e) { if (++tries >= 3) throw e; await new Promise((r) => setTimeout(r, 1500 * tries)); }
        }
        onProgress && onProgress(Math.min(1, (i + CHUNK) / file.size));
      }
      await call("mp=done&" + base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parts, size: file.size, name: file.name || "", type }) });
    } catch (e) {
      call("mp=abort&" + base, { method: "POST" }).catch(() => {});
      throw e;
    }
    return { id, url: "/_blob/" + id };
  }
  const assets = {
    upload: async (file, onProgress) => {
      if (file.size > CHUNK) return bigUpload(file, onProgress);
      const r = await fetch(API + "blob?name=" + encodeURIComponent(file.name || ""), { method: "POST", credentials: "same-origin", headers: { "content-type": file.type || "application/octet-stream" }, body: file });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Upload failed");
      return { id: j.id, url: "/_blob/" + j.id };
    },
  };

  window.claude = { use: async (name) => ({ db, user, assets })[name] ?? null };
})();
