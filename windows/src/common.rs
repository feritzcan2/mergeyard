//! What the app and its installer share: where things are, the registry of
//! the user, and the pipe that the one running app listens on.
#![allow(dead_code)]
use std::{
    env,
    ffi::OsStr,
    fs, io,
    os::windows::{ffi::OsStrExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{ERROR_SUCCESS, GetLastError},
    System::{
        Pipes::WaitNamedPipeW,
        Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ,
            RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegCloseKey, RegCreateKeyExW,
            RegDeleteKeyValueW, RegDeleteTreeW, RegGetValueW, RegSetValueExW,
        },
    },
    UI::WindowsAndMessaging::{
        HWND_BROADCAST, MB_ICONERROR, MB_ICONINFORMATION, MB_OK, MB_OKCANCEL, MessageBoxW,
        SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    },
};

pub const APP: &str = "mergeyard-app.exe";
pub const ENGINE: &str = "mergeyard.exe";
/// Runs jobs in containers.
pub const LINUX: &str = "mergeyard-linux-x86_64";
pub const NO_WINDOW: u32 = 0x0800_0000;
pub const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MergeYard";
pub const BUILD: &str = match option_env!("MERGEYARD_BUILD") {
    Some(build) => build,
    None => env!("CARGO_PKG_VERSION"),
};

/// The engine's data, as the engine finds it.
pub fn data_home() -> PathBuf {
    env::var_os("MERGEYARD_HOME").map_or_else(|| local_data().join("MergeYard"), PathBuf::from)
}
fn local_data() -> PathBuf {
    env::var_os("LOCALAPPDATA").map_or_else(env::temp_dir, PathBuf::from)
}
/// Where the installer puts the programs. Installing needs no administrator.
pub fn install_dir() -> PathBuf {
    env::var_os("MERGEYARD_INSTALL")
        .map_or_else(|| local_data().join(r"Programs\MergeYard"), PathBuf::from)
}
pub fn shortcut() -> PathBuf {
    let roaming = env::var_os("APPDATA").map_or_else(local_data, PathBuf::from);
    roaming.join(r"Microsoft\Windows\Start Menu\Programs\MergeYard.lnk")
}
/// The pipe of the engine, named after the data folder like the engine does.
pub fn engine_pipe(name: &str) -> String {
    let home = data_home().to_string_lossy().replace('\\', "/");
    format!(r"\\.\pipe\mergeyard{home}/{name}")
}
/// The pipe of the app that runs for this data folder.
pub fn app_pipe() -> String {
    let home = data_home().to_string_lossy().replace('\\', "/");
    format!(r"\\.\pipe\mergeyard-app{home}")
}
/// Whether a server answers on a pipe, without taking one of its answers.
pub fn pipe_exists(name: &str) -> bool {
    let name = wide(OsStr::new(name));
    // SAFETY: the name is terminated.
    unsafe { WaitNamedPipeW(name.as_ptr(), 1) != 0 || GetLastError() == 121 }
}
/// Hands a word to the app that already runs. False if none does.
pub fn tell_app(word: &str) -> bool {
    use std::io::Write;
    for _ in 0..20 {
        match fs::OpenOptions::new().write(true).open(app_pipe()) {
            Ok(mut pipe) => return pipe.write_all(format!("{word}\n").as_bytes()).is_ok(),
            // All instances are busy for a moment.
            Err(e) if e.raw_os_error() == Some(231) => {
                std::thread::sleep(std::time::Duration::from_millis(100))
            }
            Err(_) => return false,
        }
    }
    false
}

pub fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(Some(0)).collect()
}

pub fn get_value(key: &str, name: &str) -> Option<String> {
    let (key, name) = (wide(key.as_ref()), wide(name.as_ref()));
    let mut buffer = vec![0u16; 32 * 1024];
    let mut size = (buffer.len() * 2) as u32;
    // SAFETY: the names are terminated and the buffer has `size` bytes.
    let done = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND,
            null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if done != ERROR_SUCCESS {
        return None;
    }
    let len = (size as usize / 2).saturating_sub(1);
    Some(String::from_utf16_lossy(&buffer[..len]))
}
fn set(key: &str, name: &str, value: &str, kind: u32) -> io::Result<()> {
    let (subkey, name) = (wide(key.as_ref()), wide(name.as_ref()));
    let data = wide(value.as_ref());
    let mut handle: HKEY = null_mut();
    // SAFETY: all strings are terminated, and the handle is closed below.
    unsafe {
        let made = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            null(),
            &mut handle,
            null_mut(),
        );
        if made != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(made as i32));
        }
        let set = RegSetValueExW(
            handle,
            name.as_ptr(),
            0,
            kind,
            data.as_ptr().cast(),
            (data.len() * 2) as u32,
        );
        RegCloseKey(handle);
        if set != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(set as i32));
        }
    }
    Ok(())
}
pub fn set_value(key: &str, name: &str, value: &str) -> io::Result<()> {
    set(key, name, value, REG_SZ)
}
pub fn delete_value(key: &str, name: &str) {
    let (key, name) = (wide(key.as_ref()), wide(name.as_ref()));
    // SAFETY: both names are terminated.
    unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
}
pub fn delete_key(key: &str) {
    let key = wide(key.as_ref());
    // SAFETY: the name is terminated.
    unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, key.as_ptr()) };
}

