"use server";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { deleteLogin, getUser, logIn, logOut, requestPasswordReset, requireUser, requireVerifiedUser, resendConfirmation, setNewPassword, signUp } from "@/lib/session";
import { notifyAccountDeleted, notifyReport, notifySecurity, savePrefs, sendSupportMessage } from "@/lib/notify";
import { emailConfigured } from "@/lib/email";
import { requireScope } from "@/lib/ctx";
import { db, type Scope } from "@/lib/store";
import { aiGrowthRecommendations, draftActionContent, draftPost, draftPostVariants, draftReply, explainInsights, METHODOLOGY, planKeywords, readScan, suggestKeywords, runVisibility, visibilityFixes, type ReplyVariant } from "@/lib/ai";
import { classifyReview, defaultAutomation, replyIssues } from "@/lib/review-safety";
import { logAutomation } from "@/lib/job-handlers";
import { buildMonthlyReport, savedReports } from "@/lib/reports";
import { loadGrowth } from "@/lib/growth-server";
import { medicalWarnings } from "@/lib/medical";
import { revokeGoogle, sameGrant } from "@/lib/google";
import { directorySource, discoverLocations, fetchLocations, findReview, live, locationFields, refreshDirectory, refreshInsights, syncBusinessFromGoogle, withGoogle } from "@/lib/gbp";
import { REPLY_MAX_BYTES, updateReply } from "@/lib/gbp-api";
import { publishPost, scheduleKey, schedulePrefix } from "@/lib/post-publish";
import { cancelJobs, cancelLocationJobs, cancelMatching, enqueue } from "@/lib/jobs";
import { env } from "@/lib/env";
import { BRAND } from "@/lib/brand";
const BRAND_EMAIL = BRAND.email;
import { clearShared, clientIp, keywordLimit, LIMITS, peekShared, placesBudget, quotaLeft, refundShared, takeShared, waitMessage } from "@/lib/ratelimit";
import { recognisedDevice, rememberDevice } from "@/lib/device";
import { AUDIT_ITEMS, CATEGORIES, categoryInfo, CHATGPT_PREPARE } from "@/lib/business";
import { defaultCategory, forgetGoogleValues } from "@/lib/business-sync";
import type { GbpLocation } from "@/lib/gbp-api";
import type { Business, GoogleConnection, GoogleVerdict, GridLeader, PostDraft, ReplyDraft, ReplyHistoryEntry } from "@/lib/types";
import { historyFor } from "@/lib/listing-history";
import { recordAudit, recordComparison, recordOwnCentre, recordPlan, recordReading, relabelHistory } from "@/lib/places-history";
import { runVisibilityScan } from "@/lib/visibility-scan";
import { dashboardReturn } from "@/lib/return-to";
import { findPlaces, isNotFound, keywordRanks, placeSummary, profileAudit, validPlaceId, type AuditItem, type KeywordView, type PlaceSummary } from "@/lib/places";
import { conclusive, GRID_SIZE, parsePoint, previousOf } from "@/lib/grid";
import { scanFacts } from "@/lib/grid-insight";
import { researchFacts } from "@/lib/keyword-plan";
import { cleanPhrases, MAX_KEYWORDS, researchQuery, type KeywordIdeas } from "@/lib/keywords";
import { runCitationAudit } from "@/lib/citation-audit";
import { afterAnswer, DIRECTORIES, directoriesFor, isDirectory, isOwnerCheck, pastedUrl, phonesIn, type Answer, type Seen } from "@/lib/citations";
import { CODE, messageProblem, standardMessage } from "@/lib/review-requests";
import { createLink, linkCounts, markOpened, type LinkCounts } from "@/lib/review-links";
import { labelMatches, type DiscoveryMatch } from "@/lib/discovery";

export type FormState = {
  error?: string; ok?: string; text?: string; fieldErrors?: Record<string, string>; values?: Record<string, string>; saved?: number; warnings?: string[];
  /** Reply status after the action (draft, approved, posted). */
  status?: string;
  /** Alternative drafts to choose from (post writer). */
  variants?: string[];
  /** Sign up / log in: the address whose confirmation link can be sent again. */
  resendFor?: string;
};

/**
 * A local "YYYY-MM-DDTHH:mm" plus the browser's time-zone offset (Date.getTimezoneOffset: minutes, UTC minus local)
 * as a UTC ISO time. Undefined when the offset is missing or not a real one.
 */
function toUtc(local: string, tz: FormDataEntryValue | null): string | undefined {
  const off = Number(tz);
  if (tz === null || String(tz).trim() === "" || !Number.isInteger(off) || Math.abs(off) > 840) return undefined;
  const [y, mo, d, h, mi] = local.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)!.slice(1).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi) + off * 60_000).toISOString();
}

const CTA_TYPES = ["BOOK", "ORDER", "SHOP", "LEARN_MORE", "SIGN_UP", "CALL"] as const;
/** The optional call-to-action button of a post. CALL needs no link (Google uses the profile's phone number). */
function postCta(fd: FormData): { value?: PostDraft["callToAction"] } | { error: string } {
  const type = String(fd.get("ctaType") ?? "");
  if (!type) return {};
  if (!(CTA_TYPES as readonly string[]).includes(type)) return { error: "Choose a button from the list." };
  if (type === "CALL") return { value: { actionType: "CALL" } };
  const url = String(fd.get("ctaUrl") ?? "").trim();
  if (!/^https?:\/\/\S+\.\S+$/i.test(url)) return { error: "The button needs a link that starts with http:// or https://." };
  return { value: { actionType: type as Exclude<(typeof CTA_TYPES)[number], "CALL">, url } };
}

/**
 * The optional photo of a post: a public https link that Google downloads when it publishes the post. The server
 * never fetches it (no requests to addresses people type). Local and private network addresses are refused, since
 * Google could not reach them anyway.
 */
function postImage(raw: string): { value?: string } | { error: string } {
  if (!raw) return {};
  let u: URL;
  try { u = new URL(raw); } catch { return { error: "The photo link is not a valid web address." }; }
  if (u.protocol !== "https:") return { error: "The photo link must start with https://." };
  if (raw.length > 2000) return { error: "The photo link is too long." };
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^\[|^\d+\.\d+\.\d+\.\d+$/.test(h) || !h.includes(".")) return { error: "Use a public link to the photo (a web address, not a local or numeric one)." };
  if (u.username || u.password) return { error: "The photo link cannot contain a user name or password." };
  return { value: u.toString() };
}

/** A real local date-time from a datetime-local input ("YYYY-MM-DDTHH:mm"), rejecting values like 30 February. */
function isLocalDateTime(v: string): boolean {
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return false;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = new Date(y, mo - 1, d, h, mi);
  return t.getFullYear() === y && t.getMonth() === mo - 1 && t.getDate() === d && t.getHours() === h && t.getMinutes() === mi;
}

/** React 19 clears uncontrolled fields after an action. Send values back so people do not retype after an error. */
function vals(fd: FormData, omit: string[] = ["password"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of fd.entries()) if (typeof v === "string" && !omit.includes(k) && !k.startsWith("$")) out[k] = v;
  return out;
}

const emailSchema = z.string().trim().toLowerCase().email("Enter a valid email address.");
const passwordSchema = z.string().min(8, "Use at least 8 characters.").max(128);

function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of err.issues) out[String(i.path[0] ?? "form")] ??= i.message;
  return out;
}

