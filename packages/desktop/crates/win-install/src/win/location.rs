//! Where Lever installs: its registered folder, `--dir`, or `%LOCALAPPDATA%\Programs\<name>`,
//! checked by `rune_update::win_install::InstallLocation`.
//!
//! Lever has no install of another product to take over. OpenCode's setup migrates OpenCode's
//! Electron installs (`OpenCode.exe`, `Uninstall OpenCode.exe`, `@opencodedesktop`) into its own;
//! Lever's never looks for them, and refuses a folder that is, holds or lies inside one:
//!
//! - any folder another uninstall entry names (OpenCode's included) that still holds its app;
//! - a folder that is not empty and has no `Lever.exe` (`OpenCode.exe` and `opencode-desktop.exe`
//!   are not Lever's);
//! - OpenCode Electron's shared folder, `%LOCALAPPDATA%\Programs\@opencodedesktop`, and anything in
//!   it.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rune_update::win_install as ru;

use super::{default_root, installed_root};
use crate::{EXE, Product};

/// OpenCode Electron's shared per-user install folder (`packages/desktop/resources/windows/installer.nsh`).
const OPENCODE_SHARED: &str = "@opencodedesktop";

/// A checked install destination.
#[derive(Clone)]
pub struct InstallLocation {
    inner: ru::InstallLocation,
}

impl InstallLocation {
    /// `None` means a relaunched update (`--updated`) found no install left to update.
    pub fn resolve(p: &Product, dir: Option<&Path>, updated: bool) -> Result<Option<Self>, String> {
        let spec = p.to_spec();
        let target: Option<PathBuf> = if updated {
            let live = |root: &PathBuf| root.is_absolute() && root.join(EXE).is_file();
            let Some(root) = dir
                .map(Path::to_owned)
                .or_else(|| installed_root(p).filter(live))
                .or_else(|| default_root(p).filter(live))
            else {
                return Ok(None);
            };
            Some(root)
        } else {
            dir.map(Path::to_owned)
        };
        if let Some(target) = &target {
            refuse_opencode_shared(target)?;
        }
        let inner = ru::InstallLocation::resolve(&spec, target.as_deref())?;
        refuse_opencode_shared(inner.root())?;
        Ok(Some(Self { inner }))
    }

    /// Checks the destination again right before the running copies close and the folder swaps.
    pub fn revalidate(&self, p: &Product) -> Result<(), String> {
        refuse_opencode_shared(self.inner.root())?;
        self.inner.revalidate(&p.to_spec())
    }

    pub fn root(&self) -> &Path {
        self.inner.root()
    }

    /// Whether the receipt must be written before the old folder goes (an install replacing
    /// another product's). Lever replaces only its own installs, so never.
    pub fn atomic_receipt(&self) -> bool {
        false
    }

    pub fn running(&self) -> bool {
        self.inner.running()
    }

    pub fn close_running(&self, grace: Duration, send_wm_close: bool) -> bool {
        self.inner.close_running(grace, send_wm_close)
    }

    /// What follows registration. Lever has no earlier install of another product to retire.
    pub fn finish(
        &self,
        _p: &Product,
        _desktop_written: bool,
        _log: &dyn Fn(&str),
    ) -> Result<(), String> {
        Ok(())
    }
}

fn refuse_opencode_shared(root: &Path) -> Result<(), String> {
    let shared = root.ancestors().any(|dir| {
        dir.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(OPENCODE_SHARED))
    });
    if shared {
        return Err(format!(
            "{} is inside OpenCode's install folder; choose another folder.",
            root.display()
        ));
    }
    Ok(())
}
