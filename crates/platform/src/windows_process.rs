use std::ffi::c_void;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use std::process::Child;
use std::ptr::null;
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{PROCESS_SYNCHRONIZE, WaitForSingleObject};

type Handle = *mut c_void;

const INVALID_HANDLE_VALUE: Handle = -1_isize as Handle;
const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x0000_1000;
const PROCESS_TERMINATE: u32 = 0x0000_0001;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
// Explicit native service launches request CREATE_BREAKAWAY_FROM_JOB. Ordinary
// children (including Node's detached subprocesses) remain supervised by default.
const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
const MOVE_FILE_REPLACE_EXISTING: u32 = 0x0000_0001;
const MOVE_FILE_WRITE_THROUGH: u32 = 0x0000_0008;
const ATOMIC_REPLACE_RETRY_TIMEOUT: Duration = Duration::from_secs(2);
const ATOMIC_REPLACE_RETRY_INTERVAL: Duration = Duration::from_millis(10);

#[repr(C)]
struct NativeProcessEntry {
    size: u32,
    usage: u32,
    process_id: u32,
    default_heap_id: usize,
    module_id: u32,
    thread_count: u32,
    parent_process_id: u32,
    base_priority: i32,
    flags: u32,
    executable_name: [u16; 260],
}

#[repr(C)]
struct BasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low_date_time: u32,
    high_date_time: u32,
}

#[repr(C)]
struct ExtendedLimitInformation {
    basic_limit_information: BasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CloseHandle(handle: Handle) -> i32;
    fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> Handle;
    fn Process32FirstW(snapshot: Handle, entry: *mut NativeProcessEntry) -> i32;
    fn Process32NextW(snapshot: Handle, entry: *mut NativeProcessEntry) -> i32;
    fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn GetProcessTimes(
        process: Handle,
        creation_time: *mut FileTime,
        exit_time: *mut FileTime,
        kernel_time: *mut FileTime,
        user_time: *mut FileTime,
    ) -> i32;
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(
        job: Handle,
        information_class: i32,
        information: *const c_void,
        information_length: u32,
    ) -> i32;
    fn QueryInformationJobObject(
        job: Handle,
        information_class: i32,
        information: *mut c_void,
        information_length: u32,
        return_length: *mut u32,
    ) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
    fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
    fn MoveFileExW(existing: *const u16, replacement: *const u16, flags: u32) -> i32;
}

#[derive(Clone, Copy)]
pub struct ProcessEntry {
    pub id: u32,
    pub parent_id: u32,
    executable_name: [u16; 260],
}

impl ProcessEntry {
    pub fn executable_name(&self) -> String {
        let end = self
            .executable_name
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(260);
        String::from_utf16_lossy(&self.executable_name[..end])
    }

    pub fn has_executable_name(&self, name: &str) -> bool {
        name.eq_ignore_ascii_case(&self.executable_name())
    }
}

pub struct ChildJob(Handle);

impl ChildJob {
    pub fn has_live_processes(&self) -> io::Result<bool> {
        #[repr(C)]
        struct Accounting {
            total_user_time: i64,
            total_kernel_time: i64,
            period_user_time: i64,
            period_kernel_time: i64,
            page_faults: u32,
            total_processes: u32,
            active_processes: u32,
            terminated_processes: u32,
        }
        let mut information: Accounting = unsafe { zeroed() };
        let queried = unsafe {
            QueryInformationJobObject(
                self.0,
                1,
                &mut information as *mut _ as *mut c_void,
                size_of::<Accounting>() as u32,
                std::ptr::null_mut(),
            )
        };
        if queried == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(information.active_processes != 0)
        }
    }

    pub fn terminate(&self, exit_code: u32) -> io::Result<()> {
        let result = unsafe { TerminateJobObject(self.0, exit_code) };
        if result == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

impl Drop for ChildJob {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

pub fn process_entries() -> io::Result<Vec<ProcessEntry>> {
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut entry: NativeProcessEntry = zeroed();
        entry.size = size_of::<NativeProcessEntry>() as u32;
        let mut entries = Vec::new();
        let mut found = Process32FirstW(snapshot, &mut entry);
        while found != 0 {
            entries.push(ProcessEntry {
                id: entry.process_id,
                parent_id: entry.parent_process_id,
                executable_name: entry.executable_name,
            });
            found = Process32NextW(snapshot, &mut entry);
        }
        let error = io::Error::last_os_error();
        CloseHandle(snapshot);
        if error.raw_os_error() != Some(windows::Win32::Foundation::ERROR_NO_MORE_FILES.0 as i32) {
            return Err(error);
        }
        Ok(entries)
    }
}

pub fn process_image_path(process_id: u32) -> io::Result<PathBuf> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0_u16; 32_768];
        let mut length = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length);
        let error = (result == 0).then(io::Error::last_os_error);
        CloseHandle(process);
        if let Some(error) = error {
            return Err(error);
        }
        buffer.truncate(length as usize);
        Ok(PathBuf::from(String::from_utf16_lossy(&buffer)))
    }
}

