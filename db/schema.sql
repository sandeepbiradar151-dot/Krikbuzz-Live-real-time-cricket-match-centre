-- Krikbuzz Live schema. Idempotent, so it doubles as the migration on boot.
CREATE TABLE IF NOT EXISTS users (
  id     TEXT PRIMARY KEY,
  email  TEXT NOT NULL UNIQUE,
  name   TEXT NOT NULL,
  role   TEXT NOT NULL CHECK (role IN ('fan', 'admin')),
  salt   TEXT NOT NULL,
  hash   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  cycle    INTEGER NOT NULL,
  data     JSONB NOT NULL,
  PRIMARY KEY (match_id, seq)
);
CREATE TABLE IF NOT EXISTS predictions (
  match_id TEXT NOT NULL,
  cycle    INTEGER NOT NULL,
  innings  INTEGER NOT NULL,
  over     INTEGER NOT NULL,
  user_id  TEXT NOT NULL,
  bucket   INTEGER NOT NULL CHECK (bucket BETWEEN 0 AND 2),
  PRIMARY KEY (match_id, cycle, innings, over, user_id)
);
CREATE TABLE IF NOT EXISTS scores (
  match_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  points   INTEGER NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
CREATE TABLE IF NOT EXISTS chat (
  id       TEXT PRIMARY KEY,
  match_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,
  name     TEXT NOT NULL,
  text     TEXT NOT NULL,
  ts       BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_match_ts ON chat (match_id, ts);
