//! Site directory resolution/config, the file-open/save/list commands, and
//! the live filesystem watcher - everything about locating and moving bytes
//! for whichever site this app currently points at.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{Emitter, Manager};

use crate::frontmatter::{front_matter_block, front_matter_field, parse_toml_string_array};
use crate::images::{self, TierSettingsState};
use crate::collab::{self, GitCollabConfigState};
use crate::git::{self, GitAuthConfigState};
use crate::r2::{self, R2SiteConfigState, R2PersonalConfigState};
use crate::zola;

/// Tracks when this app last wrote each path itself, per-path (not a single
/// global timestamp - with multiple tabs open, saving one file must not
/// suppress a genuine external-edit notification for a different one), so the
/// file watcher can tell "the user's own save" apart from a real external edit.
pub struct SelfWriteTracker(pub Mutex<HashMap<PathBuf, Instant>>);

/// Every file currently open in a tab, so the watcher (which covers the whole
/// site, not just content/) knows which changed paths are worth telling the
/// frontend about - anything not open in some tab is irrelevant to it.
pub struct OpenFiles(pub Mutex<HashSet<PathBuf>>);

/// The live content watcher, shared so `set_site_dir` can retarget it (unwatch
/// the old site, watch the new one) instead of it silently continuing to
/// watch a directory the app no longer edits.
pub struct WatcherState(pub Mutex<Option<RecommendedWatcher>>);

const CONFIG_FILE_NAME: &str = "site_dir";
const SELF_WRITE_WINDOW: Duration = Duration::from_millis(750);

/// Platform-correct PERSONAL config dir (XDG_CONFIG_HOME/.config on Linux,
/// ~/Library/Application Support on macOS, %APPDATA% on Windows), not a
/// hardcoded ~/.config - this app runs on all three. Per-installation,
/// never committed - secrets (R2 credentials) and machine-specific
/// preferences (author display name, the network-serve toggle) live here.
pub fn config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("beedance-ssg-editor"))
}

/// SITE config, as opposed to config_dir()'s personal config - lives inside
/// the site directory itself (committed to the site's own repo) so it's
/// shared by everyone who edits this site, not just this one installation.
/// Image size presets and R2's non-secret account_id/bucket/public_url_base
/// belong here; R2 credentials and per-installation preferences don't.
pub fn site_config_dir() -> PathBuf {
    site_dir().join(".beedance")
}

/// Set once at startup (see init_bundled_sample_site) to this platform's
/// resolved resource directory, joined with "sample-site" - the bundled copy
/// `tauri.conf.json`'s `bundle.resources` ships alongside a packaged install.
/// A plain OnceLock rather than threading an AppHandle through site_dir()
/// and its many callers: this only ever needs resolving once, at app
/// startup, not per-call.
static BUNDLED_SAMPLE_SITE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Resolves the bundled sample-site resource path once at app startup -
/// called from main.rs's .setup(). Can't be done lazily inside site_dir()
/// itself: resolving it needs an AppHandle, which site_dir() (called from
/// many places with no Tauri context at hand) doesn't have.
pub fn init_bundled_sample_site(app: &tauri::AppHandle) {
    if let Ok(dir) = app.path().resource_dir() {
        let _ = BUNDLED_SAMPLE_SITE.set(dir.join("sample-site"));
    }
}

