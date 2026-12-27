//! In-place update of an installed macOS app from a GitHub Release asset.
//!
//! The webview picks the release and passes its version, asset name, size and SHA-256.
//! This crate only downloads from this repository's releases, refuses anything whose size
//! or digest differs, and swaps the verified bundle in atomically. Until that swap the
//! installed app is untouched, so every refusal leaves the old version running.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use rustix::fs::{renameat_with, RenameFlags, CWD};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const RELEASE_DOWNLOADS: &str = "https://github.com/sympoies/symphony-board/releases/download";

#[derive(Debug, Deserialize)]
pub struct Update {
    pub version: String,
    pub asset: String,
    pub sha256: String,
    pub bytes: u64,
}

/// Fixed codes for the webview, which owns the wording (packages/ui/src/app-update.ts).
#[derive(Debug, PartialEq, Eq)]
pub enum UpdateError {
    Download,
    Size,
    Sha256,
    Install,
}

impl UpdateError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Download => "download",
            Self::Size => "size",
            Self::Sha256 => "sha256",
            Self::Install => "install",
        }
    }
}

/// Replaces the app bundle this process runs from. The caller relaunches on success.
pub fn install(update: &Update) -> Result<(), UpdateError> {
    let url = asset_url(update)?;
    let exe = std::env::current_exe().map_err(|_| UpdateError::Install)?;
    let bundle = enclosing_bundle(&exe).ok_or(UpdateError::Install)?;
    install_into(&bundle, update, || download(&url))
}

fn asset_url(update: &Update) -> Result<String, UpdateError> {
    let plain = |value: &str| {
        !value.is_empty()
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    };
    if !plain(&update.version) || !plain(&update.asset) {
        return Err(UpdateError::Download);
    }
    Ok(format!(
        "{RELEASE_DOWNLOADS}/v{}/{}",
        update.version, update.asset
    ))
}

fn download(url: &str) -> Result<impl Read, UpdateError> {
    // The blocking client applies `timeout` to each read, not to the whole transfer.
    reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .and_then(|client| client.get(url).send())
        .and_then(|response| response.error_for_status())
        .map_err(|_| UpdateError::Download)
}

/// `X.app` for an executable at `X.app/Contents/MacOS/<binary>`; none for a bare dev binary.
fn enclosing_bundle(exe: &Path) -> Option<PathBuf> {
    let bundle = exe.ancestors().nth(3)?;
    is_app(bundle).then(|| bundle.to_path_buf())
}

fn is_app(path: &Path) -> bool {
    path.extension().is_some_and(|extension| extension == "app")
}

fn install_into<R: Read>(
    bundle: &Path,
    update: &Update,
    open: impl FnOnce() -> Result<R, UpdateError>,
) -> Result<(), UpdateError> {
    let install_error = |_| UpdateError::Install;
    // Stage beside the app: a rename needs one volume, and an app folder this user cannot
    // write to fails here, before the download.
    let staging = tempfile::Builder::new()
        .prefix(".symphony-board-update-")
        .tempdir_in(bundle.parent().ok_or(UpdateError::Install)?)
        .map_err(install_error)?;

    let archive = staging.path().join("update.zip");
    let mut file = File::create(&archive).map_err(install_error)?;
    copy_verified(open()?, &mut file, update.bytes, &update.sha256)?;

    let extracted = staging.path().join("extracted");
    let unzipped = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .args([&archive, &extracted])
        .status()
        .map_err(install_error)?;
    if !unzipped.success() {
        return Err(UpdateError::Install);
    }
    let replacement = fs::read_dir(&extracted)
        .map_err(install_error)?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .find(|path| is_app(path))
        .ok_or(UpdateError::Install)?;

    // One atomic exchange: the app path always holds a complete bundle. The old one ends up
    // in the staging folder and is removed with it.
    renameat_with(CWD, &replacement, CWD, bundle, RenameFlags::EXCHANGE)
        .map_err(|_| UpdateError::Install)
}

