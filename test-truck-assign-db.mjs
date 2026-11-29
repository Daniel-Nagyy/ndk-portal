// Run with:  node test-truck-assign-db.mjs
//
// The storage behind the Truck Assignment board, against a real SQLite file.
// What is guarded here is that a re-upload cannot destroy a morning's work:
// blocks update in place and the trucks already assigned to them stay put.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `ndk-truck-assign-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbFile;

const db = await import("./db.mjs");
const { blocksFromTrips, planDay, suggestAssignments, parseTruckPaste } = await import("./truck-assign.mjs");

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

const ACCT = "triple-j";
const OTHER = "mgi-transportation";
// A third, untouched account for the end-to-end comparison, so blocks written
// by the isolation checks above cannot skew the counts.
const FRESH = "ezer-transport";
db.ensureAccount ? db.ensureAccount(ACCT) : null;

const block = (id, startAt, endAt, over = {}) => ({
  blockId: id, drivers: over.drivers || ["A Driver"], driverLabel: (over.drivers || ["A Driver"]).join(" / "),
  operatorId: "TJER_MGE_Solo1_Tractor_1_d1", carrier: "TJER", domicile: "MGE", solo: "Solo1",
  tractorSlot: "1", relayTractor: "", route: "MGE45->MGE5",
  startAt, endAt, startDate: startAt.slice(0, 10), endDate: endAt.slice(0, 10),
  minutes: 480, spanDays: startAt.slice(0, 10) === endAt.slice(0, 10) ? 0 : 1,
  stops: [{ where: "MGE45", arrive: startAt, depart: "" }],
  ...over,
});

console.log("--- blocks survive a round trip");
db.saveAssignBlocks(ACCT, [
  block("B-1", "2026-11-29T05:45T".slice(0, 16), "2026-11-29T18:21"),
  block("B-2", "2026-11-29T11:30", "2026-12-01T01:30", { solo: "Solo2", drivers: ["Rashad L Stafford"] }),
]);
let around = db.assignBlocksAround(ACCT, "2026-11-29");
eq("both blocks come back", around.length, 2);
const b2 = around.find((b) => b.blockId === "B-2");
eq("the multi-day end survives", b2.endAt, "2026-12-01T01:30");
eq("the end DATE survives", b2.endDate, "2026-12-01");
eq("the clock times are derived", [b2.startTime, b2.endTime], ["11:30", "01:30"]);
eq("the driver list survives as a list", b2.drivers, ["Rashad L Stafford"]);
eq("the stops survive", around.find((b) => b.blockId === "B-1").stops.length, 1);
ok("blocks come back in start order", around[0].startAt <= around[1].startAt);

console.log("\n--- accounts cannot see each other");
db.saveAssignBlocks(OTHER, [block("B-OTHER", "2026-11-29T06:00", "2026-11-29T14:00")]);
ok("the other account's block is not here", !db.assignBlocksAround(ACCT, "2026-11-29").some((b) => b.blockId === "B-OTHER"));
ok("and this one's is not there", !db.assignBlocksAround(OTHER, "2026-11-29").some((b) => b.blockId === "B-1"));

console.log("\n--- the window reaches far enough to catch a carry-in");
db.saveAssignBlocks(ACCT, [block("B-YDAY", "2026-11-28T22:30", "2026-11-29T12:30")]);
ok("yesterday's block is in the window", db.assignBlocksAround(ACCT, "2026-11-29").some((b) => b.blockId === "B-YDAY"));
ok("so is a block three days out", (() => {
  db.saveAssignBlocks(ACCT, [block("B-FAR", "2026-12-02T08:00", "2026-12-02T16:00")]);
  return db.assignBlocksAround(ACCT, "2026-11-29").some((b) => b.blockId === "B-FAR");
})());
ok("but not one three weeks out", (() => {
  db.saveAssignBlocks(ACCT, [block("B-MILES", "2026-12-20T08:00", "2026-12-20T16:00")]);
  return !db.assignBlocksAround(ACCT, "2026-11-29").some((b) => b.blockId === "B-MILES");
})());

