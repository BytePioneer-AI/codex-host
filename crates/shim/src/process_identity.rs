use std::error::Error;
use std::path::Path;

#[cfg(target_os = "windows")]
use codexhost_platform::observe_expected_process_snapshot;
use codexhost_platform::{
    PlatformError, ProcessIdentityExpectation, ProcessSnapshot, terminate_process_group_instance,
    terminate_process_instance,
};
#[cfg(not(target_os = "windows"))]
use codexhost_platform::{process_exists, process_snapshot};

// The Mapping Store compatibility path recognizes both `node.exe` and `node`.
pub(crate) const MAPPING_STORE_NODE_STEM: &str = "node";

pub(crate) type ObserveProcess = fn(
    u32,
    ProcessIdentityExpectation<'_>,
    Option<u64>,
) -> Result<Option<ProcessSnapshot>, PlatformError>;
type TerminateProcess = fn(&ProcessSnapshot, bool) -> Result<(), PlatformError>;

#[derive(Clone, Copy)]
pub(crate) struct LeaseProcesses<'a> {
    pub(crate) shim_executable: &'a Path,
    host_node_name: Option<&'a str>,
    observe: ObserveProcess,
    pub(crate) terminate_instance: TerminateProcess,
    pub(crate) terminate_group: TerminateProcess,
}

pub(crate) fn configured_host_node_name() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        match std::env::var_os(crate::HOST_NODE_PATH_ENV) {
            // Use the same canonical image as child_command. Without the resolved image,
            // only the child's recorded Windows parent PID can rule out reuse.
            Some(path) => codexhost_platform::canonical_existing_file(Path::new(&path))
                .ok()
                .and_then(|path| path.file_name()?.to_str().map(str::to_owned)),
            None => Some(MAPPING_STORE_NODE_STEM.to_owned()),
        }
    }
    #[cfg(not(target_os = "windows"))]
    None
}

impl<'a> LeaseProcesses<'a> {
    pub(crate) fn new(shim_executable: &'a Path, host_node_name: Option<&'a str>) -> Self {
        Self {
            shim_executable,
            host_node_name,
            #[cfg(target_os = "windows")]
            observe: observe_expected_process_snapshot,
            #[cfg(not(target_os = "windows"))]
            observe: observe_process_snapshot,
            terminate_instance: terminate_process_instance,
            terminate_group: terminate_process_group_instance,
        }
    }

    pub(crate) fn with_mapping_store_node(self) -> Self {
        Self {
            host_node_name: Some(MAPPING_STORE_NODE_STEM),
            ..self
        }
    }

    pub(crate) fn shim(
        &self,
        process_id: u32,
        started_at: Option<u64>,
    ) -> Result<Option<ProcessSnapshot>, Box<dyn Error>> {
        let expected = ProcessIdentityExpectation {
            parent_id: None,
            executable_name: self
                .shim_executable
                .file_name()
                .and_then(|name| name.to_str()),
        };
        Ok((self.observe)(process_id, expected, started_at)?)
    }

    pub(crate) fn child(
        &self,
        process_id: u32,
        parent_id: u32,
        started_at: Option<u64>,
    ) -> Result<Option<ProcessSnapshot>, Box<dyn Error>> {
        let expected = ProcessIdentityExpectation {
            parent_id: Some(parent_id),
            executable_name: self.host_node_name,
        };
        Ok((self.observe)(process_id, expected, started_at)?)
    }

    pub(crate) fn mapping_store(
        &self,
        process_id: u32,
    ) -> Result<Option<ProcessSnapshot>, Box<dyn Error>> {
        let expected = ProcessIdentityExpectation {
            parent_id: None,
            executable_name: Some(MAPPING_STORE_NODE_STEM),
        };
        Ok((self.observe)(process_id, expected, None)?)
    }

    #[cfg(test)]
    pub(crate) fn with_process_observer(
        shim_executable: &'a Path,
        host_node_name: &'a str,
        observe: ObserveProcess,
        terminate: TerminateProcess,
    ) -> Self {
        Self {
            shim_executable,
            host_node_name: Some(host_node_name),
            observe,
            terminate_instance: terminate,
            terminate_group: terminate,
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn observe_process_snapshot(
    process_id: u32,
    _expected: ProcessIdentityExpectation<'_>,
    expected_started_at: Option<u64>,
) -> Result<Option<ProcessSnapshot>, PlatformError> {
    match process_snapshot(process_id) {
        Ok(snapshot) => Ok(expected_started_at
            .is_none_or(|started_at| snapshot.started_at_micros == started_at)
            .then_some(snapshot)),
        Err(PlatformError::NotFound(_)) => Ok(None),
        Err(_) if !process_exists(process_id) => Ok(None),
        Err(error) => Err(error),
    }
}
