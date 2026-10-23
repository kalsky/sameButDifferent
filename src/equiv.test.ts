import { describe, it, expect } from "vitest";
import { equivDiff, equivMap, parseEquivalents } from "./equiv";

describe("equivalent words", () => {
  const eq = equivMap(parseEquivalents("customer, client\nfoo, bar\nSign In, Login"));

  it("hides swaps, keeps real changes at original offsets", () => {
    const a = "name: customer-prod\nx: 1\n";
    const b = "name: client-prod\nx: 2\n";
    const changes = equivDiff(eq)(a, b);
    expect(changes).toHaveLength(1);
    const [c] = changes;
    expect(a.slice(c.fromA, c.toA)).toBe("1");
    expect(b.slice(c.fromB, c.toB)).toBe("2");
  });

  it("only matches whole words", () => {
    expect(equivDiff(eq)("customers", "clients").length).toBeGreaterThan(0);
    expect(equivDiff(eq)("foo", "bar")).toHaveLength(0);
  });

  it("matches phrases", () => {
    expect(equivDiff(eq)("Run Sign In now", "Run Login now")).toHaveLength(0);
    expect(equivDiff(eq)("Run Sign Ins", "Run Logins").length).toBeGreaterThan(0);
  });
});
