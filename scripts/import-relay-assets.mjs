// Import a fleet roster from a Relay "Assets" page, pasted to a text file.
//
//   node scripts/import-relay-assets.mjs <accountId> <file.txt>           # dry run
//   node scripts/import-relay-assets.mjs <accountId> <file.txt> --apply
//
// Relay's asset table carries exactly the columns the roster stores -- type,
// ownership, make, body, fuel, owner, license, VIN, status -- which
// scripts/import-geotab-trucks.mjs cannot supply, because Geotab only knows a
// device name. Those traits are what the Yard page filters on (CNG in the
// yard, sleeper, Kenworth), so a Geotab-only roster filters on nothing.
//
// Paste the whole page, every page of it, into one file. The parser reads the
// asset rows and ignores the surrounding furniture (headers, "52 Results",
// pagination, "New Work Request").
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { getAccount, truckRoster, listDownTrucks, upsertDownTruck } from "../db.mjs";

const newTruckId = () => `truck_${randomBytes(8).toString("hex")}`;

const [accountId, file] = process.argv.slice(2);
const apply = process.argv.includes("--apply");
if (!accountId || !file) {
  console.error("Usage: node scripts/import-relay-assets.mjs <accountId> <file.txt> [--apply]");
  process.exit(1);
}
const account = getAccount(accountId);
if (!account) { console.error(`No account with id "${accountId}"`); process.exit(1); }

// One asset: a link whose text is the asset id, then the descriptive lines,
// then a tab-separated row ending in "lat, lon", then the status.
export function parseRelayAssets(text) {
  const rows = [];
  const problems = [];
  // Split on the asset-id link that starts each row.
  const chunks = String(text).split(/^\[([^\]\n]+)\]\([^)]*\)/m);
  for (let i = 1; i < chunks.length; i += 2) {
    const assetId = chunks[i].trim();
    const body = chunks[i + 1] || "";
    const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
    // The tab-separated line is the one carrying the VIN and coordinates.
    const dataLine = lines.find((l) => l.includes("\t"));
    if (!dataLine) { problems.push(`${assetId}: no data row`); continue; }
    const before = lines.slice(0, lines.indexOf(dataLine));
    const [fuel, owner, license, vin, location] = dataLine.split("\t").map((c) => c.trim());
    const after = lines.slice(lines.indexOf(dataLine) + 1);
    const status = (after[0] || "").trim();
    rows.push({
      truckNumber: assetId,
      vehicleType: before[0] || "",      // Tractor
      ownership: before[1] || "",        // Fleet / Permaloaner
      make: before[2] || "",             // Volvo / Kenworth / ...
      body: before[3] || "",             // Day cab / Sleeper
      fuel: fuel || "",
      owner: owner || "",
      license: license || "",
      vin: vin || "",
      location: location || "",
      status: /^(active|unavailable|down|out of service)$/i.test(status) ? status : "",
    });
  }
  return { rows, problems };
}

const { rows, problems } = parseRelayAssets(readFileSync(file, "utf8"));
for (const p of problems) console.warn(`  ! ${p}`);

// A roster row keyed twice means the Yard page resolves a truck to the worse
// of two statuses, so refuse a file that repeats an asset.
const seen = new Map();
for (const r of rows) {
  if (seen.has(r.truckNumber)) {
    console.error(`Duplicate asset "${r.truckNumber}" in ${file} — fix the paste and re-run.`);
    process.exit(1);
  }
  seen.set(r.truckNumber, r);
}

// listDownTrucks, not truckRoster: the roster view drops the row id, and
// upsertDownTruck keys its ON CONFLICT on it. Passing an undefined id stores
// SQL NULL, and SQLite counts every NULL primary key as distinct -- so each
// "update" silently inserted a second row for the same truck, and the Yard
// page would then resolve one truck to two different statuses.
const existing = new Map(listDownTrucks(accountId)
  .map((t) => [String(t.truckNumber || "").toUpperCase().replace(/\s+/g, ""), t]));

const tally = { Active: 0, Unavailable: 0, other: 0 };
for (const r of rows) tally[r.status] != null ? (tally[r.status] += 1) : (tally.other += 1);

console.log(`${account.name} (${accountId})`);
console.log(`  parsed      : ${rows.length} asset(s) from ${file}`);
console.log(`  roster now  : ${existing.size}`);
console.log(`  status      : ${JSON.stringify(tally)}`);
console.log(`  makes       : ${JSON.stringify(count(rows, "make"))}`);
console.log(`  fuel        : ${JSON.stringify(count(rows, "fuel"))}`);
console.log(`  body        : ${JSON.stringify(count(rows, "body"))}`);
const missingVin = rows.filter((r) => !/^[A-HJ-NPR-Z0-9]{17}$/i.test(r.vin));
if (missingVin.length) console.log(`  odd VIN     : ${missingVin.map((r) => r.truckNumber).join(", ")}`);

function count(list, key) {
  const out = {};
  for (const r of list) out[r[key] || "(blank)"] = (out[r[key] || "(blank)"] || 0) + 1;
  return out;
}

if (!apply) {
  console.log("\nDry run. Re-run with --apply to write these rows.");
  process.exit(0);
}

let added = 0;
let updated = 0;
for (const r of rows) {
  const key = r.truckNumber.toUpperCase().replace(/\s+/g, "");
  const hit = existing.get(key);
  const id = hit?.id || newTruckId();
  if (!id) throw new Error(`refusing to write ${r.truckNumber} with no row id`);
  upsertDownTruck({
    id,
    accountId,
    truckNumber: r.truckNumber,
    status: r.status || "Active",
    vehicleType: r.vehicleType,
    ownership: r.ownership,
    make: r.make,
    body: r.body,
    fuel: r.fuel,
    owner: r.owner,
    license: r.license,
    vin: r.vin,
  });
  hit ? (updated += 1) : (added += 1);
}
console.log(`\nAdded ${added}, updated ${updated}. Roster is now ${truckRoster(accountId).length} truck(s).`);
