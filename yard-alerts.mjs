// yard-alerts.mjs — the two things about a truck that are worth waking the
// focus group for.
//
//   truck-swap      the recap gave the driver one truck and Geotab has him in
//                   another. Dispatch is tracking hours, fuel and maintenance
//                   against a truck he is not in, and the truck they think is
//                   free is gone.
//
//   truck-nologin   the recap says his tour is under way, and Geotab has him
//                   logged into nothing at all. His hours are not being
//                   recorded against any unit, which is a DOT problem before
//                   it is a dispatch one.
//
// Both are only raised for a tour that is ACTUALLY RUNNING. A driver who has
// not started yet is not in the wrong truck, he is in no truck, and alerting
// on tomorrow's plan at three in the morning is how a focus group gets muted.
//
// Pure: no database, no Geotab, no clock of its own, no sending. The caller
// supplies the reading and decides what to do with what comes back.

import { truckKey } from "./yard.mjs";
import { namesMatch, isPlaceholderName } from "./name-match.mjs";
import { recapEndMs, recapStartMs } from "./yard-recap.mjs";

export const TRUCK_SWAP = "truck-swap";
export const TRUCK_NOLOGIN = "truck-nologin";

// A tour is still "running" for a while after its scheduled final: the driver
// is on his way in, and that is exactly when a wrong truck still matters.
const DEFAULT_END_GRACE_MS = 2 * 60 * 60 * 1000;

// And it is not running the moment the clock says so -- a driver logs into the
// unit at the yard a few minutes before he pulls out. Alerting in that gap
// would fire on every tour in the fleet, every morning. Twenty minutes past
// the start is the window dispatch asked for: long enough that a driver still
// walking to his truck is not reported, short enough to be worth acting on.
const DEFAULT_START_GRACE_MS = 20 * 60 * 1000;

// Every truck this driver is logged into, as Geotab has it.
function trucksLoggedInto(byTruck, driver) {
  const found = [];
  for (const [key, entry] of Object.entries(byTruck || {})) {
    if (!entry?.driverName) continue;
    if (namesMatch(driver, entry.driverName)) found.push({ key, entry });
  }
  return found;
}

export function yardAlertsFor({
  byTruck = {},
  recaps = [],
  now = Date.now(),
  startGraceMs = DEFAULT_START_GRACE_MS,
  endGraceMs = DEFAULT_END_GRACE_MS,
} = {}) {
  const alerts = [];

  for (const row of recaps) {
    const driver = String(row?.driverAssigned || "").trim();
    const assigned = String(row?.truck || "").trim();
    const assignedKey = truckKey(assigned);
    // A row with no driver, no truck, or a placeholder name ("TBD", "OPEN")
    // is a row dispatch has not filled in yet, not a driver in the wrong truck.
    if (!driver || !assignedKey || isPlaceholderName(driver)) continue;

    const startMs = recapStartMs(row);
    const endMs = recapEndMs(row);
    // No start time means we cannot tell whether he has gone yet, and guessing
    // would alert on a block that has not begun.
    if (startMs == null) continue;
    if (now < startMs + startGraceMs) continue;
    if (endMs != null && now > endMs + endGraceMs) continue;

    const base = {
      driver,
      assignedTruck: assigned,
      assignedKey,
      recapId: row?.id || "",
      blockId: String(row?.blockId || ""),
      dailyDate: String(row?.dailyDate || ""),
      requestedStart: String(row?.requestedStart || ""),
      scheduledFinal: String(row?.scheduledFinal || ""),
    };

    const loggedInto = trucksLoggedInto(byTruck, driver);

    if (!loggedInto.length) {
      // Only when Geotab is actually answering for this fleet. If no unit in
      // the whole account reports a driver, the ELD feed is down and every
      // driver would be alerted as logged out.
      if (!anyDriverReported(byTruck)) continue;
      alerts.push({ ...base, kind: TRUCK_NOLOGIN, actualTruck: "", actualKey: "" });
      continue;
    }

    if (loggedInto.some(({ key }) => key === assignedKey)) continue;   // right truck

    const actual = loggedInto.map(({ key }) => key);
    alerts.push({
      ...base,
      kind: TRUCK_SWAP,
      actualTruck: actual.join(", "),
      actualKey: actual.join(","),
    });
  }

  return alerts;
}

// Is this reading saying anything about drivers at all? One truck with a name
// on it is enough: it means the feed works and a silent driver is really
// logged out.
export function anyDriverReported(byTruck) {
  return Object.values(byTruck || {}).some((e) => e?.driverName);
}

// What the focus group reads. Short, and the two numbers are the whole point,
// so they go in the first line.
export function yardAlertMessage(alert, accountName = "") {
  const who = alert.driver;
  const where = accountName ? `[${accountName}] ` : "";
  if (alert.kind === TRUCK_SWAP) {
    return {
      title: `${who} is in a different truck`,
      body: `Took ${alert.actualTruck} instead of ${alert.assignedTruck}`
        + (alert.blockId ? ` · block ${alert.blockId}` : ""),
      telegramText: `${where}🚚 ${who} took truck ${alert.actualTruck} instead of ${alert.assignedTruck}`
        + (alert.blockId ? `\nBlock ${alert.blockId}` : "")
        + (alert.requestedStart ? ` · start ${alert.requestedStart}` : ""),
    };
  }
  return {
    title: `${who} is not logged into Geotab`,
    body: `Out on ${alert.assignedTruck} with no Geotab login`
      + (alert.blockId ? ` · block ${alert.blockId}` : ""),
    telegramText: `${where}⚠️ ${who} took truck ${alert.assignedTruck} and is not logged into Geotab`
      + (alert.blockId ? `\nBlock ${alert.blockId}` : "")
      + (alert.requestedStart ? ` · start ${alert.requestedStart}` : ""),
  };
}

// One key per situation, not per poll. Keyed on which truck he is actually in,
// so a driver who moves from the wrong truck to another wrong truck is a new
// alert, and a driver who stays put is not alerted again.
//
// The tour is named by its date, driver and assigned truck as well as by the
// recap's id. The id comes out of a stored JSON payload and is not guaranteed
// to be there; on a row without one every key would collapse to the same
// string, and since this key is now a permanent record of what has been sent,
// that would silently suppress the alert for every other driver in the fleet
// for good. The rest of the tuple identifies the tour on its own.
export function yardAlertKey(accountId, alert) {
  const tour = [
    alert.recapId || "",
    alert.dailyDate || "",
    String(alert.driver || "").trim().toLowerCase(),
    alert.assignedKey || "",
  ].join("|");
  return alert.kind === TRUCK_SWAP
    ? `${accountId}:${TRUCK_SWAP}:${tour}:${alert.actualKey}`
    : `${accountId}:${TRUCK_NOLOGIN}:${tour}`;
}
