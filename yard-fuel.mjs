// yard-fuel.mjs — the newest fuel reading for each vehicle, and how to say it.
//
// Pure: no Geotab calls, no database, no clock of its own.
//
// Geotab answers fuel as a stream of StatusData records rather than a current
// value, so picking the newest per device is this module's whole job. Two
// things make that less obvious than it sounds:
//
//   - A reading can be days old. A truck only reports while its engine runs,
//     so a unit parked over a holiday weekend keeps its Friday reading. That
//     is still the right answer for "what can I send out" -- nobody burned any
//     fuel in the meantime -- but it must be shown as the old reading it is,
//     never as a live one.
//   - Not every unit reports at all. Measured on the real fleet, 47 of 52 do.
//     A truck with no reading must read as "not reported", which is different
//     from a truck reading zero.

// Below this a truck cannot be sent out on a full tour without fuelling first.
// Matches the threshold the daily recap already warns drivers at, so the board
// and the driver's message cannot disagree about what counts as low.
export const LOW_FUEL_PERCENT = 60;

// A reading older than this is shown with its age spelled out. Inside it, the
// truck has reported since the last shift change and the number needs no
// qualifying.
export const FUEL_FRESH_MS = 12 * 60 * 60 * 1000;

// Geotab has been seen to answer a percentage as 0-1 on some unit types rather
// than 0-100. Measured on this fleet it is 0-100 (observed 0.4 .. 100.0), and a
// genuine 0.4% is indistinguishable from 0.4 meaning 40%, so no rescaling is
// attempted -- guessing would turn a nearly empty truck into a half-full one.
// Anything outside 0-100 is dropped rather than clamped: a number we cannot
// explain is not a fuel level.
function percentOf(value) {
  // Number(null) and Number("") are both 0, so a reading Geotab simply did not
  // send would otherwise arrive as an empty tank -- the one wrong answer that
  // would have a dispatcher send a fueller to a full truck.
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n > 100) return null;
  return n;
}

// Newest reading per device. Records arrive in no promised order, so every one
// is compared rather than trusting the last to win.
export function latestFuelByDevice(records, now = Date.now()) {
  const byDevice = new Map();
  for (const r of records || []) {
    const deviceId = String(r?.deviceId || r?.device?.id || "");
    if (!deviceId) continue;
    const percent = percentOf(r?.data);
    if (percent == null) continue;
    const at = r?.dateTime ? Date.parse(r.dateTime) : NaN;
    if (!Number.isFinite(at)) continue;
    // A reading stamped in the future is a clock problem on the unit, not a
    // newer reading; letting it win would pin the truck to a wrong number.
    if (at > now + 60 * 60 * 1000) continue;
    const prior = byDevice.get(deviceId);
    if (prior && prior.at >= at) continue;
    byDevice.set(deviceId, { percent, at });
  }

  const out = {};
  for (const [deviceId, { percent, at }] of byDevice) {
    out[deviceId] = {
      percent,
      at: new Date(at).toISOString(),
      ageMinutes: Math.max(0, Math.round((now - at) / 60000)),
      stale: now - at > FUEL_FRESH_MS,
      low: percent < LOW_FUEL_PERCENT,
    };
  }
  return out;
}

// How a fuel reading reads on the board. Whole percent: the tenths Geotab
// sends are false precision on a tank sender.
export function fuelLabel(reading) {
  if (!reading || reading.percent == null) return "";
  return `${Math.round(reading.percent)}%`;
}
