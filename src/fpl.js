// Dodo FPL sync. Runs every minute from the cron trigger.
// - During a match window: pulls the gameweek's live player points and
//   recomputes each team's live score from its cached picks (1-2 FPL calls/min).
// - Otherwise: a full sync of standings + each team's history once an hour,
//   and once right after a match window closes.
// Live scores apply FPL's automatic subs (and vice-captain cover) as soon as
// a starter's club has finished its gameweek without him playing.

import { line as hsLine, chipsLeft } from "./bets.js";
import * as flops from "./flops.js";

let BASE = "https://fantasy.premierleague.com/api/";
const LIVE_WINDOW = 130 * 60e3; // kickoff to roughly full time
const STATE = "_sync/state";

async function fpl(path) {
  const r = await fetch(BASE + path, { headers: { "user-agent": "Mozilla/5.0 (dodo-league-sync)", accept: "application/json" } });
  if (!r.ok) throw new Error(`FPL ${path} -> ${r.status}`);
  return r.json();
}

const slim = (gw, raw) => raw.map((f) => ({ gw, k: Date.parse(f.kickoff_time), done: !!f.finished_provisional }));
const fixturesOf = async (gw) => slim(gw, await fpl(`fixtures/?event=${gw}`));

// Provisional bonus from BPS for matches whose official bonus isn't in yet
// (FPL rules: ties at 1st all get 3 and the next gets 1; ties at 2nd all get 2).
function provBonus(raw) {
  const add = new Map();
  for (const f of raw) {
    if (!f.started) continue;
    const st = (k) => f.stats?.find((x) => x.identifier === k);
    const bonus = st("bonus");
    if (bonus && (bonus.h.length || bonus.a.length)) continue; // official bonus already in total_points
    if ((f.minutes || 0) < 60 && !f.finished_provisional) continue;
    const bps = [...(st("bps")?.h || []), ...(st("bps")?.a || [])].sort((x, y) => y.value - x.value);
    let given = 0, i = 0;
    for (const award of [3, 2, 1]) {
      if (given >= 3 || i >= bps.length) break;
      const v = bps[i].value, tied = bps.filter((x) => x.value === v);
      for (const x of tied) add.set(x.element, (add.get(x.element) || 0) + award);
      given += tied.length; i += tied.length;
    }
  }
  return add;
}

// FPL's feed credits a goal to the scorer before it moves the team score, so
// the live score is whichever is higher: FPL's score or the goals credited.
// Own goals count for the other team, using the player's club when known.
export function scoreOf(f, els = {}) {
  let h = 0, a = 0;
  const each = (k, fn) => {
    const s = f.stats?.find((x) => x.identifier === k);
    for (const side of ["h", "a"]) for (const x of s?.[side] || []) {
      const club = els[x.element]?.[1];
      fn(club === f.team_h ? "h" : club === f.team_a ? "a" : side, x.value);
    }
  };
  each("goals_scored", (side, n) => { if (side === "h") h += n; else a += n; });
  each("own_goals", (side, n) => { if (side === "h") a += n; else h += n; });
  // Once the result is final, FPL's score stands.
  if (!f.started || f.finished) return [f.team_h_score, f.team_a_score];
  return [Math.max(f.team_h_score || 0, h), Math.max(f.team_a_score || 0, a)];
}
// Player clubs are only needed when someone has scored an own goal.
const ogClubs = async (env, db, st, gw, raw) =>
  raw.some((f) => f.stats?.some((x) => x.identifier === "own_goals" && (x.h.length || x.a.length)))
    ? elInfo(env, db, st, gw).catch(() => ({})) : {};

