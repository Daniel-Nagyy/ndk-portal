import { createReadStream, existsSync, statSync, readdirSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { readFileSync } from "node:fs";import { extname, join, normalize } from "node:path";
import dotenv from "dotenv";
import { processHosTelegramAlerts, sendTelegramMessage } from "./hos-alerts.mjs";
import { startPolling, getNetradyneStatus } from './netradyne/poller.js';
import { getAlerts, updateAlertStatus, pruneToAccounts } from './netradyne/store.js';
import { getAuthenticatedContext } from './netradyne/auth.js';
import { pushConfigured, getVapidPublicKey, removeSubscription, subscriptionCount } from './push.mjs';
import {
  bootstrap, getUserByEmail, verifyPassword, createSession, deleteSession,
  publicUser, getAccount, publicAccount as dbPublicAccount, listAccounts, createAccount, updateAccount, deleteAccount,
  listUsers, createUser, saveSubscription, changePassword, getUserById, getAccountCredentials,
  getSubscriptionsForAccount, listAllSubscriptions, deleteSubscriptionByEndpoint,
  getRecaps, syncRecaps, getRecapById, deleteRecap, getDbOverview,
  getNetradyneRecaps, syncNetradyneRecaps, getNetradyneRecapById, deleteNetradyneRecap,
  getDisputes, syncDisputes, getDisputeById, deleteDispute,
  listDrivers, getDriverById, upsertDriver, deleteDriver,
  listDownTrucks, getDownTruckById, upsertDownTruck, deleteDownTruck,
  getAccountByApiKey, regenerateApiKey,
  driverSlotOptions, driverSlotMatches, driverSlotHistory, saveDriverShifts, clearDriverShifts,
  clearLegacyDriverShifts,
  listAlerts, getAlert, dismissAlert, dismissAlerts, alertCounts, pruneAlerts,
  saveAssignBlocks, assignBlocksAround, assignBlockDays, getTruckAssignments,
  setTruckAssignment, setTruckAssignments, clearTruckAssignmentsForDay,
  getDriverRestrictions, setDriverRestriction, truckRoster, upsertTrucks
} from './db.mjs';
import { blocksFromCsvs } from './trips-import.mjs';
import { blocksFromTrips, planDay, suggestAssignments, parseTruckPaste } from './truck-assign.mjs';
import { setLateItems, getLateItems, getIngestStatus, setSiteState } from './ingest-store.mjs';

// Per-account dedupe for live extension alerts (accountId:dedupeKey -> lastSentMs).
const alertDedupe = new Map();
import { getAuthUser, getSessionToken, sessionCookie, clearSessionCookie, canAccessAccount } from './auth.mjs';
import { computeReadiness } from './geotab.mjs';
import {
  classifyAlert, kindLabel, kindGroup, ALERT_KINDS, MUTED_KINDS, kindPriority, compareAlerts,
} from './alert-kinds.mjs';
import { startHosEngine } from './hos-engine.mjs';
import { startYardWatch } from './yard-watch.mjs';
import { coverageForRows } from './hos-coverage.mjs';
import { readinessForAccount } from './readiness-cache.mjs';
import { startTourWatch } from './tour-watch.mjs';
import { getZones, getVehiclePositions } from './geotab.mjs';
import { isYardZone, trucksInYard } from './yard.mjs';
import { yardForAccount, peekYard, fuelForAccount } from './yard-cache.mjs';
import { buildYardBoard } from './yard-board.mjs';
import { yardEnabledFor } from './yard-access.mjs';
import { notifyAccount, sendPushToAccount } from './notify.mjs';
dotenv.config();

// Seed superadmin + migrate env account into the DB on first run.
try { bootstrap(); } catch (e) { console.error('DB bootstrap failed:', e.message || e); }

// Driver Slots history ships with the deploy. The Relay exports live on a
// dispatcher's laptop, and a hosted container cannot reach them, so the shifts
// are built locally by scripts/import-trips.mjs and committed as JSON. Loading
// is keyed on slot and date, so a redeploy refreshes rather than duplicates.
function seedDriverShifts(baseDir) {
  const dir = join(baseDir, 'data', 'driver-shifts');
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const payload = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      if (!rows.length) continue;
      const accountId = payload.accountId;
      if (!accountId || !getAccount(accountId)) {
        console.warn(`Driver Slots seed ${name}: no account "${accountId}" on this deployment, skipped`);
        continue;
      }
      saveDriverShifts(rows.map((r) => ({ ...r, account_id: accountId })));
      console.log(`Driver Slots: loaded ${rows.length} shift(s) for ${accountId} from ${name}`);
    } catch (e) {
      console.warn(`Driver Slots seed ${name} failed:`, e.message || e);
    }
  }
}

const root = process.cwd();
const port = Number(process.env.PORT || 4173);

try { seedDriverShifts(root); } catch (e) { console.warn('Driver Slots seed failed:', e.message || e); }

// Alerts accumulate at a few hundred a day across three accounts. Prune at
// startup and once a day so the table stays small without a migration later.
function pruneAlertsSafely() {
  try {
    const n = pruneAlerts();
    if (n) console.log(`Alerts: pruned ${n} older than the retention window`);
  } catch (e) {
    console.warn('Alert prune failed:', e.message || e);
  }
}
pruneAlertsSafely();
setInterval(pruneAlertsSafely, 24 * 60 * 60 * 1000).unref?.();

// Run plain HTTP when USE_HTTP=1 (behind a TLS-terminating tunnel or cloud host),
// otherwise HTTPS with the local self-signed cert for LAN/localhost use.
const certAvailable = existsSync("localhost+2.pem") && existsSync("localhost+2-key.pem");
const useHttp = process.env.USE_HTTP === "1" || !certAvailable;
const httpsOptions = useHttp ? null : {
  key: readFileSync("localhost+2-key.pem"),
  cert: readFileSync("localhost+2.pem")
};
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
};

const GEOTAB_SERVER = (process.env.GEOTAB_SERVER || "my.geotab.com").trim();
const GEOTAB_ACCOUNTS = loadConfiguredAccounts();

