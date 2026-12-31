// Local testing entry point for the Yard page.
//
//   node scripts/dev-yard.mjs          fake positions from data/yard-fixture.json
//   node scripts/dev-yard.mjs --live   real positions, straight from Geotab
//
// Identical to `npm start` in every other way.
//
// --live makes the Yard page do a genuine Geotab position fetch for whichever
// account you are looking at, through the same shared cache the assignment
// board uses: one request per account, 90s TTL, no retries. A wrong password
// still costs a real failed login against a real Geotab account, so only run
// it when `node scripts/provider-creds.mjs status` shows that account's Geotab
// as configured and not blocked.
const live = process.argv.includes("--live");
if (!live) {
  // yard-cache.mjs ignores the fixture when NODE_ENV=production.
  process.env.YARD_FIXTURE = process.env.YARD_FIXTURE || "./data/yard-fixture.json";
}
// The local database is a copy of production, credentials included. Without
// this a local run polls the real Geotab and Netradyne logins on a timer and
// can send real Telegram messages. It does not stop the Yard page's own
// on-demand fetch, which is what --live is for.
process.env.ENGINES_OFF = process.env.ENGINES_OFF || "1";
console.log(live
  ? "Yard positions: LIVE Geotab (on demand, no alert engines)"
  : `Yard positions: fixture ${process.env.YARD_FIXTURE}`);
await import("../server.mjs");
