#!/usr/bin/env node
// driver-mute.mjs — stop HOS alerts for one driver on one account.
//
//   node scripts/driver-mute.mjs list [accountId]
//   node scripts/driver-mute.mjs add <accountId> "<full name>" [note]
//   node scripts/driver-mute.mjs drop <accountId> "<name>"
//   node scripts/driver-mute.mjs check <accountId> "<name>"
//
// Names are matched the way the rest of the portal matches drivers (first +
// last, middle names and "Last, First" both fine), so one entry covers every
// spelling Geotab and Relay use. A single token is refused on purpose: "rome"
// alone could be anyone, so mute the full name.
import { listAccounts, mutedDrivers, muteDriver, unmuteDriver, isDriverMuted } from "../db.mjs";
import { nameTokens } from "../name-match.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function accountsOf(id) {
  const all = listAccounts();
  if (!id) return all;
  const hit = all.filter((a) => a.id === id || a.name.toLowerCase().includes(String(id).toLowerCase()));
  if (!hit.length) {
    console.error(`No account matches "${id}". Known accounts:`);
    for (const a of all) console.error(`  ${a.id}  ${a.name}`);
    process.exit(1);
  }
  if (hit.length > 1) {
    console.error(`"${id}" matches more than one account:`);
    for (const a of hit) console.error(`  ${a.id}  ${a.name}`);
    process.exit(1);
  }
  return hit;
}

function show(account) {
  const rows = mutedDrivers(account.id);
  console.log(`${account.name} (${account.id})`);
  if (!rows.length) {
    console.log("  no muted drivers — everyone gets HOS alerts");
    return;
  }
  for (const row of rows) {
    console.log(`  muted: ${row.driver}${row.note ? `  (${row.note})` : ""}  since ${row.createdAt}`);
  }
}

if (cmd === "list" || !cmd) {
  for (const account of accountsOf(rest[0])) show(account);
} else if (cmd === "add") {
  const [id, name, ...note] = rest;
  if (!id || !name) {
    console.error('usage: add <accountId> "<full name>" [note]');
    process.exit(1);
  }
  if (nameTokens(name).length < 2) {
    console.error(`"${name}" is a single name. Give the full name so it cannot match the wrong driver.`);
    process.exit(1);
  }
  const [account] = accountsOf(id);
  const saved = muteDriver(account.id, name, note.join(" "));
  console.log(`Muted ${saved.driver} on ${account.name}. No more HOS alerts for this driver.`);
  show(account);
} else if (cmd === "drop") {
  const [id, name] = rest;
  if (!id || !name) {
    console.error('usage: drop <accountId> "<name>"');
    process.exit(1);
  }
  const [account] = accountsOf(id);
  const n = unmuteDriver(account.id, name);
  console.log(n ? `Unmuted ${name} on ${account.name}.` : `${name} was not muted on ${account.name}.`);
  show(account);
} else if (cmd === "check") {
  const [id, name] = rest;
  if (!id || !name) {
    console.error('usage: check <accountId> "<name>"');
    process.exit(1);
  }
  const [account] = accountsOf(id);
  console.log(isDriverMuted(account.id, name)
    ? `${name} is muted on ${account.name} — no HOS alerts.`
    : `${name} is NOT muted on ${account.name} — HOS alerts still send.`);
} else {
  console.error("commands: list | add | drop | check");
  process.exit(1);
}
