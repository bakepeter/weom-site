// Dodo FPL app service worker: offline shell + push alerts.
const CACHE = "dodo-v1";
const SHELL = ["/fpl/", "/shim.js", "/fpl/app.js", "/fpl/logo.png", "/fpl/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.all(SHELL.map((u) => fetch(u, { credentials: "same-origin" }).then((r) => r.ok && !r.redirected && c.put(u, r)).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Network first; the cached copy is only used offline. API and video go straight to the network.
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/") || u.pathname.startsWith("/_blob/") || r.headers.has("range")) return;
  const key = r.mode === "navigate" ? "/fpl/" : u.pathname;
  if (r.mode !== "navigate" && !SHELL.includes(key)) return;
  e.respondWith(fetch(r).then((res) => {
    if (res.ok && !res.redirected && (r.mode !== "navigate" || u.pathname === "/fpl/")) { const c = res.clone(); caches.open(CACHE).then((x) => x.put(key, c)); }
    return res;
  }).catch(() => caches.match(key).then((m) => m || Response.error())));
});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "Dodo FPL", {
    body: d.body || "", tag: d.tag || undefined, icon: "/fpl/icon-192.png", badge: "/fpl/icon-192.png", data: { url: d.url || "/fpl/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/fpl/", location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
    const c = cs.find((x) => new URL(x.url).pathname.startsWith("/fpl"));
    if (c) return c.navigate(url).then((w) => (w || c).focus()).catch(() => c.focus());
    return self.clients.openWindow(url);
  }));
});
