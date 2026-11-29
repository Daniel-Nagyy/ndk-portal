// Run with:  node test-truck-assign.mjs
//
// The truck assignment board, checked against a real Relay export and the real
// office sheet. The thing being guarded is the overlap check: a truck given to
// a 38-hour Solo2 block must not look free the next morning.
import fs from "node:fs";
import {
  blocksFromTrips, blocksForDay, carryInBlocks, planDay, suggestAssignments,
  parseTruckPaste, parseRestriction, restrictionProblem, normalizeTruckStatus,
  toStamp, stampMinutes, spanLabel, hoursLabel,
  TRUCK_OK, TRUCK_CONFIRM, TRUCK_OUT,
} from "./truck-assign.mjs";

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

// ---------------------------------------------------------------- time parsing
console.log("--- Relay's unpadded dates and times");
eq("M/D/YYYY H:MM", toStamp("11/29/2026", "0:07"), "2026-11-29T00:07");
eq("already padded", toStamp("01/05/2026", "14:30"), "2026-01-05T14:30");
eq("junk is rejected", toStamp("", "14:30"), "");
eq("a date with no time is rejected", toStamp("11/29/2026", ""), "");
ok("minutes advance by the day", stampMinutes("2026-11-30T00:00") - stampMinutes("2026-11-29T00:00") === 1440);
ok("minutes cross a month end", stampMinutes("2026-12-01T01:30") - stampMinutes("2026-11-29T11:30") === 38 * 60);
eq("a multi-day span says so", spanLabel({ startAt: "2026-11-29T11:30", endAt: "2026-12-01T01:30" }), "11:30 → 01:30 (+2d)");
eq("a same-day span does not", spanLabel({ startAt: "2026-11-29T05:45", endAt: "2026-11-29T18:21" }), "05:45 → 18:21");
eq("duration reads as hours", hoursLabel(38 * 60), "38h 00m");

// ------------------------------------------------------------- the real export
const CSV = "C:/Users/Daniel Nagy/Downloads/Trips_1128_2348-414d.csv";
const haveCsv = fs.existsSync(CSV);
if (!haveCsv) console.log("\n(skipping the real-export checks: CSV not present)");

