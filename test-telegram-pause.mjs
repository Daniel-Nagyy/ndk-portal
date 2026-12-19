// test-telegram-pause.mjs — pausing an account's Telegram actually silences it.
//
// Nothing here posts: fetch is stubbed and fails loudly if a paused account
// ever reaches it. The point of the pause is that a group being paged about
// something wrong can be shut up in one command without unpicking any
// configuration — so resume must restore exactly what was there.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ndk-pause-"));
process.env.DB_PATH = join(dir, "test.db");
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.TELEGRAM_CHAT_ID = "";

const posts = [];
globalThis.fetch = async (url, init) => {
  posts.push({ url: String(url), body: JSON.parse(init.body) });
  return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: posts.length } }) };
};

const {
  createAccount, updateAccount, addFocusGroup,
  telegramPause, pauseTelegram, resumeTelegram, getAccountCredentials, focusGroups,
} = await import("./db.mjs");
const { sendTelegramToAccount } = await import("./notify.mjs");

let failures = 0;
function ok(label, cond) {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failures += 1;
}

const acct = createAccount({ name: "Ezer Test", slug: "ezer-test" });
const id = acct.id || acct;
updateAccount(id, { telegramBotToken: "111:MAIN", telegramChatId: "-100111" });
addFocusGroup(id, { chatId: "-100222", botToken: "222:FOCUS", label: "focus one" });
addFocusGroup(id, { chatId: "-100333", botToken: "333:FOCUS", label: "focus two" });

ok("it starts unpaused", telegramPause(id).paused === false);

const before = await sendTelegramToAccount(id, "normal message");
ok("the main chat sends while running", before.ok === true);
posts.length = 0;
await sendTelegramToAccount(id, "focus message", { focus: true });
ok("both focus groups send while running", posts.length === 2);

// Pause it.
posts.length = 0;
pauseTelegram(id, "duty status wrong on Ezer");
const p = telegramPause(id);
ok("it reads as paused", p.paused === true);
ok("with the reason kept", p.reason === "duty status wrong on Ezer");
ok("and a timestamp", Boolean(p.since));

const main = await sendTelegramToAccount(id, "should not send");
ok("the main chat is silent", main.ok === false && main.skipped === "paused");
const focus = await sendTelegramToAccount(id, "should not send", { focus: true });
ok("every focus group is silent", focus.ok === false && focus.skipped === "paused");
ok("nothing at all reached Telegram", posts.length === 0);

// Pausing must not look like an unconfigured account, or resuming means
// setting it all up again.
const creds = getAccountCredentials(id);
ok("the main chat id is untouched", creds.telegram.chatId === "-100111");
ok("both focus groups are untouched", focusGroups(id).length === 2);

// Another account is unaffected.
const other = createAccount({ name: "Other Test", slug: "other-pause-test" });
const otherId = other.id || other;
updateAccount(otherId, { telegramBotToken: "999:MAIN", telegramChatId: "-100999" });
posts.length = 0;
const theirs = await sendTelegramToAccount(otherId, "still sending");
ok("another account still sends", theirs.ok === true && posts.length === 1);

// Resume.
posts.length = 0;
resumeTelegram(id);
ok("it reads as running again", telegramPause(id).paused === false);
const back = await sendTelegramToAccount(id, "sending again");
ok("the main chat sends again", back.ok === true);
await sendTelegramToAccount(id, "focus again", { focus: true });
ok("both focus groups send again", posts.length === 3);
ok("and no backlog arrived", posts.every((x) => !String(x.body.text).includes("should not send")));

try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the handle */ }

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
