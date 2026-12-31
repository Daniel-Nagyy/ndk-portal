// The yard page: what is here now, what is coming back next, and the filters.
//
//   node test-yard-board.mjs
import { buildYardBoard, filterBoard } from "./yard-board.mjs";

let passed = 0;
const failures = [];
function ok(label, cond) {
  if (cond) { passed += 1; return; }
  failures.push(label);
}

const NOW = Date.parse("2026-12-26T18:00:00Z");
const at = (hours) => new Date(NOW + hours * 3600_000).toISOString();

const roster = [
  { number: "101", status: "Available", make: "Kenworth",     fuel: "CNG",    body: "Day Cab", vehicle_type: "Solo 2", domicile: "CLT" },
  { number: "102", status: "Available", make: "Freightliner", fuel: "Diesel", body: "Sleeper", vehicle_type: "Solo 2", domicile: "CLT" },
  { number: "103", status: "Available", make: "Volvo",        fuel: "CNG",    body: "Day Cab", vehicle_type: "Team",   domicile: "JEF" },
  { number: "104", status: "Down",      make: "Volvo",        fuel: "Diesel", body: "Sleeper", vehicle_type: "Solo 2", domicile: "CLT" },
  { number: "105", status: "Available", make: "Kenworth",     fuel: "CNG",    body: "Day Cab", vehicle_type: "Solo 2", domicile: "JEF" },
  { number: "106", status: "Available", make: "Volvo",        fuel: "Diesel", body: "Sleeper", vehicle_type: "Team",   domicile: "CLT" },
];

const yardStatus = {
  byTruck: {
    // in the yard
    101: { truck: "101", state: "yard", zone: "CLT", positionAt: at(-0.1), ageMinutes: 6 },
    103: { truck: "103", state: "yard", zone: "JEF", positionAt: at(-0.2), ageMinutes: 12 },
    104: { truck: "104", state: "yard", zone: "CLT", positionAt: at(-0.1), ageMinutes: 5 },
    // out on the road
    102: { truck: "102", state: "out", zone: "", positionAt: at(-0.1), ageMinutes: 4 },
    105: { truck: "105", state: "out", zone: "", positionAt: at(-0.1), ageMinutes: 7 },
    // we do not know
    106: { truck: "106", state: "stale", zone: "", positionAt: at(-9), ageMinutes: 540 },
  },
};

const blocks = [
  // 102 is out and back in 2 hours -- the soonest return
  { block_id: "B-102", start_at: at(-6), end_at: at(2), drivers: ["Terry Lane"], route: "CLT-ATL" },
  // 105 is out and back in 5 hours
  { block_id: "B-105", start_at: at(-3), end_at: at(5), drivers: [{ name: "Van Adrian" }], route: "JEF-SAV" },
  // a block that ended yesterday must not be read as a pending return
  { block_id: "B-OLD", start_at: at(-40), end_at: at(-30), drivers: ["Old Timer"], route: "X" },
  // a block far in the future for a truck that is sitting here
  { block_id: "B-101", start_at: at(20), end_at: at(28), drivers: ["Future Person"], route: "Y" },
];

const assignments = { "B-102": "102", "B-105": "105", "B-OLD": "106", "B-101": "101" };

const board = buildYardBoard({ yardStatus, roster, blocks, assignments, now: NOW });
const row = (n) => board.rows.find((r) => r.truck === n);

// --- counts ---
ok("three trucks are in the yard", board.counts.inYard === 3);
ok("only two of them can be dispatched", board.counts.dispatchable === 2);
ok("two trucks are out", board.counts.out === 2);
ok("one truck is unknown", board.counts.unknown === 1);
ok("every roster truck appears", board.counts.total === 6);

// --- the ordering is the feature ---
const order = board.rows.map((r) => r.truck);
ok("in-yard trucks come first", order.slice(0, 2).every((t) => row(t).presence === "yard"));
ok("the down truck sorts below the usable in-yard ones", order.indexOf("104") === 2);
ok("the soonest return leads the out trucks", order.indexOf("102") < order.indexOf("105"));
ok("unknown-position trucks sort last", order[order.length - 1] === "106");

// --- ETA ---
ok("102 is due back in 2 hours", row("102").etaMinutes === 120);
ok("105 is due back in 5 hours", row("105").etaMinutes === 300);
ok("the ETA says where it came from", row("102").etaSource === "block");
ok("the ETA carries the driver", row("102").blockDrivers === "Terry Lane");
ok("a driver given as an object still reads", row("105").blockDrivers === "Van Adrian");
ok("the ETA carries the block", row("102").blockId === "B-102");
ok("a block that ended yesterday is not an ETA", row("106").etaAt === null);
ok("a truck sitting in the yard shows no return time", row("101").etaMinutes === null);

