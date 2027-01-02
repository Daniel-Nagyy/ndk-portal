// geotab.mjs — Geotab API auth + HOS driver-readiness computation.
// Extracted from server.mjs so both the API endpoint and the background
// alert engine can compute readiness from a set of account credentials.

import crypto from "node:crypto";
import { recordAuthFailure, isAuthBlocked, clearAuthFailure, getAuthFailure, listAuthFailures, AUTH_FAIL_LIMIT } from "./db.mjs";

const DEFAULT_SERVER = "my.geotab.com";
const AUTH_CACHE_MS = 30 * 60 * 1000;

export function simplifyError(err) {
  if (!err) return "Unknown error";
  const msg = String(err.message || err);
  if (msg.includes("fetch failed")) return "Network/API request failed";
  return msg;
}

async function geotabCall(method, params, server = DEFAULT_SERVER) {
  const url = `https://${server}/apiv1`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params, id: 1, jsonrpc: "2.0" })
    });
  } catch (error) {
    throw new Error(`${method}: network request failed (${error.message || error})`);
  }
  if (!response.ok) {
    let bodyText = "";
    try { bodyText = await response.text(); } catch (_) {}
    throw new Error(`${method}: HTTP ${response.status} ${response.statusText}${bodyText ? ` - ${bodyText.slice(0, 200)}` : ""}`);
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new Error(`${method}: invalid JSON response`);
  }
  if (data.error) {
    throw new Error(`${method}: ${data.error.message || "Geotab API error"}`);
  }
  return data.result;
}

async function withRetry(fn, options = {}) {
  const retries = Number(options.retries || 0);
  const delayMs = Number(options.delayMs || 0);
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= retries) break;
      // Never burn a second attempt on a bad password — repeated failures are
      // what locks the Geotab account out.
      if (options.shouldRetry && !options.shouldRetry(error)) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

async function geotabCallWithRetry(method, params, options = {}) {
  return withRetry(() => geotabCall(method, params, options.server || DEFAULT_SERVER), options);
}

const authCache = new Map();
// One login at a time per credential. Callers that start together -- the yard
// page asks for zones and positions in a Promise.all, and each used to
// authenticate on its own -- both missed authCache and sent their own
// Authenticate. That doubled the login attempts on every refresh, and when
// Geotab rejected one of the pair while the other succeeded, the success's
// clearAuthFailure() wiped the strike the rejection had just recorded: the
// two-strike breaker could never reach two, which is the one thing protecting
// an account that has been locked before.
const authInFlight = new Map();

// ---------- Credential circuit breaker ----------
// A wrong password must NOT be retried on a schedule: Geotab locks the account
// after repeated failed logins. Once a login is rejected for credential reasons
// we refuse to try again until the credentials actually change (the fingerprint
// covers the password, so saving a new one clears the block automatically).
function credFingerprint(credentials) {
  const server = credentials.server || DEFAULT_SERVER;
  return crypto
    .createHash("sha256")
    .update(`${server}|${credentials.database}|${credentials.userName}|${credentials.password}`)
    .digest("hex")
    .slice(0, 16);
}

// Geotab reports bad logins and lockouts as API errors, not HTTP failures.
export function isCredentialError(error) {
  const msg = String((error && error.message) || error || "");
  return /InvalidUserException|UserLockedException|incorrect .*(login|credential)|invalid .*(login|credential|user)|authentication failed|too many .*(failed|attempts)|locked|password .*expired/i.test(msg);
}

// Which credentials are currently blocked, for diagnostics / the admin UI.
export function getGeotabAuthBlocks() {
  return listAuthFailures()
    .filter((r) => r.provider === "geotab")
    .map((r) => ({ ref: r.ref, failCount: r.fail_count, blocked: r.fail_count >= AUTH_FAIL_LIMIT, lastError: r.last_error, lastFailedAt: r.last_failed_at }));
}

// Manual override, e.g. after unlocking the account on Geotab's side.
export function clearGeotabAuthBlock(cacheKey) {
  if (!cacheKey) throw new Error("clearGeotabAuthBlock: pass the credential key (server|database|username)");
  clearAuthFailure("geotab", cacheKey);
}

async function authenticate(credentials, options = {}) {
  if (!credentials || !credentials.database || !credentials.userName || !credentials.password) {
    throw new Error("Missing Geotab credentials");
  }
  const server = credentials.server || DEFAULT_SERVER;
  const cacheKey = `${server}|${credentials.database}|${credentials.userName}`;
  const cached = authCache.get(cacheKey);
  if (!options.force && cached && Date.now() - cached.createdAt < AUTH_CACHE_MS) {
    return cached.auth;
  }

  // Join a login already in progress for these same credentials rather than
  // starting a second one.
  if (!options.force && authInFlight.has(cacheKey)) return authInFlight.get(cacheKey);

  const fingerprint = credFingerprint(credentials);
  if (isAuthBlocked("geotab", cacheKey, fingerprint)) {
    const row = getAuthFailure("geotab", cacheKey);
    throw new Error(
      `Geotab login blocked for ${credentials.userName}: the stored password was rejected ${row.fail_count}x and will not be retried until it is updated. Last error: ${row.last_error}`
    );
  }

  let auth;
  const attempt = (async () => {
    return geotabCallWithRetry("Authenticate", {
      database: credentials.database,
      userName: credentials.userName,
      password: credentials.password
    }, { retries: 1, delayMs: 400, server, shouldRetry: (e) => !isCredentialError(e) });
  })();
  authInFlight.set(cacheKey, attempt);
  try {
    auth = await attempt;
  } catch (error) {
    if (isCredentialError(error)) {
      const row = recordAuthFailure("geotab", cacheKey, fingerprint, simplifyError(error));
      authCache.delete(cacheKey);
      if (row.fail_count >= AUTH_FAIL_LIMIT) {
        throw new Error(
          `Geotab login rejected ${row.fail_count}x for ${credentials.userName} — further attempts stopped to avoid an account lockout. Update the password to resume. Last error: ${simplifyError(error)}`
        );
      }
    }
    throw error;
  } finally {
    authInFlight.delete(cacheKey);
  }

  clearAuthFailure("geotab", cacheKey);
  authCache.set(cacheKey, { auth, createdAt: Date.now() });
  return auth;
}

