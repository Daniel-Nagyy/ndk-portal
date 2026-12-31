// test-yard-access.mjs — who may open the Yard page.
//
// Every account has the page. The allowlist lives on the server and the nav
// entry follows it, so the two cannot drift into a visible link that 403s, and
// a named list can still pull the page back to one carrier.
import assert from "node:assert/strict";

import { yardEnabledFor } from "./yard-access.mjs";

// The allowlist is passed in, so a case does not depend on process env order.
const load = (value) => (accountId) => yardEnabledFor(accountId, value);

{
  // The default, with nothing configured: every account.
  const can = load(null);
  assert.equal(can("triple-j"), true, "Triple J dispatch has the Yard page");
  assert.equal(can("mgi-transportation"), true, "and so does every other carrier");
  assert.equal(can("anything-at-all"), true);
  assert.equal(can(null), false, "a user with no account (superadmin) gets nothing");
  assert.equal(can(""), false);
}

{
  // Pulling it back to one carrier still works, which is what makes the
  // default safe to widen: a page that misbehaves for one fleet can be taken
  // away without a deploy.
  const can = load("triple-j");
  assert.equal(can("triple-j"), true);
  assert.equal(can("mgi-transportation"), false);
  assert.equal(can("triple-j-local"), false, "a look-alike account id is not Triple J");
}

{
  // An explicit list.
  const can = load("mgi-transportation");
  assert.equal(can("mgi-transportation"), true);
  assert.equal(can("triple-j"), false, "naming a list replaces the default, it does not add to it");
}

{
  const can = load("triple-j, mgi-transportation");
  assert.equal(can("triple-j"), true, "spaces around a comma are trimmed");
  assert.equal(can("mgi-transportation"), true);
}

{
  const can = load("*");
  assert.equal(can("triple-j"), true);
  assert.equal(can("anything-at-all"), true, "* is every account");
  assert.equal(can(null), false, "but still not a user without an account");
}

{
  const can = load("TRIPLE-J");
  assert.equal(can("triple-j"), true, "account ids match regardless of case");
}

console.log("test-yard-access.mjs — all passed");