console.log("\n--- assignments");
db.setTruckAssignment(ACCT, "B-1", "39567", { by: "dan" });
db.setTruckAssignment(ACCT, "B-2", "122426", { by: "dan" });
let saved = db.getTruckAssignments(ACCT);
eq("both are stored", saved.assignments, { "B-1": "39567", "B-2": "122426" });
db.setTruckAssignment(ACCT, "B-1", "39196", { by: "dan" });
eq("reassigning replaces, it does not duplicate", db.getTruckAssignments(ACCT).assignments["B-1"], "39196");
db.setTruckAssignment(ACCT, "B-1", "", { by: "dan" });
ok("clearing removes the row entirely", !("B-1" in db.getTruckAssignments(ACCT).assignments));
ok("the other block is untouched", db.getTruckAssignments(ACCT).assignments["B-2"] === "122426");
ok("the other account sees none of it", Object.keys(db.getTruckAssignments(OTHER).assignments).length === 0);

console.log("\n--- 'DO NOT SWAP' survives a reassignment");
db.setTruckAssignment(ACCT, "B-2", "122426", { locked: true, note: "DO NOT SWAP", by: "dan" });
saved = db.getTruckAssignments(ACCT);
ok("the lock is stored", saved.locked["B-2"] === 1);
eq("so is the note", saved.notes["B-2"], "DO NOT SWAP");
db.setTruckAssignment(ACCT, "B-2", "122455", { by: "dan" });
saved = db.getTruckAssignments(ACCT);
eq("changing the truck keeps the lock", saved.locked["B-2"], 1);
eq("and keeps the note", saved.notes["B-2"], "DO NOT SWAP");

console.log("\n--- THE ONE THAT MATTERS: a re-upload must not wipe the morning's work");
db.setTruckAssignments(ACCT, { "B-1": "39567", "B-2": "122426" }, "dan");
// The corrected export has a different end time for B-1 and a new block.
db.saveAssignBlocks(ACCT, [
  block("B-1", "2026-11-29T05:45", "2026-11-29T19:02"),
  block("B-3", "2026-11-29T07:45", "2026-11-29T21:14"),
]);
around = db.assignBlocksAround(ACCT, "2026-11-29");
eq("the corrected end time took", around.find((b) => b.blockId === "B-1").endAt, "2026-11-29T19:02");
eq("the block was updated, not duplicated", around.filter((b) => b.blockId === "B-1").length, 1);
saved = db.getTruckAssignments(ACCT);
eq("B-1 still has its truck", saved.assignments["B-1"], "39567");
eq("B-2 still has its truck", saved.assignments["B-2"], "122426");
ok("the new block has none yet", !("B-3" in saved.assignments));

console.log("\n--- clearing a day leaves other days alone");
db.setTruckAssignment(ACCT, "B-FAR", "39196", { by: "dan" });
const cleared = db.clearTruckAssignmentsForDay(ACCT, "2026-11-29");
ok(`the day's assignments went (${cleared})`, cleared >= 2);
saved = db.getTruckAssignments(ACCT);
ok("but 12/02 kept its truck", saved.assignments["B-FAR"] === "39196");
ok("and the day really is empty", !saved.assignments["B-1"] && !saved.assignments["B-2"]);

console.log("\n--- the roster, pasted from the office sheet");
const pasted = parseTruckPaste(`
Volvo Diesel Trucks\t\tCNG Daycab Trucks
Truck #\tStatus\t\tTruck #\tStatus
39567\tGood to use\t\t122426\tGood to use
39275\tUnavailable\t\t520118\tNeeds confirmation
`);
let counts = db.upsertTrucks(ACCT, pasted);
eq("four trucks were added", counts, { added: 4, updated: 0 });
let roster = db.truckRoster(ACCT);
eq("the roster has four", roster.length, 4);
eq("the category was kept", roster.find((t) => t.number === "39567").category, "Volvo Diesel");
eq("so was the status", roster.find((t) => t.number === "39275").status, "Unavailable");

