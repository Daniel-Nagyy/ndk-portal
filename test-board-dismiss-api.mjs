// Run with:  node test-board-dismiss-api.mjs
//
// The exact round trip the NDK-Board-ViewOnly extension makes when you press
// "Clear all": GET /api/board/feed with an account API key, then one POST to
// /api/board/dismiss per card, then GET the feed again.
//
// The complaint was that the button did nothing and the alerts came back. This
// proves the server end: the dismiss sticks, the feed stops serving the row,
// and the engines cannot re-raise it straight afterwards.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const dbFile = path.join(os.tmpdir(), `ndk-dismiss-api-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };

const PORT = 4900 + (process.pid % 300);

// Seed in a child process: db.mjs holds its connection for the process
// lifetime, and the server needs the file to itself.
const seed = spawn(process.execPath, ["-e", `
  const { createAccount, recordAlert } = await import("./db.mjs");
  const a = createAccount({ name: "Board Co", slug: "board-co" });
  const id = a.id || a;
  for (const n of [1, 2, 3]) {
    recordAlert({
      accountId: id, kind: "hos-risk", severity: "warning",
      title: "HOS Warning - Driver " + n, body: "Break: 0:45 left.",
      dedupeKey: "hos-d" + n + "-break",
    });
  }
  const { db } = await import("./db.mjs");
  console.log(JSON.stringify({ id, key: db.prepare("SELECT api_key FROM accounts WHERE id = ?").get(id).api_key }));
`, "--input-type=module"], { env: { ...process.env, DB_PATH: dbFile }, stdio: ["ignore", "pipe", "pipe"] });

let seedOut = "";
seed.stdout.on("data", (d) => { seedOut += d; });
seed.stderr.on("data", (d) => { seedOut += d; });
await new Promise((r) => seed.on("close", r));

let account;
try {
  account = JSON.parse(seedOut.trim().split("\n").filter(Boolean).pop());
} catch {
  console.log("FAIL  could not seed the database");
  console.log(seedOut);
  process.exit(1);
}
ok("the account has an API key", Boolean(account.key));

const child = spawn(process.execPath, ["server.mjs"], {
  env: {
    ...process.env, PORT: String(PORT), DB_PATH: dbFile, NODE_ENV: "test",
    USE_HTTP: "1", YARD_SNAPSHOT_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d; });
child.stderr.on("data", (d) => { serverLog += d; });

const base = `http://127.0.0.1:${PORT}`;
const KEY = { "X-API-Key": account.key, "Content-Type": "application/json" };

const ready = async () => {
  for (let i = 0; i < 80; i += 1) {
    try { await fetch(`${base}/index.html`); return true; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  return false;
};

const finish = () => {
  child.kill();
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* Windows holds the handle briefly */ }
  }
  console.log(failed ? `\n${failed} failing` : "\nall passing");
  process.exit(failed ? 1 : 0);
};

if (!await ready()) {
  console.log("FAIL  server never came up");
  console.log(serverLog);
  finish();
}

const feed = async () => {
  const res = await fetch(`${base}/api/board/feed?limit=200`, { headers: KEY });
  return await res.json();
};

const before = await feed();
ok("the feed answers an account key", before.success === true);
ok("all three alerts are on the board", (before.alerts || []).length === 3);

// This is clearAll(): one POST per visible card, exactly as board.js does it.
let cleared = 0;
const refused = [];
for (const alert of before.alerts) {
  const res = await fetch(`${base}/api/board/dismiss`, {
    method: "POST", headers: KEY, body: JSON.stringify({ id: alert.id }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) cleared += 1;
  else refused.push(`${res.status} ${data.error || ""}`);
}
if (refused.length) console.log(`        refused: ${refused.join(" | ")}`);
ok("every dismiss was accepted", refused.length === 0);
ok("all three were cleared", cleared === 3);

const after = await feed();
ok("the board is empty afterwards", (after.alerts || []).length === 0);
ok("and the tiles agree", Object.keys(after.counts || {}).length === 0);

// The part that made the button look broken: the engines re-raise the same
// alert on their own cooldown, and it used to come straight back.
const reraise = spawn(process.execPath, ["-e", `
  const { recordAlert, listAlerts } = await import("./db.mjs");
  const again = recordAlert({
    accountId: ${JSON.stringify(account.id)}, kind: "hos-risk", severity: "warning",
    title: "HOS Warning - Driver 1", body: "Break: 0:45 left.",
    dedupeKey: "hos-d1-break",
  });
  console.log(JSON.stringify({ reRaised: again !== null, open: listAlerts({ accountIds: [${JSON.stringify(account.id)}] }).length }));
`, "--input-type=module"], { env: { ...process.env, DB_PATH: dbFile }, stdio: ["ignore", "pipe", "pipe"] });
let reOut = "";
reraise.stdout.on("data", (d) => { reOut += d; });
reraise.stderr.on("data", (d) => { reOut += d; });
await new Promise((r) => reraise.on("close", r));

let re = {};
try { re = JSON.parse(reOut.trim().split("\n").filter(Boolean).pop()); } catch { /* reported below */ }
ok("the engine's re-raise is suppressed", re.reRaised === false);
ok("so the board stays clear", re.open === 0);

const stillEmpty = await feed();
ok("the extension's next poll sees nothing", (stillEmpty.alerts || []).length === 0);

// A wrong key must not be able to clear another company's alert.
const wrong = await fetch(`${base}/api/board/dismiss`, {
  method: "POST",
  headers: { "X-API-Key": "ndk_not_a_real_key", "Content-Type": "application/json" },
  body: JSON.stringify({ id: 1 }),
});
ok("a bad key is refused", wrong.status === 401);

finish();
