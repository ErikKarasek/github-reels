import { run } from "./core.js";

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      run({ env, kv: env.DM })
        .then((s) => console.log(JSON.stringify(s)))
        .catch((e) => console.error(e.message)),
    );
  },

  // Health check only: when the last pass ran and what it did. No comments, names or tokens.
  async fetch(_req, env) {
    const state = JSON.parse((await env.DM.get("state")) || "{}");
    return Response.json({ ok: true, lastRun: state.lastRun || null });
  },
};
