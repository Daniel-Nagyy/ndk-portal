// Tenant separation on a SHARED Geotab database (amazon_mm_na).
//
// Triple J and MGI live in the same Geotab database; the only thing keeping
// one carrier's drivers off the other's HOS page is the login's driver-group
// scope. Every fallback here used to fail OPEN — scope unknown, scope matched
// nobody, or the availability call hiccupping all returned the whole database.
//
//   node test-tenant-scope.mjs
import { findLoginUser, scopeContext } from "./geotab.mjs";

let passed = 0;
const failures = [];
function ok(label, cond) {
  if (cond) { passed += 1; return; }
  failures.push(label);
}
function throws(label, fn, re) {
  try {
    fn();
    failures.push(`${label} (expected a refusal, got none)`);
  } catch (error) {
    if (!re || re.test(String(error.message))) passed += 1;
    else failures.push(`${label} (wrong message: ${error.message})`);
  }
}

const TRIPLEJ_GROUP = { id: "b100" };
const MGI_GROUP = { id: "b200" };

const triplejLogin = {
  id: "u1", name: "triplej@ndk.com", userName: "triplej@ndk.com",
  companyGroups: [TRIPLEJ_GROUP]
};
const triplejDriver = { id: "d1", firstName: "Jay", lastName: "Jay", isDriver: true, driverGroups: [TRIPLEJ_GROUP] };
const mgiDriver = { id: "d2", firstName: "Mel", lastName: "Gee", isDriver: true, driverGroups: [MGI_GROUP] };
const otherDspDriver = { id: "d3", firstName: "Jennifer", lastName: "Reeves", isDriver: true, driverGroups: [] };

const users = [triplejLogin, triplejDriver, mgiDriver, otherDspDriver];
const triplej = { database: "amazon_mm_na", username: "triplej@ndk.com" };

// --- the leak itself ---
const { inScope } = scopeContext(users, triplej);
ok("Triple J sees its own driver", inScope(triplejDriver) === true);
ok("Triple J does NOT see an MGI driver", inScope(mgiDriver) === false);
ok("a driver with no group is not on the page", inScope(otherDspDriver) === false);

// --- the login record must be findable however the username is stored ---
ok("login found by name",
  findLoginUser(users, { username: "triplej@ndk.com" })?.id === "u1");
ok("login found case-insensitively",
  findLoginUser(users, { username: "TripleJ@NDK.com" })?.id === "u1");
ok("login found with stray spaces",
  findLoginUser(users, { username: "  triplej@ndk.com " })?.id === "u1");
ok("login found by userName when name differs",
  findLoginUser([{ id: "u9", name: "Triple J Dispatch", userName: "tj@ndk.com" }],
    { username: "tj@ndk.com" })?.id === "u9");
ok("login found by email when name differs",
  findLoginUser([{ id: "u8", name: "Dispatch", email: "tj@ndk.com" }],
    { username: "tj@ndk.com" })?.id === "u8");
ok("an unrelated username finds nobody",
  findLoginUser(users, { username: "someone@else.com" }) === null);

// --- fail CLOSED, which is the whole point ---
throws("an unknown login on a shared database refuses rather than listing everyone",
  () => scopeContext(users, { database: "amazon_mm_na", username: "ghost@ndk.com" }),
  /refusing to list drivers/);

throws("a login with no company groups refuses too",
  () => scopeContext(
    [{ id: "u2", name: "scopeless@ndk.com", companyGroups: [] }],
    { database: "amazon_mm_na", username: "scopeless@ndk.com" }
  ),
  /refusing to list drivers/);

throws("a blank username refuses",
  () => scopeContext(users, { database: "amazon_mm_na", username: "" }),
  /refusing to list drivers/);

// The refusal has to say how to fix it, or it is just a mystery outage.
try {
  scopeContext(users, { database: "amazon_mm_na", username: "ghost@ndk.com" });
} catch (error) {
  ok("the refusal names the database", /amazon_mm_na/.test(error.message));
  ok("the refusal names the escape hatch", /GEOTAB_UNSCOPED_DATABASES/.test(error.message));
}

// --- the single-carrier escape hatch, opt-in only ---
process.env.GEOTAB_UNSCOPED_DATABASES = "solo_db";
const soloUsers = [{ id: "s1", name: "solo@ndk.com", companyGroups: [] }, triplejDriver, mgiDriver];
// Re-import with the env var set: the allowlist is read at module load.
const fresh = await import(`./geotab.mjs?allowlist=${Date.now()}`);
const solo = fresh.scopeContext(soloUsers, { database: "solo_db", username: "solo@ndk.com" });
ok("a declared single-carrier database lists everyone", solo.inScope(triplejDriver) && solo.inScope(mgiDriver));
ok("and it is marked as unscoped", solo.allowUnscoped === true);
throws("a database NOT on the allowlist still refuses",
  () => fresh.scopeContext(soloUsers, { database: "amazon_mm_na", username: "solo@ndk.com" }),
  /refusing to list drivers/);

console.log(`${passed} checks passed${failures.length ? `, ${failures.length} FAILED` : ""}`);
for (const f of failures) console.log(`  FAILED: ${f}`);
process.exit(failures.length ? 1 : 0);