/* ---------------- Auth ---------------- */
export async function signUpAction(_: FormState, fd: FormData): Promise<FormState> {
  const parsed = z.object({ email: emailSchema, password: passwordSchema }).safeParse({ email: fd.get("email"), password: fd.get("password") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const rl = await takeShared(`signup:ip:${await clientIp()}`, LIMITS.signupPerIp);
  if (!rl.ok) return { error: `${waitMessage("sign up attempts from this network", rl.retryAfterSec)} Already have an account? Log in instead.`, values: vals(fd) };
  const byEmail = await takeShared(`signup:email:${parsed.data.email}`, LIMITS.signupPerEmail);
  if (!byEmail.ok) {
    return { error: `${waitMessage("sign up attempts for this email", byEmail.retryAfterSec)} If you already signed up, open the link we sent, or log in.`, values: vals(fd), resendFor: parsed.data.email };
  }
  const r = await signUp(parsed.data.email, parsed.data.password);
  if (r.error) return { error: r.error, values: vals(fd) };
  // Only Supabase's own answer is reported: it sent the email (needsConfirm) or the address already has an account.
  if (r.existing) return { error: "An account with this email may already exist. Log in, or reset your password if you forgot it.", values: vals(fd) };
  if (r.needsConfirm) return { ok: `We sent a confirmation link to ${parsed.data.email}. Open it to finish creating your account (check spam too). The link works once.`, resendFor: parsed.data.email };
  await rememberDevice(parsed.data.email);
  redirect("/app/onboarding");
}

export async function logInAction(_: FormState, fd: FormData): Promise<FormState> {
  const parsed = z.object({ email: emailSchema, password: z.string().min(1, "Enter your password.") }).safeParse({ email: fd.get("email"), password: fd.get("password") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const email = parsed.data.email;
  const ip = await clientIp();
  const tooMany = (retryAfterSec: number): FormState => ({ error: waitMessage("login attempts", retryAfterSec), values: vals(fd) });

  // 1. Every attempt from one address, whatever the account.
  const byIp = await takeShared(`login:ip:${ip}`, LIMITS.loginPerIp);
  if (!byIp.ok) return tooMany(byIp.retryAfterSec);

  // 2. Failures for this account from this client: this browser if it has logged in to the account before,
  //    otherwise this address. 3. Failures for this account from anywhere, which only unrecognised browsers wait for.
  //    Only failures count, so someone guessing elsewhere cannot lock the owner out of a browser they use.
  const device = await recognisedDevice(email);
  const clientKey = `login:fail:${email}:${device ? `device:${device}` : `ip:${ip}`}`;
  const accountKey = `login:fail:${email}`;
  const byClient = await peekShared(clientKey, LIMITS.loginFailPerClient);
  const byAccount = device ? { ok: true, retryAfterSec: 0 } : await peekShared(accountKey, LIMITS.loginFailPerAccount);
  if (!byClient.ok || !byAccount.ok) return tooMany(Math.max(byClient.retryAfterSec, byAccount.retryAfterSec));

  const r = await logIn(email, parsed.data.password);
  if (r.error) {
    await takeShared(clientKey, LIMITS.loginFailPerClient);
    await takeShared(accountKey, LIMITS.loginFailPerAccount);
    return { error: r.error, values: vals(fd), ...(r.unconfirmed ? { resendFor: email } : {}) };
  }
  await clearShared(clientKey);
  await rememberDevice(email);
  // Back to the dashboard page that asked for a login (checked again here: the form field can be edited).
  redirect(dashboardReturn(String(fd.get("next") ?? "")) ?? "/app");
}

/** Sends the sign-up confirmation link again (from the sign-up result or an unconfirmed login). */
export async function resendConfirmationAction(_: FormState, fd: FormData): Promise<FormState> {
  const parsed = z.object({ email: emailSchema }).safeParse({ email: fd.get("email") });
  if (!parsed.success) return { error: "Enter your email address." };
  const email = parsed.data.email;
  const byIp = await takeShared(`confirm:ip:${await clientIp()}`, LIMITS.confirmPerIp);
  if (!byIp.ok) return { error: waitMessage("link requests", byIp.retryAfterSec), resendFor: email };
  const byEmail = await takeShared(`confirm:email:${email}`, LIMITS.confirmPerEmail);
  if (!byEmail.ok) return { error: waitMessage("link requests", byEmail.retryAfterSec), resendFor: email };
  const r = await resendConfirmation(email);
  if (r.error) return { error: r.error, resendFor: email };
  return { ok: `If ${email} is waiting for confirmation, a new link is on its way. Older links stop working.`, resendFor: email };
}

/** "Forgot password": sends a reset link if the account exists; the answer never says whether it does. */
export async function requestPasswordResetAction(_: FormState, fd: FormData): Promise<FormState> {
  const parsed = z.object({ email: emailSchema }).safeParse({ email: fd.get("email") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const byIp = await takeShared(`reset:ip:${await clientIp()}`, LIMITS.resetPerIp);
  if (!byIp.ok) return { error: waitMessage("reset requests", byIp.retryAfterSec), values: vals(fd) };
  // Over the per-email limit: answer as if it was sent, so the limit does not reveal anything either.
  const byEmail = await takeShared(`reset:email:${parsed.data.email}`, LIMITS.resetPerEmail);
  if (byEmail.ok) {
    const r = await requestPasswordReset(parsed.data.email);
    if (r.error) return { error: r.error, values: vals(fd) };
  }
  return { ok: "If an account uses that email, we have sent it a link to choose a new password. Check your inbox and spam folder." };
}

/** Sets a new password after the reset link signed the person in. */
export async function setNewPasswordAction(_: FormState, fd: FormData): Promise<FormState> {
  const user = await requireVerifiedUser();
  const parsed = z.object({ password: passwordSchema, confirm: z.string() }).refine((v) => v.password === v.confirm, { message: "The two passwords are different.", path: ["confirm"] })
    .safeParse({ password: fd.get("password"), confirm: fd.get("confirm") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  const r = await setNewPassword(parsed.data.password);
  if (r.error) return { error: r.error };
  after(() => notifySecurity(user, "password_changed").then(() => undefined, () => undefined));
  redirect("/app?password=updated");
}

export async function logOutAction() {
  await logOut();
  redirect("/");
}

/* ---------------- Business ---------------- */
/** A textarea with one entry per line, turned into a short list. */
function lines(max: number, maxLen: number, what: string) {
  return z
    .string()
    .optional()
    .transform((v) => [...new Set((v ?? "").split("\n").map((l) => l.trim()).filter(Boolean))])
    .refine((a) => a.length <= max, `Add at most ${max} ${what}, one per line.`)
    .refine((a) => a.every((l) => l.length <= maxLen), `Keep each line under ${maxLen} characters.`);
}

const websiteField = z
  .string()
  .trim()
  .max(200)
  .optional()
  .transform((v) => (!v ? "" : /^https?:\/\//i.test(v) ? v : `https://${v}`))
  .refine((v) => {
    if (!v) return true;
    try {
      const u = new URL(v);
      return /\./.test(u.hostname) && !/\s/.test(v);
    } catch {
      return false;
    }
  }, "Enter a valid website address.");

/** Business information. Every field is optional here: only the fields a form sends are changed. */
const businessSchema = z.object({
  type: z.enum(["healthcare", "general"]).optional(),
  name: z.string().trim().min(2, "Enter your business name.").max(120).optional(),
  website: websiteField,
  location: z.string().trim().min(2, "Enter the city or area.").max(120).optional(),
  category: z.string().trim().min(2, "Choose a category.").max(80).optional(),
  phone: z.string().trim().max(30).regex(/^[0-9+()\-\s]*$/, "Use digits, spaces, + and - only.").optional(),
});

const aiPrefsSchema = z.object({
  language: z.enum(["en", "hi", "hinglish"]).catch("en"),
  aliases: lines(5, 120, "other names"),
  customQuestions: lines(3, 200, "questions"),
  services: lines(10, 60, "services"),
  keywords: lines(MAX_KEYWORDS, 80, "keywords"),
  reviewMessage: z.string().trim().max(500, "Keep the message under 500 characters.").optional(),
});

const categoriesFor = (t: Business["type"]) => CATEGORIES.filter((c) => c.type === t).map((c) => c.label);

/**
 * Onboarding step 1 (step=basics: type, name, city, optional website) and Settings > Business information.
 * Only the submitted fields change, so saving here never touches AI preferences, the Google listing or anything else.
 * A value the owner types is marked as theirs, so Google never overwrites it later.
 */
export async function saveBusinessAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const onboarding = fd.get("step") === "basics";
  const raw = Object.fromEntries([...fd.entries()].filter(([k]) => !k.startsWith("$")));
  const parsed = businessSchema.safeParse(raw);
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const d = parsed.data;
  const missing: Record<string, string> = {};
  if (fd.has("name") && !d.name) missing.name = "Enter your business name.";
  if (fd.has("location") && !d.location) missing.location = "Enter the city or area.";
  if (Object.keys(missing).length) return { fieldErrors: missing, values: vals(fd) };
  const prev = await db.getBusiness(scope);
  if (!prev && (!d.name || !d.location || !d.type)) return { error: "Enter the business type, name and city.", values: vals(fd) };

  const type = d.type ?? prev!.type;
  const next: Business = prev
    ? { ...prev, sources: { ...(prev.sources ?? {}) } }
    : { name: d.name!, website: "", location: d.location!, type, category: defaultCategory(type), language: "en", audit: {}, sources: {}, createdAt: new Date().toISOString() };
  next.type = type;
  if (d.name !== undefined) next.name = d.name;
  if (d.location !== undefined) next.location = d.location;
  if (fd.has("website")) next.website = d.website;
  if (fd.has("phone")) next.phone = d.phone || undefined;
  if (fd.has("category") && d.category) {
    // A category of the chosen type, or the one already saved (older names stay valid until changed).
    if (!categoriesFor(type).includes(d.category) && !(prev && d.category === prev.category && categoryInfo(prev.category, prev.type).type === type)) {
      return { fieldErrors: { category: "Choose a category from the list." }, values: vals(fd) };
    }
    next.category = d.category;
  }
  // The type changed and the category belongs to the other type: use the general category for the new type.
  if (categoryInfo(next.category, type).type !== type) next.category = defaultCategory(type);

  // Values the owner changed are theirs from now on; Google will not replace them.
  for (const f of ["name", "website", "phone", "category"] as const) {
    if (!fd.has(f)) continue;
    const before = prev?.[f] ?? "", after = next[f] ?? "";
    if (!prev || before !== after) {
      if (after) next.sources![f] = "user";
      else delete next.sources![f];
    }
  }
  await db.saveBusiness(scope, next);
  revalidatePath("/app", "layout");
  if (onboarding) redirect("/app/onboarding/connect");
  return { ok: "Business details saved.", values: vals(fd) };
}

/** Settings > AI preferences: reply and post language, other names, own visibility questions. Nothing else changes. */
export async function saveAiPreferencesAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const field = (k: string) => (fd.has(k) ? String(fd.get(k)) : undefined);
  const parsed = aiPrefsSchema.safeParse({ language: fd.get("language"), aliases: field("aliases") ?? "", customQuestions: field("customQuestions") ?? "",
    services: field("services") ?? "", keywords: field("keywords") ?? "", reviewMessage: field("reviewMessage") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const d = parsed.data;
  const problem = d.reviewMessage && messageProblem(d.reviewMessage, b);
  if (problem) return { fieldErrors: { reviewMessage: problem }, values: vals(fd) };
  // Only the fields this form sent change.
  await db.saveBusiness(scope, { ...b, language: d.language, aliases: d.aliases, customQuestions: d.customQuestions,
    ...(fd.has("services") ? { services: d.services } : {}), ...(fd.has("keywords") ? { keywords: d.keywords } : {}),
    ...(fd.has("reviewMessage") ? { reviewMessage: d.reviewMessage || undefined } : {}) });
  revalidatePath("/app", "layout");
  return { ok: "AI preferences saved.", values: vals(fd) };
}

/** The business finder's "Use this name" button: the owner chose the name shown on a Google listing. */
export async function renameBusinessAction(name: string): Promise<{ ok?: string; error?: string }> {
  const { user, scope } = await requireScope();
  const n = z.string().trim().min(2).max(120).safeParse(name);
  if (!n.success) return { error: "That name cannot be used." };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  await db.saveBusiness(scope, { ...b, name: n.data, sources: { ...(b.sources ?? {}), name: "user" } });
  revalidatePath("/app", "layout");
  return { ok: `Business name changed to “${n.data}”.` };
}

/** Settings: take Google's value for one field. The value is read from the stored Google profile, never from the form. */
export async function useGoogleValueAction(fd: FormData): Promise<void> {
  const { user, scope } = await requireScope();
  const field = z.enum(["name", "website", "phone"]).safeParse(fd.get("field"));
  const [b, conn] = await Promise.all([db.getBusiness(scope), db.getGoogle(scope)]);
  if (!field.success || !b || !conn?.profile || conn.profile.location !== conn.locationName) return;
  const value = field.data === "name" ? conn.profile.title : conn.profile[field.data];
  if (!value) return;
  await db.saveBusiness(scope, { ...b, [field.data]: value, sources: { ...(b.sources ?? {}), [field.data]: "google" } });
  revalidatePath("/app", "layout");
}

/** Settings and onboarding: read the Business Profile again and fill what is missing. */
export async function refreshFromGoogleAction(_: FormState, __: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const rl = await takeShared(`gbp-refresh:${user.id}`, LIMITS.gbpRefreshPerUser);
  if (!rl.ok) return { error: waitMessage("updates", rl.retryAfterSec) };
  const r = await syncBusinessFromGoogle(scope);
  revalidatePath("/app", "layout");
  if (r.error) return { error: r.error };
  return { ok: syncMessage(r) };
}

const FIELD_NAME: Record<string, string> = { website: "website", phone: "phone", category: "category", name: "name" };
function syncMessage(r: { changed: string[]; placeIdChanged?: boolean }): string {
  const parts = [...r.changed.map((f) => FIELD_NAME[f]), ...(r.placeIdChanged ? ["Google listing"] : [])];
  return parts.length ? `Updated from Google: ${parts.join(", ")}.` : "Up to date with Google.";
}

export async function toggleAuditAction(fd: FormData) {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return;
  const key = String(fd.get("key") ?? "");
  if (!AUDIT_ITEMS.some((i) => i.key === key && (!i.healthcareOnly || b.type === "healthcare"))) return;
  // "value" sets the answer (for example "use Google's answer"); without it the tick is toggled.
  const value = fd.get("value");
  b.audit = { ...b.audit, [key]: value === "true" ? true : value === "false" ? false : !b.audit[key] };
  await db.saveBusiness(scope, b);
  revalidatePath("/app", "layout");
}

/* ---------------- AI visibility ---------------- */
export async function runVisibilityAction(_: FormState, __: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  if (!env.anthropicConfigured() && !env.openaiConfigured() && !env.geminiConfigured()) {
    return { error: "No AI provider is configured. Add ANTHROPIC_API_KEY to your .env file and restart." };
  }
  const rlKey = `visibility:${user.id}`;
  const rl = await takeShared(rlKey, LIMITS.visibilityPerUser);
  if (!rl.ok) return { error: waitMessage("visibility checks", rl.retryAfterSec) };
  let failed: { label: string; error: string }[];
  try {
    const run = await runVisibility(b);
    failed = run.failedProviders;
    // The fix list is a bonus: if no provider can write it, the page shows the fixed list instead.
    const fixes = await visibilityFixes(b, run).catch(() => null);
    await db.addCheck(scope, {
      id: randomUUID(),
      checkedAt: new Date().toISOString(),
      businessName: b.name,
      location: b.location,
      category: b.category,
      results: run.results,
      methodology: METHODOLOGY,
      failedProviders: failed.length ? failed : undefined,
      fixes: fixes ?? undefined,
    });
  } catch (e) {
    await refundShared(rlKey); // a failed check is not counted toward the hourly limit
    return { error: e instanceof Error ? e.message : "The check failed. Try again in a minute." };
  }
  revalidatePath("/app", "layout");
  return failed.length
    ? { ok: `Check saved with partial results. Not included: ${failed.map((f) => f.label).join(", ")}.` }
    : { ok: "Check finished. Results are below." };
}

/* ---------------- Google connection ---------------- */
export async function chooseLocationAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const conn = await db.getGoogle(scope);
  if (!conn) return { error: "Connect Google first." };
  const locationName = String(fd.get("location") ?? "");
  if (!locationName) return { error: "Choose a location." };
  // Never trust the submitted id: it ends up inside Google API URLs. Accept only a location that Google lists for
  // this user's own connected account, and take its account, title, address and Place ID from Google too.
  const { locations, error } = await fetchLocations(scope);
  if (error) return { error };
  const match = locations.find((l) => l.location === locationName);
  if (!match) return { error: "That location is not on your connected Google account. Reload the page and choose again." };
  // A different location has different reviews, posts, insights and profile: the cached ones are dropped.
  // Saved only for the sign-in this request started with (atomically), never over a newer one.
  let same = false, previous: string | undefined, saved = false;
  await db.updateGoogle(scope, conn.connectedAt, (cur) => {
    same = cur.locationName === match.location;
    previous = cur.locationName;
    saved = true;
    return { ...cur, ...locationFields(match), ...(same ? { insights: cur.insights, profile: cur.profile } : { profile: undefined }) };
  });
  if (!saved) return { error: "Your Google connection changed meanwhile. Reload the page and choose again." };
  if (!same && previous) {
    const b = await db.getBusiness(scope);
    if (b) await db.saveBusiness(scope, forgetGoogleValues(b));
  }
  // Read the new location's profile now and fill the business details from it.
  const sync = await syncBusinessFromGoogle(scope);
  revalidatePath("/app", "layout");
  if (fd.get("next") === "dashboard") redirect("/app");
  // Settings and the Google page hide the location list once one is chosen, so the result is shown after a redirect.
  if (fd.get("next") === "settings") redirect(`/app/settings?location=${sync.error ? "unsynced" : "saved"}#google`);
  return sync.error
    ? { ok: `Location saved: ${match.title}. Its details could not be read from Google yet: ${sync.error}` }
    : { ok: `Location saved: ${match.title}. ${syncMessage(sync)}` };
}

export async function disconnectGoogleAction(fd: FormData) {
  const { user, scope } = await requireScope();
  const conn = await db.getGoogle(scope);
  // Locations added from the same Google account share its grant: revoking it would disconnect them too, so Google
  // is asked to cancel access only when no other location uses it.
  const shared = conn ? await sharedWithOtherLocation(user.id, scope.loc, conn) : false;
  const revoked = conn ? (shared ? false : await revokeGoogle(conn)) : true;
  // The connection record holds the tokens, the chosen location, its profile snapshot and insights: all removed.
  await db.deleteGoogle(scope);
  if (conn) {
    const name = (await db.getBusiness(scope))?.name;
    after(() => notifySecurity(user, "google_disconnected", `Google account: ${conn.email || conn.accountLabel || "unknown"}${name ? `, location: ${name}` : ""}.`).then(() => undefined, () => undefined));
  }
  revalidatePath("/app", "layout");
  const page = fd?.get("back") === "settings" ? "/app/settings" : "/app/google-profile";
  redirect(`${page}?disconnected=${shared ? "shared" : revoked ? "1" : "local"}`);
}

async function sharedWithOtherLocation(userId: string, loc: string, conn: GoogleConnection): Promise<boolean> {
  const { ids } = await db.getLocations(userId);
  for (const other of ids) {
    if (other === loc) continue;
    const c = await db.getGoogle({ userId, loc: other });
    if (c && sameGrant(c, conn)) return true;
  }
  return false;
}

/* ---------------- Automation ---------------- */

/**
 * Review automation for the current location. "auto" needs a connected Google profile and the owner's explicit
 * confirmation; pausing or switching to manual cancels any queued automatic work at once.
 */
export async function saveAutomationAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const cur = b.automation ?? defaultAutomation();
  const replies = z.enum(["manual", "approval", "auto"]).catch(cur.replies).parse(fd.get("replies") ?? cur.replies);
  const autoMinStars = fd.get("autoMinStars") === "4" ? 4 : 5;
  const paused = fd.has("paused") ? fd.get("paused") === "yes" : cur.paused;
  let autoOptInAt = cur.autoOptInAt;
  if (replies === "auto") {
    if (!live(await db.getGoogle(scope))) return { error: "Automatic publishing needs a connected Google Business Profile for this location." };
    if (cur.replies !== "auto" || !autoOptInAt) {
      if (fd.get("confirmAuto") !== "yes") return { error: "Tick the box to confirm that eligible replies may be published without you." };
      autoOptInAt = new Date().toISOString();
    }
  } else autoOptInAt = undefined;
  const next = { replies, paused, autoMinStars: autoMinStars as 4 | 5, autoOptInAt };
  await db.saveBusiness(scope, { ...b, automation: next });
  if (paused || replies === "manual") await cancelMatching(user.id, `review_sweep:${scope.loc}:`, paused ? "Automation paused by the owner." : "Review automation switched off.");
  await logAutomation(scope, { action: "Settings changed", result: "done", detail: `Replies: ${replies}${replies === "auto" ? `, ${autoMinStars}+ stars` : ""}${paused ? ", paused" : ""}.` });
  revalidatePath("/app", "layout");
  return { ok: paused ? "Automation paused. Nothing will run until you resume it." : replies === "manual" ? "Saved. Replies are drafted only when you ask." : replies === "approval" ? "Saved. New reviews get a draft reply for you to approve." : "Saved. Eligible replies will be published automatically; everything else waits for you." };
}

/** One-click pause or resume, from the Reviews page. */
export async function toggleAutomationPauseAction(fd: FormData) {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return;
  const cur = b.automation ?? defaultAutomation();
  const paused = fd.get("paused") === "yes";
  await db.saveBusiness(scope, { ...b, automation: { ...cur, paused } });
  if (paused) await cancelMatching(user.id, `review_sweep:${scope.loc}:`, "Automation paused by the owner.");
  await logAutomation(scope, { action: paused ? "Automation paused" : "Automation resumed", result: "done", detail: "By the owner." });
  revalidatePath("/app", "layout");
}

/* ---------------- Monthly reports ---------------- */

/** Creates this month's report now (marked "month to date"), or rebuilds a past month's. Rate limited (Claude call). */
export async function createReportAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const month = String(fd.get("month") ?? new Date().toISOString().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month) || month > new Date().toISOString().slice(0, 7)) return { error: "Choose this month or an earlier one." };
  const rl = await takeShared(`report:${user.id}`, { limit: 10, windowMs: 60 * 60_000 });
  if (!rl.ok) return { error: waitMessage("reports", rl.retryAfterSec) };
  const r = await buildMonthlyReport(scope, month, "owner");
  revalidatePath("/app/reports");
  if (r.error) return { error: r.error };
  return { ok: r.summaryError ? `Report created. The AI summary could not be written: ${r.summaryError}` : "Report created." };
}

/* ---------------- Review link sharing ---------------- */

const SHARE_EVENTS = ["whatsapp_opened", "qr_downloaded", "link_copied", "message_copied"] as const;
export type ShareEvent = (typeof SHARE_EVENTS)[number];

/**
 * Counts one share action in this app (per location and month). Only the action is counted: whether a customer then
 * wrote a review is not known and never claimed.
 */
export async function recordShareEventAction(kind: ShareEvent): Promise<void> {
  const { user, scope } = await requireScope();
  if (!SHARE_EVENTS.includes(kind)) return;
  if (!(await takeShared(`share:${user.id}`, { limit: 200, windowMs: 60 * 60_000 })).ok) return;
  await countShare(scope, kind, 1);
}

async function countShare(scope: Scope, kind: ShareEvent, n: number) {
  const m = new Date().toISOString().slice(0, 7);
  // One atomic step, so two share actions at the same moment are both counted.
  await db.updateLocal<Record<string, Partial<Record<ShareEvent, number>>>>(scope, "share_events", {}, (all) => {
    const next = { ...all, [m]: { ...(all[m] ?? {}), [kind]: (all[m]?.[kind] ?? 0) + n } };
    return Object.fromEntries(Object.entries(next).sort(([x], [y]) => y.localeCompare(x)).slice(0, 12));
  });
}

/* ---------------- Review Requests ---------------- */

// These actions take a location and random codes, nothing else. The customer's name, number and message stay in the
// browser (components/ReviewRequests.tsx); never add them here.

/** The caller's own location, which may no longer be the active one (another tab switched). Null: not theirs. */
async function ownLocation(loc: unknown): Promise<Scope | null> {
  const { user } = await requireScope();
  const { ids } = await db.getLocations(user.id);
  return typeof loc === "string" && ids.includes(loc) ? { userId: user.id, loc } : null;
}

/** A random code for the next request's link. Null: no tracking this time, and the direct Google link is used. */
export async function newReviewCodeAction(loc: string): Promise<string | null> {
  const scope = await ownLocation(loc);
  if (!scope || !(await takeShared(`review-codes:${scope.userId}`, { limit: 300, windowMs: 60 * 60_000 })).ok) return null;
  return createLink(scope);
}

/** Codes whose WhatsApp chat was opened in this browser: marks them, and says which links were clicked since. */
export async function syncReviewCodesAction(loc: string, codes: string[]): Promise<{ clicked: string[]; counts: LinkCounts | null } | null> {
  const scope = await ownLocation(loc);
  const list = z.array(z.string().regex(CODE)).max(500).safeParse(codes);
  if (!scope || !list.success || !(await takeShared(`review-sync:${scope.userId}`, { limit: 1000, windowMs: 60 * 60_000 })).ok) return null;
  const { opened, clicked } = await markOpened(scope, list.data);
  if (opened) await countShare(scope, "whatsapp_opened", opened);
  return { clicked, counts: await linkCounts(scope) };
}

/** The message used for every request of this location. Empty, or the same as the standard one: the standard message. */
export async function saveReviewMessageAction(_: FormState, fd: FormData): Promise<FormState> {
  const { scope } = await requireScope();
  const moved = otherLocation(scope, fd);
  if (moved) return { error: moved };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const text = fd.has("standard") ? "" : String(fd.get("reviewMessage") ?? "").replace(/\r\n/g, "\n").trim();
  if (text.length > 500) return { error: "Keep the message under 500 characters.", values: { reviewMessage: text.slice(0, 2000) } };
  const problem = text && messageProblem(text, b);
  if (problem) return { error: problem, values: { reviewMessage: text } };
  await db.saveBusiness(scope, { ...b, reviewMessage: text && text !== standardMessage(b) ? text : undefined });
  revalidatePath("/app", "layout");
  return { ok: fd.has("standard") ? "The standard message is used again." : "Message saved." };
}

/* ---------------- Locations ---------------- */

/** Switches the location the app shows. Only one of the user's own locations can be chosen. */
export async function switchLocationAction(fd: FormData) {
  const { user } = await requireScope();
  const loc = String(fd.get("loc") ?? "");
  let known = false;
  await db.updateLocations(user.id, (idx) => (idx.ids.includes(loc) ? ((known = true), { ...idx, active: loc }) : undefined));
  if (!known) return;
  revalidatePath("/app", "layout");
  redirect(String(fd.get("to") ?? "") === "overview" ? "/app/locations" : "/app");
}

const MAX_LOCATIONS = 25;

/** Adds an empty location and opens onboarding for it. Nothing from other locations is copied. */
export async function addLocationAction() {
  const { user } = await requireScope();
  const id = randomUUID().replace(/-/g, "").slice(0, 10);
  let full = false;
  await db.updateLocations(user.id, (idx) => (idx.ids.length >= MAX_LOCATIONS ? ((full = true), undefined) : { active: id, ids: [...idx.ids, id] }));
  if (full) redirect("/app/locations?error=limit");
  revalidatePath("/app", "layout");
  redirect("/app/onboarding");
}

/**
 * Removes one location after the owner typed its name. Its scheduled work is cancelled, its Google access is revoked
 * (unless another location shares the same Google sign-in), and only its own data is deleted. Other locations, the
 * account, and the business's Google Business Profile itself are not changed. The last location cannot be removed.
 */
export async function removeLocationAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user } = await requireScope();
  const idx = await db.getLocations(user.id);
  const loc = String(fd.get("loc") ?? "");
  const i = idx.ids.indexOf(loc);
  if (i < 0) return { error: "That location is not in your account. Reload the page." };
  if (idx.ids.length < 2) return { error: "This is your only location. To remove everything, use Delete my data in Settings." };
  const scope: Scope = { userId: user.id, loc };
  const name = (await db.getBusiness(scope))?.name ?? `New location ${i + 1}`;
  const norm = (x: string) => x.trim().replace(/\s+/g, " ").toLowerCase();
  if (norm(String(fd.get("confirmName") ?? "")) !== norm(name)) return { error: `Type the location name exactly as shown (${name}) to confirm.` };
  await cancelLocationJobs(user.id, loc, "The location was removed.");
  const conn = await db.getGoogle(scope);
  if (conn && !(await sharedWithOtherLocation(user.id, loc, conn))) await revokeGoogle(conn); // best effort; tokens are deleted next
  const r = await db.removeLocation(user.id, loc);
  if (!r.ok) return { error: "The location could not be removed. Reload the page and try again." };
  revalidatePath("/app", "layout");
  redirect("/app/locations?removed=1");
}

/**
 * "Refresh businesses": asks Google again which accounts and locations this sign-in can manage, and marks any
 * location Google no longer lists. Nothing is published, re-linked or chosen automatically.
 */
export async function refreshBusinessesAction() {
  const { user } = await requireScope();
  const rl = await takeShared(`gbp-directory:${user.id}`, LIMITS.gbpDirectoryPerUser);
  if (!rl.ok) redirect(`/app/locations?refresh=limit&wait=${Math.ceil(rl.retryAfterSec / 60)}`);
  const idx = await db.getLocations(user.id);
  const r = await refreshDirectory(user.id, idx.ids);
  revalidatePath("/app", "layout");
  const q = new URLSearchParams({ refresh: r.error ? "error" : "done", checked: String(r.checked), lost: String(r.lost.length), new: String(r.available.length), ...(r.truncated ? { cut: "1" } : {}) });
  redirect(`/app/locations?${q}`);
}

/**
 * Adds one or more Business Profile locations the connected Google sign-in manages. Each becomes its own app
 * location with its own data and its own binding (Google account and location), sharing that sign-in. Every chosen
 * location is checked against Google's current list on the server; anything the browser sends that Google does not
 * list for this sign-in is refused.
 */
export async function addGoogleLocationAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const idx = await db.getLocations(user.id);
  const src = await directorySource(user.id, idx.ids, scope.loc);
  if (!src) return { error: "Connect Google and choose a location first." };
  const wanted = [...new Set(fd.getAll("location").map(String))].filter(Boolean);
  if (!wanted.length) return { error: "Choose at least one location to add." };
  let listing: GbpLocation[];
  try {
    listing = (await withGoogle(src.scope, src.conn, "locations", discoverLocations)).locations;
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Google could not be reached. Try again." };
  }
  const picks = wanted.map((w) => listing.find((l) => l.location === w));
  if (picks.some((p) => !p)) return { error: "A chosen location is not on your connected Google account. Reload the page and choose again." };
  // Never two app locations for one Business Profile location: their reviews and posts would be the same.
  const taken = new Set((await Promise.all(idx.ids.map((id) => db.getGoogle({ userId: user.id, loc: id })))).map((c) => c?.locationName).filter(Boolean));
  const fresh = (picks as GbpLocation[]).filter((p) => !taken.has(p.location));
  if (!fresh.length) return { error: wanted.length === 1 ? "That location is already in your account." : "Those locations are already in your account." };
  const b = await db.getBusiness(src.scope);
  const added: string[] = [];
  let full = false, unsynced = 0;
  for (const pick of fresh) {
    const id = randomUUID().replace(/-/g, "").slice(0, 10);
    // The limit is checked in the same atomic step that adds the location.
    let ok = false;
    await db.updateLocations(user.id, (cur) => (cur.ids.length >= MAX_LOCATIONS ? undefined : ((ok = true), { active: fresh.length === 1 ? id : cur.active, ids: [...cur.ids, id] })));
    if (!ok) {
      full = true;
      break;
    }
    const next: Scope = { userId: user.id, loc: id };
    await db.saveBusiness(next, { name: pick.title, website: "", location: pick.city || b?.location || "", type: b?.type ?? "general", category: defaultCategory(b?.type ?? "general"), language: b?.language ?? "en",
      audit: {}, sources: { name: "google" }, createdAt: new Date().toISOString() });
    await db.saveGoogle(next, { email: src.conn.email, accountLabel: src.conn.accountLabel, tokens: src.conn.tokens, scopes: src.conn.scopes, connectedAt: new Date().toISOString(), ...locationFields(pick) });
    if ((await syncBusinessFromGoogle(next)).error) unsynced++;
    added.push(id);
  }
  revalidatePath("/app", "layout");
  if (added.length === 1 && !full) redirect(`/app?added=${unsynced ? "unsynced" : "1"}`);
  redirect(`/app/locations?added=${added.length}${full ? "&full=1" : ""}${unsynced ? `&unsynced=${unsynced}` : ""}`);
}

/* ---------------- Reviews ---------------- */
/**
 * Reply workflow: draft (Claude or typed) -> save -> approve this exact text -> publish to Google.
 * Publishing needs an approved reply whose text is unchanged since approval; nothing is ever sent without it.
 */
export async function replyAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const intent = String(fd.get("intent"));
  const id = String(fd.get("reviewId"));
  // The review must be one this user can see: read from Google for their selected location, or a labelled sample.
  // Its text and rating come from that source, not from the submitted form.
  const { review, conn, error } = await findReview(scope, id);
  if (!review) return { error: error ?? "That review could not be found. Reload the page and try again." };
  const replies = await db.getReplies(scope);
  const now = new Date().toISOString();
  const cls = classifyReview(review, b.type);
  const saved = replies[id];
  const log = (entry: Omit<ReplyHistoryEntry, "at">) => [{ at: now, ...entry }, ...(saved?.history ?? [])].slice(0, 20);

  if (intent === "draft" || intent.startsWith("rewrite:")) {
    const variant = (intent === "draft" ? "new" : intent.slice(8)) as ReplyVariant;
    if (!["new", "regenerate", "shorter", "longer", "professional", "friendly"].includes(variant)) return { error: "Unknown action." };
    const current = String(fd.get("text") ?? "").trim();
    if (variant !== "new" && variant !== "regenerate" && !current) return { error: "Draft a reply first, then ask for a change." };
    const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
    if (!rl.ok) return { error: waitMessage("drafts", rl.retryAfterSec) };
    try {
      const text = await draftReply(b, { stars: review.stars, comment: review.comment, firstName: review.reviewer.split(" ")[0] },
        { variant, current, styleExamples: styleExamples(replies, id) });
      const warnings = replyIssues(text, review, b);
      replies[id] = { ...saved, text, status: "draft", updatedAt: now, holdReasons: [...cls.reasons, ...warnings], byAutomation: false,
        history: log({ action: variant === "new" ? "drafted" : "rewritten", by: "claude", text, note: variant === "new" ? undefined : variant }) };
      await db.saveReplies(scope, replies);
      revalidatePath("/app/reviews");
      return { text, status: "draft", warnings };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "Could not draft a reply." };
    }
  }

  const text = String(fd.get("text") ?? "").trim();
  if (!text) return { error: "Write or draft a reply first." };
  if (Buffer.byteLength(text, "utf8") > REPLY_MAX_BYTES) return { error: "This reply is too long for Google. Shorten it (Google allows about 4000 English characters, fewer in Hindi)." };
  const warnings = replyIssues(text, review, b);
  const edited = saved?.text !== text;

  if (intent === "save") {
    replies[id] = { ...saved, text, status: "draft", updatedAt: now, holdReasons: [...cls.reasons, ...warnings], history: edited ? log({ action: "edited", by: "owner", text }) : saved?.history };
    await db.saveReplies(scope, replies);
    revalidatePath("/app/reviews");
    return { ok: "Draft saved.", text, warnings, status: "draft" };
  }

  if (intent === "approve" || intent === "post") {
    // Negative and sensitive reviews: the owner confirms they have read the reply (the checkbox is shown for them).
    if ((cls.sentiment === "negative" || cls.sensitive) && fd.get("confirmSensitive") !== "yes") {
      return { error: "This review needs extra care. Read the reply, then tick the box to confirm before approving.", text, warnings, status: saved?.status };
    }
    replies[id] = { ...saved, text, status: "approved", updatedAt: now, holdReasons: [...cls.reasons, ...warnings], history: log({ action: "approved", by: "owner", text }) };
    await db.saveReplies(scope, replies);
    revalidatePath("/app/reviews");
    const ok = conn ? "Approved. Check it once more, then publish it to Google." : "Approved and saved. It will be published only after Google is connected, a location is chosen, and you press Publish.";
    return { ok, text, warnings, status: "approved" };
  }

  if (intent === "publish") {
    if (!conn) return { error: "Publishing to Google is not available yet. Your approved reply is saved.", text, status: saved?.status };
    if (review.source !== "google_api") return { error: "This is a sample review and cannot be posted." };
    if (saved?.status !== "approved" || saved.text !== text) {
      return { error: "Approve this exact reply before publishing it. Changes made after approving need approving again.", text, status: saved?.status };
    }
    const rl = await takeShared(`gbp-edit:${conn.locationName}`, LIMITS.gbpEditsPerLocation);
    if (!rl.ok) return { error: "Google allows only a few changes a minute for one business. Try again in a minute.", text, status: "approved" };
    try {
      const r = await withGoogle(scope, conn, "reply", (t) => updateReply(t, id, text));
      replies[id] = { ...saved, text, status: "posted", updatedAt: now, postedAt: now, googleState: r.state, history: log({ action: "published", by: "owner", text, note: r.state }) };
      await db.saveReplies(scope, replies);
      // Not revalidated here: the review would leave the "Waiting for reply" list before the owner sees the result.
      const pending = r.state === "PENDING" ? " Google is checking it before it appears." : "";
      return { ok: (warnings.length ? "Published to Google. Reread it: " + warnings.join(" ") : "Published to Google.") + pending, text, status: "posted" };
    } catch (e) {
      replies[id] = { ...saved, history: log({ action: "failed", by: "owner", note: e instanceof Error ? e.message : "Google did not accept the reply." }) };
      await db.saveReplies(scope, replies);
      return { error: e instanceof Error ? e.message : "Google did not accept the reply.", text, status: "approved" };
    }
  }
  return { error: "Unknown action." };
}

/** Up to three replies the owner published at this location (not this review's), newest first, as style examples. */
function styleExamples(replies: Record<string, ReplyDraft>, except: string): string[] {
  return Object.entries(replies).filter(([k, r]) => k !== except && r.status === "posted" && r.text).sort(([, a], [, b]) => (b.postedAt ?? "").localeCompare(a.postedAt ?? "")).slice(0, 3).map(([, r]) => r.text);
}

/* ---------------- Posts ---------------- */
export async function postComposerAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const intent = String(fd.get("intent"));

  if (intent === "draft") {
    const topic = String(fd.get("topic") ?? "").trim();
    if (topic.length < 5) return { error: "Say what the post is about, in a few words.", values: vals(fd) };
    if (topic.length > 200) return { error: "Keep the topic under 200 characters.", values: vals(fd) };
    const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
    if (!rl.ok) return { error: waitMessage("drafts", rl.retryAfterSec), values: vals(fd) };
    const kind = String(fd.get("kind") ?? "STANDARD");
    const cta = String(fd.get("ctaType") ?? "") || undefined;
    // Recent posts, so Claude does not repeat them.
    const previous = (await db.getPosts(scope)).slice(0, 5).map((p) => p.text);
    try {
      const variants = await draftPostVariants(b, topic, { kind, cta, previous });
      const list = variants ?? [await draftPost(b, topic, { kind, cta, previous })];
      const flagged = b.type === "healthcare" && list.some((t) => medicalWarnings(t).length);
      return { text: list[0], variants: list.length > 1 ? list : undefined, values: vals(fd),
        ok: flagged ? "Drafted. Check the notes below before saving." : list.length > 1 ? `Drafted ${list.length} versions. Pick one, edit it, then save.` : "Drafted. Edit it, then save." };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "Could not draft a post.", values: vals(fd) };
    }
  }

  const text = String(fd.get("text") ?? "").trim();
  const fail = (error: string): FormState => ({ error, values: vals(fd) });
  if (text.length < 10) return fail("Write the post text first.");
  if (text.length > 1500) return fail("Google posts can be at most 1500 characters.");
  const kind = z.enum(["STANDARD", "EVENT", "OFFER"]).catch("STANDARD").parse(fd.get("kind"));
  if (kind === "OFFER" && b.type === "healthcare") return fail("Offer posts are not available for healthcare businesses.");
  const scheduledFor = String(fd.get("scheduledFor") ?? "").trim() || undefined;
  if (scheduledFor && !isLocalDateTime(scheduledFor)) return fail("Choose a valid date and time for the schedule, or leave it empty.");
  const scheduledAt = scheduledFor ? toUtc(scheduledFor, fd.get("tz")) : undefined;
  if (scheduledFor && !scheduledAt) return fail("Your time zone could not be read. Reload the page and try again.");
  if (scheduledAt && Date.parse(scheduledAt) < Date.now() + 60_000) return fail("Choose a time in the future for the schedule.");
  const cta = postCta(fd);
  if ("error" in cta) return fail(cta.error);

  const str = (k: string) => String(fd.get(k) ?? "").trim();
  let event: PostDraft["event"];
  let offer: PostDraft["offer"];
  if (kind !== "STANDARD") {
    const title = str("eventTitle"), start = str("eventStart"), end = str("eventEnd");
    const what = kind === "EVENT" ? "event" : "offer";
    if (!title) return fail(`Give the ${what} a title.`);
    if (title.length > 100) return fail(`Keep the ${what} title under 100 characters.`);
    if (!isLocalDateTime(start) || !isLocalDateTime(end)) return fail(`Choose a valid start and end date and time for the ${what}.`);
    if (end <= start) return fail(`The ${what} must end after it starts.`);
    event = { title, start, end };
  }
  if (kind === "OFFER") {
    const couponCode = str("couponCode"), termsConditions = str("termsConditions"), redeemOnlineUrl = str("redeemOnlineUrl");
    if (couponCode.length > 60) return fail("Keep the coupon code under 60 characters.");
    if (termsConditions.length > 1500) return fail("Keep the terms under 1500 characters.");
    if (redeemOnlineUrl && !/^https?:\/\/\S+$/i.test(redeemOnlineUrl)) return fail("The redeem link must start with http:// or https://.");
    offer = { couponCode: couponCode || undefined, termsConditions: termsConditions || undefined, redeemOnlineUrl: redeemOnlineUrl || undefined };
  }

  const image = postImage(str("imageUrl"));
  if ("error" in image) return fail(image.error);

  const warnings = b.type === "healthcare" ? medicalWarnings([text, event?.title ?? ""].join(" ")) : [];
  const posts = await db.getPosts(scope);
  const p: PostDraft = { id: randomUUID(), text, kind, scheduledFor, scheduledAt, callToAction: cta.value, event, offer, imageUrl: image.value, status: "draft", warnings, createdAt: new Date().toISOString() };
  await db.savePosts(scope, [p, ...posts]);
  revalidatePath("/app/posts");
  return { ok: warnings.length ? "Saved as a draft. Read the notes before you approve it." : "Saved as a draft.", saved: Date.now() };
}