if (haveCsv) {
  const { blocks, stats } = blocksFromTrips([{ text: fs.readFileSync(CSV, "utf8") }]);
  console.log("\n--- the real export");
  console.log(`   ${stats.rowsSeen} rows -> ${stats.blocks} blocks, ${stats.first}..${stats.last}`);
  ok("every block got a span", blocks.every((b) => b.startMin != null && b.endMin != null));
  ok("no block ends before it starts", blocks.every((b) => b.endMin >= b.startMin));
  ok("blocks come back in start order", blocks.every((b, i) => i === 0 || blocks[i - 1].startMin <= b.startMin));

  const day = "2026-11-29";
  const dayBlocks = blocksForDay(blocks, day);
  eq("the day the sheet covers has 31 blocks", dayBlocks.length, 31);

  // Spot-checks straight off the dispatcher's own sheet.
  const find = (id) => dayBlocks.find((b) => b.blockId === id);
  for (const [id, start, end, type, driver] of [
    ["B-WRWB3HTT6", "00:07", "12:40", "Solo1", null],
    ["B-89F4QXVHV", "00:45", "13:59", "Solo1", "Kong Cha Yang"],
    // The sheet says 18:21, which is the departure from the last customer stop.
    // Relay has one more leg after it -- the bobtail back to MGE45, arriving
    // 18:15 and clearing 18:16 -- and that is when the truck is actually free.
    // This block also has the duplicated-handoff trap: a stale 18:32 departure
    // written against a MID-ROUTE stop, which must not become the end.
    ["B-M87QNSJN5", "05:45", "18:16", "Solo1", "MOHAMMAD MEHDI"],
    ["B-RCJL3SB8L", "02:01", "12:51", "Solo2", "Justin Jeffrey Stephens"],
    ["B-C6J49PDGD", "11:30", "01:30", "Solo2", "RASHAD L STAFFORD"],
  ]) {
    const b = find(id);
    ok(`${id} is on the board`, !!b);
    if (!b) continue;
    eq(`${id} start`, b.startTime, start);
    eq(`${id} end`, b.endTime, end);
    eq(`${id} type`, b.solo, type);
    if (driver) eq(`${id} driver`, b.driverLabel, driver);
  }

  // The stale mid-route departure, stated as its own check so a future change
  // to the end rule cannot quietly reintroduce it.
  const mehdi = find("B-M87QNSJN5");
  ok("a mid-route departure never becomes the block's end", mehdi.endTime !== "18:32");
  ok("the last stop is the yard, not the last customer", mehdi.stops[mehdi.stops.length - 1].where === "MGE45");
  ok("the end is never before the last arrival", dayBlocks.every((b) => {
    const arrivals = b.stops.map((s) => s.arrive).filter(Boolean);
    return !arrivals.length || b.endAt >= arrivals.sort()[arrivals.length - 1];
  }));

  console.log("\n--- the finding the sheet hides: blocks that outlive their day");
  const long = dayBlocks.filter((b) => b.spanDays > 0);
  console.log(`   ${long.length} of ${dayBlocks.length} blocks end on a later date`);
  for (const b of long.slice(0, 4)) console.log(`     ${b.blockId} ${b.solo} ${spanLabel(b)} = ${hoursLabel(b.minutes)}`);
  ok("some blocks really do outlive the day", long.length > 0);
  const longest = dayBlocks.reduce((m, b) => (b.minutes > m.minutes ? b : m));
  ok("the longest is over 24h", longest.minutes > 24 * 60);
  eq("B-C6J49PDGD is a 38-hour commitment", find("B-C6J49PDGD").minutes, 38 * 60);
  eq("...and it releases on 12/01, not 11/30", find("B-C6J49PDGD").endDate, "2026-12-01");

  console.log("\n--- carry-in: trucks still out from an earlier day");
  const carry = carryInBlocks(blocks, day);
  console.log(`   ${carry.length} blocks started before ${day} and are still running at midnight`);
  ok("carry-in is found", carry.length > 0);
  ok("every carry-in started earlier", carry.every((b) => b.startDate < day));
  ok("every carry-in is still running at midnight", carry.every((b) => b.endMin > stampMinutes(`${day}T00:00`)));
  ok("no carry-in block is also on the board", carry.every((b) => !dayBlocks.includes(b)));
}

// ------------------------------------------------------- the pasted office pool
console.log("\n--- the office pool, pasted as it is kept");
const PASTE = `
Volvo Diesel Trucks\t\tCNG Daycab Trucks\t\tSleeper Trucks
Truck #\tStatus\t\tTruck #\tStatus\t\tTruck #\tStatus
39275\tUnavailable\t\t520118\tNeeds confirmation\t\t9010402\tUnavailable (MGE truck)
39567\tGood to use\t\t521280\tGood to use\t\t124091\tUnavailable(MGE truck)
39196\tGood to use\t\t322460\tGood to use\t\t9010324\tGood to use/ (MGE truck)
39284\tUnavailable\t\t122455\tGood to use\t\t324080\tGood to use (MGE truck)
39514\tGood to use\t\t321795\tGood to use\t\tFLD260754\tGood to use (CLT  truck)
Kenworth Diesel Trucks
Truck #\tStatus
59168\tGood to use
59269\tGood to use
`;
const pool = parseTruckPaste(PASTE);
console.log(`   parsed ${pool.length} trucks`);
eq("every truck came through", pool.length, 17);
const t = (n) => pool.find((x) => x.number === n);
eq("a Volvo reads as unavailable", t("39275").status, TRUCK_OUT);
eq("a Volvo reads as good", t("39567").status, TRUCK_OK);
eq("'Needs confirmation' survives", t("520118").status, TRUCK_CONFIRM);
eq("the heading becomes the category", t("39567").category, "Volvo Diesel");
eq("the second table gets its own category", t("521280").category, "CNG Daycab");
eq("so does the third", t("124091").category, "Sleeper");
eq("and a table further down", t("59168").category, "Kenworth Diesel");