fn process_started_at_micros_from_handle(process: Handle) -> io::Result<u64> {
    let mut creation_time = FileTime::default();
    let mut exit_time = FileTime::default();
    let mut kernel_time = FileTime::default();
    let mut user_time = FileTime::default();
    let result = unsafe {
        GetProcessTimes(
            process,
            &mut creation_time,
            &mut exit_time,
            &mut kernel_time,
            &mut user_time,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    let ticks =
        (u64::from(creation_time.high_date_time) << 32) | u64::from(creation_time.low_date_time);
    Ok(ticks / 10)
}

pub fn process_started_at_micros(process_id: u32) -> io::Result<u64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let result = process_started_at_micros_from_handle(process);
        CloseHandle(process);
        result
    }
}

pub fn terminate_process_instance(
    process_id: u32,
    expected_started_at_micros: u64,
    exit_code: u32,
) -> io::Result<bool> {
    const ERROR_INVALID_PARAMETER: i32 = 87;
    let inspect_access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE.0;
    let describe = |operation: &str, error: io::Error| {
        io::Error::new(
            error.kind(),
            format!("{operation} PID {process_id}: {error}"),
        )
    };
    unsafe {
        let process = OpenProcess(inspect_access | PROCESS_TERMINATE, 0, process_id);
        if process.is_null() {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(ERROR_INVALID_PARAMETER) if process_id != 0 => return Ok(false),
                Some(5) => {
                    let observer = OpenProcess(inspect_access, 0, process_id);
                    if observer.is_null() {
                        if io::Error::last_os_error().raw_os_error()
                            == Some(ERROR_INVALID_PARAMETER)
                        {
                            return Ok(false);
                        }
                    } else {
                        let exited = handle_has_exited(observer);
                        let started = process_started_at_micros_from_handle(observer);
                        CloseHandle(observer);
                        if exited
                            || started.is_ok_and(|started| started != expected_started_at_micros)
                        {
                            return Ok(false);
                        }
                    }
                }
                _ => {}
            }
            return Err(describe("OpenProcess", error));
        }
        let result = (|| {
            match process_started_at_micros_from_handle(process) {
                Ok(started) if started != expected_started_at_micros => return Ok(false),
                Ok(_) => {}
                Err(_) if handle_has_exited(process) => return Ok(false),
                Err(error) => return Err(describe("GetProcessTimes", error)),
            }
            if TerminateProcess(process, exit_code) == 0 {
                let error = io::Error::last_os_error();
                if matches!(error.raw_os_error(), Some(5 | ERROR_INVALID_PARAMETER))
                    && WaitForSingleObject(HANDLE(process), 50) == WAIT_OBJECT_0
                {
                    return Ok(true);
                }
                return Err(describe("TerminateProcess", error));
            }
            Ok(true)
        })();
        CloseHandle(process);
        result
    }
}

