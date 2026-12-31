// A driver in the wrong truck, and a driver in no truck Geotab knows about.
//
//   node test-yard-alerts.mjs
import assert from "node:assert/strict";
import { yardAlertsFor, yardAlertMessage, yardAlertKey, TRUCK_SWAP, TRUCK_NOLOGIN } from "./yard-alerts.mjs";

let passed = 0;
const failures = [];
function test(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`${label}: ${e.message}`); }
}

const DAY = "2026-12-30";
const local = (iso, hhmm) => {
  const [y, m, d] = iso.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
};
const NOON = local(DAY, "12:00");

// Angel is on block B-1 with truck 1222, 08:00 to 18:00.
const recap = (over = {}) => ({
  id: "r1", dailyDate: DAY, driverAssigned: "Angel Moreno", truck: "1222",
  requestedStart: "08:00", scheduledFinal: "18:00", blockId: "B-1", ...over,
});

const geotab = (entries) => Object.fromEntries(entries.map((e) => [e.truck, {
  truck: e.truck, state: e.state || "out", zone: e.zone || "",
  driverName: e.driver || "", driverKnown: true,
}]));

const fleet = geotab([
  { truck: "1222", driver: "" },
  { truck: "1234", driver: "" },
  { truck: "1300", driver: "Rosa Delgado" },
]);

const run = (over = {}) => yardAlertsFor({ byTruck: fleet, recaps: [recap()], now: NOON, ...over });

// ------------------------------------------------------------- right truck

test("the right truck raises nothing", () => {
  const alerts = run({ byTruck: geotab([{ truck: "1222", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) });
  assert.deepEqual(alerts, []);
});

test("a spelling difference is still the right driver", () => {
  // Geotab's record and the recap's are typed by different people. Treating
  // "Angel R Moreno" as a stranger would alert on every tour he runs.
  const alerts = run({ byTruck: geotab([{ truck: "1222", driver: "Angel R Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) });
  assert.deepEqual(alerts, []);
});

// -------------------------------------------------------------- wrong truck

test("a different truck is reported with both numbers", () => {
  const alerts = run({ byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, TRUCK_SWAP);
  assert.equal(alerts[0].assignedTruck, "1222");
  assert.equal(alerts[0].actualTruck, "1234");
  assert.equal(alerts[0].driver, "Angel Moreno");
});

test("the message says which is which", () => {
  const alerts = run({ byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) });
  const m = yardAlertMessage(alerts[0], "Triple J");
  assert.match(m.telegramText, /took truck 1234 instead of 1222/);
  assert.match(m.telegramText, /Triple J/);
});

// ---------------------------------------------------------- no Geotab login

test("a driver logged into nothing is reported", () => {
  const alerts = run();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, TRUCK_NOLOGIN);
  assert.equal(alerts[0].assignedTruck, "1222");
  assert.match(yardAlertMessage(alerts[0]).telegramText, /took truck 1222 and is not logged into Geotab/);
});

test("a fleet where nobody is logged in raises nothing", () => {
  // The ELD feed is down, not forty drivers at once. Alerting here would send
  // a page per driver and teach everyone to ignore it.
  const alerts = run({ byTruck: geotab([{ truck: "1222", driver: "" }, { truck: "1300", driver: "" }]) });
  assert.deepEqual(alerts, []);
});

// ------------------------------------------------------------ when it fires

test("a tour that has not started raises nothing", () => {
  assert.deepEqual(run({ now: local(DAY, "06:00") }), []);
});

test("nor one that is only just due to start", () => {
  // He logs into the unit at the yard a few minutes before he pulls out.
  assert.deepEqual(run({ now: local(DAY, "08:10") }), []);
});

test("a tour long finished raises nothing", () => {
  assert.deepEqual(run({ now: local(DAY, "23:30") }), []);
});

test("a tour still coming in is still worth an alert", () => {
  // An hour past the scheduled final, he is on his way back -- and that is
  // exactly when a wrong truck still has to be put right.
  const alerts = run({ now: local(DAY, "19:00") });
  assert.equal(alerts.length, 1);
});

test("an overnight tour is live after midnight", () => {
  const night = recap({ requestedStart: "20:30", scheduledFinal: "04:30" });
  const alerts = yardAlertsFor({
    byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]),
    recaps: [night], now: local("2026-12-31", "02:00"),
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, TRUCK_SWAP);
});

// ------------------------------------------------------------- rows to skip

test("a row with no driver is a row dispatch has not filled in", () => {
  assert.deepEqual(run({ recaps: [recap({ driverAssigned: "" })] }), []);
});

test("a placeholder name is not a driver", () => {
  assert.deepEqual(run({ recaps: [recap({ driverAssigned: "TBD" })] }), []);
});

test("a row with no truck cannot be the wrong truck", () => {
  assert.deepEqual(run({ recaps: [recap({ truck: "" })] }), []);
});

test("a row with no start time is left alone", () => {
  // Nothing to say whether he has gone yet, and guessing alerts on a block
  // that has not begun.
  assert.deepEqual(run({ recaps: [recap({ requestedStart: "" })] }), []);
});

// --------------------------------------------------------------- dedupe key

test("the same wrong truck is one situation", () => {
  const a = run({ byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) })[0];
  const b = run({ byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) })[0];
  assert.equal(yardAlertKey("triple-j", a), yardAlertKey("triple-j", b));
});

test("moving to another wrong truck is a new one", () => {
  const a = run({ byTruck: geotab([{ truck: "1234", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) })[0];
  const b = run({ byTruck: geotab([{ truck: "1555", driver: "Angel Moreno" }, { truck: "1300", driver: "Rosa Delgado" }]) })[0];
  assert.notEqual(yardAlertKey("triple-j", a), yardAlertKey("triple-j", b));
});

test("two accounts never share a key", () => {
  const a = run()[0];
  assert.notEqual(yardAlertKey("triple-j", a), yardAlertKey("mgi-transportation", a));
});

if (failures.length) {
  console.error(`test-yard-alerts.mjs — ${failures.length} FAILED of ${passed + failures.length}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-yard-alerts.mjs — all ${passed} passed`);
