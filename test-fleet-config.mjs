// Per-fleet settings out of fleet-config.json: which zones are a fleet's
// yards, and where its truck alerts go.
//
//   node test-fleet-config.mjs
import assert from "node:assert/strict";
import { fleetSettings, fleetYards, truckAlertsToFocusGroup, loadFleetConfig } from "./fleet-config.mjs";

let passed = 0;
const failures = [];
function test(label, fn) {
  try { fn(); passed += 1; } catch (e) { failures.push(`${label}: ${e.message}`); }
}

const config = {
  _comment: ["ignored"],
  "triple j": { yards: ["MGE45", "CLT41"], truckAlerts: { focusGroup: true } },
  ezer: { truckAlerts: { focusGroup: false } },
};

const acct = (over) => ({ id: "acc_1", name: "", slug: "", ...over });

// ----------------------------------------------------------------- matching

test("an account id matches, punctuation and case ignored", () => {
  assert.deepEqual(fleetYards(acct({ id: "Triple-J" }), config), ["MGE45", "CLT41"]);
});

test("a slug matches", () => {
  assert.deepEqual(fleetYards(acct({ id: "acc_77", slug: "triple-j" }), config), ["MGE45", "CLT41"]);
});

test("a name matches on contains, so an id never has to be looked up", () => {
  // The whole point: "ezer" finds "Ezer Transport" whatever its id is.
  assert.equal(truckAlertsToFocusGroup(acct({ id: "acc_9f12", name: "Ezer Transport" }), config), false);
});

test("a bare account id still works", () => {
  assert.deepEqual(fleetYards("triple-j", config), ["MGE45", "CLT41"]);
});

test("an unconfigured fleet gets nothing, not someone else's settings", () => {
  const other = acct({ id: "mgi-transportation", name: "MGI Transportation" });
  assert.deepEqual(fleetYards(other, config), []);
  assert.deepEqual(fleetSettings(other, config), {});
});

test("a comment key is not a fleet", () => {
  assert.deepEqual(fleetSettings(acct({ id: "_comment" }), config), {});
});

test("an account with no id, slug or name matches nothing", () => {
  assert.deepEqual(fleetSettings(acct({ id: "" }), config), {});
  assert.deepEqual(fleetSettings(null, config), {});
});

// ------------------------------------------------------------------ defaults

test("truck alerts go to the focus group unless a fleet opts out", () => {
  // The quiet default has to be the one that still tells somebody. A fleet
  // that has not been configured gets the alert in both places.
  assert.equal(truckAlertsToFocusGroup(acct({ id: "brand-new" }), config), true);
});

test("opting out is explicit, and false is honoured", () => {
  assert.equal(truckAlertsToFocusGroup(acct({ name: "Ezer Transport" }), config), false);
  assert.equal(truckAlertsToFocusGroup(acct({ id: "triple-j" }), config), true);
});

test("a broken yards value is not a yard list", () => {
  assert.deepEqual(fleetYards(acct({ id: "x" }), { x: { yards: "MGE45" } }), []);
  assert.deepEqual(fleetYards(acct({ id: "x" }), { x: { yards: ["", "  "] } }), []);
});

// ----------------------------------------------------- the file as shipped

test("the shipped file gives Triple J its two yards", () => {
  const real = loadFleetConfig();
  const yards = fleetYards({ id: "triple-j", name: "Triple J" }, real);
  assert.ok(yards.includes("MGE45"), "MGE45 is a Triple J yard");
  assert.ok(yards.includes("CLT41"), "CLT41 is a Triple J yard");
});

test("the shipped file keeps Ezer's truck alerts out of its focus group", () => {
  assert.equal(truckAlertsToFocusGroup({ id: "acc_x", name: "Ezer Transport" }, loadFleetConfig()), false);
});

if (failures.length) {
  console.error(`test-fleet-config.mjs — ${failures.length} FAILED of ${passed + failures.length}`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-fleet-config.mjs — all ${passed} passed`);
