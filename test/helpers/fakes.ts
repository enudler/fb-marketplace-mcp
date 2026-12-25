import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import type {
  BrowserAdapter,
  ListingFormInput,
  SessionStatus,
  ThreadMessage,
  ThreadSummary,
} from "../../src/browser.js";
import { loadConfig, type Env } from "../../src/config.js";
import type { Deps } from "../../src/server.js";
import { Store } from "../../src/store.js";

export const TOKEN = "test-token-0123456789abcdef";

export function tempDir(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fbmp-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export const signedIn: SessionStatus = {
  authenticated: true,
  checkpoint: false,
  url: "https://www.facebook.com/",
  login_url: null,
};

export const thread = (over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  threadId: "1001",
  threadUrl: "https://www.facebook.com/messages/t/1001",
  buyerName: "Buyer A",
  listingTitle: "Blue chair",
  lastMessageText: "Is this available?",
  lastMessageAt: null,
  lastSender: "buyer",
  unread: true,
  ...over,
});

export class FakeAdapter implements BrowserAdapter {
  calls: string[] = [];
  session: SessionStatus = signedIn;
  threads: ThreadSummary[] = [thread()];
  messages: ThreadMessage[] = [{ sender: "buyer", text: "Is this available?", sentAt: null }];
  /** When set, the named method rejects with this error. */
  failures: Partial<Record<keyof BrowserAdapter, Error>> = {};
  sendGate: Promise<void> | undefined;
  publishGate: Promise<void> | undefined;
  forms: ListingFormInput[] = [];
  publishedUrl: string | null = "https://www.facebook.com/marketplace/item/77/";

  private record(method: keyof BrowserAdapter, detail = ""): void {
    this.calls.push(detail ? `${method}:${detail}` : method);
    const failure = this.failures[method];
    if (failure) throw failure;
  }

  async getSessionStatus(opts?: { includeScreenshot?: boolean }) {
    this.record("getSessionStatus");
    return { ...this.session, ...(opts?.includeScreenshot ? { screenshot_base64: "aGk=" } : {}) };
  }
  async listThreads() {
    this.record("listThreads");
    return this.threads;
  }
  async getThread(threadId: string) {
    this.record("getThread", threadId);
    return { thread: { threadId }, messages: this.messages };
  }
  async sendMessage(threadId: string, text: string) {
    this.record("sendMessage", `${threadId}:${text}`);
    await this.sendGate;
  }
  async markListingStatus(url: string, status: string) {
    this.record("markListingStatus", `${url}:${status}`);
  }
  async previewListingForm(input: ListingFormInput) {
    this.forms.push(input);
    this.record("previewListingForm", input.title);
    return { screenshot_base64: "cG5n" };
  }
  async publishListing(input: ListingFormInput) {
    this.forms.push(input);
    this.record("publishListing", input.title);
    await this.publishGate;
    return { fb_listing_url: this.publishedUrl };
  }
  async close() {
    this.record("close");
  }
}

export interface Harness extends Deps {
  browser: FakeAdapter;
  time: { now: Date };
  cleanup: () => void;
}

export function harness(env: Env = {}): Harness {
  const { dir, remove } = tempDir();
  const store = new Store(dir);
  const time = { now: new Date("2030-01-15T12:00:00.000Z") };
  return {
    config: loadConfig({ FB_DATA_DIR: dir, MCP_AUTH_TOKEN: TOKEN, ...env }),
    store,
    browser: new FakeAdapter(),
    clock: () => time.now,
    time,
    cleanup: () => {
      store.close();
      remove();
    },
  };
}

// --- a fake Playwright page, just deep enough for the adapter ---

export class FakeFacebook {
  url = "about:blank";
  signedIn = true;
  password = false;
  headings: string[] = [];
  links: { href: string; label: string | null; text: string }[] = [];
  emptyInbox = false;
  logLabel: string | null = "Messages in conversation with Buyer A";
  rows: string[] = ["Buyer A\nIs this available?"];
  composer = "";
  buttons = new Set<string>();
  dialog = false;
  actions: string[] = [];
  launches = 0;
  closes = 0;
  /** Where a navigation ends up, when not where it was sent. */
  redirect: ((url: string) => string) | undefined;
  failOn: string | undefined;
  swallowEnter = false;
  /** Enter empties the composer, but no new row shows up. */
  dropMessage = false;
  /** Runs on each poll wait, to render something late. */
  onWait: (() => void) | undefined;
  private closeListener: (() => void) | undefined;

