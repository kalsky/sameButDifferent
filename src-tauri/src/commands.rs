use crate::binary::{self, HexPage, Media};
use crate::compare;
use crate::diff::FileDiff;
use crate::model::CompareSession;
use crate::walk;
use std::path::Path;

/// Walk N roots, merge by rel_path, and resolve every entry's status.
#[tauri::command]
pub fn scan_session(
    roots: Vec<String>,
    excludes: Vec<String>,
    use_gitignore: bool,
    equivalents: Vec<Vec<String>>,
) -> CompareSession {
    let mut tree = walk::build_tree(&roots, &excludes, use_gitignore);
    compare::resolve_statuses(&roots, &mut tree, &compare::equiv_map(&equivalents));
    CompareSession { roots, tree }
}

/// Open a file pair (full paths) for the side-by-side view. A missing side reads as
/// empty (only-in files). Text carries both buffers so the UI edits in memory.
#[tauri::command]
pub fn open_file(path_a: String, path_b: String) -> Result<FileDiff, String> {
    let bytes_a = std::fs::read(&path_a).unwrap_or_default();
    let bytes_b = std::fs::read(&path_b).unwrap_or_default();
    // Classify on whichever side actually has bytes (prefer A).
    let (probe_path, probe_bytes) = if !bytes_a.is_empty() {
        (&path_a, &bytes_a)
    } else {
        (&path_b, &bytes_b)
    };
    match binary::classify(probe_path, probe_bytes) {
        Media::Text => {
            let a = String::from_utf8_lossy(&bytes_a).into_owned();
            let b = String::from_utf8_lossy(&bytes_b).into_owned();
            Ok(FileDiff::Text { a, b })
        }
        Media::Image => Ok(FileDiff::Image),
        Media::Pdf => Ok(FileDiff::Pdf),
        Media::Binary => Ok(FileDiff::Binary),
    }
}

/// Write `bytes` to `dest` atomically: fill a temp file in the same directory, then
/// rename over the target. A crash or full disk leaves the original file intact rather
/// than truncated — this is a merge tool, so the file being written is one the user is
/// actively trying not to lose. Same-directory temp keeps the rename on one filesystem.
fn atomic_write(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;

    let parent = dest.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;

    let name = dest.file_name().unwrap_or_default().to_string_lossy();
    let tmp = parent.join(format!(".{name}.sbd-tmp{}", std::process::id()));

    let write = || -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?; // flush to disk before the rename, or the swap can outrun the data
        Ok(())
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }

    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

/// Save one side's buffer to disk (explicit; edits and copies never auto-save).
#[tauri::command]
pub fn write_text(path: String, content: String) -> Result<(), String> {
    atomic_write(Path::new(&path), content.as_bytes())
}

/// Whole-file copy in the folder view (add missing / overwrite differing).
#[tauri::command]
pub fn copy_file(from_path: String, to_path: String) -> Result<(), String> {
    let bytes = std::fs::read(&from_path).map_err(|e| e.to_string())?;
    atomic_write(Path::new(&to_path), &bytes)
}

/// Delete a file or folder from one side of the folder view. Goes to the system
/// Trash/Recycle Bin rather than unlinking, so a wrong click is recoverable.
#[tauri::command]
pub fn delete_path(path: String) -> Result<(), String> {
    trash::delete(&path).map_err(|e| e.to_string())
}

/// Paged hex dump for one side of a (binary) file.
#[tauri::command]
pub fn read_hex(path: String, offset: usize, len: usize) -> Result<HexPage, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let total = bytes.len();
    let end = (offset + len).min(total);
    let slice = if offset < total { &bytes[offset..end] } else { &[] };
    Ok(HexPage {
        rows: binary::hex_dump(slice, offset),
        total,
    })
}

// ---- Git branch compare ----
// ponytail: shells out to the `git` binary rather than linking libgit2 — the two
// operations needed (list branches, materialize a tree) are one command each.

