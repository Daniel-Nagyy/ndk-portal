// Inspect, set, clear or test an account's Telegram chat IDs. Run ON the Railway
// container (railway ssh), where DB_PATH points at the production database.
//
//   node scripts/telegram-chat.mjs status
//   node scripts/telegram-chat.mjs set   <accountId> <main|focus> <chatId>
//   node scripts/telegram-chat.mjs clear <accountId> <main|focus>
//   node scripts/telegram-chat.mjs test  <accountId> <main|focus>
//   node scripts/telegram-chat.mjs bot   <accountId> focus <botToken|->
//   node scripts/telegram-chat.mjs add   <accountId> focus <chatId> [botToken] [label]
//   node scripts/telegram-chat.mjs drop  <accountId> focus <chatId>
//   node scripts/telegram-chat.mjs pause <accountId> [reason]
//   node scripts/telegram-chat.mjs resume <accountId>
//
// "pause" silences every Telegram group on that account -- main and focus --
// until "resume". Nothing is queued: paused messages are dropped, not held.
// Push and the alert board carry on, so the alerts are still there to review.
//
// An account may watch SEVERAL focus groups: "set" replaces the first one,
// "add" opens another alongside it, and every one of them gets the copy.
//
// "main"  = the group that gets every alert (HOS + all Netradyne).
// "focus" = the quieter second group: roadside parking, distraction, drowsiness,
//           and any HOS clock at 20 minutes left.
//
// The focus group may be watched by its own bot ("bot ... focus <token>"), since
// Telegram only lets a bot write to a group it has been added to. "-" removes it
// and the focus group goes back to the account's own bot.
//
// "test" sends a real message so you can confirm the bot is actually in the group.
import {
  listAccounts, getAccount, getAccountCredentials, updateAccount,
  focusGroups, addFocusGroup, removeFocusGroup,
  telegramPause, pauseTelegram, resumeTelegram,
} from "../db.mjs";
import { sendTelegramToAccount } from "../notify.mjs";

const [cmd, accountId, which, chatId, botArg, labelArg] = process.argv.slice(2);
const TARGETS = ["main", "focus"];

function usage(msg) {
  if (msg) console.error(`Error: ${msg}\n`);
  console.error(`Usage:
  node scripts/telegram-chat.mjs status
  node scripts/telegram-chat.mjs set   <accountId> <main|focus> <chatId>
  node scripts/telegram-chat.mjs clear <accountId> <main|focus>
  node scripts/telegram-chat.mjs test  <accountId> <main|focus>
  node scripts/telegram-chat.mjs bot   <accountId> focus <botToken|->
  node scripts/telegram-chat.mjs add   <accountId> focus <chatId> [botToken] [label]
  node scripts/telegram-chat.mjs drop  <accountId> focus <chatId>

Accounts: ${listAccounts().map((a) => a.id).join(", ") || "(none)"}`);
  process.exit(1);
}

function status() {
  for (const a of listAccounts()) {
    const c = getAccountCredentials(a.id);
    const bot = c.telegram.botToken
      ? "account bot"
      : (process.env.TELEGRAM_BOT_TOKEN ? "global env bot" : "NONE — nothing will send");
    const pause = telegramPause(a.id);
    console.log(`\n${a.name} (${a.id})`);
    if (pause.paused) {
      console.log(`   PAUSED  since ${pause.since} UTC${pause.reason ? ` — ${pause.reason}` : ""}`);
      console.log("           nothing is sending. `resume` turns it back on.");
    }
    console.log(`   bot     ${bot}`);
    console.log(`   main    ${c.telegram.chatId || "- (falls back to TELEGRAM_CHAT_ID)"}`);
    const groups = focusGroups(a.id);
    if (!groups.length) {
      console.log("   focus   - (no focus group; those alerts go to main only)");
    } else {
      groups.forEach((g, i) => {
        const who = g.ownBot ? "its own bot" : "the account bot";
        const tag = g.label ? ` "${g.label}"` : "";
        console.log(`   focus ${i + 1} ${g.chatId}${tag} via ${who}`);
      });
    }
  }
  console.log("\nBot tokens are never printed.");
}