/// Resolves which site this app edits: $BEEDANCE_SITE_DIR env var if set (quick
/// override for testing), else the path recorded by `just set-site` /
/// scripts/set-site.sh / the in-app "Change site" picker (see config_dir()),
/// else a bundled sample-site so the "start fresh and explore" onboarding
/// path works with no setup.
///
/// The bundled sample-site is resolved two different ways depending on
/// whether this is a real packaged install or a `cargo tauri dev` checkout -
/// `bundle.resources` (and thus BUNDLED_SAMPLE_SITE) is only ever populated
/// by an actual bundler run, never by `cargo tauri dev`, so dev mode falls
/// through to CARGO_MANIFEST_DIR instead (a path baked in at COMPILE time,
/// pointing at wherever `src-tauri/` was checked out on whatever machine
/// built this binary - fine for a local dev checkout, but meaningless, and
/// previously a real bug, for an end user's installed copy: it silently
/// pointed at a GitHub Actions runner's own ephemeral checkout path, which
/// never exists on a real machine, and any git operation spawned with that
/// as its working directory failed with the same bare ENOENT as "git isn't
/// installed" - indistinguishable from a missing git binary even though git
/// was present). See writable_sample_site_dir for why a packaged install
/// never returns BUNDLED_SAMPLE_SITE's own path directly either.
pub fn site_dir() -> PathBuf {
    if let Ok(path) = std::env::var("BEEDANCE_SITE_DIR") {
        return PathBuf::from(path);
    }

    if let Some(dir) = config_dir() {
        let config_path = dir.join(CONFIG_FILE_NAME);
        if let Ok(contents) = std::fs::read_to_string(&config_path) {
            let trimmed = contents.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(strip_windows_verbatim_prefix(trimmed));
            }
        }
    }

    if let Some(dir) = writable_sample_site_dir() {
        return dir;
    }

    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../sample-site")
}

/// Strips Windows' "\\?\" extended-length-path prefix if present, as a
/// plain string operation - no filesystem access, safe to apply
/// unconditionally on every read, and doesn't require the path to still
/// exist. Using dunce::canonicalize instead of std::fs::canonicalize (see
/// set_site_dir/adopt_external_site_dir) only stops a FRESH write from
/// getting this prefix - an install that already had a "\\?\C:\..." value
/// written into its site_dir pointer file (or known-sites.json) by an older
/// build keeps it forever otherwise, since nothing previously cleaned up a
/// value already on disk. Found the hard way: the prefix was still showing
/// up, and every single git operation was running noticeably slower than
/// normal, on a real Windows install that had already switched sites once
/// before updating.
fn strip_windows_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

const SAMPLE_SITE_DIR_NAME: &str = "Sample Site";

/// Where this app puts any site folder IT creates (a fresh clone, or its own
/// bundled sample site) - a dedicated subfolder of this platform's Documents
/// folder (XDG on Linux, ~/Documents on macOS/Windows), not Documents
/// itself, so these never end up mixed in with a user's own real documents.
/// Falls back to the home directory if Documents isn't resolvable. Never
/// written to directly by this function - callers create it on demand.
pub fn default_sites_root() -> PathBuf {
    dirs::document_dir().or_else(dirs::home_dir).unwrap_or_else(|| PathBuf::from(".")).join("beedance-sites")
}

/// A writable, per-installation copy of the bundled sample site, seeded once
/// from the read-only bundled resource the first time it's needed - never
/// the bundled resource path itself. A packaged install's resource
/// directory is routinely owned by root (e.g. a .deb's files under
/// /usr/lib/) and not writable by the user running the app at all, but this
/// app needs to `git init`/commit into the sample site and save edits to it
/// like any other site.
fn writable_sample_site_dir() -> Option<PathBuf> {
    let dir = default_sites_root().join(SAMPLE_SITE_DIR_NAME);
    if dir.is_dir() {
        return Some(dir);
    }

    let bundled = BUNDLED_SAMPLE_SITE.get()?;
    if !bundled.is_dir() {
        return None;
    }
    copy_dir_recursive(bundled, &dir).ok()?;
    remember_known_site(&dir);
    Some(dir)
}