fn git(repo: &str, args: &[&str]) -> Result<String, String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Local + remote branch names for a repo folder. Errors if it isn't a git repo.
#[tauri::command]
pub fn git_branches(repo: String) -> Result<Vec<String>, String> {
    // Full refnames, not %(refname:short): with several remotes mapping onto the same
    // remote-tracking namespace, the short form is ambiguous and can shorten to a name
    // that is not usable as a ref (that produced a bogus "heads/origin" branch).
    let out = git(&repo, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"])?;
    Ok(out
        .lines()
        .map(str::trim)
        .filter_map(|l| {
            l.strip_prefix("refs/heads/")
                .or_else(|| l.strip_prefix("refs/remotes/"))
        })
        .filter(|l| !l.is_empty() && !l.ends_with("/HEAD"))
        .map(str::to_string)
        .collect())
}

/// Materialize two refs as real, editable worktrees and return their paths, so the
/// existing folder compare diffs them like any other two folders — and saving a merged
/// file writes into that branch's working tree, ready to `git commit` there.
///
/// A branch already checked out somewhere (including the repo's own current branch)
/// reuses that existing worktree rather than erroring, so edits land in the checkout
/// the user already has open.
#[tauri::command]
pub fn git_worktrees(repo: String, ref_a: String, ref_b: String) -> Result<Vec<String>, String> {
    let existing = worktree_map(&repo)?;
    let base = worktree_base(&repo);
    let mut paths = Vec::new();
    for r in [&ref_a, &ref_b] {
        if let Some(p) = existing.get(r.as_str()) {
            paths.push(p.clone());
            continue;
        }
        let dir = base.join(r.replace('/', "_"));
        let path = dir.to_string_lossy().into_owned();
        // A leftover dir from a previous run blocks `worktree add`; clear it and let
        // git drop the stale registration.
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = git(&repo, &["worktree", "prune"]);
        }
        // Local branch -> check it out, so edits commit to that branch. Remote ref ->
        // create a local branch from it, since a worktree must be on a branch to be
        // meaningfully editable.
        let is_local = git(&repo, &["rev-parse", "--verify", &format!("refs/heads/{r}")]).is_ok();
        if is_local {
            git(&repo, &["worktree", "add", &path, r])?;
        } else {
            // Drop only the remote prefix: "origin/feature/x" -> "feature/x".
            let short = r.split_once('/').map(|(_, rest)| rest).unwrap_or(r).to_string();
            let branch = if git(&repo, &["rev-parse", "--verify", &format!("refs/heads/{short}")]).is_ok() {
                format!("sbd/{short}")
            } else {
                short
            };
            // --no-track: with several remotes mapping to the same ref, git refuses to
            // guess an upstream. This branch only exists to make the diff editable, so
            // an upstream is not wanted anyway.
            git(&repo, &["worktree", "add", "--no-track", "-b", &branch, &path, r])?;
        }
        paths.push(path);
    }
    Ok(paths)
}

/// Temp root for one repo's worktrees. Keyed by the repo's git dir, so two different
/// repos with a same-named branch don't collide on one directory.
fn worktree_base(repo: &str) -> std::path::PathBuf {
    let id = git(repo, &["rev-parse", "--absolute-git-dir"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| repo.to_string());
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in id.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    std::env::temp_dir().join(format!("sbd-worktrees-{hash:x}"))
}

/// branch name -> worktree path, for every worktree git already knows about.
fn worktree_map(repo: &str) -> Result<std::collections::HashMap<String, String>, String> {
    let out = git(repo, &["worktree", "list", "--porcelain"])?;
    let mut map = std::collections::HashMap::new();
    let mut path = String::new();
    for line in out.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = p.to_string();
        } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
            map.insert(b.to_string(), path.clone());
        }
    }
    Ok(map)
}

