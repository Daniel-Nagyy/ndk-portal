// The recap join: who has the truck, and when the tour is due to finish.
//
//   node test-yard-recap.mjs
import assert from "node:assert/strict";
import { clockMinutes, recapEndMs, recapByTruck } from "./yard-recap.mjs";
import { buildYardBoard } from "./yard-board.mjs";
import { zonedToEpoch } from "./hos-coverage.mjs";

let passed = 0;
const failures = [];
function test(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`${label}: ${e.message}`); }
}

// ------------------------------------------------------------- clock parsing

test("a clock time is minutes past midnight", () => {
  assert.equal(clockMinutes("04:30"), 270);
  assert.equal(clockMinutes("4:30"), 270);
  assert.equal(clockMinutes("00:00"), 0);
});

test("a blank or junk time is null, never midnight", () => {
  // The distinction that matters: 0 would put a truck back in the yard at the
  // start of the day, eight hours before it really is.
  assert.equal(clockMinutes(""), null);
  assert.equal(clockMinutes("  "), null);
  assert.equal(clockMinutes("25:00"), null);
  assert.equal(clockMinutes("12:99"), null);
  assert.equal(clockMinutes("afternoon"), null);
});

// -------------------------------------------------------------- end of tour

const day = "2026-12-30";
// Recap clock times belong to the operation's timezone, not the machine's, so
// the fixtures' clock has to be built the same way -- otherwise these tests
// only pass where the developer's zone happens to match the fleet's, and the
// UTC container that actually runs them is the one case nobody checks.
const local = (iso, hhmm) => zonedToEpoch(iso, hhmm);

test("a daytime tour ends on its own day", () => {
  assert.equal(recapEndMs({ dailyDate: day, requestedStart: "08:30", scheduledFinal: "18:30" }),
    local(day, "18:30"));
});

test("a tour past midnight ends on the next day", () => {
  assert.equal(recapEndMs({ dailyDate: day, requestedStart: "20:30", scheduledFinal: "04:30" }),
    local("2026-12-31", "04:30"));
});

test("no finish time means no ETA", () => {
  assert.equal(recapEndMs({ dailyDate: day, requestedStart: "20:30", scheduledFinal: "" }), null);
  assert.equal(recapEndMs({ dailyDate: "", scheduledFinal: "18:30" }), null);
});

test("with no start time the finish is taken at face value", () => {
  // Nothing to compare against, so we cannot know it rolled over. Guessing
  // would move a real finish time by a whole day.
  assert.equal(recapEndMs({ dailyDate: day, scheduledFinal: "04:30" }), local(day, "04:30"));
});

// ------------------------------------------------------------- one per truck

const NOW = local(day, "14:00");

test("the running tour wins over one that finished earlier", () => {
  const by = recapByTruck([
    { id: "a", dailyDate: day, truck: "101", driverAssigned: "Early Riser", requestedStart: "03:00", scheduledFinal: "11:00" },
    { id: "b", dailyDate: day, truck: "101", driverAssigned: "Second Shift", requestedStart: "12:00", scheduledFinal: "22:00" },
  ], NOW);
  assert.equal(by.get("101").driver, "Second Shift");
});

test("between two running tours, the one ending soonest", () => {
  const by = recapByTruck([
    { id: "a", dailyDate: day, truck: "101", driverAssigned: "Late", requestedStart: "06:00", scheduledFinal: "23:00" },
    { id: "b", dailyDate: day, truck: "101", driverAssigned: "Sooner", requestedStart: "06:00", scheduledFinal: "17:00" },
  ], NOW);
  assert.equal(by.get("101").driver, "Sooner");
});

test("with nothing running, the tour that finished last", () => {
  const by = recapByTruck([
    { id: "a", dailyDate: day, truck: "101", driverAssigned: "Yesterday", requestedStart: "01:00", scheduledFinal: "06:00" },
    { id: "b", dailyDate: day, truck: "101", driverAssigned: "This morning", requestedStart: "06:00", scheduledFinal: "12:00" },
  ], NOW);
  assert.equal(by.get("101").driver, "This morning");
});

test("the truck number is matched the way Geotab writes it", () => {
  const by = recapByTruck([
    { id: "a", dailyDate: day, truck: "Truck 59168", driverAssigned: "Pat Rivera", requestedStart: "08:00", scheduledFinal: "18:00" },
  ], NOW);
  assert.equal(by.get("59168").driver, "Pat Rivera");
});

test("a row with neither a driver nor a finish time is nothing to show", () => {
  const by = recapByTruck([{ id: "a", dailyDate: day, truck: "101", driverAssigned: "", scheduledFinal: "" }], NOW);
  assert.equal(by.has("101"), false);
});

