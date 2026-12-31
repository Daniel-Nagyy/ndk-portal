// Local-only: a Triple J account with two yards, a truck pool, today's blocks
// and a fake set of Geotab positions, so the Yard page can be exercised without
// touching a real fleet.
//
//   node scripts/seed-local-yard.mjs
//   YARD_FIXTURE=./data/yard-fixture.json npm start
//
// Refuses to run against a production database: this writes invented trucks and
// blocks, and doing that to the real account would corrupt the assignment board.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createAccount, getAccount, createUser, getUserByEmail,
  upsertDownTruck, saveAssignBlocks, setTruckAssignments, listDownTrucks, deleteDownTruck,
} from "../db.mjs";

if (process.env.NODE_ENV === "production") {
  console.error("Refusing to seed demo data with NODE_ENV=production.");
  process.exit(1);
}

const ACCOUNT_ID = "triple-j-local";
const EMAIL = "yard@local.test";
const PASSWORD = "YardTest!2026";

// ---------------------------------------------------------------- account
let account = getAccount(ACCOUNT_ID);
if (!account) {
  account = createAccount({ name: "Triple J (local)" });
  console.log(`account created: ${account.id}`);
} else {
  console.log(`account exists: ${account.id}`);
}

let user = getUserByEmail(EMAIL);
if (!user) {
  user = createUser({
    accountId: account.id, email: EMAIL, name: "Yard Tester",
    role: "dispatcher", password: PASSWORD,
  });
  console.log(`user created: ${EMAIL}`);
} else {
  console.log(`user exists: ${EMAIL}`);
}

// ---------------------------------------------------------------- the pool
// Spread across both yards, both fuels, three makes, two types, so every
// filter on the page has something to find and something to exclude.
const TRUCKS = [
  { truckNumber: "4101", status: "Available", make: "Kenworth",     fuel: "CNG",    body: "Day Cab", vehicleType: "Solo 2", domicile: "CLT" },
  { truckNumber: "4102", status: "Available", make: "Freightliner", fuel: "Diesel", body: "Sleeper", vehicleType: "Solo 2", domicile: "CLT" },
  { truckNumber: "4103", status: "Available", make: "Volvo",        fuel: "CNG",    body: "Day Cab", vehicleType: "Team",   domicile: "CLT" },
  { truckNumber: "4104", status: "Down",      make: "Volvo",        fuel: "Diesel", body: "Sleeper", vehicleType: "Solo 2", domicile: "CLT", issue: "DPF fault" },
  { truckNumber: "4105", status: "Available", make: "Kenworth",     fuel: "CNG",    body: "Day Cab", vehicleType: "Solo 2", domicile: "CLT" },
  { truckNumber: "4201", status: "Available", make: "Freightliner", fuel: "CNG",    body: "Day Cab", vehicleType: "Solo 2", domicile: "JEF" },
  { truckNumber: "4202", status: "Available", make: "Volvo",        fuel: "Diesel", body: "Sleeper", vehicleType: "Team",   domicile: "JEF" },
  { truckNumber: "4203", status: "Available", make: "Kenworth",     fuel: "Diesel", body: "Day Cab", vehicleType: "Solo 2", domicile: "JEF" },
  { truckNumber: "4204", status: "Available", make: "Volvo",        fuel: "CNG",    body: "Sleeper", vehicleType: "Solo 2", domicile: "JEF" },
  { truckNumber: "4205", status: "Unavailable", make: "Freightliner", fuel: "Diesel", body: "Day Cab", vehicleType: "Team", domicile: "JEF", issue: "No driver" },
];
// upsertTrucks() only carries number/status/category/domicile, and the page
// filters on make, fuel, body and type -- so write the full row instead.
// Re-running the seed must not leave two rows per truck: the yard lookup
// resolves duplicates to the worst status, which would quietly mark trucks
// down. Clear this account's rows first.
for (const existing of listDownTrucks(account.id)) deleteDownTruck(existing.id);

TRUCKS.forEach((t, i) => {
  upsertDownTruck({
    id: `truck_local_${t.truckNumber}`,
    accountId: account.id,
    truckNumber: t.truckNumber,
    status: t.status,
    make: t.make,
    fuel: t.fuel,
    body: t.body,
    vehicleType: t.vehicleType,
    issue: t.issue || "",
    owner: t.domicile,
  });
});
console.log(`roster: ${TRUCKS.length} trucks`);