// The real sheet's tables are different lengths, so a heading shares its line
// with another table's data row. That heading must still register, or every
// Kenworth is filed under whatever table used to occupy its column.
{
  const ragged = parseTruckPaste([
    "\t\t\tVolvo Diesel Trucks\t\tSleeper Trucks",
    "\t\t\tTruck #\tStatus\t\tTruck #\tStatus",
    "\t\t\t39275\tUnavailable\t\t324080\tGood to use (MGE truck)",
    "\t\t\tKenworth Diesel Trucks\t\tFLD260264\tUnavailable (CLT truck)",
    "\t\t\tTruck #\tStatus\t\tIND260283\tGood to use (CLT truck)",
    "\t\t\t59168\tGood to use\t\tFLD260750\tGood to use (CLT truck)",
  ].join("\n"));
  const r = (n) => ragged.find((x) => x.number === n);
  eq("the Kenworth heading registered", r("59168").category, "Kenworth Diesel");
  eq("the Volvo above it kept its own", r("39275").category, "Volvo Diesel");
  eq("and the column beside it is unaffected", r("FLD260264").category, "Sleeper");
  eq("including the row that shared the heading's line", r("IND260283").category, "Sleeper");
  eq("every truck on those lines came through", ragged.length, 6);
}
eq("the home yard comes out of the parenthesis", t("324080").domicile, "MGE");
eq("even with a stray slash and double space", t("FLD260754").domicile, "CLT");
eq("'Unavailable(MGE truck)' with no space still parses", t("124091").status, TRUCK_OUT);
ok("no header row became a truck", !pool.some((x) => /status|truck #/i.test(x.number)));

console.log("\n--- the old roster's vocabulary still maps");
eq("Available -> Good to use", normalizeTruckStatus("Available"), TRUCK_OK);
eq("Unavailable stays", normalizeTruckStatus("Unavailable"), TRUCK_OUT);
eq("DO NOT USE is unavailable", normalizeTruckStatus("DO NOT USE"), TRUCK_OUT);
eq("blank defaults to usable", normalizeTruckStatus(""), TRUCK_OK);

// -------------------------------------------------------------- restrictions
console.log("\n--- driver restrictions, written the way the office writes them");
const mizzie = parseRestriction("use only CNG Freightliner or Kenworth trucks. No Volvo trucks. ONLY CNG");
ok("CNG is required", mizzie.requiredKinds.includes("cng"));
ok("Freightliner and Kenworth are alternatives, not both", mizzie.requiredMakes.includes("freightliner") && mizzie.requiredMakes.includes("kenworth"));
ok("Volvo is forbidden", mizzie.forbid.includes("volvo"));
eq("a Volvo diesel is refused", restrictionProblem(mizzie, { number: "39275", category: "Volvo Diesel" }), "39275 is VOLVO");
eq("a CNG Freightliner passes", restrictionProblem(mizzie, { number: "122426", category: "CNG Daycab", make: "Freightliner" }), "");
eq("a CNG Kenworth passes too", restrictionProblem(mizzie, { number: "59168", category: "CNG", make: "Kenworth" }), "");
ok("a CNG International is refused on the make", restrictionProblem(mizzie, { number: "IND260279", category: "CNG", make: "International" }) !== "");
ok("a diesel Kenworth is refused on the fuel", restrictionProblem(mizzie, { number: "59269", category: "Kenworth Diesel" }) !== "");
eq("no restriction means no problem", restrictionProblem(null, { number: "39275", category: "Volvo Diesel" }), "");
eq("empty text is not a restriction", parseRestriction("   "), null);
const sleeperOnly = parseRestriction("Sleeper only");
eq("'Sleeper only' requires a sleeper", restrictionProblem(sleeperOnly, { number: "122455", category: "CNG Daycab" }), "122455 is not SLEEPER");

// --------------------------------------------------------------- the day check
console.log("\n--- the overlap check");
const B = (id, startAt, endAt, over = {}) => ({
  blockId: id, drivers: over.drivers || ["A Driver"], driverLabel: (over.drivers || ["A Driver"]).join(" / "),
  solo: "Solo1", domicile: over.domicile || "MGE", startAt, endAt,
  startDate: startAt.slice(0, 10), endDate: endAt.slice(0, 10),
  startTime: startAt.slice(11, 16), endTime: endAt.slice(11, 16),
  startMin: stampMinutes(startAt), endMin: stampMinutes(endAt),
  minutes: stampMinutes(endAt) - stampMinutes(startAt),
  spanDays: startAt.slice(0, 10) === endAt.slice(0, 10) ? 0 : 1,
  ...over,
});
const DAY = "2026-11-29";
const fleet = [
  { number: "39567", status: "Good to use", category: "Volvo Diesel", domicile: "MGE" },
  { number: "39275", status: "Unavailable", category: "Volvo Diesel", domicile: "MGE", notes: "fifth wheel" },
  { number: "520118", status: "Needs confirmation", category: "CNG Daycab", domicile: "MGE" },
  { number: "122426", status: "Good to use", category: "CNG Daycab", make: "Freightliner", domicile: "MGE" },
  { number: "59168", status: "Good to use", category: "CNG", make: "Kenworth", domicile: "CLT" },
];

{
  // The headline case: one truck on a 38-hour block, then given out again the
  // "next day". A clock-time sheet shows nothing wrong here.
  const blocks = [B("B-LONG", "2026-11-29T11:30", "2026-12-01T01:30"), B("B-NEXT", "2026-11-30T08:00", "2026-11-30T20:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-LONG": "39567", "B-NEXT": "39567" }, day: DAY });
  const clash = plan.issues.filter((i) => i.kind === "double-booked");
  ok("the 38-hour block's overlap with the next day is caught", clash.length > 0);
  ok("the message names the block still holding the truck", clash[0].message.includes("B-LONG"));
  ok("and says how big the overlap is", /17h 30m overlap/.test(clash[0].message));
  ok("it is critical", clash[0].severity === "critical");
}
{
  // Same truck, same day, plainly overlapping.
  const blocks = [B("B-1", "2026-11-29T05:45", "2026-11-29T18:21"), B("B-2", "2026-11-29T14:30", "2026-11-29T22:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-1": "39567", "B-2": "39567" }, day: DAY });
  ok("a same-day double-booking is caught", plan.issues.some((i) => i.kind === "double-booked"));
  ok("both blocks are flagged, not just the second", plan.rows.filter((r) => r.issues.includes("double-booked")).length === 2);
  ok("the summary counts it as critical", plan.summary.critical > 0);
}
{
  // Back to back with no time to fuel or inspect.
  const blocks = [B("B-1", "2026-11-29T05:00", "2026-11-29T13:00"), B("B-2", "2026-11-29T13:20", "2026-11-29T21:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-1": "39567", "B-2": "39567" }, day: DAY });
  const tight = plan.issues.filter((i) => i.kind === "tight-turn");
  ok("a 20-minute turnaround is flagged", tight.length === 1);
  ok("it is a warning, not a conflict", tight[0].severity === "warning");
  ok("no double-booking is claimed", !plan.issues.some((i) => i.kind === "double-booked"));
  const loose = planDay({ blocks, trucks: fleet, assignments: { "B-1": "39567", "B-2": "39567" }, day: DAY, turnaroundMinutes: 15 });
  ok("a shorter required turnaround accepts it", !loose.issues.some((i) => i.kind === "tight-turn"));
}
{
  // A truck released exactly when the next block starts, with turnaround 0.
  const blocks = [B("B-1", "2026-11-29T05:00", "2026-11-29T13:00"), B("B-2", "2026-11-29T13:00", "2026-11-29T21:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-1": "39567", "B-2": "39567" }, day: DAY, turnaroundMinutes: 0 });
  ok("touching blocks are not an overlap", !plan.issues.some((i) => i.kind === "double-booked"));
  ok("and not a tight turn at zero", !plan.issues.some((i) => i.kind === "tight-turn"));
}
{
  // Carry-in: yesterday's long block still has the truck this morning.
  const blocks = [B("B-YDAY", "2026-11-28T22:30", "2026-11-29T12:30"), B("B-TODAY", "2026-11-29T05:45", "2026-11-29T18:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-YDAY": "39567", "B-TODAY": "39567" }, day: DAY });
  ok("the clash with yesterday's block is caught", plan.issues.some((i) => i.kind === "double-booked"));
  ok("yesterday's block is shown as carry-in", plan.carryIn.some((b) => b.blockId === "B-YDAY"));
  ok("but it is not a row on today's board", !plan.rows.some((r) => r.blockId === "B-YDAY"));
  ok("the summary counts the carry-in", plan.summary.carryIn === 1);
}
{
  // Roster state and restrictions.
  const blocks = [
    B("B-OUT", "2026-11-29T05:00", "2026-11-29T13:00"),
    B("B-CONF", "2026-11-29T06:00", "2026-11-29T14:00"),
    B("B-GHOST", "2026-11-29T07:00", "2026-11-29T15:00"),
    B("B-NONE", "2026-11-29T08:00", "2026-11-29T16:00"),
    B("B-MIZZ", "2026-11-29T09:00", "2026-11-29T17:00", { drivers: ["Mizzie Groce"], driverLabel: "Mizzie Groce" }),
    B("B-NODRV", "2026-11-29T10:00", "2026-11-29T18:00", { drivers: [], driverLabel: "NO DRIVER" }),
  ];
  const plan = planDay({
    blocks, trucks: fleet, day: DAY,
    assignments: { "B-OUT": "39275", "B-CONF": "520118", "B-GHOST": "99999", "B-MIZZ": "39567", "B-NODRV": "122426" },
    restrictions: { "mizzie groce": "ONLY CNG. No Volvo trucks." },
  });
  const kinds = (id) => plan.rows.find((r) => r.blockId === id).issues;
  ok("an unavailable truck is a conflict", kinds("B-OUT").includes("truck-unavailable"));
  ok("and the note explains why", plan.issues.find((i) => i.kind === "truck-unavailable").message.includes("fifth wheel"));
  ok("a truck needing confirmation warns", kinds("B-CONF").includes("truck-unconfirmed"));
  ok("a truck not on the roster warns", kinds("B-GHOST").includes("truck-unknown"));
  ok("an empty block is flagged unassigned", kinds("B-NONE").includes("unassigned"));
  ok("a Volvo for a CNG-only driver is a conflict", kinds("B-MIZZ").includes("restriction"));
  ok("the restriction message names the driver", plan.issues.find((i) => i.kind === "restriction").message.includes("Mizzie Groce"));
  ok("a driverless block is flagged", kinds("B-NODRV").includes("no-driver"));
  ok("a clean row says so", planDay({ blocks: [B("B-OK", "2026-11-29T05:00", "2026-11-29T13:00")], trucks: fleet, assignments: { "B-OK": "39567" }, day: DAY }).rows[0].severity === "ok");
  ok("issues are sorted worst first", plan.issues[0].severity === "critical");
  ok("a truck number is matched regardless of case and spaces", planDay({ blocks: [B("B-X", "2026-11-29T05:00", "2026-11-29T13:00")], trucks: fleet, assignments: { "B-X": " 39567 " }, day: DAY }).rows[0].truckStatus === TRUCK_OK);
}
{
  // Idle trucks: the slack the dispatcher is looking for.
  const blocks = [B("B-1", "2026-11-29T05:00", "2026-11-29T13:00")];
  const plan = planDay({ blocks, trucks: fleet, assignments: { "B-1": "39567" }, day: DAY });
  ok("the working truck is not listed idle", !plan.idle.some((t) => t.number === "39567"));
  ok("the rest are", plan.idle.length === fleet.length - 1);
  ok("the count matches", plan.summary.idleTrucks === plan.idle.length);
}

