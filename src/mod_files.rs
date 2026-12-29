//! Asynchronous text files for mods. Writes reject a stale editor snapshot.
use herdr_shell::{HostError, HostValue};
use std::collections::{HashMap, hash_map::Entry};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{LazyLock, Mutex};

pub const LIMIT: u64 = 1024 * 1024;
static WRITES: Mutex<()> = Mutex::new(());
type ReadResult = Result<Option<String>, String>;
type PendingReads = HashMap<(Option<String>, String), Vec<async_channel::Sender<ReadResult>>>;
static READS: LazyLock<Mutex<PendingReads>> = LazyLock::new(Mutex::default);

pub fn read(path: &Path) -> ReadResult {
    let open = || {
        if !std::fs::metadata(path)?.is_file() {
            return Err(std::io::Error::other("Not a regular file"));
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // The path can be replaced with a pipe between metadata and open.
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = options.open(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::other("Not a regular file"));
        }
        Ok(file)
    };
    let file = match open() {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut text = String::new();
    file.take(LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    if text.len() as u64 > LIMIT {
        return Err("Text file exceeds 1 MiB".into());
    }
    Ok(Some(text))
}

pub(crate) fn write(path: &Path, text: &str, expected: Option<&str>) -> Result<(), String> {
    let _guard = WRITES.lock().map_err(|e| e.to_string())?;
    if text.len() as u64 > LIMIT {
        return Err("Text file exceeds 1 MiB".into());
    }
    if read(path)?.as_deref() != expected {
        return Err(
            "The file changed outside Herdr. Reload before saving; your draft is still here."
                .into(),
        );
    }
    let parent = path.parent().ok_or("File needs a parent directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    if expected.is_none() {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        return f.write_all(text.as_bytes()).map_err(|e| e.to_string());
    }
    // Resolve symlinks so replacing the file does not replace the link itself.
    let target = crate::persist::resolve_target(path).map_err(|e| e.to_string())?;
    let temp = target.with_file_name(format!(
        ".herdr-app-write-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let result = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| e.to_string())?;
        f.set_permissions(
            std::fs::metadata(&target)
                .map_err(|e| e.to_string())?
                .permissions(),
        )
        .map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        if read(&target)?.as_deref() != expected {
            return Err("The file changed while saving. Reload before saving.".into());
        }
        std::fs::rename(&temp, &target).map_err(|e| e.to_string())
    })();
    let _ = std::fs::remove_file(temp);
    result
}

/// Reads off the UI thread: the text, or null when absent.
pub fn read_with(
    on: Option<String>,
    path: String,
    read: impl FnOnce(Option<&str>, &str) -> ReadResult + Send + 'static,
) -> async_channel::Receiver<ReadResult> {
    let (tx, rx) = async_channel::bounded(1);
    let key = (on, path);
    match READS.lock().unwrap().entry(key.clone()) {
        Entry::Occupied(mut entry) => entry.get_mut().push(tx),
        Entry::Vacant(entry) => {
            entry.insert(vec![tx]);
            std::thread::spawn(move || {
                let result = read(key.0.as_deref(), &key.1);
                let waiting = READS.lock().unwrap().remove(&key).unwrap_or_default();
                for tx in waiting {
                    let _ = tx.try_send(result.clone());
                }
            });
        }
    }
    rx
}

fn write_in_namespace(path: &Path, text: &str, expected: Option<&str>, distro: Option<&str>) -> Result<(), String> {
    if let Some(guest) = distro.and_then(|d| crate::wsl::guest_path(path, d)) {
        let _guard = WRITES.lock().map_err(|e| e.to_string())?;
        if text.len() as u64 > LIMIT || expected.is_some_and(|s| s.len() as u64 > LIMIT) {
            return Err("Text file exceeds 1 MiB".into());
        }
        crate::wsl::write_text(&guest, text, expected)
    } else {
        write(path, text, expected)
    }
}

pub fn write_text(
    path: String,
    text: String,
    expected: Option<String>,
) -> impl std::future::Future<Output = Result<HostValue, HostError>> + Send {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        // Guest writes must retain POSIX permissions; do not save through UNC.
        let _ = tx.send_blocking(write_in_namespace(Path::new(&path), &text, expected.as_deref(), crate::wsl::active()));
    });
    async move {
        rx.recv()
            .await
            .map_err(|e| HostError::new(e.to_string()))?
            .map_err(HostError::new)?;
        Ok(HostValue::Null)
    }
}