/** Approve, publish, delete and edit buttons on a saved post (plain form, no message shown). */
export async function postItemAction(fd: FormData): Promise<void> {
  await postItem(fd);
}

/** The edit form on a saved post. Same logic as postItemAction, but returns a message to show. */
export async function editPostAction(_: FormState, fd: FormData): Promise<FormState> {
  fd.set("intent", "edit");
  return postItem(fd);
}

async function postItem(fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const id = String(fd.get("id"));
  const intent = String(fd.get("intent"));
  let posts = await db.getPosts(scope);
  if (intent === "delete") {
    posts = posts.filter((p) => p.id !== id);
    await cancelMatching(user.id, schedulePrefix(scope.loc, id), "The post was deleted.");
  }
  const p = posts.find((x) => x.id === id);
  if (intent === "edit") {
    if (!p) return { error: "That post no longer exists. Reload the page." };
    const text = String(fd.get("text") ?? "").trim();
    // Same length rules as a new post.
    if (text.length < 10) return { error: "Write at least 10 characters." };
    if (text.length > 1500) return { error: "Google posts can be at most 1500 characters." };
    const b = await db.getBusiness(scope);
    // The schedule can be changed (or cleared) in the same form.
    let scheduledFor = p.scheduledFor, scheduledAt = p.scheduledAt;
    if (fd.has("scheduledFor")) {
      scheduledFor = String(fd.get("scheduledFor") ?? "").trim() || undefined;
      if (scheduledFor && !isLocalDateTime(scheduledFor)) return { error: "Choose a valid date and time for the schedule, or leave it empty." };
      scheduledAt = scheduledFor ? toUtc(scheduledFor, fd.get("tz")) : undefined;
      if (scheduledFor && !scheduledAt) return { error: "Your time zone could not be read. Reload the page and try again." };
      if (scheduledAt && scheduledAt !== p.scheduledAt && Date.parse(scheduledAt) < Date.now() + 60_000) return { error: "Choose a time in the future for the schedule." };
    }
    if (text === p.text && scheduledAt === p.scheduledAt) return { ok: "No changes to save." };
    // Any queued publication of the old version is cancelled; the post is approved (and queued) again.
    await cancelMatching(user.id, schedulePrefix(scope.loc, p.id), "The post was edited after it was scheduled.");
    p.scheduledFor = scheduledFor;
    p.scheduledAt = scheduledAt;
    p.text = text;
    p.status = "draft"; // an edited post must be approved again; a published one keeps its Google name for updating
    p.publishError = undefined;
    p.warnings = b?.type === "healthcare" ? medicalWarnings([text, p.event?.title ?? ""].join(" ")) : [];
    await db.savePosts(scope, posts);
    revalidatePath("/app/posts");
    return { ok: p.googleName ? "Changes saved. Approve them, then publish the changes to Google." : "Changes saved. The post is a draft again." };
  }
  if (p && intent === "approve") {
    p.status = "approved";
    p.publishError = undefined;
    // A future time puts the post in the publishing queue; a time already passed is never published silently.
    if (p.scheduledAt && Date.parse(p.scheduledAt) > Date.now()) {
      // The Google location it is scheduled for travels with the job: re-linking this business later never redirects it.
      const g = await db.getGoogle(scope);
      const target = live(g) ? `${g.accountName}/${g.locationName}` : "";
      await enqueue(user.id, { kind: "publish_post", loc: scope.loc, key: scheduleKey(scope.loc, p), runAt: new Date(p.scheduledAt), payload: { postId: p.id, scheduledAt: p.scheduledAt, ...(target ? { target } : {}) } });
    } else if (p.scheduledAt) {
      p.publishError = "The scheduled time has passed. Publish it now, or edit it to choose a new time.";
    }
  }
  if (p && intent === "publish") {
    const r = await publishPost(scope, p);
    // The post stays approved after a failure so the owner can try again; the reason is shown on the post.
    if (r.ok) Object.assign(p, r.post);
    else p.publishError = r.reason;
    if (r.ok && p.scheduledAt) await cancelJobs(user.id, scheduleKey(scope.loc, p), "Published by hand before the scheduled time.");
  }
  await db.savePosts(scope, posts);
  revalidatePath("/app/posts");
  return {};
}

