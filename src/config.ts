import { parseSendHours } from "./policy.js";

export interface Config {
  transport: "stdio" | "http";
  host: string;
  port: number;
  authToken: string | undefined;
  dataDir: string;
  loginUrl: string | null;
  allowSend: boolean;
  allowPublish: boolean;
  allowStatusChange: boolean;
  timezone: string;
  sendHours: string;
  maxSendsPerHour: number;
  minSendGapSeconds: number;
  draftTtlHours: number;
  maxPublishesPerDay: number;
  maxPhotoBytes: number;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export type Env = Record<string, string | undefined>;

/** Parse and validate the environment. An empty string counts as unset. Errors never echo the token. */
export function loadConfig(env: Env): Config {
  const get = (name: string): string | undefined => env[name]?.trim() || undefined;

  const flag = (name: string): boolean => {
    const value = (get(name) ?? "0").toLowerCase();
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
    throw new ConfigError(`${name} must be 1, true, 0 or false`);
  };

  const integer = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) {
      throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
  };

  const transport = get("MCP_TRANSPORT") ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    throw new ConfigError('MCP_TRANSPORT must be "stdio" or "http"');
  }

  const authToken = get("MCP_AUTH_TOKEN");
  if (transport === "http") {
    if (!authToken || authToken.length < 16) {
      throw new ConfigError("MCP_AUTH_TOKEN is required in http mode and must be at least 16 characters");
    }
    if (authToken.startsWith("change-me")) {
      throw new ConfigError("MCP_AUTH_TOKEN is still the example placeholder; generate a random one");
    }
  }

  const timezone = get("FB_TIMEZONE") ?? "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new ConfigError("FB_TIMEZONE is not a known time zone");
  }

  const sendHours = get("FB_SEND_HOURS") ?? "08:00-22:00";
  if (!parseSendHours(sendHours)) {
    throw new ConfigError("FB_SEND_HOURS must be HH:MM-HH:MM with different start and end");
  }

  const ttlRaw = get("FB_DRAFT_TTL_HOURS");
  const draftTtlHours = ttlRaw === undefined ? 24 : Number(ttlRaw);
  // The upper bound (one year) keeps the expiry inside the range of Date.
  if (!Number.isFinite(draftTtlHours) || draftTtlHours <= 0 || draftTtlHours > 8760) {
    throw new ConfigError("FB_DRAFT_TTL_HOURS must be a number greater than 0 and at most 8760");
  }

  return {
    transport,
    host: get("HOST") ?? "127.0.0.1",
    port: integer("PORT", 3000, 1, 65535),
    authToken,
    dataDir: get("FB_DATA_DIR") ?? "./data",
    loginUrl: get("FB_LOGIN_URL") ?? null,
    allowSend: flag("FB_ALLOW_SEND"),
    allowPublish: flag("FB_ALLOW_PUBLISH"),
    allowStatusChange: flag("FB_ALLOW_STATUS_CHANGE"),
    timezone,
    sendHours,
    maxSendsPerHour: integer("FB_MAX_SENDS_PER_HOUR", 10, 0),
    minSendGapSeconds: integer("FB_MIN_SEND_GAP_SECONDS", 20, 0),
    draftTtlHours,
    maxPublishesPerDay: integer("FB_MAX_PUBLISHES_PER_DAY", 5, 0),
    maxPhotoBytes: integer("FB_MAX_PHOTO_BYTES", 10_485_760, 1024),
  };
}
