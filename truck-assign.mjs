// truck-assign.mjs — turning a Relay "Trips" CSV into a truck assignment board.
//
// The dispatcher's sheet has two halves: the blocks to cover, and the trucks
// available to cover them. The CSV gives the first half exactly. The second
// half -- which trucks are good to use, which are in the shop, which driver
// may only take a CNG -- is knowledge that lives in the office, so it is kept
// in the portal and applied to every upload.
//
// The whole point of the feature is the overlap check, so one thing is worth
// stating plainly up front: a BLOCK IS NOT A DAY. Relay's own export has Solo2
// blocks that run 38 hours:
//
//   B-C6J49PDGD   arr 11/29 11:30   dep 12/01 01:30
//
// A sheet that records that as "11:30 -> 1:30" reads like a 14-hour shift, and
// a truck given to it looks free again the next morning when it is really out
// until the day after. So every time here is a full date and time, never a
// clock time, and a truck is busy for the block's real span.
//
// Pure functions, no imports beyond the CSV parser: callable from the server,
// the browser, or a test.

import { parseCsv } from "./trips-import.mjs";

// ---------------------------------------------------------------- time helpers

// Relay writes M/D/YYYY and H:MM, with no zero padding on either.
export function toStamp(date, time) {
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(date || "").trim());
  const t = /^(\d{1,2}):(\d{2})$/.exec(String(time || "").trim());
  if (!d || !t) return "";
  return `${d[3]}-${d[1].padStart(2, "0")}-${d[2].padStart(2, "0")}T${t[1].padStart(2, "0")}:${t[2]}`;
}

// Minutes since the epoch, from a "YYYY-MM-DDTHH:MM" stamp. Parsed by hand
// rather than through Date, so the server's own timezone cannot shift a block.
// Relay's times are already local to the facility (the export carries a UTC
// offset column, the same one for every row of a domicile).
export function stampMinutes(stamp) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(stamp || ""));
  if (!m) return null;
  const days = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000;
  return days * 1440 + Number(m[4]) * 60 + Number(m[5]);
}

export const stampDate = (stamp) => String(stamp || "").slice(0, 10);
export const stampTime = (stamp) => String(stamp || "").slice(11, 16);

// Calendar days between two stamps. Via stampMinutes rather than Date.UTC on
// the split parts, because Date.UTC takes a 0-based month: passing December as
// 12 rolls into the next January and reports a 38-hour block as three days.
export function daysBetween(startAt, endAt) {
  const a = stampMinutes(`${stampDate(startAt)}T00:00`);
  const b = stampMinutes(`${stampDate(endAt)}T00:00`);
  return a == null || b == null ? 0 : Math.round((b - a) / 1440);
}

// "11:30 → 01:30 (+2d)" — the clock times the dispatcher is used to, with the
// day rollover spelled out so a multi-day block cannot be misread as a shift.
export function spanLabel(block) {
  if (!block || !block.startAt || !block.endAt) return "—";
  const days = daysBetween(block.startAt, block.endAt);
  return `${stampTime(block.startAt)} → ${stampTime(block.endAt)}${days > 0 ? ` (+${days}d)` : ""}`;
}

export const hoursLabel = (minutes) =>
  minutes == null ? "—" : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;

// ------------------------------------------------------------------- the blocks