/* ---------------- ChatGPT guide ---------------- */
export async function toggleGuideAction(fd: FormData) {
  const { user, scope } = await requireScope();
  const g = await db.getProgress(scope);
  const key = String(fd.get("key"));
  if (!CHATGPT_PREPARE.some((i) => i.key === key)) return;
  g.done = { ...g.done, [key]: !g.done[key] };
  await db.saveProgress(scope, g);
  revalidatePath("/app/chatgpt-guide");
}

export async function saveGuideNotesAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const g = await db.getProgress(scope);
  g.notes = String(fd.get("notes") ?? "").slice(0, 4000);
  await db.saveProgress(scope, g);
  revalidatePath("/app/chatgpt-guide");
  return { ok: "Notes saved." };
}

const insightSchema = z.object({
  date: z.string().min(1, "Choose the date."),
  label: z.string().trim().min(2, "Say what the number is.").max(80),
  value: z.string().trim().min(1, "Enter the value.").max(40),
});

export async function addInsightAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const parsed = insightSchema.safeParse(Object.fromEntries(fd));
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  const g = await db.getProgress(scope);
  g.insights = [parsed.data, ...g.insights].slice(0, 50);
  await db.saveProgress(scope, g);
  revalidatePath("/app/chatgpt-guide");
  return { ok: "Added." };
}