// --------------------------------------------------------------- on the board

const roster = [
  { number: "101", status: "Available", make: "Kenworth", fuel: "CNG" },
  { number: "102", status: "Available", make: "Volvo", fuel: "DIESEL" },
  { number: "103", status: "Available", make: "Volvo", fuel: "DIESEL" },
];

const board = (over = {}) => buildYardBoard({
  yardStatus: {
    byTruck: {
      101: { truck: "101", state: "out", zone: "", ageMinutes: 5, driverName: "Pat Rivera", driverKnown: true },
      102: { truck: "102", state: "yard", zone: "MGE45", ageMinutes: 3, driverName: "", driverKnown: true },
      103: { truck: "103", state: "out", zone: "", ageMinutes: 4, driverName: "Chris Vaughn", driverKnown: true },
    },
  },
  roster,
  recaps: [
    { id: "r1", dailyDate: day, truck: "101", driverAssigned: "Patrick Rivera", requestedStart: "08:00", scheduledFinal: "19:30", blockId: "B-111" },
    { id: "r3", dailyDate: day, truck: "103", driverAssigned: "Dana Whitfield", requestedStart: "07:00", scheduledFinal: "17:00", blockId: "B-333" },
  ],
  now: NOW,
  ...over,
});

const rowFor = (rows, truck) => rows.find((r) => r.truck === truck);

test("the recap gives the truck its ETA back", () => {
  const r = rowFor(board().rows, "101");
  assert.equal(r.etaSource, "recap");
  assert.equal(Date.parse(r.etaAt), local(day, "19:30"));
  assert.equal(r.etaMinutes, 330);
});

test("the recap's driver is the one shown", () => {
  const r = rowFor(board().rows, "101");
  assert.equal(r.driver, "Patrick Rivera");
  assert.equal(r.driverSource, "recap");
});

test("a Geotab login that is the same name is not a disagreement", () => {
  // "Pat" / "Patrick" Rivera is one person, and flagging it would train
  // dispatch to ignore the flag.
  assert.equal(rowFor(board().rows, "101").driverMismatch, false);
});

test("a different Geotab login is flagged, with both names kept", () => {
  const r = rowFor(board().rows, "103");
  assert.equal(r.driver, "Dana Whitfield");
  assert.equal(r.geotabDriver, "Chris Vaughn");
  assert.equal(r.driverMismatch, true);
});

test("a truck with no recap falls back to the Geotab login", () => {
  const rows = board({ recaps: [] }).rows;
  const r = rowFor(rows, "101");
  assert.equal(r.driver, "Pat Rivera");
  assert.equal(r.driverSource, "geotab");
  assert.equal(r.driverMismatch, false);
});

test("a unit Geotab reports as logged out is not an unknown", () => {
  const r = rowFor(board().rows, "102");
  assert.equal(r.driver, "");
  assert.equal(r.geotabLoggedOut, true);
});

test("a truck in the yard is not given an ETA back", () => {
  const rows = board({
    recaps: [{ id: "r2", dailyDate: day, truck: "102", driverAssigned: "Sam Okafor", requestedStart: "08:00", scheduledFinal: "19:30" }],
  }).rows;
  const r = rowFor(rows, "102");
  assert.equal(r.etaAt, null);
  assert.equal(r.driver, "Sam Okafor", "but we still say who took it");
});

test("a tour that finished long ago is not an ETA", () => {
  const rows = board({
    recaps: [{ id: "r1", dailyDate: "2026-12-20", truck: "101", driverAssigned: "Last week", requestedStart: "08:00", scheduledFinal: "17:00" }],
  }).rows;
  assert.equal(rowFor(rows, "101").etaAt, null);
});

test("the recap beats the planned block", () => {
  const rows = board({
    blocks: [{ block_id: "B-999", start_at: "2026-12-30T06:00", end_at: "2026-12-30T23:00" }],
    assignments: { "B-999": "101" },
  }).rows;
  const r = rowFor(rows, "101");
  assert.equal(r.etaSource, "recap");
  assert.equal(Date.parse(r.etaAt), local(day, "19:30"));
});

test("with no recap row the planned block still answers", () => {
  const rows = board({
    recaps: [],
    blocks: [{ block_id: "B-999", start_at: "2026-12-30T06:00", end_at: "2026-12-30T23:00" }],
    assignments: { "B-999": "101" },
  }).rows;
  assert.equal(rowFor(rows, "101").etaSource, "block");
});

if (failures.length) {
  console.error(`test-yard-recap.mjs — ${failures.length} FAILED of ${passed + failures.length}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-yard-recap.mjs — all ${passed} passed`);