// One row per block, with its true span.
//
// Relay exports a block either as a single "Block" row carrying the whole span
// or as one "Trip" row per leg -- never both for the same block, which is what
// makes taking the earliest arrival and the latest departure across all of a
// block's rows safe. A leg's own "Stop 1" is that leg's origin, not the
// block's first stop, so the span has to come from every stop on every row.
export function blocksFromTrips(files, { carrier, exclude } = {}) {
  const skip = new Set(
    [...(exclude || [])].map((n) => String(n).toLowerCase().replace(/\s+/g, " ").trim()),
  );
  const byId = new Map();
  let rowsSeen = 0;
  let otherCarrier = 0;

  for (const file of files || []) {
    for (const row of parseCsv(file.text || "")) {
      const blockId = (row["Block ID"] || "").trim();
      if (!blockId) continue;
      rowsSeen += 1;

      const operator = (row["Operator ID"] || "").trim();
      const parts = operator.split("_");
      const rowCarrier = parts[0] || "";
      if (carrier && rowCarrier && rowCarrier.toUpperCase() !== String(carrier).toUpperCase()) {
        otherCarrier += 1;
        continue;
      }

      let block = byId.get(blockId);
      if (!block) {
        block = {
          blockId,
          drivers: [],
          operatorId: operator,
          carrier: rowCarrier,
          domicile: parts[1] || "",
          solo: (operator.match(/Solo\d+/i) || [""])[0],
          tractorSlot: (operator.match(/Tractor[_ ]?(\d+)/i) || [, ""])[1] || "",
          shiftSlot: (operator.match(/_(d\d)(?:_|$)/i) || [, ""])[1].toLowerCase(),
          relayTractor: "",
          equipment: row["Equipment Type"] || "",
          truckFilter: row["Truck Filter"] || "",
          route: "",
          startAt: "",
          endAt: "",
          lastAnchor: "",
          stops: [],
        };
        byId.set(blockId, block);
      }
      // A later row may be the one carrying the Operator ID.
      if (operator && !block.operatorId) {
        block.operatorId = operator;
        block.carrier = rowCarrier;
        block.domicile = parts[1] || block.domicile;
        block.solo = (operator.match(/Solo\d+/i) || [""])[0] || block.solo;
        block.tractorSlot = (operator.match(/Tractor[_ ]?(\d+)/i) || [, ""])[1] || block.tractorSlot;
      }
      if (row["Tractor Vehicle ID"]) block.relayTractor = row["Tractor Vehicle ID"].trim();
      if (row["Truck Filter"] && !block.truckFilter) block.truckFilter = row["Truck Filter"].trim();

      for (const name of (row["Driver Name"] || "").split(";")) {
        const driver = name.replace(/\s+/g, " ").trim();
        if (!driver) continue;
        if (skip.has(driver.toLowerCase())) continue;
        if (!block.drivers.includes(driver)) block.drivers.push(driver);
      }

      for (let n = 1; n <= 12; n += 1) {
        const where = row[`Stop ${n}`];
        // Relay writes the departure header with two spaces. Accept both so a
        // future export that tidies it up does not silently lose every end
        // time and make every truck look free.
        const arrive = toStamp(row[`Stop ${n} Planned Arrival Date`], row[`Stop ${n} Planned Arrival Time`]);
        const depart =
          toStamp(row[`Stop ${n}  Planned Departure Date`], row[`Stop ${n}  Planned Departure Time`]) ||
          toStamp(row[`Stop ${n} Planned Departure Date`], row[`Stop ${n} Planned Departure Time`]);
        if (!where && !arrive && !depart) continue;
        if (where) block.stops.push({ where: where.trim(), arrive, depart });

        // Where the stop sits along the route. Arrivals are the reliable
        // ordering: they only ever move forward. Departures do not, because
        // Relay writes the handoff facility twice -- once as the end of one leg
        // and once as the start of the next -- with times that disagree:
        //
        //   PGA1 -> MGE3    MGE3  arr 18:01  dep 18:32   <- a stale departure
        //   MGE3 -> MGE45   MGE3  arr 18:02  dep 18:03
        //                   MGE45 arr 18:15  dep 18:16   <- the real finish
        //
        // Taking the latest departure returned 18:32 and held the truck past
        // the end of the block. So the block ends at the LAST STOP REACHED,
        // and that stop's own departure is when the truck is free.
        const anchor = arrive || depart;
        if (!anchor) continue;
        if (!block.startAt || anchor < block.startAt) block.startAt = anchor;
        if (!block.lastAnchor || anchor > block.lastAnchor) {
          block.lastAnchor = anchor;
          block.endAt = depart && depart > anchor ? depart : anchor;
        }
      }
      if (!block.route) {
        const seq = (row["Facility Sequence"] || "").trim();
        if (seq) block.route = seq;
      }
    }
  }

  const blocks = [...byId.values()]
    .map(({ lastAnchor, ...block }) => {
      const startMin = stampMinutes(block.startAt);
      const endMin = stampMinutes(block.endAt);
      const minutes = startMin != null && endMin != null ? endMin - startMin : null;
      return {
        ...block,
        driverLabel: block.drivers.join(" / ") || "NO DRIVER",
        startDate: stampDate(block.startAt),
        endDate: stampDate(block.endAt),
        startTime: stampTime(block.startAt),
        endTime: stampTime(block.endAt),
        startMin,
        endMin,
        minutes,
        spanDays: daysBetween(block.startAt, block.endAt),
      };
    })
    .filter((block) => block.startMin != null && block.endMin != null)
    .sort((a, b) => a.startMin - b.startMin || a.blockId.localeCompare(b.blockId));

  const dates = [...new Set(blocks.map((b) => b.startDate))].sort();
  const byDate = {};
  for (const b of blocks) byDate[b.startDate] = (byDate[b.startDate] || 0) + 1;

  return {
    blocks,
    stats: {
      files: (files || []).length,
      rowsSeen,
      blocks: blocks.length,
      otherCarrier,
      noDriver: blocks.filter((b) => !b.drivers.length).length,
      multiDay: blocks.filter((b) => b.spanDays > 0).length,
      dates,
      byDate,
      first: dates[0] || null,
      last: dates[dates.length - 1] || null,
    },
  };
}

