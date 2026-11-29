// Run with:  node test-public-board.mjs
//
// What this server hands out to someone with no session at all.
//
// Two things are checked, and the first matters more than the feature it was
// written for. The static handler used to serve any file under the project
// root to anyone: /.env returned the Geotab and Netradyne passwords,
// /ndk-portal.db the whole database, /localhost+2-key.pem the TLS private key.
// A board on a public link means this server faces the internet, so every one
// of those has to come back 404 -- and keep coming back 404.
//
// The second is the board link itself: right token, right two files, nothing
// else, and a wrong token indistinguishable from a path that does not exist.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const dbFile = path.join(os.tmpdir(), `ndk-board-${process.pid}.sqlite`);
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failed++; };
const eq = (label, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${good ? "PASS" : "FAIL"}  ${label}${good ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!good) failed++;
};

const TOKEN = "test-token-not-a-real-one-0123456789";
const PORT = 4600 + (process.pid % 300);

// No accounts in this database, so no Geotab poll ever starts.
const child = spawn(process.execPath, ["server.mjs"], {
  env: {
    ...process.env, PORT: String(PORT), DB_PATH: dbFile, NODE_ENV: "test",
    USE_HTTP: "1", BOARD_PUBLIC_TOKEN: TOKEN, YARD_SNAPSHOT_MS: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d; });
child.stderr.on("data", (d) => { serverLog += d; });

const base = `http://127.0.0.1:${PORT}`;
const get = async (p, opts = {}) => {
  const res = await fetch(base + p, { redirect: "manual", ...opts });
  return { status: res.status, body: await res.text(), headers: res.headers };
};

const ready = async () => {
  for (let i = 0; i < 80; i += 1) {
    try { await fetch(`${base}/index.html`); return true; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  return false;
};

const finish = () => {
  child.kill();
  // Windows keeps the handle open for a moment after the child dies, and a
  // leftover temp file is not worth failing a passing run over.
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* the OS will get to it */ }
  }
  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
};

if (!await ready()) {
  console.error("server never came up\n" + serverLog);
  process.exit(1);
}

console.log("--- the front end still works");
{
  eq("the app loads", (await get("/")).status, 200);
  eq("so does its script", (await get("/app.js")).status, 200);
  eq("and its stylesheet", (await get("/styles.css")).status, 200);
  eq("and the manifest", (await get("/manifest.webmanifest")).status, 200);
  eq("and the icon", (await get("/ndk.png")).status, 200);
}

console.log("\n--- nothing else leaves the directory");
{
  for (const secret of [
    "/.env", "/.env.example", "/.gitignore", "/.git/config",
    "/ndk-portal.db", "/push-subscriptions.json", "/package.json",
    "/server.mjs", "/db.mjs", "/geotab.mjs", "/yard-cache.mjs",
    "/localhost+2-key.pem", "/localhost+2.pem",
    "/scripts/provider-creds.mjs", "/data/anything.json",
  ]) {
    const r = await get(secret);
    ok(`${secret} is not served`, r.status === 404);
  }
  // ...and not through a traversal or an encoded dot either.
  for (const dodge of ["/static/../.env", "/%2Eenv", "/./.env", "/foo/../../.env"]) {
    const r = await get(dodge);
    ok(`${dodge} is not served`, r.status === 404);
  }
  // The credentials must not appear in any of those bodies.
  const env = await get("/.env");
  ok("no credential text came back", !/GEOTAB|PASSWORD|TOKEN=/i.test(env.body));
}

console.log("\n--- the board link");
{
  const redirect = await get(`/board/${TOKEN}`);
  eq("the bare link redirects to the trailing slash", redirect.status, 302);
  eq("...to the right place", redirect.headers.get("location"), `/board/${TOKEN}/`);

  const page = await get(`/board/${TOKEN}/`);
  eq("the board is served", page.status, 200);
  ok("it really is the board", page.body.includes("Truck Assignment"));
  ok("as html", (page.headers.get("content-type") || "").includes("text/html"));
  ok("search engines are told to stay out", (page.headers.get("x-robots-tag") || "").includes("noindex"));
  ok("the secret path is not leaked in a referrer", page.headers.get("referrer-policy") === "no-referrer");
  ok("and it is not cached by anything in between", (page.headers.get("cache-control") || "").includes("no-store"));

  // No reading written yet in this test, so the page must be told so plainly.
  const yard = await get(`/board/${TOKEN}/yard-status.json`);
  ok("a missing yard reading is a plain 404", yard.status === 404 && /yard reading/i.test(yard.body));
}

console.log("\n--- a wrong link gives nothing away");
{
  for (const bad of [
    "/board/", "/board/wrong", `/board/${TOKEN}x`, `/board/${TOKEN.slice(0, -1)}`,
    `/board/${TOKEN.toUpperCase()}/`,
  ]) {
    eq(`${bad} is 404`, (await get(bad)).status, 404);
  }
  // Nothing else is reachable under a valid token either.
  for (const extra of ["index.html", "truck-board.tpl.html", "../../.env", "build.mjs"]) {
    const r = await get(`/board/${TOKEN}/${extra}`);
    ok(`/board/<token>/${extra} is not served`, r.status === 404);
  }
  // The link alone must not reach the API.
  const api = await get(`/board/${TOKEN}/api/truck-assign/board`);
  ok("the link does not reach the API", api.status === 404);
  const direct = await get("/api/truck-assign/board");
  eq("and the API still demands a session", direct.status, 401);
}

finish();
