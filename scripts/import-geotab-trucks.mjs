// Import the vehicles a Geotab login can see into an account's truck roster.
//
//   node scripts/import-geotab-trucks.mjs <accountId>            # dry run
//   node scripts/import-geotab-trucks.mjs <accountId> --apply
//
// The Yard page walks the roster and looks each truck up in the Geotab
// positions, so a vehicle that reports to Geotab but has no roster row is
// invisible on the board. This fills the roster from Geotab itself.
//
// It imports what THIS LOGIN returns, nothing wider. On a shared database
// (amazon_mm_na) that is still only as narrow as the login's own group scope,
// so check the dry run before applying: a vehicle belonging to another carrier
// on the same database would be imported into this account's fleet.
//
// Vehicles whose Geotab name has no 3+ digit run are skipped. truckKey() is
// what joins a roster row to a position, so a row it cannot key could never
// show a position anyway.
import { getAccountCredentials, getAccount, truckRoster, upsertTrucks } from "../db.mjs";
import { getVehiclePositions } from "../geotab.mjs";
import { truckKey } from "../yard.mjs";

const accountId = process.argv[2];
const apply = process.argv.includes("--apply");
if (!accountId) {
  console.error("Usage: node scripts/import-geotab-trucks.mjs <accountId> [--apply]");
  process.exit(1);
}
const account = getAccount(accountId);
if (!account) { console.error(`No account with id "${accountId}"`); process.exit(1); }

const creds = getAccountCredentials(accountId).geotab;
if (!creds.database || !creds.username) {
  console.error(`${account.name} has no Geotab credentials.`);
  process.exit(1);
}

const positions = await getVehiclePositions(creds);
const existing = new Set(truckRoster(accountId).map((t) => String(t.number).toUpperCase().replace(/\s+/g, "")));

const keep = [];
const skipped = [];
for (const d of positions.devices) {
  const name = String(d.name || "").trim();
  if (!name) continue;
  if (!truckKey(name)) { skipped.push(name); continue; }
  keep.push({ number: name, notes: `imported from Geotab ${creds.database}` });
}

const fresh = keep.filter((t) => !existing.has(t.number.toUpperCase().replace(/\s+/g, "")));
console.log(`${account.name} (${accountId})`);
console.log(`  Geotab returned : ${positions.devices.length} vehicle(s), ${positions.statuses.length} reporting`);
console.log(`  roster already  : ${existing.size}`);
console.log(`  would add       : ${fresh.length}`);
if (skipped.length) console.log(`  skipped (no truck number in the name): ${skipped.join(", ")}`);
console.log(`\n  ${fresh.map((t) => t.number).join(", ") || "(nothing new)"}\n`);

if (!apply) {
  console.log("Dry run. Re-run with --apply to write these rows.");
  process.exit(0);
}
const result = upsertTrucks(accountId, keep);
console.log(`Imported: ${JSON.stringify(result)}`);
console.log(`Roster is now ${truckRoster(accountId).length} truck(s).`);