// Fill in everything derived from startAt/endAt.
//
// blocksFromTrips computes these, but a block read back out of the database
// arrives as plain columns -- and startMin/endMin are what every overlap test
// compares. A block missing them does not fail loudly: `undefined < undefined`
// is false, so the truck looks free and the whole check quietly passes. So the
// engine normalizes its own input instead of trusting the caller.
export function withSpan(block) {
  if (!block) return block;
  const startMin = block.startMin != null ? block.startMin : stampMinutes(block.startAt);
  const endMin = block.endMin != null ? block.endMin : stampMinutes(block.endAt);
  return {
    ...block,
    startMin,
    endMin,
    startDate: block.startDate || stampDate(block.startAt),
    endDate: block.endDate || stampDate(block.endAt),
    startTime: block.startTime || stampTime(block.startAt),
    endTime: block.endTime || stampTime(block.endAt),
    minutes: block.minutes != null ? block.minutes
      : (startMin != null && endMin != null ? endMin - startMin : null),
    spanDays: block.spanDays != null ? block.spanDays : daysBetween(block.startAt, block.endAt),
    drivers: Array.isArray(block.drivers) ? block.drivers : [],
    driverLabel: block.driverLabel || (Array.isArray(block.drivers) && block.drivers.length
      ? block.drivers.join(" / ") : "NO DRIVER"),
  };
}

// A block with no usable span cannot be checked against anything, so it is
// dropped rather than treated as a truck that is free forever.
export const withSpans = (blocks) =>
  (blocks || []).map(withSpan).filter((b) => b && b.startMin != null && b.endMin != null);

// The blocks a given day's board is about: the ones that START that day. A
// block that started earlier and is still running is not on the board, but its
// truck is still out, which is what `carryIn` is for.
export function blocksForDay(blocks, day) {
  return withSpans(blocks).filter((b) => b.startDate === day);
}

export function carryInBlocks(blocks, day) {
  const dayStart = stampMinutes(`${day}T00:00`);
  if (dayStart == null) return [];
  return withSpans(blocks).filter((b) => b.startDate < day && b.endMin > dayStart);
}

// ------------------------------------------------------------------- the trucks

export const TRUCK_OK = "Good to use";
export const TRUCK_CONFIRM = "Needs confirmation";
export const TRUCK_OUT = "Unavailable";
export const TRUCK_STATUSES = [TRUCK_OK, TRUCK_CONFIRM, TRUCK_OUT];

// The portal's Truck Tracker has only ever had Available/Unavailable, and the
// office sheet has a third state for a truck nobody has laid eyes on yet. Map
// both vocabularies onto one so an existing roster keeps working.
export function normalizeTruckStatus(value) {
  const s = String(value || "").toLowerCase();
  if (!s) return TRUCK_OK;
  if (s.includes("confirm")) return TRUCK_CONFIRM;
  if (s.includes("unavailable") || s.includes("down") || s.includes("do not use") || s.includes("oos")) return TRUCK_OUT;
  if (s.includes("good") || s.includes("available") || s.includes("ok")) return TRUCK_OK;
  return TRUCK_CONFIRM;
}