function parseDurationToMinutes(value) {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Math.abs(value) > 100000) {
      const minutes = value / 60000;
      return Math.floor(Math.abs(minutes)) * (value < 0 ? -1 : 1);
    }
    return Math.min(value, 10000);
  }
  const text = String(value).trim();
  if (!text) return null;
  const isoMatch = text.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (isoMatch) {
    const days = Number(isoMatch[1] || 0);
    const hours = Number(isoMatch[2] || 0);
    const minutes = Number(isoMatch[3] || 0);
    const seconds = Number(isoMatch[4] || 0);
    return Math.floor(days * 24 * 60 + hours * 60 + minutes + seconds / 60);
  }
  const spanMatch = text.match(/^(-?)(?:(\d+)\.)?(\d{1,3}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/);
  if (spanMatch) {
    const sign = spanMatch[1] ? -1 : 1;
    const days = Number(spanMatch[2] || 0);
    const hours = Number(spanMatch[3] || 0);
    const minutes = Number(spanMatch[4] || 0);
    const seconds = Number(spanMatch[5] || 0);
    const fractional = spanMatch[6] ? Number(`0.${spanMatch[6]}`) : 0;
    const totalMinutes = ((days * 24 + hours) * 60) + minutes + ((seconds + fractional) / 60);
    return sign * Math.floor(totalMinutes);
  }
  const number = Number(text.replace(/[^0-9.-]+/g, ""));
  if (Number.isFinite(number)) {
    if (Math.abs(number) > 100000) {
      return Math.floor(number / 60000);
    }
    return Math.floor(number);
  }
  return null;
}

function formatMinutes(minutes) {
  if (minutes == null || !Number.isFinite(minutes)) return "--";
  const sign = minutes < 0 ? -1 : 1;
  const abs = Math.abs(Math.round(minutes));
  const hrs = Math.floor(abs / 60);
  const mins = abs % 60;
  return `${sign < 0 ? "-" : ""}${String(hrs).padStart(1, "0")}:${String(mins).padStart(2, "0")}`;
}

