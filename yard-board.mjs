// yard-board.mjs — "what is in the yard right now, and what is coming back next".
//
// Three sources, each already the authority for its own half of the question:
//
//   yardStatusByTruck()  where every truck physically is (Geotab positions
//                        against the yard polygons)
//   truckRoster()        what each truck IS -- fuel, make, body, type, status
//   recaps               who took the truck today and when his tour is due to
//                        finish -- the office's own record of the day, and the
//                        best answer to "when is it back"
//   assign_blocks +      the planned cover, used when the recap has no row for
//   truck_assignments    the truck
//
// Pure: no Geotab calls, no database, no clock of its own. The server supplies
// all three and the current time; this decides what a dispatcher sees.
//
// The ordering is the whole point of the page. A dispatcher asking "what can I
// send out" reads the top of the list and stops reading, so the top has to be
// the trucks that are here, and right below them the one arriving soonest.

import { truckKey } from "./yard.mjs";
import { truckTraits } from "./truck-assign.mjs";
import { YARD_IN, YARD_OUT, YARD_STALE, YARD_NOFIX } from "./yard-status.mjs";
import { recapByTruck } from "./yard-recap.mjs";
import { namesMatch } from "./name-match.mjs";
import { LOW_FUEL_PERCENT } from "./yard-fuel.mjs";

// A block whose end has already passed by more than this is not a pending
// return — the truck should be back, and showing "due 4 hours ago" as an ETA
// reads as if it were still coming.
const OVERDUE_GRACE_MS = 12 * 60 * 60 * 1000;

// The recap's fuel cell is typed by hand, so it arrives as "78", "78%", "~80"
// or blank. Anything that is not a plain percentage is no reading at all.
function recapPercent(value) {
  if (value == null || value === "") return null;
  const digits = String(value).replace(/[^0-9.]/g, "");
  // "n/a" strips to "", and Number("") is 0: an empty tank on a truck nobody
  // measured. Only an actual figure counts.
  if (!digits || digits === ".") return null;
  const n = Number(digits);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return n;
}

export const PRESENCE = {
  [YARD_IN]: "In yard",
  [YARD_OUT]: "Out",
  [YARD_STALE]: "No recent fix",
  [YARD_NOFIX]: "No position",
};

