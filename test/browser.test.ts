import { describe, expect, it } from "vitest";
import {
  classifyPageState,
  exactName,
  formatPrice,
  newListingUrl,
  priceMatches,
  PublishError,
  type ListingFormInput,
  LayoutError,
  Mutex,
  NotAuthenticatedError,
  parseInboxRow,
  parseListingUrl,
  parseMessageRow,
  parseRelativeTime,
  parseThreadId,
  PlaywrightBrowserAdapter,
  SendError,
} from "../src/browser.js";
import { FakeFacebook } from "./helpers/fakes.js";

function setup(configure: (fb: FakeFacebook) => void = () => {}) {
  const fb = new FakeFacebook();
  configure(fb);
  const adapter = new PlaywrightBrowserAdapter({
    dataDir: "unused",
    loginUrl: "https://vnc.example.com",
    launch: fb.launch,
    random: () => 0,
  });
  return { fb, adapter };
}

describe("Mutex", () => {
  it("runs in order and releases after a rejection", async () => {
    const mutex = new Mutex();
    const order: number[] = [];
    const slow = mutex.run(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(1);
      throw new Error("x");
    });
    const next = mutex.run(async () => order.push(2));
    await expect(slow).rejects.toThrow("x");
    await next;
    expect(order).toEqual([1, 2]);
  });
});

describe("parsers", () => {
  it("parses thread ids", () => {
    expect(parseThreadId("/messages/t/123")).toBe("123");
    expect(parseThreadId("/messages/e2ee/t/456/")).toBe("456");
    expect(parseThreadId("https://www.facebook.com/messages/t/789?x=1")).toBe("789");
    expect(parseThreadId("https://www.messenger.com/t/5")).toBe("5");
    for (const bad of [
      "https://facebook.com.evil.example/messages/t/1",
      "http://www.facebook.com/messages/t/1",
      "javascript:alert(1)",
      "/messages/t/abc",
      `/messages/t/${"1".repeat(33)}`,
    ]) {
      expect(parseThreadId(bad)).toBeNull();
    }
  });

  it("parses listing URLs to canonical form", () => {
    expect(parseListingUrl("https://m.facebook.com/marketplace/item/42?ref=x")).toBe(
      "https://www.facebook.com/marketplace/item/42/",
    );
    for (const bad of [
      "https://facebook.com.evil.example/marketplace/item/1",
      "http://www.facebook.com/marketplace/item/1",
      "javascript:alert(1)",
      "https://user@www.facebook.com/marketplace/item/1",
      "https://www.facebook.com/marketplace/you",
      "nonsense",
    ]) {
      expect(parseListingUrl(bad)).toBeNull();
    }
  });

  it("classifies page states", () => {
    const signals = { hasUserCookie: true, hasPasswordField: false, headings: [] as string[] };
    expect(classifyPageState("https://www.facebook.com/", signals)).toBe("authenticated");
    expect(classifyPageState("https://www.facebook.com/", { ...signals, hasUserCookie: false })).toBe("logged_out");
    expect(classifyPageState("https://www.facebook.com/", { ...signals, hasPasswordField: true })).toBe("login");
    expect(classifyPageState("https://www.facebook.com/login.php", signals)).toBe("login");
    expect(classifyPageState("https://www.facebook.com/checkpoint/1", signals)).toBe("checkpoint");
    expect(classifyPageState("https://www.facebook.com/two_step_verification/x", signals)).toBe("checkpoint");
    expect(
      classifyPageState("https://www.facebook.com/messages", { ...signals, headings: ["Enter your PIN to restore"] }),
    ).toBe("checkpoint");
    expect(classifyPageState("https://www.facebook.com/", { ...signals, headings: ["Security check camera"] })).toBe(
      "authenticated",
    );
  });

  it("parses inbox rows, message rows and relative times", () => {
    expect(parseInboxRow("Buyer A · Blue chair\nYou: yes it is\n· 2h")).toEqual({
      buyerName: "Buyer A",
      listingTitle: "Blue chair",
      preview: "yes it is",
      lastSender: "seller",
      unread: false,
      timeLabel: "2h",
    });
    expect(parseInboxRow("Unread message:\nBuyer B\nהאם זה זמין? · 5m")).toMatchObject({
      preview: "האם זה זמין?",
      lastSender: "buyer",
      unread: true,
      listingTitle: null,
    });
    expect(parseInboxRow("")).toBeNull();
    expect(parseMessageRow("You sent\nhello", "Buyer A")).toMatchObject({ sender: "seller", text: "hello" });
    expect(parseMessageRow("Buyer\nhello", "Buyer A")).toMatchObject({ sender: "buyer", text: "hello" });
    expect(parseMessageRow("hello", "Buyer A")).toMatchObject({ sender: "unknown" });
    const now = new Date("2030-01-15T12:00:00Z");
    expect(parseRelativeTime("2 hours ago", now)).toBe("2030-01-15T10:00:00.000Z");
    expect(parseRelativeTime("1w", now)).toBe("2030-01-08T12:00:00.000Z");
    expect(parseRelativeTime("Tuesday", now)).toBeNull();
  });
});

