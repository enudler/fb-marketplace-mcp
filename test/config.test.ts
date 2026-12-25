import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { TOKEN } from "./helpers/fakes.js";

describe("loadConfig", () => {
  it("has safe defaults, needs no token for stdio and treats empty as unset", () => {
    expect(loadConfig({ PORT: "", MCP_AUTH_TOKEN: "" })).toEqual({
      transport: "stdio",
      host: "127.0.0.1",
      port: 3000,
      authToken: undefined,
      dataDir: "./data",
      loginUrl: null,
      allowSend: false,
      allowPublish: false,
      allowStatusChange: false,
      timezone: "UTC",
      sendHours: "08:00-22:00",
      maxSendsPerHour: 10,
      minSendGapSeconds: 20,
      draftTtlHours: 24,
      maxPublishesPerDay: 5,
      maxPhotoBytes: 10_485_760,
    });
  });

  it("parses switches case-insensitively", () => {
    const config = loadConfig({ FB_ALLOW_SEND: "TRUE", FB_ALLOW_PUBLISH: "1", FB_ALLOW_STATUS_CHANGE: "False" });
    expect([config.allowSend, config.allowPublish, config.allowStatusChange]).toEqual([true, true, false]);
  });

  it.each([
    ["MCP_TRANSPORT", "sse"],
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "3e3"],
    ["FB_ALLOW_SEND", "yes"],
    ["FB_SEND_HOURS", "8-22"],
    ["FB_SEND_HOURS", "08:00-08:00"],
    ["FB_SEND_HOURS", "24:00-08:00"],
    ["FB_TIMEZONE", "Mars/Olympus"],
    ["FB_MAX_SENDS_PER_HOUR", "-1"],
    ["FB_MIN_SEND_GAP_SECONDS", "1.5"],
    ["FB_DRAFT_TTL_HOURS", "0"],
    ["FB_DRAFT_TTL_HOURS", "abc"],
  ])("rejects %s=%s", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it("requires a real token in http mode without echoing it", () => {
    for (const token of [undefined, "short-secret", "change-me-to-a-32-byte-hex-token"]) {
      let message = "";
      try {
        loadConfig({ MCP_TRANSPORT: "http", MCP_AUTH_TOKEN: token });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("MCP_AUTH_TOKEN");
      if (token) expect(message).not.toContain(token);
    }
    expect(loadConfig({ MCP_TRANSPORT: "http", MCP_AUTH_TOKEN: TOKEN }).authToken).toBe(TOKEN);
  });
});

describe("publish and photo settings", () => {
  it("has safe defaults", () => {
    expect(loadConfig({})).toMatchObject({
      allowPublish: false,
      maxPublishesPerDay: 5,
      maxPhotoBytes: 10_485_760,
    });
    expect(loadConfig({ FB_MAX_PUBLISHES_PER_DAY: "0" }).maxPublishesPerDay).toBe(0);
  });

  it.each([
    ["FB_MAX_PHOTO_BYTES", "1023"],
    ["FB_MAX_PHOTO_BYTES", "2048.5"],
    ["FB_MAX_PUBLISHES_PER_DAY", "-1"],
    ["FB_MAX_PUBLISHES_PER_DAY", "1.5"],
  ])("rejects %s=%s", (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });
});
