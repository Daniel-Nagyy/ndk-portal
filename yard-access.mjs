// yard-access.mjs — which accounts have the Yard page.
//
// Every account, after the rollout to Triple J held up. An account whose
// Geotab zones are not named as yards still gets the page; it says so on the
// page and names the zones Geotab returned, which is the thing that tells you
// what to put in YARD_ZONES.
//
// Narrow it with a comma-separated list of account ids:
//   YARD_ACCOUNTS=triple-j,mgi-transportation
//
// Naming a list REPLACES the default; it does not add to it. "*" is every
// account, which is what the default already is.
export function yardAccounts(raw = process.env.YARD_ACCOUNTS) {
  return String(raw ?? "*")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function yardEnabledFor(accountId, raw = process.env.YARD_ACCOUNTS) {
  if (!accountId) return false;          // superadmin has no account of its own
  const list = yardAccounts(raw);
  if (list.includes("*")) return true;
  return list.includes(String(accountId).toLowerCase());
}