function requireAccount() {
  if (!accountId) usage("missing <accountId>");
  const account = getAccount(accountId);
  if (!account) usage(`no account with id "${accountId}"`);
  return account;
}

function requireTarget() {
  if (!which || !TARGETS.includes(which)) usage(`second argument must be one of: ${TARGETS.join(", ")}`);
  return which === "focus" ? "telegramFocusChatId" : "telegramChatId";
}

if (!cmd || cmd === "status") { status(); process.exit(0); }

if (cmd === "pause") {
  const account = requireAccount();
  const reason = process.argv.slice(4).join(" ");
  pauseTelegram(account.id, reason);
  const p = telegramPause(account.id);
  console.log(`Telegram PAUSED for ${account.name} since ${p.since} UTC${p.reason ? ` — ${p.reason}` : ""}.`);
  console.log("Main and every focus group are silent. Push and the alert board still work.");
  console.log(`Turn it back on with:  node scripts/telegram-chat.mjs resume ${account.id}`);
  process.exit(0);
}

if (cmd === "resume") {
  const account = requireAccount();
  const was = telegramPause(account.id);
  resumeTelegram(account.id);
  console.log(was.paused
    ? `Telegram is back on for ${account.name} (was paused since ${was.since} UTC).`
    : `Telegram was not paused for ${account.name}. Nothing to do.`);
  console.log("Nothing was queued while it was off, so no backlog arrives now.");
  process.exit(0);
}

if (cmd === "set") {
  const account = requireAccount();
  const field = requireTarget();
  if (!chatId) usage("set needs <chatId> (e.g. -1001234567890)");
  if (!/^-?\d+$/.test(chatId)) usage(`"${chatId}" is not a Telegram chat id (digits, usually negative for groups)`);

  const before = getAccountCredentials(accountId);
  updateAccount(accountId, { [field]: chatId });
  const after = getAccountCredentials(accountId);
  const prev = which === "focus" ? before.telegram.focusChatId : before.telegram.chatId;
  const now = which === "focus" ? after.telegram.focusChatId : after.telegram.chatId;

  console.log(`${which} chat for ${account.name} (${accountId}): ${prev || "(unset)"} -> ${now}`);
  if (!after.telegram.botToken && !process.env.TELEGRAM_BOT_TOKEN) {
    console.log("WARNING: this account has no Telegram bot token and none is set in the env — nothing will send.");
  }
  console.log(`Confirm the bot can post there: node scripts/telegram-chat.mjs test ${accountId} ${which}`);
  process.exit(0);
}

if (cmd === "clear") {
  const account = requireAccount();
  const field = requireTarget();
  updateAccount(accountId, { [field]: "" });
  console.log(`${which} chat cleared for ${account.name} (${accountId}).`);
  if (which === "focus") console.log("Focus-only alerts now go to the main chat only.");
  process.exit(0);
}

if (cmd === "add") {
  const account = requireAccount();
  if (which !== "focus") usage('only focus groups come in more than one (try: add <accountId> focus <chatId>)');
  if (!chatId) usage("add needs <chatId> (e.g. -5546171935)");
  if (!/^-?\d+$/.test(chatId)) usage(`"${chatId}" is not a Telegram chat id (digits, usually negative for groups)`);
  if (botArg && botArg !== "-" && !/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(botArg)) {
    usage("that does not look like a Telegram bot token (<digits>:<letters>)");
  }

  const result = addFocusGroup(accountId, {
    chatId,
    botToken: botArg && botArg !== "-" ? botArg : "",
    label: labelArg || "",
  });
  if (!result.added) {
    console.error(`Not added: ${result.reason}`);
    process.exit(1);
  }

  const groups = focusGroups(accountId);
  console.log(`${account.name} (${accountId}) now has ${groups.length} focus group(s):`);
  groups.forEach((g, i) => console.log(`  ${i + 1}. ${g.chatId}${g.label ? ` "${g.label}"` : ""} via ${g.ownBot ? "its own bot" : "the account bot"}`));
  console.log("\nEvery one of them gets the focus copy. Tokens are not printed back.");
  console.log(`Confirm this one can post: node scripts/telegram-chat.mjs test ${accountId} focus`);
  process.exit(0);
}