fn copy_dir_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let dest = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry.path(), &dest)?;
        } else {
            std::fs::copy(entry.path(), dest)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_site_dir() -> String {
    site_dir().to_string_lossy().to_string()
}

/// A sane default parent folder to suggest when cloning a new site - see
/// default_sites_root(). Just a starting point for the folder picker to
/// default to; never written to or read back itself, unlike config_dir().
#[tauri::command]
pub fn default_clone_parent_dir() -> String {
    default_sites_root().to_string_lossy().to_string()
}

/// Whether something already exists at `path` - checked before cloning so a
/// name collision reads as plain language up front ("that folder already
/// exists") instead of surfacing git's own "destination path already exists
/// and is not an empty directory" after the fact.
#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

/// "Pick an existing folder" (the site selector's "Add site" flow) accepts
/// any folder anywhere on disk, but the site selector itself is built on
/// everything living under default_sites_root() - so a folder picked from
/// somewhere else gets moved (not copied - the original isn't left behind
/// half-abandoned elsewhere) into that root first, and this returns the
/// new, real location for the caller to actually switch to. A folder
/// that's already under the root is left exactly where it is and returned
/// unchanged - this is about consolidating stray folders, not forcing
/// every site into one exact subpath forever.
#[tauri::command]
pub fn adopt_external_site_dir(path: String) -> Result<String, String> {
    // dunce::canonicalize, not std::fs::canonicalize - on Windows, the std
    // version always returns the "\\?\C:\..." extended-length-path form,
    // which this app then writes into the site_dir pointer file and hands
    // to git.exe as its working directory on every subsequent operation.
    // Found the hard way on a real Windows machine: many Windows git builds
    // (MSYS2-based path translation) don't handle that prefix cleanly and
    // can hang outright. dunce gives the same canonical (symlink-resolved,
    // normalized) path without it, for the overwhelming majority of real
    // paths that don't actually need it (only falling back to the \\?\
    // form when a path is genuinely too long or otherwise requires it).
    let picked = dunce::canonicalize(&path).map_err(|e| e.to_string())?;
    if !picked.is_dir() {
        return Err(format!("not a directory: {}", picked.display()));
    }

    let root = default_sites_root();
    if picked.starts_with(&root) {
        return Ok(picked.to_string_lossy().to_string());
    }

    let name = picked
        .file_name()
        .ok_or_else(|| format!("couldn't determine a folder name for {}", picked.display()))?;
    let dest = root.join(name);
    if dest.exists() {
        return Err(format!(
            "{} already has a folder named \"{}\" - rename one of them and try again.",
            root.display(),
            name.to_string_lossy()
        ));
    }

    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    move_dir(&picked, &dest).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().to_string())
}

/// A real move (the source doesn't linger behind at its old location), not a
/// copy - tries a plain rename first (atomic, instant, works whenever
/// source and destination are on the same filesystem, which is the common
/// case here) and falls back to copy-then-remove for any reason rename
/// doesn't work (e.g. the source is on a different drive/filesystem than
/// default_sites_root() - a plain rename can't cross that boundary at all).
fn move_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_dir_recursive(from, to)?;
    std::fs::remove_dir_all(from)
}

const KNOWN_SITES_FILE: &str = "known-sites.json";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownSite {
    path: String,
    label: String,
}

fn load_known_sites() -> Vec<KnownSite> {
    let mut sites: Vec<KnownSite> = config_dir()
        .and_then(|dir| std::fs::read_to_string(dir.join(KNOWN_SITES_FILE)).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    // Cleans up an entry an older build may have stored with Windows'
    // "\\?\" prefix baked in (see strip_windows_verbatim_prefix) - the site
    // selector displays this path directly, so an un-cleaned entry showed
    // it in the dropdown even once site_dir() itself started cleaning up
    // on read.
    for site in &mut sites {
        site.path = strip_windows_verbatim_prefix(&site.path);
    }
    sites
}

fn save_known_sites(sites: &[KnownSite]) -> Result<(), String> {
    let dir = config_dir().ok_or_else(|| "could not resolve a config directory for this platform".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(sites).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(KNOWN_SITES_FILE), json).map_err(|e| e.to_string())
}

/// Records `path` as a site the switcher should list, deriving a label from
/// the folder's own name - called from set_site_dir (every real switch) and
/// from writable_sample_site_dir (the one path that becomes the active site
/// WITHOUT going through set_site_dir, the very first time it's created),
/// so the selector reflects every site this app has ever pointed at, not
/// just ones added through an explicit "Add site" action. Idempotent:
/// re-pointing at an already-known path is a no-op (no duplicate entries,
/// no reordering) - failure to save is swallowed rather than surfaced, since
/// this is a convenience list, not something a site switch should ever fail
/// over.
fn remember_known_site(path: &Path) {
    let mut sites = load_known_sites();
    let path_str = path.to_string_lossy().to_string();
    if sites.iter().any(|s| s.path == path_str) {
        return;
    }
    let label = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path_str.clone());
    sites.push(KnownSite { path: path_str, label });
    let _ = save_known_sites(&sites);
}

