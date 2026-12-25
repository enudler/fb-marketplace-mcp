import { readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHttpHandler, MAX_BODY_BYTES, ROUTES } from "../src/http.js";
import { createShutdown } from "../src/shutdown.js";
import { harness, TOKEN, type Harness } from "./helpers/fakes.js";

let h: Harness;
let server: Server;
let base: string;

beforeAll(async () => {
  h = harness({ MCP_TRANSPORT: "http" });
  server = createServer(createHttpHandler(h));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  h.cleanup();
});

const auth = { authorization: `Bearer ${TOKEN}` };
const get = (path: string) => fetch(base + path, { headers: auth });
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });

/** Send without a Content-Length, so the server has to count. */
function chunked(path: string, size: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method: "POST", headers: { ...auth, "content-type": "application/json" } });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    for (let sent = 0; sent < size; sent += 64 * 1024) req.write("x".repeat(64 * 1024));
    req.end();
  });
}

describe("auth", () => {
  it("serves healthz without a token and without the browser", async () => {
    const res = await fetch(`${base}/healthz`);
    expect([res.status, await res.text()]).toEqual([200, "ok"]);
    expect(h.browser.calls).toEqual([]);
  });

  it.each([undefined, "Bearer wrong-token-0123456789abcd", "Bearer short", `Basic ${TOKEN}`])(
    "rejects %s",
    async (authorization) => {
      for (const path of ["/api/v1/items", "/mcp", "/nope"]) {
        const res = await fetch(base + path, { headers: authorization ? { authorization } : {} });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }
    },
  );
});

describe("/mcp", () => {
  it("initializes and lists tools statelessly", async () => {
    const init = await post("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(((await init.json()) as any).result.serverInfo.name).toBe("fb-marketplace-mcp");
    const list = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(((await list.json()) as any).result.tools).toHaveLength(16);
  });

  it("rejects other methods, bad JSON and large bodies", async () => {
    const wrong = await get("/mcp");
    expect([wrong.status, wrong.headers.get("allow")]).toEqual([405, "POST"]);
    const bad = await post("/mcp", "{");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe(-32700);
    expect((await post("/mcp", "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(await chunked("/mcp", MAX_BODY_BYTES + 64 * 1024)).toBe(413);
  });
});

describe("REST", () => {
  it("creates, updates and lists items", async () => {
    const created = await post("/api/v1/items", { title: "Lamp" });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as any;
    expect((await post("/api/v1/items", { id: item.id, notes: "n" })).status).toBe(200);
    expect((await post("/api/v1/items", { id: "nope" })).status).toBe(404);
    expect((await post("/api/v1/items", { title: "x", extra: 1 })).status).toBe(400);
    expect((await post("/api/v1/items", "{")).status).toBe(400);
    expect((await post("/api/v1/items", "{}", { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("/api/v1/items", "x".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(((await (await get("/api/v1/items?status=draft")).json()) as any).items).toHaveLength(1);
    expect((await get("/api/v1/items?status=bogus")).status).toBe(400);
  });

  it("lists and cancels drafts", async () => {
    h.store.upsertThread({ thread_id: "1" }, h.time.now);
    const draft = h.store.createDraft(
      { thread_id: "1", item_id: null, proposed_text: "hi", offered_price: null, warnings: [], ttlHours: 1 },
      h.time.now,
    );
    const listed = (await (await get("/api/v1/drafts?status=pending&thread_id=1")).json()) as any;
    expect(listed.drafts).toMatchObject([{ id: draft.id, warnings: [] }]);
    expect((await post(`/api/v1/drafts/${draft.id}/cancel`)).status).toBe(200);
    const again = await post(`/api/v1/drafts/${draft.id}/cancel`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).error.code).toBe("draft_not_pending");
    expect((await post("/api/v1/drafts/nope/cancel")).status).toBe(404);
  });

  it("has no send route", async () => {
    expect((await post("/api/v1/drafts/x/send")).status).toBe(404);
    expect((await post("/api/v1/status")).status).toBe(405);
  });

  it("reports status, also when the browser fails", async () => {
    const ok = (await (await get("/api/v1/status")).json()) as any;
    expect(ok).toMatchObject({
      version: "0.1.0",
      session: { authenticated: true },
      switches: { send: false, publish: false, status_change: false },
      send_window: { hours: "08:00-22:00", timezone: "UTC", open: true },
      rate: { sent_last_hour: 0, max_per_hour: 10, min_gap_seconds: 20 },
    });
    h.browser.failures.getSessionStatus = new Error("no display\nlong log");
    const res = await get("/api/v1/status");
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).session).toMatchObject({ authenticated: false, error: "no display" });
  });

  it("documents every route in openapi.yaml", () => {
    const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    for (const [path, methods] of Object.entries(ROUTES)) {
      const section = spec.split(`\n  ${path}:\n`)[1]?.split(/\n {0,2}(?=\S)/)[0];
      expect(section, path).toBeDefined();
      for (const method of methods) expect(`\n${section}`, path).toContain(`\n    ${method.toLowerCase()}:`);
    }
  });
});

describe("shutdown", () => {
  it("runs once, in order, even when a step fails", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({
      steps: [
        () => order.push("transport"),
        () => {
          throw new Error("x");
        },
        async () => order.push("store"),
      ],
      exit,
    });
    await Promise.all([shutdown(), shutdown()]);
    expect(order).toEqual(["transport", "store"]);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("forces the exit when a step hangs", async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    void createShutdown({ steps: [() => new Promise(() => {})], exit })();
    await vi.advanceTimersByTimeAsync(8000);
    expect(exit).toHaveBeenCalledWith(1);
    vi.useRealTimers();
  });
});