describe("sender and time spoofing", () => {
  it.each(["You sent me the wrong address?", "You sent a photo of another chair", "You sent"])(
    "keeps the buyer preview %j",
    (text) => {
      expect(parseInboxRow(`Buyer A · Chair\n${text}\n· 2h`)).toMatchObject({ preview: text, lastSender: "buyer" });
    },
  );

  it.each([
    ["You: on my way", "on my way"],
    ["You sent a photo.", "You sent a photo."],
    ["You sent 3 photos", "You sent 3 photos"],
  ])("treats %j as the seller's", (text, preview) => {
    expect(parseInboxRow(`Buyer A · Chair\n${text}\n· 2h`)).toMatchObject({ preview, lastSender: "seller" });
  });

  it("applies the same rule to message row headers", () => {
    for (const text of ["You sent me the wrong address?", "You replied too late"]) {
      expect(parseMessageRow(`${text}\nhello`, "Buyer A")).toMatchObject({
        sender: "unknown",
        text: `${text}\nhello`,
      });
    }
    for (const header of ["You replied to Buyer", "You replied to Buyer A", "You replied to yourself"]) {
      expect(parseMessageRow(`${header}\nhello`, "Buyer A")).toMatchObject({ sender: "seller", text: "hello" });
    }
  });

  it.each(["now", "2 days", "yesterday"])("keeps the reply %j and takes the time only once", (reply) => {
    const expected = { preview: reply, lastSender: "buyer" };
    for (const tail of [`${reply}\n· 2h`, `${reply}\n·\n2h`, `${reply} · 2h`, `${reply}\n2h`]) {
      expect(parseInboxRow(`Buyer A · Chair\n${tail}`)).toMatchObject({ ...expected, timeLabel: "2h" });
    }
    expect(parseInboxRow(`Buyer A · Chair\n${reply}`)).toMatchObject({ ...expected, timeLabel: null });
  });
});

describe("session", () => {
  it("navigates from a blank page and takes a screenshot only on request", async () => {
    const { fb, adapter } = setup();
    const status = await adapter.getSessionStatus();
    expect(status).toMatchObject({ authenticated: true, login_url: "https://vnc.example.com" });
    expect(status.screenshot_base64).toBeUndefined();
    expect(fb.actions).toEqual(["goto https://www.facebook.com/"]);
    expect((await adapter.getSessionStatus({ includeScreenshot: true })).screenshot_base64).toBeTruthy();
  });

  it("never navigates away from a checkpoint or login page", async () => {
    for (const path of ["checkpoint/123?token=secret", "login/"]) {
      const { fb, adapter } = setup((f) => (f.url = `https://www.facebook.com/${path}`));
      const status = await adapter.getSessionStatus();
      expect(status.authenticated).toBe(false);
      expect(status.url).not.toContain("secret");
      await expect(adapter.listThreads()).rejects.toThrow(NotAuthenticatedError);
      await expect(adapter.sendMessage("1", "x")).rejects.toThrow(NotAuthenticatedError);
      expect(fb.actions).toEqual([]);
    }
  });

  it("relaunches after the window is closed, and close() without a launch does nothing", async () => {
    const { fb, adapter } = setup();
    await adapter.getSessionStatus();
    fb.closeWindow();
    await adapter.getSessionStatus();
    expect(fb.launches).toBe(2);

    const idle = setup();
    await idle.adapter.close();
    expect(idle.fb.launches).toBe(0);
    await expect(idle.adapter.getSessionStatus()).rejects.toThrow("shutting down");
    await expect(idle.adapter.sendMessage("1", "x")).rejects.toMatchObject({ delivery: "not_sent" });
  });
});

