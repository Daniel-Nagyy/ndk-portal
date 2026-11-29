// yard-watch.mjs — keep a current yard reading on disk, without anyone asking.
//
// The portal already holds a Geotab session open for the HOS engine, so asking
// it where the trucks are every few minutes costs one more call and no new
// login. This writes the answer to standalone/yard-status.json, which is what
// the standalone board reads.
//
// Why a file and not just the cache: the standalone board has no server behind
// it. Served from this machine it fetches the file directly; opened as a
// published page it is loaded by hand. Either way the reading is the same one
// the portal's own board shows, so the two can never disagree.
//
// The file holds truck numbers, their state and the zone. No credentials, no
// coordinates, no driver names -- it is written where a web server can reach
// it, so it carries nothing that should not be read.
//
// Nothing here retries. yardForAccount returns a failure rather than throwing,
// and a failed pass simply leaves the previous file in place: stale positions
// with an honest timestamp beat no positions, and the board shows the age.

import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { listAccounts, getAccountCredentials } from "./db.mjs";
import { yardForAccount } from "./yard-cache.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(here, "standalone");

// Five minutes. A truck does not arrive and leave inside one, and it keeps the
// extra Geotab traffic to roughly a tenth of what the HOS engine already makes.
const EVERY_MS = Number(process.env.YARD_SNAPSHOT_MS || 5 * 60_000);

export function yardSnapshotPath(accountId, primary = false) {
  return join(OUT_DIR, primary ? "yard-status.json" : `yard-status.${accountId}.json`);
}

function accountsWithGeotab() {
  return listAccounts().filter((a) => {
    const creds = getAccountCredentials(a.id);
    return creds && creds.geotab && creds.geotab.database && creds.geotab.username;
  });
}

export async function writeYardSnapshot(accountId, { primary = false } = {}) {
  const result = await yardForAccount(accountId, { force: true });
  if (!result.ok) return { ok: false, error: result.error };

  const snapshot = {
    account: accountId,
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

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(yardSnapshotPath(accountId, false), JSON.stringify(snapshot, null, 2));
  // The board asks for yard-status.json with no account in the name, so one
  // account is written there as well -- the only one, or the named one.
  if (primary) writeFileSync(yardSnapshotPath(accountId, true), JSON.stringify(snapshot, null, 2));
  return { ok: true, counts: snapshot.counts };
}

export function startYardWatch() {
  if (EVERY_MS <= 0) {
    console.log("Yard watch disabled (YARD_SNAPSHOT_MS=0)");
    return;
  }

  // Which account's reading answers to the plain yard-status.json. With one
  // Geotab account it is that one; with several, name it, or every account
  // would overwrite the same file in turn.
  const named = String(process.env.YARD_SNAPSHOT_ACCOUNT || "").trim();

  const run = async () => {
    const accounts = accountsWithGeotab();
    if (!accounts.length) return;
    const primaryId = named
      ? (accounts.find((a) => a.id === named || a.name === named) || {}).id
      : (accounts.length === 1 ? accounts[0].id : null);

    for (const account of accounts) {
      try {
        const r = await writeYardSnapshot(account.id, { primary: account.id === primaryId });
        if (!r.ok) console.warn(`Yard watch [${account.name || account.id}]: ${r.error}`);
      } catch (error) {
        console.warn(`Yard watch [${account.name || account.id}] failed:`, error.message || error);
      }
    }
  };

  const loop = async () => {
    await run();
    setTimeout(loop, EVERY_MS);
  };
  // A little after start-up, so it does not race the HOS engine's first pass
  // into the same Geotab login.
  setTimeout(loop, 15_000);
  console.log(`Yard watch started (every ${Math.round(EVERY_MS / 60000)} min → standalone/yard-status.json)`);
}
