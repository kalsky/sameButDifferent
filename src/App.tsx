import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import "./App.css";
import type { CompareSession } from "./types";
import { scanSession, gitWorktrees, gitCleanup } from "./api";
import { joinPath } from "./format";
import { equivMap } from "./equiv";
import {
  getExcludes,
  getUseGitignore,
  setUseGitignore,
  getRecents,
  addRecent,
  removeRecent,
  clearRecents,
  getTheme,
  setTheme,
  getMergeOpts,
  setMergeOpts,
  getEquivalents,
  setEquivalents,
  getEquivOn,
  setEquivOn,
  type Recent,
  type MergeOpts,
} from "./storage";
import { HomeView } from "./components/HomeView";
import { FolderView } from "./components/FolderView";
import { FileView } from "./components/FileView";
import { SettingsModal } from "./components/SettingsModal";
import { AboutModal } from "./components/AboutModal";

type View = "home" | "folder" | "file";

interface OpenFile {
  pathA: string;
  pathB: string;
  title: string;
  returnTo: "home" | "folder";
}

interface Confirm {
  msg: string;
  confirmLabel: string;
  onConfirm: () => void;
}

const basename = (p: string) => p.replace(/\/$/, "").split("/").pop() || p;

function App() {
  const [view, setView] = useState<View>("home");
  const [session, setSession] = useState<CompareSession | null>(null);
  const [file, setFile] = useState<OpenFile | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [excludes, setExcludesState] = useState<string[]>(getExcludes);
  const [useGitignore, setUseGitignoreState] = useState<boolean>(getUseGitignore);
  const [recents, setRecents] = useState<Recent[]>(getRecents);
  const [theme, setThemeState] = useState<string>(getTheme);
  const [mergeOpts, setMergeOptsState] = useState<MergeOpts>(getMergeOpts);
  const [equivalents, setEquivalentsState] = useState<string[][]>(getEquivalents);
  // Per comparison: loaded from storage whenever a new pair is opened.
  const [equivOn, setEquivOnState] = useState(false);
  const equiv = useMemo(() => equivMap(equivOn ? equivalents : []), [equivOn, equivalents]);
  const [showSettings, setShowSettings] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  // Repo behind the current branch comparison, so its temp worktrees can be torn down
  // when the user leaves. null for ordinary folder/file compares.
  const [branchRepo, setBranchRepo] = useState<string | null>(null);
  // pendingScan: set synchronously on button click so the spinner renders before the scan starts.
  // The effect below picks it up after paint and runs the actual Tauri call.
  const [pendingScan, setPendingScan] = useState<{
    roots: string[];
    excludes: string[];
    useGitignore: boolean;
    equivalents: string[][];
  } | null>(null);
  const scanning = pendingScan !== null;
  const unsavedRef = useRef(false);

  const setDirty = useCallback((d: boolean) => {
    unsavedRef.current = d;
  }, []);

  // Guard the window close: if there are unsaved edits, ask before discarding.
  useEffect(() => {
    const unlisten = getCurrentWindow().onCloseRequested((e) => {
      if (unsavedRef.current) {
        e.preventDefault();
        setConfirm({
          msg: "You have unsaved changes. Close anyway and discard them?",
          confirmLabel: "Discard & close",
          onConfirm: () => {
            unsavedRef.current = false;
            getCurrentWindow().destroy();
          },
        });
      }
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  // The native menu's About item routes here so it opens the in-app dialog.
  useEffect(() => {
    const unlisten = listen("menu:about", () => setShowAbout(true));
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  function compareFolders(a: string, b: string) {
    setBranchRepo(null);
    setRecents(addRecent("folders", a, b));
    const on = getEquivOn(a, b);
    setEquivOnState(on);
    setPendingScan({ roots: [a, b], excludes, useGitignore, equivalents: on ? equivalents : [] });
  }

  function compareFiles(a: string, b: string) {
    setRecents(addRecent("files", a, b));
    setEquivOnState(getEquivOn(a, b));
    setFile({ pathA: a, pathB: b, title: `${basename(a)} ↔ ${basename(b)}`, returnTo: "home" });
    setView("file");
  }

  // Branch compare reuses the folder pipeline: git materializes each ref as a real
  // worktree, so a saved merge lands on that branch's working tree.
  async function compareBranches(repo: string, refA: string, refB: string) {
    try {
      const [pa, pb] = await gitWorktrees(repo, refA, refB);
      compareFolders(pa, pb);
      setBranchRepo(repo);
    } catch (e) {
      alert(`Could not prepare branch worktrees:\n${e}`);
    }
  }

  // Leaving a branch comparison tears down the temp worktrees and their scratch
  // branches. Worktrees with uncommitted changes are kept and reported, so an unsaved
  // merge is never thrown away behind the user's back.
  async function leaveBranchCompare() {
    const repo = branchRepo;
    setBranchRepo(null);
    if (!repo) return;
    try {
      const kept = await gitCleanup(repo);
      if (kept.length)
        alert(`Kept worktrees with uncommitted changes:\n${kept.join("\n")}\n\nCommit or discard them in your repo.`);
    } catch {
      /* cleanup is best-effort; a failure must not block navigation */
    }
  }

  function compareText() {
    setEquivOnState(false);
    setFile({ pathA: "", pathB: "", title: "Text compare", returnTo: "home" });
    setView("file");
  }

  function pickRecent(r: Recent) {
    if (r.mode === "folders") compareFolders(r.a, r.b);
    else compareFiles(r.a, r.b);
  }

  function openFromFolder(rel: string) {
    if (!session) return;
    const [rootA, rootB] = session.roots;
    setFile({
      pathA: joinPath(rootA, rel),
      pathB: joinPath(rootB, rel),
      title: rel,
      returnTo: "folder",
    });
    setView("file");
  }

  // Leaving the file view also risks losing unsaved edits — guard it too.
  function leaveFile() {
    const go = () => {
      unsavedRef.current = false;
      setView(file?.returnTo ?? "home");
    };
    if (unsavedRef.current) {
      setConfirm({
        msg: "You have unsaved changes in this file. Leave and discard them?",
        confirmLabel: "Discard & leave",
        onConfirm: go,
      });
    } else {
      go();
    }
  }

  // quiet: refresh statuses in place (after a copy or save) with no "Scanning…" screen.
  const quietSeq = useRef(0);
  function rescan(on = equivOn, quiet = false) {
    if (!session) return;
    const p = { roots: session.roots, excludes, useGitignore, equivalents: on ? equivalents : [] };
    if (!quiet) return setPendingScan(p);
    const seq = ++quietSeq.current; // drop results from an older, slower scan
    scanSession(p.roots, p.excludes, p.useGitignore, p.equivalents).then((s) => {
      if (seq === quietSeq.current) setSession(s);
    });
  }

  // Remembered per pair: the folder pair, or the file pair for a direct file compare.
  // Inside a folder compare the tree is rescanned so its statuses match the file view.
  function toggleEquiv(on: boolean) {
    setEquivOnState(on);
    if (view === "file" && file?.returnTo === "home") {
      setEquivOn(file.pathA, file.pathB, on);
    } else if (session) {
      setEquivOn(session.roots[0], session.roots[1], on);
      rescan(on);
    }
  }

  useEffect(() => {
    if (!pendingScan) return;
    const t = setTimeout(() => {
      const p = pendingScan;
      scanSession(p.roots, p.excludes, p.useGitignore, p.equivalents).then((s) => {
        setSession(s);
        // A rescan triggered from the file view (equivalences toggle) stays there.
        setView((v) => (v === "file" ? v : "folder"));
        setPendingScan(null);
      });
    }, 50);
    return () => clearTimeout(t);
  }, [pendingScan]);

  const folderActive = view === "folder";

  return (
    <div className="app">
      {scanning && (
        <div className="scanning">
          <span className="spinner" />
          Scanning…
        </div>
      )}

      {!scanning && view === "home" && (
        <HomeView
          onCompareFolders={compareFolders}
          onCompareFiles={compareFiles}
          onCompareText={compareText}
          onCompareBranches={compareBranches}
          recents={recents}
          onPick={pickRecent}
          onRemoveRecent={(r) => setRecents(removeRecent(r))}
          onClearRecents={() => setRecents(clearRecents())}
          onOpenSettings={() => setShowSettings(true)}
          onOpenAbout={() => setShowAbout(true)}
        />
      )}

      {/* FolderView stays mounted while drilling into files and across rescans, so its
          filter/expansion/scroll/selection and "don't ask again" persist. Keyed by roots so
          a new comparison starts fresh. */}
      {session && (
        <div className={"viewhost" + (folderActive && !scanning ? "" : " hidden")}>
          <FolderView
            key={session.roots.join("\n")}
            session={session}
            onOpenFile={openFromFolder}
            onBack={() => {
              leaveBranchCompare();
              setView("home");
            }}
            onRescan={(quiet) => rescan(equivOn, quiet)}
            equivOn={equivOn}
            onToggleEquiv={toggleEquiv}
          />
        </div>
      )}

      {view === "file" && file && (
        <div className="viewhost">
          <FileView
            pathA={file.pathA}
            pathB={file.pathB}
            title={file.title}
            theme={theme}
            mergeOpts={mergeOpts}
            equiv={equiv}
            equivOn={equivOn}
            onToggleEquiv={toggleEquiv}
            onBack={leaveFile}
            onDirtyChange={setDirty}
            onSaved={() => file.returnTo === "folder" && rescan(equivOn, true)}
          />
        </div>
      )}

      {showSettings && (
        <SettingsModal
          excludes={excludes}
          useGitignore={useGitignore}
          theme={theme}
          equivalents={equivalents}
          onClose={() => setShowSettings(false)}
          onSave={(list, gitignore, groups) => {
            setEquivalents(groups);
            setEquivalentsState(groups);
            setExcludesState(list);
            setUseGitignore(gitignore);
            setUseGitignoreState(gitignore);
            setShowSettings(false);
          }}
          onThemeChange={(name) => {
            setTheme(name);
            setThemeState(name);
          }}
          mergeOpts={mergeOpts}
          onMergeOptsChange={(o) => {
            setMergeOpts(o);
            setMergeOptsState(o);
          }}
        />
      )}

      {showAbout && <AboutModal onClose={() => setShowAbout(false)} />}

      {confirm && (
        <div className="modalbg" onClick={() => setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <p>{confirm.msg}</p>
            <div className="modalbtns">
              <button onClick={() => setConfirm(null)}>Cancel</button>
              <button
                className="danger"
                onClick={() => {
                  const fn = confirm.onConfirm;
                  setConfirm(null);
                  fn();
                }}
              >
                {confirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