describe("reading", () => {
  it("lists threads from the inbox links", async () => {
    const { adapter } = setup((fb) => {
      fb.links = [
        { href: "/marketplace/you", label: null, text: "Selling" },
        { href: "/messages/t/11", label: "Unread", text: "Buyer A · Blue chair\nhello · 1h" },
      ];
    });
    expect(await adapter.listThreads()).toMatchObject([
      { threadId: "11", buyerName: "Buyer A", listingTitle: "Blue chair", lastMessageText: "hello", unread: true },
    ]);
  });

  it("returns an empty list only for an explicit empty state", async () => {
    await expect(setup().adapter.listThreads()).rejects.toThrow(LayoutError);
    expect(await setup((fb) => (fb.emptyInbox = true)).adapter.listThreads()).toEqual([]);
  });

  it("reads a thread and checks that the right one opened", async () => {
    const { adapter } = setup();
    const result = await adapter.getThread("11");
    expect(result.thread).toMatchObject({ threadId: "11", buyerName: "Buyer A" });
    expect(result.messages).toEqual([{ sender: "buyer", text: "Is this available?", sentAt: null }]);
    const other = setup((fb) => (fb.redirect = () => "https://www.facebook.com/messages/t/99"));
    await expect(other.adapter.getThread("11")).rejects.toThrow(LayoutError);
  });
});

describe("late message rows", () => {
  it("waits for a row inside the grid", async () => {
    const { adapter } = setup((fb) => {
      fb.rows = [];
      fb.onWait = () => (fb.rows = ["Buyer A\nlate"]);
    });
    expect((await adapter.getThread("11")).messages).toMatchObject([{ text: "late" }]);
  });

  it("throws LayoutError for a grid without rows, and does not send", async () => {
    const { fb, adapter } = setup((f) => (f.rows = []));
    await expect(adapter.getThread("11")).rejects.toThrow(LayoutError);
    await expect(adapter.sendMessage("11", "hi")).rejects.toMatchObject({ delivery: "not_sent" });
    expect(fb.actions).not.toContain("press Enter");
  });

  it("does not take an older identical message that loads late as confirmation", async () => {
    const { adapter } = setup((fb) => {
      fb.rows = [];
      fb.dropMessage = true;
      fb.onWait = () => (fb.rows = ["You sent\nhi"]);
    });
    await expect(adapter.sendMessage("11", "hi")).rejects.toMatchObject({ delivery: "unknown" });
  });
});

