// Tables of the broker: what 0.2.10 creates, then numbered migrations. Every change only adds something, because a broker of
// 0.2.10 has to work with the same database after a rollback.
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { CCT_DIR, DB_PATH } from "../shared/constants.ts";
import { all, crashPoint, db, get, hasTable, iso, run, tx } from "./db.ts";
import { log } from "./log.ts";

export const BACKUP_DIR = join(CCT_DIR, "backups");
const SPARE_BYTES = 50_000_000;

const TABLES = `
CREATE TABLE IF NOT EXISTS peers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  secret        TEXT NOT NULL,
  pid           INTEGER NOT NULL,
  pid_start     TEXT NOT NULL,
  runtime       TEXT NOT NULL DEFAULT 'claude',
  session_key   TEXT,
  host_pid      INTEGER,
  host_pid_start TEXT,
  cwd           TEXT NOT NULL,
  git_root      TEXT,
  git_branch    TEXT,
  summary       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  registered_at TEXT NOT NULL,
  last_seen     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pools (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  purpose       TEXT NOT NULL DEFAULT '',
  metadata      TEXT DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'active',
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pool_members (
  pool_id       TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
  peer_id       TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'member',
  status        TEXT NOT NULL DEFAULT 'active',
  joined_at     TEXT NOT NULL,
  left_at       TEXT,
  PRIMARY KEY (pool_id, peer_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  pool_id       TEXT REFERENCES pools(id) ON DELETE CASCADE,
  from_id       TEXT NOT NULL,
  body          TEXT NOT NULL,
  msg_type      TEXT NOT NULL DEFAULT 'chat',
  seq           INTEGER NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS message_recipients (
  message_id    INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  peer_id       TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  read_at       TEXT,
  PRIMARY KEY (message_id, peer_id)
);
CREATE TABLE IF NOT EXISTS services (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL,
  url           TEXT,
  status        TEXT NOT NULL DEFAULT 'unknown',
  metadata      TEXT DEFAULT '{}',
  registered_by TEXT,
  registered_at TEXT NOT NULL,
  last_health   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pool_releases (
  id              TEXT PRIMARY KEY,
  pool_id         TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
  target_peer_id  TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  proposed_by     TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  reason          TEXT NOT NULL DEFAULT '',
  quorum_rule     TEXT NOT NULL DEFAULT 'unanimous',
  quorum_needed   INTEGER NOT NULL DEFAULT 0,
  eligible_voters TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL DEFAULT 'open',
  created_at      TEXT NOT NULL,
  resolved_at     TEXT
);
CREATE TABLE IF NOT EXISTS release_votes (
  release_id      TEXT NOT NULL REFERENCES pool_releases(id) ON DELETE CASCADE,
  voter_peer_id   TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  vote            TEXT NOT NULL,
  cast_at         TEXT NOT NULL,
  PRIMARY KEY (release_id, voter_peer_id)
);
CREATE TABLE IF NOT EXISTS pool_throttles (
  pool_id        TEXT PRIMARY KEY REFERENCES pools(id) ON DELETE CASCADE,
  set_by_peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  idle_until     TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS peer_connections (
  peer_id        TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  pid            INTEGER NOT NULL,
  pid_start      TEXT NOT NULL,
  host_pid       INTEGER,
  host_pid_start TEXT,
  registered_at  TEXT NOT NULL,
  last_seen      TEXT NOT NULL,
  PRIMARY KEY (peer_id, pid, pid_start)
);`;

/** Columns that later versions of 0.2.x added, so an older database may not have them. */
const COLUMNS: [table: string, column: string, type: string][] = [
  ["pool_members", "busy_until", "TEXT"],
  ["pool_members", "busy_reason", "TEXT NOT NULL DEFAULT ''"],
  ["pool_releases", "quorum_needed", "INTEGER NOT NULL DEFAULT 0"],
  ["pool_releases", "eligible_voters", "TEXT NOT NULL DEFAULT '[]'"],
  ["peers", "runtime", "TEXT NOT NULL DEFAULT 'claude'"],
  ["peers", "session_key", "TEXT"],
  ["peers", "host_pid", "INTEGER"],
  ["peers", "host_pid_start", "TEXT"],
  ["peers", "died_at", "TEXT"],
  ["message_recipients", "bounced_at", "TEXT"],
];

