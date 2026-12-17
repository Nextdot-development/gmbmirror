import { categoryInfo } from "./business";
import type { Business, GoogleConnection, ReplyLanguage } from "./types";

/**
 * Review Requests: the rules both the browser and the server use. No I/O, so it is unit tested directly.
 * The customer's name and number are only ever handled in the browser (components/ReviewRequests.tsx, review-list.ts).
 */

/** Tracked links are kept, and work, this long (review-links.ts). */
export const KEEP_DAYS = 90;
/** The overview counts this many days. */
export const COUNT_DAYS = 30;
/** Letters and digits only: "_" and "-" at the end of a link can be read as formatting in WhatsApp. */
export const CODE = /^[A-Za-z0-9]{12}$/;

/* ---------------- phone numbers ---------------- */

/** An Indian mobile number as +91 and 10 digits, or null. Accepts spaces, dashes, brackets and a leading 0, 91, +91 or 0091. */
export function indianMobile(raw: string): string | null {
  if (!/^[\d\s()+.-]+$/.test(raw.trim())) return null;
  const ten = raw.replace(/\D/g, "").replace(/^(?:0091|91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(ten) ? `+91${ten}` : null;
}

/** Only the last four digits are ever shown. */
export const maskPhone = (phone: string) => `•••••• ${phone.slice(-4)}`;

/** WhatsApp Click-to-Chat: opens the chat with the message typed in. The person sends it themselves. */
export const whatsappUrl = (phone: string, message: string) => `https://wa.me/${phone.replace(/\D/g, "")}?text=${encodeURIComponent(message)}`;

/* ---------------- the message ---------------- */

type Kind = "clinic" | "restaurant" | "salon" | "hotel" | "gym" | "other";
const KINDS: Record<string, Kind> = { Restaurant: "restaurant", Cafe: "restaurant", Salon: "salon", Spa: "salon", Hotel: "hotel", Gym: "gym" };

/** Clinics get the most neutral thanks: nothing about a treatment, a department or the reason for the visit. */
const THANKS: Record<ReplyLanguage, Record<Kind, string>> = {
  en: {
    clinic: "thank you for visiting {name}.", restaurant: "thank you for dining with us at {name}.", salon: "thank you for choosing {name}.",
    hotel: "thank you for staying with us at {name}.", gym: "thank you for being part of {name}.", other: "thank you for choosing {name}.",
  },
  hi: {
    clinic: "{name} आने के लिए धन्यवाद।", restaurant: "{name} में भोजन करने के लिए धन्यवाद।", salon: "{name} को चुनने के लिए धन्यवाद।",
    hotel: "{name} में ठहरने के लिए धन्यवाद।", gym: "{name} से जुड़ने के लिए धन्यवाद।", other: "{name} को चुनने के लिए धन्यवाद।",
  },
  hinglish: {
    clinic: "{name} aane ke liye dhanyavaad.", restaurant: "{name} mein khana khane ke liye dhanyavaad.", salon: "{name} ko chunne ke liye dhanyavaad.",
    hotel: "{name} mein theherne ke liye dhanyavaad.", gym: "{name} se judne ke liye dhanyavaad.", other: "{name} ko chunne ke liye dhanyavaad.",
  },
};
const FRAME: Record<ReplyLanguage, (thanks: string) => string> = {
  en: (t) => `Hello {customer}, ${t} If you have a minute, please share your experience on Google: {link}\n\nIf you do not want messages like this, just reply and tell us.`,
  hi: (t) => `नमस्ते {customer}, ${t} अगर आपके पास एक मिनट हो, तो कृपया Google पर अपना अनुभव साझा करें: {link}\n\nअगर आपको ऐसे संदेश नहीं चाहिए, तो बस जवाब में बता दें।`,
  hinglish: (t) => `Namaste {customer}, ${t} Agar aapke paas ek minute ho, toh please Google par apna experience share karein: {link}\n\nAgar aapko aise messages nahi chahiye, toh bas reply karke bata dein.`,
};

/** The standard message for the business's category and language. The same for every customer, whatever their experience. */
export function standardMessage(b: Pick<Business, "category" | "type" | "language">): string {
  const info = categoryInfo(b.category, b.type);
  const kind: Kind = b.type === "healthcare" ? "clinic" : KINDS[info.label] ?? "other";
  const lang = b.language ?? "en";
  return FRAME[lang](THANKS[lang][kind]);
}

/**
 * The text to send. Placeholders are filled in one pass, so a name containing "{link}" stays as typed. Without a
 * customer (the copy buttons and the QR card) the greeting simply has no name.
 */
export function fillMessage(template: string, v: { business: string; link: string; customer?: string }): string {
  const t = v.customer ? template : template.replace(/\s*\{customer\}/g, "");
  return t.replace(/\{(name|link|customer)\}/g, (_, k: string) => (k === "name" ? v.business : k === "link" ? v.link : v.customer ?? ""));
}

const INCENTIVE = /\b(discounts?|cash\s?back|coupons?|vouchers?|gifts?|rewards?|prizes?|freebies?|lucky draw|free (?!to\b)\w+|complimentary)\b|\d\s*% ?off|छूट|डिस्काउंट|इनाम|उपहार|मुफ़्त|मुफ्त|कूपन/i;
const ONLY_GOOD = /\b(5|five)[\s-]*stars?\b|⭐|★|\b(good|positive|great|best|nice|excellent|achh?a|badhiya)\s+(google\s+)?(reviews?|ratings?|feedback)\b|\bif you (were|are|feel|felt) (happy|satisfied)\b|\bif you (liked|loved|enjoyed)\b|अच्छा रिव्यू|पाँच सितारा|5 स्टार/i;
const HEALTH = /\b(treatments?|diagnos\w+|surger(y|ies)|operations?|procedures?|diseases?|illness|symptoms?|prescriptions?|departments?|medicines?|test results?|lab reports?|ilaa?j|bimari)\b|इलाज|बीमारी|ऑपरेशन|विभाग|दवा/i;

/** Why a message may not be saved, or undefined. Catches the obvious cases; it is not a compliance check. */
export function messageProblem(text: string, b: Pick<Business, "name" | "type">): string | undefined {
  // The business's own name may contain such a word ("Gift Gallery").
  const t = text.replaceAll(b.name, "");
  if (!text.includes("{link}")) return "Include {link} where the review link goes.";
  if (INCENTIVE.test(t)) return "Remove the offer or gift. Google does not allow anything in exchange for a review.";
  if (ONLY_GOOD.test(t)) return "Ask everyone for an honest review. Google does not allow asking only for good reviews or only happy customers.";
  if (b.type === "healthcare" && HEALTH.test(t)) return "Remove health details such as a treatment, department or test. Keep the message neutral.";
  return undefined;
}

/** The line under the printed QR code. */
export const qrCaption = (lang?: ReplyLanguage) =>
  lang === "hi" ? "Google पर अपना अनुभव साझा करने के लिए स्कैन करें" : lang === "hinglish" ? "Google par review dene ke liye scan karein" : "Scan to share your experience on Google";

/* ---------------- Google ---------------- */

const onGoogle = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "g.page" || u.hostname === "google.com" || u.hostname.endsWith(".google.com"));
  } catch { return false; }
};

