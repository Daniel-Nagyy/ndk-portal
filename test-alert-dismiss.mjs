// test-alert-dismiss.mjs — a cleared alert stays cleared.
//
// The complaint this covers: "Clear all does nothing, they get back". The
// engines re-raise on their own cooldowns, so clearing the board used to buy a
// few minutes at most.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ndk-dismiss-"));
process.env.DB_PATH = join(dir, "test.db");

const {
  db, createAccount, recordAlert, dismissAlert, dismissAlerts, listAlerts,
} = await import("./db.mjs");

let failures = 0;
function ok(label, cond) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failures += 1;
}

const acct = createAccount({ name: "Dismiss Test", slug: "dismiss-test" });
const id = acct.id || acct;
const other = createAccount({ name: "Other Co", slug: "other-co" });
const otherId = other.id || other;

const warn = {
  accountId: id, kind: "hos-risk", severity: "warning",
  title: "⏰ HOS Warning — Test Driver", body: "Break: 0:45 left (~45 min).",
  dedupeKey: "hos-d1-break",
};

const first = recordAlert(warn);
ok("the alert lands the first time", first && first.id);
ok("and shows on the board", listAlerts({ accountIds: [id] }).length === 1);

// Re-raised while still open: the engines do this every cooldown.
recordAlert(warn);
ok("an open alert can still be re-raised", listAlerts({ accountIds: [id] }).length === 2);

// Clear everything, the way the extension's "Clear all" does.
const cleared = dismissAlerts({ accountId: id, maxId: null, userId: "extension" });
ok("clearing the board clears both rows", cleared === 2);
ok("the board is empty", listAlerts({ accountIds: [id] }).length === 0);

// The whole point: the next poll must not put it straight back.
ok("re-raising the same alert is suppressed", recordAlert(warn) === null);
ok("the board stays empty", listAlerts({ accountIds: [id] }).length === 0);

// A worsening clock is a different severity and different wording, so it must
// still get through -- this is the part that must not be over-suppressed.
const urgent = recordAlert({
  ...warn, severity: "critical",
  title: "⛔ HOS 20 MIN — Test Driver", body: "Break runs out in 18 min. Act now.",
});
ok("a worse tier on the same tag still lands", urgent && urgent.id);
ok("and shows on the board", listAlerts({ accountIds: [id] }).length === 1);

// Another driver, another account, and an untagged alert are all unaffected.
ok("another driver's alert lands", recordAlert({ ...warn, dedupeKey: "hos-d2-break" }) !== null);
ok("another account's alert lands", recordAlert({ ...warn, accountId: otherId }) !== null);
ok("an alert with no dedupe key always lands", recordAlert({ ...warn, dedupeKey: null }) !== null);

// Suppression expires: once the window passes, a still-true condition is
// allowed to come back rather than being muted forever.
db.prepare("UPDATE alerts SET dismissed_at = datetime('now', '-48 hours') WHERE dismissed_at IS NOT NULL").run();
ok("it comes back once the window has passed", recordAlert(warn) !== null);

// A single-card Clear behaves the same way.
const fresh = recordAlert({ ...warn, dedupeKey: "hos-d9-drive", title: "⏰ Drive — D9" });
dismissAlert(fresh.id, "extension");
ok("one cleared card does not return either",
  recordAlert({ ...warn, dedupeKey: "hos-d9-drive", title: "⏰ Drive — D9" }) === null);

try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the handle */ }

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