let latestHosData = [];
let latestLateItemsData = [];

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk.toString(); });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function slugify(value, fallback) {
  const slug = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function normalizeAccount(raw, fallbackId) {
  if (!raw || typeof raw !== "object") return null;
  const database = String(raw.database || raw.GEOTAB_DATABASE || "").trim();
  const username = String(raw.username || raw.userName || raw.GEOTAB_USERNAME || "").trim();
  const password = String(raw.password || raw.password || raw.GEOTAB_PASSWORD || "").trim();
  if (!database || !username || !password) return null;
  const name = String(raw.name || raw.label || database || fallbackId).trim();
  return {
    id: slugify(raw.id || name || database, fallbackId),
    name,
    server: String(raw.server || raw.GEOTAB_SERVER || GEOTAB_SERVER).trim(),
    database,
    username,
    password
  };
}

function loadConfiguredAccounts() {
  const accounts = [];
  const seen = new Set();
  const addAccount = (account) => {
    if (!account) return;
    let id = account.id;
    let suffix = 2;
    while (seen.has(id)) {
      id = `${account.id}-${suffix}`;
      suffix += 1;
    }
    seen.add(id);
    accounts.push({ ...account, id });
  };

  addAccount(normalizeAccount({
    id: "default",
    name: process.env.GEOTAB_ACCOUNT_NAME || process.env.GEOTAB_DATABASE || "Default Account",
    server: process.env.GEOTAB_SERVER,
    database: process.env.GEOTAB_DATABASE,
    username: process.env.GEOTAB_USERNAME,
    password: process.env.GEOTAB_PASSWORD
  }, "default"));

  if (process.env.GEOTAB_ACCOUNTS) {
    try {
      const parsed = JSON.parse(process.env.GEOTAB_ACCOUNTS);
      if (Array.isArray(parsed)) {
        parsed.forEach((account, index) => addAccount(normalizeAccount(account, `account-${index + 1}`)));
      }
    } catch (error) {
      console.warn("Failed to parse GEOTAB_ACCOUNTS", error.message || error);
    }
  }

  for (let i = 1; i <= 10; i += 1) {
    addAccount(normalizeAccount({
      id: process.env[`GEOTAB_ACCOUNT_${i}_ID`],
      name: process.env[`GEOTAB_ACCOUNT_${i}_NAME`],
      server: process.env[`GEOTAB_ACCOUNT_${i}_SERVER`],
      database: process.env[`GEOTAB_ACCOUNT_${i}_DATABASE`],
      username: process.env[`GEOTAB_ACCOUNT_${i}_USERNAME`],
      password: process.env[`GEOTAB_ACCOUNT_${i}_PASSWORD`]
    }, `account-${i}`));
  }

  return accounts;
}

function publicAccount(account) {
  return {
    id: account.id,
    name: account.name,
    server: account.server,
    database: account.database
  };
}

function simplifyError(err) {
  if (!err) return "Unknown error";
  const msg = String(err.message || err);
  if (msg.includes("fetch failed")) return "Network/API request failed";
  return msg;
}

// NOTE: Geotab auth + HOS readiness logic now lives in geotab.mjs (computeReadiness),
// used by both the /api/drivers-readiness endpoint and the HOS alert engine.

const requestHandler = (req, res) => {  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const sendJson = (status, obj, extraHeaders = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(obj));
  };

  // ---------- Auth ----------
  if (req.url === '/api/login' && req.method === 'POST') {
    (async () => {
      try {
        const body = await readJsonBody(req);
        const user = getUserByEmail(body.email || '');
        if (!user || !verifyPassword(user, body.password || '')) {
          return sendJson(401, { success: false, error: 'Invalid email or password' });
        }
        const { token, expires } = createSession(user.id);
        const account = user.account_id ? dbPublicAccount(getAccount(user.account_id)) : null;
        const yardEnabled = ['dispatcher', 'manager', 'owner', 'superadmin'].includes(user.role)
          && yardEnabledFor(user.account_id);
        sendJson(200, { success: true, user: publicUser(user), account, yardEnabled }, { 'Set-Cookie': sessionCookie(token, expires) });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (req.url === '/api/logout' && req.method === 'POST') {
    deleteSession(getSessionToken(req));
    sendJson(200, { success: true }, { 'Set-Cookie': clearSessionCookie() });
    return;
  }

  if (req.url === '/api/me' && req.method === 'GET') {
    const user = getAuthUser(req);
    if (!user) return sendJson(200, { success: true, user: null });
    const account = user.account_id ? dbPublicAccount(getAccount(user.account_id)) : null;
    // The nav entry follows the same allowlist as the route, so a user who
    // would get a 403 is not shown a page they cannot load.
    const yardEnabled = ['dispatcher', 'manager', 'owner', 'superadmin'].includes(user.role)
      && yardEnabledFor(user.account_id);
    sendJson(200, { success: true, user: publicUser(user), account, yardEnabled });
    return;
  }

  if (req.url === '/api/change-password' && req.method === 'POST') {
    (async () => {
      try {
        const user = getAuthUser(req);
        if (!user) return sendJson(401, { success: false, error: 'Not authenticated' });
        const body = await readJsonBody(req);
        if (!verifyPassword(user, body.currentPassword || '')) {
          return sendJson(400, { success: false, error: 'Current password is incorrect' });
        }
        if (!body.newPassword || String(body.newPassword).length < 6) {
          return sendJson(400, { success: false, error: 'New password must be at least 6 characters' });
        }
        changePassword(user.id, body.newPassword);
        sendJson(200, { success: true });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // ---------- Admin: accounts & users ----------
  if (req.url === '/api/admin/accounts' && req.method === 'GET') {
    const user = getAuthUser(req);
    if (!user) return sendJson(401, { success: false, error: 'Not authenticated' });
    const accts = user.role === 'superadmin'
      ? listAccounts()
      : [getAccount(user.account_id)].filter(Boolean);
    sendJson(200, { success: true, accounts: accts.map(dbPublicAccount) });
    return;
  }

  if (req.url === '/api/admin/accounts' && req.method === 'POST') {
    (async () => {
      try {
        const user = getAuthUser(req);
        if (!user || user.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
        const body = await readJsonBody(req);
        if (!body.name) return sendJson(400, { success: false, error: 'name required' });
        const acct = createAccount(body);
        sendJson(200, { success: true, account: dbPublicAccount(acct) });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (req.url === '/api/admin/accounts' && (req.method === 'PUT' || req.method === 'PATCH')) {
    (async () => {
      try {
        const user = getAuthUser(req);
        if (!user || user.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
        const body = await readJsonBody(req);
        if (!body.id) return sendJson(400, { success: false, error: 'id required' });
        // updateAccount only changes provided keys; blank passwords are left untouched.
        const acct = updateAccount(body.id, body);
        sendJson(200, { success: true, account: dbPublicAccount(acct) });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (req.url === '/api/admin/accounts' && req.method === 'DELETE') {
    (async () => {
      try {
        const user = getAuthUser(req);
        if (!user || user.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
        const body = await readJsonBody(req);
        if (!body.id) return sendJson(400, { success: false, error: 'id required' });
        const result = deleteAccount(body.id);
        sendJson(200, { success: true, ...result });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (req.url && req.url.startsWith('/api/admin/users')) {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET') {
      const user = getAuthUser(req);
      if (!user) return sendJson(401, { success: false, error: 'Not authenticated' });
      const accountId = u.searchParams.get('accountId') || user.account_id;
      if (!canAccessAccount(user, accountId)) return sendJson(403, { success: false, error: 'Forbidden' });
      sendJson(200, { success: true, users: listUsers(accountId).map(publicUser) });
      return;
    }
    if (req.method === 'POST') {
      (async () => {
        try {
          const user = getAuthUser(req);
          if (!user) return sendJson(401, { success: false, error: 'Not authenticated' });
          const body = await readJsonBody(req);
          const accountId = body.accountId || user.account_id;
          // superadmin: any account; owner/manager: only their own account.
          const allowed = user.role === 'superadmin' || (['owner', 'manager'].includes(user.role) && user.account_id === accountId);
          if (!allowed) return sendJson(403, { success: false, error: 'Forbidden' });
          if (body.role === 'superadmin' && user.role !== 'superadmin') return sendJson(403, { success: false, error: 'Cannot create superadmin' });
          if (!body.email || !body.password || !body.role) return sendJson(400, { success: false, error: 'email, password, role required' });
          const created = createUser({ ...body, accountId });
          sendJson(200, { success: true, user: publicUser(created) });
        } catch (error) {
          sendJson(400, { success: false, error: simplifyError(error) });
        }
      })();
      return;
    }
  }

  // API Endpoints — HOS stays the Portal's own Geotab integration (unchanged).
  if (req.url === '/api/hos') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: latestHosData }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk.toString(); });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed)) latestHosData = parsed;
          else if (parsed.hosItems) latestHosData = parsed.hosItems;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON' }));
        }
      });
      return;
    }
  }

  // ---------- Extension ingestion (Relay late items only; API-key authenticated) ----------
  if (req.url && req.url.startsWith('/api/ingest/')) {
    const iurl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (iurl.pathname === '/api/ingest/status' && req.method === 'GET') {
      const user = getAuthUser(req);
      if (!user) return sendJson(401, { success: false, error: 'Not authenticated' });
      if (user.role === 'superadmin') {
        const out = listAccounts().map((a) => ({ account: a.name, id: a.id, ...getIngestStatus(a.id) }));
        return sendJson(200, { success: true, accounts: out });
      }
      return sendJson(200, { success: true, accounts: [{ id: user.account_id, ...getIngestStatus(user.account_id) }] });
    }
    // Which account does this API key belong to? Read-only and side-effect free,
    // so an extension can check at startup that its hardcoded key matches the
    // account it believes it is serving. A copy of the extension cloned for a new
    // account but left with the old key silently delivered every portal-routed
    // alert to the previous company's Telegram group; this is how it is caught.
    // Which active trucks are physically sitting in the yard right now.
    // API-key authenticated so the Telegram bot in the extension can ask; the
    // session-based /api/down-trucks is unreachable from there.
    //   GET /api/ingest/trucks-in-yard[?fuel=CNG]
    // Live Geotab positions decide "in the yard"; the Truck Tracker decides
    // which of those are active and what fuel they burn.
    // Geotab HOS readiness for every driver on the account. Same rows as
    // /api/drivers-readiness, but API-key authenticated: that endpoint needs a
    // portal cookie, which an extension service worker cannot reliably send
    // (the request is cross-site, so a SameSite session cookie is dropped).
    // The extension's reset watch reads this.
    //   GET /api/ingest/drivers-readiness
    if (iurl.pathname === '/api/ingest/drivers-readiness' && req.method === 'GET') {
      (async () => {
        try {
          const key = req.headers['x-api-key'] || iurl.searchParams.get('apiKey');
          const acct = getAccountByApiKey(key);
          if (!acct) return sendJson(401, { success: false, error: 'Invalid or missing API key' });

          const creds = getAccountCredentials(acct.id);
          if (!creds || !creds.geotab.database || !creds.geotab.username) {
            return sendJson(400, { success: false, error: 'No Geotab credentials for this account' });
          }

          const result = await computeReadiness(creds.geotab);
          return sendJson(200, {
            success: true,
            account: acct.id,
            generatedAt: result.generatedAt,
            totalDrivers: result.totalDrivers,
            drivers: result.drivers
          });
        } catch (error) {
          sendJson(500, { success: false, error: simplifyError(error) });
        }
      })();
      return;
    }

    if (iurl.pathname === '/api/ingest/trucks-in-yard' && req.method === 'GET') {
      (async () => {
        try {
          const key = req.headers['x-api-key'] || iurl.searchParams.get('apiKey');
          const acct = getAccountByApiKey(key);
          if (!acct) return sendJson(401, { success: false, error: 'Invalid or missing API key' });

          const creds = getAccountCredentials(acct.id);
          if (!creds || !creds.geotab.database || !creds.geotab.username) {
            return sendJson(400, { success: false, error: 'No Geotab credentials for this account' });
          }

          const fuel = String(iurl.searchParams.get('fuel') || '').trim();
          const [zonesAll, positions] = await Promise.all([
            getZones(creds.geotab),
            getVehiclePositions(creds.geotab)
          ]);

          const zones = zonesAll.filter((z) => isYardZone(z));
          if (!zones.length) {
            return sendJson(200, {
              success: true, account: acct.id, trucks: [], zones: [],
              note: 'No Geotab zone looks like a yard. Either the zone NAME must contain '
                + 'yard, domicile or terminal, or its zone TYPE must be Home / Home Yard / '
                + 'Domicile / Terminal. Zones seen: '
                + (zonesAll.map((z) => `${z.name || '(unnamed)'}${z.typeNames?.length ? ` [${z.typeNames.join(', ')}]` : ''}`).join('; ') || 'none')
            });
          }

          const result = trucksInYard({
            devices: positions.devices,
            statuses: positions.statuses,
            zones,
            trucks: listDownTrucks(acct.id),
            fuel
          });

          return sendJson(200, {
            success: true,
            account: acct.id,
            fuel: fuel || null,
            zones: zones.map((z) => z.name),
            count: result.trucks.length,
            trucks: result.trucks,
            skipped: result.skipped
          });
        } catch (error) {
          sendJson(500, { success: false, error: simplifyError(error) });
        }
      })();
      return;
    }

    if (iurl.pathname === '/api/ingest/whoami' && req.method === 'GET') {
      const key = req.headers['x-api-key'] || iurl.searchParams.get('apiKey');
      const acct = getAccountByApiKey(key);
      if (!acct) return sendJson(401, { success: false, error: 'Invalid or missing API key' });
      return sendJson(200, { success: true, account: { id: acct.id, name: acct.name } });
    }
    (async () => {
      try {
        const apiKey = req.headers['x-api-key'] || iurl.searchParams.get('apiKey');
        const account = getAccountByApiKey(apiKey);
        if (!account) return sendJson(401, { success: false, error: 'Invalid or missing API key' });
        const body = await readJsonBody(req);
        if (iurl.pathname === '/api/ingest/late-items') {
          const items = Array.isArray(body) ? body : (body.lateItems || body.items || []);
          setLateItems(account.id, items);
          return sendJson(200, { success: true, account: account.id, count: items.length });
        }
        // Live site presence for the tour watch: the FULL current roster each push,
        // so a driver missing from the list is read as "not inside a site".
        //   [{ driverName, inSite?, siteName?, arrivedAt?, departedAt? }, ...]
        // inSite is used when present; otherwise arrival-without-departure means in.
        if (iurl.pathname === '/api/ingest/site-state') {
          const items = Array.isArray(body) ? body : (body.drivers || body.siteState || body.items || []);
          const count = setSiteState(account.id, items);
          return sendJson(200, { success: true, account: account.id, count });
        }
        if (iurl.pathname === '/api/ingest/alert') {
          // Push a live extension-detected alert (e.g. bobtail-not-cleared) to
          // every device/Telegram on this account (dispatch + owner).
          const title = String(body.title || 'Dispatch alert').slice(0, 120);
          const alertBody = String(body.body || '').slice(0, 500);
          const dedupe = String(body.dedupe || body.tag || title).slice(0, 200);
          const cooldownMs = 9 * 60 * 1000;
          const now = Date.now();
          const last = alertDedupe.get(`${account.id}:${dedupe}`);
          if (last && now - last < cooldownMs) {
            return sendJson(200, { success: true, account: account.id, deduped: true });
          }
          alertDedupe.set(`${account.id}:${dedupe}`, now);
          // The extension posts free text. Work out what it is so the
          // superadmin board can group bobtails, arrivals/departures and
          // "he will not have his reset" rather than lumping them as "other".
          const classified = classifyAlert({
            title, body: alertBody,
            kind: body.kind, severity: body.severity, critical: body.critical !== false,
          });
          const delivery = await notifyAccount(account.id, {
            title,
            body: alertBody,
            tag: dedupe,
            critical: body.critical !== false,
            url: '/',
            telegramText: `${title}\n${alertBody}`,
            push: body.push !== false, // arrival/departure send push:false → Telegram only
            kind: classified.kind,
            severity: classified.severity,
            meta: { source: 'extension', account: account.name },
          });
          return sendJson(200, { success: true, account: account.id, accountName: account.name, delivery });
        }
        return sendJson(404, { success: false, error: 'Unknown ingest endpoint' });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }



  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  // Test push + Telegram for the logged-in user's OWN account (real routing path).
  // /api/test-alert?type=hos|netradyne&critical=1
  if (url.pathname === '/api/test-alert') {
    (async () => {
      try {
        // Two ways to target an account:
        //  1) ?apiKey=<account key>  → no login needed (shareable test URL per account)
        //  2) logged in: your own account, or superadmin via ?accountId=<id>
        let accountId = null;
        const keyParam = url.searchParams.get('apiKey') || url.searchParams.get('key');
        if (keyParam) {
          const acct = getAccountByApiKey(keyParam);
          if (!acct) return sendJson(401, { success: false, error: 'Invalid API key' });
          accountId = acct.id;
        } else {
          const authUser = getAuthUser(req);
          if (!authUser) return sendJson(401, { success: false, error: 'Log in, or pass ?apiKey=<account key>' });
          const requested = url.searchParams.get('accountId');
          accountId = (requested && (authUser.role === 'superadmin' || authUser.account_id === requested))
            ? requested
            : authUser.account_id;
        }
        if (!accountId) return sendJson(400, { success: false, error: 'No account. Pass ?apiKey=<key> or ?accountId=<id> (superadmin).' });
        const type = (url.searchParams.get('type') || 'hos').toLowerCase();
        const critical = url.searchParams.get('critical') !== '0';
        // ?focus=1 also copies a Netradyne test to the account's focus group.
        const focus = url.searchParams.get('focus') === '1';
        const nowEt = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });

        let payload;
        if (type === 'netradyne') {
          payload = {
            title: `${critical ? '🚨 Severe' : '⚠️ Moderate'} Driver Drowsiness`,
            body: `Test Driver — Vehicle 000000 · ${nowEt}`,
            tag: 'test-netradyne',
            critical,
            telegramFocus: focus,
            telegramText: `${critical ? '🚨' : '⚠️'} Netradyne TEST (${critical ? 'Severe' : 'Moderate'})\nEvent: Driver Drowsiness\nDriver: Test Driver\nVehicle: 000000\nTime: ${nowEt}`,
          };
        } else {
          payload = {
            title: `${critical ? '🚨 HOS CRITICAL' : '⏰ HOS Warning'} — Test Driver`,
            body: critical ? 'Break runs out in 8 min (0:08 left). Act now.' : 'Break: 0:45 left (~45 min).',
            tag: 'test-hos',
            critical,
            telegramFocus: focus,
            telegramText: `${critical ? '🚨 HOS CRITICAL' : '⏰ HOS Warning'} TEST\nDriver: Test Driver\nBreak: ${critical ? '8' : '45'} min left`,
          };
        }
        const subs = getSubscriptionsForAccount(accountId).length;
        const result = await notifyAccount(accountId, payload);
        sendJson(200, { success: true, account: accountId, deviceSubscriptions: subs, ...result });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // Diagnostics: which device (endpoint) is subscribed under which account.
  // Production readiness snapshot (superadmin): is push/data/telegram wired?
  if (url.pathname === '/api/health' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser || authUser.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
    const dbPath = process.env.DB_PATH || 'ndk-portal.db';
    const health = {
      pushConfigured: pushConfigured(),                       // VAPID keys present
      encryptionKeySet: Boolean(process.env.APP_ENCRYPTION_KEY),
      dbPath,
      dbOnVolume: dbPath.startsWith('/') && !dbPath.startsWith('/app'), // heuristic: absolute, not the code dir
      telegramGlobalConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
      accounts: listAccounts().map((a) => ({
        name: a.name,
        id: a.id,
        pushSubscribers: getSubscriptionsForAccount(a.id).length,
        hasTelegram: Boolean(a.telegram_chat_id),
        hasTelegramFocus: Boolean(a.telegram_focus_chat_id),
        hasNetradyne: Boolean(a.netradyne_email),
        hasGeotab: Boolean(a.geotab_username),
      })),
    };
    return sendJson(200, { success: true, health });
  }

  // What's actually stored in the database (on the Railway volume). Superadmin.
  if (url.pathname === '/api/admin/db-overview' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser || authUser.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
    return sendJson(200, { success: true, overview: getDbOverview() });
  }

  if (url.pathname === '/api/push/debug' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser || authUser.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
    const subs = listAllSubscriptions().map((s) => ({
      account: s.accountId,
      user: s.email,
      endpoint: `${String(s.endpoint).slice(0, 55)}…`,
    }));
    const byAccount = {};
    for (const s of subs) byAccount[s.account || 'null'] = (byAccount[s.account || 'null'] || 0) + 1;
    sendJson(200, { success: true, total: subs.length, byAccount, fileStore: subscriptionCount(), subscriptions: subs });
    return;
  }

  // Cleanup: remove a subscription by endpoint (superadmin), e.g. a mis-tagged one.
  if (url.pathname === '/api/push/remove' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser || authUser.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
        const body = await readJsonBody(req);
        const endpoint = body.endpoint;
        if (!endpoint) return sendJson(400, { success: false, error: 'endpoint required' });
        deleteSubscriptionByEndpoint(endpoint);
        removeSubscription(endpoint); // also drop from the legacy file store
        sendJson(200, { success: true });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/notify' && req.method === 'POST') {
    (async () => {
      try {
        const body = await readJsonBody(req);
        const text = body.text || '';
        if (!text) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Missing text' }));
          return;
        }
        const result = await sendTelegramMessage(text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (error) {
        console.error('Notify error:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: simplifyError(error) }));
      }
    })();
    return;
  }
  // ---------- Web Push API ----------
  if (url.pathname === '/api/push/vapid-public-key' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, configured: pushConfigured(), key: getVapidPublicKey() }));
    return;
  }

  if (url.pathname === '/api/push/subscribe' && req.method === 'POST') {
    (async () => {
      try {
        const body = await readJsonBody(req);
        const sub = body.subscription || body;
        // Subscriptions are strictly account-scoped: a device must be tied to the
        // logged-in user's account so alerts never cross accounts.
        const user = getAuthUser(req);
        if (!user) return sendJson(401, { success: false, error: 'Log in before enabling notifications' });
        if (!sub || !sub.endpoint) return sendJson(400, { success: false, error: 'Invalid subscription' });
        saveSubscription(user.id, user.account_id, sub);
        sendJson(200, { success: true, account: user.account_id });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    (async () => {
      try {
        const body = await readJsonBody(req);
        const endpoint = body.endpoint || body.subscription?.endpoint;
        const result = removeSubscription(endpoint);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: simplifyError(error) }));
      }
    })();
    return;
  }

  if (url.pathname === '/api/push/test' && req.method === 'POST') {
    (async () => {
      try {
        // Account-scoped: only sends to the logged-in user's own account.
        const user = getAuthUser(req);
        if (!user || !user.account_id) return sendJson(401, { success: false, error: 'Log in as an account user' });
        const body = await readJsonBody(req);
        const result = await sendPushToAccount(user.account_id, {
          title: body.title || 'NDK test alert',
          body: body.body || 'If you can see this with the app closed, push works.',
          requireInteraction: true,
          url: '/index.html',
        });
        sendJson(200, { success: true, account: user.account_id, ...result });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // ---------- Board feed for the browser extension ----------
  // The extension cannot use the session-cookie endpoints below: its fetch is
  // cross-site, so a SameSite cookie is dropped. It authenticates with
  // BOARD_TOKEN instead.
  //
  // This token crosses account boundaries, which no other key in the system
  // does, so it is deliberately the narrowest thing that still works: it reads
  // alerts and dismisses them, and can do nothing else. It is NOT a superadmin
  // session. Unset, these endpoints are off - never open.
  if (url.pathname.startsWith('/api/board/')) {
    // Two ways in, and the difference is the whole point:
    //
    //   an account API key  -> that one account's alerts. This is what the
    //                          extension uses: it holds one key per account,
    //                          so no single credential crosses the boundary
    //                          and a leaked key exposes one company.
    //   BOARD_TOKEN         -> every account at once. Only worth setting where
    //                          one request really must span accounts.
    //
    // Account keys are preferred for exactly that reason, and the scope is
    // carried through to dismissing as well as reading.
    let scopedAccounts = null;   // null = every account

    const apiKey = req.headers['x-api-key'] || url.searchParams.get('apiKey') || '';
    const boardToken = req.headers['x-board-token'] || url.searchParams.get('token') || '';

    if (apiKey) {
      const acct = getAccountByApiKey(apiKey);
      if (!acct) return sendJson(401, { success: false, error: 'Invalid API key' });
      scopedAccounts = [acct.id];
    } else {
      const expected = process.env.BOARD_TOKEN || '';
      if (!expected) {
        return sendJson(503, {
          success: false,
          error: 'Send an account API key as X-API-Key, or set BOARD_TOKEN on the server for cross-account access.',
        });
      }
      // A mismatched length must not throw before the comparison happens.
      const match = boardToken.length === expected.length
        && timingSafeEqual(Buffer.from(boardToken), Buffer.from(expected));
      if (!match) return sendJson(401, { success: false, error: 'Bad board token' });
    }

    if (url.pathname === '/api/board/feed' && req.method === 'GET') {
      try {
        const sinceId = url.searchParams.get('sinceId');
        const includeStatus = url.searchParams.get('includeStatusChanges') === '1';
        const accounts = listAccounts()
          .filter((a) => !scopedAccounts || scopedAccounts.includes(a.id))
          .map((a) => ({ id: a.id, name: a.name }));
        const alerts = listAlerts({
          accountIds: scopedAccounts,
          excludeKinds: includeStatus ? [] : MUTED_KINDS,
          sinceId: sinceId ? Number(sinceId) : null,
          limit: Number(url.searchParams.get('limit') || 50),
        });
        // The board PAGE needs the account list and the per-account counts to
        // draw its tiles; the notification watcher ignores both. Sending them
        // costs one extra query and saves the page a second round trip.
        const counts = {};
        for (const row of alertCounts(includeStatus ? [] : MUTED_KINDS)) {
          if (scopedAccounts && !scopedAccounts.includes(row.account_id)) continue;
          counts[row.account_id] = counts[row.account_id]
            || { critical: 0, urgent: 0, warning: 0, info: 0, total: 0 };
          counts[row.account_id][row.severity] = row.n;
          counts[row.account_id].total += row.n;
        }

        return sendJson(200, {
          success: true,
          now: new Date().toISOString(),
          accounts,
          counts,
          alerts: alerts.map((row) => ({
            id: row.id,
            accountId: row.accountId,
            accountName: (accounts.find((a) => a.id === row.accountId) || {}).name || row.accountId,
            kind: row.kind,
            kindLabel: kindLabel(row.kind),
            kindGroup: kindGroup(row.kind),
            severity: row.severity,
            priority: kindPriority(row.kind),
            title: row.title,
            body: row.body,
            createdAt: row.createdAt,
          })).sort(compareAlerts),
          maxId: alerts.length ? Math.max(...alerts.map((a) => a.id)) : Number(sinceId || 0),
        });
      } catch (error) {
        return sendJson(500, { success: false, error: simplifyError(error) });
      }
    }

    if (url.pathname === '/api/board/dismiss' && req.method === 'POST') {
      (async () => {
        try {
          const body = await readJsonBody(req);
          if (!body.id) return sendJson(400, { success: false, error: 'id is required' });

          // An account key must not clear another company's alert. Without
          // this, handing a dispatcher their own key would let them dismiss
          // anything on the board by guessing an id.
          if (scopedAccounts) {
            const alert = getAlert(Number(body.id));
            if (!alert || !scopedAccounts.includes(alert.accountId)) {
              return sendJson(404, { success: false, error: 'No such alert for this account' });
            }
          }

          const changed = dismissAlert(body.id, 'extension');
          sendJson(200, { success: true, dismissed: changed });
        } catch (error) {
          sendJson(400, { success: false, error: simplifyError(error) });
        }
      })();
      return;
    }

    return sendJson(404, { success: false, error: 'Unknown board endpoint' });
  }

  // ---------- Superadmin board: every account's alerts in one place ----------
  // Only the superadmin sees across accounts. Every other role is scoped to its
  // own account everywhere else in the portal, and this must not be the hole in
  // that: a dispatcher reaching these endpoints would read another company's
  // drivers, so the check is a hard 403 rather than a filtered result.
  if (url.pathname.startsWith('/api/superadmin/')) {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    if (authUser.role !== 'superadmin') {
      return sendJson(403, { success: false, error: 'Superadmin only' });
    }

    // The board's whole state in one call: the open alerts, per-account
    // counts, and whether each account's data is actually arriving. `sinceId`
    // makes the live poll cheap - it asks only for what it has not seen.
    if (url.pathname === '/api/superadmin/overview' && req.method === 'GET') {
      try {
        const sinceId = url.searchParams.get('sinceId');
        const accountFilter = (url.searchParams.get('accounts') || '').split(',').map((a) => a.trim()).filter(Boolean);
        const severityFilter = (url.searchParams.get('severities') || '').split(',').map((a) => a.trim()).filter(Boolean);
        const kindFilter = (url.searchParams.get('kinds') || '').split(',').map((a) => a.trim()).filter(Boolean);

        // Muted kinds (duty-status changes, arrivals) are no longer written to
        // the table at all, so this only still matters for rows stored before
        // that change. Harmless to keep: old clients send it.
        const includeStatus = url.searchParams.get('includeStatusChanges') === '1';
        const hidden = includeStatus ? [] : MUTED_KINDS;

        const accounts = listAccounts().map((a) => ({ id: a.id, name: a.name }));
        const alerts = listAlerts({
          accountIds: accountFilter.length ? accountFilter : null,
          severities: severityFilter.length ? severityFilter : null,
          kinds: kindFilter.length ? kindFilter : null,
          excludeKinds: hidden,
          sinceId: sinceId ? Number(sinceId) : null,
          limit: Number(url.searchParams.get('limit') || 300),
        });

        // Counts are deliberately NOT filtered: the tiles have to keep showing
        // that another account is on fire while you are looking at this one.
        const counts = {};
        for (const row of alertCounts(hidden)) {
          counts[row.account_id] = counts[row.account_id] || { critical: 0, urgent: 0, warning: 0, info: 0, total: 0 };
          counts[row.account_id][row.severity] = row.n;
          counts[row.account_id].total += row.n;
        }

        const health = accounts.map((a) => ({
          ...a,
          ...getIngestStatus(a.id),
          counts: counts[a.id] || { critical: 0, urgent: 0, warning: 0, info: 0, total: 0 },
        }));

        return sendJson(200, {
          success: true,
          now: new Date().toISOString(),
          accounts,
          health,
          counts,
          alerts: alerts.map((row) => ({
            ...row,
            kindLabel: kindLabel(row.kind),
            kindGroup: kindGroup(row.kind),
            accountName: (accounts.find((a) => a.id === row.accountId) || {}).name || row.accountId,
          })),
          // The highest id on the board, so the next poll can ask for "after
          // this" without re-reading everything it already has.
          maxId: alerts.length ? Math.max(...alerts.map((a) => a.id)) : Number(sinceId || 0),
          kinds: ALERT_KINDS,
        });
      } catch (error) {
        return sendJson(500, { success: false, error: simplifyError(error) });
      }
    }

    if (url.pathname === '/api/superadmin/alerts/dismiss' && req.method === 'POST') {
      (async () => {
        try {
          const body = await readJsonBody(req);
          if (body.id) {
            const changed = dismissAlert(body.id, authUser.id);
            return sendJson(200, { success: true, dismissed: changed });
          }
          // Bounded by maxId so "clear all" never swallows an alert that
          // landed between the render and the click.
          const changed = dismissAlerts({
            accountId: body.accountId || null,
            maxId: body.maxId || null,
            userId: authUser.id,
          });
          return sendJson(200, { success: true, dismissed: changed });
        } catch (error) {
          sendJson(400, { success: false, error: simplifyError(error) });
        }
      })();
      return;
    }

    return sendJson(404, { success: false, error: 'Unknown superadmin endpoint' });
  }

  // Driver Slots is limited to dispatchers on Triple J for now. Owners do not
  // see it at all. The account is matched on id or name so it works whatever
  // the account id turns out to be on a given deployment; set
  // DRIVER_SLOTS_ACCOUNTS to a comma-separated list to change who gets it.
  // Owners are deliberately excluded from HOS coverage on the recap.
const RECAP_HOS_ROLES = ['dispatcher', 'manager', 'superadmin'];

const SLOT_ACCOUNTS = (process.env.DRIVER_SLOTS_ACCOUNTS || '')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  const slotAccountAllowed = (accountId) => {
    if (!accountId) return false;
    const account = getAccount(accountId);
    const id = String(accountId).toLowerCase();
    const name = String(account && account.name ? account.name : '').toLowerCase();
    if (SLOT_ACCOUNTS.length) return SLOT_ACCOUNTS.includes(id) || SLOT_ACCOUNTS.includes(name);
    return id.includes('triple') || name.replace(/\s+/g, '').includes('triplej');
  };
  // Returns the account to serve, or null when this user may not use the page.
  const slotAccountFor = (user, requested) => {
    if (!user) return null;
    if (!['dispatcher', 'superadmin'].includes(user.role)) return null;
    const accountId = user.role === 'superadmin' ? (requested || user.account_id) : user.account_id;
    return slotAccountAllowed(accountId) ? accountId : null;
  };

  // ---------- Driver slots (who works which slot) ----------
  // Account-scoped: a dispatcher only ever sees their own account's history.
  // A superadmin may name another account with ?accountId=.
  if (url.pathname === '/api/driver-slots/options' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    const accountId = slotAccountFor(authUser, url.searchParams.get('accountId'));
    if (!accountId) return sendJson(403, { success: false, error: 'Driver Slots is not enabled for this account' });
    const account = getAccount(accountId);
    sendJson(200, { success: true, account: account ? account.name : accountId, accountId, ...driverSlotOptions(accountId) });
    return;
  }

  if (url.pathname === '/api/driver-slots' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    const accountId = slotAccountFor(authUser, url.searchParams.get('accountId'));
    if (!accountId) return sendJson(403, { success: false, error: 'Driver Slots is not enabled for this account' });
    const weekdayParam = url.searchParams.get('weekday');
    const spanParam = url.searchParams.get('startSpan');
    const start = url.searchParams.get('start') || '';
    const startSpan = spanParam === null || spanParam === '' ? 120 : Number(spanParam);
    const drivers = driverSlotMatches(accountId, {
      weekday: weekdayParam === null || weekdayParam === '' ? '' : Number(weekdayParam),
      domicile: url.searchParams.get('domicile') || '',
      solo: url.searchParams.get('solo') || '',
      start,
      startSpan,
      driver: url.searchParams.get('driver') || '',
    });
    sendJson(200, { success: true, drivers, start, startSpan });
    return;
  }

  // Refresh the history from Relay "Trips" exports. The CSVs live on a
  // dispatcher's laptop and a hosted container cannot reach them, so the
  // files come up through the browser. Same gate as the rest of the page:
  // a Triple J dispatcher and nobody else.
  if (url.pathname === '/api/driver-slots/import' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = slotAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Driver Slots is not enabled for this account' });

        // Each export is well under a megabyte; this only stops a runaway body.
        const MAX_BYTES = 40 * 1024 * 1024;
        const body = await new Promise((resolve, reject) => {
          let text = '';
          let size = 0;
          req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
              reject(new Error('Upload too large. Send fewer files at a time.'));
              req.destroy();
              return;
            }
            text += chunk.toString();
          });
          req.on('end', () => { try { resolve(text ? JSON.parse(text) : {}); } catch (e) { reject(e); } });
          req.on('error', reject);
        });

        const files = Array.isArray(body.files) ? body.files.filter((f) => f && typeof f.text === 'string') : [];
        if (!files.length) return sendJson(400, { success: false, error: 'No CSV files received' });

        const { rows, stats } = blocksFromCsvs(files, {
          accountId,
          carrier: (body.carrier || '').trim(),
          since: (body.since || '').trim(),
        });
        if (!rows.length) {
          return sendJson(200, {
            success: false,
            error: 'No usable rows. Every shift was unnamed, filtered out by carrier, or had no date.',
            stats,
          });
        }
        const cleared = body.replace ? clearDriverShifts(accountId) : 0;
        // Rows from before the overnight-block fix cannot be updated in place:
        // they are keyed differently and describe shifts that never happened.
        const staleCleared = clearLegacyDriverShifts(accountId);
        saveDriverShifts(rows);
        sendJson(200, {
          success: true, cleared, staleCleared, stats, ...driverSlotOptions(accountId)
        });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // One driver's own shifts, for the panel that opens when a row is clicked.
  if (url.pathname === '/api/driver-slots/driver' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    const accountId = slotAccountFor(authUser, url.searchParams.get('accountId'));
    if (!accountId) return sendJson(403, { success: false, error: 'Driver Slots is not enabled for this account' });
    const key = url.searchParams.get('key') || '';
    if (!key) return sendJson(400, { success: false, error: 'No driver given' });
    sendJson(200, { success: true, key, shifts: driverSlotHistory(accountId, key) });
    return;
  }

  // ---------- Truck assignment (which truck covers which block) ----------
  //
  // The dispatcher uploads the Relay Trips export, the portal works out each
  // block's real span, and the board checks every truck against every other
  // block it is on. Account-scoped like everything else; a superadmin may name
  // another account with ?accountId=.
  const yardAccountFor = (user, requested) => {
    if (!user) return null;
    if (!['dispatcher', 'manager', 'owner', 'superadmin'].includes(user.role)) return null;
    const accountId = user.role === 'superadmin' ? (requested || user.account_id) : user.account_id;
    if (!accountId || !canAccessAccount(user, accountId)) return null;
    return yardEnabledFor(accountId) ? accountId : null;
  };

  const assignAccountFor = (user, requested) => {
    if (!user) return null;
    if (!['dispatcher', 'manager', 'superadmin'].includes(user.role)) return null;
    const accountId = user.role === 'superadmin' ? (requested || user.account_id) : user.account_id;
    return accountId && canAccessAccount(user, accountId) ? accountId : null;
  };

  // Turnaround is a dispatcher setting, not a free-for-all: a negative value
  // would turn the overlap check into nonsense, and a huge one would flag
  // every truck in the fleet.
  const assignTurnaround = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 60;
    return Math.min(720, Math.max(0, Math.round(n)));
  };

  // Everything the board needs for one day, worked out server-side so the
  // browser never has to agree with the server about what overlaps.
  const assignBoardFor = (accountId, day, turnaround, yardState = null) => {
    const blocks = assignBlocksAround(accountId, day);
    const trucks = truckRoster(accountId);
    const { assignments, locked, notes } = getTruckAssignments(accountId);
    const { map: restrictions, list: restrictionList } = getDriverRestrictions(accountId);
    // Positions are passed in, never fetched here: this runs on every click
    // that re-renders the board, and only the GET waits on Geotab.
    const yard = yardState && yardState.ok ? yardState.byTruck : null;
    const plan = planDay({
      blocks, trucks, assignments, restrictions, day, yard,
      turnaroundMinutes: assignTurnaround(turnaround),
    });
    // The lock and the dispatcher's own note belong to the row, not the plan.
    for (const row of plan.rows) {
      row.locked = !!locked[row.blockId];
      row.note = notes[row.blockId] || '';
    }
    // Every driver on the board, so the restriction editor can offer names
    // rather than asking them to be typed exactly right.
    const drivers = [...new Set(
      plan.rows.flatMap((r) => r.drivers || []).filter(Boolean),
    )].sort((a, b) => a.localeCompare(b));
    return {
      ...plan,
      days: assignBlockDays(accountId),
      roster: trucks,
      restrictions: restrictionList,
      drivers,
      turnaroundMinutes: assignTurnaround(turnaround),
      yard: yardState ? {
        ok: !!yardState.ok,
        stale: !!yardState.stale,
        error: yardState.error || null,
        asOf: yardState.asOf || null,
        zones: yardState.zones || [],
        counts: yardState.counts || null,
      } : null,
    };
  };

  if (url.pathname === '/api/truck-assign/board' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
    if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });
    const days = assignBlockDays(accountId);
    // The day being planned is the next one that has not started yet -- after
    // an evening upload, tomorrow. Not the earliest in the file (the export
    // usually opens on a day already half run) and not the latest (a week out).
    const today = new Date().toISOString().slice(0, 10);
    const upcoming = days.find((d) => d.day >= today);
    const day = url.searchParams.get('day')
      || (upcoming && upcoming.day)
      || (days.length && days[days.length - 1].day)
      || today;
    (async () => {
      try {
        // The one place that waits on Geotab. It never throws -- a failure
        // comes back as { ok: false, error } and the board renders without
        // positions rather than not at all.
        const yardState = await yardForAccount(accountId, {
          force: url.searchParams.get('yard') === 'refresh',
        });
        sendJson(200, {
          success: true, accountId,
          ...assignBoardFor(accountId, day, url.searchParams.get('turnaround'), yardState),
        });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // "2026-12-30" shifted by whole days, through UTC so a daylight-saving
  // boundary cannot land it on the wrong date.
  const addDays = (iso, n) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return iso;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n))
      .toISOString().slice(0, 10);
  };

  // The yard page: what is parked here now, and what is coming back next.
  //
  //   GET /api/yard/board[?accountId=...][&refresh=1]
  //
  // Filtering is done in the browser against the rows returned here, so
  // changing a filter costs nothing and never touches Geotab. Positions come
  // from the shared per-account cache for the same reason the assignment board
  // uses it: opening a page must not start a Geotab login of its own.
  if (url.pathname === '/api/yard/board' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
    // Owners see their own yard too, so this is wider than the assignment
    // board's scope -- but no wider: still the user's own account unless a
    // superadmin names another, and still checked by canAccessAccount.
    const accountId = yardAccountFor(authUser, url.searchParams.get('accountId'));
    if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

    (async () => {
      try {
        const refresh = url.searchParams.get('refresh') === '1';
        // Fuel is fetched alongside the positions rather than after them: it is
        // a separate Geotab call on its own much longer cache, and serialising
        // the two would add its seconds to every board load for nothing.
        const [yardState, fuelState] = await Promise.all([
          yardForAccount(accountId, { force: refresh }),
          fuelForAccount(accountId, { force: refresh }),
        ]);

        // Blocks around today, so a truck on an overnight run that started
        // yesterday still reports when it is due back.
        const today = new Date().toISOString().slice(0, 10);
        const blocks = assignBlocksAround(accountId, today, { daysBefore: 2, daysAfter: 2 });
        const { assignments } = getTruckAssignments(accountId);

        // Recap rows for yesterday, today and tomorrow. Yesterday because a
        // night tour that started at 20:30 is still running at 04:30 and its
        // row carries yesterday's date; tomorrow because dispatch builds the
        // next day ahead and a truck already out on it is not back.
        const recapDays = new Set([addDays(today, -1), today, addDays(today, 1)]);
        const recaps = getRecaps(accountId).filter((r) => recapDays.has(r.dailyDate));

        const board = buildYardBoard({
          yardStatus: yardState.ok ? yardState : { byTruck: {} },
          roster: truckRoster(accountId),
          blocks,
          assignments,
          recaps,
          fuel: fuelState.byDevice || {},
          // The yards this account has, so the picker keeps offering one that
          // is simply empty right now.
          yards: yardState.ok ? (yardState.zones || []) : [],
        });

        sendJson(200, {
          success: true,
          accountId,
          ...board,
          // Positions are the one part that can be missing or old; say so
          // plainly rather than letting an empty yard look like a quiet day.
          positions: {
            ok: Boolean(yardState.ok),
            stale: Boolean(yardState.stale),
            error: yardState.ok ? null : (yardState.error || null),
            fetchedAt: yardState.fetchedAt || null,
            zonesSeen: yardState.zonesSeen || null,
          },
        });
      } catch (error) {
        sendJson(500, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/truck-assign/upload' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const files = Array.isArray(body.files) ? body.files.filter((f) => f && typeof f.text === 'string') : [];
        if (!files.length) return sendJson(400, { success: false, error: 'No CSV files received' });

        const { blocks, stats } = blocksFromTrips(files, { carrier: (body.carrier || '').trim() });
        if (!blocks.length) {
          return sendJson(200, {
            success: false,
            error: 'No blocks found. Every row was missing a Block ID, a planned time, or belonged to another carrier.',
            stats,
          });
        }
        // Blocks update in place, so a corrected export fixes the times and
        // every truck already assigned stays assigned.
        saveAssignBlocks(accountId, blocks);
        // Land on the day being planned, not the first in the file: a Relay
        // export usually opens on a day that is already half run.
        const today = new Date().toISOString().slice(0, 10);
        const day = (body.day || '').trim()
          || (stats.dates || []).find((d) => d >= today)
          || stats.first;
        sendJson(200, {
          success: true, stats,
          ...assignBoardFor(accountId, day, body.turnaround, peekYard(accountId)),
        });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/truck-assign/assign' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const blockId = String(body.blockId || '').trim();
        if (!blockId) return sendJson(400, { success: false, error: 'No block given' });
        // A block has to exist on THIS account before a truck can be put on
        // it, or one account could write rows against another's blocks.
        const owns = assignBlocksAround(accountId, String(body.day || '').trim() || new Date().toISOString().slice(0, 10), { daysBefore: 400, daysAfter: 400 })
          .some((b) => b.blockId === blockId);
        if (!owns) return sendJson(404, { success: false, error: 'That block is not on this account' });

        setTruckAssignment(accountId, blockId, body.truck, {
          locked: body.locked == null ? null : !!body.locked,
          note: body.note == null ? null : String(body.note),
          by: authUser.email || authUser.id,
        });
        const day = String(body.day || '').trim() || new Date().toISOString().slice(0, 10);
        sendJson(200, { success: true, ...assignBoardFor(accountId, day, body.turnaround, peekYard(accountId)) });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // Fill the empty rows. Never touches a row that already has a truck, so a
  // dispatcher's own choices and anything marked DO NOT SWAP are safe.
  if (url.pathname === '/api/truck-assign/suggest' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const day = String(body.day || '').trim();
        if (!day) return sendJson(400, { success: false, error: 'No day given' });

        const blocks = assignBlocksAround(accountId, day);
        const { assignments } = getTruckAssignments(accountId);
        const { map: restrictions } = getDriverRestrictions(accountId);
        // Filling is worth waiting on Geotab for: between two trucks that both
        // fit, the one already standing in the yard is the one to hand over.
        const yardState = await yardForAccount(accountId);
        const { picks, unfilled } = suggestAssignments({
          blocks, trucks: truckRoster(accountId), assignments, restrictions, day,
          turnaroundMinutes: assignTurnaround(body.turnaround),
          yard: yardState && yardState.ok ? yardState.byTruck : null,
        });
        setTruckAssignments(accountId, picks, authUser.email || authUser.id);
        sendJson(200, {
          success: true, filled: Object.keys(picks).length, unfilled,
          ...assignBoardFor(accountId, day, body.turnaround, yardState),
        });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/truck-assign/clear' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const day = String(body.day || '').trim();
        if (!day) return sendJson(400, { success: false, error: 'No day given' });
        const cleared = clearTruckAssignmentsForDay(accountId, day);
        sendJson(200, { success: true, cleared, ...assignBoardFor(accountId, day, body.turnaround, peekYard(accountId)) });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // The truck pool, pasted from the office sheet. Trucks already on the
  // roster are refreshed rather than duplicated.
  if (url.pathname === '/api/truck-assign/trucks' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const trucks = Array.isArray(body.trucks) && body.trucks.length
          ? body.trucks
          : parseTruckPaste(body.paste || '');
        if (!trucks.length) {
          return sendJson(200, {
            success: false,
            error: 'Nothing recognised. Each line needs a truck number and a status next to it.',
          });
        }
        const counts = upsertTrucks(accountId, trucks);
        const day = String(body.day || '').trim() || new Date().toISOString().slice(0, 10);
        sendJson(200, {
          success: true, ...counts, parsed: trucks.length,
          ...assignBoardFor(accountId, day, body.turnaround, peekYard(accountId)),
        });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/truck-assign/restriction' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        const accountId = assignAccountFor(authUser, url.searchParams.get('accountId'));
        if (!accountId) return sendJson(403, { success: false, error: 'Not allowed for this account' });

        const body = await readJsonBody(req);
        const driver = String(body.driver || '').trim();
        if (!driver) return sendJson(400, { success: false, error: 'No driver given' });
        setDriverRestriction(accountId, driver, body.rule);
        const day = String(body.day || '').trim() || new Date().toISOString().slice(0, 10);
        sendJson(200, { success: true, ...assignBoardFor(accountId, day, body.turnaround, peekYard(accountId)) });
      } catch (error) {
        sendJson(400, { success: false, error: simplifyError(error) });
      }
    })();
    return;
  }

  // Can each driver on today's recap legally finish the block they are on?
  // Dispatch-only: owners do not see HOS coverage.
  if (url.pathname === '/api/recap-hos' && req.method === 'GET') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Not authenticated' });
        if (!RECAP_HOS_ROLES.includes(authUser.role)) {
          return sendJson(403, { success: false, error: 'HOS coverage is not available for this role' });
        }
        const accountId = authUser.role === 'superadmin'
          ? (url.searchParams.get('accountId') || authUser.account_id)
          : authUser.account_id;
        if (!accountId) return sendJson(400, { success: false, error: 'No account for this user' });

        const date = url.searchParams.get('date') || '';
        const rows = getRecaps(accountId).filter((r) => !date || r.dailyDate === date);
        if (!rows.length) return sendJson(200, { success: true, date, coverage: {}, drivers: 0, rows: 0 });

        // Shared with the alert engine and rate-limited, so opening the recap
        // never starts another Geotab poll of its own.
        const readiness = await readinessForAccount(accountId);
        const coverage = coverageForRows(rows, readiness.drivers || []);
        sendJson(200, {
          success: true,
          date,
          coverage,
          rows: rows.length,
          drivers: (readiness.drivers || []).length,
          fetchedAt: readiness.fetchedAt,
          stale: readiness.stale || false,
        });
      } catch (error) {
        // A Geotab outage or a blocked login must not take the recap page down;
        // the rows still render, just without verdicts.
        sendJson(200, { success: false, error: simplifyError(error), coverage: {} });
      }
    })();
    return;
  }

  // ---------- Recaps ----------
  if (url.pathname === '/api/recaps' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) {
      res.writeHead(401);
      return res.end(JSON.stringify({ success: false, error: "Unauthorized" }));
    }
    
    // Admins see all recaps. Owners/dispatchers see only their account's recaps (if tied to one).
    const filterAccountId = (authUser.role === "superadmin" || authUser.role === "admin") ? null : authUser.account_id;
    const recaps = getRecaps(filterAccountId);
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, recaps }));
    return;
  }

  if (url.pathname === '/api/recaps/sync' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) {
          res.writeHead(401);
          return res.end(JSON.stringify({ success: false, error: "Unauthorized" }));
        }
        
        const body = await readJsonBody(req);
        if (body && Array.isArray(body.recaps)) {
          // If the user isn't an admin, enforce their account_id
          const recsToSync = body.recaps.map(r => {
            if (authUser.role !== "superadmin" && authUser.role !== "admin") {
              r.clientId = authUser.account_id;
            }
            return r;
          });
          syncRecaps(recsToSync);
        }
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        console.error("Recaps sync error:", e);
        res.writeHead(500);
        res.end(JSON.stringify({ success: false, error: e.message }));
      }
    })();
    return;
  }

  // ---------- Truck Tracker (down trucks) — DB-backed, account-scoped ----------
  if (url.pathname === '/api/down-trucks') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';

        if (req.method === 'GET') {
          const trucks = listDownTrucks(isAdmin ? null : authUser.account_id);
          return sendJson(200, { success: true, trucks });
        }
        // Owners are read-only for the Truck Tracker.
        if ((req.method === 'POST' || req.method === 'DELETE') && authUser.role === 'owner') {
          return sendJson(403, { success: false, error: 'Owners cannot modify the truck tracker' });
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.id) return sendJson(400, { success: false, error: 'id required' });
          // Non-admins can only write to their own account.
          const accountId = isAdmin ? (body.accountId || authUser.account_id) : authUser.account_id;
          if (!accountId) return sendJson(400, { success: false, error: 'No account for this user' });
          const saved = upsertDownTruck({
            id: body.id, accountId,
            truckNumber: body.truckNumber, issue: body.issue,
            woNumber: body.woNumber, downDate: body.downDate, status: body.status,
            vehicleType: body.vehicleType, ownership: body.ownership, make: body.make,
            body: body.body, fuel: body.fuel, owner: body.owner,
            license: body.license, vin: body.vin,
          });
          return sendJson(200, { success: true, truck: saved });
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req);
          if (!body.id) return sendJson(400, { success: false, error: 'id required' });
          if (!isAdmin) {
            const existing = getDownTruckById(body.id);
            if (existing && existing.accountId !== authUser.account_id) {
              return sendJson(403, { success: false, error: 'Forbidden' });
            }
          }
          return sendJson(200, { success: true, deleted: deleteDownTruck(body.id) });
        }
        return sendJson(405, { success: false, error: 'Method not allowed' });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  // Save ONE recap row (upsert). Per-row saves are far more stable than syncing
  // the whole array on every keystroke.
  if (url.pathname === '/api/recaps/save' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        const r = body.recap || body;
        if (!r || !r.id) return sendJson(400, { success: false, error: 'recap id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) r.clientId = authUser.account_id; // pin non-admins to their account
        if (!r.clientId || !r.dailyDate) return sendJson(400, { success: false, error: 'clientId and dailyDate required' });
        syncRecaps([r]); // upsert by id
        sendJson(200, { success: true, id: r.id });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/recaps/delete' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        if (!body.id) return sendJson(400, { success: false, error: 'id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) {
          const existing = getRecapById(body.id);
          // Non-admins may only delete rows belonging to their own account.
          if (existing && existing.clientId && existing.clientId !== authUser.account_id) {
            return sendJson(403, { success: false, error: 'Forbidden' });
          }
        }
        const changes = deleteRecap(body.id);
        sendJson(200, { success: true, deleted: changes });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  // ---------- Netradyne Recaps (mirror of daily recaps: dispatch edits, owner views) ----------
  if (url.pathname === '/api/netradyne-recaps' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
    const filterAccountId = (authUser.role === 'superadmin' || authUser.role === 'admin') ? null : authUser.account_id;
    const recaps = getNetradyneRecaps(filterAccountId);
    return sendJson(200, { success: true, recaps });
  }

  if (url.pathname === '/api/netradyne-recaps/save' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        const r = body.recap || body;
        if (!r || !r.id) return sendJson(400, { success: false, error: 'recap id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) r.clientId = authUser.account_id; // pin non-admins to their account
        if (!r.clientId || !r.dailyDate) return sendJson(400, { success: false, error: 'clientId and dailyDate required' });
        syncNetradyneRecaps([r]);
        sendJson(200, { success: true, id: r.id });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/netradyne-recaps/delete' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        if (!body.id) return sendJson(400, { success: false, error: 'id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) {
          const existing = getNetradyneRecapById(body.id);
          if (existing && existing.clientId && existing.clientId !== authUser.account_id) {
            return sendJson(403, { success: false, error: 'Forbidden' });
          }
        }
        const changes = deleteNetradyneRecap(body.id);
        sendJson(200, { success: true, deleted: changes });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  // ---------- Disputes (Dispute Tracker: dispatch edits, owner views) ----------
  if (url.pathname === '/api/disputes' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
    const filterAccountId = (authUser.role === 'superadmin' || authUser.role === 'admin') ? null : authUser.account_id;
    const disputes = getDisputes(filterAccountId);
    return sendJson(200, { success: true, disputes });
  }

  if (url.pathname === '/api/disputes/save' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        const r = body.dispute || body;
        if (!r || !r.id) return sendJson(400, { success: false, error: 'dispute id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) r.clientId = authUser.account_id;
        if (!r.clientId || !r.dailyDate) return sendJson(400, { success: false, error: 'clientId and dailyDate required' });
        syncDisputes([r]);
        sendJson(200, { success: true, id: r.id });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/disputes/delete' && req.method === 'POST') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const body = await readJsonBody(req);
        if (!body.id) return sendJson(400, { success: false, error: 'id required' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (!isAdmin) {
          const existing = getDisputeById(body.id);
          if (existing && existing.clientId && existing.clientId !== authUser.account_id) {
            return sendJson(403, { success: false, error: 'Forbidden' });
          }
        }
        const changes = deleteDispute(body.id);
        sendJson(200, { success: true, deleted: changes });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  // ---------- Drivers roster (with photos) — account-scoped ----------
  if (url.pathname === '/api/drivers') {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        if (!authUser) return sendJson(401, { success: false, error: 'Unauthorized' });
        const isAdmin = authUser.role === 'superadmin' || authUser.role === 'admin';
        if (req.method === 'GET') {
          const drivers = listDrivers(isAdmin ? null : authUser.account_id);
          return sendJson(200, { success: true, drivers });
        }
        if (authUser.role === 'owner') return sendJson(403, { success: false, error: 'Owners cannot modify the roster' });
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.id || !body.name) return sendJson(400, { success: false, error: 'id and name required' });
          const accountId = isAdmin ? (body.accountId || authUser.account_id) : authUser.account_id;
          if (!accountId) return sendJson(400, { success: false, error: 'No account for this user' });
          const saved = upsertDriver({ id: body.id, accountId, name: body.name, netradyneId: body.netradyneId, photos: body.photos, photo: body.photo });
          return sendJson(200, { success: true, driver: saved });
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req);
          if (!body.id) return sendJson(400, { success: false, error: 'id required' });
          if (!isAdmin) {
            const existing = getDriverById(body.id);
            if (existing && existing.accountId !== authUser.account_id) return sendJson(403, { success: false, error: 'Forbidden' });
          }
          return sendJson(200, { success: true, deleted: deleteDriver(body.id) });
        }
        return sendJson(405, { success: false, error: 'Method not allowed' });
      } catch (e) {
        sendJson(500, { success: false, error: simplifyError(e) });
      }
    })();
    return;
  }

  if (url.pathname === '/api/accounts' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      accounts: GEOTAB_ACCOUNTS.map(publicAccount),
      defaultAccountId: GEOTAB_ACCOUNTS[0]?.id || ""
    }));
    return;
  }

  if (url.pathname === '/api/drivers-readiness' && (req.method === 'GET' || req.method === 'POST')) {
    (async () => {
      try {
        const authUser = getAuthUser(req);
        let creds = null;
        let accountLabel = null;

        // 1. Logged-in user's own account (multi-tenant default).
        if (authUser && authUser.account_id) {
          const c = getAccountCredentials(authUser.account_id);
          if (c && c.geotab.database && c.geotab.username) {
            creds = c.geotab; accountLabel = { id: c.id, name: c.name };
          }
        }
        // 2. superadmin (or GET) may request a specific DB account via ?accountId.
        if (!creds) {
          const reqAccountId = String(url.searchParams.get('accountId') || '').trim();
          if (reqAccountId) {
            const c = getAccountCredentials(reqAccountId);
            if (c && c.geotab.database) { creds = c.geotab; accountLabel = { id: c.id, name: c.name }; }
          }
        }
        // 3. POSTed credentials (backward compatibility).
        if (!creds && req.method === 'POST') {
          const body = await readJsonBody(req);
          const b = body.credentials || body;
          if (b && b.database && (b.username || b.userName)) {
            creds = { server: b.server, database: b.database, username: b.username || b.userName, password: b.password };
          }
        }
        // 4. env-configured account (legacy fallback).
        if (!creds) {
          const envAcct = GEOTAB_ACCOUNTS[0];
          if (envAcct) {
            creds = { server: envAcct.server, database: envAcct.database, username: envAcct.username, password: envAcct.password };
            accountLabel = { id: envAcct.id, name: envAcct.name };
          }
        }
        if (!creds) throw new Error('No Geotab account configured for this user');

        const result = await computeReadiness(creds);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          totalDrivers: result.totalDrivers,
          generatedAt: result.generatedAt,
          account: accountLabel,
          summary: result.summary,
          drivers: result.drivers
        }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: simplifyError(error) }));
      }
    })();
    return;
  }

  if (url.pathname === '/api/hos-alerts/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
      warningMinutes: 60,
      criticalMinutes: 30,
    }));
    return;
  }

  if (url.pathname === '/api/hos-alerts/sync' && req.method === 'POST') {
    (async () => {
      try {
        const body = await readJsonBody(req);
        const drivers = Array.isArray(body.drivers) ? body.drivers : [];
        const result = await processHosTelegramAlerts(drivers);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: simplifyError(error) }));
      }
    })();
    return;
  }
  // Inject a FAKE critical HOS risk through the real alert pipeline (for testing push).
  if (url.pathname === '/api/hos-alerts/test' && (req.method === 'GET' || req.method === 'POST')) {
    (async () => {
      try {
        let opts = {};
        if (req.method === 'POST') opts = await readJsonBody(req);
        const name = String(opts.name || url.searchParams.get('name') || 'TEST DRIVER');
        const minutes = Math.max(0, Math.min(59, Number(opts.minutes ?? url.searchParams.get('minutes') ?? 12)));
        const metric = String(opts.metric || url.searchParams.get('metric') || 'driving').toLowerCase();
        const display = `0:${String(minutes).padStart(2, '0')}`;

        // Unique id each call so the per-driver cooldown never suppresses a re-test.
        const fakeDriver = {
          id: `test-${Date.now()}`,
          driverName: name,
          currentStatus: 'D', // on-duty so the risk is counted
          breakDisplay: metric === 'break' ? display : undefined,
          drivingDisplay: metric === 'driving' ? display : undefined,
          dutyDisplay: metric === 'duty' ? display : undefined,
          cycleRemainingDisplay: metric === 'cycle' ? display : undefined,
        };

        const result = await processHosTelegramAlerts([fakeDriver]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          injected: { name, metric, minutes },
          subscriptions: subscriptionCount(),
          ...result,
        }));
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: simplifyError(error) }));
      }
    })();
    return;
  }

  // Diagnostics: is the Netradyne poller logging in and collecting alerts per account?
  if (url.pathname === '/api/netradyne/status' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    if (!authUser || authUser.role !== 'superadmin') return sendJson(403, { success: false, error: 'Superadmin only' });
    const st = getNetradyneStatus();
    const accounts = listAccounts().map((a) => {
      const c = getAccountCredentials(a.id);
      const s = st[a.id] || {};
      return {
        account: a.name,
        id: a.id,
        hasNetradyneCreds: Boolean(c && c.netradyne.email && c.netradyne.password),
        pollMs: c ? c.netradyne.pollMs : null,
        lastPollAt: s.lastPollAt || null,
        loginOk: s.loginOk ?? null,
        authBlocked: Boolean(s.authBlocked),  // password rejected; polling paused until it's updated
        lastScrapedCount: s.lastScrapedCount ?? null,   // alerts pulled from Netradyne
        lastNotifiedCount: s.lastNotifiedCount ?? null,  // fresh alerts that fired notifications
        lastError: s.lastError || null,
        storedAlerts: getAlerts(a.id).length,
        pushSubscribers: getSubscriptionsForAccount(a.id).length,
      };
    });
    sendJson(200, { success: true, netradyneEnabled: process.env.NETRADYNE_ENABLED !== '0', accounts });
    return;
  }

  // ---------- Netradyne API (account-scoped) ----------
  if (url.pathname === '/api/netradyne/alerts' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    // Drop alerts for any deleted account so ghost data never shows.
    pruneToAccounts(listAccounts().map((a) => a.id));
    // superadmin sees all; account users see only their account's alerts.
    const scope = authUser && authUser.role !== 'superadmin' ? authUser.account_id : null;
    const alerts = getAlerts(scope);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, alerts }));
    return;
  }

  if (url.pathname === '/api/netradyne/summary' && req.method === 'GET') {
    const authUser = getAuthUser(req);
    pruneToAccounts(listAccounts().map((a) => a.id));
    const scope = authUser && authUser.role !== 'superadmin' ? authUser.account_id : null;
    const alerts = getAlerts(scope);
    const now = new Date();
    const summary = {
      today: alerts.filter(a => new Date(a.occurredAt) > new Date(now).setHours(0,0,0,0)).length,
      lastHour: alerts.filter(a => new Date(a.occurredAt) > now - 3600000).length,
      hardBraking: alerts.filter(a => a.eventType === 'Hard Braking').length,
      speeding: alerts.filter(a => a.eventType === 'Speeding').length,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, summary }));
    return;
  }

  // ---------- Existing late-items (restored cleanly) ----------
  // Live Relay late items for the logged-in user's account (fed by the extension).
  if (url.pathname === '/api/late-items' && req.method === 'GET') {
    const user = getAuthUser(req);
    const data = user && user.account_id ? getLateItems(user.account_id) : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data }));
    return;
  }
