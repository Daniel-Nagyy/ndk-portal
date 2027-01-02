// db.mjs — SQLite data layer for accounts, users, sessions, push subscriptions.
import Database from "better-sqlite3";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import { encrypt, decrypt } from "./crypto.mjs";
import { namesMatch } from "./name-match.mjs";
dotenv.config();

const DB_PATH = process.env.DB_PATH || "ndk-portal.db";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
const dbDir = dirname(DB_PATH);
if (dbDir && dbDir !== ".") {
  mkdirSync(dbDir, { recursive: true });
}
export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

export const ROLES = ["superadmin", "owner", "manager", "dispatcher"];

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  geotab_server TEXT,
  geotab_database TEXT,
  geotab_username TEXT,
  geotab_password_enc TEXT,
  netradyne_email TEXT,
  netradyne_password_enc TEXT,
  netradyne_poll_ms INTEGER DEFAULT 300000,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  role TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT,
  endpoint TEXT UNIQUE NOT NULL,
  sub_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS recaps (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  daily_date TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS netradyne_recaps (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  daily_date TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  netradyne_id TEXT,
  photo TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS disputes (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  daily_date TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS down_trucks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  truck_number TEXT,
  issue TEXT,
  wo_number TEXT,
  down_date TEXT,
  status TEXT DEFAULT 'Down',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- One row per Relay block worked, imported from the Trips CSV exports. The
-- Operator ID on those exports (TJER_MGE_Solo1_Tractor_21_d1) is the slot: the
-- carrier, the domicile, the solo type, the tractor and which of the tractor's
-- two shifts it is. Keyed on the block id so re-importing the same export, or
-- overlapping exports, never double-counts a shift.
CREATE TABLE IF NOT EXISTS driver_shifts (
  block_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  driver TEXT NOT NULL,
  driver_key TEXT NOT NULL,
  operator_id TEXT,
  carrier TEXT,
  domicile TEXT,
  solo TEXT,
  tractor TEXT,
  shift_slot TEXT,
  weekday INTEGER,
  start_date TEXT,
  start_time TEXT,
  origin TEXT,
  imported_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_driver_shifts_lookup
  ON driver_shifts (account_id, weekday, domicile, solo, shift_slot);
CREATE INDEX IF NOT EXISTS idx_driver_shifts_driver
  ON driver_shifts (account_id, driver_key);

-- Failed provider logins (Geotab/Netradyne). Persisted so a wrong password stays
-- blocked across restarts instead of resetting the counter and locking the account.
-- Every alert the portal raises, kept so the superadmin board can show what
-- happened rather than only what is happening. Alerts were fire-and-forget to
-- push and Telegram before this: once sent, there was no record anywhere.
--
-- dedupe_key is the caller's own key (the same one the senders cool down on).
-- It is NOT unique: the same key recurring later is a real second event and
-- has to be its own row, or a recurring problem would look like one incident.
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  dedupe_key TEXT,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  dismissed_at TEXT,
  dismissed_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_feed ON alerts (dismissed_at, id DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_account ON alerts (account_id, id DESC);
-- Looked up on every alert that is raised, to see whether it was just cleared.
CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts (account_id, dedupe_key, dismissed_at);

CREATE TABLE IF NOT EXISTS auth_failures (
  id TEXT PRIMARY KEY,          -- "<provider>:<key>"
  provider TEXT NOT NULL,       -- 'geotab' | 'netradyne'
  ref TEXT NOT NULL,            -- account id, or geotab server|database|user
  fingerprint TEXT NOT NULL,    -- hash of the credentials that failed
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  first_failed_at TEXT DEFAULT (datetime('now')),
  last_failed_at TEXT DEFAULT (datetime('now'))
);
`);

// --- lightweight migrations: add columns to existing DBs if missing ---
function addColumnIfMissing(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
}
addColumnIfMissing("accounts", "telegram_bot_token_enc", "TEXT");
addColumnIfMissing("accounts", "telegram_chat_id", "TEXT");
// Optional second group per account: only the high-focus Netradyne event types
// (roadside parking, distraction, drowsiness). The main chat still gets everything.
addColumnIfMissing("accounts", "telegram_focus_chat_id", "TEXT");
// The focus group may belong to a different bot than the main chat. Ezer's
// group is watched by its own bot, and a group can only be written to by a bot
// that is in it, so one token cannot serve both. Unset means "use the account's
// bot", which is how every focus group worked before this.
addColumnIfMissing("accounts", "telegram_focus_bot_token_enc", "TEXT");
// Further focus groups beyond the first, as JSON: [{chatId, botTokenEnc, label}].
// Ezer watches two. A column per group would mean a migration every time
// somebody opens another one, so the first stays in its own columns -- every
// account already has it and nothing had to change -- and the rest live here.
addColumnIfMissing("accounts", "telegram_focus_extra", "TEXT");
addColumnIfMissing("accounts", "api_key", "TEXT");
// Telegram off for this account, without touching a token or a chat id.
// Pausing has to be reversible in one command and must not make a configured
// account look unconfigured, or turning it back on becomes a re-setup.
addColumnIfMissing("accounts", "telegram_paused_at", "TEXT");
addColumnIfMissing("accounts", "telegram_pause_reason", "TEXT");
// Truck Tracker asset fields (fleet roster: type, ownership, make, body, fuel, etc.)
for (const col of ["vehicle_type", "ownership", "make", "body", "fuel", "owner", "license", "vin"]) {
  addColumnIfMissing("down_trucks", col, "TEXT");
}

const genId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
const genApiKey = () => `ndk_${crypto.randomBytes(24).toString("base64url")}`;
const slugify = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// Backfill an API key for any account missing one (extension authentication).
for (const a of db.prepare("SELECT id FROM accounts WHERE api_key IS NULL OR api_key = ''").all()) {
  db.prepare("UPDATE accounts SET api_key = ? WHERE id = ?").run(genApiKey(), a.id);
}

// ---------- Provider auth failures (credential circuit breaker) ----------
// Two rejected logins with the same credentials and we stop trying. The state
// lives in the DB so a restart/redeploy does not reset the counter — that reset
// is what let a stale password get replayed until the provider locked us out.
export const AUTH_FAIL_LIMIT = Number(process.env.AUTH_FAIL_LIMIT || 2);

export function getAuthFailure(provider, ref) {
  return db.prepare("SELECT * FROM auth_failures WHERE id = ?").get(`${provider}:${ref}`) || null;
}

// Returns the updated row. A different fingerprint (credentials were changed)
// starts the count over at 1.
export function recordAuthFailure(provider, ref, fingerprint, message) {
  const id = `${provider}:${ref}`;
  const prev = getAuthFailure(provider, ref);
  const count = prev && prev.fingerprint === fingerprint ? prev.fail_count + 1 : 1;
  db.prepare(`INSERT INTO auth_failures (id, provider, ref, fingerprint, fail_count, last_error, last_failed_at)
    VALUES (?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint, fail_count=excluded.fail_count,
      last_error=excluded.last_error, last_failed_at=datetime('now')`)
    .run(id, provider, ref, fingerprint, count, String(message || "").slice(0, 500));
  return getAuthFailure(provider, ref);
}

// True once the limit is reached for these exact credentials.
export function isAuthBlocked(provider, ref, fingerprint) {
  const row = getAuthFailure(provider, ref);
  return Boolean(row && row.fingerprint === fingerprint && row.fail_count >= AUTH_FAIL_LIMIT);
}

export function clearAuthFailure(provider, ref) {
  db.prepare("DELETE FROM auth_failures WHERE id = ?").run(`${provider}:${ref}`);
}

export function listAuthFailures() {
  return db.prepare("SELECT * FROM auth_failures ORDER BY provider, ref").all();
}

// ---------- Alerts (the superadmin board's feed) ----------

// Ranked so a query can ask for "warning and worse" with one comparison, and
// so the board can sort by how much something matters rather than by name.
export const ALERT_SEVERITIES = ["critical", "urgent", "warning", "info"];
const SEVERITY_RANK = { critical: 0, urgent: 1, warning: 2, info: 3 };
export const alertSeverityRank = (severity) =>
  SEVERITY_RANK[severity] == null ? 9 : SEVERITY_RANK[severity];

// How long a dismissed or stale alert is kept. Long enough to look back over a
// weekend, short enough that the table does not grow without bound.
const ALERT_RETENTION_DAYS = 21;

// Clearing an alert used to mean nothing: the engines re-raise on their own
// cooldowns (9 min for extension alerts, 30 for HOS risks), so the board filled
// straight back up and "Clear all" looked broken. A cleared alert now stays
// cleared for this long.
//
// The match is deliberately narrow -- same account, same dedupe key, same
// severity AND the same wording. The HOS tags do not carry the tier
// (`hos-<driver>-<metric>` covers 60, 30 and 20 minutes alike), so matching on
// the key alone would let a cleared 60-minute warning silence the 20-minute
// one. A worsening clock changes severity and wording, so it still lands.
const DISMISS_SUPPRESS_HOURS = Number(process.env.ALERT_DISMISS_SUPPRESS_HOURS ?? 6);

// Was this exact alert cleared by hand recently? Telegram and push are not
// affected either way -- this decides whether a board row is written, not
// whether anyone is told.
function dismissedRecently({ accountId, dedupeKey, severity, title }) {
  if (!dedupeKey || !(DISMISS_SUPPRESS_HOURS > 0)) return false;
  const row = db.prepare(`SELECT 1 FROM alerts
    WHERE account_id = ? AND dedupe_key = ? AND severity = ? AND title = ?
      AND dismissed_at IS NOT NULL
      AND dismissed_at > datetime('now', ?)
    LIMIT 1`).get(
    String(accountId || ""), String(dedupeKey).slice(0, 200), severity,
    String(title || "").slice(0, 300), `-${DISMISS_SUPPRESS_HOURS} hours`,
  );
  return Boolean(row);
}

export function recordAlert({ accountId, kind, severity, title, body, dedupeKey, meta }) {
  const level = ALERT_SEVERITIES.includes(severity) ? severity : "info";
  if (dismissedRecently({ accountId, dedupeKey, severity: level, title })) return null;

  const row = db
    .prepare(`INSERT INTO alerts (account_id, kind, severity, title, body, dedupe_key, meta)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(
      String(accountId || ""),
      String(kind || "other"),
      level,
      String(title || "").slice(0, 300),
      String(body || "").slice(0, 2000),
      dedupeKey ? String(dedupeKey).slice(0, 200) : null,
      meta ? JSON.stringify(meta).slice(0, 4000) : null
    );
  return getAlert(row.lastInsertRowid);
}

// Has this exact alert ever been sent for this account?
//
// The in-process cooldowns the senders keep are a guard against alerting twice
// in one run; they are not a memory. They are empty after every deploy and
// every restart, so an alert meant to go out ONCE -- a driver took the wrong
// truck on this tour -- came back each time the service restarted, and again
// whenever the cooldown lapsed while the tour was still running. Every alert
// that is sent is recorded with the sender's own key, so the record is the
// memory, and it survives both.
export function alertSentBefore(accountId, dedupeKey) {
  if (!dedupeKey) return false;
  const row = db.prepare(`SELECT 1 FROM alerts
    WHERE account_id = ? AND dedupe_key = ? LIMIT 1`)
    .get(String(accountId || ""), String(dedupeKey).slice(0, 200));
  return Boolean(row);
}

export function getAlert(id) {
  const row = db.prepare("SELECT * FROM alerts WHERE id = ?").get(id);
  return row ? shapeAlert(row) : null;
}

function shapeAlert(row) {
  let meta = null;
  // A row written by an older build, or truncated at the 4000-char cap, must
  // not take the whole feed down with it.
  try { meta = row.meta ? JSON.parse(row.meta) : null; } catch (_) { meta = null; }
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    severity: row.severity,
    title: row.title,
    body: row.body || "",
    dedupeKey: row.dedupe_key || null,
    meta,
    createdAt: row.created_at,
    dismissedAt: row.dismissed_at || null,
    dismissedBy: row.dismissed_by || null,
  };
}

// The board's feed. `sinceId` is what the live poll uses: it asks only for what
// it has not seen, so a quiet minute costs one empty query.
export function listAlerts({
  accountIds = null, kinds = null, severities = null, excludeKinds = null,
  sinceId = null, includeDismissed = false, limit = 200,
} = {}) {
  const where = [];
  const args = [];
  if (!includeDismissed) where.push("dismissed_at IS NULL");
  if (sinceId) { where.push("id > ?"); args.push(Number(sinceId)); }
  const inClause = (col, values) => {
    const list = [...values].filter(Boolean);
    if (!list.length) return;
    where.push(`${col} IN (${list.map(() => "?").join(",")})`);
    args.push(...list);
  };
  if (accountIds) inClause("account_id", accountIds);
  if (kinds) inClause("kind", kinds);
  if (severities) inClause("severity", severities);
  if (excludeKinds) {
    const list = [...excludeKinds].filter(Boolean);
    if (list.length) {
      where.push(`kind NOT IN (${list.map(() => "?").join(",")})`);
      args.push(...list);
    }
  }

  const sql = `SELECT * FROM alerts${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
               ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...args, Math.min(Number(limit) || 200, 1000)).map(shapeAlert);
}

export function dismissAlert(id, userId) {
  return db
    .prepare("UPDATE alerts SET dismissed_at = datetime('now'), dismissed_by = ? WHERE id = ? AND dismissed_at IS NULL")
    .run(String(userId || ""), Number(id)).changes;
}

// Clear the board, or one account's part of it. Bounded by maxId so a dismiss
// never swallows an alert that arrived between the render and the click.
export function dismissAlerts({ accountId = null, maxId = null, userId } = {}) {
  const where = ["dismissed_at IS NULL"];
  const args = [String(userId || "")];
  if (accountId) { where.push("account_id = ?"); }
  if (maxId) { where.push("id <= ?"); }
  if (accountId) args.push(accountId);
  if (maxId) args.push(Number(maxId));
  return db
    .prepare(`UPDATE alerts SET dismissed_at = datetime('now'), dismissed_by = ? WHERE ${where.join(" AND ")}`)
    .run(...args).changes;
}

// Open alerts per account per severity, for the board's header tiles.
// Counts must agree with the feed, or a tile says 7 while 5 are listed and the
// missing two are unfindable. Same exclusion, same answer.
export function alertCounts(excludeKinds = null) {
  const list = (excludeKinds || []).filter(Boolean);
  const clause = list.length ? ` AND kind NOT IN (${list.map(() => "?").join(",")})` : "";
  return db
    .prepare(`SELECT account_id, severity, COUNT(*) AS n FROM alerts
              WHERE dismissed_at IS NULL${clause} GROUP BY account_id, severity`)
    .all(...list);
}

export function pruneAlerts() {
  return db
    .prepare(`DELETE FROM alerts WHERE created_at < datetime('now', ?)`)
    .run(`-${ALERT_RETENTION_DAYS} days`).changes;
}

// ---------- Driver slots (who works which slot, and when) ----------

const insertDriverShift = () => db.prepare(`INSERT INTO driver_shifts
  (block_id, account_id, driver, driver_key, operator_id, carrier, domicile, solo, tractor,
   shift_slot, weekday, start_date, start_time, origin)
  VALUES (@block_id,@account_id,@driver,@driver_key,@operator_id,@carrier,@domicile,@solo,@tractor,
   @shift_slot,@weekday,@start_date,@start_time,@origin)
  ON CONFLICT(block_id) DO UPDATE SET
   driver=excluded.driver, driver_key=excluded.driver_key, operator_id=excluded.operator_id,
   carrier=excluded.carrier, domicile=excluded.domicile, solo=excluded.solo, tractor=excluded.tractor,
   shift_slot=excluded.shift_slot, weekday=excluded.weekday, start_date=excluded.start_date,
   start_time=excluded.start_time, origin=excluded.origin`);

export function saveDriverShifts(rows) {
  const stmt = insertDriverShift();
  const run = db.transaction((items) => {
    for (const row of items) stmt.run(row);
  });
  run(rows);
  return rows.length;
}

// Only these two domiciles are run from here, so anything else in an export is
// another carrier's work and is kept out of the dashboard entirely.
export const DRIVER_SLOT_DOMICILES = ["MGE", "CLT"];

// Yard drivers open other people's tours, which lands them on dozens of slots
// they do not actually run. Listing them as a candidate for every slot is
// noise, so they are left out.
export const DRIVER_SLOT_EXCLUDED = ["kenno clark"];

const slotBaseWhere = () =>
  `account_id = ? AND domicile IN (${DRIVER_SLOT_DOMICILES.map(() => "?").join(",")})` +
  ` AND driver_key NOT IN (${DRIVER_SLOT_EXCLUDED.map(() => "?").join(",")})`;
const slotBaseArgs = (accountId) => [accountId, ...DRIVER_SLOT_DOMICILES, ...DRIVER_SLOT_EXCLUDED];

// Blocks start on the half hour, so that is the only shape a start filter takes.
export const SLOT_START_TIMES = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:30`);

const startMinutes = (value) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
// Clock distance in minutes, the short way round, so 23:30 is one hour from 00:30.
export function startDistance(a, b) {
  const x = startMinutes(a);
  const y = startMinutes(b);
  if (x === null || y === null) return null;
  const raw = Math.abs(x - y) % (24 * 60);
  return Math.min(raw, 24 * 60 - raw);
}

// The values the dashboard's filters offer, taken from what was actually imported.
export function driverSlotOptions(accountId) {
  const range = db
    .prepare(`SELECT MIN(start_date) AS first, MAX(start_date) AS last, COUNT(*) AS shifts
      FROM driver_shifts WHERE ${slotBaseWhere()}`)
    .get(...slotBaseArgs(accountId)) || {};
  const domiciles = db
    .prepare(`SELECT DISTINCT domicile AS v FROM driver_shifts WHERE ${slotBaseWhere()} ORDER BY v`)
    .all(...slotBaseArgs(accountId))
    .map((r) => r.v);
  const solos = db
    .prepare(`SELECT DISTINCT solo AS v FROM driver_shifts WHERE ${slotBaseWhere()} AND solo <> '' ORDER BY v`)
    .all(...slotBaseArgs(accountId))
    .map((r) => r.v);
  return {
    domiciles,
    solos,
    starts: SLOT_START_TIMES,
    first: range.first || null,
    last: range.last || null,
    shifts: range.shifts || 0,
  };
}

// Drivers who have worked the chosen slot, most often first. `weekday` is
// 0=Monday. Every filter is optional, so an empty filter answers "who works
// this slot at all".
//
// A start time matches anything within `startSpan` minutes of it either way
// (two hours by default), because a dispatcher filling 08:30 wants to see the
// 07:30 and 09:30 drivers too. The window is turned into a list of the exact
// times present in the data, which keeps the wrap around midnight correct.
export function driverSlotMatches(accountId, filters = {}) {
  // Conditions are kept as clause/args pairs so one can be dropped later
  // without the arguments falling out of step with the SQL.
  const parts = [{ sql: slotBaseWhere(), args: slotBaseArgs(accountId) }];
  const add = (sql, ...args) => parts.push({ sql, args });

  const hasWeekday = filters.weekday !== undefined && filters.weekday !== null && filters.weekday !== "";
  if (hasWeekday) add("weekday = ?", Number(filters.weekday));
  if (filters.domicile) add("domicile = ?", filters.domicile);
  if (filters.solo) add("solo = ?", filters.solo);
  if (filters.driver) add("driver_key LIKE ?", `%${String(filters.driver).toLowerCase()}%`);

  const span = filters.startSpan === undefined ? 120 : Number(filters.startSpan);
  if (filters.start) {
    const present = db
      .prepare(`SELECT DISTINCT start_time AS v FROM driver_shifts WHERE ${slotBaseWhere()} AND start_time <> ''`)
      .all(...slotBaseArgs(accountId))
      .map((r) => r.v);
    const within = present.filter((t) => {
      const d = startDistance(t, filters.start);
      return d !== null && d <= span;
    });
    if (!within.length) return [];
    add(`start_time IN (${within.map(() => "?").join(",")})`, ...within);
  }

  const build = (skipWeekday) => {
    const used = skipWeekday ? parts.filter((p) => p.sql !== "weekday = ?") : parts;
    return { clause: used.map((p) => p.sql).join(" AND "), args: used.flatMap((p) => p.args) };
  };
  const main = build(false);
  const query = (sql) => db.prepare(sql.replace("@where", main.clause)).all(...main.args);

  const drivers = query(`SELECT driver_key AS key, MAX(driver) AS driver, COUNT(*) AS shifts,
      MIN(start_date) AS firstWorked, MAX(start_date) AS lastWorked
    FROM driver_shifts WHERE @where
    GROUP BY driver_key ORDER BY shifts DESC, lastWorked DESC`);

  // One column per domicile, so CLT sits beside MGE.
  const byDomicile = query(`SELECT driver_key AS key, domicile, COUNT(*) AS shifts
    FROM driver_shifts WHERE @where GROUP BY driver_key, domicile`);
  const starts = query(`SELECT driver_key AS key, start_time AS start, COUNT(*) AS shifts
    FROM driver_shifts WHERE @where GROUP BY driver_key, start_time ORDER BY shifts DESC`);
  // Solo 1 and Solo 2 are counted separately rather than reduced to one label:
  // a good half of these drivers run both, so a single badge would be wrong.
  const bySolo = query(`SELECT driver_key AS key, solo, COUNT(*) AS shifts
    FROM driver_shifts WHERE @where GROUP BY driver_key, solo`);
  // Every weekday for these drivers, ignoring the weekday filter, so the whole
  // week shows next to the day being covered.
  const week = build(true);
  const byDay = db.prepare(`SELECT driver_key AS key, weekday, COUNT(*) AS shifts
    FROM driver_shifts WHERE ${week.clause} GROUP BY driver_key, weekday`).all(...week.args);

  const index = new Map(drivers.map((d) => [d.key, { ...d, domiciles: {}, solos: {}, days: {}, starts: [] }]));
  for (const r of byDomicile) if (index.has(r.key)) index.get(r.key).domiciles[r.domicile || "?"] = r.shifts;
  for (const r of bySolo) if (index.has(r.key) && r.solo) index.get(r.key).solos[r.solo] = r.shifts;
  for (const r of byDay) if (index.has(r.key)) index.get(r.key).days[r.weekday] = r.shifts;
  for (const r of starts) {
    const d = index.get(r.key);
    if (d && d.starts.length < 4) d.starts.push({ start: r.start, shifts: r.shifts });
  }
  // The driver's own usual start, and how far that sits from the time asked
  // for, so an exact match can be told apart from a two-hour neighbour.
  const rows = [...index.values()].map((d) => {
    const usualStart = d.starts.length ? d.starts[0].start : null;
    return {
      ...d,
      usualStart,
      offsetMinutes: filters.start && usualStart ? startDistance(usualStart, filters.start) : null,
      exactStart: filters.start && usualStart ? usualStart === filters.start : null,
    };
  });
  // Exact matches first when a time was asked for, then the most experienced.
  if (filters.start) {
    rows.sort((a, b) => (a.offsetMinutes ?? 9999) - (b.offsetMinutes ?? 9999) || b.shifts - a.shifts);
  }
  return rows;
}

// One driver's shifts, newest first, for the detail panel. Same domicile and
// exclusion rules as the list, so the history cannot show work the dashboard
// claims does not exist.
export function driverSlotHistory(accountId, driverKey, limit = 60) {
  return db
    .prepare(`SELECT start_date AS date, start_time AS start, weekday, domicile, solo, operator_id AS operator
      FROM driver_shifts
      WHERE ${slotBaseWhere()} AND driver_key = ?
      ORDER BY start_date DESC, start_time DESC
      LIMIT ?`)
    .all(...slotBaseArgs(accountId), String(driverKey || "").toLowerCase(), Number(limit) || 60);
}

// Shifts stored under the pre-fix key, which was "<operator id>|<date>" and
// filed every leg of an overnight block as its own shift on the wrong day.
// Current keys always carry "#<driver>", so anything without it is stale and
// cannot be corrected in place -- the rows it should have been are different
// rows. Cleared on import so the fixed data does not sit next to the bad.
export function clearLegacyDriverShifts(accountId) {
  return db
    .prepare("DELETE FROM driver_shifts WHERE account_id = ? AND block_id NOT LIKE '%#%'")
    .run(accountId).changes;
}

export function clearDriverShifts(accountId) {
  return db.prepare("DELETE FROM driver_shifts WHERE account_id = ?").run(accountId).changes;
}

export function getAccountByApiKey(key) {
  if (!key) return null;
  return db.prepare("SELECT * FROM accounts WHERE api_key = ?").get(key) || null;
}

export function regenerateApiKey(accountId) {
  const key = genApiKey();
  db.prepare("UPDATE accounts SET api_key = ? WHERE id = ?").run(key, accountId);
  return key;
}

// ---------- Accounts ----------
export function createAccount(input) {
  const id = input.id ? slugify(input.id) : slugify(input.name) || genId("acct");
  db.prepare(`INSERT INTO accounts
    (id, name, geotab_server, geotab_database, geotab_username, geotab_password_enc,
     netradyne_email, netradyne_password_enc, netradyne_poll_ms,
     telegram_bot_token_enc, telegram_chat_id, telegram_focus_chat_id,
     telegram_focus_bot_token_enc, api_key)
    VALUES (@id,@name,@geotab_server,@geotab_database,@geotab_username,@geotab_password_enc,
     @netradyne_email,@netradyne_password_enc,@netradyne_poll_ms,
     @telegram_bot_token_enc,@telegram_chat_id,@telegram_focus_chat_id,
     @telegram_focus_bot_token_enc,@api_key)`).run({
    id,
    api_key: genApiKey(),
    name: input.name,
    geotab_server: input.geotabServer || "my.geotab.com",
    geotab_database: input.geotabDatabase || null,
    geotab_username: input.geotabUsername || null,
    geotab_password_enc: encrypt(input.geotabPassword || ""),
    netradyne_email: input.netradyneEmail || null,
    netradyne_password_enc: encrypt(input.netradynePassword || ""),
    netradyne_poll_ms: Number(input.netradynePollMs) || 300000,
    telegram_bot_token_enc: input.telegramBotToken ? encrypt(input.telegramBotToken) : null,
    telegram_chat_id: input.telegramChatId || null,
    telegram_focus_chat_id: input.telegramFocusChatId || null,
    telegram_focus_bot_token_enc: input.telegramFocusBotToken ? encrypt(input.telegramFocusBotToken) : null,
  });
  return getAccount(id);
}

export function getAccount(id) {
  return db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) || null;
}

// Update selected fields; passwords are re-encrypted. Only provided keys change.
export function updateAccount(id, input) {
  const a = getAccount(id);
  if (!a) throw new Error(`Unknown account: ${id}`);
  const next = {
    name: input.name ?? a.name,
    geotab_server: input.geotabServer ?? a.geotab_server,
    geotab_database: input.geotabDatabase ?? a.geotab_database,
    geotab_username: input.geotabUsername ?? a.geotab_username,
    geotab_password_enc: input.geotabPassword != null ? encrypt(input.geotabPassword) : a.geotab_password_enc,
    netradyne_email: input.netradyneEmail ?? a.netradyne_email,
    netradyne_password_enc: input.netradynePassword != null ? encrypt(input.netradynePassword) : a.netradyne_password_enc,
    netradyne_poll_ms: input.netradynePollMs != null ? Number(input.netradynePollMs) : a.netradyne_poll_ms,
    telegram_bot_token_enc: input.telegramBotToken != null ? (input.telegramBotToken ? encrypt(input.telegramBotToken) : null) : a.telegram_bot_token_enc,
    telegram_chat_id: input.telegramChatId ?? a.telegram_chat_id,
    telegram_focus_chat_id: input.telegramFocusChatId ?? a.telegram_focus_chat_id,
    telegram_focus_bot_token_enc: input.telegramFocusBotToken != null
      ? (input.telegramFocusBotToken ? encrypt(input.telegramFocusBotToken) : null)
      : a.telegram_focus_bot_token_enc,
    id,
  };
  db.prepare(`UPDATE accounts SET name=@name, geotab_server=@geotab_server, geotab_database=@geotab_database,
    geotab_username=@geotab_username, geotab_password_enc=@geotab_password_enc,
    netradyne_email=@netradyne_email, netradyne_password_enc=@netradyne_password_enc,
    netradyne_poll_ms=@netradyne_poll_ms, telegram_bot_token_enc=@telegram_bot_token_enc,
    telegram_chat_id=@telegram_chat_id, telegram_focus_chat_id=@telegram_focus_chat_id,
    telegram_focus_bot_token_enc=@telegram_focus_bot_token_enc
    WHERE id=@id`).run(next);
  return getAccount(id);
}

export function listAccounts() {
  return db.prepare("SELECT * FROM accounts ORDER BY name").all();
}

// Delete an account and everything tied to it (users, their sessions, push subs).
export const deleteAccount = db.transaction((id) => {
  const acct = getAccount(id);
  if (!acct) throw new Error(`Unknown account: ${id}`);
  const users = db.prepare("SELECT id FROM users WHERE account_id = ?").all(id);
  for (const u of users) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(u.id);
  db.prepare("DELETE FROM push_subscriptions WHERE account_id = ?").run(id);
  for (const u of users) db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(u.id);
  db.prepare("DELETE FROM users WHERE account_id = ?").run(id);
  db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
  return { id, deletedUsers: users.length };
});

// Decrypted credentials for the pollers (never send to the client).
export function getAccountCredentials(id) {
  const a = getAccount(id);
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    geotab: {
      server: a.geotab_server,
      database: a.geotab_database,
      username: a.geotab_username,
      password: decrypt(a.geotab_password_enc),
    },
    netradyne: {
      email: a.netradyne_email,
      password: decrypt(a.netradyne_password_enc),
      pollMs: a.netradyne_poll_ms,
    },
    telegram: {
      botToken: a.telegram_bot_token_enc ? decrypt(a.telegram_bot_token_enc) : "",
      chatId: a.telegram_chat_id || "",
      focusChatId: a.telegram_focus_chat_id || "",
      focusBotToken: a.telegram_focus_bot_token_enc ? decrypt(a.telegram_focus_bot_token_enc) : "",
      focusExtra: readFocusExtra(a),
    },
  };
}

// ---------- Focus groups ----------

// A group is identified by its chat id. Telegram writes them as strings in some
// places and numbers in others, so everything here compares the string form.
const chatKey = (value) => String(value ?? "").trim();

function readFocusExtra(a) {
  if (!a || !a.telegram_focus_extra) return [];
  let parsed;
  try { parsed = JSON.parse(a.telegram_focus_extra); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((g) => g && chatKey(g.chatId))
    .map((g) => ({
      chatId: chatKey(g.chatId),
      label: String(g.label || ""),
      botToken: g.botTokenEnc ? decrypt(g.botTokenEnc) : "",
    }));
}

// Every focus group for an account, the first one first. The caller gets the
// bot to use with each, already resolved: the group's own, else the account's,
// else the one in the environment.
export function focusGroups(accountId) {
  const a = getAccount(accountId);
  if (!a) return [];
  const creds = getAccountCredentials(accountId);
  const accountBot = creds.telegram.botToken || process.env.TELEGRAM_BOT_TOKEN || "";
  const groups = [];
  if (creds.telegram.focusChatId) {
    groups.push({
      chatId: chatKey(creds.telegram.focusChatId),
      label: "",
      botToken: creds.telegram.focusBotToken || accountBot,
      ownBot: Boolean(creds.telegram.focusBotToken),
      primary: true,
    });
  }
  for (const g of creds.telegram.focusExtra) {
    // The same chat listed twice would be messaged twice.
    if (groups.some((x) => x.chatId === g.chatId)) continue;
    groups.push({
      chatId: g.chatId,
      label: g.label,
      botToken: g.botToken || accountBot,
      ownBot: Boolean(g.botToken),
      primary: false,
    });
  }
  return groups;
}

// Add a focus group. The first one an account gets goes in the original
// columns, so an account with one group looks exactly as it always did.
export function addFocusGroup(accountId, { chatId, botToken = "", label = "" } = {}) {
  const a = getAccount(accountId);
  if (!a) throw new Error(`Unknown account: ${accountId}`);
  const id = chatKey(chatId);
  if (!id) throw new Error("addFocusGroup needs a chatId");

  if (focusGroups(accountId).some((g) => g.chatId === id)) {
    return { added: false, reason: "already a focus group for this account" };
  }

  if (!a.telegram_focus_chat_id) {
    updateAccount(accountId, { telegramFocusChatId: id, telegramFocusBotToken: botToken || "" });
    return { added: true, primary: true };
  }

  const extra = readFocusExtra(a).map((g) => ({
    chatId: g.chatId, label: g.label, botTokenEnc: g.botToken ? encrypt(g.botToken) : null,
  }));
  extra.push({ chatId: id, label: String(label || ""), botTokenEnc: botToken ? encrypt(botToken) : null });
  db.prepare("UPDATE accounts SET telegram_focus_extra = ? WHERE id = ?").run(JSON.stringify(extra), accountId);
  return { added: true, primary: false };
}

// Remove one. Taking away the first promotes the next, so the account is never
// left with extras that nothing reads.
export function removeFocusGroup(accountId, chatId) {
  const a = getAccount(accountId);
  if (!a) throw new Error(`Unknown account: ${accountId}`);
  const id = chatKey(chatId);
  const extra = readFocusExtra(a);

  if (chatKey(a.telegram_focus_chat_id) === id) {
    const next = extra[0] || null;
    const rest = extra.slice(1).map((g) => ({
      chatId: g.chatId, label: g.label, botTokenEnc: g.botToken ? encrypt(g.botToken) : null,
    }));
    updateAccount(accountId, {
      telegramFocusChatId: next ? next.chatId : "",
      telegramFocusBotToken: next ? (next.botToken || "") : "",
    });
    db.prepare("UPDATE accounts SET telegram_focus_extra = ? WHERE id = ?")
      .run(rest.length ? JSON.stringify(rest) : null, accountId);
    return { removed: true, promoted: next ? next.chatId : null };
  }

  const kept = extra.filter((g) => g.chatId !== id);
  if (kept.length === extra.length) return { removed: false, reason: "not a focus group for this account" };
  db.prepare("UPDATE accounts SET telegram_focus_extra = ? WHERE id = ?")
    .run(kept.length ? JSON.stringify(kept.map((g) => ({
      chatId: g.chatId, label: g.label, botTokenEnc: g.botToken ? encrypt(g.botToken) : null,
    }))) : null, accountId);
  return { removed: true, promoted: null };
}

// Safe public shape (no secrets).
export function publicAccount(a) {
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    geotabServer: a.geotab_server,
    geotabDatabase: a.geotab_database,
    geotabUsername: a.geotab_username,      // non-secret identifier (email); password never exposed
    netradyneEmail: a.netradyne_email,      // non-secret identifier; password never exposed
    telegramChatId: a.telegram_chat_id,
    telegramFocusChatId: a.telegram_focus_chat_id,
    hasGeotab: Boolean(a.geotab_username && a.geotab_password_enc),
    hasNetradyne: Boolean(a.netradyne_email && a.netradyne_password_enc),
    hasTelegram: Boolean(a.telegram_chat_id),
    hasTelegramFocus: Boolean(a.telegram_focus_chat_id),
    hasTelegramFocusBot: Boolean(a.telegram_focus_bot_token_enc),
    telegramFocusGroupCount: (a.telegram_focus_chat_id ? 1 : 0) + readFocusExtra(a).length,
    // The account's own extension API key (shown to its owner/dispatchers to configure
    // the browser extension). It only ever accompanies the user's own account.
    apiKey: a.api_key || null,
  };
}

// ---------- Users ----------
export function createUser(input) {
  const id = genId("user");
  const hash = bcrypt.hashSync(String(input.password), 10);
  if (!ROLES.includes(input.role)) throw new Error(`Invalid role: ${input.role}`);
  db.prepare(`INSERT INTO users (id, account_id, email, name, role, password_hash)
    VALUES (?,?,?,?,?,?)`).run(
    id, input.accountId || null, String(input.email).toLowerCase(), input.name || "", input.role, hash
  );
  return getUserById(id);
}

export function getUserById(id) {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) || null;
}

export function getUserByEmail(email) {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(String(email).toLowerCase()) || null;
}

export function listUsers(accountId) {
  if (accountId) return db.prepare("SELECT * FROM users WHERE account_id = ? ORDER BY name").all(accountId);
  return db.prepare("SELECT * FROM users ORDER BY account_id, name").all();
}

export function verifyPassword(user, password) {
  if (!user) return false;
  return bcrypt.compareSync(String(password), user.password_hash);
}

export function changePassword(userId, newPassword) {
  const hash = bcrypt.hashSync(String(newPassword), 10);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, userId);
}

