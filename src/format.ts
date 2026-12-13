import type { Entry, Status } from "./types";

export function statusColor(s: Status): string {
  switch (s.kind) {
    case "Same":
      return "#3fb950"; // green
    case "Differ":
      return "#d29922"; // orange
    case "OnlyIn":
      return s.root === 0 ? "#58a6ff" : "#bc8cff"; // blue A / purple B
    case "Partial":
      return "#bc8cff";
    case "TypeConflict":
      return "#f85149"; // red
  }
}

export function statusLabel(s: Status): string {
  switch (s.kind) {
    case "Same":
      return "same";
    case "Differ":
      return "differ";
    case "OnlyIn":
      return `only in ${String.fromCharCode(65 + s.root)}`;
    case "Partial":
      return "partial";
    case "TypeConflict":
      return "type conflict";
  }
}

/// Join a root dir and a relative path (POSIX-style; fine on macOS/Linux).
export function joinPath(root: string, rel: string): string {
  if (!root) return rel;
  return `${root.replace(/\/$/, "")}/${rel}`;
}

/// Can this entry (file or folder) be copied from side `from` to the other side?
/// TypeConflict is excluded: overwriting a dir with a file (or back) is never a "copy".
export function canCopy(e: Entry, from: number): boolean {
  if (e.sides[from] == null) return false;
  const k = e.status.kind;
  return k === "Differ" || k === "Partial" || (k === "OnlyIn" && e.status.root === from);
}

/// Files to write when copying `entries` from side `from`: every differing or
/// one-sided file under them that exists on `from`. Walks the scanned tree, so
/// excludes/.gitignore are respected; identical files are skipped.
export function copyTargets(entries: Entry[], from: number): string[] {
  const out = new Set<string>();
  const walk = (e: Entry) => {
    if (!canCopy(e, from)) return;
    if (e.kind === "File") out.add(e.rel_path);
    else e.children.forEach(walk);
  };
  entries.forEach(walk);
  return [...out];
}

/// Differing files under a tree, by kind — for the summary bar and folder badges.
export function countDiffs(entries: Entry[]) {
  const c = { differ: 0, onlyA: 0, onlyB: 0 };
  const walk = (e: Entry) => {
    if (e.status.kind === "Same") return;
    if (e.kind === "Dir") return e.children.forEach(walk);
    if (e.status.kind === "OnlyIn") e.status.root === 0 ? c.onlyA++ : c.onlyB++;
    else c.differ++;
  };
  entries.forEach(walk);
  return c;
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

/// mtime is in seconds since the epoch (walk.rs).
export function fmtTime(secs: number): string {
  if (!secs) return "";
  return new Date(secs * 1000).toLocaleString(undefined, {
    year: "2-digit", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}

/// Paths to delete on `side` for the given entries: those that exist there, minus any
/// inside another one already being deleted (the parent folder takes them along).
export function deleteTargets(entries: Entry[], side: number): string[] {
  const paths = [...new Set(entries.filter((e) => e.sides[side] != null).map((e) => e.rel_path))];
  return paths.filter((p) => !paths.some((q) => p.startsWith(q + "/")));
}
