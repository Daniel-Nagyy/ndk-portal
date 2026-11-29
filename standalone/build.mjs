// standalone/build.mjs — generate the standalone truck board.
//
// The board exists twice: inside the portal, and as one self-contained HTML
// page the office can open from a link without logging in. Only the UI differs.
// The engine must not: a page that read the same CSV differently from the
// portal would be worse than no page at all. So this script inlines
// truck-assign.mjs and the CSV parser verbatim rather than letting anyone keep
// a second copy by hand.
//
//   node standalone/build.mjs
//
// Writes standalone/truck-board.html from standalone/truck-board.tpl.html.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
// Newlines are normalized on the way in: the checkout is CRLF on Windows, and
// every search below is written against "\n".
const read = (name) => readFileSync(join(root, name), "utf8").replace(/\r\n/g, "\n");

// Module syntax out, nothing else touched. `export ` only ever starts a line in
// these two files, and the sole import is the one truck-assign.mjs makes of the
// parser, which is inlined right above it.
const strip = (source) => source
  .replace(/^import[^\n]*\n/gm, "")
  .replace(/^export (?=const|function|class|let|var)/gm, "");

// parseCsv is all the board needs from the import module; the rest of that file
// builds driver_shifts rows, which this page has no use for.
const csv = read("trips-import.mjs");
const start = csv.indexOf("export function parseCsv");
const end = csv.indexOf("\n}\n", start) + 3;
if (start < 0 || end < 3) throw new Error("parseCsv not found in trips-import.mjs");

const engine = [
  "// ---- from trips-import.mjs",
  strip(csv.slice(start, end)),
  "// ---- from truck-assign.mjs",
  strip(read("truck-assign.mjs")),
].join("\n");

const template = read("standalone/truck-board.tpl.html");
if (!template.includes("/* __ENGINE__ */")) throw new Error("template is missing the /* __ENGINE__ */ marker");
const html = template.replace("/* __ENGINE__ */", engine);

// Anything left would be a module keyword the browser would choke on.
for (const bad of [/^import /m, /^export /m]) {
  if (bad.test(html)) throw new Error(`module syntax survived the strip: ${bad}`);
}

writeFileSync(join(root, "standalone/truck-board.html"), html);
console.log(`standalone/truck-board.html — ${(html.length / 1024).toFixed(0)}KB, engine ${(engine.length / 1024).toFixed(0)}KB`);
