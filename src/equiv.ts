// Equivalent words: groups of words treated as identical when diffing ("environment"
// == "deployment"). Mirrors normalize() in src-tauri/src/compare.rs — same word
// definition, so the tree and the file view agree on what counts as a difference.
import { diff, Change } from "@codemirror/merge";

export type Equiv = Map<string, string>;

// One group per line, entries separated by commas; an entry may be a phrase:
// "Stack Automation, Torque".
export function parseEquivalents(text: string): string[][] {
  return text
    .split("\n")
    .map((l) => l.split(",").map((w) => w.trim()).filter(Boolean))
    .filter((g) => g.length > 1);
}

export function equivMap(groups: string[][]): Equiv {
  const m: Equiv = new Map();
  for (const g of groups) for (const w of g) m.set(w, g[0]);
  return m;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole-word/phrase matcher, longest entry first so "Stack Automation" beats "Stack".
function matcher(equiv: Equiv): RegExp | null {
  if (!equiv.size) return null;
  const alts = [...equiv.keys()].sort((x, y) => y.length - x.length).map(esc);
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alts.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
}

// Normalized text plus pos[i] = original offset of normalized offset i (length n+1).
// Inside a replaced word, offsets map to the original word's start; its end maps to
// the original word's end, so a change never lands mid-word in the original.
export function normalize(text: string, equiv: Equiv): { text: string; pos: number[] } {
  let out = "";
  const pos: number[] = [];
  let last = 0;
  const re = matcher(equiv);
  for (const m of re ? text.matchAll(re) : []) {
    const canon = equiv.get(m[0])!;
    const start = m.index!;
    for (let i = last; i < start; i++) pos.push(i);
    out += text.slice(last, start);
    for (let i = 0; i < canon.length; i++) pos.push(start);
    out += canon;
    last = start + m[0].length;
  }
  for (let i = last; i <= text.length; i++) pos.push(i);
  out += text.slice(last);
  return { text: out, pos };
}

// DiffConfig.override for MergeView: diff the normalized texts, map changes back.
export function equivDiff(equiv: Equiv) {
  return (a: string, b: string): readonly Change[] => {
    const na = normalize(a, equiv);
    const nb = normalize(b, equiv);
    return diff(na.text, nb.text).map(
      (c) => new Change(na.pos[c.fromA], na.pos[c.toA], nb.pos[c.fromB], nb.pos[c.toB]),
    );
  };
}
