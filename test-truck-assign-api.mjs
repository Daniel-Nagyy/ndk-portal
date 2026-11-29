// Run with:  node test-truck-assign-api.mjs
//
// The Truck Assignment endpoints over real HTTP, with a real session cookie.
// This is the layer the browser talks to, so what is checked here is the
// contract: who may call it, what one account can see of another's, and that
// a plan saved through the API still reads back conflict-free.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const dbFile = path.join(os.tmpdir(), `ndk-ta-api-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbFile;

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

// --- seed two accounts and a dispatcher in each, before the server starts
const db = await import("./db.mjs");
const mk = (name) => {
  const account = db.createAccount({ name, slug: name.toLowerCase().replace(/\s+/g, "-") });
  const user = db.createUser({
    accountId: account.id, email: `${account.id}@example.test`,
    name: "Dispatcher", role: "dispatcher", password: "pw-for-the-test-only",
  });
  return { account, user, token: db.createSession(user.id).token };
};
const A = mk("Alpha Transport");
const B = mk("Beta Transport");
const owner = (() => {
  const user = db.createUser({
    accountId: A.account.id, email: "owner@example.test",
    name: "Owner", role: "owner", password: "pw-for-the-test-only",
  });
  return { user, token: db.createSession(user.id).token };
})();

const PORT = 4100 + (process.pid % 400);
const child = spawn(process.execPath, ["server.mjs"], {
  env: { ...process.env, PORT: String(PORT), DB_PATH: dbFile, NODE_ENV: "test", USE_HTTP: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d; });
child.stderr.on("data", (d) => { serverLog += d; });

const base = `http://127.0.0.1:${PORT}`;
const call = async (method, pathName, { token, body } = {}) => {
  const res = await fetch(base + pathName, {
    method,
    headers: {
      ...(token ? { cookie: `ndk_session=${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
};

// Wait for it to come up.
let up = false;
for (let i = 0; i < 80; i += 1) {
  try {
    const res = await fetch(`${base}/api/truck-assign/board`);
    if (res.status) { up = true; break; }
  } catch { await new Promise((r) => setTimeout(r, 150)); }
}
const finish = () => {
  child.kill();
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* released on exit */ }
  }
  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
};
if (!up) {
  console.log("FAIL  the server never came up");
  console.log(serverLog.slice(-3000));
  failed += 1;
  finish();
}

console.log("--- who may call it");
eq("no session is 401", (await call("GET", "/api/truck-assign/board")).status, 401);
eq("a bad session is 401", (await call("GET", "/api/truck-assign/board", { token: "nope" })).status, 401);
eq("an owner is 403", (await call("GET", "/api/truck-assign/board", { token: owner.token })).status, 403);
eq("a dispatcher is 200", (await call("GET", "/api/truck-assign/board", { token: A.token })).status, 200);
eq("an owner cannot upload either", (await call("POST", "/api/truck-assign/upload", { token: owner.token, body: { files: [] } })).status, 403);
eq("...or assign", (await call("POST", "/api/truck-assign/assign", { token: owner.token, body: { blockId: "x" } })).status, 403);
eq("...or suggest", (await call("POST", "/api/truck-assign/suggest", { token: owner.token, body: { day: "2026-11-29" } })).status, 403);
eq("...or touch the roster", (await call("POST", "/api/truck-assign/trucks", { token: owner.token, body: { paste: "x" } })).status, 403);

console.log("\n--- an empty board is not an error");
{
  const { status, json } = await call("GET", "/api/truck-assign/board", { token: A.token });
  eq("200", status, 200);
  ok("it succeeds", json.success);
  eq("with no rows", json.rows.length, 0);
  eq("no days to pick", json.days.length, 0);
  eq("and nothing critical", json.summary.critical, 0);
}

const CSV = "C:/Users/Daniel Nagy/Downloads/Trips_1128_2348-414d.csv";
if (!fs.existsSync(CSV)) { console.log("\n(skipping the upload checks: CSV not present)"); finish(); }
const text = fs.readFileSync(CSV, "utf8");
const DAY = "2026-11-29";

console.log("\n--- uploading the export");
{
  const { status, json } = await call("POST", "/api/truck-assign/upload", {
    token: A.token, body: { files: [{ name: "trips.csv", text }], day: DAY },
  });
  eq("200", status, 200);
  ok("it succeeds", json.success);
  eq("219 blocks parsed", json.stats.blocks, 219);
  eq("31 on the chosen day", json.rows.length, 31);
  ok("the day picker is populated", json.days.length > 1);
  eq("every row starts unassigned", json.rows.filter((r) => r.truck).length, 0);
  eq("so the summary says so", json.summary.unassigned, 31);
  ok("the long blocks are flagged as multi-day", json.summary.multiDay > 0);
  ok("the spans spell out the rollover", json.rows.some((r) => /\(\+\dd\)/.test(r.span)));
  ok("the drivers are listed for the restriction editor", json.drivers.length > 20);
}

console.log("\n--- the upload is account-scoped");
{
  const { json } = await call("GET", "/api/truck-assign/board", { token: B.token, body: null });
  eq("the other account still sees nothing", json.rows.length, 0);
  eq("and no days", json.days.length, 0);
}

console.log("\n--- the roster, pasted from the office sheet");
{
  const paste = [
    "Volvo Diesel Trucks\t\tCNG Daycab Trucks",
    "Truck #\tStatus\t\tTruck #\tStatus",
    "39275\tUnavailable\t\t520118\tNeeds confirmation",
    "39567\tGood to use\t\t521280\tGood to use",
  ].join("\n");
  const { status, json } = await call("POST", "/api/truck-assign/trucks", {
    token: A.token, body: { paste, day: DAY },
  });
  eq("200", status, 200);
  eq("four trucks landed", json.added, 4);
  eq("the roster comes back on the board", json.roster.length, 4);
  eq("the categories came through", json.roster.filter((t) => t.category === "Volvo Diesel").length, 2);
  const again = await call("POST", "/api/truck-assign/trucks", { token: A.token, body: { paste, day: DAY } });
  eq("pasting again updates instead of duplicating", again.json, { ...again.json, added: 0, updated: 4 });
  eq("still four", again.json.roster.length, 4);
  const junk = await call("POST", "/api/truck-assign/trucks", { token: A.token, body: { paste: "hello there", day: DAY } });
  ok("junk is refused with a reason, not a crash", junk.status === 200 && junk.json.success === false && /truck number/i.test(junk.json.error));
}

console.log("\n--- assigning a truck");
let board = (await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token })).json;
const firstBlock = board.rows[0].blockId;
{
  const { status, json } = await call("POST", "/api/truck-assign/assign", {
    token: A.token, body: { blockId: firstBlock, truck: "39567", day: DAY },
  });
  eq("200", status, 200);
  eq("the truck is on the row", json.rows.find((r) => r.blockId === firstBlock).truck, "39567");
  eq("one fewer unassigned", json.summary.unassigned, 30);
  ok("and it is no longer idle", !json.idle.some((t) => t.number === "39567"));
}
{
  // The unavailable truck must be flagged, not silently accepted.
  const { json } = await call("POST", "/api/truck-assign/assign", {
    token: A.token, body: { blockId: board.rows[1].blockId, truck: "39275", day: DAY },
  });
  const row = json.rows.find((r) => r.blockId === board.rows[1].blockId);
  ok("an unavailable truck is flagged on the row", row.issues.includes("truck-unavailable"));
  ok("and raised as a conflict", json.issues.some((i) => i.kind === "truck-unavailable"));
  ok("the row reads critical", row.severity === "critical");
}
{
  // The headline case, over the wire: one truck on two overlapping blocks.
  const long = board.rows.filter((r) => r.spanDays > 0).slice(0, 2);
  await call("POST", "/api/truck-assign/assign", { token: A.token, body: { blockId: long[0].blockId, truck: "521280", day: DAY } });
  const { json } = await call("POST", "/api/truck-assign/assign", { token: A.token, body: { blockId: long[1].blockId, truck: "521280", day: DAY } });
  const clash = json.issues.filter((i) => i.kind === "double-booked");
  ok("the double-booking comes back from the API", clash.length > 0);
  ok("the message names the other block", clash[0].message.includes(long[0].blockId) || clash[0].message.includes(long[1].blockId));
  ok("it is critical", clash[0].severity === "critical");
  ok("and both rows carry the flag", json.rows.filter((r) => r.issues.includes("double-booked")).length >= 2);
}

console.log("\n--- one account cannot write to another's blocks");
{
  const { status, json } = await call("POST", "/api/truck-assign/assign", {
    token: B.token, body: { blockId: firstBlock, truck: "39567", day: DAY },
  });
  eq("404, not a silent write", status, 404);
  ok("the reason says why", /not on this account/i.test(json.error));
}

console.log("\n--- DO NOT SWAP");
{
  const { json } = await call("POST", "/api/truck-assign/assign", {
    token: A.token, body: { blockId: firstBlock, truck: "39567", locked: true, note: "DO NOT SWAP", day: DAY },
  });
  const row = json.rows.find((r) => r.blockId === firstBlock);
  ok("the row is locked", row.locked === true);
  eq("and carries the note", row.note, "DO NOT SWAP");
}

console.log("\n--- filling the rest");
{
  // A pool big enough to cover the day.
  const trucks = Array.from({ length: 60 }, (_, i) => ({
    number: `P${1000 + i}`, status: "Good to use", category: "CNG Daycab",
  }));
  await call("POST", "/api/truck-assign/trucks", { token: A.token, body: { trucks, day: DAY } });
  const { status, json } = await call("POST", "/api/truck-assign/suggest", { token: A.token, body: { day: DAY } });
  eq("200", status, 200);
  ok(`it filled the empty rows (${json.filled})`, json.filled > 0);
  eq("nothing is left unassigned", json.summary.unassigned, 0);
  eq("the locked row kept its truck", json.rows.find((r) => r.blockId === firstBlock).truck, "39567");
  ok("the deliberate conflicts are still reported", json.summary.critical > 0);
  ok("the suggester created no NEW overlaps", (() => {
    // Only the three bad rows set up by hand should be critical.
    const bad = json.rows.filter((r) => r.severity === "critical").map((r) => r.blockId);
    return bad.length <= 4;
  })());
}

console.log("\n--- clearing the day leaves the next day alone");
{
  // Put a truck on the NEXT day first, so there is something to preserve.
  const NEXT = "2026-11-30";
  const nextBoard = (await call("GET", `/api/truck-assign/board?day=${NEXT}`, { token: A.token })).json;
  const nextBlock = nextBoard.rows[0].blockId;
  await call("POST", "/api/truck-assign/assign", { token: A.token, body: { blockId: nextBlock, truck: "P1059", day: NEXT } });

  const { status, json } = await call("POST", "/api/truck-assign/clear", { token: A.token, body: { day: DAY } });
  eq("200", status, 200);
  ok(`the day's rows were cleared (${json.cleared})`, json.cleared >= 30);
  eq("every row is empty again", json.rows.filter((r) => r.truck).length, 0);
  eq("and nothing is critical", json.summary.critical, 0);

  const after = (await call("GET", `/api/truck-assign/board?day=${NEXT}`, { token: A.token })).json;
  eq("the next day kept its truck", after.rows.find((r) => r.blockId === nextBlock).truck, "P1059");
  // And put it back, so the clean-plan check below starts from an empty day.
  await call("POST", "/api/truck-assign/assign", { token: A.token, body: { blockId: nextBlock, truck: "", day: NEXT } });
}

console.log("\n--- a clean plan from scratch, through the API only");
{
  await call("POST", "/api/truck-assign/suggest", { token: A.token, body: { day: DAY } });
  const { json } = await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token });
  eq("every block has a truck", json.summary.unassigned, 0);
  eq("no conflicts", json.summary.critical, 0);
  eq("no warnings", json.summary.warnings, 0);
  eq("every row reads clean", json.rows.filter((r) => r.severity !== "ok").length, 0);
  ok("and the plan survives a reload", (await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token })).json.summary.unassigned === 0);
}

console.log("\n--- driver restrictions, over the wire");
{
  const driver = (await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token })).json.drivers[0];
  const { status, json } = await call("POST", "/api/truck-assign/restriction", {
    token: A.token, body: { driver, rule: "ONLY CNG. No Volvo trucks.", day: DAY },
  });
  eq("200", status, 200);
  ok("the rule is stored", json.restrictions.some((r) => r.driver === driver && /ONLY CNG/.test(r.rule)));
  const row = json.rows.find((r) => (r.drivers || []).includes(driver));
  ok("and shows on that driver's row", row && row.restriction.includes("ONLY CNG"));
  const off = await call("POST", "/api/truck-assign/restriction", { token: A.token, body: { driver, rule: "", day: DAY } });
  ok("an empty rule removes it", !off.json.restrictions.some((r) => r.driver === driver));
}