// meta/matches: scores and key stats for each match of the gameweek.
function matchesDoc(gw, raw, nm, now, prov, els) {
  const list = raw.map((f) => {
    const [hs, as] = scoreOf(f, els);
    const st = (k) => f.stats?.find((x) => x.identifier === k) || { h: [], a: [] };
    const ev = (k, top = 99) => [...st(k).h.map((x) => [nm[x.element] || String(x.element), "h", x.value]), ...st(k).a.map((x) => [nm[x.element] || String(x.element), "a", x.value])]
      .sort((x, y) => y[2] - x[2]).slice(0, top);
    let bonus = ev("bonus"), pb = false;
    if (!bonus.length && prov) {
      const ids = new Map([...st("bps").h.map((x) => [x.element, "h"]), ...st("bps").a.map((x) => [x.element, "a"])]);
      bonus = [...prov].filter(([el]) => ids.has(el)).map(([el, b]) => [nm[el] || String(el), ids.get(el), b]).sort((x, y) => y[2] - x[2]);
      pb = bonus.length > 0;
    }
    return {
      id: f.id, h: f.team_h, a: f.team_a, hs, as, ko: f.kickoff_time,
      started: !!f.started, done: !!f.finished_provisional, final: !!f.finished, min: f.minutes || 0,
      goals: ev("goals_scored"), assists: ev("assists"), og: ev("own_goals"),
      yc: ev("yellow_cards"), rc: ev("red_cards"), saves: ev("saves", 4), pens: [...ev("penalties_saved"), ...ev("penalties_missed").map((x) => [x[0], x[1], -x[2]])],
      bonus, pb, bps: ev("bps", 6), dc: ev("defensive_contribution", 6),
    };
  }).sort((x, y) => String(x.ko).localeCompare(String(y.ko)) || x.id - y.id);
  return { gw, updated: new Date(now).toISOString(), list };
}
const liveGw = (fx, now) => fx.find((f) => f.k <= now && now <= f.k + LIVE_WINDOW && !f.done)?.gw || null;

export async function syncFpl(env, { putDoc, getDoc }, when = new Date(), force = false) {
  if (env.FPL_BASE) BASE = env.FPL_BASE;
  const now = when.getTime();
  const st = (await getDoc(env, "fpl", STATE)) || {};
  const gw = liveGw(st.fixtures || [], now);
  try {
    if (gw) {
      await liveSync(env, { putDoc, getDoc }, st, gw, now);
      st.wasLive = true;
    } else if (force || st.wasLive || !st.lastFull || now - st.lastFull >= 60 * 60e3 - 30e3) {
      await fullSync(env, { putDoc, getDoc }, st, now);
      st.wasLive = false;
    } else if (!st.tipsAt || now - st.tipsAt >= 6 * 60 * 60e3 || await needLine(env, getDoc, st)) {
      await tipsSync(env, { putDoc, getDoc }, st, now);
    } else if (st.lineIn) {
      const { gw: lg, sq, ep, chips } = st.lineIn;
      st.lineIn = null;
      const ln = hsLine(sq, ep, chips || {});
      if (ln) await putDoc(env, "fpl", "meta/hsline", { gw: lg, updated: new Date(now).toISOString(), src: "ep", ...ln }, "cron");
    } else if (needTx(st)) {
      const teams = await listTeams(env);
      await loadTx(env, { putDoc, getDoc }, st, teams, 14);
      const gw = st.picks.gw, live = await fpl(`event/${gw}/live/`), raw = await fpl(`fixtures/?event=${gw}`);
      const L = await getDoc(env, "fpl", "meta/live");
      if (L?.gw === gw) await writeLive(env, { putDoc, getDoc }, st, gw, teams, live, now, !!L.live, provBonus(raw), raw);
    } else if (!st.fixAt || now - st.fixAt >= 3 * 60 * 60e3) {
      await fixturesSync(env, { putDoc, getDoc }, st, now);
    } else if (flops.missing(st)) {
      // Transfer flops: fill in one earlier gameweek per quiet minute.
      const db = { putDoc, getDoc }, g = st.hist.gw;
      const info = await elInfo(env, db, st, g), nm = await names(env, db, st, g);
      await flops.past(env, db, st, flops.missing(st), { fpl, teams: await listTeams(env), nm, info });
    } else return;
    st.error = null;
  } catch (e) {
    st.error = String(e.message || e).slice(0, 300);
    st.errorAt = now;
  }
  await putDoc(env, "fpl", STATE, st, "cron");
}

// A new gameweek opened for hot shot picks and its line isn't priced yet.
async function needLine(env, getDoc, st) {
  if (!st.picks?.by) return false;
  const m = await getDoc(env, "fpl", "meta/league");
  if (!m?.nextGw || st.lineAsked === m.nextGw || !(Date.parse(m.nextDeadline || "") > Date.now())) return false;
  st.lineAsked = m.nextGw; // once per gameweek, so a failure doesn't retry every minute
  return true;
}

