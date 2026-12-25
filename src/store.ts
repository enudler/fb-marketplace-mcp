import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseListingUrl } from "./browser.js";
import { checkRateLimit } from "./policy.js";

export const ITEM_STATUSES = ["draft", "listed", "pending", "sold", "archived"] as const;
export const DRAFT_STATUSES = ["pending", "sending", "sent", "cancelled", "failed", "expired"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export type Sender = "buyer" | "seller" | "unknown";

/** A `sending` draft older than this was interrupted (crash or restart). */
export const STALE_SENDING_MS = 5 * 60_000;

export type ErrorCode =
  | "switch_disabled"
  | "not_found"
  | "invalid_input"
  | "draft_not_pending"
  | "draft_expired"
  | "text_mismatch"
  | "outside_send_window"
  | "rate_limited"
  | "send_in_progress";

export class AppError extends Error {
  override name = "AppError";
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface Item {
  id: string;
  title: string;
  description: string | null;
  asking_price: number | null;
  min_price: number | null;
  currency: string;
  pickup_area: string | null;
  notes: string | null;
  fb_listing_url: string | null;
  status: ItemStatus;
  created_at: string;
  updated_at: string;
}

export interface SaveItemInput {
  id?: string | undefined;
  title?: string | undefined;
  description?: string | null | undefined;
  asking_price?: number | null | undefined;
  min_price?: number | null | undefined;
  currency?: string | undefined;
  pickup_area?: string | null | undefined;
  notes?: string | null | undefined;
  fb_listing_url?: string | null | undefined;
  status?: ItemStatus | undefined;
}

export interface Thread {
  thread_id: string;
  buyer_name: string;
  item_id: string | null;
  listing_title: string | null;
  last_message_text: string;
  last_message_at: string | null;
  last_sender: Sender;
  unread: boolean;
  seen_at: string;
  updated_at: string;
  thread_url: string | null;
}

export interface ThreadInput {
  thread_id: string;
  buyer_name?: string | null | undefined;
  listing_title?: string | null | undefined;
  last_message_text?: string | null | undefined;
  last_message_at?: string | null | undefined;
  last_sender?: Sender | undefined;
  unread?: boolean | undefined;
  thread_url?: string | null | undefined;
}

export interface Draft {
  id: string;
  thread_id: string;
  item_id: string | null;
  proposed_text: string;
  offered_price: number | null;
  warnings: string[];
  status: DraftStatus;
  created_at: string;
  expires_at: string;
  sent_at: string | null;
  error: string | null;
  claimed_at: string | null;
}

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(",");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  asking_price REAL,
  min_price REAL,
  currency TEXT NOT NULL,
  pickup_area TEXT,
  notes TEXT,
  fb_listing_url TEXT,
  status TEXT NOT NULL CHECK (status IN (${list(ITEM_STATUSES)})),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  buyer_name TEXT NOT NULL,
  item_id TEXT REFERENCES items(id),
  listing_title TEXT,
  last_message_text TEXT NOT NULL,
  last_message_at TEXT,
  last_sender TEXT NOT NULL CHECK (last_sender IN ('buyer','seller','unknown')),
  unread INTEGER NOT NULL CHECK (unread IN (0,1)),
  seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  thread_url TEXT
);
CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(thread_id),
  item_id TEXT REFERENCES items(id),
  proposed_text TEXT NOT NULL,
  offered_price REAL,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN (${list(DRAFT_STATUSES)})),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  sent_at TEXT,
  error TEXT,
  claimed_at TEXT
);
CREATE TABLE IF NOT EXISTS send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  draft_id TEXT NOT NULL REFERENCES drafts(id),
  thread_id TEXT NOT NULL,
  sent_at TEXT NOT NULL
);
`;

const ELLIPSIS = /(…|\.\.\.)\s*$/;

function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

type Row = Record<string, unknown>;

const toThread = (row: Row): Thread => ({ ...(row as unknown as Thread), unread: row.unread === 1 });

function toDraft(row: Row): Draft {
  const { warnings_json, ...rest } = row;
  return { ...(rest as unknown as Draft), warnings: JSON.parse(String(warnings_json)) as string[] };
}

/** Throws unless the draft can be sent now. */
export function assertSendable(draft: Draft | null, now: Date, expectedText?: string): asserts draft is Draft {
  if (!draft) throw new AppError("not_found", "draft not found");
  if (draft.status === "expired" || (draft.status === "pending" && draft.expires_at <= now.toISOString())) {
    throw new AppError("draft_expired", "draft has expired; create a new one");
  }
  if (draft.status !== "pending") {
    throw new AppError("draft_not_pending", `draft is ${draft.status}, not pending`, { status: draft.status });
  }
  if (expectedText !== undefined && expectedText !== draft.proposed_text) {
    throw new AppError("text_mismatch", "expected_text does not match the draft text");
  }
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "marketplace.db"));
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
    this.db.exec("PRAGMA user_version=1");
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // --- items ---

  getItem(id: string): Item | null {
    return (this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as unknown as Item | undefined) ?? null;
  }

  listItems(status?: ItemStatus): Item[] {
    return this.db
      .prepare("SELECT * FROM items WHERE (?1 IS NULL OR status = ?1) ORDER BY created_at, id")
      .all(status ?? null) as unknown as Item[];
  }

  countItems(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM items").get()?.n);
  }

  /** Create (no id) or partially update an item. `status` is accepted only on create. */
  saveItem(input: SaveItemInput, now: Date): { item: Item; created: boolean } {
    let url = input.fb_listing_url;
    if (typeof url === "string") {
      const parsed = parseListingUrl(url);
      if (!parsed) throw new AppError("invalid_input", "fb_listing_url must be a https Facebook Marketplace item URL");
      url = parsed;
    }
    const currency = input.currency?.toUpperCase();
    const timestamp = now.toISOString();

    return this.transaction(() => {
      let item: Item;
      if (input.id === undefined) {
        if (!input.title) throw new AppError("invalid_input", "title is required to create an item");
        const status = input.status ?? "draft";
        if (status !== "draft" && status !== "listed") {
          throw new AppError("invalid_input", "a new item can only be draft or listed");
        }
        item = {
          id: randomUUID(),
          title: input.title,
          description: input.description ?? null,
          asking_price: input.asking_price ?? null,
          min_price: input.min_price ?? null,
          currency: currency ?? "USD",
          pickup_area: input.pickup_area ?? null,
          notes: input.notes ?? null,
          fb_listing_url: url ?? null,
          status,
          created_at: timestamp,
          updated_at: timestamp,
        };
      } else {
        const existing = this.getItem(input.id);
        if (!existing) throw new AppError("not_found", "item not found");
        if (input.status !== undefined) {
          throw new AppError("invalid_input", "status cannot be changed here; use mark_status");
        }
        const keep = <T>(next: T | undefined, previous: T): T => (next === undefined ? previous : next);
        item = {
          ...existing,
          title: keep(input.title, existing.title),
          description: keep(input.description, existing.description),
          asking_price: keep(input.asking_price, existing.asking_price),
          min_price: keep(input.min_price, existing.min_price),
          currency: keep(currency, existing.currency),
          pickup_area: keep(input.pickup_area, existing.pickup_area),
          notes: keep(input.notes, existing.notes),
          fb_listing_url: keep(url, existing.fb_listing_url),
          updated_at: timestamp,
        };
      }
      this.db
        .prepare(
          `INSERT INTO items (id, title, description, asking_price, min_price, currency, pickup_area, notes,
             fb_listing_url, status, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description,
             asking_price=excluded.asking_price, min_price=excluded.min_price, currency=excluded.currency,
             pickup_area=excluded.pickup_area, notes=excluded.notes, fb_listing_url=excluded.fb_listing_url,
             updated_at=excluded.updated_at`,
        )
        .run(
          item.id,
          item.title,
          item.description,
          item.asking_price,
          item.min_price,
          item.currency,
          item.pickup_area,
          item.notes,
          item.fb_listing_url,
          item.status,
          item.created_at,
          item.updated_at,
        );
      return { item, created: input.id === undefined };
    });
  }

  setItemStatus(id: string, status: ItemStatus, now: Date): Item {
    this.db.prepare("UPDATE items SET status = ?, updated_at = ? WHERE id = ?").run(status, now.toISOString(), id);
    const item = this.getItem(id);
    if (!item) throw new AppError("not_found", "item not found");
    return item;
  }

  // --- threads ---

  /** The single non-archived item whose title matches, or null when none or several do. */
  matchItem(listingTitle: string): string | null {
    const truncated = ELLIPSIS.test(listingTitle);
    const wanted = normalizeTitle(listingTitle.replace(ELLIPSIS, ""));
    if (!wanted) return null;
    const matches = this.listItems().filter((item) => {
      if (item.status === "archived") return false;
      const title = normalizeTitle(item.title);
      return truncated ? title.startsWith(wanted) : title === wanted;
    });
    return matches.length === 1 ? (matches[0]?.id ?? null) : null;
  }

  getThread(threadId: string): Thread | null {
    const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId);
    return row ? toThread(row) : null;
  }

  /** Never replaces known values with empty ones, nor a linked item. */
  upsertThread(input: ThreadInput, now: Date): Thread {
    const timestamp = now.toISOString();
    return this.transaction(() => {
      const old = this.getThread(input.thread_id);
      const text = input.last_message_text || old?.last_message_text || "";
      // Sender and time describe one message: a new text takes neither from the old one.
      const same = old !== null && text === old.last_message_text ? old : null;
      const sender = input.last_sender ?? "unknown";
      const next: Thread = {
        thread_id: input.thread_id,
        buyer_name: input.buyer_name || old?.buyer_name || "",
        item_id: old?.item_id ?? null,
        listing_title: input.listing_title || old?.listing_title || null,
        last_message_text: text,
        // Times are derived from relative labels, so they only move when the message does.
        last_message_at: same?.last_message_at || input.last_message_at || null,
        last_sender: sender === "unknown" ? (same?.last_sender ?? "unknown") : sender,
        unread: input.unread ?? old?.unread ?? false,
        seen_at: timestamp,
        updated_at: old?.updated_at ?? timestamp,
        thread_url: input.thread_url || old?.thread_url || null,
      };
      if (next.item_id === null && next.listing_title) next.item_id = this.matchItem(next.listing_title);
      const contentKeys = [
        "buyer_name",
        "item_id",
        "listing_title",
        "last_message_text",
        "last_message_at",
        "last_sender",
        "unread",
        "thread_url",
      ] as const;
      if (old && contentKeys.some((key) => old[key] !== next[key])) next.updated_at = timestamp;
      this.db
        .prepare(
          `INSERT INTO threads (thread_id, buyer_name, item_id, listing_title, last_message_text, last_message_at,
             last_sender, unread, seen_at, updated_at, thread_url)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(thread_id) DO UPDATE SET buyer_name=excluded.buyer_name, item_id=excluded.item_id,
             listing_title=excluded.listing_title, last_message_text=excluded.last_message_text,
             last_message_at=excluded.last_message_at, last_sender=excluded.last_sender, unread=excluded.unread,
             seen_at=excluded.seen_at, updated_at=excluded.updated_at, thread_url=excluded.thread_url`,
        )
        .run(
          next.thread_id,
          next.buyer_name,
          next.item_id,
          next.listing_title,
          next.last_message_text,
          next.last_message_at,
          next.last_sender,
          next.unread ? 1 : 0,
          next.seen_at,
          next.updated_at,
          next.thread_url,
        );
      return next;
    });
  }

  // --- drafts ---

  createDraft(
    input: {
      thread_id: string;
      item_id: string | null;
      proposed_text: string;
      offered_price: number | null;
      warnings: string[];
      ttlHours: number;
    },
    now: Date,
  ): Draft {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO drafts (id, thread_id, item_id, proposed_text, offered_price, warnings_json, status,
           created_at, expires_at) VALUES (?,?,?,?,?,?,'pending',?,?)`,
      )
      .run(
        id,
        input.thread_id,
        input.item_id,
        input.proposed_text,
        input.offered_price,
        JSON.stringify(input.warnings),
        now.toISOString(),
        new Date(now.getTime() + input.ttlHours * 3_600_000).toISOString(),
      );
    return this.getDraft(id)!;
  }

  getDraft(id: string): Draft | null {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id);
    return row ? toDraft(row) : null;
  }

  listDrafts(filter: { status?: DraftStatus | undefined; thread_id?: string | undefined } = {}): Draft[] {
    return this.db
      .prepare(
        `SELECT * FROM drafts WHERE (?1 IS NULL OR status = ?1) AND (?2 IS NULL OR thread_id = ?2)
         ORDER BY created_at, id`,
      )
      .all(filter.status ?? null, filter.thread_id ?? null)
      .map(toDraft);
  }

  expireStaleDrafts(now: Date): void {
    this.db
      .prepare("UPDATE drafts SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?")
      .run(now.toISOString());
    this.db
      .prepare(
        `UPDATE drafts SET status = 'failed', error = 'interrupted; delivery unknown, check the thread'
         WHERE status = 'sending' AND claimed_at < ?`,
      )
      .run(new Date(now.getTime() - STALE_SENDING_MS).toISOString());
  }

  cancelDraft(id: string): Draft {
    const { changes } = this.db
      .prepare("UPDATE drafts SET status = 'cancelled' WHERE id = ? AND status = 'pending'")
      .run(id);
    const draft = this.getDraft(id);
    if (!draft) throw new AppError("not_found", "draft not found");
    if (Number(changes) === 0) {
      throw new AppError("draft_not_pending", `draft is ${draft.status}, not pending`, { status: draft.status });
    }
    return draft;
  }

  sendTimestampsSince(since: Date): number[] {
    return this.db
      .prepare("SELECT sent_at FROM send_log WHERE sent_at > ?")
      .all(since.toISOString())
      .map((row) => Date.parse(String(row.sent_at)));
  }

  /**
   * Atomically move a draft from `pending` to `sending` and reserve a rate-limit slot in `send_log`.
   * A refusal throws and changes nothing.
   */
  claimForSend(
    draftId: string,
    options: { now: Date; expectedText?: string | undefined; maxPerHour: number; minGapSeconds: number },
  ): Draft {
    const { now, expectedText, maxPerHour, minGapSeconds } = options;
    return this.transaction(() => {
      const draft = this.getDraft(draftId);
      assertSendable(draft, now, expectedText);
      // One send at a time, so a queued send cannot slip past the minimum gap.
      if (this.db.prepare("SELECT 1 FROM drafts WHERE status = 'sending'").get()) {
        throw new AppError("send_in_progress", "another message is being sent; try again shortly");
      }
      const lookback = Math.max(3_600_000, minGapSeconds * 1000);
      const since = new Date(Math.max(0, now.getTime() - lookback));
      const limit = checkRateLimit(this.sendTimestampsSince(since), now.getTime(), maxPerHour, minGapSeconds);
      if (!limit.allowed) {
        throw new AppError("rate_limited", `send refused: ${limit.reason}`, {
          reason: limit.reason,
          retry_after_ms: limit.retryAfterMs,
        });
      }
      const timestamp = now.toISOString();
      this.db.prepare("UPDATE drafts SET status = 'sending', claimed_at = ? WHERE id = ?").run(timestamp, draftId);
      this.db
        .prepare("INSERT INTO send_log (draft_id, thread_id, sent_at) VALUES (?,?,?)")
        .run(draftId, draft.thread_id, timestamp);
      return this.getDraft(draftId)!;
    });
  }

  completeSend(draftId: string, now: Date): Draft {
    const timestamp = now.toISOString();
    return this.transaction(() => {
      // `failed` too: stale recovery may have given up on a send that did finish.
      this.db
        .prepare(
          `UPDATE drafts SET status = 'sent', sent_at = ?, error = NULL
           WHERE id = ? AND status IN ('sending','failed')`,
        )
        .run(timestamp, draftId);
      this.db.prepare("UPDATE send_log SET sent_at = ? WHERE draft_id = ?").run(timestamp, draftId);
      return this.getDraft(draftId)!;
    });
  }

  /** The reserved slot is released only when the message certainly was not sent. */
  failSend(draftId: string, error: string, delivery: "not_sent" | "unknown"): void {
    this.transaction(() => {
      this.db
        .prepare("UPDATE drafts SET status = 'failed', error = ? WHERE id = ? AND status = 'sending'")
        .run(error, draftId);
      if (delivery === "not_sent") this.db.prepare("DELETE FROM send_log WHERE draft_id = ?").run(draftId);
    });
  }
}
