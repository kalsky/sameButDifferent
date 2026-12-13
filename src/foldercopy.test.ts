import { describe, it, expect } from "vitest";
import { copyTargets, countDiffs, canCopy, deleteTargets } from "./format";
import type { Entry, Status } from "./types";

const side = { kind: "File" as const, size: 1, mtime: 0, content_hash: null };
const f = (rel: string, status: Status, a = true, b = true): Entry => ({
  rel_path: rel, name: rel, kind: "File", status, children: [],
  sides: [a ? side : null, b ? side : null],
});
const d = (rel: string, status: Status, children: Entry[], a = true, b = true): Entry => ({
  ...f(rel, status, a, b), kind: "Dir", children,
});

const tree = [
  d("src", { kind: "Differ" }, [
    f("src/same.ts", { kind: "Same" }),
    f("src/changed.ts", { kind: "Differ" }),
    f("src/newA.ts", { kind: "OnlyIn", root: 0 }, true, false),
    f("src/newB.ts", { kind: "OnlyIn", root: 1 }, false, true),
  ]),
  d("onlyA", { kind: "OnlyIn", root: 0 }, [f("onlyA/x", { kind: "OnlyIn", root: 0 }, true, false)], true, false),
];

describe("folder copy", () => {
  it("copies only differing files present on the source side", () => {
    expect(copyTargets(tree, 0)).toEqual(["src/changed.ts", "src/newA.ts", "onlyA/x"]);
    expect(copyTargets(tree, 1)).toEqual(["src/changed.ts", "src/newB.ts"]);
  });
  it("dedupes when a folder and a file inside it are both selected", () => {
    expect(copyTargets([tree[0], tree[0].children[1]], 0)).toEqual(["src/changed.ts", "src/newA.ts"]);
  });
  it("won't copy a one-sided folder toward its own side", () => {
    expect(canCopy(tree[1], 1)).toBe(false);
  });
  it("counts differences by kind", () => {
    expect(countDiffs(tree)).toEqual({ differ: 1, onlyA: 2, onlyB: 1 });
  });
  it("deletes only what exists on that side, parents swallowing children", () => {
    const [src] = tree;
    expect(deleteTargets([src, src.children[1], tree[1]], 0)).toEqual(["src", "onlyA"]);
    expect(deleteTargets([src.children[2], src.children[3]], 1)).toEqual(["src/newB.ts"]);
  });
});
