import { describe, expect, it } from "vitest";
import { healthMessage, VERSION } from "../src/index.js";

describe("bootstrap", () => {
  it("exports version and health message", () => {
    expect(VERSION).toBe("0.1.0");
    expect(healthMessage()).toBe("ok");
  });
});
