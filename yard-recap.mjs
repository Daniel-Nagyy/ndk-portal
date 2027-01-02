// yard-recap.mjs — what the Daily Recap knows about a truck that is out.
//
// The recap is the office's own record of the day: one row per block, naming
// the driver who took it, the truck he took, and the time the tour is scheduled
// to finish. That last column is the best answer the portal has to "when is
// this truck back", and it is better than the assignment board's, because the
// recap is what dispatch actually did rather than what was planned.
//
// Two things this has to get right:
//
//   * A tour can run past midnight. "Requested start 20:30, scheduled final
//     04:30" is an eight-hour night, not a minus-sixteen-hour one, so a final
//     earlier than the start belongs to the NEXT day. Reading it as the same
//     day would report a truck as nine hours overdue while the driver is still
//     two hours from the yard.
//
//   * Recap times are clock times local to the domicile, with no zone on them,
//     and they are resolved through the operation's timezone rather than the
//     server's. An earlier version built them with the container's clock on the
//     claim that the deployment set TZ -- it does not, the Dockerfile sets no
//     TZ at all, so Railway runs UTC and every recap time landed five hours
//     early. That put the board's "back at" five hours out and fired the
//     not-logged-in alert on night tours hours before the driver had started.
//
// Pure: no database, no Geotab, no clock of its own.

import { truckKey } from "./yard.mjs";
import { zonedToEpoch } from "./hos-coverage.mjs";

// "HH:MM" -> minutes past midnight. Anything else -> null, never 0, so a blank
// column cannot read as midnight and put a truck back in the yard eight hours
// before it is.
export function clockMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

// A wall-clock date, moved by whole days. Done in UTC so the arithmetic cannot
// itself be bent by the server's zone; only the final resolve is zoned.
function shiftDate(dateIso, days) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateIso || "").trim());
  if (!d) return null;
  const ms = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3])) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

// The moment a recap row's tour is scheduled to START, as epoch ms.
export function recapStartMs(row) {
  return zonedToEpoch(String(row?.dailyDate || "").trim(), row?.requestedStart);
}

// The moment a recap row's tour is scheduled to end, as epoch ms.
export function recapEndMs(row) {
  const end = clockMinutes(row?.scheduledFinal);
  if (end == null) return null;

  const start = clockMinutes(row?.requestedStart);
  // Past midnight: the finish is on the following day. With no start time to
  // compare against we cannot tell, so the row is taken at face value.
  const dayShift = start != null && end < start ? 1 : 0;

  const onDate = shiftDate(row?.dailyDate, dayShift);
  if (!onDate) return null;
  return zonedToEpoch(onDate, row?.scheduledFinal);
}

// One entry per truck, from the recap rows for the days around now.
//
// More than one row can name the same truck -- two blocks in a day, or a row
// left over from yesterday. The one that matters is the tour that has not
// finished yet, and failing that the one that finished most recently, because
// that is the trip the truck is coming home from.
export function recapByTruck(rows = [], now = Date.now()) {
  const byTruck = new Map();

  for (const row of rows) {
    const key = truckKey(row?.truck);
    if (!key) continue;
    const driver = String(row?.driverAssigned || "").trim();
    const endMs = recapEndMs(row);
    if (!driver && endMs == null) continue;

    const entry = {
      truck: String(row?.truck || "").trim(),
      driver,
      endMs,
      dailyDate: String(row?.dailyDate || ""),
      // The fuel percent dispatch typed on the recap. Only a fallback: it is
      // what the tank read when the tour was written up, not what it reads now.
      fuel: String(row?.fuel ?? "").trim(),
      requestedStart: String(row?.requestedStart || ""),
      scheduledFinal: String(row?.scheduledFinal || ""),
      blockId: String(row?.blockId || ""),
      tripId: String(row?.tripId || ""),
      recapId: row?.id || "",
    };

    const existing = byTruck.get(key);
    if (!existing || better(entry, existing, now)) byTruck.set(key, entry);
  }

  return byTruck;
}

// An unfinished tour beats a finished one; between two unfinished, the one
// ending soonest; between two finished, the one that ended last.
function better(candidate, incumbent, now) {
  const live = (e) => e.endMs != null && e.endMs >= now;
  if (live(candidate) !== live(incumbent)) return live(candidate);
  if (candidate.endMs == null) return false;
  if (incumbent.endMs == null) return true;
  return live(candidate) ? candidate.endMs < incumbent.endMs : candidate.endMs > incumbent.endMs;
}