#[tauri::command]
pub fn list_known_sites() -> Vec<KnownSite> {
    load_known_sites()
}

/// Removes `path` from the site switcher's list only - never touches the
/// folder itself (no repo, no commits, nothing on disk is deleted). "Remove"
/// here means "stop showing this as a quick-switch shortcut", the same way
/// removing a bookmark doesn't delete the page it pointed to; picking that
/// same folder again (via "Pick an existing folder") re-adds it exactly as
/// before. A real, no-undo deletion of a site's own files is deliberately
/// not something this command - or any button in the site switcher - does.
#[tauri::command]
pub fn remove_known_site(path: String) -> Result<(), String> {
    let sites: Vec<KnownSite> = load_known_sites().into_iter().filter(|s| s.path != path).collect();
    save_known_sites(&sites)
}

const ONBOARDING_MARKER_FILE: &str = "onboarding-complete";

/// Whether the first-run onboarding flow (Settings, then pick/clone a site)
/// has ever finished - a dedicated marker file rather than inferring it from
/// whether site_dir's own pointer file exists, since "start fresh" (keep
/// using the bundled sample-site) is a legitimate way to finish onboarding
/// that never writes that file at all. `just uninstall` removes this
/// alongside the rest of config_dir(), correctly making onboarding run again
/// on the next launch.
///
/// An install that predates onboarding existing at all has OTHER files here
/// (site_dir, author-settings.json, etc.) but never had a chance to write
/// this marker - found the hard way (an already-fully-set-up install got the
/// welcome popup on its next launch). Treated as already onboarded, and the
/// marker gets written immediately so this stays a plain file-exists check
/// from here on, without needing to know every other config file's name.
#[tauri::command]
pub fn has_completed_onboarding() -> bool {
    let Some(dir) = config_dir() else { return false };
    if dir.join(ONBOARDING_MARKER_FILE).exists() {
        return true;
    }
    let has_pre_existing_config =
        std::fs::read_dir(&dir).map(|mut entries| entries.next().is_some()).unwrap_or(false);
    if has_pre_existing_config {
        let _ = std::fs::write(dir.join(ONBOARDING_MARKER_FILE), "");
        return true;
    }
    false
}

#[tauri::command]
pub fn mark_onboarding_complete() -> Result<(), String> {
    let dir = config_dir().ok_or_else(|| "could not resolve a config directory for this platform".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(ONBOARDING_MARKER_FILE), "").map_err(|e| e.to_string())
}

const TOUR_SHOWN_MARKER_FILE: &str = "tour-shown";

/// Whether the first-use feature tour (pws-1nj3) has ever auto-fired - same
/// plain-marker-file pattern as onboarding, just a different file, and
/// deliberately WITHOUT onboarding's own pre-existing-install bootstrapping
/// (which treats an install with other config files already present as
/// already onboarded). An install upgrading into the version that
/// introduces this marker should still see the tour once, not be silently
/// treated as having already seen it.
#[tauri::command]
pub fn has_shown_tour() -> bool {
    config_dir().is_some_and(|dir| dir.join(TOUR_SHOWN_MARKER_FILE).exists())
}

#[tauri::command]
pub fn mark_tour_shown() -> Result<(), String> {
    let dir = config_dir().ok_or_else(|| "could not resolve a config directory for this platform".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(TOUR_SHOWN_MARKER_FILE), "").map_err(|e| e.to_string())
}

/// Lets the frontend ask whether a content path is already a Zola bundle
/// page/section (see zola::is_bundle_page) instead of hand-copying that
/// convention in JS - a duplicated copy of exactly this check is what caused
/// the site-root-renaming bug found while testing image insertion.
#[tauri::command]
pub fn is_bundle_page(path: String) -> Result<bool, String> {
    let full = resolve_site_path(&path)?;
    Ok(zola::is_bundle_page(&full))
}