function parseStamp(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// Blocks the dispatcher has given to this truck, soonest-ending first.
function blocksByTruck(blocks, assignments) {
  const byTruck = new Map();
  for (const block of blocks || []) {
    const truck = assignments?.[block?.block_id ?? block?.blockId];
    const key = truckKey(truck);
    if (!key) continue;
    if (!byTruck.has(key)) byTruck.set(key, []);
    byTruck.get(key).push(block);
  }
  for (const list of byTruck.values()) {
    list.sort((a, b) => (parseStamp(a.end_at ?? a.endAt) || 0) - (parseStamp(b.end_at ?? b.endAt) || 0));
  }
  return byTruck;
}

// The block that tells us when this truck is next free: the one running now,
// or failing that the next one to end. A block that ended long ago says
// nothing about where the truck is, so it is ignored.
function pendingBlock(list, now) {
  if (!list || !list.length) return null;

  const running = list.find((block) => {
    const start = parseStamp(block.start_at ?? block.startAt);
    const end = parseStamp(block.end_at ?? block.endAt);
    return start != null && end != null && start <= now && end >= now;
  });
  if (running) return running;

  return list.find((block) => {
    const end = parseStamp(block.end_at ?? block.endAt);
    return end != null && end >= now - OVERDUE_GRACE_MS;
  }) || null;
}

function driversOf(block) {
  if (!block) return "";
  if (Array.isArray(block.drivers) && block.drivers.length) {
    return block.drivers
      .map((d) => (typeof d === "string" ? d : d?.name || ""))
      .filter(Boolean)
      .join(", ");
  }
  if (typeof block.drivers === "string" && block.drivers.trim()) return block.drivers.trim();
  return String(block.driver_label || block.driverLabel || "").trim();
}

// Everything the filter bar can offer, derived from the fleet rather than a
// hard-coded list, so a make nobody has does not appear as a dead option and a
// new one shows up without a code change.
function buildFacets(rows, knownYards = []) {
  const add = (set, value) => {
    const text = String(value || "").trim();
    if (text) set.add(text);
  };
  const makes = new Set();
  const fuels = new Set();
  const types = new Set();
  const bodies = new Set();
  // The yards this fleet HAS, not the ones that happen to have a truck in
  // them right now. Deriving them from the rows made CLT41 disappear from the
  // picker on an evening when everything was at MGE45, which reads as the yard
  // having been removed rather than being empty.
  const yards = new Set(knownYards.map((y) => String(y || "").trim()).filter(Boolean));

  for (const row of rows) {
    add(makes, row.make);
    add(fuels, row.fuel);
    add(types, row.vehicleType);
    add(bodies, row.body);
    if (row.presence === YARD_IN) add(yards, row.zone);
  }

  const sorted = (set) => [...set].sort((a, b) => a.localeCompare(b));
  return { makes: sorted(makes), fuels: sorted(fuels), types: sorted(types), bodies: sorted(bodies), yards: sorted(yards) };
}

export function buildYardBoard({
  yardStatus = {},
  roster = [],
  blocks = [],
  assignments = {},
  recaps = [],
  yards = [],
  fuel = {},
  now = Date.now(),
} = {}) {
  const byTruck = yardStatus.byTruck || {};
  const assignedBlocks = blocksByTruck(blocks, assignments);
  const recapFor = recapByTruck(recaps, now);

  const rows = [];
  for (const truck of roster) {
    const key = truckKey(truck.number);
    if (!key) continue;

    const position = byTruck[key] || null;
    const presence = position ? position.state : YARD_NOFIX;
    const traits = truckTraits({
      category: truck.category, make: truck.make, fuel: truck.fuel,
      body: truck.body, vehicle_type: truck.vehicle_type, notes: truck.notes,
    });

    // "Back at" only means something for a truck that is away. A truck parked
    // in the yard with a block tomorrow is not due back — it is here — and
    // showing tomorrow's block end in that column reads as if it were gone.
    const away = presence !== YARD_IN;
    const block = away ? pendingBlock(assignedBlocks.get(key), now) : null;
    const recap = recapFor.get(key) || null;

    // The recap wins over the planned block: it is what dispatch actually did
    // today, and the block board can still hold a truck that was swapped out.
    // A recap whose tour finished more than the grace window ago says nothing
    // about where the truck is now, exactly as a long-finished block does not.
    const recapEta = away && recap && recap.endMs != null
      && recap.endMs >= now - OVERDUE_GRACE_MS ? recap.endMs : null;
    const blockEta = block ? parseStamp(block.end_at ?? block.endAt) : null;
    const etaMs = recapEta ?? blockEta;

    // Two names for the same seat: the one the office wrote on the recap, and
    // the one Geotab has logged into the unit. They usually agree. When they
    // do not, both are shown -- a truck logged in under someone other than the
    // driver the recap names is the kind of thing dispatch wants to see, not
    // something to resolve silently in favour of either side.
    const recapDriver = recap?.driver || "";
    const geotabDriver = position?.driverName || "";
    const driverMismatch = Boolean(recapDriver && geotabDriver
      && !namesMatch(recapDriver, geotabDriver));

    const status = String(truck.status || "").trim();
    const outOfService = /^(down|unavailable)$/i.test(status);

    // Fuel, keyed by Geotab's device rather than the truck number, because that
    // is how the reading arrives. A truck with no position has no device to
    // look up, which is why the recap's typed figure is kept as a fallback:
    // five of this fleet's units never report fuel to Geotab at all.
    const reading = (position?.deviceId && fuel[position.deviceId]) || null;
    const recapFuel = recapPercent(recap?.fuel);
    const fuelPercent = reading ? reading.percent : recapFuel;
    const fuelSource = reading ? "geotab" : (recapFuel != null ? "recap" : "");

    rows.push({
      truck: truck.number,
      key,
      presence,
      presenceLabel: PRESENCE[presence] || presence,
      zone: position?.zone || "",
      positionAt: position?.positionAt || null,
      fixAgeMinutes: position?.ageMinutes ?? null,
      // Out of service is a property of the truck, not of where it is: a
      // broken truck parked in the yard must never read as ready to dispatch.
      status,
      outOfService,
      dispatchable: presence === YARD_IN && !outOfService,
      make: truck.make || "",
      fuel: truck.fuel || "",
      body: truck.body || "",
      vehicleType: truck.vehicle_type || "",
      category: truck.category || "",
      domicile: truck.domicile || "",
      notes: truck.notes || "",
      traits,
      // ETA, and what it came from, so a dispatcher can tell a real return
      // time from an absence of information.
      etaAt: etaMs ? new Date(etaMs).toISOString() : null,
      etaMinutes: etaMs ? Math.round((etaMs - now) / 60000) : null,
      etaOverdue: Boolean(etaMs && etaMs < now),
      etaSource: etaMs == null ? "" : (recapEta != null ? "recap" : "block"),
      blockId: block ? (block.block_id ?? block.blockId ?? "") : "",
      blockDrivers: driversOf(block),
      blockRoute: block ? String(block.route || "") : "",
      // Drivers. `driver` is the one to show first; the other two are kept so
      // the page can say where it came from and flag a disagreement.
      driver: recapDriver || geotabDriver,
      recapDriver,
      geotabDriver,
      driverSource: recapDriver ? "recap" : (geotabDriver ? "geotab" : ""),
      driverMismatch,
      // A unit Geotab reports as logged out, which is not the same as not
      // knowing: an empty truck in the yard is a truck nobody has taken.
      geotabLoggedOut: Boolean(position?.driverKnown && !geotabDriver),
      // Fuel as a percentage, distinct from `fuel` above, which is the fuel
      // TYPE the roster carries (CNG, Diesel). Null means not reported, which
      // is not the same as empty.
      fuelPercent: fuelPercent == null ? null : Math.round(fuelPercent),
      fuelSource,
      fuelAt: reading?.at || null,
      // A reading can legitimately be days old: a parked truck reports nothing,
      // and nothing is what it burns. Shown with its age rather than hidden.
      fuelAgeMinutes: reading?.ageMinutes ?? null,
      fuelStale: Boolean(reading?.stale),
      fuelLow: fuelPercent != null && fuelPercent < LOW_FUEL_PERCENT,
      recapBlockId: recap?.blockId || "",
      recapTripId: recap?.tripId || "",
      recapFinal: recap?.scheduledFinal || "",
      recapDate: recap?.dailyDate || "",
    });
  }

  sortBoard(rows);

  const counts = {
    inYard: rows.filter((r) => r.presence === YARD_IN).length,
    dispatchable: rows.filter((r) => r.dispatchable).length,
    out: rows.filter((r) => r.presence === YARD_OUT).length,
    unknown: rows.filter((r) => r.presence === YARD_STALE || r.presence === YARD_NOFIX).length,
    total: rows.length,
  };

  return {
    rows, counts,
    facets: buildFacets(rows, yards.length ? yards : (yardStatus.zones || [])),
    generatedAt: new Date(now).toISOString(),
  };
}

// Here first, then whoever arrives soonest. A truck with no ETA is not "soon",
// so it sorts after every truck that has one rather than mixing in as zero.
export function sortBoard(rows) {
  const rank = (row) => {
    if (row.presence === YARD_IN) return row.outOfService ? 1 : 0;
    if (row.presence === YARD_OUT) return 2;
    return 3;
  };

  rows.sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;

    if (ra === 2) {
      const ea = a.etaMinutes, eb = b.etaMinutes;
      if (ea == null && eb != null) return 1;
      if (eb == null && ea != null) return -1;
      if (ea != null && eb != null && ea !== eb) return ea - eb;
    }

    const na = Number(a.truck), nb = Number(b.truck);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a.truck).localeCompare(String(b.truck));
  });
  return rows;
}

