// WEOM as a home-screen app: install hint.
(() => {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  let evt = null;
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); evt = e; show(); });
  function show() {
    if (standalone || localStorage.getItem("weomAppbar") === "hide" || document.getElementById("appbar")) return;
    if (!ios && !evt) return;
    const css = document.createElement("style");
    css.textContent = `#appbar{background:#f4c21b;color:#141414;border-bottom:3px solid #141414;padding:10px max(3vw,12px);font-size:15px}#appbar .in{max-width:1240px;margin:0 auto;display:flex;gap:10px;align-items:center}#appbar .msg{flex:1}#appbar button{font:700 15px "Work Sans",sans-serif;min-height:40px;padding:6px 14px;border:2px solid #141414;border-radius:10px;background:#fff;color:#141414;cursor:pointer}#appbar button.x{background:none;border:0;font-size:22px;padding:0 6px}`;
    document.head.appendChild(css);
    const d = document.createElement("div"); d.id = "appbar";
    const share = '<svg width="16" height="18" viewBox="0 0 16 18" aria-hidden="true" style="vertical-align:-2px"><path d="M8 1v11M4 5l4-4 4 4M2 8v8h12V8" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
    d.innerHTML = `<div class="in"><span class="msg">${ios ? `<b>Make it an app:</b> tap Share ${share} then <b>Add to Home Screen</b>.` : "<b>Install WEOM</b> as an app on this device."}</span>${ios ? "" : '<button class="go">Install</button>'}<button class="x" aria-label="Dismiss">×</button></div>`;
    d.querySelector(".x").onclick = () => { localStorage.setItem("weomAppbar", "hide"); d.remove(); };
    const go = d.querySelector(".go"); if (go) go.onclick = async () => { evt.prompt(); await evt.userChoice; d.remove(); };
    const nav = document.getElementById("nav"); nav ? nav.after(d) : document.body.prepend(d);
  }
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", show); else show();
})();
