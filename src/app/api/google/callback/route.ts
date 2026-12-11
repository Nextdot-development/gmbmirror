import { NextRequest, NextResponse, after } from "next/server";
import { notifySecurity } from "@/lib/notify";
import { getUser } from "@/lib/session";
import { env } from "@/lib/env";
import { unsign } from "@/lib/crypto";
import { exchangeCode } from "@/lib/google";
import { autoLocation, locationFields, syncBusinessFromGoogle, withGoogle } from "@/lib/gbp";
import { GbpError, listAccounts, listLocations, type GbpAccount } from "@/lib/gbp-api";
import { db } from "@/lib/store";
import type { GoogleConnection } from "@/lib/types";

const PAGES = ["/app/google-profile", "/app/onboarding/connect", "/app/settings"];
/** A sign-in started before the Google page moved (its signed cookie names the old address). */
const MOVED: Record<string, string> = { "/app/google": "/app/google-profile" };

export async function GET(req: NextRequest) {
  // The page that started the sign-in, from the signed cookie (checked against a fixed list).
  const signed = (unsign(req.cookies.get("g_pkce")?.value ?? "") ?? "").split("|");
  const asked = MOVED[signed[3]] ?? signed[3];
  const page = PAGES.includes(asked) ? asked : "/app/google-profile";
  const back = (q: string) => {
    const res = NextResponse.redirect(new URL(`${page}?${q}`, env.appUrl()));
    res.cookies.delete("g_state");
    res.cookies.set("g_pkce", "", { path: "/api/google", maxAge: 0 });
    return res;
  };
  const user = await getUser();
  if (!user) return NextResponse.redirect(new URL("/login", env.appUrl()));

  const url = req.nextUrl;
  const googleError = url.searchParams.get("error");
  if (googleError) {
    // Google's own code (access_denied, admin_policy_enforced, ...), cut short: never anything else from the URL.
    console.warn(`[gbp] oauth callback error=${googleError.slice(0, 60)}${url.searchParams.get("error_subtype") ? ` subtype=${url.searchParams.get("error_subtype")!.slice(0, 60)}` : ""}`);
    return back("error=denied");
  }
  if (!env.googleConfigured()) return back("error=not_configured");
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code || state !== req.cookies.get("g_state")?.value) return back("error=state");
  // The verifier cookie is signed and names the user who started the sign-in.
  const [pkceState, pkceUser, verifier] = signed;
  if (pkceState !== state || pkceUser !== user.id || !verifier) return back("error=state");
  const { ids } = await db.getLocations(user.id);
  if (!ids.includes(signed[4])) return back("error=state");
  const scope = { userId: user.id, loc: signed[4] };

  let conn: GoogleConnection;
  try {
    const { conn: fresh } = await exchangeCode(code, verifier);
    const prev = await db.getGoogle(scope);
    // The chosen location is kept for now unless the emails show another Google account (only older connections have
    // one); below, it is dropped when the new account cannot see that location's Business Profile account.
    const keep = prev?.locationName && !(prev.email && fresh.email && prev.email !== fresh.email)
      ? { accountName: prev.accountName, locationName: prev.locationName, locationTitle: prev.locationTitle, locationAddress: prev.locationAddress, locationPlaceId: prev.locationPlaceId, lastSync: prev.lastSync, insights: prev.insights }
      : {};
    conn = { ...keep, ...fresh, connectedAt: new Date().toISOString() };
    await db.saveGoogle(scope, conn);
    const signedIn = conn.email;
    after(() => notifySecurity(user, "google_connected", signedIn ? `Google account: ${signedIn}.` : "").then(() => undefined, () => undefined));
  } catch (e) {
    const kind = e instanceof GbpError ? e.kind : "unexpected";
    console.warn(`[gbp] oauth callback refused: ${kind}${e instanceof GbpError && e.reason ? ` (${e.reason.slice(0, 80)})` : ""}`);
    return back(kind === "scope" ? "error=scope" : "error=exchange");
  }

  if (env.gbpApproved()) {
    try {
      // The Business Profile accounts name what is connected (the app no longer asks Google for the email).
      const accounts = await withGoogle(scope, conn, "locations", (t) => listAccounts(t));
      const accountLabel = labelFor(accounts);
      // A different Google user: the kept location belongs to an account this sign-in cannot see.
      const stranger = Boolean(conn.locationName && !accounts.some((a) => a.name === conn.accountName));
      // Choose the location straight away when there is only one, or one that is the listing chosen in Settings.
      const pick = conn.locationName && !stranger ? undefined
        : autoLocation((await withGoogle(scope, conn, "locations", (t) => listLocations(t, accounts))).locations, (await db.getBusiness(scope))?.placeId);
      const cleared = stranger ? { accountName: undefined, locationName: undefined, locationTitle: undefined, locationAddress: undefined, locationPlaceId: undefined, lastSync: undefined, insights: undefined } : {};
      let picked = false;
      await db.updateGoogle(scope, conn.connectedAt, (cur) => {
        picked = Boolean(pick);
        return { ...cur, ...cleared, ...(accountLabel ? { accountLabel } : {}), ...(pick ? locationFields(pick) : {}) };
      });
      if (picked) await syncBusinessFromGoogle(scope);
    } catch {
      /* the Google page shows the error and the location list */
    }
  }
  return back("connected=1");
}

/** The personal account's name when there is one (it is the owner's own name), otherwise the first account's. */
function labelFor(accounts: GbpAccount[]): string {
  return (accounts.find((a) => a.type === "PERSONAL") ?? accounts[0])?.accountName?.slice(0, 120) ?? "";
}
