// test-yard-status.mjs — where every truck is, and what the board does with it.
import assert from "node:assert/strict";
import {
  yardStatusByTruck, yardLabel, YARD_IN, YARD_OUT, YARD_STALE, YARD_NOFIX,
} from "./yard-status.mjs";
import { planDay, suggestAssignments, yardEntryFor, TRUCK_OK } from "./truck-assign.mjs";
import { parseYardZones } from "./yard-cache.mjs";

const NOW = Date.parse("2026-11-29T14:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();

// A square yard around (33.7, -84.4) and a square customer site far away.
const YARD = {
  name: "MGE Home Yard",
  points: [{ x: -84.41, y: 33.69 }, { x: -84.39, y: 33.69 }, { x: -84.39, y: 33.71 }, { x: -84.41, y: 33.71 }],
};

const device = (id, name, extra = {}) => ({ id, name, ...extra });
const at = (id, lat, lon, minutesAgo = 5) => ({
  device: { id }, latitude: lat, longitude: lon, dateTime: ago(minutesAgo),
});

// ---------------------------------------------------------------- the states

{
  const out = yardStatusByTruck({
    devices: [
      device("d1", "Truck 39275"),
      device("d2", "39530 Volvo"),
      device("d3", "Truck 59168"),
      device("d4", "Truck 41002"),
      device("d5", "Truck 41110", { activeTo: "2020-01-01T00:00:00Z" }),
      device("d6", "spare trailer"),
    ],
    statuses: [
      at("d1", 33.70, -84.40),          // inside the yard
      at("d2", 34.90, -82.10),          // out on the road
      at("d3", 33.70, -84.40, 240),     // in the yard, but the fix is 4h old
      // d4 reports no position at all
    ],
    zones: [YARD],
    now: NOW,
  });

  assert.equal(out.byTruck["39275"].state, YARD_IN);
  assert.equal(out.byTruck["39275"].zone, "MGE Home Yard");
  assert.equal(out.byTruck["39530"].state, YARD_OUT);
  assert.equal(out.byTruck["59168"].state, YARD_STALE, "a 4h old fix is not where it is now");
  assert.equal(out.byTruck["59168"].ageMinutes, 240);
  assert.equal(out.byTruck["41002"].state, YARD_NOFIX);
  assert.equal(out.byTruck["41110"], undefined, "a retired device is not a truck");
  assert.equal(out.skipped.retired, 1);
  assert.equal(out.skipped.unkeyed, 1, "a device with no truck number in its name is skipped");
  assert.deepEqual(out.counts, { yard: 1, out: 1, stale: 1, nofix: 1 });
  assert.equal(out.zones[0], "MGE Home Yard");

  // The labels a dispatcher reads.
  assert.equal(yardLabel(out.byTruck["39275"]), "at MGE Home Yard");
  assert.equal(yardLabel(out.byTruck["39530"]), "on the road");
  // A stale fix still reports where the truck last was: a unit asleep in the
  // yard must not read the same as one that vanished on the road.
  assert.equal(yardLabel(out.byTruck["59168"]), "at MGE Home Yard (last known, no fix for 4h)");
  assert.equal(out.byTruck["59168"].zone, "MGE Home Yard", "a stale fix keeps its zone");
  assert.equal(out.byTruck["59168"].state, YARD_STALE, "but it is still not vouched for");
  assert.equal(yardLabel(out.byTruck["41002"]), "no position");
  assert.equal(yardLabel(null), "not in Geotab");
}

// Two devices claiming the same truck: the one we are surest of wins, and a
// decommissioned box with no position cannot overrule the live one.
{
  const out = yardStatusByTruck({
    devices: [device("old", "Truck 39275"), device("new", "39275 tractor")],
    statuses: [at("new", 33.70, -84.40, 3)],
    zones: [YARD],
    now: NOW,
  });
  assert.equal(Object.keys(out.byTruck).length, 1);
  assert.equal(out.byTruck["39275"].state, YARD_IN);
  assert.equal(out.counts.yard, 1);
  assert.equal(out.counts.nofix, 0, "the superseded device must not be counted as well");
}

// Between two live fixes, the fresher one.
{
  const out = yardStatusByTruck({
    devices: [device("a", "Truck 500"), device("b", "Truck 500")],
    statuses: [at("a", 34.9, -82.1, 50), at("b", 33.70, -84.40, 2)],
    zones: [YARD],
    now: NOW,
  });
  assert.equal(out.byTruck["500"].state, YARD_IN);
  assert.equal(out.byTruck["500"].ageMinutes, 2);
}

// ------------------------------------------------------- lookup across spellings

{
  const yard = { 39275: { state: YARD_IN, zone: "MGE" } };
  assert.equal(yardEntryFor(yard, "39275").state, YARD_IN);
  assert.equal(yardEntryFor(yard, "39275A").state, YARD_IN, "a roster suffix still finds the device");
  assert.equal(yardEntryFor(yard, "  39275 ").state, YARD_IN);
  assert.equal(yardEntryFor(yard, "99999"), null);
  assert.equal(yardEntryFor(null, "39275"), null);
}

// ------------------------------------------------------------ on the board

const blocks = [
  { blockId: "B-1", drivers: ["Driver One"], startAt: "2026-11-29T07:30", endAt: "2026-11-29T18:00", domicile: "MGE", solo: "Solo1" },
  { blockId: "B-2", drivers: ["Driver Two"], startAt: "2026-11-29T19:30", endAt: "2026-11-30T06:00", domicile: "MGE", solo: "Solo1" },
];
const trucks = [
  { number: "39275", status: TRUCK_OK, category: "Volvo Diesel", domicile: "MGE" },
  { number: "39530", status: TRUCK_OK, category: "Volvo Diesel", domicile: "MGE" },
];
const yard = {
  39275: { state: YARD_OUT, zone: "", ageMinutes: 4 },
  39530: { state: YARD_IN, zone: "MGE Home Yard", ageMinutes: 2 },
};

{
  const plan = planDay({
    blocks, trucks, assignments: { "B-1": "39275" }, day: "2026-11-29", yard,
  });
  const row = plan.rows.find((r) => r.blockId === "B-1");
  assert.equal(row.yard.state, YARD_OUT);
  assert.equal(plan.summary.away, 1);
  assert.equal(plan.summary.atYard, 0);

  // Being away is reported, never warned about: a truck out on the road at two
  // in the afternoon is exactly where it should be for a half past seven block.
  assert.deepEqual(row.issues, [], "a truck on the road is not an issue on its own");
  assert.equal(row.severity, "ok");
  assert.equal(plan.summary.critical, 0);
}

// Without Geotab the board is exactly what it was before.
{
  const plan = planDay({ blocks, trucks, assignments: { "B-1": "39275" }, day: "2026-11-29" });
  assert.equal(plan.rows.find((r) => r.blockId === "B-1").yard, null);
  assert.equal(plan.summary.atYard, null);
  assert.equal(plan.summary.away, null);
}

// The suggester prefers the truck that is already standing in the yard...
{
  const out = suggestAssignments({ blocks, trucks, assignments: {}, day: "2026-11-29", yard });
  assert.equal(out.picks["B-1"], "39530", "the yard truck is handed over first");
}

// ...but only as a tiebreaker. An out-of-service truck in the yard still loses
// to a good one on the road.
{
  const mixed = [
    { number: "39275", status: TRUCK_OK, category: "Volvo Diesel", domicile: "MGE" },
    { number: "39530", status: "Needs confirmation", category: "Volvo Diesel", domicile: "MGE" },
  ];
  const out = suggestAssignments({ blocks, trucks: mixed, assignments: {}, day: "2026-11-29", yard });
  assert.equal(out.picks["B-1"], "39275", "roster status outranks being parked");
}

// And with no Geotab data the old order is untouched.
{
  const a = suggestAssignments({ blocks, trucks, assignments: {}, day: "2026-11-29" });
  assert.equal(a.picks["B-1"], "39275", "lowest number first, as before");
}

// ------------------------------------------ yards this fleet names for itself

// "Home yard" is recognised on its name, but "CLT41" is just a site code --
// indistinguishable from a customer's warehouse -- so the fleet lists it, and
// gives both the word the office actually uses.
{
  const named = parseYardZones('Home yard=MGE, CLT41=CLT');
  assert.equal(named.get("home yard"), "MGE");
  assert.equal(named.get("clt41"), "CLT");
  assert.equal(named.size, 2);

  // Case and spacing in the Geotab name must not matter.
  assert.equal(parseYardZones("  CLT41 = CLT  ").get("clt41"), "CLT");
  // A name on its own is still a yard, just with no relabelling.
  assert.equal(parseYardZones("CLT41").get("clt41"), "");
  // Nothing configured is not an empty yard list by accident.
  assert.equal(parseYardZones("").size, 0);
  assert.equal(parseYardZones(" , ,").size, 0);
}

// The label, not the Geotab name, is what the board ends up showing.
{
  const CLT = { ...YARD, name: "CLT" };
  const out = yardStatusByTruck({
    devices: [device("d1", "Truck 39275")],
    statuses: [at("d1", 33.70, -84.40)],
    zones: [CLT],
    now: NOW,
  });
  assert.equal(out.byTruck["39275"].zone, "CLT");
  assert.equal(yardLabel(out.byTruck["39275"]), "at CLT");
}

// A stale fix OUTSIDE every yard reports no zone -- we must not imply a place
// we never saw it. "Last at MGE" is useful; inventing one would not be.
{
  const out = yardStatusByTruck({
    devices: [device("d1", "39275")],
    statuses: [at("d1", 33.50, -84.10, 300)],   // 5h old, nowhere near the yard
    zones: [YARD],
    now: NOW,
  });
  assert.equal(out.byTruck["39275"].state, YARD_STALE);
  assert.equal(out.byTruck["39275"].zone, "", "a stale fix outside every yard claims no zone");
  assert.equal(yardLabel(out.byTruck["39275"]), "no fix for 5h");
}

console.log("test-yard-status.mjs — all passed");
