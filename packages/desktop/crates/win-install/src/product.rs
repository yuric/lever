//! Lever's per-channel Windows install identity and mapping to
//! `rune_update::win_install::ProductSpec`.

#![forbid(unsafe_code)]

#[cfg(feature = "runtime")]
use rune_update::win_install::ProductSpec;
use rune_update::win_install::folder_of;

/// The app's executable in the install root: the thin exe `apps/installer/scripts/package.ps1`
/// stages from `apps/desktop-thin` (Cargo still names it `opencode-desktop-thin.exe`). OpenCode's
/// own builds are `opencode-desktop.exe` and `OpenCode.exe`, so no file of theirs has this name.
pub const EXE: &str = "Lever.exe";
/// The app's packaged library beside [`EXE`]: the thin exe loads its own path with `.dll` for
/// `.exe` (`apps/desktop-thin`), and package.ps1 stages `apps/desktop-library` under this name.
pub const DLL: &str = "Lever.dll";
/// Display publisher name shown in Apps & features and PE `CompanyName`.
pub const PUBLISHER: &str = "Lever";
pub const HOMEPAGE: &str = "https://github.com/yuric/lever";
/// Lever's URL scheme and channel app IDs (bundle ids `com.ycstudios.lever*`).
pub const OPENCODE_SCHEME: &str = "lever";
pub const STABLE_ID: &str = "com.ycstudios.lever";
pub const DEV_ID: &str = "com.ycstudios.lever.dev";
pub const LOCAL_ID: &str = "com.ycstudios.lever.local";
/// Internal single-instance lock namespace shared across upgrades.
pub(crate) const FAMILY: &str = "com.ycstudios.lever";
/// A reserved id in Lever's own family (`com.ycstudios.lever.*`). Lever never shipped an install
/// under it; upstream's id here was OpenCode's (`anomaly.opencode-rune`), which Lever never adopts.
#[cfg(feature = "runtime")]
pub(crate) const LEGACY_RUNE_ID: &str = "com.ycstudios.lever.legacy";
/// Settings folders, under `%APPDATA%` and `%LOCALAPPDATA%`, that no install folder may overlap:
/// Lever's (`rune-lever`, `.stable`, `.beta`, `.debug`) and OpenCode Desktop's.
#[cfg(all(windows, feature = "runtime"))]
const PROTECTED_DATA_FOLDERS: &[&str] = &[
    "rune-lever",
    "rune-lever.stable",
    "rune-lever.beta",
    "rune-lever.debug",
    STABLE_ID,
    DEV_ID,
    "ai.opencode.desktop",
    "ai.opencode.desktop.dev",
    "ai.opencode.desktop.beta",
];

/// The release channel `channel` names when it is an app of its own beside dev's: `stable` or
/// `beta` (`electron-builder.config.ts`).
pub fn side_by_side(channel: Option<&str>) -> Option<&'static str> {
    match channel {
        Some("stable") => Some("stable"),
        Some("beta") => Some("beta"),
        _ => None,
    }
}

/// The name a build of `channel` shows when its title isn't set.
pub fn default_name(channel: Option<&str>) -> &'static str {
    match side_by_side(channel) {
        Some("stable") => "Lever",
        Some(_) => "Lever Beta",
        None => "Lever Dev",
    }
}

fn default_id(channel: Option<&str>) -> &'static str {
    match channel {
        Some("stable") => STABLE_ID,
        Some("beta") => "com.ycstudios.lever.beta",
        Some("dev") => DEV_ID,
        _ => LOCAL_ID,
    }
}

fn default_linux_id(channel: Option<&str>) -> &'static str {
    match channel {
        Some("stable") => STABLE_ID,
        Some("dev") => DEV_ID,
        Some("beta") => "com.ycstudios.lever.beta",
        _ => LOCAL_ID,
    }
}

fn default_scheme(channel: Option<&str>) -> &'static str {
    match channel {
        Some("stable" | "dev") => OPENCODE_SCHEME,
        Some("beta") => "lever-beta",
        _ => "lever-local",
    }
}

/// One build's identity: its name, its AppUserModelID and its own URL scheme.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Product {
    name: String,
    folder: String,
    id: String,
    linux_id: String,
    scheme: String,
    version: String,
}

