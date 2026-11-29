// standalone/yard-snapshot.mjs — a yard reading the standalone board can use.
//
//   node standalone/yard-snapshot.mjs            first account with Geotab creds
//   node standalone/yard-snapshot.mjs triple-j   a named account
//
// The standalone board runs as one HTML page with no server behind it, and its
// sandbox blocks every outbound request, so it cannot call Geotab itself. Nor
// should it: credentials in a page you share by link are credentials anyone
// with the link can read, and a bad login on this fleet once ended in a locked
// account.
//
// So the login happens here, on your own machine, with the credentials already
// in .env. This writes standalone/yard-status.json -- positions only, no
// credentials, nothing but truck numbers and where they are standing -- and
// the board reads that.
//
// One login per run. Nothing retries: a credential error is printed as it is,
// leaving the two-strike block in geotab.mjs the only thing counting failures.

import dotenv from "dotenv";
dotenv.config();

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { listAccounts, getAccountCredentials } from "../db.mjs";
import { yardForAccount } from "../yard-cache.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "yard-status.json");

const wanted = process.argv[2];
const accounts = listAccounts();

const usable = accounts.filter((a) => {
  const creds = getAccountCredentials(a.id);
  return creds && creds.geotab && creds.geotab.database && creds.geotab.username;
});

if (!usable.length) {
  console.error("No account has Geotab credentials. Accounts seen: " +
    (accounts.map((a) => a.id).join(", ") || "none"));
  process.exit(1);
}

const account = wanted
  ? usable.find((a) => a.id === wanted || a.name === wanted)
  : usable[0];

if (!account) {
  console.error(`No account "${wanted}" with Geotab credentials. ` +
    `Try one of: ${usable.map((a) => a.id).join(", ")}`);
  process.exit(1);
}

console.log(`Asking Geotab where ${account.name || account.id}'s trucks are…`);
const result = await yardForAccount(account.id, { force: true });

if (!result.ok) {
  console.error(`\n  ${result.error}`);
  if (result.zonesSeen) console.error(`  Zones Geotab returned: ${result.zonesSeen.join(", ")}`);
  console.error("\nNothing written. Set YARD_ZONES in .env if your yards are named by site code.");
  process.exit(1);
}

// Only what the board needs. No credentials, no driver names, no coordinates
// beyond the zone a truck is standing in.
const snapshot = {
  asOf: result.asOf,
  zones: result.zones,
  counts: result.counts,
  byTruck: Object.fromEntries(
    Object.entries(result.byTruck).map(([key, entry]) => [key, {
      state: entry.state,
      zone: entry.zone,
      ageMinutes: entry.ageMinutes,
    }]),
  ),
};

writeFileSync(out, JSON.stringify(snapshot, null, 2));

const c = snapshot.counts;
console.log(`\n  ${c.yard} in the yard · ${c.out} on the road · ${c.stale + c.nofix} no recent fix`);
console.log(`  yards: ${snapshot.zones.join(", ")}`);
console.log(`\nWrote ${out}`);
console.log("Load it on the board with “Load yard snapshot”, or paste the file's contents there.");
