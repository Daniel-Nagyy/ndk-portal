// yard-status.mjs — "where is every truck right now?", for the assignment board.
//
// trucksInYard() in yard.mjs answers a different question: "what can I dispatch
// from the yard", so it returns only the trucks that are both parked in a yard
// zone and fit to drive. The assignment board needs the opposite shape -- a
// state for EVERY truck in the pool, including the ones that are out on the
// road, the ones whose last fix is hours old, and the ones Geotab has never
// heard of. A dispatcher looking at a 19:30 block wants to know that the truck
// he just picked is sitting in Atlanta.
//
// Four states, and the difference between the last two matters:
//
//   yard   inside a yard zone, on a fix we trust
//   out    outside every yard zone, on a fix we trust  -> it is really away
//   stale  last fix is older than maxFixAgeMs          -> we do not know
//   nofix  a device with no position at all            -> we do not know
//
// "stale" and "nofix" are never reported as the truck being away. A Geotab
// outage would otherwise light up the whole board with warnings about trucks
// that are parked right outside the window.
//
// Pure: no Geotab calls, no database. geotab.mjs supplies devices, statuses and
// zones; this decides what they mean.

import { isActiveDevice, pointInPolygon, truckKey } from "./yard.mjs";

export const YARD_IN = "yard";
export const YARD_OUT = "out";
export const YARD_STALE = "stale";
export const YARD_NOFIX = "nofix";

const DEFAULT_MAX_FIX_AGE_MS = 60 * 60 * 1000;

// How sure we are about a truck's state, for picking between two devices that
// claim the same truck number. A live fix beats a stale one; a stale fix beats
// no fix at all.
const CONFIDENCE = { [YARD_IN]: 3, [YARD_OUT]: 3, [YARD_STALE]: 2, [YARD_NOFIX]: 1 };

export function yardStatusByTruck({
  devices,
  statuses,
  zones,
  now = Date.now(),
  maxFixAgeMs = DEFAULT_MAX_FIX_AGE_MS,
} = {}) {
  const statusByDevice = new Map();
  for (const s of statuses || []) {
    const id = s?.device?.id || s?.deviceId;
    if (id) statusByDevice.set(id, s);
  }

  const byTruck = {};
  const counts = { [YARD_IN]: 0, [YARD_OUT]: 0, [YARD_STALE]: 0, [YARD_NOFIX]: 0 };
  let retired = 0;
  let unkeyed = 0;

  for (const device of devices || []) {
    if (!isActiveDevice(device, now)) { retired += 1; continue; }

    // The truck number as the office writes it, dug out of the Geotab device
    // name ("Truck 39275", "39275 Volvo") or its plate.
    const key = truckKey(device.name) || truckKey(device.licensePlate);
    if (!key) { unkeyed += 1; continue; }

    const status = statusByDevice.get(device.id);
    const lat = Number(status?.latitude);
    const lon = Number(status?.longitude);
    const fixAt = status?.dateTime ? Date.parse(status.dateTime) : NaN;
    const ageMs = Number.isFinite(fixAt) ? Math.max(0, now - fixAt) : null;

    let state;
    let zone = "";
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      state = YARD_NOFIX;
    } else {
      // Where the last fix puts it, however old that fix is. A truck whose
      // unit went to sleep in the yard three days ago still has a useful
      // answer -- "last seen at MGE" -- and withholding it was making a parked
      // truck look as unknown as one that vanished on the road. The state
      // stays `stale`: we are saying where it last was, not vouching for now.
      const found = (zones || []).find((z) => pointInPolygon(lat, lon, z?.points));
      zone = found ? String(found.name || "") : "";
      state = (ageMs != null && ageMs > maxFixAgeMs)
        ? YARD_STALE
        : (found ? YARD_IN : YARD_OUT);
    }

    const entry = {
      truck: key,
      state,
      zone,
      // Carried so a reading keyed by Geotab's device -- fuel -- can be joined
      // to the truck number the office uses.
      deviceId: String(device.id || ""),
      geotabName: String(device.name || ""),
      positionAt: status?.dateTime || null,
      ageMinutes: ageMs == null ? null : Math.round(ageMs / 60000),
      latitude: Number.isFinite(lat) ? lat : null,
      longitude: Number.isFinite(lon) ? lon : null,
      // Who Geotab says is in it. Empty means either nobody is logged in or
      // Geotab did not say, which driverKnown separates.
      driverName: String(status?.driverName || ""),
      driverKnown: Boolean(status?.driverKnown),
    };

    // Two devices can carry the same number — a tractor swapped onto a new
    // unit, or an old install never retired. Take the one we are surest of,
    // and between equals the more recent fix, so a decommissioned box with no
    // position cannot overrule the tracker that is actually reporting.
    const existing = byTruck[key];
    if (existing) {
      const better = CONFIDENCE[entry.state] - CONFIDENCE[existing.state] ||
        (existing.ageMinutes == null ? 1 : entry.ageMinutes == null ? -1 : existing.ageMinutes - entry.ageMinutes);
      if (better <= 0) continue;
      counts[existing.state] -= 1;
    }
    byTruck[key] = entry;
    counts[entry.state] += 1;
  }

  return {
    byTruck,
    counts,
    zones: (zones || []).map((z) => String(z?.name || "")).filter(Boolean),
    devices: (devices || []).length,
    skipped: { retired, unkeyed },
    asOf: new Date(now).toISOString(),
  };
}

// Plain English for one truck, for the board and for a Telegram reply.
export function yardLabel(entry) {
  if (!entry) return "not in Geotab";
  switch (entry.state) {
    case YARD_IN: return entry.zone ? `at ${entry.zone}` : "at the yard";
    case YARD_OUT: return "on the road";
    case YARD_STALE: {
      const age = entry.ageMinutes != null ? `no fix for ${hours(entry.ageMinutes)}` : "no recent fix";
      // A truck whose last fix was inside a yard is reported as being at that
      // yard, because that is what it almost always means -- the unit went to
      // sleep where it parked. The qualifier rides along so nobody mistakes it
      // for a live fix.
      return entry.zone ? `at ${entry.zone} (last known, ${age})` : age;
    }
    default: return "no position";
  }
}

function hours(minutes) {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}