if (cmd === "drop") {
  const account = requireAccount();
  if (which !== "focus") usage("drop only applies to focus groups");
  if (!chatId) usage("drop needs <chatId>");
  const result = removeFocusGroup(accountId, chatId);
  if (!result.removed) {
    console.error(`Not removed: ${result.reason}`);
    process.exit(1);
  }
  const left = focusGroups(accountId);
  console.log(`Removed ${chatId} from ${account.name} (${accountId}). ${left.length} focus group(s) left.`);
  process.exit(0);
}

if (cmd === "bot") {
  const account = requireAccount();
  if (which !== "focus") usage('only the focus group can have its own bot (try: bot <accountId> focus <token>)');
  const token = chatId;  // the fourth argument, whatever it holds
  if (!token) usage("bot needs <botToken>, or - to remove it");

  if (token === "-") {
    updateAccount(accountId, { telegramFocusBotToken: "" });
    console.log(`Focus bot removed for ${account.name} (${accountId}); the focus group now uses the account's own bot.`);
    process.exit(0);
  }

  // Telegram tokens are "<digits>:<35 or so of base64-ish>". Catching the shape
  // here turns a silent 404 on every future alert into an error at the moment
  // the mistake is made.
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    usage("that does not look like a Telegram bot token (<digits>:<letters>)");
  }

  updateAccount(accountId, { telegramFocusBotToken: token });
  console.log(`Focus bot set for ${account.name} (${accountId}). The token is not printed back.`);
  console.log(`Confirm it can post: node scripts/telegram-chat.mjs test ${accountId} focus`);
  process.exit(0);
}

if (cmd === "test") {
  const account = requireAccount();
  requireTarget();
  const focus = which === "focus";
  const when = new Date().toLocaleString("en-US", { timeZone: "America/New_York" });
  const text = [
    focus ? "Focus group test" : "Main group test",
    `Account: ${account.name}`,
    `Sent: ${when}`,
    focus
      ? "If you can read this, roadside parking / distraction / drowsiness alerts and 20-minute HOS alerts will land here."
      : "If you can read this, HOS and all Netradyne alerts will land here.",
  ].join("\n");

  const result = await sendTelegramToAccount(accountId, text, { focus });
  if (result.ok) {
    console.log(`Sent to chat ${result.chatId} (${which} group, ${account.name}). Check Telegram.`);
    process.exit(0);
  }

  console.error(`NOT SENT to the ${which} group: ${result.skipped || result.error}`);
  if (result.description) console.error(`Telegram said: ${result.description}`);
  if (result.chatId) console.error(`Chat id tried: ${result.chatId}`);

  const hint = {
    no_bot_token: "This account has no Telegram bot token and TELEGRAM_BOT_TOKEN is not set in the env.",
    no_focus_chat: `No focus chat id stored. Set one: node scripts/telegram-chat.mjs set ${accountId} focus <chatId>`,
    not_configured: "No main chat id stored for this account.",
    telegram_400: "Usually a wrong chat id, or the group was upgraded to a supergroup (its id changes to -100...). Re-read it from getUpdates.",
    telegram_403: "The bot is not in that group, was removed, or is not allowed to post there. Add it and try again.",
    telegram_404: "Bad bot token - the /bot<token> path was rejected.",
  }[result.skipped || result.error];
  if (hint) console.error(hint);
  process.exit(1);
}

usage(`unknown command "${cmd}"`);
