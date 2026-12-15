import { useMemo, useRef, useState } from "react";
import { Folder, File, ChevronRight, ChevronDown, RefreshCw } from "lucide-react";
import type { CompareSession, Entry, SideInfo } from "../types";
import {
  statusColor,
  statusLabel,
  joinPath,
  canCopy,
  copyTargets,
  deleteTargets,
  countDiffs,
  fmtSize,
  fmtTime,
} from "../format";
import { copyFile, deletePath } from "../api";

interface Props {
  session: CompareSession;
  onOpenFile: (rel: string) => void;
  onBack: () => void;
  onRescan: (quiet?: boolean) => void;
  equivOn: boolean;
  onToggleEquiv: (on: boolean) => void;
}

type Dir = "AtoB" | "BtoA";
type Pending =
  | { action: "copy"; files: string[]; dir: Dir }
  | { action: "delete"; files: string[]; side: number };
interface Menu {
  x: number;
  y: number;
  entries: Entry[];
}

export function FolderView({ session, onOpenFile, onBack, onRescan, equivOn, onToggleEquiv }: Props) {
  const [diffOnly, setDiffOnly] = useState(true);
  const [pending, setPending] = useState<Pending | null>(null);
  const [dontAsk, setDontAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null); // shift-click range start
  const list = useRef<HTMLDivElement>(null);
  const [rootA, rootB] = session.roots;

  // rel_path -> Entry, to turn the selection back into entries after a rescan.
  const byPath = useMemo(() => {
    const m = new Map<string, Entry>();
    const walk = (e: Entry) => (m.set(e.rel_path, e), e.children.forEach(walk));
    session.tree.forEach(walk);
    return m;
  }, [session]);
  const selected = [...sel].map((p) => byPath.get(p)).filter((e): e is Entry => !!e);
  const counts = useMemo(() => countDiffs(session.tree), [session]);

  async function run(p: Pending) {
    setBusy(true);
    const failed: string[] = [];
    try {
      for (const rel of p.files) {
        try {
          if (p.action === "delete") await deletePath(joinPath(session.roots[p.side], rel));
          else {
            const [from, to] = p.dir === "AtoB" ? [rootA, rootB] : [rootB, rootA];
            await copyFile(joinPath(from, rel), joinPath(to, rel));
          }
        } catch (e) {
          failed.push(`${rel}: ${e}`);
        }
      }
    } finally {
      setBusy(false);
      onRescan(true);
    }
    if (failed.length) alert(`Could not ${p.action} ${failed.length} item(s):\n${failed.join("\n")}`);
  }

  function requestCopy(entries: Entry[], dir: Dir) {
    const files = copyTargets(entries, dir === "AtoB" ? 0 : 1);
    if (!files.length) return;
    if (dontAsk) run({ action: "copy", files, dir });
    else setPending({ action: "copy", files, dir });
  }

  // Deletes always confirm — "don't ask again" only covers copies.
  function requestDelete(entries: Entry[], side: number) {
    const files = deleteTargets(entries, side);
    if (files.length) setPending({ action: "delete", files, side });
  }

  // Right-click acts on the selection if the row is in it, else selects just that row.
  function openMenu(e: Entry, ev: React.MouseEvent) {
    ev.preventDefault();
    const inSel = sel.has(e.rel_path);
    if (!inSel) {
      setSel(new Set([e.rel_path]));
      anchor.current = e.rel_path;
    }
    setMenu({ x: ev.clientX, y: ev.clientY, entries: inSel ? selected : [e] });
  }

  // A row's arrow copies the whole selection when that row is part of it.
  function copyRow(e: Entry, dir: Dir) {
    requestCopy(sel.has(e.rel_path) && sel.size > 1 ? selected : [e], dir);
  }

  // Finder-style: click selects, ⌘/Ctrl-click toggles, Shift-click extends over the
  // visible rows (read from the DOM, which already reflects expansion + filter).
  function select(rel: string, ev: React.MouseEvent) {
    if (ev.shiftKey && anchor.current) {
      const rows = [...(list.current?.querySelectorAll<HTMLElement>("[data-rel]") ?? [])].map(
        (r) => r.dataset.rel!,
      );
      const [i, j] = [rows.indexOf(anchor.current), rows.indexOf(rel)].sort((x, y) => x - y);
      if (i >= 0) return setSel(new Set(rows.slice(i, j + 1)));
    }
    anchor.current = rel;
    if (ev.metaKey || ev.ctrlKey) {
      const next = new Set(sel);
      next.has(rel) ? next.delete(rel) : next.add(rel);
      setSel(next);
    } else setSel(new Set([rel]));
  }

  const nA = copyTargets(selected, 0).length;
  const nB = copyTargets(selected, 1).length;
  const total = counts.differ + counts.onlyA + counts.onlyB;

  return (
    <div className="folderview">
      <div className="toolbar">
        <button onClick={onBack}>← New comparison</button>
        <span className="roots">
          <span className="rootlabel">{rootA}</span>
          <span className="rootlabel">{rootB}</span>
        </span>
        <label className="toggle">
          <input type="checkbox" checked={diffOnly} onChange={(e) => setDiffOnly(e.target.checked)} />
          differences only
        </label>
        <label className="toggle" title="Treat the equivalent words from Settings as identical">
          <input type="checkbox" checked={equivOn} onChange={(e) => onToggleEquiv(e.target.checked)} />
          ignore equivalents
        </label>
        <button onClick={() => onRescan()} disabled={busy}><RefreshCw size={14} /> Rescan</button>
      </div>

      <div className="aligned" ref={list}>
        {diffOnly && total === 0 && (
          <div style={{ padding: 32, textAlign: "center", opacity: 0.7 }}>✓ No differences — the folders are identical</div>
        )}
        {session.tree.map((e) => (
          <Node
            key={e.rel_path}
            entry={e}
            depth={0}
            diffOnly={diffOnly}
            sel={sel}
            onSelect={select}
            onOpenFile={onOpenFile}
            onCopy={copyRow}
            onMenu={openMenu}
          />
        ))}
      </div>

      {menu && (
        <ContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onCopy={requestCopy}
          onDelete={requestDelete}
        />
      )}

      <div className="statusbar folderstatus">
        <span>
          {total === 0
            ? "✓ No differences"
            : `${counts.differ} differ · ${counts.onlyA} only in A · ${counts.onlyB} only in B`}
        </span>
        {sel.size > 0 && (
          <span className="selactions">
            {sel.size} selected
            <button disabled={busy || !nA} onClick={() => requestCopy(selected, "AtoB")}>
              Copy {nA} file(s) →
            </button>
            <button disabled={busy || !nB} onClick={() => requestCopy(selected, "BtoA")}>
              ← Copy {nB} file(s)
            </button>
            <button onClick={() => setSel(new Set())}>Clear</button>
          </span>
        )}
      </div>

      {pending && (
        <ConfirmModal
          pending={pending}
          dontAsk={dontAsk}
          setDontAsk={setDontAsk}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const p = pending;
            setPending(null);
            run(p);
          }}
        />
      )}
    </div>
  );
}

