import { invoke } from "@tauri-apps/api/core";
import type { CompareSession, FileDiff, HexPage } from "./types";

export const scanSession = (
  roots: string[],
  excludes: string[],
  useGitignore: boolean,
  equivalents: string[][],
) => invoke<CompareSession>("scan_session", { roots, excludes, useGitignore, equivalents });

// File ops take full paths (so the folder view and direct file-pick mode share them).
export const openFile = (pathA: string, pathB: string) =>
  invoke<FileDiff>("open_file", { pathA, pathB });

export const writeText = (path: string, content: string) =>
  invoke<void>("write_text", { path, content });

export const copyFile = (fromPath: string, toPath: string) =>
  invoke<void>("copy_file", { fromPath, toPath });

export const readHex = (path: string, offset: number, len: number) =>
  invoke<HexPage>("read_hex", { path, offset, len });

export const gitBranches = (repo: string) => invoke<string[]>("git_branches", { repo });

export const gitWorktrees = (repo: string, refA: string, refB: string) =>
  invoke<string[]>("git_worktrees", { repo, refA, refB });

export const gitDirty = (path: string) => invoke<boolean>("git_dirty", { path });

// Returns the worktree paths kept because they had uncommitted changes.
export const gitCleanup = (repo: string) => invoke<string[]>("git_cleanup", { repo });

// Filesystem autocomplete: entries of `partial`'s parent dir matching what's typed so far.
export const listPaths = (partial: string, dirsOnly: boolean) =>
  invoke<string[]>("list_paths", { partial, dirsOnly });

// Moves to the system Trash (recoverable), file or whole folder.
export const deletePath = (path: string) => invoke<void>("delete_path", { path });
