use crate::error::{AppError, AppResult};
use crate::git_cli;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Serialize;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

/// Cap on the source image we'll read off disk. This is intentionally
/// generous (25 MB) because the frontend downscales the result on a
/// `<canvas>` before persisting — a phone photo or 4K Firefox logo PNG
/// is fine here. The real guard against bloating `config.json` lives in
/// `set_workspace_logo`, which caps the post-downscale payload.
const MAX_IMAGE_BYTES: u64 = 25 * 1_048_576;

// Tauri 2's JS API does NOT expose `openDevtools` / `closeDevtools` on
// WebviewWindow — those methods exist only on the Rust side, gated by
// `cfg(any(debug_assertions, feature = "devtools"))`. We always enable
// the `devtools` feature on the tauri crate in Cargo.toml, so the
// methods compile in for both debug and release builds.
#[tauri::command]
pub fn toggle_devtools(window: tauri::WebviewWindow) -> AppResult<bool> {
    if window.is_devtools_open() {
        window.close_devtools();
        Ok(false)
    } else {
        window.open_devtools();
        Ok(true)
    }
}

#[tauri::command]
pub fn is_devtools_open(window: tauri::WebviewWindow) -> AppResult<bool> {
    Ok(window.is_devtools_open())
}

fn mime_for(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub fn read_image_as_data_url(path: PathBuf) -> AppResult<String> {
    let meta = std::fs::metadata(&path)?;
    if !meta.is_file() {
        return Err(AppError::InvalidPath(format!(
            "not a file: {}",
            path.display()
        )));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(AppError::InvalidPath(format!(
            "image is {} bytes — pick something under {} bytes",
            meta.len(),
            MAX_IMAGE_BYTES
        )));
    }
    let mime = mime_for(&path);
    if !mime.starts_with("image/") {
        return Err(AppError::InvalidPath(format!(
            "unsupported image type for {}",
            path.display()
        )));
    }
    let bytes = std::fs::read(&path)?;
    Ok(format!("data:{};base64,{}", mime, B64.encode(bytes)))
}

/// The most `read_text_blob_at` serves, whatever the caller asks for.
const MAX_TEXT_BLOB_BYTES: u64 = 1_048_576;

#[derive(Debug, Serialize)]
pub struct TextBlob {
    /// `None` for the working tree, which has no stable address.
    pub oid: Option<String>,
    /// `None` when `too_big`. Decoded lossily, the same way the diff is.
    pub text: Option<String>,
    pub too_big: bool,
}

/// `:0` means the index; anything else is a revision.
fn blob_oid(repo_path: &Path, spec: &str, file: &str) -> Option<String> {
    // Goes to git as an argument, so it must not be able to look like a flag.
    if spec.starts_with('-') || spec == "WORK" {
        return None;
    }
    let target = if spec == ":0" {
        format!(":0:{file}")
    } else {
        format!("{spec}:{file}")
    };
    let out = git_cli::git_in(repo_path)
        .args(["rev-parse", "--verify", "--quiet", &target])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!oid.is_empty()).then_some(oid)
}

fn cat_file(repo_path: &Path, mode: &str, oid: &str) -> Option<Vec<u8>> {
    let out = git_cli::git_in(repo_path)
        .args(["cat-file", mode, oid])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    out.status.success().then_some(out.stdout)
}

fn read_committed_text(repo_path: &Path, spec: &str, file: &str, max: u64) -> Option<TextBlob> {
    let oid = blob_oid(repo_path, spec, file)?;
    // A directory resolves as a tree and a submodule as a commit.
    if cat_file(repo_path, "-t", &oid)?.trim_ascii() != b"blob" {
        return None;
    }
    let size = cat_file(repo_path, "-s", &oid)?;
    let size: u64 = String::from_utf8_lossy(&size).trim().parse().ok()?;
    if size > max {
        return Some(TextBlob { oid: Some(oid), text: None, too_big: true });
    }
    let bytes = cat_file(repo_path, "blob", &oid)?;
    Some(TextBlob {
        oid: Some(oid),
        text: Some(String::from_utf8_lossy(&bytes).into_owned()),
        too_big: false,
    })
}