console.log("\n--- pasting again refreshes, it does not duplicate");
counts = db.upsertTrucks(ACCT, parseTruckPaste(`
Volvo Diesel Trucks
Truck #\tStatus
39567\tUnavailable
39275\tGood to use
`));
eq("both were updates", counts, { added: 0, updated: 2 });
roster = db.truckRoster(ACCT);
eq("still four trucks", roster.length, 4);
eq("39567 flipped to unavailable", roster.find((t) => t.number === "39567").status, "Unavailable");
eq("39275 flipped to good", roster.find((t) => t.number === "39275").status, "Good to use");
counts = db.upsertTrucks(ACCT, [{ number: " 39567 ", status: "Good to use" }]);
eq("a stray space is the same truck", counts, { added: 0, updated: 1 });
eq("and still four", db.truckRoster(ACCT).length, 4);
ok("the other account's roster is empty", db.truckRoster(OTHER).length === 0);

console.log("\n--- driver restrictions");
db.setDriverRestriction(ACCT, "Mizzie Groce", "ONLY CNG. No Volvo trucks.");
let r = db.getDriverRestrictions(ACCT);
eq("stored under a lower-case key", r.map["mizzie groce"], "ONLY CNG. No Volvo trucks.");
eq("the display name is kept", r.list[0].driver, "Mizzie Groce");
db.setDriverRestriction(ACCT, "MIZZIE  GROCE", "Sleeper only");
r = db.getDriverRestrictions(ACCT);
eq("odd spacing and case hit the same row", r.list.length, 1);
eq("and the rule was replaced", r.map["mizzie groce"], "Sleeper only");
db.setDriverRestriction(ACCT, "Mizzie Groce", "");
eq("an empty rule removes it", Object.keys(db.getDriverRestrictions(ACCT).map).length, 0);

console.log("\n--- stored blocks plan exactly like freshly parsed ones");
const CSV = "C:/Users/Daniel Nagy/Downloads/Trips_1128_2348-414d.csv";
if (fs.existsSync(CSV)) {
  const fresh = blocksFromTrips([{ text: fs.readFileSync(CSV, "utf8") }]).blocks;
  db.saveAssignBlocks(FRESH, fresh);
  const stored = db.assignBlocksAround(FRESH, "2026-11-29", { daysBefore: 60, daysAfter: 60 });
  eq("every block was stored", stored.length, fresh.length);

  const trucks = Array.from({ length: 60 }, (_, i) => ({ number: `T${1000 + i}`, status: "Good to use" }));
  const day = "2026-11-29";
  const a = planDay({ blocks: fresh, trucks, assignments: {}, day });
  const b = planDay({ blocks: stored, trucks, assignments: {}, day });
  eq("the same number of rows", b.summary.blocks, a.summary.blocks);
  eq("the same spans", b.rows.map((r) => r.span), a.rows.map((r) => r.span));
  eq("the same durations", b.rows.map((r) => r.duration), a.rows.map((r) => r.duration));
  eq("the same carry-in", b.summary.carryIn, a.summary.carryIn);

  // The bug this test caught: a block read back from the database has no
  // startMin/endMin, and `undefined < undefined` is false -- so every overlap
  // test passed and a double-booked truck read as clean. Stated directly so it
  // cannot come back.
  ok("stored blocks carry a usable span", stored.every((b) => b.startAt && b.endAt));
  const oneTruck = Object.fromEntries(
    stored.filter((b) => b.startDate === day).map((b) => [b.blockId, "T1000"]),
  );
  const bad = planDay({ blocks: stored, trucks, assignments: oneTruck, day });
  ok("one truck for the whole stored day is caught as conflicts", bad.summary.critical >= 25);
  ok("and no stored row reads as clean", bad.rows.every((r) => r.severity !== "ok"));

  const picks = suggestAssignments({ blocks: stored, trucks, day }).picks;
  db.setTruckAssignments(FRESH, picks, "dan");
  const reread = db.getTruckAssignments(FRESH).assignments;
  eq("every suggestion was saved", Object.keys(reread).length, Object.keys(picks).length);
  const after = planDay({ blocks: db.assignBlocksAround(FRESH, day, { daysBefore: 60, daysAfter: 60 }), trucks, assignments: reread, day });
  eq("and the saved plan is still conflict-free", after.summary.critical, 0);
  eq("with nothing left unassigned", after.summary.unassigned, 0);
} else {
  console.log("(skipped: CSV not present)");
}

// The handle is still open on Windows, so a locked file is not a test failure.
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
  try { fs.rmSync(f, { force: true }); } catch { /* released when the process exits */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exitCode = failed ? 1 : 0;