if (url.pathname.startsWith('/api/netradyne/alerts/') && req.method === 'PATCH') {
  (async () => {
    try {
      const id = url.pathname.split('/').pop();
      const body = await readJsonBody(req);
      const { status } = body;
      const updated = updateAlertStatus(id, status);
      if (updated) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, alert: updated }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Alert not found' }));
      }
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: error.message }));
    }
  })();
  return;
}
if (url.pathname === '/api/netradyne/debug' && req.method === 'GET') {
  (async () => {
    try {
      const authUser = getAuthUser(req);
      const accountId = url.searchParams.get('accountId') || authUser?.account_id;
      if (!accountId) throw new Error('No account for Netradyne debug');
      const c = getAccountCredentials(accountId);
      if (!c || !c.netradyne.email) throw new Error('Account has no Netradyne credentials');
      const ctx = await getAuthenticatedContext({ id: c.id, netradyneEmail: c.netradyne.email, netradynePassword: c.netradyne.password });
      const page = await ctx.newPage();
      await page.goto('https://idms.netradyne.com/console/#/alerts', { waitUntil: 'networkidle' });
      // Wait for any alert rows or container to appear
      await page.waitForTimeout(3000);
      const screenshot = await page.screenshot({ encoding: 'base64' });
      const html = await page.content();
      await page.close();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, screenshot, html }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
  })();
  return;
}
  // ----------------------------------------------- the board, without a login
  //
  // The assignment board served at an unguessable path, so the office can open
  // it on a phone with no account. It is the same page that is published as a
  // standalone file, and it reads yard-status.json next to itself -- which the
  // yard watch rewrites every few minutes -- so positions keep themselves
  // current with nothing to run.
  //
  // The link IS the credential. Only these two files answer under it, nothing
  // here reaches the database or the API, and the path never appears in a
  // referrer or an index. Treat it as a password: anyone holding it sees the
  // day's blocks and drivers. Rotate it by changing BOARD_PUBLIC_TOKEN.
  const boardToken = (process.env.BOARD_PUBLIC_TOKEN || "").trim();
  if (boardToken && url.pathname.startsWith("/board/")) {
    const rest = url.pathname.slice("/board/".length);
    const slash = rest.indexOf("/");
    const given = slash < 0 ? rest : rest.slice(0, slash);
    const tail = slash < 0 ? "" : rest.slice(slash + 1);

    // Constant-time, and only after the lengths match -- comparing buffers of
    // different lengths throws rather than returning false.
    const a = Buffer.from(given);
    const b = Buffer.from(boardToken);
    const okToken = a.length === b.length && timingSafeEqual(a, b);

    if (!okToken) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    // Without the trailing slash the page's own "yard-status.json" would
    // resolve one level too high, so send the browser to the real path.
    if (slash < 0) {
      res.writeHead(302, { location: `/board/${given}/` });
      res.end();
      return;
    }

    const files = {
      "": ["standalone/truck-board.html", "text/html; charset=utf-8"],
      "yard-status.json": ["standalone/yard-status.json", "application/json; charset=utf-8"],
    };
    const entry = files[tail];
    const onDisk = entry && join(root, entry[0]);
    if (!entry || !existsSync(onDisk)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end(tail === "yard-status.json"
        ? "No yard reading yet. The portal writes one a few minutes after it starts."
        : "Not found");
      return;
    }

    res.writeHead(200, {
      "content-type": entry[1],
      // Keep it out of search engines and shared caches, and stop the secret
      // path leaking to any site the page links to.
      "x-robots-tag": "noindex, nofollow",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    createReadStream(onDisk).pipe(res);
    return;
  }


  const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const safePath = normalize(requested).replace(/^(\.\.[/\\])+/g, "");
  const filePath = join(root, safePath);

  // Only the front end's own files leave this directory.
  //
  // This used to serve anything that existed under the project root, to anyone,
  // with no session: GET /.env returned the Geotab and Netradyne passwords,
  // /ndk-portal.db the whole database, and /localhost+2-key.pem the TLS private
  // key. Deny by default instead, and name what may go out.
  //
  //   - any dot-segment (".env", ".git/config") never goes out
  //   - only the extensions a browser actually asks this app for
  //   - .json is excluded outright: the front end fetches none of it over
  //     static, while push-subscriptions.json and package.json both sit here
  const SERVABLE = new Set([".html", ".css", ".js", ".webmanifest", ".png", ".jpg", ".jpeg", ".svg", ".ico"]);
  const segments = safePath.split(/[/\\]/).filter(Boolean);
  const hidden = segments.some((part) => part.startsWith("."));
  // Server-side code is .mjs and so is already out; this also keeps a stray
  // .js helper inside a source folder from going out with the front end.
  const inCode = segments.length > 1 && ["node_modules", "scripts", "netradyne", "data"].includes(segments[0]);

  if (hidden || inCode || !SERVABLE.has(extname(filePath).toLowerCase())
      || !filePath.startsWith(root) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  res.writeHead(200, { "content-type": mime[extname(filePath)] || "application/octet-stream" });
  createReadStream(filePath).pipe(res);

};

const server = useHttp
  ? createHttpServer(requestHandler)
  : createHttpsServer(httpsOptions, requestHandler);

server.listen(port, "0.0.0.0", () => {
  const scheme = useHttp ? "http" : "https";
  console.log(`NDK Dispatch Portal running at ${scheme}://localhost:${port}/ (${useHttp ? "HTTP mode" : "HTTPS mode"})`);
  console.log(`To access from your phone, connect to the same WiFi and use your computer's local IP address (e.g. ${scheme}://192.168.x.x:${port}/)`);
  if (!useHttp) {
    console.log(`NOTE: You will see a security warning in Chrome because this uses a self-signed certificate. Click "Advanced" then "Proceed to localhost" to continue.`);
  }
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    console.log("HOS Telegram alerts: enabled");
  } else {
    console.log("HOS Telegram alerts: disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env)");
  }

  // Local testing against a copy of the production database would otherwise
  // poll the REAL Geotab and Netradyne logins and send REAL Telegram messages:
  // a laptop left running is extra failed logins on accounts that have been
  // locked before. ENGINES_OFF=1 serves the pages and nothing else.
  if (process.env.ENGINES_OFF === '1') {
    console.log('ENGINES_OFF=1 — no HOS engine, yard watch, tour watch or Netradyne polling.');
    console.log('                 Pages and APIs work; nothing contacts a provider on a timer.');
  } else {
    // Per-account HOS alert engine (Geotab → push + Telegram, 60 & 30 min thresholds).
    startHosEngine();
    startYardWatch();

    // Per-account tour watch (off duty when scheduled; stopped outside a site).
    startTourWatch();
  }
});
if (process.env.ENGINES_OFF !== '1') startPolling();