import { describe, it, expect } from "vitest";
import { equivDiff, equivMap, parseEquivalents } from "./equiv";

describe("equivalent words", () => {
  const eq = equivMap(parseEquivalents("environment, deployment\nfoo, bar\nStack Automation, Torque"));

  it("hides swaps, keeps real changes at original offsets", () => {
    const a = "name: environment-prod\nx: 1\n";
    const b = "name: deployment-prod\nx: 2\n";
    const changes = equivDiff(eq)(a, b);
    expect(changes).toHaveLength(1);
    const [c] = changes;
    expect(a.slice(c.fromA, c.toA)).toBe("1");
    expect(b.slice(c.fromB, c.toB)).toBe("2");
  });

  it("only matches whole words", () => {
    expect(equivDiff(eq)("environments", "deployments").length).toBeGreaterThan(0);
    expect(equivDiff(eq)("foo", "bar")).toHaveLength(0);
  });

  it("matches phrases", () => {
    expect(equivDiff(eq)("Run Stack Automation now", "Run Torque now")).toHaveLength(0);
    expect(equivDiff(eq)("Run Stack Automations", "Run Torques").length).toBeGreaterThan(0);
  });
});
