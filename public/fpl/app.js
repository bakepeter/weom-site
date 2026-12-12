// Dodo FPL as a home-screen app: install hint, service worker, push alerts.
(() => {
  const $ = (s) => document.querySelector(s);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const LBL = { deadline: "Deadline reminders (24 h and 2 h before)", hotshots: "New hot shot videos", results: "Gameweek results and who's on hot shot", comments: "Comments on hot shots you posted" };
  let reg = null, vkey = null, sub = null, prefs = null, installEvt = null, open = false;
  const hidden = () => localStorage.getItem("dodoAppbar") === "hide";

  const css = document.createElement("style");
  css.textContent = `#appbar{background:#f4c21b;color:#121614;border-bottom:3px solid #121614;padding:10px max(3vw,12px);font-size:15px}
#appbar .in{max-width:1240px;margin:0 auto;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#appbar .msg{flex:1 1 220px}#appbar b{font-weight:700}
#appbar button{font:700 15px "Work Sans",sans-serif;min-height:40px;padding:6px 14px;border:2px solid #121614;border-radius:10px;background:#fff;color:#121614;cursor:pointer}
#appbar button.x{background:none;border:0;font-size:22px;min-height:40px;padding:0 6px;line-height:1}
#appbar .prefs{flex:1 0 100%;display:grid;gap:6px;margin-top:4px}#appbar label{display:flex;gap:10px;align-items:center;min-height:36px}
#appbar input[type=checkbox]{width:22px;height:22px;accent-color:#14532d}
.share{display:inline-block;width:16px;height:20px;vertical-align:-4px;background:no-repeat center/contain url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 20' fill='none' stroke='%23121614' stroke-width='1.8'%3E%3Cpath d='M8 1v12M4 5l4-4 4 4M3 9H1v10h14V9h-2'/%3E%3C/svg%3E")}
footer .alerts{background:none;border:1px solid #ffffff66;color:#fff;border-radius:999px;padding:6px 14px;font:600 14px "Work Sans",sans-serif;margin-top:10px;cursor:pointer;min-height:36px}`;
  document.head.append(css);

  const bar = document.createElement("div");
  bar.id = "appbar";
  bar.hidden = true;
  $("nav").after(bar);
  const fb = document.createElement("button");
  fb.className = "alerts";
  fb.textContent = "App & alerts";
  fb.onclick = () => { open = true; localStorage.removeItem("dodoAppbar"); draw(); scrollTo(0, 0); };
  $("footer").append(document.createElement("br"), fb);

  function draw() {
    let h = "";
    const x = `<button class="x" data-a="hide" aria-label="Close">×</button>`;
    if (ios && !standalone) {
      if (open || !hidden()) h = `<div class="msg"><b>Make it an app:</b> tap Share <span class="share"></span> then <b>Add to Home Screen</b>. Open it from the dodo icon to turn on alerts.</div>${x}`;
    } else if (canPush && sub) {
      if (open) h = `<div class="msg"><b>Alerts are on.</b> Pick what you get.</div>${x}<div class="prefs">${Object.keys(LBL).map((k) => `<label><input type="checkbox" data-p="${k}" ${prefs?.[k] !== false ? "checked" : ""}>${LBL[k]}</label>`).join("")}</div><button data-a="test">Send me a test</button><button data-a="off">Turn alerts off</button>`;
    } else if (canPush && Notification.permission === "denied") {
      if (open) h = `<div class="msg">Alerts are blocked. ${ios ? "Turn them on in iPhone Settings › Notifications › Dodo FPL." : "Allow notifications for this site in your browser settings."}</div>${x}`;
    } else if (canPush && (standalone || !ios)) {
      if (open || !hidden()) h = `<div class="msg"><b>Get alerts</b> for deadlines, hot shots and gameweek results.</div><button data-a="on">Turn on</button>${installEvt ? `<button data-a="install">Install app</button>` : ""}${x}`;
    } else if (installEvt && (open || !hidden())) h = `<div class="msg"><b>Install the Dodo FPL app.</b></div><button data-a="install">Install</button>${x}`;
    else if (open) h = `<div class="msg">This browser can't do alerts. On iPhone, open the site in Safari and add it to your Home Screen.</div>${x}`;
    bar.innerHTML = h ? `<div class="in">${h}</div>` : "";
    bar.hidden = !h;
  }

  const api = (method, body, q = "") => fetch("/api/fpl/push" + q, { method, credentials: "same-origin", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || "Failed"); return j; });
  const say = (m) => { const t = $("#toast"); if (!t) return; t.textContent = m; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 2600); };
  const key = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4)), (c) => c.charCodeAt(0));

  async function turnOn() {
    // iOS wants the prompt to come straight from the tap: subscribe first (it asks
    // for permission itself) when the key and worker are already loaded.
    if (!(reg && vkey)) {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { open = true; draw(); return; }
      reg ||= await navigator.serviceWorker.ready;
      vkey ||= (await api("GET")).key;
    }
    try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(vkey) }); }
    catch (err) { if (Notification.permission !== "granted") { open = true; draw(); return; } throw err; }
    prefs = (await api("POST", { sub: sub.toJSON() })).prefs;
    open = true; draw();
    say("Alerts on");
  }

  bar.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const a = b.dataset.a;
    try {
      if (a === "hide") { open = false; localStorage.setItem("dodoAppbar", "hide"); draw(); }
      else if (a === "on") { b.disabled = true; await turnOn(); }
      else if (a === "install") { installEvt.prompt(); await installEvt.userChoice; installEvt = null; draw(); }
      else if (a === "test") { b.disabled = true; await api("POST", { test: true }); say("Test sent"); b.disabled = false; }
      else if (a === "off") { const ep = sub.endpoint; await sub.unsubscribe().catch(() => {}); await api("DELETE", { endpoint: ep }); sub = null; prefs = null; open = false; draw(); say("Alerts off"); }
    } catch (err) { b.disabled = false; say("Could not do that: " + (err.message || err)); }
  });
  bar.addEventListener("change", async (e) => {
    const k = e.target.dataset.p;
    if (!k || !sub) return;
    prefs = { ...prefs, [k]: e.target.checked };
    try { await api("POST", { sub: sub.toJSON(), prefs }); say("Saved"); } catch { say("Could not save"); }
  });
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; draw(); });

  draw();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/fpl/sw.js", { scope: "/fpl/" }).then(async (r) => {
      reg = r;
      if (!canPush) return;
      api("GET").then((j) => { vkey = j.key; }).catch(() => {});
      sub = await r.pushManager.getSubscription();
      if (sub) {
        const j = await api("GET", null, "?endpoint=" + encodeURIComponent(sub.endpoint)).catch(() => null);
        prefs = j?.prefs;
        // Re-register if the server lost it (e.g. it failed too often).
        if (j && !prefs) prefs = (await api("POST", { sub: sub.toJSON() }).catch(() => ({}))).prefs || null;
      }
      draw();
    }).catch(() => {});
  }
})();