const truckKey = (n) => String(n || "").toUpperCase().replace(/\s+/g, "");

// What a truck IS, for matching against a driver's restriction. Derived from
// whatever the roster happens to carry -- make, fuel, body, or a free-text
// category -- because the office sheet groups trucks by exactly these words.
export function truckTraits(truck) {
  const text = [truck.category, truck.make, truck.fuel, truck.body, truck.vehicle_type, truck.notes]
    .filter(Boolean).join(" ").toLowerCase();
  return {
    cng: /\bcng\b/.test(text),
    diesel: /\bdiesel\b/.test(text),
    sleeper: /\bsleeper\b/.test(text),
    daycab: /day\s*cab/.test(text),
    volvo: /\bvolvo\b/.test(text),
    freightliner: /freightliner|\bfld\b/.test(text),
    kenworth: /kenworth|\bkw\b/.test(text),
    international: /international|\bind\b/.test(text),
  };
}

// A driver restriction, written the way the office writes it:
//   "ONLY CNG. No Volvo trucks."
//   "Sleeper only"
// Requirements are ANDed, exclusions veto.
export function parseRestriction(text) {
  const s = String(text || "").toLowerCase();
  if (!s.trim()) return null;
  const traits = ["cng", "diesel", "sleeper", "daycab", "volvo", "freightliner", "kenworth", "international"];
  const names = {
    cng: /\bcng\b/, diesel: /\bdiesel\b/, sleeper: /\bsleeper\b/, daycab: /day\s*cab/,
    volvo: /\bvolvo\b/, freightliner: /freightliner/, kenworth: /kenworth/, international: /international/,
  };
  const require = [];
  const forbid = [];
  // Split on sentence boundaries so "ONLY CNG. No Volvo." is read as two rules
  // and the "no" of one clause cannot negate the trait named in another.
  for (const clause of s.split(/[.;,]|\band\b/)) {
    const negative = /\b(no|not|never|avoid|except)\b/.test(clause);
    for (const trait of traits) {
      if (!names[trait].test(clause)) continue;
      if (negative) forbid.push(trait);
      else if (/\bonly\b|\bmust\b|\brequires?\b|\buse\b/.test(clause)) require.push(trait);
      else if (!require.includes(trait)) require.push(trait);
    }
  }
  if (!require.length && !forbid.length) return null;
  // A clause may name alternatives ("CNG Freightliner or Kenworth"): the makes
  // are an OR, so they go in their own group rather than being ANDed together.
  const makes = ["volvo", "freightliner", "kenworth", "international"];
  const requiredMakes = require.filter((t) => makes.includes(t));
  const requiredKinds = require.filter((t) => !makes.includes(t));
  return {
    text: String(text).trim(),
    requiredKinds: [...new Set(requiredKinds)],
    requiredMakes: [...new Set(requiredMakes)],
    forbid: [...new Set(forbid)],
  };
}

// Why this truck does not suit this driver, or "" if it does.
export function restrictionProblem(restriction, truck) {
  if (!restriction) return "";
  const traits = truckTraits(truck);
  for (const trait of restriction.forbid) {
    if (traits[trait]) return `${truck.number} is ${trait.toUpperCase()}`;
  }
  for (const trait of restriction.requiredKinds) {
    if (!traits[trait]) return `${truck.number} is not ${trait.toUpperCase()}`;
  }
  if (restriction.requiredMakes.length && !restriction.requiredMakes.some((t) => traits[t])) {
    return `${truck.number} is not ${restriction.requiredMakes.map((m) => m.toUpperCase()).join(" or ")}`;
  }
  return "";
}

// ------------------------------------------------------------------- the check

export const ISSUE_SEVERITY = {
  "double-booked": "critical",
  "truck-unavailable": "critical",
  restriction: "critical",
  "tight-turn": "warning",
  "truck-unconfirmed": "warning",
  "truck-unknown": "warning",
  "no-driver": "warning",
  unassigned: "info",
};
const SEVERITY_RANK = { critical: 0, warning: 1, info: 2 };

// The board for one day.
//
//   blocks       every block from the upload, not just the day's -- a truck out
//                on a block that started yesterday is not free this morning
//   trucks       the roster: { number, status, category, make, fuel, body,
//                domicile, notes }
//   assignments  { [blockId]: truckNumber }
//   restrictions { [driver name, lower case]: "ONLY CNG" }
//   turnaroundMinutes  how long a truck needs between blocks (default 60)
// ------------------------------------------------- where the truck is right now

