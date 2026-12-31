// yard-access.mjs — which accounts have the Yard page.
//
// Rolled out to Triple J dispatch first, so that is the default rather than
// every account: a fleet whose Geotab zones are not named yet would otherwise
// get a page that only ever says "no yard zones looked like a yard".
//
// Widen it with a comma-separated list of account ids, or "*" for everyone:
//   YARD_ACCOUNTS=triple-j,mgi-transportation
//
// Naming a list REPLACES the default; it does not add to it.
export function yardAccounts(raw = process.env.YARD_ACCOUNTS) {
  return String(raw ?? "triple-j")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function yardEnabledFor(accountId, raw = process.env.YARD_ACCOUNTS) {
  if (!accountId) return false;          // superadmin has no account of its own
  const list = yardAccounts(raw);
  if (list.includes("*")) return true;
  return list.includes(String(accountId).toLowerCase());
}
