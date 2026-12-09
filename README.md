# WEOM + Dodo FPL

One Cloudflare Worker serving two private group sites, free tier.

- `/` WEOM clubhouse: crews, roster, trip planner with date voting, gear.
- `/fpl/` Dodo FPL: league table, hot shots (video), rules, pot, gear. Live scores during matches.

## How it works
- `public/` holds the pages. `public/shim.js` provides the small `claude.use('db'|'user'|'assets')` API the pages were written against, backed by this Worker.
- `src/index.js`: group-code login (signed cookie), document store in D1 (`docs` table), video upload/stream via R2, page gating.
- `src/fpl.js`: cron every minute. Live points from FPL during match windows; full standings sync hourly.

## Access
Codes are stored hashed in D1 `settings` as `code:<sha256(lowercased code)>` → JSON grants, e.g. `{"weom":"member","fpl":"member"}`. Roles: `member` (WEOM: edit anything; FPL: post hot shots) and `admin` (everything).

## Deploy
Pushes to `main` deploy through Cloudflare Workers Builds. Schema: `npx wrangler d1 execute weom --remote --file schema.sql`.