// The last statement gives peers from before connection tracking the connection that their row names.
const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_recipients_unread ON message_recipients(peer_id, read_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pool_members_active ON pool_members(peer_id, status) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_peers_status ON peers(status) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_pool_members_pool ON pool_members(pool_id, status) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_messages_pool_seq ON messages(pool_id, seq);
CREATE INDEX IF NOT EXISTS idx_releases_pool_status ON pool_releases(pool_id, status) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_peers_session_key ON peers(runtime, session_key) WHERE session_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_peer_connections_peer ON peer_connections(peer_id);
INSERT OR IGNORE INTO peer_connections (peer_id, pid, pid_start, host_pid, host_pid_start, registered_at, last_seen)
  SELECT id, pid, pid_start, host_pid, host_pid_start, registered_at, last_seen FROM peers WHERE status = 'active';`;

/** Entry n leads to schema n + 1. Allowed are nullable columns, new tables and non-unique indexes; references to old tables cascade. */
const MIGRATIONS = [`
ALTER TABLE messages ADD COLUMN to_id TEXT;        -- recipient of a direct or directed message; NULL: broadcast, or from an old broker
ALTER TABLE messages ADD COLUMN from_name TEXT;    -- the sender's name at that time
ALTER TABLE messages ADD COLUMN reply_to INTEGER;  -- no foreign key: the original may be deleted first
ALTER TABLE messages ADD COLUMN urgency TEXT;      -- 'now', 'next'; NULL: old sender or notice
ALTER TABLE messages ADD COLUMN client_key TEXT;   -- makes a repeated send harmless
CREATE INDEX idx_messages_client_key ON messages(from_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX idx_recipients_peer ON message_recipients(peer_id, read_at, message_id);
ALTER TABLE peers ADD COLUMN client_version TEXT;     -- of the client that registered last; NULL: older than 0.3.0
ALTER TABLE pool_members ADD COLUMN removed_by TEXT;  -- peer ID or 'cli'; NULL: left on its own
CREATE TABLE peer_keys (                              -- every session key that leads to an identity
  runtime TEXT NOT NULL, session_key TEXT NOT NULL,
  peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL, PRIMARY KEY (runtime, session_key));
CREATE INDEX idx_peer_keys_peer ON peer_keys(peer_id);
CREATE TABLE pool_claims (
  pool_id TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL, task TEXT NOT NULL,
  owner_id TEXT NOT NULL, claimed_at TEXT NOT NULL, done_at TEXT,
  PRIMARY KEY (pool_id, task_key));
CREATE TABLE broker_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO broker_meta VALUES ('migrated_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));`];

export const schemaVersion = (): number => get<{ user_version: number }>("PRAGMA user_version")!.user_version;

/** Brings the database to the newest schema that this broker knows. Throws if that is not possible; then nothing has changed. */
export function migrate(): void {
  const from = schemaVersion(), to = MIGRATIONS.length;
  if (from > to) log("warn", "schema-newer", { schema: from, known: to });
  if (from >= to) return;
  const isNew = !hasTable("peers");
  if (!isNew) backup(from);
  const began = performance.now();
  tx(() => {
    db.exec(TABLES);
    for (const [table, column, type] of COLUMNS) {
      const exists = all<{ name: string }>(`PRAGMA table_info(${table})`).some(({ name }) => name === column);
      if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    db.exec(INDEXES);
    for (const sql of MIGRATIONS.slice(from)) db.exec(sql);
    // No session older than 0.3.0 can know a new database, so it never has to serve one without a token.
    if (isNew) run("INSERT INTO broker_meta VALUES ('strict', '1')");
    db.exec(`PRAGMA user_version = ${to}`);
    crashPoint("migrate");
  });
  log("info", "migrate", { from, to, ms: Math.round(performance.now() - began) });
}

const sizeOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
/** Much of a busy database is only in the WAL. */
export const databaseBytes = (): number => sizeOf(DB_PATH) + sizeOf(`${DB_PATH}-wal`);

function backup(schema: number): void {
  const need = 2 * databaseBytes() + SPARE_BYTES;
  const { bavail, bsize } = statfsSync(CCT_DIR);
  if (bavail * bsize < need) throw new Error(`not enough disk space to back up the database: need ${need} bytes`);
  const file = join(BACKUP_DIR, `cct-schema${schema}-${iso().replace(/[:.]/g, "-")}.db`), unfinished = `${file}.tmp`;
  try {
    mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    // Unlike a copy of the file, this holds what is still in the WAL.
    db.prepare("VACUUM INTO ?").run(unfinished);
    chmodSync(unfinished, 0o600);
    renameSync(unfinished, file);
  } catch (error) {
    try { rmSync(unfinished, { force: true }); } catch {}
    throw new Error(`backup failed, nothing changed: ${(error as Error).message}`);
  }
}