async function fullSync(env, db, st, now) {
  const league = env.FPL_LEAGUE || "100320";
  const standings = await fpl(`leagues-classic/${league}/standings/`);
  const rows = standings.standings?.results || [];
  let gw = 0;
  for (const r of rows) {
    const h = await fpl(`entry/${r.entry}/history/`);
    const cur = h.current || [];
    gw = Math.max(gw, cur.at(-1)?.event || 0);
    const pts = [], hits = [];
    for (const e of cur) { pts[e.event - 1] = e.points - e.event_transfers_cost; hits[e.event - 1] = e.event_transfers_cost; }
    for (let i = 0; i < pts.length; i++) { if (pts[i] == null) { pts[i] = 0; hits[i] = 0; } }
    await db.putDoc(env, "fpl", `teams/${r.entry}`, {
      entry: r.entry, team: r.entry_name, player: r.player_name, total: r.total, rank: r.rank,
      pts, hits, chips: (h.chips || []).map((c) => ({ gw: c.event, name: c.name })),
      // Overall world rank (FPL updates it after each gameweek's bonus points).
      orank: cur.at(-1)?.overall_rank ?? null, orankPrev: cur.at(-2)?.overall_rank ?? null,
      gwRank: cur.at(-1)?.rank ?? null, rankGw: cur.at(-1)?.event ?? null,
      bestRank: cur.reduce((m, e) => (e.overall_rank && (!m || e.overall_rank < m) ? e.overall_rank : m), null),
    }, "cron");
  }
  // Fixtures for this gameweek and the next one, so we know when to go live.
  const rawGw = gw ? await fpl(`fixtures/?event=${gw}`) : [];
  const fx = gw ? [...slim(gw, rawGw), ...(gw < 38 ? await fixturesOf(gw + 1) : [])] : [];
  st.fixtures = fx;
  st.lastFull = now;
  if (st.picks?.gw !== gw) st.picks = null; // picks are per gameweek
  if (gw) {
    const teams = await listTeams(env);
    await loadPicks(st, teams, gw);
    const live = await fpl(`event/${gw}/live/`);
    const prov = provBonus(rawGw);
    await writeLive(env, db, st, gw, teams, live, now, false, prov, rawGw);
    const nm = await names(env, db, st, gw).catch(() => ({}));
    await db.putDoc(env, "fpl", "meta/matches", matchesDoc(gw, rawGw, nm, now, prov, await ogClubs(env, db, st, gw, rawGw)), "cron");
    await flopsNow(env, db, st, gw, now, teams, live, prov, nm);
    if (st.modelGw !== gw || !st.modelAt || now - st.modelAt >= 6 * 60 * 60e3) {
      st.modelAt = now; // set first so a failure doesn't retry every run
      await modelSync(env, db, st, gw, rawGw, now).catch((e) => { st.modelError = String(e.message || e).slice(0, 200); });
    }
  }
  const meta = (await db.getDoc(env, "fpl", "meta/league")) || {};
  const allDone = fx.filter((f) => f.gw === gw).every((f) => f.done);
  const nextGwFirst = fx.filter((f) => f.gw === gw + 1).map((f) => f.k);
  await db.putDoc(env, "fpl", "meta/league", {
    ...meta, id: Number(league), name: standings.league?.name || meta.name, gw: allDone ? gw : Math.max(0, gw - 1),
    live: false, liveGw: null,
    nextGw: nextGwFirst.length ? gw + 1 : meta.nextGw || null,
    nextDeadline: nextGwFirst.length ? new Date(Math.min(...nextGwFirst) - 90 * 60e3).toISOString() : meta.nextDeadline || null,
    syncedAt: new Date(now).toISOString(),
  }, "cron");
}

// Player names, cached once per gameweek (bootstrap-static is large).
async function names(env, db, st, gw) {
  if (st.namesGw === gw) return (await db.getDoc(env, "fpl", "_sync/names")) || {};
  const b = await fpl("bootstrap-static/");
  const n = {};
  for (const e of b.elements) n[e.id] = e.web_name;
  await db.putDoc(env, "fpl", "_sync/names", n, "cron");
  st.namesGw = gw;
  return n;
}

