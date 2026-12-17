import { followLink } from "@/lib/review-links";
import { isPreviewBot } from "@/lib/review-requests";

/**
 * The public tracked link in a review request: records that it was opened, then goes to the business's Google review
 * page. Everyone goes to the same page. Only the time is saved, never the address or browser of whoever opened it.
 */
const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

async function answer(params: Promise<{ code: string }>, count: boolean) {
  const to = await followLink((await params).code, count);
  if (to) return new Response(null, { status: 302, headers: { ...HEADERS, Location: to } });
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link not available</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto 0;padding:0 24px;color:#171a22;line-height:1.5"><h1 style="font-size:1.5rem">This link no longer works</h1><p>Review links stop working after a while. Please ask the business for a new one, or find it on Google.</p></body></html>`,
    { status: 404, headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

export const GET = (req: Request, { params }: { params: Promise<{ code: string }> }) => answer(params, !isPreviewBot(req.headers.get("user-agent")));
/** Without this, Next.js would answer HEAD with GET, and a link checker would count as a click. */
export const HEAD = (_: Request, { params }: { params: Promise<{ code: string }> }) => answer(params, false);
