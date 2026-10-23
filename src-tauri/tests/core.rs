//! Integration tests for the compare core. Fixture trees are built in code with
//! `tempfile` — no committed binary fixtures.

use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};
use tauri_app_lib::binary::{self, Media};
use tauri_app_lib::commands::{copy_file, open_file, scan_session, write_text};
use tauri_app_lib::diff::FileDiff;
use tauri_app_lib::model::{Entry, EntryKind, Status};
use tempfile::TempDir;

fn p(dir: &Path, rel: &str) -> String {
    dir.join(rel).to_string_lossy().to_string()
}

fn write(dir: &Path, rel: &str, contents: &str) {
    let p = dir.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, contents).unwrap();
}

/// Force a file's mtime to a fixed instant so size+mtime equality is deterministic.
fn set_mtime(dir: &Path, rel: &str, secs: u64) {
    let t = SystemTime::UNIX_EPOCH + Duration::from_secs(secs);
    let f = fs::File::options()
        .write(true)
        .open(dir.join(rel))
        .unwrap();
    f.set_modified(t).unwrap();
}

fn find<'a>(tree: &'a [Entry], rel: &str) -> Option<&'a Entry> {
    for e in tree {
        if e.rel_path == rel {
            return Some(e);
        }
        if let Some(found) = find(&e.children, rel) {
            return Some(found);
        }
    }
    None
}

// 1. walk/merge: identical, only-in-A, only-in-B, nested dirs, file-vs-dir conflict.
#[test]
fn walk_merge_and_statuses() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();

    // identical file (same content + mtime => Same without hashing)
    write(a.path(), "same.txt", "hello\n");
    write(b.path(), "same.txt", "hello\n");
    set_mtime(a.path(), "same.txt", 1000);
    set_mtime(b.path(), "same.txt", 1000);

    // only in A
    write(a.path(), "onlyA.txt", "a\n");
    // only in B
    write(b.path(), "onlyB.txt", "b\n");

    // nested dir, differing content (distinct mtime so the size+mtime shortcut
    // doesn't assume Same — same size, must fall through to hashing)
    write(a.path(), "nested/d.txt", "x\n");
    write(b.path(), "nested/d.txt", "y\n");
    set_mtime(a.path(), "nested/d.txt", 100);
    set_mtime(b.path(), "nested/d.txt", 200);

    // file-vs-dir conflict: "conf" is a file in A, a dir in B
    write(a.path(), "conf", "i am a file\n");
    write(b.path(), "conf/inner.txt", "i am a dir\n");

    let session = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        ],
        vec![],
        true,
        vec![],
    );

    assert_eq!(find(&session.tree, "same.txt").unwrap().status, Status::Same);
    assert_eq!(
        find(&session.tree, "onlyA.txt").unwrap().status,
        Status::OnlyIn(0)
    );
    assert_eq!(
        find(&session.tree, "onlyB.txt").unwrap().status,
        Status::OnlyIn(1)
    );
    assert_eq!(
        find(&session.tree, "nested/d.txt").unwrap().status,
        Status::Differ
    );
    // parent dir rolls up to Differ
    assert_eq!(find(&session.tree, "nested").unwrap().status, Status::Differ);
    // file-vs-dir => TypeConflict
    assert_eq!(
        find(&session.tree, "conf").unwrap().status,
        Status::TypeConflict
    );

    // sides populated: same.txt present on both
    let same = find(&session.tree, "same.txt").unwrap();
    assert!(same.sides[0].is_some() && same.sides[1].is_some());
}

// 2. compare ladder details.
#[test]
fn compare_ladder() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();

    // same size + mtime => Same, and no hash computed (content_hash stays None)
    write(a.path(), "f1", "abcd\n");
    write(b.path(), "f1", "abcd\n");
    set_mtime(a.path(), "f1", 500);
    set_mtime(b.path(), "f1", 500);

    // same size, different mtime, SAME bytes => Same (hashed)
    write(a.path(), "f2", "abcd\n");
    write(b.path(), "f2", "abcd\n");
    set_mtime(a.path(), "f2", 500);
    set_mtime(b.path(), "f2", 999);

    // same size, different mtime, DIFFERENT bytes => Differ
    write(a.path(), "f3", "abcd\n");
    write(b.path(), "f3", "abce\n");
    set_mtime(a.path(), "f3", 500);
    set_mtime(b.path(), "f3", 999);

    // different size => Differ
    write(a.path(), "f4", "abcd\n");
    write(b.path(), "f4", "abcdefgh\n");

    let s = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        ],
        vec![],
        true,
        vec![],
    );

    let f1 = find(&s.tree, "f1").unwrap();
    assert_eq!(f1.status, Status::Same);
    // skip-read path: no hash was computed
    assert!(f1.sides[0].as_ref().unwrap().content_hash.is_none());

    assert_eq!(find(&s.tree, "f2").unwrap().status, Status::Same);
    assert_eq!(find(&s.tree, "f3").unwrap().status, Status::Differ);
    assert_eq!(find(&s.tree, "f4").unwrap().status, Status::Differ);
}

