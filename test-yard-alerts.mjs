// A driver in the wrong truck, and a driver in no truck Geotab knows about.
//
//   node test-yard-alerts.mjs
import assert from "node:assert/strict";
import { yardAlertsFor, yardAlertMessage, yardAlertKey, TRUCK_SWAP, TRUCK_NOLOGIN } from "./yard-alerts.mjs";
import { zonedToEpoch } from "./hos-coverage.mjs";

let passed = 0;
const failures = [];
function test(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`${label}: ${e.message}`); }
}

const DAY = "2026-12-30";
// Recap clock times belong to the operation's timezone, not the machine's, so
// the fixtures' clock has to be built the same way -- otherwise these tests
// only pass where the developer's zone happens to match the fleet's, and the
// UTC container that actually runs them is the one case nobody checks.
const local = (iso, hhmm) => zonedToEpoch(iso, hhmm);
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

// ------------------------------------------- night tours and the server's zone

// The bug dispatch reported: at 21:17 ET three drivers were named as "not
// logged into Geotab" for tours starting 00:15 and 01:31 -- tours that had not
// begun. Railway's container runs UTC (the Dockerfile sets no TZ), and the
// recap's clock times are Eastern, so a 00:15 ET start was resolved as 00:15
// UTC: 19:15 the previous evening, which at 21:17 looked two hours under way.
test("a night tour is not alerted before it starts, whatever zone the server runs in", () => {
  const recaps = [{
    id: "r-night", truck: "39514", driverAssigned: "John Martin",
    dailyDate: "2027-01-02", requestedStart: "00:15", scheduledFinal: "10:15",
  }];
  const byTruck = {
    "39514": { driverName: "" },
    "39999": { driverName: "Someone Else" },   // the feed is alive
  };
  // 21:17 ET on 1 Jan == 02:17 UTC on 2 Jan, three hours before the 00:15 ET start.
  const now = Date.parse("2027-01-02T02:17:00Z");
  assert.deepEqual(yardAlertsFor({ byTruck, recaps, now }), []);
});

test("the same night tour does alert once it is genuinely under way", () => {
  const recaps = [{
    id: "r-night", truck: "39514", driverAssigned: "John Martin",
    dailyDate: "2027-01-02", requestedStart: "00:15", scheduledFinal: "10:15",
  }];
  const byTruck = { "39514": { driverName: "" }, "39999": { driverName: "Someone Else" } };
  // 00:40 ET == 05:40 UTC: twenty-five minutes in, past the grace.
  const alerts = yardAlertsFor({ byTruck, recaps, now: Date.parse("2027-01-02T05:40:00Z") });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, TRUCK_NOLOGIN);
});

test("nothing is alerted inside the first twenty minutes", () => {
  const recaps = [{
    id: "r-1", truck: "39514", driverAssigned: "John Martin",
    dailyDate: "2027-01-02", requestedStart: "08:00", scheduledFinal: "18:00",
  }];
  const byTruck = { "39514": { driverName: "" }, "39999": { driverName: "Someone Else" } };
  const start = Date.parse("2027-01-02T13:00:00Z");   // 08:00 ET
  // The driver is still walking to his truck.
  assert.deepEqual(yardAlertsFor({ byTruck, recaps, now: start + 19 * 60000 }), []);
  assert.equal(yardAlertsFor({ byTruck, recaps, now: start + 21 * 60000 }).length, 1);
});

test("two tours with no recap id still get different keys", () => {
  // The key is now a permanent record of what has been sent. If rows without
  // an id collapsed to one key, the first driver alerted would mute every
  // other driver in the fleet for good.
  const byTruck = { "1222": { driverName: "" }, "1300": { driverName: "Rosa Delgado" } };
  const a = yardAlertsFor({ byTruck,
    recaps: [recap({ id: "", driverAssigned: "Angel Moreno", truck: "1222" })], now: NOON })[0];
  const b = yardAlertsFor({ byTruck: { "1444": { driverName: "" }, "1300": { driverName: "Rosa Delgado" } },
    recaps: [recap({ id: "", driverAssigned: "John Martin", truck: "1444" })], now: NOON })[0];
  assert.ok(a && b);
  assert.notEqual(yardAlertKey("triple-j", a), yardAlertKey("triple-j", b));
});

if (failures.length) {
  console.error(`test-yard-alerts.mjs — ${failures.length} FAILED of ${passed + failures.length}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-yard-alerts.mjs — all ${passed} passed`);
