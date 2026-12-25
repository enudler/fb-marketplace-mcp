import { join } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright-core";

export interface SessionStatus {
  authenticated: boolean;
  checkpoint: boolean;
  url: string | null;
  login_url: string | null;
  screenshot_base64?: string;
  error?: string;
}

export type MessageSender = "buyer" | "seller" | "unknown";

export interface ThreadSummary {
  threadId: string;
  threadUrl: string;
  buyerName: string;
  listingTitle: string | null;
  lastMessageText: string;
  lastMessageAt: string | null;
  lastSender: MessageSender;
  unread: boolean;
}

export interface ThreadMessage {
  sender: MessageSender;
  text: string;
  sentAt: string | null;
}

export type ListingStatus = "listed" | "pending" | "sold";

export interface BrowserAdapter {
  getSessionStatus(opts?: { includeScreenshot?: boolean }): Promise<SessionStatus>;
  listThreads(opts?: { limit?: number }): Promise<ThreadSummary[]>;
  getThread(
    threadId: string,
    opts?: { limit?: number; threadUrl?: string },
  ): Promise<{ thread: Partial<ThreadSummary>; messages: ThreadMessage[] }>;
  sendMessage(threadId: string, text: string, opts?: { threadUrl?: string }): Promise<void>;
  markListingStatus(listingUrl: string, status: ListingStatus): Promise<void>;
  close(): Promise<void>;
}

export class NotAuthenticatedError extends Error {
  override name = "NotAuthenticatedError";
  constructor(readonly session: SessionStatus) {
    super(
      session.checkpoint
        ? "Facebook needs a security check; finish it in the noVNC browser"
        : "Not signed in to Facebook; sign in through the noVNC browser",
    );
  }
}

export class SendError extends Error {
  override name = "SendError";
  constructor(
    message: string,
    readonly delivery: "not_sent" | "unknown",
  ) {
    super(message);
  }
}

/** A signed-in page without the expected anchors: the selectors are out of date. */
export class LayoutError extends Error {
  override name = "LayoutError";
}

export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

// --- URLs and labels (unverified against live Facebook; adjust here) ---

const HOME_URL = "https://www.facebook.com/";
const INBOX_URL = "https://www.facebook.com/marketplace/inbox/";
const threadPageUrl = (id: string) => `https://www.facebook.com/messages/t/${id}`;
const CHECKPOINT_PATHS = /^\/(checkpoint|two_step_verification|two_factor|auth_platform)(\/|$)/;
const LOGIN_PATHS = /^\/(login|recover)(\/|\.php|$)/;
const CHECKPOINT_HEADINGS =
  /^(enter your pin|enter (the |your )?(6-digit |login |security )?code|security check$|two-factor authentication|check your notifications on another device|confirm (your identity|it['’]?s you)|your account has been (locked|suspended)|we suspended your account)/i;
const EMPTY_INBOX = /no messages|no conversations|you don['’]t have any messages/i;
const MESSAGE_LOG = /messages in conversation/i;
const COMPOSER = /message/i;
const LISTING_BUTTONS: Record<ListingStatus, RegExp> = {
  sold: /^mark as sold$/i,
  pending: /^mark as pending$/i,
  listed: /^mark as available$/i,
};
const CONFIRM_BUTTON = /^(confirm|yes|done|ok|mark( as (sold|pending|available))?)$/i;

const ACTION_TIMEOUT_MS = 15_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const POLL_MS = 500;
const POLLS = ACTION_TIMEOUT_MS / POLL_MS;
const MAX_TYPING_MS = 30_000;
// Each chunk is one `pressSequentially` call, so it must finish well inside ACTION_TIMEOUT_MS.
const TYPING_CHUNKS = /\S{1,50}\s{0,50}|\s{1,50}/gu;
// The only "You sent …" previews written by Facebook itself; anything else may be the buyer's own words.
const OWN_ATTACHMENT =
  /^you sent (an? (photo|video|attachment|voice message|gif|sticker|link)|\d+ (photos|videos|attachments))\.?$/i;

// --- pure helpers ---

const isFacebookHost = (host: string) => /(^|\.)(facebook|messenger)\.com$/.test(host);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value, HOME_URL);
  } catch {
    return null;
  }
}

export function isFacebookUrl(value: string): boolean {
  const url = parseUrl(value);
  return url !== null && url.protocol === "https:" && isFacebookHost(url.hostname);
}

/** Thread id from `/messages/t/<id>` or `/messages/e2ee/t/<id>`, relative or absolute. */
export function parseThreadId(href: string): string | null {
  const url = parseUrl(href);
  if (!url || url.protocol !== "https:" || !isFacebookHost(url.hostname)) return null;
  const path = url.hostname.endsWith("messenger.com")
    ? /^(?:\/messages)?(?:\/e2ee)?\/t\/(\d{1,32})\/?$/
    : /^\/messages(?:\/e2ee)?\/t\/(\d{1,32})\/?$/;
  return path.exec(url.pathname)?.[1] ?? null;
}

/** The canonical form of a Marketplace item URL, or null. */
export function parseListingUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (!["facebook.com", "www.facebook.com", "m.facebook.com"].includes(url.hostname)) return null;
  const id = /^\/marketplace\/item\/(\d+)\/?$/.exec(url.pathname)?.[1];
  return id ? `https://www.facebook.com/marketplace/item/${id}/` : null;
}

