#!/usr/bin/env node
// hos-why.mjs — why does the portal think this driver is on this status?
//
//   node scripts/hos-why.mjs <accountId> "<driver name>"
//
// Prints the raw DutyStatusLog records Geotab returns for that driver, newest
// first, next to what the portal concludes from them. When the app and MyGeotab
// disagree about a duty status, this says which side is wrong and why: either
// the newest record is missing from the answer, or it is there and the portal
// read it wrong.
//
// Read-only. It makes one login and one Get, so it cannot add failed logins
// beyond the one attempt the circuit breaker already allows for.
import { listAccounts, getAccountCredentials } from "../db.mjs";
import { namesMatch } from "../name-match.mjs";

const [accountArg, driverArg] = process.argv.slice(2);
if (!accountArg) {
  console.error('usage: node scripts/hos-why.mjs <accountId> "<driver name>"');
  process.exit(1);
}

const all = listAccounts();
const hits = all.filter((a) => a.id === accountArg
  || a.name.toLowerCase().includes(accountArg.toLowerCase()));
if (hits.length !== 1) {
  console.error(hits.length ? `"${accountArg}" matches more than one account:` : `No account matches "${accountArg}".`);
  for (const a of (hits.length ? hits : all)) console.error(`  ${a.id}  ${a.name}`);
  process.exit(1);
}
const account = hits[0];
const creds = getAccountCredentials(account.id);
if (!creds || !creds.geotab || !creds.geotab.username) {
  console.error(`${account.name} has no Geotab credentials.`);
  process.exit(1);
}

// geotab.mjs refuses to retry a login the 2-strike breaker has blocked, and
// says so, so this cannot spend failed logins on an account that is already in
// trouble. Surface that refusal plainly rather than as a stack trace.
const { computeReadiness } = await import("../geotab.mjs");
let readiness;
try {
  readiness = await computeReadiness(creds.geotab);
} catch (error) {
  console.error(String(error.message || error));
  process.exit(1);
}

const drivers = readiness.drivers || [];
const matched = driverArg
  ? drivers.filter((d) => namesMatch(d.driverName, driverArg)
      || d.driverName.toLowerCase().includes(driverArg.toLowerCase()))
  : drivers;

if (!matched.length) {
  console.error(`No driver on ${account.name} matches "${driverArg}". Names Geotab returned:`);
  for (const d of drivers) console.error(`  ${d.driverName}`);
  process.exit(1);
}

console.log(`${account.name} — read at ${new Date().toISOString()}`);
for (const d of matched) {
  console.log("");
  console.log(`  ${d.driverName}`);
  console.log(`    portal says        ${d.currentStatus}  (${d.readiness || "?"})`);
  console.log(`    since              ${d.lastStatusChange || "--"}`);
  console.log(`    break / drive      ${d.breakDisplay || "--"} / ${d.drivingDisplay || "--"}`);
  console.log(`    shift / cycle      ${d.workdayDisplay || "--"} / ${d.cycleRemainingDisplay || "--"}`);
  if (d.note) console.log(`    note               ${d.note}`);
}

// The raw answer, for the one driver asked about. This is what separates "the
// record never came back" from "it came back and we dropped it".
if (driverArg && matched.length === 1) {
  const { rawDutyLogs } = await import("../geotab.mjs");
  try {
    const { logs, logsError, limit } = await rawDutyLogs(creds.geotab, matched[0].id);
    console.log("");
    console.log(`  Geotab returned ${logs.length} duty status log(s) for the last 7 days (cap ${limit}).`);
    if (logsError) console.log(`  log error: ${logsError}`);
    if (logs.length >= limit) {
      console.log("  *** AT THE CAP. Geotab does not promise the newest records when it");
      console.log("      truncates, so the current status can be missing from this answer.");
    }
    const newest = [...logs]
      .sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime))
      .slice(0, 8);
    console.log("  newest records in the answer:");
    for (const log of newest) {
      console.log(`    ${log.dateTime}  ${String(log.status).padEnd(4)}` +
        `  eventRecordStatus=${log.eventRecordStatus}  isIgnored=${log.isIgnored}  id=${log.id}`);
    }
    const oldest = [...logs].sort((a, b) => new Date(a.dateTime) - new Date(b.dateTime))[0];
    if (oldest) console.log(`  oldest in the answer: ${oldest.dateTime}`);
  } catch (error) {
    console.log(`  could not read the raw logs: ${String(error.message || error)}`);
  }
}

console.log("");
console.log("Read it like this:");
console.log("  - newest record here is OLDER than MyGeotab's last status change");
console.log("    -> the record was not in the answer. If the count is at the cap,");
console.log("       that is why.");
console.log("  - newest record here MATCHES MyGeotab but the portal says otherwise");
console.log("    -> we dropped it: check eventRecordStatus (only 1 is kept) and");
console.log("       isIgnored (true is dropped).");