// --- out of service never reads as ready ---
ok("the down truck is in the yard", row("104").presence === "yard");
ok("but it is not dispatchable", row("104").dispatchable === false);
ok("and it is flagged out of service", row("104").outOfService === true);

// --- filters ---
const f = (filter) => filterBoard(board.rows, filter).map((r) => r.truck);

ok("CNG trucks in the yard", JSON.stringify(f({ fuel: "CNG", presence: "yard" })) === JSON.stringify(["101", "103"]));
ok("CNG in the yard, dispatchable only, CLT",
  JSON.stringify(f({ fuel: "CNG", yard: "CLT", dispatchableOnly: true })) === JSON.stringify(["101"]));
ok("Jefferson yard only", JSON.stringify(f({ yard: "JEF" })) === JSON.stringify(["103"]));
ok("Kenworth anywhere", JSON.stringify(f({ make: "Kenworth" })) === JSON.stringify(["101", "105"]));
ok("Solo 2 in the yard", JSON.stringify(f({ type: "Solo 2", presence: "yard" })) === JSON.stringify(["101", "104"]));
ok("Freightliner", JSON.stringify(f({ make: "Freightliner" })) === JSON.stringify(["102"]));
ok("Volvo", JSON.stringify(f({ make: "Volvo" })) === JSON.stringify(["103", "104", "106"]));
// Filtering keeps the board's own order (here first, then soonest back), so
// this is 104 (in yard), 102 (out, due first), 106 (unknown) -- not 102/104/106.
ok("diesel sleepers, in board order", JSON.stringify(f({ fuel: "Diesel", body: "Sleeper" })) === JSON.stringify(["104", "102", "106"]));
ok("trait filter: cng", JSON.stringify(f({ traits: ["cng"] })) === JSON.stringify(["101", "103", "105"]));
ok("two traits must both hold", JSON.stringify(f({ traits: ["cng", "kenworth"] })) === JSON.stringify(["101", "105"]));
ok("search finds a driver", JSON.stringify(f({ search: "terry" })) === JSON.stringify(["102"]));
ok("search finds a block", JSON.stringify(f({ search: "B-105" })) === JSON.stringify(["105"]));
ok("an empty filter keeps everything", f({}).length === 6);

// A yard filter is about where the truck IS. Truck 105 is domiciled at JEF but
// is out on the road: it must not show on "what is in the Jefferson yard".
ok("a yard filter does not include trucks merely domiciled there", !f({ yard: "JEF" }).includes("105"));

// --- facets come from the fleet, not a hard-coded list ---
ok("makes are offered", JSON.stringify(board.facets.makes) === JSON.stringify(["Freightliner", "Kenworth", "Volvo"]));
ok("fuels are offered", JSON.stringify(board.facets.fuels) === JSON.stringify(["CNG", "Diesel"]));
ok("types are offered", JSON.stringify(board.facets.types) === JSON.stringify(["Solo 2", "Team"]));
ok("only yards that actually hold a truck are offered",
  JSON.stringify(board.facets.yards) === JSON.stringify(["CLT", "JEF"]));

// --- a truck Geotab has never heard of still shows, as unknown ---
const lonely = buildYardBoard({
  yardStatus: { byTruck: {} },
  roster: [{ number: "999", status: "Available", make: "Volvo", fuel: "CNG" }],
  blocks: [], assignments: {}, now: NOW,
});
ok("a truck with no Geotab device is not silently dropped", lonely.rows.length === 1);
ok("and it reads as no position", lonely.rows[0].presence === "nofix");
ok("and it is not dispatchable", lonely.rows[0].dispatchable === false);

// --- an overdue block reads as overdue, not as a future ETA ---
const late = buildYardBoard({
  yardStatus: { byTruck: { 201: { truck: "201", state: "out", zone: "", ageMinutes: 3 } } },
  roster: [{ number: "201", status: "Available" }],
  blocks: [{ block_id: "B-L", start_at: at(-8), end_at: at(-1), drivers: ["Late Person"] }],
  assignments: { "B-L": "201" },
  now: NOW,
});
ok("a block that ended an hour ago still counts as the pending return", late.rows[0].etaMinutes === -60);
ok("and is marked overdue", late.rows[0].etaOverdue === true);

console.log(`${passed} checks passed${failures.length ? `, ${failures.length} FAILED` : ""}`);
for (const f2 of failures) console.log(`  FAILED: ${f2}`);
process.exit(failures.length ? 1 : 0);
