// The SPA's script files in the order public/index.html loads them, read from
// the page itself so a new screen script never has to be listed in the tests.

import fs from "node:fs";

const html = fs.readFileSync(new URL("../../../public/index.html", import.meta.url), "utf8");

export const SCRIPTS: string[] = [...html.matchAll(/<script\b[^>]*\bsrc="\/([^"]+)"/g)].map((m) => m[1]);