console.log("\n--- the turnaround setting is bounded");
{
  const neg = (await call("GET", `/api/truck-assign/board?day=${DAY}&turnaround=-500`, { token: A.token })).json;
  eq("a negative turnaround is clamped to 0", neg.turnaroundMinutes, 0);
  const huge = (await call("GET", `/api/truck-assign/board?day=${DAY}&turnaround=99999`, { token: A.token })).json;
  eq("a silly one is clamped to 12h", huge.turnaroundMinutes, 720);
  const junk = (await call("GET", `/api/truck-assign/board?day=${DAY}&turnaround=abc`, { token: A.token })).json;
  eq("junk falls back to the default", junk.turnaroundMinutes, 60);
}

console.log("\n--- a corrected re-upload keeps the morning's work");
{
  const before = (await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token })).json;
  const assignedBefore = Object.fromEntries(before.rows.map((r) => [r.blockId, r.truck]));
  const { json } = await call("POST", "/api/truck-assign/upload", {
    token: A.token, body: { files: [{ name: "trips.csv", text }], day: DAY },
  });
  ok("the re-upload succeeded", json.success);
  eq("still 31 blocks, not 62", json.rows.length, 31);
  const after = Object.fromEntries(json.rows.map((r) => [r.blockId, r.truck]));
  eq("every truck is still where it was", after, assignedBefore);
}


console.log("\n--- the board survives Geotab being unavailable");
{
  // This test account has no Geotab credentials, which is the same shape as an
  // outage: the board must come back whole, saying plainly that the positions
  // are missing rather than failing the request or dropping the rows.
  const { status, json } = await call("GET", `/api/truck-assign/board?day=${DAY}`, { token: A.token });
  eq("the board still answers 200", status, 200);
  eq("still 31 blocks", json.rows.length, 31);
  ok("it says positions are unavailable", json.yard && json.yard.ok === false);
  ok("and why", /credential/i.test(json.yard.error || ""));
  ok("no row claims to know where its truck is", json.rows.every((r) => !r.yard));
  ok("and the summary does not pretend to count them", json.summary.atYard === null);

  const forced = (await call("GET", `/api/truck-assign/board?day=${DAY}&yard=refresh`, { token: A.token })).json;
  eq("a forced refresh behaves the same", forced.yard.ok, false);
  eq("and still returns the board", forced.rows.length, 31);
}

finish();
