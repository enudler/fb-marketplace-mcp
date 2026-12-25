/** Pure guardrail functions. The clock is always passed in. */

export interface SendHours {
  startMinute: number;
  endMinute: number;
}

/** Strict `HH:MM-HH:MM`; `24:00` is allowed only as the end. Returns null when invalid. */
export function parseSendHours(value: string): SendHours | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d:[0-5]\d|2[0-3]:[0-5]\d|24:00)$/.exec(value);
  if (!match) return null;
  const startMinute = Number(match[1]) * 60 + Number(match[2]);
  const [endHour, endMin] = match[3]!.split(":");
  const endMinute = Number(endHour) * 60 + Number(endMin);
  return startMinute === endMinute ? null : { startMinute, endMinute };
}

/** Start is inclusive, end exclusive. A start after the end means the window crosses midnight. */
export function isWithinSendWindow(now: Date, sendHours: string, timeZone: string): boolean {
  const window = parseSendHours(sendHours);
  if (!window) return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const minute = part("hour") * 60 + part("minute");
  const { startMinute, endMinute } = window;
  return startMinute < endMinute
    ? minute >= startMinute && minute < endMinute
    : minute >= startMinute || minute < endMinute;
}

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; reason: "hourly_cap" | "min_gap"; retryAfterMs: number };

const HOUR_MS = 3_600_000;

export function checkRateLimit(
  recentSendTimestampsMs: number[],
  nowMs: number,
  maxPerHour: number,
  minGapSeconds: number,
): RateLimitResult {
  const sorted = [...recentSendTimestampsMs].sort((a, b) => a - b);
  const last = sorted.at(-1);
  const gapWait = last === undefined ? 0 : Math.max(0, last + minGapSeconds * 1000 - nowMs);
  const inHour = sorted.filter((ts) => ts > nowMs - HOUR_MS);
  if (inHour.length >= maxPerHour) {
    const blocking = inHour[inHour.length - maxPerHour];
    const capWait = blocking === undefined ? HOUR_MS : blocking + HOUR_MS - nowMs;
    return { allowed: false, reason: "hourly_cap", retryAfterMs: Math.max(capWait, gapWait) };
  }
  return gapWait > 0 ? { allowed: false, reason: "min_gap", retryAfterMs: gapWait } : { allowed: true };
}

export function checkFloorPrice(offeredPrice: number, item: { min_price: number | null; currency?: string }): string[] {
  if (item.min_price === null || offeredPrice >= item.min_price) return [];
  const currency = item.currency ? ` ${item.currency}` : "";
  return [`offered price ${offeredPrice}${currency} is below the floor price ${item.min_price}${currency}`];
}

export type ScamFlag =
  | "off_platform_link"
  | "verification_code_request"
  | "courier_scheme"
  | "overpayment"
  | "payment_app_scheme";

// No \b around Hebrew: it only knows ASCII word characters.
const KEYWORDS: Record<ScamFlag, RegExp[]> = {
  off_platform_link: [
    /\b(click|open) (on )?(this|the) link\b/,
    /\bwhats ?app\b/,
    /\btelegram\b/,
    /קישור/,
    /וואטסאפ|ווטסאפ|טלגרם/,
  ],
  verification_code_request: [
    /\b(verification|security|confirmation|authentication) code\b/,
    /\bone[- ]?time (code|password|passcode|pin)\b/,
    /\botp\b/,
    /\b(\d|six)[- ]digit (code|number)\b/,
    /\b(send|tell|text|forward)( me)? (the|that|your) code\b/,
    /\bgoogle voice\b/,
    /קוד (ה)?אימות/,
    /קוד חד[- ]?פעמי/,
    /הקוד ש(קיבלת|נשלח)/,
  ],
  courier_scheme: [
    /\bcourier\b/,
    /\bshipping (agent|company)\b/,
    /\bmy (mover|driver|agent) will (pick|collect|come)/,
    /שליח/,
    /חברת (ה)?משלוחים/,
  ],
  overpayment: [
    /\bover[- ]?(pay|paid|payment)\b/,
    /\b(refund|send|return|wire)( me)?( back)? the (difference|extra|balance)\b/,
    /\bextra (money|amount|funds)\b/,
    /\b(cashier'?s|certified) che(ck|que)\b/,
    /\bmoney order\b/,
    /תשלום יתר/,
    /שילמתי יותר/,
    /את ההפרש/,
  ],
  payment_app_scheme: [
    /\bzelle\b/,
    /\bpay ?pal\b/,
    /\bcash ?app\b/,
    /\bwestern union\b/,
    /\bmoneygram\b/,
    /פיי ?פאל/,
    /ווסטרן יוניון/,
  ],
};

const URL_LIKE =
  /(?:https?:\/\/|www\.)[^\s<>"]+|(?<![\w@.-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|me|ly|co|il|info|xyz|link|app|gl|gd)(?![\w-])(?:\/[^\s<>"]*)?/g;

function isFacebookLink(link: string): boolean {
  try {
    const host = new URL(link.startsWith("http") ? link : `https://${link}`).hostname;
    return host === "facebook.com" || host.endsWith(".facebook.com");
  } catch {
    return false;
  }
}

/** Advisory only. English and Hebrew. */
export function detectScamSignals(text: string): ScamFlag[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const flags = (Object.keys(KEYWORDS) as ScamFlag[]).filter((flag) =>
    KEYWORDS[flag].some((pattern) => pattern.test(normalized)),
  );
  const hasForeignLink = (normalized.match(URL_LIKE) ?? []).some((link) => !isFacebookLink(link));
  if (hasForeignLink && !flags.includes("off_platform_link")) flags.unshift("off_platform_link");
  return flags;
}

const DAY_MS = 86_400_000;

export type PublishLimitResult = { allowed: true } | { allowed: false; retryAfterMs: number };

/** Rolling 24 hour window. A cap of 0 blocks everything. */
export function checkPublishLimit(
  recentPublishTimestampsMs: number[],
  nowMs: number,
  maxPerDay: number,
): PublishLimitResult {
  const inDay = recentPublishTimestampsMs.filter((ts) => ts > nowMs - DAY_MS).sort((a, b) => a - b);
  if (maxPerDay > 0 && inDay.length < maxPerDay) return { allowed: true };
  const blocking = maxPerDay > 0 ? inDay[inDay.length - maxPerDay] : undefined;
  return { allowed: false, retryAfterMs: blocking === undefined ? DAY_MS : blocking + DAY_MS - nowMs };
}

export type PhotoValidation =
  | { ok: true; mimeType: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" }
  | { ok: false; reason: "empty" | "too_large" | "unsupported_type" };

/** The type comes from the magic bytes, never from a file name. */
export function validatePhotoBuffer(buf: Buffer, maxBytes: number): PhotoValidation {
  if (buf.length === 0) return { ok: false, reason: "empty" };
  if (buf.length > maxBytes) return { ok: false, reason: "too_large" };
  const has = (offset: number, bytes: number[]) => bytes.every((byte, i) => buf[offset + i] === byte);
  if (has(0, [0xff, 0xd8, 0xff])) return { ok: true, mimeType: "image/jpeg", ext: "jpg" };
  if (has(0, [0x89, 0x50, 0x4e, 0x47])) return { ok: true, mimeType: "image/png", ext: "png" };
  // "RIFF" <size> "WEBP"
  if (has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x57, 0x45, 0x42, 0x50])) {
    return { ok: true, mimeType: "image/webp", ext: "webp" };
  }
  return { ok: false, reason: "unsupported_type" };
}
