import { getUser } from "@/lib/session";
import { db } from "@/lib/store";
import { competitorNames } from "@/lib/competitor-names";

const reply = (status: number, body: object, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/**
 * POST { scanId }: names of the competitors saved with one of the signed-in user's own scans. The browser sends only the
 * scan's id; the place IDs come from the saved scan, so this cannot be used to look up other places. Never runs a scan.
 */
export async function POST(req: Request) {
  const user = await getUser();
  if (!user) return reply(401, { error: "Your session has ended. Log in again." });
  const body = (await req.json().catch(() => null)) as { scanId?: unknown } | null;
  if (typeof body?.scanId !== "string" || !body.scanId || body.scanId.length > 100) return reply(400, { error: "Which scan? Reload the page." });
  const { active } = await db.getLocations(user.id);
  const scan = (await db.getPlaces({ userId: user.id, loc: active })).scans.find((s) => s.id === body.scanId);
  if (!scan?.leaders?.length) return reply(404, { error: "That scan is no longer available. Reload the page." });

  const { retryAfterSec, ...r } = await competitorNames(user.id, scan.leaders.map((l) => l.id));
  // Names that did load are sent with any error, so the page can show both.
  const status = !r.error ? 200 : r.reason === "app_limit" ? 429 : r.reason === "google_quota" || r.reason === "busy" ? 503 : 502;
  return reply(Object.keys(r.names).length ? 200 : status, r, retryAfterSec ? { "retry-after": String(retryAfterSec) } : {});
}
