//! Attention sounds, as Herdr plays them: one when an agent needs you, one
//! when it finished while you weren't looking. Bundled sounds (Herdr's), or a
//! file from settings.json; played with whichever MP3-capable player exists
//! (Windows plays them itself).

use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::process::Stdio;
#[cfg(not(windows))]
use std::time::{Duration, Instant};

const DONE: &[u8] = include_bytes!("../assets/sounds/done.mp3");
const BLOCKED: &[u8] = include_bytes!("../assets/sounds/request.mp3");

/// Players that decode MP3, tried in order (never bare `aplay`: it plays MP3 bytes as noise).
#[cfg(not(windows))]
const PLAYERS: &[(&str, &[&str])] = &[
    #[cfg(target_os = "macos")]
    ("afplay", &[]),
    ("paplay", &[]),
    ("pw-play", &[]),
    ("ffplay", &["-nodisp", "-autoexit", "-loglevel", "quiet"]),
    ("mpg123", &["-q"]),
    ("mpv", &["--no-video", "--really-quiet"]),
];
#[cfg(not(windows))]
const PLAYER_LIMIT: Duration = Duration::from_secs(15);

/// `done`, `blocked`, or a file (absolute, or relative to ~/.config/herdr-app). Off the UI thread.
pub fn play(sound: &str) {
    play_with(sound, None);
}

/// Like [`play`], with an optional relative volume (0.0–1.0) for WAV files. The
/// 16-bit PCM samples are scaled in memory before Windows plays them, so the
/// system volume is untouched (a mod's hint sounds use this).
pub fn play_with(sound: &str, volume: Option<f32>) {
    if std::env::var_os("HERDR_APP_NO_SOUND").is_some() {
        return;
    }
    let sound = sound.to_owned();
    let volume = volume.map(|v| if v.is_finite() { v.clamp(0.0, 1.0) } else { 1.0 });
    let attention = matches!(sound.as_str(), "done" | "blocked");
    // Settings are local to the UI thread; resolve them before handing playback off.
    let chosen = if attention { custom(&sound) } else { Some(resolve(&sound)) };
    std::thread::spawn(move || {
        if let Some(path) = chosen {
            let wav = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("wav"));
            let played = if wav && cfg!(windows) {
                play_wav(&path, volume)
            } else {
                play_file(&path)
            };
            match played {
                Ok(()) => return,
                Err(e) => tracing::warn!("sound {}: {e}", path.display()),
            }
        }
        // A custom attention sound that can't play (moved, other OS) falls back to the bundled one.
        if attention && let Err(e) = bundled(&sound).and_then(|p| play_file(&p)) {
            tracing::warn!("sound {sound}: {e}");
        }
    });
}

fn resolve(path: &str) -> PathBuf {
    let p = PathBuf::from(path);
    if p.is_absolute() { p } else { crate::mods::app_dir().join(p) }
}

/// The file settings.json names for `done` / `blocked`, if any.
fn custom(sound: &str) -> Option<PathBuf> {
    let s = crate::settings::get();
    let path = if sound == "done" { &s.sounds.done } else { &s.sounds.blocked };
    path.as_deref().filter(|p| !p.is_empty()).map(resolve)
}

/// The bundled sound, written once to a temp file players can open.
fn bundled(sound: &str) -> Result<PathBuf, String> {
    let (name, bytes) = if sound == "done" { ("done", DONE) } else { ("blocked", BLOCKED) };
    let path = std::env::temp_dir().join(format!("herdr-app-{}-{name}.mp3", std::process::id()));
    if !path.exists() {
        std::fs::write(&path, bytes).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    }
    Ok(path)
}