export function publicUser(u) {
  if (!u) return null;
  return { id: u.id, accountId: u.account_id, email: u.email, name: u.name, role: u.role };
}

// ---------- Sessions ----------
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)").run(token, userId, expires);
  return { token, expires };
}

export function getSessionUser(token) {
  if (!token) return null;
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > datetime('now')`).get(token);
  return row || null;
}

export function deleteSession(token) {
  if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

// ---------- Push subscriptions ----------
export function saveSubscription(userId, accountId, sub) {
  db.prepare(`INSERT INTO push_subscriptions (user_id, account_id, endpoint, sub_json)
    VALUES (?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, account_id=excluded.account_id, sub_json=excluded.sub_json`)
    .run(userId, accountId || null, sub.endpoint, JSON.stringify(sub));
}

export function deleteSubscriptionByEndpoint(endpoint) {
  db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
}

export function getSubscriptionsForAccount(accountId) {
  return db.prepare("SELECT * FROM push_subscriptions WHERE account_id = ?").all(accountId)
    .map((r) => JSON.parse(r.sub_json));
}

export function getSubscriptionsForUser(userId) {
  return db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ?").all(userId)
    .map((r) => JSON.parse(r.sub_json));
}

// Diagnostics: every subscription with its account + owning user's email.
export function listAllSubscriptions() {
  return db.prepare(
    `SELECT s.account_id AS accountId, s.endpoint AS endpoint, u.email AS email
     FROM push_subscriptions s LEFT JOIN users u ON u.id = s.user_id
     ORDER BY s.account_id`
  ).all();
}

// ---------- First-run bootstrap ----------
export function bootstrap() {
  const userCount = db.prepare("SELECT COUNT(*) c FROM users").get().c;
  if (userCount > 0) return { seeded: false };

  // 1. Platform superadmin from env.
  const email = process.env.SUPERADMIN_EMAIL;
  const password = process.env.SUPERADMIN_PASSWORD;
  if (email && password) {
    createUser({ accountId: null, email, name: process.env.SUPERADMIN_NAME || "Admin", role: "superadmin", password });
    console.log(`Seeded superadmin: ${email}`);
  } else {
    console.warn("No SUPERADMIN_EMAIL/PASSWORD set — no admin user created.");
  }

  // 2. Migrate accounts from env (supports multiple accounts: GEOTAB_ACCOUNT_1_*, GEOTAB_ACCOUNT_2_*, etc.)
  for (let i = 1; i <= 10; i++) {
    const prefix = `GEOTAB_ACCOUNT_${i}_`;
    const netradyneprefix = i === 1 ? "NETRADYNE_" : `NETRADYNE_${i}_`;

    if (process.env[`${prefix}DATABASE`] || process.env[`${netradyneprefix}EMAIL`]) {
      const acct = createAccount({
        name: process.env[`${prefix}NAME`] || `Account ${i}`,
        geotabServer: process.env[`${prefix}SERVER`],
        geotabDatabase: process.env[`${prefix}DATABASE`],
        geotabUsername: process.env[`${prefix}USERNAME`],
        geotabPassword: process.env[`${prefix}PASSWORD`],
        netradyneEmail: process.env[`${netradyneprefix}EMAIL`],
        netradynePassword: process.env[`${netradyneprefix}PASSWORD`],
        netradynePollMs: Number(process.env[`${netradyneprefix}POLL_INTERVAL_MS`]) || 300000,
      });
      console.log(`Migrated account from env: ${acct.name} (${acct.id})`);
    }
  }

  return { seeded: true };
}

// ---------- Recaps ----------
export function getRecaps(accountId = null) {
  if (accountId) {
    const rows = db.prepare("SELECT * FROM recaps WHERE client_id = ?").all(accountId);
    return rows.map(r => JSON.parse(r.payload));
  }
  const rows = db.prepare("SELECT * FROM recaps").all();
  return rows.map(r => JSON.parse(r.payload));
}

// ---------- Netradyne Recaps ----------
export function getNetradyneRecaps(accountId = null) {
  const rows = accountId
    ? db.prepare("SELECT * FROM netradyne_recaps WHERE client_id = ?").all(accountId)
    : db.prepare("SELECT * FROM netradyne_recaps").all();
  return rows.map(r => JSON.parse(r.payload));
}

export function getNetradyneRecapById(id) {
  const r = db.prepare("SELECT * FROM netradyne_recaps WHERE id = ?").get(id);
  return r ? { id: r.id, clientId: r.client_id, dailyDate: r.daily_date, ...JSON.parse(r.payload) } : null;
}

export function deleteNetradyneRecap(id) {
  return db.prepare("DELETE FROM netradyne_recaps WHERE id = ?").run(id).changes;
}

export function syncNetradyneRecaps(recapsArray) {
  const stmt = db.prepare(`
    INSERT INTO netradyne_recaps (id, client_id, daily_date, payload, updated_at)
    VALUES (@id, @client_id, @daily_date, @payload, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      client_id = excluded.client_id,
      daily_date = excluded.daily_date,
      payload = excluded.payload,
      updated_at = datetime('now')
  `);
  const tx = db.transaction((recs) => {
    for (const r of recs) {
      if (!r.id || !r.clientId || !r.dailyDate) continue;
      stmt.run({ id: r.id, client_id: r.clientId, daily_date: r.dailyDate, payload: JSON.stringify(r) });
    }
  });
  tx(recapsArray);
}

// ---------- Drivers (roster with photos) ----------
function rowToDriver(r) {
  // The `photo` column holds a JSON array of data-URLs (legacy rows may hold a
  // single bare string). Normalize to a `photos` array + a `photo` cover.
  let photos = [];
  if (r.photo) {
    try {
      const p = JSON.parse(r.photo);
      if (Array.isArray(p)) photos = p.filter(Boolean);
      else if (typeof p === "string" && p) photos = [p];
    } catch (_) {
      photos = [r.photo];
    }
  }
  return { id: r.id, accountId: r.account_id, name: r.name || "", netradyneId: r.netradyne_id || "", photos, photo: photos[0] || "", updatedAt: r.updated_at };
}
export function listDrivers(accountId = null) {
  const rows = accountId
    ? db.prepare("SELECT * FROM drivers WHERE account_id = ? ORDER BY name COLLATE NOCASE").all(accountId)
    : db.prepare("SELECT * FROM drivers ORDER BY name COLLATE NOCASE").all();
  return rows.map(rowToDriver);
}
export function getDriverById(id) {
  const r = db.prepare("SELECT * FROM drivers WHERE id = ?").get(id);
  return r ? rowToDriver(r) : null;
}
export function upsertDriver(d) {
  db.prepare(`
    INSERT INTO drivers (id, account_id, name, netradyne_id, photo, updated_at)
    VALUES (@id, @account_id, @name, @netradyne_id, @photo, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      account_id = excluded.account_id, name = excluded.name,
      netradyne_id = excluded.netradyne_id, photo = excluded.photo, updated_at = datetime('now')
  `).run({
    id: d.id, account_id: d.accountId, name: d.name || "", netradyne_id: d.netradyneId || "",
    photo: JSON.stringify(Array.isArray(d.photos) ? d.photos.filter(Boolean) : (d.photo ? [d.photo] : [])),
  });
  return getDriverById(d.id);
}
export function deleteDriver(id) {
  return db.prepare("DELETE FROM drivers WHERE id = ?").run(id).changes;
}

// ---------- Disputes (Dispute Tracker: on-time & acceptance) ----------
export function getDisputes(accountId = null) {
  const rows = accountId
    ? db.prepare("SELECT * FROM disputes WHERE client_id = ?").all(accountId)
    : db.prepare("SELECT * FROM disputes").all();
  return rows.map(r => JSON.parse(r.payload));
}

export function getDisputeById(id) {
  const r = db.prepare("SELECT * FROM disputes WHERE id = ?").get(id);
  return r ? { id: r.id, clientId: r.client_id, dailyDate: r.daily_date, ...JSON.parse(r.payload) } : null;
}

export function deleteDispute(id) {
  return db.prepare("DELETE FROM disputes WHERE id = ?").run(id).changes;
}

export function syncDisputes(disputesArray) {
  const stmt = db.prepare(`
    INSERT INTO disputes (id, client_id, daily_date, payload, updated_at)
    VALUES (@id, @client_id, @daily_date, @payload, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      client_id = excluded.client_id,
      daily_date = excluded.daily_date,
      payload = excluded.payload,
      updated_at = datetime('now')
  `);
  const tx = db.transaction((recs) => {
    for (const r of recs) {
      if (!r.id || !r.clientId || !r.dailyDate) continue;
      stmt.run({ id: r.id, client_id: r.clientId, daily_date: r.dailyDate, payload: JSON.stringify(r) });
    }
  });
  tx(disputesArray);
}

// ---------- Down trucks (Truck Tracker) ----------
function rowToDownTruck(r) {
  return {
    id: r.id, accountId: r.account_id, truckNumber: r.truck_number || "",
    issue: r.issue || "", woNumber: r.wo_number || "", downDate: r.down_date || "",
    status: r.status || "Down", updatedAt: r.updated_at,
    vehicleType: r.vehicle_type || "", ownership: r.ownership || "", make: r.make || "",
    body: r.body || "", fuel: r.fuel || "", owner: r.owner || "",
    license: r.license || "", vin: r.vin || "",
  };
}

export function listDownTrucks(accountId = null) {
  const rows = accountId
    ? db.prepare("SELECT * FROM down_trucks WHERE account_id = ? ORDER BY down_date DESC, created_at DESC").all(accountId)
    : db.prepare("SELECT * FROM down_trucks ORDER BY down_date DESC, created_at DESC").all();
  return rows.map(rowToDownTruck);
}

export function getDownTruckById(id) {
  const r = db.prepare("SELECT * FROM down_trucks WHERE id = ?").get(id);
  return r ? rowToDownTruck(r) : null;
}

export function upsertDownTruck(t) {
  db.prepare(`
    INSERT INTO down_trucks (id, account_id, truck_number, issue, wo_number, down_date, status,
      vehicle_type, ownership, make, body, fuel, owner, license, vin, updated_at)
    VALUES (@id, @account_id, @truck_number, @issue, @wo_number, @down_date, @status,
      @vehicle_type, @ownership, @make, @body, @fuel, @owner, @license, @vin, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      account_id = excluded.account_id, truck_number = excluded.truck_number,
      issue = excluded.issue, wo_number = excluded.wo_number, down_date = excluded.down_date,
      status = excluded.status, vehicle_type = excluded.vehicle_type, ownership = excluded.ownership,
      make = excluded.make, body = excluded.body, fuel = excluded.fuel, owner = excluded.owner,
      license = excluded.license, vin = excluded.vin, updated_at = datetime('now')
  `).run({
    id: t.id, account_id: t.accountId, truck_number: t.truckNumber || "",
    issue: t.issue || "", wo_number: t.woNumber || "", down_date: t.downDate || "",
    status: t.status || "Active",
    vehicle_type: t.vehicleType || "", ownership: t.ownership || "", make: t.make || "",
    body: t.body || "", fuel: t.fuel || "", owner: t.owner || "",
    license: t.license || "", vin: t.vin || "",
  });
  return getDownTruckById(t.id);
}

export function deleteDownTruck(id) {
  return db.prepare("DELETE FROM down_trucks WHERE id = ?").run(id).changes;
}

// Read-only snapshot of what's actually stored (for the admin DB overview page).
export function getDbOverview() {
  const count = (t) => {
    try { return db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch (_) { return null; }
  };
  return {
    dbPath: DB_PATH,
    tables: {
      accounts: count("accounts"),
      users: count("users"),
      sessions: count("sessions"),
      push_subscriptions: count("push_subscriptions"),
      recaps: count("recaps"),
      down_trucks: count("down_trucks"),
    },
    accounts: listAccounts().map((a) => ({ id: a.id, name: a.name })),
    recapsByDay: db.prepare(
      "SELECT daily_date AS date, client_id AS account, COUNT(*) AS rows FROM recaps GROUP BY daily_date, client_id ORDER BY daily_date DESC LIMIT 30"
    ).all(),
    downTrucksByAccount: db.prepare(
      "SELECT account_id AS account, COUNT(*) AS rows FROM down_trucks GROUP BY account_id"
    ).all(),
  };
}

export function getRecapById(id) {
  const r = db.prepare("SELECT * FROM recaps WHERE id = ?").get(id);
  return r ? { id: r.id, clientId: r.client_id, dailyDate: r.daily_date, ...JSON.parse(r.payload) } : null;
}

export function deleteRecap(id) {
  return db.prepare("DELETE FROM recaps WHERE id = ?").run(id).changes;
}

export function syncRecaps(recapsArray) {
  const stmt = db.prepare(`
    INSERT INTO recaps (id, client_id, daily_date, payload, updated_at)
    VALUES (@id, @client_id, @daily_date, @payload, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      client_id = excluded.client_id,
      daily_date = excluded.daily_date,
      payload = excluded.payload,
      updated_at = datetime('now')
  `);

  const tx = db.transaction((recs) => {
    for (const r of recs) {
      if (!r.id || !r.clientId || !r.dailyDate) continue;
      stmt.run({
        id: r.id,
        client_id: r.clientId,
        daily_date: r.dailyDate,
        payload: JSON.stringify(r)
      });
    }
  });

  tx(recapsArray);
}


// ---------- Truck assignment (which truck covers which block) ----------
//
// Three small tables behind the Truck Assignment board:
//
//   assign_blocks        the blocks from the Relay upload, with their real
//                        spans. Stored rather than re-parsed because a block
//                        that started yesterday still holds a truck today, so
//                        the board needs more than the file just uploaded.
//   truck_assignments    the dispatcher's decisions. Separate from the blocks
//                        so re-uploading a corrected export never wipes a
//                        morning's work.
//   driver_restrictions  "only CNG, no Volvo" — office knowledge that is not
//                        in any export and has to be re-applied every day.
db.exec(`
CREATE TABLE IF NOT EXISTS assign_blocks (
  block_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  driver_label TEXT,
  drivers TEXT,                 -- JSON array
  operator_id TEXT,
  carrier TEXT,
  domicile TEXT,
  solo TEXT,
  tractor_slot TEXT,
  relay_tractor TEXT,
  route TEXT,
  start_at TEXT NOT NULL,       -- "YYYY-MM-DDTHH:MM", facility local
  end_at TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT,
  minutes INTEGER,
  span_days INTEGER DEFAULT 0,
  stops TEXT,                   -- JSON array
  imported_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_assign_blocks_day ON assign_blocks (account_id, start_date);
CREATE INDEX IF NOT EXISTS idx_assign_blocks_span ON assign_blocks (account_id, end_at);

CREATE TABLE IF NOT EXISTS truck_assignments (
  account_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  truck TEXT,
  locked INTEGER DEFAULT 0,     -- "DO NOT SWAP": the suggester leaves it alone
  note TEXT,
  updated_at TEXT DEFAULT (datetime('now')),
  updated_by TEXT,
  PRIMARY KEY (account_id, block_id)
);

CREATE TABLE IF NOT EXISTS driver_restrictions (
  account_id TEXT NOT NULL,
  driver_key TEXT NOT NULL,
  driver TEXT,
  rule TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_driver_restrictions_key
  ON driver_restrictions (account_id, driver_key);

-- Drivers whose HOS alerts nobody wants to see. Stored per account and matched
-- by name (not by Geotab id), because the same person comes back with a new
-- driver record after a re-hire or an ELD swap and the mute should survive it.
CREATE TABLE IF NOT EXISTS muted_drivers (
  account_id TEXT NOT NULL,
  driver_key TEXT NOT NULL,
  driver TEXT NOT NULL,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_muted_drivers_key
  ON muted_drivers (account_id, driver_key);
`);

// The office sheet groups trucks by what they are and notes a home yard; the
// Truck Tracker roster is the same list, so it gains those two fields rather
// than the portal keeping two rosters that can disagree.
for (const col of ["category", "domicile", "notes"]) {
  addColumnIfMissing("down_trucks", col, "TEXT");
}

const assignBlockInsert = () => db.prepare(`
  INSERT INTO assign_blocks (
    block_id, account_id, driver_label, drivers, operator_id, carrier, domicile,
    solo, tractor_slot, relay_tractor, route, start_at, end_at, start_date,
    end_date, minutes, span_days, stops, imported_at
  ) VALUES (
    @block_id, @account_id, @driver_label, @drivers, @operator_id, @carrier, @domicile,
    @solo, @tractor_slot, @relay_tractor, @route, @start_at, @end_at, @start_date,
    @end_date, @minutes, @span_days, @stops, datetime('now')
  )
  ON CONFLICT(block_id) DO UPDATE SET
    account_id = excluded.account_id,
    driver_label = excluded.driver_label,
    drivers = excluded.drivers,
    operator_id = excluded.operator_id,
    carrier = excluded.carrier,
    domicile = excluded.domicile,
    solo = excluded.solo,
    tractor_slot = excluded.tractor_slot,
    relay_tractor = excluded.relay_tractor,
    route = excluded.route,
    start_at = excluded.start_at,
    end_at = excluded.end_at,
    start_date = excluded.start_date,
    end_date = excluded.end_date,
    minutes = excluded.minutes,
    span_days = excluded.span_days,
    stops = excluded.stops,
    imported_at = datetime('now')
`);

// A re-upload UPDATES a block rather than inserting a second one, so a
// corrected export fixes the times in place and the truck already assigned to
// that block stays assigned.
export function saveAssignBlocks(accountId, blocks) {
  const stmt = assignBlockInsert();
  const run = db.transaction((items) => {
    for (const b of items) {
      stmt.run({
        block_id: b.blockId,
        account_id: accountId,
        driver_label: b.driverLabel || "",
        drivers: JSON.stringify(b.drivers || []),
        operator_id: b.operatorId || "",
        carrier: b.carrier || "",
        domicile: b.domicile || "",
        solo: b.solo || "",
        tractor_slot: b.tractorSlot || "",
        relay_tractor: b.relayTractor || "",
        route: b.route || "",
        start_at: b.startAt,
        end_at: b.endAt,
        start_date: b.startDate,
        end_date: b.endDate || "",
        minutes: b.minutes == null ? null : b.minutes,
        span_days: b.spanDays || 0,
        stops: JSON.stringify(b.stops || []),
      });
    }
  });
  run(blocks);
  return blocks.length;
}

const hydrateBlock = (row) => {
  const parse = (value, fallback) => {
    try { return JSON.parse(value); } catch { return fallback; }
  };
  const minutes = row.minutes == null ? null : Number(row.minutes);
  return {
    blockId: row.block_id,
    accountId: row.account_id,
    driverLabel: row.driver_label || "NO DRIVER",
    drivers: parse(row.drivers, []),
    operatorId: row.operator_id || "",
    carrier: row.carrier || "",
    domicile: row.domicile || "",
    solo: row.solo || "",
    tractorSlot: row.tractor_slot || "",
    relayTractor: row.relay_tractor || "",
    route: row.route || "",
    startAt: row.start_at,
    endAt: row.end_at,
    startDate: row.start_date,
    endDate: row.end_date || "",
    startTime: String(row.start_at || "").slice(11, 16),
    endTime: String(row.end_at || "").slice(11, 16),
    minutes,
    spanDays: Number(row.span_days || 0),
    stops: parse(row.stops, []),
  };
}

// Every block the board may need for a given day: the day's own, anything
// still running when the day starts, and anything that starts later and could
// clash with a truck handed out today. In practice that is a few days either
// side, which is cheap, and it is what makes the overlap check whole.
export function assignBlocksAround(accountId, day, { daysBefore = 4, daysAfter = 4 } = {}) {
  const shift = (iso, n) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return iso;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n))
      .toISOString().slice(0, 10);
  };
  const rows = db.prepare(`
    SELECT * FROM assign_blocks
     WHERE account_id = ?
       AND start_date >= ?
       AND start_date <= ?
     ORDER BY start_at, block_id
  `).all(accountId, shift(day, -daysBefore), shift(day, daysAfter));
  return rows.map(hydrateBlock);
}

// Which days have blocks, for the day picker. Chronological, because the
// picker is a run of consecutive dates and reading it backwards is confusing.
export function assignBlockDays(accountId) {
  return db.prepare(`
    SELECT start_date AS day, COUNT(*) AS blocks
      FROM assign_blocks WHERE account_id = ?
     GROUP BY start_date ORDER BY start_date ASC
  `).all(accountId);
}

export function getTruckAssignments(accountId) {
  const rows = db.prepare(
    "SELECT block_id, truck, locked, note FROM truck_assignments WHERE account_id = ?",
  ).all(accountId);
  const assignments = {};
  const locked = {};
  const notes = {};
  for (const row of rows) {
    if (row.truck) assignments[row.block_id] = row.truck;
    if (row.locked) locked[row.block_id] = 1;
    if (row.note) notes[row.block_id] = row.note;
  }
  return { assignments, locked, notes };
}

// Clearing a truck deletes the row rather than storing an empty string, so
// "unassigned" has one representation instead of two.
export function setTruckAssignment(accountId, blockId, truck, { locked, note, by } = {}) {
  const value = String(truck || "").trim();
  if (!value && locked == null && note == null) {
    db.prepare("DELETE FROM truck_assignments WHERE account_id = ? AND block_id = ?")
      .run(accountId, blockId);
    return { blockId, truck: "" };
  }
  db.prepare(`
    INSERT INTO truck_assignments (account_id, block_id, truck, locked, note, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(account_id, block_id) DO UPDATE SET
      truck = excluded.truck,
      locked = COALESCE(excluded.locked, truck_assignments.locked),
      note = COALESCE(excluded.note, truck_assignments.note),
      updated_at = datetime('now'),
      updated_by = excluded.updated_by
  `).run(accountId, blockId, value, locked == null ? null : (locked ? 1 : 0), note == null ? null : String(note), by || null);
  return { blockId, truck: value };
}

export function setTruckAssignments(accountId, picks, by) {
  const tx = db.transaction((entries) => {
    for (const [blockId, truck] of entries) setTruckAssignment(accountId, blockId, truck, { by });
  });
  const entries = Object.entries(picks || {});
  tx(entries);
  return entries.length;
}

// Only the day's own blocks, so "clear the day" cannot wipe tomorrow's work.
export function clearTruckAssignmentsForDay(accountId, day) {
  return db.prepare(`
    DELETE FROM truck_assignments
     WHERE account_id = ?
       AND block_id IN (SELECT block_id FROM assign_blocks WHERE account_id = ? AND start_date = ?)
  `).run(accountId, accountId, day).changes;
}

export function getDriverRestrictions(accountId) {
  const rows = db.prepare(
    "SELECT driver_key, driver, rule FROM driver_restrictions WHERE account_id = ?",
  ).all(accountId);
  const map = {};
  const list = [];
  for (const row of rows) {
    if (row.rule) map[row.driver_key] = row.rule;
    list.push({ driverKey: row.driver_key, driver: row.driver || row.driver_key, rule: row.rule || "" });
  }
  list.sort((a, b) => a.driver.localeCompare(b.driver));
  return { map, list };
}

export function setDriverRestriction(accountId, driver, rule) {
  const name = String(driver || "").replace(/\s+/g, " ").trim();
  if (!name) return 0;
  const key = name.toLowerCase();
  const text = String(rule || "").trim();
  if (!text) {
    return db.prepare("DELETE FROM driver_restrictions WHERE account_id = ? AND driver_key = ?")
      .run(accountId, key).changes;
  }
  db.prepare(`
    INSERT INTO driver_restrictions (account_id, driver_key, driver, rule, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(account_id, driver_key) DO UPDATE SET
      driver = excluded.driver, rule = excluded.rule, updated_at = datetime('now')
  `).run(accountId, key, name, text);
  return 1;
}

// ---------- Telegram pause (this account's groups go quiet) ----------
//
// For when the portal is saying something wrong and the group is being paged
// about it. Push and the alert board are untouched: the alerts still land
// where they can be reviewed, they just stop interrupting people. Nothing is
// queued -- a paused account's messages are dropped, not held and dumped on
// resume.
export function telegramPause(accountId) {
  const row = db.prepare(
    "SELECT telegram_paused_at AS since, telegram_pause_reason AS reason FROM accounts WHERE id = ?",
  ).get(accountId);
  if (!row || !row.since) return { paused: false, since: null, reason: "" };
  return { paused: true, since: row.since, reason: row.reason || "" };
}

export function pauseTelegram(accountId, reason = "") {
  return db.prepare(`UPDATE accounts
    SET telegram_paused_at = datetime('now'), telegram_pause_reason = ?
    WHERE id = ?`).run(String(reason || "").trim() || null, accountId).changes;
}

export function resumeTelegram(accountId) {
  return db.prepare(
    "UPDATE accounts SET telegram_paused_at = NULL, telegram_pause_reason = NULL WHERE id = ?",
  ).run(accountId).changes;
}

// ---------- Muted drivers (no HOS alerts for this person) ----------
//
// Matching is by name through namesMatch, not by a raw string compare: Geotab
// writes "ROMETRICK QUINTARD CAMP", Relay writes "Camp, Rometrick", and a mute
// that only covered one spelling would leak alerts through the other. A single
// token ("rome") is deliberately refused by namesMatch, so a mute has to name
// the driver well enough to be unambiguous.
export function mutedDrivers(accountId) {
  return db.prepare(
    "SELECT driver, driver_key, note, created_at FROM muted_drivers WHERE account_id = ? ORDER BY driver",
  ).all(accountId).map((row) => ({
    driver: row.driver,
    driverKey: row.driver_key,
    note: row.note || "",
    createdAt: row.created_at,
  }));
}

export function muteDriver(accountId, driver, note = "") {
  const name = String(driver || "").replace(/\s+/g, " ").trim();
  if (!name) return null;
  const key = name.toLowerCase();
  db.prepare(`
    INSERT INTO muted_drivers (account_id, driver_key, driver, note, created_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(account_id, driver_key) DO UPDATE SET
      driver = excluded.driver, note = excluded.note
  `).run(accountId, key, name, String(note || "").trim() || null);
  return { driver: name, driverKey: key };
}

export function unmuteDriver(accountId, driver) {
  const key = String(driver || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!key) return 0;
  // Exact key first; otherwise drop whichever stored name refers to this person.
  const exact = db.prepare("DELETE FROM muted_drivers WHERE account_id = ? AND driver_key = ?")
    .run(accountId, key).changes;
  if (exact) return exact;
  let dropped = 0;
  for (const row of mutedDrivers(accountId)) {
    if (namesMatch(row.driver, key)) {
      dropped += db.prepare("DELETE FROM muted_drivers WHERE account_id = ? AND driver_key = ?")
        .run(accountId, row.driverKey).changes;
    }
  }
  return dropped;
}

// True when this driver's HOS alerts should be dropped. Never throws: a broken
// mute table must not be able to stop the engine from alerting on everyone else.
export function isDriverMuted(accountId, driverName) {
  const name = String(driverName || "").trim();
  if (!name) return false;
  try {
    const rows = mutedDrivers(accountId);
    if (!rows.length) return false;
    const key = name.replace(/\s+/g, " ").toLowerCase();
    return rows.some((row) => row.driverKey === key || namesMatch(row.driver, name));
  } catch {
    return false;
  }
}

// The roster, as the assignment engine wants it. The Truck Tracker's own
// Available/Unavailable wording is left alone in the table and translated by
// the engine, so nothing already entered has to be re-typed.
export function truckRoster(accountId) {
  return db.prepare(`
    SELECT truck_number, status, category, domicile, notes, issue, make, fuel, body, vehicle_type
      FROM down_trucks WHERE account_id = ?
     ORDER BY truck_number
  `).all(accountId).map((row) => ({
    number: String(row.truck_number || "").trim(),
    status: row.status || "",
    category: row.category || "",
    domicile: row.domicile || "",
    notes: row.notes || row.issue || "",
    make: row.make || "",
    fuel: row.fuel || "",
    body: row.body || "",
    vehicle_type: row.vehicle_type || "",
  })).filter((t) => t.number);
}

// Pasting the office pool. Trucks already on the roster are UPDATED, so a
// paste refreshes statuses instead of creating a second row for every truck.
export function upsertTrucks(accountId, trucks) {
  const find = db.prepare(
    "SELECT id FROM down_trucks WHERE account_id = ? AND UPPER(REPLACE(truck_number,' ','')) = ?",
  );
  const update = db.prepare(`
    UPDATE down_trucks SET status = ?, category = ?, domicile = ?,
      notes = COALESCE(NULLIF(?, ''), notes), updated_at = datetime('now')
     WHERE id = ?
  `);
  const insert = db.prepare(`
    INSERT INTO down_trucks (id, account_id, truck_number, status, category, domicile, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  let added = 0;
  let updated = 0;
  const tx = db.transaction((items) => {
    for (const t of items) {
      const number = String(t.number || "").trim();
      if (!number) continue;
      const key = number.toUpperCase().replace(/\s+/g, "");
      const existing = find.get(accountId, key);
      if (existing) {
        update.run(t.status || "", t.category || "", t.domicile || "", t.notes || "", existing.id);
        updated += 1;
      } else {
        insert.run(genId("truck"), accountId, number, t.status || "", t.category || "", t.domicile || "", t.notes || "");
        added += 1;
      }
    }
  });
  tx(trucks || []);
  return { added, updated };
}