// 4. open_file returns both buffers; write_text saves explicitly (no auto-save).
#[test]
fn open_and_save() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    write(a.path(), "f", "one\ntwo\nthree\n");
    write(b.path(), "f", "one\nCHANGED\nthree\n");

    let fd = open_file(p(a.path(), "f"), p(b.path(), "f")).unwrap();
    match fd {
        FileDiff::Text { a: ta, b: tb } => {
            assert_eq!(ta, "one\ntwo\nthree\n");
            assert_eq!(tb, "one\nCHANGED\nthree\n");
        }
        other => panic!("expected Text, got {:?}", other),
    }

    // simulate "copy all A->B then save B": write A's content to B's path
    write_text(p(b.path(), "f"), "one\ntwo\nthree\n".to_string()).unwrap();
    assert_eq!(fs::read_to_string(b.path().join("f")).unwrap(), "one\ntwo\nthree\n");
    // A side untouched on disk
    assert_eq!(fs::read_to_string(a.path().join("f")).unwrap(), "one\ntwo\nthree\n");
}

// 4b. binary files open as a Binary marker, not Text.
#[test]
fn open_binary_marker() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    fs::write(a.path().join("blob"), b"\x00\x01\x02").unwrap();
    fs::write(b.path().join("blob"), b"\x00\x09\x02").unwrap();
    let fd = open_file(p(a.path(), "blob"), p(b.path(), "blob")).unwrap();
    assert!(matches!(fd, FileDiff::Binary));
}

// 5. whole-file copy (full paths, creates parent dirs).
#[test]
fn copy_whole_file() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    write(a.path(), "new.txt", "fresh\n");

    copy_file(p(a.path(), "new.txt"), p(b.path(), "sub/new.txt")).unwrap();

    assert_eq!(
        fs::read_to_string(b.path().join("sub/new.txt")).unwrap(),
        "fresh\n"
    );
}

// 6. binary sniff.
#[test]
fn binary_sniff() {
    assert!(binary::is_binary(b"abc\x00def"));
    assert!(!binary::is_binary("just text\n".as_bytes()));
    assert_eq!(binary::classify("a.txt", b"hello"), Media::Text);
    assert_eq!(binary::classify("a.png", b"\x89PNG"), Media::Image);
    assert_eq!(binary::classify("a.pdf", b"%PDF"), Media::Pdf);
    assert_eq!(binary::classify("a.bin", b"\x00\x01"), Media::Binary);
}

// 7. hex dump rows.
#[test]
fn hex_dump_rows() {
    let rows = binary::hex_dump(b"Hello", 0);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].offset, 0);
    assert_eq!(rows[0].hex, "48 65 6c 6c 6f");
    assert_eq!(rows[0].ascii, "Hello");
}

// 8. N-side readiness: 3 roots, sides.len() == 3, statuses compute.
#[test]
fn three_side_readiness() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    let c = TempDir::new().unwrap();
    write(a.path(), "f", "x\n");
    write(b.path(), "f", "x\n");
    // missing on C => Partial (present on 2 of 3)

    let s = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
            c.path().to_string_lossy().to_string(),
        ],
        vec![],
        true,
        vec![],
    );
    let f = find(&s.tree, "f").unwrap();
    assert_eq!(f.sides.len(), 3);
    assert_eq!(f.status, Status::Partial);
    assert_eq!(s.roots.len(), 3);
}

// 9. excludes prune matching dirs (and their subtrees) from the walk.
#[test]
fn excludes_prune_dirs() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    write(a.path(), "keep.txt", "x\n");
    write(a.path(), "node_modules/dep.js", "junk\n");
    write(b.path(), "keep.txt", "x\n");

    let s = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        ],
        vec!["node_modules".to_string()],
        true,
        vec![],
    );
    assert!(find(&s.tree, "keep.txt").is_some());
    assert!(find(&s.tree, "node_modules").is_none());
    assert!(find(&s.tree, "node_modules/dep.js").is_none());
}

// 10. glob excludes match file names, including files present on only one side.
#[test]
fn excludes_match_globs() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    write(a.path(), "keep.txt", "x\n");
    write(a.path(), "README.md", "only on a\n");
    write(a.path(), "docs/notes.md", "nested\n");
    write(b.path(), "keep.txt", "x\n");

    let s = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        ],
        vec!["*.md".to_string()],
        true,
        vec![],
    );
    assert!(find(&s.tree, "keep.txt").is_some());
    assert!(find(&s.tree, "README.md").is_none());
    assert!(find(&s.tree, "docs/notes.md").is_none());
}

