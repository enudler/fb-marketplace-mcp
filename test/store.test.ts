import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const TYPE = { mimeType: "image/jpeg", ext: "jpg" };
const addPhoto = (itemId: string, to = store) => to.addPhoto(itemId, JPEG, TYPE, T0);
const filesOf = (itemId: string) => readdirSync(join(dir.dir, "photos", itemId));

describe("photos", () => {
  it("orders, reorders, deletes and caps at ten across connections", () => {
    const { id } = item();
    const second = new Store(dir.dir);
    const photos = Array.from({ length: 10 }, (_, i) => addPhoto(id, i % 2 ? second : store));
    expect(() => addPhoto(id)).toThrow("at most 10");
    expect(() => addPhoto(id, second)).toThrow("at most 10");
    second.close();
    expect(filesOf(id)).toHaveLength(10);
    expect(store.listPhotos(id).map((p) => p.id)).toEqual(photos.map((p) => p.id));
    const reversed = photos.map((p) => p.id).reverse();
    expect(store.setPhotoOrder(id, reversed).map((p) => p.id)).toEqual(reversed);
    for (const bad of [reversed.slice(1), [...reversed.slice(1), "x"], [...reversed.slice(1), reversed[1]!]]) {
      expect(() => store.setPhotoOrder(id, bad)).toThrow("exactly");
    }
    store.deletePhoto(photos[0]!.id);
    expect(filesOf(id)).toHaveLength(9);
    expect(() => store.deletePhoto(photos[0]!.id)).toThrow("not found");
    expect(() => addPhoto("nope")).toThrow("item not found");
  });

  it("refuses paths that leave the item's folder", () => {
    const { id } = item();
    const other = item("Other").id;
    const theirs = addPhoto(other);
    addPhoto(id);
    const bad = [
      "../marketplace.db",
      `photos/${id}/../${other}/a.jpg`,
      join(dir.dir, "photos", id, "a.jpg"),
      `photos/${id}x/a.jpg`,
      `photos/${id}/sub/a.jpg`,
      `photos/${id}`,
      theirs.file_path,
    ];
    for (const path of bad) expect(() => store.resolvePhotoPath(id, path), path).toThrow("invalid photo path");
    expect(() => store.resolvePhotoPath("..", "photos/a.jpg")).toThrow("invalid photo path");

    writeFileSync(join(dir.dir, "outside.jpg"), JPEG);
    symlinkSync(join(dir.dir, "outside.jpg"), join(dir.dir, "photos", id, "link.jpg"));
    symlinkSync(join(dir.dir, "gone.jpg"), join(dir.dir, "photos", id, "dangling.jpg"));
    for (const name of ["link.jpg", "dangling.jpg"]) {
      expect(() => store.resolvePhotoPath(id, `photos/${id}/${name}`)).toThrow("invalid photo path");
    }
  });

  it("does not write through a symlinked item folder", () => {
    const { id } = item();
    const elsewhere = join(dir.dir, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(dir.dir, "photos"));
    symlinkSync(elsewhere, join(dir.dir, "photos", id));
    expect(() => addPhoto(id)).toThrow("invalid photo path");
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

function listing(itemId: string, ttlHours = 24) {
  return store.createListingDraft(
    {
      item_id: itemId,
      title: "Blue chair",
      price: 10,
      currency: "USD",
      category: "Furniture",
      condition: "new",
      description: null,
      location: null,
      ttlHours,
    },
    T0,
  );
}
const withPhoto = () => {
  const { id } = item();
  addPhoto(id);
  return id;
};
const claim = (id: string, now = T0, maxPerDay = 5, from = store) => from.claimForPublish(id, { now, maxPerDay });
const logged = () => store.publishTimestampsSince(new Date(0)).length;

describe("listing drafts", () => {
  it("needs a photo and notices a missing one", () => {
    const { id } = item();
    expect(() => listing(id)).toThrow("no photos");
    const photo = addPhoto(id);
    const draft = listing(id);
    expect(store.photoPathsForDraft(draft)).toHaveLength(1);
    store.deletePhoto(photo.id);
    addPhoto(id);
    expect(() => store.photoPathsForDraft(draft)).toThrow("photo missing");
    rmSync(join(dir.dir, "photos"), { recursive: true });
    expect(() => store.photoPathsForDraft(listing(id))).toThrow("photo missing");
    expect(existsSync(join(dir.dir, "photos"))).toBe(false);
  });

  it("previews and cancels only open drafts, and expires at the boundary", () => {
    const id = withPhoto();
    const draft = listing(id, 1);
    expect(store.markPreviewed(draft.id, T0).status).toBe("previewed");
    expect(store.markPreviewed(draft.id, later(1)).status).toBe("previewed");
    store.expireStaleListingDrafts(later(3_599_999));
    expect(store.getListingDraft(draft.id)?.status).toBe("previewed");
    expect(() => store.markPreviewed(draft.id, later(3_600_000))).toThrow("expired");
    expect(() => claim(draft.id, later(3_600_000))).toThrow("expired");
    store.expireStaleListingDrafts(later(3_600_000));
    expect(store.getListingDraft(draft.id)?.status).toBe("expired");
    expect(() => store.cancelListingDraft(draft.id)).toThrow("not pending");
    const other = listing(id);
    expect(store.cancelListingDraft(other.id).status).toBe("cancelled");
    expect(() => store.markPreviewed(other.id, T0)).toThrow("not pending");
    expect(() => claim(other.id)).toThrow("not pending");
    expect(() => store.cancelListingDraft("nope")).toThrow("not found");
    expect(logged()).toBe(0);
  });

  it("claims once, one at a time, under the cap", () => {
    const id = withPhoto();
    const [a, b] = [listing(id), listing(id)];
    store.markPreviewed(b.id, T0);
    const second = new Store(dir.dir);
    expect(claim(a.id).status).toBe("publishing");
    expect(() => claim(a.id, T0, 5, second)).toThrow("publishing, not pending");
    expect(() => claim(b.id, T0, 5, second)).toThrow("another listing");
    second.close();
    expect(() => store.cancelListingDraft(a.id)).toThrow("not pending");
    store.completePublish(a.id, null, later(1));
    expect(() => claim(b.id, later(2), 1)).toThrow("daily_cap");
    expect(store.getListingDraft(b.id)?.status).toBe("previewed");
    expect(logged()).toBe(1);
    expect(claim(b.id, later(2), 2).status).toBe("publishing");
  });

  it.each([
    ["not_sent", 0],
    ["unknown", 1],
  ] as const)("releases the slot only when %s", (delivery, count) => {
    const draft = listing(withPhoto());
    claim(draft.id);
    store.failPublish(draft.id, "boom", delivery);
    expect(store.getListingDraft(draft.id)).toMatchObject({ status: "failed", error: "boom" });
    expect(logged()).toBe(count);
  });

  it("gives up on an interrupted publish without republishing, and accepts a late success", () => {
    const itemId = withPhoto();
    const draft = listing(itemId);
    claim(draft.id);
    store.close();
    store = new Store(dir.dir);
    expect(() => claim(draft.id)).toThrow("not pending");
    store.expireStaleListingDrafts(later(600_000));
    expect(store.getListingDraft(draft.id)?.status).toBe("publishing");
    store.expireStaleListingDrafts(later(600_001));
    expect(store.getListingDraft(draft.id)).toMatchObject({ status: "failed" });
    expect(store.getListingDraft(draft.id)?.error).toContain("publication unknown");
    expect(() => claim(draft.id, later(600_002))).toThrow("not pending");
    const done = store.completePublish(draft.id, "https://www.facebook.com/marketplace/item/9/", later(600_003));
    expect(done).toMatchObject({ status: "published", error: null });
    expect(store.getItem(itemId)?.status).toBe("listed");
    expect(logged()).toBe(1);
  });
});

describe("migration", () => {
  it("opens a Phase 1 database and keeps its rows", () => {
    const old = tempDir();
    const db = new DatabaseSync(join(old.dir, "marketplace.db"));
    db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, asking_price REAL,
      min_price REAL, currency TEXT NOT NULL, pickup_area TEXT, notes TEXT, fb_listing_url TEXT, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO items (id, title, currency, status, created_at, updated_at) VALUES ('a','Lamp','USD','draft','t','t');
      PRAGMA user_version=1;`);
    db.close();
    for (let i = 0; i < 2; i++) {
      const opened = new Store(old.dir);
      expect(opened.getItem("a")?.title).toBe("Lamp");
      expect(opened.listListingDrafts()).toEqual([]);
      expect(opened.listPhotos("a")).toEqual([]);
      opened.close();
    }
    old.remove();
  });
});
