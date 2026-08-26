import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Settings, Folder, File, X, Info, Type } from "lucide-react";
import type { Recent } from "../storage";

interface Props {
  onCompareFolders: (a: string, b: string) => void;
  onCompareFiles: (a: string, b: string) => void;
  onCompareText: () => void;
  recents: Recent[];
  onPick: (r: Recent) => void;
  onRemoveRecent: (r: Recent) => void;
  onClearRecents: () => void;
  onOpenSettings: () => void;
  onOpenAbout: () => void;
}

type Mode = "folders" | "files" | "text";

const basename = (p: string) => p.replace(/\/$/, "").split("/").pop() || p;

// Launch screen: pick two folders or two files to compare. Array-ish so 3-way slots in later.
export function HomeView({
  onCompareFolders,
  onCompareFiles,
  onCompareText,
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

  async function pick(set: (s: string) => void) {
    const sel = await open({ directory: mode === "folders" });
    if (typeof sel === "string") set(sel);
  }

  const ready = mode === "text" || (a && b);
  const go = () =>
    mode === "text" ? onCompareText() : mode === "folders" ? onCompareFolders(a, b) : onCompareFiles(a, b);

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
      </div>

      {mode === "text" ? (
        <p className="hint">Paste or type text into either side.</p>
      ) : (
      <div className="pickrow">
        <div className="pickfield">
          <input
            className="pathinput"
            value={a}
            spellCheck={false}
            placeholder={`Left ${mode === "folders" ? "folder" : "file"}…`}
            onChange={(e) => setA(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ready && go()}
          />
          <button className="browsebtn" title="Browse…" onClick={() => pick(setA)}>
            {mode === "folders" ? <Folder size={15} /> : <File size={15} />}
          </button>
        </div>
        <span className="vs">vs</span>
        <div className="pickfield">
          <input
            className="pathinput"
            value={b}
            spellCheck={false}
            placeholder={`Right ${mode === "folders" ? "folder" : "file"}…`}
            onChange={(e) => setB(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ready && go()}
          />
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
