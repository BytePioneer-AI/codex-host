//! Applications the serving desktop registers for one file, and launching a file in one of them.
//!
//! macOS asks AppKit through the system JXA host; Windows asks the Shell's association
//! handlers. Other platforms report no applications, so callers fall back to the default
//! opener and the file manager. An application id is only meaningful for the file it was
//! listed for: opening re-reads the current registrations and rejects any other id.

use std::path::Path;

use serde::Serialize;

use crate::PlatformError;

/// One registered handler, in the operating system's preference order.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct FileApplication {
    /// Opaque handler identity: an application bundle path on macOS, a Shell handler name on Windows.
    pub id: String,
    /// Localized display name.
    pub name: String,
    /// Whether the system currently opens this file type with this handler.
    pub default: bool,
    /// Small icon as a `data:image/png;base64,` URL, when the handler has drawable artwork.
    pub icon: Option<String>,
}

/// List the handlers registered for a regular file, the system default marked.
pub fn file_applications(path: &Path) -> Result<Vec<FileApplication>, PlatformError> {
    require_regular_file(path)?;
    platform::list(path)
}

/// Open a regular file in one handler returned by [`file_applications`] for that file.
pub fn open_file_with_application(path: &Path, application: &str) -> Result<(), PlatformError> {
    require_regular_file(path)?;
    if application.is_empty() {
        return Err(PlatformError::Invalid(
            "an application identifier is required".into(),
        ));
    }
    platform::open(path, application)
}

