//! Read process identity fields from Linux procfs stat records.
use super::PlatformError;

static LINUX_CLOCK_TICKS_PER_SECOND: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

pub(super) struct LinuxStat {
    pub parent_id: u32,
    pub process_group_id: u32,
    pub started_at_micros: u64,
    pub exited: bool,
    pub session_id: u32,
}

pub(super) fn linux_stat_fields(process_id: u32) -> Result<(u32, u32, u64), PlatformError> {
    let file = std::fs::File::open(format!("/proc/{process_id}/stat"))
        .map_err(|error| linux_stat_error(process_id, error))?;
    let stat = read_linux_stat(process_id, file)?;
    if stat.exited {
        return Err(PlatformError::NotFound(format!(
            "PID {process_id} has exited"
        )));
    }
    Ok((
        stat.parent_id,
        stat.process_group_id,
        stat.started_at_micros,
    ))
}

fn linux_stat_error(process_id: u32, error: std::io::Error) -> PlatformError {
    // /proc can return ESRCH if the process exits after stat was opened.
    if error.kind() == std::io::ErrorKind::NotFound
        || error.raw_os_error() == Some(nix::libc::ESRCH)
    {
        PlatformError::NotFound(format!("cannot inspect PID {process_id}: {error}"))
    } else {
        PlatformError::Io(error)
    }
}

pub(super) fn read_linux_stat(
    process_id: u32,
    mut file: impl std::io::Read,
) -> Result<LinuxStat, PlatformError> {
    use std::io::ErrorKind;

    let io_error = |error| linux_stat_error(process_id, error);
    // Procfs reports a file size of zero; use a stack buffer for common records.
    let mut buffer = [0_u8; 512];
    let mut len = 0;
    while len < buffer.len() {
        match file.read(&mut buffer[len..]) {
            Ok(0) => return parse_linux_stat_bytes(process_id, &buffer[..len]),
            Ok(count) => {
                len += count;
                // The stat record ends with a newline. Avoid reading just to
                // confirm EOF when the fields we need are already complete.
                if buffer[..len].ends_with(b"\n") {
                    match parse_linux_stat_bytes(process_id, &buffer[..len]) {
                        Err(PlatformError::Invalid(_)) => {}
                        result => return result,
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(io_error(error)),
        }
    }
    let mut full = buffer.to_vec();
    file.read_to_end(&mut full).map_err(io_error)?;
    parse_linux_stat_bytes(process_id, &full)
}

fn parse_linux_stat_bytes(process_id: u32, bytes: &[u8]) -> Result<LinuxStat, PlatformError> {
    let command_end = bytes
        .iter()
        .rposition(|&byte| byte == b')')
        .ok_or_else(|| {
            PlatformError::Invalid(format!("PID {process_id} stat has no command terminator"))
        })?;
    let tail = bytes
        .get(command_end + 2..)
        .ok_or_else(|| PlatformError::Invalid(format!("PID {process_id} stat is truncated")))?;
    let tail = std::str::from_utf8(tail)
        .map_err(|error| PlatformError::Invalid(format!("PID {process_id} stat: {error}")))?;
    let mut fields = tail.split_ascii_whitespace();
    let (state, parent, group, session, start) = (
        fields.next(),
        fields.next(),
        fields.next(),
        fields.next(),
        fields.nth(15),
    );
    let (Some(state), Some(parent), Some(group), Some(session), Some(start)) =
        (state, parent, group, session, start)
    else {
        return Err(PlatformError::Invalid(format!(
            "PID {process_id} stat has too few fields"
        )));
    };
    let parse = |field: &str, name: &str| {
        field.parse::<u64>().map_err(|error| {
            PlatformError::Invalid(format!("PID {process_id} has invalid {name}: {error}"))
        })
    };
    let parent_id = u32::try_from(parse(parent, "parent PID")?)
        .map_err(|_| PlatformError::Invalid(format!("PID {process_id} parent PID exceeds u32")))?;
    let process_group_id = u32::try_from(parse(group, "process group")?).map_err(|_| {
        PlatformError::Invalid(format!("PID {process_id} process group exceeds u32"))
    })?;
    let start_ticks = parse(start, "start time")?;
    let ticks_per_second = if let Some(ticks) = LINUX_CLOCK_TICKS_PER_SECOND.get() {
        *ticks
    } else {
        let ticks = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
            .map_err(|error| PlatformError::Io(std::io::Error::from_raw_os_error(error as i32)))?
            .and_then(|ticks| u64::try_from(ticks).ok())
            .filter(|ticks| *ticks > 0)
            .ok_or_else(|| PlatformError::Invalid("Linux clock tick rate is unavailable".into()))?;
        let _ = LINUX_CLOCK_TICKS_PER_SECOND.set(ticks);
        ticks
    };
    let started_at_micros = start_ticks
        .saturating_mul(1_000_000)
        .checked_div(ticks_per_second)
        .ok_or_else(|| PlatformError::Invalid("Linux clock tick rate is zero".into()))?;
    Ok(LinuxStat {
        parent_id,
        process_group_id,
        started_at_micros,
        exited: state == "Z",
        session_id: u32::try_from(parse(session, "session")?)
            .map_err(|_| PlatformError::Invalid(format!("PID {process_id} session exceeds u32")))?,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_linux_stat_with_opaque_command_bytes() {
        use super::{PlatformError, linux_stat_fields, parse_linux_stat_bytes};

        let mut stat = b"42 (worker ) \xff) S 7 8".to_vec();
        for _ in 0..16 {
            stat.extend_from_slice(b" 0");
        }
        let ticks_per_second = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
            .unwrap()
            .unwrap();
        stat.extend_from_slice(format!(" {ticks_per_second}\n").as_bytes());
        let parsed = parse_linux_stat_bytes(42, &stat).unwrap();
        assert_eq!((parsed.parent_id, parsed.process_group_id), (7, 8));
        assert_eq!(parsed.started_at_micros, 1_000_000);
        assert!(!parsed.exited);
        let state = stat.iter().position(|&byte| byte == b'S').unwrap();
        stat[state] = b'Z';
        assert!(parse_linux_stat_bytes(42, &stat).unwrap().exited);
        assert!(matches!(
            parse_linux_stat_bytes(42, b"42 (worker) S 7 8"),
            Err(PlatformError::Invalid(_))
        ));
        assert!(linux_stat_fields(std::process::id()).unwrap().2 > 0);
    }
}