describe("sending", () => {
  it("types a long run without spaces in short chunks, keeping characters whole", async () => {
    const { fb, adapter } = setup();
    const text = `${"a".repeat(49)}😀${"b".repeat(600)}${" ".repeat(300)}end`;
    await adapter.sendMessage("11", text);
    const chunks = fb.actions.filter((a) => a.startsWith("type ")).map((a) => a.slice("type ".length));
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
      expect([...chunk].length).toBeLessThanOrEqual(100);
      expect(chunk).not.toMatch(/\p{Surrogate}/u);
    }
  });

  it("types lines with Shift+Enter and presses Enter once", async () => {
    const { fb, adapter } = setup();
    await adapter.sendMessage("11", "first line\nsecond");
    expect(fb.actions.filter((a) => a.startsWith("press"))).toEqual(["press Shift+Enter", "press Enter"]);
    expect(fb.actions.some((a) => a.startsWith("type ") && a.includes("\n"))).toBe(false);
    expect(fb.rows.at(-1)).toBe("You sent\nfirst line\nsecond");
  });

  it.each([
    ["URL mismatch", (fb: FakeFacebook) => (fb.redirect = () => "https://www.facebook.com/messages/t/99")],
    ["composer timeout", (fb: FakeFacebook) => (fb.failOn = "click textbox")],
  ])("is not_sent on %s", async (_name, configure) => {
    const { fb, adapter } = setup(configure);
    await expect(adapter.sendMessage("11", "hi")).rejects.toMatchObject({ name: "SendError", delivery: "not_sent" });
    expect(fb.actions).not.toContain("press Enter");
  });

  it.each([
    ["Enter failing", (fb: FakeFacebook) => (fb.failOn = "press Enter")],
    ["no confirmation", (fb: FakeFacebook) => (fb.swallowEnter = true)],
  ])("is unknown on %s", async (_name, configure) => {
    const { fb, adapter } = setup(configure);
    const error = await adapter.sendMessage("11", "hi").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SendError);
    expect((error as SendError).delivery).toBe("unknown");
    expect(fb.actions.filter((a) => a === "press Enter")).toHaveLength(1);
  });
});

describe("markListingStatus", () => {
  const url = "https://www.facebook.com/marketplace/item/42/";

  it("clicks, confirms and verifies", async () => {
    const { fb, adapter } = setup((f) => (f.buttons = new Set(["Mark as sold", "Mark as pending"])));
    await adapter.markListingStatus(url, "sold");
    expect(fb.actions).toContain("click button Mark as sold");
    expect(fb.actions).toContain("click button Confirm");
  });

  it("does not click when already in the state", async () => {
    const { fb, adapter } = setup((f) => (f.buttons = new Set(["Mark as available"])));
    await adapter.markListingStatus(url, "sold");
    expect(fb.actions.filter((a) => a.startsWith("click"))).toEqual([]);
  });

  it("fails loudly without the buttons or with a bad URL", async () => {
    await expect(setup().adapter.markListingStatus(url, "sold")).rejects.toThrow(LayoutError);
    await expect(setup().adapter.markListingStatus("https://evil.example/", "sold")).rejects.toThrow("invalid");
  });
});

const FORM: ListingFormInput = {
  title: "Blue chair",
  price: 1500,
  category: "Furniture",
  condition: "used_good",
  description: "Solid",
  location: "Example City",
  photoPaths: ["/p/1.jpg", "/p/2.jpg"],
};
const itemUrl = (id: number) => `https://www.facebook.com/marketplace/item/${id}/`;
const link = (id: number, text = "Blue chair") => ({ href: `/marketplace/item/${id}/?ref=x`, label: null, text });
const SELLING = "https://www.facebook.com/marketplace/you/selling";
const clicked = (fb: FakeFacebook) => fb.actions.filter((a) => /^click form (Next|Publish)/.test(a));

describe("listing helpers", () => {
  it("formats and compares prices", () => {
    expect(formatPrice(1500)).toBe("1500");
    expect(formatPrice(12.5)).toBe("12.5");
    expect(formatPrice(1e21)).not.toContain("e");
    for (const shown of ["1500", "$1,500", "₪ 1,500", "1,500.00 €"]) expect(priceMatches(shown, 1500)).toBe(true);
    for (const shown of ["", "150", "1.500", "abc"]) expect(priceMatches(shown, 1500)).toBe(false);
  });

  it("matches labels exactly", () => {
    expect(exactName("Used - Good").test("used - good")).toBe(true);
    expect(exactName("New").test("Like New")).toBe(false);
    expect(exactName("A+ (b)").test("A+ (b)")).toBe(true);
  });

  it("identifies only an unambiguous new listing", () => {
    const before = new Set([itemUrl(1)]);
    const old = link(1);
    expect(newListingUrl(before, [old, link(2)], "Blue chair")).toBe(itemUrl(2));
    expect(newListingUrl(before, [old], "Blue chair")).toBeNull();
    expect(newListingUrl(before, [old, link(2, "Lamp")], "Blue chair")).toBeNull();
    expect(newListingUrl(before, [link(2), link(3)], "Blue chair")).toBeNull();
    expect(newListingUrl(new Set(), [link(2)], "Blue chair")).toBeNull();
  });
});

