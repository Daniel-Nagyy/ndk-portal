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
//   * Recap times are clock times local to the domicile, with no zone on them.
//     They are built as local times here, which is what the portal does
//     everywhere else; on Railway that means the container's clock, and the
//     deployment sets TZ for exactly this reason.
//
// Pure: no database, no Geotab, no clock of its own.

import { truckKey } from "./yard.mjs";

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

// The moment a recap row's tour is scheduled to end, as epoch ms.
export function recapEndMs(row) {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(row?.dailyDate || "").trim());
  const end = clockMinutes(row?.scheduledFinal);
  if (!date || end == null) return null;

  const start = clockMinutes(row?.requestedStart);
  // Past midnight: the finish is on the following day. With no start time to
  // compare against we cannot tell, so the row is taken at face value.
  const dayShift = start != null && end < start ? 1 : 0;

  const d = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]) + dayShift,
    Math.floor(end / 60), end % 60, 0, 0);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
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