// 11. the .gitignore toggle: ignored files are hidden when on, visible when off.
#[test]
fn gitignore_toggle() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    // `ignore` only honors .gitignore inside a real repo, so give the fixture a .git dir.
    fs::create_dir_all(a.path().join(".git")).unwrap();
    write(a.path(), ".gitignore", "secret.txt\n");
    write(a.path(), "secret.txt", "hidden\n");
    write(a.path(), "keep.txt", "x\n");
    write(b.path(), "keep.txt", "x\n");

    let roots = vec![
        a.path().to_string_lossy().to_string(),
        b.path().to_string_lossy().to_string(),
    ];

    let on = scan_session(roots.clone(), vec![], true, vec![]);
    assert!(find(&on.tree, "keep.txt").is_some());
    assert!(find(&on.tree, "secret.txt").is_none());

    let off = scan_session(roots, vec![], false, vec![]);
    assert!(find(&off.tree, "secret.txt").is_some());
}

// keep EntryKind import used even if assertions above change
#[allow(dead_code)]
fn _kind_used(_k: EntryKind) {}

// 12. .gitignore applies per side: a repo side filters, a plain-folder side does not.
#[test]
fn gitignore_is_per_side() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    // A is a repo that ignores secret.txt; B is a plain folder with the same files.
    fs::create_dir_all(a.path().join(".git")).unwrap();
    write(a.path(), ".gitignore", "secret.txt\n");
    write(a.path(), "secret.txt", "hidden\n");
    write(b.path(), ".gitignore", "secret.txt\n");
    write(b.path(), "secret.txt", "hidden\n");

    let s = scan_session(
        vec![
            a.path().to_string_lossy().to_string(),
            b.path().to_string_lossy().to_string(),
        ],
        vec![],
        true,
        vec![],
    );

    // Present only on B: A's copy was ignored, B's was not (B has no .git).
    let secret = find(&s.tree, "secret.txt").expect("B's copy should be present");
    assert_eq!(secret.status, Status::OnlyIn(1));
}

// 13. atomic writes: no temp files left behind, and a failed write spares the original.
#[test]
fn atomic_write_leaves_no_debris() {
    let d = TempDir::new().unwrap();
    write(d.path(), "f.txt", "original\n");

    write_text(p(d.path(), "f.txt"), "replaced\n".to_string()).unwrap();
    assert_eq!(fs::read_to_string(d.path().join("f.txt")).unwrap(), "replaced\n");

    // copy_file into a nested (not yet existing) dir, then over an existing file
    write(d.path(), "src.txt", "fresh\n");
    copy_file(p(d.path(), "src.txt"), p(d.path(), "sub/out.txt")).unwrap();
    copy_file(p(d.path(), "src.txt"), p(d.path(), "f.txt")).unwrap();
    assert_eq!(fs::read_to_string(d.path().join("sub/out.txt")).unwrap(), "fresh\n");
    assert_eq!(fs::read_to_string(d.path().join("f.txt")).unwrap(), "fresh\n");

    // the whole point: no .sbd-tmp* debris survives a successful write
    let leftovers: Vec<_> = fs::read_dir(d.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.contains("sbd-tmp"))
        .collect();
    assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");

    // a copy from a nonexistent source fails without touching the destination
    let err = copy_file(p(d.path(), "nope.txt"), p(d.path(), "f.txt"));
    assert!(err.is_err());
    assert_eq!(fs::read_to_string(d.path().join("f.txt")).unwrap(), "fresh\n");
}

// 14. equivalent words: files differing only by listed synonyms are Same, but only
// when the equivalences are passed, and a real difference still shows.
#[test]
fn equivalent_words_are_ignored() {
    let a = TempDir::new().unwrap();
    let b = TempDir::new().unwrap();
    write(a.path(), "cfg.yml", "name: environment-prod\n");
    write(b.path(), "cfg.yml", "name: deployment-prod\n");
    write(a.path(), "other.yml", "name: environment\nx: 1\n");
    write(b.path(), "other.yml", "name: deployment\nx: 2\n");
    // substring of a listed word must not match
    write(a.path(), "sub.yml", "environments\n");
    write(b.path(), "sub.yml", "deployments\n");
    // multi-word phrase on one side, single word on the other
    write(a.path(), "phrase.txt", "Run Stack Automation now\n");
    write(b.path(), "phrase.txt", "Run Torque now\n");
    let roots = vec![
        a.path().to_string_lossy().to_string(),
        b.path().to_string_lossy().to_string(),
    ];
    let eq = vec![
        vec!["environment".to_string(), "deployment".to_string()],
        vec!["Stack Automation".to_string(), "Torque".to_string()],
    ];

    let on = scan_session(roots.clone(), vec![], true, eq);
    assert_eq!(find(&on.tree, "cfg.yml").unwrap().status, Status::Same);
    assert_eq!(find(&on.tree, "other.yml").unwrap().status, Status::Differ);
    assert_eq!(find(&on.tree, "sub.yml").unwrap().status, Status::Differ);
    assert_eq!(find(&on.tree, "phrase.txt").unwrap().status, Status::Same);

    let off = scan_session(roots, vec![], true, vec![]);
    assert_eq!(find(&off.tree, "cfg.yml").unwrap().status, Status::Differ);
}
