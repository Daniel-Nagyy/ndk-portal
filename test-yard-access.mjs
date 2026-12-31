// test-yard-access.mjs — who may open the Yard page.
//
// The page is rolled out to Triple J dispatch first. The allowlist lives on
// the server and the nav entry follows it, so the two cannot drift into a
// visible link that 403s.
import assert from "node:assert/strict";

import { yardEnabledFor } from "./yard-access.mjs";

// The allowlist is passed in, so a case does not depend on process env order.
const load = (value) => (accountId) => yardEnabledFor(accountId, value);

{
  // The default, with nothing configured: Triple J only.
  const can = load(null);
  assert.equal(can("triple-j"), true, "Triple J dispatch has the Yard page");
  assert.equal(can("mgi-transportation"), false, "another carrier does not, by default");
  assert.equal(can("triple-j-local"), false, "a look-alike account id is not Triple J");
  assert.equal(can(null), false, "a user with no account (superadmin) gets nothing");
  assert.equal(can(""), false);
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