export interface PageSignals {
  hasUserCookie: boolean;
  hasPasswordField: boolean;
  headings: string[];
}

export type PageState = "authenticated" | "checkpoint" | "login" | "logged_out";

export function classifyPageState(url: string, signals: PageSignals): PageState {
  const path = parseUrl(url)?.pathname ?? "";
  if (CHECKPOINT_PATHS.test(path) || signals.headings.some((h) => CHECKPOINT_HEADINGS.test(h.trim()))) {
    return "checkpoint";
  }
  if (LOGIN_PATHS.test(path) || signals.hasPasswordField) return "login";
  return signals.hasUserCookie ? "authenticated" : "logged_out";
}

const TIME_UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};

export function parseRelativeTime(label: string, now: Date): string | null {
  const text = label.trim().toLowerCase();
  if (text === "now" || text === "just now") return now.toISOString();
  if (text === "yesterday") return new Date(now.getTime() - TIME_UNITS.d!).toISOString();
  const match = /^(\d{1,3}) ?(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|y|yrs?|years?)( ago)?$/.exec(text);
  if (!match) return null;
  return new Date(now.getTime() - Number(match[1]) * TIME_UNITS[match[2]![0]!]!).toISOString();
}

export interface InboxRow {
  buyerName: string;
  listingTitle: string | null;
  preview: string;
  lastSender: MessageSender;
  unread: boolean;
  timeLabel: string | null;
}

/** Row text: "Buyer · Listing title", then the preview, optionally followed by "· 2h". */
export function parseInboxRow(label: string): InboxRow | null {
  let unread = false;
  const lines: string[] = [];
  for (const line of label.split("\n").map((l) => l.trim())) {
    if (/^(unread( message)?|mark as read)[:.]?$/i.test(line)) unread = true;
    else if (line && line !== "·") lines.push(line);
  }

  // The time is taken once, from the end of the row: earlier lines such as "now" or "2 days" are replies.
  let timeLabel: string | null = null;
  const isTime = (value: string) => parseRelativeTime(value, new Date(0)) !== null;
  const last = lines.at(-1) ?? "";
  const suffix = /^(.*?)\s*·\s*([^·]+)$/.exec(last);
  if (suffix && isTime(suffix[2]!)) {
    timeLabel = suffix[2]!;
    if (suffix[1]) lines[lines.length - 1] = suffix[1];
    else lines.pop();
  } else if (lines.length > 2 && isTime(last)) {
    // Without "·", a lone line after the name is the preview, not the time.
    timeLabel = last;
    lines.pop();
  }

  const [head, ...rest] = lines;
  if (!head) return null;
  const [buyerName = "", ...title] = head.split(" · ");
  const raw = rest.join(" ");
  const prefix = /^you:\s*/i.exec(raw)?.[0] ?? "";
  const own = prefix !== "" || OWN_ATTACHMENT.test(raw);
  return {
    buyerName,
    listingTitle: title.join(" · ") || null,
    preview: raw.slice(prefix.length),
    lastSender: own ? "seller" : raw ? "buyer" : "unknown",
    unread,
    timeLabel,
  };
}

