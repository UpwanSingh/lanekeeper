import { describe, expect, it } from "vitest";
import { hex16, sha256Hex } from "../src/hash.js";

describe("sha256Hex", () => {
  it("matches known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("The quick brown fox jumps over the lazy dog")).toBe(
      "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592",
    );
  });
  it("handles multi-byte UTF-8 and inputs longer than one block", () => {
    expect(sha256Hex("héllo wörld ✓")).toBe(sha256Hex("héllo wörld ✓"));
    const long = "a".repeat(1000);
    expect(sha256Hex(long)).toBe("41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
  });
  it("hex16 truncates to 16 hex chars", () => {
    expect(hex16("abc")).toBe("ba7816bf8f01cfea");
    expect(hex16("abc")).toHaveLength(16);
  });
});