function Node({
  entry,
  depth,
  diffOnly,
  sel,
  onSelect,
  onOpenFile,
  onCopy,
  onMenu,
}: {
  entry: Entry;
  depth: number;
  diffOnly: boolean;
  sel: Set<string>;
  onSelect: (rel: string, ev: React.MouseEvent) => void;
  onOpenFile: (rel: string) => void;
  onCopy: (e: Entry, dir: Dir) => void;
  onMenu: (e: Entry, ev: React.MouseEvent) => void;
}) {
  const isDir = entry.kind === "Dir";
  const [open, setOpen] = useState(entry.status.kind !== "Same");
  if (diffOnly && entry.status.kind === "Same") return null;

  const color = statusColor(entry.status);
  // Folders show how many files under them still differ, so progress is visible.
  let badge = statusLabel(entry.status);
  if (isDir && entry.status.kind === "Differ") {
    const c = countDiffs(entry.children);
    badge = `${c.differ + c.onlyA + c.onlyB} differ`;
  }
  const toggle = () => isDir && setOpen((o) => !o);

  return (
    <div>
      <div
        className={"arow" + (sel.has(entry.rel_path) ? " selected" : "")}
        data-rel={entry.rel_path}
        onClick={(e) => onSelect(entry.rel_path, e)}
        onContextMenu={(e) => onMenu(entry, e)}
        onDoubleClick={() => (isDir ? toggle() : onOpenFile(entry.rel_path))}
      >
        <Cell depth={depth} isDir={isDir} side={entry.sides[0]} open={open} name={entry.name} color={color} onToggle={toggle} />
        <div className="arrows" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <span className="slot">
            {canCopy(entry, 0) && <button title="copy → right" onClick={() => onCopy(entry, "AtoB")}>›</button>}
          </span>
          <span className="slot">
            {canCopy(entry, 1) && <button title="copy ← left" onClick={() => onCopy(entry, "BtoA")}>‹</button>}
          </span>
        </div>
        <Cell depth={depth} isDir={isDir} side={entry.sides[1]} open={open} name={entry.name} color={color} onToggle={toggle} />
        <span className="abadge" style={{ color }}>{badge}</span>
      </div>
      {isDir && open &&
        entry.children.map((c) => (
          <Node
            key={c.rel_path}
            entry={c}
            depth={depth + 1}
            diffOnly={diffOnly}
            sel={sel}
            onSelect={onSelect}
            onOpenFile={onOpenFile}
            onCopy={onCopy}
            onMenu={onMenu}
          />
        ))}
    </div>
  );
}