/// Scales the 16-bit PCM samples of a WAV file by `volume`, leaving the header
/// (and any other chunk) intact. Returns the bytes unchanged when the file is
/// not 16-bit PCM.
#[cfg(windows)]
fn scaled_wav(bytes: &[u8], volume: f32) -> Vec<u8> {
    let mut buf = bytes.to_vec();
    if volume >= 0.999 || buf.len() < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        return buf;
    }
    let mut pos = 12usize;
    let mut bits = 0u16;
    let mut data_at = None;
    let mut data_len = 0usize;
    while pos + 8 <= buf.len() {
        let id = &buf[pos..pos + 4];
        let size = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
        let body = pos + 8;
        if id == b"fmt " && size >= 16 && body + 16 <= buf.len() {
            bits = u16::from_le_bytes([buf[body + 14], buf[body + 15]]);
        } else if id == b"data" {
            data_at = Some(body);
            data_len = size.min(buf.len().saturating_sub(body));
            break;
        }
        pos = body + size + (size & 1);
    }
    let (Some(at), true) = (data_at, bits == 16 && data_len >= 2) else {
        return buf;
    };
    let gain = volume.clamp(0.0, 1.0) as f64;
    let mut i = at;
    while i + 2 <= at + data_len {
        let s = i16::from_le_bytes([buf[i], buf[i + 1]]);
        let v = ((s as f64) * gain).round().clamp(-32768.0, 32767.0) as i16;
        let b = v.to_le_bytes();
        buf[i] = b[0];
        buf[i + 1] = b[1];
        i += 2;
    }
    buf
}

/// Windows plays a WAV directly through winmm, scaled to `volume` (the same
/// playback path the old notch helper used). `SND_SYNC` blocks this worker
/// thread, so the buffer stays alive for the whole sound and a later call
/// replaces the sound still playing, as notifications should.
#[cfg(windows)]
fn play_wav(path: &Path, volume: Option<f32>) -> Result<(), String> {
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_MEMORY, SND_NODEFAULT, SND_SYNC};
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let buf = scaled_wav(&bytes, volume.unwrap_or(1.0));
    let ok = unsafe {
        PlaySoundW(buf.as_ptr() as *const u16, std::ptr::null_mut(), SND_MEMORY | SND_SYNC | SND_NODEFAULT)
    };
    if ok == 0 { Err("PlaySoundW failed".into()) } else { Ok(()) }
}

/// Windows plays MP3 itself (MCI): no player to find.
#[cfg(windows)]
fn play_file(path: &Path) -> Result<(), String> {
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows_sys::Win32::Media::Multimedia::mciSendStringW;
    static NEXT: AtomicU32 = AtomicU32::new(0);
    // Its own alias, so two sounds can overlap.
    let alias = format!("herdr{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let mci = |cmd: String| {
        let wide: Vec<u16> = cmd.encode_utf16().chain([0]).collect();
        match unsafe { mciSendStringW(wide.as_ptr(), std::ptr::null_mut(), 0, std::ptr::null_mut()) } {
            0 => Ok(()),
            code => Err(format!("MCI error {code}")),
        }
    };
    mci(format!("open \"{}\" type mpegvideo alias {alias}", path.display()))?;
    let played = mci(format!("play {alias} wait"));
    let _ = mci(format!("close {alias}"));
    played
}

#[cfg(not(windows))]
fn play_wav(path: &Path, _volume: Option<f32>) -> Result<(), String> {
    play_file(path)
}

#[cfg(not(windows))]
fn play_file(path: &Path) -> Result<(), String> {
    let mut errors = Vec::new();
    for (program, args) in PLAYERS {
        match run(program, args, path) {
            Ok(()) => return Ok(()),
            Err(e) => errors.push(format!("{program}: {e}")),
        }
    }
    Err(format!("no MP3 player worked ({})", errors.join("; ")))
}

#[cfg(not(windows))]
fn run(program: &str, args: &[&str], path: &Path) -> Result<(), String> {
    let mut child = crate::spawn::command(program)
        .args(args)
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("exited with {status}")),
            Ok(None) if start.elapsed() > PLAYER_LIMIT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("took too long".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => return Err(e.to_string()),
        }
    }
}