// Live Geotab state, when the caller has it: a map of truck number -> entry
// from yardStatusByTruck(). It is reported on each row and used to break ties
// when filling, but it never raises an issue on its own. A truck out on the
// road at two in the afternoon is exactly where it should be for a half past
// seven block, and warning about that would bury the real conflicts.
export function yardEntryFor(yard, number) {
  if (!yard || !number) return null;
  const raw = truckKey(number);
  if (yard[raw]) return yard[raw];
  // yard-status keys trucks by the first run of digits in the Geotab device
  // name, so "39275A" on the roster still finds device "Truck 39275".
  const digits = (String(number).match(/\d{3,}/g) || [])[0];
  return (digits && yard[digits]) || null;
}

export function planDay({
  blocks = [],
  trucks = [],
  assignments = {},
  restrictions = {},
  day,
  turnaroundMinutes = 60,
  yard = null,
} = {}) {
  blocks = withSpans(blocks);
  const roster = new Map();
  for (const t of trucks) {
    const number = String(t.number ?? t.truck_number ?? "").trim();
    if (!number) continue;
    roster.set(truckKey(number), {
      ...t,
      number,
      status: normalizeTruckStatus(t.status),
      domicile: String(t.domicile || "").trim(),
      notes: String(t.notes ?? t.issue ?? "").trim(),
    });
  }

  const restrictionFor = (block) => {
    for (const driver of block.drivers) {
      const parsed = parseRestriction(restrictions[driver.toLowerCase()]);
      if (parsed) return { driver, ...parsed };
    }
    return null;
  };

  const dayBlocks = blocksForDay(blocks, day);
  const carryIn = carryInBlocks(blocks, day);

  // Every block that holds a truck during or after this day, so an overlap
  // with yesterday's long block is caught as well as one within the day.
  const held = [...carryIn, ...dayBlocks].concat(
    blocks.filter((b) => b.startDate > day),
  );

  // truck -> the blocks it is on, in time order
  const legsByTruck = new Map();
  for (const block of held) {
    const assigned = assignments[block.blockId];
    if (!assigned) continue;
    const key = truckKey(assigned);
    if (!legsByTruck.has(key)) legsByTruck.set(key, []);
    legsByTruck.get(key).push(block);
  }
  for (const legs of legsByTruck.values()) legs.sort((a, b) => a.startMin - b.startMin);

  const issues = [];
  const add = (kind, block, message, extra = {}) =>
    issues.push({
      kind,
      severity: ISSUE_SEVERITY[kind] || "info",
      blockId: block ? block.blockId : null,
      driver: block ? block.driverLabel : null,
      message,
      ...extra,
    });

  // --- one pass per truck: overlaps and turnarounds
  const conflictBlocks = new Map(); // blockId -> [issue kinds]
  const noteConflict = (blockId, kind) => {
    if (!conflictBlocks.has(blockId)) conflictBlocks.set(blockId, []);
    conflictBlocks.get(blockId).push(kind);
  };

  for (const [key, legs] of legsByTruck) {
    const truck = roster.get(key);
    const number = truck ? truck.number : legs[0] && assignments[legs[0].blockId];
    for (let i = 1; i < legs.length; i += 1) {
      const prev = legs[i - 1];
      const next = legs[i];
      if (next.startMin < prev.endMin) {
        const over = prev.endMin - next.startMin;
        noteConflict(next.blockId, "double-booked");
        noteConflict(prev.blockId, "double-booked");
        add(
          "double-booked",
          next,
          `Truck ${number} is still on ${prev.blockId} until ${stampTime(prev.endAt)}` +
          `${prev.endDate !== next.startDate ? ` on ${prev.endDate}` : ""} — ` +
          `${hoursLabel(over)} overlap with this block's ${stampTime(next.startAt)} start.`,
          { truck: number, otherBlockId: prev.blockId, overlapMinutes: over },
        );
      } else {
        const gap = next.startMin - prev.endMin;
        if (gap < turnaroundMinutes) {
          noteConflict(next.blockId, "tight-turn");
          add(
            "tight-turn",
            next,
            `Truck ${number} comes off ${prev.blockId} only ${hoursLabel(gap)} before this block starts ` +
            `(needs ${hoursLabel(turnaroundMinutes)}).`,
            { truck: number, otherBlockId: prev.blockId, gapMinutes: gap },
          );
        }
      }
    }
  }

  // --- one pass per block on the board: roster state, restrictions, gaps
  const rows = dayBlocks.map((block) => {
    const assigned = assignments[block.blockId] || "";
    const truck = assigned ? roster.get(truckKey(assigned)) : null;
    const restriction = restrictionFor(block);
    const rowIssues = [...(conflictBlocks.get(block.blockId) || [])];

    if (!block.drivers.length) {
      rowIssues.push("no-driver");
      add("no-driver", block, "No driver on this block yet.");
    }

    if (!assigned) {
      rowIssues.push("unassigned");
      add("unassigned", block, "No truck assigned.");
    } else if (!truck) {
      rowIssues.push("truck-unknown");
      add("truck-unknown", block, `Truck ${assigned} is not on the roster.`, { truck: assigned });
    } else {
      if (truck.status === TRUCK_OUT) {
        rowIssues.push("truck-unavailable");
        add(
          "truck-unavailable",
          block,
          `Truck ${truck.number} is marked ${TRUCK_OUT}${truck.notes ? ` — ${truck.notes}` : ""}.`,
          { truck: truck.number },
        );
      } else if (truck.status === TRUCK_CONFIRM) {
        rowIssues.push("truck-unconfirmed");
        add("truck-unconfirmed", block, `Truck ${truck.number} still needs confirmation.`, { truck: truck.number });
      }
      const problem = restriction ? restrictionProblem(restriction, truck) : "";
      if (problem) {
        rowIssues.push("restriction");
        add("restriction", block, `${restriction.driver}: ${restriction.text} — ${problem}.`, { truck: truck.number });
      }
    }

    const kinds = [...new Set(rowIssues)];
    const severity = kinds
      .map((k) => ISSUE_SEVERITY[k] || "info")
      .sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b])[0] || "ok";

    return {
      ...block,
      truck: assigned,
      truckStatus: truck ? truck.status : "",
      truckNotes: truck ? truck.notes : "",
      restriction: restriction ? restriction.text : "",
      yard: assigned ? yardEntryFor(yard, assigned) : null,
      span: spanLabel(block),
      duration: hoursLabel(block.minutes),
      issues: kinds,
      severity: kinds.length ? severity : "ok",
    };
  });

  // --- which trucks are idle all day, so the dispatcher can see the slack
  const busyKeys = new Set();
  const dayStart = stampMinutes(`${day}T00:00`);
  const dayEnd = dayStart == null ? null : dayStart + 1440;
  for (const [key, legs] of legsByTruck) {
    if (dayEnd == null || legs.some((b) => b.startMin < dayEnd && b.endMin > dayStart)) busyKeys.add(key);
  }
  const idle = [...roster.values()]
    .filter((t) => !busyKeys.has(truckKey(t.number)))
    .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

  issues.sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      String(a.blockId).localeCompare(String(b.blockId)),
  );

  return {
    day,
    rows,
    issues,
    carryIn: carryIn.map((b) => ({
      ...b,
      truck: assignments[b.blockId] || "",
      span: spanLabel(b),
      duration: hoursLabel(b.minutes),
    })),
    idle,
    summary: {
      blocks: rows.length,
      assigned: rows.filter((r) => r.truck).length,
      unassigned: rows.filter((r) => !r.truck).length,
      noDriver: rows.filter((r) => r.issues.includes("no-driver")).length,
      multiDay: rows.filter((r) => r.spanDays > 0).length,
      carryIn: carryIn.length,
      idleTrucks: idle.length,
      rosterTrucks: roster.size,
      critical: issues.filter((i) => i.severity === "critical").length,
      warnings: issues.filter((i) => i.severity === "warning").length,
      clean: rows.filter((r) => r.severity === "ok").length,
      atYard: yard ? rows.filter((r) => r.yard && r.yard.state === "yard").length : null,
      away: yard ? rows.filter((r) => r.yard && r.yard.state === "out").length : null,
    },
  };
}