/**
 * Insights have no ids, so an entry is addressed by its position in the signed-in user's own list.
 * The form also sends the entry as it was shown; if the list changed since the page loaded, nothing is changed.
 */
async function findInsight(scope: Scope, fd: FormData) {
  const g = await db.getProgress(scope);
  const n = Number(fd.get("index"));
  const cur = Number.isInteger(n) && n >= 0 ? g.insights[n] : undefined;
  const same = cur && cur.date === fd.get("origDate") && cur.label === fd.get("origLabel") && cur.value === fd.get("origValue");
  return { g, n, found: Boolean(same) };
}

export async function editInsightAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const parsed = insightSchema.safeParse({ date: fd.get("date"), label: fd.get("label"), value: fd.get("value") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) };
  const { g, n, found } = await findInsight(scope, fd);
  if (!found) return { error: "This entry changed or was removed. Reload the page and try again." };
  g.insights[n] = parsed.data;
  await db.saveProgress(scope, g);
  revalidatePath("/app/chatgpt-guide");
  return { ok: "Saved." };
}

export async function deleteInsightAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  const { g, n, found } = await findInsight(scope, fd);
  if (!found) return { error: "This entry changed or was removed. Reload the page and try again." };
  g.insights.splice(n, 1);
  await db.saveProgress(scope, g);
  revalidatePath("/app/chatgpt-guide");
  return {};
}

