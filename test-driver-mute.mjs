// test-driver-mute.mjs — muting one driver silences that driver's HOS alerts
// and nobody else's, across the spellings Geotab and Relay use.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ndk-mute-"));
process.env.DB_PATH = join(dir, "test.db");

const { createAccount, mutedDrivers, muteDriver, unmuteDriver, isDriverMuted } = await import("./db.mjs");

let failures = 0;
function ok(label, cond) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failures += 1;
}

const account = createAccount({ name: "Legendary Test", slug: "legendary-test" });
const id = account.id || account;
const other = createAccount({ name: "Other Test", slug: "other-test" });
const otherId = other.id || other;

ok("nothing is muted to begin with", mutedDrivers(id).length === 0);
ok("an unmuted driver alerts", !isDriverMuted(id, "ROMETRICK QUINTARD CAMP"));

muteDriver(id, "Rometrick Quintard Camp", "dispatcher asked");

ok("muted as Geotab spells it", isDriverMuted(id, "ROMETRICK QUINTARD CAMP"));
ok("muted as Relay spells it", isDriverMuted(id, "Camp, Rometrick"));
ok("muted without the middle name", isDriverMuted(id, "Rometrick Camp"));
ok("muted with odd spacing", isDriverMuted(id, "  rometrick   quintard  camp "));

// The whole point of the feature: other drivers keep alerting.
ok("another driver still alerts", !isDriverMuted(id, "Russell Belk Dillard"));
ok("a same-last-name driver still alerts", !isDriverMuted(id, "Jerome Walker"));
ok("a blank name is not muted", !isDriverMuted(id, ""));
ok("a placeholder name is not muted", !isDriverMuted(id, "Unknown Driver"));

// A single token is ambiguous, so it must not mute the whole fleet.
ok("one bare token does not match", !isDriverMuted(id, "rome"));

// The mute is per account.
ok("the mute does not leak to another account", !isDriverMuted(otherId, "Rometrick Quintard Camp"));

// Re-muting updates rather than duplicating.
muteDriver(id, "Rometrick Quintard Camp", "still muted");
const rows = mutedDrivers(id);
ok("re-muting does not duplicate the row", rows.length === 1);
ok("the note is updated", rows[0].note === "still muted");

// Unmute by a different spelling than the one stored.
ok("unmuted by a partial spelling", unmuteDriver(id, "Rometrick Camp") === 1);
ok("alerts resume after unmuting", !isDriverMuted(id, "ROMETRICK QUINTARD CAMP"));
ok("the table is empty again", mutedDrivers(id).length === 0);
ok("unmuting someone who was not muted is a no-op", unmuteDriver(id, "Nobody Here") === 0);

try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the sqlite handle */ }

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
