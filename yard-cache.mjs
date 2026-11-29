// yard-cache.mjs — one Geotab position fetch per account, shared.
//
// Opening the assignment board must not start a Geotab login of its own. Two
// dispatchers refreshing at once would otherwise be two logins, on top of the
// alert engine's poll, and Geotab answers a login that is hammered by refusing
// it -- which on this fleet once ended in a locked account. So: one in-flight
// fetch per account, a short TTL, and a clearly-marked stale answer when the
// fetch fails rather than a blank board.
//
// Nothing here retries. A credential error is returned as it is, so the
// two-strike auth block in geotab.mjs stays the only thing counting failures.
import { getAccountCredentials } from "./db.mjs";
import { getZones, getVehiclePositions, simplifyError } from "./geotab.mjs";
import { isYardZone } from "./yard.mjs";
import { yardStatusByTruck } from "./yard-status.mjs";

const TTL_MS = Number(process.env.YARD_CACHE_TTL_MS || 90_000);
const STALE_MS = Number(process.env.YARD_STALE_MS || 20 * 60_000);

const cache = new Map();    // accountId -> { data, fetchedAt }
const inFlight = new Map(); // accountId -> Promise

export function clearYardCache(accountId = null) {
  if (accountId) cache.delete(accountId); else cache.clear();
}

// What is already known, without starting a fetch. Assigning a truck or
// clearing a day re-renders the board, and those clicks must not sit waiting on
// a Geotab round trip; they show the positions the last load brought back.
export function peekYard(accountId) {
  const hit = cache.get(accountId);
  if (!hit) return null;
  return { ok: true, stale: Date.now() - hit.fetchedAt > TTL_MS, ...hit.data };
}

// Always resolves. The board is useful without Geotab, so a failure comes back
// as { ok: false, error } rather than throwing and taking the page with it.
export async function yardForAccount(accountId, { force = false } = {}) {
  const hit = cache.get(accountId);
  const age = hit ? Date.now() - hit.fetchedAt : Infinity;
  if (!force && hit && age < TTL_MS) return { ok: true, stale: false, ...hit.data };

  if (inFlight.has(accountId)) return inFlight.get(accountId);

  const promise = (async () => {
    try {
      const creds = getAccountCredentials(accountId);
      if (!creds || !creds.geotab || !creds.geotab.database || !creds.geotab.username) {
        return { ok: false, error: "No Geotab credentials on this account." };
      }

      const [zonesAll, positions] = await Promise.all([
        getZones(creds.geotab),
        getVehiclePositions(creds.geotab),
      ]);

      const zones = zonesAll.filter((z) => isYardZone(z));
      if (!zones.length) {
        return {
          ok: false,
          error: "No Geotab zone looks like a yard. Name one with “yard”, “domicile” or "
            + "“terminal” in it, or set its zone type to Home.",
          zonesSeen: zonesAll.map((z) => z.name || "(unnamed)"),
        };
      }

      const data = yardStatusByTruck({
        devices: positions.devices,
        statuses: positions.statuses,
        zones,
      });
      cache.set(accountId, { data, fetchedAt: Date.now() });
      return { ok: true, stale: false, ...data };
    } catch (error) {
      const message = simplifyError(error);
      // Stale positions, clearly labelled, beat no positions at all: a truck
      // that was in the yard twelve minutes ago is still worth knowing about.
      if (hit && age < STALE_MS) {
        return { ok: true, stale: true, error: message, ...hit.data };
      }
      return { ok: false, error: message };
    } finally {
      inFlight.delete(accountId);
    }
  })();

  inFlight.set(accountId, promise);
  return promise;
}