// Each player's position (1 GK, 2 DEF, 3 MID, 4 FWD), club, and 1 if FPL says
// he won't play this round (0% chance: injured, suspended, out of the squad).
// Cached for an hour so late team news is picked up.
async function elInfo(env, db, st, gw) {
  if (st.elsGw === gw && Date.now() - (st.elsAt || 0) < 60 * 60e3) { const d = await db.getDoc(env, "fpl", "_sync/els"); if (d) return d; }
  const b = await fpl("bootstrap-static/");
  const n = {}, e = {};
  for (const x of b.elements) { n[x.id] = x.web_name; e[x.id] = [x.element_type, x.team, x.chance_of_playing_this_round === 0 ? 1 : 0]; }
  await db.putDoc(env, "fpl", "_sync/names", n, "cron");
  await db.putDoc(env, "fpl", "_sync/els", e, "cron");
  st.namesGw = st.elsGw = gw; st.elsAt = Date.now();
  return e;
}

// Clubs that have no match left this gameweek (all finished, or a blank),
// and clubs whose last match is under way in FPL's feed (lineups are known).
// FPL flags a match started at kickoff but credits player minutes a few
// minutes later, so "under way" needs a teammate already on the clock, or
// 20 minutes since kickoff.
const FEED_LAG = 20 * 60e3;
export function clubsDone(raw, clubsOnClock = new Set(), now = Date.now()) {
  const open = new Set(), waiting = new Set();
  for (const f of raw || []) {
    if (!f.finished_provisional) { open.add(f.team_h); open.add(f.team_a); }
    const lagging = now - Date.parse(f.kickoff_time || 0) < FEED_LAG;
    for (const c of [f.team_h, f.team_a]) if (!f.started || (lagging && !clubsOnClock.has(c))) waiting.add(c);
  }
  const done = (club) => club != null && !open.has(club);
  done.started = (club) => club != null && !waiting.has(club);
  return done;
}

// FPL automatic substitutions, applied live. A starter is replaced once his
// club has finished the gameweek and he got no minutes, or early (projected)
// when he hasn't come on and either his match has kicked off without him or
// FPL rates him 0% to play. If he comes on later, the sub reverses. The bench is tried
// in order (GK only for GK), keeping at least 3 DEF, 2 MID, 1 FWD. A bench
// player whose match is still to come holds the queue, as FPL would wait for him.
// If the captain doesn't play, the vice-captain takes his multiplier.
// Returns [{ el, m, sub }] in display order: the XI first, then the bench.
// sub: "in" auto-sub in, "out" subbed off, "dnp" didn't play and no sub.
export function autoSubs(pk, mins, info, done) {
  const rows = pk.picks.map(([el, m, vice]) => ({ el, m, vice: !!vice, sub: null }));
  const pos = (r) => info[r.el]?.[0];
  const fin = (r) => done(info[r.el]?.[1]);
  const out0 = (r) => !(mins(r.el) > 0) && (fin(r) || info[r.el]?.[2] === 1 || !!done.started?.(info[r.el]?.[1]));
  const xi = rows.slice(0, 11), bench = rows.slice(11);
  if (rows.length !== 15 || pk.chip === "bboost" || bench.some((r) => r.m > 0) || !rows.every(pos)) {
    for (const r of rows) if (r.m > 0 && out0(r)) r.sub = "dnp";
    return rows;
  }
  // Vice-captain cover (decided on the original XI, before subs).
  const cap = xi.find((r) => r.m >= 2), vc = xi.find((r) => r.vice);
  if (cap && vc && out0(cap) && mins(vc.el) > 0) { vc.m = cap.m; cap.m = 1; }
  const count = (t) => xi.filter((r) => pos(r) === t).length;
  const min = { 2: 3, 3: 2, 4: 1 };
  for (let i = 0; i < 11; i++) {
    const s = xi[i];
    if (!out0(s)) continue;
    let pick = -1;
    for (let j = 0; j < 4; j++) {
      const b = bench[j];
      if (!b || b.sub === "in") continue;
      if ((pos(s) === 1) !== (pos(b) === 1)) continue;
      if (pos(s) !== 1 && pos(b) !== pos(s) && count(pos(s)) - 1 < min[pos(s)]) continue;
      if (mins(b.el) > 0) { pick = j; break; }
      if (!out0(b)) break; // still to play: wait for him
    }
    if (pick < 0) { s.sub = "dnp"; continue; }
    const b = bench[pick];
    b.m = 1; b.sub = "in";
    s.m = 0; s.sub = "out";
    xi[i] = b; bench[pick] = s;
  }
  return [...xi, ...bench];
}

// meta/live: each team's live gameweek, with every pick.
async function writeLive(env, db, st, gw, teams, live, now, isLive, prov = new Map(), raw = []) {
  const out = await buildLive(env, db, st, gw, teams, live, prov, raw);
  await db.putDoc(env, "fpl", "meta/live", { gw, live: isLive, updated: new Date(now).toISOString(), teams: out }, "cron");
}