/// A regular file strictly inside the repository, or nothing. `file` comes from
/// diff output, which a repository controls, and a symlink's diff content is its
/// target rather than what it points at.
fn contained_work_file(repo_path: &Path, file: &str) -> Option<(PathBuf, std::fs::Metadata)> {
    let relative = Path::new(file);
    if !relative.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let full = repo_path.join(relative);
    let meta = std::fs::symlink_metadata(&full).ok()?;
    if !meta.is_file() {
        return None;
    }
    if !full.canonicalize().ok()?.starts_with(repo_path.canonicalize().ok()?) {
        return None;
    }
    Some((full, meta))
}

fn read_work_text(repo_path: &Path, file: &str, max: u64) -> Option<TextBlob> {
    let (full, meta) = contained_work_file(repo_path, file)?;
    let too_big = TextBlob { oid: None, text: None, too_big: true };
    if meta.len() > max {
        return Some(too_big);
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&full).ok()?.take(max + 1).read_to_end(&mut bytes).ok()?;
    // It can grow between the stat and the read.
    if bytes.len() as u64 > max {
        return Some(too_big);
    }
    Some(TextBlob {
        oid: None,
        text: Some(String::from_utf8_lossy(&bytes).into_owned()),
        too_big: false,
    })
}

/// The blob a spec names right now, so the token cache can be checked without
/// reading the file. `HEAD` and `:0` move; the OID doesn't.
#[tauri::command(async)]
pub fn resolve_blob_oid(repo_path: PathBuf, spec: String, file: String) -> Option<String> {
    blob_oid(&repo_path, &spec, &file)
}

/// A file's complete text for the highlighter. `spec` is `WORK`, `:0` or a
/// revision. `None` when that side has no such file, a normal state the caller
/// falls back from; the raw blob, with no filters or textconv, because the diff's
/// per-line guard is what decides whether it can be trusted.
#[tauri::command(async)]
pub fn read_text_blob_at(
    repo_path: PathBuf,
    spec: String,
    file: String,
    max_bytes: u64,
) -> Option<TextBlob> {
    let max = max_bytes.min(MAX_TEXT_BLOB_BYTES);
    if spec == "WORK" {
        read_work_text(&repo_path, &file, max)
    } else {
        read_committed_text(&repo_path, &spec, &file, max)
    }
}

