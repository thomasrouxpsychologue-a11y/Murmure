/**
 * Smoke: live private-app gate shapes (no cookies) and the sign-in entry.
 */
import assert from "node:assert/strict";

const base = "https://interlocuteurs.apps.grok.bot";

const status = await fetch(`${base}/api/status`, {
  redirect: "manual",
  headers: { Accept: "application/json", "Sec-Fetch-Mode": "cors" },
});
assert.ok(
  status.status === 302 || (status.status === 200 && /html/i.test(status.headers.get("content-type") || "")),
  `unexpected status gate: ${status.status}`,
);

const form = new FormData();
form.append("title", "smoke");
const post = await fetch(`${base}/api/diarize-audio`, { method: "POST", body: form, redirect: "manual" });
assert.equal(post.status, 401);
assert.match(await post.text(), /sign_in_required|unauthorized/i);

const signIn = await fetch(`${base}/__cursor/sign-in?return_to=%2Fmobile`, { redirect: "manual" });
assert.equal(signIn.status, 302);
assert.match(signIn.headers.get("location") || "", /apps-gate\/authorize/);

console.log(`ok live gate: status ${status.status}, POST 401, sign-in entry 302`);