  // The create-listing form.
  files: string[] = [];
  fields: Record<string, string> = {};
  categories = ["Furniture"];
  locations = ["Example City"];
  /** Which combobox is open. */
  openList: string | null = null;
  /** How the category and condition pickers render: their container and the role of each entry. */
  pickerRole: "listbox" | "menu" | "dialog" = "listbox";
  itemRole: "option" | "menuitem" | "button" = "option";
  /** The whole create form sits in a dialog. */
  formInDialog = false;
  descriptionHidden = false;
  /** Uploads finish: Next and Publish become enabled. */
  uploaded = true;
  /** Clicks on Next before Publish shows up. */
  steps = 1;
  /** Rewrites what a field keeps, like a length limit. */
  transform: ((field: string, value: string) => string) | undefined;
  /** What Publish does. By default it lands on the new listing. */
  onPublish: (() => void) | undefined;

  act(action: string): void {
    this.actions.push(action);
    if (this.failOn && action.startsWith(this.failOn)) throw new Error(`timeout: ${action}\ncall log`);
  }

  closeWindow(): void {
    this.closeListener?.();
  }

  launch = async (): Promise<BrowserContext> => {
    this.launches++;
    const page = {
      url: () => this.url,
      isClosed: () => false,
      context: () => context,
      goto: async (url: string) => {
        this.act(`goto ${url}`);
        this.url = this.redirect?.(url) ?? url;
      },
      waitForTimeout: async () => this.onWait?.(),
      screenshot: async () => Buffer.from("png"),
      locator: (selector: string) => this.locator(selector.includes("file") ? "file" : "password"),
      getByRole: (role: string, opts?: { name?: RegExp }) => this.pageRole(role, opts?.name),
    };
    const context = {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => (this.signedIn ? [{ name: "c_user" }] : []),
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
      on: (_event: string, listener: () => void) => {
        this.closeListener = listener;
      },
      close: async () => {
        this.closes++;
      },
    };
    return context as unknown as BrowserContext;
  };

  private pageRole(role: string, name?: RegExp): unknown {
    const matches = (labels: string[]) => labels.find((l) => name === undefined || name.test(l));
    if (role === "textbox" || role === "combobox") {
      const field = matches(["Title", "Price", "Category", "Condition", "Description", "Location"]);
      if (field) return this.locator(`field ${field}`);
    }
    if (role === "listbox" || role === "menu" || role === "dialog") return this.locator(role);
    // Page-wide lookups see the picker entries and the form's own buttons alike.
    if (role === "option") return this.entry(role, name);
    if (role === "button") {
      const form = matches(["Next", "Publish", "More details", "Save draft"]);
      if (form) return this.locator(`form ${form}`);
    }
    if (role === "link") return this.locator("link");
    return this.byRole(role, name);
  }

  /** An entry of the open picker, or a locator that matches nothing. */
  private entry(role: string, name?: RegExp): unknown {
    const offered =
      this.openList === "Category"
        ? this.categories
        : this.openList === "Condition"
          ? ["New", "Used - Like New", "Used - Good", "Used - Fair"]
          : this.openList === "Location"
            ? this.locations
            : [];
    const itemRole = this.openList === "Location" ? "option" : this.itemRole;
    const found = role === itemRole ? offered.find((l) => name === undefined || name.test(l)) : undefined;
    return this.locator(`option ${found}`);
  }

  /** Inside a listbox, menu or dialog. The create form is in a dialog only with `formInDialog`. */
  private within(container: string, role: string, name?: RegExp): unknown {
    const pickerRole = this.openList === "Location" ? "listbox" : this.pickerRole;
    if (this.openList && container === pickerRole) return this.entry(role, name);
    if (container !== "dialog") return this.locator("option undefined");
    if (this.formInDialog) return this.pageRole(role, name);
    return this.byRole(role, name);
  }

