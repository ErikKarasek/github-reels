#!/usr/bin/env node
// Tells the REPO auto-reply (dm/) which repo belongs to which reel. Each rendered reel has a
// caption.txt next to its mp4 and a spec JSON with the repo; the Worker recognises a post by
// the start of its caption, so this uploads caption key → repo URL to the Worker's KV.
//
//   npm run links            upload
//   npm run links -- --dry   only print the table
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { captionKey } from "../dm/src/core.js";

function* captions(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* captions(p);
    else if (name === "caption.txt") yield p;
  }
}

// out/<date>/reels/<slug>/caption.txt ↔ out/<date>/reels/<slug>.json, intro ↔ reels/intro.json
function specFor(captionFile) {
  const dir = dirname(captionFile);
  return [`${dir}.json`, join("reels", `${basename(dir)}.json`)].find(existsSync);
}

const links = {};
for (const file of existsSync("out") ? captions("out") : []) {
  const spec = specFor(file);
  if (!spec) continue;
  const { repo } = JSON.parse(readFileSync(spec, "utf8"));
  const key = captionKey(readFileSync(file, "utf8"));
  if (repo && key) links[key] = `https://github.com/${repo}`;
}

for (const [key, url] of Object.entries(links)) console.log(`${key.slice(0, 30).padEnd(30)}  ${url}`);
if (process.argv.includes("--dry")) process.exit(0);

execFileSync("npx", ["wrangler", "kv", "key", "put", "links", JSON.stringify(links), "--binding", "DM", "--remote", "--config", "dm/wrangler.toml"], { stdio: "inherit" });
console.log(`\n${Object.keys(links).length} reels linked.`);