/* ---------------- Google Places ---------------- */
/** Business finder: up to 5 Google listings for a name, city and optional state, labelled for the owner to choose from. */
export async function searchPlacesAction(name: string, city: string, state = ""): Promise<{ error?: string; note?: string; matches?: DiscoveryMatch[] }> {
  const { user, scope } = await requireScope();
  name = String(name ?? "").trim().slice(0, 120);
  city = String(city ?? "").trim().slice(0, 120);
  state = String(state ?? "").trim().slice(0, 60);
  if (name.length < 2 && city.length < 2) return { error: "Enter your business name and city first." };
  if (name.length < 2) return { error: "Enter your business name first." };
  if (city.length < 2) return { error: "Enter the city or area first." };
  if (!env.placesConfigured()) return { error: "Searching Google is not available right now. Enter your Place ID manually instead." };
  const wait = await placesBudget(user.id);
  if (wait) return { error: wait };
  try {
    const matches = labelMatches(name, await findPlaces(name, city, state));
    // Google often suggests loosely related places when nothing has the name; say so plainly.
    if (matches.length && matches.every((m) => m.match === "different"))
      return { matches, note: "Google found no business with this name. These are other places it suggested; select one only if it is really yours, or try a different spelling." };
    return matches.length
      ? { matches }
      : { error: "Google found no business with that name in that city. Check the spelling, try a shorter name or a nearby area, add the state, or enter your Place ID manually." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The search failed. Try again." };
  }
}

const placeIdInput = z.string().trim().refine((v) => validPlaceId(v), "That is not a Google Place ID. Place IDs look like ChIJ… and have no spaces or symbols.");

/** One listing's name and address, fetched fresh, to show the saved listing or check a typed Place ID. */
export async function lookupPlaceAction(placeId: string): Promise<{ place?: PlaceSummary; error?: string; notFound?: boolean }> {
  const { user, scope } = await requireScope();
  const id = placeIdInput.safeParse(placeId);
  if (!id.success) return { error: id.error.issues[0].message };
  if (!env.placesConfigured()) return { error: "Google cannot be checked right now." };
  const wait = await placesBudget(user.id);
  if (wait) return { error: wait };
  try {
    return { place: await placeSummary(id.data) };
  } catch (e) {
    if (isNotFound(e)) return { notFound: true, error: "Google has no listing with this Place ID. Check it, or search for your business instead." };
    return { error: e instanceof Error ? e.message : "Google could not be checked." };
  }
}

export type SavePlaceResult = { ok?: string; error?: string; needsConfirm?: boolean; canForce?: boolean; place?: PlaceSummary };

/**
 * Saves the Google listing for an existing business (Settings). Only the Place ID changes: name, category, city,
 * history and recommendations are kept. Replacing a saved listing needs `replace`; a typed ID is checked with
 * Google first, and can be saved unchecked (`force`) only when Google could not be reached, never when it says
 * the place does not exist.
 */
export async function savePlaceIdAction(placeId: string, opts: { replace?: boolean; force?: boolean } = {}): Promise<SavePlaceResult> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const id = placeIdInput.safeParse(placeId);
  if (!id.success) return { error: id.error.issues[0].message };
  // Once a Business Profile location with a Place ID is chosen, the listing follows that location.
  const conn = await db.getGoogle(scope);
  if (live(conn) && conn.locationPlaceId && conn.locationPlaceId === b.placeId && id.data !== b.placeId) {
    return { error: "Your listing follows your Google Business Profile location. Change the location in Settings to use a different listing." };
  }
  if (b.placeId && b.placeId !== id.data && !opts.replace) return { needsConfirm: true };
  let place: PlaceSummary | undefined;
  if (env.placesConfigured() && !opts.force) {
    const wait = await placesBudget(user.id);
    if (wait) return { error: wait, canForce: true };
    try {
      place = await placeSummary(id.data);
    } catch (e) {
      if (isNotFound(e)) return { error: "Google has no listing with this Place ID. Check it, or search for your business instead." };
      return { error: `${e instanceof Error ? e.message : "Google could not be checked."} You can save the ID without checking.`, canForce: true };
    }
  }
  if (b.placeId !== id.data) {
    // Earlier measurements stay, labelled with the old listing, so they are never shown as the new one's.
    if (b.placeId) await relabelHistory(scope, b.placeId);
    b.placeId = id.data;
    await db.saveBusiness(scope, b);
    revalidatePath("/app", "layout");
  }
  return { ok: place ? "Google listing saved." : "Place ID saved without checking it with Google.", place };
}

export type AuditState = { error?: string; name?: string; score?: number; previous?: number; items?: AuditItem[]; checklist?: Record<string, GoogleVerdict> };

export async function profileAuditAction(_: AuditState, __: FormData): Promise<AuditState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b?.placeId || !validPlaceId(b.placeId)) return { error: "Add your Google Place ID in Settings first." };
  const wait = await placesBudget(user.id);
  if (wait) return { error: wait };
  try {
    const r = await profileAudit(b.placeId, b);
    // Our own score, points per item and checklist verdicts only; Google's values are not kept.
    const items = Object.fromEntries(r.items.map((i) => [i.key, i.points]));
    const previous = await recordAudit(scope, { score: r.score, at: new Date().toISOString(), items, checklist: r.checklist, placeId: b.placeId });
    revalidatePath("/app", "layout");
    return { ...r, previous };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The profile audit failed." };
  }
}

/* ---------------- Keywords and competitors ---------------- */

/** The connected Business Profile's own category and description, when it is this listing's. */
async function ownProfile(scope: Scope, b: Business) {
  const g = await db.getGoogle(scope), p = live(g) && g.profile?.location === g.locationName ? g.profile : undefined;
  return p && (!p.placeId || p.placeId === b.placeId) ? { category: p.category, description: p.description } : undefined;
}

const SWITCHED = "You switched to another business in the meantime. Reload the page and try again.";
export type IdeasState = { error?: string; ideas?: KeywordIdeas };

