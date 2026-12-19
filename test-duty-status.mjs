// test-duty-status.mjs — which duty status log wins, and is the answer stable?
//
// The case this was written for: a driver went ON at 12:04 and OFF at 12:10,
// MyGeotab showed OFF, the portal kept showing On Duty and kept paging the
// group. Geotab does not promise an order, so when two records share a
// timestamp the "latest" depended on whatever order the API happened to return
// — and the portal's answer flipped from poll to poll.
import { buildRow } from "./geotab.mjs";

let failures = 0;
function ok(label, cond) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failures += 1;
}

const user = { id: "b1", firstName: "Candace", lastName: "Young" };
const now = new Date("2026-12-19T18:30:00Z");
const log = (id, dateTime, status) => ({ id, dateTime, status, eventRecordStatus: 1, isIgnored: false });

// Plain case: the newest record wins whatever order it arrives in.
const week = [
  log("a1", "2026-12-18T12:00:00Z", "OFF"),
  log("a2", "2026-12-19T17:04:00Z", "ON"),
  log("a3", "2026-12-19T17:10:00Z", "OFF"),
];
ok("the newest record wins", buildRow(user, week, now).currentStatus === "OFF");
ok("and still wins when the answer is shuffled",
  buildRow(user, [week[2], week[0], week[1]], now).currentStatus === "OFF");
ok("and when it arrives last",
  buildRow(user, [week[1], week[0], week[2]], now).currentStatus === "OFF");

// The flap: two statuses recorded in the same minute. Whichever way Geotab
// orders them, the portal must give the same answer every time.
const tie = [
  log("t1", "2026-12-19T12:00:00Z", "OFF"),
  log("t2", "2026-12-19T17:10:00Z", "ON"),
  log("t3", "2026-12-19T17:10:00Z", "OFF"),
];
const orders = [
  [tie[0], tie[1], tie[2]],
  [tie[2], tie[1], tie[0]],
  [tie[1], tie[2], tie[0]],
  [tie[2], tie[0], tie[1]],
];
const answers = orders.map((rows) => buildRow(user, rows, now).currentStatus);
ok(`a tied timestamp gives one answer every time (${[...new Set(answers)].join(", ")})`,
  new Set(answers).size === 1);

// Ignored and non-active records must not become "current".
const noisy = [
  log("n1", "2026-12-19T17:10:00Z", "OFF"),
  { ...log("n2", "2026-12-19T17:20:00Z", "ON"), isIgnored: true },
  { ...log("n3", "2026-12-19T17:25:00Z", "D"), eventRecordStatus: 2 },
];
ok("an ignored record is not the current status", buildRow(user, noisy, now).currentStatus === "OFF");

// Off duty is reported as off duty, with the rest clock running from the right
// record — 12:10, not the 12:04 that preceded it.
const row = buildRow(user, week, now);
ok("off duty reads as off duty", row.currentStatus === "OFF");
ok("the rest clock starts at the OFF record",
  row.lastRestStartIso === "2026-12-19T17:10:00.000Z");
ok("an on-duty driver reports when the status began",
  buildRow(user, week.slice(0, 2), now).statusSinceIso === "2026-12-19T17:04:00.000Z");

// --- the truncation that actually bit us ------------------------------------
//
// A DutyStatusLog answer is not only duty statuses: EngineShutdown,
// MotionStopped and friends share the budget, and Candace's 7-day answer came
// back at exactly 500 records ending five minutes BEFORE she went off duty.
// The recent end is now re-read over a smaller window and merged in.
const { __testing } = await import("./geotab.mjs");
const { mergeLogsById } = __testing;

ok("the cap leaves room for a week of a busy driver", __testing.DUTY_LOG_RESULTS_LIMIT >= 2000);
ok("and the recent end is re-read over shrinking windows",
  __testing.RECENT_WINDOW_HOURS.length > 1
  && __testing.RECENT_WINDOW_HOURS[0] > __testing.RECENT_WINDOW_HOURS.at(-1));

// What the truncated week gave us, and what the 24h re-read adds.
const truncatedWeek = [
  log("w1", "2026-12-13T03:16:34Z", "OFF"),
  log("w2", "2026-12-19T16:54:21Z", "ON"),
  log("w3", "2026-12-19T17:04:51Z", "ON"),
];
const recentWindow = [
  log("w3", "2026-12-19T17:04:51Z", "ON"),   // overlaps; must not double up
  log("w4", "2026-12-19T17:10:00Z", "OFF"),  // the record the cap had cut off
];
const merged = mergeLogsById(truncatedWeek, recentWindow);
ok("the overlap is not duplicated", merged.length === 4);
ok("the cut-off record is back", merged.some((l) => l.id === "w4"));
ok("the week's history is kept", merged.some((l) => l.id === "w1"));

ok("a truncated week alone reads her as ON",
  buildRow(user, truncatedWeek, now).currentStatus === "ON");
ok("the merged answer reads her as OFF",
  buildRow(user, merged, now).currentStatus === "OFF");
ok("and the rest clock starts at the record that was missing",
  buildRow(user, merged, now).lastRestStartIso === "2026-12-19T17:10:00.000Z");

ok("merging tolerates a record with no id",
  mergeLogsById([{ dateTime: "2026-12-19T17:10:00Z", status: "OFF" }], []).length === 1);

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