function safeDate(value) {
  if (value == null) return new Date(NaN);
  if (typeof value === "string") {
    const msMatch = value.match(/\/Date\((\d+)(?:[+-]\d+)?\)\//);
    if (msMatch) value = Number(msMatch[1]);
  }
  let num = Number(value);
  if (Number.isFinite(num)) {
    if (num < 1e12) num *= 1000;
    return new Date(num);
  }
  return new Date(value);
}

function availabilityTypeMap(item) {
  const map = {};
  const list = Array.isArray(item?.availabilities) ? item.availabilities : [];
  for (const entry of list) {
    const key = String(entry?.type || "").toLowerCase();
    if (!key) continue;
    map[key] = parseDurationToMinutes(entry?.duration);
  }
  return map;
}

function extractCycleAvailableTomorrowMinutes(item) {
  if (!item || typeof item !== "object") return null;
  const candidates = item.CycleAvailabilities ?? item.cycleAvailabilities;
  if (candidates == null) return null;
  if (Array.isArray(candidates)) {
    const first = candidates[0];
    if (first && typeof first === "object") {
      return parseDurationToMinutes(first.available ?? first.Available ?? first.duration ?? first.Duration);
    }
    return parseDurationToMinutes(first);
  }
  return parseDurationToMinutes(candidates);
}

// Shared: turn one raw DutyStatusAvailability item into the availability object.
// Used by both the per-driver fetch and the batched ExecuteMultiCall path so they
// produce byte-identical output.
function parseAvailabilityItem(item) {
  const typed = availabilityTypeMap(item);
  const cycleRemainingMinutes = typed.cycle ?? parseDurationToMinutes(item.Cycle ?? item.cycle);
  const drivingMinutes = typed.driving ?? parseDurationToMinutes(item.Driving ?? item.driving);
  const breakMinutes = typed.break ?? typed.rest ?? parseDurationToMinutes(item.Break ?? item.break ?? item.drivingBreakDuration);
  const workdayMinutes = typed.workday ?? parseDurationToMinutes(item.Workday ?? item.workday ?? item.Duty ?? item.duty);
  // On-duty ("Duty") remaining. Some Geotab rule sets don't return a separate
  // `duty` value — fall back to the 14-hour workday clock so it's never blank.
  const dutyMinutes = typed.duty ?? parseDurationToMinutes(item.Duty ?? item.duty) ?? workdayMinutes;
  const cycleTomorrowMinutes = extractCycleAvailableTomorrowMinutes(item);
  return {
    cycleRemainingMinutes,
    cycleRemainingDisplay: formatMinutes(cycleRemainingMinutes),
    cycleTomorrowMinutes,
    cycleTomorrowDisplay: formatMinutes(cycleTomorrowMinutes),
    drivingMinutes,
    drivingDisplay: formatMinutes(drivingMinutes),
    dutyMinutes,
    dutyDisplay: formatMinutes(dutyMinutes),
    workdayMinutes,
    workdayDisplay: formatMinutes(workdayMinutes),
    breakMinutes,
    breakDisplay: formatMinutes(breakMinutes),
    cycleRaw: item,
    availabilityError: null
  };
}

function emptyAvailability(error = null) {
  return {
    cycleRemainingMinutes: null, cycleRemainingDisplay: "--",
    cycleTomorrowMinutes: null, cycleTomorrowDisplay: "--",
    drivingMinutes: null, drivingDisplay: "--",
    dutyMinutes: null, dutyDisplay: "--",
    workdayMinutes: null, workdayDisplay: "--",
    breakMinutes: null, breakDisplay: "--",
    cycleRaw: null,
    availabilityError: error ? simplifyError(error) : null
  };
}

async function getDriverAvailability(credentials, userId, server) {
  const searches = [
    { userSearch: { id: userId } },
    { UserSearch: { Id: userId } },
    { userSearch: { Id: userId } },
    { UserSearch: { id: userId } }
  ];
  let lastError = null;
  for (const search of searches) {
    try {
      const result = await geotabCallWithRetry("Get", {
        typeName: "DutyStatusAvailability",
        credentials,
        search
      }, { retries: 2, delayMs: 400, server });
      if (Array.isArray(result) && result.length) {
        return parseAvailabilityItem(result[0]);
      }
    } catch (error) {
      lastError = error;
    }
  }
  return emptyAvailability(lastError);
}

// Geotab truncates at this many records and does NOT promise the newest ones.
//
// This is not theoretical. Candace Young on Ezer went off duty at 17:10Z and
// the portal still said ON five hours later: the 7-day answer came back with
// exactly 500 records ending at 17:05Z, because a DutyStatusLog is not only
// duty statuses -- EngineShutdown, MotionStopped, EnginePowerup and the rest
// are in there too and burn most of the budget. The one record that decided
// whether a driver was on the clock was simply cut off.
const DUTY_LOG_RESULTS_LIMIT = Number(process.env.GEOTAB_DUTY_LOG_LIMIT || 2000);

// If an answer comes back at the cap we cannot trust it to contain "now", so
// the recent end is re-read over a window small enough to fit. Narrowing
// rather than one fixed window because the point is to find a span that is NOT
// truncated, and how busy a driver is varies.
const RECENT_WINDOW_HOURS = [24, 6, 1];

// Merge answers from overlapping windows, newest kept once. Geotab ids are
// unique per record, so the id is the identity.
function mergeLogsById(...batches) {
  const byId = new Map();
  for (const batch of batches) {
    for (const log of (batch || [])) {
      if (log && log.id != null) byId.set(log.id, log);
      else if (log) byId.set(`${log.dateTime}|${log.status}`, log);
    }
  }
  return [...byId.values()];
}

async function getDriverLogs(credentials, userId, server) {
  const now = new Date();
  const weekAgo = new Date(now);
  weekAgo.setDate(now.getDate() - 7);

  const fetchWindow = (userSearch, fromDate) => geotabCallWithRetry("Get", {
    typeName: "DutyStatusLog",
    credentials,
    search: { fromDate: fromDate.toISOString(), toDate: now.toISOString(), userSearch },
    resultsLimit: DUTY_LOG_RESULTS_LIMIT,
  }, { retries: 3, delayMs: 500, server });

  // Geotab has answered to both spellings over the years; try each in turn.
  const shapes = [{ id: userId }, { Id: userId }];
  let lastError = null;
  for (const userSearch of shapes) {
    try {
      const week = await fetchWindow(userSearch, weekAgo);
      if (!Array.isArray(week) || !week.length) continue;
      if (week.length < DUTY_LOG_RESULTS_LIMIT) return { logs: week, logsError: null };

      // At the cap: the newest records may be missing. Re-read the recent end
      // over shrinking windows until one comes back short, which is the proof
      // that nothing was dropped from it.
      let logs = week;
      let truncated = true;
      for (const hours of RECENT_WINDOW_HOURS) {
        const from = new Date(now.getTime() - hours * 60 * 60 * 1000);
        const recent = await fetchWindow(userSearch, from);
        if (!Array.isArray(recent)) continue;
        logs = mergeLogsById(logs, recent);
        if (recent.length < DUTY_LOG_RESULTS_LIMIT) { truncated = false; break; }
      }
      // Deliberately not reported as logsError: that flag makes the caller
      // re-fetch 30 days with no cap at all, per driver, per poll. A warning
      // in the server log is the right weight for "we did our best and the
      // newest record might still be missing".
      if (truncated) {
        console.warn(`[geotab] duty logs truncated at ${DUTY_LOG_RESULTS_LIMIT} even over ${RECENT_WINDOW_HOURS[RECENT_WINDOW_HOURS.length - 1]}h for user ${userId}; current status may be stale.`);
      }
      return { logs, logsError: null };
    } catch (error) {
      lastError = error;
    }
  }
  return { logs: [], logsError: lastError ? simplifyError(lastError) : null };
}

export const __testing = { mergeLogsById, DUTY_LOG_RESULTS_LIMIT, RECENT_WINDOW_HOURS };

// Newest first, and deterministic when two logs carry the same dateTime.
//
// Geotab does not promise an order, and a driver who goes ON and then OFF in
// the same recorded minute produces two logs with identical timestamps. Sorting
// on dateTime alone leaves those two in whatever order the API happened to
// return them, so the "current" status flipped between polls -- which is how a
// driver who had gone off duty kept showing On Duty and kept paging the group.
// The id is the tiebreak because it is the only other stable, ordered field on
// the record.
function byNewestLog(a, b) {
  const at = safeDate(a && a.dateTime).getTime();
  const bt = safeDate(b && b.dateTime).getTime();
  if (at !== bt) return bt - at;
  return String((b && b.id) || "").localeCompare(String((a && a.id) || ""));
}

function calculateCycleReset(logs, now) {
  const resetStatuses = new Set(["OFF", "SB", "PC"]);
  if (!Array.isArray(logs) || logs.length === 0) {
    return { cycleResetMinutes: null, cycleResetDisplay: "--" };
  }
  const validLogs = logs
    .filter((log) => log && log.dateTime && log.status)
    .sort(byNewestLog);
  if (!validLogs.length) {
    return { cycleResetMinutes: null, cycleResetDisplay: "--" };
  }
  const latest = validLogs[0];
  if (!resetStatuses.has(latest.status)) {
    return { cycleResetMinutes: null, cycleResetDisplay: "--" };
  }
  let resetStart = new Date(latest.dateTime);
  for (let i = 1; i < validLogs.length; i += 1) {
    if (resetStatuses.has(validLogs[i].status)) {
      resetStart = new Date(validLogs[i].dateTime);
    } else {
      break;
    }
  }
  const elapsedMinutes = Math.floor((now - resetStart) / (1000 * 60));
  const remainingMinutes = Math.max(0, (34 * 60) - elapsedMinutes);
  return { cycleResetMinutes: remainingMinutes, cycleResetDisplay: remainingMinutes <= 0 ? "Completed" : formatMinutes(remainingMinutes) };
}

function formatDate(value) {
  if (!value) return "--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true, month: "short", day: "numeric" });
}

export function buildRow(user, logs, now, availability = {}, extraNote = null) {
  const allowedStatuses = new Set(["OFF", "SB", "ON", "D", "PC", "YM"]);
  const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const name = `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.name || user.userName || "Unknown Driver";
  const base = {
    id: user.id,
    name,
    userName: user.userName || "",
    cycleRemainingMinutes: availability.cycleRemainingMinutes ?? null,
    cycleRemainingDisplay: availability.cycleRemainingDisplay ?? "--",
    cycleTomorrowMinutes: availability.cycleTomorrowMinutes ?? null,
    cycleTomorrowDisplay: availability.cycleTomorrowDisplay ?? "--",
    // The numeric forms travel alongside the display strings: anything that has
    // to compare a clock against a block length needs minutes, and re-parsing
    // "8:00" downstream loses the difference between 0 and unknown.
    drivingMinutes: availability.drivingMinutes ?? null,
    drivingDisplay: availability.drivingDisplay ?? "--",
    dutyMinutes: availability.dutyMinutes ?? null,
    dutyDisplay: availability.dutyDisplay ?? "--",
    workdayMinutes: availability.workdayMinutes ?? null,
    workdayDisplay: availability.workdayDisplay ?? "--",
    breakMinutes: availability.breakMinutes ?? null,
    breakDisplay: availability.breakDisplay ?? "--",
    cycleResetMinutes: null,
    cycleResetDisplay: "--",
    cycleRaw: availability.cycleRaw ?? null
  };

  if (!Array.isArray(logs) || logs.length === 0) {
    return { ...base, currentStatus: "No recent logs", readiness: "NO LOGS", lastRestStart: "--", lastRestStartIso: null, minutesLeft: null, remainingDisplay: "--", note: extraNote || "No logs found in the last 7 days." };
  }

  let filtered = logs.filter((log) => {
    const validRecord = log.eventRecordStatus === 1 || log.eventRecordStatus === "1" || log.eventRecordStatus == null;
    return validRecord && log.isIgnored !== true && allowedStatuses.has(log.status);
  });
  filtered = filtered.filter((log) => {
    const logTime = safeDate(log.dateTime).getTime();
    return !isNaN(logTime) && (now.getTime() - logTime <= MAX_LOG_AGE_MS);
  });

  if (filtered.length === 0) {
    return { ...base, currentStatus: "No recent logs", readiness: "NO LOGS", lastRestStart: "--", lastRestStartIso: null, minutesLeft: null, remainingDisplay: "--", note: extraNote || "No logs within the last 30 days." };
  }

  const cycleReset = calculateCycleReset(filtered, now);
  filtered.sort(byNewestLog);
  const latest = filtered[0];

  if (!allowedStatuses.has(latest.status) || (latest.status !== "OFF" && latest.status !== "SB" && latest.status !== "PC")) {
    let statusSince = new Date(latest.dateTime);
    for (let i = 1; i < filtered.length; i += 1) {
      if (filtered[i].status === latest.status) statusSince = new Date(filtered[i].dateTime);
      else break;
    }
    return { ...base, cycleResetMinutes: cycleReset.cycleResetMinutes, cycleResetDisplay: cycleReset.cycleResetDisplay, currentStatus: latest.status, statusSinceIso: statusSince.toISOString(), statusSinceDisplay: formatDate(statusSince), readiness: "NOT READY", lastRestStart: "--", lastRestStartIso: null, minutesLeft: null, remainingDisplay: "--", note: extraNote || `Current duty status is ${latest.status}.` };
  }

  let restStart = new Date(latest.dateTime);
  for (let i = 1; i < filtered.length; i += 1) {
    if (filtered[i].status === "OFF" || filtered[i].status === "SB" || filtered[i].status === "PC") {
      restStart = new Date(filtered[i].dateTime);
    } else {
      break;
    }
  }

  const elapsedMinutes = Math.floor((now.getTime() - restStart.getTime()) / 60000);
  const remainingMinutes = Math.max(0, 600 - elapsedMinutes);

  if (remainingMinutes <= 0) {
    return { ...base, cycleResetMinutes: cycleReset.cycleResetMinutes, cycleResetDisplay: cycleReset.cycleResetDisplay, currentStatus: latest.status, readiness: "READY", lastRestStart: formatDate(restStart), lastRestStartIso: restStart.toISOString(), minutesLeft: 0, remainingDisplay: "Completed", note: extraNote || "Completed required 10-hour rest period." };
  }

  return { ...base, cycleResetMinutes: cycleReset.cycleResetMinutes, cycleResetDisplay: cycleReset.cycleResetDisplay, currentStatus: latest.status, readiness: "NOT READY", lastRestStart: formatDate(restStart), lastRestStartIso: restStart.toISOString(), minutesLeft: remainingMinutes, remainingDisplay: formatMinutes(remainingMinutes), note: extraNote || `Needs ${formatMinutes(remainingMinutes)} to complete 10-hour rest.` };
}

const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Given a driver's logs + availability, produce the final readiness record.
// Shared by the per-driver and batched paths so both emit identical output.
function finalizeDriverRecord(user, name, finalLogs, finalLogsError, availability, availabilityError, now) {
  if (finalLogsError) {
    return {
      id: user.id, driverName: name, status: "Error", vehicle: null, activeTripId: null, lastStatusChange: null,
      breakTime: availability.breakDisplay, driving: availability.drivingDisplay, duty: availability.dutyDisplay,
      workday: availability.workdayDisplay, cycle: availability.cycleRemainingDisplay, updatedAt: new Date().toISOString(),
      cycleRemainingMinutes: availability.cycleRemainingMinutes ?? null, drivingMinutes: availability.drivingMinutes ?? null,
      dutyMinutes: availability.dutyMinutes ?? null, workdayMinutes: availability.workdayMinutes ?? null,
      breakMinutes: availability.breakMinutes ?? null, minutesLeft: null,
      clientId: null, currentStatus: "Error", cycleRemainingDisplay: availability.cycleRemainingDisplay,
      cycleTomorrowDisplay: availability.cycleTomorrowDisplay, drivingDisplay: availability.drivingDisplay,
      dutyDisplay: availability.dutyDisplay, workdayDisplay: availability.workdayDisplay, breakDisplay: availability.breakDisplay,
      cycleResetDisplay: availability.cycleResetDisplay ?? "--",
      note: finalLogsError ? `Logs: ${finalLogsError} ${availabilityError ? `| Avail: ${availabilityError}` : ""}` : null,
      statusSinceDisplay: null, statusSinceIso: null, readiness: "NO LOGS"
    };
  }
  const row = buildRow(user, finalLogs, now, availability, availabilityError ? `Availability: ${availabilityError}` : null);
  return {
    id: row.id, driverName: row.name, status: row.currentStatus, activityStatus: row.currentStatus, vehicle: null,
    activeTripId: null, lastStatusChange: row.statusSinceIso || row.lastRestStartIso || row.lastRestStart || null, breakTime: row.breakDisplay,
    driving: row.drivingDisplay, duty: row.dutyDisplay, workday: row.workdayDisplay, cycle: row.cycleRemainingDisplay,
    updatedAt: new Date().toISOString(), clientId: null, currentStatus: row.currentStatus,
    cycleRemainingDisplay: row.cycleRemainingDisplay, cycleTomorrowDisplay: row.cycleTomorrowDisplay,
    drivingDisplay: row.drivingDisplay, dutyDisplay: row.dutyDisplay, workdayDisplay: row.workdayDisplay,
    breakDisplay: row.breakDisplay, cycleResetDisplay: row.cycleResetDisplay, remainingDisplay: row.remainingDisplay,
    drivingMinutes: row.drivingMinutes ?? null, dutyMinutes: row.dutyMinutes ?? null,
    workdayMinutes: row.workdayMinutes ?? null, breakMinutes: row.breakMinutes ?? null,
    cycleResetMinutes: row.cycleResetMinutes ?? null,
    // Minutes still owed on the 10-hour reset; 0 once it is complete.
    minutesLeft: row.minutesLeft ?? null,
    statusSinceDisplay: row.statusSinceDisplay, statusSinceIso: row.statusSinceIso, note: row.note, readiness: row.readiness
  };
}

function driverDisplayName(user) {
  return `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.name || user.userName || "Unknown Driver";
}

// Authenticate and return the exact fleet the MyGeotab "Driver Availability" page
// shows: the drivers that have a DutyStatusAvailability record (one fleet-wide call —
// the same entity the page renders), scoped only by the login's own Geotab data access
// (i.e. its groups), with NO extra carrier/activity filtering. This mirrors the page
// one-to-one. Returns each driver's User record (for the display name) plus its parsed
// availability so the callers don't refetch it per driver.
// Databases that genuinely belong to ONE carrier, where listing every driver is
// correct. Everything else is treated as shared (amazon_mm_na is), and a login
// whose group scope cannot be established lists NOBODY rather than risk showing
// another carrier's drivers. Separation beats completeness: a blank HOS page is
// visibly broken, a page of someone else's drivers is not.
const UNSCOPED_DATABASES = new Set(
  String(process.env.GEOTAB_UNSCOPED_DATABASES || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
);

// The login's own User record. Matching only on `name` meant a username stored
// as an email, or in a different case, silently found nothing — and "nothing"
// used to mean "no scope", which meant "show everyone".
export function findLoginUser(users, credentials) {
  const want = String(credentials?.username || "").trim().toLowerCase();
  if (!want) return null;
  return (users || []).find((user) =>
    [user?.name, user?.userName, user?.email]
      .some((value) => String(value || "").trim().toLowerCase() === want)
  ) || null;
}

export function scopeContext(users, credentials) {
  const database = String(credentials?.database || "").toLowerCase();
  const allowUnscoped = UNSCOPED_DATABASES.has(database);
  const loginUser = findLoginUser(users, credentials);
  const myGroupIds = new Set((loginUser?.companyGroups || []).map((g) => g.id));

  if (!myGroupIds.size && !allowUnscoped) {
    throw new Error(
      `Geotab group scope unknown for "${credentials?.username}" on database "${credentials?.database}" — ` +
      `refusing to list drivers, because on a shared database that would show another carrier's drivers. ` +
      `Check the username matches the Geotab user, or set GEOTAB_UNSCOPED_DATABASES=${credentials?.database} ` +
      `if that database belongs to one carrier only.`
    );
  }

  const inScope = (user) => {
    // Only reachable for a database explicitly declared single-carrier.
    if (!myGroupIds.size) return true;
    const groups = user?.driverGroups || [];
    if (!groups.length) return false;            // no driver group → not on the page
    return groups.some((g) => myGroupIds.has(g.id));
  };

  return { loginUser, myGroupIds, allowUnscoped, inScope };
}

async function authAndActiveDrivers(credentials) {
  const server = credentials.server || DEFAULT_SERVER;
  const auth = await authenticate({
    database: credentials.database,
    userName: credentials.username,
    password: credentials.password,
    server
  });
  const geotabCredentials = auth.credentials;
  const now = new Date();

  const [usersRaw, availRaw] = await Promise.all([
    geotabCallWithRetry("Get", { typeName: "User", credentials: geotabCredentials }, { retries: 2, delayMs: 400, server }),
    geotabCallWithRetry("Get", { typeName: "DutyStatusAvailability", credentials: geotabCredentials }, { retries: 2, delayMs: 400, server }),
  ]);
  const users = Array.isArray(usersRaw) ? usersRaw : [];
  const usersById = new Map(users.map((u) => [u.id, u]));

  // The page's "Groups" filter shows only drivers whose driver-group membership falls
  // within the login user's own group scope. On the shared amazon_mm_na database a
  // driver operated by another DSP has no driver group here (e.g. Jennifer Reeves) and
  // so is hidden from this account's Availability page — we mirror that exactly.
  const { inScope } = scopeContext(users, credentials);

  const availById = new Map();
  let drivers = [];
  const seen = new Set();
  for (const row of (Array.isArray(availRaw) ? availRaw : [])) {
    const driverId = row?.driver?.id || row?.driver;
    if (!driverId || seen.has(driverId)) continue;
    seen.add(driverId);
    availById.set(driverId, parseAvailabilityItem(row));
    drivers.push(usersById.get(driverId) || { id: driverId });
  }

  // Scope to the login's driver groups (matches the page). This used to keep the
  // WHOLE unscoped fleet when scoping matched nobody, so a scope that excluded
  // everyone returned every carrier's drivers instead of none. An empty fleet is
  // now a legitimate answer.
  const scoped = drivers.filter((u) => inScope(u));
  const keepIds = new Set(scoped.map((u) => u.id));
  for (const id of [...availById.keys()]) if (!keepIds.has(id)) availById.delete(id);
  drivers = scoped;

  // Fallback: if the availability entity gave us nothing (API hiccup), revert to
  // the active-driver User list. This path never applied group scope at all, so
  // an API hiccup on a shared database handed back every carrier's drivers; it
  // is scoped the same way as the main path now.
  if (!drivers.length) {
    const fallback = users.filter((user) => {
      if (!user || !user.id || !user.isDriver) return false;
      if (!inScope(user)) return false;
      const activeTo = user.activeTo ? safeDate(user.activeTo) : null;
      if (activeTo && !Number.isNaN(activeTo.getTime()) && activeTo.getTime() < now.getTime()) return false;
      if (seen.has(user.id)) return false;
      seen.add(user.id);
      return true;
    });
    return { server, geotabCredentials, drivers: fallback, now, availById: new Map() };
  }

  return { server, geotabCredentials, drivers, now, availById };
}

function assembleReadiness(rows) {
  rows.sort((a, b) => String(a.driverName || "").localeCompare(String(b.driverName || "")));
  const summary = {
    ready: rows.filter((row) => row.readiness === "READY").length,
    notReady: rows.filter((row) => row.readiness === "NOT READY").length,
    noLogs: rows.filter((row) => row.readiness === "NO LOGS").length
  };
  return { drivers: rows, summary, totalDrivers: rows.length, generatedAt: new Date().toISOString() };
}

// --- Path A: original per-driver fetch (default; unchanged behavior) ---
async function computeReadinessPerDriver(credentials) {
  const { server, geotabCredentials, drivers, now, availById } = await authAndActiveDrivers(credentials);
  const rows = await Promise.all(drivers.map(async (user) => {
    const name = driverDisplayName(user);
    const [logsResult, availability] = await Promise.all([
      getDriverLogs(geotabCredentials, user.id, server),
      // Availability already came from the fleet-wide DutyStatusAvailability fetch
      // (the Availability page's own data); only fall back to a per-driver call in
      // the rare User-list fallback path where availById is empty.
      availById.has(user.id) ? Promise.resolve(availById.get(user.id)) : getDriverAvailability(geotabCredentials, user.id, server)
    ]);
    let finalLogs = logsResult.logs;
    let finalLogsError = logsResult.logsError;
    const availabilityError = availability.availabilityError || null;
    finalLogs = (finalLogs || []).filter((log) => {
      const logTime = new Date(log.dateTime).getTime();
      return !isNaN(logTime) && (now.getTime() - logTime <= MAX_LOG_AGE_MS);
    });
    if (finalLogsError) {
      try {
        const thirtyDaysAgo = new Date(now.getTime() - MAX_LOG_AGE_MS);
        finalLogs = await geotabCallWithRetry("Get", {
          typeName: "DutyStatusLog",
          credentials: geotabCredentials,
          search: { userSearch: { id: user.id }, fromDate: thirtyDaysAgo.toISOString() }
        }, { retries: 1, delayMs: 700, server });
        finalLogsError = null;
      } catch (error) {
        finalLogsError = simplifyError(error);
      }
    }
    return finalizeDriverRecord(user, name, finalLogs, finalLogsError, availability, availabilityError, now);
  }));
  return assembleReadiness(rows);
}

// --- Path B: batched via ExecuteMultiCall (opt-in: GEOTAB_MULTICALL=1) ---
// Collapses the ~2 calls/driver into a few HTTP requests instead of hundreds,
// which avoids Geotab's concurrent-request throttling and slashes server load.
async function computeReadinessMulti(credentials) {
  const { server, geotabCredentials, drivers, now, availById } = await authAndActiveDrivers(credentials);
  if (!drivers.length) return assembleReadiness([]);

  const weekAgo = new Date(now);
  weekAgo.setDate(now.getDate() - 7);

  // Availability already came from the fleet-wide fetch, so we only batch the logs
  // (1 call/driver). Availability is re-fetched here only in the User-list fallback
  // path where availById is empty.
  const needAvail = availById.size === 0;
  const calls = [];
  for (const user of drivers) {
    calls.push({ method: "Get", params: {
      typeName: "DutyStatusLog", credentials: geotabCredentials,
      search: { fromDate: weekAgo.toISOString(), toDate: now.toISOString(), userSearch: { id: user.id } },
      resultsLimit: 500,
    } });
    if (needAvail) {
      calls.push({ method: "Get", params: {
        typeName: "DutyStatusAvailability", credentials: geotabCredentials,
        search: { userSearch: { id: user.id } },
      } });
    }
  }
  const perDriver = needAvail ? 2 : 1;

  const BATCH = Number(process.env.GEOTAB_MULTICALL_BATCH || 40); // calls per multicall
  const results = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    const chunk = calls.slice(i, i + BATCH);
    const res = await geotabCallWithRetry("ExecuteMultiCall", { calls: chunk, credentials: geotabCredentials }, { retries: 1, delayMs: 600, server });
    if (!Array.isArray(res) || res.length !== chunk.length) throw new Error("ExecuteMultiCall returned unexpected shape");
    results.push(...res);
  }

  const rows = drivers.map((user, idx) => {
    const name = driverDisplayName(user);
    const logsRaw = results[idx * perDriver];
    let finalLogs = Array.isArray(logsRaw) ? logsRaw : [];
    finalLogs = finalLogs.filter((log) => {
      const logTime = new Date(log.dateTime).getTime();
      return !isNaN(logTime) && (now.getTime() - logTime <= MAX_LOG_AGE_MS);
    });
    let availability = availById.get(user.id);
    if (!availability) {
      const availRaw = needAvail ? results[idx * perDriver + 1] : null;
      availability = (Array.isArray(availRaw) && availRaw.length) ? parseAvailabilityItem(availRaw[0]) : emptyAvailability();
    }
    return finalizeDriverRecord(user, name, finalLogs, null, availability, availability.availabilityError || null, now);
  });
  return assembleReadiness(rows);
}

// Orchestrator: authenticate, fetch drivers, compute a readiness row for each.
// credentials = { server, database, username, password }
// ---------------------------------------------------------------------------
// Vehicles, live positions and zones
// ---------------------------------------------------------------------------
// Everything above this point is HOS: drivers and duty status, no vehicles at
// all. Answering "which trucks are in the yard" needs the fleet side instead -
// the devices, where each one is right now, and the shape of the yard.
//
// All three Gets go through the SAME authenticate() as HOS, so the credential
// circuit breaker still applies: a rejected password will not be retried here
// either, and cannot be used to brute-force the account from a chat command.

// Geotab returns every zone the user can see; the caller decides which are yards.
export async function getZones(credentials) {
  const server = credentials.server || DEFAULT_SERVER;
  const auth = await authenticate({
    database: credentials.database,
    userName: credentials.username,
    password: credentials.password,
    server
  });
  // Zone types come back as references ("ZoneTypeHomeId", or a custom id), so
  // fetch the type list too and resolve them to names. A real yard is often
  // named only for its site code ("ATL40") and is identified purely by its
  // type, e.g. "Home Yard" — without this the yard is invisible.
  const [zones, zoneTypes] = await Promise.all([
    geotabCallWithRetry("Get", {
      typeName: "Zone",
      credentials: auth.credentials
    }, { retries: 2, delayMs: 400, server }),
    geotabCallWithRetry("Get", {
      typeName: "ZoneType",
      credentials: auth.credentials
    }, { retries: 1, delayMs: 400, server }).catch(() => [])
  ]);

  const typeNameById = new Map();
  for (const t of zoneTypes || []) {
    if (t && t.id) typeNameById.set(String(t.id), String(t.name || ""));
  }

  return (zones || []).map((z) => {
    const zoneTypeRefs = Array.isArray(z.zoneTypes) ? z.zoneTypes : [];
    return {
      id: z.id,
      name: z.name || "",
      points: Array.isArray(z.points) ? z.points : [],
      zoneTypes: zoneTypeRefs,
      typeNames: zoneTypeRefs
        .map((ref) => typeNameById.get(String(ref?.id || ref || "")) || "")
        .filter(Boolean)
    };
  });
}

// Devices plus their latest known position, in one round trip.
export async function getVehiclePositions(credentials) {
  const server = credentials.server || DEFAULT_SERVER;
  const auth = await authenticate({
    database: credentials.database,
    userName: credentials.username,
    password: credentials.password,
    server
  });

  // Scope the vehicle list to the login's own groups, for the same reason the
  // driver list is scoped: amazon_mm_na is shared between DSPs, and an
  // unscoped "Get Device" answers with the whole Amazon fleet -- 5000 records,
  // which is also Geotab's default truncation point, so the list is both
  // another carrier's and arbitrarily cut. Asking Geotab to filter means the
  // answer is this carrier's vehicles and comfortably under any limit.
  const users = await geotabCallWithRetry("Get", {
    typeName: "User",
    credentials: auth.credentials
  }, { retries: 2, delayMs: 400, server });
  const { myGroupIds } = scopeContext(users, { ...credentials, username: credentials.username });

  const deviceSearch = myGroupIds.size
    ? { groups: [...myGroupIds].map((id) => ({ id })) }
    : undefined;                       // only for a declared single-carrier db

  // DeviceStatusInfo is the current snapshot per device: position, speed and
  // whether the unit is still reporting. Far cheaper than querying LogRecord,
  // and it is the SET WE DRIVE FROM. Listing Device and joining the other way
  // round silently lost vehicles: on amazon_mm_na the group-scoped Device list
  // still comes back truncated at Geotab's 5000-record default, and "Get" does
  // not promise which 5000 -- measured against the real Triple J login, 52
  // reporting vehicles joined to only 25 of them. Statuses are already scoped
  // and few, so they bound the work and nothing reporting can fall off.
  const statuses = await geotabCallWithRetry("Get", {
    typeName: "DeviceStatusInfo",
    ...(deviceSearch ? { search: deviceSearch } : {}),
    credentials: auth.credentials
  }, { retries: 2, delayMs: 400, server });

  const wanted = [...new Set((statuses || [])
    .map((s) => s.device?.id || s.deviceId || "")
    .filter(Boolean))];

  // Names for exactly those vehicles, asked for by id, so no truncation can
  // apply. Batched, because one Get per vehicle would be 52 round trips.
  const BATCH = Number(process.env.GEOTAB_MULTICALL_BATCH || 40);
  const devices = [];
  for (let i = 0; i < wanted.length; i += BATCH) {
    const chunk = wanted.slice(i, i + BATCH);
    const calls = chunk.map((id) => ({
      method: "Get",
      params: { typeName: "Device", search: { id }, credentials: auth.credentials }
    }));
    const res = await geotabCallWithRetry("ExecuteMultiCall", {
      calls, credentials: auth.credentials
    }, { retries: 1, delayMs: 600, server });
    if (!Array.isArray(res) || res.length !== chunk.length) {
      throw new Error("ExecuteMultiCall returned unexpected shape");
    }
    for (const one of res) if (Array.isArray(one) && one[0]) devices.push(one[0]);
  }

  // Who is in the truck, as Geotab has it. DeviceStatusInfo carries the driver
  // the unit is currently assigned to; "UnknownDriverId" is its way of saying
  // nobody is logged in, which is a real answer and not a missing one.
  const driverIds = [...new Set((statuses || [])
    .map((s) => driverIdOf(s))
    .filter((id) => id && id !== UNKNOWN_DRIVER_ID))];

  // Most of them are in the User list already fetched above. The rest are asked
  // for by id, for the same reason the devices are: that list is subject to
  // Geotab's 5000-record truncation, so a driver missing from it must not read
  // as a truck with nobody in it.
  const driverNames = new Map();
  for (const user of users || []) {
    if (user?.id) driverNames.set(user.id, driverDisplayName(user));
  }
  const unresolved = driverIds.filter((id) => !driverNames.has(id));
  for (let i = 0; i < unresolved.length; i += BATCH) {
    const chunk = unresolved.slice(i, i + BATCH);
    const calls = chunk.map((id) => ({
      method: "Get",
      params: { typeName: "User", search: { id }, credentials: auth.credentials }
    }));
    let res;
    try {
      res = await geotabCallWithRetry("ExecuteMultiCall", {
        calls, credentials: auth.credentials
      }, { retries: 1, delayMs: 600, server });
    } catch (_) {
      break;   // a name is a nicety; positions are the point of this call
    }
    if (!Array.isArray(res)) break;
    for (const one of res) {
      const u = Array.isArray(one) ? one[0] : null;
      if (u?.id) driverNames.set(u.id, driverDisplayName(u));
    }
  }

  return {
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name || "",
      licensePlate: d.licensePlate || "",
      activeTo: d.activeTo || null
    })),
    statuses: (statuses || []).map((s) => {
      const driverId = driverIdOf(s);
      return {
        device: { id: s.device?.id || s.deviceId || "" },
        latitude: s.latitude,
        longitude: s.longitude,
        dateTime: s.dateTime || null,
        isDeviceCommunicating: s.isDeviceCommunicating,
        driverId: driverId || "",
        // "" means Geotab did not say; a logged-out unit is reported as such,
        // so the board can tell "nobody in it" from "we do not know".
        driverName: !driverId ? ""
          : driverId === UNKNOWN_DRIVER_ID ? ""
          : (driverNames.get(driverId) || ""),
        driverKnown: Boolean(driverId),
      };
    })
  };
}