impl Product {
    /// The build's identity from its compile-time environment.
    pub fn from_build(
        title: Option<&str>,
        bundle_id: Option<&str>,
        channel: Option<&str>,
        scheme: Option<&str>,
        version: &str,
    ) -> Product {
        fn set(v: Option<&str>) -> Option<&str> {
            v.filter(|v| !v.is_empty())
        }
        let name = set(title).unwrap_or_else(|| default_name(channel));
        let id = set(bundle_id)
            .unwrap_or_else(|| default_id(channel))
            .to_owned();
        let linux_id = set(bundle_id)
            .unwrap_or_else(|| default_linux_id(channel))
            .to_owned();
        // `%LOCALAPPDATA%\Programs\<name>`: `Lever` on stable, `Lever Dev` on dev, `Lever Dev Local`
        // for a local build. OpenCode's installs keep their own folders (`ai.opencode.desktop`,
        // `@opencodedesktop`, `OpenCode`), so the two never share one.
        let folder = if id == LOCAL_ID {
            folder_of(&format!("{name} Local"))
        } else {
            folder_of(name)
        };
        Product {
            name: name.to_owned(),
            folder,
            id,
            linux_id,
            scheme: set(scheme)
                .unwrap_or_else(|| default_scheme(channel))
                .to_ascii_lowercase(),
            version: version.to_owned(),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn linux_id(&self) -> &str {
        &self.linux_id
    }

    pub fn scheme(&self) -> &str {
        &self.scheme
    }

    pub fn family(&self) -> &str {
        FAMILY
    }

    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Product {
        let id = id.into();
        self.linux_id = id.clone();
        self.id = id;
        self
    }

    #[cfg(feature = "runtime")]
    pub fn toast_activator(&self) -> String {
        self.to_spec().toast_activator()
    }

    pub fn folder(&self) -> String {
        self.folder.clone()
    }

    /// Converts this Lever channel identity into a generic `rune_update::win_install::ProductSpec`.
    #[cfg(feature = "runtime")]
    pub fn to_spec(&self) -> ProductSpec {
        let build_channel = option_env!("OPENCODE_RUNE_BUILD_CHANNEL")
            .filter(|s| !s.is_empty())
            .unwrap_or("local");
        let feed_channel = if build_channel == "stable" {
            "stable"
        } else {
            "dev"
        };
        // No `--dir` may put the app inside, or around, Lever's settings (`%APPDATA%\rune-lever*`,
        // `apps/desktop/src/workspace/system/dirs.rs`) or OpenCode Desktop's (`ai.opencode.desktop*`):
        // the install swaps and deletes whole folders.
        #[cfg(windows)]
        let protected_data_dirs: Vec<std::path::PathBuf> = [
            rune_update::win_install::folders::roaming_app_data(),
            rune_update::win_install::folders::local_app_data(),
            std::env::var_os("APPDATA").map(std::path::PathBuf::from),
            std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from),
        ]
        .into_iter()
        .flatten()
        .filter(|base| base.is_absolute())
        .flat_map(|base| {
            PROTECTED_DATA_FOLDERS
                .iter()
                .map(move |name| base.join(name))
        })
        .collect();
        #[cfg(not(windows))]
        let protected_data_dirs = Vec::new();
        let mut spec = ProductSpec::new(&self.name, &self.id, EXE, &self.version)
            .with_folder(&self.folder)
            .with_family(
                STABLE_ID,
                vec![
                    LEGACY_RUNE_ID.to_owned(),
                    "com.ycstudios.lever.beta".to_owned(),
                    "com.ycstudios.lever.stable".to_owned(),
                ],
            )
            .with_scheme(&self.scheme)
            .with_companion_dll(DLL)
            .with_app_artifact("lever", "desktop")
            .with_channels(build_channel, feed_channel)
            .with_publisher(PUBLISHER)
            .with_homepage(HOMEPAGE)
            .with_accepted_artifacts(vec!["desktop-rune".to_owned(), "desktop".to_owned()])
            // Only an empty folder or one holding Lever's own exe takes an install: no other
            // product's exe (OpenCode's `OpenCode.exe`, `opencode-desktop.exe`) marks a folder as
            // Lever's (`rune_update::win_install::location::check_install_contents`).
            .with_allowed_existing_exes(Vec::new())
            .with_protected_data_dirs(protected_data_dirs);
        if self.id == LOCAL_ID {
            spec = spec.with_shortcut_basename(format!("{} (Local)", self.name));
        }
        spec
    }
}