// ----------------------------------------------------------------- the suggester

// Fill the unassigned blocks, touching nothing already assigned.
//
// Greedy in start order, which is optimal enough for 31 blocks and, more to the
// point, explicable: the earliest block gets first pick, and a truck is only
// offered if it is genuinely free for the block's whole span plus turnaround.
//
// Preference order among free trucks: a roster truck at the block's own
// domicile, then "Good to use" over "Needs confirmation", then the one that
// has been standing the longest, so the fleet rotates instead of hammering
// whichever truck sorts first.
export function suggestAssignments({
  blocks = [],
  trucks = [],
  assignments = {},
  restrictions = {},
  day,
  turnaroundMinutes = 60,
  yard = null,
} = {}) {
  blocks = withSpans(blocks);
  const roster = (trucks || [])
    .map((t) => ({
      ...t,
      number: String(t.number ?? t.truck_number ?? "").trim(),
      status: normalizeTruckStatus(t.status),
      domicile: String(t.domicile || "").trim(),
    }))
    .filter((t) => t.number && t.status !== TRUCK_OUT);

  // Existing commitments, including blocks on other days.
  const busy = new Map(); // truck key -> [{startMin, endMin}]
  const claim = (number, block) => {
    const key = truckKey(number);
    if (!busy.has(key)) busy.set(key, []);
    busy.get(key).push({ startMin: block.startMin, endMin: block.endMin });
  };
  for (const block of blocks) {
    const assigned = assignments[block.blockId];
    if (assigned) claim(assigned, block);
  }

  const freeFor = (truck, block) => {
    const legs = busy.get(truckKey(truck.number)) || [];
    return legs.every(
      (leg) => block.startMin >= leg.endMin + turnaroundMinutes ||
        block.endMin + turnaroundMinutes <= leg.startMin,
    );
  };
  const lastRelease = (truck) =>
    (busy.get(truckKey(truck.number)) || []).reduce((max, leg) => Math.max(max, leg.endMin), -Infinity);

  const restrictionFor = (block) => {
    for (const driver of block.drivers) {
      const parsed = parseRestriction(restrictions[driver.toLowerCase()]);
      if (parsed) return parsed;
    }
    return null;
  };

  const picks = {};
  const unfilled = [];
  const targets = blocksForDay(blocks, day).filter((b) => !assignments[b.blockId]);

  for (const block of targets) {
    const restriction = restrictionFor(block);
    const candidates = roster.filter(
      (truck) => freeFor(truck, block) && !restrictionProblem(restriction, truck),
    );
    if (!candidates.length) {
      // Say which of the two things went wrong, and for a restriction give the
      // nearest miss. "No free truck matches the rule" sends the dispatcher
      // hunting; "122455 is not FREIGHTLINER or KENWORTH" tells them the
      // roster is missing a make, which is something they can actually fix.
      const free = roster.filter((truck) => freeFor(truck, block));
      let reason;
      if (!free.length) {
        reason = "no truck is free for this whole span";
      } else if (restriction) {
        const near = free.map((truck) => restrictionProblem(restriction, truck)).filter(Boolean)[0];
        reason = `no free truck matches "${restriction.text}"${near ? ` — e.g. ${near}` : ""}`;
      } else {
        reason = "no truck is free for this whole span";
      }
      unfilled.push({ blockId: block.blockId, driver: block.driverLabel, reason });
      continue;
    }
    candidates.sort((a, b) => {
      const dom = (t) => (block.domicile && t.domicile && t.domicile.toUpperCase() === block.domicile.toUpperCase() ? 0 : 1);
      // A truck standing in the yard can be handed over; one that is out on the
      // road has to get back first. Only a tiebreaker: it never overrides the
      // domicile or the roster status, and with no Geotab data it does nothing.
      const here = (t) => (yardEntryFor(yard, t.number) || {}).state === "yard" ? 0 : 1;
      return dom(a) - dom(b) ||
        (a.status === TRUCK_OK ? 0 : 1) - (b.status === TRUCK_OK ? 0 : 1) ||
        here(a) - here(b) ||
        lastRelease(a) - lastRelease(b) ||
        a.number.localeCompare(b.number, undefined, { numeric: true });
    });
    const chosen = candidates[0];
    picks[block.blockId] = chosen.number;
    claim(chosen.number, block);
  }

  return { picks, unfilled, filled: Object.keys(picks).length, considered: targets.length };
}