/// Tear down the temp worktrees this app created for `repo`, and delete the throwaway
/// `sbd/*` branches that went with them. A worktree with uncommitted changes is kept,
/// and its path returned, so a user's unsaved merge is never silently discarded.
#[tauri::command]
pub fn git_cleanup(repo: String) -> Result<Vec<String>, String> {
    // Canonicalize: on macOS TMPDIR is /var/folders/... while git reports the resolved
    // /private/var/folders/..., so a raw prefix compare would match nothing.
    let base_path = worktree_base(&repo);
    let base = std::fs::canonicalize(&base_path)
        .unwrap_or(base_path)
        .to_string_lossy()
        .into_owned();
    let mut kept = Vec::new();

    // One pass over `worktree list --porcelain`: each record is a "worktree <path>"
    // line followed by optional HEAD/branch lines, terminated by a blank line.
    let entries: Vec<(String, Option<String>)> = {
        let out = git(&repo, &["worktree", "list", "--porcelain"])?;
        let mut v: Vec<(String, Option<String>)> = Vec::new();
        for line in out.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                v.push((p.to_string(), None));
            } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
                if let Some(last) = v.last_mut() {
                    last.1 = Some(b.to_string());
                }
            }
        }
        v
    };

    for (path, branch) in entries {
        // Only ours. Never touch the user's own worktrees or the main checkout.
        let real = std::fs::canonicalize(&path)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| path.clone());
        if !real.starts_with(&base) {
            continue;
        }
        if git_dirty(path.clone()).unwrap_or(false) {
            kept.push(path);
            continue;
        }
        if git(&repo, &["worktree", "remove", "--force", &path]).is_err() {
            continue;
        }
        // The scratch branches this app invents are the only ones safe to delete.
        if let Some(b) = branch {
            if b.starts_with("sbd/") {
                let _ = git(&repo, &["branch", "-D", &b]);
            }
        }
    }
    let _ = git(&repo, &["worktree", "prune"]);
    Ok(kept)
}

/// Uncommitted changes in a worktree, so the UI can warn before editing in it.
#[tauri::command]
pub fn git_dirty(path: String) -> Result<bool, String> {
    Ok(!git(&path, &["status", "--porcelain"])?.trim().is_empty())
}

/// Filesystem autocomplete for a path field: list the entries of `partial`'s parent
/// directory whose name starts with what's typed after the last '/'. `dirs_only` filters
/// out files for the folder-picker fields.
#[tauri::command]
pub fn list_paths(partial: String, dirs_only: bool) -> Vec<String> {
    let (dir, prefix) = match partial.rfind('/') {
        Some(i) => (&partial[..=i], &partial[i + 1..]),
        None => ("./", partial.as_str()),
    };
    let read_dir = if dir.is_empty() { Path::new("/") } else { Path::new(dir) };
    let Ok(entries) = std::fs::read_dir(read_dir) else { return vec![] };

    let mut out: Vec<String> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.starts_with(prefix) && !name.starts_with('.')
        })
        .filter(|e| !dirs_only || e.path().is_dir())
        .map(|e| {
            let mut p = format!("{}{}", dir, e.file_name().to_string_lossy());
            if e.path().is_dir() {
                p.push('/');
            }
            p
        })
        .collect();
    out.sort();
    out.truncate(50);
    out
}

#[cfg(test)]
mod git_tests {
    use super::*;