pub fn terminate_process(process_id: u32, exit_code: u32) -> io::Result<()> {
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE.0, 0, process_id);
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let result = TerminateProcess(process, exit_code);
        let error = if result == 0 {
            let error = io::Error::last_os_error();
            // Windows also reports access denied for an already terminated process.
            let already_exited = error.raw_os_error() == Some(ERROR_ACCESS_DENIED.0 as i32)
                && handle_has_exited(process);
            (!already_exited).then_some(error)
        } else {
            None
        };
        CloseHandle(process);
        match error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

pub fn process_has_exited(process_id: u32) -> bool {
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE.0, 0, process_id);
        if process.is_null() {
            return false;
        }
        let exited = handle_has_exited(process);
        CloseHandle(process);
        exited
    }
}

fn handle_has_exited(process: Handle) -> bool {
    unsafe { WaitForSingleObject(HANDLE(process), 0) == WAIT_OBJECT_0 }
}

pub fn atomic_replace_file(source: &std::path::Path, target: &std::path::Path) -> io::Result<()> {
    let source = source
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let target = target
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let started = Instant::now();
    loop {
        let result = unsafe {
            MoveFileExW(
                source.as_ptr(),
                target.as_ptr(),
                MOVE_FILE_REPLACE_EXISTING | MOVE_FILE_WRITE_THROUGH,
            )
        };
        if result != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        let transient_conflict = matches!(error.raw_os_error(), Some(5 | 32 | 33));
        if !transient_conflict || started.elapsed() >= ATOMIC_REPLACE_RETRY_TIMEOUT {
            return Err(error);
        }
        thread::sleep(ATOMIC_REPLACE_RETRY_INTERVAL);
    }
}

pub fn guard_child(child: &Child) -> io::Result<ChildJob> {
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut information: ExtendedLimitInformation = zeroed();
        information.basic_limit_information.limit_flags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let configured = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            &information as *const _ as *const c_void,
            size_of::<ExtendedLimitInformation>() as u32,
        );
        let assigned = if configured != 0 {
            AssignProcessToJobObject(job, child.as_raw_handle() as Handle)
        } else {
            0
        };
        if configured == 0 || assigned == 0 {
            let error = io::Error::last_os_error();
            CloseHandle(job);
            return Err(error);
        }
        Ok(ChildJob(job))
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use super::{
        atomic_replace_file, process_started_at_micros_from_handle, terminate_process,
        terminate_process_instance,
    };
    use std::os::windows::io::AsRawHandle;

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;

    #[test]
    fn terminating_an_exited_process_succeeds_while_its_handle_is_open() {
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "exit 0"])
            .spawn()
            .expect("start an independent process");
        assert!(
            child
                .wait()
                .expect("wait for the process to exit")
                .success()
        );

        let started = process_started_at_micros_from_handle(child.as_raw_handle()).unwrap();
        terminate_process_instance(child.id(), started, 1)
            .expect("the exact process already exited");
        terminate_process(child.id(), 1).expect("the process already exited");
        assert!(!crate::process_exists(child.id()));
    }

    #[test]
    fn retries_atomic_replace_while_a_transient_reader_blocks_deletion() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is before the Unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "codexhost-atomic-replace-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir(&directory).expect("create atomic replacement fixture");
        let source = directory.join("owner.next");
        let target = directory.join("owner");
        fs::write(&source, b"replacement").expect("write replacement source");
        fs::write(&target, b"original").expect("write replacement target");

        // Readers outside codexhost, including real-time scanners, may briefly omit FILE_SHARE_DELETE.
        // The publication remains safe to retry because MoveFileExW has not consumed the source when
        // it reports a sharing/access violation.
        let blocker = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&target)
            .expect("open target without delete sharing");
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            drop(blocker);
        });

        let result = atomic_replace_file(&source, &target);
        release.join().expect("release replacement blocker");
        result.expect("retry transient atomic replacement conflict");
        assert_eq!(
            fs::read(&target).expect("read replaced target"),
            b"replacement"
        );
        assert!(!source.exists(), "atomic replacement retained its source");
        fs::remove_dir_all(directory).expect("remove atomic replacement fixture");
    }
}