/// Points the app at a different site directory from the in-app folder
/// picker, mirroring scripts/set-site.sh (same config file, same
/// missing-config.toml warning) but also retargeting the live content
/// watcher, which scripts/set-site.sh never had to worry about since it only
/// ever ran before the app started.
#[tauri::command]
pub fn set_site_dir(
    path: String,
    watcher_state: tauri::State<WatcherState>,
    open_files: tauri::State<OpenFiles>,
    tracker: tauri::State<SelfWriteTracker>,
    tier_settings: tauri::State<TierSettingsState>,
    r2_site_config: tauri::State<R2SiteConfigState>,
    git_collab_config: tauri::State<GitCollabConfigState>,
    git_auth_config: tauri::State<GitAuthConfigState>,
    r2_personal_config: tauri::State<R2PersonalConfigState>,
) -> Result<String, String> {
    if std::env::var("BEEDANCE_SITE_DIR").is_ok() {
        return Err("BEEDANCE_SITE_DIR env var is set and overrides this - unset it to use the site switcher".to_string());
    }

    // dunce::canonicalize, not std::fs::canonicalize - see
    // adopt_external_site_dir's doc comment for why (the Windows
    // "\\?\C:\..." form this would otherwise produce, then persist into the
    // site_dir pointer file and hand to every git.exe call as its working
    // directory, is what made a real Windows install hang the first time
    // the site switcher was actually used there).
    let new_dir = dunce::canonicalize(&path).map_err(|e| e.to_string())?;
    if !new_dir.is_dir() {
        return Err(format!("not a directory: {}", new_dir.display()));
    }

    let old_dir = site_dir();

    let config_dir = config_dir().ok_or_else(|| "could not resolve a config directory for this platform".to_string())?;
    std::fs::create_dir_all(&config_dir).map_err(|e| e.to_string())?;
    std::fs::write(config_dir.join(CONFIG_FILE_NAME), new_dir.to_string_lossy().as_bytes())
        .map_err(|e| e.to_string())?;
    remember_known_site(&new_dir);

    if let Some(watcher) = watcher_state.0.lock().unwrap().as_mut() {
        let _ = watcher.unwatch(&old_dir);
        watcher.watch(&new_dir, RecursiveMode::Recursive).map_err(|e| e.to_string())?;
    }

    // Stale entries from the old site are harmless (their paths can't collide
    // with the new site's), but clearing them keeps these maps from growing
    // forever across repeated site switches.
    open_files.0.lock().unwrap().clear();
    tracker.0.lock().unwrap().clear();

    // TierSettings/R2SiteConfig/GitCollabConfig are all SITE config
    // (site_config_dir(), which moved along with site_dir() above) - reload
    // them for the new site instead of leaving the previous site's values
    // cached in memory.
    *tier_settings.0.lock().unwrap() = images::load_tier_settings();
    *r2_site_config.0.lock().unwrap() = r2::load_r2_site_config();
    *git_collab_config.0.lock().unwrap() = collab::load_git_collab_config();

    // GitAuthConfig/R2PersonalConfig are PERSONAL config but keyed by site
    // path (a PAT/R2 credential is normally scoped to one repo/bucket) -
    // reload each site's own entry now that site_dir() (read inside each
    // load function) points at the new site, same reasoning as the site
    // config above.
    *git_auth_config.0.lock().unwrap() = git::load_git_auth_config();
    *r2_personal_config.0.lock().unwrap() = r2::load_r2_personal_config();

    let mut message = new_dir.to_string_lossy().to_string();
    if !zola::looks_like_site(&new_dir) {
        message.push_str(" (warning: no config.toml found there - is this actually a Zola site directory?)");
    }
    Ok(message)
}

/// Resolves a site-relative path (e.g. "content/_index.md",
/// "templates/index.html") to a real path under the current site directory,
/// rejecting anything absolute or containing ".." components. Lexical only
/// (not canonicalize-based symlink-proof) - adequate for a local single-user
/// spike, not a hardening guarantee.
pub fn resolve_site_path(relative: &str) -> Result<PathBuf, String> {
    let rel = Path::new(relative);
    if rel.is_absolute() || rel.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(format!("invalid path: {}", relative));
    }
    Ok(site_dir().join(rel))
}