// Geotab's sentinel for "no driver logged in on this unit".
const UNKNOWN_DRIVER_ID = "UnknownDriverId";

function driverIdOf(status) {
  const d = status?.driver;
  if (!d) return "";
  if (typeof d === "string") return d;
  return String(d.id || "");
}

// Exactly what Geotab answers for one driver's duty status logs, unfiltered.
// Diagnostic only (scripts/hos-why.mjs): when the app and MyGeotab disagree,
// this is the difference between "the record never arrived" and "the record
// arrived and we dropped it".
export async function rawDutyLogs(credentials, userId) {
  const server = credentials.server || DEFAULT_SERVER;
  const auth = await authenticate({
    database: credentials.database,
    userName: credentials.username,
    password: credentials.password,
    server,
  });
  const { logs, logsError } = await getDriverLogs(auth.credentials, userId, server);
  return { logs: logs || [], logsError, limit: DUTY_LOG_RESULTS_LIMIT };
}

// Fuel level per vehicle, as a percentage, newest reading for each.
//
// Geotab reports fuel as a StatusData record written while the engine runs, so
// a parked truck simply stops producing them -- measured on the real Triple J
// fleet over New Year, 47 of 52 units had a reading in the past 14 days but
// only 2 in the past 24 hours. A window of days, not hours, is therefore the
// only one that answers for a yard full of parked trucks, and every reading
// carries its own timestamp so the board can say how old it is.
//
// The window is asked for one day at a time. Geotab caps an answer (measured:
// 50000 records for an unbounded ask, of readings fourteen months old) and does
// not promise which records it drops, so a single wide Get can silently lose
// exactly the newest reading -- the failure this codebase has already been bitten
// by twice, on duty logs and on the vehicle list. A day holds roughly a thousand
// records for this fleet, which keeps every slice far from any limit.
const FUEL_DIAGNOSTIC_ID = "DiagnosticFuelLevelId";
const FUEL_WINDOW_DAYS = Number(process.env.GEOTAB_FUEL_DAYS || 7);