fn require_regular_file(path: &Path) -> Result<(), PlatformError> {
    if !path.is_absolute() {
        return Err(PlatformError::Invalid(
            "an absolute file path is required".into(),
        ));
    }
    if !path.metadata()?.is_file() {
        return Err(PlatformError::Invalid("a regular file is required".into()));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod platform {
    use std::io::Read;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use serde::Deserialize;

    use super::FileApplication;
    use crate::PlatformError;

    /// AppKit runs inside the system JXA host; the path arrives as argv, never as source.
    /// Adapted from DeepSeek Harness `dsh-native-command` (MIT).
    const APPLICATIONS_SCRIPT: &str = r#"
ObjC.import('AppKit');
function run(argv) {
  var workspace = $.NSWorkspace.sharedWorkspace;
  var file = $.NSURL.fileURLWithPath(argv[0]);
  var preferred = workspace.URLForApplicationToOpenURL(file);
  var preferredPath = !preferred || preferred.isNil() || preferred.path.isNil() ? null : ObjC.unwrap(preferred.path);
  var urls = workspace.URLsForApplicationsToOpenURL(file);
  var apps = [];
  if (!urls || urls.isNil()) return JSON.stringify(apps);
  for (var i = 0; i < urls.count; i++) {
    var url = urls.objectAtIndex(i);
    if (!url || url.isNil() || url.path.isNil()) continue;
    var path = ObjC.unwrap(url.path);
    if (!path) continue;
    var image = null;
    if (argv[1] === 'icons') {
      try {
        var icon = workspace.iconForFile(path);
        if (icon && !icon.isNil()) {
          var thumbnail = $.NSImage.alloc.initWithSize($.NSMakeSize(48, 48));
          thumbnail.lockFocus;
          try {
            icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 48, 48), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
          } finally {
            thumbnail.unlockFocus;
          }
          var tiff = thumbnail.TIFFRepresentation;
          if (tiff && !tiff.isNil()) {
            var bitmap = $.NSBitmapImageRep.imageRepWithData(tiff);
            if (bitmap && !bitmap.isNil()) {
              var png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
              if (png && !png.isNil()) {
                image = 'data:image/png;base64,' + ObjC.unwrap(png.base64EncodedStringWithOptions(0));
              }
            }
          }
        }
      } catch (_) {
        image = null;
      }
    }
    var bundle = $.NSBundle.bundleWithURL(url);
    var bundleId = !bundle || bundle.isNil() || bundle.bundleIdentifier.isNil() ? null : ObjC.unwrap(bundle.bundleIdentifier);
    var version = !bundle || bundle.isNil() ? null : bundle.objectForInfoDictionaryKey('CFBundleShortVersionString');
    var displayName = $.NSFileManager.defaultManager.displayNameAtPath(path);
    var name = !displayName || displayName.isNil() ? path : ObjC.unwrap(displayName).replace(/\.app$/, '');
    apps.push({
      id: path,
      name: name || path,
      default: path === preferredPath,
      icon: image,
      bundle: bundleId,
      version: version === null || version === undefined || version.isNil() ? null : String(ObjC.unwrap(version))
    });
  }
  return JSON.stringify(apps);
}"#;

    #[derive(Deserialize)]
    struct Registered {
        id: String,
        name: String,
        default: bool,
        icon: Option<String>,
        bundle: Option<String>,
        version: Option<String>,
    }

    /// Bounded below the Web server's launcher timeout, so a stuck AppKit query is killed and
    /// reaped here instead of outliving the launcher that waits for it.
    const QUERY_TIMEOUT: Duration = Duration::from_secs(8);

    fn query(path: &Path, icons: bool) -> Result<Vec<Registered>, PlatformError> {
        let mut child = Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", APPLICATIONS_SCRIPT])
            .arg(path)
            .arg(if icons { "icons" } else { "handlers" })
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdout = child.stdout.take().expect("piped stdout");
        let reader = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        });
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let bytes = reader
            .join()
            .map_err(|_| PlatformError::Invalid("AppKit query reader panicked".into()))??;
        if !status.is_some_and(|status| status.success()) {
            return Err(PlatformError::Invalid(
                "LaunchServices could not list applications for this file".into(),
            ));
        }
        serde_json::from_slice(&bytes).map_err(|error| {
            PlatformError::Invalid(format!("invalid application list from AppKit: {error}"))
        })
    }

    pub(super) fn list(path: &Path) -> Result<Vec<FileApplication>, PlatformError> {
        Ok(dedupe(query(path, true)?))
    }

    pub(super) fn open(path: &Path, application: &str) -> Result<(), PlatformError> {
        // Validate against every registered copy, including those collapsed for display.
        if !query(path, false)?.iter().any(|app| app.id == application) {
            return Err(PlatformError::Invalid(
                "the application is not registered for this file".into(),
            ));
        }
        let mut command = Command::new("/usr/bin/open");
        command.arg("-a").arg(application).arg(path);
        crate::desktop_launch::configure_external_command(&mut command);
        if !command.status()?.success() {
            return Err(PlatformError::Invalid(
                "the application could not open the file".into(),
            ));
        }
        Ok(())
    }

    /// Self-updating apps leave extra registered copies on disk. Like Finder, copies sharing a
    /// bundle identifier and display name collapse to the default, else the highest version,
    /// at the group's first position; deliberate side-by-side installs differ in name and stay.
    fn dedupe(applications: Vec<Registered>) -> Vec<FileApplication> {
        let mut order: Vec<Registered> = Vec::with_capacity(applications.len());
        let mut groups = std::collections::HashMap::<(String, String), usize>::new();
        let mut seen_ids = std::collections::HashMap::<String, usize>::new();
        for app in applications {
            if let Some(&index) = seen_ids.get(&app.id) {
                if app.default && !order[index].default {
                    order[index] = app;
                }
                continue;
            }
            let Some(bundle) = app.bundle.clone() else {
                seen_ids.insert(app.id.clone(), order.len());
                order.push(app);
                continue;
            };
            match groups.get(&(bundle.clone(), app.name.clone())) {
                None => {
                    let index = order.len();
                    groups.insert((bundle, app.name.clone()), index);
                    seen_ids.insert(app.id.clone(), index);
                    order.push(app);
                }
                Some(&index) => {
                    let held = &order[index];
                    if !held.default
                        && (app.default
                            || compare_versions(app.version.as_deref(), held.version.as_deref())
                                .is_gt())
                    {
                        seen_ids.insert(app.id.clone(), index);
                        order[index] = app;
                    }
                }
            }
        }
        order
            .into_iter()
            .map(|app| FileApplication {
                id: app.id,
                name: app.name,
                default: app.default,
                icon: app.icon,
            })
            .collect()
    }

    fn compare_versions(left: Option<&str>, right: Option<&str>) -> std::cmp::Ordering {
        match (left, right) {
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Less,
            (Some(_), None) => std::cmp::Ordering::Greater,
            (Some(left), Some(right)) => {
                let left: Vec<u64> = left
                    .split('.')
                    .map(|part| part.parse().unwrap_or(0))
                    .collect();
                let right: Vec<u64> = right
                    .split('.')
                    .map(|part| part.parse().unwrap_or(0))
                    .collect();
                (0..left.len().max(right.len()))
                    .map(|index| {
                        left.get(index)
                            .unwrap_or(&0)
                            .cmp(right.get(index).unwrap_or(&0))
                    })
                    .find(|ordering| ordering.is_ne())
                    .unwrap_or(std::cmp::Ordering::Equal)
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{Registered, dedupe};

        fn app(id: &str, default: bool, version: Option<&str>) -> Registered {
            Registered {
                id: id.into(),
                name: "Word".into(),
                default,
                icon: None,
                bundle: Some("com.microsoft.Word".into()),
                version: version.map(Into::into),
            }
        }

        #[test]
        fn duplicate_copies_collapse_to_default_then_highest_version() {
            let listed = dedupe(vec![
                app("/old", false, Some("16.9")),
                app("/new", false, Some("16.10")),
            ]);
            assert_eq!(
                listed.iter().map(|app| app.id.as_str()).collect::<Vec<_>>(),
                ["/new"]
            );
            let listed = dedupe(vec![
                app("/new", false, Some("17")),
                app("/default", true, Some("16")),
            ]);
            assert_eq!(listed[0].id, "/default");

            let bundleless = dedupe(vec![
                Registered {
                    id: "/bin/tool".into(),
                    name: "Tool".into(),
                    default: false,
                    icon: None,
                    bundle: None,
                    version: None,
                },
                Registered {
                    id: "/bin/tool".into(),
                    name: "Tool".into(),
                    default: true,
                    icon: None,
                    bundle: None,
                    version: None,
                },
            ]);
            assert_eq!(bundleless.len(), 1);
            assert!(bundleless[0].default);
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    pub(super) use crate::windows_file_applications::{list, open};
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use std::path::Path;

    use super::FileApplication;
    use crate::PlatformError;

    pub(super) fn list(_path: &Path) -> Result<Vec<FileApplication>, PlatformError> {
        Ok(Vec::new())
    }

    pub(super) fn open(_path: &Path, _application: &str) -> Result<(), PlatformError> {
        Err(PlatformError::Unsupported(
            "choosing an application is supported on macOS and Windows only",
        ))
    }
}
