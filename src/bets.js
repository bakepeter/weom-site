// Hot shot picks: a points-only prediction game (no money).
// Before each deadline every manager picks who he thinks takes the hot shot
// (lowest gross score; ties all drink, so any tied manager counts). The price
// is the chance on meta/hsline when the pick is made: longer odds pay more.
// Picks stay hidden from everyone else until the deadline passes.

export const BASE_PTS = 10; // a pick at even money (100%) would pay this
export const MIN_P = 0.05; // longest price: 200 pts
export const SELF_MULT = 2; // pick yourself and drink: double points

let ready = false;
async function ensure(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS bets (season TEXT NOT NULL, gw INTEGER NOT NULL, entry INTEGER NOT NULL, pick INTEGER NOT NULL, p REAL NOT NULL, dl INTEGER NOT NULL, uid TEXT, name TEXT, at INTEGER, PRIMARY KEY (season, gw, entry))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS bettors (uid TEXT PRIMARY KEY, entry INTEGER NOT NULL)"),
  ]);
  ready = true;
}

export const payout = (p, self) => Math.round(BASE_PTS / Math.min(0.95, Math.max(MIN_P, p || MIN_P))) * (self ? SELF_MULT : 1);

// The gameweek open for picks, or null once its deadline has passed.
function openRound(meta, now) {
  const dl = Date.parse(meta?.nextDeadline || "");
  if (!meta?.nextGw || !(dl > now)) return null;
  return { gw: meta.nextGw, dl };
}

export async function handle(req, env, s, { getDoc, json, atLeast }) {
  await ensure(env);
  const now = Date.now();
  const meta = await getDoc(env, "fpl", "meta/league");
  const season = meta?.season || "2026/27";
  const round = openRound(meta, now);
  const teams = (await env.DB.prepare("SELECT data FROM docs WHERE app='fpl' AND parent='teams' AND deleted=0").all()).results.map((r) => JSON.parse(r.data));
  const valid = new Set(teams.map((t) => t.entry));

  if (req.method === "POST") {
    if (!atLeast(s, "fpl", "member")) return json({ error: "Sign in with the league code to pick" }, 403);
    const body = await req.json().catch(() => ({}));
    const me = Number(body.entry);
    if (!valid.has(me)) return json({ error: "Pick which manager you are first" }, 400);
    await env.DB.prepare("INSERT INTO bettors(uid,entry) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET entry=excluded.entry").bind(s.uid, me).run();
    if (body.pick === undefined) return json({ ok: true });
    if (!round) return json({ error: "Picks are locked. The deadline has passed." }, 409);
    if (body.pick === null) {
      await env.DB.prepare("DELETE FROM bets WHERE season=? AND gw=? AND entry=?").bind(season, round.gw, me).run();
      return json({ ok: true });
    }
    const pick = Number(body.pick);
    if (!valid.has(pick)) return json({ error: "Unknown manager" }, 400);
    const line = await getDoc(env, "fpl", "meta/hsline");
    const p = line?.gw === round.gw && line.p?.[pick] != null ? line.p[pick] : 1 / Math.max(1, teams.length);
    await env.DB.prepare("INSERT INTO bets(season,gw,entry,pick,p,dl,uid,name,at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(season,gw,entry) DO UPDATE SET pick=excluded.pick,p=excluded.p,dl=excluded.dl,uid=excluded.uid,name=excluded.name,at=excluded.at")
      .bind(season, round.gw, me, pick, p, round.dl, s.uid, s.name || "", now).run();
    return json({ ok: true, p, pts: payout(p, pick === me) });
  }

  // GET: every pick whose deadline has passed, your own open pick, and who has picked so far.
  const myEntry = (await env.DB.prepare("SELECT entry FROM bettors WHERE uid=?").bind(s.uid).first())?.entry ?? null;
  const { results } = await env.DB.prepare("SELECT gw,entry,pick,p,dl,at FROM bets WHERE season=? ORDER BY gw").bind(season).all();
  const picks = [], picked = [];
  let mine = null;
  for (const r of results) {
    if (r.dl <= now) picks.push({ gw: r.gw, entry: r.entry, pick: r.pick, p: r.p });
    else {
      picked.push(r.entry);
      if (r.entry === myEntry) mine = { gw: r.gw, pick: r.pick, p: r.p, at: r.at };
    }
  }
  return json({ season, open: round ? { gw: round.gw, dl: new Date(round.dl).toISOString() } : null, me: myEntry, mine, picked, picks, rules: { base: BASE_PTS, minP: MIN_P, self: SELF_MULT } });
}

// Pre-deadline line: chance each manager takes the next hot shot. Uses each
// team's current squad (transfers aren't visible until the deadline) and FPL's
// own expected points (ep_next) per player ({element: ep}), with shared players scoring the
// same for everyone. Cheap enough for the free plan's CPU limit.
export function line(squads, ep, sims = 1500) {
  const E = new Map(Object.entries(ep).map(([k, v]) => [Number(k), Number(v) || 0]));
  const entries = Object.keys(squads);
  if (entries.length < 2) return null;
  const teamPl = {}, used = new Map();
  for (const en of entries) {
    let st = squads[en].filter(([, m]) => m > 0).map(([el, m]) => [el, m >= 2 ? 2 : 1]);
    if (st.length > 11) { // last week's Bench Boost: keep the 11 best by expected points
      st.sort((a, b) => (b[1] - a[1]) || ((E.get(b[0]) || 0) - (E.get(a[0]) || 0)));
      st = st.slice(0, 11);
    }
    teamPl[en] = st;
    for (const [el] of st) used.set(el, E.get(el) || 0);
  }
  const ids = [...used.keys()], idx = new Map(ids.map((id, i) => [id, i]));
  const mu = ids.map((id) => used.get(id)), sd = mu.map((m) => (m > 0 ? 1.5 + 0.7 * m : 0));
  const T = entries.map((en) => teamPl[en].map(([el, m]) => [idx.get(el), m]));
  // Normal quantiles at 1024 evenly spaced points: one Math.random() per draw.
  const Q = new Float64Array(1024);
  for (let k = 0; k < 1024; k++) Q[k] = probit((k + 0.5) / 1024);
  const x = new Float64Array(ids.length), lose = new Array(entries.length).fill(0);
  for (let it = 0; it < sims; it++) {
    for (let i = 0; i < ids.length; i++) {
      if (!sd[i]) { x[i] = 0; continue; }
      x[i] = Math.max(-1, mu[i] + sd[i] * Q[(Math.random() * 1024) | 0]);
    }
    let lo = Infinity, who = 0;
    for (let t = 0; t < T.length; t++) {
      let g = 0;
      for (const [i, m] of T[t]) g += x[i] * m;
      if (g < lo) { lo = g; who = t; }
    }
    lose[who]++;
  }
  const p = {};
  entries.forEach((en, t) => { p[en] = Math.round(lose[t] / sims * 1000) / 1000; });
  const exp = {};
  entries.forEach((en, t) => { exp[en] = Math.round(T[t].reduce((s, [i, m]) => s + mu[i] * m, 0) * 10) / 10; });
  return { p, exp };
}

// Inverse standard normal CDF (Acklam's approximation).
function probit(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) return -probit(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