  private byRole(role: string, name?: RegExp): unknown {
    if (role === "button") {
      const labels = ["Confirm", "Mark as sold", "Mark as pending", "Mark as available"];
      return this.locator(`button ${labels.find((l) => name?.test(l))}`);
    }
    return this.locator(role);
  }

  /** `a.or(b)`: acts on `a` when it is visible, else on `b`. */
  private either(a: any, b: any): any {
    const pick = async () => ((await a.isVisible()) ? a : b);
    const combined = {
      first: () => combined,
      or: (other: any) => this.either(combined, other),
      filter: () => this.either(a.filter(), b.filter()),
      getByRole: (role: string, opts?: { name?: RegExp }) =>
        this.either(a.getByRole(role, opts), b.getByRole(role, opts)),
      isVisible: async () => (await pick()).isVisible(),
      click: async () => (await pick()).click(),
    };
    return combined;
  }

  private locator(kind: string): any {
    const isContainer = kind === "listbox" || kind === "menu" || kind === "dialog";
    const field = kind.startsWith("field ") ? kind.slice(6) : null;
    const self = {
      first: () => self,
      or: (other: any) => this.either(self, other),
      // Only used to drop the dialog that holds the form.
      filter: () => (kind === "dialog" && this.formInDialog ? this.locator("option undefined") : self),
      setInputFiles: async (paths: string[]) => {
        this.act(`upload ${paths.length}`);
        this.files = paths;
      },
      inputValue: async () => this.fields[field ?? ""] ?? "",
      isEnabled: async () => this.uploaded,
      getByRole: (role: string, opts?: { name?: RegExp }) =>
        isContainer ? this.within(kind, role, opts?.name) : this.byRole(role, opts?.name),
      getByText: () => this.locator("empty"),
      getAttribute: async () => this.logLabel,
      allInnerTexts: async () => (kind === "heading" ? this.headings : [...this.rows]),
      evaluateAll: async (fn: (elements: unknown[]) => unknown) =>
        fn(
          this.links.map((link) => ({
            getAttribute: (key: string) => (key === "href" ? link.href : link.label),
            innerText: link.text,
          })),
        ),
      isVisible: async () => {
        if (field) return field !== "Description" || !this.descriptionHidden;
        if (kind.startsWith("option ")) return kind !== "option undefined";
        if (kind === "form Next") return this.steps > 0;
        if (kind === "form Publish") return this.steps === 0;
        if (kind === "form More details") return this.descriptionHidden;
        if (kind === "form Save draft") return true;
        if (kind === "password") return this.password;
        if (kind === "empty") return this.emptyInbox;
        if (kind === "grid") return this.logLabel !== null;
        if (kind === "button Confirm") return this.dialog;
        return this.buttons.has(kind.replace("button ", ""));
      },
      click: async () => {
        this.act(`click ${kind}`);
        if (field) this.openList = field;
        else if (kind.startsWith("option ")) {
          if (this.openList) this.fields[this.openList] = kind.slice(7);
          this.openList = null;
        } else if (kind === "form More details") this.descriptionHidden = false;
        else if (kind === "form Next") this.steps--;
        else if (kind === "form Publish") {
          if (this.onPublish) this.onPublish();
          else this.url = "https://www.facebook.com/marketplace/item/500/";
        } else if (kind === "button Confirm") {
          this.dialog = false;
          this.buttons = new Set(["Mark as available"]);
        } else if (kind.startsWith("button ")) this.dialog = true;
      },
      fill: async (value: string) => {
        if (field) {
          this.act(`fill ${field}`);
          this.fields[field] = this.transform?.(field, value) ?? value;
          if (field === "Location") this.openList = "Location";
          return;
        }
        this.composer = value;
      },
      pressSequentially: async (value: string) => {
        this.act(`type ${value}`);
        this.composer += value;
      },
      press: async (key: string) => {
        this.act(`press ${key}`);
        if (key === "Shift+Enter") this.composer += "\n";
        if (key === "Enter" && !this.swallowEnter) {
          if (!this.dropMessage) this.rows.push(`You sent\n${this.composer}`);
          this.composer = "";
        }
      },
      innerText: async () => this.composer,
    };
    return self;
  }
}