pub fn collect_files_with_ext(dir: &Path, root: &Path, ext: &str, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files_with_ext(&path, root, ext, out);
        } else if path.extension().is_some_and(|e| e == ext) {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
}

/// Every .html template under the site's own templates/ (if any) plus every
/// vendored theme's templates/ (themes/*/templates/, whichever one is
/// actually active or not - Zola lets a site override individual theme
/// templates by name, so a hardcoded reference could live in either place).
/// Templates aren't editable in this app (pws-dbs.18 - content only; template/
/// CSS/JS editing belongs in a dedicated tool like VS Code) - this exists
/// purely for find_taxonomy_term_template_refs (content.rs's tag-rewrite
/// safety check), which still needs to know what references a tag name even
/// though the app itself can't open these files.
pub fn collect_template_files() -> Vec<String> {
    let dir = site_dir();
    let mut files = Vec::new();

    collect_files_with_ext(&dir.join(zola::TEMPLATES_DIR), &dir, zola::TEMPLATE_EXT, &mut files);

    if let Ok(entries) = std::fs::read_dir(dir.join(zola::THEMES_DIR)) {
        for entry in entries.flatten() {
            collect_files_with_ext(&entry.path().join(zola::TEMPLATES_DIR), &dir, zola::TEMPLATE_EXT, &mut files);
        }
    }

    files
}

/// Every .md file under content/ (every page/post in the site, however many
/// there are) - content only (pws-dbs.18), not templates/theme files.
#[tauri::command]
pub fn list_editable_files() -> Vec<String> {
    let dir = site_dir();
    let mut files = Vec::new();

    collect_files_with_ext(&dir.join(zola::CONTENT_DIR), &dir, zola::CONTENT_EXT, &mut files);

    files.sort();
    files
}

pub fn read_title(full: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(full).ok()?;
    let block = front_matter_block(&raw)?;
    front_matter_field(block, "title")
}

fn read_date(full: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(full).ok()?;
    let block = front_matter_block(&raw)?;
    front_matter_field(block, "date")
}