/// Fetch the bytes of an image blob at a specific version inside `repo_path`
/// and return them as a `data:image/<ext>;base64,...` URL. Used by `DiffView`
/// to render image diffs inline instead of the generic "Binary file" stub.
///
/// `spec`:
/// - `"WORK"` — read the file from the working tree.
/// - `"INDEX"` — `git show :0:<file>` (the staged blob).
/// - `"<sha>"` — `git show <sha>:<file>` (or any other revspec git accepts,
///    e.g. `<sha>^` for "the parent of this commit", which is what the UI
///    passes when showing the pre-image of a deleted file).
///
/// Returns `Ok(None)` when the blob doesn't exist at that revision (the file
/// was added later, deleted earlier, etc.) so the UI can fall back to its
/// "no preview" state instead of surfacing a scary error.
#[tauri::command]
pub fn read_image_blob_at(
    repo_path: PathBuf,
    spec: String,
    file: String,
) -> AppResult<Option<String>> {
    let mime = mime_for(Path::new(&file));
    if !mime.starts_with("image/") {
        // Caller should only invoke us for image extensions; refuse anything
        // else so we can't accidentally splat arbitrary binary blobs into a
        // data URL the UI will then try to render as an image.
        return Err(AppError::InvalidPath(format!(
            "unsupported image type for {}",
            file
        )));
    }

    let bytes: Vec<u8> = if spec == "WORK" {
        // Missing on disk is a normal "no preview" state for the new side of a
        // delete or the old side of an add, and a path outside the repository or
        // a symlink gets the same answer rather than being read.
        let Some((full, m)) = contained_work_file(&repo_path, &file) else {
            return Ok(None);
        };
        if m.len() > MAX_IMAGE_BYTES {
            return Err(AppError::InvalidPath(format!(
                "image is {} bytes — over the {} byte preview cap",
                m.len(),
                MAX_IMAGE_BYTES
            )));
        }
        std::fs::read(&full)?
    } else {
        // `git show <spec>:<file>` writes the raw blob to stdout.
        // Stderr typically carries the "fatal: path '...' exists on disk
        // but not in '<spec>'" message which we treat as "no preview".
        // Goes to git as an argument, so it must not be able to look like a flag.
        if spec.starts_with('-') {
            return Ok(None);
        }
        let target = if spec == "INDEX" {
            format!(":0:{}", file)
        } else {
            format!("{}:{}", spec, file)
        };
        let out = git_cli::git_in(&repo_path)
            .args(["show", &target])
            .stdin(Stdio::null())
            .output()?;
        if !out.status.success() {
            return Ok(None);
        }
        if out.stdout.len() as u64 > MAX_IMAGE_BYTES {
            return Err(AppError::InvalidPath(format!(
                "image at {} is {} bytes — over the {} byte preview cap",
                target,
                out.stdout.len(),
                MAX_IMAGE_BYTES
            )));
        }
        out.stdout
    };

    Ok(Some(format!("data:{};base64,{}", mime, B64.encode(bytes))))
}

#[cfg(test)]
mod text_blob_tests {
    use super::*;

    fn git(repo: &Path, args: &[&str]) {
        let out = git_cli::git_in(repo).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Removed on drop, so a failed assertion doesn't leave a repository behind.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("gitsktop-blob-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn repo() -> TempDir {
        let dir = TempDir::new();
        let p = dir.path();
        git(p, &["init", "-q"]);
        git(p, &["config", "user.name", "t"]);
        git(p, &["config", "user.email", "t@t"]);
        std::fs::write(p.join("a.rs"), "// one\n").unwrap();
        std::fs::create_dir(p.join("dir")).unwrap();
        std::fs::write(p.join("dir/b.rs"), "x").unwrap();
        git(p, &["add", "."]);
        git(p, &["commit", "-qm", "c"]);
        dir
    }

    fn read(repo: &Path, spec: &str, file: &str, max: u64) -> Option<TextBlob> {
        read_text_blob_at(repo.to_path_buf(), spec.into(), file.into(), max)
    }

    #[test]
    fn revision_and_index_give_text_and_the_oid_they_read() {
        let dir = repo();
        let p = dir.path();
        std::fs::write(p.join("a.rs"), "// two\n").unwrap();
        git(p, &["add", "a.rs"]);
        let head = read(p, "HEAD", "a.rs", 1024).unwrap();
        let index = read(p, ":0", "a.rs", 1024).unwrap();
        assert_eq!(head.text.as_deref(), Some("// one\n"));
        assert_eq!(index.text.as_deref(), Some("// two\n"));
        assert_ne!(head.oid, index.oid);
        assert_eq!(
            resolve_blob_oid(p.to_path_buf(), ":0".into(), "a.rs".into()),
            index.oid
        );
    }

    #[test]
    fn work_has_no_oid() {
        let dir = repo();
        let blob = read(dir.path(), "WORK", "a.rs", 1024).unwrap();
        assert_eq!(blob.text.as_deref(), Some("// one\n"));
        assert_eq!(blob.oid, None);
    }

