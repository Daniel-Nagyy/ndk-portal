// Run with:  node test-focus-upgrade.mjs
//
// Upgrading a database that already has working focus groups.
//
// Ezer's group has been running for weeks. Adding a second one must not
// disturb it: the row is already there, the columns it uses are the same ones,
// and nothing re-enters a chat id or a token by hand. This builds a database
// in the OLD shape -- the two new columns genuinely absent -- puts a working
// account in it, then opens it with the current code and checks that what was
// there still is, and still behaves identically.
//
// fetch is stubbed: no message is sent to anybody's group.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const dbFile = path.join(os.tmpdir(), `ndk-upgrade-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbFile;
process.env.TELEGRAM_BOT_TOKEN = "111111:ENV-BOT-for-the-test-only";
process.env.TELEGRAM_CHAT_ID = "-100111";

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

const ACCOUNT_BOT = "222222:THE-ACCOUNT-BOT-already-in-production";
const OLD_FOCUS_CHAT = "-1009998887";
const NEW_FOCUS_CHAT = "-5546171935";
const NEW_FOCUS_BOT = "333333:THE-SECOND-GROUPS-OWN-BOT-token";

const { spawnSync } = await import("node:child_process");
const node = (source) => spawnSync(process.execPath, ["--input-type=module", "-e", source], {
  cwd: process.cwd(), encoding: "utf8",
});

// --- 1. a database as it was before this change, with a working focus group.
//
// In its own process: db.mjs holds its connection open for the life of the
// process, and the ALTER TABLE below needs the file to itself.
{
  const seed = node(`
    process.env.DB_PATH = ${JSON.stringify(dbFile)};
    const db = await import("./db.mjs");
    db.createAccount({
      name: "Ezer Transport", slug: "ezer",
      telegramBotToken: ${JSON.stringify(ACCOUNT_BOT)},
      telegramChatId: "-100222",
      telegramFocusChatId: ${JSON.stringify(OLD_FOCUS_CHAT)},
    });
  `);
  if (seed.status !== 0) {
    console.error("could not seed the old database:\n" + (seed.stderr || seed.stdout));
    process.exit(1);
  }
}

// Drop the new columns, so what follows is a true upgrade and not a database
// that was born with them.
{
  const raw = new Database(dbFile);
  raw.exec("PRAGMA journal_mode = DELETE");
  raw.exec("ALTER TABLE accounts DROP COLUMN telegram_focus_bot_token_enc");
  raw.exec("ALTER TABLE accounts DROP COLUMN telegram_focus_extra");
  const cols = raw.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name);
  ok("the database is now in the old shape", !cols.includes("telegram_focus_extra"));
  ok("and the account is in it", raw.prepare("SELECT count(*) n FROM accounts").get().n === 1);
  ok("with its focus group", raw.prepare("SELECT telegram_focus_chat_id c FROM accounts").get().c === OLD_FOCUS_CHAT);
  raw.close();
}

// --- 2. open it with the current code, in a fresh process-level import
const probe = `
  process.env.DB_PATH = ${JSON.stringify(dbFile)};
  process.env.TELEGRAM_BOT_TOKEN = ${JSON.stringify(process.env.TELEGRAM_BOT_TOKEN)};
  process.env.TELEGRAM_CHAT_ID = ${JSON.stringify(process.env.TELEGRAM_CHAT_ID)};

  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  const db = await import("./db.mjs");
  const { sendTelegramToAccount } = await import("./notify.mjs");
  const acct = db.listAccounts()[0];

  const before = db.focusGroups(acct.id);
  await sendTelegramToAccount(acct.id, "focus alert", { focus: true });
  const afterOne = calls.length;

  const added = db.addFocusGroup(acct.id, {
    chatId: ${JSON.stringify(NEW_FOCUS_CHAT)},
    botToken: ${JSON.stringify(NEW_FOCUS_BOT)},
    label: "Ezer Notifications",
  });

  await sendTelegramToAccount(acct.id, "focus alert", { focus: true });
  await sendTelegramToAccount(acct.id, "everything");

  console.log(JSON.stringify({
    account: acct.name,
    chatId: db.getAccountCredentials(acct.id).telegram.chatId,
    before,
    added,
    after: db.focusGroups(acct.id),
    firstSend: calls.slice(0, afterOne),
    rest: calls.slice(afterOne),
  }));
`;
const run = node(probe);
if (run.status !== 0) {
  console.error("probe failed:\n" + (run.stderr || run.stdout));
  process.exit(1);
}
const out = JSON.parse(run.stdout.trim().split("\n").pop());
const botOf = (url) => /\/bot([^/]+)\//.exec(url)[1];

console.log("\n--- the upgrade leaves the existing group exactly as it was");
{
  eq("the account survived", out.account, "Ezer Transport");
  eq("its main chat is untouched", out.chatId, "-100222");
  eq("it still has its one focus group", out.before.length, 1);
  eq("the same chat id, not re-entered", out.before[0].chatId, OLD_FOCUS_CHAT);
  eq("still on the account's own bot", out.before[0].botToken, ACCOUNT_BOT);
  ok("and it is still the first one", out.before[0].primary === true);

  eq("a focus alert goes out once, as before", out.firstSend.length, 1);
  eq("to the same chat", out.firstSend[0].body.chat_id, OLD_FOCUS_CHAT);
  eq("on the same bot", botOf(out.firstSend[0].url), ACCOUNT_BOT);
}

console.log("\n--- adding the second group does not disturb the first");
{
  ok("the second was added", out.added.added === true);
  ok("as an extra, not in place of the first", out.added.primary === false);
  eq("there are two now", out.after.length, 2);
  eq("the original is still first", out.after[0].chatId, OLD_FOCUS_CHAT);
  eq("still on the account bot", out.after[0].botToken, ACCOUNT_BOT);
  eq("the new one is second", out.after[1].chatId, NEW_FOCUS_CHAT);
  eq("on its own bot", out.after[1].botToken, NEW_FOCUS_BOT);

  const focus = out.rest.filter((c) => c.body.text === "focus alert");
  eq("the focus alert now reaches both", focus.length, 2);
  eq("the old group still gets it on the old bot", [focus[0].body.chat_id, botOf(focus[0].url)], [OLD_FOCUS_CHAT, ACCOUNT_BOT]);
  eq("the new group on the new bot", [focus[1].body.chat_id, botOf(focus[1].url)], [NEW_FOCUS_CHAT, NEW_FOCUS_BOT]);

  const main = out.rest.filter((c) => c.body.text === "everything");
  eq("the main chat still gets exactly one copy", main.length, 1);
  eq("unchanged", [main[0].body.chat_id, botOf(main[0].url)], ["-100222", ACCOUNT_BOT]);
}

for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
  try { fs.rmSync(f, { force: true }); } catch { /* the OS will get to it */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