    /// End-to-end on a throwaway repo: branches list, worktrees are editable checkouts
    /// on the right branches, and the repo's current branch reuses its own worktree.
    #[test]
    fn worktrees_are_editable_branch_checkouts() {
        let dir = std::env::temp_dir().join(format!("sbd-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();

        git(&repo, &["init", "-b", "main"]).unwrap();
        git(&repo, &["config", "user.email", "t@t"]).unwrap();
        git(&repo, &["config", "user.name", "t"]).unwrap();
        std::fs::write(dir.join("f.txt"), "one").unwrap();
        git(&repo, &["add", "."]).unwrap();
        git(&repo, &["commit", "-m", "one"]).unwrap();
        git(&repo, &["checkout", "-b", "feature"]).unwrap();
        std::fs::write(dir.join("f.txt"), "two").unwrap();
        git(&repo, &["commit", "-am", "two"]).unwrap();
        git(&repo, &["checkout", "main"]).unwrap();

        let branches = git_branches(repo.clone()).unwrap();
        assert!(branches.contains(&"main".to_string()) && branches.contains(&"feature".to_string()));

        let paths = git_worktrees(repo.clone(), "main".into(), "feature".into()).unwrap();
        // main is checked out in the repo itself -> reused, not duplicated.
        assert_eq!(std::fs::canonicalize(&paths[0]).unwrap(), std::fs::canonicalize(&dir).unwrap());
        assert_eq!(std::fs::read_to_string(format!("{}/f.txt", paths[0])).unwrap(), "one");
        assert_eq!(std::fs::read_to_string(format!("{}/f.txt", paths[1])).unwrap(), "two");
        // The second side is on the real branch, so a save there is committable.
        assert_eq!(
            git(&paths[1], &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap().trim(),
            "feature"
        );
        assert!(!git_dirty(paths[1].clone()).unwrap());
        std::fs::write(format!("{}/f.txt", paths[1]), "merged").unwrap();
        assert!(git_dirty(paths[1].clone()).unwrap());

        let _ = git(&repo, &["worktree", "remove", "--force", &paths[1]]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A remote ref must yield a branch named after the ref, not after the remote —
    /// and must not try to set an upstream, which two remotes mapping to the same ref
    /// make ambiguous.
    #[test]
    fn remote_ref_becomes_local_branch() {
        let dir = std::env::temp_dir().join(format!("sbd-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();

        git(&repo, &["init", "-b", "main"]).unwrap();
        git(&repo, &["config", "user.email", "t@t"]).unwrap();
        git(&repo, &["config", "user.name", "t"]).unwrap();
        std::fs::write(dir.join("f.txt"), "one").unwrap();
        git(&repo, &["add", "."]).unwrap();
        git(&repo, &["commit", "-m", "one"]).unwrap();

        // Fake two remotes whose fetch refspecs both map onto refs/remotes/origin/*,
        // which is exactly the ambiguity that broke tracking.
        let head = git(&repo, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        git(&repo, &["update-ref", "refs/remotes/origin/topic", &head]).unwrap();
        git(&repo, &["remote", "add", "origin", "."]).unwrap();
        git(&repo, &["remote", "add", "origin22", "."]).unwrap();
        git(&repo, &["config", "remote.origin22.fetch", "+refs/heads/*:refs/remotes/origin/*"]).unwrap();

        let paths = git_worktrees(repo.clone(), "main".into(), "origin/topic".into()).unwrap();
        assert_eq!(
            git(&paths[1], &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap().trim(),
            "topic"
        );

        let _ = git(&repo, &["worktree", "remove", "--force", &paths[1]]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cleanup removes the temp worktrees and their scratch branches, keeps any with
    /// uncommitted changes, and never touches the user's own checkout.
    #[test]
    fn cleanup_removes_temp_worktrees_but_keeps_dirty() {
        let dir = std::env::temp_dir().join(format!("sbd-clean-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();

        git(&repo, &["init", "-b", "main"]).unwrap();
        git(&repo, &["config", "user.email", "t@t"]).unwrap();
        git(&repo, &["config", "user.name", "t"]).unwrap();
        std::fs::write(dir.join("f.txt"), "one").unwrap();
        git(&repo, &["add", "."]).unwrap();
        git(&repo, &["commit", "-m", "one"]).unwrap();
        let head = git(&repo, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        git(&repo, &["update-ref", "refs/remotes/origin/topic", &head]).unwrap();
        git(&repo, &["branch", "other"]).unwrap();

        // clean side (scratch sbd/ branch) + dirty side (plain local branch)
        let p1 = git_worktrees(repo.clone(), "main".into(), "origin/topic".into()).unwrap()[1].clone();
        let p2 = git_worktrees(repo.clone(), "main".into(), "other".into()).unwrap()[1].clone();
        std::fs::write(format!("{p2}/f.txt"), "edited").unwrap();

        let kept = git_cleanup(repo.clone()).unwrap();
        assert_eq!(kept.len(), 1, "dirty worktree must survive");
        assert_eq!(
            std::fs::canonicalize(&kept[0]).unwrap(),
            std::fs::canonicalize(&p2).unwrap()
        );
        assert!(!std::path::Path::new(&p1).exists(), "clean worktree removed");
        // The main checkout is untouched, and so is the user's own branch.
        assert!(dir.join("f.txt").exists());
        let branches = git_branches(repo.clone()).unwrap();
        assert!(branches.contains(&"other".to_string()));
        assert!(!branches.iter().any(|b| b.starts_with("sbd/")), "scratch branch deleted");
        // Remote refs list under their remote prefix, never as "heads/...".
        assert!(branches.contains(&"origin/topic".to_string()));
        assert!(!branches.iter().any(|b| b.starts_with("heads/")));

        let _ = git(&repo, &["worktree", "remove", "--force", &p2]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