/// Whether the section at `section_index` (its _index.md) is a "blog
/// heading" - the same zola::heading_kind_of classification content.rs's
/// find_post_section/list_page_sections use to tell a dated, chronological
/// section apart from a free-form one.
fn section_is_blog_heading(section_index: &Path) -> bool {
    std::fs::read_to_string(section_index).ok().and_then(|raw| zola::heading_kind_of(&raw)) == Some(zola::HeadingKind::Blog)
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableFile {
    /// Site-relative path (unchanged) - what read_file/write_file/openTab
    /// actually use. The friendly label/group below are display-only.
    path: String,
    label: String,
    group: String,
    is_section_index: bool,
    date: Option<String>,
    /// True if this entry's section is a "blog heading" - the frontend uses
    /// this to sort a blog-heading group by date (matching the real site's
    /// own order) instead of alphabetically by title like every other group.
    is_blog_heading: bool,
    /// For the Pages browser page (pws-898q) - empty for a section index or
    /// a template, same as read_date's own scope.
    tags: Vec<String>,
}

fn read_tags(full: &Path) -> Vec<String> {
    let Ok(raw) = std::fs::read_to_string(full) else { return Vec::new() };
    let Some(block) = front_matter_block(&raw) else { return Vec::new() };
    let Some(raw_tags) = front_matter_field(block, "tags") else { return Vec::new() };
    parse_toml_string_array(&raw_tags)
}

/// Same files as list_editable_files, but with a friendly label (the page's
/// own title, falling back to its filename) and a group (its section's
/// title) for the file browser's "page titles" view, so browsing feels like
/// the site's real structure instead of raw content/ paths. Raw-path mode
/// still uses list_editable_files directly; this is purely additive.
#[tauri::command]
pub fn list_editable_files_detailed() -> Vec<EditableFile> {
    let dir = site_dir();
    let content_dir = dir.join(zola::CONTENT_DIR);

    let mut content_paths = Vec::new();
    collect_files_with_ext(&content_dir, &dir, zola::CONTENT_EXT, &mut content_paths);
    content_paths.sort();

    let mut out = Vec::with_capacity(content_paths.len());
    for rel in &content_paths {
        let full = dir.join(rel);
        let is_section_index = Path::new(rel).file_name().is_some_and(|f| f == "_index.md");
        let title = read_title(&full);

        let rel_to_content = Path::new(rel).strip_prefix(zola::CONTENT_DIR).unwrap_or(Path::new(rel));
        let parent = rel_to_content.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let section_index = content_dir.join(&parent).join("_index.md");

        let (group, label) = if is_section_index {
            let group = if parent.is_empty() { "Home".to_string() } else { title.clone().unwrap_or_else(|| parent.clone()) };
            (group, title.unwrap_or_else(|| format!("({parent})")))
        } else {
            let section_title = read_title(&section_index);
            let group = section_title.unwrap_or_else(|| if parent.is_empty() { "Home".to_string() } else { parent.clone() });
            let label = title.unwrap_or_else(|| {
                Path::new(rel).file_stem().map(|s| s.to_string_lossy().replace(['-', '_'], " ")).unwrap_or_else(|| rel.clone())
            });
            (group, label)
        };

        out.push(EditableFile {
            path: rel.clone(),
            label,
            group,
            is_section_index,
            date: read_date(&full),
            is_blog_heading: section_is_blog_heading(&section_index),
            tags: if is_section_index { Vec::new() } else { read_tags(&full) },
        });
    }

    out
}

#[tauri::command]
pub fn read_file(path: String, open_files: tauri::State<OpenFiles>) -> Result<String, String> {
    let full = resolve_site_path(&path)?;
    let content = std::fs::read_to_string(&full).map_err(|e| e.to_string())?;
    open_files.0.lock().unwrap().insert(full);
    Ok(content)
}

/// Called when a tab closes, so the watcher stops caring about that path -
/// otherwise an external edit to a file with no open tab would still (and
/// shouldn't) trigger a change notification.
#[tauri::command]
pub fn close_file(path: String, open_files: tauri::State<OpenFiles>) -> Result<(), String> {
    let full = resolve_site_path(&path)?;
    open_files.0.lock().unwrap().remove(&full);
    Ok(())
}

/// `datetime` (the frontend's local clock, same as create_post/
/// set_front_matter_date) stamps a Zola-native `updated` front-matter field
/// on every REAL save - a silent no-op via stamp_top_level_field if the file
/// has no front matter block at all (e.g. a template), since this command
/// saves both content and template files. `author`, if a display name is
/// configured (see content::AuthorSettings), gets appended to
/// `extra.authors` if they're not already listed on this page (see
/// frontmatter::append_author) - None/empty is also a silent no-op. Returns
/// the actual bytes written so the frontend can reflect the stamp back into
/// its buffer.
///
/// "REAL save" - a flush that hands back exactly what's already on disk
/// (nothing was actually typed; a tab was just opened to read it, or closed/
/// switched away from untouched) skips stamping AND writing entirely, rather
/// than re-touching `updated`/authorship for no actual change. Several
/// call sites flush unconditionally (closing a tab, switching branches,
/// switching sites) without knowing whether the buffer was really edited -
/// this is the one place that can know for certain, by comparing against
/// what's actually on disk. Found the hard way: switching branches was
/// dirtying every open (but unedited) file with an author stamp, which then
/// blocked the branch switch itself, and merely opening a page to review it
/// was silently attributing that page to the reviewer.
#[tauri::command]
pub fn write_file(
    path: String,
    content: String,
    datetime: String,
    author: Option<String>,
    tracker: tauri::State<SelfWriteTracker>,
) -> Result<String, String> {
    let full = resolve_site_path(&path)?;

    if std::fs::read_to_string(&full).ok().as_deref() == Some(content.as_str()) {
        return Ok(content);
    }

    // `updated` is a Page-only front-matter field - Zola's Section schema
    // doesn't recognize it at all, and stamping it there is a hard build
    // error ("unknown field `updated`"), not just redundant metadata.
    let content = if zola::is_section_index(&full) {
        content
    } else {
        crate::frontmatter::stamp_top_level_field(&content, "updated", &datetime).unwrap_or(content)
    };
    let content = crate::frontmatter::append_author(&content, author);

    // Mark the self-write window for THIS path BEFORE writing, not after: the
    // watcher thread runs concurrently and must never be able to observe the
    // resulting fs event before this timestamp is in place, or it reads as
    // external. Keyed per-path so saving one open tab never suppresses a
    // genuine external-edit notification for a different one.
    tracker.0.lock().unwrap().insert(full.clone(), Instant::now());
    std::fs::write(&full, &content).map_err(|e| e.to_string())?;
    Ok(content)
}

/// Watches the whole site tree and emits "content-file-changed" (with the
/// changed path as payload) whenever a file that's open in some tab (per
/// OpenFiles) is touched from outside the app (e.g. an agent editing in the
/// background, or another editor). Detection only for this spike - no
/// auto-reload or merge, that's future work.
///
/// Also emits "branch-changed" (no payload) whenever `.git/HEAD` changes from
/// outside this app - e.g. someone runs `git checkout` from a terminal while
/// the app is open. Found the hard way: switching branches outside the app
/// left every bit of branch-aware UI (the toolbar's branch label, the Local
/// Drafts dialog, open tabs whose content may now belong to a different
/// branch entirely) silently stale, since nothing was watching for it. Git
/// checkouts done THROUGH this app's own commands (git_checkout_branch,
/// start_draft) mark a self-write on this same path first, exactly like
/// write_file already does for content, so this only fires for a change this
/// app didn't itself make.
pub fn spawn_content_watcher(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut watcher: RecommendedWatcher = match notify::recommended_watcher(move |res| {
            let _ = tx.send(res);
        }) {
            Ok(w) => w,
            Err(_) => return,
        };

        if watcher.watch(&site_dir(), RecursiveMode::Recursive).is_err() {
            return;
        }

        // Handed off to shared state so set_site_dir (running on a command
        // thread) can unwatch/rewatch when the edited site changes - this
        // thread only needs `rx` from here on.
        app.state::<WatcherState>().0.lock().unwrap().replace(watcher);

        for res in rx {
            let Ok(event) = res else { continue };

            let tracker = app.state::<SelfWriteTracker>();

            let head_path = site_dir().join(".git").join("HEAD");
            if event.paths.iter().any(|p| p == &head_path) {
                let is_self_write = tracker
                    .0
                    .lock()
                    .unwrap()
                    .get(&head_path)
                    .is_some_and(|t| t.elapsed() < SELF_WRITE_WINDOW);
                if !is_self_write {
                    let _ = app.emit("branch-changed", ());
                }
            }

            let open_files = app.state::<OpenFiles>();
            let changed_open_paths: Vec<PathBuf> = {
                let open = open_files.0.lock().unwrap();
                event.paths.iter().filter(|p| open.contains(*p)).cloned().collect()
            };

            for path in changed_open_paths {
                let is_self_write = tracker
                    .0
                    .lock()
                    .unwrap()
                    .get(&path)
                    .is_some_and(|t| t.elapsed() < SELF_WRITE_WINDOW);
                if !is_self_write {
                    if let Ok(rel) = path.strip_prefix(site_dir()) {
                        let _ = app.emit("content-file-changed", rel.to_string_lossy().replace('\\', "/"));
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_windows_verbatim_prefix_leaves_a_plain_path_alone() {
        assert_eq!(strip_windows_verbatim_prefix(r"C:\Users\Renee\Documents\beedance-sites\x"), r"C:\Users\Renee\Documents\beedance-sites\x");
        assert_eq!(strip_windows_verbatim_prefix("/home/sean/projects/x"), "/home/sean/projects/x");
    }

    #[test]
    fn strip_windows_verbatim_prefix_strips_the_drive_letter_form() {
        assert_eq!(strip_windows_verbatim_prefix(r"\\?\C:\Users\Renee\Documents\beedance-sites\x"), r"C:\Users\Renee\Documents\beedance-sites\x");
    }

    #[test]
    fn strip_windows_verbatim_prefix_converts_the_unc_form() {
        assert_eq!(strip_windows_verbatim_prefix(r"\\?\UNC\server\share\x"), r"\\server\share\x");
    }
}
