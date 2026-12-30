// Transfer flops: who lost the most points on transfers in each block of three
// gameweeks (GW1-3, 4-6, ...). Every transfer counts from the week it was made
// to the end of its block: points of the player in minus the player out, less
// any hit. Free Hit swaps count for that week only, since the squad reverts.
//
// _sync/h/{season}-{gw} keeps each gameweek's squads and player points;
// meta/flops holds the finished top threes for the page.

export const SPAN = 3, LAST = 38;
export const seasonOf = (now) => { const d = new Date(now); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };
const blockOf = (gw) => Math.floor((gw - 1) / SPAN);
const range = (b) => [b * SPAN + 1, Math.min(LAST, b * SPAN + SPAN)];
const hPath = (season, gw) => `_sync/h/${season}-${gw}`;

// {sq:{entry:{s:[element ids], c:hit cost, f:1 on a Free Hit}}, pts:{element:points}}
export function weekDoc(gw, squads, elements, prov = new Map()) {
  const pts = {};
  for (const e of elements) {
    const p = (e.stats?.total_points || 0) + (prov.get(e.id) || 0);
    if (p) pts[e.id] = p;
  }
  return { gw, sq: squads, pts };
}
export const squadsOf = (by) => Object.fromEntries(Object.entries(by || {}).map(([e, pk]) => [e, { s: pk.picks.map((x) => x[0]), c: pk.cost || 0, ...(pk.chip === "freehit" ? { f: 1 } : {}) }]));

function pairs(prev, cur, pos) {
  const outs = prev.filter((el) => !cur.includes(el)), ins = cur.filter((el) => !prev.includes(el)), tx = [];
  for (const o of outs) {
    const j = ins.findIndex((i) => pos(i) === pos(o));
    tx.push([o, j < 0 ? ins.shift() : ins.splice(j, 1)[0]]);
  }
  return tx.filter((x) => x[1] != null);
}

// weeks: Map gw -> weekDoc. Returns null until every week it needs is loaded.
export function block(b, upTo, weeks, teams, pos = () => 0, name = String) {
  const [from, end] = range(b), to = Math.min(end, upTo);
  if (to < from) return null;
  for (let g = Math.max(1, from - 1); g <= to; g++) if (!weeks.has(g)) return null;
  const rows = [];
  for (const t of teams) {
    // The squad carried into the block: the last one that wasn't a Free Hit.
    let g0 = from - 1;
    while (g0 >= 1 && weeks.get(g0)?.sq[t.entry]?.f) g0--;
    if (g0 >= 1 && !weeks.has(g0)) return null;
    let base = weeks.get(g0)?.sq[t.entry]?.s || null, hits = 0;
    const tx = [];
    for (let g = from; g <= to; g++) {
      const q = weeks.get(g).sq[t.entry];
      if (!q) continue;
      hits += q.c || 0;
      if (base) for (const [o, i] of pairs(base, q.s, pos)) {
        let net = 0;
        const last = q.f ? g : to;
        for (let w = g; w <= last; w++) { const p = weeks.get(w).pts; net += (p[i] || 0) - (p[o] || 0); }
        tx.push([name(o), name(i), g, net, ...(q.f ? [1] : [])]);
      }
      if (!q.f) base = q.s;
    }
    const net = tx.reduce((s, x) => s + x[3], 0) - hits;
    if (net < 0) rows.push({ entry: t.entry, team: t.team, player: t.player, net, hits, tx: tx.sort((x, y) => x[3] - y[3]) });
  }
  rows.sort((x, y) => x.net - y.net);
  return { from, to, end, top: rows.slice(0, 3) };
}

async function save(env, db, season, b, upTo, teams, nm, info, mine = new Map()) {
  const weeks = new Map(mine), [from, end] = range(b);
  const load = async (g) => {
    if (weeks.has(g)) return;
    const d = await db.getDoc(env, "fpl", hPath(season, g));
    if (d) weeks.set(g, d);
  };
  for (let g = Math.max(1, from - 1); g <= Math.min(end, upTo); g++) await load(g);
  // Walk back past Free Hits to find the squads they replaced.
  for (let g = from - 1; g > 1 && Object.values(weeks.get(g)?.sq || {}).some((q) => q.f); g--) await load(g - 1);
  const out = block(b, upTo, weeks, teams, (el) => info[el]?.[0] || 0, (el) => nm[el] || String(el));
  if (!out) return;
  const cur = await db.getDoc(env, "fpl", "meta/flops");
  const blocks = cur?.season === season ? { ...cur.blocks } : {};
  if (JSON.stringify(blocks[b]) === JSON.stringify(out)) return;
  blocks[b] = out;
  await db.putDoc(env, "fpl", "meta/flops", { season, blocks }, "cron");
}

// The gameweek in play (or just finished): called with data the sync already has.
export async function current(env, db, st, gw, now, { teams, live, prov, nm, info }) {
  const season = seasonOf(now);
  if (st.hist?.season !== season) st.hist = { season, done: [] };
  st.hist.gw = gw;
  const d = weekDoc(gw, squadsOf(st.picks?.by), live.elements, prov);
  await db.putDoc(env, "fpl", hPath(season, gw), d, "cron");
  await save(env, db, season, blockOf(gw), gw, teams, nm, info, new Map([[gw, d]]));
}

// Next earlier gameweek still to be fetched, newest first; 0 when none.
export function missing(st) {
  const h = st.hist;
  if (!h?.gw) return 0;
  for (let g = h.gw - 1; g >= 1; g--) if (!h.done.includes(g)) return g;
  return 0;
}

// Fetch one earlier gameweek (one FPL call per team, plus the points).
export async function past(env, db, st, gw, { fpl, teams, nm, info }) {
  const { season } = st.hist, by = {};
  for (const t of teams) {
    try {
      const p = await fpl(`entry/${t.entry}/event/${gw}/picks/`);
      by[t.entry] = { picks: p.picks.map((x) => [x.element]), chip: p.active_chip, cost: p.entry_history?.event_transfers_cost || 0 };
    } catch (e) { if (!/-> 404$/.test(e.message)) throw e; /* joined later */ }
  }
  const live = await fpl(`event/${gw}/live/`);
  await db.putDoc(env, "fpl", hPath(season, gw), weekDoc(gw, squadsOf(by), live.elements), "cron");
  st.hist.done.push(gw);
  // Its own block, and the later one or two that may start from its squad.
  for (let b = blockOf(gw); b <= blockOf(Math.min(st.hist.gw, gw + SPAN)); b++) await save(env, db, season, b, st.hist.gw, teams, nm, info);
}