/** A message row may start with a "You sent" or sender-name line. Unattributed rows stay "unknown". */
export function parseMessageRow(rowText: string, buyerName: string | null): ThreadMessage | null {
  const lines = rowText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0];
  if (first === undefined) return null;
  const names = buyerName ? [buyerName, buyerName.split(" ")[0]] : [];
  const replied = /^you replied to (.+)$/i.exec(first)?.[1];
  let sender: MessageSender = "unknown";
  if (/^you( sent)?$/i.test(first) || replied === "yourself" || names.includes(replied)) sender = "seller";
  else if (names.includes(first)) sender = "buyer";
  if (sender !== "unknown") lines.shift();
  const text = lines.join("\n");
  return text ? { sender, text, sentAt: null } : null;
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** First line only: Playwright appends long call logs. */
export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split("\n")[0] ?? "").slice(0, 300);
}

// --- Playwright adapter ---

export interface LaunchOptions {
  headless: false;
  locale: string;
  handleSIGINT: boolean;
  handleSIGTERM: boolean;
  handleSIGHUP: boolean;
}

export type Launch = (profileDir: string, options: LaunchOptions) => Promise<BrowserContext>;

const launchChromium: Launch = async (profileDir, options) => {
  const { chromium } = await import("playwright-core");
  return chromium.launchPersistentContext(profileDir, options);
};

export interface AdapterOptions {
  dataDir: string;
  loginUrl: string | null;
  launch?: Launch;
  random?: () => number;
}

export class PlaywrightBrowserAdapter implements BrowserAdapter {
  private readonly mutex = new Mutex();
  private context: BrowserContext | null = null;
  private closed = false;

  constructor(private readonly options: AdapterOptions) {}

