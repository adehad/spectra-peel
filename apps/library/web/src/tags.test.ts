import { describe, expect, it } from "vitest";
import { parseTag } from "./tags";

describe("parseTag", () => {
  it("trims text, clears on empty, and takes whole numbers for numeric tags", () => {
    expect(parseTag("performer", "  Al-Maqasid ")).toBe("Al-Maqasid");
    expect(parseTag("performer", "   ")).toBeNull();
    expect(parseTag("year", "2019")).toBe(2019);
    expect(() => parseTag("track", "7.5")).toThrow("Track must be a whole number");
  });
});