// ---------------------------------------------------------------- positions
// What Geotab would have said. byTruck is exactly yardStatusByTruck()'s shape.
const now = Date.now();
const iso = (minutesAgo) => new Date(now - minutesAgo * 60000).toISOString();

const POSITIONS = {
  // In the CLT yard
  4101: { state: "yard", zone: "CLT", ageMinutes: 4 },
  4104: { state: "yard", zone: "CLT", ageMinutes: 9 },   // down: in the yard but not dispatchable
  4105: { state: "yard", zone: "CLT", ageMinutes: 2 },
  // In the Jefferson yard
  4201: { state: "yard", zone: "Jefferson", ageMinutes: 6 },
  4204: { state: "yard", zone: "Jefferson", ageMinutes: 15 },
  // Out on the road
  4102: { state: "out", zone: "", ageMinutes: 3 },
  4103: { state: "out", zone: "", ageMinutes: 5 },
  4202: { state: "out", zone: "", ageMinutes: 8 },
  4203: { state: "out", zone: "", ageMinutes: 2 },
  // We genuinely do not know
  4205: { state: "stale", zone: "", ageMinutes: 420 },
};

const byTruck = {};
const counts = { yard: 0, out: 0, stale: 0, nofix: 0 };
for (const [truck, p] of Object.entries(POSITIONS)) {
  byTruck[truck] = {
    truck, state: p.state, zone: p.zone,
    geotabName: `Truck ${truck}`,
    positionAt: iso(p.ageMinutes),
    ageMinutes: p.ageMinutes,
    latitude: 35.2 + Math.random() * 0.4,
    longitude: -80.8 - Math.random() * 0.4,
  };
  counts[p.state] += 1;
}

mkdirSync("data", { recursive: true });
const fixturePath = path.join("data", "yard-fixture.json");
writeFileSync(fixturePath, JSON.stringify({ byTruck, counts }, null, 2));
console.log(`positions fixture: ${fixturePath}`);

// ---------------------------------------------------------------- blocks
// Returns staggered across the evening so the "soonest back" ordering has
// something real to order, plus one block that is already overdue.
const stamp = (hoursFromNow) => new Date(now + hoursFromNow * 3600_000).toISOString();
const day = new Date(now).toISOString().slice(0, 10);

const BLOCKS = [
  { blockId: "B-TJ-4102", driverLabel: "Terry Lane",    drivers: ["Terry Lane"],    route: "CLT41 - ATL40", startAt: stamp(-6),  endAt: stamp(1.5) },
  { blockId: "B-TJ-4103", driverLabel: "Van Adrian",    drivers: ["Van Adrian"],    route: "CLT9 - CLT4",   startAt: stamp(-4),  endAt: stamp(3)   },
  { blockId: "B-TJ-4202", driverLabel: "Candace Young", drivers: ["Candace Young"], route: "JEF - SAV",     startAt: stamp(-9),  endAt: stamp(6)   },
  // overdue: should have been back an hour ago
  { blockId: "B-TJ-4203", driverLabel: "Rome Camp",     drivers: ["Rome Camp"],     route: "JEF - CLT",     startAt: stamp(-11), endAt: stamp(-1)  },
];

saveAssignBlocks(account.id, BLOCKS.map((b) => ({
  ...b,
  startDate: day,
  endDate: day,
  carrier: "Triple J",
  domicile: b.route.split(" - ")[0],
  minutes: 480,
  spanDays: 1,
  stops: [],
  solo: "Solo 2",
})));

setTruckAssignments(account.id, {
  "B-TJ-4102": "4102",
  "B-TJ-4103": "4103",
  "B-TJ-4202": "4202",
  "B-TJ-4203": "4203",
}, user.id);
console.log(`blocks: ${BLOCKS.length}, all assigned`);

console.log(`
Ready. Start the server with the fixture:

  YARD_FIXTURE=./data/yard-fixture.json npm start

Then sign in:

  email     ${EMAIL}
  password  ${PASSWORD}

Expect: 5 in the yard (4 ready, 4104 is down), 4 out, 1 unknown.
Soonest back is 4102 (~1h30), then 4103 (~3h), then 4202 (~6h).
4203 shows as overdue. The yard picker offers CLT and Jefferson.
`);