async function buildLive(env, db, st, gw, teams, live, prov, raw) {
  const info = await elInfo(env, db, st, gw).catch(() => ({}));
  const nm = await names(env, db, st, gw).catch(() => ({}));
  const stat = new Map(live.elements.map((e) => [e.id, e.stats]));
  const onClock = new Set();
  for (const e of live.elements) if (e.stats?.minutes > 0 && info[e.id]) onClock.add(info[e.id][1]);
  const done = clubsDone(raw, onClock);
  const out = {};
  for (const t of teams) {
    const pk = st.picks?.by?.[t.entry];
    if (!pk) continue;
    let gross = 0, played = 0, cap = null;
    const picks = autoSubs(pk, (el) => stat.get(el)?.minutes || 0, info, done).map(({ el, m, sub }) => {
      const s = stat.get(el) || {};
      const p = (s.total_points || 0) + (prov.get(el) || 0);
      gross += p * m;
      if (m > 0 && s.minutes > 0) played++;
      if (m >= 2) cap = nm[el] || String(el);
      const row = [nm[el] || String(el), p, m, s.minutes || 0, el];
      if (sub) row.push(sub);
      return row;
    });
    const raw = (el) => (stat.get(el)?.total_points || 0) + (prov.get(el) || 0);
    const tx = pk.tx ? pk.tx.map(([o, i]) => [nm[o] || String(o), raw(o), nm[i] || String(i), raw(i)]) : null;
    out[t.entry] = { team: t.team, player: t.player, gross, hits: pk.cost, net: gross - pk.cost, total: (t.total || 0), played, cap, vc: pk.picks.find((x) => x[2])?.[0] || null, picks, chip: pk.chip || null, tx };
  }
  return out;
}

async function loadPicks(st, teams, gw) {
  if (st.picks?.gw === gw && st.picks.v === 2 && teams.every((t) => st.picks.by[t.entry])) return;
  const by = {};
  for (const t of teams) {
    try {
      const p = await fpl(`entry/${t.entry}/event/${gw}/picks/`);
      by[t.entry] = { picks: p.picks.map((x) => [x.element, x.multiplier, x.is_vice_captain ? 1 : 0]), chip: p.active_chip || null, cost: p.entry_history?.event_transfers_cost || 0, bank: p.entry_history?.bank || 0 };
    } catch { /* team joined late or picks not out yet */ }
  }
  st.picks = { gw, v: 2, by };
}

// This gameweek's transfers per team, found by comparing the squad with the
// one it replaced (last gameweek's, or the one before if that was a Free Hit,
// since a Free Hit squad reverts). Covers Free Hit and Wildcard swaps too.
// Pairs out/in by position like FPL does. A few teams per run to stay under
// the Worker's subrequest limit.
const needTx = (st) => st.picks?.gw > 1 && Object.values(st.picks.by).some((pk) => pk.tx === undefined);
async function loadTx(env, db, st, teams, max) {
  const gw = st.picks?.gw;
  if (!(gw > 1)) return;
  const todo = teams.filter((t) => st.picks.by[t.entry]?.tx === undefined).slice(0, max);
  if (!todo.length) return;
  const info = await elInfo(env, db, st, gw).catch(() => ({}));
  for (const t of todo) {
    const pk = st.picks.by[t.entry];
    const fh = (t.chips || []).some((c) => c.gw === gw - 1 && c.name === "freehit");
    const from = fh && gw > 2 ? gw - 2 : gw - 1;
    try {
      const prev = (await fpl(`entry/${t.entry}/event/${from}/picks/`)).picks.map((x) => x.element);
      const cur = pk.picks.map((x) => x[0]);
      const outs = prev.filter((el) => !cur.includes(el)), ins = cur.filter((el) => !prev.includes(el));
      const pos = (el) => info[el]?.[0] || 0;
      const tx = [];
      for (const o of outs) {
        const j = ins.findIndex((i) => pos(i) === pos(o));
        tx.push([o, j < 0 ? ins.shift() : ins.splice(j, 1)[0]]);
      }
      pk.tx = tx.filter((x) => x[1] != null);
    } catch { pk.tx = null; /* joined late: no earlier squad */ }
  }
}

