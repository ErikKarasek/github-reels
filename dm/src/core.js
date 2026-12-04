// The REPO auto-reply. Every few minutes it reads the comments under the account's recent
// reels and answers each "REPO" with a private reply (a DM) carrying that reel's repo link.
//
// Polling instead of webhooks on purpose: Instagram only sends comment webhooks to apps that
// passed App Review with Advanced Access and business verification. Reading comments on your
// own account works with Standard Access, so an unreviewed app in development mode is enough.

export const API = "https://graph.instagram.com/v27.0";

const WINDOW_DAYS = 7; // Instagram allows a private reply only within 7 days of the comment
const REFRESH_AFTER_DAYS = 7; // long-lived tokens last 60 days; refresh well before that
const DAY = 86_400_000;

// Czech copy, it is what the commenter reads.
export const dmText = (url) => `Ahoj, díky! Tady je odkaz: ${url}\nKdyby tě zajímalo něco konkrétního, napiš a podívám se na to.`;
export const publicReply = "Poslal jsem ti to do zpráv";

export const wantsRepo = (text = "") => /(^|[^a-z0-9])repo([^a-z0-9]|$)/i.test(text);

/**
 * The key that ties an Instagram post to a reel: the first 60 letters and digits of the
 * caption, lowercase. Pasting the caption by hand changes spacing and line breaks, rarely
 * the opening words. The `links` script on the Mac computes the same key.
 */
export function captionKey(caption = "") {
  return caption
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 60);
}

/** The repo for a post. Exact key first, then a shared start of at least 25 characters. */
export function linkFor(links, caption) {
  const key = captionKey(caption);
  if (links[key]) return links[key];
  if (key.length < 25) return null;
  const hit = Object.keys(links).find((k) => k.length >= 25 && (k.startsWith(key) || key.startsWith(k)));
  return hit ? links[hit] : null;
}

async function api(fetch, path, token, init = {}) {
  const url = path.startsWith("http") ? path : `${API}${path}`;
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path.split("?")[0]}: ${body.error?.message || res.status}`);
  return body;
}

/** The token to use: a newer secret wins over the stored one, and old ones get refreshed. */
async function token({ env, kv, fetch, now }) {
  const stored = JSON.parse((await kv.get("token")) || "null");
  let current = stored;
  if (env.IG_TOKEN && stored?.seed !== (await hash(env.IG_TOKEN))) {
    current = { token: env.IG_TOKEN, refreshedAt: now, seed: await hash(env.IG_TOKEN) };
  }
  if (!current) return null;
  if (now - current.refreshedAt > REFRESH_AFTER_DAYS * DAY) {
    const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(current.token)}`);
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.access_token) current = { ...current, token: body.access_token, refreshedAt: now };
  }
  if (JSON.stringify(current) !== JSON.stringify(stored)) await kv.put("token", JSON.stringify(current));
  return current.token;
}

async function hash(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * One pass. Returns a summary for the log. `state.done` remembers answered comments so a
 * comment never gets two DMs, and is pruned once the 7-day window has passed.
 */
export async function run({ env, kv, fetch = globalThis.fetch, now = Date.now() }) {
  const summary = { sent: [], unmapped: [], errors: [] };
  const tok = await token({ env, kv, fetch, now });
  if (!tok) return { ...summary, skipped: "no IG_TOKEN yet" };

  const links = JSON.parse((await kv.get("links")) || "{}");
  const state = JSON.parse((await kv.get("state")) || '{"done":{}}');
  const before = JSON.stringify(state);

  const me = await api(fetch, "/me?fields=user_id,username", tok);
  const media = await api(fetch, "/me/media?fields=id,caption,timestamp&limit=15", tok);
  const recent = (media.data || []).filter((m) => now - Date.parse(m.timestamp) < WINDOW_DAYS * DAY);

  // A failed call after DMs went out must not lose `state`, or the next pass DMs the same people again.
  try {
    for (const m of recent) {
      const url = linkFor(links, m.caption);
      const comments = await api(fetch, `/${m.id}/comments?fields=id,text,timestamp,from&limit=50`, tok);
      for (const c of comments.data || []) {
        if (state.done[c.id] || !wantsRepo(c.text)) continue;
        if (c.from?.username === me.username || c.from?.id === me.user_id) continue;
        if (now - Date.parse(c.timestamp) > WINDOW_DAYS * DAY) continue;
        if (!url) { summary.unmapped.push(m.id); continue; } // retried on the next pass, once the link is synced
        try {
          await api(fetch, `/${me.user_id}/messages`, tok, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recipient: { comment_id: c.id }, message: { text: dmText(url) } }),
          });
          state.done[c.id] = now;
          summary.sent.push(c.from?.username || c.id);
          // The public answer is a nice-to-have, the DM already went out.
          await api(fetch, `/${c.id}/replies?message=${encodeURIComponent(publicReply)}`, tok, { method: "POST" }).catch((e) => summary.errors.push(e.message));
        } catch (e) {
          const tries = (state.failed?.[c.id] || 0) + 1;
          state.failed = { ...state.failed, [c.id]: tries };
          if (tries >= 3) state.done[c.id] = now; // give up, Erik answers by hand
          summary.errors.push(e.message);
        }
      }
    }
  } finally {
    for (const [id, at] of Object.entries(state.done)) if (now - at > (WINDOW_DAYS + 1) * DAY) { delete state.done[id]; delete state.failed?.[id]; }
    state.lastRun = { at: new Date(now).toISOString(), sent: summary.sent.length, unmapped: [...new Set(summary.unmapped)].length, errors: summary.errors.length };
    if (JSON.stringify(state) !== before) await kv.put("state", JSON.stringify(state));
  }
  return summary;
}
