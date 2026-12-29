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
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE, LocalFree, STILL_ACTIVE},
    Security::{Authorization::*, *},
    Storage::FileSystem::{
        CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL,
        GetDiskFreeSpaceExW,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Pipes::GetNamedPipeServerProcessId,
        SystemServices::{
            ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, SECURITY_DESCRIPTOR_REVISION,
        },
        Threading::{
            GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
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

/// Where the installers of the agents put their programs. This process does not
/// see a PATH that they change.
pub(super) fn agent_folders(values: &[(String, String)]) -> Vec<PathBuf> {
    [
        (HOME, r".local\bin"),
        ("LOCALAPPDATA", r"Programs\OpenAI\Codex\bin"),
    ]
    .into_iter()
    .filter_map(|(name, folder)| {
        let (_, base) = values.iter().find(|(key, _)| matches_key(key, name))?;
        Some(Path::new(base).join(folder))
    })
    .collect()
}
/// The one of Windows reads a zip. The one of Git Bash does not.
pub(super) fn tar() -> PathBuf {
    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    Path::new(&system).join(r"System32\tar.exe")
}
/// Runs an installer from the web.
pub(super) fn installer(url: &str, _: &str) -> (&'static str, Vec<String>) {
    let run = format!(
        "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; irm '{url}.ps1' | iex"
    );
    let arguments = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &run];
    ("powershell", arguments.map(String::from).into())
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

/// The user that a process runs as, given to `with`.
fn with_user_of<T>(
    process: windows_sys::Win32::Foundation::HANDLE,
    with: impl FnOnce(PSID) -> io::Result<T>,
) -> io::Result<T> {
    // SAFETY: the token buffer is aligned for TOKEN_USER and large enough for a
    // maximum-length SID. It lives until `with` returns.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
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
        with((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
}
fn with_user<T>(with: impl FnOnce(PSID) -> io::Result<T>) -> io::Result<T> {
    // SAFETY: the pseudo handle of this process needs no closing.
    with_user_of(unsafe { GetCurrentProcess() }, with)
}
/// Create the object with a protected ACL from the start. In particular a
/// connection saved in a shared directory must never inherit its readers.
fn with_user_access<T>(
    create: impl FnOnce(&SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> io::Result<T> {
    // SAFETY: the ACL buffer is aligned for ACL and large enough for one entry
    // with a maximum-length SID. The descriptor and all buffers it borrows
    // live until the synchronous creation call returns.
    with_user(|sid| unsafe {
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
    })
}
/// Whether only this user can use a file or folder. The system and the
/// administrators can use everything anyway, so they may be named as well.
pub(crate) fn only_mine(path: &Path) -> io::Result<bool> {
    if path.symlink_metadata()?.file_type().is_symlink() {
        return Ok(false);
    }
    let name = wide(path)?;
    with_user(|me| {
        // SAFETY: the descriptor that GetNamedSecurityInfoW allocates owns the
        // DACL and is freed after the last read of its entries.
        unsafe {
            let (mut dacl, mut descriptor) = (null_mut(), null_mut());
            let status = GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut descriptor,
            );
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status as i32));
            }
            // A missing DACL lets everybody in.
            let mut mine = !dacl.is_null();
            let count = if mine { (*dacl).AceCount } else { 0 };
            for index in 0..count {
                let mut ace = null_mut();
                if GetAce(dacl, index.into(), &mut ace) == 0 {
                    mine = false;
                    break;
                }
                let kind = u32::from((*ace.cast::<ACE_HEADER>()).AceType);
                if kind == ACCESS_DENIED_ACE_TYPE {
                    continue;
                }
                let sid = (&raw mut (*ace.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast();
                let known = |kind| IsWellKnownSid(sid, kind) != 0;
                if kind != ACCESS_ALLOWED_ACE_TYPE
                    || !(EqualSid(sid, me) != 0
                        || known(WinLocalSystemSid)
                        || known(WinBuiltinAdministratorsSid)
                        || known(WinCreatorOwnerSid))
                {
                    mine = false;
                    break;
                }
            }
            LocalFree(descriptor);
            Ok(mine)
        }
    })
}
/// A pipe that only this user can open, and only on this computer.
pub(crate) fn pipe(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    with_user_access(|access| {
        let access: *const SECURITY_ATTRIBUTES = access;
        // SAFETY: the attributes stay live for the call, which copies them.
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .access_inbound(false)
                .create_with_security_attributes_raw(name, access.cast_mut().cast())
        }
    })
}
/// Whether a process of this user serves the pipe. Someone else could have
/// made one of the same name before the server started.
pub(crate) fn served_by_me(pipe: &fs::File) -> bool {
    with_user(|me| {
        let mut pid = 0;
        // SAFETY: the pipe handle is live, and the process handle is owned.
        let process = unsafe {
            if GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) == 0 {
                return Ok(false);
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Ok(false);
            }
            OwnedHandle::from_raw_handle(process)
        };
        // SAFETY: both SIDs are live for the comparison.
        with_user_of(process.as_raw_handle(), |owner| unsafe {
            Ok(EqualSid(owner, me) != 0)
        })
    })
    .unwrap_or(false)
}
/// The space that this user can still use on the disk of a folder.
pub(crate) fn free_space(path: &Path) -> io::Result<u64> {
    let name = wide(path)?;
    let mut free = 0;
    // SAFETY: the name is terminated and the counter is a live u64.
    if unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut free, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(free)
}
/// Whether a process still runs.
pub(crate) fn alive(pid: u32) -> bool {
    // SAFETY: the process handle is owned and the exit code is a live u32.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return false;
        }
        let process = OwnedHandle::from_raw_handle(process);
        let mut code = 0;
        GetExitCodeProcess(process.as_raw_handle(), &mut code) != 0 && code == STILL_ACTIVE as u32
    }
}
/// The process that started this one.
pub(crate) fn parent() -> Option<u32> {
    // SAFETY: the snapshot handle is owned and the entry is initialized with
    // its size, as the API requires.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..std::mem::zeroed()
        };
        let me = std::process::id();
        let mut more = Process32FirstW(snapshot.as_raw_handle(), &mut entry) != 0;
        while more {
            if entry.th32ProcessID == me {
                return Some(entry.th32ParentProcessID);
            }
            more = Process32NextW(snapshot.as_raw_handle(), &mut entry) != 0;
        }
        None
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
pub(crate) fn secret(path: &Path) -> io::Result<fs::File> {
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
pub(crate) fn private(path: &Path) -> io::Result<()> {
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