/// The command that starts the app when the user signs in.
pub fn sign_in_command(app: &Path) -> String {
    format!("\"{}\" --background", app.display())
}
pub fn starts_at_sign_in() -> bool {
    get_value(RUN, "MergeYard").is_some()
}
pub fn start_at_sign_in(app: &Path, on: bool) -> io::Result<()> {
    if on {
        set_value(RUN, "MergeYard", &sign_in_command(app))
    } else {
        delete_value(RUN, "MergeYard");
        Ok(())
    }
}

/// Adds or removes a folder in the user's PATH, so that `mergeyard` works in
/// a new terminal.
pub fn user_path(folder: &Path, add: bool) -> io::Result<()> {
    let folder = folder.to_string_lossy().into_owned();
    let old = get_value("Environment", "Path").unwrap_or_default();
    let mut parts: Vec<&str> = old
        .split(';')
        .filter(|part| !part.is_empty() && !part.eq_ignore_ascii_case(&folder))
        .collect();
    if add {
        parts.push(&folder);
    }
    let new = parts.join(";");
    if new == old {
        return Ok(());
    }
    set("Environment", "Path", &new, REG_EXPAND_SZ)?;
    let what = wide("Environment".as_ref());
    // SAFETY: the text is terminated, and a hung window does not block this.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            what.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            2000,
            null_mut(),
        )
    };
    Ok(())
}

/// A shortcut in the Start menu. Windows makes them with COM, which the
/// shell of PowerShell reaches most simply.
pub fn make_shortcut(app: &Path) -> io::Result<()> {
    let link = shortcut();
    if let Some(folder) = link.parent() {
        fs::create_dir_all(folder)?;
    }
    let script = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:MY_LINK); \
        $s.TargetPath = $env:MY_APP; $s.WorkingDirectory = $env:MY_DIR; \
        $s.Description = 'MergeYard'; $s.Save()";
    let done = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("MY_LINK", &link)
        .env("MY_APP", app)
        .env("MY_DIR", app.parent().unwrap_or(app))
        .creation_flags(NO_WINDOW)
        .status()?;
    if done.success() {
        Ok(())
    } else {
        Err(io::Error::other(
            "Cannot create the shortcut in the Start menu.",
        ))
    }
}

pub fn message(text: &str, error: bool) {
    let (text, title) = (wide(text.as_ref()), wide("MergeYard".as_ref()));
    let icon = if error {
        MB_ICONERROR
    } else {
        MB_ICONINFORMATION
    };
    // SAFETY: both texts are terminated.
    unsafe { MessageBoxW(null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | icon) };
}
pub fn confirm(text: &str) -> bool {
    let (text, title) = (wide(text.as_ref()), wide("MergeYard".as_ref()));
    // SAFETY: both texts are terminated.
    unsafe { MessageBoxW(null_mut(), text.as_ptr(), title.as_ptr(), MB_OKCANCEL) == 1 }
}

/// Puts new programs in place of the installed ones. Windows renames a program
/// that runs, but does not overwrite it. Either all files change or none.
pub fn replace(folder: &Path, from: &Path, names: &[&str]) -> io::Result<()> {
    let mut done: Vec<&str> = Vec::new();
    let result = (|| {
        for name in names {
            let next = folder.join(format!("{name}.new"));
            let old = folder.join(format!("{name}.old"));
            let _ = fs::remove_file(&next);
            fs::copy(from.join(name), &next)?;
            if old.exists() && fs::remove_file(&old).is_err() {
                let id = std::process::id();
                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_nanos());
                fs::rename(&old, folder.join(format!("{name}.{id}-{stamp}.old")))?;
            }
            if folder.join(name).exists() {
                fs::rename(folder.join(name), &old)?;
            }
            done.push(name);
            fs::rename(&next, folder.join(name))?;
        }
        Ok(())
    })();
    if result.is_err() {
        for name in done {
            let old = folder.join(format!("{name}.old"));
            if old.exists() {
                let _ = fs::rename(old, folder.join(name));
            }
        }
    }
    result
}
/// Earlier programs that were replaced while they ran.
pub fn remove_old(folder: &Path) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.path().extension().is_some_and(|e| e == "old") {
            let _ = fs::remove_file(entry.path());
        }
    }
}
