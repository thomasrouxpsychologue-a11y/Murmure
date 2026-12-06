/**
 * Smoke: private-app authorize URL helpers + live gate shapes (no cookies).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

function authorizeUrlForMobile(raw) {
  const u = new URL(raw, "https://cursor.com");
  assert.equal(u.hostname, "cursor.com");
  assert.ok(u.pathname.includes("/api/apps-gate/authorize"));
  u.searchParams.set("return_to", "/mobile");
  if (!u.searchParams.get("login")) u.searchParams.set("login", "grok");
  if (!u.searchParams.get("apex")) u.searchParams.set("apex", "apps.grok.bot");
  if (!u.searchParams.get("slug")) u.searchParams.set("slug", "interlocuteurs");
  return u.toString();
}

function extractAuthorizeUrlFromHtml(html) {
  const href =
    html.match(
      /href=["'](https:\/\/cursor\.com\/api\/apps-gate\/authorize[^"']+)["']/i,
    )?.[1] ||
    html.match(
      /(https:\/\/cursor\.com\/api\/apps-gate\/authorize\?[^"'<\s]+)/i,
    )?.[1];
  if (!href) return null;
  return authorizeUrlForMobile(href.replace(/&amp;/g, "&"));
}

const fromStatus = authorizeUrlForMobile(
  "https://cursor.com/api/apps-gate/authorize?login=grok&apex=apps.grok.bot&slug=interlocuteurs&return_to=%2Fapi%2Fstatus",
);
assert.match(fromStatus, /return_to=%2Fmobile/);
assert.doesNotMatch(fromStatus, /return_to=%2Fapi%2Fstatus/);

const html = `<!doctype html><a href="https://cursor.com/api/apps-gate/authorize?login=grok&amp;apex=apps.grok.bot&amp;slug=interlocuteurs&amp;return_to=%2Fapi%2Fstatus">Open this app</a>`;
const extracted = extractAuthorizeUrlFromHtml(html);
assert.ok(extracted);
assert.match(extracted, /return_to=%2Fmobile/);

const curl = spawnSync(
  "curl",
  [
    "-sS",
    "-o",
    "/tmp/smoke-status-gate.txt",
    "-w",
    "%{http_code} %{content_type}",
    "-H",
    "Accept: application/json",
    "-H",
    "Sec-Fetch-Mode: cors",
    "https://interlocuteurs.apps.grok.bot/api/status",
  ],
  { encoding: "utf8" },
);
assert.equal(curl.status, 0, curl.stderr);
const [code, ct] = curl.stdout.trim().split(/\s+/, 2);
assert.ok(
  code === "302" || (code === "200" && /html/i.test(ct || "")),
  `unexpected status gate: ${curl.stdout}`,
);

const curlPost = spawnSync(
  "curl",
  [
    "-sS",
    "-o",
    "/tmp/smoke-diarize-gate.txt",
    "-w",
    "%{http_code} %{content_type}",
    "-X",
    "POST",
    "-H",
    "Accept: application/json",
    "-F",
    "title=smoke",
    "https://interlocuteurs.apps.grok.bot/api/diarize-audio",
  ],
  { encoding: "utf8" },
);
assert.equal(curlPost.status, 0, curlPost.stderr);
assert.match(curlPost.stdout, /^401\b/);
const postBody = readFileSync("/tmp/smoke-diarize-gate.txt", "utf8");
assert.match(postBody, /sign_in_required|unauthorized/i);

console.log("ok authorize return_to rewrite → /mobile");
console.log("ok extract authorize from gate HTML");
console.log(`ok live GET /api/status unauth → ${curl.stdout.trim()}`);
console.log(`ok live POST /api/diarize-audio unauth → ${curlPost.stdout.trim()}`);
console.log("All smoke-session-auth checks passed.");