/** Claude suggests the searches this business should be found for. Nothing is saved until the owner chooses. */
export async function keywordIdeasAction(loc: string): Promise<IdeasState> {
  const { user, scope } = await requireScope();
  if (loc !== scope.loc) return { error: SWITCHED };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  if (!env.anthropicConfigured()) return { error: "Claude is not available right now. Type your own keywords below." };
  const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
  if (!rl.ok) return { error: waitMessage("AI requests", rl.retryAfterSec) };
  try {
    return { ideas: await suggestKeywords(b, await ownProfile(scope, b)) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Claude could not suggest keywords. Type your own below." };
  }
}

/** Counts paid Google searches for keyword research. Returns why not, or null. */
async function keywordBudget(userId: string, n: number): Promise<string | null> {
  const limit = keywordLimit(), key = `keywords:${userId}`, r = await takeShared(key, limit, n);
  if (r.ok) return null;
  const { left, resetSec } = await quotaLeft(key, limit), hours = Math.max(1, Math.ceil(resetSec / 3600));
  return `You have reached GMBmirror's limit of ${limit.limit} keyword searches a day. This needs ${n}, and ${left} ${left === 1 ? "is" : "are"} left. The count starts again in about ${hours} hour${hours === 1 ? "" : "s"}.`;
}

export type RanksState = { error?: string; /** Fresh from Google, for this page view only. */ views?: KeywordView[]; failed?: string[] };

/** Saves the chosen keywords and checks the owner's position for each. */
export async function checkKeywordsAction(loc: string, chosen: string[]): Promise<RanksState> {
  const { user, scope } = await requireScope();
  if (loc !== scope.loc) return { error: SWITCHED };
  const b = await db.getBusiness(scope);
  if (!b?.placeId || !validPlaceId(b.placeId)) return { error: "Add your Google Place ID in Settings first." };
  const phrases = cleanPhrases(Array.isArray(chosen) ? chosen.filter((x) => typeof x === "string") : []);
  if (!phrases.length) return { error: "Choose or type at least one keyword." };
  await db.saveBusiness(scope, { ...b, keywords: phrases });
  const wait = await keywordBudget(user.id, phrases.length);
  if (wait) { revalidatePath("/app/competitors"); return { error: wait }; }
  try {
    const r = await keywordRanks(b.placeId, b.location, phrases);
    // Google does not charge for a search it did not answer.
    if (r.failed.length) await refundShared(`keywords:${user.id}`, r.failed.length);
    const keywords = r.views.map(({ phrase, position, compared, metrics, returned, above, category }) => ({ phrase, position, compared, metrics, returned, ...(above ? { above } : {}), ...(category ? { category } : {}) }));
    const best = Math.min(...keywords.map((k) => k.position ?? Infinity));
    // Positions and counts only; names, ratings and other Google values are not kept.
    await recordComparison(scope, { at: new Date().toISOString(), query: researchQuery(b), position: Number.isFinite(best) ? best : null, compared: r.compared, metrics: r.metrics, keywords, repeated: r.repeated, ...(r.failed.length ? { failed: r.failed } : {}), placeId: b.placeId });
    revalidatePath("/app", "layout");
    return { views: r.views, failed: r.failed };
  } catch (e) {
    await refundShared(`keywords:${user.id}`, phrases.length);
    return { error: e instanceof Error ? e.message : "Your keywords could not be checked." };
  }
}

/** Who Google shows for one of the owner's saved keywords, read again after the page was reloaded. */
export async function keywordBusinessesAction(loc: string, phrase: string): Promise<{ error?: string; view?: KeywordView }> {
  const { user, scope } = await requireScope();
  if (loc !== scope.loc) return { error: SWITCHED };
  const b = await db.getBusiness(scope);
  const mine = b?.keywords?.find((k) => k === phrase);
  if (!b?.placeId || !validPlaceId(b.placeId) || !mine) return { error: "This keyword is no longer in your list. Reload the page." };
  const wait = await keywordBudget(user.id, 1);
  if (wait) return { error: wait };
  try {
    return { view: (await keywordRanks(b.placeId, b.location, [mine])).views[0] };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The businesses could not be loaded." };
  }
}

/** Claude's plan for the latest keyword check. Written once and saved with it. */
export async function keywordPlanAction(loc: string): Promise<FormState> {
  const { user, scope } = await requireScope();
  if (loc !== scope.loc) return { error: SWITCHED };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const snap = historyFor(await db.getPlaces(scope), b.placeId, researchQuery(b)).competitors?.[0];
  if (!snap?.keywords?.length) return { error: "Check your rankings first." };
  if (snap.plan) return { ok: "Ready." };
  if (!env.anthropicConfigured()) return { error: "Claude is not available right now." };
  const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
  if (!rl.ok) return { error: waitMessage("AI requests", rl.retryAfterSec) };
  try {
    const facts = researchFacts(b, categoryInfo(b.category, b.type).about, snap.keywords, await ownProfile(scope, b), snap.repeated);
    await recordPlan(scope, snap, await planKeywords(b, facts));
    revalidatePath("/app/competitors");
    return { ok: "Ready." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Claude could not write the plan." };
  }
}

export type GridState = { error?: string; ok?: string; needsCentre?: boolean; scanId?: string; /** Who leads around the owner, with counts: for this page view only, never stored. */ leaders?: GridLeader[] };

/** The owner's scan button. Everything about the scan itself is in visibility-scan.ts, shared with background jobs. */
export async function rankScanAction(_: GridState, fd: FormData): Promise<GridState> {
  const { scope } = await requireScope();
  const r = await runVisibilityScan(scope, { keyword: String(fd.get("keyword") ?? ""), trigger: "manual" });
  if (!r.ok) return { error: r.error, needsCentre: r.reason === "centre" };
  revalidatePath("/app/local-visibility");
  const why = r.quota ? "Google's own quota ran out (not your GMBmirror limit), so" : "Google did not answer, so";
  const failed = r.failed ? ` ${why} ${r.failed} of ${GRID_SIZE ** 2} spots were not measured and are marked "?".` : "";
  return { scanId: r.scanId, leaders: r.leaders, ok: `Scan saved.${failed} ${r.left} scan${r.left === 1 ? "" : "s"} left today.` };
}

/** Claude's reading of one saved scan of the current listing. Written once and saved with the scan. */
export async function readScanAction(scanId: string): Promise<FormState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first." };
  const h = historyFor(await db.getPlaces(scope), b.placeId, researchQuery(b));
  const scan = h.scans.find((s) => s.id === scanId);
  if (!scan) return { error: "That scan is no longer available. Reload the page." };
  if (scan.reading) return { ok: "Ready." };
  if (!conclusive(scan)) return { error: "Google answered at too few points to draw conclusions. Run the scan again." };
  if (!env.anthropicConfigured()) return { error: "Claude is not available right now." };
  const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
  if (!rl.ok) return { error: waitMessage("AI requests", rl.retryAfterSec) };
  const facts = scanFacts(b, categoryInfo(b.category, b.type).about, scan, {
    previous: previousOf(h.scans, scan), audit: h.profileScores[0], comparison: h.competitors?.[0],
    scanned: [...new Set(h.scans.map((s) => s.keyword))].slice(0, 10),
  });
  try {
    await recordReading(scope, scan.id, await readScan(b, facts));
    revalidatePath("/app/local-visibility");
    return { ok: "Ready." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Claude could not read this scan." };
  }
}

/** The owner confirms where the business is, for a listing without a public address. Used only for that listing. */
export async function confirmCentreAction(_: FormState, fd: FormData): Promise<FormState> {
  const { scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b?.placeId || !validPlaceId(b.placeId)) return { error: "Add your Google Place ID in Settings first." };
  const r = parsePoint(String(fd.get("point") ?? "").slice(0, 80));
  if ("error" in r) return { error: r.error };
  if (fd.get("confirm") !== "on") return { error: "Tick the box to confirm that this is where your business is." };
  await recordOwnCentre(scope, b.placeId, r.point);
  revalidatePath("/app/local-visibility");
  return { ok: "Location confirmed. Scan your area now." };
}

/* ---------------- Business Profile insights ---------------- */
export async function refreshInsightsAction(): Promise<FormState> {
  const { user, scope } = await requireScope();
  const rl = await takeShared(`gbp-refresh:${user.id}`, LIMITS.gbpRefreshPerUser);
  if (!rl.ok) return { error: waitMessage("updates", rl.retryAfterSec) };
  const { error } = await refreshInsights(scope);
  revalidatePath("/app/google-profile");
  return error ? { error } : { ok: "Insights updated from Google." };
}

/** Asks Claude to explain the current performance numbers; saved with them, so it is not written twice. */
export async function explainInsightsAction(): Promise<FormState> {
  const { user, scope } = await requireScope();
  const [b, conn] = await Promise.all([db.getBusiness(scope), db.getGoogle(scope)]);
  const ins = conn?.insights;
  if (!b || !conn || !ins) return { error: "Load the insights from Google first." };
  if (ins.explanation) return { ok: "Explained." };
  const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
  if (!rl.ok) return { error: waitMessage("AI requests", rl.retryAfterSec) };
  const label: Record<string, string> = { searchViews: "Search views", mapsViews: "Maps views", calls: "Calls", website: "Website clicks", directions: "Direction requests", messages: "Message clicks", bookings: "Bookings" };
  const facts = Object.keys(label).map((k) => {
    const g = k as keyof typeof ins.current.totals;
    return ins.reported && !ins.reported.includes(g) ? `${label[k]}: not reported` : `${label[k]}: ${ins.current.totals[g]} (previous 28 days: ${ins.previous.totals[g]})`;
  }).join("\n") + (ins.monthly?.length ? `\nMonthly profile views: ${ins.monthly.map((m) => `${m.month} ${m.totals.searchViews + m.totals.mapsViews}`).join(", ")}` : "");
  try {
    const text = await explainInsights(b, `Period ${ins.current.start} to ${ins.current.end}.\n${facts}`);
    await db.updateGoogle(scope, conn.connectedAt, (cur) => (cur.insights?.at === ins.at ? { ...cur, insights: { ...cur.insights, explanation: { at: new Date().toISOString(), text } } } : cur));
    revalidatePath("/app/google-profile");
    return { ok: "Explained." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not explain the numbers." };
  }
}

/* ---------------- Settings ---------------- */
export async function deleteAllDataAction() {
  const { user } = await requireScope();
  // Every location's Google access is cancelled (a sign-in shared by several locations once), then all data goes.
  const { ids } = await db.getLocations(user.id);
  const revoked: GoogleConnection[] = [];
  for (const loc of ids) {
    const conn = await db.getGoogle({ userId: user.id, loc });
    if (conn && !revoked.some((r) => sameGrant(r, conn))) {
      await revokeGoogle(conn); // best effort; the tokens are deleted below either way
      revoked.push(conn);
    }
  }
  await db.deleteAccountData(user.id);
  revalidatePath("/app", "layout");
  redirect("/app/onboarding");
}

/**
 * Deletes the whole account: cancels Google access for every connection, deletes all stored data in every location
 * (jobs, reports, tokens, preferences and email log included) and the sign-in account itself, then signs out.
 * The owner types their email address to confirm. The confirmation page and email say only what was really done.
 */
export async function deleteAccountAction(_: FormState, fd: FormData): Promise<FormState> {
  // Confirmed with the Auth server, not only the session token: this is irreversible.
  const user = await requireVerifiedUser();
  const typed = String(fd.get("confirmEmail") ?? "").trim().toLowerCase();
  const keep = { confirmEmail: String(fd.get("confirmEmail") ?? "") };
  if (!typed || typed !== user.email.trim().toLowerCase()) return { fieldErrors: { confirmEmail: "Type your account email address exactly to confirm." }, values: keep };
  if (fd.get("understand") !== "on") return { fieldErrors: { understand: "Tick the box to confirm you understand this cannot be undone." }, values: keep };
  const { ids } = await db.getLocations(user.id);
  const grants: GoogleConnection[] = [];
  for (const loc of ids) {
    const conn = await db.getGoogle({ userId: user.id, loc });
    if (conn && !grants.some((g) => sameGrant(g, conn))) grants.push(conn);
  }
  let googleRevoked = 0, googleFailed = 0;
  for (const g of grants) (await revokeGoogle(g)) ? googleRevoked++ : googleFailed++;
  await db.deleteAccountData(user.id);
  await clearShared(`reset:email:${user.email.trim().toLowerCase()}`).catch(() => undefined);
  const loginDeleted = await deleteLogin(user.id);
  if (!loginDeleted) {
    return { error: `Your data was deleted, but the sign-in account could not be removed right now. Nothing else is stored. Write to ${BRAND_EMAIL} and we will remove it.` };
  }
  const email = user.email;
  after(() => notifyAccountDeleted(email, { googleRevoked, googleFailed }).then(() => undefined, () => undefined));
  redirect(`/account-deleted?google=${grants.length === 0 ? "none" : googleFailed ? "partial" : "revoked"}`);
}

/* ---------------- Growth recommendations and action plans ---------------- */

export type GrowthRefresh = { status: "fresh" | "updated" | "rules" | "no-data" | "error"; message?: string };

/**
 * Asks Claude for new recommendations when the data behind them changed. Called by the dashboard after it has
 * rendered with the rules, so the page never waits for Claude. Does nothing when the cached set is current.
 */
export async function refreshGrowthAction(force = false): Promise<GrowthRefresh> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  if (!b) return { status: "no-data" };
  const { view, growth } = await loadGrowth(scope, b);
  if (!view.hasSignals || !view.candidates.length) return { status: "no-data" };
  if (!force && growth.cache?.fingerprint === view.fingerprint) return { status: growth.cache.source === "ai" ? "fresh" : "rules" };
  if (!env.anthropicConfigured()) return { status: "rules", message: "AI recommendations are not available right now." };
  const rl = await takeShared(`growth:${user.id}`, LIMITS.growthPerUser);
  if (!rl.ok) return { status: "rules", message: waitMessage("recommendation updates", rl.retryAfterSec) };
  let recs = null;
  let message: string | undefined;
  try {
    recs = await aiGrowthRecommendations(b, view);
    if (!recs) message = "Claude's answer could not be used, so the standard recommendations are shown.";
  } catch (e) {
    message = e instanceof Error ? e.message : "Claude could not be reached.";
  }
  // Saved either way, so a failed attempt is not repeated on every visit until the data changes again.
  growth.cache = { fingerprint: view.fingerprint, at: new Date().toISOString(), source: recs ? "ai" : "rules", recs: recs ?? view.rules };
  await db.saveGrowth(scope, growth);
  revalidatePath("/app");
  return recs ? { status: "updated" } : { status: "error", message };
}

const actionIdSchema = z.string().regex(/^[a-z_]{2,40}$/);

/** Marks an action done (or not). For owner-only checklist items it also ticks the checklist, as the owner asked. */
export async function setActionDoneAction(fd: FormData) {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  const id = actionIdSchema.safeParse(fd.get("id"));
  if (!b || !id.success) return;
  const done = fd.get("done") === "true";
  const { view, growth } = await loadGrowth(scope, b);
  const c = view.candidates.find((x) => x.id === id.data);
  growth.completed = growth.completed.filter((x) => x.id !== id.data);
  if (done) {
    // The title the owner saw (Claude's wording if it was shown), else the standard one.
    const title = String(fd.get("title") ?? "").trim().slice(0, 120) || c?.title || id.data;
    growth.completed = [{ id: id.data, title, at: new Date().toISOString() }, ...growth.completed].slice(0, 50);
    if (c?.checklistKey) {
      b.audit = { ...b.audit, [c.checklistKey]: true };
      await db.saveBusiness(scope, b);
    }
  }
  await db.saveGrowth(scope, growth);
  revalidatePath("/app", "layout");
}

export type DraftState = { error?: string; text?: string; warnings?: string[] };

/** Drafts content for an action plan with Claude. The owner reviews and copies it; nothing is published. */
export async function draftActionContentAction(_: DraftState, fd: FormData): Promise<DraftState> {
  const { user, scope } = await requireScope();
  const b = await db.getBusiness(scope);
  const id = actionIdSchema.safeParse(fd.get("id"));
  if (!b || !id.success) return { error: "That action could not be found." };
  const { view, growth } = await loadGrowth(scope, b);
  const c = view.candidates.find((x) => x.id === id.data) ?? growth.cache?.recs.find((x) => x.id === id.data);
  if (!c?.contentKind) return { error: "There is no content to draft for this action." };
  const rl = await takeShared(`draft:${user.id}`, LIMITS.draftPerUser);
  if (!rl.ok) return { error: waitMessage("drafts", rl.retryAfterSec) };
  try {
    const text = await draftActionContent(b, c.contentKind);
    const warnings = b.type === "healthcare" ? medicalWarnings(text) : [];
    growth.drafts = { ...growth.drafts, [id.data]: { text, at: new Date().toISOString(), warnings } };
    await db.saveGrowth(scope, growth);
    revalidatePath(`/app/actions/${id.data}`);
    return { text, warnings };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not draft the content." };
  }
}


/* ---------------- Email ---------------- */

/** The owner's email choices (Settings > Email notifications). Security notices are always sent. */
export async function saveNotificationPrefsAction(_: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser();
  const on = (k: string) => fd.get(k) === "on";
  await savePrefs(user.id, { reportEmails: on("reportEmails"), jobAlerts: on("jobAlerts"), postPublished: on("postPublished") });
  revalidatePath("/app/settings");
  return { ok: "Email choices saved." };
}

/** Emails one of the current location's reports, as a PDF, to the account's own address. */
export async function emailReportAction(_: FormState, fd: FormData): Promise<FormState> {
  const { user, scope } = await requireScope();
  if (!emailConfigured()) return { error: "Email is not set up on this server yet, so nothing was sent. Download the PDF instead." };
  const r = (await savedReports(scope)).find((x) => x.id === String(fd.get("id") ?? ""));
  if (!r) return { error: "Report not found." };
  const budget = await takeShared(`report-email:${user.id}`, LIMITS.reportEmailPerUser);
  if (!budget.ok) return { error: waitMessage("report emails", budget.retryAfterSec) };
  const out = await notifyReport(scope, r, true);
  if (out.status === "accepted") return { ok: `Sent to ${user.email}. Resend accepted it for delivery; check your inbox and spam folder in a few minutes.` };
  if (out.status === "failed") return { error: `The email could not be sent: ${out.error}` };
  return { error: out.status === "skipped" ? `Not sent: ${out.reason}` : "Email is not set up on this server yet, so nothing was sent." };
}

const contactSchema = z.object({
  name: z.string().trim().min(1, "Enter your name.").max(100),
  email: emailSchema,
  topic: z.enum(["Question", "Problem or bug", "Billing", "Privacy or data", "Other"], { message: "Choose a topic." }),
  message: z.string().trim().min(10, "Write at least a sentence.").max(5000, "Keep it under 5,000 characters."),
});

/** The public contact form. Sent to the support address only when email is set up; never claims otherwise. */
export async function contactAction(_: FormState, fd: FormData): Promise<FormState> {
  // A field people never see: automated form fillers complete it, and get the normal answer with nothing sent.
  if (String(fd.get("website") ?? "").trim()) return { ok: "Thank you. Your message was sent." };
  const parsed = contactSchema.safeParse({ name: fd.get("name"), email: fd.get("email"), topic: fd.get("topic"), message: fd.get("message") });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values: vals(fd) };
  if (!emailConfigured()) return { error: `The contact form is not connected to email yet. Please write to ${BRAND_EMAIL} directly.`, values: vals(fd) };
  const ip = await takeShared(`contact:ip:${await clientIp()}`, LIMITS.contactPerIp);
  if (!ip.ok) return { error: waitMessage("messages", ip.retryAfterSec), values: vals(fd) };
  const user = await getUser();
  const out = await sendSupportMessage({ ...parsed.data, userId: user?.id });
  if (out.status === "accepted") return { ok: "Thank you. Your message was sent. We answer by email, usually within two working days." };
  return { error: `Your message could not be sent right now. Please write to ${BRAND_EMAIL} directly.`, values: vals(fd) };
}

/* ---------------- Citation Audit ---------------- */

export type CitationState = FormState & { seen?: Record<string, Seen>; failed?: string[] };

const citationSchema = z.object({
  name: z.string().trim().min(2, "Enter the business name.").max(120),
  address: z.string().trim().min(8, "Enter the full address with its PIN code. Without it nothing can be compared.").max(300),
  phone: z.string().trim().max(60).refine((v) => !v || phonesIn(v).length > 0, "Enter a 10-digit phone number, or leave this empty."),
  website: websiteField,
});

/** Tabs opened before the owner switched business must not act on the one now shown. */
const otherLocation = (scope: Scope, fd: FormData) => (fd.get("loc") === scope.loc ? null : SWITCHED);

/** Searches the chosen directories for the owner's listings. `only`: one directory ("Check again"). */
export async function startCitationAuditAction(prev: CitationState, fd: FormData): Promise<CitationState> {
  const { scope } = await requireScope();
  const values = { ...vals(fd, ["only"]), directory: fd.getAll("directory").join(",") }, only = fd.get("only"), seen = prev.seen;
  const moved = otherLocation(scope, fd);
  if (moved) return { error: moved, values, seen };
  const b = await db.getBusiness(scope);
  if (!b) return { error: "Add your business details first.", values, seen };
  const parsed = citationSchema.safeParse({ name: fd.get("name") ?? "", address: fd.get("address") ?? "", phone: fd.get("phone") ?? "", website: fd.get("website") ?? "" });
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error), values, seen };
  const directories = directoriesFor(b.type).filter((d) => (only ? only === d : fd.getAll("directory").includes(d)));
  if (!directories.length) return { error: "Choose at least one directory.", values, seen };
  if (!env.anthropicConfigured()) return { error: "Searching is not set up on this server (ANTHROPIC_API_KEY is missing).", values, seen };
  const r = await runCitationAudit(scope, { ...parsed.data, aliases: b.aliases, city: b.location }, directories);
  revalidatePath("/app/citation-audit");
  if ("error" in r) return { error: r.error, values, seen };
  const names = r.failed.map((d) => DIRECTORIES[d].label).join(", ");
  return { values, seen: { ...seen, ...r.seen }, failed: r.failed, ...(names ? { error: `Couldn't search ${names} this time. This says nothing about your listing there. Press Check again to retry.` } : { ok: "Search finished. Open each suggestion and tell us if it is yours." }) };
}