function Cell({
  depth,
  isDir,
  side,
  open,
  name,
  color,
  onToggle,
}: {
  depth: number;
  isDir: boolean;
  side: SideInfo | null;
  open: boolean;
  name: string;
  color: string;
  onToggle: () => void;
}) {
  return (
    <div className="acell" style={{ paddingLeft: depth * 16 + 8 }}>
      {side ? (
        <>
          <span
            className="twisty"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            {isDir ? open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
          </span>
          {isDir ? <Folder size={14} color="#54aeff" /> : <File size={14} color="#8b949e" />}
          <span className="name" style={{ color }}>{name}</span>
          {!isDir && (
            <span className="meta">
              {fmtSize(side.size)} · {fmtTime(side.mtime)}
            </span>
          )}
        </>
      ) : (
        <span className="absent">—</span>
      )}
    </div>
  );
}

function ConfirmModal({
  pending,
  dontAsk,
  setDontAsk,
  onCancel,
  onConfirm,
}: {
  pending: Pending;
  dontAsk: boolean;
  setDontAsk: (b: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { files } = pending;
  const what = files.length === 1 ? "this item" : `${files.length} items`;
  const isDelete = pending.action === "delete";
  const question = isDelete
    ? `Move ${what} on the ${pending.side === 0 ? "left (A)" : "right (B)"} to the Trash?`
    : `Copy ${files.length === 1 ? "this file" : `${files.length} files`} to the ${
        pending.dir === "AtoB" ? "right (overwrite/add on B)" : "left (overwrite/add on A)"
      }?`;
  return (
    <div className="modalbg" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <p>{question}</p>
        <div className="pathlist">
          {files.map((f) => (
            <code key={f}>{f}</code>
          ))}
        </div>
        {!isDelete && (
          <label className="toggle">
            <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
            Don't ask again this session
          </label>
        )}
        <div className="modalbtns">
          <button onClick={onCancel} autoFocus={isDelete}>Cancel</button>
          <button className={isDelete ? "danger" : "compare"} autoFocus={!isDelete} onClick={onConfirm}>
            {isDelete ? "Move to Trash" : "Copy"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ContextMenu({
  menu,
  onClose,
  onCopy,
  onDelete,
}: {
  menu: Menu;
  onClose: () => void;
  onCopy: (entries: Entry[], dir: Dir) => void;
  onDelete: (entries: Entry[], side: number) => void;
}) {
  const { entries } = menu;
  const item = (label: string, enabled: boolean, fn: () => void, danger = false) => (
    <button
      className={danger ? "menudanger" : undefined}
      disabled={!enabled}
      onClick={() => {
        onClose();
        fn();
      }}
    >
      {label}
    </button>
  );
  return (
    <div className="menubg" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())}>
      <div className="ctxmenu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
        {item("Copy → right", copyTargets(entries, 0).length > 0, () => onCopy(entries, "AtoB"))}
        {item("← Copy left", copyTargets(entries, 1).length > 0, () => onCopy(entries, "BtoA"))}
        <hr />
        {item("Delete from left (A)", deleteTargets(entries, 0).length > 0, () => onDelete(entries, 0), true)}
        {item("Delete from right (B)", deleteTargets(entries, 1).length > 0, () => onDelete(entries, 1), true)}
      </div>
    </div>
  );
}
