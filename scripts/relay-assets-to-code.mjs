// Turn a pasted Relay "Assets" page into the ASSETS array that
// scripts/seed-trucks-triple-j.mjs holds, so refreshing the fleet is a paste
// and a diff rather than 52 hand-edited lines.
//
//   node scripts/relay-assets-to-code.mjs assets.txt
//
// Writes NOTHING to the database -- print the block, check the diff, paste it
// into the seeder, then run that on Railway. Keeping one writer matters: the
// seeder gives each row the stable id tj-<assetId>, and a second importer with
// its own id scheme would insert a duplicate row per truck, which the yard
// lookup resolves to the WORST status.
//
// Paste every page of the table into one file.
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node scripts/relay-assets-to-code.mjs <file.txt>");
  process.exit(1);
}

export function parseRelayAssets(text) {
  const rows = [];
  const problems = [];
  const chunks = String(text).split(/^\[([^\]\n]+)\]\([^)]*\)/m);
  for (let i = 1; i < chunks.length; i += 2) {
    const assetId = chunks[i].trim();
    const lines = (chunks[i + 1] || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const dataLine = lines.find((l) => l.includes("\t"));
    if (!dataLine) { problems.push(`${assetId}: no data row`); continue; }
    const before = lines.slice(0, lines.indexOf(dataLine));
    const after = lines.slice(lines.indexOf(dataLine) + 1);
    const [fuel, owner, license, vin] = dataLine.split("\t").map((c) => c.trim());
    if (before.length < 4) { problems.push(`${assetId}: expected type/ownership/make/body`); continue; }
    rows.push({
      assetId,
      type: before[0], ownership: before[1], make: before[2], body: before[3],
      fuel, owner, license, vin,
      status: after[0] || "",
    });
  }
  return { rows, problems };
}

const { rows, problems } = parseRelayAssets(readFileSync(file, "utf8"));
for (const p of problems) console.error(`  ! ${p}`);

const seen = new Set();
for (const r of rows) {
  if (seen.has(r.assetId)) { console.error(`Duplicate asset "${r.assetId}" — fix the paste.`); process.exit(1); }
  seen.add(r.assetId);
  if (!/^[A-HJ-NPR-Z0-9]{17}$/i.test(r.vin)) console.error(`  ! ${r.assetId}: VIN does not look like a VIN ("${r.vin}")`);
}

const q = (v) => JSON.stringify(v ?? "");
const pad = (k) => Math.max(...rows.map((r) => q(r[k]).length));
const widths = Object.fromEntries(
  ["assetId", "ownership", "make", "body", "fuel", "owner", "status"].map((k) => [k, pad(k)])
);
const cell = (r, k) => `${k}: ${q(r[k]).padEnd(widths[k] ?? 0)}`;

console.log("const ASSETS = [");
for (const r of rows) {
  console.log("  { " + [
    cell(r, "assetId"), `type: ${q(r.type)}`, cell(r, "ownership"), cell(r, "make"),
    cell(r, "body"), cell(r, "fuel"), cell(r, "owner"),
    `license: ${q(r.license)}`, `vin: ${q(r.vin)}`, cell(r, "status"), 'note: ""',
  ].join(", ") + " },");
}
console.log("];");
console.error(`\n${rows.length} asset(s). Statuses: ${JSON.stringify(
  rows.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {})
)}`);
