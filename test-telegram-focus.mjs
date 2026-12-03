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

console.log("\n--- two focus groups at once");
{
  // Ezer's case: a working focus group already, and a second one opened on its
  // own bot. Both must get the copy, on their own tokens.
  const a = mk("Two Group Co", {
    telegramBotToken: MAIN_BOT,
    telegramChatId: "-100666",
    telegramFocusChatId: "-100777",
  });
  const added = db.addFocusGroup(a.id, { chatId: "-5546171935", botToken: FOCUS_BOT, label: "Ezer Notifications" });
  ok("the second group was added", added.added === true && added.primary === false);
  ok("adding the same chat twice does nothing", db.addFocusGroup(a.id, { chatId: "-5546171935" }).added === false);

  const groups = db.focusGroups(a.id);
  eq("there are two", groups.length, 2);
  eq("the original is still first", groups[0].chatId, "-100777");
  eq("and still on the account bot", groups[0].botToken, MAIN_BOT);
  eq("the new one is second", groups[1].chatId, "-5546171935");
  eq("on its own bot", groups[1].botToken, FOCUS_BOT);
  eq("carrying its label", groups[1].label, "Ezer Notifications");

  const before = calls.length;
  const res = await sendTelegramToAccount(a.id, "focus alert", { focus: true });
  eq("both were messaged", calls.length - before, 2);
  eq("the result says two groups", res.groups, 2);
  eq("and two delivered", res.sent, 2);
  ok("overall ok", res.ok);

  const sent = calls.slice(before);
  eq("the first on the account bot", botOf(sent[0].url), MAIN_BOT);
  eq("to the original chat", sent[0].body.chat_id, "-100777");
  eq("the second on the Ezer bot", botOf(sent[1].url), FOCUS_BOT);
  eq("to the Ezer chat", sent[1].body.chat_id, "-5546171935");
  eq("both carry the same text", sent[0].body.text, sent[1].body.text);

  // The main chat is untouched by any of this.
  const mainBefore = calls.length;
  await sendTelegramToAccount(a.id, "everything");
  eq("the main group still gets exactly one copy", calls.length - mainBefore, 1);
  eq("on the account bot", botOf(lastCall().url), MAIN_BOT);
  eq("to the main chat", lastCall().body.chat_id, "-100666");
}

console.log("\n--- one broken group must not silence the other");
{
  const a = mk("Half Broken Co", {
    telegramBotToken: MAIN_BOT,
    telegramChatId: "-100888",
    telegramFocusChatId: "-100999",
  });
  db.addFocusGroup(a.id, { chatId: "-100000", botToken: FOCUS_BOT });

  // Telegram refuses the second group: the bot was never added to it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    if (body.chat_id === "-100000") {
      return { ok: false, status: 400, text: async () => JSON.stringify({ description: "Bad Request: chat not found" }) };
    }
    return { ok: true, status: 200, text: async () => "{}" };
  };

  const res = await sendTelegramToAccount(a.id, "focus alert", { focus: true });
  globalThis.fetch = realFetch;

  ok("the good group still received it", res.ok === true);
  eq("one of two delivered", [res.sent, res.groups], [1, 2]);
  const bad = res.results.find((r) => r.chatId === "-100000");
  ok("the broken one is reported", bad && bad.ok === false);
  ok("with Telegram's own words", /chat not found/i.test(bad.description || ""));
}

console.log("\n--- removing the first group promotes the next");
{
  const a = mk("Promote Co", { telegramBotToken: MAIN_BOT, telegramFocusChatId: "-101111" });
  db.addFocusGroup(a.id, { chatId: "-102222", botToken: FOCUS_BOT, label: "second" });
  db.removeFocusGroup(a.id, "-101111");

  const groups = db.focusGroups(a.id);
  eq("one group left", groups.length, 1);
  eq("the second was promoted", groups[0].chatId, "-102222");
  ok("it kept its own bot", groups[0].ownBot === true);
  eq("and it is the primary now", db.getAccountCredentials(a.id).telegram.focusChatId, "-102222");
  eq("with nothing stranded behind it", db.getAccountCredentials(a.id).telegram.focusExtra.length, 0);

  eq("removing one that is not there says so", db.removeFocusGroup(a.id, "-109999").removed, false);
  db.removeFocusGroup(a.id, "-102222");
  eq("removing the last leaves none", db.focusGroups(a.id).length, 0);
}

for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
  try { fs.rmSync(f, { force: true }); } catch { /* the OS will get to it */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