describe("previewListingForm", () => {
  it("fills the form and screenshots it without Next or Publish", async () => {
    const { fb, adapter } = setup((f) => (f.descriptionHidden = true));
    await expect(adapter.previewListingForm(FORM)).resolves.toEqual({
      screenshot_base64: Buffer.from("png").toString("base64"),
    });
    expect(fb.files).toEqual(FORM.photoPaths);
    expect(fb.fields).toEqual({
      Title: "Blue chair",
      Price: "1500",
      Category: "Furniture",
      Condition: "Used - Good",
      Description: "Solid",
      Location: "Example City",
    });
    expect(fb.actions).toContain("click form More details");
    expect(clicked(fb)).toEqual([]);
  });

  it("skips an empty description and location", async () => {
    const { fb, adapter } = setup();
    await adapter.previewListingForm({ ...FORM, description: null, location: null });
    expect(Object.keys(fb.fields)).toEqual(["Title", "Price", "Category", "Condition"]);
  });

  it.each([
    ["signed out", (f: FakeFacebook) => (f.signedIn = false)],
    ["at a checkpoint", (f: FakeFacebook) => (f.headings = ["Security check"])],
  ])("uploads nothing when %s", async (_name, configure) => {
    const { fb, adapter } = setup(configure);
    await expect(adapter.previewListingForm(FORM)).rejects.toThrow(NotAuthenticatedError);
    expect(fb.files).toEqual([]);
  });

  it.each([
    ["category not offered", (f: FakeFacebook) => (f.categories = ["Toys"])],
    ["no location suggestion", (f: FakeFacebook) => (f.locations = [])],
    ["price field", (f: FakeFacebook) => (f.transform = (k, v) => (k === "Price" ? "15" : v))],
    ["title field", (f: FakeFacebook) => (f.transform = (k, v) => (k === "Title" ? v.slice(0, 4) : v))],
    ["Next or Publish", (f: FakeFacebook) => (f.uploaded = false)],
  ])("raises: %s", async (message, configure) => {
    const { adapter } = setup(configure);
    await expect(adapter.previewListingForm(FORM)).rejects.toThrow(message);
  });
});

describe("category and condition pickers", () => {
  it.each([
    ["listbox", "option"],
    ["menu", "menuitem"],
    ["menu", "button"],
    ["dialog", "button"],
  ] as const)("picks from a %s of %s entries", async (pickerRole, itemRole) => {
    const { fb, adapter } = setup((f) => {
      f.pickerRole = pickerRole;
      f.itemRole = itemRole;
    });
    await adapter.previewListingForm(FORM);
    expect(fb.fields.Category).toBe("Furniture");
    expect(clicked(fb)).toEqual([]);
  });

  // steps = 0 shows an enabled Publish button, steps = 1 an enabled Next button.
  it.each([
    ["Publish", 0],
    [" publish ", 0],
    ["Next", 1],
    ["Post", 0],
    ["Submit", 0],
  ])("preview with category %j cannot click a form action", async (category, steps) => {
    // Refused even when the picker itself offers an entry of that name.
    for (const categories of [["Furniture"], [category.trim()]]) {
      const { fb, adapter } = setup((f) => {
        f.steps = steps;
        f.categories = categories;
        f.itemRole = "button";
      });
      await expect(adapter.previewListingForm({ ...FORM, category })).rejects.toThrow("name of a form action");
      expect(fb.actions.filter((a) => a.startsWith("click "))).toEqual([]);
      expect(fb.url).not.toContain("/marketplace/item/");
    }
  });

  it.each([
    ["a listbox", () => {}],
    ["a dialog", (f: FakeFacebook) => (f.pickerRole = "dialog")],
    ["a form inside a dialog", (f: FakeFacebook) => (f.formInDialog = true)],
  ])("never clicks a form button outside the opened picker, with %s", async (_what, configure) => {
    const { fb, adapter } = setup((f) => {
      configure(f);
      f.itemRole = "button";
    });
    await expect(adapter.previewListingForm({ ...FORM, category: "Save draft" })).rejects.toThrow(
      "category not offered",
    );
    expect(fb.actions).not.toContain("click form Save draft");
  });

  it("publish refuses a reserved category before anything is sent", async () => {
    const { fb, adapter } = setup((f) => (f.steps = 0));
    const error = await adapter.publishListing({ ...FORM, category: "Publish" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "PublishError", delivery: "not_sent" });
    expect(clicked(fb)).toEqual([]);
  });
});