/**
 * Where a customer writes the review. Google's own link for the connected profile when it is the same listing,
 * otherwise the link built from the Place ID. Null without a listing.
 */
export function reviewLink(b: Pick<Business, "placeId">, google?: Pick<GoogleConnection, "profile" | "locationName"> | null): string | null {
  const p = google?.profile;
  if (p?.reviewUri && p.location === google?.locationName && p.placeId && p.placeId === b.placeId && onGoogle(p.reviewUri)) return p.reviewUri;
  return b.placeId ? `https://search.google.com/local/writereview?placeid=${encodeURIComponent(b.placeId)}` : null;
}

/**
 * How Google's review total changed over the last COUNT_DAYS days, from the daily counts already saved. Null until
 * there are two. `since`: the count it is compared with (later than COUNT_DAYS ago while the history is short).
 */
export function reviewChange(stats: { at: string; count?: number }[], now = Date.now()): { change: number; since: string } | null {
  const known = stats.filter((s) => s.count !== undefined).sort((a, b) => a.at.localeCompare(b.at));
  if (known.length < 2) return null;
  const last = known[known.length - 1], start = now - COUNT_DAYS * 86_400_000;
  const base = known.filter((s) => Date.parse(s.at) <= start).pop() ?? known[0];
  return base === last ? null : { change: last.count! - base.count!, since: base.at };
}

/** Programs that open links to build a preview, WhatsApp's own included. They are not a customer opening the link. */
export const isPreviewBot = (userAgent: string | null) =>
  !userAgent || /whatsapp|facebookexternalhit|facebot|meta-external|telegrambot|twitterbot|slackbot|linkedinbot|discordbot|skypeuripreview|googlebot|bingbot|applebot|crawler|spider/i.test(userAgent);