export async function getFuelLevels(credentials, { days = FUEL_WINDOW_DAYS, now = Date.now() } = {}) {
  const server = credentials.server || DEFAULT_SERVER;
  const auth = await authenticate({
    database: credentials.database,
    userName: credentials.username,
    password: credentials.password,
    server,
  });

  const span = Math.max(1, Math.min(31, Math.round(days)));
  const DAY = 24 * 60 * 60 * 1000;
  const calls = [];
  for (let i = 0; i < span; i += 1) {
    calls.push({
      method: "Get",
      params: {
        typeName: "StatusData",
        search: {
          diagnosticSearch: { id: FUEL_DIAGNOSTIC_ID },
          fromDate: new Date(now - (i + 1) * DAY).toISOString(),
          toDate: new Date(now - i * DAY).toISOString(),
        },
        credentials: auth.credentials,
      },
    });
  }

  const BATCH = Number(process.env.GEOTAB_MULTICALL_BATCH || 40);
  const records = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    const res = await geotabCallWithRetry("ExecuteMultiCall", {
      calls: calls.slice(i, i + BATCH), credentials: auth.credentials,
    }, { retries: 1, delayMs: 600, server });
    if (!Array.isArray(res)) throw new Error("ExecuteMultiCall returned unexpected shape");
    for (const one of res) if (Array.isArray(one)) records.push(...one);
  }

  return {
    records: records.map((r) => ({
      deviceId: String(r?.device?.id || ""),
      data: r?.data,
      dateTime: r?.dateTime || null,
    })),
    days: span,
  };
}

export async function computeReadiness(credentials) {
  if (process.env.GEOTAB_MULTICALL === "1") {
    try {
      return await computeReadinessMulti(credentials);
    } catch (error) {
      console.warn("Geotab multicall failed — falling back to per-driver:", error.message || error);
    }
  }
  return computeReadinessPerDriver(credentials);
}