  private run<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      if (this.closed) throw new Error("browser is shutting down");
      return fn(await this.page());
    });
  }

  private async page(): Promise<Page> {
    if (!this.context) {
      const launch = this.options.launch ?? launchChromium;
      const context = await launch(join(this.options.dataDir, "chrome-profile"), {
        headless: false,
        locale: "en-US",
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      context.setDefaultTimeout(ACTION_TIMEOUT_MS);
      context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      // For example, the window was closed in noVNC: launch again next time.
      context.on("close", () => {
        if (this.context === context) this.context = null;
      });
      this.context = context;
    }
    return this.context.pages().find((p) => !p.isClosed()) ?? (await this.context.newPage());
  }

  private async session(page: Page): Promise<SessionStatus> {
    const url = page.url();
    const cookies = await page.context().cookies(HOME_URL);
    const state = classifyPageState(url, {
      hasUserCookie: cookies.some((c) => c.name === "c_user"),
      hasPasswordField: await page.locator('input[type="password"]').first().isVisible(),
      headings: await page.getByRole("heading").allInnerTexts(),
    });
    const parsed = url === "about:blank" ? null : parseUrl(url);
    return {
      authenticated: state === "authenticated",
      checkpoint: state === "checkpoint",
      // No query string: checkpoint URLs can carry tokens.
      url: parsed ? `${parsed.origin}${parsed.pathname}` : null,
      login_url: this.options.loginUrl,
    };
  }

  private async assertSignedIn(page: Page): Promise<void> {
    const session = await this.session(page);
    if (!session.authenticated) throw new NotAuthenticatedError(session);
  }

  /** Navigate, but never away from a sign-in that a human may be halfway through. */
  private async open(page: Page, url: string): Promise<void> {
    if (isFacebookUrl(page.url())) await this.assertSignedIn(page);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await this.assertSignedIn(page);
  }

  private async openThread(page: Page, threadId: string, threadUrl?: string): Promise<string> {
    if (!/^\d{1,32}$/.test(threadId)) throw new Error("invalid thread id");
    const url =
      threadUrl && parseThreadId(threadUrl) === threadId ? new URL(threadUrl, HOME_URL).href : threadPageUrl(threadId);
    await this.open(page, url);
    if (parseThreadId(page.url()) !== threadId) throw new LayoutError("the page did not open the requested thread");
    return url;
  }

  /** Poll until `probe` returns something; otherwise a sign-in error or a LayoutError. */
  private async poll<T>(page: Page, what: string, probe: () => Promise<T | null>): Promise<T> {
    for (let attempt = 0; attempt < POLLS; attempt++) {
      const result = await probe();
      if (result !== null) return result;
      await page.waitForTimeout(POLL_MS);
    }
    await this.assertSignedIn(page);
    throw new LayoutError(`could not find ${what}; the Facebook layout may have changed`);
  }

  getSessionStatus(opts: { includeScreenshot?: boolean } = {}): Promise<SessionStatus> {
    return this.run(async (page) => {
      if (!isFacebookUrl(page.url())) await page.goto(HOME_URL, { waitUntil: "domcontentloaded" });
      const session = await this.session(page);
      if (opts.includeScreenshot) {
        session.screenshot_base64 = (await page.screenshot({ type: "png" })).toString("base64");
      }
      return session;
    });
  }

  listThreads(opts: { limit?: number } = {}): Promise<ThreadSummary[]> {
    return this.run(async (page) => {
      await this.open(page, INBOX_URL);
      const main = page.getByRole("main");
      return this.poll(page, "the Marketplace inbox conversations", async () => {
        const links = await main.getByRole("link").evaluateAll((elements) =>
          elements.map((element) => ({
            href: element.getAttribute("href"),
            label: element.getAttribute("aria-label"),
            text: (element as HTMLElement).innerText,
          })),
        );
        const now = new Date();
        const threads = new Map<string, ThreadSummary>();
        for (const link of links) {
          const threadId = link.href ? parseThreadId(link.href) : null;
          if (!threadId || threads.has(threadId)) continue;
          const row = parseInboxRow(link.text || link.label || "");
          if (!row) continue;
          threads.set(threadId, {
            threadId,
            threadUrl: new URL(link.href!, HOME_URL).href,
            buyerName: row.buyerName,
            listingTitle: row.listingTitle,
            lastMessageText: row.preview,
            lastMessageAt: row.timeLabel ? parseRelativeTime(row.timeLabel, now) : null,
            lastSender: row.lastSender,
            unread: row.unread || /\bunread\b/i.test(link.label ?? ""),
          });
        }
        if (threads.size > 0) return [...threads.values()].slice(0, opts.limit ?? 20);
        // Only an explicit empty state may produce an empty list.
        return (await main.getByText(EMPTY_INBOX).first().isVisible()) ? [] : null;
      });
    });
  }

  private messageLog(page: Page): Locator {
    return page.getByRole("main").getByRole("grid", { name: MESSAGE_LOG });
  }

  private async messageRows(page: Page): Promise<string[]> {
    const log = this.messageLog(page);
    // The grid can render before its messages, and no rows would read as an empty conversation.
    return this.poll(page, "the conversation messages", async () => {
      if (!(await log.isVisible())) return null;
      const rows = await log.getByRole("row").allInnerTexts();
      return rows.length > 0 ? rows : null;
    });
  }

  getThread(
    threadId: string,
    opts: { limit?: number; threadUrl?: string } = {},
  ): Promise<{ thread: Partial<ThreadSummary>; messages: ThreadMessage[] }> {
    return this.run(async (page) => {
      const threadUrl = await this.openThread(page, threadId, opts.threadUrl);
      const rows = await this.messageRows(page);
      const label = (await this.messageLog(page).getAttribute("aria-label")) ?? "";
      const [buyerName, ...title] = label.replace(/^.*messages in conversation (with|titled)\s*/i, "").split(" · ");
      const messages = rows
        .map((row) => parseMessageRow(row, buyerName || null))
        .filter((m): m is ThreadMessage => m !== null)
        .slice(-(opts.limit ?? 30));
      return {
        thread: {
          threadId,
          threadUrl,
          ...(buyerName ? { buyerName } : {}),
          ...(title.length ? { listingTitle: title.join(" · ") } : {}),
        },
        messages,
      };
    });
  }

  sendMessage(threadId: string, text: string, opts: { threadUrl?: string } = {}): Promise<void> {
    return this.mutex
      .run(async () => {
        if (this.closed) throw new SendError("browser is shutting down", "not_sent");
        const wanted = collapse(text);
        let page: Page;
        let composer: Locator;
        let before: number;
        const countSent = async () => (await this.messageRows(page)).filter((r) => collapse(r).includes(wanted)).length;
        try {
          page = await this.page();
          await this.openThread(page, threadId, opts.threadUrl);
          composer = page.getByRole("main").getByRole("textbox", { name: COMPOSER });
          await composer.click();
          await composer.fill("");
          await this.type(composer, text);
          if (collapse(await composer.innerText()) !== wanted) {
            await composer.fill("");
            throw new LayoutError("the composer text does not match the draft");
          }
          before = await countSent();
        } catch (error) {
          if (error instanceof NotAuthenticatedError) throw error;
          throw new SendError(errorText(error), "not_sent");
        }

        // From here on the message may have left, so never retry.
        try {
          await composer.press("Enter");
          await this.poll(page, "the sent message", async () =>
            collapse(await composer.innerText()) === "" && (await countSent()) > before ? true : null,
          );
        } catch (error) {
          throw new SendError(errorText(error), "unknown");
        }
      });
  }

  /** Human-like typing. A typed newline would send a partial message, so lines use Shift+Enter. */
  private async type(composer: Locator, text: string): Promise<void> {
    const random = this.options.random ?? Math.random;
    const maxDelay = Math.min(90, Math.floor(MAX_TYPING_MS / Math.max(1, text.length)));
    const lines = text.replace(/\t/g, " ").split(/\r\n|\r|\n/);
    for (const [index, line] of lines.entries()) {
      if (index > 0) await composer.press("Shift+Enter");
      for (const chunk of line.match(TYPING_CHUNKS) ?? []) {
        await composer.pressSequentially(chunk, { delay: Math.round(maxDelay * (0.35 + 0.65 * random())) });
      }
    }
  }

  markListingStatus(listingUrl: string, status: ListingStatus): Promise<void> {
    return this.run(async (page) => {
      const url = parseListingUrl(listingUrl);
      if (!url) throw new Error("invalid listing URL");
      await this.open(page, url);
      if (parseListingUrl(page.url()) !== url) throw new LayoutError("the page did not open the requested listing");

      const button = (target: ListingStatus) =>
        page.getByRole("main").getByRole("button", { name: LISTING_BUTTONS[target] }).first();
      // The state is read from which buttons the owner is offered.
      const state = async (): Promise<ListingStatus | null> => {
        const sold = await button("sold").isVisible();
        const pending = await button("pending").isVisible();
        if (await button("listed").isVisible()) return sold ? "pending" : "sold";
        return sold || pending ? "listed" : null;
      };

      if ((await this.poll(page, "the listing status buttons", state)) === status) return;
      await button(status).click();
      const confirm = page.getByRole("dialog").getByRole("button", { name: CONFIRM_BUTTON }).first();
      await this.poll(page, `the listing marked as ${status}`, async () => {
        if (await confirm.isVisible()) {
          await confirm.click();
          return null;
        }
        return (await state()) === status ? true : null;
      });
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return this.mutex.run(async () => {
      const context = this.context;
      this.context = null;
      await context?.close();
    });
  }
}
