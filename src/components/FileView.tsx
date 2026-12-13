import { useEffect, useRef, useState } from "react";
import { MergeView } from "@codemirror/merge";
import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";
import { ChevronUp, ChevronDown, ArrowLeft, Save } from "lucide-react";
import type { FileDiff } from "../types";
import type { MergeOpts } from "../storage";
import { openFile, writeText } from "../api";
import { themeExt } from "../themes";
import { equivDiff, type Equiv } from "../equiv";
import { HexView } from "./HexView";
import { ImageView } from "./ImageView";
import { PdfView } from "./PdfView";

// A change block, in character offsets on each side.
interface ChunkPos {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

// A chunk's copy button, measured against the pane it belongs to. Each side gets its
// own entry so the two buttons track their own pane's line, like Beyond Compare.
interface CopyBtn {
  chunk: ChunkPos;
  side: "A" | "B";
  top: number;
  left: number;
}

// Flip to true (or set localStorage sbd.debugBtns) to trace why a chunk got no button.
const DEBUG_BTNS = typeof localStorage !== "undefined" && !!localStorage.getItem("sbd.debugBtns");

export type CopyMode = "replace" | "append" | "prepend" | "delete";

// What a copy actually writes into the destination range. Append/prepend keep the
// destination text and add the source text after/before it; delete drops the range.
export function editFor(mode: CopyMode, text: string, from: number, to: number) {
  switch (mode) {
    case "append":
      return { from: to, to, insert: text };
    case "prepend":
      return { from, to: from, insert: text };
    case "delete":
      return { from, to, insert: "" };
    default:
      return { from, to, insert: text };
  }
}

// The edit for copying one chunk from `src` into a destination doc of length `dstLen`.
// Chunk ranges are line-based and may point ONE PAST the end of a doc (the virtual line
// break after the last line), so they can't be used raw — an out-of-range change throws
// and the click silently does nothing. Like @codemirror/merge's own revert: copy the
// chunk's lines without their final break, and add a break back only where the
// destination range really has one.
export function chunkEdit(
  mode: CopyMode,
  src: string,
  srcFrom: number,
  srcTo: number,
  dstLen: number,
  dstFrom: number,
  dstTo: number,
) {
  let text = src.slice(srcFrom, Math.max(srcFrom, srcTo - 1));
  if (srcFrom === srcTo) return editFor(mode, "", Math.min(dstFrom, dstLen), Math.min(dstTo, dstLen));
  if (dstFrom > dstLen) return { from: dstLen, to: dstLen, insert: mode === "delete" ? "" : "\n" + text };
  if (dstTo <= dstLen) text += "\n";
  else if (mode === "append" && dstFrom < dstLen) text = "\n" + text; // append after the last line
  return editFor(mode, text, dstFrom, Math.min(dstTo, dstLen));
}

// Araxis-style modifiers. Order matters: check the two-key combo first.
export function modeFromEvent(e: { metaKey: boolean; altKey: boolean }): CopyMode {
  if (e.altKey && e.metaKey) return "delete";
  if (e.metaKey) return "append";
  if (e.altKey) return "prepend";
  return "replace";
}

// Pick + lazily load a syntax-highlighting extension from the file's name. [] if unknown.
async function loadLanguage(path: string): Promise<Extension> {
  const name = path.split("/").pop() || "";
  const desc = LanguageDescription.matchFilename(languages, name);
  if (!desc) return [];
  try {
    return await desc.load();
  } catch {
    return [];
  }
}

interface Props {
  pathA: string;
  pathB: string;
  title: string;
  theme: string;
  mergeOpts: MergeOpts;
  equiv: Equiv;
  equivOn: boolean;
  onToggleEquiv: (on: boolean) => void;
  onBack: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onSaved?: () => void;
}

export function FileView({
  pathA,
  pathB,
  title,
  theme,
  mergeOpts,
  equiv,
  equivOn,
  onToggleEquiv,
  onBack,
  onDirtyChange,
  onSaved,
}: Props) {
  const [kind, setKind] = useState<FileDiff["kind"] | null>(null);
  const [dirtyA, setDirtyA] = useState(false);
  const [dirtyB, setDirtyB] = useState(false);
  const [status, setStatus] = useState("");
  const [marks, setMarks] = useState<number[]>([]); // diff positions as 0..1 ratios (minimap)
  const [btns, setBtns] = useState<CopyBtn[]>([]);
  const host = useRef<HTMLDivElement>(null);
  const merge = useRef<MergeView | null>(null);
  const offsets = useRef<ChunkPos[]>([]); // chunks, in order, for next/prev navigation
  const lastChunks = useRef<ChunkPos[]>([]); // last measured chunks, for re-measuring on resize
  const cursor = useRef(-1);
  // Buffers of the last editor torn down, keyed by its paths (see the load effect).
  const saved = useRef<{ key: string; a: string; b: string } | null>(null);

  // Scratch text (no paths) is never "unsaved" — there is nothing to save it to.
  useEffect(
    () => onDirtyChange((!!pathA && dirtyA) || (!!pathB && dirtyB)),
    [dirtyA, dirtyB, pathA, pathB, onDirtyChange],
  );

  // The merge view is built while its container is still display:none (kind flips to
  // "Text" in the same tick), so the first measure reads zero geometry and finds no
  // coordinates. Re-measure whenever the host actually gets a size — that covers the
  // initial reveal as well as later window resizes.
  useEffect(() => {
    const el = host.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => placeButtons(lastChunks.current));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  function refresh() {
    const mv = merge.current;
    if (!mv) return;
    const chunks: ChunkPos[] = mv.chunks.map((c) => ({
      fromA: c.fromA,
      toA: c.toA,
      fromB: c.fromB,
      toB: c.toB,
    }));
    const same = chunks.length === 0;
    const len = Math.max(1, mv.b.state.doc.length);
    // Keep the whole chunk, not just the B offset: a deletion is zero-width in B, where
    // that offset resolves past the spacer, so next/prev has to scroll by the side that
    // actually holds the text (same rule as placeButtons).
    offsets.current = chunks;
    setMarks(chunks.map((c) => c.fromB / len));
    setStatus(same ? "✓ No differences" : `${chunks.length} difference block(s)`);
    if (mergeOpts.showCopy) {
      // Measure after CodeMirror has laid out (incl. the spacer widgets it inserts
      // opposite a deletion), otherwise coordsAtPos reads stale geometry.
      lastChunks.current = chunks;
      requestAnimationFrame(() => placeButtons(chunks));
    }
  }

  // One button per side, each measured against its OWN pane so it lands on that pane's
  // line — a gutter can't do this because a pure deletion has no line on the far side,
  // only a spacer. Where a side has no line, fall back to the other side's y (the panes
  // are kept in alignment by those spacers, so the rows correspond).
  function placeButtons(chunks: ChunkPos[]) {
    const mv = merge.current;
    if (!mv) return;
    // Measure against .mergehost — the overlay's positioning parent, so these
    // coordinates are directly usable as the buttons' top/left.
    const hostBox = host.current?.parentElement?.getBoundingClientRect();
    if (!hostBox || hostBox.height === 0) return; // still hidden — the ResizeObserver retries
    const boxA = mv.a.scrollDOM.getBoundingClientRect();
    const boxB = mv.b.scrollDOM.getBoundingClientRect();
    const scrollTop =
      host.current?.querySelector<HTMLElement>(".cm-mergeView")?.scrollTop ?? 0;
    const next: CopyBtn[] = [];

    // lineBlockAt reads the layout model, so it answers for lines CodeMirror has not
    // rendered — unlike coordsAtPos, which returns null outside the rendered viewport
    // and silently dropped every chunk in a long file.
    //
    // Note the scroll container is .cm-mergeView, NOT view.scrollDOM (.cm-scroller):
    // the merge view lets each pane expand to full document height and scrolls the
    // wrapper, so scrollDOM.scrollTop is permanently 0 and useless here.
    const yOf = (view: EditorView, pos: number) => {
      const p = Math.max(0, Math.min(pos, view.state.doc.length));
      try {
        return view.lineBlockAt(p).top;
      } catch {
        return undefined; // layout not ready yet
      }
    };

    for (const c of chunks) {
      const yA = yOf(mv.a, c.fromA);
      const yB = yOf(mv.b, c.fromB);

      // Both buttons belong on ONE row: the chunk's row. Prefer the side that actually
      // has text — on the other side that offset resolves past the spacer to the next
      // real line, which is a row too low. (Deletion: A has the text. Insertion: B does.)
      const hasA = c.toA > c.fromA;
      const top = (hasA ? yA ?? yB : yB ?? yA);
      if (top === undefined) {
        if (DEBUG_BTNS) console.log("[btn no-coords]", { fromA: c.fromA, fromB: c.fromB, yA, yB });
        continue; // chunk is off-screen
      }

      // lineBlockAt is document-relative; the overlay is pinned to the host, so convert
      // to viewport space via the real scroller's offset. Buttons outside the visible
      // band are dropped (the scroll listener re-places them when they come back).
      const y = top - scrollTop;
      if (y < -20 || y > hostBox.height + 20) {
        if (DEBUG_BTNS) console.log("[btn culled]", { y, hostH: hostBox.height, top, scrollTop });
        continue;
      }
      // Anchor to the gutter column's edges: → just inside its left edge, ← just inside
      // its right edge (each is nudged by its own transform in CSS).
      next.push({ chunk: c, side: "A", top: y, left: boxA.right - hostBox.left });
      next.push({ chunk: c, side: "B", top: y, left: boxB.left - hostBox.left });
    }
    if (DEBUG_BTNS) {
      console.log("[btns]", { chunks: chunks.length, placed: next.length, hostBox });
    }
    setBtns(next);
  }

  // Scroll a chunk's START to near the top of the viewport. "center" put the start
  // mid-screen, so a long change ran off the bottom and its copy buttons — anchored to
  // the first line — could end up out of view. yMargin leaves a little breathing room
  // above so the block doesn't sit flush against the top edge.
  function scrollTo(c: ChunkPos) {
    const mv = merge.current;
    if (!mv) return;
    // Drive the side holding the text; the panes scroll in lockstep, so the other
    // follows and the deleted/inserted block lands at the top either way.
    const hasA = c.toA > c.fromA;
    const view = hasA ? mv.a : mv.b;
    const pos = Math.min(hasA ? c.fromA : c.fromB, view.state.doc.length);
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 40 }) });
  }

  function jump(i: number) {
    if (i < 0 || i >= offsets.current.length) return;
    cursor.current = i;
    scrollTo(offsets.current[i]);
  }

  function step(dir: 1 | -1) {
    const n = offsets.current.length;
    if (n === 0) return;
    cursor.current = (cursor.current + dir + n) % n;
    scrollTo(offsets.current[cursor.current]);
  }

  // Copy one change block between buffers (in memory). MergeView re-diffs automatically.
  // Modifiers mirror Araxis: plain = replace, ⌘ = append, ⌥ = prepend, ⌥⌘ = delete.
  function copyChunk(c: ChunkPos, dir: "AtoB" | "BtoA", mode: CopyMode = "replace") {
    const mv = merge.current;
    if (!mv) return;
    const [src, dst] = dir === "AtoB" ? [mv.a, mv.b] : [mv.b, mv.a];
    const [fromSrc, toSrc] = dir === "AtoB" ? [c.fromA, c.toA] : [c.fromB, c.toB];
    const [fromDst, toDst] = dir === "AtoB" ? [c.fromB, c.toB] : [c.fromA, c.toA];
    dst.dispatch({
      changes: chunkEdit(mode, src.state.doc.toString(), fromSrc, toSrc, dst.state.doc.length, fromDst, toDst),
    });
  }

  useEffect(() => {
    let live = true;
    let onScroll: (() => void) | null = null;
    let scroller: HTMLElement | null = null;
    // Rebuilding for the same files (e.g. the equivalences toggle) keeps the current,
    // possibly unsaved, buffers instead of re-reading from disk.
    const key = `${pathA}\n${pathB}`;
    const keep: FileDiff | null =
      saved.current?.key === key ? { kind: "Text", a: saved.current.a, b: saved.current.b } : null;
    saved.current = null;
    if (!keep) {
      setKind(null);
      setDirtyA(false);
      setDirtyB(false);
    }
    setStatus("");
    setMarks([]);
    setBtns([]);
    offsets.current = [];
    cursor.current = -1;
    merge.current?.destroy();
    merge.current = null;

    // ponytail: empty paths = scratch text compare; same editor, just no file to read or save.
    const load = keep
      ? Promise.resolve(keep)
      : pathA || pathB
      ? openFile(pathA, pathB)
      : Promise.resolve({ kind: "Text", a: "", b: "" } as FileDiff);

    load.then(async (fd) => {
      if (!live) return;
      setKind(fd.kind);
      if (fd.kind === "Text" && host.current) {
        const lang = await loadLanguage(pathA || pathB);
        if (!live || !host.current) return;
        const th = themeExt(theme);
        const mark = (side: "A" | "B") =>
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              (side === "A" ? setDirtyA : setDirtyB)(true);
              refresh();
            }
          });
        // ⌘S / Ctrl+S saves the side the cursor is in (scratch sides have no file).
        const saveKey = (side: "A" | "B", path: string) =>
          keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (path && save(side), true) }]);
        merge.current = new MergeView({
          a: { doc: fd.a, extensions: [saveKey("A", pathA), basicSetup, th, lang, mark("A")] },
          b: { doc: fd.b, extensions: [saveKey("B", pathB), basicSetup, th, lang, mark("B")] },
          parent: host.current,
          highlightChanges: mergeOpts.highlightChanges,
          diffConfig: equiv.size ? { override: equivDiff(equiv) } : undefined,
        });
        // Buttons are positioned in viewport coordinates, so re-measure as it scrolls.
        // BOTH panes need the listener: the two scroll in lockstep, but the event only
        // fires on the pane the wheel is actually over, and CodeMirror only renders the
        // lines near the viewport — so a missed event leaves buttons at stale offsets.
        if (mergeOpts.showCopy) {
          // .cm-mergeView is the element that actually scrolls (see yOf); the per-pane
          // scrollDOMs never move, so listening on them would never fire.
          scroller = host.current.querySelector<HTMLElement>(".cm-mergeView");
          onScroll = () => placeButtons(lastChunks.current);
          scroller?.addEventListener("scroll", onScroll, { passive: true });
        }
        refresh();
      }
    });

    return () => {
      live = false;
      if (onScroll) scroller?.removeEventListener("scroll", onScroll);
      const mv = merge.current;
      if (mv) saved.current = { key, a: mv.a.state.doc.toString(), b: mv.b.state.doc.toString() };
      merge.current?.destroy();
      merge.current = null;
    };
  }, [pathA, pathB, theme, mergeOpts, equiv]);

  function copyAll(dir: "AtoB" | "BtoA") {
    const mv = merge.current;
    if (!mv) return;
    const [src, dst] = dir === "AtoB" ? [mv.a, mv.b] : [mv.b, mv.a];
    dst.dispatch({
      changes: { from: 0, to: dst.state.doc.length, insert: src.state.doc.toString() },
    });
  }

  async function save(side: "A" | "B") {
    const mv = merge.current;
    if (!mv) return;
    if (side === "A") {
      await writeText(pathA, mv.a.state.doc.toString());
      setDirtyA(false);
    } else {
      await writeText(pathB, mv.b.state.doc.toString());
      setDirtyB(false);
    }
    onSaved?.();
  }

  return (
    <div className="fileview">
      <div className="toolbar">
        <button onClick={onBack}><ArrowLeft size={15} /> Back</button>
        <span className="filetitle">{title}</span>
        {kind === "Text" && (
          <label className="toggle" title="Treat the equivalent words from Settings as identical">
            <input type="checkbox" checked={equivOn} onChange={(e) => onToggleEquiv(e.target.checked)} />
            ignore equivalents
          </label>
        )}
        {kind === "Text" && (
          <span className="diffnav">
            <button title="previous difference" disabled={!marks.length} onClick={() => step(-1)}>
              <ChevronUp size={15} />
            </button>
            <button title="next difference" disabled={!marks.length} onClick={() => step(1)}>
              <ChevronDown size={15} />
            </button>
          </span>
        )}
      </div>

      {(pathA || pathB) && (
        <div className="fullpaths">
          <span className="fullpath">{pathA}</span>
          <span className="fullpath">{pathB}</span>
        </div>
      )}

      {kind === "Text" && (
        <div className="sideheaders">
          <div className="sidehead">
            {pathA && (
              <button className={dirtyA ? "save dirty" : "save"} disabled={!dirtyA} onClick={() => save("A")}>
                <Save size={14} /> {dirtyA ? "● " : ""}Save left
              </button>
            )}
            <button title="copy left → right" onClick={() => copyAll("AtoB")}>Copy all →</button>
          </div>
          <div className="sidehead">
            <button title="copy right → left" onClick={() => copyAll("BtoA")}>← Copy all</button>
            {pathB && (
              <button className={dirtyB ? "save dirty" : "save"} disabled={!dirtyB} onClick={() => save("B")}>
                <Save size={14} /> {dirtyB ? "● " : ""}Save right
              </button>
            )}
          </div>
        </div>
      )}

      {kind === null && <p className="hint">Loading…</p>}

      <div className="mergewrap" style={{ display: kind === "Text" ? "flex" : "none" }}>
        <div className="mergehost">
          <div ref={host} className="merge" />
          {mergeOpts.showCopy && (
            <div className="copylayer">
              {btns.map((b, i) => (
                <div
                  key={i}
                  className={"cm-copybtns side-" + b.side.toLowerCase()}
                  style={{ top: b.top, left: b.left }}
                >
                  <button
                    title={
                      (b.side === "A" ? "Copy left → right" : "Copy right → left") +
                      " (replace).\nHold ⌘ to append, ⌥ to prepend, ⌥⌘ to delete the change."
                    }
                    onClick={(e) =>
                      copyChunk(b.chunk, b.side === "A" ? "AtoB" : "BtoA", modeFromEvent(e))
                    }
                  >
                    {b.side === "A" ? "→" : "←"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="minimap" title="differences overview">
          {marks.map((r, i) => (
            <button
              key={i}
              className="tick"
              style={{ top: `calc(${(r * 100).toFixed(2)}% - 2px)` }}
              onClick={() => jump(i)}
            />
          ))}
        </div>
      </div>

      {kind === "Binary" && <HexView pathA={pathA} pathB={pathB} />}
      {kind === "Image" && <ImageView pathA={pathA} pathB={pathB} />}
      {kind === "Pdf" && <PdfView pathA={pathA} pathB={pathB} />}

      {kind === "Text" && <div className="statusbar">{status}</div>}
    </div>
  );
}