describe("publishListing", () => {
  it("clicks Next and Publish once and takes the URL from the redirect", async () => {
    const { fb, adapter } = setup();
    await expect(adapter.publishListing(FORM)).resolves.toEqual({ fb_listing_url: itemUrl(500) });
    expect(clicked(fb)).toEqual(["click form Next", "click form Publish"]);
  });

  const toSelling = (after: ReturnType<typeof link>[], before = [link(1)]) => (f: FakeFacebook) => {
    f.links = before;
    f.onPublish = () => {
      f.url = SELLING;
      f.links = after;
    };
  };

  it.each([
    ["a new link", toSelling([link(1), link(2)]), itemUrl(2)],
    ["only the old same-title link", toSelling([link(1)]), null],
    ["two new links", toSelling([link(1), link(2), link(3)]), null],
    ["an empty snapshot", toSelling([link(2)], []), null],
  ])("handles %s on the selling page", async (_name, configure, url) => {
    const { adapter } = setup(configure);
    await expect(adapter.publishListing(FORM)).resolves.toEqual({ fb_listing_url: url });
  });

  const failure = async (configure: (f: FakeFacebook) => void) => {
    const { fb, adapter } = setup(configure);
    const error = await adapter.publishListing(FORM).catch((e: unknown) => e);
    return { fb, error: error as PublishError };
  };

  it.each([
    ["a missing category", (f: FakeFacebook) => (f.categories = [])],
    ["a failing upload", (f: FakeFacebook) => (f.failOn = "upload")],
    ["a failing Next", (f: FakeFacebook) => (f.failOn = "click form Next")],
  ])("is not_sent after %s", async (_name, configure) => {
    const { fb, error } = await failure(configure);
    expect(error).toBeInstanceOf(PublishError);
    expect(error.delivery).toBe("not_sent");
    expect(fb.actions).not.toContain("click form Publish");
  });

  it("rethrows a sign-in problem found before the click", async () => {
    const { error } = await failure((f) => (f.signedIn = false));
    expect(error).toBeInstanceOf(NotAuthenticatedError);
  });

  it.each([
    ["the click times out", (f: FakeFacebook) => (f.failOn = "click form Publish")],
    ["nothing confirms", (f: FakeFacebook) => (f.onPublish = () => {})],
    ["a checkpoint appears", (f: FakeFacebook) => (f.onPublish = () => (f.headings = ["Security check"]))],
    [
      "the window closes",
      (f: FakeFacebook) =>
        (f.onPublish = () => {
          f.onWait = () => {
            throw new Error("Target closed");
          };
        }),
    ],
  ])("is unknown when %s, with a single click", async (_name, configure) => {
    const { fb, error } = await failure(configure);
    expect(error).toBeInstanceOf(PublishError);
    expect(error.delivery).toBe("unknown");
    expect(fb.actions.filter((a) => a === "click form Publish")).toHaveLength(1);
  });
});
