import { describe, expect, it } from "bun:test";
import { generateSessionSecret } from "./session-secret.js";

describe("generateSessionSecret", () => {
  it("returns a 32-byte base64url string (43 chars, 256 bits)", () => {
    const secret = generateSessionSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("is unique across calls", () => {
    expect(generateSessionSecret()).not.toBe(generateSessionSecret());
  });

  it("contains no base64 padding or characters unsafe in URLs", () => {
    const secret = generateSessionSecret();
    expect(secret).not.toContain("=");
    expect(secret).not.toContain("+");
    expect(secret).not.toContain("/");
  });
});
