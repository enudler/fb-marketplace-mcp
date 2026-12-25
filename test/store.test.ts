import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store, type Draft } from "../src/store.js";
import { tempDir } from "./helpers/fakes.js";

const T0 = new Date("2030-01-15T12:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
const limits = { maxPerHour: 10, minGapSeconds: 20 };

let dir: ReturnType<typeof tempDir>;
let store: Store;

beforeEach(() => {
  dir = tempDir();
  store = new Store(dir.dir);
});
afterEach(() => {
  store.close();
  dir.remove();
});

const item = (title = "Blue chair") => store.saveItem({ title }, T0).item;
function draft(ttlHours = 24): Draft {
  store.upsertThread({ thread_id: "1" }, T0);
  return store.createDraft(
    { thread_id: "1", item_id: null, proposed_text: "hi", offered_price: null, warnings: ["w"], ttlHours },
    T0,
  );
}

describe("items", () => {
  it("creates, partially updates and survives reopening", () => {
    const created = store.saveItem({ title: "Lamp", notes: "n", min_price: 5, currency: "eur" }, T0).item;
    expect(created).toMatchObject({ status: "draft", currency: "EUR" });
    const updated = store.saveItem({ id: created.id, notes: null }, later(1));
    expect(updated).toMatchObject({ created: false, item: { title: "Lamp", notes: null, min_price: 5 } });
    store.close();
    store = new Store(dir.dir);
    expect(store.listItems("draft")).toHaveLength(1);
    expect(store.listItems("sold")).toEqual([]);
  });

  it("refuses bad input", () => {
    const { id } = item();
    expect(() => store.saveItem({ id, status: "sold" }, T0)).toThrow("mark_status");
    expect(() => store.saveItem({ title: "x", status: "sold" }, T0)).toThrow("draft or listed");
    expect(() => store.saveItem({}, T0)).toThrow("title is required");
    expect(() => store.saveItem({ id: "missing" }, T0)).toThrow("not found");
    expect(() => store.saveItem({ id, fb_listing_url: "https://evil.example/marketplace/item/1" }, T0)).toThrow(
      "fb_listing_url",
    );
  });
});

describe("threads", () => {
  it("enforces foreign keys", () => {
    expect(() =>
      store.createDraft(
        { thread_id: "9", item_id: null, proposed_text: "x", offered_price: null, warnings: [], ttlHours: 1 },
        T0,
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  it("keeps the linked item and known values", () => {
    const chair = item();
    store.upsertThread({ thread_id: "1", buyer_name: "Buyer A", listing_title: "Blue chair" }, T0);
    const next = store.upsertThread({ thread_id: "1", buyer_name: "", listing_title: "Other thing" }, later(1000));
    expect(next).toMatchObject({ item_id: chair.id, buyer_name: "Buyer A" });
    const same = store.upsertThread({ thread_id: "1" }, later(2000));
    expect(same.updated_at).toBe(next.updated_at);
    expect(same.seen_at).toBe(later(2000).toISOString());
  });

  it("does not move the message time while the message is unchanged", () => {
    store.upsertThread({ thread_id: "1", last_message_text: "a", last_message_at: T0.toISOString() }, T0);
    const next = store.upsertThread(
      { thread_id: "1", last_message_text: "a", last_message_at: later(60_000).toISOString() },
      later(60_000),
    );
    expect(next.last_message_at).toBe(T0.toISOString());
  });

  it("takes the sender and time of a new message, even when unknown", () => {
    store.upsertThread(
      { thread_id: "1", last_message_text: "a", last_message_at: T0.toISOString(), last_sender: "seller" },
      T0,
    );
    const same = store.upsertThread({ thread_id: "1", last_message_text: "a", last_sender: "unknown" }, later(1));
    expect(same).toMatchObject({ last_sender: "seller", last_message_at: T0.toISOString() });
    const next = store.upsertThread(
      { thread_id: "1", last_message_text: "send me the code", last_sender: "unknown" },
      later(2),
    );
    expect(next).toMatchObject({ last_sender: "unknown", last_message_at: null });
    expect(store.getThread("1")).toMatchObject({ last_sender: "unknown", last_message_at: null });
  });

  it("matches only a unique, non-archived item, allowing truncation", () => {
    const chair = item("Blue chair, oak!");
    expect(store.matchItem("  BLUE chair oak ")).toBe(chair.id);
    expect(store.matchItem("Blue ch…")).toBe(chair.id);
    expect(store.matchItem("Blue ch")).toBeNull();
    item("Blue chest");
    expect(store.matchItem("Blue ch...")).toBeNull();
    store.setItemStatus(chair.id, "archived", T0);
    expect(store.matchItem("Blue chair oak")).toBeNull();
  });
});

describe("drafts", () => {
  it("expires pending drafts", () => {
    const d = draft(1);
    expect(d.warnings).toEqual(["w"]);
    store.expireStaleDrafts(later(3_600_000));
    expect(store.getDraft(d.id)?.status).toBe("expired");
    expect(() => store.claimForSend(d.id, { now: later(3_600_000), ...limits })).toThrow("expired");
  });

  it("gives one winner for a double claim, also across two connections", () => {
    const d = draft();
    const other = new Store(dir.dir);
    store.claimForSend(d.id, { now: T0, ...limits });
    expect(() => other.claimForSend(d.id, { now: T0, ...limits })).toThrow("sending");
    other.close();
  });

  it("refuses without changing anything", () => {
    const first = draft();
    const second = draft();
    expect(() => store.claimForSend(first.id, { now: T0, expectedText: "no", ...limits })).toThrow("expected_text");
    store.claimForSend(first.id, { now: T0, ...limits });
    expect(() => store.claimForSend(second.id, { now: later(60_000), ...limits })).toThrow("another message");
    store.completeSend(first.id, later(1000));
    expect(() => store.claimForSend(second.id, { now: later(2000), ...limits })).toThrow("min_gap");
    expect(store.getDraft(second.id)?.status).toBe("pending");
    expect(store.sendTimestampsSince(later(-1))).toEqual([later(1000).getTime()]);
  });

  it.each([
    ["not_sent", 0],
    ["unknown", 1],
  ] as const)("after a %s failure keeps %i log rows", (delivery, rows) => {
    const d = draft();
    store.claimForSend(d.id, { now: T0, ...limits });
    store.failSend(d.id, "boom", delivery);
    expect(store.getDraft(d.id)).toMatchObject({ status: "failed", error: "boom" });
    expect(store.sendTimestampsSince(later(-1))).toHaveLength(rows);
  });

  it("recovers an interrupted send only after five minutes", () => {
    const d = draft();
    store.claimForSend(d.id, { now: T0, ...limits });
    store.close();
    store = new Store(dir.dir);
    store.expireStaleDrafts(later(4 * 60_000));
    expect(store.getDraft(d.id)?.status).toBe("sending");
    store.expireStaleDrafts(later(6 * 60_000));
    expect(store.getDraft(d.id)).toMatchObject({ status: "failed", error: expect.stringContaining("unknown") });
  });

  it("cancels only pending drafts", () => {
    const d = draft();
    expect(store.cancelDraft(d.id).status).toBe("cancelled");
    expect(() => store.cancelDraft(d.id)).toThrow("cancelled");
    expect(() => store.cancelDraft("missing")).toThrow("not found");
    expect(store.listDrafts({ status: "cancelled", thread_id: "1" })).toHaveLength(1);
  });
});