    #[test]
    fn a_missing_side_is_none() {
        let dir = repo();
        let p = dir.path();
        assert!(read(p, "HEAD", "nope.rs", 1024).is_none());
        assert!(read(p, ":0", "nope.rs", 1024).is_none());
        assert!(read(p, "WORK", "nope.rs", 1024).is_none());
        // A root commit's old side.
        assert!(read(p, "HEAD^", "a.rs", 1024).is_none());
        // A directory is a tree, not text.
        assert!(read(p, "HEAD", "dir", 1024).is_none());
        assert!(read(p, "WORK", "dir", 1024).is_none());
    }

    #[test]
    fn the_cap_applies_to_every_source_and_cannot_be_raised() {
        let dir = repo();
        let p = dir.path();
        for spec in ["HEAD", ":0", "WORK"] {
            let blob = read(p, spec, "a.rs", 3).unwrap();
            assert!(blob.too_big, "{spec}");
            assert!(blob.text.is_none(), "{spec}");
        }
        std::fs::write(p.join("big.txt"), vec![b'x'; MAX_TEXT_BLOB_BYTES as usize + 1]).unwrap();
        assert!(read(p, "WORK", "big.txt", u64::MAX).unwrap().too_big);
        git(p, &["add", "big.txt"]);
        let staged = read(p, ":0", "big.txt", u64::MAX).unwrap();
        assert!(staged.too_big);
        assert!(staged.oid.is_some());
    }

    #[test]
    fn exactly_at_the_cap_is_served() {
        let dir = repo();
        let p = dir.path();
        assert_eq!(read(p, "WORK", "a.rs", 7).unwrap().text.as_deref(), Some("// one\n"));
        assert_eq!(read(p, "HEAD", "a.rs", 7).unwrap().text.as_deref(), Some("// one\n"));
    }

    #[test]
    fn work_stays_inside_the_repository() {
        let dir = repo();
        let p = dir.path();
        let outside = TempDir::new();
        std::fs::write(outside.path().join("secret"), "s").unwrap();
        assert!(read(p, "WORK", "../secret", 1024).is_none());
        assert!(read(p, "WORK", outside.path().join("secret").to_str().unwrap(), 1024).is_none());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path().join("secret"), p.join("link")).unwrap();
            std::os::unix::fs::symlink(outside.path(), p.join("linkdir")).unwrap();
            assert!(read(p, "WORK", "link", 1024).is_none());
            assert!(read(p, "WORK", "linkdir/secret", 1024).is_none());
        }
    }

    /// The three states a staged-and-modified image has, each at its own spec.
    /// The bytes needn't decode: the extension is all this command checks.
    #[test]
    fn image_specs_read_committed_staged_and_on_disk_apart() {
        let dir = repo();
        let p = dir.path();
        let image = |spec: &str| {
            read_image_blob_at(p.to_path_buf(), spec.into(), "i.png".into())
                .unwrap()
                .map(|url| url.split_once(',').unwrap().1.to_owned())
                .map(|b64| String::from_utf8(B64.decode(b64).unwrap()).unwrap())
        };
        std::fs::write(p.join("i.png"), "A").unwrap();
        git(p, &["add", "i.png"]);
        git(p, &["commit", "-qm", "a"]);
        std::fs::write(p.join("i.png"), "B").unwrap();
        git(p, &["add", "i.png"]);
        std::fs::write(p.join("i.png"), "C").unwrap();

        assert_eq!(image("HEAD").as_deref(), Some("A"));
        assert_eq!(image("INDEX").as_deref(), Some("B"));
        assert_eq!(image("WORK").as_deref(), Some("C"));
        assert_eq!(image("--output=x"), None);
    }

    #[test]
    fn a_spec_cannot_be_a_flag() {
        let dir = repo();
        assert!(read(dir.path(), "--all", "a.rs", 1024).is_none());
        assert!(resolve_blob_oid(dir.path().to_path_buf(), "--all".into(), "a.rs".into()).is_none());
    }
}
