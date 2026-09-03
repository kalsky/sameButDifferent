import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Settings, Folder, File, X, Info, Type, GitBranch } from "lucide-react";
import type { Recent } from "../storage";
import { getPathHistory, addPathHistory } from "../storage";
import { gitBranches, listPaths } from "../api";

interface Props {
  onCompareFolders: (a: string, b: string) => void;
  onCompareFiles: (a: string, b: string) => void;
  onCompareText: () => void;
  onCompareBranches: (repo: string, refA: string, refB: string) => void;
  recents: Recent[];
  onPick: (r: Recent) => void;
  onRemoveRecent: (r: Recent) => void;
  onClearRecents: () => void;
  onOpenSettings: () => void;
  onOpenAbout: () => void;
}

type Mode = "folders" | "files" | "text" | "branches";

const basename = (p: string) => p.replace(/\/$/, "").split("/").pop() || p;

// Suggestions for one path field: history first, then live filesystem matches for
// whatever's typed so far. Debounced so fast typing doesn't fire an invoke per keystroke.
function usePathSuggestions(value: string, history: string[], dirsOnly: boolean): string[] {
  const [fsMatches, setFsMatches] = useState<string[]>([]);

  useEffect(() => {
    if (!value) {
      setFsMatches([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      listPaths(value, dirsOnly).then((paths) => live && setFsMatches(paths));
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [value, dirsOnly]);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...fsMatches, ...history]) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

// Launch screen: pick two folders or two files to compare. Array-ish so 3-way slots in later.
export function HomeView({
  onCompareFolders,
  onCompareFiles,
  onCompareText,
  onCompareBranches,
  recents,
  onPick,
  onRemoveRecent,
  onClearRecents,
  onOpenSettings,
  onOpenAbout,
}: Props) {
  const [mode, setMode] = useState<Mode>("folders");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [repo, setRepo] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [branchErr, setBranchErr] = useState("");
  const [historyA, setHistoryA] = useState<string[]>(() => getPathHistory("a"));
  const [historyB, setHistoryB] = useState<string[]>(() => getPathHistory("b"));
  const [historyRepo, setHistoryRepo] = useState<string[]>(() => getPathHistory("repo"));
  const dirsOnly = mode !== "files";
  const suggestA = usePathSuggestions(a, historyA, dirsOnly);
  const suggestB = usePathSuggestions(b, historyB, dirsOnly);
  const suggestRepo = usePathSuggestions(repo, historyRepo, true);

  async function pick(set: (s: string) => void) {
    const sel = await open({ directory: mode !== "files" });
    if (typeof sel === "string") set(sel);
  }

  // Load the repo's branches whenever the folder changes; a non-repo just reports back.
  useEffect(() => {
    if (mode !== "branches" || !repo) return;
    let live = true;
    gitBranches(repo).then(
      (list) => live && (setBranches(list), setBranchErr(""), setA(list[0] || ""), setB(list[1] || "")),
      (e) => live && (setBranches([]), setBranchErr(String(e))),
    );
    return () => {
      live = false;
    };
  }, [repo, mode]);

  const ready = mode === "text" || (a && b && (mode !== "branches" || (repo && a !== b)));
  const go = () => {
    if (mode === "branches") {
      setHistoryRepo(addPathHistory("repo", repo));
      onCompareBranches(repo, a, b);
      return;
    }
    if (mode === "text") {
      onCompareText();
      return;
    }
    setHistoryA(addPathHistory("a", a));
    setHistoryB(addPathHistory("b", b));
    (mode === "folders" ? onCompareFolders : onCompareFiles)(a, b);
  };

  return (
    <div className="home">
      <button className="aboutbtn" title="About" onClick={onOpenAbout}><Info size={16} /></button>
      <button className="settingsbtn" title="Settings" onClick={onOpenSettings}><Settings size={16} /></button>
      <h1>Same But Different</h1>
      <div className="modeswitch">
        <button className={mode === "folders" ? "on" : ""} onClick={() => setMode("folders")}>
          <Folder size={15} /> Compare Folders
        </button>
        <button className={mode === "files" ? "on" : ""} onClick={() => setMode("files")}>
          <File size={15} /> Compare Files
        </button>
        <button className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>
          <Type size={15} /> Compare Text
        </button>
        <button
          className={mode === "branches" ? "on" : ""}
          onClick={() => {
            setMode("branches");
            setA("");
            setB("");
          }}
        >
          <GitBranch size={15} /> Compare Branches
        </button>
      </div>

      {mode === "text" ? (
        <p className="hint">Start a new comparison, paste or type text into either side.</p>
      ) : mode === "branches" ? (
        <div className="branchpick">
          <div className="pickfield">
            <input
              className="pathinput wide"
              value={repo}
              spellCheck={false}
              placeholder="Repository folder…"
              list="history-repo"
              onChange={(e) => setRepo(e.target.value)}
            />
            <datalist id="history-repo">
              {suggestRepo.map((p) => <option key={p} value={p} />)}
            </datalist>
            <button className="browsebtn" title="Browse…" onClick={() => pick(setRepo)}>
              <Folder size={15} />
            </button>
          </div>
          {branchErr ? (
            <p className="hint err">Not a git repository.</p>
          ) : (
            <div className="pickrow">
              <select className="pathinput" value={a} onChange={(e) => setA(e.target.value)}>
                {branches.map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
              <span className="vs">vs</span>
              <select className="pathinput" value={b} onChange={(e) => setB(e.target.value)}>
                {branches.map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </div>
          )}
          <p className="hint">
            Each branch opens in its own worktree — saved merges land on that branch, ready to commit.
          </p>
        </div>
      ) : (
      <div className="pickrow">
        <div className="pickfield">
          <input
            className="pathinput wide"
            value={a}
            spellCheck={false}
            placeholder={`Left ${mode === "folders" ? "folder" : "file"}…`}
            list="history-a"
            onChange={(e) => setA(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ready && go()}
          />
          <datalist id="history-a">
            {suggestA.map((p) => <option key={p} value={p} />)}
          </datalist>
          <button className="browsebtn" title="Browse…" onClick={() => pick(setA)}>
            {mode === "folders" ? <Folder size={15} /> : <File size={15} />}
          </button>
        </div>
        <span className="vs">vs</span>
        <div className="pickfield">
          <input
            className="pathinput wide"
            value={b}
            spellCheck={false}
            placeholder={`Right ${mode === "folders" ? "folder" : "file"}…`}
            list="history-b"
            onChange={(e) => setB(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ready && go()}
          />
          <datalist id="history-b">
            {suggestB.map((p) => <option key={p} value={p} />)}
          </datalist>
          <button className="browsebtn" title="Browse…" onClick={() => pick(setB)}>
            {mode === "folders" ? <Folder size={15} /> : <File size={15} />}
          </button>
        </div>
      </div>
      )}

      <button className="compare big" disabled={!ready} onClick={go}>
        Compare →
      </button>

      {recents.length > 0 && (
        <div className="recents">
          <div className="recentshead">
            <h3>Recent</h3>
            <button className="link" onClick={onClearRecents}>Clear all</button>
          </div>
          {recents.map((r, i) => (
            <div key={i} className="recent">
              <button className="recopen" title={`${r.a}\n${r.b}`} onClick={() => onPick(r)}>
                <span className="recicon">
                  {r.mode === "folders" ? <Folder size={14} color="#54aeff" /> : <File size={14} color="#8b949e" />}
                </span>
                <span className="recpair">
                  {basename(r.a)} <span className="vs">↔</span> {basename(r.b)}
                </span>
              </button>
              <button className="recdel" title="Remove" onClick={() => onRemoveRecent(r)}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