// ------------------------------------------------------------------ suggesting
console.log("\n--- filling the empty rows");
{
  const blocks = [
    B("B-1", "2026-11-29T05:00", "2026-11-29T13:00"),
    B("B-2", "2026-11-29T06:00", "2026-11-29T14:00"),
    B("B-3", "2026-11-29T07:00", "2026-11-29T15:00"),
  ];
  const { picks, filled } = suggestAssignments({ blocks, trucks: fleet, day: DAY });
  eq("all three got a truck", filled, 3);
  ok("no truck was used twice", new Set(Object.values(picks)).size === 3);
  ok("the unavailable truck was never offered", !Object.values(picks).includes("39275"));
  const plan = planDay({ blocks, trucks: fleet, assignments: picks, day: DAY });
  ok("the suggestion has no conflicts of its own", plan.summary.critical === 0);
  ok("and no tight turns", !plan.issues.some((i) => i.kind === "tight-turn"));
}
{
  // Already-assigned rows are left alone.
  const blocks = [B("B-1", "2026-11-29T05:00", "2026-11-29T13:00"), B("B-2", "2026-11-29T06:00", "2026-11-29T14:00")];
  const { picks } = suggestAssignments({ blocks, trucks: fleet, assignments: { "B-1": "122426" }, day: DAY });
  ok("the assigned block is not touched", !("B-1" in picks));
  ok("the empty one is filled", !!picks["B-2"]);
  ok("and not with the truck already out", picks["B-2"] !== "122426");
}
{
  // The restriction is honoured when suggesting, not just when checking.
  const blocks = [B("B-M", "2026-11-29T09:00", "2026-11-29T17:00", { drivers: ["Mizzie Groce"], driverLabel: "Mizzie Groce" })];
  const { picks } = suggestAssignments({
    blocks, trucks: fleet, day: DAY,
    restrictions: { "mizzie groce": "ONLY CNG. No Volvo trucks." },
  });
  ok("a CNG was chosen", ["122426", "59168", "520118"].includes(picks["B-M"]));
  ok("not the Volvo", picks["B-M"] !== "39567");
}
{
  // Nothing suitable: say so rather than assigning something wrong.
  const blocks = [B("B-M", "2026-11-29T09:00", "2026-11-29T17:00", { drivers: ["Mizzie Groce"], driverLabel: "Mizzie Groce" })];
  const { picks, unfilled } = suggestAssignments({
    blocks, trucks: [{ number: "39567", status: "Good to use", category: "Volvo Diesel" }], day: DAY,
    restrictions: { "mizzie groce": "ONLY CNG. No Volvo trucks." },
  });
  eq("nothing was forced", picks, {});
  eq("and the reason is given", unfilled.length, 1);
  ok("the reason quotes the restriction", unfilled[0].reason.includes("ONLY CNG"));
  ok("and names the nearest miss, so the gap is actionable", /39567 is VOLVO/.test(unfilled[0].reason));
}
{
  // Free trucks exist but none fits, versus no free truck at all: the two read
  // differently, because they call for different fixes.
  const blocks = [B("B-A", "2026-11-29T05:00", "2026-11-29T13:00"), B("B-B", "2026-11-29T06:00", "2026-11-29T14:00")];
  const one = [{ number: "39567", status: "Good to use", category: "Volvo Diesel" }];
  const { unfilled } = suggestAssignments({ blocks, trucks: one, day: DAY });
  eq("the second block has nothing left", unfilled.length, 1);
  ok("and says so plainly", /no truck is free for this whole span/.test(unfilled[0].reason));
}
{
  // A long block takes the truck out of the pool for the days it spans.
  const blocks = [
    B("B-LONG", "2026-11-29T11:30", "2026-12-01T01:30"),
    B("B-NEXTDAY", "2026-11-30T08:00", "2026-11-30T20:00"),
  ];
  const first = suggestAssignments({ blocks, trucks: fleet, day: DAY });
  const then = suggestAssignments({ blocks, trucks: fleet, assignments: first.picks, day: "2026-11-30" });
  ok("the next day's block got a different truck", then.picks["B-NEXTDAY"] !== first.picks["B-LONG"]);
  const plan = planDay({ blocks, trucks: fleet, assignments: { ...first.picks, ...then.picks }, day: "2026-11-30" });
  ok("...and nothing overlaps", plan.summary.critical === 0);
}
{
  // Turnaround is respected when suggesting too.
  const blocks = [B("B-1", "2026-11-29T05:00", "2026-11-29T13:00"), B("B-2", "2026-11-29T13:30", "2026-11-29T21:00")];
  const { picks } = suggestAssignments({ blocks, trucks: [fleet[0]], day: DAY, turnaroundMinutes: 60 });
  ok("the single truck cannot do both on a 60-min turnaround", Object.keys(picks).length === 1);
  const { picks: tight } = suggestAssignments({ blocks, trucks: [fleet[0]], day: DAY, turnaroundMinutes: 15 });
  ok("but can on a 15-min one", Object.keys(tight).length === 2);
}

