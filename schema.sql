CREATE TABLE IF NOT EXISTS docs (
  app TEXT NOT NULL,           -- 'weom' or 'fpl'
  path TEXT NOT NULL,          -- e.g. trips/abc or trips/abc/options/x
  parent TEXT NOT NULL,        -- collection path, e.g. trips/abc/options
  data TEXT,                   -- JSON, NULL when deleted
  deleted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL,    -- ms epoch, monotonic per write
  by TEXT,
  PRIMARY KEY (app, path)
);
CREATE INDEX IF NOT EXISTS docs_app_updated ON docs(app, updated);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, app TEXT, type TEXT, size INTEGER, name TEXT, created INTEGER, by TEXT);
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, app TEXT NOT NULL, uid TEXT, name TEXT, sub TEXT NOT NULL, prefs TEXT, created INTEGER, fails INTEGER NOT NULL DEFAULT 0); -- created on first use too
CREATE TABLE IF NOT EXISTS bets (season TEXT NOT NULL, gw INTEGER NOT NULL, entry INTEGER NOT NULL, pick INTEGER NOT NULL, p REAL NOT NULL, dl INTEGER NOT NULL, uid TEXT, name TEXT, at INTEGER, PRIMARY KEY (season, gw, entry)); -- hot shot picks, created on first use too
CREATE TABLE IF NOT EXISTS bettors (uid TEXT PRIMARY KEY, entry INTEGER NOT NULL); -- which manager a login is
