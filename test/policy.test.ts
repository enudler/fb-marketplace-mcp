import { checkPublishLimit, validatePhotoBuffer } from "../src/policy.js";
import { describe, expect, it } from "vitest";
import {
  checkFloorPrice,
  checkRateLimit,
  detectScamSignals,
  isWithinSendWindow,
  parseSendHours,
} from "../src/policy.js";

const at = (time: string) => new Date(`2030-01-15T${time}:00Z`);

describe("send window", () => {
  it("includes the start and excludes the end", () => {
    expect(isWithinSendWindow(at("07:59"), "08:00-22:00", "UTC")).toBe(false);
    expect(isWithinSendWindow(at("08:00"), "08:00-22:00", "UTC")).toBe(true);
    expect(isWithinSendWindow(at("21:59"), "08:00-22:00", "UTC")).toBe(true);
    expect(isWithinSendWindow(at("22:00"), "08:00-22:00", "UTC")).toBe(false);
  });

  it("handles overnight windows and 24:00", () => {
    expect(isWithinSendWindow(at("23:00"), "20:00-06:00", "UTC")).toBe(true);
    expect(isWithinSendWindow(at("05:59"), "20:00-06:00", "UTC")).toBe(true);
    expect(isWithinSendWindow(at("06:00"), "20:00-06:00", "UTC")).toBe(false);
    expect(isWithinSendWindow(at("23:59"), "00:00-24:00", "UTC")).toBe(true);
    expect(parseSendHours("24:00-06:00")).toBeNull();
  });

  it("follows the time zone across a DST change", () => {
    const zone = "Europe/Berlin";
    expect(isWithinSendWindow(new Date("2030-03-30T07:00:00Z"), "08:00-09:00", zone)).toBe(true);
    expect(isWithinSendWindow(new Date("2030-04-01T07:00:00Z"), "08:00-09:00", zone)).toBe(false);
    expect(isWithinSendWindow(new Date("2030-04-01T06:00:00Z"), "08:00-09:00", zone)).toBe(true);
  });
});

describe("rate limit", () => {
  const now = 10_000_000;

  it("enforces the sliding hourly cap", () => {
    expect(checkRateLimit([now - 3_600_000], now, 1, 0)).toEqual({ allowed: true });
    expect(checkRateLimit([now - 3_599_999], now, 1, 0)).toEqual({
      allowed: false,
      reason: "hourly_cap",
      retryAfterMs: 1,
    });
    expect(checkRateLimit([], now, 0, 0)).toMatchObject({ allowed: false, reason: "hourly_cap" });
  });

  it("enforces the minimum gap", () => {
    expect(checkRateLimit([now - 20_000], now, 10, 20)).toEqual({ allowed: true });
    expect(checkRateLimit([now - 19_000], now, 10, 20)).toEqual({
      allowed: false,
      reason: "min_gap",
      retryAfterMs: 1000,
    });
  });
});

describe("floor price", () => {
  it("warns only below the floor", () => {
    expect(checkFloorPrice(99, { min_price: 100 })).toHaveLength(1);
    expect(checkFloorPrice(100, { min_price: 100 })).toEqual([]);
    expect(checkFloorPrice(101, { min_price: 100 })).toEqual([]);
    expect(checkFloorPrice(1, { min_price: null })).toEqual([]);
  });
});

describe("scam signals", () => {
  it.each([
    ["pay here https://pay.example.com/x", "off_platform_link"],
    ["message me on wa.me/000", "off_platform_link"],
    ["לחצו על הקישור", "off_platform_link"],
    ["send me the verification code you get", "verification_code_request"],
    ["תשלח לי את קוד אימות", "verification_code_request"],
    ["my courier will collect it", "courier_scheme"],
    ["אשלח שליח לאסוף", "courier_scheme"],
    ["I overpaid, please refund the difference", "overpayment"],
    ["שילמתי יותר, תחזיר לי את ההפרש", "overpayment"],
    ["can I use Zelle?", "payment_app_scheme"],
    ["אשלם בפייפאל", "payment_app_scheme"],
  ])("flags %s", (text, flag) => {
    expect(detectScamSignals(text)).toContain(flag);
  });

  it("stays quiet on benign text", () => {
    expect(detectScamSignals("")).toEqual([]);
    expect(detectScamSignals("Is this still available? I can pick up tomorrow.")).toEqual([]);
    expect(detectScamSignals("זה עדיין זמין? אפשר לאסוף מחר")).toEqual([]);
    expect(detectScamSignals("see https://www.facebook.com/marketplace/item/1/")).toEqual([]);
  });

  it("returns unique flags", () => {
    expect(detectScamSignals("telegram https://a.example.com and whatsapp")).toEqual(["off_platform_link"]);
  });
});

describe("checkPublishLimit", () => {
  const DAY = 86_400_000;
  const now = 10 * DAY;

  it("counts a rolling day", () => {
    expect(checkPublishLimit([], now, 1)).toEqual({ allowed: true });
    expect(checkPublishLimit([], now, 0)).toEqual({ allowed: false, retryAfterMs: DAY });
    expect(checkPublishLimit([now - DAY], now, 1)).toEqual({ allowed: true });
    expect(checkPublishLimit([now - DAY + 1], now, 1)).toEqual({ allowed: false, retryAfterMs: 1 });
    expect(checkPublishLimit([now - 10, now - 30, now - 20], now, 2)).toEqual({
      allowed: false,
      retryAfterMs: DAY - 20,
    });
  });
});

describe("validatePhotoBuffer", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const webp = Buffer.from("RIFF\0\0\0\0WEBP");

  it("accepts JPEG, PNG and WebP, up to the exact cap", () => {
    expect(validatePhotoBuffer(jpeg, 4)).toEqual({ ok: true, mimeType: "image/jpeg", ext: "jpg" });
    expect(validatePhotoBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 100)).toMatchObject({ ext: "png" });
    expect(validatePhotoBuffer(webp, 100)).toMatchObject({ ext: "webp" });
    expect(validatePhotoBuffer(jpeg, 3)).toEqual({ ok: false, reason: "too_large" });
  });

  it("rejects everything else without throwing", () => {
    expect(validatePhotoBuffer(Buffer.alloc(0), 100)).toEqual({ ok: false, reason: "empty" });
    const others = [Buffer.from("GIF89a"), Buffer.from("hello"), Buffer.from("RIFF\0\0\0\0WAVE"), Buffer.from("RIFF")];
    for (const bad of [...others, jpeg.subarray(0, 2), webp.subarray(0, 11)]) {
      expect(validatePhotoBuffer(bad, 100)).toEqual({ ok: false, reason: "unsupported_type" });
    }
  });
});