// ------------------------------------------------------- pasting the office sheet

// The office keeps its truck pool as side-by-side tables under headings
// ("Volvo Diesel Trucks", "CNG Daycab Trucks", ...) with a Truck #/Status pair
// under each. Pasting that is far quicker than typing 60 trucks in, so the
// paste is parsed rather than demanded in a particular shape: any line holding
// something that looks like a truck number next to something that looks like a
// status becomes a roster row, and the nearest heading above it is its
// category.
export function parseTruckPaste(text) {
  const CATEGORY = /\b(volvo|cng|sleeper|kenworth|freightliner|international|diesel|daycab|day cab)\b/i;
  const NUMBER = /^[A-Z]{0,4}\d{3,}[A-Z0-9-]*$/i;
  const STATUSY = /good|unavail|confirm|do not|down|oos|\bok\b/i;
  const trucks = [];
  const seen = new Set();
  // Headings by the COLUMN they sit in. The sheet puts four tables side by
  // side, so one heading line carries several categories, and a truck belongs
  // to the heading above it -- the nearest one at or left of its own column,
  // not simply the last one read. Reading the last one filed every Volvo under
  // "Sleeper".
  let headings = [];

  // Tabs when the paste has them (what a spreadsheet copy gives), runs of
  // spaces otherwise. Empty cells are KEPT either way: they are what makes a
  // column index mean the same thing on the heading line and the rows below.
  const split = (line) => (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/));

  for (const line of String(text || "").split(/\r?\n/)) {
    const cells = split(line).map((c) => c.trim());
    if (!cells.some(Boolean)) continue;

    // Headings first, because a heading does not get a line to itself. The
    // tables are different lengths, so "Kenworth Diesel Trucks" starts in
    // column 3 on the same line as a Sleeper truck in column 9:
    //
    //   Kenworth Diesel Trucks            FLD260264  Unavailable (CLT truck)
    //
    // Skipping any line that holds a truck number lost that heading entirely
    // and filed every Kenworth under whatever table had been in column 3
    // before it. So each heading is upserted into ITS OWN column and the rest
    // of the line is still read for trucks.
    for (const [col, label] of cells.entries()) {
      if (!label || !/truck/i.test(label) || !CATEGORY.test(label)) continue;
      if (NUMBER.test(label)) continue;
      const name = label.replace(/\btrucks?\b/i, "").trim();
      const at = headings.findIndex((h) => h.col === col);
      if (at >= 0) headings[at] = { col, label: name };
      else headings.push({ col, label: name });
      headings.sort((a, b) => a.col - b.col);
    }
    if (!cells.some((c) => NUMBER.test(c))) continue;

    for (let i = 0; i < cells.length; i += 1) {
      if (!NUMBER.test(cells[i])) continue;
      const number = cells[i].toUpperCase();

      // The status sits in the next filled cell. Splitting on runs of spaces
      // can cut "(CLT  truck)" in half, so cells keep being taken until the
      // parenthesis closes -- otherwise the home yard is lost.
      let status = "";
      let j = i + 1;
      while (j < cells.length) {
        const cell = cells[j];
        j += 1;
        if (!cell) { if (status) break; continue; }
        status = status ? `${status} ${cell}` : cell;
        if ((status.match(/\(/g) || []).length <= (status.match(/\)/g) || []).length) break;
      }
      if (!STATUSY.test(status)) continue;
      if (seen.has(truckKey(number))) continue;
      seen.add(truckKey(number));

      const heading = headings.filter((h) => h.col <= i).pop();
      // "Good to use/ (MGE truck)" — the parenthesis is the home yard.
      const home = (status.match(/\(([^)]*)\)/) || [, ""])[1].replace(/\btrucks?\b/i, "").trim();
      trucks.push({
        number,
        status: normalizeTruckStatus(status.replace(/\([^)]*\)/g, "")),
        category: (heading && heading.label) || (CATEGORY.exec(status) || [""])[0] || "",
        domicile: home,
        notes: "",
      });
      i = j - 1;
    }
  }
  return trucks;
}