fn copy_verified(
    mut input: impl Read,
    output: &mut impl Write,
    bytes: u64,
    sha256: &str,
) -> Result<(), UpdateError> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut total = 0;
    loop {
        let count = input
            .read(&mut buffer)
            .map_err(|_| UpdateError::Download)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > bytes {
            return Err(UpdateError::Size);
        }
        hasher.update(&buffer[..count]);
        output
            .write_all(&buffer[..count])
            .map_err(|_| UpdateError::Install)?;
    }
    if total != bytes {
        return Err(UpdateError::Size);
    }
    if hex(&hasher.finalize()) != sha256 {
        return Err(UpdateError::Sha256);
    }
    Ok(())
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_bundle(folder: &Path, contents: &str) -> PathBuf {
        let bundle = folder.join("Symphony Board.app");
        fs::create_dir_all(bundle.join("Contents/MacOS")).unwrap();
        fs::write(bundle.join("Contents/MacOS/app"), contents).unwrap();
        bundle
    }

    /// An installed "old" bundle plus a release zip holding the "new" one, and its metadata.
    fn fixture() -> (tempfile::TempDir, PathBuf, Vec<u8>, Update) {
        let folder = tempfile::tempdir().unwrap();
        let source = folder.path().join("source");
        let replacement = write_bundle(&source, "new");
        let zip = source.join("release.zip");
        // The same packaging command as scripts/package-desktop-release.sh.
        let zipped = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--sequesterRsrc", "--keepParent"])
            .args([&replacement, &zip])
            .status()
            .unwrap();
        assert!(zipped.success());
        let archive = fs::read(&zip).unwrap();
        let update = Update {
            version: "1.2.4".into(),
            asset: "Symphony-Board-v1.2.4-macos-arm64-unsigned.zip".into(),
            sha256: hex(&Sha256::digest(&archive)),
            bytes: archive.len() as u64,
        };
        let installed = write_bundle(&folder.path().join("Applications"), "old");
        (folder, installed, archive, update)
    }

    fn installed_contents(bundle: &Path) -> String {
        // Nothing but the app may remain in its folder, whatever the outcome.
        assert_eq!(fs::read_dir(bundle.parent().unwrap()).unwrap().count(), 1);
        fs::read_to_string(bundle.join("Contents/MacOS/app")).unwrap()
    }

    #[test]
    fn a_verified_release_replaces_the_installed_app() {
        let (_folder, installed, archive, update) = fixture();
        install_into(&installed, &update, || Ok(archive.as_slice())).unwrap();
        assert_eq!(installed_contents(&installed), "new");
    }

    #[test]
    fn a_checksum_mismatch_is_refused_and_keeps_the_installed_app() {
        let (_folder, installed, mut archive, update) = fixture();
        archive[0] ^= 1;
        let result = install_into(&installed, &update, || Ok(archive.as_slice()));
        assert_eq!(result, Err(UpdateError::Sha256));
        assert_eq!(installed_contents(&installed), "old");
    }

    #[test]
    fn a_short_or_oversized_download_is_refused() {
        let (_folder, installed, archive, mut update) = fixture();
        let actual = update.bytes;
        for announced in [actual - 1, actual + 1] {
            update.bytes = announced;
            let result = install_into(&installed, &update, || Ok(archive.as_slice()));
            assert_eq!(result, Err(UpdateError::Size));
            assert_eq!(installed_contents(&installed), "old");
        }
    }

    #[test]
    fn only_assets_of_this_repository_are_downloaded() {
        let (_folder, _installed, _archive, mut update) = fixture();
        assert_eq!(
            asset_url(&update).unwrap(),
            "https://github.com/sympoies/symphony-board/releases/download/v1.2.4/Symphony-Board-v1.2.4-macos-arm64-unsigned.zip"
        );
        update.asset = "../../../../other/repo/app.zip".into();
        assert_eq!(asset_url(&update), Err(UpdateError::Download));
    }

    #[test]
    fn a_binary_outside_an_app_bundle_has_nothing_to_replace() {
        let bundled = Path::new("/Applications/Symphony Board.app/Contents/MacOS/app");
        assert_eq!(
            enclosing_bundle(bundled),
            Some("/Applications/Symphony Board.app".into())
        );
        assert_eq!(
            enclosing_bundle(Path::new("/repo/src-tauri/target/debug/app")),
            None
        );
    }
}