/** The owner's answer about one directory. Only these answers can confirm a listing or say that there is none. */
export async function answerCitationAction(_: FormState, fd: FormData): Promise<FormState> {
  const { scope } = await requireScope();
  const moved = otherLocation(scope, fd);
  if (moved) return { error: moved };
  const b = await db.getBusiness(scope);
  const d = fd.get("directory"), kind = fd.get("answer"), raw = String(fd.get("url") ?? "");
  if (!b || !isDirectory(d) || !directoriesFor(b.type).includes(d)) return { error: "Choose a directory from the list." };
  let answer: Answer;
  const check = fd.get("check");
  if (kind === "check") {
    const p = pastedUrl(raw, d);
    if ("error" in p || !isOwnerCheck(check)) return { error: "Choose one of the answers." };
    answer = { kind, url: p.url, check };
  } else if (kind === "not_listed" || kind === "undo") answer = { kind };
  else if (kind === "mine" || kind === "not_mine" || kind === "paste") {
    const p = pastedUrl(raw, d);
    if ("error" in p) return { error: p.error, values: { url: raw.slice(0, 500) } };
    answer = { kind, url: p.url };
  } else return { error: "Choose one of the answers." };
  let known = true;
  try {
    await db.updateCitations(scope, (cur) => {
      const next = afterAnswer(cur.directories[d], answer.kind === "check" ? { ...answer, details: cur.details } : answer, new Date().toISOString());
      known = Boolean(next);
      return next && { ...cur, directories: { ...cur.directories, [d]: next } };
    });
  } catch (e) {
    console.error("[citations] could not save an answer:", (e as Error).message);
    return { error: "Your answer could not be saved. Try again." };
  }
  revalidatePath("/app/citation-audit");
  return known ? {} : { error: "That suggestion has changed. Look at the list again." };
}
