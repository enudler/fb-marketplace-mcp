import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { z } from "zod";
import { errorText } from "./browser.js";
import { isWithinSendWindow } from "./policy.js";
import { listDraftsQuery, listItemsQuery, saveItemBody } from "./schemas.js";
import { createServer, type Deps } from "./server.js";
import { AppError } from "./store.js";
import { VERSION } from "./version.js";

export const MAX_BODY_BYTES = 1024 * 1024;

/** Every routed path, in OpenAPI form. A test checks each is documented. */
export const ROUTES: Record<string, string[]> = {
  "/healthz": ["GET"],
  "/mcp": ["POST"],
  "/api/v1/status": ["GET"],
  "/api/v1/items": ["GET", "POST"],
  "/api/v1/drafts": ["GET"],
  "/api/v1/drafts/{id}/cancel": ["POST"],
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

const digest = (value: string) => createHash("sha256").update(value).digest();

function isAuthorized(header: string | undefined, token: string | undefined): boolean {
  const given = /^Bearer (.+)$/i.exec(header ?? "")?.[1];
  if (!token || given === undefined) return false;
  return timingSafeEqual(digest(given), digest(token));
}

function readBody(req: IncomingMessage): Promise<string> {
  const tooLarge = () => new HttpError(413, "payload_too_large", "body is larger than 1 MiB", { connection: "close" });
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      req.resume();
      reject(tooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        reject(tooLarge());
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
  throw new HttpError(400, "invalid_input", issues);
}

export function createHttpHandler(deps: Deps): (req: IncomingMessage, res: ServerResponse) => void {
  const { config, store, browser, clock } = deps;

  async function status() {
    let session;
    try {
      const { screenshot_base64: _omitted, ...rest } = await browser.getSessionStatus();
      session = rest;
    } catch (error) {
      session = {
        authenticated: false,
        checkpoint: false,
        url: null,
        login_url: config.loginUrl,
        error: errorText(error),
      };
    }
    const now = clock();
    store.expireStaleDrafts(now);
    return {
      version: VERSION,
      session,
      switches: { send: config.allowSend, publish: config.allowPublish, status_change: config.allowStatusChange },
      send_window: {
        hours: config.sendHours,
        timezone: config.timezone,
        open: isWithinSendWindow(now, config.sendHours, config.timezone),
      },
      rate: {
        sent_last_hour: store.sendTimestampsSince(new Date(now.getTime() - 3_600_000)).length,
        max_per_hour: config.maxSendsPerHour,
        min_gap_seconds: config.minSendGapSeconds,
      },
      counts: { items: store.countItems(), pending_drafts: store.listDrafts({ status: "pending" }).length },
    };
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      return;
    }
    const server = createServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function saveItem(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") {
      throw new HttpError(415, "unsupported_media_type", "content-type must be application/json");
    }
    const raw = await readBody(req);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, "invalid_input", "body is not valid JSON");
    }
    const { item, created } = store.saveItem(validate(saveItemBody, body), clock());
    send(res, created ? 201 : 200, { item });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(`http://localhost${req.url ?? "/"}`);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/healthz" && method === "GET") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (!isAuthorized(req.headers.authorization, config.authToken)) {
      throw new HttpError(401, "unauthorized", "missing or invalid bearer token", { "www-authenticate": "Bearer" });
    }

    const cancelId = /^\/api\/v1\/drafts\/([^/]+)\/cancel$/.exec(path)?.[1];
    const key = cancelId ? "/api/v1/drafts/{id}/cancel" : path;
    const allowed = Object.hasOwn(ROUTES, key) ? ROUTES[key] : undefined;
    if (!allowed) throw new HttpError(404, "not_found", "unknown path");
    if (!allowed.includes(method)) {
      throw new HttpError(405, "method_not_allowed", "method not allowed", { allow: allowed.join(", ") });
    }
    const query = Object.fromEntries(url.searchParams);

    switch (key) {
      case "/mcp":
        return handleMcp(req, res);
      case "/api/v1/status":
        return send(res, 200, await status());
      case "/api/v1/items":
        if (method === "POST") return saveItem(req, res);
        return send(res, 200, { items: store.listItems(validate(listItemsQuery, query).status) });
      case "/api/v1/drafts":
        store.expireStaleDrafts(clock());
        return send(res, 200, { drafts: store.listDrafts(validate(listDraftsQuery, query)) });
      default:
        store.expireStaleDrafts(clock());
        return send(res, 200, { draft: store.cancelDraft(cancelId!) });
    }
  }

  return (req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      let failure: HttpError;
      if (error instanceof HttpError) failure = error;
      else if (error instanceof AppError) {
        const code = error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : 409;
        failure = new HttpError(code, error.code, error.message);
      } else {
        process.stderr.write(`request failed: ${errorText(error)}\n`);
        failure = new HttpError(500, "internal_error", "internal error");
      }
      send(res, failure.status, { error: { code: failure.code, message: failure.message } }, failure.headers);
    });
  };
}