async function liveSync(env, db, st, gw, now) {
  const teams = await listTeams(env);
  // Picks are fixed after the deadline: fetch once per gameweek.
  await loadPicks(st, teams, gw);
  await loadTx(env, db, st, teams, 8);
  const live = await fpl(`event/${gw}/live/`);
  const raw = await fpl(`fixtures/?event=${gw}`);
  const prov = provBonus(raw);
  const out = await buildLive(env, db, st, gw, teams, live, prov, raw);
  for (const t of teams) {
    const pk = st.picks.by[t.entry];
    if (!pk || !out[t.entry]) continue;
    const gross = out[t.entry].gross;
    const P = [...(t.pts || [])], H = [...(t.hits || [])];
    const base = (t.total || 0) - (P[gw - 1] ?? 0); // total before this gameweek
    while (P.length < gw - 1) { P.push(0); H.push(0); }
    P[gw - 1] = gross - pk.cost; H[gw - 1] = pk.cost;
    await db.putDoc(env, "fpl", `teams/${t.entry}`, { ...t, pts: P, hits: H, total: base + gross - pk.cost }, "cron");
    out[t.entry].total = base + gross - pk.cost;
  }
  await db.putDoc(env, "fpl", "meta/live", { gw, live: true, updated: new Date(now).toISOString(), teams: out }, "cron");
  const nm = await names(env, db, st, gw).catch(() => ({}));
  await db.putDoc(env, "fpl", "meta/matches", matchesDoc(gw, raw, nm, now, prov, await ogClubs(env, db, st, gw, raw)), "cron");
  await flopsNow(env, db, st, gw, now, teams, live, prov, nm);
  // Refresh fixture status so we stop when the last match ends.
  const fresh = slim(gw, raw);
  st.fixtures = [...fresh, ...(st.fixtures || []).filter((f) => f.gw !== gw)];
  const meta = (await db.getDoc(env, "fpl", "meta/league")) || {};
  await db.putDoc(env, "fpl", "meta/league", { ...meta, live: true, liveGw: gw, syncedAt: new Date(now).toISOString() }, "cron");
}

// Transfer flops must never hold up live scores.
async function flopsNow(env, db, st, gw, now, teams, live, prov, nm) {
  try {
    await flops.current(env, db, st, gw, now, { teams, live, prov, nm, info: await elInfo(env, db, st, gw) });
    st.flopsError = null;
  } catch (e) { st.flopsError = String(e.message || e).slice(0, 200); }
}

async function listTeams(env) {
  const { results } = await env.DB.prepare("SELECT data FROM docs WHERE app='fpl' AND parent='teams' AND deleted=0").all();
  return results.map((r) => JSON.parse(r.data));
}

