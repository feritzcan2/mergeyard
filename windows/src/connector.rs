//! Identifies a connector left running by an earlier app without sharing the
//! app's child mutex. A PID alone can belong to another process after restart.
#[derive(Debug, PartialEq)]
struct Record {
    pid: u32,
    created: u64,
}
impl Record {
    fn parse(text: &str) -> Option<Self> {
        let mut words = text.split_whitespace();
        let record = Self {
            pid: words.next()?.parse().ok()?,
            created: words.next()?.parse().ok()?,
        };
        (record.pid != 0 && record.created != 0 && words.next().is_none()).then_some(record)
    }
    fn text(&self) -> String {
        format!("{} {}\n", self.pid, self.created)
    }
}

#[cfg(windows)]
pub(super) use process::{running, save, stop};

#[cfg(windows)]
mod process {
    use super::Record;
    use std::{
        fs, io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        path::Path,
        process::Child,
    };
    use windows_sys::Win32::{
        Foundation::{FILETIME, HANDLE, WAIT_TIMEOUT},
        System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE, TerminateProcess, WaitForSingleObject,
        },
    };

    fn created(process: HANDLE) -> io::Result<u64> {
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut start, mut end, mut kernel, mut user) = (zero, zero, zero, zero);
        // SAFETY: the caller keeps the process handle open; all output buffers
        // have the type and lifetime required by GetProcessTimes.
        if unsafe { GetProcessTimes(process, &mut start, &mut end, &mut kernel, &mut user) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime))
    }

    pub fn save(file: &Path, child: &Child) -> io::Result<()> {
        let record = Record {
            pid: child.id(),
            created: created(child.as_raw_handle())?,
        };
        fs::write(file, record.text())
    }

    fn open(file: &Path, access: u32) -> Option<OwnedHandle> {
        // Old PID-only records cannot establish ownership and are ignored.
        let record = Record::parse(&fs::read_to_string(file).ok()?)?;
        // SAFETY: a successful handle gets one owner and remains open through
        // identity verification and any subsequent termination.
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | access,
                0,
                record.pid,
            )
        };
        if handle.is_null() {
            return None;
        }
        let process = unsafe { OwnedHandle::from_raw_handle(handle) };
        if created(process.as_raw_handle()).ok()? != record.created {
            return None;
        }
        // SAFETY: the process owns the handle and it has SYNCHRONIZE access.
        (unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } == WAIT_TIMEOUT)
            .then_some(process)
    }

    pub fn running(file: &Path) -> bool {
        open(file, 0).is_some()
    }

    pub fn stop(file: &Path) {
        if let Some(process) = open(file, PROCESS_TERMINATE) {
            // SAFETY: terminate the very handle whose creation time matched,
            // without reopening a PID that could have been reused meanwhile.
            unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{env, path::PathBuf, process::Command, time::Duration};

        struct Fixture {
            child: Child,
            file: PathBuf,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = self.child.kill();
                let _ = self.child.wait();
                let _ = fs::remove_file(&self.file);
            }
        }

        #[test]
        fn only_the_recorded_process_is_followed_and_stopped() {
            let mut fixture = Fixture {
                child: Command::new("powershell.exe")
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Start-Sleep -Seconds 60",
                    ])
                    .spawn()
                    .unwrap(),
                file: env::temp_dir().join(format!("mergeyard-connector-{}", std::process::id())),
            };
            let file = &fixture.file;
            save(file, &fixture.child).unwrap();
            let saved = fs::read_to_string(file).unwrap();
            assert!(running(file));

            // A stale record with a reused PID must neither block a new
            // connector nor terminate the unrelated process now using it.
            let mut stale = Record::parse(&saved).unwrap();
            stale.created += 1;
            for text in [stale.text(), fixture.child.id().to_string()] {
                fs::write(file, text).unwrap();
                assert!(!running(file));
                stop(file);
                assert!(fixture.child.try_wait().unwrap().is_none());
            }

            fs::write(file, saved).unwrap();
            stop(file);
            for _ in 0..100 {
                if fixture.child.try_wait().unwrap().is_some() {
                    assert!(!running(file));
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            panic!("The recorded connector did not stop.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Record;

    #[test]
    fn process_identity_survives_saving() {
        let record = Record {
            pid: 123,
            created: 134_430_000_000_000_000,
        };
        assert_eq!(Record::parse(&record.text()), Some(record));
        assert_eq!(
            Record::parse("123 456\r\n"),
            Some(Record {
                pid: 123,
                created: 456
            })
        );
    }

    #[test]
    fn old_pid_files_cannot_identify_a_connector() {
        assert_eq!(Record::parse("123\n"), None);
    }

    #[test]
    fn incomplete_or_invalid_identities_are_ignored() {
        for text in [
            "",
            "123 ",
            "0 456",
            "123 0",
            "123 time",
            "123 456 extra",
            "4294967296 456",
        ] {
            assert_eq!(Record::parse(text), None, "{text}");
        }
    }
}
