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
import { readFileSync } from "node:fs";
import { getAccountCredentials } from "./db.mjs";
import { getZones, getVehiclePositions, simplifyError } from "./geotab.mjs";
import { isYardZone } from "./yard.mjs";
import { yardStatusByTruck } from "./yard-status.mjs";

// Yards this fleet actually uses, when their Geotab names do not say so.
//
// isYardZone() recognises a zone called "Home yard", but a real yard is just as
// often its site code -- "CLT41", "ATL40" -- which no pattern can tell from a
// customer's warehouse. So the fleet names its own, and may give each one the
// word the office uses for it, which is what the board shows:
//
//   YARD_ZONES="Home yard=MGE45, CLT41=CLT41"
//
// The part before "=" is the Geotab zone name, matched exactly but ignoring
// case and outside spacing. The part after is optional and is only a label.
//
// Setting it is also a statement that these are ALL the yards: when it is set,
// nothing else counts, whatever its name or type. Triple J runs two yards and
// its Geotab database is Amazon's, which is full of zones called things like
// "MDW5-OSY1-NODE" that the pattern reads as yards -- so a board built on the
// patterns reported trucks as parked at home while they sat at a delivery
// node. The fleet's own list is the one that is right.
export function parseYardZones(raw = process.env.YARD_ZONES || "") {
  const byName = new Map();
  for (const piece of String(raw).split(",")) {
    const [name, label] = piece.split("=");
    const key = String(name || "").trim().toLowerCase();
    if (!key) continue;
    byName.set(key, String(label || "").trim());
  }
  return byName;
}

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
  return {
    ok: true,
    stale: Date.now() - hit.fetchedAt > TTL_MS,
    fetchedAt: new Date(hit.fetchedAt).toISOString(),
    ...hit.data
  };
}

// Always resolves. The board is useful without Geotab, so a failure comes back
// as { ok: false, error } rather than throwing and taking the page with it.
// Local testing only. Geotab positions cannot be faked through the normal
// path, so without this the yard page can only be exercised against a live
// fleet. Guarded twice: the variable must be set AND the process must not be
// production, so setting it by accident on Railway does nothing.
//
//   YARD_FIXTURE=./data/yard-fixture.json npm start
function yardFixture() {
  const path = process.env.YARD_FIXTURE;
  if (!path || process.env.NODE_ENV === "production") return null;
  try {
    const raw = readFileSync(path, "utf8");
    const data = JSON.parse(raw);
    return { ok: true, stale: false, fixture: true, fetchedAt: new Date().toISOString(), ...data };
  } catch (error) {
    return { ok: false, error: `YARD_FIXTURE could not be read: ${error.message}` };
  }
}

export async function yardForAccount(accountId, { force = false } = {}) {
  const fixture = yardFixture();
  if (fixture) return fixture;

  const hit = cache.get(accountId);
  const age = hit ? Date.now() - hit.fetchedAt : Infinity;
  if (!force && hit && age < TTL_MS) {
    return { ok: true, stale: false, fetchedAt: new Date(hit.fetchedAt).toISOString(), ...hit.data };
  }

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

      // The fleet's own list when it has one, the name and type patterns
      // otherwise. The label replaces the Geotab name on the board, so a
      // dispatcher reads "at MGE45" rather than Geotab's "Home yard".
      const named = parseYardZones();
      const zones = zonesAll
        .filter((z) => named.size
          ? named.has(String(z?.name || "").trim().toLowerCase())
          : isYardZone(z))
        .map((z) => {
          const label = named.get(String(z?.name || "").trim().toLowerCase());
          return label ? { ...z, name: label } : z;
        });
      if (!zones.length) {
        return {
          ok: false,
          error: "No Geotab zone looks like a yard. Either name one with \u201cyard\u201d, \u201cdomicile\u201d "
            + "or \u201cterminal\u201d in it, set its zone type to Home, or list the ones you use in "
            + "YARD_ZONES (for example: YARD_ZONES=\"Home yard=MGE45, CLT41=CLT41\").",
          zonesSeen: zonesAll.map((z) => z.name || "(unnamed)"),
        };
      }

      const data = yardStatusByTruck({
        devices: positions.devices,
        statuses: positions.statuses,
        zones,
      });
      const fetchedAt = Date.now();
      cache.set(accountId, { data, fetchedAt });
      return { ok: true, stale: false, fetchedAt: new Date(fetchedAt).toISOString(), ...data };
    } catch (error) {
      // Never an empty reason. simplifyError can come back blank on an error
      // it does not recognise, and the page then showed "Geotab did not
      // answer" over a failure that had a perfectly good message on it.
      const message = simplifyError(error) || String(error?.message || error || "")
        || "Geotab did not answer.";
      // Stale positions, clearly labelled, beat no positions at all: a truck
      // that was in the yard twelve minutes ago is still worth knowing about.
      if (hit && age < STALE_MS) {
        return {
          ok: true, stale: true, error: message,
          fetchedAt: new Date(hit.fetchedAt).toISOString(),
          ...hit.data
        };
      }
      return { ok: false, error: message };
    } finally {
      inFlight.delete(accountId);
    }
  })();

  inFlight.set(accountId, promise);
  return promise;
}