/// At most this many entries from one listing: the shell paths this sits beside
/// stop at 501 too, so the panel's "more than 500" marker still triggers.
pub const LIST_LIMIT: usize = 501;

/// One local folder, read with the OS: names with whether to show them as a
/// folder. `.git` is skipped like the shell paths skip it, a link counts as
/// what it points at (one level, so a cycle is listed once and a dangling
/// link stays a file), and the listing stops at [`LIST_LIMIT`].
pub fn list_dir(path: &Path) -> Result<Vec<(String, bool)>, String> {
    let mut out = Vec::new();
    let listed = std::fs::read_dir(path).map_err(|e| format!("cannot list `{}`: {e}", path.display()))?;
    for entry in listed {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        let dir = if kind.is_symlink() {
            std::fs::metadata(entry.path()).map(|meta| meta.is_dir()).unwrap_or(false)
        } else {
            kind.is_dir()
        };
        out.push((name, dir));
        if out.len() >= LIST_LIMIT {
            break;
        }
    }
    Ok(out)
}

/// [`list_dir`] off the UI thread, the way [`write_text`] saves off it.
pub fn list_dir_async(path: String) -> impl std::future::Future<Output = Result<Vec<(String, bool)>, String>> + Send {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        let _ = tx.send_blocking(list_dir(Path::new(&path)));
    });
    async move { rx.recv().await.map_err(|e| e.to_string())? }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    #[test]
    fn guest_write_paths_preserve_linux_names_and_leave_host_files_native() {
        let host = Path::new(r"C:\Herdr\settings.json");
        let literal = Path::new(r"/home/alice/back\slash.txt");
        assert_eq!(crate::wsl::guest_path(host, "Ubuntu"), None);
        assert_eq!(crate::wsl::guest_path(literal, "Ubuntu").as_deref(), literal.to_str());
    }

    #[test]
    fn creates_updates_and_rejects_stale_text() {
        let root = crate::test_tmp().join(format!(
            "herdr-app-files-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = root.join(".brain/todo.md");
        assert_eq!(read(&path).unwrap(), None);
        write(&path, "- [ ] Task\n", None).unwrap();
        assert!(write(&path, "overwrite", None).is_err());
        write(&path, "- [x] Task\n", Some("- [ ] Task\n")).unwrap();
        assert!(write(&path, "stale", Some("- [ ] Task\n")).is_err());
        assert_eq!(read(&path).unwrap().unwrap(), "- [x] Task\n");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_fifo_is_rejected_without_waiting_for_a_writer() {
        use std::{ffi::CString, os::unix::{ffi::OsStrExt, fs::symlink}, time::Duration};
        let root = crate::test_tmp().join(format!("herdr-app-preview-fifo-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let fifo = root.join("pipe");
        let path = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        let link = root.join("preview");
        symlink(fifo, &link).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(read(&link)); });
        let result = rx.recv_timeout(Duration::from_secs(2));
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(result.unwrap().unwrap_err(), "Not a regular file");
    }

    #[test]
    fn same_file_reads_share_outstanding_work_only_on_the_same_machine() {
        let (release, blocked) = std::sync::mpsc::channel();
        let path = "duplicate-preview-test".to_string();
        let first = read_with(None, path.clone(), move |_, _| {
            blocked.recv().unwrap();
            Ok(Some("first".into()))
        });
        let second = read_with(None, path.clone(), |_, _| Ok(Some("duplicate".into())));
        let remote = read_with(Some("remote".into()), path.clone(), |_, _| Ok(Some("remote".into())));
        release.send(()).unwrap();
        assert_eq!(first.recv_blocking().unwrap().unwrap().as_deref(), Some("first"));
        assert_eq!(second.recv_blocking().unwrap().unwrap().as_deref(), Some("first"));
        assert_eq!(remote.recv_blocking().unwrap().unwrap().as_deref(), Some("remote"));
        let again = read_with(None, path, |_, _| Ok(Some("new".into())));
        assert_eq!(again.recv_blocking().unwrap().unwrap().as_deref(), Some("new"));
    }

    fn listing_root(name: &str) -> PathBuf {
        let root = crate::test_tmp().join(format!("herdr-app-list-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("folder/inner")).unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("folder/note.txt"), "note").unwrap();
        std::fs::write(root.join("中文 名.txt"), "text").unwrap();
        root
    }

    fn kind(root: &Path, name: &str) -> Option<bool> {
        list_dir(root).unwrap().into_iter().find(|(entry, _)| entry == name).map(|(_, dir)| dir)
    }

    #[test]
    fn a_local_listing_names_folders_and_files_and_skips_git() {
        let root = listing_root("plain");
        let entries = list_dir(&root).unwrap();
        assert_eq!(entries.iter().filter(|(_, dir)| *dir).count(), 2, "{entries:?}");
        assert!(entries.contains(&("folder".to_owned(), true)));
        assert!(entries.contains(&(".hidden".to_owned(), true)));
        assert_eq!(kind(&root, ".git"), None, "the app's own folder stays out of the panel");
        assert_eq!(kind(&root, "中文 名.txt"), Some(false));
        assert_eq!(kind(&root, "folder/note.txt"), None, "only one level is listed");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_missing_path_reports_the_os_error_instead_of_an_empty_list() {
        let missing = crate::test_tmp().join(format!("herdr-app-list-missing-{}", std::process::id()));
        let error = list_dir(&missing).unwrap_err();
        assert!(error.contains("cannot list") && error.contains(&missing.display().to_string()), "{error}");
    }

    #[test]
    fn listing_off_the_thread_delivers_the_same_entries() {
        let root = listing_root("async");
        let entries = list_dir(&root).unwrap();
        let listed = block_on(list_dir_async(root.to_string_lossy().into_owned())).unwrap();
        assert_eq!(listed, entries);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Drives the host-task shape to its result on this thread, as the watch
    /// tests do; there is no executor here.
    fn block_on(f: impl std::future::Future<Output = Result<Vec<(String, bool)>, String>>) -> Result<Vec<(String, bool)>, String> {
        use std::task::{Context, Poll, Wake, Waker};
        struct Unpark(std::thread::Thread);
        impl Wake for Unpark {
            fn wake(self: std::sync::Arc<Self>) {
                self.0.unpark();
            }
        }
        let waker = Waker::from(std::sync::Arc::new(Unpark(std::thread::current())));
        let mut f = std::pin::pin!(f);
        loop {
            match f.as_mut().poll(&mut Context::from_waker(&waker)) {
                Poll::Ready(v) => return v,
                Poll::Pending => std::thread::park_timeout(std::time::Duration::from_millis(10)),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_list_as_what_they_point_at_one_level_only() {
        use std::os::unix::fs::symlink;
        let root = listing_root("links");
        symlink("folder", root.join("to-folder")).unwrap();
        symlink("中文 名.txt", root.join("to-file")).unwrap();
        symlink("gone", root.join("dangling")).unwrap();
        symlink(".", root.join("folder/loop")).unwrap();
        assert_eq!(kind(&root, "to-folder"), Some(true));
        assert_eq!(kind(&root, "to-file"), Some(false));
        assert_eq!(kind(&root, "dangling"), Some(false), "a dangling link is not a folder");
        let mut folder = list_dir(&root.join("folder")).unwrap();
        folder.sort();
        assert_eq!(folder, vec![("inner".to_owned(), true), ("loop".to_owned(), true), ("note.txt".to_owned(), false)], "a cycle lists once without walking");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_listing_stops_at_the_limit_without_an_error() {
        let root = crate::test_tmp().join(format!("herdr-app-list-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for i in 0..600 {
            std::fs::write(root.join(format!("file-{i}")), "").unwrap();
        }
        let listed = list_dir(&root).unwrap();
        assert_eq!(listed.len(), LIST_LIMIT);
        std::fs::remove_dir_all(root).unwrap();
    }
}
