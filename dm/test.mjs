// node dm/test.mjs: runs the auto-reply against a fake Instagram and a fake KV.
import assert from "node:assert/strict";
import { captionKey, run, wantsRepo } from "./src/core.js";

const DAY = 86_400_000;
const now = Date.parse("2026-11-26T18:00:00Z");
const iso = (msAgo) => new Date(now - msAgo).toISOString();

function kv(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), m };
}

function fakeIg({ failDm = false, failComments = null } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body, auth: init.headers?.Authorization });
    const ok = (b) => ({ ok: true, json: async () => b });
    if (url.includes("refresh_access_token")) return ok({ access_token: "fresh", expires_in: 5e6 });
    if (url.includes("/me?")) return ok({ user_id: "17", username: "wisp.repa" });
    if (url.includes("/me/media")) return ok({ data: [
      { id: "m1", caption: "Vložíš odkaz a zhruba za 2 minuty máš klipy", timestamp: iso(DAY) },
      { id: "m2", caption: "Úplně jiný reel bez odkazu", timestamp: iso(DAY) },
      { id: "m3", caption: "Vložíš odkaz a zhruba za 2 minuty", timestamp: iso(9 * DAY) },
    ] });
    if (failComments && url.includes(`/${failComments}/comments`)) return { ok: false, json: async () => ({ error: { message: "rate limited" } }) };
    if (url.includes("/m1/comments")) return ok({ data: [
      { id: "c1", text: "REPO", timestamp: iso(3600e3), from: { id: "99", username: "petr" } },
      { id: "c2", text: "super video", timestamp: iso(3600e3), from: { id: "98", username: "jana" } },
      { id: "c3", text: "repo pls", timestamp: iso(3600e3), from: { id: "17", username: "wisp.repa" } },
      { id: "c4", text: "reposting this", timestamp: iso(3600e3), from: { id: "97", username: "x" } },
    ] });
    if (url.includes("/m2/comments")) return ok({ data: [{ id: "c5", text: "Repo!", timestamp: iso(60e3), from: { id: "96", username: "eva" } }] });
    if (url.endsWith("/17/messages")) return failDm ? { ok: false, json: async () => ({ error: { message: "nope" } }) } : ok({ recipient_id: "99", message_id: "x" });
    if (url.includes("/replies")) return ok({ id: "r" });
    throw new Error("unexpected " + url);
  };
  return { fetch, calls };
}

assert.ok(wantsRepo("REPO") && wantsRepo("repo pls") && wantsRepo("Repo!") && !wantsRepo("reposting") && !wantsRepo(""));
assert.equal(captionKey("Ahoj, já jsem Wisp.\n\nKaždý"), "ahojjajsemwispkazdy");

const links = { [captionKey("Vložíš odkaz a zhruba za 2 minuty máš klipy na reels")]: "https://github.com/iamajmeena/neonclipping" };

// 1. No token yet: does nothing.
assert.equal((await run({ env: {}, kv: kv(), fetch: fakeIg().fetch, now })).skipped, "no IG_TOKEN yet");

// 2. A REPO comment gets one DM with the right link; own, unrelated and unmapped ones do not.
const store = kv({ links: JSON.stringify(links) });
const ig = fakeIg();
let s = await run({ env: { IG_TOKEN: "seed" }, kv: store, fetch: ig.fetch, now });
assert.deepEqual(s.sent, ["petr"]);
assert.deepEqual(s.unmapped, ["m2"]);
const dms = ig.calls.filter((c) => c.url.endsWith("/messages"));
assert.equal(dms.length, 1);
assert.deepEqual(JSON.parse(dms[0].body).recipient, { comment_id: "c1" });
assert.match(JSON.parse(dms[0].body).message.text, /neonclipping/);
assert.ok(ig.calls.some((c) => c.url.includes("/c1/replies")));
assert.ok(!ig.calls.some((c) => c.url.includes("/m3/")), "media older than 7 days is skipped");
assert.equal(ig.calls[0].auth, "Bearer seed");

// 3. The next pass sends nothing again.
const ig2 = fakeIg();
s = await run({ env: { IG_TOKEN: "seed" }, kv: store, fetch: ig2.fetch, now: now + 600e3 });
assert.deepEqual(s.sent, []);

// 4. Eight days later the token gets refreshed and kept.
const ig3 = fakeIg();
await run({ env: { IG_TOKEN: "seed" }, kv: store, fetch: ig3.fetch, now: now + 8 * DAY });
assert.ok(ig3.calls.some((c) => c.url.includes("refresh_access_token")));
assert.equal(JSON.parse(store.m.get("token")).token, "fresh");
const ig4 = fakeIg();
await run({ env: { IG_TOKEN: "seed" }, kv: store, fetch: ig4.fetch, now: now + 8 * DAY + 600e3 });
assert.equal(ig4.calls[0].auth, "Bearer fresh", "the refreshed token wins over the same old secret");

// 5. A new secret replaces the stored token.
const ig5 = fakeIg();
await run({ env: { IG_TOKEN: "new-secret" }, kv: store, fetch: ig5.fetch, now: now + 9 * DAY });
assert.equal(ig5.calls[0].auth, "Bearer new-secret");

// 6. A failing DM is retried, then given up after three tries.
const store2 = kv({ links: JSON.stringify(links) });
for (let i = 0; i < 3; i++) await run({ env: { IG_TOKEN: "t" }, kv: store2, fetch: fakeIg({ failDm: true }).fetch, now: now + i * 600e3 });
const ig6 = fakeIg();
await run({ env: { IG_TOKEN: "t" }, kv: store2, fetch: ig6.fetch, now: now + 1800e3 });
assert.ok(!ig6.calls.some((c) => c.url.endsWith("/messages")));

// 7. A failing comments fetch after a DM went out still saves state, so nobody is DMed twice.
const store3 = kv({ links: JSON.stringify(links) });
const ig7 = fakeIg({ failComments: "m2" });
await assert.rejects(run({ env: { IG_TOKEN: "t" }, kv: store3, fetch: ig7.fetch, now }), /rate limited/);
assert.equal(ig7.calls.filter((c) => c.url.endsWith("/messages")).length, 1);
assert.ok(JSON.parse(store3.m.get("state")).done.c1, "the answered comment is remembered");
const ig8 = fakeIg();
s = await run({ env: { IG_TOKEN: "t" }, kv: store3, fetch: ig8.fetch, now: now + 600e3 });
assert.deepEqual(s.sent, []);
assert.ok(!ig8.calls.some((c) => c.url.endsWith("/messages")), "the retry does not DM c1 again");

console.log("dm: all checks passed");
