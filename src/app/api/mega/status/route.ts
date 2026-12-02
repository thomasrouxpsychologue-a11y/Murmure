import { NextResponse } from "next/server";
import { requireIdentity } from "../../../../../cursor/identity";
import {
  CURSOR_SECRETS_URL,
  hasMegaCredentials,
  probeMegaLogin,
} from "../../../../lib/mega";
import { rateLimit } from "../../../../lib/openai";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;

  if (!rateLimit(`mega-status:${identity.sub}`, 12)) {
    return NextResponse.json(
      {
        configured: hasMegaCredentials(),
        megaConfigured: hasMegaCredentials(),
        megaReady: false,
        ready: false,
        code: "network",
        error: "Trop de vérifications MEGA. Réessayez dans une minute.",
        secretsUrl: CURSOR_SECRETS_URL,
      },
      { status: 429, headers: { "cache-control": "private, no-store" } },
    );
  }

  const probe = await probeMegaLogin();
  return NextResponse.json(
    {
      configured: probe.configured,
      megaConfigured: probe.configured,
      /** Honest: true only after a successful MEGA login, not merely env present. */
      megaReady: probe.ready,
      ready: probe.ready,
      code: probe.code,
      message: probe.message,
      error: probe.ready ? null : probe.message,
      emailHint: probe.emailHint ?? null,
      secretsUrl: CURSOR_SECRETS_URL,
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
