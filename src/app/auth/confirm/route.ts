import { NextRequest, NextResponse, after } from "next/server";
import { completeEmailLink, RESET_PENDING, safeNext } from "@/lib/session";
import { env } from "@/lib/env";
import { notifyWelcome } from "@/lib/notify";

/**
 * Where links in Supabase emails land (sign-up confirmation, password reset). It verifies the link, which signs the
 * person in (httpOnly session cookies), then sends them on: to onboarding after confirming, to /reset-password after
 * a reset link. A failed or expired link goes to the login page with a message.
 * After a sign-up confirmation, the welcome email is sent once per account, after the response.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  // A link without its type (Supabase's default link that fell back to the home page) is a password reset when this
  // browser asked for one in the last hour; the link itself is still verified by Supabase below.
  const resetAsked = req.cookies.get(RESET_PENDING)?.value === "1";
  const type = q.get("type") ?? (resetAsked && q.get("code") ? "recovery" : null);
  const recovery = type === "recovery";
  const next = recovery ? "/reset-password" : safeNext(q.get("next"), "/app");
  const user = await completeEmailLink({ tokenHash: q.get("token_hash"), type, code: q.get("code") });
  if (user && !recovery && user.email) after(() => notifyWelcome(user).then(() => undefined, () => undefined));
  const res = NextResponse.redirect(new URL(user ? next : `/login?link=expired${recovery ? "&for=reset" : ""}`, env.appUrl()));
  if (user && recovery) res.cookies.set(RESET_PENDING, "", { path: "/auth", maxAge: 0 });
  return res;
}