// Weekly-ish transfer tips: each team's weakest starters and affordable,
// in-form replacements, ranked by FPL's own expected points (ep_next).
async function tipsSync(env, db, st, now) {
  const teams = await listTeams(env);
  if (!st.picks?.by) return; // wait for the next full sync to load picks
  st.tipsAt = now; // set before fetching so a failure doesn't retry every minute
  const b = await fpl("bootstrap-static/");
  const club = new Map(b.teams.map((t) => [t.id, t.short_name]));
  const P = new Map(b.elements.map((e) => [e.id, e]));
  const n = {};
  for (const e of b.elements) n[e.id] = e.web_name;
  await db.putDoc(env, "fpl", "_sync/names", n, "cron");
  st.namesGw = st.picks.gw;
  const ep = (e) => Number(e.ep_next) || 0;
  const pool = b.elements.filter((e) => e.status === "a" && ep(e) > 0).sort((x, y) => ep(y) - ep(x));
  const nextGw = (b.events.find((e) => e.is_next) || {}).id || null;
  const out = {};
  for (const t of teams) {
    const pk = st.picks.by[t.entry];
    if (!pk) continue;
    const own = new Set(pk.picks.map(([el]) => el));
    const clubs = {};
    for (const [el] of pk.picks) { const c = P.get(el)?.team; clubs[c] = (clubs[c] || 0) + 1; }
    const starters = pk.picks.filter(([, m]) => m > 0).map(([el]) => P.get(el)).filter(Boolean);
    const weak = starters
      .map((e) => ({ e, flag: e.status !== "a" }))
      .sort((x, y) => (y.flag - x.flag) || ep(x.e) - ep(y.e))
      .slice(0, 3);
    out[t.entry] = weak.map(({ e, flag }) => {
      const budget = e.now_cost + (pk.bank || 0);
      const ins = pool.filter((c) => c.element_type === e.element_type && !own.has(c.id) && c.now_cost <= budget &&
        ((clubs[c.team] || 0) - (c.team === e.team ? 1 : 0)) < 3 && ep(c) > ep(e)).slice(0, 3);
      return {
        out: { n: e.web_name, club: club.get(e.team), ep: ep(e), cost: e.now_cost / 10, flag, news: flag ? (e.news || "").slice(0, 120) : "" },
        ins: ins.map((c) => ({ n: c.web_name, club: club.get(c.team), ep: ep(c), cost: c.now_cost / 10, form: Number(c.form) || 0 })),
      };
    }).filter((x) => x.ins.length || x.out.flag);
  }
  await db.putDoc(env, "fpl", "meta/tips", { gw: nextGw, updated: new Date(now).toISOString(), teams: out }, "cron");
  // Hot shot picks: save what the line needs (current squads + FPL expected points);
  // the next quiet cron minute prices it, keeping each run under the CPU limit.
  // A Free Hit squad reverts at the next deadline, so price the team from before it.
  const sq = {}, epn = {}, chips = {};
  for (const t of teams) {
    const pk = st.picks.by[t.entry];
    if (!pk) continue;
    let picks = pk.picks;
    if (pk.chip === "freehit" && st.picks.gw > 1) {
      try { picks = (await fpl(`entry/${t.entry}/event/${st.picks.gw - 1}/picks/`)).picks.map((x) => [x.element, x.multiplier]); } catch { /* keep the Free Hit squad */ }
    }
    sq[t.entry] = picks.map(([el, m]) => [el, m]);
    for (const [el] of sq[t.entry]) epn[el] = ep(P.get(el) || {});
    if (nextGw) chips[t.entry] = chipsLeft(t.chips, nextGw);
  }
  if (nextGw) st.lineIn = { gw: nextGw, sq, ep: epn, chips };
}

// Upcoming fixtures with FPL's difficulty ratings (FDR), for the Fixtures tab.
async function fixturesSync(env, db, st, now) {
  st.fixAt = now; // set first so a failure doesn't retry every minute
  const b = await fpl("bootstrap-static/");
  const teams = {};
  for (const t of b.teams) teams[t.id] = { s: t.short_name, n: t.name };
  const cur = (b.events.find((e) => e.is_current) || {}).id || 0;
  const next = (b.events.find((e) => e.is_next) || {}).id || cur + 1;
  const from = cur && !b.events.find((e) => e.id === cur)?.finished ? cur : next;
  const gws = b.events.filter((e) => e.id >= from && e.id < from + 8).map((e) => ({ gw: e.id, dl: e.deadline_time }));
  const all = await fpl("fixtures/");
  const fx = all.filter((f) => f.event && f.event >= from && f.event < from + 8)
    .map((f) => [f.event, f.team_h, f.team_a, f.team_h_difficulty, f.team_a_difficulty, f.kickoff_time, f.team_h_score, f.team_a_score, f.finished_provisional ? 1 : 0]);
  await db.putDoc(env, "fpl", "meta/fixtures", { updated: new Date(now).toISOString(), from, teams, gws, fx }, "cron");
}

