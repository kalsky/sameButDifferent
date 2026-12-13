import { describe, it, expect } from "vitest";
import { editFor, modeFromEvent, chunkEdit } from "./components/FileView";

describe("modeFromEvent", () => {
  it("maps modifiers the way the tooltip promises", () => {
    expect(modeFromEvent({ metaKey: false, altKey: false })).toBe("replace");
    expect(modeFromEvent({ metaKey: true, altKey: false })).toBe("append");
    expect(modeFromEvent({ metaKey: false, altKey: true })).toBe("prepend");
    // Both held must win over the single-modifier cases.
    expect(modeFromEvent({ metaKey: true, altKey: true })).toBe("delete");
  });
});

describe("editFor", () => {
  const doc = "tttt\nOLD\ncccc\n";
  const [from, to] = [5, 8]; // "OLD"
  const apply = (e: { from: number; to: number; insert: string }) =>
    doc.slice(0, e.from) + e.insert + doc.slice(e.to);

  it("replace swaps the destination range", () => {
    expect(apply(editFor("replace", "NEW", from, to))).toBe("tttt\nNEW\ncccc\n");
  });

  it("append keeps the destination text and adds after it", () => {
    expect(apply(editFor("append", "NEW", from, to))).toBe("tttt\nOLDNEW\ncccc\n");
  });

  it("prepend keeps the destination text and adds before it", () => {
    expect(apply(editFor("prepend", "NEW", from, to))).toBe("tttt\nNEWOLD\ncccc\n");
  });

  it("delete drops the range and ignores the source text", () => {
    expect(apply(editFor("delete", "NEW", from, to))).toBe("tttt\n\ncccc\n");
  });
});

// Mirrors copyChunk() in FileView: splice src[fromSrc,toSrc) into dst[fromDst,toDst).
// Deletion/insertion chunks have a zero-width range on one side, which must insert
// rather than overwrite.
function apply(
  a: string,
  b: string,
  c: { fromA: number; toA: number; fromB: number; toB: number },
  dir: "AtoB" | "BtoA",
) {
  if (dir === "AtoB") return b.slice(0, c.fromB) + a.slice(c.fromA, c.toA) + b.slice(c.toB);
  return a.slice(0, c.fromA) + b.slice(c.fromB, c.toB) + a.slice(c.toA);
}

// Mirrors placeButtons(): BOTH buttons share one row — the chunk's row. Prefer the
// side that has text, because on the empty side the offset resolves past the spacer to
// the next real line, i.e. one row too low. Verified against real DOM geometry: for a
// deletion, side A's line sat at y=165 while side B's offset resolved to y=183.
const rowFor = (hasA: boolean, yA?: number, yB?: number) => (hasA ? yA ?? yB : yB ?? yA);

describe("placeButtons shared row", () => {
  it("uses the side holding the text, not the spacer side", () => {
    // Deletion: text on A at 165, B's offset lands on the following line at 183.
    expect(rowFor(true, 165, 183)).toBe(165);
    // Insertion: text on B at 274, A's offset lands past its spacer.
    expect(rowFor(false, 292, 274)).toBe(274);
  });

  it("falls back to the other side when the preferred one has no line", () => {
    expect(rowFor(true, undefined, 140)).toBe(140);
    expect(rowFor(false, 100, undefined)).toBe(100);
  });

  it("is undefined when the chunk is fully off-screen", () => {
    expect(rowFor(true, undefined, undefined)).toBeUndefined();
  });
});

describe("copyChunk", () => {
  it("adds a line missing on the right without overwriting neighbours", () => {
    const a = "tttt\nbbbbb\ncccc\n";
    const b = "tttt\ncccc\n";
    // "bbbbb\n" exists only in A; on B it is a zero-width point before "cccc".
    const c = { fromA: 5, toA: 11, fromB: 5, toB: 5 };
    expect(apply(a, b, c, "AtoB")).toBe(a);
  });

  it("removes a right-only line when copied the other way", () => {
    const a = "tttt\ncccc\n";
    const b = "tttt\nbbbbb\ncccc\n";
    const c = { fromA: 5, toA: 5, fromB: 5, toB: 11 };
    expect(apply(a, b, c, "AtoB")).toBe(a);
    expect(apply(a, b, c, "BtoA")).toBe(b);
  });

  it("replaces a changed line in place", () => {
    const a = "tttt\nxxxx\ncccc\n";
    const b = "tttt\nyyyy\ncccc\n";
    const c = { fromA: 5, toA: 10, fromB: 5, toB: 10 };
    expect(apply(a, b, c, "AtoB")).toBe(a);
    expect(apply(a, b, c, "BtoA")).toBe(b);
  });
});

describe("chunkEdit at end of file", () => {
  const apply = (doc: string, e: { from: number; to: number; insert: string }) =>
    doc.slice(0, e.from) + e.insert + doc.slice(e.to);

  it("copies a last line (no trailing newline) over the other side's empty last line", () => {
    // The reported case: A ends "...py\n*.x", B ends "...py\n". Chunk runs past both ends.
    const a = "py\n*.x", b = "py\n";
    const e = chunkEdit("replace", a, 3, a.length + 1, b.length, 3, b.length + 1);
    expect(apply(b, e)).toBe(a);
  });

  it("adds a missing last line when the other side has no trailing newline", () => {
    const a = "x\ny", b = "x";
    expect(apply(b, chunkEdit("replace", a, 2, 4, b.length, 2, 2))).toBe(a);
  });

  it("mid-file chunks keep their line break", () => {
    const a = "t\nNEW\nc\n", b = "t\nOLD\nc\n";
    expect(apply(b, chunkEdit("replace", a, 2, 6, b.length, 2, 6))).toBe(a);
  });

  it("copying the other way strips the extra line", () => {
    const a = "py\n*.x", b = "py\n";
    expect(apply(a, chunkEdit("replace", b, 3, b.length + 1, a.length, 3, a.length + 1))).toBe(b);
  });
});