// ------------------------------------------------- the real export, end to end
if (haveCsv) {
  console.log("\n--- end to end on the real export");
  const { blocks } = blocksFromTrips([{ text: fs.readFileSync(CSV, "utf8") }]);
  const day = "2026-11-29";
  // A pool big enough to cover the day, built the way the office would paste it.
  const trucks = Array.from({ length: 60 }, (_, i) => ({
    number: `T${1000 + i}`, status: "Good to use", category: "CNG Daycab", domicile: i % 2 ? "MGE" : "CLT",
  }));
  const { picks, unfilled, considered } = suggestAssignments({ blocks, trucks, day });
  console.log(`   ${Object.keys(picks).length} of ${considered} blocks filled, ${unfilled.length} left`);
  ok("every block on the board got a truck", unfilled.length === 0);
  const plan = planDay({ blocks, trucks, assignments: picks, day });
  console.log(`   ${plan.summary.blocks} blocks, ${plan.summary.critical} conflicts, ${plan.summary.warnings} warnings, ${plan.summary.idleTrucks} trucks idle`);
  ok("the generated plan has no conflicts", plan.summary.critical === 0);
  ok("and no tight turns", !plan.issues.some((i) => i.kind === "tight-turn"));
  ok("every row is clean", plan.rows.every((r) => r.severity === "ok"));

  // And the plan must stay valid on the following day, which is the whole
  // reason the long blocks matter.
  const next = "2026-11-30";
  const after = suggestAssignments({ blocks, trucks, assignments: picks, day: next });
  const planNext = planDay({ blocks, trucks, assignments: { ...picks, ...after.picks }, day: next });
  console.log(`   ${next}: ${planNext.summary.blocks} blocks, ${planNext.summary.critical} conflicts, carry-in ${planNext.summary.carryIn}`);
  ok("the next day carries trucks in", planNext.summary.carryIn > 0);
  ok("and still has no conflicts", planNext.summary.critical === 0);

  // A deliberately wrong plan must be caught: give every block one truck.
  const allOne = Object.fromEntries(blocksForDay(blocks, day).map((b) => [b.blockId, "T1000"]));
  const bad = planDay({ blocks, trucks, assignments: allOne, day });
  ok("one truck for 31 blocks is loudly wrong", bad.summary.critical >= 30);
  ok("and nothing reads as clean", bad.rows.filter((r) => r.severity === "ok").length === 0);
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exitCode = failed ? 1 : 0;