// meta/hsmodel: what the Live tab's hot shot odds simulation needs.
// Per-player rates come from FPL's own season data (xG, xA, saves, starts...).
// Match strength comes from bookmaker odds (h2h + over/under 2.5) when an
// ODDS_API_KEY (the-odds-api.com, free tier) is set; otherwise from each
// team's season xG for/against. The page runs the Monte Carlo itself.
async function modelSync(env, db, st, gw, rawGw, now) {
  const b = await fpl("bootstrap-static/");
  const own = new Set();
  for (const pk of Object.values(st.picks?.by || {})) for (const [el] of pk.picks) own.add(el);
  const gp = Math.max(1, b.events.filter((e) => e.finished).length);
  const num = (v) => Number(v) || 0, r2 = (v) => Math.round(v * 1000) / 1000;
  const T = {};
  for (const e of b.elements) {
    const t = (T[e.team] ||= { xg: 0, xgc: 0, m: 0 });
    t.xg += num(e.expected_goals);
    if (e.minutes > 0) { t.xgc += num(e.expected_goals_conceded); t.m += e.minutes; }
  }
  const teams = {};
  for (const [id, t] of Object.entries(T)) teams[id] = { f: r2(t.xg / gp), a: r2(t.m ? (t.xgc / (t.m / 90)) : 1.4) };
  const el = {};
  for (const e of b.elements) {
    if (!own.has(e.id)) continue;
    const per90 = (k) => (e.minutes >= 270 ? r2(num(e[k]) * 90 / e.minutes) : 0);
    el[e.id] = [e.team, e.element_type, r2(Math.min(1, e.starts / gp)), per90("expected_goals"), per90("expected_assists"),
      per90("saves"), per90("defensive_contribution"), r2(e.starts ? e.bonus / e.starts : 0),
      e.chance_of_playing_this_round ?? (e.status === "a" ? 100 : e.status === "d" ? 50 : 0), num(e.ep_this)];
  }
  const fx = {};
  let src = "fpl";
  const open = rawGw.filter((f) => !f.finished_provisional);
  if (env.ODDS_API_KEY && open.length) {
    try {
      const r = await fetch(`https://api.the-odds-api.com/v4/sports/soccer_epl/odds/?regions=uk&markets=h2h,totals&oddsFormat=decimal&apiKey=${env.ODDS_API_KEY}`);
      if (!r.ok) throw new Error("odds " + r.status);
      const games = await r.json();
      const tid = (n) => teamId(b.teams, n);
      for (const f of open) {
        const g = games.find((x) => tid(x.home_team) === f.team_h && tid(x.away_team) === f.team_a);
        if (!g) continue;
        const o = oddsOf(g);
        if (o) { fx[f.id] = o; src = "odds"; }
      }
    } catch (e) { st.oddsError = String(e.message || e).slice(0, 200); }
  }
  await db.putDoc(env, "fpl", "meta/hsmodel", { gw, updated: new Date(now).toISOString(), src, gp, teams, fx, el }, "cron");
  st.modelGw = gw;
}

// Match a bookmaker team name ("Brighton and Hove Albion") to an FPL team id.
const ALIAS = { "manchester city": "man city", "manchester united": "man utd", "tottenham hotspur": "spurs", "nottingham forest": "nott'm forest",
  "wolverhampton wanderers": "wolves", "brighton and hove albion": "brighton", "newcastle united": "newcastle", "west ham united": "west ham",
  "leeds united": "leeds", "afc bournemouth": "bournemouth", "sheffield united": "sheffield utd", "ipswich town": "ipswich", "leicester city": "leicester",
  "luton town": "luton", "norwich city": "norwich", "west bromwich albion": "west brom", "coventry city": "coventry", "hull city": "hull",
  "stoke city": "stoke", "swansea city": "swansea", "cardiff city": "cardiff", "queens park rangers": "qpr", "middlesbrough": "middlesbrough" };
function teamId(teams, name) {
  const n = String(name).toLowerCase().replace(/&/g, "and").trim(), a = ALIAS[n] || n;
  const hit = teams.find((t) => t.name.toLowerCase() === a) || teams.find((t) => t.name.toLowerCase() === n) ||
    teams.find((t) => a.startsWith(t.name.toLowerCase()) || t.name.toLowerCase().startsWith(a.split(" ")[0]));
  return hit?.id ?? null;
}
// Average no-vig probabilities across bookmakers: home/draw/away and over 2.5 goals.
function oddsOf(g) {
  let h = 0, d = 0, a = 0, n = 0, o = 0, m = 0;
  for (const bk of g.bookmakers || []) {
    for (const mk of bk.markets || []) {
      if (mk.key === "h2h") {
        const p = (nm) => 1 / (mk.outcomes.find((x) => x.name === nm)?.price || Infinity);
        const ph = p(g.home_team), pa = p(g.away_team), pd = p("Draw"), s = ph + pa + pd;
        if (ph && pa && pd) { h += ph / s; a += pa / s; d += pd / s; n++; }
      } else if (mk.key === "totals") {
        const ov = mk.outcomes.find((x) => x.name === "Over" && x.point === 2.5), un = mk.outcomes.find((x) => x.name === "Under" && x.point === 2.5);
        if (ov && un) { o += (1 / ov.price) / (1 / ov.price + 1 / un.price); m++; }
      }
    }
  }
  if (!n) return null;
  const r = (v) => Math.round(v * 1000) / 1000;
  return { h: r(h / n), d: r(d / n), a: r(a / n), o: m ? r(o / m) : null };
}
