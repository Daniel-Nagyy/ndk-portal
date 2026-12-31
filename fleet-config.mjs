// fleet-config.mjs — per-fleet settings that are not secrets.
//
// These used to be environment variables, which meant a yard rename was a
// Railway edit nobody could see in the history and nobody could review. They
// are in fleet-config.json instead: edited, committed and deployed like the
// rest of the code, with the reason for each change in the commit.
//
// Nothing secret goes in here. Credentials stay in the database, encrypted.
//
// A fleet is matched on its account id, its slug or its name, with case and
// punctuation ignored. The name is matched on CONTAINS, so "ezer" finds "Ezer
// Transport" without anyone having to look an account id up -- the same way
// the daily recap already recognises that account.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.FLEET_CONFIG_PATH || join(here, "fleet-config.json");

let cached = null;

export function loadFleetConfig({ reload = false } = {}) {
  if (cached && !reload) return cached;
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    cached = raw && typeof raw === "object" ? raw : {};
  } catch (error) {
    // A missing or broken file must not take the portal down with it: every
    // caller has a working default, so the fleet gets the old behaviour and a
    // line in the log rather than a dead page.
    if (error.code !== "ENOENT") {
      console.warn(`fleet-config.json could not be read (${error.message}); using defaults`);
    }
    cached = {};
  }
  return cached;
}

const flatten = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// The settings for one account, or an empty object. `account` may be the
// account row, or just its id -- an id alone still matches the id and slug
// keys, which is all most callers need.
export function fleetSettings(account, config = loadFleetConfig()) {
  const id = flatten(typeof account === "string" ? account : account?.id);
  const slug = flatten(typeof account === "string" ? "" : account?.slug);
  const name = flatten(typeof account === "string" ? "" : account?.name);
  if (!id && !slug && !name) return {};

  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith("_") || !value || typeof value !== "object") continue;
    const want = flatten(key);
    if (!want) continue;
    if (want === id || want === slug) return value;
    if (name && name.includes(want)) return value;
  }
  return {};
}

// The zones that are this fleet's yards, as "name" or "name=label" strings.
// An empty list means nothing is configured, and the caller falls back to
// recognising yards by name and zone type.
export function fleetYards(account, config = loadFleetConfig()) {
  const yards = fleetSettings(account, config).yards;
  if (!Array.isArray(yards)) return [];
  return yards.map((y) => String(y || "").trim()).filter(Boolean);
}

// Do this fleet's truck alerts go to the focus group as well as the main chat?
//
// Ezer says no, and means it: its focus group is for the Netradyne events a
// safety manager has to act on within the hour, and a truck swap buried among
// them devalues every other message in the group. They still go out -- the
// main notifications chat gets them either way.
export function truckAlertsToFocusGroup(account, config = loadFleetConfig()) {
  const value = fleetSettings(account, config).truckAlerts?.focusGroup;
  return value === undefined ? true : Boolean(value);
}
