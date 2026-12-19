// notify.mjs — account-aware alert routing (Web Push + Telegram).
import webpush from "web-push";
import dotenv from "dotenv";
import {
  focusGroups, getAccountCredentials, getSubscriptionsForAccount, deleteSubscriptionByEndpoint,
  recordAlert, telegramPause,
} from "./db.mjs";
import { MUTED_KINDS } from "./alert-kinds.mjs";
dotenv.config();

// Ensure VAPID is configured (idempotent; push.mjs may have set it already).
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || "mailto:admin@ndk-dispatch.com",
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
  } catch (_) {}
}

// Push to every device subscribed under an account. Prunes dead endpoints.
export async function sendPushToAccount(accountId, payload) {
  const subs = getSubscriptionsForAccount(accountId);
  if (!subs.length) return { sent: 0, skipped: "no_subscriptions" };
  const body = JSON.stringify(payload);
  // Urgency:high tells APNs/FCM to deliver immediately instead of batching to
  // save battery — critical alerts were arriving minutes late without this.
  // Urgency:high = deliver now (not battery-batched). TTL: hold a critical alert
  // up to 1h if the phone is briefly offline so it isn't dropped/missed.
  const options = { urgency: payload.critical ? "high" : "normal", TTL: payload.critical ? 3600 : 600 };
  let sent = 0;
  let pruned = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, body, options);
      sent += 1;
    } catch (error) {
      const status = error?.statusCode;
      if (status === 404 || status === 410) {
        deleteSubscriptionByEndpoint(sub.endpoint);
        pruned += 1;
      } else {
        console.warn("Push error:", status || "", error.message || error);
      }
    }
  }));
  return { sent, pruned };
}

// Telegram to an account's own bot/chat, else the global env bot/chat.
// `focus: true` targets the account's optional second (focus) group instead of
// its main chat, using the same bot. If no focus chat is set the message is
// skipped rather than falling back — the main chat already received a copy.
async function postToChat(botToken, chatId, text, { focus }) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!response.ok) {
    const b = await response.text().catch(() => "");
    let description = b.slice(0, 200);
    try { description = JSON.parse(b).description || description; } catch (_) {}
    console.warn(`Telegram error ${response.status} (${focus ? "focus" : "main"} chat ${chatId}): ${description}`);
    return { ok: false, error: `telegram_${response.status}`, description, chatId, focus };
  }
  return { ok: true, chatId, focus };
}

export async function sendTelegramToAccount(accountId, text, { focus = false } = {}) {
  // Paused accounts go quiet on both the main chat and every focus group.
  // Checked here rather than at each caller so nothing can route around it.
  if (accountId) {
    const pause = telegramPause(accountId);
    if (pause.paused) {
      return { ok: false, skipped: "paused", focus, pausedSince: pause.since, reason: pause.reason };
    }
  }
  const creds = accountId ? getAccountCredentials(accountId) : null;
  const mainBot = (creds?.telegram?.botToken) || process.env.TELEGRAM_BOT_TOKEN;

  if (!focus) {
    const chatId = (creds?.telegram?.chatId) || process.env.TELEGRAM_CHAT_ID;
    if (!mainBot || !chatId) {
      return { ok: false, skipped: !mainBot ? "no_bot_token" : "not_configured", focus: false };
    }
    return postToChat(mainBot, chatId, text, { focus: false });
  }

  // An account may watch several focus groups -- Ezer has two -- and each may
  // belong to a different bot, because Telegram only lets a bot write to a
  // group it has been added to. Every group is sent to, each on its own bot,
  // and one group being misconfigured must not silence the others.
  const groups = accountId ? focusGroups(accountId) : [];
  if (!groups.length) {
    const envChat = process.env.TELEGRAM_FOCUS_CHAT_ID || "";
    const envBot = process.env.TELEGRAM_FOCUS_BOT_TOKEN || mainBot;
    if (!envChat) return { ok: false, skipped: "no_focus_chat", focus: true };
    if (!envBot) return { ok: false, skipped: "no_bot_token", focus: true };
    return postToChat(envBot, envChat, text, { focus: true });
  }

  const settled = await Promise.allSettled(groups.map((g) => (
    g.botToken
      ? postToChat(g.botToken, g.chatId, text, { focus: true })
      : Promise.resolve({ ok: false, skipped: "no_bot_token", chatId: g.chatId, focus: true })
  )));
  const results = settled.map((r, i) => (
    r.status === "fulfilled" ? r.value : { ok: false, error: String(r.reason), chatId: groups[i].chatId, focus: true }
  ));
  const delivered = results.filter((r) => r.ok);
  return {
    // ok means it reached at least one group; `results` says what each one did.
    ok: delivered.length > 0,
    focus: true,
    chatId: (delivered[0] || results[0]).chatId,
    groups: results.length,
    sent: delivered.length,
    results,
    ...(delivered.length ? {} : {
      error: results[0].error,
      skipped: results[0].skipped,
      description: results[0].description,
    }),
  };
}

// Send an alert to an account through both channels.
// `telegramFocus: true` additionally copies the message to the account's focus
// group (see sendTelegramToAccount) — it never replaces the main chat.
// Every alert in the system goes out through here, which makes it the one
// place that can record them. The superadmin board reads that record: before
// it existed an alert was sent and then gone, so there was nothing to show.
//
// `kind` groups alerts on the board (hos-risk, tour-stopped, bobtail...) and
// `severity` colours them. They default to something harmless so a caller that
// has not been updated still files a usable row rather than throwing.
//
// Recording must never stop an alert going out: a board that misses a row is a
// nuisance, an alert that never reaches a dispatcher is the actual failure.
export async function notifyAccount(accountId, { title, body, tag, requireInteraction = false, critical = false, url = "/index.html", telegramText, push = true, telegramFocus = false, kind = "other", severity, meta = null }) {
  const message = telegramText || `${title}\n${body}`;

  // Muted kinds are never shown on the board, so there is nothing to gain by
  // storing them. Duty-status changes alone are a few hundred rows a day that
  // no one ever reads. They still go out over Telegram exactly as before -
  // this drops the row, not the alert.
  let recorded = null;
  if (!MUTED_KINDS.includes(kind)) {
    try {
      recorded = recordAlert({
        accountId,
        kind,
        severity: severity || (critical ? "critical" : "info"),
        title,
        body,
        dedupeKey: tag,
        meta: { ...(meta || {}), focus: Boolean(telegramFocus) },
      });
    } catch (error) {
      console.warn("Alert not recorded:", error.message || error);
    }
  }

  const [pushRes, tg, focusTg] = await Promise.allSettled([
    push
      ? sendPushToAccount(accountId, { title, body, tag, requireInteraction: requireInteraction || critical, critical, url })
      : Promise.resolve({ sent: 0, skipped: "push_disabled" }),
    sendTelegramToAccount(accountId, message),
    telegramFocus
      ? sendTelegramToAccount(accountId, message, { focus: true })
      : Promise.resolve({ ok: false, skipped: "not_focus_alert" }),
  ]);
  return {
    alertId: recorded ? recorded.id : null,
    push: pushRes.status === "fulfilled" ? pushRes.value : { error: String(pushRes.reason) },
    telegram: tg.status === "fulfilled" ? tg.value : { error: String(tg.reason) },
    telegramFocus: focusTg.status === "fulfilled" ? focusTg.value : { error: String(focusTg.reason) },
  };
}
