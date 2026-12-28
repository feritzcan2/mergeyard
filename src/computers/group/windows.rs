//! A Job Object follows the process tree even when a command outlives its agent.
//! Its only limit is lifetime. The last handle belongs to this process.
use std::{
    collections::BTreeMap,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null,
    sync::Mutex,
};
use tokio::process::{Child, Command};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
        Threading::{
            CREATE_SUSPENDED, GetProcessIdOfThread, OpenThread, ResumeThread,
            THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
        },
    },
};

struct Groups {
    closed: bool,
    next: u64,
    jobs: BTreeMap<u64, OwnedHandle>,
}
static GROUPS: Mutex<Groups> = Mutex::new(Groups {
    closed: false,
    next: 0,
    jobs: BTreeMap::new(),
});

fn job() -> io::Result<OwnedHandle> {
    // SAFETY: null attributes give us a non-inheritable handle. The structure
    // and its size describe the same input buffer for the duration of the call.
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(handle);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            size_of_val(&info) as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

/// Tokio keeps the process handle but closes the initial thread handle.
/// Find that thread while the program is still suspended.
fn resume(pid: u32) -> io::Result<()> {
    // SAFETY: all successful handles are owned until their last use. The
    // snapshot supplies IDs only, so recheck the owner after opening the thread.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut more = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while more != 0 {
            if entry.th32OwnerProcessID == pid {
                let handle = OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                    0,
                    entry.th32ThreadID,
                );
                if !handle.is_null() {
                    let thread = OwnedHandle::from_raw_handle(handle);
                    if GetProcessIdOfThread(thread.as_raw_handle()) == pid
                        && ResumeThread(thread.as_raw_handle()) == 1
                    {
                        return Ok(());
                    }
                }
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            more = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
    }
    Err(io::Error::other("Cannot resume the job's first thread."))
}

pub(super) struct Group(u64);
impl Group {
    pub fn start(command: &mut Command) -> io::Result<(Child, Self)> {
        let mut groups = GROUPS.lock().unwrap();
        if groups.closed {
            return Err(io::Error::other("MergeYard is stopping on this computer."));
        }
        let job = job()?;
        // No child code may run between spawn and assignment.
        let mut child = command
            .creation_flags(CREATE_SUSPENDED)
            .kill_on_drop(true)
            .spawn()?;
        let handle = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("The program ended at once."))?;
        // SAFETY: both owners remain live until assignment completes.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), handle) } == 0 {
            let error = io::Error::last_os_error();
            let _ = child.start_kill();
            return Err(error);
        }
        resume(
            child
                .id()
                .ok_or_else(|| io::Error::other("The program ended at once."))?,
        )?;
        groups.next += 1;
        let id = groups.next;
        groups.jobs.insert(id, job);
        Ok((child, Self(id)))
    }
    // Windows keeps track of descendants itself.
    pub async fn note(&self) {}
    pub async fn end(self) {
        drop(self);
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        GROUPS.lock().unwrap().jobs.remove(&self.0);
    }
}
/// Closing a handle starts cleanup immediately, with no background worker.
pub(super) async fn settled() {}
pub(super) fn stop() {
    let mut groups = GROUPS.lock().unwrap();
    groups.closed = true;
    groups.jobs.clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn cancellation_and_shutdown_end_jobs() {
        let run = || {
            let mut command = Command::new("cmd.exe");
            command.args(["/d", "/c", "ping -n 60 127.0.0.1 >nul"]);
            Group::start(&mut command)
        };
        let (mut first, group) = run().unwrap();
        let (mut second, _other) = run().unwrap();
        drop(group);
        tokio::time::timeout(Duration::from_secs(5), first.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(second.try_wait().unwrap().is_none());
        stop();
        tokio::time::timeout(Duration::from_secs(5), second.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(run().is_err());
    }
}
