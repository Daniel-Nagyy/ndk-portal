// Fuel percentage: picking the newest reading, and putting it on the board.
//
//   node test-yard-fuel.mjs
import assert from "node:assert/strict";
import { latestFuelByDevice, fuelLabel, LOW_FUEL_PERCENT } from "./yard-fuel.mjs";
import { buildYardBoard } from "./yard-board.mjs";

let passed = 0;
const failures = [];
function test(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`${label}: ${e.message}`); }
}

const NOW = Date.parse("2027-01-01T18:00:00Z");
const at = (iso) => iso;

// ------------------------------------------------------- newest reading wins

test("the newest reading wins, whatever order records arrive in", () => {
  // Geotab promises no ordering, so the oldest record can arrive last.
  const out = latestFuelByDevice([
    { deviceId: "b1", data: 40, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b1", data: 90, dateTime: at("2026-12-28T15:00:00Z") },
    { deviceId: "b1", data: 70, dateTime: at("2027-01-01T09:00:00Z") },
  ], NOW);
  assert.equal(out.b1.percent, 40);
});

test("each device is tracked separately", () => {
  const out = latestFuelByDevice([
    { deviceId: "b1", data: 40, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b2", data: 95, dateTime: at("2026-12-27T10:00:00Z") },
  ], NOW);
  assert.equal(out.b1.percent, 40);
  assert.equal(out.b2.percent, 95);
});

test("a record with no device, no stamp or no number is dropped", () => {
  const out = latestFuelByDevice([
    { deviceId: "", data: 40, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b2", data: null, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b3", data: 40, dateTime: null },
    { deviceId: "b4", data: "nonsense", dateTime: at("2027-01-01T15:00:00Z") },
  ], NOW);
  assert.deepEqual(Object.keys(out), []);
});

test("a value outside 0-100 is dropped, not clamped", () => {
  // A number we cannot explain is not a fuel level. Clamping 140 to 100 would
  // report a full tank on no evidence at all.
  const out = latestFuelByDevice([
    { deviceId: "b1", data: 140, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b2", data: -5, dateTime: at("2027-01-01T15:00:00Z") },
  ], NOW);
  assert.deepEqual(Object.keys(out), []);
});

test("a genuine zero is a reading, not a missing one", () => {
  const out = latestFuelByDevice([
    { deviceId: "b1", data: 0, dateTime: at("2027-01-01T15:00:00Z") },
  ], NOW);
  assert.equal(out.b1.percent, 0);
  assert.equal(out.b1.low, true);
});

test("a reading stamped in the future cannot win", () => {
  // A unit with a wrong clock would otherwise pin the truck to a stale number
  // that no later reading could ever displace.
  const out = latestFuelByDevice([
    { deviceId: "b1", data: 40, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "b1", data: 99, dateTime: at("2027-06-01T15:00:00Z") },
  ], NOW);
  assert.equal(out.b1.percent, 40);
});

test("a device's record shape from Geotab is accepted too", () => {
  const out = latestFuelByDevice([
    { device: { id: "b1" }, data: 55, dateTime: at("2027-01-01T15:00:00Z") },
  ], NOW);
  assert.equal(out.b1.percent, 55);
});

// ------------------------------------------------------------ age and low

test("a reading from hours ago is fresh; one from days ago is stale", () => {
  // The real case this exists for: over a holiday the whole fleet is parked and
  // reports nothing, so every reading is days old and must say so.
  const out = latestFuelByDevice([
    { deviceId: "fresh", data: 50, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "old", data: 50, dateTime: at("2026-12-27T10:00:00Z") },
  ], NOW);
  assert.equal(out.fresh.stale, false);
  assert.equal(out.old.stale, true);
  assert.equal(out.fresh.ageMinutes, 180);
});

test("low is the same threshold the recap warns drivers at", () => {
  const out = latestFuelByDevice([
    { deviceId: "under", data: LOW_FUEL_PERCENT - 1, dateTime: at("2027-01-01T15:00:00Z") },
    { deviceId: "on", data: LOW_FUEL_PERCENT, dateTime: at("2027-01-01T15:00:00Z") },
  ], NOW);
  assert.equal(out.under.low, true);
  assert.equal(out.on.low, false);
});

test("the label is whole percent, not the tenths Geotab sends", () => {
  assert.equal(fuelLabel({ percent: 42.3468 }), "42%");
  assert.equal(fuelLabel(null), "");
  assert.equal(fuelLabel({ percent: null }), "");
});

// ----------------------------------------------------------- on the board

const rowFor = (rows, truck) => rows.find((r) => r.truck === truck);

function board(extra = {}) {
  return buildYardBoard({
    yardStatus: { byTruck: {
      "101": { state: "yard", zone: "MGE45", deviceId: "b1",
               positionAt: "2027-01-01T17:30:00Z", ageMinutes: 30 },
      "102": { state: "out", zone: "", deviceId: "b2",
               positionAt: "2027-01-01T17:30:00Z", ageMinutes: 30 },
    } },
    roster: [
      { number: "101", fuel: "CNG", status: "Available" },
      { number: "102", fuel: "Diesel", status: "Available" },
      { number: "103", fuel: "Diesel", status: "Available" },
    ],
    now: NOW,
    ...extra,
  }).rows;
}

test("a Geotab reading lands on the truck that device belongs to", () => {
  const rows = board({ fuel: {
    b1: { percent: 42.3468, at: "2027-01-01T15:00:00Z", ageMinutes: 180, stale: false, low: true },
  } });
  const row = rowFor(rows, "101");
  assert.equal(row.fuelPercent, 42);
  assert.equal(row.fuelSource, "geotab");
  assert.equal(row.fuelLow, true);
  assert.equal(row.fuelAgeMinutes, 180);
});

test("the fuel TYPE column is untouched by the percentage", () => {
  // Both are called "fuel" in this app. Confusing the two would put "CNG" in
  // the percentage column, or 42 into the CNG/Diesel filter.
  const rows = board({ fuel: {
    b1: { percent: 42, at: "2027-01-01T15:00:00Z", ageMinutes: 180, stale: false, low: true },
  } });
  assert.equal(rowFor(rows, "101").fuel, "CNG");
  assert.equal(rowFor(rows, "101").fuelPercent, 42);
});

test("a truck with no reading reports null, not zero", () => {
  const rows = board({ fuel: {} });
  assert.equal(rowFor(rows, "101").fuelPercent, null);
  assert.equal(rowFor(rows, "101").fuelLow, false);
  assert.equal(rowFor(rows, "101").fuelSource, "");
});

test("a truck with no Geotab device at all does not borrow another's reading", () => {
  // 103 has no position, so no device id. Indexing fuel by "" must not match.
  const rows = board({ fuel: {
    "": { percent: 10, at: "2027-01-01T15:00:00Z", ageMinutes: 1, stale: false, low: true },
  } });
  assert.equal(rowFor(rows, "103").fuelPercent, null);
});

test("the recap's typed percentage fills in for a unit Geotab never reports", () => {
  const rows = board({
    fuel: {},
    recaps: [{ truck: "103", driverAssigned: "A Driver", fuel: "85",
               requestedStart: "08:00", scheduledFinal: "18:00", dailyDate: "2027-01-01" }],
  });
  const row = rowFor(rows, "103");
  assert.equal(row.fuelPercent, 85);
  assert.equal(row.fuelSource, "recap");
});

test("Geotab beats the recap when both have a figure", () => {
  // Geotab read the tank; the recap figure was typed when the tour was written
  // up and can be hours out of date.
  const rows = board({
    fuel: { b1: { percent: 30, at: "2027-01-01T15:00:00Z", ageMinutes: 180, stale: false, low: true } },
    recaps: [{ truck: "101", driverAssigned: "A Driver", fuel: "85",
               requestedStart: "08:00", scheduledFinal: "18:00", dailyDate: "2027-01-01" }],
  });
  assert.equal(rowFor(rows, "101").fuelPercent, 30);
  assert.equal(rowFor(rows, "101").fuelSource, "geotab");
});

test("a hand-typed recap figure is read loosely, and junk is ignored", () => {
  const rows = board({
    fuel: {},
    recaps: [
      { truck: "102", driverAssigned: "A", fuel: "78%", requestedStart: "08:00", scheduledFinal: "18:00", dailyDate: "2027-01-01" },
      { truck: "103", driverAssigned: "B", fuel: "n/a", requestedStart: "08:00", scheduledFinal: "18:00", dailyDate: "2027-01-01" },
    ],
  });
  assert.equal(rowFor(rows, "102").fuelPercent, 78);
  assert.equal(rowFor(rows, "103").fuelPercent, null);
});

test("the board is unchanged when no fuel is supplied at all", () => {
  // The fuel fetch is allowed to fail; the page must still be the page.
  const rows = board();
  assert.equal(rows.length, 3);
  assert.equal(rowFor(rows, "101").fuelPercent, null);
});

if (failures.length) {
  console.error(`test-yard-fuel.mjs — ${failures.length} FAILED of ${passed + failures.length}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-yard-fuel.mjs — all ${passed} passed`);
