use crate::{
    PlatformError,
    linux_process_stat::{LinuxStat, read_linux_stat},
};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{self, ErrorKind},
    os::unix::fs::MetadataExt,
};

pub(super) const SUPPORTED_SCHEMA_MAX: u32 = 2;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ProcessInstance {
    pub pid: u32,
    pub start_time: u64,
    pub stat_inode: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecordState {
    Prepared,
    Committed,
    HandoffOnly,
}

#[derive(Clone, Debug)]
pub(crate) struct ServiceRecord {
    pub schema_version: u32,
    pub service_instance_id: String,
    pub generation: u64,
    pub supervisor: ProcessInstance,
    pub supervisor_pgid: u32,
    pub supervisor_sid: u32,
    pub children: Vec<ProcessInstance>,
    pub state: RecordState,
    pub extensions: Option<serde_json::Map<String, serde_json::Value>>,
    pub is_legacy_v1: bool,
    pub leader_verified: bool,
}

#[derive(Deserialize, Serialize)]
struct ServiceRecordV2Dto {
    schema_version: u32,
    service_instance_id: String,
    generation: u64,
    supervisor: ProcessInstance,
    supervisor_pgid: u32,
    supervisor_sid: u32,
    children: Vec<ProcessInstance>,
    state: RecordState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    extensions: Option<serde_json::Map<String, serde_json::Value>>,
}

pub(super) enum ParsedRecord {
    Known(ServiceRecord),
    Unknown(u32),
}

impl ServiceRecord {
    pub(crate) fn legacy_key(&self) -> (u32, u64, u64) {
        (
            self.supervisor.pid,
            self.supervisor.start_time,
            self.generation,
        )
    }

    pub(super) fn parse(bytes: &[u8], filename_id: &str) -> Option<ParsedRecord> {
        #[derive(Deserialize)]
        struct Version {
            schema_version: u32,
        }
        let version = serde_json::from_slice::<Version>(bytes)
            .ok()?
            .schema_version;
        if version > SUPPORTED_SCHEMA_MAX {
            return Some(ParsedRecord::Unknown(version));
        }
        if version != SUPPORTED_SCHEMA_MAX {
            return None;
        }
        let dto: ServiceRecordV2Dto = serde_json::from_slice(bytes).ok()?;
        if dto.service_instance_id != filename_id
            || !valid_id(filename_id)
            || dto.generation == 0
            || !dto.supervisor.valid()
            || dto
                .children
                .iter()
                .any(|instance| !instance.valid() || instance.pid == dto.supervisor.pid)
            || dto.state == RecordState::Prepared && !dto.children.is_empty()
        {
            return None;
        }
        Some(ParsedRecord::Known(Self {
            schema_version: version,
            service_instance_id: dto.service_instance_id,
            generation: dto.generation,
            supervisor: dto.supervisor,
            supervisor_pgid: dto.supervisor_pgid,
            supervisor_sid: dto.supervisor_sid,
            children: dto.children,
            state: dto.state,
            extensions: dto.extensions,
            is_legacy_v1: false,
            leader_verified: dto.supervisor_pgid == dto.supervisor.pid,
        }))
    }

    pub(super) fn encode(&self) -> io::Result<Vec<u8>> {
        serde_json::to_vec(&ServiceRecordV2Dto {
            schema_version: self.schema_version,
            service_instance_id: self.service_instance_id.clone(),
            generation: self.generation,
            supervisor: self.supervisor,
            supervisor_pgid: self.supervisor_pgid,
            supervisor_sid: self.supervisor_sid,
            children: self.children.clone(),
            state: self.state,
            extensions: self.extensions.clone(),
        })
        .map_err(io::Error::other)
    }

    pub(super) fn from_legacy(supervisor: ProcessInstance, stat: &LinuxStat) -> Self {
        Self {
            schema_version: 1,
            service_instance_id: format!("v1-{}-{}", supervisor.pid, supervisor.start_time),
            generation: 1,
            supervisor,
            supervisor_pgid: stat.process_group_id,
            supervisor_sid: stat.session_id,
            children: Vec::new(),
            state: RecordState::Prepared,
            extensions: None,
            is_legacy_v1: true,
            leader_verified: stat.process_group_id == supervisor.pid,
        }
    }
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl ProcessInstance {
    fn valid(self) -> bool {
        self.pid > 0 && self.stat_inode > 0
    }

    pub(super) fn capture(pid: u32) -> Result<Option<(Self, LinuxStat, File)>, PlatformError> {
        let file = match File::open(format!("/proc/{pid}/stat")) {
            Ok(file) => file,
            Err(error)
                if error.kind() == ErrorKind::NotFound
                    || error.raw_os_error() == Some(nix::libc::ESRCH) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        let stat = match read_linux_stat(pid, &file) {
            Ok(stat) if !stat.exited => stat,
            Ok(_) | Err(PlatformError::NotFound(_)) => return Ok(None),
            Err(error) => return Err(error),
        };
        let instance = Self {
            pid,
            start_time: stat.started_at_micros,
            stat_inode: file.metadata()?.ino(),
        };
        Ok(Some((instance, stat, file)))
    }

    pub(super) fn confirmed_exited(self) -> bool {
        // An inode change is not proof of exit without a live pin. Keep a
        // same-tick PID conservatively even if its procfs inode changed.
        Self::capture(self.pid).is_ok_and(|current| {
            current.is_none_or(|(instance, _, _)| instance.start_time != self.start_time)
        })
    }
}
