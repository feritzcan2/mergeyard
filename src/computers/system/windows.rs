//! Native tools of the user running the foreground connection.
pub(super) use std::os::windows::fs::symlink_dir as symlink;
use std::{
    env, fs, io,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE},
    Security::*,
    Storage::FileSystem::{
        CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL,
    },
    System::{
        SystemServices::SECURITY_DESCRIPTOR_REVISION,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};
pub(super) const BASH: &str = "Git Bash (Git for Windows)";
pub(super) const HOME: &str = "USERPROFILE";
pub(super) const DEFAULT_PATH: &str = "";

pub(super) fn matches_key(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}
pub(super) fn name() -> String {
    env::var("COMPUTERNAME").unwrap_or_else(|_| "Computer".into())
}
pub(super) fn on_stop() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close, ctrl_logoff, ctrl_shutdown};
    let (mut c, mut brk, mut close, mut logoff, mut shutdown) = (
        ctrl_c()?,
        ctrl_break()?,
        ctrl_close()?,
        ctrl_logoff()?,
        ctrl_shutdown()?,
    );
    Ok(async move {
        tokio::select! {
            _ = c.recv() => (),
            _ = brk.recv() => (),
            _ = close.recv() => (),
            _ = logoff.recv() => (),
            _ = shutdown.recv() => (),
        }
    })
}
pub(super) async fn shell_values() -> Option<Vec<(String, String)>> {
    let mut values = env::vars().collect();
    super::local::keep_out(&mut values);
    Some(values)
}
pub(super) fn find(values: &[(String, String)], program: &str) -> Option<PathBuf> {
    let path = super::local::search(values);
    // System32/bash.exe starts WSL. Only use the shell shipped with Git.
    if program == "bash" {
        let git = find(values, "git")?;
        return git
            .ancestors()
            .skip(1)
            .take(3)
            .map(|dir| dir.join("bin/bash.exe"))
            .find(|file| file.is_file());
    }
    let extensions = values
        .iter()
        .find(|(k, _)| matches_key(k, "PATHEXT"))
        .map_or(".EXE;.CMD;.BAT", |(_, v)| v.as_str());
    for dir in env::split_paths(path).filter(|dir| !dir.as_os_str().is_empty()) {
        for ext in extensions.split(';') {
            if !ext.eq_ignore_ascii_case(".exe")
                && !(matches!(program, "codex" | "claude")
                    && (ext.eq_ignore_ascii_case(".cmd") || ext.eq_ignore_ascii_case(".bat")))
            {
                continue;
            }
            let candidate = dir.join(format!("{program}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn canonical(path: &Path) -> io::Result<PathBuf> {
    let path = path.canonicalize()?;
    // Git Bash and agent conversation names use ordinary drive paths.
    if let Some(text) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\"))
        && text.as_bytes().get(1) == Some(&b':')
    {
        return Ok(text.into());
    }
    Ok(path)
}
/// Windows starts no program in a folder whose name is longer than this, even
/// where long paths are enabled.
const MAX_WORKING_FOLDER: usize = 258;
pub(super) fn working_folder(path: &Path) -> Result<(), String> {
    if path.as_os_str().encode_wide().count() <= MAX_WORKING_FOLDER {
        return Ok(());
    }
    Err(format!(
        "The job folder {} is too long for Windows. Set MERGEYARD_WORK to a shorter folder.",
        path.display()
    ))
}
pub(super) fn shell_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    if text.as_bytes().get(1) == Some(&b':') && text.as_bytes()[0].is_ascii_alphabetic() {
        format!("/{}{}", text[..1].to_ascii_lowercase(), &text[2..])
    } else {
        text.to_owned()
    }
}

/// Create the object with a protected ACL from the start. In particular a
/// connection saved in a shared directory must never inherit its readers.
fn with_user_access<T>(
    create: impl FnOnce(&SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> io::Result<T> {
    // SAFETY: token and ACL buffers are aligned for TOKEN_USER and ACL and
    // large enough for a maximum-length SID. The descriptor and all buffers
    // it borrows live until the synchronous creation call returns.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut user = [0usize; 32];
        let mut used = 0;
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut used,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut storage = [0u32; 32];
        let acl = storage.as_mut_ptr().cast::<ACL>();
        let mut descriptor = SECURITY_DESCRIPTOR::default();
        let sd = (&raw mut descriptor).cast();
        if InitializeAcl(acl, size_of_val(&storage) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAceEx(
                acl,
                ACL_REVISION,
                CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
                FILE_ALL_ACCESS,
                sid,
            ) == 0
            || InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION) == 0
            || SetSecurityDescriptorDacl(sd, 1, acl, 0) == 0
            || SetSecurityDescriptorControl(sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED) == 0
        {
            return Err(io::Error::last_os_error());
        }
        create(&SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        })
    }
}
/// Without the verbatim prefix, which the standard library adds by itself,
/// these calls stop at MAX_PATH even where long paths are enabled.
fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let full: Vec<u16> = std::path::absolute(path)?
        .as_os_str()
        .encode_wide()
        .collect();
    let starts = |text: &str| full.starts_with(&text.encode_utf16().collect::<Vec<_>>());
    // \\server\share becomes \\?\UNC\server\share.
    let (prefix, skip) = if starts(r"\\?\") || starts(r"\\.\") {
        ("", 0)
    } else if starts(r"\\") {
        (r"\\?\UNC", 1)
    } else {
        (r"\\?\", 0)
    };
    Ok(prefix
        .encode_utf16()
        .chain(full.into_iter().skip(skip))
        .chain([0])
        .collect())
}
pub(super) fn secret(path: &Path) -> io::Result<fs::File> {
    let path = wide(path)?;
    with_user_access(|access| {
        // SAFETY: the terminated name and descriptor stay live for the call.
        unsafe {
            let file = CreateFileW(
                path.as_ptr(),
                GENERIC_WRITE,
                0,
                access,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            );
            if file == INVALID_HANDLE_VALUE {
                Err(io::Error::last_os_error())
            } else {
                Ok(fs::File::from_raw_handle(file))
            }
        }
    })
}
pub(super) fn private(path: &Path) -> io::Result<()> {
    if path.as_os_str().is_empty() || path.is_dir() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        private(parent)?;
    }
    let name = wide(path)?;
    with_user_access(|access| {
        // SAFETY: both inputs are live for the duration of CreateDirectoryW.
        if unsafe { CreateDirectoryW(name.as_ptr(), access) } != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::AlreadyExists && path.is_dir() {
            Ok(())
        } else {
            Err(error)
        }
    })
}
pub(super) fn writable(_: &Path) {
    // remove_dir_all handles read-only files. Open handles need a retry.
}

/// A native executable on PATH also works from PowerShell and cmd.
pub(super) fn install_gh(bin: &Path, gh: &Path, _: &str) -> io::Result<()> {
    let exe = env::current_exe()?;
    let wrapper = bin.join("gh.exe");
    fs::write(bin.join("gh.path"), gh.to_string_lossy().as_bytes())?;
    fs::hard_link(&exe, &wrapper).or_else(|_| fs::copy(exe, wrapper).map(drop))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_git_bash_is_a_command_shell() {
        let root = env::temp_dir().join(format!("MergeYard ü {}", uuid::Uuid::new_v4()));
        let shim = root.join("System32");
        let git = root.join("Git/cmd");
        let bash = root.join("Git/bin/bash.exe");
        for folder in [&shim, &git, bash.parent().unwrap()] {
            private(folder).unwrap();
        }
        fs::write(shim.join("bash.exe"), []).unwrap();
        fs::write(git.join("git.exe"), []).unwrap();
        fs::write(shim.join("codex.cmd"), []).unwrap();
        let path = env::join_paths([&shim, &git])
            .unwrap()
            .into_string()
            .unwrap();
        let mut values = vec![
            ("Path".into(), path),
            ("PathExt".into(), ".EXE;.CMD".into()),
            ("MergeYard_Connection".into(), "hidden".into()),
            ("MySetting".into(), "keep".into()),
        ];
        super::super::local::keep_out(&mut values);
        assert_eq!(values.len(), 3);
        assert_eq!(values.last().unwrap().1, "keep");
        assert_eq!(find(&values, "bash"), None);
        assert_eq!(find(&values, "codex"), Some(shim.join("codex.CMD")));
        fs::write(&bash, []).unwrap();
        assert_eq!(find(&values, "bash"), Some(bash));
        assert_eq!(shell_path(Path::new(r"C:\My Work\ü")), "/c/My Work/ü");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn private_files_can_be_deeper_than_programs_can_start() {
        let root = env::temp_dir().join(format!("MergeYard ü {}", uuid::Uuid::new_v4()));
        let deep = (0..12).fold(root.clone(), |dir, _| dir.join("folder ü 0123456789"));
        private(&deep).unwrap();
        secret(&deep.join("secret.json")).unwrap();
        assert!(deep.join("secret.json").is_file());
        assert!(
            working_folder(&deep)
                .unwrap_err()
                .contains("MERGEYARD_WORK")
        );
        let fits = format!(r"C:\{}", "ü".repeat(MAX_WORKING_FOLDER - 3));
        assert_eq!(working_folder(Path::new(&fits)), Ok(()));
        assert!(working_folder(Path::new(&format!("{fits}a"))).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
