// Run with:  node test-telegram-focus.mjs
//
// Which bot writes to which group.
//
// A Telegram bot can only post to a group it has been added to, so a second
// group usually means a second bot. If the main bot were used for a focus group
// it is not in, Telegram answers "chat not found" -- which reads exactly like a
// wrong chat id, and sends you looking in the wrong place. So this pins the
// pairing: focus messages go out on the focus bot, everything else on the main
// one, and an account with no focus bot behaves exactly as it did before.
//
// fetch is stubbed throughout: no message is sent to anybody's group.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `ndk-tg-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
process.env.DB_PATH = dbFile;
process.env.TELEGRAM_BOT_TOKEN = "111111:MAIN-ENV-BOT-TOKEN-for-the-test-only";
process.env.TELEGRAM_CHAT_ID = "-100111";
delete process.env.TELEGRAM_FOCUS_CHAT_ID;
delete process.env.TELEGRAM_FOCUS_BOT_TOKEN;

const db = await import("./db.mjs");
const { sendTelegramToAccount } = await import("./notify.mjs");

const MAIN_BOT = "222222:ACCOUNT-MAIN-BOT-TOKEN-for-the-test";
const FOCUS_BOT = "333333:FOCUS-ONLY-BOT-TOKEN-for-the-test";

// Every call recorded, nothing sent.
const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: JSON.parse(init.body) });
  return { ok: true, status: 200, text: async () => "{}" };
};
const lastCall = () => calls[calls.length - 1];
const botOf = (url) => /\/bot([^/]+)\//.exec(url)[1];

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

const mk = (name, extra = {}) => db.createAccount({
  name, slug: name.toLowerCase().replace(/\s+/g, "-"), ...extra,
});

console.log("--- a focus group with its own bot");
{
  const a = mk("Ezer Transport", {
    telegramBotToken: MAIN_BOT,
    telegramChatId: "-100222",
    telegramFocusChatId: "-5546171935",
    telegramFocusBotToken: FOCUS_BOT,
  });

  const main = await sendTelegramToAccount(a.id, "hello");
  ok("the main message was sent", main.ok);
  eq("to the main chat", lastCall().body.chat_id, "-100222");
  eq("on the account's own bot", botOf(lastCall().url), MAIN_BOT);

  const focus = await sendTelegramToAccount(a.id, "hello", { focus: true });
  ok("the focus copy was sent", focus.ok);
  eq("to the focus chat", lastCall().body.chat_id, "-5546171935");
  eq("on the focus group's own bot", botOf(lastCall().url), FOCUS_BOT);
  ok("and not on the main bot", botOf(lastCall().url) !== MAIN_BOT);
}

console.log("\n--- a focus group with no bot of its own is unchanged");
{
  const a = mk("Shared Bot Co", {
    telegramBotToken: MAIN_BOT,
    telegramChatId: "-100333",
    telegramFocusChatId: "-100444",
  });
  await sendTelegramToAccount(a.id, "hi", { focus: true });
  eq("it falls back to the account's bot", botOf(lastCall().url), MAIN_BOT);
  eq("and still targets the focus chat", lastCall().body.chat_id, "-100444");
}

console.log("\n--- an account with no Telegram of its own");
{
  const a = mk("Env Fallback Co");
  await sendTelegramToAccount(a.id, "hi");
  eq("the env bot sends", botOf(lastCall().url), process.env.TELEGRAM_BOT_TOKEN);
  eq("to the env chat", lastCall().body.chat_id, "-100111");

  const before = calls.length;
  const focus = await sendTelegramToAccount(a.id, "hi", { focus: true });
  eq("with no focus group, nothing is sent", calls.length, before);
  eq("and it says why", focus.skipped, "no_focus_chat");
}

console.log("\n--- the token is stored, not echoed");
{
  const a = mk("Round Trip Co", {
    telegramFocusChatId: "-100555",
    telegramFocusBotToken: FOCUS_BOT,
  });
  const creds = db.getAccountCredentials(a.id);
  eq("it reads back intact", creds.telegram.focusBotToken, FOCUS_BOT);

  const pub = db.publicAccount(db.getAccount(a.id));
  ok("the public shape says a focus bot exists", pub.hasTelegramFocusBot === true);
  ok("but never carries the token", !JSON.stringify(pub).includes("FOCUS-ONLY"));

  // Removing it drops back to the account bot rather than leaving a dead token.
  db.updateAccount(a.id, { telegramFocusBotToken: "" });
  eq("clearing it empties the field", db.getAccountCredentials(a.id).telegram.focusBotToken, "");
  ok("and the public shape agrees", db.publicAccount(db.getAccount(a.id)).hasTelegramFocusBot === false);

  // An update that does not mention the focus bot must not wipe it.
  db.updateAccount(a.id, { telegramFocusBotToken: FOCUS_BOT });
  db.updateAccount(a.id, { name: "Round Trip Co 2" });
  eq("an unrelated update leaves it alone", db.getAccountCredentials(a.id).telegram.focusBotToken, FOCUS_BOT);
}

for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
  try { fs.rmSync(f, { force: true }); } catch { /* the OS will get to it */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