// Filtering lives here rather than in the browser so the same rules apply to
// the page, a saved view and any later Telegram command.
export function filterBoard(rows, filter = {}) {
  const want = (value) => String(value || "").trim().toLowerCase();
  const yard = want(filter.yard);
  const make = want(filter.make);
  const fuel = want(filter.fuel);
  const type = want(filter.type);
  const body = want(filter.body);
  const search = want(filter.search);
  const presence = want(filter.presence);
  const traits = (filter.traits || []).map(want).filter(Boolean);

  return rows.filter((row) => {
    // A yard filter is about where a truck IS, so it only ever keeps trucks
    // that are in that yard -- never trucks that are out and merely domiciled
    // there, which would put trucks on a "what can I send now" list that are
    // two hours away.
    if (yard && want(row.zone) !== yard) return false;
    if (presence && want(row.presence) !== presence) return false;
    if (make && want(row.make) !== make) return false;
    if (fuel && want(row.fuel) !== fuel) return false;
    if (type && want(row.vehicleType) !== type) return false;
    if (body && want(row.body) !== body) return false;
    if (filter.dispatchableOnly && !row.dispatchable) return false;
    if (traits.length && !traits.every((t) => row.traits?.[t])) return false;

    if (search) {
      const hay = [row.truck, row.make, row.fuel, row.body, row.vehicleType,
        row.category, row.zone, row.blockId, row.blockDrivers, row.notes,
        row.driver, row.recapDriver, row.geotabDriver, row.recapBlockId]
        .join(" ").toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}
